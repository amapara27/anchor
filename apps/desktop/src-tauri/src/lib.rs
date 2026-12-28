//! Tauri shell for Anchor.
//!
//! This crate is deliberately thin: every command here is a small wrapper that
//! delegates to the domain crates. Model discovery, the SQLite cache, Ollama
//! calls, and the server lifecycle all live in [`anchor_hub`]; commands just
//! resolve the cache path, make sure the Ollama server is up, call the registry,
//! and adapt errors to strings for the IPC boundary.

use std::process::Child;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use anchor_core::{BenchRun, HardwareProfile, HwIdentity, Model, StorageScan};
use anchor_hub::server::{self, EnsureOutcome};
use anchor_hub::{
    BenchProgress, ChatEvent, CompareEvent, Comparison, Conversation, GenerationStats, Preset,
    PromptSet, PromptWait, PullProgress, Registry, RepeatsMode, RuleCheck, StoredMessage, ToolCheck, ToolCheckProgress,
};
use anchor_system::Profiler;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, RunEvent};

#[cfg(not(feature = "native-e2e"))]
mod tray;
#[cfg(all(dev, target_os = "macos"))]
mod dev_icon;

/// Owns Anchor's relationship to the Ollama server.
///
/// - `child` holds the `ollama serve` process Anchor started, if any, so it can
///   be stopped on exit. It stays `None` when a server was already running (we
///   never kill a server we didn't start).
/// - `start_lock` serializes startup so two commands firing at once (e.g. an
///   initial `list_models` while the user clicks download) can't both observe a
///   down server and each spawn `ollama serve`. The holder re-checks liveness
///   inside [`server::ensure_running`] before spawning.
/// - `compare_lock` serializes [`compare_models`] runs so two side-by-side
///   comparisons can't load models concurrently and exhaust RAM — the whole
///   point of the feature is that only one model is resident at a time.
/// - `pulls` maps a model id to the flag its in-flight download watches, so
///   [`cancel_download`] can stop a pull that [`download_model`] is still
///   awaiting. Entries are removed by the pull that owns them.
/// - `chats` is the same idea for generation: a conversation id to the flag its
///   in-flight turn watches, so [`stop_chat`] can end a turn the user no longer
///   wants. Keyed per conversation, since two conversations can generate at once.
/// - `bench_cancel` is [`stop_benchmark`]'s flag. ponytail: one flag, not a map
///   — `compare_lock` and the disabled Run button already mean at most one suite
///   is ever in flight, so there is nothing to key it by.
/// - `work` is the cross-process work lock while one of Anchor's own runs holds
///   it, so quitting can tell that apart from a CLI's.
/// - `loaded` names the models Anchor loaded, the only ones quitting may unload
///   from a server it didn't start.
/// - `cut_log` remembers how far [`prompt_cuts`] has read Ollama's logs.
#[derive(Default)]
struct ServerState {
    child: Mutex<Option<Child>>,
    start_lock: tokio::sync::Mutex<()>,
    compare_lock: tokio::sync::Mutex<()>,
    pulls: Mutex<std::collections::HashMap<String, std::sync::Arc<AtomicBool>>>,
    chats: Mutex<std::collections::HashMap<String, std::sync::Arc<AtomicBool>>>,
    bench_cancel: AtomicBool,
    comparison_cancel: AtomicBool,
    tool_check_cancel: AtomicBool,
    rule_check_cancel: AtomicBool,
    prompt_wait_cancel: AtomicBool,
    mlx_download: Mutex<Option<std::sync::Arc<AtomicBool>>>,
    work: Mutex<Option<std::fs::File>>,
    loaded: Mutex<std::collections::HashSet<String>>,
    cut_log: Mutex<anchor_hub::prompt_cut::CutLog>,
}

/// One of Anchor's own runs holding the work lock; dropping it releases the lock.
struct OwnWork<'a>(&'a ServerState);

impl Drop for OwnWork<'_> {
    fn drop(&mut self) {
        self.0.work.lock().unwrap().take();
    }
}

impl ServerState {
    /// Takes the work lock shared with the CLI for one of Anchor's own runs.
    fn start_work(&self, registry: &Registry) -> Result<OwnWork<'_>, String> {
        let mut work = self.work.lock().unwrap();
        *work = Some(registry.try_work_lock().map_err(|e| e.to_string())?);
        Ok(OwnWork(self))
    }

    /// Waits behind any other run. `None` once `cancel` is set, so Stop works on a
    /// run that hasn't started.
    async fn turn(&self, cancel: &AtomicBool) -> Option<tokio::sync::MutexGuard<'_, ()>> {
        // Kept across polls, so the run keeps its place in the queue.
        let mut turn = Box::pin(self.compare_lock.lock());
        loop {
            let run = tokio::time::timeout(std::time::Duration::from_millis(100), &mut turn).await;
            if cancel.load(Ordering::Relaxed) { return None; }
            if let Ok(run) = run { return Some(run); }
        }
    }

    /// Records that Anchor is about to load `model`, unless another client already has.
    async fn note_load(&self, registry: &Registry, model: &str) {
        let Ok(resident) = anchor_hub::status::running(registry).await else { return };
        // Ollama always reports the tag, even when a model was asked for without one.
        let name = if model.contains(':') { model.into() } else { format!("{model}:latest") };
        if !resident.iter().any(|m| m.name == name) {
            self.loaded.lock().unwrap().insert(name);
        }
    }

    /// Drops models that are no longer resident: if one comes back, another client loaded it.
    fn forget_unloaded(&self, resident: &[anchor_hub::status::RunningModel]) {
        // A model still loading isn't resident yet, so leave the list alone during a run.
        if self.work.lock().unwrap().is_none() {
            self.loaded.lock().unwrap().retain(|name| resident.iter().any(|m| m.name == *name));
        }
    }
}

/// Builds a [`Registry`] backed by `registry.db` in the app's data directory.
#[cfg(all(feature = "native-e2e", not(debug_assertions)))]
compile_error!("native-e2e automation must never be enabled in release builds");

fn data_dir(app: &AppHandle) -> Result<std::path::PathBuf, tauri::Error> {
    #[cfg(feature = "native-e2e")]
    if let Some(path) = std::env::var_os("ANCHOR_E2E_DATA_DIR") {
        return Ok(std::path::PathBuf::from(path));
    }
    app.path().app_data_dir()
}

fn registry(app: &AppHandle) -> Result<Registry, String> {
    let dir = data_dir(&app)
        .map_err(|e| format!("could not resolve app data dir: {e}"))?;
    Registry::open(dir.join("registry.db")).map_err(|e| e.to_string())
}

/// Makes sure an Ollama server is reachable, starting one if needed.
///
/// Fast-paths the common case (server already up) without locking, then
/// serializes actual startup behind `start_lock` so concurrent commands can't
/// double-spawn: [`server::ensure_running`] re-checks liveness under the lock and
/// only spawns when nothing is listening. A process Anchor starts is stashed in
/// [`ServerState`] so it can be stopped on exit, and its pid recorded so a crash
/// or force-quit doesn't strand a server the next launch won't own.
async fn ensure_server(app: &AppHandle) -> Result<(), String> {
    let host = anchor_hub::ollama_host();
    if server::is_running(&host).await {
        return Ok(());
    }
    let state = app.state::<ServerState>();
    // Only one startup runs at a time; the loser re-checks and sees it up.
    let _start = state.start_lock.lock().await;
    match server::ensure_running(&host, data_dir(app).ok().as_deref()).await {
        EnsureOutcome::AlreadyRunning => Ok(()),
        EnsureOutcome::Started(child) => {
            // Replace any prior handle; killing a stale one avoids orphans.
            let mut guard = state.child.lock().unwrap();
            if let Some(mut old) = guard.replace(child) {
                let _ = old.kill();
                let _ = old.wait(); // reap it; `kill` alone leaves a zombie
            }
            Ok(())
        }
        EnsureOutcome::NotInstalled => Err(
            "Ollama isn't installed (or couldn't be found). Install it from https://ollama.com to manage local models."
                .into(),
        ),
        EnsureOutcome::FailedToStart(e) => Err(format!("Couldn't start the Ollama server: {e}")),
    }
}

/// Lists local models: ensures the server is up, syncs from Ollama and caches the
/// result, falling back to the last-synced cache when Ollama is missing or
/// unreachable.
#[tauri::command]
async fn list_models(app: AppHandle) -> Result<Vec<Model>, String> {
    let registry = registry(&app)?;
    let synced = match ensure_server(&app).await {
        Ok(()) => registry.sync().await.map_err(|e| e.to_string()),
        Err(e) => Err(e),
    };
    match synced {
        Ok(models) => Ok(models),
        // Ollama missing / down / unreachable: serve the last-synced cache so the UI still
        // has data. But if the cache is also empty we'd otherwise return an empty
        // list and silently hide the failure — surface the original sync error so
        // the UI can show *why* nothing appeared instead of a blank library.
        Err(sync_err) => match registry.cached_models() {
            Ok(cached) if !cached.is_empty() => Ok(cached),
            Ok(_) => Err(sync_err),
            Err(db_err) => Err(format!("{sync_err}; cache unavailable: {db_err}")),
        },
    }
}

/// Returns the curated model catalog (authored profiles + display specs) that
/// the library joins against live installed models. This is the backend source
/// of truth that replaces the frontend's old hard-coded catalog.
#[tauri::command]
fn list_catalog() -> Result<Vec<anchor_core::catalog::ModelProfile>, String> {
    anchor_core::catalog::load_profiles().map_err(|e| e.to_string())
}

/// How long the scraped Ollama library listing stays good. Models are published
/// on a scale of days, and the page is ~700 KB — a day-old list is fine.
const LIBRARY_MAX_AGE_MS: i64 = 24 * 60 * 60 * 1000;

/// The full public Ollama library — every model installable from ollama.com,
/// not just the curated suggested profiles.
///
/// Served from a SQLite cache; `refresh: true` forces a re-scrape (the button
/// in the UI). Needs no Ollama server: this is about what *could* be installed.
#[tauri::command]
async fn list_library(
    app: AppHandle,
    refresh: Option<bool>,
) -> Result<Vec<anchor_hub::library::LibraryEntry>, String> {
    // Native tests never contact ollama.com.
    if cfg!(feature = "native-e2e") {
        return Ok(Vec::new());
    }
    let max_age = if refresh.unwrap_or(false) { 0 } else { LIBRARY_MAX_AGE_MS };
    registry(&app)?
        .library(max_age, now_ms())
        .await
        .map_err(|e| e.to_string())
}

/// Every pullable tag of one library model, fetched when a row is expanded.
#[tauri::command]
async fn library_tags(
    app: AppHandle,
    name: String,
) -> Result<Vec<anchor_hub::library::LibraryTag>, String> {
    registry(&app)?
        .library_tags(&name)
        .await
        .map_err(|e| e.to_string())
}

/// Architecture metadata for a browsable tag, so its memory fit can be computed
/// exactly rather than guessed from parameter count.
///
/// Reads the model's GGUF header from the Ollama registry (~1 MB, never the
/// weights) and caches it against `digest` forever. `Ok(None)` means the header
/// was read but carried nothing usable — the UI keeps its labelled estimate.
#[tauri::command]
async fn tag_arch(
    app: AppHandle,
    tag: String,
    digest: String,
) -> Result<Option<anchor_core::ArchMeta>, String> {
    registry(&app)?
        .tag_arch(&tag, &digest, now_ms())
        .await
        .map_err(|e| e.to_string())
}

/// Models on Hugging Face that match `query`, or popular ones when it is empty.
#[tauri::command]
async fn hugging_face_models(app: AppHandle, query: String) -> Result<Vec<anchor_hub::hugging_face::HfModel>, String> {
    registry(&app)?.hugging_face_models(&query).await.map_err(|e| e.to_string())
}

/// What Ollama can download from a public Hugging Face repo, given its link or name.
#[tauri::command]
async fn hugging_face_repo(app: AppHandle, input: String) -> Result<anchor_hub::hugging_face::HfRepo, String> {
    registry(&app)?.hugging_face_repo(&input).await.map_err(|e| e.to_string())
}

/// Like [`tag_arch`], for a file in a Hugging Face repo.
#[tauri::command]
async fn hugging_face_arch(app: AppHandle, repo: String, file: String, digest: String) -> Result<Option<anchor_core::ArchMeta>, String> {
    registry(&app)?.hugging_face_arch(&repo, &file, &digest, now_ms()).await.map_err(|e| e.to_string())
}

/// Pulls a model via Ollama, streaming progress events back over `on_event`.
///
/// Registers a cancel flag under `id` for the duration, so [`cancel_download`]
/// can stop the pull server-side. Returns `Err("cancelled")`, which the frontend
/// treats as a normal terminal state rather than a failure.
#[tauri::command]
async fn download_model(
    app: AppHandle,
    id: String,
    on_event: Channel<PullProgress>,
) -> Result<(), String> {
    let cancel = std::sync::Arc::new(AtomicBool::new(false));
    let state = app.state::<ServerState>();
    {
        let mut pulls = state.pulls.lock().unwrap();
        if pulls.contains_key(&id) { return Err("This model is already downloading".into()); }
        pulls.insert(id.clone(), cancel.clone());
    }
    let result = async {
        ensure_server(&app).await?;
        if cancel.load(Ordering::Relaxed) { return Err("cancelled".into()); }
        registry(&app)?.pull(&id, &cancel, |progress| { let _ = on_event.send(progress); })
            .await.map_err(|e| e.to_string())
    }.await;

    // Owned by this pull, so it goes whichever way the pull ended.
    state.pulls.lock().unwrap().remove(&id);
    result
}

/// Stops an in-flight download.
///
/// Ollama exposes no cancel endpoint, so this trips the flag the pull's stream
/// loop checks; dropping the response closes the connection and Ollama abandons
/// the transfer. Nothing already written to the blob store is removed — a later
/// pull of the same model resumes from it, which is Ollama's own behaviour.
/// Unknown or already-finished ids are a no-op.
#[tauri::command]
fn cancel_download(app: AppHandle, id: String) {
    if let Some(flag) = app.state::<ServerState>().pulls.lock().unwrap().get(&id) {
        flag.store(true, Ordering::Relaxed);
    }
}

/// Makes a copy of a model that loads with a larger context, for other apps.
#[tauri::command]
async fn create_context_copy(app: AppHandle, from: String, name: String, num_ctx: u32) -> Result<anchor_hub::ContextCopy, String> {
    ensure_server(&app).await?;
    registry(&app)?.create_context_copy(&from, &name, num_ctx).await.map_err(|e| e.to_string())
}

/// Compares two or three models against one prompt, streaming progress, tokens,
/// and final results+stats back over `on_event`. Runs the models sequentially
/// (each evicts its weights on finish) so they don't have to fit in RAM at once.
/// Serialized behind `compare_lock` so two runs can't compete for memory. Returns
/// each model's digest, so a saved comparison names the exact builds.
#[tauri::command]
async fn compare_models(
    app: AppHandle,
    models: Vec<String>,
    prompt: String,
    num_ctx: Option<u32>,
    on_event: Channel<CompareEvent>,
) -> Result<Vec<Option<String>>, String> {
    if !(2..=3).contains(&models.len()) {
        return Err("Choose two or three models".into());
    }
    let state = app.state::<ServerState>();
    state.comparison_cancel.store(false, Ordering::Relaxed);
    ensure_server(&app).await?;
    let registry = registry(&app)?;
    let _run = state.compare_lock.lock().await;
    let _work = state.start_work(&registry)?;
    for model in &models {
        state.note_load(&registry, model).await;
    }
    let ids: Vec<&str> = models.iter().map(String::as_str).collect();
    registry
        .compare_models(&ids, &prompt, num_ctx, &state.comparison_cancel, |event| {
            // Best-effort: a dropped channel (UI navigated away) shouldn't error.
            let _ = on_event.send(event);
        })
        .await;
    // Read afterwards: a missing model was only just downloaded.
    let mut digests = Vec::new();
    for model in &models {
        digests.push(installed_digest(model).await);
    }
    Ok(digests)
}

#[tauri::command]
fn save_comparison(app: AppHandle, comparison: Comparison) -> Result<(), String> {
    registry(&app)?.save_comparison(&comparison).map_err(|e| e.to_string())
}

#[tauri::command]
fn list_comparisons(app: AppHandle) -> Result<Vec<Comparison>, String> {
    registry(&app)?.comparisons().map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_comparison(app: AppHandle, id: String) -> Result<(), String> {
    registry(&app)?.delete_comparison(&id).map_err(|e| e.to_string())
}

#[tauri::command]
fn save_prompt_set(app: AppHandle, set: PromptSet) -> Result<(), String> {
    registry(&app)?.save_prompt_set(&set).map_err(|e| e.to_string())
}

#[tauri::command]
fn list_prompt_sets(app: AppHandle) -> Result<Vec<PromptSet>, String> {
    registry(&app)?.prompt_sets().map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_prompt_set(app: AppHandle, id: String) -> Result<(), String> {
    registry(&app)?.delete_prompt_set(&id).map_err(|e| e.to_string())
}

/// Runs a prompt set on two models and returns the id of the saved comparison, or
/// `None` when stopped. The page runs one of these or a comparison at a time, so
/// both stop through [`stop_comparison`].
#[tauri::command]
async fn run_prompt_set(
    app: AppHandle,
    set: PromptSet,
    models: [String; 2],
    num_ctx: Option<u32>,
    on_event: Channel<ToolCheckProgress>,
) -> Result<Option<String>, String> {
    let state = app.state::<ServerState>();
    state.comparison_cancel.store(false, Ordering::Relaxed);
    ensure_server(&app).await?;
    let registry = registry(&app)?;
    let Some(_run) = state.turn(&state.comparison_cancel).await else { return Ok(None) };
    let _work = state.start_work(&registry)?;
    for model in &models {
        state.note_load(&registry, model).await;
    }
    registry
        .run_prompt_set(&set, [&models[0], &models[1]], num_ctx, &state.comparison_cancel, |progress| {
            let _ = on_event.send(progress);
        })
        .await
        .map(|comparison| comparison.map(|c| c.id))
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn stop_comparison(app: AppHandle) {
    app.state::<ServerState>().comparison_cancel.store(true, Ordering::Relaxed);
}

/// Runs the early-rules check, otherwise like [`check_tools`].
#[tauri::command]
async fn check_rules(app: AppHandle, model: String, on_event: Channel<ToolCheckProgress>) -> Result<(), String> {
    let state = app.state::<ServerState>();
    state.rule_check_cancel.store(false, Ordering::Relaxed);
    ensure_server(&app).await?;
    let registry = registry(&app)?;
    let Some(_run) = state.turn(&state.rule_check_cancel).await else { return Ok(()) };
    let _work = state.start_work(&registry)?;
    state.note_load(&registry, &model).await;
    registry
        .check_rules(&model, &state.rule_check_cancel, |progress| {
            let _ = on_event.send(progress);
        })
        .await
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn stop_rule_check(app: AppHandle) {
    app.state::<ServerState>().rule_check_cancel.store(true, Ordering::Relaxed);
}

#[tauri::command]
async fn saved_rule_check(app: AppHandle, model: String) -> Result<Option<RuleCheck>, String> {
    registry(&app)?.saved_rule_check(&model).await.map_err(|e| e.to_string())
}

/// Runs the tool-call check on one model and saves the result, unless it is
/// stopped. Serialized behind `compare_lock` like every other run.
#[tauri::command]
async fn check_tools(app: AppHandle, model: String, on_event: Channel<ToolCheckProgress>) -> Result<(), String> {
    let state = app.state::<ServerState>();
    state.tool_check_cancel.store(false, Ordering::Relaxed);
    ensure_server(&app).await?;
    let registry = registry(&app)?;
    let Some(_run) = state.turn(&state.tool_check_cancel).await else { return Ok(()) };
    let _work = state.start_work(&registry)?;
    state.note_load(&registry, &model).await;
    registry
        .check_tools(&model, &state.tool_check_cancel, |progress| {
            let _ = on_event.send(progress);
        })
        .await
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn stop_tool_check(app: AppHandle) {
    app.state::<ServerState>().tool_check_cancel.store(true, Ordering::Relaxed);
}

/// The saved check for the build of `model` installed now, if there is one.
#[tauri::command]
async fn saved_tool_check(app: AppHandle, model: String) -> Result<Option<ToolCheck>, String> {
    registry(&app)?.saved_tool_check(&model).await.map_err(|e| e.to_string())
}

/// Measures the wait for a first word at each context size, sending the size as
/// it starts. `None` when stopped. Serialized behind `compare_lock` like every other run.
#[tauri::command]
async fn measure_prompt_wait(app: AppHandle, model: String, sizes: Vec<u32>, on_event: Channel<u32>) -> Result<Option<PromptWait>, String> {
    let state = app.state::<ServerState>();
    state.prompt_wait_cancel.store(false, Ordering::Relaxed);
    ensure_server(&app).await?;
    let registry = registry(&app)?;
    let Some(_run) = state.turn(&state.prompt_wait_cancel).await else { return Ok(None) };
    let _work = state.start_work(&registry)?;
    state.note_load(&registry, &model).await;
    registry
        .measure_prompt_wait(&model, &sizes, &state.prompt_wait_cancel, |num_ctx| {
            let _ = on_event.send(num_ctx);
        })
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn stop_prompt_wait(app: AppHandle) {
    app.state::<ServerState>().prompt_wait_cancel.store(true, Ordering::Relaxed);
}

/// The saved waits for the build of `model` installed now, if there are any.
#[tauri::command]
async fn saved_prompt_wait(app: AppHandle, model: String) -> Result<Option<PromptWait>, String> {
    registry(&app)?.saved_prompt_wait(&model).await.map_err(|e| e.to_string())
}

/// Every saved check for the installed builds, for the Installed table.
#[tauri::command]
async fn saved_checks(app: AppHandle) -> Result<std::collections::HashMap<String, anchor_hub::SavedChecks>, String> {
    registry(&app)?.saved_checks().await.map_err(|e| e.to_string())
}

/// Streams one assistant turn for a conversation.
///
/// The DB is the source of truth: the user message is persisted first, the full
/// history is loaded and sent to `/api/chat` (so the model's chat template frames
/// the roles), tokens stream back over `on_event`, and the assistant message +
/// stats are persisted on success. Serialized behind `compare_lock` (shared with
/// compare and benchmark) so a turn never competes for RAM with those.
///
/// Generation settings come from the conversation's [`Preset`] (falling back to
/// the default one), read here rather than passed over IPC — so the frontend
/// can't drift from what's stored, and every caller of a conversation gets the
/// same settings.
///
/// The cancel flag is registered before anything else runs. Stop is on screen
/// for the whole turn, including the seconds spent starting a cold server,
/// queueing on `compare_lock`, and loading weights — registering it later (as
/// this once did) left the button inert for exactly those waits.
#[tauri::command]
async fn run_chat(
    app: AppHandle,
    conversation_id: String,
    model: String,
    content: String,
    on_event: Channel<ChatEvent>,
) -> Result<(), String> {
    let cancel = std::sync::Arc::new(AtomicBool::new(false));
    app.state::<ServerState>()
        .chats
        .lock()
        .unwrap()
        .insert(conversation_id.clone(), cancel.clone());
    // One exit point, so the flag is always removed however the turn ends — a
    // stale flag would abort the *next* turn in this conversation.
    let outcome = chat_turn(&app, &conversation_id, model, content, &cancel, &on_event).await;
    app.state::<ServerState>().chats.lock().unwrap().remove(&conversation_id);
    outcome
}

/// The body of [`run_chat`], split out so its caller owns flag registration.
async fn chat_turn(
    app: &AppHandle,
    conversation_id: &str,
    model: String,
    content: String,
    cancel: &AtomicBool,
    on_event: &Channel<ChatEvent>,
) -> Result<(), String> {
    /// Ends a turn that was stopped before it generated anything. No assistant
    /// message is persisted — a blank bubble is worse than none — but `Result`
    /// still goes out so the frontend clears `running` and reloads from the DB.
    fn stopped_early(on_event: &Channel<ChatEvent>) -> Result<(), String> {
        let _ = on_event.send(ChatEvent::Result {
            response: String::new(),
            thinking: String::new(),
            stats: GenerationStats::default(),
        });
        Ok(())
    }

    ensure_server(app).await?;
    if cancel.load(Ordering::Relaxed) {
        return stopped_early(on_event);
    }
    let state = app.state::<ServerState>();
    let Some(_run) = state.turn(cancel).await else { return stopped_early(on_event) };
    let registry = registry(app)?;
    let _work = state.start_work(&registry)?;
    state.note_load(&registry, &model).await;
    match registry.chat_turn(conversation_id, &model, &content, cancel, |event| {
        let _ = on_event.send(event);
    }).await {
        Ok(()) => Ok(()),
        Err(anchor_hub::Error::Cancelled) => stopped_early(on_event),
        Err(e) => {
            let _ = on_event.send(ChatEvent::Failed { message: e.to_string() });
            Err(e.to_string())
        }
    }
}

/// Stops the in-flight turn in a conversation, keeping what it generated.
///
/// Ollama exposes no cancel endpoint, so this trips the flag the chat stream
/// loop checks; dropping the response closes the connection and ends the
/// generation. The partial answer still lands in the DB — a stopped turn is a
/// short turn, not a discarded one, so the thread stays coherent for a
/// follow-up. Unknown or already-finished conversations are a no-op.
#[tauri::command]
fn stop_chat(app: AppHandle, conversation_id: String) {
    if let Some(flag) = app.state::<ServerState>().chats.lock().unwrap().get(&conversation_id) {
        flag.store(true, Ordering::Relaxed);
    }
}

/// Rewinds a conversation to the prompt behind `message_id` and returns it, so
/// the frontend can re-send it — the whole of Regenerate.
///
/// Deliberately not a "regenerate" command that re-runs the turn itself: the
/// re-run is an ordinary [`run_chat`], so a regenerated turn is identical to a
/// fresh one (same preset resolution, same cancel plumbing, same persistence).
/// `None` means nothing matched and nothing was deleted.
#[tauri::command]
async fn rewind_to_prompt(
    app: AppHandle,
    conversation_id: String,
    message_id: String,
) -> Result<Option<String>, String> {
    registry(&app)?
        .rewind_to_prompt(&conversation_id, &message_id)
        .map_err(|e| e.to_string())
}

/// Lists chat conversations, most-recently-updated first.
#[tauri::command]
async fn list_conversations(app: AppHandle) -> Result<Vec<Conversation>, String> {
    registry(&app)?.list_conversations().map_err(|e| e.to_string())
}

/// Creates an empty conversation for the given model. Title is set from the
/// first message on the first [`run_chat`]; a `None` preset uses the default.
#[tauri::command]
async fn create_conversation(
    app: AppHandle,
    model: String,
    preset_id: Option<String>,
) -> Result<Conversation, String> {
    registry(&app)?
        .create_conversation(&rand_hex(8)?, "New chat", &model, preset_id, now_ms())
        .map_err(|e| e.to_string())
}

/// Lists generation presets, default first.
#[tauri::command]
async fn list_presets(app: AppHandle) -> Result<Vec<Preset>, String> {
    registry(&app)?.presets().map_err(|e| e.to_string())
}

/// Creates or updates a preset. The frontend owns preset ids (a new one is
/// minted there), so this is a plain upsert.
#[tauri::command]
async fn save_preset(app: AppHandle, preset: Preset) -> Result<(), String> {
    registry(&app)?.save_preset(&preset).map_err(|e| e.to_string())
}

/// Deletes a preset. The default preset is protected — conversations resolve
/// through it — so deleting it is a no-op rather than an error.
#[tauri::command]
async fn delete_preset(app: AppHandle, id: String) -> Result<(), String> {
    registry(&app)?.delete_preset(&id).map_err(|e| e.to_string())
}

/// Points a conversation at a preset; `None` returns it to the default.
#[tauri::command]
async fn set_conversation_preset(
    app: AppHandle,
    id: String,
    preset_id: Option<String>,
) -> Result<(), String> {
    registry(&app)?
        .set_conversation_preset(&id, preset_id.as_deref())
        .map_err(|e| e.to_string())
}

/// Reads a conversation's messages in chronological order.
#[tauri::command]
async fn conversation_messages(app: AppHandle, id: String) -> Result<Vec<StoredMessage>, String> {
    registry(&app)?.messages_for(&id).map_err(|e| e.to_string())
}

/// Evicts a model's weights from Ollama. The frontend calls this when a run is
/// cancelled or its view unmounts, so a dropped generation stream never leaves a
/// model resident. Best-effort — a down server (nothing to unload) is ignored.
#[tauri::command]
async fn unload_model(app: AppHandle, model: String) -> Result<(), String> {
    let registry = registry(&app)?;
    let state = app.state::<ServerState>();
    let _work = state.start_work(&registry)?;
    let _ = registry.unload(&model).await;
    Ok(())
}

/// Which models Ollama currently has resident, with each one's real resident
/// size and loaded context length.
///
/// Deliberately does *not* call [`ensure_server`]: this backs a repeating poll,
/// and a status read must never be the thing that starts a server. A down server
/// simply has nothing loaded, which is exactly an empty list.
#[tauri::command]
async fn running_models(app: AppHandle) -> Result<Vec<anchor_hub::status::RunningModel>, String> {
    let Ok(models) = anchor_hub::status::running(&registry(&app)?).await else {
        return Ok(Vec::new());
    };
    app.state::<ServerState>().forget_unloaded(&models);
    Ok(models)
}

/// The prompts Ollama has cut since the last call, from the logs of a server on this Mac:
/// the Ollama app's own, and the one Anchor keeps for a server it starts.
#[tauri::command]
async fn prompt_cuts(app: AppHandle) -> Vec<anchor_hub::prompt_cut::PromptCut> {
    if !anchor_hub::is_local_host(&anchor_hub::ollama_host()) {
        return Vec::new();
    }
    let ollama_app = std::env::var_os("HOME")
        .map(|home| std::path::PathBuf::from(home).join(".ollama/logs/server.log"));
    let own = data_dir(&app).ok().map(|dir| dir.join(server::LOG_FILE));
    let state = app.state::<ServerState>();
    let mut log = state.cut_log.lock().unwrap();
    let mut cuts = Vec::new();
    for path in ollama_app.into_iter().chain(own) {
        cuts.extend(log.read_new(&path));
    }
    cuts
}

/// The context a model loads with when an app doesn't ask for one, if it sets its own.
#[tauri::command]
async fn model_num_ctx(app: AppHandle, model: String) -> Result<Option<u64>, String> {
    registry(&app)?.model_num_ctx(&model).await.map_err(|e| e.to_string())
}

/// Removes a model from Ollama and the cache.
#[tauri::command]
async fn remove_model(app: AppHandle, id: String) -> Result<(), String> {
    let registry = registry(&app)?;
    let state = app.state::<ServerState>();
    let _work = state.start_work(&registry)?;
    ensure_server(&app).await?;
    registry.remove(&id).await.map_err(|e| e.to_string())
}

/// Scans Ollama's on-disk model store (`blobs/` + `manifests/`): dedupe
/// savings from content-addressed sharing, and blobs no manifest references
/// anymore. `Ok(None)` when the store doesn't exist yet (nothing pulled). Runs
/// on a blocking thread — filesystem walking, like the hardware profiler's
/// subprocess, must not block the async runtime.
#[tauri::command]
async fn scan_storage() -> Result<Option<StorageScan>, String> {
    tauri::async_runtime::spawn_blocking(anchor_hub::storage::scan)
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

/// What removing these models would free, for Storage's "Not used in Anchor".
#[tauri::command]
async fn storage_freed(models: Vec<String>) -> Result<Option<u64>, String> {
    tauri::async_runtime::spawn_blocking(move || anchor_hub::storage::freed_by_removing(&models))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

/// Builds a [`Profiler`] backed by `hardware.json` in the app's data directory.
fn profiler(app: &AppHandle) -> Result<Profiler, String> {
    let dir = data_dir(&app)
        .map_err(|e| format!("could not resolve app data dir: {e}"))?;
    Ok(Profiler::new(dir.join("hardware.json")))
}

/// Returns the host hardware profile, profiling once and caching to disk on the
/// first call (then reading the cache on later launches).
#[tauri::command]
async fn get_hardware_profile(app: AppHandle) -> Result<HardwareProfile, String> {
    let profiler = profiler(&app)?;
    // `system_profiler` is a blocking subprocess; keep the async runtime free.
    tauri::async_runtime::spawn_blocking(move || profiler.get())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

/// Re-runs the profiler, overwriting the cache. Backs a manual refresh.
#[tauri::command]
async fn refresh_hardware_profile(app: AppHandle) -> Result<HardwareProfile, String> {
    let profiler = profiler(&app)?;
    tauri::async_runtime::spawn_blocking(move || profiler.refresh())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

/// Live status of the Ollama server for the Settings panel.
#[derive(serde::Serialize)]
struct ServerStatus {
    /// The server answers at the configured host.
    reachable: bool,
    /// An `ollama` binary was found on this Mac, so Anchor could start one.
    installed: bool,
    /// Its version string, when reachable.
    version: Option<String>,
    /// Anchor started (and owns) this server, vs one that was already running.
    managed: bool,
    /// Base URL actually in use, from `OLLAMA_HOST` or the loopback default.
    host: String,
    /// Whether that host is on this machine. `OLLAMA_HOST` is honoured verbatim,
    /// so it can point at another machine — which sends every prompt and response
    /// off this Mac, contradicting the promise the rest of the UI makes. False
    /// here drives an explicit warning rather than silent remote inference.
    local: bool,
}

/// Reports whether Ollama is reachable, its version, and whether Anchor owns it.
///
/// Thin status read — never starts the server (unlike [`ensure_server`]); the
/// Settings panel shows the real state, including "stopped".
#[tauri::command]
async fn get_server_status(app: AppHandle) -> Result<ServerStatus, String> {
    let host = anchor_hub::ollama_host();
    let reachable = server::is_running(&host).await;
    let version = if reachable {
        anchor_hub::ollama::version(&host).await.ok()
    } else {
        None
    };
    let installed = server::locate_binary().is_some();
    let managed = app.state::<ServerState>().child.lock().unwrap().is_some();
    let local = anchor_hub::is_local_host(&host);
    Ok(ServerStatus { reachable, installed, version, managed, host, local })
}

/// This install's anonymous id — see [`anchor_hub::install_id`], which the CLI
/// shares so both front-ends attribute benchmark rows to the same install.
fn install_id(app: &AppHandle) -> Result<String, String> {
    let dir = data_dir(&app)
        .map_err(|e| format!("could not resolve app data dir: {e}"))?;
    anchor_hub::install_id(&dir).map_err(|e| e.to_string())
}

/// `n` random bytes from the system CSPRNG, hex-encoded (message ids).
fn rand_hex(n: usize) -> Result<String, String> {
    anchor_hub::rand_hex(n).map_err(|e| e.to_string())
}

/// The host's benchmark match identity, derived from the cached hardware profile.
fn hw_identity(app: &AppHandle) -> Result<HwIdentity, String> {
    let profile = profiler(app)?.get().map_err(|e| e.to_string())?;
    Ok(HwIdentity::from_profile(&profile))
}

/// Repeats tradeoff for a run: `fast` drops the long-generation scenarios to a
/// single repeat, `thorough` runs everything three times.
#[derive(serde::Deserialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
enum BenchRepeatsMode {
    Thorough,
    Fast,
}

impl From<BenchRepeatsMode> for RepeatsMode {
    fn from(mode: BenchRepeatsMode) -> Self {
        match mode {
            BenchRepeatsMode::Thorough => RepeatsMode::Thorough,
            BenchRepeatsMode::Fast => RepeatsMode::Fast,
        }
    }
}

/// Runs the benchmark suite against a model and stores one row per scenario.
///
/// Takes `compare_lock` (shared with `compare_models`) so a benchmark can never
/// run alongside another RAM-heavy generation — a contended run would measure
/// the contention, not the model. That also means a nine-scenario suite can
/// keep a chat turn waiting for minutes, which is why it has to be stoppable.
#[tauri::command]
async fn run_benchmark(
    app: AppHandle,
    model: String,
    repeats: BenchRepeatsMode,
    // One scenario id for the app's quick measure; `None` runs the whole suite.
    scenario: Option<String>,
    on_event: Channel<BenchProgress>,
) -> Result<(), String> {
    let state = app.state::<ServerState>();
    // Cleared here rather than on stop: a Stop pressed after the previous suite
    // ended would otherwise abort this one before it started.
    state.bench_cancel.store(false, Ordering::Relaxed);

    // A stop is a normal terminal state, so it emits `Done` (with whatever
    // completed) the same as a finished suite — the frontend needs no new case.
    let stopped = |on_event: &Channel<BenchProgress>| {
        let _ = on_event.send(BenchProgress::Done { runs: Vec::new() });
        Ok(())
    };

    ensure_server(&app).await?;
    if state.bench_cancel.load(Ordering::Relaxed) {
        return stopped(&on_event);
    }
    let registry = registry(&app)?;
    let hw = hw_identity(&app)?;
    let id = install_id(&app)?;
    let Some(_run) = state.turn(&state.bench_cancel).await else { return stopped(&on_event) };
    let _work = state.start_work(&registry)?;
    state.note_load(&registry, &model).await;

    let on_progress = |event: BenchProgress| {
        // Best-effort: a dropped channel (UI navigated away) shouldn't error.
        let _ = on_event.send(event);
    };
    let result = registry
        .run_benchmark(&model, &hw, &id, repeats.into(), scenario.as_deref(), &state.bench_cancel, on_progress)
        .await
        .map(|_| ());
    if let Err(e) = result {
        let _ = on_event.send(BenchProgress::Failed {
            message: e.to_string(),
        });
        return Err(e.to_string());
    }
    Ok(())
}

/// Stops the running benchmark suite, keeping the scenarios it already measured.
///
/// Same mechanism as [`stop_chat`] — Ollama has no cancel endpoint, so this
/// trips the flag the suite checks between scenarios and the generation stream
/// reads while waiting for bytes. The interrupted scenario is discarded rather
/// than stored half-measured, and the model is unloaded on the way out. A no-op
/// when nothing is running.
#[tauri::command]
fn stop_benchmark(app: AppHandle) {
    app.state::<ServerState>().bench_cancel.store(true, Ordering::Relaxed);
}

#[tauri::command]
async fn mlx_catalog() -> Result<Vec<anchor_hub::bench::mlx_catalog::CatalogModel>, String> {
    tauri::async_runtime::spawn_blocking(anchor_hub::bench::mlx_catalog::catalog)
        .await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
}

#[tauri::command]
async fn download_mlx_model(
    app: AppHandle,
    id: String,
    on_event: Channel<anchor_hub::bench::mlx_catalog::DownloadProgress>,
) -> Result<anchor_hub::bench::mlx::NativeModel, String> {
    let root = data_dir(&app).map_err(|e| e.to_string())?.join("mlx-worker");
    let cancel = std::sync::Arc::new(AtomicBool::new(false));
    {
        let state = app.state::<ServerState>();
        let mut active = state.mlx_download.lock().unwrap();
        if active.is_some() { return Err("An MLX download is already running".into()); }
        *active = Some(cancel.clone());
    }
    let result = tauri::async_runtime::spawn_blocking(move || {
        anchor_hub::bench::mlx_catalog::download(&id, &root, &cancel, |p| { let _ = on_event.send(p); })
            .map_err(|e| e.to_string())
    }).await.map_err(|e| e.to_string());
    *app.state::<ServerState>().mlx_download.lock().unwrap() = None;
    result?
}

#[tauri::command]
fn cancel_mlx_download(app: AppHandle) {
    if let Some(flag) = app.state::<ServerState>().mlx_download.lock().unwrap().as_ref() {
        flag.store(true, Ordering::Relaxed);
    }
}

#[tauri::command]
async fn mlx_models(
    paths: Option<Vec<std::path::PathBuf>>,
) -> Result<Vec<anchor_hub::bench::mlx::NativeModel>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut models = anchor_hub::bench::mlx::cached_models();
        for path in paths.unwrap_or_default().into_iter().take(20) {
            if let Ok(model) = anchor_hub::bench::mlx::local_model(&path) {
                if !models.iter().any(|m| m.path == model.path) {
                    models.push(model);
                }
            }
        }
        models
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn choose_mlx_model(
    app: AppHandle,
) -> Result<Option<anchor_hub::bench::mlx::NativeModel>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Choose a local MLX-LM checkpoint")
        .pick_folder(move |path| {
            let _ = tx.send(path);
        });
    let Some(path) = rx.await.map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        anchor_hub::bench::mlx::local_model(&path)
            .map(Some)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn run_mlx_suite(
    app: AppHandle,
    model_path: std::path::PathBuf,
    repeats: BenchRepeatsMode,
    scenario: Option<String>,
    on_event: Channel<BenchProgress>,
) -> Result<Vec<BenchRun>, String> {
    let state = app.state::<ServerState>();
    state.bench_cancel.store(false, Ordering::Relaxed);
    let _run = state.compare_lock.lock().await;
    let _work = state.start_work(&registry(&app)?)?;
    if state.bench_cancel.load(Ordering::Relaxed) {
        let _ = on_event.send(BenchProgress::Done { runs: Vec::new() });
        return Ok(Vec::new());
    }
    // Blocking subprocess reads stay off the async/webview threads.
    let worker_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let registry = registry(&worker_app)?;
        let root = data_dir(&worker_app)
            .map_err(|e| e.to_string())?
            .join("mlx-worker");
        registry
            .run_mlx_suite(
                &model_path,
                &root,
                &hw_identity(&worker_app)?,
                &install_id(&worker_app)?,
                repeats.into(),
                scenario.as_deref(),
                &worker_app.state::<ServerState>().bench_cancel,
                |event| {
                    let _ = on_event.send(event);
                },
            )
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn mlx_suite_report(
    app: AppHandle,
    id: String,
) -> Result<anchor_hub::bench::mlx_suite::MlxSummary, String> {
    registry(&app)?
        .mlx_suite_summary(&id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn mlx_suite_runs(
    app: AppHandle,
    model_path: Option<std::path::PathBuf>,
    reference_path: Option<std::path::PathBuf>,
    prompt_id: Option<String>,
    history: bool,
) -> Result<Vec<BenchRun>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        registry(&app)?
            .mlx_suite_runs(
                &hw_identity(&app)?,
                model_path.as_deref(),
                reference_path.as_deref(),
                prompt_id.as_deref(),
                history,
            )
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The digest of an installed model. `None` when it isn't installed or Ollama
/// is unreachable: results are matched by digest, so there is nothing to show.
async fn installed_digest(model: &str) -> Option<String> {
    anchor_hub::ollama::digest_of(&anchor_hub::ollama_host(), model).await.ok().flatten()
}

/// Benchmark results from machines resembling this one, best match first.
/// Each row carries the tier it matched at so the UI can group them.
///
/// `model: None` ranks every benchmarked model against every other one — the
/// leaderboard's cross-model view. Pass `model: Some(id)` to scope to one
/// model instead (the Suite tab's "how does my machine compare" table).
/// `suite_id`/`prompt_id`/`num_ctx` filter which rows come back — pass the
/// current `suite_id` and a `prompt_id` (a scenario id) to pin a ranking to
/// one shape, so a retired suite's numbers are never blended into one
/// leaderboard.
#[tauri::command]
async fn bench_runs_for_model(
    app: AppHandle,
    model: Option<String>,
    suite_id: Option<String>,
    prompt_id: Option<String>,
    num_ctx: Option<u32>,
) -> Result<Vec<BenchRun>, String> {
    let registry = registry(&app)?;
    let hw = hw_identity(&app)?;
    let digest = match &model {
        Some(model) => match installed_digest(model).await {
            Some(digest) => Some(digest),
            None => return Ok(Vec::new()),
        },
        None => None,
    };
    registry
        .bench_runs_for(&hw, digest.as_deref(), suite_id.as_deref(), prompt_id.as_deref(), num_ctx)
        .map_err(|e| e.to_string())
}

/// This machine's latest headline-scenario run for each installed model whose
/// digest still matches — the measured speed shown on model rows. A re-pulled
/// model has a new digest, so its old number drops out instead of going stale.
#[tauri::command]
async fn latest_measurements(app: AppHandle) -> Result<Vec<BenchRun>, String> {
    let registry = registry(&app)?;
    let hw = hw_identity(&app)?;
    let installed = anchor_hub::ollama::installed_digests(&anchor_hub::ollama_host()).await.map_err(|e| e.to_string())?;
    let runs = registry
        .bench_runs_for(&hw, None, Some(anchor_hub::bench::SUITE_ID), Some(anchor_hub::bench::HEADLINE_SCENARIO), None)
        .map_err(|e| e.to_string())?;
    Ok(runs
        .into_iter()
        .filter(|r| r.hw.hw_key == hw.hw_key && installed.iter().any(|(name, d)| *name == r.model_name && *d == r.model_digest))
        .collect())
}

/// Recent benchmark runs on this exact machine, newest first — the History
/// panel's feed. `model: None` mixes every model together; `Some(id)` scopes
/// to one. Distinct from `bench_runs_for_model`, which ranks by speed rather
/// than time.
#[tauri::command]
async fn bench_history(app: AppHandle, model: Option<String>, limit: u32) -> Result<Vec<BenchRun>, String> {
    let registry = registry(&app)?;
    let hw = hw_identity(&app)?;
    let digest = match &model {
        Some(model) => match installed_digest(model).await {
            Some(digest) => Some(digest),
            None => return Ok(Vec::new()),
        },
        None => None,
    };
    registry.bench_history(&hw, digest.as_deref(), limit).map_err(|e| e.to_string())
}

#[tauri::command]
fn bench_sessions(app: AppHandle, limit: u32) -> Result<Vec<anchor_hub::bench::evidence::SessionSummary>, String> {
    registry(&app)?.bench_session_summaries(limit.min(200)).map_err(|e| e.to_string())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

/// Whether this Mac meets an update's `minimum_system_version`, so the banner never installs
/// a bundle macOS would refuse to open.
#[tauri::command]
fn os_supports(minimum: String) -> bool {
    anchor_system::macos_at_least(&minimum)
}

/// Relaunches after an update has been staged. Tauri swaps the .app bundle on
/// disk but leaves the old binary running, so nothing changes until this fires.
#[tauri::command]
fn restart_app(app: AppHandle) {
    app.restart()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(feature = "native-e2e")]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());
    builder
        .plugin(tauri_plugin_opener::init())
        // The native save dialog + file write behind `savePng` (benchmark card
        // export). Only saving — nothing in the app opens a file any more.
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        // Signed auto-updates. The pubkey that verifies them is compiled in
        // from tauri.conf.json, so a build without this plugin can never be
        // updated in place — it has to ship in the very first release.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(ServerState::default())
        .setup(|app| {
            // Clean up a server a previous run left behind before anything can
            // reuse it and conclude Anchor doesn't own it.
            if let Ok(dir) = data_dir(app.handle()) {
                if let Some(_reserved) = reserve_server(app.handle()) {
                    server::reap_orphan(&dir);
                }
                // ponytail: one-time sweep of the removed semantic search's cache
                // (BGE model, ~130 MB) and query log; delete this once installs have updated.
                let _ = std::fs::remove_dir_all(dir.join("embeddings"));
                let _ = std::fs::remove_file(dir.join("search_history.json"));
            }
            #[cfg(not(feature = "native-e2e"))]
            tray::init(app.handle())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_models,
            list_catalog,
            list_library,
            library_tags,
            tag_arch,
            hugging_face_models,
            hugging_face_repo,
            hugging_face_arch,
            download_model,
            cancel_download,
            compare_models,
            stop_comparison,
            save_comparison,
            list_comparisons,
            delete_comparison,
            save_prompt_set,
            list_prompt_sets,
            delete_prompt_set,
            run_prompt_set,
            check_tools,
            stop_tool_check,
            saved_tool_check,
            check_rules,
            stop_rule_check,
            saved_rule_check,
            create_context_copy,
            measure_prompt_wait,
            stop_prompt_wait,
            saved_prompt_wait,
            saved_checks,
            run_chat,
            stop_chat,
            rewind_to_prompt,
            list_conversations,
            create_conversation,
            conversation_messages,
            list_presets,
            save_preset,
            delete_preset,
            set_conversation_preset,
            // ponytail: the agents + Research Assistant feature is gone — crate,
            // commands, panels, and storage layer all deleted. It read arbitrary
            // files off a caller-supplied path whose only guard was "the native
            // picker is the trust boundary", an assumption that stopped holding
            // once nothing opened a picker. Bringing it back means rebuilding it,
            // not re-adding a nav item.
            unload_model,
            running_models,
            prompt_cuts,
            model_num_ctx,
            remove_model,
            scan_storage,
            storage_freed,
            get_hardware_profile,
            refresh_hardware_profile,
            get_server_status,
            run_benchmark,
            stop_benchmark,
            mlx_models,
            mlx_catalog,
            download_mlx_model,
            cancel_mlx_download,
            choose_mlx_model,
            run_mlx_suite,
            mlx_suite_report,
            mlx_suite_runs,
            restart_app,
            os_supports,
            bench_runs_for_model,
            bench_history,
            bench_sessions,
            latest_measurements
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            #[cfg(all(dev, target_os = "macos"))]
            if matches!(event, RunEvent::Ready | RunEvent::WindowEvent { event: tauri::WindowEvent::Focused(true), .. }) {
                dev_icon::apply();
            }
            if let RunEvent::Exit = event {
                shut_down(app);
            }
        });
}

/// Reserves the Ollama server so it can be stopped, or `None` while a CLI is using it.
///
/// Anchor's own run doesn't count: its hold on the work lock passes to the caller.
/// The work lock alone would miss a CLI download, and a CLI older than the users
/// lock takes only the work lock, so both are needed.
fn reserve_server(app: &AppHandle) -> Option<[std::fs::File; 2]> {
    let users = server::lock_out_users(&data_dir(app).ok()?)?;
    let state = app.state::<ServerState>();
    let mut own = state.work.lock().unwrap();
    let work = own.take().or_else(|| registry(app).ok()?.try_work_lock().ok())?;
    Some([users, work])
}

/// On quit, stops the server if Anchor started it, or else unloads only the models
/// Anchor loaded into someone else's.
fn shut_down(app: &AppHandle) {
    let state = app.state::<ServerState>();
    // Ended first, so a run in progress can't load its model again.
    state.bench_cancel.store(true, Ordering::Relaxed);
    state.comparison_cancel.store(true, Ordering::Relaxed);
    state.tool_check_cancel.store(true, Ordering::Relaxed);
    state.rule_check_cancel.store(true, Ordering::Relaxed);
    state.prompt_wait_cancel.store(true, Ordering::Relaxed);
    for chat in state.chats.lock().unwrap().values() {
        chat.store(true, Ordering::Relaxed);
    }
    // The pid stays on record, so a later launch or quit stops the server instead.
    let Some(_reserved) = reserve_server(app) else { return };
    if let Some(child) = state.child.lock().unwrap().take() {
        server::stop(child);
    }
    // Also covers a server still starting, or left by a crash while a CLI was using it.
    if let Ok(dir) = data_dir(app) {
        server::reap_orphan(&dir);
    }
    unload_own_models(app);
}

/// Best-effort: evicts what Anchor loaded and is still resident. Exit is
/// synchronous, so a server that stops answering can't hold it up for long.
fn unload_own_models(app: &AppHandle) {
    let loaded = std::mem::take(&mut *app.state::<ServerState>().loaded.lock().unwrap());
    if loaded.is_empty() {
        return;
    }
    let Ok(registry) = registry(app) else { return };
    // Not the app's runtime: its workers may be waiting for this thread to pass a reply to the window.
    let (done, finished) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let Ok(runtime) = tokio::runtime::Builder::new_current_thread().enable_all().build() else { return };
        runtime.block_on(async {
            let resident = anchor_hub::status::running(&registry).await.unwrap_or_default();
            for model in resident.iter().filter(|m| loaded.contains(&m.name)) {
                let _ = registry.unload(&model.name).await;
            }
        });
        let _ = done.send(());
    });
    let _ = finished.recv_timeout(std::time::Duration::from_secs(5));
}
