//! Comparisons a person has judged, kept so they can be read again.

use serde::{Deserialize, Serialize};

use crate::{db, Error, GenerationStats, Registry, Result};

/// The answer a person preferred, by the model's place in [`Comparison::models`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Choice {
    A,
    B,
    C,
    /// About the same.
    Same,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComparedModel {
    pub model: String,
    /// The exact build, when Ollama reported one.
    pub digest: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComparedAnswer {
    pub text: String,
    pub stats: GenerationStats,
}

/// One prompt with an answer from every model, in the order of [`Comparison::models`].
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComparedPrompt {
    pub prompt: String,
    pub answers: Vec<ComparedAnswer>,
    /// Whether a prompt set shows the second model's answer first.
    #[serde(default)]
    pub swapped: bool,
    /// `None` until it is judged.
    pub choice: Option<Choice>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Comparison {
    pub id: String,
    pub created_ms: i64,
    /// The prompt set it ran, with the models hidden until every prompt is judged.
    pub set_name: Option<String>,
    pub models: Vec<ComparedModel>,
    pub prompts: Vec<ComparedPrompt>,
}

impl Registry {
    /// Saves a comparison, replacing an earlier save of the same one.
    pub fn save_comparison(&self, comparison: &Comparison) -> Result<()> {
        let models = comparison.models.len();
        let whole = |p: &ComparedPrompt| p.answers.len() == models && (models == 3 || p.choice != Some(Choice::C));
        if comparison.id.is_empty() || !(2..=3).contains(&models) || comparison.prompts.is_empty() || !comparison.prompts.iter().all(whole) {
            return Err(Error::Work("This comparison is incomplete, so it wasn't saved".into()));
        }
        db::save_comparison(&self.connect()?, comparison)
    }

    /// Every saved comparison, newest first.
    pub fn comparisons(&self) -> Result<Vec<Comparison>> {
        db::list_comparisons(&self.connect()?)
    }

    pub fn delete_comparison(&self, id: &str) -> Result<()> {
        db::delete_comparison(&self.connect()?, id)
    }
}
