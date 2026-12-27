use crate::store::Store;
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;

pub(crate) const MAX_FILES: usize = 100;
// Every file is stored once with its new content and, for review, the old one.
const MAX_BODY: usize = 24 * 1024 * 1024;
const MAX_REVIEW: usize = 512 * 1024;

/// A repository path that is safe to name in a commit. Permission is separate.
pub fn safe_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 1000
        && !path.chars().any(|c| c.is_control() || matches!(c,'\u{061c}'|'\u{200e}'|'\u{200f}'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
        && path.split('/').all(|part| {
            !matches!(part, "" | "." | "..") && !part.eq_ignore_ascii_case(".git")
        })
}
/// Files that run with repository secrets in GitHub Actions.
pub fn automation_path(path: &str) -> bool {
    let path = path.to_ascii_lowercase();
    path.starts_with(".github/workflows/") || path.starts_with(".github/actions/")
}

/// One replacement, as stored by earlier versions. Pending drafts still use it.
#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub struct TextEdit {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
    pub path: String,
    pub before: String,
    pub after: String,
    pub source: String,
}
/// The complete new state of one file, collected by the engine from the VM.
#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub struct FileEdit {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
    pub path: String,
    pub mode: String,
    /// Git blob before this change. None adds the file.
    pub base: Option<String>,
    /// Base64. None deletes the file.
    pub content: Option<String>,
    /// Base64 of the previous text for review only. Large files omit it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
}
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum Edit {
    Text(TextEdit),
    File(FileEdit),
}
impl Edit {
    pub fn path(&self) -> &str {
        match self {
            Self::Text(e) => &e.path,
            Self::File(e) => &e.path,
        }
    }
    pub fn actor(&self) -> Option<&str> {
        match self {
            Self::Text(e) => e.actor.as_deref(),
            Self::File(e) => e.actor.as_deref(),
        }
    }
}
impl FileEdit {
    pub fn bytes(&self) -> Result<Option<Vec<u8>>, &'static str> {
        self.content
            .as_ref()
            .map(|c| {
                STANDARD
                    .decode(c)
                    .map_err(|_| "Invalid file in the change.")
            })
            .transpose()
    }
}
/// The object ID Git gives this content.
pub fn blob_id(data: &[u8]) -> String {
    use ring::digest::{Context, SHA1_FOR_LEGACY_USE_ONLY};
    let mut hash = Context::new(&SHA1_FOR_LEGACY_USE_ONLY);
    hash.update(format!("blob {}\0", data.len()).as_bytes());
    hash.update(data);
    hash.finish()
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
/// Input for the guest. Review copies stay on the host.
pub fn guest_changes(edits: &[Edit]) -> Result<Vec<u8>, String> {
    let list = edits
        .iter()
        .map(|e| match e {
            Edit::Text(e) => json!(e),
            Edit::File(e) => {
                json!({"path":e.path,"mode":e.mode,"base":e.base,"content":e.content})
            }
        })
        .collect::<Vec<_>>();
    serde_json::to_vec(&list).map_err(|_| "Invalid change set".into())
}
fn shown(data: Option<&str>) -> (Option<String>, bool) {
    let Some(raw) = data.and_then(|d| STANDARD.decode(d).ok()) else {
        return (None, data.is_none());
    };
    if raw.len() > MAX_REVIEW || raw.contains(&0) {
        return (None, false);
    }
    match String::from_utf8(raw) {
        Ok(text) => (Some(text), true),
        Err(_) => (None, false),
    }
}
fn test_path(path: &str) -> bool {
    let (dirs, name) = path.rsplit_once('/').unwrap_or(("", path));
    let stem = name.split('.').next().unwrap_or(name);
    dirs.to_ascii_lowercase().split('/').any(|d| {
        matches!(d, "test" | "tests" | "__tests__" | "spec" | "specs") || d.ends_with(".tests")
    }) || ["Test", "Tests", "_test", "_spec"]
        .iter()
        .any(|end| stem.ends_with(end))
        || stem.starts_with("test_")
        || name.contains(".test.")
        || name.contains(".spec.")
}
/// One entry per file for review, folding the edits of successive steps.
pub fn review(edits: &[Edit]) -> Vec<Value> {
    let mut files = Vec::<FileEdit>::new();
    let mut index = HashMap::new();
    let mut out = Vec::new();
    for edit in edits {
        match edit {
            Edit::Text(e) => out.push(json!({"path":e.path,"status":"modified","before":e.before,
                "after":e.after,"partial":true,"test":test_path(&e.path)})),
            Edit::File(e) => match index.get(&e.path) {
                Some(&at) => {
                    let last: &mut FileEdit = &mut files[at];
                    last.content = e.content.clone();
                    last.mode = e.mode.clone();
                }
                None => {
                    index.insert(e.path.clone(), files.len());
                    files.push(e.clone());
                }
            },
        }
    }
    for e in files {
        let unchanged = match (&e.base, e.bytes()) {
            (None, Ok(None)) => true,
            (Some(base), Ok(Some(data))) => *base == blob_id(&data),
            _ => false,
        };
        let (before, old_text) = shown(e.before.as_deref());
        let (after, new_text) = shown(e.content.as_deref());
        // A missing review copy of an existing file is not an empty file.
        let old_text = old_text && (e.base.is_none() || before.is_some());
        out.push(json!({"path":e.path,
            "status":if e.base.is_none(){"added"}else if e.content.is_none(){"deleted"}else{"modified"},
            "executable":e.mode=="100755","modeOnly":unchanged,
            "before":before,"after":after,"text":old_text && new_text,"test":test_path(&e.path)}));
    }
    out
}

pub(crate) fn check_access(
    db: &rusqlite::Connection,
    repo: &str,
    actor: Option<&str>,
    path: &str,
) -> Result<(), &'static str> {
    if !safe_path(path) {
        return Err("Invalid file path.");
    }
    if automation_path(path) && !crate::projects::allows_automation(db, repo).unwrap_or(false) {
        return Err(
            "This project does not allow changes to GitHub Actions files. An administrator can allow them in Projects.",
        );
    }
    if !crate::projects::allows_draft(db, repo, path).unwrap_or(false) {
        return Err(
            "This project no longer allows drafts for the selected file. Check Draft access in Projects.",
        );
    }
    if let Some(id) = actor {
        let permitted=db.query_row(
              "SELECT EXISTS(SELECT 1 FROM agents a WHERE a.id=?1 AND (json_extract(a.body,'$.fullRepository')=1
                 OR EXISTS(SELECT 1 FROM json_each(a.body,'$.draftPaths') d WHERE instr(?2,d.value)=1)))",
              params![id,path],|row|row.get::<_,bool>(0)).unwrap_or(false);
        if !permitted {
            return Err("This agent no longer has draft access to the selected file.");
        }
    }
    Ok(())
}
/// Without a selected file the agent works in the area it is allowed to change.
/// Each file is checked again when the change is submitted.
pub(crate) fn check_step(
    db: &rusqlite::Connection,
    repo: &str,
    actor: Option<&str>,
    path: &str,
) -> Result<(), &'static str> {
    if !path.is_empty() {
        return check_access(db, repo, actor, path);
    }
    if !crate::projects::allows_step(db, repo, path).unwrap_or(false) {
        return Err("This project does not allow code changes. Check Draft access in Projects.");
    }
    let permitted = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM agents WHERE id=?1 AND (json_extract(body,'$.fullRepository')=1
               OR json_array_length(body,'$.draftPaths')>0))",
            [actor],
            |row| row.get::<_, bool>(0),
        )
        .unwrap_or(false);
    if !permitted {
        return Err("This agent is read-only. Allow directories or the full repository in Agents.");
    }
    Ok(())
}
impl Store {
    pub fn check_draft_access(
        &self,
        repo: &str,
        actor: Option<&str>,
        path: &str,
    ) -> Result<(), &'static str> {
        check_access(&self.0.lock().unwrap(), repo, actor, path)
    }
    pub fn check_draft(&self, repo: &str, edits: &[Edit]) -> Result<(), &'static str> {
        for e in edits {
            self.check_draft_access(repo, e.actor(), e.path())?
        }
        Ok(())
    }

    pub fn inherited_edits(&self, id: i64) -> Result<Vec<Edit>, String> {
        let body=self.0.lock().unwrap().query_row(
          "SELECT d.body FROM bindings b LEFT JOIN parallel_branches branch ON branch.root=b.run
           JOIN runs p ON p.id=coalesce(b.parent,branch.fork) JOIN drafts d ON d.run=p.id JOIN runs r ON r.id=b.run
           WHERE b.run=? AND (p.state='Done' OR (p.state='Waiting' AND p.id=branch.fork))
           AND p.sha=r.sha AND p.repo=r.repo AND p.number=r.number",
          [id],|r|r.get::<_,String>(0)).optional().map_err(|_|"Cannot load prior changes")?;
        match body {
            Some(body) => serde_json::from_str(&body).map_err(|_| "Invalid saved changes".into()),
            None => Ok(Vec::new()),
        }
    }
    pub fn save_edits(&self, id: i64, edits: &[Edit]) -> Result<(), String> {
        if edits.is_empty() {
            return Ok(());
        }
        let body = serde_json::to_string(edits).map_err(|_| "Invalid edits")?;
        if body.len() > MAX_BODY {
            return Err("The combined changes of these steps are too large.".into());
        }
        self.0
            .lock()
            .unwrap()
            .execute(
                "INSERT OR REPLACE INTO drafts(run,body) VALUES(?,?)",
                params![id, body],
            )
            .map_err(|_| "Cannot save draft")?;
        Ok(())
    }
}
pub fn fingerprint(text: &str) -> String {
    use ring::digest::{SHA256, digest};
    digest(&SHA256, text.replace("\r\n", "\n").as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
pub(crate) fn fits(body: &str) -> bool {
    body.len() <= MAX_BODY
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn paths_stay_inside_the_repository_and_actions_files_are_separate() {
        for file in [
            "",
            "../a.cs",
            "/etc/test.py",
            "./foo.js",
            "x/../y.cs",
            "a//b",
            "src/.git/config",
            ".GIT/hooks/post-commit",
            "a\nb",
            "a\u{202e}b",
        ] {
            assert!(!safe_path(file), "{file:?}")
        }
        for file in [
            "src/customer/Price.cs",
            ".env.example",
            "Dockerfile",
            "docs/ölçüm notu.md",
        ] {
            assert!(safe_path(file), "{file:?}")
        }
        assert!(automation_path(".github/Workflows/ci.yml"));
        assert!(!automation_path(".github/CODEOWNERS"));
    }
    #[test]
    fn stored_replacements_and_files_share_one_draft() {
        let raw = r#"[{"path":"a.cs","before":"old","after":"new","source":"x"},
            {"path":"b.txt","mode":"100644","base":null,"content":"aGk="},
            {"path":"b.txt","mode":"100755","base":"y","content":"aG8="},
            {"path":"c.txt","mode":"000000","base":"z","content":null,"before":"YQ=="}]"#;
        let edits: Vec<Edit> = serde_json::from_str(raw).unwrap();
        assert!(matches!(edits[0], Edit::Text(_)) && matches!(edits[1], Edit::File(_)));
        let list = review(&edits);
        assert_eq!(list.len(), 3);
        assert_eq!(
            (
                list[1]["status"].as_str(),
                list[1]["after"].as_str(),
                list[1]["executable"].as_bool()
            ),
            (Some("added"), Some("ho"), Some(true))
        );
        assert_eq!(
            (list[2]["status"].as_str(), list[2]["before"].as_str()),
            (Some("deleted"), Some("a"))
        );
        let guest = String::from_utf8(guest_changes(&edits).unwrap()).unwrap();
        assert!(guest.contains("\"base\":null") && !guest.contains("YQ=="));
        // Known value from git hash-object.
        assert_eq!(
            blob_id(b"hello\n"),
            "ce013625030ba8dba906f756967f9e9ca394464a"
        );
    }
}
