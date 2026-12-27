use crate::{
    Access, App,
    changes::{self, Change, Impact, Problem},
};
use axum::Extension;
use axum::{Json, extract::State, http::StatusCode};
use rusqlite::OptionalExtension;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// Every agent is the Claude Code of the connected computer. Codex can follow.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    // Agents of an earlier version called the model from the server.
    #[default]
    #[serde(alias = "server")]
    Claude,
    Codex,
}
impl Provider {
    pub fn title(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
        }
    }
}

/// How much the model thinks. Claude Code takes the same names.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Effort {
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}
impl Effort {
    pub fn name(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Xhigh => "xhigh",
            Self::Max => "max",
        }
    }
}

/// The model and effort of one conversation. The model "default" and no
/// effort leave the choice to Claude Code.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Runtime {
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<Effort>,
}
pub(crate) const TABLES: &str = "CREATE TABLE IF NOT EXISTS default_agent(id INTEGER PRIMARY KEY CHECK(id=1),body TEXT NOT NULL);";

impl crate::store::Store {
    /// What an agent chose itself, and the default agent for the rest. All
    /// work without an agent of its own uses the default agent.
    pub(crate) fn runtime(&self, own: Option<&Agent>) -> rusqlite::Result<Runtime> {
        let saved = self
            .0
            .lock()
            .unwrap()
            .query_row("SELECT body FROM default_agent", [], |r| {
                r.get::<_, String>(0)
            })
            .optional()?;
        let mut runtime = match saved {
            Some(body) => serde_json::from_str(&body).map_err(|_| rusqlite::Error::InvalidQuery)?,
            None => Runtime {
                model: "default".into(),
                effort: None,
            },
        };
        if let Some(own) = own {
            if own.model != "default" {
                runtime.model = own.model.clone();
            }
            runtime.effort = own.effort.or(runtime.effort);
        }
        Ok(runtime)
    }
}
pub async fn save_default(
    State(app): State<App>,
    Json(input): Json<Runtime>,
) -> changes::Result<StatusCode> {
    if !valid_model(&input.model) {
        return Err(Problem::invalid("Enter a valid model ID."));
    }
    app.db.0.lock().unwrap().execute(
        "INSERT INTO default_agent VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
        [serde_json::to_string(&input).unwrap()],
    )?;
    Ok(StatusCode::NO_CONTENT)
}

/// An AI identity. No task, credentials, routing or publication authority.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Agent {
    #[serde(default)]
    pub provider: Provider,
    /// "default" follows the default agent, and so does a missing effort.
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<Effort>,
    pub expertise: String,
    // Empty grants read-only access. Directories include the trailing separator.
    pub draft_paths: Vec<String>,
    // Every file the project allows, instead of a list of directories.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub full_repository: bool,
}
pub(crate) fn valid_paths(dirs: &[String]) -> bool {
    let mut paths = HashSet::new();
    dirs.len() <= 32
        && dirs.iter().all(|path| {
            path.ends_with('/')
                && paths.insert(path)
                && crate::edits::safe_path(path.trim_end_matches('/'))
                && !path.ends_with("//")
        })
}

// It becomes a program argument, so it never starts with a dash.
fn valid_model(model: &str) -> bool {
    model
        .as_bytes()
        .first()
        .is_some_and(u8::is_ascii_alphanumeric)
        && model.len() <= 128
        && model
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}
impl Agent {
    fn valid(&self) -> bool {
        valid_model(&self.model)
            && !self.expertise.trim().is_empty()
            && self.expertise.len() <= 8000
            && !self.expertise.contains('\0')
            && valid_paths(&self.draft_paths)
            && (!self.full_repository || self.draft_paths.is_empty())
    }
    pub(crate) fn can_change(&self, path: &str) -> bool {
        if path.is_empty() {
            return self.full_repository || !self.draft_paths.is_empty();
        }
        self.full_repository || self.draft_paths.iter().any(|dir| path.starts_with(dir))
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Edit {
    pub id: Option<String>,
    pub(crate) version: i64,
    pub(crate) name: String,
    // Require an explicit delete so a missing field cannot remove an agent.
    agent: Option<Agent>,
    #[serde(default)]
    remove: bool,
}

pub async fn save(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Json(edit): Json<Edit>,
) -> changes::Result<StatusCode> {
    changes::direct(app, actor, Change::Agent(edit)).await
}
impl Edit {
    pub(crate) fn check_fields(&self) -> changes::Result<()> {
        if let Some(agent) = &self.agent
            && agent.provider == Provider::Codex
        {
            return Err(Problem::invalid(
                "Codex agents cannot run yet. Choose Claude Code.",
            ));
        }
        if self.name.is_empty()
            || self.name.len() > 100
            || self.name.trim() != self.name
            || self.name.chars().any(char::is_control)
            || !(0..i64::MAX).contains(&self.version)
            || self.id.is_none() != (self.version == 0)
            || self.remove != self.agent.is_none()
            || (self.remove && self.version == 0)
            || self.agent.as_ref().is_some_and(|a| !a.valid())
        {
            return Err(Problem::invalid(
                "Check the agent name, model, expertise and draft directories.",
            ));
        }
        Ok(())
    }

    pub(crate) fn write(
        &self,
        tx: &rusqlite::Transaction<'_>,
        impact: &mut Impact,
    ) -> changes::Result<()> {
        let body = self
            .agent
            .as_ref()
            .map(|a| serde_json::to_string(a).unwrap());
        if self.version == 0 {
            // Assistant plans reserve one server-generated id for all references
            // to this new Agent. Direct edits still allocate it here.
            let id = self
                .id
                .clone()
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            if tx.execute(
                "INSERT INTO agents VALUES(?,?,1,?) ON CONFLICT(name) DO NOTHING",
                params![id, self.name, body],
            )? == 0
            {
                return Err(Problem::conflict(
                    "That agent name is already in use or the agent has changed.",
                ));
            }
            if self.agent.as_ref().is_some_and(|a| a.can_change("")) {
                impact.separate("Grants the new Agent permission to draft code.");
            }
            return Ok(());
        }
        if let Some(id) = &self.id {
            let Some(old) = tx
                .query_row(
                    "SELECT body FROM agents WHERE id=? AND version=?",
                    params![id, self.version],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
            else {
                return Err(Problem::conflict(
                    "This agent changed or was removed. Reload it to continue.",
                ));
            };
            let old: Agent =
                serde_json::from_str(&old).map_err(|_| rusqlite::Error::InvalidQuery)?;
            if let Some(next) = &self.agent {
                if old.provider != next.provider {
                    impact.separate("Changes the Agent provider.");
                    impact.warnings.push(format!(
                        "Provider changes from {} to {}.",
                        old.provider.title(),
                        next.provider.title()
                    ));
                }
                if old.model != next.model {
                    impact.warnings.push(format!(
                        "Model changes from {} to {}.",
                        old.model, next.model
                    ));
                }
                if old.effort != next.effort {
                    let name = |e: Option<Effort>| e.map_or("default", Effort::name);
                    impact.warnings.push(format!(
                        "Reasoning changes from {} to {}.",
                        name(old.effort),
                        name(next.effort)
                    ));
                }
                let added = next
                    .draft_paths
                    .iter()
                    .filter(|p| !old.can_change(p))
                    .cloned()
                    .collect::<Vec<_>>();
                if next.full_repository && !old.full_repository {
                    impact.separate("Expands Agent draft permissions.");
                    impact.warnings.push(
                        "The Agent can change every file the project allows. Project restrictions still apply.".into(),
                    );
                }
                if !added.is_empty() {
                    impact.separate("Expands Agent draft permissions.");
                    impact.warnings.push(format!(
                        "Agent draft access expands to {}. Project restrictions still apply.",
                        added.join(", ")
                    ));
                }
            } else {
                impact.separate("Removes a shared Agent.");
                impact
                    .warnings
                    .push(format!("Remove the shared agent {}.", self.name));
            }
        }
        let n=match (&self.id,body) {
        (Some(id),Some(body))=>tx.execute("UPDATE OR IGNORE agents SET name=?,body=?,version=version+1 WHERE id=? AND version=?",params![self.name,body,id,self.version])?,
        (Some(id),None)=>tx.execute("DELETE FROM agents WHERE id=? AND version=? AND name=?",params![id,self.version,self.name])?,
        _=>return Err(Problem::invalid("Choose a valid agent change."))
    };
        if n == 0 {
            return Err(Problem::conflict(
                "That agent name is already in use or the agent has changed.",
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn an_agent_overrides_only_what_it_chooses() {
        let db =
            crate::store::Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        let used = |body: Option<&str>| {
            let own = body.map(|b| serde_json::from_str::<Agent>(b).unwrap());
            let r = db.runtime(own.as_ref()).unwrap();
            (r.model, r.effort)
        };
        assert_eq!(used(None), ("default".into(), None));
        db.0.lock()
            .unwrap()
            .execute(
                r#"INSERT INTO default_agent VALUES(1,'{"model":"opus","effort":"high"}')"#,
                [],
            )
            .unwrap();
        assert_eq!(used(None), ("opus".into(), Some(Effort::High)));
        // Agents saved before the effort existed follow it too.
        let old = r#"{"model":"default","expertise":"x","draftPaths":[]}"#;
        assert_eq!(used(Some(old)), ("opus".into(), Some(Effort::High)));
        let model = r#"{"model":"fable","expertise":"x","draftPaths":[]}"#;
        assert_eq!(used(Some(model)), ("fable".into(), Some(Effort::High)));
        let effort = r#"{"model":"default","effort":"low","expertise":"x","draftPaths":[]}"#;
        assert_eq!(used(Some(effort)), ("opus".into(), Some(Effort::Low)));
    }
    #[test]
    fn current_permissions_override_an_older_draft() {
        let db =
            crate::store::Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        db.0.lock()
            .unwrap()
            .execute("INSERT INTO projects(repo) VALUES('org/a')", [])
            .unwrap();
        assert!(db.check_draft_access("org/a", None, "src/file.rs").is_err());
        // Existing databases created before draft_policy had no row.
        db.0.lock()
            .unwrap()
            .execute("DELETE FROM draft_policy WHERE repo='org/a'", [])
            .unwrap();
        let body = r#"{"draftPaths":["src/"]}"#;
        db.0.lock()
            .unwrap()
            .execute("INSERT INTO agents VALUES('id','Editor',1,?)", [body])
            .unwrap();
        assert!(
            db.check_draft_access("org/a", Some("id"), "src/file.rs")
                .is_ok()
        );
        assert!(
            db.check_draft_access("org/a", Some("id"), "src2/file.rs")
                .is_err()
        );
        db.0.lock()
            .unwrap()
            .execute("INSERT INTO draft_policy VALUES('org/a',1,'[]')", [])
            .unwrap();
        assert!(
            db.check_draft_access("org/a", Some("id"), "src/file.rs")
                .is_err()
        );
        assert!(db.check_draft_access("org/a", None, "src/file.rs").is_err());
        db.0.lock()
            .unwrap()
            .execute("UPDATE draft_policy SET paths=NULL", [])
            .unwrap();
        db.0.lock()
            .unwrap()
            .execute("UPDATE agents SET body='{}'", [])
            .unwrap();
        assert!(
            db.check_draft_access("org/a", Some("id"), "src/file.rs")
                .is_err()
        );
        assert!(
            db.check_draft_access("org/a", Some("missing"), "src/file.rs")
                .is_err()
        );
    }
}
