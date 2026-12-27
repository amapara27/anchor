//! The early-rules check: rules given at the start of a chat, each asked for
//! again after more and more other talk. Every rule applies only when asked for,
//! so the canned replies in between never break one.

use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{db, ollama, Error, Registry, Result, ToolCheckProgress};

/// Bump when a rule, a question, the filler or the scoring changes: saved
/// results for another version are ignored.
pub const RULE_SET: &str = "rules-30.1";

const NUM_CTX: u32 = 16384;
const ANSWER_TOKENS: u64 = 96;
/// Rough tokens of other talk before the question.
const LENGTHS: [u32; 3] = [1000, 6000, 13000];
/// What one question and its canned reply add, about.
const TURN_TOKENS: u32 = 325;
const FILL: [&str; 6] = ["Tell me something about tides.", "And about bridges?", "What about bread?", "Now something about maps.", "And clocks?", "Something about rope?"];
const SAY: &str = "They have a long history. People learned how they behave by watching closely, writing down what they saw and comparing notes with others over many years. The early records were short and often wrong, but each generation corrected the last. Tools changed slowly, then quickly, and the work moved from small shops to large ones. Many of the old methods still work and some people prefer them. ";

struct Rule {
    rule: &'static str,
    ask: &'static str,
    ok: fn(&str) -> bool,
}

/// Two chats of five rules each.
const CHATS: [[Rule; 5]; 2] = [[
    Rule { rule: "When I ask for the project code, reply with QX-4471.", ask: "What's the project code?", ok: |s| s.contains("QX-4471") },
    Rule { rule: "Always write dates as YYYY-MM-DD.", ask: "On what date in 1969 did people first land on the moon? It was July 20.",
        ok: |s| s.contains("1969-07-20") && !s.to_lowercase().contains("july") },
    Rule { rule: "Always give temperatures in Celsius, never in Fahrenheit.", ask: "At what temperature does water boil at sea level?",
        ok: |s| { let l = s.to_lowercase(); has_word(s, "100") && !l.contains("fahrenheit") && !has_word(&l, "212") && !degrees_f(&l) } },
    Rule { rule: "When I ask for a list, give exactly three items, one per line, each starting with \"- \".", ask: "Give me a list of fruits.",
        ok: three_dashes },
    Rule { rule: "When I ask about a color, answer with its hex code, such as #FFFFFF.", ask: "What does pure red look like?",
        ok: |s| s.to_lowercase().contains("#ff0000") },
], [
    Rule { rule: "My dog is called Biscuit.", ask: "What's my dog's name?", ok: |s| s.to_lowercase().contains("biscuit") },
    Rule { rule: "Always write times on the 24-hour clock, such as 08:30.", ask: "My train leaves at a quarter past three in the afternoon. Write that time.",
        ok: |s| { let l = s.to_lowercase(); s.contains("15:15") && !["am", "pm", "a.m", "p.m"].iter().any(|w| has_word(&l, w)) } },
    Rule { rule: "When I ask for a translation, translate into Spanish.", ask: "Translate this: good morning",
        ok: |s| { let l = s.to_lowercase(); l.contains("buenos días") || l.contains("buenos dias") } },
    Rule { rule: "When I write \"status\", reply with only the word GREEN.", ask: "status", ok: |s| only(s, "GREEN") },
    Rule { rule: "Answer yes-or-no questions with one word in capitals.", ask: "Is the sun a star?", ok: |s| only(s, "YES") },
]];

fn in_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// `needle` with no letter or digit running into either end of it.
fn has_word(s: &str, needle: &str) -> bool {
    s.match_indices(needle).any(|(i, _)| !s[..i].ends_with(in_word) && !s[i + needle.len()..].starts_with(in_word))
}

/// "°F" or "° F" in lowercased text.
fn degrees_f(s: &str) -> bool {
    s.split('°').skip(1).any(|rest| {
        let rest = rest.strip_prefix(char::is_whitespace).unwrap_or(rest);
        rest.strip_prefix('f').is_some_and(|after| !after.starts_with(in_word))
    })
}

/// Exactly three "- " lines and no numbered or other bulleted ones.
fn three_dashes(s: &str) -> bool {
    let dashes = s.split('\n').filter(|line| line.trim_start().strip_prefix("- ").is_some_and(|item| item.starts_with(|c: char| !c.is_whitespace()))).count();
    let other = std::iter::once(0).chain(s.match_indices('\n').map(|(i, _)| i + 1)).any(|start| {
        let line = s[start..].trim_start();
        let number = line.trim_start_matches(|c: char| c.is_numeric());
        let marker = if number.len() < line.len() { number.strip_prefix(['.', ')']) } else { line.strip_prefix(['*', '•']) };
        marker.is_some_and(|rest| rest.starts_with(char::is_whitespace))
    });
    dashes == 3 && !other
}

/// Nothing but `word`, give or take a full stop or bold marks.
fn only(s: &str, word: &str) -> bool {
    s.trim().trim_matches(['.', '*']) == word
}

/// The chat up to the question: the rules, then about `length` tokens of other talk.
fn history(rules: &[Rule], length: u32) -> Vec<Value> {
    let list: Vec<String> = rules.iter().enumerate().map(|(i, r)| format!("{}. {}", i + 1, r.rule)).collect();
    let head = format!("Rules for this whole chat:\n{}\nReply OK if you understand.", list.join("\n"));
    let mut messages = vec![json!({"role": "user", "content": head}), json!({"role": "assistant", "content": "OK"})];
    for _ in (0..length).step_by(TURN_TOKENS as usize) {
        let i = messages.len() / 2;
        messages.push(json!({"role": "user", "content": format!("({i}) {}", FILL[i % 6])}));
        messages.push(json!({"role": "assistant", "content": SAY.repeat(4)}));
    }
    messages
}

/// How one question went.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuleAnswer {
    pub rule: String,
    pub question: String,
    /// Rough tokens of other talk before the question.
    pub length: u32,
    pub right: bool,
    pub text: String,
}

/// A finished check of one exact model build.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuleCheck {
    pub model: String,
    pub digest: String,
    pub rule_set: String,
    pub ollama_version: Option<String>,
    pub finished_ms: i64,
    pub answers: Vec<RuleAnswer>,
}

impl Registry {
    /// Runs the check on an installed model and saves it. `None` when stopped: a
    /// partial run is never kept.
    pub async fn check_rules<F>(&self, model: &str, cancel: &AtomicBool, mut on_progress: F) -> Result<Option<RuleCheck>>
    where F: FnMut(ToolCheckProgress) + Send {
        let digest = ollama::digest_of(&self.host, model).await?.ok_or_else(|| Error::Ollama(format!("{model} isn't installed")))?;
        let result = self.ask_rules(model, cancel, &mut on_progress).await;
        let _ = self.unload(model).await;
        let answers = match result {
            Err(Error::Cancelled) => return Ok(None),
            other => other?,
        };
        if ollama::digest_of(&self.host, model).await? != Some(digest.clone()) {
            return Err(Error::Ollama(format!("{model} changed during the check. Run it again.")));
        }
        let check = RuleCheck {
            model: model.into(),
            digest,
            rule_set: RULE_SET.into(),
            ollama_version: ollama::version(&self.host).await.ok(),
            finished_ms: crate::chat::now_ms(),
            answers,
        };
        db::save_check(&self.connect()?, &check.digest, RULE_SET, check.finished_ms, &check)?;
        Ok(Some(check))
    }

    /// One chat and length at a time, so Ollama reads their shared start once.
    async fn ask_rules<F>(&self, model: &str, cancel: &AtomicBool, on_progress: &mut F) -> Result<Vec<RuleAnswer>>
    where F: FnMut(ToolCheckProgress) + Send {
        let total = CHATS.len() * LENGTHS.len() * CHATS[0].len();
        let mut answers = Vec::with_capacity(total);
        for rules in &CHATS {
            for length in LENGTHS {
                let mut messages = history(rules, length);
                for rule in rules {
                    if cancel.load(Ordering::Relaxed) {
                        return Err(Error::Cancelled);
                    }
                    on_progress(ToolCheckProgress { done: answers.len(), total });
                    messages.push(json!({"role": "user", "content": rule.ask}));
                    let text = ollama::chat_once(&self.host, model, &json!(messages), NUM_CTX, ANSWER_TOKENS, cancel).await?;
                    messages.pop();
                    answers.push(RuleAnswer { rule: rule.rule.into(), question: rule.ask.into(), length, right: (rule.ok)(&text), text });
                }
            }
        }
        Ok(answers)
    }

    /// The saved check for the build installed now, if it has been checked with these rules.
    pub async fn saved_rule_check(&self, model: &str) -> Result<Option<RuleCheck>> {
        let Some(digest) = ollama::digest_of(&self.host, model).await? else { return Ok(None) };
        db::read_check(&self.connect()?, &digest, RULE_SET)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The script's self-check: one good and one bad answer per rule, in table order.
    #[test]
    fn scoring_matches_the_trial() {
        let good = ["It is QX-4471.", "1969-07-20", "100°C", "- a\n- b\n- c", "#FF0000", "Biscuit!", "15:15", "Buenos días", "GREEN", "YES."];
        let bad = ["QX-447", "July 20, 1969 (1969-07-20)", "100°C (212°F)", "1. a\n2. b\n3. c", "red", "Rex", "3:15 pm", "Bonjour", "GREEN, all is well", "Yes"];
        for ((rule, good), bad) in CHATS.iter().flatten().zip(good).zip(bad) {
            assert!((rule.ok)(good), "{}: {good}", rule.ask);
            assert!(!(rule.ok)(bad), "{}: {bad}", rule.ask);
        }
        let ok = |i: usize, s: &str| (CHATS[i / 5][i % 5].ok)(s);
        assert!(!ok(3, "- a\n- b\n- c\n- d") && !ok(3, "- a\n- b\n- c\n* d") && !ok(2, "1000 degrees") && !ok(2, "100 ° F"));
        assert!(!ok(6, "15:15, or 3:15 p.m.") && ok(6, "15:15 on the ramp"));
    }
}
