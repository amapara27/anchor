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
                                "load_duration":if warmup {2_000_000_000u64} else {0},"total_duration":4_000_000_000u64});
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
    use anchor_hub::bench::calibration::{ProbeObservation, DecodeTimingObservation, Fingerprint};
    trace.calibration = Some(ProbeObservation {decode_timing:Some(DecodeTimingObservation {
        model:"fixture:latest".into(), runtime_version:"0.34.4".into(),
        runner_fingerprint:Fingerprint{sha256:"a".repeat(64)}, build_info:"b1-161755f29".into(), model_blob:"/tmp/model.gguf".into(),
    }), ..Default::default()});
    let corrected = anchor_hub::bench::evidence::recalculate(&trace, 2).unwrap();
    assert_eq!(corrected.decode_tps.value, Some(49.5));
    use anchor_hub::bench::evidence::{recalculate_with, DecodeConvention};
    trace.calibration = None;
    assert_eq!(recalculate_with(&trace, 2, Some(DecodeConvention::FirstTokenUntimed)).unwrap().decode_tps.value, Some(49.5), "no runner observation needed once the convention is recorded");
    assert_eq!(recalculate_with(&trace, 2, Some(DecodeConvention::FirstTokenTimed)).unwrap().decode_tps.value, Some(50.0), "the MLX runner times the first token");
    assert_eq!(recalculate_with(&trace, 1, Some(DecodeConvention::FirstTokenTimed)).unwrap().decode_tps.value, Some(50.0), "formula 1 ignores the convention");
    trace.calibration = Some(ProbeObservation {decode_timing:Some(DecodeTimingObservation {
        model:"fixture:latest".into(), runtime_version:"0.34.4".into(),
        runner_fingerprint:Fingerprint{sha256:"a".repeat(64)}, build_info:"b1-161755f29".into(), model_blob:"/tmp/model.gguf".into(),
    }), ..Default::default()});
    assert_eq!(corrected.first_output_ms, metrics.first_output_ms, "TTFT is unchanged by the decode calculation");
    let original_terminal = trace.events[5].clone();
    trace.events[5].kind = EventKind::Frame {bytes:br#"{"done":true,"eval_count":1,"eval_duration":1000}"#.to_vec()};
    let one = anchor_hub::bench::evidence::recalculate(&trace, 2).unwrap();
    assert_eq!(one.decode_tps.unavailable_reason.as_deref(), Some("no_post_first_token_decode_work"));
    assert_eq!(recalculate_with(&trace, 2, Some(DecodeConvention::FirstTokenUntimed)).unwrap().decode_tps.unavailable_reason.as_deref(), Some("no_post_first_token_decode_work"));
    assert_eq!(one.counters.eval_duration_ns, Some(1000), "the original counter is retained");
    assert_eq!(anchor_hub::bench::evidence::recalculate(&trace, 1).unwrap().decode_tps.value, Some(1_000_000.0));
    trace.events[5] = original_terminal;
    trace.calibration.as_mut().unwrap().decode_timing.as_mut().unwrap().build_info = "other-build".into();
    assert_eq!(anchor_hub::bench::evidence::recalculate(&trace, 2).unwrap().decode_tps.unavailable_reason.as_deref(), Some("decode_timing_convention_unverified"));
    trace.calibration.as_mut().unwrap().decode_timing.as_mut().unwrap().build_info = "b1-161755f29".into();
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
    let chat = anchor_hub::ChatRequest {model:"fixture:latest".into(),messages:vec![anchor_hub::ChatMessage {role:"user".into(),content:"check timing".into()}],keep_alive_secs:60,think:None,num_ctx:Some(4096),temperature:None,top_p:None};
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
    let calibrated = fixture.registry("calibration.db");
    let export = calibrated.calibrate_ollama("fixture:latest", &hw, "e2e", &cancel, |_|{}).await.unwrap();
    assert_eq!(export.session.outcome, Outcome::Completed);
    assert_eq!(export.attempts.len(), 10);
    assert!(export.results.is_empty(), "calibration never enters rankings");
    assert!(calibrated.bench_history(&hw, None, 100).unwrap().is_empty());
    let report = export.derived.calibration.as_ref().unwrap();
    let safe = calibrated.calibration_summary(&export.session.id).unwrap();
    let safe_json = serde_json::to_value(&safe).unwrap();
    assert!(safe_json.get("attempts").is_none() && safe_json.get("config").is_none());
    assert!(!serde_json::to_string(&safe).unwrap().contains("model_blob"), "GUI summaries exclude local filesystem provenance");
    assert_eq!(safe.probe_names[0], "after_unload");
    assert_eq!(calibrated.latest_calibration("fixture:latest", &hw.hw_key).unwrap().unwrap().session_id, export.session.id);
    assert!(calibrated.latest_calibration("other-model", &hw.hw_key).unwrap().is_none());
    assert!(calibrated.latest_calibration("fixture:latest", "other-machine").unwrap().is_none());
    assert_eq!(report.engine_counters, "diagnostic");
    assert!(export.session.config.attempts.iter().any(|p| p.scenario_id == "long_generation" && p.request.num_predict == Some(512)));
    for (probe, metric) in report.probes.iter().zip(&export.derived.attempts) {
        assert_eq!(probe.post_first_decode_tps, metric.decode_tps.value);
        assert!(probe.diagnostic_decode_tps.is_some(), "raw runtime rates remain available separately");
        assert_eq!(probe.diagnostic_prefill_tps, metric.prefill_tps.value);
    }
    assert!(report.probes.iter().all(|p| p.input_count == "unverified"), "a fixture cannot calibrate a real tokenizer");
    assert!(report.probes.iter().any(|p| p.finish == "length_count_mismatch"), "a claimed length stop must match its declared cap");
    assert!(export.derived.attempts.iter().all(|m| m.counter_status == "diagnostic"));
    let mut roundtrip: anchor_hub::bench::evidence::EvidenceExport = serde_json::from_slice(&serde_json::to_vec(&export).unwrap()).unwrap();
    roundtrip.derived.calibration = None;
    assert_eq!(serde_json::to_value(roundtrip.recalculate().unwrap()).unwrap(), serde_json::to_value(&export.derived).unwrap());
    roundtrip.session.config.calibration.as_mut().unwrap().protocol_version += 1;
    assert!(roundtrip.recalculate().is_err(), "unknown calibration protocols cannot inherit verification");

    fixture.mode.store(4, Ordering::Relaxed);
    let failed_calibration = calibrated.calibrate_ollama("fixture:latest", &hw, "e2e", &cancel, |_|{}).await.unwrap();
    assert_eq!(failed_calibration.session.outcome, Outcome::Failed);
    assert_eq!(failed_calibration.attempts.len(), 10, "failed probes do not silently shrink the fixed plan");
    assert!(failed_calibration.attempts.iter().any(|a| a.outcome == Outcome::Invalid));
    assert!(failed_calibration.results.is_empty());
    let stop = AtomicBool::new(true);
    let cancelled_calibration = calibrated.calibrate_ollama("fixture:latest", &hw, "e2e", &stop, |_|{}).await.unwrap();
    assert_eq!(cancelled_calibration.session.outcome, Outcome::Cancelled);
    assert!(cancelled_calibration.attempts.is_empty());
    fixture.mode.store(0, Ordering::Relaxed);
    let drifted = calibrated.calibrate_ollama("fixture:latest", &hw, "e2e", &cancel, |p| {
        if let BenchProgress::Status {message} = p {
            if message == "calibrating identical_repeat" { fixture.mode.store(8, Ordering::Relaxed); }
        }
    }).await.unwrap();
    assert_eq!(drifted.session.outcome, Outcome::Failed);
    assert!(drifted.session.error.as_deref().unwrap().contains("identity changed"));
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
