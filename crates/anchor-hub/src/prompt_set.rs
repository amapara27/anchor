//! Prompt sets: a person's own prompts, run on two models and judged without
//! seeing which model wrote which answer.

use std::sync::atomic::AtomicBool;

use serde::{Deserialize, Serialize};

use crate::{db, ollama, ComparedAnswer, ComparedModel, ComparedPrompt, Comparison, Error, GenerateRequest, Registry, Result, ToolCheckProgress};

/// The most prompts one set can hold.
const MAX_PROMPTS: usize = 20;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PromptSet {
    pub id: String,
    pub name: String,
    pub prompts: Vec<String>,
}

impl PromptSet {
    fn check(&self) -> Result<()> {
        if self.id.is_empty() || self.name.trim().is_empty() || !(1..=MAX_PROMPTS).contains(&self.prompts.len())
            || self.prompts.iter().any(|p| p.trim().is_empty()) {
            return Err(Error::Work(format!("A prompt set needs a name and 1 to {MAX_PROMPTS} prompts")));
        }
        Ok(())
    }
}

impl Registry {
    /// Saves a set, replacing the one with the same id.
    pub fn save_prompt_set(&self, set: &PromptSet) -> Result<()> {
        set.check()?;
        db::save_prompt_set(&self.connect()?, set)
    }

    pub fn prompt_sets(&self) -> Result<Vec<PromptSet>> {
        db::list_prompt_sets(&self.connect()?)
    }

    /// Deletes a set. Comparisons made with it keep their own copy of the prompts.
    pub fn delete_prompt_set(&self, id: &str) -> Result<()> {
        db::delete_prompt_set(&self.connect()?, id)
    }

    /// Asks the first model every prompt and then the second, so each loads once,
    /// and saves the answers to be judged. `None` when stopped: a partial run is
    /// never kept. Progress counts the answers of both models.
    pub async fn run_prompt_set<F>(&self, set: &PromptSet, models: [&str; 2], num_ctx: Option<u32>, cancel: &AtomicBool, mut on_progress: F) -> Result<Option<Comparison>>
    where F: FnMut(ToolCheckProgress) + Send {
        set.check()?;
        if models[0] == models[1] {
            return Err(Error::Work("Choose two different models".into()));
        }
        let mut builds = Vec::with_capacity(2);
        for model in models {
            let digest = ollama::digest_of(&self.host, model).await?.ok_or_else(|| Error::Ollama(format!("{model} isn't installed")))?;
            builds.push(ComparedModel { model: model.into(), digest: Some(digest) });
        }
        let mut first = Vec::with_capacity(set.prompts.len() * 2);
        for model in models {
            let result = self.ask_prompts(model, &set.prompts, num_ctx, cancel, &mut first, &mut on_progress).await;
            let _ = self.unload(model).await;
            match result {
                Err(Error::Cancelled) => return Ok(None),
                other => other?,
            }
        }
        for build in &builds {
            if ollama::digest_of(&self.host, &build.model).await? != build.digest {
                return Err(Error::Ollama(format!("{} changed during the run. Run the set again.", build.model)));
            }
        }
        let second = first.split_off(set.prompts.len());
        let random = |n| crate::rand_hex(n).map_err(|e| Error::Work(e.to_string()));
        let order = random(set.prompts.len())?;
        let prompts = set.prompts.iter().zip(first).zip(second).zip(order.bytes())
            // Half of the sixteen hex digits are even bytes, so this is a fair coin.
            .map(|(((prompt, a), b), digit)| ComparedPrompt { prompt: prompt.clone(), answers: vec![a, b], swapped: digit % 2 == 1, choice: None })
            .collect();
        let comparison = Comparison { id: random(8)?, created_ms: crate::chat::now_ms(), set_name: Some(set.name.clone()), models: builds, prompts };
        self.save_comparison(&comparison)?;
        Ok(Some(comparison))
    }

    /// Adds one model's answer to every prompt, with the same settings as a comparison.
    async fn ask_prompts<F>(&self, model: &str, prompts: &[String], num_ctx: Option<u32>, cancel: &AtomicBool, answers: &mut Vec<ComparedAnswer>, on_progress: &mut F) -> Result<()>
    where F: FnMut(ToolCheckProgress) + Send {
        for prompt in prompts {
            on_progress(ToolCheckProgress { done: answers.len(), total: prompts.len() * 2 });
            // Kept loaded for the next prompt; the caller unloads it after the last.
            // Capped because a model that repeats itself never stops, and stopping loses the run.
            let request = GenerateRequest { num_ctx, num_predict: Some(4096), keep_alive_secs: 60, ..GenerateRequest::for_comparison(model, prompt) };
            let (text, stats) = ollama::generate(&self.host, &request, cancel, |_| {}).await?;
            answers.push(ComparedAnswer { text, stats });
        }
        Ok(())
    }
}
