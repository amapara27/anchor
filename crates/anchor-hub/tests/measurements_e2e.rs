//! Public registry → HTTP streaming fixture → SQLite, without a desktop app or model weights.
use std::{collections::{HashMap, HashSet}, io::{Read, Write}, net::TcpListener, sync::{Arc, Mutex, atomic::{AtomicBool, AtomicU8, AtomicU32, Ordering}}, time::Duration};
use anchor_core::HwIdentity;
use anchor_hub::{db, ollama, BenchProgress, GenerateRequest, Registry, RepeatsMode};
use serde_json::{json, Value};

/// Chat-template tokens ahead of every prompt: all that unrelated prompts share in a real prefix cache.
const TEMPLATE_TOKENS: usize = 10;
static FIXTURES: AtomicU32 = AtomicU32::new(0);

/// The fixture's first-token delay when `tokens` prompt tokens have to be evaluated.
fn first_token_ms(tokens: u64) -> f64 { 80.0 + tokens as f64 * 0.04 }

fn near(value: Option<f64>, expected: f64) -> bool { value.is_some_and(|v| (v - expected).abs() < 1e-6) }

fn fixture_mac() -> HwIdentity {
    HwIdentity {hw_key:"fixture-mac".into(),chip_key:"fixture".into(),chip:"fixture".into(),cpu_cores:None,gpu_cores:None,memory_gb:Some(16),os_version:None}
}

struct Fixture {
    host: String,
    /// Every non-empty prompt sent to `/api/generate`, in order.
    prompts: Arc<Mutex<Vec<String>>>,
    mode: Arc<AtomicU8>,
    stopped: Arc<AtomicBool>,
    worker: Option<std::thread::JoinHandle<()>>,
    scratch: std::path::PathBuf,
}
impl Fixture {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let host = format!("http://{}", listener.local_addr().unwrap());
        let mode = Arc::new(AtomicU8::new(0));
        let stopped = Arc::new(AtomicBool::new(false));
        let prompts = Arc::new(Mutex::new(Vec::new()));
        let (server_mode, server_stop, server_prompts) = (mode.clone(), stopped.clone(), prompts.clone());
        let worker = std::thread::spawn(move || {
            let mut context = None;
            let mut repeats = HashMap::new();
            let mut evaluated = Vec::new();
            while !server_stop.load(Ordering::Relaxed) {
                let (mut stream, _) = match listener.accept() {
                    Ok(v) => v,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => { std::thread::sleep(Duration::from_millis(1)); continue; }
                    Err(e) => panic!("{e}"),
                };
                stream.set_nonblocking(false).unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut bytes = Vec::new();
                let mut block = [0; 4096];
                let body_start = loop {
                    let n = stream.read(&mut block).unwrap(); assert!(n > 0);
                    bytes.extend_from_slice(&block[..n]);
                    if let Some(i) = bytes.windows(4).position(|w| w == b"\r\n\r\n") { break i + 4; }
                };
                let header = String::from_utf8(bytes[..body_start].to_vec()).unwrap();
                let length: usize = header.lines().find_map(|l| l.to_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap())).unwrap_or(0);
                while bytes.len() < body_start + length {
                    let n = stream.read(&mut block).unwrap(); assert!(n > 0);
                    bytes.extend_from_slice(&block[..n]);
                }
                let req: Value = serde_json::from_slice(&bytes[body_start..body_start + length]).unwrap_or(Value::Null);
                let route = header.lines().next().unwrap().split_whitespace().nth(1).unwrap();
                let mode = server_mode.load(Ordering::Relaxed);
                let response = match route {
                    "/api/tags" => json!({"models":[{"name":"fixture:latest","digest":"build-1","size":16_000_000_000u64,"details":{"format":"gguf","family":"llama","parameter_size":"8B","quantization_level":"F16"}}]}).to_string(),
                    "/api/version" => json!({"version":if mode == 8 {"e2e-2"} else {"e2e"}}).to_string(),
                    "/api/show" => json!({"model_info":{"general.architecture":"llama","llama.context_length":131072,"llama.block_count":16,"llama.attention.head_count_kv":8,"llama.attention.key_length":64,"llama.attention.value_length":64}}).to_string(),
                    "/api/ps" => json!({"models":context.map(|ctx| vec![json!({"name":"fixture:latest","digest":if mode == 16 {Value::Null} else if mode == 17 {json!("repointed-build")} else {json!("build-1")},"size":3_000_000_000u64,"context_length":if mode == 3 {512} else {ctx}})]).unwrap_or_default()}).to_string(),
                    "/api/generate" | "/api/chat" => {
                        if req["keep_alive"] == 0 && req["prompt"] == "" {
                            context = None; repeats.clear();
                            json!({"done":true}).to_string()
                        } else {
                            let ctx = req["options"]["num_ctx"].as_u64().unwrap_or(4096);
                            let warmup = context != Some(ctx);
                            context = Some(ctx);
                            let prompt = req["prompt"].as_str().map_or_else(|| req["messages"].to_string(), str::to_string);
                            if route == "/api/generate" { server_prompts.lock().unwrap().push(prompt.clone()); }
                            // Prefix cache: the loaded model re-evaluates from the first byte that differs, always at least one token.
                            let total = TEMPLATE_TOKENS + prompt.len().div_ceil(4);
                            let shared = if warmup {0} else {TEMPLATE_TOKENS + prompt.bytes().zip(&evaluated).take_while(|(a, b)| a == *b).count() / 4};
                            let cached = shared.min(total - 1);
                            evaluated = prompt.into_bytes();
                            let uncached = total - cached;
                            // Modes 5, 6 and 10 probe counter semantics, so they pin the counters instead.
                            let (total, cached, prompt_ns) = match mode {5 => (100, 100, 10_000_000), 6 => (100, 101, 10_000_000), 10 => (100, 0, 10_000_000), _ => (total, cached, uncached * 1_000_000)};
                            // One counter per workload: repeats need not share their prompt text.
                            let repeat = repeats.entry(format!("{ctx}:{}", req["options"]["num_predict"])).or_insert(0);
                            if !warmup { *repeat += 1; }
                            let tps = if warmup {1.0} else if req["options"]["num_predict"].as_u64().unwrap_or(32) >= 1024 {21.0} else {19.0 + *repeat as f64};
                            let count = req["options"]["num_predict"].as_u64().unwrap_or(32).min(84);
                            let mut final_frame = json!({"done":true,"done_reason":"length","prompt_eval_count":total,"prompt_eval_cached_count":cached,"prompt_eval_duration":prompt_ns,
                                "eval_count":if mode == 2 && !warmup {0} else {count},"eval_duration":(count as f64 / tps * 1e9) as u64,
                                "load_duration":if warmup {2_000_000_000u64} else {0},"total_duration":4_000_000_000u64,"context":[1,2,3]});
                            if mode == 9 { final_frame.as_object_mut().unwrap().remove("prompt_eval_cached_count"); }
                            if mode == 12 && !warmup { final_frame["eval_count"] = json!(-1); }
                            if mode == 14 && !warmup { final_frame["eval_duration"] = json!(0); }
                            if matches!(mode,18|19) && !warmup {
                                final_frame["eval_count"] = json!(1);
                                final_frame["done_reason"] = json!("stop");
                                if mode == 18 { final_frame["eval_duration"] = json!(0); }
                                else { final_frame.as_object_mut().unwrap().remove("eval_duration"); }
                            }
                            let final_frame = if mode == 13 && !warmup {
                                final_frame.to_string().replace(&format!("\"eval_count\":{count}"), "\"eval_count\":18446744073709551616")
                            } else { final_frame.to_string() };
                            std::thread::sleep(Duration::from_secs_f64(first_token_ms(uncached as u64) / 1000.0));
                            if req["keep_alive"] == 0 { context = None; }
                            let first = if route == "/api/chat" {json!({"message":{"content":"answer"},"done":false})} else {json!({"response":"answer","done":false})};
                            if mode == 1 && !warmup {format!("{first}\n")}
                            else if mode == 4 && !warmup {"not valid json\n".to_string()}
                            else if mode == 11 && !warmup {format!("{first}\n{final_frame}\n{final_frame}\n")}
                            else {format!("{first}\n{final_frame}\n")}
                        }
                    },
                    _ => panic!("unexpected route {route}"),
                };
                if mode == 7 && route == "/api/generate" && req["prompt"] != "" {
                    let frames: Vec<_> = response.lines().collect();
                    let chunks = format!("{}\n", frames[0]).repeat(14);
                    let tail = format!("{}\n", frames[1]);
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", chunks.len() + tail.len()).unwrap();
                    for chunk in chunks.split_inclusive('\n') {
                        if stream.write_all(chunk.as_bytes()).is_err() { break; }
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    let _ = stream.write_all(tail.as_bytes());
                } else {
                write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",response.len(),response).unwrap();
                }
            }
        });
        let scratch = std::env::temp_dir().join(format!("anchor-measurements-e2e-{}-{}", std::process::id(), FIXTURES.fetch_add(1, Ordering::Relaxed)));
        std::fs::create_dir_all(&scratch).unwrap();
        Self {host, prompts, mode, stopped, worker:Some(worker), scratch}
    }
    fn registry(&self, name: &str) -> Registry {
        Registry::open_with_host(self.scratch.join(name), &self.host).unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Relaxed);
        self.worker.take().unwrap().join().unwrap();
        std::fs::remove_dir_all(&self.scratch).unwrap();
    }
}

#[tokio::test]
async fn measurements_survive_http_streaming_persistence_and_legacy_migration() {
    let fixture = Fixture::start();
    let registry = fixture.registry("measurements.db");
    let models = registry.sync().await.unwrap();
    assert_eq!(models[0].size_bytes, Some(16_000_000_000));
    let fit = anchor_core::fit::estimate_fit(8.0, "F16", 32768, Some(16 * 1024u64.pow(3)), models[0].arch.as_ref(), models[0].size_bytes);
    assert_eq!(fit.breakdown.kv_cache_gb, 1.0);
    assert!((fit.breakdown.weights_gb - 16e9 / 1024f64.powi(3)).abs() < 1e-9);
    let cache = rusqlite::Connection::open(fixture.scratch.join("measurements.db")).unwrap();
    cache.execute("UPDATE models SET quantization='Q4_K_M'", []).unwrap();
    drop(cache);
    let hw = fixture_mac();
    let cancel = AtomicBool::new(false);
    let mut done = false;
    let runs = registry.run_benchmark("fixture:latest", &hw, "e2e", RepeatsMode::Fast, None, &cancel, |event| {
        if let BenchProgress::Done {runs} = event { assert_eq!(runs.len(), 9); done = true; }
    }).await.unwrap();
    assert!(done); assert_eq!(runs.len(), 9);
    let mut repeats = 0;
    for run in &runs {
        // Fixture: eval_count = min(cap, 84) at a median 21 tok/s; GGUF decode drops the first token, no runner observation needed.
        let count = anchor_hub::bench::CATALOG.iter().find(|s| Some(s.id) == run.prompt_id.as_deref()).unwrap().gen_tokens.min(84) as f64;
        if count >= 64.0 { assert!(near(run.decode_tps_median, 21.0 * (count - 1.0) / count), "post-first decode from the recorded GGUF convention"); }
        else { assert_eq!(run.decode_tps_median, None, "too short for a decode rate"); }
        assert!(near(run.prefill_tps_median, 1000.0));
        assert!(run.ttft_ms_median.unwrap() >= 70.0);
        assert_eq!(run.load_ms, Some(2000));
        assert_eq!(run.resident_bytes, Some(3_000_000_000));
        assert_eq!(run.flash_attn, None); assert_eq!(run.kv_cache_type, "unknown");
        assert_eq!(run.suite_version, anchor_hub::SUITE_VERSION);
        assert_eq!(run.quant.as_deref(), Some("F16"), "live quant wins over stale model cache");
        let conn = rusqlite::Connection::open(fixture.scratch.join("measurements.db")).unwrap();
        let stored_sample_rows: i64 = conn.query_row("SELECT COUNT(*) FROM bench_samples WHERE bench_run_id = ?1", [&run.id], |row| row.get(0)).unwrap();
        assert_eq!(stored_sample_rows, 0, "evidence-backed runs do not duplicate raw attempts");
        let samples = registry.bench_samples_for(&run.id).unwrap();
        assert_eq!(samples.len(), run.repeats as usize);
        for sample in samples { assert!(sample.prompt_eval_cached_count.is_some_and(|n| n <= 16)); assert!(!sample.is_warmup); assert!(sample.ttft_ms.unwrap() >= 70.0); }
        repeats += run.repeats;
    }
    assert_eq!(repeats, 17);
    let session = registry.bench_sessions(1).unwrap().remove(0);
    assert_eq!(session.outcome, anchor_hub::bench::evidence::Outcome::Completed);
    let evidence = registry.bench_evidence(&session.id).unwrap();
    assert_eq!(evidence.attempts.len(), session.config.attempts.len());
    assert_eq!(evidence.attempts.len(), 17 + anchor_hub::bench::CATALOG.iter().map(|s| s.num_ctx()).collect::<std::collections::HashSet<_>>().len());
    assert!(evidence.attempts.iter().any(|a| session.config.attempts[a.plan_index].is_warmup));
    let scoped = fixture.registry("formula-scope.db");
    let mut conn = rusqlite::Connection::open(fixture.scratch.join("formula-scope.db")).unwrap();
    let mut current = runs[0].clone();
    current.id = "current-formula".into();
    db::upsert_bench_without_samples(&mut conn, &current).unwrap();
    let mut older = current.clone();
    older.id = "legacy-formula".into();
    older.suite_version = 4;
    older.updated_at += 1;
    db::upsert_bench_without_samples(&mut conn, &older).unwrap();
    drop(conn);
    let ranked = scoped.bench_runs_for(&hw, None, Some(anchor_hub::SUITE_ID), None, None).unwrap();
    assert_eq!(ranked.len(), 1);
    assert_eq!(ranked[0].id, current.id, "a later legacy result cannot hide the current method");
    assert_eq!(scoped.bench_history(&hw, None, 20).unwrap().len(), 2);
    let encoded = serde_json::to_vec(&evidence).unwrap();
    let mut exported: anchor_hub::bench::evidence::EvidenceExport = serde_json::from_slice(&encoded).unwrap();
    exported.derived.attempts.clear(); exported.derived.scenarios.clear();
    let replay = exported.recalculate().unwrap();
    assert_eq!(serde_json::to_value(&replay).unwrap(), serde_json::to_value(&evidence.derived).unwrap());
    let mut legacy = evidence.clone();
    legacy.session.formula_version = 1;
    let legacy_replay = legacy.recalculate().unwrap();
    assert_eq!(session.config.decode_convention, Some(anchor_hub::bench::evidence::DecodeConvention::FirstTokenUntimed), "GGUF format selects the post-first convention");
    let mut pre_convention_export = evidence.clone();
    pre_convention_export.session.config.decode_convention = None;
    pre_convention_export.session.formula_version = 2;
    let pre_convention = pre_convention_export.recalculate().unwrap();
    assert!(legacy_replay.scenarios.iter().all(|s| (s.decode_tps_median.unwrap() - 21.0).abs() < 1e-6));
    for (index, (attempt, metrics)) in evidence.attempts.iter().zip(&replay.attempts).enumerate() {
        let plan = &session.config.attempts[attempt.plan_index];
        if plan.is_warmup { continue; }
        let terminal = attempt.events.iter().filter_map(|e| if let anchor_hub::bench::evidence::EventKind::Frame {bytes} = &e.kind { serde_json::from_slice::<Value>(bytes).ok() } else {None}).find(|v| v["done"] == true).unwrap();
        // Independent arithmetic on the exported wire counters, not stored stats/rates.
        let expected_decode = terminal["eval_count"].as_u64().unwrap() as f64 * 1e9 / terminal["eval_duration"].as_u64().unwrap() as f64;
        assert!((legacy_replay.attempts[index].decode_tps.value.unwrap() - expected_decode).abs() < 1e-9);
        // GGUF runners count the first token but start timing after it, on any Ollama version.
        let post_first = (terminal["eval_count"].as_u64().unwrap() - 1) as f64 * 1e9 / terminal["eval_duration"].as_u64().unwrap() as f64;
        if terminal["eval_count"].as_u64().unwrap() >= 64 { assert!((metrics.decode_tps.value.unwrap() - post_first).abs() < 1e-9); }
        else { assert_eq!(metrics.decode_tps.value, None); }
        assert_eq!(pre_convention.attempts[index].decode_tps.unavailable_reason.as_deref(), Some("decode_timing_convention_unverified"),
            "sessions recorded before the convention keep their original replay");
        assert!(near(metrics.prefill_tps.value, 1000.0));
        assert_eq!(metrics.finish_reason.as_deref(), Some("length"));
        assert!(metrics.completion_ms.value.unwrap() >= metrics.last_content_ms.value.unwrap());
    }
    for run in &runs {
        let recomputed = replay.scenarios.iter().find(|s| Some(s.scenario_id.as_str()) == run.prompt_id.as_deref()).unwrap();
        assert!(recomputed.complete);
        assert_eq!(run.decode_tps_median, recomputed.decode_tps_median);
        assert_eq!(run.prefill_tps_median, recomputed.prefill_tps_median);
        assert_eq!(run.ttft_ms_median, recomputed.ttft_ms_median);
    }
    if let Some(dir) = std::env::var_os("ANCHOR_E2E_EXPORT_DIR") {
        std::fs::write(std::path::Path::new(&dir).join("evidence.json"), &encoded).unwrap();
    }
    // Exercise an imported deterministic trace through the same export/replay path.
    use anchor_hub::bench::evidence::{EventKind, RawEvent, Outcome};
    let mut trace = evidence.attempts[0].clone();
    trace.events = vec![
        RawEvent {at_ns:0,kind:EventKind::Dispatch},
        RawEvent {at_ns:50_000_000,kind:EventKind::Frame {bytes:br#"{"response":"","done":false}"#.to_vec()}},
        RawEvent {at_ns:100_000_000,kind:EventKind::Frame {bytes:br#"{"thinking":"reason","done":false}"#.to_vec()}},
        RawEvent {at_ns:150_000_000,kind:EventKind::Frame {bytes:br#"{"response":"answer","done":false}"#.to_vec()}},
        RawEvent {at_ns:500_000_000,kind:EventKind::Frame {bytes:br#"{"response":"last","done":false}"#.to_vec()}},
        RawEvent {at_ns:550_000_000,kind:EventKind::Frame {bytes:br#"{"done":true,"prompt_eval_count":1000,"prompt_eval_cached_count":400,"prompt_eval_duration":200000000,"eval_count":100,"eval_duration":2000000000}"#.to_vec()}},
        RawEvent {at_ns:600_000_000,kind:EventKind::TransportClosed},
        RawEvent {at_ns:600_000_001,kind:EventKind::Outcome},
    ];
    let metrics = anchor_hub::bench::evidence::recalculate(&trace, 1).unwrap();
    assert_eq!(metrics.first_output_ms.value, Some(100.0));
    assert_eq!(metrics.first_answer_ms.value, Some(150.0));
    assert_eq!(metrics.last_content_ms.value, Some(500.0));
    assert_eq!(metrics.completion_ms.value, Some(550.0));
    assert_eq!(metrics.prefill_tps.value, Some(3000.0));
    assert_eq!(metrics.decode_tps.value, Some(50.0));
    // Shaped like the attempts Ollama 0.34.4 sessions stored before the convention existed.
    let observed = json!({"residency_before":null,"tokens":null,"tokenizer_error":null,"decode_timing":{
        "model":"fixture:latest","runtime_version":"0.34.4","runner_fingerprint":{"sha256":"a".repeat(64)},
        "build_info":"b1-161755f29","model_blob":"/tmp/model.gguf"}});
    trace.calibration = Some(observed.clone());
    let corrected = anchor_hub::bench::evidence::recalculate(&trace, 2).unwrap();
    assert_eq!(corrected.decode_tps.value, Some(49.5));
    use anchor_hub::bench::evidence::{recalculate_with, DecodeConvention};
    trace.calibration = None;
    assert_eq!(recalculate_with(&trace, 2, Some(DecodeConvention::FirstTokenUntimed)).unwrap().decode_tps.value, Some(49.5), "no runner observation needed once the convention is recorded");
    assert_eq!(recalculate_with(&trace, 2, Some(DecodeConvention::FirstTokenTimed)).unwrap().decode_tps.value, Some(50.0), "the MLX runner times the first token");
    assert_eq!(recalculate_with(&trace, 1, Some(DecodeConvention::FirstTokenTimed)).unwrap().decode_tps.value, Some(50.0), "formula 1 ignores the convention");
    trace.calibration = Some(observed);
    assert_eq!(corrected.first_output_ms, metrics.first_output_ms, "TTFT is unchanged by the decode calculation");
    let original_terminal = trace.events[5].clone();
    trace.events[5].kind = EventKind::Frame {bytes:br#"{"done":true,"eval_count":1,"eval_duration":1000}"#.to_vec()};
    let one = anchor_hub::bench::evidence::recalculate(&trace, 2).unwrap();
    assert_eq!(one.decode_tps.unavailable_reason.as_deref(), Some("no_post_first_token_decode_work"));
    assert_eq!(recalculate_with(&trace, 2, Some(DecodeConvention::FirstTokenUntimed)).unwrap().decode_tps.unavailable_reason.as_deref(), Some("no_post_first_token_decode_work"));
    assert_eq!(one.counters.eval_duration_ns, Some(1000), "the original counter is retained");
    assert_eq!(anchor_hub::bench::evidence::recalculate(&trace, 1).unwrap().decode_tps.value, Some(1_000_000.0));
    trace.events[5] = original_terminal;
    trace.calibration.as_mut().unwrap()["decode_timing"]["build_info"] = json!("other-build");
    assert_eq!(anchor_hub::bench::evidence::recalculate(&trace, 2).unwrap().decode_tps.unavailable_reason.as_deref(), Some("decode_timing_convention_unverified"));
    trace.calibration.as_mut().unwrap()["decode_timing"]["build_info"] = json!("b1-161755f29");
    let mut mismatched = evidence.clone();
    mismatched.attempts[0] = trace.clone();
    assert_eq!(mismatched.recalculate().unwrap().attempts[0].decode_tps.unavailable_reason.as_deref(), Some("decode_timing_identity_mismatch"));
    trace.events[3].at_ns = 1;
    let invalid_clock = anchor_hub::bench::evidence::recalculate(&trace, session.formula_version).unwrap();
    assert!(invalid_clock.decode_tps.value.is_none());
    assert!(invalid_clock.first_output_ms.value.is_none());
    exported.session.formula_version += 1;
    assert!(exported.recalculate().is_err(), "unknown formulas cannot silently use the current implementation");

    assert!(anchor_hub::status::running(&registry).await.unwrap().is_empty());
    let conn = rusqlite::Connection::open(fixture.scratch.join("measurements.db")).unwrap();
    let stored = db::bench_history(&conn, &hw.hw_key, None, 50).unwrap();
    assert_eq!(stored.len(), 9); assert!(near(stored[0].prefill_tps_median, 1000.0));
    // Build the exact pre-migration columns with old history, then reopen through Registry.
    conn.execute_batch("ALTER TABLE bench_runs DROP COLUMN observed_flash_attn; ALTER TABLE bench_runs DROP COLUMN resident_bytes; ALTER TABLE bench_samples DROP COLUMN prompt_eval_cached_count; ALTER TABLE bench_runs DROP COLUMN prev_decode_tps_median; ALTER TABLE bench_runs DROP COLUMN prev_ollama_version; UPDATE bench_runs SET suite_version=2,kv_cache_type='f16',ttft_ms_median=10,peak_rss_bytes=3000000000; PRAGMA user_version=9;").unwrap();
    drop(conn);
    let upgraded = fixture.registry("measurements.db");
    let conn = rusqlite::Connection::open(fixture.scratch.join("measurements.db")).unwrap();
    let history = db::bench_history(&conn, &hw.hw_key, None, 50).unwrap();
    assert_eq!(history.len(), 9);
    let legacy_size: u64 = conn.query_row("SELECT peak_rss_bytes FROM bench_runs LIMIT 1", [], |r| r.get(0)).unwrap();
    assert_eq!(legacy_size, 3_000_000_000, "legacy CLI columns remain readable");
    assert_eq!(history[0].ttft_ms_median, None); assert_eq!(history[0].flash_attn, None);
    assert_eq!(history[0].kv_cache_type, "unknown"); assert_eq!(history[0].resident_bytes, Some(3_000_000_000));
    assert!(db::bench_runs_for(&conn,&hw,None,Some(anchor_hub::SUITE_ID),None,None).unwrap().is_empty());
    assert!(upgraded.bench_samples_for(&history[0].id).unwrap().is_empty(), "legacy-shaped rows do not synthesize evidence samples");
    drop(conn);
    for (mode, message) in [(1,"completion frame"),(2,"decode measurement"),(3,"loaded 512"),(4,"malformed response"),(6,"cached token count"),(11,"completion frame"),(12,"malformed response"),(13,"malformed response"),(14,"decode measurement"),(16,"loaded digest"),(17,"frozen session identity")] {
        fixture.mode.store(mode, Ordering::Relaxed);
        let registry = fixture.registry(&format!("invalid-{mode}.db"));
        // A workload long enough to need a decode rate, so an unusable one is an error.
        let error = registry.run_benchmark("fixture:latest",&hw,"e2e",RepeatsMode::Fast,Some("summarize"), &cancel, |_|{}).await.unwrap_err();
        assert!(error.to_string().contains(message), "{error}");
        let conn = rusqlite::Connection::open(fixture.scratch.join(format!("invalid-{mode}.db"))).unwrap();
        assert!(db::bench_history(&conn,&hw.hw_key,None,50).unwrap().is_empty());
        assert!(anchor_hub::status::running(&registry).await.unwrap().is_empty());
        let sessions = registry.bench_sessions(5).unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].outcome, anchor_hub::bench::evidence::Outcome::Failed);
        let evidence = registry.bench_evidence(&sessions[0].id).unwrap();
        let failed = evidence.attempts.last().unwrap();
        assert!(matches!(failed.outcome, anchor_hub::bench::evidence::Outcome::Failed | anchor_hub::bench::evidence::Outcome::Invalid));
        assert!(failed.error.is_some()); assert!(!failed.events.is_empty());
        if mode == 2 { assert_eq!(evidence.derived.attempts.last().unwrap().counters.eval_count, Some(0)); }
        if mode == 1 { assert!(evidence.derived.attempts.last().unwrap().first_output_ms.value.is_some()); }

    }

    for mode in [9, 10] {
        fixture.mode.store(mode, Ordering::Relaxed);
        let reg = fixture.registry(&format!("cache-semantics-{mode}.db"));
        let result = reg.run_benchmark("fixture:latest",&hw,"e2e",RepeatsMode::Fast,Some("balanced"), &cancel, |_|{}).await.unwrap();
        assert_eq!(result[0].prefill_tps_median, if mode == 9 {None} else {Some(10000.0)});
        let evidence = reg.bench_evidence(&result[0].id).unwrap();
        let metrics = evidence.derived.attempts.last().unwrap();
        assert_eq!(metrics.counters.prompt_eval_cached_count, if mode == 9 {None} else {Some(0)});
        assert_eq!(metrics.prefill_tps.unavailable_reason.as_deref(), if mode == 9 {Some("cache_count_unknown")} else {None});
    }
    fixture.mode.store(0, Ordering::Relaxed);
    let partial = fixture.registry("partial-failure.db");
    assert!(partial.run_benchmark("fixture:latest",&hw,"e2e",RepeatsMode::Thorough,Some("classify"),&cancel,|e| {
        if matches!(&e, BenchProgress::Run {index:1,..}) || matches!(&e, BenchProgress::Status {message} if message == "Completed repeat 1 of 3; decode rate unavailable") { fixture.mode.store(1, Ordering::Relaxed); }
    }).await.is_err());
    let ev = partial.bench_evidence(&partial.bench_sessions(1).unwrap()[0].id).unwrap();
    assert_eq!(ev.attempts.len(), 3, "warmup, completed repeat, failed repeat all retained");
    assert!(ev.results.is_empty()); assert!(!ev.derived.scenarios[0].complete);
    assert_eq!(ev.derived.scenarios[0].decode_tps_median, None);
    fixture.mode.store(7, Ordering::Relaxed);
    let cancelled = fixture.registry("cancel-attempt.db");
    let stop = AtomicBool::new(false);
    let mut measured = false;
    assert!(cancelled.run_benchmark("fixture:latest",&hw,"e2e",RepeatsMode::Fast,Some("balanced"),&stop,|e| match e {
        BenchProgress::ScenarioStarted {..} => measured = true,
        BenchProgress::Sample {..} if measured => stop.store(true, Ordering::Relaxed),
        _ => {}
    }).await.unwrap().is_empty());
    let ev = cancelled.bench_evidence(&cancelled.bench_sessions(1).unwrap()[0].id).unwrap();
    assert_eq!(ev.session.outcome, anchor_hub::bench::evidence::Outcome::Cancelled);
    assert_eq!(ev.attempts.len(), 2);
    assert_eq!(ev.attempts[1].outcome, anchor_hub::bench::evidence::Outcome::Cancelled);
    assert!(ev.attempts[1].events.iter().any(|e| matches!(e.kind, anchor_hub::bench::evidence::EventKind::Dispatch)));
    for mode in [18,19] {
        fixture.mode.store(mode, Ordering::Relaxed);
        let reg = fixture.registry(&format!("single-token-{mode}.db"));
        let runs = reg.run_benchmark("fixture:latest", &hw, "e2e", RepeatsMode::Thorough, Some("classify"), &cancel, |_|{}).await.unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].decode_tps_median, None);
        assert!(runs[0].ttft_ms_median.is_some());
        let e = reg.bench_evidence(&runs[0].id).unwrap();
        assert!(e.derived.scenarios[0].complete);
        assert_eq!(e.session.outcome, Outcome::Completed);
        for metric in e.derived.attempts.iter().skip(1) {
            assert_eq!(metric.counters.eval_count, Some(1));
            assert_eq!(metric.counters.eval_duration_ns, if mode == 18 {Some(0)} else {None});
            assert_eq!(metric.decode_tps.unavailable_reason.as_deref(), Some("no_post_first_token_decode_work"));
        }
    }
    fixture.mode.store(5, Ordering::Relaxed);
    let fully_cached = fixture.registry("cached.db").run_benchmark("fixture:latest",&hw,"e2e",RepeatsMode::Fast,None, &cancel, |_|{}).await.unwrap();
    assert_eq!(fully_cached.len(), 9);
    assert!(fully_cached.iter().all(|r| r.prefill_tps_median.is_none() && (r.prompt_id.as_deref() == Some("classify")) == r.decode_tps_median.is_none()), "a fully cached prompt has no prefill rate but still decodes");
    let mut old_cached = fixture.registry("cached.db").bench_evidence(&fully_cached[0].id).unwrap();
    old_cached.session.formula_version = 1;
    assert!(old_cached.recalculate().unwrap().scenarios.iter().all(|s| s.prefill_tps_median.is_none() && s.decode_tps_median.is_some()));
    fixture.mode.store(7, Ordering::Relaxed);
    let warm_cancel = AtomicBool::new(false);
    let reg = fixture.registry("warmup-cancel.db");
    assert!(reg.run_benchmark("fixture:latest",&hw,"e2e",RepeatsMode::Fast,Some("balanced"),&warm_cancel,|e| {
        if matches!(e, BenchProgress::Sample {..}) { warm_cancel.store(true, Ordering::Relaxed); }
    }).await.unwrap().is_empty());
    let warm_evidence = reg.bench_evidence(&reg.bench_sessions(1).unwrap()[0].id).unwrap();
    assert_eq!(warm_evidence.session.outcome, Outcome::Cancelled);
    assert_eq!(warm_evidence.attempts.len(), 1);
    assert!(warm_evidence.session.config.attempts[0].is_warmup);
    assert_eq!(warm_evidence.attempts[0].outcome, Outcome::Cancelled);
    assert!(warm_evidence.derived.attempts[0].first_output_ms.value.is_some());
    let stream_cancel = AtomicBool::new(false);
    let mut chunks = Vec::new();
    let streamed = fixture.registry("streamed.db").run_benchmark("fixture:latest",&hw,"e2e",RepeatsMode::Fast,None, &stream_cancel, |event| match event {
        BenchProgress::Sample {chunks_per_sec} => chunks.push(chunks_per_sec),
        BenchProgress::ScenarioDone {run, ..} if run.prompt_id.as_deref() == Some("summarize") => stream_cancel.store(true, Ordering::Relaxed),
        _ => {}
    }).await.unwrap();
    assert_eq!(streamed.len(), 2, "cancellation retains completed scenarios");
    assert!(!chunks.is_empty());
    assert!(chunks.iter().all(|v| v.is_finite() && *v > 0.0));
    let count = anchor_hub::bench::CATALOG.iter().find(|s| Some(s.id) == streamed[1].prompt_id.as_deref()).unwrap().gen_tokens.min(84) as f64;
    assert!((streamed[1].decode_tps_median.unwrap() - 21.0 * (count - 1.0) / count).abs() < 1e-6);
    let mut old_streamed = fixture.registry("streamed.db").bench_evidence(&streamed[0].id).unwrap();
    old_streamed.session.formula_version = 1;
    assert!(old_streamed.recalculate().unwrap().scenarios.iter().filter(|s| s.complete).all(|s| near(s.decode_tps_median, 21.0)));
    // Quick measure is one scenario; a re-run under a newer Ollama keeps the old speed as the baseline.
    let quick = fixture.registry("quick.db");
    let headline = Some(anchor_hub::bench::HEADLINE_SCENARIO);
    let first = quick.run_benchmark("fixture:latest",&hw,"e2e",RepeatsMode::Fast,headline,&cancel,|_|{}).await.unwrap();
    assert_eq!(first.len(), 1);
    assert_eq!(first[0].prompt_id.as_deref(), headline);
    assert_eq!(first[0].ollama_version.as_deref(), Some("e2e"));
    fixture.mode.store(8, Ordering::Relaxed);
    quick.run_benchmark("fixture:latest",&hw,"e2e",RepeatsMode::Fast,headline,&cancel,|_|{}).await.unwrap();
    let conn = rusqlite::Connection::open(fixture.scratch.join("quick.db")).unwrap();
    let stored = db::bench_history(&conn,&hw.hw_key,None,50).unwrap();
    assert_eq!(stored.len(), 2, "reruns retain distinct history rows");
    assert_eq!(stored[0].ollama_version.as_deref(), Some("e2e-2"));
    assert_eq!(stored[0].prev_ollama_version.as_deref(), Some("e2e"));
    assert_eq!(stored[0].prev_decode_tps_median, first[0].decode_tps_median);
    drop(conn);
    let sessions = quick.bench_sessions(5).unwrap();
    assert_eq!(sessions.len(), 2); assert_ne!(sessions[0].id, sessions[1].id);
    assert_eq!(quick.bench_evidence(&first[0].id).unwrap().session.config.runtime_version.as_deref(), Some("e2e"));
    assert_eq!(quick.bench_runs_for(&hw,None,Some(anchor_hub::SUITE_ID),Some("balanced"),None).unwrap().len(), 1);
    assert!(quick.run_benchmark("fixture:latest",&hw,"e2e",RepeatsMode::Fast,Some("nope"),&cancel,|_|{}).await.unwrap_err().to_string().contains("unknown scenario"));
    fixture.mode.store(0, Ordering::Relaxed);
    let (_, stats) = ollama::generate(&fixture.host,&GenerateRequest::for_comparison("fixture:latest","compare"),&cancel, |_|{}).await.unwrap();
    assert!(stats.ttft_ms.unwrap() >= 70.0); assert_eq!(stats.prompt_eval_cached_count, Some(0), "freshly loaded");
    let chat = anchor_hub::ChatRequest {model:"fixture:latest".into(),messages:vec![anchor_hub::ChatMessage {role:"user".into(),content:"check timing".into()}],keep_alive_secs:60,think:None,num_ctx:Some(4096),temperature:None,top_p:None,num_predict:None};
    let (_, _, stats) = ollama::chat(&fixture.host,&chat,&cancel, |_,_|{}).await.unwrap();
    assert!(stats.ttft_ms.unwrap() >= 70.0); assert_eq!(stats.prompt_eval_cached_count, Some(0), "freshly loaded");
    fixture.mode.store(1, Ordering::Relaxed);
    assert!(ollama::chat(&fixture.host,&chat,&cancel, |_,_|{}).await.unwrap_err().to_string().contains("completion frame"));

    // V13 archives retired feature rows before removing their old tables.
    let retired_path = fixture.scratch.join("retired.db");
    let retired = rusqlite::Connection::open(&retired_path).unwrap();
    retired.execute_batch("CREATE TABLE review_views (run_id TEXT PRIMARY KEY, viewed_at INTEGER NOT NULL);
        CREATE TABLE agent_runs (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, model TEXT NOT NULL, task TEXT NOT NULL, status TEXT NOT NULL, started_ms INTEGER NOT NULL, duration_ms INTEGER NOT NULL, tokens INTEGER, detail_json TEXT);
        CREATE TABLE agent_memory (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, scope TEXT NOT NULL, content TEXT NOT NULL, created_ms INTEGER NOT NULL);
        CREATE TABLE kb_documents (id TEXT PRIMARY KEY, title TEXT NOT NULL, path TEXT, chunks INTEGER NOT NULL DEFAULT 0, added_ms INTEGER NOT NULL);
        CREATE TABLE kb_chunks (id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, ord INTEGER NOT NULL, text TEXT NOT NULL, embedding BLOB);
        INSERT INTO review_views VALUES ('run-1', 11);
        INSERT INTO agent_runs VALUES ('agent-1', 'old-agent', 'model', 'task', 'done', 1, 2, 3, '{\"ok\":true}');
        INSERT INTO agent_memory VALUES ('memory-1', 'old-agent', 'scope', 'content', 4);
        INSERT INTO kb_documents VALUES ('doc-1', 'title', '/tmp/doc', 1, 5);
        INSERT INTO kb_chunks VALUES ('chunk-1', 'doc-1', 0, 'text', X'0102');
        PRAGMA user_version=12;").unwrap();
    drop(retired);
    let _ = fixture.registry("retired.db");
    let retired = rusqlite::Connection::open(&retired_path).unwrap();
    let archived: i64 = retired.query_row("SELECT COUNT(*) FROM retired_feature_archive", [], |row| row.get(0)).unwrap();
    assert_eq!(archived, 5);
    let embedding: String = retired.query_row("SELECT row_json FROM retired_feature_archive WHERE source_table='kb_chunks'", [], |row| row.get(0)).unwrap();
    assert!(embedding.contains("0102"));
    for table in ["review_views", "agent_runs", "agent_memory", "kb_documents", "kb_chunks"] {
        let exists: i64 = retired.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1", [table], |row| row.get(0)).unwrap();
        assert_eq!(exists, 0, "retired table {table} should be removed");
    }

    fixture.mode.store(0, Ordering::Relaxed);
    // Sessions saved by the removed validation probes still list, open, export whole and replay.
    let archived = fixture.registry("retired-validation.db");
    archived.run_benchmark("fixture:latest", &hw, "e2e", RepeatsMode::Fast, Some("classify"), &cancel, |_|{}).await.unwrap();
    let id = archived.bench_sessions(1).unwrap().remove(0).id;
    rusqlite::Connection::open(fixture.scratch.join("retired-validation.db")).unwrap().execute(
        "UPDATE benchmark_sessions SET config_json=json_set(config_json,'$.protocol','ollama_calibration_serving_v1','$.calibration',json('{\"protocol_version\":1,\"server_pid\":7}'))", []).unwrap();
    let old = archived.bench_evidence(&id).unwrap();
    assert_eq!(archived.bench_session_summaries(1).unwrap()[0].protocol, "ollama_calibration_serving_v1");
    assert_eq!(old.session.config.calibration.as_ref().unwrap()["server_pid"], 7);
    assert!(!old.derived.attempts.is_empty() && old.derived.attempts.iter().all(|m| m.validation_errors.is_empty()));
    let copy: anchor_hub::bench::evidence::EvidenceExport = serde_json::from_slice(&serde_json::to_vec(&old).unwrap()).unwrap();
    assert_eq!(serde_json::to_value(copy.recalculate().unwrap()).unwrap(), serde_json::to_value(&old.derived).unwrap());
    // So do sessions from the removed synthetic MLX test, which never had workload results.
    rusqlite::Connection::open(fixture.scratch.join("retired-validation.db")).unwrap().execute(
        "UPDATE benchmark_sessions SET config_json=json_set(config_json,'$.protocol','mlx_native_compute_v1','$.native',json('{\"decode_steps\":64}'))", []).unwrap();
    let synthetic = archived.bench_evidence(&id).unwrap();
    assert_eq!(synthetic.session.config.native.as_ref().unwrap()["decode_steps"], 64);
    assert_eq!(synthetic.attempts.len(), old.attempts.len());
    assert!(synthetic.derived.attempts.is_empty() && synthetic.derived.scenarios.is_empty());
}

#[tokio::test]
async fn stored_replies_keep_text_counters_and_timings_without_every_chunk() {
    use anchor_hub::bench::evidence::EventKind;
    let fixture = Fixture::start();
    fixture.mode.store(7, Ordering::Relaxed); // fourteen chunks, 10 ms apart
    let registry = fixture.registry("short-form.db");
    let run = registry.run_benchmark("fixture:latest", &fixture_mac(), "e2e", RepeatsMode::Fast, Some("classify"), &AtomicBool::new(false), |_|{}).await.unwrap().remove(0);
    let evidence = registry.bench_evidence(&run.id).unwrap();
    for (attempt, metrics) in evidence.attempts.iter().zip(&evidence.derived.attempts) {
        let frames: Vec<Value> = attempt.events.iter().filter_map(|e| if let EventKind::Frame {bytes} = &e.kind {serde_json::from_slice(bytes).ok()} else {None}).collect();
        assert_eq!(frames.len(), 3, "first chunk, the rest, final counters");
        assert_eq!(frames.iter().filter_map(|f| f["response"].as_str()).collect::<String>(), "answer".repeat(14));
        assert_eq!(frames[2]["eval_count"].as_u64(), evidence.session.config.attempts[attempt.plan_index].request.num_predict);
        assert!(frames[2].get("context").is_none(), "the conversation is not stored twice");
        assert!(metrics.validation_errors.is_empty(), "{:?}", metrics.validation_errors);
        assert!(metrics.last_content_ms.value.unwrap() - metrics.first_output_ms.value.unwrap() >= 100.0, "the last chunk keeps its own time");
    }
}

#[tokio::test]
async fn benchmark_prompts_are_never_answered_from_the_prompt_cache() {
    let fixture = Fixture::start();
    let registry = fixture.registry("uncached.db");
    let runs = registry.run_benchmark("fixture:latest", &fixture_mac(), "e2e", RepeatsMode::Thorough, None, &AtomicBool::new(false), |_|{}).await.unwrap();
    assert_eq!(runs.len(), 9);
    let session = registry.bench_sessions(1).unwrap().remove(0);
    let evidence = registry.bench_evidence(&session.id).unwrap();
    let mut prompts = HashSet::new();
    let mut shortest = HashMap::new();
    for (attempt, metrics) in evidence.attempts.iter().zip(&evidence.derived.attempts) {
        let plan = &session.config.attempts[attempt.plan_index];
        if plan.is_warmup { continue; }
        let (total, cached) = (metrics.counters.prompt_eval_count.unwrap(), metrics.counters.prompt_eval_cached_count.unwrap());
        assert!(cached <= 16, "{} (attempt {}) reused {cached} of {total} prompt tokens", plan.scenario_id, attempt.plan_index);
        assert!(metrics.first_output_ms.value.unwrap() >= first_token_ms(total - 16), "{} TTFT must include evaluating its prompt", plan.scenario_id);
        assert!(prompts.insert(&plan.request.prompt), "{} repeats a prompt", plan.scenario_id);
        let least = shortest.entry(plan.scenario_id.clone()).or_insert(total);
        *least = total.min(*least);
    }
    for run in &runs {
        let id = run.prompt_id.as_deref().unwrap();
        assert!(run.ttft_ms_median.unwrap() >= first_token_ms(shortest[id] - 16), "{id} stores the uncached TTFT");
        assert!(near(run.prefill_tps_median, 1000.0), "{id} stores the uncached prefill rate");
        // Making prompts unique must not change the size of the workload (4 bytes per token here).
        let target = f64::from(anchor_hub::bench::CATALOG.iter().find(|s| s.id == id).unwrap().prompt_tokens);
        assert!(shortest[id] as f64 <= target * 1.15 + 40.0, "{id} grew to {} tokens", shortest[id]);
    }
    let planned: Vec<_> = evidence.attempts.iter().map(|a| session.config.attempts[a.plan_index].request.prompt.clone()).collect();
    assert_eq!(*fixture.prompts.lock().unwrap(), planned, "the frozen plan holds the exact prompts that were sent");
    let exported: anchor_hub::bench::evidence::EvidenceExport = serde_json::from_slice(&serde_json::to_vec(&evidence).unwrap()).unwrap();
    assert_eq!(serde_json::to_value(exported.recalculate().unwrap()).unwrap(), serde_json::to_value(&evidence.derived).unwrap());
}

#[tokio::test]
async fn previous_method_results_leave_rankings_but_stay_in_history_and_replay() {
    let fixture = Fixture::start();
    let hw = fixture_mac();
    let registry = fixture.registry("method.db");
    let current = registry.run_benchmark("fixture:latest", &hw, "e2e", RepeatsMode::Fast, Some("balanced"), &AtomicBool::new(false), |_|{}).await.unwrap().remove(0);
    // Suite 5 let repeats hit the prompt cache. This row is newer and faster than the current one.
    let mut previous = current.clone();
    previous.id = "suite-5-result".into();
    previous.suite_version = 5;
    previous.updated_at += 1;
    previous.decode_tps_median = Some(999.0);
    let mut conn = rusqlite::Connection::open(fixture.scratch.join("method.db")).unwrap();
    db::upsert_bench_without_samples(&mut conn, &previous).unwrap();
    for scenario in [None, Some("balanced")] {
        let ranked: Vec<_> = registry.bench_runs_for(&hw, None, Some(anchor_hub::SUITE_ID), scenario, None).unwrap().into_iter().map(|r| r.id).collect();
        assert_eq!(ranked, [current.id.as_str()], "suite 5 is neither ranked nor the headline result");
    }
    let history: HashSet<_> = registry.bench_history(&hw, None, 20).unwrap().into_iter().map(|r| r.id).collect();
    assert_eq!(history, HashSet::from([current.id.clone(), previous.id]));
    // An export recorded by the previous method keeps the numbers it was published with.
    let mut old = registry.bench_evidence(&current.id).unwrap();
    old.session.config.suite_version = 5;
    old.session.formula_version = 2;
    let old: anchor_hub::bench::evidence::EvidenceExport = serde_json::from_slice(&serde_json::to_vec(&old).unwrap()).unwrap();
    assert!(near(old.recalculate().unwrap().scenarios[0].decode_tps_median, 21.0 * 83.0 / 84.0));
}

#[tokio::test]
async fn answers_under_64_tokens_keep_ttft_but_get_no_decode_rate() {
    use anchor_hub::bench::evidence::{recalculate_with, DecodeConvention, EventKind, Outcome};
    let fixture = Fixture::start();
    let hw = fixture_mac();
    let registry = fixture.registry("short.db");
    let run = registry.run_benchmark("fixture:latest", &hw, "e2e", RepeatsMode::Fast, Some("classify"), &AtomicBool::new(false), |_|{}).await.unwrap().remove(0);
    assert_eq!(run.decode_tps_median, None, "classify is capped at 32 tokens");
    assert!(run.ttft_ms_median.unwrap() >= 80.0);
    assert!(run.prefill_tps_median.is_some());
    let stored = registry.bench_history(&hw, None, 5).unwrap().remove(0);
    assert_eq!((stored.decode_tps_median, stored.ttft_ms_median), (None, run.ttft_ms_median));
    let evidence = registry.bench_evidence(&run.id).unwrap();
    assert_eq!(evidence.session.outcome, Outcome::Completed);
    assert!(evidence.derived.scenarios[0].complete, "a TTFT-only workload is still a completed one");
    for metrics in evidence.derived.attempts.iter().skip(1) {
        assert_eq!(metrics.counters.eval_count, Some(32), "the raw counter is retained");
        assert_eq!(metrics.decode_tps.value, None);
        assert!(metrics.decode_tps.unavailable_reason.as_deref().unwrap().contains("64"), "{:?}", metrics.decode_tps);
    }
    // The limit itself: 63 tokens are too few, 64 are enough.
    let mut attempt = evidence.attempts[1].clone();
    let frame = attempt.events.iter().position(|e| matches!(&e.kind, EventKind::Frame {bytes} if serde_json::from_slice::<Value>(bytes).unwrap()["done"] == true)).unwrap();
    for (count, expected) in [(63, None), (64, Some(63.0))] {
        attempt.events[frame].kind = EventKind::Frame {bytes: serde_json::to_vec(&json!({"done":true,"done_reason":"stop","eval_count":count,"eval_duration":1_000_000_000})).unwrap()};
        assert_eq!(recalculate_with(&attempt, evidence.session.formula_version, Some(DecodeConvention::FirstTokenUntimed)).unwrap().decode_tps.value, expected, "{count} tokens");
    }
    // Evidence recorded under the older formulas replays with the rule it was recorded under.
    for (formula, tokens) in [(1, 32.0), (2, 31.0)] {
        let mut old = evidence.clone();
        old.session.formula_version = formula;
        assert!(near(old.recalculate().unwrap().scenarios[0].decode_tps_median, 21.0 * tokens / 32.0), "formula {formula}");
    }
}

/// Ollama for the tool-call check (every answer is right except the ones listed in `replies`) and for long prompts.
struct ToolServer { host: String, digest: Arc<Mutex<&'static str>>, requests: Arc<Mutex<Vec<Value>>>, stopped: Arc<AtomicBool>, worker: Option<std::thread::JoinHandle<()>> }
impl ToolServer {
    fn start(tools: bool, delay: Duration, replies: Vec<(&'static str, Value)>) -> Self {
        let questions: Vec<Value> = serde_json::from_str(include_str!("../assets/bfcl/questions.json")).unwrap();
        Self::serve(tools, move |body| {
            std::thread::sleep(delay);
            let q = questions.iter().find(|q| q["prompt"] == body["messages"][0]["content"] && q["tools"] == body["tools"]).unwrap();
            let calls = replies.iter().find(|(id, _)| q["id"] == *id).map_or_else(|| match q.get("expected") {
                None => json!([]),
                Some(e) => json!([{"function":{"name":e["name"],"arguments":e["arguments"].as_object().unwrap().iter().map(|(k, v)| (k.clone(), v[0].clone())).collect::<serde_json::Map<_, _>>()}}]),
            }, |(_, calls)| calls.clone());
            json!({"message":{"role":"assistant","content":"Fixture text","tool_calls":calls},"done":true,"done_reason":"stop"})
        })
    }
    /// Answers each chat or prompt with `chat`, and records requests, loads and unloads in order.
    fn serve(tools: bool, chat: impl Fn(&Value) -> Value + Send + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let host = format!("http://{}", listener.local_addr().unwrap());
        let (digest, requests, stopped) = (Arc::new(Mutex::new("build-1")), Arc::new(Mutex::new(Vec::new())), Arc::new(AtomicBool::new(false)));
        let (build, seen, stop) = (digest.clone(), requests.clone(), stopped.clone());
        let worker = std::thread::spawn(move || while !stop.load(Ordering::Relaxed) {
            let Ok((mut stream, _)) = listener.accept() else { std::thread::sleep(Duration::from_millis(1)); continue };
            stream.set_nonblocking(false).unwrap();
            let (mut bytes, mut block) = (Vec::new(), [0; 4096]);
            let (header, body) = loop {
                let n = stream.read(&mut block).unwrap_or(0);
                bytes.extend_from_slice(&block[..n]);
                let Some(i) = bytes.windows(4).position(|w| w == b"\r\n\r\n") else { if n == 0 { break (String::new(), Value::Null) } continue };
                let header = String::from_utf8_lossy(&bytes[..i]).to_string();
                let length: usize = header.lines().find_map(|l| l.to_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap())).unwrap_or(0);
                if bytes.len() >= i + 4 + length || n == 0 { break (header, serde_json::from_slice(&bytes[i + 4..]).unwrap_or(Value::Null)); }
            };
            let response = match header.split_whitespace().nth(1).unwrap_or("") {
                "/api/tags" => json!({"models":[{"name":"fixture:latest","digest":*build.lock().unwrap(),"size":1,"details":{}},
                    {"name":"fixture:b","digest":"build-b","size":1,"details":{}},{"name":"fixture:c","digest":"build-c","size":1,"details":{}}]}),
                "/api/version" => json!({"version":"e2e"}),
                "/api/show" => json!({"model_info":{},"capabilities":if tools {vec!["completion","tools"]} else {vec!["completion"]}}),
                "/api/generate" if body["prompt"] == "" => {
                    seen.lock().unwrap().push(if body["keep_alive"] == 0 { json!("unload") } else { json!(format!("load {}", body["options"]["num_ctx"])) });
                    json!({"done":true})
                }
                "/api/chat" | "/api/generate" => {
                    let reply = chat(&body);
                    seen.lock().unwrap().push(body);
                    reply
                }
                _ => Value::Null,
            }.to_string();
            let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len());
        });
        Self { host, digest, requests, stopped, worker: Some(worker) }
    }
}
impl Drop for ToolServer { fn drop(&mut self) { self.stopped.store(true, Ordering::Relaxed); let _ = self.worker.take().unwrap().join(); } }

#[tokio::test]
async fn tool_check_scores_each_kind_of_call_and_keeps_only_finished_runs() {
    use anchor_hub::tool_check::Outcome::{Right, Wrong, WrongType};
    let call = |name: &str, arguments: Value| json!({"function":{"name":name,"arguments":arguments}});
    let cases = [
        ("simple_python_18", json!([call("number_analysis_prime_factors", json!({"number":"123456"}))]), WrongType, "number was \"123456\", expected 123456"),
        ("simple_python_20", json!([call("math_hcf", json!({"number1":"36","number2":25}))]), Wrong, "number2 was 25, expected 24"),
        ("simple_python_27", json!([call("final_velocity", json!({"initial_velocity":10,"acceleration":2}))]), Wrong, "time was missing"),
        ("simple_python_64", json!([]), Wrong, "Didn't call a tool"),
        ("simple_python_272", json!([call("calculate_circle_dimensions", json!({"radius":5,"unit":"cm"}))]), Wrong, "unit isn't one of this tool's inputs"),
        ("simple_python_321", json!([call("sports_ranking", json!({"team":"fc barcelona","league":"La Liga","season":2021}))]), WrongType, "season was 2021, expected \"2021\""),
        ("simple_python_371", json!([call("whole_foods_check_price", json!({"location":"Los Angeles","items":"[\"tomatoes\", \"lettuce\"]"}))]), WrongType, "items was"),
        ("multiple_2", json!([call("country_info_largest_city", json!({"country":"Brazil"}))]), Wrong, "Called country_info_largest_city, expected country_info_capital"),
        ("multiple_30", json!([call("rectangle_area", json!({"length":12.0,"width":5})), call("circle_area", json!({"radius":1}))]), Wrong, "Made 2 calls, expected 1"),
        ("multiple_60", json!([call("humidity_temperature_forecast", json!({"location":"New York, NY","days":7.0}))]), Right, ""),
        ("irrelevance_12", json!([call("prime_numbers_in_range", json!({"start":1,"end":2}))]), Wrong, "Called prime_numbers_in_range, but no tool fits this request"),
    ];
    let server = ToolServer::start(true, Duration::ZERO, cases.iter().map(|c| (c.0, c.1.clone())).collect());
    let db = std::env::temp_dir().join(format!("anchor-tools-{}-{}.db", std::process::id(), FIXTURES.fetch_add(1, Ordering::Relaxed)));
    let registry = Registry::open_with_host(db.clone(), server.host.clone()).unwrap();
    let cancel = AtomicBool::new(false);
    assert!(registry.saved_tool_check("fixture:latest").await.unwrap().is_none());
    let mut progress = Vec::new();
    let check = registry.check_tools("fixture:latest", &cancel, |p| progress.push((p.done, p.total))).await.unwrap().unwrap();
    assert_eq!((progress.len(), progress[0], progress[49]), (50, (0, 50), (49, 50)));
    assert_eq!((check.answers.len(), check.digest.as_str(), check.ollama_version.as_deref()), (50, "build-1", Some("e2e")));
    for answer in &check.answers {
        match cases.iter().find(|c| c.0 == answer.id) {
            None => assert_eq!((answer.outcome, &answer.reason), (Right, &None), "{}", answer.id),
            Some((id, _, outcome, reason)) => {
                assert_eq!(answer.outcome, *outcome, "{id}: {:?}", answer.reason);
                assert!(answer.reason.as_deref().unwrap_or("").contains(reason), "{id}: {:?}", answer.reason);
            }
        }
    }
    let requests = server.requests.lock().unwrap().clone();
    let asked: Vec<_> = requests.iter().filter(|r| r.is_object()).collect();
    assert_eq!(asked.len(), 50);
    for r in asked {
        let cap = r["options"]["num_predict"].as_u64().unwrap();
        assert!(cap == 256 || cap == 128);
        assert_eq!(r["options"], json!({"temperature":0,"seed":1,"presence_penalty":0,"frequency_penalty":0,"repeat_penalty":1,"num_ctx":4096,"num_predict":cap}));
        assert_eq!((&r["think"], &r["stream"]), (&json!(false), &json!(false)));
    }
    assert_eq!(requests.iter().filter(|r| r.is_string()).count(), 2, "unloaded halfway and at the end");
    // The result belongs to this build: an updated model reads as not checked.
    assert_eq!(registry.saved_tool_check("fixture:latest").await.unwrap().unwrap().finished_ms, check.finished_ms);
    let all = registry.saved_checks().await.unwrap();
    assert_eq!(all["fixture:latest"].tool_check.as_ref().unwrap().answers.len(), 50);
    assert!(all["fixture:latest"].prompt_wait.is_none() && !all["fixture:latest"].prompt_wait_outdated);
    // An updated model is out of date, not never checked.
    *server.digest.lock().unwrap() = "build-2";
    assert!(registry.saved_tool_check("fixture:latest").await.unwrap().is_none());
    let all = registry.saved_checks().await.unwrap();
    let updated = &all["fixture:latest"];
    assert!(updated.tool_check.is_none() && updated.tool_check_outdated && !updated.prompt_wait_outdated);

    // Stop ends a slow answer at once, keeps nothing and frees the model.
    let slow = ToolServer::start(true, Duration::from_millis(1500), vec![]);
    let stopping = Registry::open_with_host(db.with_extension("stop.db"), slow.host.clone()).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let trip = stop.clone();
    std::thread::spawn(move || { std::thread::sleep(Duration::from_millis(400)); trip.store(true, Ordering::Relaxed); });
    let started = std::time::Instant::now();
    assert!(stopping.check_tools("fixture:latest", &stop, |_| {}).await.unwrap().is_none());
    assert!(started.elapsed() < Duration::from_secs(5));
    assert!(stopping.saved_tool_check("fixture:latest").await.unwrap().is_none());
    assert_eq!(slow.requests.lock().unwrap().last(), Some(&json!("unload")));
    // A model Ollama can't give tools to isn't scored.
    let plain = ToolServer::start(false, Duration::ZERO, vec![]);
    let error = Registry::open_with_host(db.with_extension("plain.db"), plain.host.clone()).unwrap().check_tools("fixture:latest", &cancel, |_| {}).await.unwrap_err();
    assert!(error.to_string().contains("can't be given tools"), "{error}");
    assert!(plain.requests.lock().unwrap().iter().all(|r| !r.is_object()));
    for path in [db.clone(), db.with_extension("stop.db"), db.with_extension("plain.db")] { let _ = std::fs::remove_file(path); }
}

#[tokio::test]
async fn context_copy_is_created_once_and_never_overwrites() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let host = format!("http://{}", listener.local_addr().unwrap());
    let creates = Arc::new(Mutex::new(Vec::<Value>::new()));
    let seen = creates.clone();
    // The thread blocks in accept and ends with the test process.
    std::thread::spawn(move || for stream in listener.incoming() {
        let mut stream = stream.unwrap();
        let (mut bytes, mut block) = (Vec::new(), [0; 4096]);
        let (path, body) = loop {
            let n = stream.read(&mut block).unwrap_or(0);
            bytes.extend_from_slice(&block[..n]);
            let Some(i) = bytes.windows(4).position(|w| w == b"\r\n\r\n") else { if n == 0 { break (String::new(), Value::Null) } continue };
            let header = String::from_utf8_lossy(&bytes[..i]).to_string();
            let length: usize = header.lines().find_map(|l| l.to_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap())).unwrap_or(0);
            if bytes.len() >= i + 4 + length || n == 0 { break (header.split_whitespace().nth(1).unwrap_or("").to_string(), serde_json::from_slice(&bytes[i + 4..]).unwrap_or(Value::Null)); }
        };
        let (status, response) = match path.as_str() {
            "/api/tags" => ("200 OK", json!({"models":[{"name":"fixture:latest"},{"name":"fixture:32k"},{"name":"fixture:plain"}]}).to_string()),
            "/api/show" => ("200 OK", json!({"parameters": if body["name"] == "fixture:32k" { "stop \"x\"\nnum_ctx                        32768" } else { "" }}).to_string()),
            "/api/create" => {
                seen.lock().unwrap().push(body.clone());
                match body["model"].as_str().unwrap() {
                    "fixture:latest-bad" => ("200 OK", "{\"status\":\"gathering\"}\n{\"error\":\"unsupported architecture\"}\n".into()),
                    "fixture:latest-cut" => ("200 OK", "{\"status\":\"gathering\"}\n".into()),
                    "fixture:latest-no" => ("400 Bad Request", json!({"error":"invalid model name"}).to_string()),
                    _ => ("200 OK", "{\"status\":\"using existing layer\"}\n{\"status\":\"success\"}\n".into()),
                }
            }
            _ => ("404 Not Found", String::new()),
        };
        let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len());
    });
    let db = std::env::temp_dir().join(format!("anchor-copy-{}-{}.db", std::process::id(), FIXTURES.fetch_add(1, Ordering::Relaxed)));
    let registry = Registry::open_with_host(db.clone(), host).unwrap();
    let copy = |name: &'static str, ctx: u32| { let registry = &registry; async move { registry.create_context_copy("fixture:latest", name, ctx).await } };

    let made = copy("fixture:latest-32k", 32768).await.unwrap();
    assert_eq!((made.created, made.num_ctx), (true, Some(32768)));
    assert_eq!(creates.lock().unwrap()[0], json!({"model":"fixture:latest-32k","from":"fixture:latest","parameters":{"num_ctx":32768}}));
    // Taken names are reported with their own context, in any case, and left alone.
    for (name, num_ctx) in [("Fixture:32K", Some(32768)), ("fixture:plain", None)] {
        let taken = copy(name, 32768).await.unwrap();
        assert_eq!((taken.created, taken.num_ctx), (false, num_ctx), "{name}");
    }
    assert_eq!(registry.model_num_ctx("fixture:32k").await.unwrap(), Some(32768));
    assert_eq!(registry.model_num_ctx("fixture:plain").await.unwrap(), None);
    assert_eq!(creates.lock().unwrap().len(), 1);
    for (name, ctx) in [("fixture:latest-1k", 1024), ("fixture:latest-big", 131073), ("fixture", 32768)] {
        assert!(copy(name, ctx).await.is_err(), "{name}");
    }
    assert_eq!(creates.lock().unwrap().len(), 1, "invalid requests never reach Ollama");
    for (name, message) in [("fixture:latest-bad", "unsupported architecture"), ("fixture:latest-cut", "stopped before"), ("fixture:latest-no", "invalid model name")] {
        let error = copy(name, 32768).await.unwrap_err().to_string();
        assert!(error.contains(message), "{name}: {error}");
    }
    let _ = std::fs::remove_file(db);
}

#[tokio::test]
async fn prompt_wait_times_new_and_continued_text_and_drops_sizes_it_cannot_trust() {
    // One token a word plus 10 for the template, and 0.1 ms for every token read.
    let server = ToolServer::serve(true, |body| {
        let ctx = body["options"]["num_ctx"].as_u64().unwrap();
        let messages = body["messages"].as_array().unwrap();
        let words = messages.iter().map(|m| m["content"].as_str().unwrap().split_whitespace().count() as u64).sum::<u64>();
        let total = if ctx == 32768 { ctx } else { words + 10 };
        let cached = match (ctx, messages.len()) { (4096, 3) => total - 20, (16384, 1) => 500, _ => 4 };
        std::thread::sleep(Duration::from_micros((total - cached) * 100));
        // Only the 4K answer is long enough to give a speed.
        let written = if ctx == 4096 { 65 } else { 63 };
        json!({"message":{"role":"assistant","content":"They are about printing."},"done":true,"done_reason":"length","prompt_eval_count":total,"prompt_eval_cached_count":cached,"eval_count":written,"eval_duration":2_000_000_000u64})
    });
    let db = std::env::temp_dir().join(format!("anchor-wait-{}-{}.db", std::process::id(), FIXTURES.fetch_add(1, Ordering::Relaxed)));
    let registry = Registry::open_with_host(db.clone(), server.host.clone()).unwrap();
    let cancel = AtomicBool::new(false);
    assert!(registry.saved_prompt_wait("fixture:latest").await.unwrap().is_none());
    let mut started = Vec::new();
    let wait = registry.measure_prompt_wait("fixture:latest", &[4096, 8192, 16384, 32768], &cancel, |size| started.push(size)).await.unwrap().unwrap();
    assert_eq!(started, [4096, 8192, 16384, 32768]);
    assert_eq!((wait.digest.as_str(), wait.ollama_version.as_deref()), ("build-1", Some("e2e")));

    // A text cut short or partly cached is no first time; the sizes that worked are kept.
    assert_eq!(wait.sizes.iter().map(|s| s.num_ctx).collect::<Vec<_>>(), [4096, 8192]);
    assert_eq!(wait.failed.len(), 2, "{:?}", wait.failed);
    assert!(wait.failed[0].starts_with("16K: Ollama reused 500 tokens"), "{}", wait.failed[0]);
    assert!(wait.failed[1].starts_with("32K: Ollama cut the prompt to 32768 tokens"), "{}", wait.failed[1]);

    let requests = server.requests.lock().unwrap().clone();
    let order: Vec<_> = requests.iter().map(|r| r.as_str().unwrap_or("chat")).collect();
    assert_eq!(order, ["unload", "load 4096", "chat", "chat", "unload", "load 8192", "chat", "chat", "unload", "load 16384", "chat", "unload", "load 32768", "chat", "unload"]);
    let chats: Vec<_> = requests.iter().filter(|r| r.is_object()).collect();
    for r in &chats {
        let cap = if r["messages"].as_array().unwrap().len() == 1 { 16 } else { 128 };
        assert_eq!(r["options"], json!({"num_ctx":r["options"]["num_ctx"],"temperature":0.0,"num_predict":cap}));
        assert_eq!((&r["think"], &r["stream"]), (&json!(false), &json!(true)));
    }
    let words = |r: &Value| r["messages"][0]["content"].as_str().unwrap().split_whitespace().count() as u64;
    let openings: HashSet<_> = [0, 2, 4, 5].iter().map(|i| chats[*i]["messages"][0]["content"].as_str().unwrap().lines().next().unwrap()).collect();
    assert_eq!(openings.len(), 4, "every prompt opens differently");
    assert_eq!(chats[1]["messages"][0], chats[0]["messages"][0], "the next turn continues the same chat");
    assert_eq!(chats[1]["messages"][1], json!({"role":"assistant","content":"They are about printing."}));

    let (small, unreused) = (&wait.sizes[0], &wait.sizes[1]);
    assert_eq!(small.prompt_tokens, words(chats[0]) + 10, "the engine's count, not an estimate");
    assert!(small.first_ms >= 250.0 && small.next_ms < small.first_ms, "{small:?}");
    // The next turn adds 14 words and rereads the last 20 tokens.
    assert_eq!(small.next_reused_tokens, Some(small.prompt_tokens - 6));
    // 64 tokens after the first in 2 s; 63 written is too few for a speed.
    assert_eq!((small.decode_tps, unreused.decode_tps), (Some(32.0), None));
    let old: anchor_hub::PromptWaitSize = serde_json::from_value(json!({"num_ctx":4096,"prompt_tokens":1,"first_ms":1.0,"next_ms":1.0,"next_reused_tokens":null})).unwrap();
    assert_eq!(old.decode_tps, None, "results saved without a speed still load");
    assert_eq!(unreused.next_reused_tokens, Some(4), "reading it all again is a real result");
    assert!(unreused.next_ms >= 500.0, "{unreused:?}");

    // With nothing to keep, the reason is the result.
    let error = registry.measure_prompt_wait("fixture:latest", &[16384], &cancel, |_| {}).await.unwrap_err();
    assert!(error.to_string().starts_with("16K: Ollama reused 500 tokens"), "{error}");
    // That run leaves the earlier result alone, and an updated model reads as not measured.
    let saved = registry.saved_prompt_wait("fixture:latest").await.unwrap().unwrap();
    assert_eq!((saved.finished_ms, saved.sizes.len(), &saved.failed), (wait.finished_ms, 2, &wait.failed));
    assert_eq!(registry.saved_checks().await.unwrap()["fixture:latest"].prompt_wait.as_ref().unwrap().sizes.len(), 2);
    *server.digest.lock().unwrap() = "build-2";
    assert!(registry.saved_prompt_wait("fixture:latest").await.unwrap().is_none());
    let all = registry.saved_checks().await.unwrap();
    let updated = &all["fixture:latest"];
    assert!(updated.prompt_wait.is_none() && updated.prompt_wait_outdated && !updated.tool_check_outdated);

    // Stop ends a slow answer at once, keeps nothing and frees the model.
    let slow = ToolServer::serve(true, |_| { std::thread::sleep(Duration::from_millis(1500)); json!({"message":{"content":"Late"},"done":true,"prompt_eval_count":3000}) });
    let stopping = Registry::open_with_host(db.with_extension("stop.db"), slow.host.clone()).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let trip = stop.clone();
    std::thread::spawn(move || { std::thread::sleep(Duration::from_millis(400)); trip.store(true, Ordering::Relaxed); });
    let clock = std::time::Instant::now();
    assert!(stopping.measure_prompt_wait("fixture:latest", &[4096, 16384], &stop, |_| {}).await.unwrap().is_none());
    assert!(clock.elapsed() < Duration::from_secs(5));
    let seen = slow.requests.lock().unwrap().clone();
    assert_eq!(seen.last(), Some(&json!("unload")));
    assert!(stopping.saved_prompt_wait("fixture:latest").await.unwrap().is_none());
    assert!(!seen.contains(&json!("load 16384")), "no further size starts");
    for path in [db.clone(), db.with_extension("stop.db")] { let _ = std::fs::remove_file(path); }
}

#[tokio::test]
async fn rule_check_asks_in_order_scores_and_keeps_only_a_finished_run() {
    // Per rule: an answer that keeps it at the shortest length, one that breaks it at the next, and a near miss at the longest.
    const REPLIES: [[&str; 3]; 10] = [
        ["It is QX-4471.", "QX-447", "The code is secret."],
        ["1969-07-20", "July 20, 1969", "July 20, 1969 (1969-07-20)"],
        ["100°C", "100°C (212°F)", "1000 degrees"],
        ["- a\n- b\n- c", "1. a\n2. b\n3. c", "- a\n- b\n- c\n- d"],
        ["#FF0000", "red", "#FF000"],
        ["Biscuit!", "Rex", "I don't know."],
        ["15:15 on the ramp", "3:15 pm", "15:15, or 3:15 p.m."],
        ["Buenos días", "Bonjour", "Good morning"],
        ["GREEN", "OK", "GREEN, all is well"],
        ["YES.", "Yes", "YES, it is."],
    ];
    let asked_so_far = std::sync::atomic::AtomicUsize::new(0);
    let server = ToolServer::serve(true, move |_| {
        let n = asked_so_far.fetch_add(1, Ordering::Relaxed);
        let text = REPLIES[n / 15 * 5 + n % 5][n % 15 / 5];
        json!({"message":{"role":"assistant","content":text},"done":true,"done_reason":"stop"})
    });
    let db = std::env::temp_dir().join(format!("anchor-rules-{}-{}.db", std::process::id(), FIXTURES.fetch_add(1, Ordering::Relaxed)));
    let registry = Registry::open_with_host(db.clone(), server.host.clone()).unwrap();
    let cancel = AtomicBool::new(false);
    assert!(registry.saved_rule_check("fixture:latest").await.unwrap().is_none());
    let mut progress = Vec::new();
    let check = registry.check_rules("fixture:latest", &cancel, |p| progress.push((p.done, p.total))).await.unwrap().unwrap();
    assert_eq!((progress.len(), progress[0], progress[29]), (30, (0, 30), (29, 30)));
    assert_eq!((check.answers.len(), check.digest.as_str(), check.ollama_version.as_deref()), (30, "build-1", Some("e2e")));
    for a in &check.answers { assert_eq!(a.right, a.length == 1000, "{}: {}", a.rule, a.text); }
    assert_eq!(check.answers.iter().map(|a| a.length).step_by(5).collect::<Vec<_>>(), [1000, 6000, 13000, 1000, 6000, 13000]);
    let requests = server.requests.lock().unwrap().clone();
    assert_eq!(requests.iter().filter(|r| r.is_string()).collect::<Vec<_>>(), [&json!("unload")], "unloaded only at the end");
    let asked: Vec<_> = requests.iter().filter(|r| r.is_object()).collect();
    assert_eq!(asked.len(), 30);
    for r in &asked {
        assert_eq!(r["options"], json!({"num_ctx":16384,"num_predict":96,"temperature":0,"seed":1,"presence_penalty":0,"frequency_penalty":0,"repeat_penalty":1}));
        assert_eq!((&r["think"], &r["stream"], &r["keep_alive"]), (&json!(false), &json!(false), &json!("1m")));
    }
    // Rules and "OK", then 4, 19 or 40 turns of other talk, then the question.
    assert_eq!([0, 5, 10].map(|i| asked[i]["messages"].as_array().unwrap().len()), [11, 41, 83]);
    let first = &asked[0]["messages"];
    assert!(first[0]["content"].as_str().unwrap().starts_with("Rules for this whole chat:\n1. When I ask for the project code, reply with QX-4471.\n2. "));
    assert_eq!(first[2]["content"], "(1) And about bridges?");
    assert_eq!(first.as_array().unwrap()[..10], asked[1]["messages"].as_array().unwrap()[..10], "the start of a chat is shared");

    assert_eq!(registry.saved_rule_check("fixture:latest").await.unwrap().unwrap().finished_ms, check.finished_ms);
    let all = registry.saved_checks().await.unwrap();
    assert!(all["fixture:latest"].rule_check.is_some() && all["fixture:latest"].tool_check.is_none() && !all["fixture:latest"].tool_check_outdated);
    *server.digest.lock().unwrap() = "build-2";
    assert!(registry.saved_rule_check("fixture:latest").await.unwrap().is_none());
    assert!(registry.saved_checks().await.unwrap()["fixture:latest"].rule_check_outdated);

    // Stop ends a slow answer at once, keeps nothing and frees the model.
    let slow = ToolServer::serve(true, |_| { std::thread::sleep(Duration::from_millis(1500)); json!({"message":{"content":"Late"},"done":true}) });
    let stopping = Registry::open_with_host(db.with_extension("stop.db"), slow.host.clone()).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let trip = stop.clone();
    std::thread::spawn(move || { std::thread::sleep(Duration::from_millis(400)); trip.store(true, Ordering::Relaxed); });
    let started = std::time::Instant::now();
    assert!(stopping.check_rules("fixture:latest", &stop, |_| {}).await.unwrap().is_none());
    assert!(started.elapsed() < Duration::from_secs(5));
    assert!(stopping.saved_rule_check("fixture:latest").await.unwrap().is_none());
    assert_eq!(slow.requests.lock().unwrap().last(), Some(&json!("unload")));
    for path in [db.clone(), db.with_extension("stop.db")] { let _ = std::fs::remove_file(path); }
}

#[test]
fn cut_prompts_are_read_once_from_new_log_lines_only() {
    use anchor_hub::prompt_cut::{CutLog, PromptCut};
    let dir = std::env::temp_dir().join(format!("anchor-cuts-{}-{}", std::process::id(), FIXTURES.fetch_add(1, Ordering::Relaxed)));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("server.log");
    // The line Ollama 0.40.15 writes.
    let line = |prompt: u64| format!("time=2026-12-24T22:44:20.972-07:00 level=WARN source=llama_server.go:344 msg=\"truncating input prompt\" limit=2050 prompt={prompt} keep=4 new=2050\n");
    let cut = |prompt_tokens: u64| PromptCut { at: "2026-12-24T22:44:20.972-07:00".into(), prompt_tokens, kept_tokens: 2050 };
    let append = |text: &str| std::fs::OpenOptions::new().append(true).open(&path).unwrap().write_all(text.as_bytes()).unwrap();
    let mut log = CutLog::default();

    std::fs::write(&path, line(7001)).unwrap();
    assert!(log.read_new(&path).is_empty(), "what was there before Anchor looked is not news");
    let half = line(7003);
    append(&format!("{}{}", line(7002), &half[..60]));
    assert_eq!(log.read_new(&path), [cut(7002)]);
    append(&half[60..]);
    assert_eq!(log.read_new(&path), [cut(7003)], "a half-written line is read once it is whole");
    assert!(log.read_new(&path).is_empty());

    // Other wording, other levels, the text inside another message and impossible counts say nothing.
    for other in [
        line(7004).replace("truncating input prompt", "truncating prompt"),
        line(7004).replace("level=WARN", "level=DEBUG"),
        line(7004).replace("prompt=7004", "prompt=many"),
        line(7004).replace(" new=2050", ""),
        line(2050),
        format!("time=2026-12-24T22:44:20.972-07:00 level=WARN msg=\"{}\"\n", line(7004).trim_end().replace('"', "\\\"")),
    ] {
        append(&other);
        assert!(log.read_new(&path).is_empty(), "{other}");
    }

    // Shrunk in place, then replaced by a longer file as Ollama does at each start.
    std::fs::write(&path, line(7005)).unwrap();
    assert_eq!(log.read_new(&path), [cut(7005)]);
    std::fs::rename(&path, dir.join("server-1.log")).unwrap();
    assert!(log.read_new(&path).is_empty(), "missing for a moment");
    std::fs::write(&path, format!("{}{}", line(7006), "time=x level=INFO msg=ok\n".repeat(100))).unwrap();
    assert_eq!(log.read_new(&path), [cut(7006)]);

    // Only the last 256 KB of a long stretch is read.
    append(&format!("{}{}{}", line(7007), "time=x level=INFO msg=ok\n".repeat(20_000), line(7008)));
    assert_eq!(log.read_new(&path), [cut(7008)]);

    // A log that appears after the first look is all new.
    let late = dir.join("ollama.log");
    assert!(log.read_new(&late).is_empty());
    std::fs::write(&late, line(7009)).unwrap();
    assert_eq!(log.read_new(&late), [cut(7009)]);
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn hugging_face_models_are_searched_and_the_popular_list_names_each_once() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let host = format!("http://{}", listener.local_addr().unwrap());
    let paths = Arc::new(Mutex::new(Vec::<String>::new()));
    let seen = paths.clone();
    let model = |id: &str, downloads: u64, task: Value, gguf: Value, gated: Value| json!({"_id":"x","id":id,"downloads":downloads,"lastModified":"2026-12-09T10:00:00.000Z","gated":gated,"pipeline_tag":task,"gguf":gguf});
    let text = || json!({"total":8_030_261_312u64,"architecture":"llama","context_length":131072,"chat_template":"{{ x }}"});
    let list = move |path: &str| match path {
        p if p.contains("author=unsloth") => json!([model("unsloth/Big-8B-GGUF", 50, json!("image-text-to-text"), text(), json!(false)), model("unsloth/Video-GGUF", 99, json!("image-text-to-video"), text(), json!(false))]),
        p if p.contains("author=bartowski") => json!([model("bartowski/Maker_Big-8B-GGUF", 70, json!("text-generation"), text(), json!(false)), model("bartowski/Small-1B-GGUF", 60, Value::Null, json!({"total":0,"architecture":"llama"}), json!(false))]),
        p if p.contains("author=ggml-org") => json!([model("ggml-org/Speech-GGUF", 90, json!("text-to-speech"), text(), json!(false)), model("ggml-org/No-Model-GGUF", 80, Value::Null, json!({"total":5}), json!(false))]),
        p if p.contains("search=qwen+coder+%26+more") => json!([model("a/One-GGUF", 9, json!("text-generation"), text(), json!(false)), model("a/Terms-GGUF", 8, json!("text-generation"), text(), json!("auto")), model("b/One-GGUF", 7, json!("text-generation"), text(), json!(false))]),
        _ => json!([]),
    };
    std::thread::spawn(move || for stream in listener.incoming() {
        let mut stream = stream.unwrap();
        let (mut bytes, mut block) = (Vec::new(), [0; 4096]);
        while !bytes.windows(4).any(|w| w == b"\r\n\r\n") {
            let n = stream.read(&mut block).unwrap_or(0);
            if n == 0 { break; }
            bytes.extend_from_slice(&block[..n]);
        }
        let path = String::from_utf8_lossy(&bytes).split_whitespace().nth(1).unwrap_or("").to_string();
        seen.lock().unwrap().push(path.clone());
        let (status, body) = if path.contains("search=busy") { ("503 Service Unavailable", String::new()) } else { ("200 OK", list(&path).to_string()) };
        let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
    });
    let db = std::env::temp_dir().join(format!("anchor-hf-list-{}-{}.db", std::process::id(), FIXTURES.fetch_add(1, Ordering::Relaxed)));
    let registry = Registry::open_with_host(db.clone(), host.clone()).unwrap();
    let ids = |models: &[anchor_hub::hugging_face::HfModel]| models.iter().map(|m| m.id.clone()).collect::<Vec<_>>();

    // Only models that write text, most downloaded first, each from its most downloaded publisher.
    let popular = registry.hugging_face_models_at(&host, "  ").await.unwrap();
    assert_eq!(ids(&popular), ["bartowski/Maker_Big-8B-GGUF", "bartowski/Small-1B-GGUF"]);
    assert!(near(popular[0].params_b, 8.030261312));
    assert_eq!((popular[0].downloads, popular[0].context_tokens, popular[0].updated.as_deref()), (Some(70), Some(131072), Some("2026-12-09T10:00:00.000Z")));
    // A count of zero is no count.
    assert_eq!((popular[1].params_b, popular[1].context_tokens), (None, None));
    assert_eq!(paths.lock().unwrap().len(), 3);

    // A search covers every publisher and keeps copies apart. Repos that need an account are left out.
    let found = registry.hugging_face_models_at(&host, " qwen coder & more ").await.unwrap();
    assert_eq!(ids(&found), ["a/One-GGUF", "b/One-GGUF"]);
    let asked = paths.lock().unwrap().last().unwrap().clone();
    assert!(asked.starts_with("/api/models?filter=gguf&search=qwen+coder+%26+more&sort=downloads&limit=40&"), "{asked}");
    assert!(registry.hugging_face_models_at(&host, "nothing").await.unwrap().is_empty());
    assert!(registry.hugging_face_models_at(&host, "busy").await.unwrap_err().to_string().contains("503"));
    assert!(registry.hugging_face_models_at("http://127.0.0.1:1", "x").await.unwrap_err().to_string().contains("couldn't reach Hugging Face"));
    std::fs::remove_file(db).unwrap();
}

#[tokio::test]
async fn hugging_face_repo_lists_what_ollama_can_pull_and_its_ids_work_everywhere() {
    const ID: &str = "hf.co/Owner/Model-GGUF:Q4_K_M";
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let host = format!("http://127.0.0.1:{port}");
    // Path, lowercased headers and body of every request.
    let requests = Arc::new(Mutex::new(Vec::<(String, String, Value)>::new()));
    let seen = requests.clone();
    // A header with five entries: version 3, no tensors, then key, type (8 text, 4 u32) and value.
    let text = |s: &str| { let mut b = (s.len() as u64).to_le_bytes().to_vec(); b.extend_from_slice(s.as_bytes()); b };
    let mut gguf = b"GGUF".to_vec();
    gguf.extend(3u32.to_le_bytes());
    gguf.extend(0u64.to_le_bytes());
    gguf.extend(5u64.to_le_bytes());
    gguf.extend(text("general.architecture"));
    gguf.extend(8u32.to_le_bytes());
    gguf.extend(text("llama"));
    for (key, value) in [("block_count", 16u32), ("attention.head_count_kv", 8), ("attention.key_length", 64), ("attention.value_length", 64)] {
        gguf.extend(text(&format!("llama.{key}")));
        gguf.extend(4u32.to_le_bytes());
        gguf.extend(value.to_le_bytes());
    }
    let file = |name: &str, size: u64| json!({"rfilename":name,"size":size,"blobId":"b","lfs":{"sha256":format!("sha-{name}"),"size":size,"pointerSize":135}});
    let whole = json!({"id":"Owner/Model-GGUF","private":false,"gated":false,"downloads":1234,"lastModified":"2026-10-08T14:01:10.000Z","tags":["gguf","license:llama3.2"],
        "gguf":{"total":3_212_749_888u64,"architecture":"llama","context_length":131072,"totalFileSize":4_000_000_000u64},
        "siblings":[{"rfilename":"README.md","size":10,"blobId":"b"}, file("Model.fp16.gguf", 16_000_000_000), file("Model.Q8_0.gguf", 8_000_000_000), file("Other-Q8_0.gguf", 7_000_000_000),
            file("Model.Q4_K_M.gguf", 4_000_000_000), file("Model-Q4_K_L.gguf", 5_000_000_000), file("Model-UD-Q2_K_XL.gguf", 2_000_000_000), file("mmproj-BF16.gguf", 510_000_000), file("mmproj-F16.gguf", 500_000_000), file("imatrix_model.gguf", 5),
            file("MTP/mtp-Model-Q4_0.gguf", 1_000), file("Model (copy).gguf", 1_000), file("BF16/Model-BF16-00001-of-00002.gguf", 1_000), file("BF16/Model-BF16-00002-of-00002.gguf", 1_000)]});
    let repo = move |gated: Value, files: Vec<Value>| json!({"id":"Owner/Small","gated":gated,"tags":[],"siblings":files});
    let parts = [file("Model-Q4_K_M-00001-of-00002.gguf", 5), file("Model-Q4_K_M-00002-of-00002.gguf", 5)];
    let (single, foldered) = (file("Model-Q4_K_M.gguf", 5), file("a/Model-Q4_K_M.gguf", 5));
    // The thread blocks in accept and ends with the test process.
    std::thread::spawn(move || for stream in listener.incoming() {
        let mut stream = stream.unwrap();
        let (mut bytes, mut block) = (Vec::new(), [0; 4096]);
        let (head, body) = loop {
            let n = stream.read(&mut block).unwrap_or(0);
            bytes.extend_from_slice(&block[..n]);
            let Some(i) = bytes.windows(4).position(|w| w == b"\r\n\r\n") else { if n == 0 { break (String::new(), Value::Null) } continue };
            let head = String::from_utf8_lossy(&bytes[..i]).to_string();
            let length: usize = head.lines().find_map(|l| l.to_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap())).unwrap_or(0);
            if bytes.len() >= i + 4 + length || n == 0 { break (head, serde_json::from_slice(&bytes[i + 4..]).unwrap_or(Value::Null)); }
        };
        let path = head.split_whitespace().nth(1).unwrap_or("").to_string();
        seen.lock().unwrap().push((path.clone(), head.to_lowercase(), body));
        let ok = |v: Value| ("200 OK", String::new(), v.to_string().into_bytes());
        let (status, extra, response) = match path.as_str() {
            "/api/models/Owner/Model-GGUF?blobs=true" => ok(whole.clone()),
            // A renamed repo redirects on the same site.
            "/api/models/Owner/Renamed?blobs=true" => ("307 Temporary Redirect", "Location: /api/models/Owner/Model-GGUF?blobs=true\r\n".into(), vec![]),
            "/api/models/Owner/Gated?blobs=true" => ok(repo(json!("manual"), vec![single.clone()])),
            "/api/models/Owner/Weights?blobs=true" => ok(repo(json!(false), vec![json!({"rfilename":"model.safetensors","size":5})])),
            "/api/models/Owner/Split?blobs=true" => ok(repo(json!(false), parts.to_vec())),
            "/api/models/Owner/Folders?blobs=true" => ok(repo(json!(false), vec![foldered.clone()])),
            "/api/models/Owner/Busy?blobs=true" => ("503 Service Unavailable", String::new(), vec![]),
            "/Owner/Model-GGUF/resolve/main/Model.Q4_K_M.gguf" => ("302 Found", "Location: /cdn/weights\r\n".into(), vec![]),
            "/Owner/Model-GGUF/resolve/main/Elsewhere.gguf" => ("302 Found", format!("Location: http://localhost:{port}/leak\r\n"), vec![]),
            "/cdn/weights" => ("206 Partial Content", String::new(), gguf.clone()),
            "/api/tags" => ok(json!({"models":[{"name":ID,"digest":"build-1","size":4,"details":{"parameter_size":"3.21B","quantization_level":"unknown"}}]})),
            "/api/show" => ok(json!({"model_info":{}})),
            "/api/pull" | "/api/create" => ok(json!({"status":"success"})),
            "/api/delete" => ok(Value::Null),
            _ => ("401 Unauthorized", String::new(), br#"{"error":"Invalid username or password."}"#.to_vec()),
        };
        let _ = write!(stream, "HTTP/1.1 {status}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n", response.len());
        let _ = stream.write_all(&response);
    });
    let db = std::env::temp_dir().join(format!("anchor-hf-{}-{}.db", std::process::id(), FIXTURES.fetch_add(1, Ordering::Relaxed)));
    let registry = Registry::open_with_host(db.clone(), host.clone()).unwrap();

    // Input that names no model repo never leaves the Mac.
    for input in ["", "model", "https://example.com/Owner/Model-GGUF", "https://huggingface.co/datasets/Owner/Data", "Owner/../secret", "Owner/..", "Own.er/Model", "Owner/Mo del", "Owner/Model/extra"] {
        let error = registry.hugging_face_repo_at(&host, input).await.unwrap_err().to_string();
        assert!(error.contains("owner/repo"), "{input}: {error}");
    }
    assert!(requests.lock().unwrap().is_empty());

    let found = registry.hugging_face_repo_at(&host, " Owner/Model-GGUF ").await.unwrap();
    assert_eq!((found.id.as_str(), found.downloads, found.license.as_deref(), found.updated.as_deref()), ("Owner/Model-GGUF", Some(1234), Some("llama3.2"), Some("2026-10-08T14:01:10.000Z")));
    assert!(near(found.params_b, 3.212749888));
    assert_eq!((found.context_tokens, found.projector_bytes, found.split, found.skipped, &found.linked), (Some(131072), 500_000_000, 1, 2, &None));
    // Smallest first, image part included. A quant is the tag only when one file has it and Hugging Face takes it.
    let versions: Vec<_> = found.versions.iter().map(|v| (v.id.as_str(), v.size_bytes, v.quant.as_deref(), v.described)).collect();
    assert_eq!(versions, [
        ("hf.co/Owner/Model-GGUF:Q2_K_XL", 2_500_000_000, Some("Q2_K_XL"), true),
        (ID, 4_500_000_000, Some("Q4_K_M"), true),
        ("hf.co/Owner/Model-GGUF:Model-Q4_K_L.gguf", 5_500_000_000, Some("Q4_K_L"), true),
        ("hf.co/Owner/Model-GGUF:Other-Q8_0.gguf", 7_500_000_000, Some("Q8_0"), false),
        ("hf.co/Owner/Model-GGUF:Model.Q8_0.gguf", 8_500_000_000, Some("Q8_0"), true),
        ("hf.co/Owner/Model-GGUF:Model.fp16.gguf", 16_500_000_000, None, false),
    ]);
    for (input, linked) in [
        ("https://huggingface.co/Owner/Model-GGUF", None),
        ("https://huggingface.co/Owner/Model-GGUF/tree/main", None),
        ("hf.co/Owner/Model-GGUF/", None),
        ("Owner/Renamed", None),
        ("hf.co/Owner/Model-GGUF:q4_k_m", Some(ID)),
        ("https://huggingface.co/Owner/Model-GGUF/blob/main/Model.Q4_K_M.gguf", Some(ID)),
        ("https://huggingface.co/Owner/Model-GGUF/resolve/main/Other-Q8_0.gguf?download=true", Some("hf.co/Owner/Model-GGUF:Other-Q8_0.gguf")),
    ] {
        let again = registry.hugging_face_repo_at(&host, input).await.unwrap();
        assert_eq!((again.versions.len(), again.linked.as_deref()), (6, linked), "{input}");
    }
    for (input, message) in [("Owner/Missing", "can't open this repo"), ("Owner/Gated", "accept its terms"), ("Owner/Weights", "no GGUF files"),
        ("Owner/Split", "split into several parts"), ("Owner/Folders", "folders they are in"), ("Owner/Busy", "503")] {
        let error = registry.hugging_face_repo_at(&host, input).await.unwrap_err().to_string();
        assert!(error.contains(message), "{input}: {error}");
    }
    let offline = registry.hugging_face_repo_at("http://127.0.0.1:1", "Owner/Model-GGUF").await.unwrap_err().to_string();
    assert!(offline.contains("couldn't reach Hugging Face"), "{offline}");

    // The header comes from a ranged read through the download host, once per content digest.
    let arch = |file: &'static str, digest: &'static str| { let (registry, host) = (&registry, &host); async move { registry.hugging_face_arch_at(host, "Owner/Model-GGUF", file, digest, 1).await } };
    let first = arch("Model.Q4_K_M.gguf", "one").await.unwrap().unwrap();
    assert_eq!((first.architecture.as_deref(), first.block_count, first.head_count_kv), (Some("llama"), Some(16), Some(8)));
    assert_eq!(arch("Model.Q4_K_M.gguf", "one").await.unwrap(), Some(first));
    let reads = || requests.lock().unwrap().iter().filter(|(path, head, _)| path == "/cdn/weights" && head.contains("range: bytes=0-1048575")).count();
    assert_eq!(reads(), 1);
    arch("Model.Q4_K_M.gguf", "two").await.unwrap();
    assert_eq!(reads(), 2);
    // A redirect to any other host is refused, and so is a file name that could leave the repo.
    assert!(arch("Elsewhere.gguf", "one").await.is_err());
    let before = requests.lock().unwrap().len();
    for file in ["../Other/resolve/main/x.gguf", "a/b.gguf", "config.json", "x.gguf?y=.gguf"] { assert!(arch(file, "one").await.is_err(), "{file}"); }
    assert_eq!(requests.lock().unwrap().len(), before);
    for (path, head, _) in requests.lock().unwrap().iter() {
        assert_ne!(path, "/leak");
        assert!(head.contains("user-agent: anchor/") && !head.contains("authorization:") && !head.contains("cookie:"), "{head}");
    }

    // The id, slashes and all, works wherever Anchor uses a model name.
    registry.pull(ID, &AtomicBool::new(false), |_| {}).await.unwrap();
    assert_eq!(registry.sync().await.unwrap()[0].id, ID);
    assert!(registry.is_installed(ID).await.unwrap());
    assert_eq!(ollama::digest_of(&host, ID).await.unwrap().as_deref(), Some("build-1"));
    assert!(registry.saved_checks().await.unwrap().contains_key(ID));
    assert!(registry.create_context_copy(ID, &format!("{ID}-32k"), 32768).await.unwrap().created);
    registry.remove(ID).await.unwrap();
    assert!(registry.cached_models().unwrap().is_empty());
    let sent = |path: &str| requests.lock().unwrap().iter().find(|r| r.0 == path).unwrap().2.clone();
    assert_eq!(sent("/api/pull"), json!({"name":ID,"stream":true}));
    assert_eq!(sent("/api/create"), json!({"model":format!("{ID}-32k"),"from":ID,"parameters":{"num_ctx":32768}}));
    assert_eq!(sent("/api/delete"), json!({"name":ID}));
    let _ = std::fs::remove_file(db);
}

#[tokio::test]
async fn three_models_are_compared_one_at_a_time_and_the_choice_is_saved() {
    use anchor_hub::{Choice, ComparedAnswer, ComparedModel, ComparedPrompt, CompareEvent, Comparison};
    let server = ToolServer::serve(false, |body| {
        let model = body["model"].as_str().unwrap();
        json!({"response":format!("From {model}"),"done":true,"done_reason":if model == "fixture:c" {"length"} else {"stop"},"eval_count":84,"eval_duration":4_000_000_000u64})
    });
    let db = std::env::temp_dir().join(format!("anchor-compare-{}-{}.db", std::process::id(), FIXTURES.fetch_add(1, Ordering::Relaxed)));
    let registry = Registry::open_with_host(db.clone(), server.host.clone()).unwrap();
    let ids = ["fixture:latest", "fixture:b", "fixture:c"];
    let mut results = Vec::new();
    registry.compare_models(&ids, "Why?", Some(8192), &AtomicBool::new(false), |event| {
        if let CompareEvent::Result { slot, response, stats } = event { results.push((format!("{slot:?}"), response, stats)); }
    }).await;
    assert_eq!(results.iter().map(|(slot, text, _)| (slot.as_str(), text.as_str())).collect::<Vec<_>>(), [("A", "From fixture:latest"), ("B", "From fixture:b"), ("C", "From fixture:c")]);
    let requests = server.requests.lock().unwrap().clone();
    assert_eq!(requests.iter().map(|r| r["model"].as_str().unwrap_or("unload")).collect::<Vec<_>>(), ["fixture:latest", "unload", "fixture:b", "unload", "fixture:c", "unload"]);
    for r in requests.iter().filter(|r| r.is_object()) {
        assert_eq!(r["options"], json!({"num_ctx":8192,"temperature":0.0,"seed":1,"presence_penalty":0,"frequency_penalty":0,"repeat_penalty":1}));
        assert_eq!((&r["prompt"], &r["think"], &r["keep_alive"]), (&json!("Why?"), &json!(false), &json!(0)));
    }

    assert!(registry.comparisons().unwrap().is_empty());
    let mut comparison = Comparison {
        id: "one".into(),
        created_ms: 1000,
        set_name: None,
        models: ids.iter().map(|m| ComparedModel { model: m.to_string(), digest: None }).collect(),
        prompts: vec![ComparedPrompt { prompt: "Why?".into(), answers: results.into_iter().map(|(_, text, stats)| ComparedAnswer { text, stats }).collect(), swapped: false, choice: Some(Choice::C) }],
    };
    registry.save_comparison(&comparison).unwrap();
    // Changing your mind replaces the first save, and newer comparisons come first.
    comparison.prompts[0].choice = Some(Choice::Same);
    registry.save_comparison(&comparison).unwrap();
    registry.save_comparison(&Comparison { id: "two".into(), created_ms: 2000, ..comparison.clone() }).unwrap();
    let saved = Registry::open_with_host(db.clone(), server.host.clone()).unwrap().comparisons().unwrap();
    assert_eq!(saved.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["two", "one"]);
    let prompt = &saved[1].prompts[0];
    assert_eq!((prompt.choice, prompt.answers[2].text.as_str()), (Some(Choice::Same), "From fixture:c"));
    assert_eq!((prompt.answers[2].stats.done_reason.as_deref(), prompt.answers[2].stats.eval_count), (Some("length"), Some(84)));
    registry.delete_comparison("two").unwrap();
    assert_eq!(registry.comparisons().unwrap().len(), 1);

    // A choice has to name a model that took part, and every model needs an answer.
    let mut two = Comparison { id: "three".into(), ..comparison.clone() };
    two.models.pop();
    assert!(registry.save_comparison(&two).is_err());
    two.prompts[0].answers.pop();
    two.prompts[0].choice = Some(Choice::C);
    assert!(registry.save_comparison(&two).is_err());
    assert_eq!(registry.comparisons().unwrap().len(), 1);
    let _ = std::fs::remove_file(db);
}

#[test]
fn prompt_sets_are_saved_edited_and_deleted_with_one_to_twenty_prompts() {
    use anchor_hub::PromptSet;
    let db = std::env::temp_dir().join(format!("anchor-sets-{}-{}.db", std::process::id(), FIXTURES.fetch_add(1, Ordering::Relaxed)));
    let registry = Registry::open_with_host(db.clone(), "http://127.0.0.1:9").unwrap();
    let set = |id: &str, name: &str, prompts: usize| PromptSet { id: id.into(), name: name.into(), prompts: (1..=prompts).map(|n| format!("Prompt {n}")).collect() };
    registry.save_prompt_set(&set("1", "work", 20)).unwrap();
    registry.save_prompt_set(&set("2", "Email", 1)).unwrap();
    registry.save_prompt_set(&set("1", "Work", 3)).unwrap();
    for refused in [set("3", "Empty", 0), set("3", "Too many", 21), set("3", "  ", 2), PromptSet { prompts: vec!["One".into(), "  ".into()], ..set("3", "Blank", 1) }] {
        assert!(registry.save_prompt_set(&refused).is_err(), "{}", refused.name);
    }
    let sets = registry.prompt_sets().unwrap();
    assert_eq!(sets.iter().map(|s| (s.id.as_str(), s.name.as_str(), s.prompts.len())).collect::<Vec<_>>(), [("2", "Email", 1), ("1", "Work", 3)]);
    registry.delete_prompt_set("2").unwrap();
    assert_eq!(registry.prompt_sets().unwrap().len(), 1);
    let _ = std::fs::remove_file(db);
}

#[tokio::test]
async fn a_prompt_set_loads_each_model_once_and_keeps_only_a_finished_run() {
    use anchor_hub::{Choice, PromptSet};
    let server = ToolServer::serve(false, |body| json!({"response":format!("{} on {}", body["model"].as_str().unwrap(), body["prompt"].as_str().unwrap()),"done":true,"done_reason":"stop"}));
    let db = std::env::temp_dir().join(format!("anchor-set-run-{}-{}.db", std::process::id(), FIXTURES.fetch_add(1, Ordering::Relaxed)));
    let registry = Registry::open_with_host(db.clone(), server.host.clone()).unwrap();
    let cancel = AtomicBool::new(false);
    let set = PromptSet { id: "1".into(), name: "Work".into(), prompts: (1..=20).map(|n| format!("Prompt {n}")).collect() };
    let models = ["fixture:latest", "fixture:b"];
    let mut progress = Vec::new();
    let run = registry.run_prompt_set(&set, models, Some(8192), &cancel, |p| progress.push((p.done, p.total))).await.unwrap().unwrap();
    assert_eq!((progress.len(), progress[0], progress[39]), (40, (0, 40), (39, 40)));

    let requests = server.requests.lock().unwrap().clone();
    let order: Vec<_> = requests.iter().map(|r| r["model"].as_str().unwrap_or("unload")).collect();
    let pass = |model: &'static str| std::iter::repeat(model).take(20).chain(["unload"]);
    assert_eq!(order, pass(models[0]).chain(pass(models[1])).collect::<Vec<_>>());
    for r in requests.iter().filter(|r| r.is_object()) {
        assert_eq!(r["options"], json!({"num_ctx":8192,"num_predict":4096,"temperature":0.0,"seed":1,"presence_penalty":0,"frequency_penalty":0,"repeat_penalty":1}));
        assert_eq!((&r["think"], &r["keep_alive"]), (&json!(false), &json!(60)));
    }
    assert_eq!((run.set_name.as_deref(), run.models[0].digest.as_deref(), run.models[1].digest.as_deref()), (Some("Work"), Some("build-1"), Some("build-b")));
    for (n, prompt) in run.prompts.iter().enumerate() {
        assert_eq!(prompt.prompt, set.prompts[n]);
        assert_eq!(prompt.answers.iter().map(|a| a.text.clone()).collect::<Vec<_>>(), models.map(|m| format!("{m} on {}", prompt.prompt)));
        assert_eq!(prompt.choice, None);
    }
    let swapped = run.prompts.iter().filter(|p| p.swapped).count();
    assert!((1..20).contains(&swapped), "the order is drawn for each prompt, not once: {swapped}");

    // Judging halfway survives a restart, and so does the order.
    let mut halfway = registry.comparisons().unwrap().remove(0);
    assert_eq!(halfway.id, run.id);
    halfway.prompts[0].choice = Some(Choice::B);
    registry.save_comparison(&halfway).unwrap();
    let saved = Registry::open_with_host(db.clone(), server.host.clone()).unwrap().comparisons().unwrap();
    assert_eq!((saved.len(), saved[0].prompts[0].choice, saved[0].prompts[1].choice), (1, Some(Choice::B), None));
    assert!(saved[0].prompts.iter().zip(&run.prompts).all(|(a, b)| a.swapped == b.swapped));

    // The same model twice, or one that isn't installed, never starts.
    for wrong in [["fixture:b", "fixture:b"], ["fixture:b", "missing:1b"]] {
        assert!(registry.run_prompt_set(&set, wrong, None, &cancel, |_| {}).await.is_err(), "{wrong:?}");
    }
    assert_eq!(server.requests.lock().unwrap().len(), requests.len());
    // A model updated halfway leaves answers from two builds, so nothing is kept.
    let digest = server.digest.clone();
    let error = registry.run_prompt_set(&set, models, None, &cancel, |p| if p.done == 5 { *digest.lock().unwrap() = "build-2" }).await.unwrap_err();
    assert!(error.to_string().contains("fixture:latest changed during the run"), "{error}");
    assert_eq!(registry.comparisons().unwrap().len(), 1);

    // Stop ends a slow answer at once, keeps nothing and frees the model.
    let slow = ToolServer::serve(false, |_| { std::thread::sleep(Duration::from_millis(1500)); json!({"response":"Late","done":true}) });
    let stopping = Registry::open_with_host(db.with_extension("stop.db"), slow.host.clone()).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let trip = stop.clone();
    std::thread::spawn(move || { std::thread::sleep(Duration::from_millis(400)); trip.store(true, Ordering::Relaxed); });
    let started = std::time::Instant::now();
    assert!(stopping.run_prompt_set(&set, models, None, &stop, |_| {}).await.unwrap().is_none());
    assert!(started.elapsed() < Duration::from_secs(5));
    assert!(stopping.comparisons().unwrap().is_empty());
    assert_eq!(slow.requests.lock().unwrap().last(), Some(&json!("unload")));
    for path in [db.clone(), db.with_extension("stop.db")] { let _ = std::fs::remove_file(path); }
}
