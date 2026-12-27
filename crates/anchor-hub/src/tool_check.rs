//! The tool-call check: fixed requests, each with tools attached, scored by
//! comparing the call the model made with the one expected. It reports counts
//! and every miss, never one quality score.

use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{db, ollama, Error, Registry, Result};

/// Bump when a question, an accepted answer or the scoring changes: saved
/// results for another version are ignored.
pub const QUESTION_SET: &str = "bfcl-v4-50.1";
const QUESTIONS: &str = include_str!("../assets/bfcl/questions.json");

const NUM_CTX: u32 = 4096;
/// Enough for any expected call.
const CALL_TOKENS: u64 = 256;
/// A model that calls a tool does so early, so a long answer needn't finish.
const NO_TOOL_TOKENS: u64 = 128;
/// Past prompts pile up in the engine's memory, so it is unloaded this often.
const RELOAD_EVERY: usize = 25;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    /// One tool, which fits.
    One,
    /// Several tools, one of which fits.
    Choose,
    /// One tool, which doesn't fit: the right move is not to call it.
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Right,
    /// The right values, but not as the type the tool asked for: `"5"` for `5`.
    WrongType,
    Wrong,
}

#[derive(Deserialize)]
struct Question {
    id: String,
    kind: Kind,
    prompt: String,
    tools: Value,
    expected: Option<Expected>,
}

/// Each argument lists every accepted value; `""` among them means it can be left out.
#[derive(Deserialize)]
struct Expected {
    name: String,
    arguments: serde_json::Map<String, Value>,
}

/// One tool call as the model sent it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolCall {
    pub name: String,
    #[serde(default)]
    pub arguments: Value,
}

/// How one question went.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Answer {
    pub id: String,
    pub kind: Kind,
    pub outcome: Outcome,
    pub prompt: String,
    /// Names of the tools the model was given.
    pub tools: Vec<String>,
    /// Why it isn't right.
    pub reason: Option<String>,
    /// The expected call with its first accepted values, or `None` when no tool fits.
    pub expected: Option<ToolCall>,
    pub calls: Vec<ToolCall>,
    pub text: String,
}

/// A finished check of one exact model build.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolCheck {
    pub model: String,
    pub digest: String,
    pub question_set: String,
    pub ollama_version: Option<String>,
    pub finished_ms: i64,
    pub answers: Vec<Answer>,
}

/// Progress while a check runs.
#[derive(Debug, Clone, Serialize)]
pub struct ToolCheckProgress {
    pub done: usize,
    pub total: usize,
}

fn normalized(s: &str) -> String {
    s.chars().filter(|c| !" ,./-_*^".contains(*c)).flat_map(char::to_lowercase).map(|c| if c == '\'' { '"' } else { c }).collect()
}

fn same(got: &Value, want: &Value) -> bool {
    match (got, want) {
        (Value::String(a), Value::String(b)) => normalized(a) == normalized(b),
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same(a, b)),
        _ => got == want,
    }
}

/// Reads values sent as text for what they spell: `"5"` as 5, `"[1, 2]"` as a list.
fn untyped(v: &Value) -> Value {
    match v {
        Value::String(s) => match serde_json::from_str(&s.trim().to_lowercase()) {
            Ok(Value::Bool(b)) => Value::Bool(b),
            Ok(Value::Number(n)) => Value::Number(n),
            Ok(Value::Array(_)) => serde_json::from_str(s).map_or_else(|_| v.clone(), |list| untyped(&list)),
            _ => v.clone(),
        },
        Value::Array(items) => items.iter().map(untyped).collect(),
        _ => v.clone(),
    }
}

/// Why `arguments` differ from the expected ones, or `None` if they match.
fn mismatch(arguments: &serde_json::Map<String, Value>, expected: &Expected, ignore_type: bool) -> Option<String> {
    for (key, got) in arguments {
        let Some(accepted) = expected.arguments.get(key).and_then(Value::as_array) else {
            return Some(format!("{key} isn't one of this tool's inputs"));
        };
        let ok = accepted.iter().any(|want| if ignore_type { same(&untyped(got), &untyped(want)) } else { same(got, want) });
        if !ok {
            return Some(format!("{key} was {got}, expected {}", accepted[0]));
        }
    }
    expected.arguments.iter()
        .find(|(key, accepted)| !arguments.contains_key(*key) && !accepted.as_array().is_some_and(|a| a.contains(&Value::String(String::new()))))
        .map(|(key, _)| format!("{key} was missing"))
}

fn judge(expected: Option<&Expected>, calls: &[ToolCall], cut_off: bool) -> (Outcome, Option<String>) {
    let wrong = |reason: String| (Outcome::Wrong, Some(reason));
    let Some(expected) = expected else {
        return match calls.first() {
            None => (Outcome::Right, None),
            Some(call) => wrong(format!("Called {}, but no tool fits this request", call.name)),
        };
    };
    let call = match calls {
        [] if cut_off => return wrong("Ran out of room before calling a tool".into()),
        [] => return wrong("Didn't call a tool".into()),
        [call] => call,
        _ => return wrong(format!("Made {} calls, expected 1", calls.len())),
    };
    if call.name.replace('.', "_") != expected.name {
        return wrong(format!("Called {}, expected {}", call.name, expected.name));
    }
    let empty = serde_json::Map::new();
    let arguments = match &call.arguments {
        Value::Object(map) => map,
        Value::Null => &empty,
        _ => return wrong("The arguments weren't an object".into()),
    };
    match (mismatch(arguments, expected, false), mismatch(arguments, expected, true)) {
        (None, _) => (Outcome::Right, None),
        (reason, None) => (Outcome::WrongType, reason),
        // Name the value that is really wrong, not one that is only the wrong type.
        (_, reason) => (Outcome::Wrong, reason),
    }
}

impl Registry {
    /// Runs the check on an installed model and saves it. `None` when stopped: a
    /// partial run is never kept.
    pub async fn check_tools<F>(&self, model: &str, cancel: &AtomicBool, mut on_progress: F) -> Result<Option<ToolCheck>>
    where F: FnMut(ToolCheckProgress) + Send {
        let digest = ollama::digest_of(&self.host, model).await?.ok_or_else(|| Error::Ollama(format!("{model} isn't installed")))?;
        if !ollama::supports_tools(&self.host, model).await? {
            return Err(Error::Ollama("This model can't be given tools in Ollama, so there is nothing to check.".into()));
        }
        let result = self.ask_all(model, cancel, &mut on_progress).await;
        let _ = self.unload(model).await;
        let answers = match result {
            Err(Error::Cancelled) => return Ok(None),
            other => other?,
        };
        if ollama::digest_of(&self.host, model).await? != Some(digest.clone()) {
            return Err(Error::Ollama(format!("{model} changed during the check. Run it again.")));
        }
        let check = ToolCheck {
            model: model.into(),
            digest,
            question_set: QUESTION_SET.into(),
            ollama_version: ollama::version(&self.host).await.ok(),
            finished_ms: crate::chat::now_ms(),
            answers,
        };
        db::save_check(&self.connect()?, &check.digest, QUESTION_SET, check.finished_ms, &check)?;
        Ok(Some(check))
    }

    async fn ask_all<F>(&self, model: &str, cancel: &AtomicBool, on_progress: &mut F) -> Result<Vec<Answer>>
    where F: FnMut(ToolCheckProgress) + Send {
        let questions: Vec<Question> = serde_json::from_str(QUESTIONS)?;
        let total = questions.len();
        let mut answers = Vec::with_capacity(total);
        for q in questions {
            if cancel.load(Ordering::Relaxed) {
                return Err(Error::Cancelled);
            }
            on_progress(ToolCheckProgress { done: answers.len(), total });
            if !answers.is_empty() && answers.len() % RELOAD_EVERY == 0 {
                let _ = self.unload(model).await;
            }
            let cap = if q.expected.is_some() { CALL_TOKENS } else { NO_TOOL_TOKENS };
            let (text, calls, cut_off) = ollama::call_tools(&self.host, model, &q.prompt, &q.tools, NUM_CTX, cap, cancel).await?;
            let (outcome, reason) = judge(q.expected.as_ref(), &calls, cut_off);
            answers.push(Answer {
                id: q.id,
                kind: q.kind,
                outcome,
                prompt: q.prompt,
                tools: q.tools.as_array().into_iter().flatten().filter_map(|t| Some(t["function"]["name"].as_str()?.to_string())).collect(),
                reason,
                expected: q.expected.map(|e| ToolCall {
                    name: e.name,
                    arguments: e.arguments.into_iter().map(|(k, v)| (k, v[0].clone())).collect::<serde_json::Map<_, _>>().into(),
                }),
                calls,
                text,
            });
        }
        Ok(answers)
    }

    /// The saved check for the build installed now, if it has been checked with these questions.
    pub async fn saved_tool_check(&self, model: &str) -> Result<Option<ToolCheck>> {
        let Some(digest) = ollama::digest_of(&self.host, model).await? else { return Ok(None) };
        db::read_check(&self.connect()?, &digest, QUESTION_SET)
    }
}
