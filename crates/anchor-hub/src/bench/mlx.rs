//! Local MLX checkpoints and the worker process that the MLX suite and downloads share.
use crate::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

const WORKER: &str = include_str!("../../../../workers/mlx/worker.py");
const SUITE_WORKER: &str = include_str!("../../../../workers/mlx/suite.py");
const PROJECT: &str = include_str!("../../../../workers/mlx/pyproject.toml");
const LOCK: &str = include_str!("../../../../workers/mlx/uv.lock");
const PYTHON_VERSION: &str = include_str!("../../../../workers/mlx/.python-version");

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeModel {
    pub name: String,
    pub path: PathBuf,
}

pub fn local_model(path: &Path) -> Result<NativeModel> {
    let path = path.canonicalize().map_err(|e| invalid(e.to_string()))?;
    let config: Value = serde_json::from_slice(
        &std::fs::read(path.join("config.json")).map_err(|e| invalid(e.to_string()))?,
    )?;
    if !config["model_file"].is_null() {
        return Err(invalid("Custom MLX model code is not supported"));
    }
    if !config["model_type"].as_str().is_some_and(|name| !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'))
        || !path.join("tokenizer_config.json").is_file()
        || !(path.join("tokenizer.json").is_file() || path.join("tokenizer.model").is_file())
        || !std::fs::read_dir(&path)
            .map_err(|e| invalid(e.to_string()))?
            .flatten()
            .any(|f| f.path().extension().is_some_and(|e| e == "safetensors"))
    {
        return Err(invalid("Choose a complete MLX-LM checkpoint with a built-in model type, config.json, tokenizer files and safetensors weights"));
    }
    let index = path.join("model.safetensors.index.json");
    if index.is_file() {
        let index: Value = serde_json::from_slice(&std::fs::read(index).map_err(|e| invalid(e.to_string()))?)?;
        if !index["weight_map"].as_object().is_some_and(|weights| !weights.is_empty() && weights.values().all(|v|
            v.as_str().is_some_and(|name| Path::new(name).file_name().and_then(|n| n.to_str()) == Some(name) && path.join(name).is_file()))) {
            return Err(invalid("The MLX checkpoint is missing weight shards"));
        }
    }
    let name = path
        .ancestors()
        .find_map(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .and_then(|n| n.strip_prefix("models--"))
                .map(|n| n.replace("--", "/"))
        })
        .unwrap_or_else(|| {
            path.file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned()
        });
    Ok(NativeModel { name, path })
}

pub fn cached_models() -> Vec<NativeModel> {
    if std::env::var_os("HOME").is_none() {
        return Vec::new();
    }
    let cache = hub_cache();
    let mut models = Vec::new();
    for repo in std::fs::read_dir(cache).into_iter().flatten().flatten() {
        if !repo.file_name().to_string_lossy().starts_with("models--") {
            continue;
        }
        for snapshot in std::fs::read_dir(repo.path().join("snapshots"))
            .into_iter().flatten().flatten()
        {
            if let Ok(model) = local_model(&snapshot.path()) {
                models.push(model);
            }
        }
    }
    models.sort_by(|a, b| a.path.cmp(&b.path));
    models
}

pub(super) fn hub_cache() -> PathBuf {
    std::env::var_os("HF_HUB_CACHE")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::var_os("HF_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".cache/huggingface"))
                .join("hub")
        })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeCheck {
    pub name: String,
    pub passed: bool,
}

fn invalid(message: impl Into<String>) -> crate::Error {
    crate::Error::Native(message.into())
}
fn number(value: &Value, key: &str) -> Option<u64> {
    value.get(key)?.as_u64()
}

pub(super) fn boundary_checks(v: &Value) -> Vec<NativeCheck> {
    let n = |section: &str, key: &str| number(&v[section], key);
    let difference = |a: Option<u64>, b: Option<u64>, minimum| {
        a.zip(b)
            .and_then(|(a, b)| a.checked_sub(b))
            .is_some_and(|d| d >= minimum)
    };
    let equal_value = |key| {
        v[key]
            .as_f64()
            .is_some_and(|x| (x - 1.0 / 512.0).abs() <= 1e-8)
    };
    [
        (
            "Live allocation",
            difference(
                n("live", "active_bytes"),
                n("baseline", "active_bytes"),
                8 * 1024 * 1024,
            ),
        ),
        (
            "Peak reset with live allocations",
            n("reset", "active_bytes").is_some()
                && n("reset", "active_bytes") == n("live", "active_bytes")
                && n("reset", "peak_bytes")
                    .is_some_and(|p| p == 0 || Some(p) == n("reset", "active_bytes")),
        ),
        (
            "Allocation peak",
            difference(
                n("allocated", "active_bytes"),
                n("live", "active_bytes"),
                16 * 1024 * 1024,
            ) && n("allocated", "peak_bytes")
                .zip(n("allocated", "active_bytes"))
                .is_some_and(|(p, a)| p >= a),
        ),
        (
            "Release and allocator cache",
            n("freed", "active_bytes")
                .zip(n("allocated", "active_bytes"))
                .is_some_and(|(f, a)| f < a)
                && n("freed", "peak_bytes").is_some()
                && n("freed", "peak_bytes") == n("allocated", "peak_bytes")
                && n("cleared", "cache_bytes")
                    .zip(n("freed", "cache_bytes"))
                    .is_some_and(|(c, f)| c <= f),
        ),
        (
            "Lazy work evaluated before timing ends",
            equal_value("value")
                && number(v, "graph_build_ns")
                    .zip(number(v, "evaluation_and_sync_ns"))
                    .is_some_and(|(a, b)| {
                        a > 0 && b > 0 && a.checked_add(b) == number(v, "completed_work_ns")
                    }),
        ),
        (
            "Explicit auxiliary stream",
            equal_value("auxiliary_value")
                && v["stream"].is_string()
                && v["auxiliary_stream"].is_string()
                && v["stream"] != v["auxiliary_stream"],
        ),
    ]
    .into_iter()
    .map(|(name, passed)| NativeCheck {
        name: name.into(),
        passed,
    })
    .collect()
}

pub(super) struct Worker {
    pub(super) child: Child,
    rx: mpsc::Receiver<std::result::Result<Vec<u8>, String>>,
    stderr: Option<std::thread::JoinHandle<String>>,
}
impl Worker {
    pub(super) fn spawn(root: &Path) -> Result<Self> {
        Self::spawn_script(root, "worker.py", false)
    }
    pub(super) fn spawn_script(root: &Path, script: &str, online: bool) -> Result<Self> {
        std::fs::create_dir_all(root).map_err(|e| invalid(e.to_string()))?;
        for (name, contents) in [
            ("worker.py", WORKER),
            ("suite.py", SUITE_WORKER),
            ("download.py", include_str!("../../../../workers/mlx/download.py")),
            ("pyproject.toml", PROJECT),
            ("uv.lock", LOCK),
            (".python-version", PYTHON_VERSION),
        ] {
            if std::fs::read_to_string(root.join(name)).ok().as_deref() != Some(contents) {
                std::fs::write(root.join(name), contents).map_err(|e| invalid(e.to_string()))?;
            }
        }
        // Finder-launched apps don't inherit the shell PATH, so probe the standard installs first.
        let home = std::env::var_os("HOME").map(PathBuf::from);
        let uv = [".local/bin/uv", ".cargo/bin/uv"].iter().filter_map(|p| home.as_ref().map(|h| h.join(p)))
            .chain(["/opt/homebrew/bin/uv", "/usr/local/bin/uv"].map(PathBuf::from))
            .find(|p| p.is_file())
            .unwrap_or_else(|| "uv".into());
        let mut command = Command::new(uv);
        command
            .args(["run", "--frozen", "--no-config", "--project"])
            .arg(root)
            .args(["--python", PYTHON_VERSION.trim()])
            .args(["python", "-u"])
            .arg(root.join(script))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("UV_PROJECT_ENVIRONMENT", root.join(".venv"))
            .env_remove("PYTHONPATH")
            .env_remove("PYTHONHOME")
            .env_remove("VIRTUAL_ENV")
            .env_remove("CONDA_PREFIX")
            .env("HF_HUB_OFFLINE", if online { "0" } else { "1" })
            .env("TRANSFORMERS_OFFLINE", "1")
            .env("HF_HUB_DISABLE_TELEMETRY", "1")
            .env("UV_NO_PROGRESS", "1");
        if online {
            command.env("HF_ENDPOINT", "https://huggingface.co")
                .env("HF_HUB_DISABLE_IMPLICIT_TOKEN", "1")
                .env("HF_HUB_DISABLE_XET", "1");
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        let mut child = command.spawn().map_err(|e| {
            invalid(format!(
                "Could not start uv for MLX. Install uv and try again. {e}"
            ))
        })?;
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            loop {
                let mut line = Vec::new();
                match (&mut reader)
                    .take(1024 * 1024 + 1)
                    .read_until(b'\n', &mut line)
                {
                    Ok(0) => break,
                    Ok(_) if line.len() <= 1024 * 1024 => {
                        if tx.send(Ok(line)).is_err() {
                            break;
                        }
                    }
                    _ => {
                        let _ = tx.send(Err("invalid or oversized MLX worker frame".into()));
                        break;
                    }
                }
            }
        });
        let stderr = std::thread::spawn(move || {
            let mut reader = stderr;
            let mut saved = Vec::new();
            let mut b = [0; 4096];
            while let Ok(n) = reader.read(&mut b) {
                if n == 0 {
                    break;
                }
                let take = n.min(65536 - saved.len());
                saved.extend_from_slice(&b[..take]);
            }
            String::from_utf8_lossy(&saved).into_owned()
        });
        Ok(Self {
            child,
            rx,
            stderr: Some(stderr),
        })
    }
    pub(super) fn send(&mut self, value: &Value) -> Result<()> {
        let input = self
            .child
            .stdin
            .as_mut()
            .ok_or_else(|| invalid("MLX worker stdin closed"))?;
        writeln!(input, "{value}").map_err(|e| invalid(e.to_string()))?;
        input.flush().map_err(|e| invalid(e.to_string()))?;
        Ok(())
    }
    pub(super) fn next(
        &mut self,
        cancel: &AtomicBool,
        deadline: Instant,
    ) -> Result<Option<Vec<u8>>> {
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Err(crate::Error::Cancelled);
            }
            if Instant::now() > deadline {
                return Err(invalid("MLX worker timed out"));
            }
            match self.rx.recv_timeout(Duration::from_millis(100)) {
                Ok(Ok(line)) => return Ok(Some(line)),
                Ok(Err(e)) => return Err(invalid(e)),
                Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(None),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        }
    }
    fn stop(&mut self) {
        #[cfg(unix)]
        {
            let _ = Command::new("/bin/kill")
                .args(["-KILL", "--", &format!("-{}", self.child.id())])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
    pub(super) fn diagnostics(&mut self) -> String {
        self.stop();
        self.stderr
            .take()
            .and_then(|t| t.join().ok())
            .unwrap_or_default()
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        self.stop();
    }
}
