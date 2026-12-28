//! Searches public Hugging Face repos and finds the versions Ollama can download.
//!
//! Ollama pulls `hf.co/{owner}/{repo}:{tag}`. Hugging Face accepts a quant name
//! as the tag, in any case, or a file's full name. It refuses some quant names,
//! and one shared by several files picks one of them, so those files get their
//! full name instead. Files in folders have no reliable tag, and files split into
//! parts are refused
//! (<https://huggingface.co/docs/hub/ollama>, checked against its registry in
//! December 2026).

use std::collections::HashMap;
use std::ops::Range;

use anchor_core::ArchMeta;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{db, gguf, Error, Registry, Result};

/// The only site contacted, besides the download hosts it redirects to.
pub const HUB: &str = "https://huggingface.co";
/// Ollama's limit on each part of a model name.
const MAX_NAME: usize = 80;
/// Quant names seen to work as a tag. Lookalikes such as `Q4_K_L` and `Q3_K` are refused.
const QUANT_TAGS: [&str; 42] = [
    "BF16", "F16", "F32", "IQ1_M", "IQ1_S", "IQ2_M", "IQ2_S", "IQ2_XS", "IQ2_XXS", "IQ3_M", "IQ3_S", "IQ3_XS", "IQ3_XXS", "IQ4_NL",
    "IQ4_XS", "Q2_K", "Q2_K_L", "Q2_K_XL", "Q3_K_L", "Q3_K_M", "Q3_K_S", "Q3_K_XL", "Q4_0", "Q4_0_4_4", "Q4_0_4_8", "Q4_0_8_8", "Q4_1", "Q4_K_M",
    "Q4_K_S", "Q4_K_XL", "Q5_0", "Q5_K_M", "Q5_K_S", "Q5_K_XL", "Q6_K", "Q6_K_L", "Q6_K_M", "Q6_K_S", "Q6_K_XL", "Q8_0", "Q8_0_L", "Q8_K_XL",
];
const MAX_LISTING: usize = 8 * 1024 * 1024;
/// Whose repos open the list. Hugging Face's own trending list is mostly remixes.
const PUBLISHERS: [&str; 3] = ["unsloth", "bartowski", "ggml-org"];
/// Entries hold a chat template each, so a list of 40 can near 1 MB.
const LIST_SIZE: usize = 40;

const NO_ACCESS: &str = "Anchor can't open this repo. It may be private or need you to accept its terms on Hugging Face.";
const NO_GGUF: &str = "This repo has no GGUF files, which Ollama needs. Look for one with GGUF in its name.";

/// A repo in a list, before its versions are read. Mirrored as `HfModel` in `types.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct HfModel {
    pub id: String,
    /// Over the last 30 days.
    pub downloads: Option<u64>,
    /// ISO 8601.
    pub updated: Option<String>,
    pub params_b: Option<f64>,
    pub context_tokens: Option<u64>,
}

/// A repo and its versions, smallest first. Mirrored as `HfRepo` in `types.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct HfRepo {
    pub id: String,
    /// Over the last 30 days.
    pub downloads: Option<u64>,
    pub license: Option<String>,
    /// ISO 8601.
    pub updated: Option<String>,
    /// Parameters in billions and context limit, for versions marked `described`.
    pub params_b: Option<f64>,
    pub context_tokens: Option<u64>,
    pub versions: Vec<HfVersion>,
    /// The version a pasted file link or tag names.
    pub linked: Option<String>,
    /// Size of the image part, which Ollama downloads with every version.
    pub projector_bytes: u64,
    /// Versions left out because they are split into several files.
    pub split: usize,
    /// Files left out because of their folder or name.
    pub skipped: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct HfVersion {
    /// What Ollama pulls, and the name it installs under.
    pub id: String,
    pub file: String,
    pub quant: Option<String>,
    /// The whole download, image part included.
    pub size_bytes: u64,
    pub digest: String,
    /// The same model as the file Hugging Face describes, so one header covers it.
    pub described: bool,
}

#[derive(Deserialize)]
struct ApiRepo {
    id: String,
    /// `false`, or `"auto"` / `"manual"` when terms must be accepted first.
    #[serde(default)]
    gated: Value,
    downloads: Option<u64>,
    #[serde(rename = "lastModified")]
    last_modified: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
    /// What the model is for, when stated.
    pipeline_tag: Option<String>,
    gguf: Option<ApiGguf>,
    #[serde(default)]
    siblings: Vec<ApiFile>,
}

/// What Hugging Face read from one of the repo's files.
#[derive(Deserialize)]
struct ApiGguf {
    total: Option<u64>,
    architecture: Option<String>,
    context_length: Option<u64>,
    #[serde(rename = "totalFileSize")]
    file_size: Option<u64>,
}

#[derive(Deserialize)]
struct ApiFile {
    rfilename: String,
    size: Option<u64>,
    lfs: Option<ApiLfs>,
}

#[derive(Deserialize)]
struct ApiLfs {
    sha256: String,
}

/// Only characters that are safe in a URL path and allowed in an Ollama name.
fn plain(s: &str, dots: bool) -> bool {
    s.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
        && !s.contains("..")
        && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || (dots && c == '.'))
}

fn valid_repo(id: &str) -> bool {
    id.split_once('/').is_some_and(|(owner, repo)| {
        plain(owner, false) && plain(repo, true) && owner.len() <= MAX_NAME && repo.len() <= MAX_NAME
            && !matches!(owner, "datasets" | "spaces")
    })
}

/// `owner/repo` out of a link or name, plus the file or tag it points at.
fn parse_input(input: &str) -> Option<(String, Option<&str>)> {
    let input = input.trim();
    let bare = input.strip_prefix("https://").or_else(|| input.strip_prefix("http://")).unwrap_or(input);
    let on_hub = ["huggingface.co/", "www.huggingface.co/", "hf.co/"].iter().find_map(|host| bare.strip_prefix(host));
    if on_hub.is_none() && bare.len() != input.len() {
        return None; // a link to another site
    }
    let path = on_hub.unwrap_or(bare).split(['?', '#']).next()?.trim_end_matches('/');
    let mut parts = path.split('/');
    let (owner, repo) = (parts.next()?, parts.next()?);
    let (repo, tag) = repo.split_once(':').map_or((repo, None), |(repo, tag)| (repo, Some(tag)));
    let rest: Vec<&str> = parts.collect();
    // A bare name has nothing after the repo.
    if on_hub.is_none() && !rest.is_empty() {
        return None;
    }
    let named = match rest.as_slice() {
        ["blob" | "resolve", _, file] => Some(*file),
        _ => tag,
    };
    let id = format!("{owner}/{repo}");
    valid_repo(&id).then_some((id, named))
}

/// Whether part of a file name names its quant.
fn is_quant(s: &str) -> bool {
    if matches!(s, "F16" | "BF16" | "F32") {
        return true;
    }
    let Some((bits, kind)) = s.strip_prefix('I').unwrap_or(s).strip_prefix('Q').and_then(|r| r.split_once('_')) else { return false };
    bits.len() == 1 && bits.starts_with(|c: char| c.is_ascii_digit())
        && kind.split('_').all(|p| matches!(p, "K" | "S" | "M" | "L" | "XL" | "XS" | "XXS" | "NL") || (p.len() == 1 && p.starts_with(|c: char| c.is_ascii_digit())))
}

/// Where the last quant name sits in a file name without its extension.
fn quant_range(stem: &str) -> Option<Range<usize>> {
    let is_break = |c: char| matches!(c, '-' | '.' | '_');
    stem.char_indices()
        .filter(|&(i, _)| i == 0 || stem[..i].ends_with(is_break))
        .map(|(i, _)| i..stem[i..].find(['-', '.']).map_or(stem.len(), |n| i + n))
        .filter(|r| is_quant(&stem[r.clone()].to_ascii_uppercase()))
        .last()
}

/// `…-00001-of-00003` → `00001`.
fn split_part(stem: &str) -> Option<&str> {
    let number = |s: &str| s.len() == 5 && s.bytes().all(|b| b.is_ascii_digit());
    let (head, total) = stem.rsplit_once("-of-")?;
    let part = head.rsplit_once('-')?.1;
    (number(total) && number(part)).then_some(part)
}

/// A usable file: whole, and at the top of the repo.
struct Candidate<'a> {
    file: &'a str,
    size: u64,
    digest: &'a str,
    quant: Option<String>,
    /// The file name without its quant: files that share it hold the same model.
    model: String,
}

fn read_repo(repo: &ApiRepo, named: Option<&str>) -> Result<HfRepo> {
    if !matches!(repo.gated, Value::Null | Value::Bool(false)) || !valid_repo(&repo.id) {
        return Err(Error::Work(NO_ACCESS.into()));
    }
    let (mut candidates, mut projectors) = (Vec::new(), Vec::new());
    let (mut found, mut split, mut skipped) = (false, 0, 0);
    for f in &repo.siblings {
        let lower = f.rfilename.to_ascii_lowercase();
        if !lower.ends_with(".gguf") || lower.contains("imatrix") {
            continue;
        }
        let size = f.size.unwrap_or(0);
        if lower.contains("mmproj") {
            if !f.rfilename.contains('/') { projectors.push((lower, size)); }
            continue;
        }
        found = true;
        let stem = &f.rfilename[..f.rfilename.len() - ".gguf".len()];
        if let Some(part) = split_part(stem) {
            split += usize::from(part == "00001");
            continue;
        }
        let (Some(lfs), true) = (&f.lfs, plain(&f.rfilename, true) && size > 0) else { skipped += 1; continue };
        let range = quant_range(stem);
        let model = match &range {
            Some(r) => {
                let before = stem[..r.start].to_ascii_lowercase();
                let before = before.trim_end_matches(['-', '.', '_']);
                // "UD" marks Unsloth's own quants of the same model.
                format!("{}{}", before.strip_suffix("-ud").unwrap_or(before), stem[r.end..].to_ascii_lowercase())
            }
            None => stem.to_ascii_lowercase(),
        };
        let quant = range.map(|r| stem[r].to_ascii_uppercase());
        candidates.push(Candidate { file: &f.rfilename, size, digest: &lfs.sha256, quant, model });
    }
    if !found {
        return Err(Error::Work(NO_GGUF.into()));
    }

    candidates.sort_by_key(|c| (c.size, c.file));
    let mut sharing: HashMap<&str, usize> = HashMap::new();
    for quant in candidates.iter().filter_map(|c| c.quant.as_deref()) {
        *sharing.entry(quant).or_default() += 1;
    }
    // Hugging Face prefers the F16 projector; the others are close in size.
    let projector_bytes = projectors.iter().find(|(name, _)| name.contains("f16") && !name.contains("bf16"))
        .or(projectors.first()).map_or(0, |p| p.1);
    let info = repo.gguf.as_ref();
    let described = candidates.iter().find(|c| info.is_some_and(|i| i.file_size == Some(c.size)))
        .or(candidates.first()).map(|c| c.model.clone());

    let mut versions = Vec::new();
    for c in &candidates {
        let tag = match c.quant.as_deref() {
            Some(quant) if sharing[quant] == 1 && QUANT_TAGS.contains(&quant) => quant,
            _ => c.file,
        };
        if tag.len() > MAX_NAME {
            skipped += 1;
            continue;
        }
        versions.push(HfVersion {
            id: format!("hf.co/{}:{tag}", repo.id),
            file: c.file.into(),
            quant: c.quant.clone(),
            size_bytes: c.size + projector_bytes,
            digest: c.digest.into(),
            described: Some(&c.model) == described.as_ref(),
        });
    }
    if versions.is_empty() {
        let reason = if split > 0 {
            "This repo's GGUF files are split into several parts, which Ollama can't download. Look for a repo with single files."
        } else {
            "Ollama can't download this repo's GGUF files, because of the folders they are in or how they are named."
        };
        return Err(Error::Work(reason.into()));
    }
    let linked = named.and_then(|named| versions.iter().find(|v| {
        v.file.eq_ignore_ascii_case(named) || v.quant.as_deref().is_some_and(|q| q.eq_ignore_ascii_case(named))
    })).map(|v| v.id.clone());
    Ok(HfRepo {
        id: repo.id.clone(),
        downloads: repo.downloads,
        license: repo.tags.iter().find_map(|t| t.strip_prefix("license:")).map(str::to_owned),
        updated: repo.last_modified.clone(),
        params_b: info.and_then(|i| i.total).map(|n| n as f64 / 1e9),
        context_tokens: info.and_then(|i| i.context_length),
        versions,
        linked,
        projector_bytes,
        split,
        skipped,
    })
}

/// The repos in a list that hold a model that writes text and need no account.
fn read_list(repos: Vec<ApiRepo>) -> Vec<HfModel> {
    repos.into_iter().filter_map(|repo| {
        // Image and speech generators are published as GGUF too.
        let writes = matches!(repo.pipeline_tag.as_deref(), None | Some("text-generation" | "image-text-to-text" | "any-to-any"));
        let open = matches!(repo.gated, Value::Null | Value::Bool(false));
        let info = repo.gguf.filter(|i| i.architecture.is_some())?;
        (writes && open && valid_repo(&repo.id)).then(|| HfModel {
            id: repo.id,
            downloads: repo.downloads,
            updated: repo.last_modified,
            params_b: info.total.filter(|n| *n > 0).map(|n| n as f64 / 1e9),
            context_tokens: info.context_length,
        })
    }).collect()
}

/// The model a repo holds, so one published by several people is listed once.
/// Some publishers put the original owner in front: `Qwen_Qwen3-8B-GGUF`.
fn model_key(id: &str) -> String {
    let name = id.rsplit('/').next().unwrap_or(id).to_ascii_lowercase();
    let name = name.strip_suffix("gguf").map_or(name.as_str(), |n| n.trim_end_matches(['-', '_', '.']));
    name.split_once('_').map_or(name, |(_, model)| model).to_owned()
}

/// Reads one answer of the public API. `None` when it won't show it without an account.
async fn fetch(base: &str, url: reqwest::Url) -> Result<Option<Vec<u8>>> {
    let res = client(base)?.get(url).send().await
        .map_err(|_| Error::Work("Anchor couldn't reach Hugging Face. Check your internet connection and try again.".into()))?;
    match res.status().as_u16() {
        200 => {}
        // Hugging Face answers 401 for a repo that doesn't exist too.
        401 | 403 | 404 => return Ok(None),
        status => return Err(Error::Work(format!("Hugging Face answered with an error ({status}). Try again later."))),
    }
    let bytes = gguf::read_prefix(res, MAX_LISTING + 1).await?;
    if bytes.len() > MAX_LISTING {
        return Err(Error::Work("Hugging Face's answer is too long for Anchor to read.".into()));
    }
    Ok(Some(bytes))
}

/// A client that stays on `base` and Hugging Face's own download hosts.
fn client(base: &str) -> Result<reqwest::Client> {
    let base = reqwest::Url::parse(base).map_err(|e| Error::Work(e.to_string()))?;
    let allowed = move |url: &reqwest::Url| {
        url.origin() == base.origin()
            || (url.scheme() == "https" && url.host_str().is_some_and(|h| h.ends_with(".huggingface.co") || h.ends_with(".hf.co")))
    };
    gguf::client_builder()
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() <= 5 && allowed(attempt.url()) { attempt.follow() } else { attempt.error("unexpected redirect") }
        }))
        .build()
        .map_err(|e| Error::Http(e.to_string()))
}

impl Registry {
    /// Models on Hugging Face that match `query`, most downloaded first. Without
    /// one, popular models from a few established publishers.
    pub async fn hugging_face_models(&self, query: &str) -> Result<Vec<HfModel>> {
        self.hugging_face_models_at(HUB, query).await
    }

    /// Like [`hugging_face_models`](Self::hugging_face_models) but with an explicit address (e.g. tests).
    pub async fn hugging_face_models_at(&self, base: &str, query: &str) -> Result<Vec<HfModel>> {
        let list = |filter: &'static str, value: String, sort: &'static str| async move {
            let limit = LIST_SIZE.to_string();
            let mut params = vec![("filter", "gguf"), (filter, value.as_str()), ("sort", sort), ("limit", limit.as_str())];
            params.extend(["downloads", "lastModified", "gated", "pipeline_tag", "gguf"].map(|field| ("expand[]", field)));
            let url = reqwest::Url::parse_with_params(&format!("{base}/api/models"), params).map_err(|e| Error::Work(e.to_string()))?;
            let bytes = fetch(base, url).await?.ok_or_else(|| Error::Work("Hugging Face didn't share its list of models. Try again later.".into()))?;
            Ok::<_, Error>(read_list(serde_json::from_slice(&bytes)?))
        };
        let query: String = query.trim().chars().take(100).collect();
        if !query.is_empty() {
            return list("search", query, "downloads").await;
        }
        let lists = futures_util::future::try_join_all(PUBLISHERS.map(|p| list("author", p.into(), "trendingScore"))).await?;
        let mut models = lists.concat();
        models.sort_by_key(|m| std::cmp::Reverse(m.downloads));
        let mut seen = std::collections::HashSet::new();
        models.retain(|m| seen.insert(model_key(&m.id)));
        Ok(models)
    }

    /// What Ollama can download from the repo `input` names.
    pub async fn hugging_face_repo(&self, input: &str) -> Result<HfRepo> {
        self.hugging_face_repo_at(HUB, input).await
    }

    /// Like [`hugging_face_repo`](Self::hugging_face_repo) but with an explicit address (e.g. tests).
    pub async fn hugging_face_repo_at(&self, base: &str, input: &str) -> Result<HfRepo> {
        let Some((id, named)) = parse_input(input) else {
            return Err(Error::Work("That isn't a Hugging Face model link or name. It should look like owner/repo.".into()));
        };
        let url = reqwest::Url::parse(&format!("{base}/api/models/{id}?blobs=true")).map_err(|e| Error::Work(e.to_string()))?;
        let bytes = fetch(base, url).await?.ok_or_else(|| Error::Work(NO_ACCESS.into()))?;
        read_repo(&serde_json::from_slice(&bytes)?, named)
    }

    /// Architecture from one file's header, never its weights. Cached by content digest.
    pub async fn hugging_face_arch(&self, repo: &str, file: &str, digest: &str, now_ms: i64) -> Result<Option<ArchMeta>> {
        self.hugging_face_arch_at(HUB, repo, file, digest, now_ms).await
    }

    /// Like [`hugging_face_arch`](Self::hugging_face_arch) but with an explicit address (e.g. tests).
    pub async fn hugging_face_arch_at(&self, base: &str, repo: &str, file: &str, digest: &str, now_ms: i64) -> Result<Option<ArchMeta>> {
        if !valid_repo(repo) || !plain(file, true) || !file.to_ascii_lowercase().ends_with(".gguf") {
            return Err(Error::Work("That isn't a GGUF file in a Hugging Face repo.".into()));
        }
        let key = format!("hf.co/{repo}/{file}");
        if let Some(hit) = db::read_tag_arch(&self.connect()?, &key, digest)? {
            return Ok(hit);
        }
        let info = gguf::read_header(&client(base)?, &format!("{base}/{repo}/resolve/main/{file}"), file).await?;
        let arch = crate::ollama::details_from_info(&info).arch;
        let arch = (!arch.is_empty()).then_some(arch);
        db::write_tag_arch(&self.connect()?, &key, digest, arch.as_ref(), now_ms)?;
        Ok(arch)
    }
}
