// Materialize shared settings when saving. Existing bindings keep their version.
// Clients can select an identity, but never supply its model or permissions.
use super::{Step, StepKind, decode, subflows};
use crate::{agents::Agent, changes::Problem};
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
        matches!(self.kind, StepKind::Read | StepKind::Write) == self.actor.is_some()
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
            if self.kind != source.kind {
                return Ok(false);
            }
            origin.version = version;
            self.actor = source.actor;
            self.instructions = source.instructions;
            self.criteria = source.criteria;
            self.labels = source.labels;
            self.time_limit = source.time_limit;
            self.token_limit = source.token_limit;
            self.start = source.start;
            self.outputs = source.outputs;
            // Source files belong to the repository.
            self.exclusive = source.exclusive;
        }
        self.identity = None;
        if let Some(id) = &self.actor {
            if !matches!(self.kind, StepKind::Read | StepKind::Write) {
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
            if self.kind == StepKind::Write
                && (config.provider == crate::agents::Provider::Codex
                    || !config.can_change(&self.path))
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
    use crate::changes::Project;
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
    subflows::refresh_definitions(tx, impact)?;
    let latest=tx.prepare("SELECT repo,version,body FROM workflows w WHERE version=(SELECT max(version) FROM workflows WHERE repo=w.repo) ORDER BY repo")?
        .query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
    for (repo, version, body) in latest {
        let mut flow = decode(body).map_err(|_| {
            Problem::conflict(format!("The saved workflow in {repo} could not be read."))
        })?;
        let mut changed = Project {
            repo: repo.clone(),
            version: version
                .checked_add(1)
                .ok_or_else(|| Problem::conflict("Workflow version limit reached."))?,
            steps: Vec::new(),
            trials: Vec::new(),
        };
        let previous = flow.clone();
        subflows::refresh_instances(tx, &mut flow)?;
        for step in &mut flow.steps {
            if !step.resolve(tx, false)? {
                return Err(Problem::conflict(format!(
                    "{repo} · {} requires its saved step, agent and draft permissions. Unlink it or adjust the scope first.",
                    step.name
                )));
            }
        }
        // Resolve every producer first. The consumer may precede it in the step list.
        for step in &flow.steps {
            let old = previous.find(&step.id);
            if old.is_some_and(|s| {
                serde_json::json!(s) == serde_json::json!(step)
                    && previous.input_schemas(s) == flow.input_schemas(step)
            }) {
                continue;
            }
            changed.steps.push(step.name.clone());
            let key = super::trials::digest(tx, &repo, step, &flow)?;
            let previous_key = old
                .map(|s| super::trials::digest(tx, &repo, s, &previous))
                .transpose()?;
            if super::trials::requires_trial(step,false,false)
                && previous_key.as_ref() != Some(&key)
                && !tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM first_trials WHERE repo=? AND digest=? AND accepted IS NOT NULL)",
                    params![repo, key], |r| r.get::<_, bool>(0),
                )?
            {
                changed.trials.push(step.name.clone());
            }
            impact.dependencies.push(key);
        }
        for old in &previous.steps {
            if flow.find(&old.id).is_none() {
                changed.steps.push(format!("Remove {}", old.name));
            }
        }
        if !changed.steps.is_empty() {
            if !flow.valid() {
                return Err(Problem::conflict(format!(
                    "The edit would make the workflow in {repo} invalid."
                )));
            }
            if super::save_in(tx, &repo, version, &mut flow)? != 1 {
                return Err(Problem::conflict(format!(
                    "The edit conflicts with the workflow or draft permissions in {repo}."
                )));
            }
            for warning in flow.new_approval_warnings(Some(&previous)) {
                impact.warnings.push(format!("{repo} · {warning}"));
            }
            impact.project(tx, changed)?;
        }
    }
    Ok(())
}
