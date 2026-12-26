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
    pub(crate) fn has_origin(&self) -> bool {
        self.origin.as_ref().is_some_and(|o| o.linked)
    }
    pub(crate) fn detach(&mut self) -> bool {
        self.origin.take().is_some_and(|o| o.linked)
    }
    pub fn model(&self) -> Option<String> {
        self.identity.as_ref().map(|a| a.config.model.clone())
    }
    pub fn has_required_actor(&self) -> bool {
        matches!(self.agent, StepKind::Read | StepKind::Write) == self.actor.is_some()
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
            self.criteria = source.criteria;
            self.outputs = source.outputs;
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

// A failed resolution rolls back all earlier workflow versions and the edit.
pub(crate) fn propagate(
    tx: &Transaction<'_>,
    impact: &mut crate::changes::Impact,
    agent: Option<&str>,
) -> crate::changes::Result<()> {
    use crate::changes::{Problem, Project};
    let mut profiles=tx.prepare("SELECT name,body FROM profiles WHERE body IS NOT NULL AND json_extract(body,'$.actor') IS NOT NULL ORDER BY name")?;
    for row in profiles.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
        let (name, body) = row?;
        let mut step: Step = serde_json::from_str(&body).map_err(|_| {
            Problem::conflict(format!("Saved step {name} has an unreadable definition."))
        })?;
        if !step.resolve(tx, false)? {
            return Err(Problem::conflict(format!(
                "Saved step {name} requires its linked agent and access to its draft path."
            )));
        }
        if agent.is_some() && step.actor.as_deref() == agent {
            impact.profiles.push(name);
        }
    }
    let latest=tx.prepare("SELECT repo,version,body FROM workflows w WHERE version=(SELECT max(version) FROM workflows WHERE repo=w.repo) ORDER BY repo")?
        .query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
    for (repo, version, body) in latest {
        let mut flow = decode(body).map_err(|_| {
            Problem::conflict(format!("The saved workflow in {repo} could not be read."))
        })?;
        let mut changed = Project {
            repo: repo.clone(),
            version: version + 1,
            steps: Vec::new(),
            trials: Vec::new(),
        };
        let previous = flow.clone();
        for step in &mut flow.steps {
            if !step.resolve(tx, false)? {
                return Err(Problem::conflict(format!(
                    "{repo} · {} requires its saved step, agent and draft permissions. Unlink it or adjust the scope first.",
                    step.name
                )));
            }
        }
        // Resolve every producer first. The consumer may precede it in the step list.
        for (old, step) in previous.steps.iter().zip(&flow.steps) {
            if serde_json::to_string(old).unwrap() != serde_json::to_string(step).unwrap()
                || previous.input_schemas(old) != flow.input_schemas(step)
            {
                changed.steps.push(step.name.clone());
                let key = super::trials::digest(tx, &repo, step, &flow)?;
                if key != super::trials::digest(tx,&repo,old,&previous)? && !tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM first_trials WHERE repo=? AND digest=? AND accepted IS NOT NULL)",
                    params![repo,key],|r|r.get::<_,bool>(0))? {
                    changed.trials.push(step.name.clone());
                }
                impact.dependencies.push(key);
            }
        }
        if !changed.steps.is_empty() {
            if !flow.valid() {
                return Err(Problem::conflict(format!(
                    "The edit would make the workflow in {repo} invalid."
                )));
            }
            tx.execute(
                "INSERT INTO workflows(repo,version,body) VALUES(?,?,?)",
                params![repo, version + 1, serde_json::to_string(&flow).unwrap()],
            )?;
            impact.project(tx, changed)?;
        }
    }
    Ok(())
}
