//! Opt-in installed runtime → versioned evidence → post-first decode → backward-compatible replay.
use anchor_core::HwIdentity;
use anchor_hub::{bench::evidence::{DecodeConvention, Outcome}, Registry, RepeatsMode};
use std::{path::PathBuf, sync::atomic::AtomicBool};

#[tokio::test]
#[ignore = "requires ANCHOR_OLLAMA_E2E_HOST and ANCHOR_OLLAMA_E2E_MODEL (a GGUF model) on local Ollama 0.32+"]
async fn post_first_decode_uses_the_observed_backend_and_retains_raw_counters() {
    let host = std::env::var("ANCHOR_OLLAMA_E2E_HOST").expect("set the isolated local server host");
    let model = std::env::var("ANCHOR_OLLAMA_E2E_MODEL").expect("set an installed model");
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .unwrap();
    let dir = std::env::var_os("ANCHOR_E2E_ARTIFACT_DIR")
        .map(|p| PathBuf::from(p).join("ollama-evidence"))
        .unwrap_or_else(|| root.join(".internal/benchmarking/decode-validation/ollama"));
    std::fs::create_dir_all(&dir).unwrap();
    let registry = Registry::open_with_host(dir.join("registry.db"), &host).unwrap();
    let hw = HwIdentity::from_profile(&anchor_system::Profiler::profile_now());
    let cancel = AtomicBool::new(false);
    let runs = registry
        .run_benchmark(
            &model,
            &hw,
            "decode-e2e",
            RepeatsMode::Thorough,
            Some("summarize"), // classify is too short for a decode rate
            &cancel,
            |_| {},
        )
        .await
        .unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].suite_version, anchor_hub::SUITE_VERSION);
    let e = registry.bench_evidence(&runs[0].id).unwrap();
    assert_eq!(e.session.outcome, Outcome::Completed);
    assert_eq!(e.session.formula_version, 3);
    assert_eq!(e.session.config.decode_convention, Some(DecodeConvention::FirstTokenUntimed), "GGUF model");
    let mut step_ns = f64::MAX;
    let mut legacy = e.clone();
    legacy.session.formula_version = 1;
    let old = legacy.recalculate().unwrap();
    for (metric, previous) in e
        .derived
        .attempts
        .iter()
        .zip(&old.attempts)
    {
        let n = metric.counters.eval_count.unwrap();
        let ns = metric.counters.eval_duration_ns.unwrap();
        assert!(n > 1 && ns > 0);
        step_ns = step_ns.min(ns as f64 / (n - 1) as f64);
        assert_eq!(
            metric.decode_tps.value,
            (n >= 64).then(|| (n - 1) as f64 / (ns as f64 / 1e9))
        );
        assert_eq!(
            previous.decode_tps.value,
            Some(n as f64 / (ns as f64 / 1e9))
        );
        assert_eq!(metric.first_output_ms, previous.first_output_ms);
        assert!(metric.validation_errors.is_empty());
    }
    let file = dir.join(format!("{}.json", e.session.id));
    std::fs::write(&file, serde_json::to_vec_pretty(&e).unwrap()).unwrap();
    let stored = std::fs::read(&file).unwrap();
    let exported: anchor_hub::bench::evidence::EvidenceExport =
        serde_json::from_slice(&stored).unwrap();
    assert_eq!(
        serde_json::to_value(exported.recalculate().unwrap()).unwrap(),
        serde_json::to_value(&e.derived).unwrap()
    );
    eprintln!("Retained normal decode evidence: {}", file.display());
    // The convention itself, measured on this build: a one-token reply's generation timer holds
    // none of that token's work, so it stays far below one ordinary decode step.
    let one: serde_json::Value = reqwest::Client::new()
        .post(format!("{host}/api/generate"))
        .json(&serde_json::json!({"model":model,"prompt":"List the positive integers in order.","stream":false,"options":{"num_predict":1}}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(one["eval_count"], 1);
    let one_ns = one["eval_duration"].as_u64().unwrap();
    assert!((one_ns as f64) < step_ns / 2.0, "one-token eval_duration {one_ns} ns vs decode step {step_ns} ns");
}
