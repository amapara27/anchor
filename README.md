<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/amapara27/anchor/main/docs/anchor_dark_word.png">
    <img src="https://raw.githubusercontent.com/amapara27/anchor/main/docs/anchor_light_word.png" alt="Anchor" width="260">
  </picture>
</p>

<h3 align="center">Find, fit, and benchmark local models with ease</h3>

<p align="center">
  <img alt="macOS 15+ on Apple Silicon" src="https://img.shields.io/badge/macOS%2015%2B-Apple%20Silicon-6f7f8f?style=flat-square&labelColor=4a4a4a">
  <img alt="Ollama and MLX" src="https://img.shields.io/badge/runtimes-ollama%20%7C%20mlx-8b7fd4?style=flat-square&labelColor=4a4a4a">
  <img alt="License MIT" src="https://img.shields.io/badge/License-MIT-e0b341?style=flat-square&labelColor=4a4a4a">
</p>

Anchor is a Mac app for choosing and running local AI models. It tells you whether a model fits your Mac before you download it, then measures how fast it runs and how well it handles tool calls and long prompts once it's installed.

It runs models through [Ollama](https://ollama.com), and can also benchmark them on [MLX](https://github.com/ml-explore/mlx-lm). There is a terminal version too, `anchor`, which shares the app's chats and benchmark history.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/amapara27/anchor/main/docs/screenshots/model-checks-light.png">
  <img src="https://raw.githubusercontent.com/amapara27/anchor/main/docs/screenshots/model-checks-dark.png" alt="Installed models with their fit, measured speed, tool-call score and 16K wait, and one model's checks open beside them">
</picture>

## What it does

- **Checks the fit before you download.** Pick a context length from 2K to 128K and every model is judged at that size, with the memory split into weights, KV cache (the model's working memory for your text), compute buffer and what macOS needs. The KV cache estimate was compared with Ollama's real allocations in 33 checks on one Mac: it was off by 1.9% on average and never too low. Those checks don't cover the whole total. [How fit works](https://github.com/amapara27/anchor/blob/main/docs/fit-methodology.md)
- **Measures speed on your own Mac.** Nine text workloads record decode speed and time to first token on Ollama or MLX, and every run keeps its raw evidence. The two runtimes are timed differently, so their results stay separate. [How speed is measured](https://github.com/amapara27/anchor/blob/main/docs/benchmark-methodology.md)
- **Tests the models you have installed.** Anchor asks 50 fixed tool-call questions, times the wait for an answer to a long prompt, and checks whether the model still follows rules given at the start of a long chat. [What each check covers](https://github.com/amapara27/anchor/blob/main/docs/model-tools.md)
- **Notices cut prompts.** When a prompt is longer than the loaded context, Ollama shortens it without an error. Anchor tells you when it finds a cut in Ollama's log, and can make a copy of the model with a larger context.
- **Browses Hugging Face.** Search GGUF models or paste a link, see which versions fit your Mac, and download one through Ollama.
- **Compares two models with the names hidden.** Write up to 20 of your own prompts, pick the better answer to each, and then see which model you preferred. If the difference could easily be chance, Anchor says so.

## Get started

You need a Mac with Apple Silicon, macOS 15 or later, and [Ollama](https://ollama.com/download) 0.32 or later. Anchor starts the Ollama server when it isn't already running, and stops the one it started when you quit.

1. Download the `.dmg` from the [latest release](https://github.com/amapara27/anchor/releases/latest) and drag Anchor to Applications. The app is signed and notarized, and offers updates when they come out.
2. Open Anchor. If you have no models yet, say whether you want one for chat, code or documents. You get up to three that fit your Mac, each with a reason.
3. Download one and ask it something in **Try**.
4. In **Explore**, select the model and press **Check** beside decode speed, tool calls, long prompts or early rules.
5. Open **Compare** to put it next to a second model, or **Benchmark** to run all nine workloads.

To benchmark on MLX, install [uv](https://docs.astral.sh/uv/), choose **MLX** in **Benchmark**, and download a model there.

### In the terminal

The command is `anchor`, and the package is called `anchr`. Installing it needs [uv](https://docs.astral.sh/uv/).

```sh
uv tool install anchr
anchor                                      # open the keyboard workspace
anchor fit qwen3.5:9b --ctx 32768           # will it fit at 32K?
anchor bench run llama3.2:1b --repeats fast
```

The [CLI guide](https://github.com/amapara27/anchor/blob/main/docs/cli-guide.md) lists every command.

## Privacy

Chats, benchmark runs and settings are stored on your Mac. Prompts go to Ollama on your Mac unless you point `OLLAMA_HOST` at another machine. There is no account, API key or automatic telemetry.

Anchor uses the network for downloads, model details, update checks and anything you choose to share. While you have models installed, it also reads Ollama's public library page about once a day to look for new ones, which you can turn off in Settings. [Everything that uses the network](https://github.com/amapara27/anchor/blob/main/docs/model-tools.md#privacy-and-network-use)

## Documentation

- [Fit methodology](https://github.com/amapara27/anchor/blob/main/docs/fit-methodology.md): how the memory estimate works and how accurate it is
- [Benchmark methodology](https://github.com/amapara27/anchor/blob/main/docs/benchmark-methodology.md): workloads, formulas and what has been checked live
- [Checking and comparing models](https://github.com/amapara27/anchor/blob/main/docs/model-tools.md): each check, its limits, and the rest of the app
- [CLI guide](https://github.com/amapara27/anchor/blob/main/docs/cli-guide.md): the terminal workspace, commands and scripting
- [Development](https://github.com/amapara27/anchor/blob/main/docs/development.md): [building from source](https://github.com/amapara27/anchor/blob/main/docs/development.md#build-from-source), code layout, tests and releases

## License

[MIT](https://github.com/amapara27/anchor/blob/main/LICENSE)
