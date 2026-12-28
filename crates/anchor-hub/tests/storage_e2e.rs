//! What removing models would free, read from a real store layout on disk.
//! Its own file: `OLLAMA_MODELS` is process-wide.
use anchor_hub::storage;

#[test]
fn removing_models_frees_only_the_files_no_other_model_uses() {
    let root = std::env::temp_dir().join(format!("anchor-freed-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let blobs = root.join("blobs");
    std::fs::create_dir_all(&blobs).unwrap();
    let digest = |c: char| format!("sha256:{}", c.to_string().repeat(64));
    for (c, bytes) in [('a', 1000), ('b', 20), ('c', 3)] {
        std::fs::write(blobs.join(format!("sha256-{}", c.to_string().repeat(64))), vec![0; bytes]).unwrap();
    }
    let manifest = |path: &str, layers: &[char]| {
        let path = root.join("manifests").join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let layers: Vec<_> = layers.iter().map(|&c| format!(r#"{{"digest":"{}"}}"#, digest(c))).collect();
        std::fs::write(path, format!(r#"{{"layers":[{}]}}"#, layers.join(","))).unwrap();
    };
    // A larger-context copy shares the weights and adds its own small file.
    manifest("registry.ollama.ai/library/llama/3b", &['a', 'b']);
    manifest("registry.ollama.ai/library/llama-32k/latest", &['a', 'c']);
    manifest("hf.co/org/repo/Q4", &['b']);
    std::env::set_var("OLLAMA_MODELS", &root);

    let freed = |names: &[&str]| storage::freed_by_removing(&names.iter().map(|n| n.to_string()).collect::<Vec<_>>()).unwrap();
    assert_eq!(freed(&[]), Some(0));
    assert_eq!(freed(&["llama-32k:latest"]), Some(3), "the weights stay with the original");
    assert_eq!(freed(&["llama:3b", "llama-32k:latest"]), Some(1003), "another model still uses one file");
    assert_eq!(freed(&["llama:3b", "llama-32k:latest", "hf.co/org/repo:Q4"]), Some(1023));
    assert_eq!(freed(&["elsewhere:1b"]), None, "not in this store");
    std::fs::remove_dir_all(&root).unwrap();
}
