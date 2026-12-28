<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/anchor_dark_word.png">
    <img src="docs/anchor_light_word.png" alt="Anchor" width="260">
  </picture>
</p>

<h3 align="center">Find, fit, and benchmark local models with ease</h3>

<p align="center">
  <img alt="License MIT" src="https://img.shields.io/badge/License-MIT-e0b341?style=flat-square&labelColor=4a4a4a">
  <img alt="macOS Apple Silicon" src="https://img.shields.io/badge/macOS-Apple%20Silicon-6f7f8f?style=flat-square&labelColor=4a4a4a">
  <img alt="Rust 2021" src="https://img.shields.io/badge/rust-2021-c8703c?style=flat-square&labelColor=4a4a4a">
  <img alt="Tauri 2" src="https://img.shields.io/badge/tauri-2-3aa9a4?style=flat-square&labelColor=4a4a4a">
  <img alt="React 19" src="https://img.shields.io/badge/react-19-5fb8d8?style=flat-square&labelColor=4a4a4a">
  <img alt="Ollama and MLX" src="https://img.shields.io/badge/runtimes-ollama%20%7C%20mlx-8b7fd4?style=flat-square&labelColor=4a4a4a">
</p>

## About

Running a model locally usually goes: pick one, download several gigabytes, find out it doesn't fit, and never learn how fast it would have been. Anchor answers those questions **before** you pay for them, then measures the real numbers on your own Mac.

It is a native macOS app (and a terminal CLI over the same database) for Apple Silicon. It sits on top of [Ollama](https://ollama.com), plus an optional isolated [MLX-LM](https://github.com/ml-explore/mlx-lm) worker, and follows one story:

1. **Find** a model, from a curated catalog, the whole Ollama library or Hugging Face.
2. **Fit** — see whether it will run on this machine, at the context length you want, before downloading.
3. **Benchmark** — measure decode speed and time to first token on your hardware, on Ollama or MLX.
4. **Try and compare** — chat with it, or run one prompt through two or three models side by side.
5. **Manage** — see what your models cost on disk and clean up.

Anchor also owns the Ollama server lifecycle (it starts `ollama serve` on launch and stops it on quit), so you never need the menubar app or a terminal. It is built for developers, students, researchers and anyone who wants capable AI running locally. No API keys, and no automatic telemetry.

**Here for the numbers?** Read how Anchor [measures performance](docs/benchmark-methodology.md) and [predicts memory fit](docs/fit-methodology.md) (in 33 checks on one Mac, KV-cache estimates were off by 1.9% on average and never too low; the checks cover the KV cache, not the whole total).

## Install

**Requirements:** macOS 15 Sequoia or later on Apple Silicon, and [Ollama](https://ollama.com/download) 0.32 or later. Anchor starts and stops the server for you but does not bundle the inference engine.

### Desktop app

Download the latest `.dmg` from [Releases](https://github.com/amapara27/anchor/releases/latest) and drag Anchor to Applications. It is signed and notarized, opens without a Gatekeeper prompt, and updates itself from then on. Anchor profiles your hardware on first launch.

### CLI

The CLI is published on PyPI as `anchr`; the executable is `anchor`.

```bash
uv tool install anchr      # needs uv: https://docs.astral.sh/uv/
anchor                     # open the terminal workspace
uv tool upgrade anchr      # update later
```

See [The CLI](#the-cli) below, or build from source (see [Build from source](#build-from-source)).

## Features

### Find and fit

Open **Explore** to browse a curated catalog (filter by name, publisher or use case, sorted by what fits this Mac), the full ollama.com library, or models on Hugging Face. Every model shows one verdict — fits, tight, or won't fit — computed from your chip and memory by a single estimator, so the catalog, search, compare picker and chat picker can never disagree.

- **Guided first run and picks.** From no Ollama to a first answer in three steps. Say whether you want a model for chat, code or documents, and get up to three that fit this Mac, each with its trade-off and a reason.
- **One context for every verdict.** Pick 2K to 128K in the header and every column, filter and inspector re-judges at that context (capped at the model's own limit).
- **Full breakdown.** Weights, KV cache, compute buffer and OS reserve before you spend disk or memory finding out the hard way. The KV term is checked against Ollama's own allocations; see [fit methodology](docs/fit-methodology.md).
- **Per-quant table.** Every published quantization of a model size with its download, estimated RAM and headroom, so you can pick the variant that fits.
- **Predicted vs observed.** After a decode speed check, the inspector shows the estimate next to what Ollama actually allocated.
- **Models from Hugging Face.** Browse popular GGUF models, search all of Hugging Face or paste a link, then pick a version by size and fit and download it through Ollama.
- **Larger-context copy.** One click makes a copy of an installed Ollama model that loads with the context you picked, for apps that don't set one. When a prompt was cut, it is offered at the largest size that fits on the GPU. It shares the original's weights, so it takes almost no extra disk space.
- **Cut prompts.** Shows how much context each loaded model really has, and says when Ollama cut a prompt that didn't fit, which it otherwise does without an error.
- **Tool-call check.** Asks an installed Ollama model 50 fixed questions and counts the calls that were right, right but the wrong type, or wrong. Every miss shows what was expected and what the model sent. The questions come from the public [BFCL](https://github.com/ShishirPatil/gorilla) set.
- **Long prompts.** Measures how long an installed Ollama model takes to start answering when a 4K, 16K or 32K context is mostly full, first with new text and then as the chat continues. It also records how fast the model writes at that depth. Sizes that would not fit in memory are left out.
- **Context that fits.** Each model shows the largest context that still runs fully on the GPU, from the same memory estimate.
- **Early rules.** Checks whether an installed Ollama model still follows rules given at the start of a chat after about 1K, 6K and 13K tokens of other talk.
- **Model table.** Shows each installed model's saved tool-call result and 16K wait next to its size, fit and speed, sorts by either, and says when a result is out of date.
- **New models.** Says when a model new to Ollama's library fits this Mac. It looks once a day, and you can turn it off in Settings.
- **Use from other apps.** Copyable `ollama run`, OpenAI-compatible base URL and a `curl` snippet for any installed model.

How the checks and copies work, and their limits: [Checking and comparing models](docs/model-tools.md).

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/model-checks-light.png">
  <img src="docs/screenshots/model-checks-dark.png" alt="Installed models with their fit, measured speed, tool calls and 16K wait, and one model's checks open">
</picture>
<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/hugging-face-light.png">
  <img src="docs/screenshots/hugging-face-dark.png" alt="Popular Hugging Face models that fit this Mac">
</picture>

### Benchmark

Run nine text workloads (classification, summarization, explanation, creative writing, document Q&A, detailed replies, reasoning and code generation) on **Ollama** or the optional **MLX** runtime. Pick a model, then **Run suite**. Fast and Thorough control the repeat budget.

The headline numbers are **decode speed after the first token** and **first token**, the wait from request dispatch to first output (TTFT). A live waveform shows chunks/s during the run. In **Explore**, sort your models by the **decode speed** column to see which run fastest.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/bench-ollama-light.png">
  <img src="docs/screenshots/bench-ollama-dark.png" alt="Benchmark suite results on Ollama">
</picture>

- **Evidence, not just numbers.** Every session keeps its configuration, answers, counters, timings, warmups and failed or cancelled attempts. Missing measurements stay unavailable instead of showing as zero.
- **MLX in the same flow.** On Apple Silicon with [uv](https://docs.astral.sh/uv/), choose **MLX → model → Download model → Run suite**. Anchor verifies pinned checksums and builds the locked worker environment. 64 paired catalog entries span Ollama and MLX, including Qwen 3–3.8, Gemma 3/4 and Ministral 3.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/bench-mlx-light.png">
  <img src="docs/screenshots/bench-mlx-dark.png" alt="Benchmark suite results on MLX">
</picture>

Rankings describe reported rates for the selected workload and runtime; quality equivalence and cross-runtime winner claims are not checked. The [methodology](docs/benchmark-methodology.md) has the workload table, timing formulas, live validation results and reproduction steps.

### Try and compare

**Try** is a streaming chat with any installed model, with reasoning output shown separately. Stop mid-stream and keep the partial answer, or regenerate the last turn. Before loading a model that isn't resident, Anchor checks whether the swap would blow your memory budget and asks first. Chats persist in SQLite and carry their inference preset (system prompt, temperature, top-p, context).

**Compare** runs one prompt through two or three models and shows the answers side by side with each model's measured speed. All run with the same fixed settings and randomness off. Say which answer is better and the comparison is kept, so you can read it again later.

- **Prompt sets.** Run up to 20 of your own prompts on two installed models and pick the better answers with the names hidden. Anchor then shows how often each model won, and names the one you preferred only when the difference is clear.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/try-chat-light.png">
  <img src="docs/screenshots/try-chat-dark.png" alt="Try: a streaming chat">
</picture>
<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/compare-models-light.png">
  <img src="docs/screenshots/compare-models-dark.png" alt="Side-by-side model comparison">
</picture>

### Storage

A real scan of Ollama's on-disk store: total size, savings from shared files, which models are largest or unused, and blobs no installed model references. The scan is read-only because an active download may still need an unreferenced blob; remove installed models through Ollama.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/storage-overview-light.png">
  <img src="docs/screenshots/storage-overview-dark.png" alt="Storage overview">
</picture>

### Settings

Inference presets, a hardware panel (the chip and memory every verdict is based on, with a manual re-profile), and a dark (graphite/violet) or light (cream/gold) theme that follows the system until you pick one. The Mac shortcuts are listed there: ⌘1 to ⌘6 open the pages, ⌘F searches, ⌘N starts a chat, and ⌘+ and ⌘− change the text size.

## The CLI

The `anchor` CLI is the same product in a terminal: it shares benchmark history, chats and presets with the desktop app. Run `anchor` for a keyboard workspace, type `/` to search commands, and use `Tab` and `Esc` to move around. Everything is also scriptable with plain commands and `--json`.

<img src="docs/screenshots/cli-bench.png" alt="anchor /bench running the nine-workload suite">

<img src="docs/screenshots/cli-results.png" alt="anchor /results listing saved benchmark runs">

```bash
anchor models browse --filter qwen          # everything on ollama.com
anchor fit deepseek-v2 --ctx 32768          # weights + KV cache + verdict
anchor bench run llama3.2:1b --repeats fast
anchor bench top --scenario balanced        # rank every model on one workload
anchor models compare llama3.2:1b qwen3.5:9b "why is the sky blue?"
```

Slash commands inside the workspace: `/model`, `/runtime`, `/library`, `/fit`, `/bench`, `/leaderboard`, `/results`, `/chat`, `/compare`, `/help`. The [CLI guide](docs/cli-guide.md) covers interactive controls, every command and scripting details.

## Build from source

Prerequisites: macOS 15+ on Apple Silicon, [Ollama](https://ollama.com/download), Rust (stable, via [rustup](https://rustup.rs)), Node 20+ with pnpm 10+, and Xcode Command Line Tools (`xcode-select --install`).

```bash
git clone https://github.com/amapara27/anchor.git
cd anchor
pnpm install
pnpm dev                                   # app in dev mode
cargo install --path crates/anchor-cli     # the CLI, from source
```

`pnpm build` produces an unsigned local bundle. Signed, notarized releases are cut with `pnpm release:mac`, which needs a Developer ID certificate and an App Store Connect API key.

## Architecture

A pnpm + Cargo monorepo. Domain logic lives in the crates; both front-ends (the Tauri layer and the CLI) are thin wrappers over them, which keeps everything testable without a webview.

```mermaid
flowchart TB
  subgraph fe["Front-ends"]
    UI["Desktop app<br/>React UI + Tauri IPC"]
    CLI["anchor CLI<br/>workspace + commands"]
  end
  subgraph crates["Rust crates: all domain logic"]
    HUB["anchor-hub<br/>registry · benchmarks · chat · storage"]
    CORE["anchor-core<br/>catalog · memory-fit engine"]
    SYS["anchor-system<br/>hardware profile"]
    DB[("SQLite<br/>registry.db")]
  end
  subgraph ext["Runtimes and network"]
    OL["Ollama server<br/>started and stopped by Anchor"]
    MLX["MLX-LM worker<br/>optional, uv-managed"]
    NET["ollama.com · Hugging Face<br/>library, GGUF headers, downloads"]
  end
  UI --> HUB
  CLI --> HUB
  HUB --> CORE
  HUB --> SYS
  HUB --> DB
  HUB --> OL
  HUB --> MLX
  HUB --> NET
```

```
anchor/
├── apps/desktop/
│   ├── src/                # React + Tailwind v4 frontend (TypeScript)
│   └── src-tauri/          # Tauri 2 shell: thin command wrappers only
├── crates/
│   ├── anchor-cli/         # `anchor` terminal front-end over the same crates + database
│   ├── anchor-core/        # domain types, curated catalog, memory-fit engine; UI- and Tauri-free
│   ├── anchor-hub/         # model registry, SQLite, Ollama REST, benchmarks, server lifecycle
│   └── anchor-system/      # macOS hardware profiling via system_profiler
└── workers/mlx/            # optional isolated MLX-LM worker (uv-managed)
```

| Layer | Technology |
| --- | --- |
| Frontend | React 19, Tailwind v4, Vite |
| App framework | Tauri 2 |
| Backend | Rust, Tokio, `reqwest` |
| Inference | Ollama REST API; optional MLX-LM worker |
| Storage | SQLite via `rusqlite`, versioned migrations |
| Hardware | `system_profiler` subprocess |

**Privacy.** All state (registry, chats, benchmark runs) lives in the app's data directory (`~/Library/Application Support/com.anchor.desktop/registry.db`). Inference and stored chats stay local when Ollama uses its default local host; a remote `OLLAMA_HOST` receives your prompts. Downloads, library and metadata requests, update checks and explicit sharing use the network. While you have models installed, opening Explore also reads Ollama's public library page about once a day to look for new models. You can turn that off in Settings. Hugging Face is contacted only when you open its page in Find, search there or open a model, without an account or token. A search sends the words you typed. There is no automatic telemetry.

## Development

```bash
pnpm dev                                     # run the app (Vite on :1420)
pnpm --filter @anchor/desktop build          # typecheck + frontend build (fast, no Rust)
cargo run -p anchor-cli -- models ls         # run the CLI from the workspace
pnpm test:e2e                                # full acceptance, incl. real Ollama + MLX
pnpm test:e2e --surface cli                  # CLI-only acceptance
pnpm test:e2e --profile fixtures             # model-free local workflows + native app
pnpm test:e2e --profile ci                   # what CI runs
pnpm test:e2e --only native                  # one stage, for reproduction
```

One E2E runner replaces unit tests and is what CI uses. The [development guide](docs/development.md) documents every stage, failure artifacts, targeted reruns, the opt-in live MLX checks and manual limits. Full local acceptance needs Apple Silicon, Rust, pnpm, uv, Ollama, network access and Playwright Chromium; your installed models and normal app database are untouched.

Conventions worth knowing before contributing:

- Domain logic goes in `crates/*`, never in `src-tauri` or `anchor-cli`. Both front-ends delegate.
- The memory-fit math exists twice on purpose: `anchor_core::fit` (Rust) and `apps/desktop/src/lib/kv.ts` + `fit.ts` (TS, so the context slider recomputes without IPC). Both run against shared fixtures; change both, or neither.
- Frontend types in `apps/desktop/src/types.ts` mirror the Rust serde types; keep them in sync.
- Tailwind v4 via the Vite plugin: no `tailwind.config.js` or `postcss.config.js`.
- SQLite migrations are append-only: never edit a shipped `V*` constant, add the next one.
- The desktop app and CLI release separately: `v*` tags for the app, `cli-v*` for the CLI ([releasing](docs/development.md#releasing-the-desktop-app)).

## Documentation

| Doc | What's in it |
| --- | --- |
| [Benchmark methodology](docs/benchmark-methodology.md) | Workloads, timing formulas, validation and what has been checked live |
| [Fit methodology](docs/fit-methodology.md) | How the memory verdict is computed and how accurate it is |
| [Checking and comparing models](docs/model-tools.md) | Hugging Face models, Compare, prompt sets, tool-call check, long prompts, early rules, larger-context copies and the prompt cache limit |
| [CLI guide](docs/cli-guide.md) | Workspace controls, every command and scripting |
| [Development](docs/development.md) | The E2E test runner, releasing the app and publishing the CLI |

## Roadmap

Items, not promises with dates:

- **More inference engines**, starting with direct llama.cpp.
- **Compact density controls** in chat.

## License

MIT
