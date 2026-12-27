use crate::{
    Access, App,
    changes::{self, Change, Impact, Problem},
    subscriptions::Choice,
};
use axum::Extension;
use axum::{Json, extract::State, http::StatusCode};
use rusqlite::OptionalExtension;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// A shared requirement. Account selection belongs to an individual request.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    #[default]
    Server,
    Claude,
    Codex,
}
impl Provider {
    pub(crate) fn program(self) -> Option<crate::platform::subscription::Provider> {
        use crate::platform::subscription::Provider;
        match self {
            Self::Server => None,
            Self::Claude => Some(Provider::Claude),
            Self::Codex => Some(Provider::Codex),
        }
    }

    pub fn is_server(&self) -> bool {
        *self == Self::Server
    }

    pub fn title(self) -> &'static str {
        match self {
            Self::Server => "Server API",
            Self::Claude => "Claude subscription (Claude Code)",
            Self::Codex => "ChatGPT subscription (Codex)",
        }
    }
}

/// An AI identity. No task, credentials, routing or publication authority.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Agent {
    // Omission preserves old workflow digests and accepted first results.
    #[serde(default, skip_serializing_if = "Provider::is_server")]
    pub provider: Provider,
    pub model: String,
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

impl Agent {
    fn valid(&self) -> bool {
        self.model
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
            && self.model.len() <= 128
            && self
                .model
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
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
            && !agent.provider.is_server()
        {
            if !Choice::supported() {
                return Err(Problem::invalid(
                    "Personal subscriptions are available only on a local Mac. Choose Server API for a hosted workspace.",
                ));
            }
            if agent.provider == Provider::Codex && agent.can_change("") {
                return Err(Problem::invalid(
                    "Codex agents are read-only. Clear the draft directories, or choose Claude Code or Server API.",
                ));
            }
            if !Choice::valid_model(&agent.model) {
                return Err(Problem::invalid(
                    "Use a model ID supported by the selected program, or “default” to use its default model.",
                ));
            }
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

    /// Only returned IDs need verification against the server API.
    pub(crate) fn changed_model(
        &self,
        db: &rusqlite::Connection,
    ) -> changes::Result<Option<String>> {
        let Some(agent) = &self.agent else {
            return Ok(None);
        };
        if let Some(id) = &self.id {
            let old = db
                .query_row(
                    "SELECT body FROM agents WHERE id=? AND version=?",
                    params![id, self.version],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
                .ok_or_else(|| {
                    Problem::conflict("This agent changed or was removed. Reload it to continue.")
                })?;
            let old: Agent =
                serde_json::from_str(&old).map_err(|_| rusqlite::Error::InvalidQuery)?;
            if agent.provider == old.provider && agent.model == old.model {
                return Ok(None);
            }
        }
        // Never send a personal model ID or an account to the API validator.
        Ok(agent.provider.is_server().then(|| agent.model.clone()))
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

// This request carries only the selected model ID and provider authentication.
pub(crate) async fn check_model(model: &str) -> changes::Result<()> {
    if !available(model).await {
        return Err(Problem::upstream(
            "Cannot verify the model. Check its ID and your Anthropic connection.",
        ));
    }
    Ok(())
}

async fn available(model: &str) -> bool {
    use crate::review::{endpoint, read, setting};
    let Some(key) = setting("MERGEYARD_ANTHROPIC_KEY") else {
        return false;
    };
    let Ok(client) = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
    else {
        return false;
    };
    let request = client
        .get(format!(
            "{}/v1/models/{model}",
            endpoint("https://api.anthropic.com")
        ))
        .header("anthropic-version", "2023-06-01")
        .header("x-api-key", key);
    read(request, ("model", "Model unavailable"))
        .await
        .is_ok_and(|v| v["type"] == "model" && v["id"].as_str().is_some_and(|s| !s.is_empty()))
}

#[cfg(test)]
mod tests {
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
