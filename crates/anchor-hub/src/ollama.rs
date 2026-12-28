//! A thin async client for the local Ollama REST API.
//!
//! Anchor is a management layer, not an inference engine — it talks to a running
//! Ollama server (default `http://localhost:11434`) to discover, pull, and remove
//! models. Everything here maps Ollama's wire shapes onto [`anchor_core::Model`].

use std::time::Duration;

use anchor_core::{ArchMeta, Model, ModelStatus};
use futures_util::StreamExt;
use serde::Deserialize;

use crate::{Error, Result};

/// Timeout for the quick request/response calls (`/api/tags`, `/api/show`,
/// `/api/delete`). The streaming pull uses its own timeouts (see [`pull`]).
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// How often a streaming read wakes up to check its cancel flag while no bytes
/// are arriving — the model-loading window, where Stop would otherwise do
/// nothing until the first token.
const CANCEL_POLL: Duration = Duration::from_millis(100);

/// How long to wait to connect when pulling.
const PULL_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// Max idle gap between pull-stream reads before we give up. Ollama emits
/// progress frequently, so a long stall means the server is wedged.
const PULL_READ_TIMEOUT: Duration = Duration::from_secs(120);

/// Cap on a single NDJSON line. Ollama progress frames are tiny (<1 KiB), so a
/// line past this is a malformed/hostile stream, not real progress — bail rather
/// than buffer unboundedly.
const MAX_PULL_LINE_BYTES: usize = 1 << 20; // 1 MiB

/// How long to wait to connect when generating.
const GENERATE_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// Max idle gap between generate-stream reads. The first token can lag while a
/// large model's weights load into RAM, so this is generous; a longer stall means
/// the server is wedged.
const GENERATE_READ_TIMEOUT: Duration = Duration::from_secs(300);

/// Cap on a single generate NDJSON line. Token frames are tiny; the final frame
/// carries a `context` token array we ignore, but it stays well under this.
const MAX_GENERATE_LINE_BYTES: usize = 1 << 20; // 1 MiB

/// The running server's version string, from `GET /api/version`.
///
/// Recorded on benchmark results: throughput changes between Ollama releases, so
/// a number without its version isn't comparable.
pub async fn version(host: &str) -> Result<String> {
    #[derive(Deserialize)]
    struct VersionResponse {
        #[serde(default)]
        version: String,
    }
    let resp = request_client()?
        .get(format!("{host}/api/version"))
        .send()
        .await?;
    let resp: VersionResponse = checked(resp).await?.json().await?;
    Ok(resp.version)
}

/// Content digest for an installed model, or `None` if it isn't installed.
pub async fn digest_of(host: &str, id: &str) -> Result<Option<String>> {
    Ok(installed_digests(host).await?.into_iter().find(|(name, _)| name == id).map(|(_, d)| d))
}

/// `(name, digest)` for every installed model that reports a digest.
pub async fn installed_digests(host: &str) -> Result<Vec<(String, String)>> {
    Ok(local_tags(host).await?.into_iter().filter_map(|m| Some((m.name, m.digest?))).collect())
}

/// Weight format of an installed model: `gguf`, or `safetensors` for Ollama's MLX runner.
pub async fn format_of(host: &str, id: &str) -> Result<Option<String>> {
    Ok(local_tags(host).await?.into_iter().find(|m| m.name == id).and_then(|m| m.details.format))
}

async fn local_tags(host: &str) -> Result<Vec<TagEntry>> {
    let url = format!("{host}/api/tags");
    let resp = request_client()?
        .get(&url)
        .send()
        .await?;
    let resp: TagsResponse = checked(resp).await?.json().await?;
    Ok(resp.models.into_iter().filter(TagEntry::is_local).collect())
}

fn client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder().redirect(reqwest::redirect::Policy::none())
}

/// A reqwest client with a total timeout, for the non-streaming endpoints.
fn request_client() -> Result<reqwest::Client> {
    Ok(client_builder()
        .timeout(REQUEST_TIMEOUT)
        .build()?)
}

/// Turns a non-2xx reply into an error, in Ollama's own words when it sends them.
pub(crate) async fn checked(resp: reqwest::Response) -> Result<reqwest::Response> {
    #[derive(Deserialize)]
    struct Refusal {
        error: String,
    }
    let Err(status) = resp.error_for_status_ref() else { return Ok(resp) };
    match resp.json::<Refusal>().await {
        Ok(refusal) if !refusal.error.is_empty() => Err(Error::Ollama(refusal.error)),
        _ => Err(status.into()),
    }
}

/// Response shape of `GET /api/tags`.
#[derive(Debug, Deserialize)]
struct TagsResponse {
    #[serde(default)]
    models: Vec<TagEntry>,
}

/// One installed model as reported by `/api/tags`.
#[derive(Debug, Deserialize)]
struct TagEntry {
    name: String,
    #[serde(default)]
    remote_model: String,
    #[serde(default)]
    remote_host: String,
    #[serde(default)]
    size: Option<u64>,
    #[serde(default)]
    modified_at: Option<String>,
    /// Content digest. The model's true identity — a tag can be re-pointed at a
    /// different build, so benchmark results are keyed on this, not the name.
    #[serde(default)]
    digest: Option<String>,
    #[serde(default)]
    details: TagDetails,
}

impl TagEntry {
    fn is_local(&self) -> bool {
        !is_cloud_name(&self.name) && self.remote_model.is_empty() && self.remote_host.is_empty()
    }
}

pub(crate) fn is_cloud_tag(tag: &str) -> bool {
    let tag = tag.to_ascii_lowercase();
    tag == "cloud" || tag.ends_with("-cloud")
}

pub(crate) fn is_cloud_name(id: &str) -> bool {
    id.rsplit('/').next().and_then(|name| name.rsplit_once(':'))
        .is_some_and(|(_, tag)| is_cloud_tag(tag))
}

pub(crate) fn reject_cloud() -> Error {
    Error::Ollama("Anchor only supports local Ollama models; choose a model with local weights".into())
}

/// The `details` sub-object of a `/api/tags` entry.
#[derive(Debug, Default, Deserialize)]
struct TagDetails {
    #[serde(default)]
    family: Option<String>,
    #[serde(default)]
    parameter_size: Option<String>,
    #[serde(default)]
    quantization_level: Option<String>,
    #[serde(default)]
    format: Option<String>,
}

/// Response shape of `POST /api/show` (only the bits we use).
#[derive(Debug, Deserialize)]
struct ShowResponse {
    #[serde(default)]
    remote_model: String,
    #[serde(default)]
    remote_host: String,
    /// Architecture-keyed metadata, e.g. `{ "llama.context_length": 131072 }`.
    ///
    /// Some models report this as an explicit JSON `null` rather than omitting
    /// it; `deserialize_with` coalesces both an absent key and a `null` to an
    /// empty map so a missing field can't fail the whole parse (and thus lose
    /// the model's enrichment).
    #[serde(default, deserialize_with = "null_as_empty_map")]
    model_info: serde_json::Map<String, serde_json::Value>,
    /// The model's default options as Modelfile text (`name   value` lines).
    #[serde(default)]
    parameters: Option<String>,
}

/// One numeric option out of `/api/show`'s `parameters` text.
pub(crate) fn parameter_u64(parameters: &str, name: &str) -> Option<u64> {
    parameters.lines().find_map(|line| {
        let mut parts = line.split_whitespace();
        (parts.next()? == name).then(|| parts.next()?.parse().ok()).flatten()
    })
}

/// Deserialises a possibly-`null` JSON object as an empty map.
fn null_as_empty_map<'de, D>(
    de: D,
) -> std::result::Result<serde_json::Map<String, serde_json::Value>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::deserialize(de)?.unwrap_or_default())
}

/// A single progress event from a streaming `POST /api/pull`.
///
/// Mirrored on the frontend as `PullProgress` in `types.ts`.
#[derive(Debug, Clone, Deserialize, serde::Serialize)]
pub struct PullProgress {
    /// Human-readable phase, e.g. `"pulling manifest"`, `"downloading"`, `"success"`.
    ///
    /// Defaults to empty: Ollama's mid-stream error frame is a bare
    /// `{"error": ...}` with no `status`, and this must still parse so the error
    /// is surfaced rather than skipped as an unparseable line.
    #[serde(default)]
    pub status: String,
    /// Layer digest being transferred, when applicable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    /// Total bytes for the current layer, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    /// Bytes transferred so far for the current layer, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed: Option<u64>,
    /// An error Ollama reported mid-stream (e.g. unknown model). Ollama sends
    /// these with HTTP 200, so without this the pull would look successful.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Parameters for a streaming `POST /api/generate` call.
#[derive(Debug, Clone, serde::Serialize, Deserialize)]
pub struct GenerateRequest {
    /// Model id (Ollama name, e.g. `"llama3.1:8b"`).
    pub model: String,
    /// The user prompt to run.
    pub prompt: String,
    /// System preprompt (e.g. a brevity instruction). `None` omits it.
    pub system: Option<String>,
    /// Hard cap on generated tokens (`options.num_predict`). `None` leaves it to Ollama.
    pub num_predict: Option<u64>,
    /// `keep_alive` in seconds. `0` evicts the model's weights immediately after
    /// responding (used so a comparison can free RAM before loading the next model).
    pub keep_alive_secs: i64,
    /// Whether a thinking-capable model should emit its reasoning. `Some(false)`
    /// makes such models answer directly (reasoning otherwise streams in a
    /// separate `thinking` field, leaving `response` empty — see [`generate`]).
    /// Ignored by models that don't support thinking. `None` omits the field.
    pub think: Option<bool>,
    /// Context window to load with (`options.num_ctx`). `None` leaves Ollama's
    /// default. A benchmark must pin this — throughput and memory both depend
    /// on it, so an unpinned run isn't comparable to anyone else's.
    pub num_ctx: Option<u32>,
    /// Sampling temperature (`options.temperature`). `None` leaves the default.
    pub temperature: Option<f32>,
    /// Pins the seed and turns every repetition penalty off, overriding the
    /// model's own defaults. Left out of saved benchmark plans, which never set it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub fixed_sampling: bool,
}

impl GenerateRequest {
    /// A comparison request: the user's prompt with nothing added and no answer
    /// cap, and `keep_alive: 0` so the weights are evicted the instant the model
    /// finishes, freeing RAM for the next model in a side-by-side comparison.
    ///
    /// `think: false` keeps thinking-capable models (e.g. qwen3) answering
    /// directly, so both panes show answers rather than reasoning. Sampling is
    /// fixed so chance doesn't decide which answer looks better.
    pub fn for_comparison(model: impl Into<String>, prompt: impl Into<String>) -> Self {
        Self {
            model: model.into(),
            prompt: prompt.into(),
            system: None,
            num_predict: None,
            keep_alive_secs: 0,
            think: Some(false),
            num_ctx: None,
            temperature: Some(0.0),
            fixed_sampling: true,
        }
    }

    /// A measurement-tuned request.
    ///
    /// Differs from [`for_comparison`](Self::for_comparison) on every axis that
    /// affects a number: a fixed `num_predict`, `temperature: 0` so the same
    /// prompt does the same work every time, and an explicit `num_ctx` because
    /// throughput depends on it. `keep_alive` is held open so the caller can read the
    /// resident size out of `/api/ps` before the weights are evicted.
    pub fn for_benchmark(
        model: impl Into<String>,
        prompt: impl Into<String>,
        num_predict: u64,
        num_ctx: u32,
    ) -> Self {
        Self {
            model: model.into(),
            prompt: prompt.into(),
            system: None,
            num_predict: Some(num_predict),
            keep_alive_secs: 60,
            think: Some(false),
            num_ctx: Some(num_ctx),
            temperature: Some(0.0),
            fixed_sampling: false,
        }
    }
}

/// One NDJSON frame from a streaming `POST /api/generate`. Intermediate frames
/// carry a `response` token; the final frame has `done: true` plus the timing
/// fields below (all in nanoseconds). Unknown fields (e.g. `context`) are ignored.
#[derive(Debug, Default, Deserialize)]
struct GenerateChunk {
    #[serde(default)]
    response: String,
    /// Reasoning text from a thinking model. Normally suppressed via
    /// `think: false`; captured so a thinking-only stream can still surface text.
    #[serde(default)]
    thinking: String,
    #[serde(default)]
    done: bool,
    /// An error Ollama reported mid-stream (HTTP 200), same shape as a pull error.
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    total_duration: Option<u64>,
    #[serde(default)]
    load_duration: Option<u64>,
    #[serde(default)]
    prompt_eval_count: Option<u64>,
    #[serde(default)]
    prompt_eval_cached_count: Option<u64>,
    #[serde(default)]
    prompt_eval_duration: Option<u64>,
    #[serde(default)]
    eval_count: Option<u64>,
    #[serde(default)]
    eval_duration: Option<u64>,
    #[serde(default)]
    done_reason: Option<String>,
}

impl GenerateChunk {
    /// Pulls the timing fields out of a final (`done`) frame.
    fn into_stats(self) -> GenerationStats {
        GenerationStats {
            total_duration_ns: self.total_duration,
            load_duration_ns: self.load_duration,
            prompt_eval_count: self.prompt_eval_count,
            prompt_eval_cached_count: self.prompt_eval_cached_count,
            ttft_ms: None,
            prompt_eval_duration_ns: self.prompt_eval_duration,
            eval_count: self.eval_count,
            eval_duration_ns: self.eval_duration,
            done_reason: self.done_reason,
        }
    }
}

/// Timing/throughput stats from a completed generation, surfaced to the UI.
///
/// Raw nanosecond durations and token counts — the frontend formats them (e.g.
/// tok/sec = `eval_count / (eval_duration_ns / 1e9)`). Mirrored on the frontend
/// as `GenerationStats` in `types.ts`.
#[derive(Debug, Clone, Default, serde::Serialize, Deserialize)]
pub struct GenerationStats {
    /// Engine-internal request duration (diagnostic), not client completion latency.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_duration_ns: Option<u64>,
    /// Engine load/setup duration (diagnostic), not an isolated model-load interval.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub load_duration_ns: Option<u64>,
    /// Total prompt tokens, including tokens reused from the cache.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_eval_count: Option<u64>,
    /// Prompt tokens reused from the cache, when the server reports them.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_eval_cached_count: Option<u64>,
    /// Observed milliseconds from request start to the first output chunk.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ttft_ms: Option<f64>,
    /// Engine prompt-phase duration (diagnostic); first-token work may be included.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_eval_duration_ns: Option<u64>,
    /// Engine output count (diagnostic); can include EOS and hidden reasoning tokens.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub eval_count: Option<u64>,
    /// Engine generation-phase duration (diagnostic); first-token work may be excluded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub eval_duration_ns: Option<u64>,
    /// Why the answer ended: `"stop"`, or `"length"` when it was cut off.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub done_reason: Option<String>,
}

/// Maps a `/api/tags` entry onto an Anchor [`Model`] marked installed.
fn tag_to_model(entry: TagEntry) -> Model {
    Model {
        id: entry.name.clone(),
        name: entry.name,
        family: entry.details.family.unwrap_or_default(),
        size_bytes: entry.size,
        status: ModelStatus::Installed,
        parameter_size: entry.details.parameter_size,
        quantization: entry.details.quantization_level,
        context_tokens: None,
        modified_at: entry.modified_at,
        publisher: None,
        arch: None,
    }
}

/// Best-effort extra metadata pulled from `POST /api/show`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ShowDetails {
    /// Maximum context window in tokens, if exposed.
    pub context_tokens: Option<u64>,
    /// Producing lab / organisation, if exposed in the GGUF metadata.
    pub publisher: Option<String>,
    /// Architecture fields driving exact KV-cache math. Empty when the GGUF
    /// exposes none of them.
    pub arch: ArchMeta,
}

/// Reads a `u64` out of the GGUF `model_info` map by key suffix.
///
/// Keys are architecture-prefixed (`llama.block_count`, `qwen3.attention.
/// head_count_kv`). When the architecture is known, the exact `{arch}.{suffix}`
/// key is tried first: multimodal GGUFs carry a second tower whose keys share
/// these suffixes (`clip.vision.block_count`), and a bare suffix scan would take
/// whichever happened to sort first in the map rather than the text tower.
fn info_u64(
    info: &serde_json::Map<String, serde_json::Value>,
    arch: Option<&str>,
    suffix: &str,
) -> Option<u64> {
    let dotted = format!(".{suffix}");
    arch.and_then(|a| info.get(&format!("{a}.{suffix}")))
        .or_else(|| {
            info.iter()
                .find(|(k, _)| k.ends_with(&dotted))
                .map(|(_, v)| v)
        })
        .and_then(serde_json::Value::as_u64)
}

/// Like [`info_u64`] for per-layer arrays, exact `{arch}.{suffix}` key only — a
/// suffix scan would happily pick up a vision tower's array. `None` unless every
/// element converts, so a malformed array never yields a partial pattern.
fn info_array<T>(
    info: &serde_json::Map<String, serde_json::Value>,
    arch: Option<&str>,
    suffix: &str,
    elem: impl Fn(&serde_json::Value) -> Option<T>,
) -> Option<Vec<T>> {
    let values = info.get(&format!("{}.{suffix}", arch?))?.as_array()?;
    if values.is_empty() {
        return None;
    }
    values.iter().map(elem).collect()
}

/// GGUF bool arrays arrive as JSON bools from `/api/show` and as 0/1 integers
/// from some converters; accept both.
fn as_flag(v: &serde_json::Value) -> Option<bool> {
    v.as_bool().or_else(|| v.as_u64().map(|n| n != 0))
}

/// Lists every model installed in the local Ollama server.
pub async fn list_local_models(host: &str) -> Result<Vec<Model>> {
    let url = format!("{host}/api/tags");
    let resp = request_client()?
        .get(&url)
        .send()
        .await?;
    let resp: TagsResponse = checked(resp).await?.json().await?;
    Ok(resp.models.into_iter().filter(TagEntry::is_local).map(tag_to_model).collect())
}

/// Check the live model even if its tag was renamed or cached before cloud filtering.
async fn require_local_model(host: &str, id: &str, cancel: &std::sync::atomic::AtomicBool) -> Result<()> {
    if is_cloud_name(id) {
        return Err(reject_cloud());
    }
    let request = request_client()?.post(format!("{host}/api/show"))
        .json(&serde_json::json!({ "name": id }));
    let model: ShowResponse = checked(send_cancellable(request, cancel).await?).await?.json().await?;
    if !model.remote_model.is_empty() || !model.remote_host.is_empty() {
        return Err(reject_cloud());
    }
    Ok(())
}

/// Fetches best-effort extra metadata for a model via `POST /api/show`.
///
/// - Context window: Ollama keys this as `"<arch>.context_length"`
///   (e.g. `"llama.context_length"`), so we look it up by suffix.
/// - Publisher: pulled from `general.organization`, falling back to
///   `general.author`. Many models omit these, so both stay `None` then.
/// - Architecture: the layer/head/head-dim fields that make exact KV-cache
///   sizing possible (see [`ArchMeta`]).
///
/// Missing fields are returned as `None` rather than erroring — all of this is
/// enrichment, never required.
pub async fn show_details(host: &str, id: &str) -> Result<ShowDetails> {
    let url = format!("{host}/api/show");
    let resp = request_client()?
        .post(&url)
        .json(&serde_json::json!({ "name": id }))
        .send()
        .await?;
    let resp: ShowResponse = checked(resp).await?.json().await?;

    let mut details = details_from_info(&resp.model_info);
    details.arch.draft_num_predict = resp.parameters.as_deref().and_then(|p| parameter_u64(p, "draft_num_predict"));
    Ok(details)
}

/// The pure half of [`show_details`]: `model_info` map in, [`ShowDetails`] out.
///
/// Split out so it can be tested against real wire payloads without a live
/// server, and so the tests exercise the shipped extraction rather than a copy.
pub(crate) fn details_from_info(info: &serde_json::Map<String, serde_json::Value>) -> ShowDetails {
    let architecture = info
        .get("general.architecture")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let a = architecture.as_deref();

    let publisher = info
        .get("general.organization")
        .or_else(|| info.get("general.author"))
        .and_then(|v| v.as_str())
        .map(str::to_owned)
        .filter(|s| !s.is_empty());

    let context_tokens = info_u64(info, a, "context_length");
    let arch = ArchMeta {
        block_count: info_u64(info, a, "block_count"),
        head_count: info_u64(info, a, "attention.head_count"),
        head_count_kv: info_u64(info, a, "attention.head_count_kv"),
        embedding_length: info_u64(info, a, "embedding_length"),
        key_length: info_u64(info, a, "attention.key_length"),
        value_length: info_u64(info, a, "attention.value_length"),
        sliding_window: info_u64(info, a, "attention.sliding_window"),
        key_length_swa: info_u64(info, a, "attention.key_length_swa"),
        value_length_swa: info_u64(info, a, "attention.value_length_swa"),
        shared_kv_layers: info_u64(info, a, "attention.shared_kv_layers"),
        sliding_window_pattern: info_array(info, a, "attention.sliding_window_pattern", as_flag),
        head_count_kv_layers: info_array(info, a, "attention.head_count_kv", serde_json::Value::as_u64),
        recurrent_layers: info_array(info, a, "attention.recurrent_layers", as_flag),
        full_attention_interval: info_u64(info, a, "full_attention_interval"),
        nextn_predict_layers: info_u64(info, a, "nextn_predict_layers"),
        key_length_mla: info_u64(info, a, "attention.key_length_mla"),
        value_length_mla: info_u64(info, a, "attention.value_length_mla"),
        ssm_conv_kernel: info_u64(info, a, "ssm.conv_kernel"),
        ssm_inner_size: info_u64(info, a, "ssm.inner_size"),
        ssm_state_size: info_u64(info, a, "ssm.state_size"),
        ssm_group_count: info_u64(info, a, "ssm.group_count"),
        shortconv_l_cache: info_u64(info, a, "shortconv.l_cache"),
        architecture,
        // `/api/show` says nothing about a drafter; callers read it separately.
        draft: None,
        draft_num_predict: None,
    };

    ShowDetails {
        context_tokens,
        publisher,
        arch,
    }
}

/// Drains an NDJSON stream, invoking `on_line` for each complete non-blank line
/// (including a trailing line with no terminating newline).
///
/// Bounds the per-line buffer at `max_line_bytes`: a single line past the cap
/// means a malformed/hostile stream — bail rather than buffer unboundedly.
/// Callers skip lines that don't parse, so one odd frame can't abort an
/// otherwise-healthy stream.
///
/// This is also the single place cancellation is enforced for every streaming
/// endpoint. `cancel` is read once per chunk *and* on a poll timer, because the
/// two stalls that matter look completely different: a fast generation delivers
/// a frame per token (so the per-chunk read catches a stop within a token or
/// two), while a cold model spends tens of seconds loading before the first
/// frame ever arrives — nothing to read, so only the timer sees the flag. A
/// check per chunk alone made Stop inert for exactly the wait users press it
/// during. Returning drops the response, which closes the connection and is the
/// only abort Ollama offers.
///
/// Generic over the chunk type purely so tests can feed a synthetic stalling
/// stream; every real caller passes `resp.bytes_stream()`.
async fn for_each_ndjson_line<S, B, F>(
    mut stream: S,
    max_line_bytes: usize,
    cancel: &std::sync::atomic::AtomicBool,
    mut on_line: F,
) -> Result<()>
where
    S: futures_util::Stream<Item = reqwest::Result<B>> + Unpin,
    B: AsRef<[u8]>,
    F: FnMut(&[u8]) -> Result<()> + Send,
{
    let mut buf: Vec<u8> = Vec::new();
    loop {
        if cancel.load(std::sync::atomic::Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        // ponytail: poll the flag rather than plumb a Notify/watch through every
        // caller. 100ms is imperceptible next to a model load; swap in a real
        // wakeup only if something needs sub-frame stop latency.
        let chunk = match tokio::time::timeout(CANCEL_POLL, stream.next()).await {
            Ok(Some(chunk)) => chunk?,
            Ok(None) => break,
            // `StreamExt::next` is cancel-safe: the dropped future had not taken
            // a chunk off `stream`, so nothing is lost by re-polling.
            Err(_elapsed) => continue,
        };
        buf.extend_from_slice(chunk.as_ref());
        // Drain every complete line from the buffer, leaving any partial tail.
        while let Some(nl) = buf.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = buf.drain(..=nl).collect();
            let line = &line[..line.len() - 1];
            if !line.iter().all(u8::is_ascii_whitespace) {
                on_line(line)?;
            }
        }
        if buf.len() > max_line_bytes {
            return Err(Error::Ollama(format!(
                "stream line exceeded {max_line_bytes} bytes"
            )));
        }
    }
    // Flush a trailing line with no terminating newline.
    if !buf.iter().all(u8::is_ascii_whitespace) {
        on_line(&buf)?;
    }
    Ok(())
}

/// Sends a request, abandoning it if `cancel` is set before the response
/// headers arrive.
///
/// This half of the wait is easy to miss and is the one that actually hurts:
/// Ollama does not write a single byte — not even the status line — until the
/// model is resident, so on a cold 9B `send()` alone sits pending for seconds
/// while [`for_each_ndjson_line`] has not begun. Guarding only the stream left
/// Stop inert for exactly that window. The request future is pinned outside the
/// loop so a timeout re-polls it rather than restarting the request; returning
/// drops it, which closes the connection.
async fn send_cancellable(
    req: reqwest::RequestBuilder,
    cancel: &std::sync::atomic::AtomicBool,
) -> Result<reqwest::Response> {
    let mut sending = Box::pin(req.send());
    loop {
        if cancel.load(std::sync::atomic::Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        match tokio::time::timeout(CANCEL_POLL, &mut sending).await {
            Ok(resp) => return Ok(resp?),
            Err(_elapsed) => continue,
        }
    }
}

/// A never-set flag, for the generations nothing can stop (warm-up evictions,
/// the tray's keep-alive poke).
pub(crate) static NEVER_CANCEL: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// What asking for a larger-context copy came to.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct ContextCopy {
    /// False when the name was already taken, so nothing was changed.
    pub created: bool,
    /// The `num_ctx` set on the model under that name.
    pub num_ctx: Option<u64>,
}

/// The `num_ctx` set on a model, which it loads with when an app doesn't ask for a size.
pub async fn model_num_ctx(host: &str, id: &str) -> Result<Option<u64>> {
    let resp = request_client()?.post(format!("{host}/api/show"))
        .json(&serde_json::json!({ "name": id })).send().await?;
    let show: ShowResponse = checked(resp).await?.json().await?;
    Ok(show.parameters.as_deref().and_then(|p| parameter_u64(p, "num_ctx")))
}

/// Creates `name` as `from` with `num_ctx` set; the two share weight files. An
/// existing `name` is reported, never overwritten.
pub async fn create_context_copy(host: &str, from: &str, name: &str, num_ctx: u32) -> Result<ContextCopy> {
    if !(2048..=131072).contains(&num_ctx) {
        return Err(Error::Ollama("Choose a context from 2048 to 131072".into()));
    }
    // Ollama ignores case in names and reads a missing tag as `latest`.
    let full = |id: &str| {
        let id = id.to_ascii_lowercase();
        if id.rsplit('/').next().is_some_and(|last| last.contains(':')) { id } else { id + ":latest" }
    };
    if full(name) == full(from) {
        return Err(Error::Ollama("The copy needs a different name from the original".into()));
    }
    if is_cloud_name(name) {
        return Err(reject_cloud());
    }
    require_local_model(host, from, &NEVER_CANCEL).await?;
    // Every tag, cloud ones included: any of them would be overwritten.
    let resp = request_client()?.get(format!("{host}/api/tags")).send().await?;
    let tags: TagsResponse = checked(resp).await?.json().await?;
    if let Some(taken) = tags.models.iter().find(|m| full(&m.name) == full(name)) {
        return Ok(ContextCopy { created: false, num_ctx: model_num_ctx(host, &taken.name).await? });
    }
    let client = client_builder()
        .connect_timeout(PULL_CONNECT_TIMEOUT)
        .read_timeout(PULL_READ_TIMEOUT)
        .build()?;
    let body = serde_json::json!({ "model": name, "from": from, "parameters": { "num_ctx": num_ctx } });
    let resp = checked(client.post(format!("{host}/api/create")).json(&body).send().await?).await?;
    let mut finished = false;
    for_each_ndjson_line(resp.bytes_stream(), MAX_PULL_LINE_BYTES, &NEVER_CANCEL, |line| {
        // Same frames as a pull, errors included.
        if let Ok(event) = serde_json::from_slice::<PullProgress>(line) {
            if let Some(error) = event.error {
                return Err(Error::Ollama(error));
            }
            finished |= event.status == "success";
        }
        Ok(())
    })
    .await?;
    if !finished {
        return Err(Error::Ollama("Ollama stopped before the copy was created. Try again.".into()));
    }
    Ok(ContextCopy { created: true, num_ctx: Some(num_ctx.into()) })
}

/// Pulls a model, invoking `on_progress` for each streamed NDJSON event.
/// Streams a model pull, reporting progress and stopping early if `cancel` is set.
///
/// Cancelling drops the response mid-stream, which closes the connection and
/// makes Ollama abandon the pull — the only abort it offers, since `/api/pull`
/// has no cancel endpoint. Without this, "Cancel" only stopped the UI watching:
/// the download ran to completion and the model landed on disk anyway.
pub async fn pull<F>(
    host: &str,
    id: &str,
    cancel: &std::sync::atomic::AtomicBool,
    mut on_progress: F,
) -> Result<()>
where
    F: FnMut(PullProgress) + Send,
{
    if is_cloud_name(id) {
        return Err(reject_cloud());
    }
    let url = format!("{host}/api/pull");
    // A pull can run for many minutes, so no total timeout — just bound the
    // connect and the idle gap between reads so a wedged server can't hang us.
    let client = client_builder()
        .connect_timeout(PULL_CONNECT_TIMEOUT)
        .read_timeout(PULL_READ_TIMEOUT)
        .build()?;
    let resp = send_cancellable(
        client.post(&url).json(&serde_json::json!({ "name": id, "stream": true })),
        cancel,
    )
    .await?;
    let resp = checked(resp).await?;

    let mut finished = false;
    for_each_ndjson_line(resp.bytes_stream(), MAX_PULL_LINE_BYTES, cancel, |line| {
        if let Ok(event) = serde_json::from_slice::<PullProgress>(line) {
            // Ollama reports failures as a `{"error": ...}` frame on an
            // HTTP-200 stream, so surface it rather than report success.
            if let Some(err) = &event.error {
                return Err(Error::Ollama(err.clone()));
            }
            finished |= event.status == "success";
            on_progress(event);
        }
        Ok(())
    })
    .await?;
    // A dropped connection also just ends the stream.
    if !finished {
        return Err(Error::Ollama(format!("the download of {id} stopped before it finished; try again")));
    }
    Ok(())
}

/// Runs a streaming generation, invoking `on_token` for each non-empty response
/// delta and returning the full text plus the final [`GenerationStats`].
///
/// A mid-stream `{"error": ...}` frame (HTTP 200) surfaces as an error.
/// `keep_alive: 0` (set via [`GenerateRequest`]) makes Ollama evict the weights
/// as soon as this returns.
///
/// Setting `cancel` returns [`Error::Cancelled`] and discards the partial text.
/// Unlike [`chat`], where a stopped turn is still an answer worth keeping, the
/// callers here are benchmarks and warm-ups: half a measured generation is not
/// a measurement.
pub async fn generate<F>(
    host: &str,
    req: &GenerateRequest,
    cancel: &std::sync::atomic::AtomicBool,
    on_token: F,
) -> Result<(String, GenerationStats)>
where
    F: FnMut(&str) + Send,
{
    generate_inner(host, req, cancel, on_token, None).await
}

pub(crate) async fn generate_recorded<F>(
    host: &str, req: &GenerateRequest, cancel: &std::sync::atomic::AtomicBool,
    on_token: F, events: &mut Vec<crate::bench::evidence::RawEvent>,
) -> Result<(String, GenerationStats)>
where F: FnMut(&str) + Send {
    generate_inner(host, req, cancel, on_token, Some(events)).await
}

async fn generate_inner<F>(
    host: &str, req: &GenerateRequest, cancel: &std::sync::atomic::AtomicBool,
    mut on_token: F, mut events: Option<&mut Vec<crate::bench::evidence::RawEvent>>,
) -> Result<(String, GenerationStats)>
where F: FnMut(&str) + Send {
    use crate::bench::evidence::{EventKind, RawEvent};
    require_local_model(host, &req.model, cancel).await?;
    let url = format!("{host}/api/generate");
    // Like a pull, a generation has no useful total deadline (it depends on the
    // answer length); bound the connect and the idle gap between reads instead.
    let client = client_builder()
        .connect_timeout(GENERATE_CONNECT_TIMEOUT)
        .read_timeout(GENERATE_READ_TIMEOUT)
        .build()?;

    let mut body = serde_json::json!({
        "model": req.model,
        "prompt": req.prompt,
        "stream": true,
        "keep_alive": req.keep_alive_secs,
    });
    if let Some(system) = &req.system {
        body["system"] = serde_json::Value::String(system.clone());
    }
    let mut options = serde_json::Map::new();
    if let Some(num_predict) = req.num_predict {
        options.insert("num_predict".into(), num_predict.into());
    }
    if let Some(num_ctx) = req.num_ctx {
        options.insert("num_ctx".into(), num_ctx.into());
    }
    if let Some(temperature) = req.temperature {
        options.insert("temperature".into(), temperature.into());
    }
    if req.fixed_sampling {
        options.extend(fixed_sampling());
    }
    if !options.is_empty() {
        body["options"] = serde_json::Value::Object(options);
    }
    if let Some(think) = req.think {
        body["think"] = serde_json::Value::Bool(think);
    }

    let started = std::time::Instant::now();
    if let Some(events) = events.as_deref_mut() { events.push(RawEvent { at_ns: 0, kind: EventKind::Dispatch }); }
    let outcome = async {
        let resp = checked(send_cancellable(client.post(&url).json(&body), cancel).await?).await?;

        let mut text = String::new();
        // Reasoning text, kept only as a fallback for a model that thinks anyway.
        let mut thinking = String::new();
        let mut stats = GenerationStats::default();
        let mut first_output_ms = None;
        let mut completed = false;

        for_each_ndjson_line(resp.bytes_stream(), MAX_GENERATE_LINE_BYTES, cancel, |line| {
            if let Some(events) = events.as_deref_mut() {
                events.push(RawEvent { at_ns: started.elapsed().as_nanos() as u64, kind: EventKind::Frame { bytes: line.to_vec() } });
            }
            if completed { return Err(Error::Ollama("frame after completion frame".into())); }
            // Fold one parsed frame into text/thinking/stats; an error frame bails.
            let frame = serde_json::from_slice::<GenerateChunk>(line)?;
            {
                if first_output_ms.is_none() && (!frame.response.is_empty() || !frame.thinking.is_empty()) {
                    first_output_ms = Some(started.elapsed().as_secs_f64() * 1000.0);
                }
                if let Some(err) = frame.error {
                    return Err(Error::Ollama(err));
                }
                if !frame.response.is_empty() {
                    on_token(&frame.response);
                    text.push_str(&frame.response);
                }
                if !frame.thinking.is_empty() {
                    thinking.push_str(&frame.thinking);
                }
                if frame.done {
                    completed = true;
                    stats = frame.into_stats();
                    stats.ttft_ms = first_output_ms;
                }
            }
            Ok(())
        })
        .await?;

        if let Some(events) = events.as_deref_mut() {
            events.push(RawEvent { at_ns: started.elapsed().as_nanos() as u64, kind: EventKind::TransportClosed });
        }
        if !completed {
            return Err(Error::Ollama("generation ended without a completion frame".into()));
        }

        // A thinking model can ignore `think: false` and spend its whole budget on
        // reasoning, leaving `response` empty — fall back to the reasoning so the
        // caller never gets a blank answer when the model clearly produced output.
        if text.is_empty() && !thinking.is_empty() {
            text = thinking;
        }
        Ok((text, stats))
    }.await;
    if let Some(events) = events.as_deref_mut() {
        events.push(RawEvent { at_ns: started.elapsed().as_nanos() as u64, kind: EventKind::Outcome });
    }
    outcome
}

/// One turn in a chat conversation. Mirrors Ollama's `/api/chat` message shape
/// and the frontend `ChatMessage` (role + content).
#[derive(Debug, Clone, Deserialize, serde::Serialize)]
pub struct ChatMessage {
    /// `"user"`, `"assistant"`, or `"system"`.
    pub role: String,
    pub content: String,
}

/// Parameters for a streaming `POST /api/chat` call — the multi-turn cousin of
/// [`GenerateRequest`]. Full message history is sent each turn so the model's
/// own chat template frames the roles (flattening to a single prompt would
/// bypass that and degrade multi-turn quality).
#[derive(Debug, Clone)]
pub struct ChatRequest {
    pub model: String,
    /// The full conversation so far, oldest first, including the new user turn.
    pub messages: Vec<ChatMessage>,
    /// `keep_alive` in seconds. A positive value keeps weights resident between
    /// turns; `0` evicts immediately.
    pub keep_alive_secs: i64,
    /// Whether a thinking-capable model emits reasoning. `Some(false)` makes such
    /// models answer directly — otherwise the reasoning streams in a separate
    /// `thinking` field and `content` (what we stream) stays empty. `None` omits it.
    pub think: Option<bool>,
    /// Context window (`options.num_ctx`). `None` leaves Ollama's default.
    pub num_ctx: Option<u32>,
    /// Sampling temperature (`options.temperature`). `None` leaves the default.
    pub temperature: Option<f32>,
    /// Nucleus-sampling cutoff (`options.top_p`). `None` leaves the default.
    pub top_p: Option<f32>,
    /// Hard cap on generated tokens (`options.num_predict`). `None` leaves it to Ollama.
    pub num_predict: Option<u64>,
}

/// The `message` sub-object of one `/api/chat` frame. Intermediate frames carry
/// a `content` delta; a thinking model may stream reasoning in `thinking`.
#[derive(Debug, Default, Deserialize)]
struct ChatFrameMessage {
    #[serde(default)]
    content: String,
    #[serde(default)]
    thinking: String,
}

/// One NDJSON frame from a streaming `POST /api/chat`. Same timing tail as
/// [`GenerateChunk`], but the token lives under `message.content`.
#[derive(Debug, Default, Deserialize)]
struct ChatChunk {
    #[serde(default)]
    message: ChatFrameMessage,
    #[serde(default)]
    done: bool,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    total_duration: Option<u64>,
    #[serde(default)]
    load_duration: Option<u64>,
    #[serde(default)]
    prompt_eval_count: Option<u64>,
    #[serde(default)]
    prompt_eval_cached_count: Option<u64>,
    #[serde(default)]
    prompt_eval_duration: Option<u64>,
    #[serde(default)]
    eval_count: Option<u64>,
    #[serde(default)]
    eval_duration: Option<u64>,
    #[serde(default)]
    done_reason: Option<String>,
}

impl ChatChunk {
    fn into_stats(self) -> GenerationStats {
        GenerationStats {
            total_duration_ns: self.total_duration,
            load_duration_ns: self.load_duration,
            prompt_eval_count: self.prompt_eval_count,
            prompt_eval_cached_count: self.prompt_eval_cached_count,
            ttft_ms: None,
            prompt_eval_duration_ns: self.prompt_eval_duration,
            eval_count: self.eval_count,
            eval_duration_ns: self.eval_duration,
            done_reason: self.done_reason,
        }
    }
}

/// Builds the `POST /api/chat` request body.
///
/// Split out from [`chat`] so the option mapping is testable without a server:
/// an unset field must be *absent* from `options`, not sent as a zero — a
/// `temperature: 0` we didn't mean makes the model deterministic, and an
/// `options: {}` is a different request than no `options` at all.
fn chat_body(req: &ChatRequest) -> serde_json::Value {
    let mut body = serde_json::json!({
        "model": req.model,
        "messages": req.messages,
        "stream": true,
        "keep_alive": req.keep_alive_secs,
    });
    let mut options = serde_json::Map::new();
    if let Some(num_ctx) = req.num_ctx {
        options.insert("num_ctx".into(), num_ctx.into());
    }
    if let Some(temperature) = req.temperature {
        options.insert("temperature".into(), temperature.into());
    }
    if let Some(top_p) = req.top_p {
        options.insert("top_p".into(), top_p.into());
    }
    if let Some(num_predict) = req.num_predict {
        options.insert("num_predict".into(), num_predict.into());
    }
    if !options.is_empty() {
        body["options"] = serde_json::Value::Object(options);
    }
    if let Some(think) = req.think {
        body["think"] = serde_json::Value::Bool(think);
    }
    body
}

/// Runs a streaming multi-turn chat, invoking `on_token(is_thinking, delta)` for
/// each delta (thinking deltas flagged `true`) and returning the full assistant
/// text, its reasoning, and final [`GenerationStats`].
///
/// Mirrors [`generate`] but hits `/api/chat` with a message array, so the model's
/// chat template handles the roles. A mid-stream `{"error": ...}` frame surfaces
/// as an error; a thinking-only stream falls back to the reasoning text.
/// Streams a chat turn, stopping early if `cancel` is set.
///
/// Unlike a cancelled pull — where the partial bytes are worthless — a cancelled
/// turn returns the text generated so far as a normal `Ok`. That is the whole
/// point of a Stop button: the user wants what has been written, just not the
/// rest of it. Ollama has no cancel endpoint, so stopping means dropping the
/// response mid-stream, which closes the connection and ends the generation.
pub async fn chat<F>(
    host: &str,
    req: &ChatRequest,
    cancel: &std::sync::atomic::AtomicBool,
    mut on_token: F,
) -> Result<(String, String, GenerationStats)>
where
    F: FnMut(bool, &str) + Send,
{
    match require_local_model(host, &req.model, cancel).await {
        Ok(()) => {}
        Err(Error::Cancelled) => return Ok((String::new(), String::new(), GenerationStats::default())),
        Err(e) => return Err(e),
    }
    let url = format!("{host}/api/chat");
    let client = client_builder()
        .connect_timeout(GENERATE_CONNECT_TIMEOUT)
        .read_timeout(GENERATE_READ_TIMEOUT)
        .build()?;

    let started = std::time::Instant::now();
    let resp = match send_cancellable(client.post(&url).json(&chat_body(req)), cancel).await {
        Ok(resp) => checked(resp).await?,
        // Stopped while the model was loading: an empty turn, not a failure —
        // the caller decides that nothing generated means nothing to store.
        Err(Error::Cancelled) => {
            return Ok((String::new(), String::new(), GenerationStats::default()))
        }
        Err(e) => return Err(e),
    };

    let mut text = String::new();
    let mut thinking = String::new();
    let mut stats = GenerationStats::default();
    let mut first_output_ms = None;
    let mut completed = false;

    let outcome = for_each_ndjson_line(resp.bytes_stream(), MAX_GENERATE_LINE_BYTES, cancel, |line| {
        let frame = serde_json::from_slice::<ChatChunk>(line)?;
        {
            if first_output_ms.is_none() && (!frame.message.content.is_empty() || !frame.message.thinking.is_empty()) {
                first_output_ms = Some(started.elapsed().as_secs_f64() * 1000.0);
            }
            if let Some(err) = frame.error {
                return Err(Error::Ollama(err));
            }
            if !frame.message.content.is_empty() {
                on_token(false, &frame.message.content);
                text.push_str(&frame.message.content);
            }
            if !frame.message.thinking.is_empty() {
                on_token(true, &frame.message.thinking);
                thinking.push_str(&frame.message.thinking);
            }
            if frame.done {
                completed = true;
                stats = frame.into_stats();
                stats.ttft_ms = first_output_ms;
            }
        }
        Ok(())
    })
    .await;
    // A stop is a normal terminal state carrying real output; every other error
    // means we have nothing trustworthy to hand back.
    match outcome {
        Ok(()) if !completed => return Err(Error::Ollama("chat ended without a completion frame".into())),
        Ok(()) | Err(Error::Cancelled) => {}
        Err(e) => return Err(e),
    }

    // A model that thought but produced no answer: promote reasoning to the
    // answer (and don't also show it as separate thinking) rather than a blank.
    if text.is_empty() && !thinking.is_empty() {
        text = std::mem::take(&mut thinking);
    }
    Ok((text, thinking, stats))
}

/// Whether Ollama can hand tools to this model (its template has a place for them).
pub(crate) async fn supports_tools(host: &str, id: &str) -> Result<bool> {
    #[derive(Deserialize)]
    struct Capabilities {
        #[serde(default)]
        capabilities: Vec<String>,
    }
    let resp = request_client()?.post(format!("{host}/api/show")).json(&serde_json::json!({ "name": id })).send().await?;
    let show: Capabilities = checked(resp).await?.json().await?;
    Ok(show.capabilities.iter().any(|c| c == "tools"))
}

/// Asks once with `tools` attached, using the fixed settings of a comparison.
/// Returns the reply text, the calls made and whether the answer hit its cap.
pub(crate) async fn call_tools(
    host: &str, model: &str, prompt: &str, tools: &serde_json::Value, num_ctx: u32, num_predict: u64, cancel: &std::sync::atomic::AtomicBool,
) -> Result<(String, Vec<crate::tool_check::ToolCall>, bool)> {
    #[derive(Deserialize)]
    struct Call { function: crate::tool_check::ToolCall }
    #[derive(Default, Deserialize)]
    struct Message {
        #[serde(default)]
        content: String,
        #[serde(default)]
        tool_calls: Option<Vec<Call>>,
    }
    #[derive(Deserialize)]
    struct Reply {
        #[serde(default)]
        message: Message,
        #[serde(default)]
        done_reason: Option<String>,
    }
    require_local_model(host, model, cancel).await?;
    let mut options = fixed_sampling();
    options.insert("temperature".into(), 0.into());
    options.insert("num_ctx".into(), num_ctx.into());
    options.insert("num_predict".into(), num_predict.into());
    // Not streamed, so the reply arrives with the headers and Stop covers the whole wait.
    let request = client_builder().connect_timeout(GENERATE_CONNECT_TIMEOUT).read_timeout(GENERATE_READ_TIMEOUT).build()?
        .post(format!("{host}/api/chat"))
        .json(&serde_json::json!({
            "model": model, "messages": [{ "role": "user", "content": prompt }], "tools": tools,
            "stream": false, "think": false, "keep_alive": 60, "options": options,
        }));
    let reply: Reply = checked(send_cancellable(request, cancel).await?).await?.json().await?;
    Ok((reply.message.content, reply.message.tool_calls.unwrap_or_default().into_iter().map(|c| c.function).collect(), reply.done_reason.as_deref() == Some("length")))
}

/// One turn of a chat, not streamed, with the fixed settings of a comparison.
pub(crate) async fn chat_once(
    host: &str, model: &str, messages: &serde_json::Value, num_ctx: u32, num_predict: u64, cancel: &std::sync::atomic::AtomicBool,
) -> Result<String> {
    #[derive(Default, Deserialize)]
    struct Message {
        #[serde(default)]
        content: String,
    }
    #[derive(Deserialize)]
    struct Reply {
        #[serde(default)]
        message: Message,
    }
    require_local_model(host, model, cancel).await?;
    let mut options = fixed_sampling();
    options.insert("temperature".into(), 0.into());
    options.insert("num_ctx".into(), num_ctx.into());
    options.insert("num_predict".into(), num_predict.into());
    // Not streamed, like `call_tools`, so Stop covers the whole wait.
    let request = client_builder().connect_timeout(GENERATE_CONNECT_TIMEOUT).read_timeout(GENERATE_READ_TIMEOUT).build()?
        .post(format!("{host}/api/chat"))
        .json(&serde_json::json!({
            "model": model, "messages": messages, "stream": false, "think": false, "keep_alive": "1m", "options": options,
        }));
    let reply: Reply = checked(send_cancellable(request, cancel).await?).await?.json().await?;
    Ok(reply.message.content)
}

/// Options that leave nothing to chance beyond the temperature: one seed, no repetition penalties.
fn fixed_sampling() -> serde_json::Map<String, serde_json::Value> {
    [("seed", 1), ("presence_penalty", 0), ("frequency_penalty", 0), ("repeat_penalty", 1)].into_iter().map(|(k, v)| (k.into(), v.into())).collect()
}

/// Removes a model from the local Ollama server via `DELETE /api/delete`.
pub async fn delete(host: &str, id: &str) -> Result<()> {
    let url = format!("{host}/api/delete");
    let resp = request_client()?
        .delete(&url)
        .json(&serde_json::json!({ "name": id }))
        .send()
        .await?;
    checked(resp).await?;
    Ok(())
}

// `Error` needs `From<reqwest::Error>`; declared in lib.rs via thiserror.
impl From<reqwest::Error> for Error {
    fn from(e: reqwest::Error) -> Self {
        let timed_out = e.is_timeout();
        let message = e.without_url().to_string();
        if timed_out { Error::Timeout(message) } else { Error::Http(message) }
    }
}
