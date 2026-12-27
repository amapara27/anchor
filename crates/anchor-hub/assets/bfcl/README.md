# Tool-call questions

`questions.json` holds 50 questions from the Berkeley Function Calling Leaderboard v4 (BFCL), part of [Gorilla](https://github.com/ShishirPatil/gorilla), Apache License 2.0 (see `LICENSE`).

Changes from the original:
- Picked by hand for one clear answer: 20 with one tool, 20 with several, 10 where no tool fits.
- Rewritten to JSON Schema types and to tool names without dots, which Ollama expects.
- A few place names and language codes added to the accepted answers.

Bump `QUESTION_SET` in `src/tool_check.rs` when this file changes.
