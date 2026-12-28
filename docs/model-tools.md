# Checking and comparing models

**Updated December 28, 2026**

Memory fit and speed don't tell you everything about a local model. This page covers the parts of Anchor that answer the other questions: which model to start with, which answer you prefer, whether tool calls work, how long a long prompt takes, how to give other apps a larger context, and how to add a model that isn't in Ollama's library. For each one it says what you get, how it works and where it can mislead you. The end of the page covers the [rest of the app](#other-parts-of-the-app) and [what uses the network](#privacy-and-network-use).

| Feature | Question it answers | Where it is |
|---|---|---|
| [Context that fits](#context-that-fits) | How large a context can this model use on my Mac? | **Explore**, a model |
| [Speed and load time](#speed-and-load-time) | How long does it take to load, and did an update change its speed? | **Explore**, a measured model, and **Benchmark** |
| [First run and picks](#first-run-and-picks) | Which model should I start with? | **Explore**, **Installed** and **Find** |
| [Compare](#compare) | Which model's answer to this prompt do I prefer? | **Compare** |
| [Prompt sets](#prompt-sets) | Which of two models do I prefer when I can't see the names? | **Compare**, **Prompt set** |
| [Model table](#model-table) | Which of my installed models calls tools well and answers long prompts soonest? | **Explore**, **Installed** |
| [Tool-call check](#tool-call-check) | Can a coding agent rely on this model's tool calls? | **Explore**, an installed model, **Tool calls** |
| [Long prompts](#long-prompts) | How long until it answers when the prompt is long? | **Explore**, an installed model, **Long prompts** |
| [Early rules](#early-rules) | Does this model still follow my instructions late in a long chat? | **Explore**, an installed model, **Early rules** |
| [New models](#new-models) | Is there a new model I can run? | **Explore**, **Installed** |
| [Cut prompts](#cut-prompts) | Did the model see my whole prompt? | The **loaded** button in the title bar, the loaded model in **Explore**, and **Try** |
| [Larger-context copy](#larger-context-copy) | How do I give another app a larger context? | **Explore**, an installed model, **Use from other apps** |
| [Models from Hugging Face](#models-from-hugging-face) | How do I add a model that isn't in Ollama's library? | **Explore**, **Find**, **Hugging Face** |
| [Prompt cache limit](#prompt-cache-limit) | Why does Ollama's memory keep growing? | Automatic |

Compare is also in the terminal (`anchor models compare`), for two models and without saving. Prompt sets, the checks, the cut-prompt notes and the copy button are in the desktop app only, and they work on Ollama models.

You can start several checks at once. They run one after another, keep going when you leave the page, and can be stopped from the bar at the bottom of the window. A message you send in **Try** meanwhile waits for the run to finish, and says which one. A stopped run isn't saved. Results stay on your Mac and belong to one exact model build. After a model is updated, Anchor says it has been updated since it was last checked. Nothing reruns by itself.

## Context that fits

The inspector says, under the fit verdict, how large a context the model can use and still run fully on the GPU, such as "Runs fully on the GPU up to 32K." In the **Installed** table and the suggested list, hold the pointer over the verdict to see the same line.

**How it works.** Anchor runs its [memory estimate](fit-methodology.md) at each context from 2K to 128K, never above the model's own limit. **Fits** and **Tight** both count.

**What to keep in mind.** It is an estimate, not a test load. "About 32K" means the model's details aren't known, so part of the estimate comes from its parameter count. Other apps and loaded models can leave less room.

## Speed and load time

The **Decode speed** line in the inspector, once opened, and the last result on **Benchmark** show how long the model took to load. After an Ollama update, the inspector also compares the new speed with the old one.

**How it works.** The load time is what the runtime reported for the warmup of that run. A speed difference under 15% reads "About the same as on Ollama X", because the same model normally varies by about 6% between runs and sometimes by much more.

**What to keep in mind.** A second load is often faster, because macOS may still hold the file in memory. A run saved without a load time shows none.

## First run and picks

With no Ollama or no installed model, **Installed** shows three steps: get Ollama, choose a model, and ask it something. The first finishes by itself once Ollama is running. The last opens **Try** with the model you downloaded. If you already have models, you don't see the steps.

The second step, and the top of **Find**, **Suggested**, ask what you want a model for: **Chat**, **Code** or **Documents**. You get up to three models that fit your Mac, each with its download size, its fit and one reason:

- **A good place to start:** the strongest pick that leaves at least a third of your memory free. If none does, the strongest that fits.
- **Faster:** the next one down the list, which has less work to do for each word.
- **Stronger, less memory to spare:** the strongest pick that fits, when it leaves less than a third of your memory free.

**How it works.** The picks are a short list per use in [`picks.ts`](../apps/desktop/src/lib/picks.ts), strongest first, chosen by hand from Anchor's catalog. Each reason has its source next to it: the publisher's model card, Ollama's library page or Anchor's own measurements. Anchor keeps the ones that fit at a context that suits the use: 8K for chat, and 32K for code and documents. Pressing **Try** on a pick opens it at that context.

If a download fails, Anchor says why where you started it, with **Try again** and **Dismiss**.

**What to keep in mind.**
- The order comes mostly from results the publishers report about their own models. Anchor hasn't rerun those tests.
- "Faster" compares how the models are built. Anchor hasn't measured them on your Mac. **Check** beside **Decode speed** does that after the download.
- The date under the picks says when they were last checked. Newer models may be out since then.
- **All suggested models** below the picks has the rest of the catalog. Embedding models are left out there and in the model pickers, because they can't chat. An embedding model from outside the catalog isn't recognized, so it still shows in the pickers. A recognized one has no speed and no checks, because it doesn't write text.

## Model page

Select a model in **Explore** to open its page. From 1200 points of width it sits beside the list. In a narrower window it takes the list's place, and **Installed** or **Find** at the top leads back to where you were.

It starts with the fit: whether the model fits at the chosen context, the largest context that fits on the GPU, and its share of memory. If the model is loaded, the context it really has is next.

**Checks on this Mac** has one line for each of decode speed, tool calls, long prompts and early rules. The line shows the result, how far a running check is, **Not checked**, or **Out of date** when the model was updated since. Select the line for the full result and what it means. **Check** or **Again** runs it.

Other quantizations, memory and model details, and commands for other apps are folded below.

## Model table

The **Installed** table shows the saved results of two checks next to size, fit and speed:

- **tools:** right answers out of all, such as `48/50`, from the [tool-call check](#tool-call-check).
- **wait @ 16K:** seconds to the first token for new text at a 16K context, from [Long prompts](#long-prompts). Hold the pointer over it to see the other sizes and the next-turn times.

Press either heading to sort by it, and press it again to go back. Models without a value go last.

**How it works.** The table only reads what you have already run. A dash means there is no value: the model hasn't been checked, it was updated since, or it has no 16K result. A value marked **stale** was measured on a different Ollama version than the one running now.

**What to keep in mind.** There is no overall score. The two columns answer different questions, and small differences in either mean little. They are hidden when the window is too narrow for them.

## Compare

Choose the models at the top of the page, then **One prompt** or [**Prompt set**](#prompt-sets). With one prompt, Compare asks two or three models, one after the other, and shows the answers side by side with each model's speed. **Add a model** adds the third.

Then you say which answer is better, or that they are **About the same**. Your choice saves the comparison under **Past comparisons**, where you can open it to read the answers again or delete it. A comparison you don't judge isn't saved.

**How it works.** Every model gets the same settings: temperature 0, seed 1, repeat penalty 1, and presence and frequency penalties 0. Without this, each model would use the defaults its publisher chose, and part of the difference would come from those. Thinking is turned off, so you compare answers and not reasoning text. A saved comparison holds the prompt, the answers, the speeds, the time, your choice and the exact build of each model. It stays on your Mac.

**What to keep in mind.**
- These settings are fair, but they may not be the ones a model does best with.
- One prompt is a small sample, so try several of your own before you choose.
- "This answer was cut off" means the answer stopped early, usually because you stopped it.
- There is no limit on answer length. A small model can start repeating itself and never finish, so press Stop if that happens.

## Prompt sets

It is easy to prefer an answer because of the name above it. A prompt set takes the names away. You write 1 to 20 of your own prompts, run them on two installed models, and pick the better answer to each one without knowing which model wrote it.

1. Choose two installed models at the top of the page and press **Prompt set**.
2. **New set**: give it a name and one box per prompt. To add several at once, paste them with a line of `---` between them. Use 6 or more prompts for a clear result.
3. **Run set** asks the first model every prompt and then the second, so each model loads once. It keeps going when you leave the page. A stopped run keeps nothing. When it finishes, the first prompt to judge opens. If you are on another page or typing, the bar at the bottom says the set is ready, with **Judge it**.
4. For each prompt, press **Answer 1 is better**, **Answer 2 is better** or **About the same**, or the keys 1, 2 and 0. **Back** returns to the previous prompt so you can change it. You can leave halfway and carry on later from **Past comparisons**.
5. After the last one you see the counts and which model wrote every answer. Your choices can't be changed after that.

**How it works.** The settings are the same as in [Compare](#compare), at the context picked at the top of the page, except that an answer stops at 4,096 tokens. Otherwise a model that repeats itself would hold up the whole set. The order of the two answers is drawn at random for each prompt, and no name or speed is shown until all are judged. The result says you preferred a model only if a split that uneven would be unlikely by chance: a two-sided sign test on the wins and losses, with ties left out, has to give p < 0.05. Otherwise it is **Too close to call**, or **Too few to call** when fewer than 6 prompts have a winner, because then no split is clear. With few prompts that takes a lopsided result:

| Prompts with a winner | Smallest clear result |
|---:|---:|
| 5 or fewer | None |
| 6 | 6 to 0 |
| 9 | 8 to 1 |
| 12 | 10 to 2 |
| 20 | 15 to 5 |

The sets, the answers and your choices stay on your Mac. Deleting a set leaves its past comparisons alone, because they keep their own copy of the prompts.

**What to keep in mind.**
- The result is your preference on your prompts, not a quality score. Other prompts can give another result.
- **Too close to call** and **Too few to call** don't mean the models are equally good. It means these prompts didn't show a clear difference.
- You may still recognize a model by the way it writes.
- An answer that reached 4,096 tokens is marked as cut off while you judge, because you would see it end early anyway.

## Tool-call check

Coding agents and assistants work by asking the model to call a tool, such as "read this file". A model can be fast and fluent and still get those calls wrong. **Check** beside **Tool calls** asks 50 fixed questions and counts what came back:

- **Right:** the correct tool with the correct values.
- **Wrong type:** the correct values in the wrong form, such as `"5"` for `5`. Some apps accept this and strict ones reject it.
- **Wrong:** a different tool, a wrong or missing value, more than one call, or no call when one was needed.

The questions come in three groups: 20 with one tool, 20 where the model has to choose between several, and 10 where no tool fits and the right move is not to call one. Every miss can be opened to see the request, the expected call and what the model sent.

**How it works.** The questions come from the public [Berkeley Function Calling Leaderboard](https://github.com/ShishirPatil/gorilla) (BFCL v4, Apache 2.0), picked by hand for having one clear answer. Each one goes to the model through Ollama's chat API with its tools attached, at a 4K context with randomness off. Anchor compares the call with a list of accepted answers. No other model judges the result, and no tool is actually run. The question file and the changes made to it are in [`crates/anchor-hub/assets/bfcl`](../crates/anchor-hub/assets/bfcl/README.md).

Measured on an M4 with 16 GB:

| Model | Right | Wrong type | Wrong | Time |
|---|---:|---:|---:|---:|
| Qwen 3.5 4B | 48 | 0 | 2 | 2 min 36 s |
| Llama 3.2 3B (Q4_K_M) | 15 | 19 | 16 | 56 s |

**What to keep in mind.**
- It is a small test. A difference of a few questions between two models means little.
- Every question needs at most one call. It doesn't cover several calls in a row or using what a tool returned.
- The questions are public, so a model may have seen them in training.
- A model that Ollama lists without tool support can't be checked, and Anchor says so.

## Long prompts

Before a model writes its first word, it has to read the whole prompt. A coding agent can send tens of thousands of tokens, so this wait can be much longer than the answer itself. **Check** beside **Long prompts** times it at a 4K, 16K and 32K context:

- **First token:** seconds until it starts when all of the text is new, as when an agent opens a project.
- **Next turn:** the same wait when the chat continues, so the model can reuse what it already read.
- **Decode speed:** tokens per second while it writes the next answer, at that depth of chat.

**How it works.** For each size, Anchor unloads the model, loads it again at that context, and then sends a prompt that fills about 80% of it. Loading isn't part of the time. The prompt opens with a random number so nothing can be reused from an earlier one. A second question in the same chat, answered in a few sentences, gives the next-turn time and the speed. The first token isn't counted in the speed, and an answer under 64 tokens gives none. The prompt length shown is the count Ollama reports, not an estimate.

A size gets no result if Ollama cut the prompt or reused text that should have been new, and Anchor shows the reason. Sizes above the model's own limit, or that don't fit in GPU memory, are left out.

Measured on an M4 with 16 GB, Ollama 0.40.15:

| Model | Context | Prompt tokens | First token | Next turn | Decode speed |
|---|---:|---:|---:|---:|---:|
| Qwen 3.5 4B | 4K | 3,384 | 7.4 s | 0.2 s | 26.7 |
| | 16K | 13,607 | 33.1 s | 0.3 s | 25.0 |
| | 32K | 27,230 | 77.6 s | 0.3 s | 19.3 |
| Llama 3.2 3B (Q4_K_M) | 4K | 3,343 | 7.3 s | 0.1 s | 34.0 |
| | 16K | 13,243 | 42.4 s | 0.2 s | 26.4 |
| | 32K | 26,389 | 104.3 s | 0.2 s | 16.2 |

Decode speed is in tokens per second. In a long chat the Llama model wrote at less than half its 4K speed.

**What to keep in mind.**
- Each size is measured once. Other apps using the GPU, or a hot Mac, make it slower.
- "Next turn" is the good case. If an app changes the start of its prompt, or you switch between long chats, the model may have to read everything again.
- A new Ollama version can change these times. Anchor tells you when the version is different from the one measured.

## Early rules

In a long chat, the instructions you gave at the start end up far back, and a model can lose track of them. **Check** beside **Early rules** gives the model 10 rules at the start of a chat, such as "always write dates as YYYY-MM-DD", then asks about each one after about 1K, 6K and 13K tokens of other talk. The line shows how many of the 10 it still followed at the longest length. Open it for all three, and every miss can be opened to see the rule, the question and what the model wrote.

**How it works.** The rules go into two chats of five. The other talk is fixed filler about everyday subjects, with replies written in advance, so every model reads the same chat. A rule applies only when asked for, so the filler never breaks one. Answers are checked by exact text rules, at a 16K context with randomness off. No other model judges them. A model whose own limit is below 16K has no **Early rules** line, and the button is off when a 16K context doesn't fit in GPU memory.

Measured on an M4 with 16 GB:

| Model | After 1K | After 6K | After 13K | Time |
|---|---:|---:|---:|---:|
| Qwen 3.5 4B | 10 of 10 | 10 of 10 | 10 of 10 | 2 min 14 s |
| Llama 3.2 3B (Q4_K_M) | 10 of 10 | 9 of 10 | 9 of 10 | 1 min 27 s |
| Llama 3.2 3B (Q2_K) | 6 of 10 | 5 of 10 | 5 of 10 | 1 min 44 s |

The last two rows are the same model. Q2_K is compressed much harder, and that is what this check shows most clearly.

**What to keep in mind.**
- It is a small test. A difference of one or two rules means little.
- A miss after only 1K tokens means the model struggles with the rule itself. Only a rule that was followed early and missed later points to the length of the chat.
- The rules are short and clear, and the filler is bland. A real chat with changing subjects or conflicting instructions can be harder.
- It stops at about 13K tokens, so it says nothing about longer chats.

## New models

When a model that is new to Ollama's library fits this Mac, one line at the top of **Installed** says so. **See it** opens it in **Find**; with several, **See them** lists them. **Dismiss** hides those models for good.

**How it works.** At most once a day, when you open **Explore**, Anchor reads Ollama's public library page and compares the names with the ones it has seen. The first time it only records them. A model is mentioned when at least one of its sizes fits or is tight at the context picked at the top of Explore. Embedding and cloud-only models are left out. Nothing about you or your models is sent.

**What to keep in mind.**
- "New" means new to the list, not newly trained. New sizes of a model already listed aren't mentioned.
- The fit is an estimate from the published download size, and it says nothing about how good a model is.
- To stop the check, turn off **Check for new models once a day** in **Settings**, **Privacy & sharing**.

## Cut prompts

When a prompt is longer than the context a model was loaded with, Ollama cuts it and answers anyway. The app that sent it gets no error, so the model looks like it forgot or ignored something. Anchor shows this in three places:

- **Before it happens:** the **loaded** button in the title bar and the model's page in **Explore** say how much context the model was loaded with. If the model supports more and a larger size would fit on the GPU, they add that longer prompts are cut.
- **When it happens:** the same two places say, for example, "Ollama cut a prompt from 9,120 to 4,096 tokens at 14:32." Only the latest one is shown, until you dismiss it. **Use a larger context** opens the model's page, which offers a [larger-context copy](#larger-context-copy) at the largest size that fits on the GPU. It is left out when nothing larger fits.
- **In Try:** a note under the reply when Ollama didn't read the whole chat.

**How it works.** The loaded context is what Ollama reports for the running model. Cuts come from Ollama's log, where it writes one line for each. Anchor looks for new lines every 5 seconds while its window is visible, in `~/.ollama/logs/server.log` for the Ollama app and in `ollama.log` in Anchor's own data folder for a server Anchor started. It keeps only the time and the two token counts, and forgets them when you quit.

In Try, Anchor also counts the words it sent. Every word takes at least one token, so if Ollama read fewer tokens than there were words, part of the chat was cut.

**What to keep in mind.**
- No notice doesn't prove that nothing was cut. When a chat with many messages gets too long, Ollama drops the oldest ones without a line in its normal log. In other apps Anchor can't see that. In Try it only notices when a large part is missing.
- The number after "to" can be about half the context, because Ollama leaves room for the answer.
- The log doesn't name the model. Anchor names it only when the cut is a few seconds old and exactly one model is loaded.
- It works for a server on this Mac that the Ollama app or Anchor started. A server you start in a terminal, or one the `anchor` command started, writes its log elsewhere or nowhere.
- The wording was checked against Ollama 0.40.15. If a version words the line differently, Anchor shows nothing.
- `ollama.log` is replaced each time Anchor starts the server. It is Ollama's normal log and stays on your Mac.

## Larger-context copy

*Context* is how much text a model can take into account at once. Other apps often don't ask Ollama for a size, so they get its default, and a longer prompt is cut without an error. **Create** `model-32k` makes a copy of the model that always loads with the context picked at the top of Explore. It is under **Use from other apps**. When a loaded model has less context than would fit, or its prompt was cut, the same button is also right under the fit, at the largest size that fits on the GPU. Choose the copy's name in the other app.

**How it works.** Anchor asks Ollama to create a model from the original with `num_ctx` set. The two share the same weight files: a copy of Llama 3.2 3B added 12 KB of disk. You can remove either one and the other keeps working. If the name is already taken, Anchor tells you which context it has and changes nothing. The same step is shown as a shell command if you prefer that.

**What to keep in mind.**
- A larger context needs more memory while the model is loaded. Anchor warns you when it doesn't fit, but still lets you create the copy.
- The copy's own page says which context it loads with, such as "Loads with 32K in other apps." An app that asks for its own size still gets that size.
- If you update the original later, the copy keeps the old weights. Remove it and create it again.
- Storage counts shared files once under **On disk**, but each model's own size is shown in full. **Not used in Anchor** counts only what removing those models would free.

## Models from Hugging Face

Many models are published on [Hugging Face](https://huggingface.co) but not in Ollama's library. Ollama can run the ones saved as *GGUF*, the file format it uses for model weights. The page opens with popular models from three established publishers (`unsloth`, `bartowski` and `ggml-org`), most downloaded first. A model they share is listed once. Type a few words and press **Search** to look through all of Hugging Face. A link to a repo or one of its files, or a name such as `owner/repo`, opens that repo directly.

Models too large for this Mac are hidden and counted. Press **Fits at** to show them. Fit in the list is an estimate for a `Q4_K_M` version, worked out from the number of parameters.

Select a model to see the versions Ollama can download, smallest first, with the size of each and whether it fits this Mac at the context picked at the top of Explore. It also shows downloads, license and last update.

**Download** works as it does for any other model. Afterwards the model is in **Installed** under a name such as `hf.co/bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M`, and works like any other model in Anchor.

**How it works.** Opening the page asks Hugging Face's public API for the popular list, once each time you run Anchor. A search sends the words you typed, and only when you press **Search** or Return. Opening a model asks for the repo's file list. Anchor then reads the start of one file, up to 21 MB in total and never the weights, to work out the memory it needs. No account, token or details about your Mac are sent. Ollama does the download itself.

The part after the colon is the version's *quantization*, meaning how strongly the weights are compressed, such as `Q4_K_M`. If several files in a repo share one, or Hugging Face doesn't recognize it, Anchor uses the full file name instead, so you always get the file you picked.

**What to keep in mind.**
- A verdict marked **(estimate)** is based on size only. You see it until the file's start has been read, when it can't be read, and for files that look like a different model from the one Hugging Face describes.
- Versions split into several files are left out, because Ollama can't download them ([issue 5245](https://github.com/ollama/ollama/issues/5245)). Files in folders are left out too: Hugging Face has no dependable name for them.
- Private repos, and ones that ask you to accept terms, can't be opened, so lists leave them out. Lists also leave out models that don't write text, such as speech, image and embedding models.
- A search shows up to 40 models. A few repos report a wrong number of parameters, or none. Open the model to see its real sizes.
- For models that read images, the size includes the extra file Ollama downloads for that. It is close, but can be off when a repo has several.
- Anyone can publish on Hugging Face. A good fit says nothing about how good the model is, or whether Ollama supports its architecture.

## Prompt cache limit

Ollama keeps past prompts in memory so that a chat can continue without reading everything again. On its main engine, llama-server, they can take up to 8 GiB on any Mac, on top of the model.

**How it works.** When Anchor starts the server, it sets that limit to a sixteenth of the Mac's memory, between 512 MiB and 8 GiB. On a 16 GB Mac that is 1 GiB.

**What to keep in mind.**
- With the limit, going back to a long chat after using another one can mean reading it again. A chat of about 10,500 tokens took 30 seconds on an M4. Staying in the same chat isn't affected.
- To choose your own limit, set `LLAMA_ARG_CACHE_RAM` (in MiB) before you open Anchor.
- It doesn't apply to a server that was already running, or to models that use Ollama's MLX engine. The [fit methodology](fit-methodology.md#known-limits) has the measurements.

## Other parts of the app

- **Model page.** **Other quantizations** lists the published versions of a model with their download size, estimated memory and headroom. After a decode speed check, **Memory and model details** shows the estimate next to the memory Ollama reported. **Use from other apps** has an `ollama run` command, an OpenAI-compatible base URL and a `curl` example to copy.
- **Try.** A chat with any installed model, with its reasoning shown separately. You can stop a reply and keep what was written, or regenerate the last one. If loading the model would probably not fit in memory, Anchor asks first.
- **Presets.** A preset holds a system prompt, temperature, top-p and context. Each chat remembers its own. They are in **Settings**.
- **Storage.** Shows the total size of your Ollama models, what shared files save, which models are largest or unused, and files no installed model refers to. The app never deletes those files, because a download in progress may still need them. Remove a model to free its space.

## Privacy and network use

The list of your models, your chats, comparisons and benchmark runs are kept in `~/Library/Application Support/com.anchor.desktop/registry.db`. There is no automatic telemetry.

**Prompts.** They go to Ollama at its default address on this Mac. If you set `OLLAMA_HOST` to another machine, that machine receives your prompts. Anchor blocks Ollama's cloud models.

**The network is used for:**
- **Downloads:** Ollama models, MLX models from Hugging Face, and the MLX worker's Python packages.
- **Model lists and details:** Ollama's library and registry. While you have models installed, opening **Explore** also reads the public library page about once a day to look for [new models](#new-models). You can turn that off in **Settings**.
- **Hugging Face:** when you open its page in **Find**, search there, or open or download a model. A search sends the words you typed. No account or token is used.
- **App updates:** one check each time Anchor starts.
- **Sharing:** only when you choose to share a result.
