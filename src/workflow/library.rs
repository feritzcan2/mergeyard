// Materialize shared settings when saving. Existing bindings keep their version.
// Clients can select an identity, but never supply its model or permissions.
use super::{Step, StepKind, decode};
use crate::agents::Agent;
use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Identity {
    pub name: String,
    pub version: i64,
    pub config: Agent,
}
impl Step {
    pub fn model(&self) -> Option<String> {
        self.identity.as_ref().map(|a| a.config.model.clone())
    }
    pub fn prompt(&self, contract: &str) -> String {
        let role = self
            .identity
            .as_ref()
            .map_or("", |a| a.config.expertise.as_str());
        format!("{contract}\nExpertise: {role}\nTask: {}", self.instructions)
    }
    pub(super) fn resolve(&mut self, tx: &Transaction<'_>, saving: bool) -> rusqlite::Result<bool> {
        if let Some(origin) = self.origin.as_mut().filter(|o| o.linked) {
            let row = tx
                .query_row(
                    "SELECT version,body FROM profiles WHERE name=? AND body IS NOT NULL",
                    [&origin.name],
                    |r| Ok((r.get::<_, u32>(0)?, r.get::<_, String>(1)?)),
                )
                .optional()?;
            let Some((version, body)) = row else {
                return Ok(false);
            };
            if saving && origin.version != version {
                return Ok(false);
            }
            let source: Step =
                serde_json::from_str(&body).map_err(|_| rusqlite::Error::InvalidQuery)?;
            if self.agent != source.agent {
                return Ok(false);
            }
            origin.version = version;
            self.actor = source.actor;
            self.instructions = source.instructions;
            // Source files and build targets belong to the repository.
            self.exclusive = source.exclusive;
        }
        self.identity = None;
        if let Some(id) = &self.actor {
            if !matches!(self.agent, StepKind::Read | StepKind::Write) {
                return Ok(false);
            }
            let row = tx
                .query_row(
                    "SELECT name,version,body FROM agents WHERE id=?",
                    [id],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, i64>(1)?,
                            r.get::<_, String>(2)?,
                        ))
                    },
                )
                .optional()?;
            let Some((name, version, body)) = row else {
                return Ok(false);
            };
            let config: Agent =
                serde_json::from_str(&body).map_err(|_| rusqlite::Error::InvalidQuery)?;
            if self.agent == StepKind::Write
                && !config
                    .draft_paths
                    .iter()
                    .any(|dir| self.path.starts_with(dir))
            {
                return Ok(false);
            }
            self.identity = Some(Identity {
                name,
                version,
                config,
            });
        }
        Ok(true)
    }
}

// One transaction for the library and every affected project. Returning false
// causes the caller to roll back, including any earlier project in the loop.
pub(crate) fn propagate(tx: &Transaction<'_>) -> rusqlite::Result<bool> {
    let mut profiles=tx.prepare("SELECT body FROM profiles WHERE body IS NOT NULL AND json_extract(body,'$.actor') IS NOT NULL")?;
    for body in profiles.query_map([], |r| r.get::<_, String>(0))? {
        let mut step: Step =
            serde_json::from_str(&body?).map_err(|_| rusqlite::Error::InvalidQuery)?;
        if !step.resolve(tx, false)? {
            return Ok(false);
        }
    }
    let latest=tx.prepare("SELECT repo,version,body FROM workflows w WHERE version=(SELECT max(version) FROM workflows WHERE repo=w.repo)")?
        .query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
    for (repo, version, body) in latest {
        let mut flow = decode(body)?;
        let before = serde_json::to_string(&flow).unwrap();
        for step in &mut flow.steps {
            if !step.resolve(tx, false)? {
                return Ok(false);
            }
        }
        let next = serde_json::to_string(&flow).unwrap();
        if next != before {
            if !flow.valid() {
                return Ok(false);
            }
            tx.execute(
                "INSERT INTO workflows(repo,version,body) VALUES(?,?,?)",
                params![repo, version + 1, next],
            )?;
        }
    }
    Ok(true)
}
