use crate::App;
use axum::{Json, extract::State, http::StatusCode};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// An AI identity. No task, credentials, routing or publication authority.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Agent {
    pub model: String,
    pub expertise: String,
    // Empty grants read-only access. Directories include the trailing separator.
    pub draft_paths: Vec<String>,
}
impl Agent {
    fn valid(&self) -> bool {
        let mut paths = HashSet::new();
        !self.model.is_empty()
            && self.model.len() <= 128
            && self
                .model
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
            && !self.expertise.trim().is_empty()
            && self.expertise.len() <= 8000
            && !self.expertise.contains('\0')
            && self.draft_paths.len() <= 32
            && self.draft_paths.iter().all(|path| {
                path.ends_with('/')
                    && paths.insert(path)
                    && crate::edits::source_path(&format!("{path}file.rs"))
            })
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Edit {
    id: Option<String>,
    version: i64,
    name: String,
    // Require an explicit delete so a missing field cannot remove an agent.
    agent: Option<Agent>,
    #[serde(default)]
    remove: bool,
}

pub async fn save(State(app): State<App>, Json(edit): Json<Edit>) -> StatusCode {
    if edit.name.is_empty()
        || edit.name.len() > 100
        || edit.name.trim() != edit.name
        || edit.name.chars().any(char::is_control)
        || !(0..i64::MAX).contains(&edit.version)
        || edit.id.is_none() != (edit.version == 0)
        || edit.remove != edit.agent.is_none()
        || (edit.remove && edit.version == 0)
        || edit.agent.as_ref().is_some_and(|a| !a.valid())
    {
        return StatusCode::BAD_REQUEST;
    }
    let body = edit.agent.map(|a| serde_json::to_string(&a).unwrap());
    let write = || -> rusqlite::Result<usize> {
        let mut conn = app.db.0.lock().unwrap();
        let tx = conn.transaction()?;
        let n=match (edit.id,body) {
            (None,Some(body))=>tx.execute("INSERT INTO agents VALUES(?,?,1,?) ON CONFLICT(name) DO NOTHING", params![uuid::Uuid::new_v4().to_string(),edit.name,body])?,
            (Some(id),Some(body))=>tx.execute("UPDATE OR IGNORE agents SET name=?,body=?,version=version+1 WHERE id=? AND version=?",params![edit.name,body,id,edit.version])?,
            (Some(id),None)=>tx.execute("DELETE FROM agents WHERE id=? AND version=? AND name=?",params![id,edit.version,edit.name])?,
            _=>return Err(rusqlite::Error::InvalidQuery)
        };
        if n > 0 {
            tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
        }
        tx.commit()?;
        Ok(n)
    };
    match write() {
        Ok(1) => StatusCode::NO_CONTENT,
        Ok(_) => StatusCode::CONFLICT,
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
}
