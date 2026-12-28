//! Prompt sets: a person's own prompts, run on two models and judged without
//! seeing which model wrote which answer.

use serde::{Deserialize, Serialize};

use crate::{db, Error, Registry, Result};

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
}
