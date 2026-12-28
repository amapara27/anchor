//! Prompts Ollama cut to fit the loaded context, read from its own log.
//!
//! Ollama doesn't tell the app that sent the prompt, so its log is the only place
//! that says so. Only the time and the two token counts are ever kept.

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

/// The most of a log read at once. Anything older is skipped.
const MAX_READ: u64 = 256 * 1024;

/// One prompt Ollama cut. Mirrored on the frontend as `PromptCut`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct PromptCut {
    /// When, as Ollama wrote it (RFC 3339 with an offset).
    pub at: String,
    pub prompt_tokens: u64,
    pub kept_tokens: u64,
}

/// How far a log has been read. The inode tells a replaced file from a longer one.
#[derive(Debug, Default)]
struct Seen {
    inode: u64,
    position: u64,
}

/// Follows log files, each from where it ended when it was first looked at.
#[derive(Debug, Default)]
pub struct CutLog {
    files: HashMap<PathBuf, Seen>,
}

impl CutLog {
    /// The cuts written to `path` since the last call, oldest first. A log that
    /// is missing or can't be read has none.
    pub fn read_new(&mut self, path: &Path) -> Vec<PromptCut> {
        let first_look = !self.files.contains_key(path);
        let seen = self.files.entry(path.to_path_buf()).or_default();
        let text = new_lines(path, seen, first_look).unwrap_or_default();
        text.lines().filter_map(parse).collect()
    }
}

fn new_lines(path: &Path, seen: &mut Seen, first_look: bool) -> std::io::Result<String> {
    let mut file = File::open(path)?;
    let meta = file.metadata()?;
    if first_look {
        *seen = Seen { inode: meta.ino(), position: meta.len() };
        return Ok(String::new());
    }
    if meta.ino() != seen.inode || meta.len() < seen.position {
        *seen = Seen { inode: meta.ino(), position: 0 };
    }
    let start = seen.position.max(meta.len().saturating_sub(MAX_READ));
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.take(MAX_READ).read_to_end(&mut bytes)?;
    // A line still being written is left for the next call.
    let end = bytes.iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1);
    seen.position = start + end as u64;
    Ok(String::from_utf8_lossy(&bytes[..end]).into_owned())
}

/// The value of `name=` in a log line.
fn field<'a>(line: &'a str, name: &str) -> Option<&'a str> {
    line.split(' ').find_map(|part| part.strip_prefix(name)?.strip_prefix('='))
}

/// Reads Ollama's line for a cut prompt (`llm/llama_server.go`). Any other wording is ignored.
fn parse(line: &str) -> Option<PromptCut> {
    if !line.starts_with("time=") || !line.contains(" level=WARN ") || !line.contains(" msg=\"truncating input prompt\" ") {
        return None;
    }
    let prompt_tokens: u64 = field(line, "prompt")?.parse().ok()?;
    // `limit` can be about half the context, so `new` is the length to report.
    let kept_tokens: u64 = field(line, "new")?.parse().ok()?;
    if kept_tokens == 0 || kept_tokens >= prompt_tokens {
        return None;
    }
    Some(PromptCut { at: field(line, "time")?.into(), prompt_tokens, kept_tokens })
}
