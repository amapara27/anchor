// Mirrors the Rust types exposed by `anchor-core` over Tauri commands.
// Keep the wire types (`Model`, `ModelStatus`) in sync with
// `crates/anchor-core/src/lib.rs`.

export type ModelStatus = "installed" | "available";

/** The model record as it crosses the Tauri boundary from `anchor-core`. */
export interface Model {
  id: string;
  name: string;
  family: string;
  size_bytes: number | null;
  status: ModelStatus;
  /** Ollama's parameter-size label, e.g. "8.0B". Null when unknown. */
  parameter_size: string | null;
  /** Quantisation reported by Ollama, e.g. "Q4_K_M". Null when unknown. */
  quantization: string | null;
  /** Max context window in tokens (from `/api/show`). Null when unknown. */
  context_tokens: number | null;
  /** Last-modified timestamp Ollama reports (ISO 8601). Null when unknown. */
  modified_at: string | null;
  /** Producing lab/org from GGUF metadata, e.g. "Meta". Null when unknown. */
  publisher: string | null;
  /** GGUF architecture metadata driving exact KV sizing. Null when unavailable. */
  arch: ArchMeta | null;
}

/**
 * GGUF architecture fields from Ollama's `/api/show`, mirrored from
 * `anchor_core::ArchMeta`. Drives exact KV-cache sizing — see `lib/kv.ts`.
 *
 * Every field is nullable: older GGUFs omit some, and older Ollama versions drop
 * array-valued metadata from `/api/show`. Ollama 0.40 returns short per-layer
 * arrays (gemma4's `sliding_window_pattern`, qwen3.5's `head_count_kv`), and the
 * registry GGUF reader always supplies them. The array fields are optional so
 * older cached payloads still type-check.
 */
export interface ArchMeta {
  architecture: string | null;
  /** Transformer layer count. */
  block_count: number | null;
  /** Attention query heads. */
  head_count: number | null;
  /** Attention key/value heads. Equals head_count under MHA, smaller under GQA. */
  head_count_kv: number | null;
  /** Hidden size. */
  embedding_length: number | null;
  /** Per-head key dimension. */
  key_length: number | null;
  /** Per-head value dimension; can differ from key_length. */
  value_length: number | null;
  /** Sliding-window span, on architectures that window most layers. */
  sliding_window: number | null;
  /** Per-head key dimension on windowed layers, when it differs. */
  key_length_swa: number | null;
  /** Per-head value dimension on windowed layers, when it differs. */
  value_length_swa: number | null;
  /** Layers reusing another layer's KV cache; subtract from `block_count`. */
  shared_kv_layers: number | null;
  /** Per-layer windowed flag (`attention.sliding_window_pattern`), true = windowed. */
  sliding_window_pattern?: boolean[] | null;
  /** Per-layer KV heads, when `attention.head_count_kv` is an array (0 = no KV). */
  head_count_kv_layers?: number[] | null;
  /** Per-layer recurrent (SSM) flag on hybrid models; recurrent layers hold no KV. */
  recurrent_layers?: boolean[] | null;
  /** Hybrid models: every Nth layer is full attention, the rest recurrent. */
  full_attention_interval?: number | null;
  /** Trailing MTP draft layers counted in `block_count` but holding no KV. */
  nextn_predict_layers?: number | null;
  /** MLA decompressed head dims; their presence means a K-only latent cache. */
  key_length_mla?: number | null;
  value_length_mla?: number | null;
  /** Recurrent-state dims (`ssm.*`) on Mamba-family hybrids. */
  ssm_conv_kernel?: number | null;
  ssm_inner_size?: number | null;
  ssm_state_size?: number | null;
  ssm_group_count?: number | null;
  /** LFM2's short-convolution cache length (`shortconv.l_cache`). */
  shortconv_l_cache?: number | null;
  /** The speculative draft model Ollama loads beside this one, from its own header. */
  draft?: ArchMeta | null;
  /** Draft tokens per step (`draft_num_predict` parameter); Ollama defaults to 4. */
  draft_num_predict?: number | null;
}

/**
 * The host's static hardware specs, mirrored from `anchor_core::HardwareProfile`.
 * Best-effort: every probed field may be null when `system_profiler` doesn't
 * report it. Profiled once on first launch and cached to disk by `anchor-system`.
 */
export interface HardwareProfile {
  /** Chip/CPU name, e.g. "Apple M3 Pro" / "Intel Core i7". Null when unknown. */
  chip: string | null;
  /** CPU architecture: "aarch64" | "x86_64". */
  arch: string;
  /** Total physical/unified memory in bytes. Null when unknown. */
  memory_bytes: number | null;
  /** Total CPU cores (performance + efficiency). Null when unknown. */
  total_cores: number | null;
  /** Performance cores, when the platform reports the split. */
  performance_cores: number | null;
  /** Efficiency cores, when the platform reports the split. */
  efficiency_cores: number | null;
  /** GPU cores on Apple Silicon. Null when unknown. */
  gpu_cores: number | null;
  /** Most memory Metal recommends the GPU use, in bytes. Null when unknown. */
  gpu_memory_limit_bytes: number | null;
  /** macOS product version, e.g. "15.5". Null when unknown. */
  os_version: string | null;
  /** True on Apple Silicon (unified memory). */
  apple_silicon: boolean;
  /** Human model name, e.g. "MacBook Pro". Null when unknown. */
  model_name: string | null;
}

/**
 * One progress event from a streaming `ollama pull`, mirrored from
 * `anchor_hub::PullProgress`. Sent over a Tauri `Channel` during download.
 */
export interface PullProgress {
  /** Phase, e.g. "pulling manifest", "downloading", "verifying sha256", "success". */
  status: string;
  /** Layer digest being transferred, when applicable. */
  digest?: string;
  /** Total bytes for the current layer, when known. */
  total?: number;
  /** Bytes transferred so far for the current layer, when known. */
  completed?: number;
  /** An error Ollama reported mid-stream (HTTP 200), e.g. an unknown model. */
  error?: string;
}

/**
 * Timing/throughput stats from a completed generation, mirrored from
 * `anchor_hub::GenerationStats`. Raw nanosecond durations and token counts; the
 * Benchmark replay derives versioned rates; original counters remain unchanged.
 */
export interface GenerationStats {
  prompt_eval_cached_count?: number;
  ttft_ms?: number;
  /** Engine-internal request duration; separate from client completion latency. */
  total_duration_ns?: number;
  /** Engine load/setup duration in ns; its window is runtime-specific. */
  load_duration_ns?: number;
  /** Logical input count including cached tokens; unverified outside recorded probes. */
  prompt_eval_count?: number;
  /** Engine prompt-phase ns; can include first-token work. */
  prompt_eval_duration_ns?: number;
  /** Engine output count; can include hidden reasoning and EOS tokens. */
  eval_count?: number;
  /** Engine generation-phase ns; can exclude first-token work. */
  eval_duration_ns?: number;
  /** Why the answer ended: "stop", or "length" when it was cut off. */
  done_reason?: string;
}

/** Which model of a comparison an event belongs to. */
export type Slot = "a" | "b" | "c";

/** Lifecycle phase of one model's run within a comparison. */
export type Phase = "queued" | "loading" | "generating" | "done";

/**
 * One streamed event from the `compare_models` command, mirrored from
 * `anchor_hub::CompareEvent` (serde-tagged on `kind`). Sent over a Tauri
 * `Channel` while the models run one after the other.
 */
export type CompareEvent =
  /** Download progress while a not-yet-installed model is pulled. */
  | { kind: "pull"; slot: Slot; progress: PullProgress }
  /** A lifecycle transition for the slot. */
  | { kind: "status"; slot: Slot; phase: Phase }
  /** One streamed response delta (for liveness; may be buffered). */
  | { kind: "token"; slot: Slot; text: string }
  /** The final, complete response and its generation stats. */
  | { kind: "result"; slot: Slot; response: string; stats: GenerationStats }
  /** The slot failed (pull or generation error); the other slot still runs. */
  | { kind: "failed"; slot: Slot; message: string };

/** One prompt with an answer from every model, mirrored from `anchor_hub::ComparedPrompt`. */
export interface ComparedPrompt {
  prompt: string;
  answers: { text: string; stats: GenerationStats }[];
  /** Whether a prompt set shows the second model's answer first. */
  swapped: boolean;
  /** The preferred model by place, "same" for no difference, null until judged. */
  choice: Slot | "same" | null;
}

/** A saved comparison, mirrored from `anchor_hub::Comparison`. */
export interface Comparison {
  id: string;
  created_ms: number;
  /** The prompt set it ran; its models stay hidden until every prompt is judged. */
  set_name: string | null;
  models: { model: string; digest: string | null }[];
  prompts: ComparedPrompt[];
}

/** A person's own prompts, mirrored from `anchor_hub::PromptSet`. */
export interface PromptSet {
  id: string;
  name: string;
  prompts: string[];
}

// ---------------------------------------------------------------------------
// Frontend-only enrichment.
//
// `ModelSpec` is the UI-side spec shape that `lib/catalog.ts` derives from the
// backend catalog (`ModelProfile`) and overlays with live Ollama facts once a
// model is installed.
// ---------------------------------------------------------------------------

/** Quantisation level, kept loose since registries expose many variants. */
export type Quant = string; // e.g. "Q4_K_M", "Q8_0", "F16"

/**
 * What a model can do. Drives the pre-ranking filter in semantic search (a
 * "computer vision" query must never surface a text-only model) and the
 * capability badges in the UI. Mirrors `anchor_core::catalog::Capability` (lowercase).
 */
export type Capability = "vision" | "code" | "embedding" | "reasoning" | "general";

/** Static, catalog-level facts about a model (independent of install state). */
export interface ModelSpec {
  /** Parameter count in billions, e.g. 8 for an 8B model. */
  params_b: number;
  /** Quantisation of the default/installed variant. */
  quant: Quant;
  /** Maximum context window in tokens. */
  context_tokens: number;
  /** Download size in bytes (catalog estimate when not yet installed). */
  download_bytes: number;
  /** One-line description of what the model is good at. */
  blurb: string;
  /** Suggested use cases, shown as chips on the model card. */
  use_cases: string[];
  /** Publisher / org, e.g. "Meta", "Mistral AI". */
  publisher: string;
  /** What the model can do — at least one entry. */
  capabilities: Capability[];
}

/**
 * A curated catalog entry as returned by the `list_catalog` backend command
 * (mirrors `anchor_core::catalog::ModelProfile`). Replaces the old hard-coded
 * frontend catalog; `buildLibrary` joins these against live installed models.
 */
export interface ModelProfile {
  id: string;
  name: string;
  family: string;
  publisher: string;
  params_b: number;
  context_tokens: number;
  quant: Quant;
  /** Catalog estimate of download size in gigabytes (binary, GiB). */
  download_gb: number;
  /**
   * GGUF architecture fields, shipped with the catalog by
   * `tools/generate-arch.mjs`. Present for available models too, which is what
   * lets an uninstalled model get exact KV math instead of a size bucket.
   */
  arch: ArchMeta | null;
  blurb: string;
  use_cases: string[];
  /** What the model can do — at least one entry. Mirrors the Rust `capabilities`. */
  capabilities: Capability[];
}

/**
 * A model as the library UI consumes it: the wire `Model` joined with its
 * catalog spec plus user-local annotations (tags / notes).
 */
export interface LibraryModel extends Model {
  spec: ModelSpec;
  /** User-applied tags. Local-only until the registry persists them. */
  tags: string[];
  /** Free-form user note. */
  note: string;
  /** From the curated catalog (vs. installed locally from elsewhere). */
  curated?: boolean;
}

/** Progress state for an in-flight download. */
export interface DownloadState {
  modelId: string;
  /** 0–1. */
  progress: number;
  /** Bytes received so far. */
  receivedBytes: number;
  status: "downloading" | "verifying" | "done" | "error";
  error?: string;
}

// ---------------------------------------------------------------------------
// Navigation.
// ---------------------------------------------------------------------------

/** The top-level sections selectable from the sidebar. */
export type Tab = "chat" | "models" | "compare" | "storage" | "benchmarks" | "settings";

/** Sub-views of Explore. "compare" is only an old link: `navigate` in App sends it to the Compare page. */
export type ModelsTab = "installed" | "discover" | "browse" | "huggingface" | "compare";

/** Live Ollama server status. Mirrors the `get_server_status` command. */
export interface ServerStatus {
  reachable: boolean;
  /** False when no Ollama binary was found on this Mac. */
  installed: boolean;
  version: string | null;
  managed: boolean;
  /** Base URL in use, from `OLLAMA_HOST` or the loopback default. */
  host: string;
  /** False when `OLLAMA_HOST` points off this machine — see the Settings warning. */
  local: boolean;
}

// ---------------------------------------------------------------------------
// Chat. Mirrors `anchor_hub::{Conversation, StoredMessage}` and the Tauri
// `ChatEvent`; driven by the `run_chat` command over a Tauri Channel, with
// conversations/messages persisted in SQLite.
// ---------------------------------------------------------------------------

export type ChatRole = "user" | "assistant" | "system";

/** A persisted chat conversation. Mirrors `anchor_hub::Conversation`. */
export interface Conversation {
  id: string;
  title: string;
  model: string;
  /** The preset it runs under; null falls back to `DEFAULT_PRESET_ID`. */
  preset_id: string | null;
  created_ms: number;
  updated_ms: number;
}

/**
 * A named bundle of generation settings. Mirrors `anchor_hub::Preset`.
 *
 * Every tuning field is nullable, and null means "leave it to Ollama" — the
 * settings panel edits the seeded `default` row, so the app's inference defaults
 * and its presets are the same thing.
 */
export interface Preset {
  id: string;
  name: string;
  /** Prepended as a system turn at request time; never stored as a message. */
  system: string | null;
  temperature: number | null;
  num_ctx: number | null;
  top_p: number | null;
  /** The model this preset was written for, when it's model-specific. */
  model: string | null;
  created_ms: number;
}

/** Id of the preset every conversation falls back to. Mirrors `anchor_hub::DEFAULT_PRESET_ID`. */
export const DEFAULT_PRESET_ID = "default";

/**
 * One model Ollama currently has resident, from `GET /api/ps`. Mirrors
 * `anchor_hub::status::RunningModel`.
 */
export interface RunningModel {
  name: string;
  digest: string | null;
  /** Bytes held in VRAM, when reported. */
  size_vram: number | null;
  /**
   * Resident bytes as `/api/ps` reports them. Documented as the total, but it
   * tracks the GPU-resident share: a model llama.cpp splits across Metal and CPU
   * reports only the Metal side, measured ~6 GiB low on gemma4:e4b. On unified
   * memory the physical RAM is the same either way, so this under-reports rather
   * than mismeasures — the UI labels it accordingly.
   */
  size: number | null;
  /** The context length it was actually loaded with (Ollama clamps requests). */
  context_length: number | null;
}

/**
 * One model in the public Ollama library. Mirrors `anchor_hub::library::LibraryEntry`.
 *
 * Not to be confused with `LibraryModel` above — that's Anchor's *installed*
 * library joined against the curated catalog; this is the whole of ollama.com,
 * i.e. everything that could be downloaded.
 */
export interface LibraryEntry {
  name: string;
  description: string;
  /** Badges from the listing: `tools`, `vision`, `thinking`, `embedding`, … */
  capabilities: string[];
  /** Parameter variants, e.g. `["8b", "70b"]`; pullable as `name:size`. */
  sizes: string[];
  pulls: number;
  tag_count: number;
  /** Relative recency as published, e.g. `"1 year ago"`. */
  updated: string;
}

/** One pullable tag of a library model. Mirrors `anchor_hub::library::LibraryTag`. */
export interface LibraryTag {
  /** Full id to pull, e.g. `"llama3.1:8b"`. */
  tag: string;
  size: string;
  context: string;
  modality: string;
  digest: string;
}

/** A Hugging Face repo in a list, before its versions are read. Mirrors `anchor_hub::hugging_face::HfModel`. */
export interface HfModel {
  id: string;
  /** Over the last 30 days. */
  downloads: number | null;
  /** ISO 8601. */
  updated: string | null;
  params_b: number | null;
  context_tokens: number | null;
}

/** A Hugging Face repo's versions, smallest first. Mirrors `anchor_hub::hugging_face::HfRepo`. */
export interface HfRepo {
  id: string;
  /** Over the last 30 days. */
  downloads: number | null;
  license: string | null;
  /** ISO 8601. */
  updated: string | null;
  /** Billions of parameters and context limit, for versions marked `described`. */
  params_b: number | null;
  context_tokens: number | null;
  versions: HfVersion[];
  /** The version a pasted file link or tag names. */
  linked: string | null;
  /** Size of the image part, already counted in every version. */
  projector_bytes: number;
  /** Versions left out because they are split into several files. */
  split: number;
  /** Files left out because of their folder or name. */
  skipped: number;
}

/** One version Ollama can pull. Mirrors `anchor_hub::hugging_face::HfVersion`. */
export interface HfVersion {
  /** What Ollama pulls, and the name it installs under. */
  id: string;
  file: string;
  quant: string | null;
  size_bytes: number;
  digest: string;
  /** The model Hugging Face describes, so one header covers it. */
  described: boolean;
}

/** One stored chat turn. Mirrors `anchor_hub::StoredMessage`. */
export interface ChatMessage {
  id: string;
  role: ChatRole;
  content: string;
  /** A thinking model's reasoning for an assistant turn; null otherwise. */
  thinking: string | null;
  /** Raw JSON of `GenerationStats` for an assistant turn; null for user turns. */
  stats_json: string | null;
  created_ms: number;
}

/**
 * One streamed event from the `run_chat` command, mirrored from the Tauri
 * `ChatEvent` (serde-tagged on `kind`).
 */
export type ChatEvent =
  /** The model is being loaded into memory; the wait before the first token is
   *  a disk load, not generation. Only sent for a cold model. */
  | { kind: "loading"; model: string }
  /** One streamed response delta. */
  | { kind: "token"; text: string }
  /** One streamed reasoning delta (thinking-capable models only). */
  | { kind: "thinking"; text: string }
  /** The assistant turn finished; `response` is the full, authoritative text
   *  (a thinking model may stream nothing and only produce it here), `thinking`
   *  its reasoning (empty if none). */
  | { kind: "result"; response: string; thinking: string; stats: GenerationStats }
  /** The turn failed (the user message stays persisted for a retry). */
  | { kind: "failed"; message: string };

// ---------------------------------------------------------------------------
// Hardware-truth engine — fit, quant, and throughput. Consumed by the fit
// breakdown panel, the model table, and Compare. All numbers are ESTIMATES
// unless a run has been measured; the UI must label which is shown.
// ---------------------------------------------------------------------------

/** The quantisations the fit engine reasons about, smallest → largest. */
export type QuantId = "Q3_K_S" | "Q4_K_M" | "Q5_K_M" | "Q8_0";

/** Static facts about one quantisation, used to size weights and inform the UI. */
export interface QuantMeta {
  id: QuantId;
  /** Bits per weight, e.g. Q4_K_M ≈ 4.8. Drives the weights-size estimate. */
  bpw: number;
  /** Short quality tier: "smallest" | "balanced" | "high" | "max". */
  qualityLabel: string;
  /** One-line size/quality tradeoff, shown in the UI. */
  qualityNote: string;
}

/** The memory math behind a fit verdict, surfaced in the "why Tight?" panel. */
export interface FitBreakdown {
  /** Model weights at the chosen quant. */
  weightsGB: number;
  /** KV cache at the chosen context length. */
  kvCacheGB: number;
  /**
   * Attention scores and mask the inference graph holds for a batch. Scales
   * with context like the KV cache, and on small models exceeds it.
   */
  computeBufferGB: number;
  /** Memory left for macOS and other apps. */
  osReserveGB: number;
  /** weights + kv + compute + reserve — the baseline the machine must clear. */
  totalNeededGB: number;
  /** The host's unified/total memory. */
  availableGB: number;
}

/** A full fit verdict for a (model, quant, context, hardware) tuple. */
export interface FitResult {
  tier: FitTier;
  fits: boolean;
  /** availableGB − totalNeededGB. Negative ⇒ won't fit. */
  headroomGB: number;
  breakdown: FitBreakdown;
  /** Whether the memory terms came from real metadata or a size bucket. */
  kvSource: KvSource;
}

/** Mirrors `lib/kv.ts` — how a memory figure was derived. */
export type KvSource = "metadata" | "estimated";

// ---------------------------------------------------------------------------
// Community benchmarks. Mirrors `anchor_core::{BenchRun, HwIdentity, ...}` and
// `anchor_hub::bench`. Results are matched to the viewer's machine, so every
// row carries the hardware identity it was measured on.
// ---------------------------------------------------------------------------

/** The hardware facts a benchmark result is matched on. */
export interface HwIdentity {
  /** Exact-match key, e.g. "apple-m4-10c-10g-16gb". */
  hw_key: string;
  /** Chip-family key, e.g. "apple-m4". The loosest matching tier. */
  chip_key: string;
  chip: string;
  cpu_cores: number | null;
  gpu_cores: number | null;
  memory_gb: number | null;
  os_version: string | null;
}

/** How closely a result's machine matches the viewer's, most specific first. */
export type MatchQuality = "exact" | "same_chip_memory" | "same_family";

/** Where a benchmark row came from. */
export type BenchSource = "local" | "community";

/** Mirrors `anchor_core::EnvTelemetry` — a live snapshot taken around a run. */
export interface EnvTelemetry {
  /** `pmset -g therm`'s CPU_Speed_Limit, percent. 100 = unthrottled.
   *  Intel-era only — always null on Apple Silicon. */
  thermal_pressure_pct: number | null;
  /** macOS thermal pressure: 0 nominal, 10 moderate, 20 heavy, 30 trapping,
   *  40 sleeping. The signal Apple Silicon actually publishes. */
  thermal_level: number | null;
  on_ac_power: boolean | null;
  uptime_secs: number | null;
  free_memory_bytes: number | null;
  /** Models resident other than the one under test. */
  resident_model_count: number | null;
}

/** One content-addressed blob under Ollama's `blobs/` dir. Mirrors `anchor_core::StorageBlob`. */
export interface StorageBlob {
  digest: string;
  size_bytes: number;
}

/**
 * Result of scanning Ollama's on-disk model store. Mirrors `anchor_core::StorageScan`.
 * `scan_storage` returns `null` when the store doesn't exist yet.
 */
export interface StorageScan {
  root: string;
  blobs_bytes: number;
  manifests_bytes: number;
  dedup_savings_bytes: number;
  orphaned_blobs: StorageBlob[];
  orphaned_bytes: number;
  /** Manifests that couldn't be read or parsed. Non-zero forces `orphaned_blobs`
   *  empty — an incomplete reference graph can't tell a dead blob from a live
   *  one, so cleanup is withheld rather than risking real model data. */
  unreadable_manifests: number;
}

/** One benchmark result: a model, a configuration, a machine, and what it did. */
export interface BenchRun {
  id: string;
  hw: HwIdentity;
  model_name: string;
  /** Content digest — the real model identity, since a tag can be re-pointed. */
  model_digest: string;
  quant: string | null;
  num_ctx: number;
  kv_cache_type: string;
  flash_attn: boolean | null;
  ollama_version: string | null;
  suite_id: string;
  suite_version: number;
  /** Prompt-processing throughput, median over `repeats`. */
  prefill_tps_median: number | null;
  /** Generation throughput, median over `repeats`. */
  decode_tps_median: number | null;
  load_ms: number | null;
  resident_bytes: number | null;
  /** Decode median and Ollama version from before a re-run under a different Ollama version. */
  prev_decode_tps_median?: number | null;
  prev_ollama_version?: string | null;
  repeats: number;
  install_id: string;
  rating: number | null;
  review: string | null;
  visible: boolean;
  /** Unix epoch milliseconds. */
  created_at: number;
  updated_at: number;
  source: BenchSource;
  synced_at: number | null;
  /** Set by a match query; absent on a row read back directly. */
  match_quality?: MatchQuality;
  /** Catalog id of the scenario this row measures, e.g. "rag". `null` only on rows from a retired suite. */
  prompt_id: string | null;
  /** Version of the prompt text, independent of `suite_version`. `null` on those same retired rows. */
  prompt_version: number | null;
  /** Observed time to first output, median over repeats, in milliseconds. */
  ttft_ms_median: number | null;
  env_start: EnvTelemetry | null;
  env_end: EnvTelemetry | null;
  /** "nominal" | "pressure" | "unknown", observed at scenario boundaries. */
  thermal_label: string | null;
  /** Free-text anomaly notes, auto-populated where derivable, user-editable. */
  notes: string | null;
}

/** Repeats tradeoff: `fast` runs the long-generation scenarios once, `thorough` runs everything three times. */
export type BenchRepeatsMode = "thorough" | "fast";
export type BenchRuntime = "ollama" | "mlx";
export interface MlxModel {name: string; path: string;}
export interface MlxCatalogModel {
  id: string;
  name: string;
  revision: string;
  ollama_id?: string | null;
  files: {name: string; bytes: number; sha256: string | null; git_sha1: string | null}[];
  path: string | null;
}
export interface MlxDownloadProgress {status: string; completed: number; total: number;}

/** Streamed progress from a running benchmark (`anchor_hub::BenchProgress`). */
export type BenchProgress =
  | { kind: "status"; message: string }
  | { kind: "run"; index: number; total: number; decode_tps: number }
  | { kind: "scenario_started"; scenario_id: string; num_ctx: number; index: number; total: number }
  | { kind: "scenario_done"; run: BenchRun; index: number; total: number }
  | { kind: "done"; runs: BenchRun[] }
  | { kind: "failed"; message: string }
  /** Recent received output chunks per second, throttled (~90ms). */
  | { kind: "sample"; chunks_per_sec: number };

/** Fit tier, re-exported shape kept in sync with `lib/fit.ts`. */
export type FitTier = "ok" | "tight" | "partly_cpu" | "wont_fit" | "unknown";

/** A throughput figure and whether it was measured on this machine or estimated. */
export interface TokPerSec {
  value: number;
  source: "measured" | "estimated";
}

/** One measured comparison run, persisted locally so estimates can be replaced. */
export interface MeasuredRun {
  modelId: string;
  /** Host chip name, e.g. "Apple M4". Null when unknown. */
  chip: string | null;
  quant: QuantId | string;
  tokPerSec: number;
  prompt: string;
  /** Unix epoch milliseconds. */
  ts: number;
}

/** Execution evidence summaries, including attempts that produced no result. */
export interface BenchSessionSummary {
  protocol?: string;
  id: string;
  model_name: string;
  model_key?: string;
  hw_key: string;
  created_at: number;
  outcome: "running" | "completed" | "failed" | "cancelled" | "timed_out" | "invalid";
  error: string | null;
  planned_attempts: number;
  recorded_attempts: number;
  formula_version: number;
}

export interface MlxSuiteSummary {
  session_id: string;
  model_name: string;
  runtime_version: string | null;
  outcome: BenchSessionSummary["outcome"];
  error: string | null;
  report: {
    protocol_version: number;
    boundary_checks: {name: string; passed: boolean}[];
    boundaries_validated: boolean;
    identity_unchanged: boolean | null;
    load_peak_bytes: number | null;
    memory: {plan_index: number; baseline_active_bytes: number | null; baseline_cache_bytes: number | null; peak_bytes: number | null}[];
    rate_status: string;
    comparison_eligible: boolean;
    quality: string;
  };
}

/** One tool call. Mirrors `ToolCall` in `anchor-hub`'s `tool_check.rs`, like the types below. */
export interface ToolCheckCall {
  name: string;
  arguments: Record<string, unknown> | null;
}

export interface ToolCheckAnswer {
  id: string;
  kind: "one" | "choose" | "none";
  outcome: "right" | "wrong_type" | "wrong";
  prompt: string;
  tools: string[];
  reason: string | null;
  /** Null when no tool fits the request. */
  expected: ToolCheckCall | null;
  calls: ToolCheckCall[];
  text: string;
}

export interface ToolCheck {
  model: string;
  digest: string;
  question_set: string;
  ollama_version: string | null;
  finished_ms: number;
  answers: ToolCheckAnswer[];
}

/** One question of the early-rules check. Mirrors `rule_check.rs`. */
export interface RuleAnswer {
  rule: string;
  question: string;
  /** Rough tokens of other talk before the question. */
  length: number;
  right: boolean;
  text: string;
}

export interface RuleCheck {
  model: string;
  digest: string;
  rule_set: string;
  ollama_version: string | null;
  finished_ms: number;
  answers: RuleAnswer[];
}

/** Saved results for one installed build. */
export interface SavedChecks {
  tool_check: ToolCheck | null;
  prompt_wait: PromptWait | null;
  /** No result for this build, but one for an earlier build of the same name. */
  tool_check_outdated: boolean;
  rule_check: RuleCheck | null;
  rule_check_outdated: boolean;
  prompt_wait_outdated: boolean;
}

export interface ToolCheckProgress {
  done: number;
  total: number;
}

/** Result of asking for a larger-context copy of a model. */
export interface ContextCopy {
  /** False when the name was already taken, so nothing was changed. */
  created: boolean;
  num_ctx: number | null;
}

/** The waits at one context size. Mirrors `PromptWaitSize` in `anchor-hub`'s `prompt_wait.rs`. */
export interface PromptWaitSize {
  num_ctx: number;
  prompt_tokens: number;
  first_ms: number;
  next_ms: number;
  /** Null when this Ollama version doesn't report it. */
  next_reused_tokens: number | null;
  /** Missing on older results and after an answer under 64 tokens. */
  decode_tps?: number | null;
}

/** Mirrors `PromptWait` in the same file. */
export interface PromptWait {
  model: string;
  digest: string;
  ollama_version: string | null;
  finished_ms: number;
  sizes: PromptWaitSize[];
  /** Why each size without a result has none. */
  failed: string[];
}
