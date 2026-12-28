//! Long prompts: how long a model takes to start answering when most of the
//! context is filled, first with new text, then as the same chat continues.

use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};

use crate::{bench::{evidence::MIN_DECODE_TOKENS, FILLER}, db, ollama, ChatMessage, ChatRequest, Error, GenerateRequest, Registry, Result};

/// The numbered filler runs to about 5 characters a token, so 4 for every token
/// of context fills about 80% of it, leaving room for the template and next turn.
const CHARS_PER_CONTEXT_TOKEN: usize = 4;
/// Only the first answer's wait counts, so it is kept short.
const ANSWER_TOKENS: u64 = 16;
/// The second answer also gives the writing speed, so it has room to pass `MIN_DECODE_TOKENS`.
const NEXT_ANSWER_TOKENS: u64 = 128;
/// Template tokens can match an earlier prompt. More than this means its text did.
const TEMPLATE_TOKENS: u64 = 16;

/// The waits at one context size.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PromptWaitSize {
    pub num_ctx: u32,
    /// Length of the first prompt as Ollama counted it.
    pub prompt_tokens: u64,
    /// Wait for the first word when all of the text is new.
    pub first_ms: f64,
    /// Wait for the first word when the same chat continues.
    pub next_ms: f64,
    /// Prompt tokens the next turn reused, when Ollama reports them.
    pub next_reused_tokens: Option<u64>,
    /// Tokens per second after the first in the next turn's answer. `None` under
    /// `MIN_DECODE_TOKENS`, and on results saved before it was recorded.
    #[serde(default)]
    pub decode_tps: Option<f64>,
}

/// The waits measured on one exact model build.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PromptWait {
    pub model: String,
    pub digest: String,
    pub ollama_version: Option<String>,
    pub finished_ms: i64,
    pub sizes: Vec<PromptWaitSize>,
    /// Why each size without a result has none.
    pub failed: Vec<String>,
}

struct Turn {
    reply: String,
    wait_ms: f64,
    prompt_tokens: u64,
    reused_tokens: Option<u64>,
    eval_count: Option<u64>,
    eval_duration_ns: Option<u64>,
}

/// Opens with a random number, so no prompt cache already holds any of it.
fn long_prompt(num_ctx: u32) -> Result<String> {
    let id = crate::rand_hex(4).map_err(|e| Error::Work(e.to_string()))?;
    let mut text = format!("Request {id}.\n\n");
    let mut note = 0;
    while text.len() < num_ctx as usize * CHARS_PER_CONTEXT_TOKEN {
        note += 1;
        text.push_str(&format!("Note {note}. {FILLER}\n"));
    }
    text.push_str("\nWhat are these notes about? Answer in one sentence.");
    Ok(text)
}

impl Registry {
    /// Measures each context size in turn and saves the result. A size that fails
    /// doesn't stop the others. `None` when stopped: a partial run is never kept.
    pub async fn measure_prompt_wait<F>(&self, model: &str, sizes: &[u32], cancel: &AtomicBool, mut on_size: F) -> Result<Option<PromptWait>>
    where F: FnMut(u32) + Send {
        let digest = ollama::digest_of(&self.host, model).await?.ok_or_else(|| Error::Work(format!("{model} isn't installed")))?;
        // Ollama's MLX runner times the first token and its GGUF runner doesn't.
        let first_timed = ollama::format_of(&self.host, model).await.ok().flatten().as_deref() == Some("safetensors");
        let (mut done, mut failed) = (Vec::new(), Vec::new());
        for &num_ctx in sizes {
            on_size(num_ctx);
            // Also empties the prompt cache, which an earlier chat may have filled.
            let _ = self.unload(model).await;
            match self.wait_at(model, num_ctx, first_timed, cancel).await {
                Ok(size) => done.push(size),
                Err(Error::Cancelled) => break,
                Err(e) => failed.push(format!("{}K: {e}", num_ctx / 1024)),
            }
        }
        let _ = self.unload(model).await;
        if cancel.load(Ordering::Relaxed) {
            return Ok(None);
        }
        if done.is_empty() {
            return Err(Error::Work(failed.join(" ")));
        }
        if ollama::digest_of(&self.host, model).await?.as_ref() != Some(&digest) {
            return Err(Error::Work(format!("{model} changed during the measurement. Run it again.")));
        }
        let wait = PromptWait {
            model: model.into(),
            digest,
            ollama_version: ollama::version(&self.host).await.ok(),
            finished_ms: crate::chat::now_ms(),
            sizes: done,
            failed,
        };
        db::save_prompt_wait(&self.connect()?, &wait)?;
        Ok(Some(wait))
    }

    /// The saved waits for the build installed now, if it has been measured.
    pub async fn saved_prompt_wait(&self, model: &str) -> Result<Option<PromptWait>> {
        let Some(digest) = ollama::digest_of(&self.host, model).await? else { return Ok(None) };
        db::read_prompt_wait(&self.connect()?, &digest)
    }

    async fn wait_at(&self, model: &str, num_ctx: u32, first_timed: bool, cancel: &AtomicBool) -> Result<PromptWaitSize> {
        // An empty prompt only loads the model. A real one would leave its system
        // prompt in the cache, and the first time below would then reuse it.
        ollama::generate(&self.host, &GenerateRequest::for_benchmark(model, "", 1, num_ctx), cancel, |_| {}).await?;
        let say = |role: &str, content: String| ChatMessage { role: role.into(), content };
        let mut messages = vec![say("user", long_prompt(num_ctx)?)];
        let first = self.timed_turn(model, &messages, num_ctx, ANSWER_TOKENS, cancel).await?;
        if let Some(reused) = first.reused_tokens.filter(|n| *n > TEMPLATE_TOKENS) {
            return Err(Error::Work(format!("Ollama reused {reused} tokens from an earlier prompt, so this isn't a first time. Measure again.")));
        }
        messages.push(say("assistant", first.reply));
        messages.push(say("user", "Summarize what these notes say in five or six sentences.".into()));
        let next = self.timed_turn(model, &messages, num_ctx, NEXT_ANSWER_TOKENS, cancel).await?;
        let decode_tps = match (next.eval_count, next.eval_duration_ns) {
            (Some(n), Some(ns)) if n >= MIN_DECODE_TOKENS && ns > 0 => {
                Some((if first_timed { n } else { n - 1 }) as f64 * 1e9 / ns as f64)
            }
            _ => None,
        };
        Ok(PromptWaitSize {
            num_ctx,
            prompt_tokens: first.prompt_tokens,
            first_ms: first.wait_ms,
            next_ms: next.wait_ms,
            next_reused_tokens: next.reused_tokens,
            decode_tps,
        })
    }

    async fn timed_turn(&self, model: &str, messages: &[ChatMessage], num_ctx: u32, num_predict: u64, cancel: &AtomicBool) -> Result<Turn> {
        let request = ChatRequest {
            model: model.into(),
            messages: messages.to_vec(),
            keep_alive_secs: 60,
            think: Some(false),
            num_ctx: Some(num_ctx),
            temperature: Some(0.0),
            top_p: None,
            num_predict: Some(num_predict),
        };
        let (reply, _, stats) = match self.chat(&request, cancel, |_, _| {}).await {
            Err(Error::Timeout(_)) => return Err(Error::Work("Ollama took too long to answer.".into())),
            other => other?,
        };
        // A stopped chat returns what it had so far instead of an error.
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        let wait_ms = stats.ttft_ms.ok_or_else(|| Error::Work("The model ended its answer without writing anything.".into()))?;
        let prompt_tokens = stats.prompt_eval_count.ok_or_else(|| Error::Work("Ollama didn't report how long the prompt was.".into()))?;
        // Every word takes at least one token, so fewer tokens than words means text was dropped.
        let words = messages.iter().map(|m| m.content.split_whitespace().count() as u64).sum::<u64>();
        if prompt_tokens < words || prompt_tokens >= u64::from(num_ctx) {
            return Err(Error::Work(format!("Ollama cut the prompt to {prompt_tokens} tokens, so the wait for all of it is unknown.")));
        }
        Ok(Turn { reply, wait_ms, prompt_tokens, reused_tokens: stats.prompt_eval_cached_count, eval_count: stats.eval_count, eval_duration_ns: stats.eval_duration_ns })
    }
}
