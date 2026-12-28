//! The Model Hub: Anchor's unified registry of locally available models.
//!
//! It discovers what's installed by querying the local Ollama server's REST API
//! ([`ollama`]), persists that to a small SQLite cache ([`db`]) so the app still
//! works when Ollama is offline, and drives pulls/removals. This crate is free of
//! any Tauri/UI dependency so it stays testable and reusable from a future CLI.

#[cfg(all(feature = "e2e", not(debug_assertions)))]
compile_error!("e2e overrides must never be enabled in release builds");

use std::collections::HashMap;
use std::path::PathBuf;

use anchor_core::Model;
use rusqlite::Connection;

pub mod bench;
pub mod chat;
pub mod comparison;
pub mod db;
pub mod gguf;
pub mod hugging_face;
pub mod library;
pub mod ollama;
pub mod prompt_cut;
pub mod prompt_set;
pub mod prompt_wait;
pub mod server;
pub mod status;
pub mod storage;
pub mod rule_check;
pub mod tool_check;

pub use bench::{BenchProgress, RepeatsMode, Scenario, CATALOG, SUITE_ID, SUITE_VERSION};
pub use db::{Conversation, Preset, StoredMessage, DEFAULT_PRESET_ID};
pub use chat::ChatEvent;
pub use comparison::{Choice, ComparedAnswer, ComparedModel, ComparedPrompt, Comparison};
pub use prompt_set::PromptSet;
pub use prompt_wait::{PromptWait, PromptWaitSize};
pub use rule_check::RuleCheck;
pub use tool_check::{ToolCheck, ToolCheckProgress};
pub use ollama::{ChatMessage, ChatRequest, ContextCopy, GenerateRequest, GenerationStats, PullProgress};

use serde::Serialize;

/// Which model of a comparison an event belongs to.
///
/// Mirrored on the frontend as `Slot` in `types.ts` (`"a" | "b" | "c"`).
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Slot {
    A,
    B,
    C,
}

/// Lifecycle phase of one model's run within a comparison.
///
/// Mirrored on the frontend as `Phase` in `types.ts`.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    /// Waiting its turn (the other model is currently running).
    Queued,
    /// Weights are loading into RAM (no token has arrived yet).
    Loading,
    /// Tokens are streaming.
    Generating,
    /// Finished; weights have been evicted.
    Done,
}

/// A single streamed event from [`Registry::compare`], carrying everything the
/// comparison UI needs: download progress, per-token deltas, the final buffered
/// response with stats, or a per-slot failure.
///
/// Mirrored on the frontend as the `CompareEvent` union in `types.ts`, keyed on
/// the `kind` tag.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CompareEvent {
    /// Download progress while a not-yet-installed model is pulled.
    Pull { slot: Slot, progress: PullProgress },
    /// A lifecycle transition for the slot.
    Status { slot: Slot, phase: Phase },
    /// One streamed response delta (for liveness; the frontend may buffer these).
    Token { slot: Slot, text: String },
    /// The final, complete response and its generation stats.
    Result {
        slot: Slot,
        response: String,
        stats: GenerationStats,
    },
    /// The slot failed (pull or generation error); the other slot still runs.
    Failed { slot: Slot, message: String },
}

/// Default address of a locally running Ollama server.
pub const DEFAULT_HOST: &str = "http://localhost:11434";

/// The resolved Ollama base URL (honours `OLLAMA_HOST`, else [`DEFAULT_HOST`]).
///
/// Exposed so the Tauri shell can health-check / start the server against the
/// exact host a [`Registry`] will talk to.
pub fn ollama_host() -> String {
    host_from_env()
}

/// Resolves the Ollama host from `OLLAMA_HOST`, falling back to [`DEFAULT_HOST`].
///
/// An empty/unset var yields the default.
fn host_from_env() -> String {
    normalize_host(std::env::var("OLLAMA_HOST").ok().as_deref())
}

/// Normalises a raw `OLLAMA_HOST` value into a base URL (pure; see
/// [`host_from_env`]) by Ollama's own rules: the port defaults to 11434 without
/// a scheme, 80 with `http://` and 443 with `https://`, also when it is invalid.
fn normalize_host(raw: Option<&str>) -> String {
    let raw = raw.unwrap_or_default().trim().trim_matches(['"', '\'']);
    if raw.is_empty() {
        return DEFAULT_HOST.to_string();
    }
    let (scheme, rest, default_port) = match raw.split_once("://") {
        None => ("http", raw, 11434),
        Some(("https", rest)) => ("https", rest, 443),
        Some((scheme, rest)) => (scheme, rest, 80),
    };
    let (authority, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    let (user, address) = authority.split_at(authority.rfind('@').map_or(0, |i| i + 1));
    let (host, port) = match address.rsplit_once(':') {
        // An unbracketed IPv6 address is all host.
        Some((h, p)) if !h.contains(':') || h.ends_with(']') => (h, p.parse::<u16>().unwrap_or(default_port)),
        _ => (address, default_port),
    };
    let host = match host {
        "" => "127.0.0.1".to_string(),
        h if h.contains(':') && !h.starts_with('[') => format!("[{h}]"),
        h => h.to_string(),
    };
    format!("{scheme}://{user}{host}:{port}{}", path.trim_end_matches('/'))
}

/// Whether a base URL resolves to this machine.
///
/// `OLLAMA_HOST` is honoured verbatim, so it can point at another machine —
/// which sends every prompt and response off this Mac, contradicting the promise
/// the rest of Anchor makes. False here drives an explicit warning rather than
/// silent remote inference.
///
/// `0.0.0.0` counts: it is a bind address rather than a destination, and a
/// server listening on it is still the local one.
pub fn is_local_host(host: &str) -> bool {
    let after_scheme = host.split_once("://").map_or(host, |(_, rest)| rest);
    let authority = after_scheme.split('/').next().unwrap_or("");
    // A bracketed IPv6 literal ends at `]`; everything else drops a trailing port.
    let h = match authority.strip_prefix('[') {
        Some(rest) => rest.split(']').next().unwrap_or(""),
        None => authority.rsplit_once(':').map_or(authority, |(h, _)| h),
    };
    matches!(h, "localhost" | "127.0.0.1" | "0.0.0.0" | "::1" | "::")
}

/// `n` random bytes from the system CSPRNG, hex-encoded. Used for install,
/// conversation and message ids without pulling in a uuid crate.
pub fn rand_hex(n: usize) -> std::io::Result<String> {
    let mut bytes = vec![0u8; n];
    std::io::Read::read_exact(&mut std::fs::File::open("/dev/urandom")?, &mut bytes)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// This install's anonymous id, created in `dir` on first use.
///
/// A random value in a file, deliberately *not* derived from the hardware: it
/// exists so someone can update or withdraw their own benchmark submissions, and
/// must not double as a machine fingerprint. Lives here rather than in the Tauri
/// shell so the CLI's runs are attributed to the same install as the app's.
pub fn install_id(dir: &std::path::Path) -> std::io::Result<String> {
    let path = dir.join("install_id");
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let trimmed = existing.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_string());
        }
    }
    let id = rand_hex(16)?;
    let _ = std::fs::create_dir_all(dir);
    std::fs::write(&path, &id)?;
    Ok(id)
}

/// Errors surfaced by the registry. Stringified at the Tauri boundary.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// An HTTP / Ollama transport failure.
    #[error("ollama request failed: {0}")]
    Http(String),
    #[error("ollama request timed out: {0}")]
    Timeout(String),
    /// An error the Ollama server reported in a response body (HTTP 200), e.g. a
    /// `{"error": "..."}` frame mid-pull for an unknown model.
    #[error("ollama error: {0}")]
    Ollama(String),
    #[error("MLX worker: {0}")]
    Native(String),
    /// A SQLite failure.
    #[error("registry database error: {0}")]
    Db(#[from] rusqlite::Error),
    /// A JSON (de)serialisation failure.
    #[error("malformed response: {0}")]
    Json(#[from] serde_json::Error),
    /// The user cancelled a long-running operation. Not a failure — callers
    /// should treat it as a normal terminal state, not surface it as an error.
    #[error("cancelled")]
    Cancelled,
    #[error("{0}")]
    Work(String),
}

/// Convenience alias for registry results.
pub type Result<T> = std::result::Result<T, Error>;

/// The saved results for one installed build.
#[derive(Debug, Clone, Serialize)]
pub struct SavedChecks {
    pub tool_check: Option<ToolCheck>,
    pub prompt_wait: Option<PromptWait>,
    /// No result for this build, but one for an earlier build of the same name.
    pub tool_check_outdated: bool,
    pub rule_check: Option<RuleCheck>,
    pub rule_check_outdated: bool,
    pub prompt_wait_outdated: bool,
}

/// The unified registry of locally known models.
///
/// Holds only the cache path and Ollama host — never a live DB connection — so a
/// fresh, short-lived [`Connection`] is opened per operation. That keeps the
/// async methods `Send` (a `rusqlite::Connection` must not be held across an
/// `.await`) and sidesteps any shared-connection locking.
#[derive(Debug, Clone)]
pub struct Registry {
    db_path: PathBuf,
    host: String,
}

impl Registry {
    /// An OS-owned lock coordinates separate frontends and releases on process exit.
    pub fn try_work_lock(&self) -> Result<std::fs::File> {
        let path = self.db_path.with_extension("work.lock");
        let file = std::fs::OpenOptions::new().create(true).truncate(false).write(true)
            .open(path).map_err(|e| Error::Work(e.to_string()))?;
        file.try_lock().map_err(|e| Error::Work(format!("Model work is busy in another Anchor operation; retry when it finishes ({e})")))?;
        Ok(file)
    }
    /// Opens (creating if needed) the registry cache at `db_path`, ensuring the
    /// parent directory and schema exist.
    ///
    /// The Ollama host honours the `OLLAMA_HOST` environment variable (the same
    /// knob the `ollama` CLI uses) so a server bound to a non-default address or
    /// port is still reachable; it falls back to [`DEFAULT_HOST`] when unset. A
    /// bare `host:port` (no scheme) is normalised to an `http://` URL.
    pub fn open(db_path: impl Into<PathBuf>) -> Result<Self> {
        Self::open_with_host(db_path, host_from_env())
    }

    /// Like [`open`](Self::open) but with an explicit Ollama host (e.g. tests).
    pub fn open_with_host(db_path: impl Into<PathBuf>, host: impl Into<String>) -> Result<Self> {
        let db_path = db_path.into();
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| {
                Error::Db(rusqlite::Error::SqliteFailure(
                    rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CANTOPEN),
                    Some(e.to_string()),
                ))
            })?;
        }
        let registry = Self {
            db_path,
            host: host.into(),
        };
        db::migrate(&mut registry.connect()?)?;
        Ok(registry)
    }

    /// Saved results for every installed build, by model name. Asks Ollama once.
    pub async fn saved_checks(&self) -> Result<HashMap<String, SavedChecks>> {
        let installed = ollama::installed_digests(&self.host).await?;
        let conn = self.connect()?;
        installed
            .into_iter()
            .map(|(model, digest)| {
                let tool_check: Option<ToolCheck> = db::read_check(&conn, &digest, tool_check::QUESTION_SET)?;
                let rule_check: Option<RuleCheck> = db::read_check(&conn, &digest, rule_check::RULE_SET)?;
                let prompt_wait = db::read_prompt_wait(&conn, &digest)?;
                let checks = SavedChecks {
                    tool_check_outdated: tool_check.is_none() && db::has_tool_check(&conn, &model, tool_check::QUESTION_SET)?,
                    prompt_wait_outdated: prompt_wait.is_none() && db::has_prompt_wait(&conn, &model)?,
                    tool_check,
                    rule_check_outdated: rule_check.is_none() && db::has_tool_check(&conn, &model, rule_check::RULE_SET)?,
                    rule_check,
                    prompt_wait,
                };
                Ok((model, checks))
            })
            .collect()
    }

    /// Opens a fresh connection to the cache database.
    fn connect(&self) -> Result<Connection> {
        let conn = Connection::open(&self.db_path)?;
        // Waits out a concurrent writer (e.g. a sync racing the tray poll)
        // instead of failing immediately with SQLITE_BUSY. Readers never block
        // here — measured clean at 4 readers against an 8 s write — so this is
        // purely writer-vs-writer, the realistic case being a `replace_library`
        // overlapping a chat turn's `append_message`.
        //
        // ponytail: past the timeout the loser still fails hard with "database
        // is locked". WAL does *not* help — it gives writers no concurrency, and
        // both journal modes measured identical. Retrying the loser is the real
        // fix; a longer wait covers every write this app actually issues, all of
        // which are milliseconds.
        conn.busy_timeout(std::time::Duration::from_secs(30))?;
        Ok(conn)
    }

    /// Syncs from the live Ollama server: lists installed models, enriches each
    /// with `/api/show` metadata (context window, publisher, and the
    /// architecture fields behind KV sizing — all best-effort), and replaces the
    /// cache. Returns the freshly synced models.
    ///
    /// Enrichment is skipped for models already cached at the same
    /// `modified_at`. GGUF metadata is immutable for a given blob, and Ollama
    /// moves `modified_at` when a tag is re-pulled — the only way the bytes
    /// behind a stable id can change. Without this the UI paid one `/api/show`
    /// per installed model on every mount, every pull and every manual reload.
    pub async fn sync(&self) -> Result<Vec<Model>> {
        let mut models = ollama::list_local_models(&self.host).await?;

        // A cache read failure is not fatal: fall back to enriching everything.
        let cached: HashMap<String, Model> = self
            .cached_models()
            .unwrap_or_default()
            .into_iter()
            .map(|m| (m.id.clone(), m))
            .collect();
        let reusable = |m: &Model| -> Option<&Model> {
            let hit = cached.get(&m.id)?;
            // Only skip the fetch when the answer is already complete: a cached
            // row whose own enrichment failed must be retried, not carried.
            let fresh = hit.modified_at == m.modified_at && m.modified_at.is_some();
            (fresh && hit.arch.is_some()).then_some(hit)
        };

        // Enrichment is best-effort and concurrent: a failing `/api/show` for one
        // model must neither sink nor serialize the whole sync.
        let details = futures_util::future::join_all(models.iter().map(|m| {
            let stale = reusable(m).is_none();
            async move {
                match stale {
                    true => Some(ollama::show_details(&self.host, &m.id).await),
                    false => None,
                }
            }
        }))
        .await;

        for (model, detail) in models.iter_mut().zip(details) {
            match detail {
                Some(Ok(mut d)) => {
                    model.context_tokens = d.context_tokens;
                    model.publisher = d.publisher;
                    d.arch.draft = draft_arch(gguf::local_draft_info(&model.id));
                    model.arch = (!d.arch.is_empty()).then_some(d.arch);
                }
                Some(Err(_)) => {}
                // Unchanged since the last sync — carry the cached enrichment
                // forward, since `replace_all` rewrites the whole table.
                None => {
                    let hit = &cached[&model.id];
                    model.context_tokens = hit.context_tokens;
                    model.publisher = hit.publisher.clone();
                    model.arch = hit.arch.clone();
                }
            }
        }
        // No `.await` is held across this connection, so it stays `Send`-safe.
        let mut conn = self.connect()?;
        db::replace_all(&mut conn, &models)?;
        Ok(models)
    }

    /// Returns the last-synced models from the cache (works while offline).
    pub fn cached_models(&self) -> Result<Vec<Model>> {
        db::read_all(&self.connect()?)
    }

    /// Pulls a model via Ollama, forwarding each progress event to `on_progress`.
    ///
    /// Setting `cancel` aborts the pull and returns [`Error::Cancelled`] — see
    /// [`ollama::pull`]. The cache is refreshed on the next [`sync`](Self::sync);
    /// callers typically re-list afterwards to pick up the newly installed model.
    pub async fn pull<F>(
        &self,
        id: &str,
        cancel: &std::sync::atomic::AtomicBool,
        on_progress: F,
    ) -> Result<()>
    where
        F: FnMut(PullProgress) + Send,
    {
        ollama::pull(&self.host, id, cancel, on_progress).await
    }

    /// Makes `name`, a copy of `from` that loads with `num_ctx`. See [`ollama::create_context_copy`].
    pub async fn create_context_copy(&self, from: &str, name: &str, num_ctx: u32) -> Result<ContextCopy> {
        ollama::create_context_copy(&self.host, from, name, num_ctx).await
    }

    /// The context set on the model itself. See [`ollama::model_num_ctx`].
    pub async fn model_num_ctx(&self, model: &str) -> Result<Option<u64>> {
        ollama::model_num_ctx(&self.host, model).await
    }

    /// Removes a model from Ollama and drops it from the cache.
    pub async fn remove(&self, id: &str) -> Result<()> {
        ollama::delete(&self.host, id).await?;
        db::delete_one(&self.connect()?, id)?;
        Ok(())
    }

    /// Runs a streaming generation, forwarding each token delta to `on_token` and
    /// returning the full text plus final [`GenerationStats`].
    ///
    /// Uncancellable by design: every caller is a short fixed-size call (an
    /// eviction, a comparison turn). The benchmark suite, which does need to
    /// stop, calls [`ollama::generate`] directly with a real flag.
    pub async fn generate<F>(
        &self,
        req: &GenerateRequest,
        on_token: F,
    ) -> Result<(String, GenerationStats)>
    where
        F: FnMut(&str) + Send,
    {
        ollama::generate(&self.host, req, &ollama::NEVER_CANCEL, on_token).await
    }

    /// Runs a streaming multi-turn chat, forwarding each token delta to
    /// `on_token` and returning the full assistant text plus final stats.
    pub async fn chat<F>(
        &self,
        req: &ChatRequest,
        cancel: &std::sync::atomic::AtomicBool,
        on_token: F,
    ) -> Result<(String, String, GenerationStats)>
    where
        F: FnMut(bool, &str) + Send,
    {
        ollama::chat(&self.host, req, cancel, on_token).await
    }

    // --- Chat persistence: thin wrappers over `db`, one connection each. ---

    /// Lists conversations, most-recently-updated first.
    pub fn list_conversations(&self) -> Result<Vec<Conversation>> {
        db::list_conversations(&self.connect()?)
    }

    /// Creates a conversation with the given id/title/model at `now_ms`.
    ///
    /// `preset_id` of `None` leaves it on the default preset.
    pub fn create_conversation(
        &self,
        id: &str,
        title: &str,
        model: &str,
        preset_id: Option<String>,
        now_ms: i64,
    ) -> Result<Conversation> {
        let conv = Conversation {
            id: id.to_string(),
            title: title.to_string(),
            model: model.to_string(),
            preset_id,
            created_ms: now_ms,
            updated_ms: now_ms,
        };
        db::insert_conversation(&self.connect()?, &conv)?;
        Ok(conv)
    }

    /// Reads a conversation's messages in chronological order.
    pub fn messages_for(&self, conversation_id: &str) -> Result<Vec<StoredMessage>> {
        db::messages_for(&self.connect()?, conversation_id)
    }

    /// The model a conversation currently uses (`None` if it doesn't exist).
    pub fn conversation_model(&self, id: &str) -> Result<Option<String>> {
        db::conversation_model(&self.connect()?, id)
    }

    /// Appends one message and bumps the conversation's `updated_ms`.
    pub fn append_message(&self, conversation_id: &str, m: &StoredMessage) -> Result<()> {
        db::append_message(&self.connect()?, conversation_id, m)
    }

    /// Renames a conversation.
    pub fn rename_conversation(&self, id: &str, title: &str) -> Result<()> {
        db::rename_conversation(&self.connect()?, id, title)
    }

    /// Points a conversation at a different model.
    pub fn set_conversation_model(&self, id: &str, model: &str) -> Result<()> {
        db::set_conversation_model(&self.connect()?, id, model)
    }

    /// Deletes a conversation and all of its messages.
    pub fn delete_conversation(&self, id: &str) -> Result<()> {
        db::delete_conversation(&self.connect()?, id)
    }

    /// Rewinds to the prompt behind a message, returning it. Backs Regenerate.
    pub fn rewind_to_prompt(&self, conversation_id: &str, message_id: &str) -> Result<Option<String>> {
        db::rewind_to_prompt(&self.connect()?, conversation_id, message_id)
    }

    // --- The public Ollama library: everything installable, not just installed. ---

    /// The full Ollama library listing, served from cache when it's younger than
    /// `max_age_ms` and re-scraped otherwise.
    ///
    /// Three rules, in order, because the source is a website we don't control:
    /// 1. A fresh cache is used as-is — browsing never waits on the network.
    /// 2. A fetch that yields **zero** models is treated as a failure, not as an
    ///    empty library. That's what a redesign looks like, and replacing a good
    ///    catalog with nothing is the one outcome worse than stale data.
    /// 3. Any failure falls back to the cache however old it is; only an empty
    ///    cache surfaces the error.
    pub async fn library(&self, max_age_ms: i64, now_ms: i64) -> Result<Vec<library::LibraryEntry>> {
        let (cached, fetched_ms) = db::read_library(&self.connect()?)?;
        if !cached.is_empty() && fetched_ms.is_some_and(|at| now_ms - at < max_age_ms) {
            return Ok(cached);
        }

        match library::fetch_library().await {
            Ok(fresh) if !fresh.is_empty() => {
                db::replace_library(&mut self.connect()?, &fresh, now_ms)?;
                Ok(fresh)
            }
            // Parsed to nothing, or the fetch failed: keep what we had.
            Ok(_) if !cached.is_empty() => Ok(cached),
            Ok(_) => Err(Error::Http(
                "couldn't read the Ollama library listing (the page format may have changed)".into(),
            )),
            Err(_) if !cached.is_empty() => Ok(cached),
            Err(e) => Err(e),
        }
    }

    /// Architecture metadata for a tag that may not be installed, so browsing
    /// can size its KV cache exactly instead of guessing from parameter count.
    ///
    /// Reads the model's GGUF header from the registry — about a megabyte, never
    /// the weights — and caches the answer against the manifest `digest` the
    /// listing already carries. A digest is immutable, so a hit is good forever;
    /// a tag re-pointed at a new build simply misses and re-reads.
    ///
    /// An unreadable header is cached as `None` rather than left absent, so a
    /// model Anchor cannot parse is not re-fetched on every visit. `Ok(None)`
    /// therefore means "looked, and there is no answer", not "didn't look".
    pub async fn tag_arch(
        &self,
        tag: &str,
        digest: &str,
        now_ms: i64,
    ) -> Result<Option<anchor_core::ArchMeta>> {
        if let Some(hit) = db::read_tag_arch(&self.connect()?, tag, digest)? {
            return Ok(hit);
        }
        // A failed *fetch* is transient (offline, rate limit) and must not be
        // cached — only a successful read that yielded nothing usable is.
        let arch = gguf::fetch_model_info(tag).await?.arch();
        db::write_tag_arch(&self.connect()?, tag, digest, arch.as_ref(), now_ms)?;
        Ok(arch)
    }

    /// Every pullable tag of one library model. Not cached — it's only fetched
    /// when a row is expanded, and a stale tag list is worse than a short wait.
    pub async fn library_tags(&self, name: &str) -> Result<Vec<library::LibraryTag>> {
        library::fetch_tags(name).await
    }

    // --- Presets: named generation settings, resolved per conversation. ---

    /// Lists presets, default first.
    pub fn presets(&self) -> Result<Vec<Preset>> {
        db::list_presets(&self.connect()?)
    }

    /// Creates or updates one preset.
    pub fn save_preset(&self, preset: &Preset) -> Result<()> {
        if preset.id.trim().is_empty() || preset.name.trim().is_empty()
            || preset.temperature.is_some_and(|n| !n.is_finite() || !(0.0..=2.0).contains(&n))
            || preset.top_p.is_some_and(|n| !n.is_finite() || !(0.0..=1.0).contains(&n))
            || preset.num_ctx == Some(0) {
            return Err(Error::Work("invalid preset: require an id/name, temperature 0–2, top-p 0–1 and positive context".into()));
        }
        db::upsert_preset(&self.connect()?, preset)
    }

    /// Deletes a preset (the default is protected) and detaches its conversations.
    pub fn delete_preset(&self, id: &str) -> Result<()> {
        db::delete_preset(&self.connect()?, id)
    }

    /// Points a conversation at a preset; `None` returns it to the default.
    pub fn set_conversation_preset(&self, id: &str, preset_id: Option<&str>) -> Result<()> {
        db::set_conversation_preset(&self.connect()?, id, preset_id)
    }

    /// The preset a conversation runs under (its own, else the default).
    pub fn preset_for_conversation(&self, conversation_id: &str) -> Result<Option<Preset>> {
        db::preset_for_conversation(&self.connect()?, conversation_id)
    }

    /// Evicts a model's weights from Ollama with a zero-length, `keep_alive: 0`
    /// generate. Used to guarantee nothing stays resident after a run, on cancel,
    /// or on app exit. Best-effort at the call site (a down server just errors).
    pub async fn unload(&self, model: &str) -> Result<()> {
        let req = GenerateRequest {
            model: model.to_string(),
            prompt: String::new(),
            system: None,
            num_predict: Some(0),
            keep_alive_secs: 0,
            think: None,
            num_ctx: None,
            temperature: None,
            fixed_sampling: false,
        };
        self.generate(&req, |_| {}).await.map(|_| ())
    }

    /// Whether a model is currently installed in Ollama. Queries the live server
    /// (`/api/tags`) rather than the cache, so a model pulled this session — but
    /// not yet re-synced — is still detected.
    pub async fn is_installed(&self, id: &str) -> Result<bool> {
        let models = ollama::list_local_models(&self.host).await?;
        Ok(models.iter().any(|m| m.id == id))
    }

    /// Compares two models against one prompt, emitting [`CompareEvent`]s as it
    /// goes. The whole reason this is **sequential** (slot A fully, then slot B)
    /// is the RAM constraint: each model uses `keep_alive: 0`, so its weights are
    /// evicted the instant it finishes, freeing memory before the next loads.
    ///
    /// A missing model is pulled first (streaming [`CompareEvent::Pull`]). A pull
    /// or generation failure is reported as [`CompareEvent::Failed`] for that slot
    /// only; the other slot still runs.
    pub async fn compare<F>(&self, model_a: &str, model_b: &str, prompt: &str, on_event: F)
    where
        F: FnMut(CompareEvent) + Send,
    {
        self.compare_cancellable(model_a, model_b, prompt, None, &ollama::NEVER_CANCEL, on_event).await;
    }

    /// [`compare`](Self::compare) at a chosen context (`None` leaves Ollama's default), stoppable through `cancel`.
    pub async fn compare_cancellable<F>(&self, model_a: &str, model_b: &str, prompt: &str, num_ctx: Option<u32>, cancel: &std::sync::atomic::AtomicBool, on_event: F)
    where F: FnMut(CompareEvent) + Send,
    {
        self.compare_models(&[model_a, model_b], prompt, num_ctx, cancel, on_event).await;
    }

    /// [`compare_cancellable`](Self::compare_cancellable) for two or three models.
    pub async fn compare_models<F>(&self, models: &[&str], prompt: &str, num_ctx: Option<u32>, cancel: &std::sync::atomic::AtomicBool, mut on_event: F)
    where F: FnMut(CompareEvent) + Send,
    {
        let slots = [Slot::A, Slot::B, Slot::C];
        // Seed every pane as queued so the UI can render the side-by-side layout
        // immediately, then drive each slot through its lifecycle in turn.
        for (slot, _) in slots.into_iter().zip(models) {
            on_event(CompareEvent::Status { slot, phase: Phase::Queued });
        }
        for (slot, id) in slots.into_iter().zip(models) {
            if cancel.load(std::sync::atomic::Ordering::Relaxed) {
                on_event(CompareEvent::Failed { slot, message: "Comparison stopped".into() });
                continue;
            }
            self.compare_one(slot, id, prompt, num_ctx, cancel, &mut on_event).await;
        }
    }

    /// Runs one slot of a [`compare`](Self::compare): ensure installed (pulling if
    /// needed), then generate, emitting status/token/result events along the way.
    async fn compare_one<F>(&self, slot: Slot, id: &str, prompt: &str, num_ctx: Option<u32>, cancel: &std::sync::atomic::AtomicBool, on_event: &mut F)
    where
        F: FnMut(CompareEvent) + Send,
    {
        match self.is_installed(id).await {
            Ok(true) => {}
            Ok(false) => {
                let pulled = self
                    .pull(id, cancel, |progress| {
                        on_event(CompareEvent::Pull { slot, progress })
                    })
                    .await;
                if let Err(e) = pulled {
                    on_event(CompareEvent::Failed {
                        slot,
                        message: e.to_string(),
                    });
                    return;
                }
            }
            Err(e) => {
                on_event(CompareEvent::Failed {
                    slot,
                    message: e.to_string(),
                });
                return;
            }
        }

        // Weights load on the first request; the UI shows "loading" until the
        // first token arrives, at which point we flip to "generating".
        on_event(CompareEvent::Status {
            slot,
            phase: Phase::Loading,
        });
        let req = GenerateRequest { num_ctx, ..GenerateRequest::for_comparison(id, prompt) };
        let mut started = false;
        let result = ollama::generate(&self.host, &req, cancel, |tok| {
                if !started {
                    started = true;
                    on_event(CompareEvent::Status {
                        slot,
                        phase: Phase::Generating,
                    });
                }
                on_event(CompareEvent::Token {
                    slot,
                    text: tok.to_string(),
                });
            })
            .await;

        let _ = self.unload(id).await;
        match result {
            Ok((response, stats)) => {
                on_event(CompareEvent::Result {
                    slot,
                    response,
                    stats,
                });
                on_event(CompareEvent::Status {
                    slot,
                    phase: Phase::Done,
                });
            }
            Err(e) => on_event(CompareEvent::Failed {
                slot,
                message: e.to_string(),
            }),
        }
    }
}

/// A drafter's header as architecture metadata; `None` when absent or empty.
fn draft_arch(info: Option<serde_json::Map<String, serde_json::Value>>) -> Option<Box<anchor_core::ArchMeta>> {
    let arch = ollama::details_from_info(&info?).arch;
    (!arch.is_empty()).then(|| Box::new(arch))
}
