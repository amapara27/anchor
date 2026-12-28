//! Ollama server lifecycle: locate the binary, health-check, and start the
//! daemon when it isn't already running.
//!
//! Anchor's whole point is "local AI without a terminal", so users shouldn't
//! have to launch the Ollama menubar app to get a running server. On startup the
//! app calls [`ensure_running`]: if a server already answers (menubar app, a
//! manual `ollama serve`, a login item — doesn't matter), we reuse it untouched;
//! otherwise we spawn `ollama serve` ourselves and own its lifecycle.

use std::fs::File;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

/// Well-known `ollama` install locations, in priority order.
///
/// A GUI app launched from Finder/Dock does **not** inherit the shell `PATH`
/// (`~/.zshrc` etc.), so `Command::new("ollama")` would fail in a release build
/// while working under `pnpm dev`. Probe the known paths first, then fall back
/// to `PATH` for the terminal-launched dev case.
const BINARY_CANDIDATES: &[&str] = &[
    "/usr/local/bin/ollama",
    "/opt/homebrew/bin/ollama",
    "/Applications/Ollama.app/Contents/Resources/ollama",
];

/// How long to wait for a freshly spawned server to start answering.
const STARTUP_TIMEOUT: Duration = Duration::from_secs(15);

/// How long a server gets to unload its models before it is killed.
const STOP_TIMEOUT: Duration = Duration::from_secs(3);

/// llama-server's limit on past prompts kept in memory on top of the model, in MiB.
const PROMPT_CACHE_VAR: &str = "LLAMA_ARG_CACHE_RAM";

/// A sixteenth of memory: 1 GiB on a 16 GB Mac, up to llama-server's own 8 GiB,
/// which it would otherwise use on any Mac.
fn prompt_cache_mib() -> u64 {
    anchor_system::telemetry::total_memory_bytes().map_or(1024, |bytes| (bytes / 16 / (1024 * 1024)).clamp(512, 8192))
}

/// Result of trying to make sure a server is running.
#[derive(Debug)]
pub enum EnsureOutcome {
    /// A server was already up; Anchor did not start it and must not stop it.
    AlreadyRunning,
    /// Anchor spawned `ollama serve`; the caller owns this child and should kill
    /// it on app exit.
    Started(Child),
    /// The `ollama` binary couldn't be found — nothing to start.
    NotInstalled,
    /// The binary was found but the server didn't come up in time.
    FailedToStart(String),
}

/// Locates the `ollama` binary, or `None` if it isn't installed.
pub fn locate_binary() -> Option<PathBuf> {
    #[cfg(feature = "e2e")]
    if let Some(path) = std::env::var_os("ANCHOR_E2E_OLLAMA_BIN") {
        return Some(PathBuf::from(path)).filter(|p| p.is_file());
    }
    // Without admin rights macOS installs apps to ~/Applications instead.
    let user_app = std::env::var_os("HOME")
        .map(|h| PathBuf::from(h).join("Applications/Ollama.app/Contents/Resources/ollama"));
    BINARY_CANDIDATES
        .iter()
        .map(PathBuf::from)
        .chain(user_app)
        .find(|p| p.is_file())
        .or_else(|| which_in_path("ollama"))
}

/// Finds an executable by scanning `PATH` (the dev/terminal fallback).
fn which_in_path(bin: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(bin))
        .find(|p| p.exists())
}

/// Returns true if an Ollama server answers at `host`.
pub async fn is_running(host: &str) -> bool {
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
    else {
        return false;
    };
    client
        .get(format!("{host}/api/tags"))
        .send()
        .await
        .map(|r| r.status().is_success())
        .unwrap_or(false)
}

/// Polls [`is_running`] until the server answers or `timeout` elapses.
pub async fn wait_ready(host: &str, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if is_running(host).await {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// The log of the server Anchor started last, which [`crate::prompt_cut`] reads.
pub const LOG_FILE: &str = "ollama.log";

/// Replaces the log. The old file is removed, not emptied, so readers can tell them apart.
fn new_log(dir: &Path) -> std::io::Result<File> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join(LOG_FILE);
    let _ = std::fs::remove_file(&path);
    File::create(path)
}

/// Ensures an Ollama server is reachable at `host`, starting one if needed.
///
/// The child inherits this process's environment, so a user-set `OLLAMA_HOST`
/// flows through to `ollama serve` and matches the `host` we health-check.
///
/// `pid_dir` is where a caller that owns the server records it and keeps its log.
/// The pid is written at spawn, not once it answers, so quitting during startup
/// still finds it.
pub async fn ensure_running(host: &str, pid_dir: Option<&Path>) -> EnsureOutcome {
    if is_running(host).await {
        return EnsureOutcome::AlreadyRunning;
    }
    let Some(binary) = locate_binary() else {
        return EnsureOutcome::NotInstalled;
    };
    let child = match Command::new(&binary)
        .arg("serve")
        .env("OLLAMA_NO_CLOUD", "1")
        .env(PROMPT_CACHE_VAR, std::env::var_os(PROMPT_CACHE_VAR).unwrap_or_else(|| prompt_cache_mib().to_string().into()))
        .stdout(Stdio::null())
        // Without a log the server still has to start.
        .stderr(pid_dir.and_then(|dir| new_log(dir).ok()).map_or_else(Stdio::null, Stdio::from))
        .spawn()
    {
        Ok(child) => child,
        Err(e) => return EnsureOutcome::FailedToStart(e.to_string()),
    };
    if let Some(dir) = pid_dir {
        record_pid(dir, child.id());
    }

    if wait_ready(host, STARTUP_TIMEOUT).await {
        EnsureOutcome::Started(child)
    } else {
        // Don't leak the process we started if it never became healthy. `wait`
        // reaps it — `kill` alone leaves a zombie for the session's lifetime.
        let mut child = child;
        let _ = child.kill();
        let _ = child.wait();
        if let Some(dir) = pid_dir {
            clear_pid(dir);
        }
        EnsureOutcome::FailedToStart("`ollama serve` did not become ready in time".into())
    }
}

/// Stops a server Anchor started, asking first: a server killed outright can't
/// stop the runner process holding its loaded model.
pub fn stop(mut child: Child) {
    let deadline = Instant::now() + STOP_TIMEOUT;
    if matches!(child.try_wait(), Ok(None)) {
        let _ = Command::new("/bin/kill").arg(child.id().to_string()).status();
    }
    while matches!(child.try_wait(), Ok(None)) {
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Lock file shared by every CLI process using the server.
const USERS_FILE: &str = "ollama.users.lock";

fn users_file(dir: &Path) -> std::io::Result<File> {
    std::fs::create_dir_all(dir)?;
    File::options().create(true).truncate(false).write(true).open(dir.join(USERS_FILE))
}

/// Marks this process as using the server until the file closes, so quitting the
/// app leaves it up. Waits out an app that is already stopping it.
pub fn join_users(dir: &Path) -> std::io::Result<File> {
    let file = users_file(dir)?;
    file.lock_shared()?;
    Ok(file)
}

/// Keeps new users out while the server is stopped; `None` while it has any.
pub fn lock_out_users(dir: &Path) -> Option<File> {
    users_file(dir).ok().filter(|file| file.try_lock().is_ok())
}

/// File recording the pid of the `ollama serve` Anchor owns.
const PID_FILE: &str = "ollama.pid";

/// Records the pid of a server Anchor started, so a later launch can clean it up.
///
/// Teardown lives in the app's exit handler, which a panic (the release profile
/// is `panic = "abort"`) or a force-quit never reaches — leaving a server running
/// that Anchor believes it doesn't own, and will refuse to stop. Best-effort: a
/// failed write only costs the reap.
pub fn record_pid(dir: &std::path::Path, pid: u32) {
    let _ = std::fs::create_dir_all(dir);
    let _ = std::fs::write(dir.join(PID_FILE), pid.to_string());
}

/// Forgets the recorded pid after a clean shutdown.
pub fn clear_pid(dir: &std::path::Path) {
    let _ = std::fs::remove_file(dir.join(PID_FILE));
}

/// Kills a server left behind by a previous run, if one is still alive.
///
/// Verifies the pid is still an `ollama` process before signalling it: pids are
/// recycled, and killing whatever inherited the number would be far worse than
/// leaving a stray server. A missing, unparseable, dead or reused pid is a silent
/// no-op, which is also every case on a normal launch.
pub fn reap_orphan(dir: &std::path::Path) {
    let path = dir.join(PID_FILE);
    let Ok(raw) = std::fs::read_to_string(&path) else { return };
    let _ = std::fs::remove_file(&path);
    let Ok(pid) = raw.trim().parse::<u32>() else { return };
    if !is_ollama_process(pid) {
        return;
    }
    let _ = Command::new("/bin/kill").arg(pid.to_string()).status();
}

/// Whether `pid` currently belongs to an `ollama` process.
///
/// Fixed argv with a numeric argument — nothing here is caller-controlled text.
fn is_ollama_process(pid: u32) -> bool {
    Command::new("/bin/ps")
        .args(["-p", &pid.to_string(), "-o", "comm="])
        .output()
        .is_ok_and(|out| {
            String::from_utf8_lossy(&out.stdout)
                .trim()
                .rsplit('/')
                .next()
                .is_some_and(|name| name == "ollama")
        })
}
