//! A call expands at save time. Execution never follows a mutable definition.
//! Only the entry carries the caller's exits and selected previous results.
use super::{Flow, Step, StepKind, decode, valid_id};
use crate::changes::{Impact, Problem, Result};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::json;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Link {
    pub name: String,
    pub version: i64,
    pub instance: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub yes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub no: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub inputs: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Edit {
    pub name: String,
    pub version: i64,
    // Removing a definition requires an explicit null and the current version.
    #[serde(deserialize_with = "Option::deserialize")]
    pub flow: Option<Flow>,
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.trim() == name
        && name.len() <= 100
        && !name.chars().any(char::is_control)
}

fn shape(flow: &Flow) -> Result<()> {
    if !(1..=32).contains(&flow.steps.len())
        || flow.find(&flow.entry).is_none()
        || !flow.triggers.is_empty()
        || !flow.merged.is_empty()
    {
        return Err(Problem::invalid(
            "A subflow needs 1–32 steps, one local entry and no other triggers.",
        ));
    }
    if flow.steps.iter().any(|s| s.subflow.is_some()) {
        return Err(Problem::invalid(
            "Subflows cannot contain other subflows. Detach the inner call first.",
        ));
    }
    Ok(())
}

fn resolve(tx: &Transaction<'_>, name: &str, flow: &mut Flow, saving: bool) -> Result<()> {
    shape(flow)?;
    for s in &mut flow.steps {
        if !s.resolve(tx, saving)? || !s.has_required_actor() {
            return Err(Problem::conflict(format!(
                "Subflow “{name}” needs the saved step, agent and permissions selected for “{}”.",
                s.name
            )));
        }
    }
    flow.validate()
}

impl Edit {
    pub(crate) fn normalize(&mut self) -> Result<()> {
        if !valid_name(&self.name)
            || !(0..i64::MAX).contains(&self.version)
            || (self.version == 0 && self.flow.is_none())
        {
            return Err(Problem::invalid(
                "Check the subflow name, version and definition.",
            ));
        }
        if let Some(flow) = &self.flow {
            shape(flow)?;
            if flow.steps.iter().any(|s| s.identity.is_some()) {
                return Err(Problem::invalid("Choose each subflow agent by reference."));
            }
            // Saved steps may supply an output schema referenced by a condition.
            // Resolve those references in the transaction before checking rules.
            if !flow.steps.iter().any(Step::has_origin) {
                flow.validate()?;
            }
        }
        Ok(())
    }

    pub(crate) fn write(&mut self, tx: &Transaction<'_>, impact: &mut Impact) -> Result<()> {
        let body = if let Some(flow) = &mut self.flow {
            resolve(tx, &self.name, flow, true)?;
            super::outputs::check_names(&flow.steps)?;
            let body = serde_json::to_string(flow).unwrap();
            impact.dependencies.push(crate::changes::fingerprint(&body));
            // The same reviewed edit is resolved again during application.
            for s in &mut flow.steps {
                s.identity = None;
            }
            Some(body)
        } else {
            impact
                .warnings
                .push(format!("Remove shared subflow “{}”.", self.name));
            None
        };
        let n = if self.version == 0 {
            tx.execute(
                "INSERT INTO subflows(name,version,body) VALUES(?,1,?)
                ON CONFLICT(name) DO UPDATE SET body=excluded.body,version=version+1
                WHERE body IS NULL AND version<?",
                params![self.name, body, i64::MAX],
            )?
        } else {
            tx.execute(
                "UPDATE subflows SET version=version+1,body=? WHERE name=? AND version=? AND body IS NOT NULL",
                params![body, self.name, self.version],
            )?
        };
        if n == 0 {
            return Err(Problem::conflict(
                "That subflow name is in use, or the definition changed. Reload it to continue.",
            ));
        }
        Ok(())
    }
}

fn load(db: &Connection, name: &str) -> Result<(i64, Flow)> {
    let (version, body) = db
        .query_row(
            "SELECT version,body FROM subflows WHERE name=? AND body IS NOT NULL",
            [name],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| {
            Problem::conflict(format!(
                "Subflow “{name}” is unavailable. Detach every linked call before removing it."
            ))
        })?;
    let flow = decode(body)?;
    shape(&flow)?;
    Ok((version, flow))
}

pub(crate) fn definition(db: &Connection, name: &str) -> Result<(i64, Flow)> {
    let (version, mut flow) = load(db, name)?;
    for step in &mut flow.steps {
        step.identity = None;
    }
    Ok((version, flow))
}

pub(crate) fn expand(
    db: &Connection,
    name: &str,
    instance: &str,
    yes: Option<String>,
    no: Option<String>,
    inputs: Vec<String>,
) -> Result<Vec<Step>> {
    let (version, flow) = definition(db, name)?;
    let link = Link {
        name: name.into(),
        version,
        instance: instance.into(),
        source: flow.entry.clone(),
        yes,
        no,
        inputs,
    };
    instantiate(flow, &link)
}

fn instantiate(mut flow: Flow, link: &Link) -> Result<Vec<Step>> {
    if !valid_id(&link.instance) {
        return Err(Problem::invalid("Choose a valid subflow call ID."));
    }
    // A branch End means arrive at its own join, not leave the subflow.
    let internal = flow
        .parallel_layout()?
        .into_iter()
        .filter_map(|(id, scope)| scope.map(|_| id.to_owned()))
        .collect::<std::collections::HashSet<_>>();
    let rename = |id: &str| {
        if id == flow.entry {
            link.instance.clone()
        } else {
            format!("{}__{id}", link.instance)
        }
    };
    let mut used_yes = link.yes.is_none();
    let mut used_no = link.no.is_none();
    for step in &mut flow.steps {
        let entry = step.id == flow.entry;
        let id = rename(&step.id);
        if !valid_id(&id) {
            return Err(Problem::invalid(
                "Shorten the subflow call or step ID. Expanded IDs can have up to 64 characters.",
            ));
        }
        if link.yes.as_ref() == Some(&id) || link.no.as_ref() == Some(&id) {
            return Err(Problem::invalid(
                "A subflow exit must lead outside its own call.",
            ));
        }
        let terminal = internal.contains(&step.id)
            || matches!(step.kind, StepKind::Parallel | StepKind::Notify);
        for id in step.branches.iter_mut().chain(&mut step.join) {
            *id = rename(id);
        }
        if let Some(target) = &mut step.yes {
            *target = rename(target);
        } else if !terminal {
            step.yes.clone_from(&link.yes);
            used_yes = true;
        }
        if let Some(target) = &mut step.no {
            *target = rename(target);
        } else if !terminal && step.kind != StepKind::Wait {
            step.no.clone_from(&link.no);
            used_no = true;
        }
        if let Some(retry) = &mut step.retry {
            retry.target = rename(&retry.target);
        }
        if let Some(condition) = &mut step.condition {
            for source in condition.sources_mut() {
                *source = rename(source);
            }
        }
        for source in &mut step.inputs {
            *source = rename(source);
        }
        if entry {
            if !link.inputs.is_empty()
                && !matches!(
                    step.kind,
                    StepKind::Read | StepKind::Write | StepKind::Notify
                )
            {
                return Err(Problem::invalid(
                    "Only a subflow that starts with an AI or message step can accept previous results.",
                ));
            }
            step.inputs.extend(link.inputs.iter().cloned());
        }
        step.subflow = Some(Link {
            name: link.name.clone(),
            version: link.version,
            instance: link.instance.clone(),
            source: std::mem::replace(&mut step.id, id),
            yes: if entry { link.yes.clone() } else { None },
            no: if entry { link.no.clone() } else { None },
            inputs: if entry {
                link.inputs.clone()
            } else {
                Vec::new()
            },
        });
    }
    if !used_yes || !used_no {
        return Err(Problem::invalid(format!(
            "Subflow “{}” has no open {} exit.",
            link.name,
            if !used_yes { "Yes" } else { "No" }
        )));
    }
    flow.steps.sort_by_key(|s| s.id != link.instance);
    Ok(flow.steps)
}

pub(crate) fn detach(flow: &mut Flow, step_id: &str) -> bool {
    let Some(instance) = flow
        .find(step_id)
        .and_then(|s| s.subflow.as_ref())
        .map(|link| link.instance.clone())
    else {
        return false;
    };
    for step in &mut flow.steps {
        if step
            .subflow
            .as_ref()
            .is_some_and(|link| link.instance == instance)
        {
            step.subflow = None;
        }
    }
    true
}

fn calls(flow: &Flow) -> impl Iterator<Item = &Link> {
    flow.steps
        .iter()
        .filter_map(|s| s.subflow.as_ref().filter(|l| l.instance == s.id))
}

pub(super) fn validate_links(flow: &Flow) -> Result<()> {
    for s in &flow.steps {
        let Some(link) = &s.subflow else { continue };
        let invalid = || {
            Problem::invalid(format!(
                "Check subflow “{}” and its entry. Change the shared definition or detach this call first.",
                link.name
            ))
        };
        let entry = flow
            .find(&link.instance)
            .and_then(|s| s.subflow.as_ref())
            .ok_or_else(invalid)?;
        if !valid_name(&link.name)
            || link.version < 1
            || !valid_id(&link.source)
            || entry.instance != link.instance
            || entry.name != link.name
            || entry.version != link.version
        {
            return Err(invalid());
        }
        if s.id != link.instance {
            if s.id != format!("{}__{}", link.instance, link.source)
                || entry.source == link.source
                || link.yes.is_some()
                || link.no.is_some()
                || !link.inputs.is_empty()
            {
                return Err(invalid());
            }
            // Outside references may consume a member's result but not skip the entry.
            if flow.entries().any(|id| id == s.id)
                || flow.steps.iter().any(|other| {
                    other
                        .subflow
                        .as_ref()
                        .is_none_or(|l| l.instance != link.instance)
                        && other.routes().any(|id| id == s.id)
                })
            {
                return Err(Problem::invalid(format!(
                    "Use entry “{1}” for all paths into subflow “{0}”.",
                    link.name, link.instance
                )));
            }
        }
    }
    Ok(())
}

// The public workflow shape is expanded for inspection. Recreate each call
// from the local definition before trusting any of its settings or members.
pub(crate) fn verify(db: &Connection, flow: &Flow) -> Result<()> {
    validate_links(flow)?;
    for link in calls(flow) {
        let (version, definition) = load(db, &link.name)?;
        if version != link.version {
            return Err(Problem::conflict(format!(
                "Subflow “{}” changed. Reload this workflow to use version {version}.",
                link.name
            )));
        }
        let expected = instantiate(definition, link)?;
        let mismatch = || {
            Problem::invalid(format!(
                "Call “{}” does not match shared subflow “{}”. Edit the definition or detach this call first.",
                link.instance, link.name
            ))
        };
        if expected.len()
            != flow
                .steps
                .iter()
                .filter(|s| {
                    s.subflow
                        .as_ref()
                        .is_some_and(|l| l.instance == link.instance)
                })
                .count()
        {
            return Err(mismatch());
        }
        for mut canonical in expected {
            let actual = flow.find(&canonical.id).ok_or_else(mismatch)?;
            // Assistant drafts omit resolved identities. Snapshots include them.
            if actual.identity.is_none() {
                canonical.identity = None;
            }
            if json!(canonical) != json!(actual) {
                return Err(mismatch());
            }
        }
    }
    Ok(())
}

// Agent and saved step edits can change a subflow even when no project uses it.
pub(super) fn refresh_definitions(tx: &Transaction<'_>, impact: &mut Impact) -> Result<()> {
    let definitions = tx
        .prepare("SELECT name,version,body FROM subflows WHERE body IS NOT NULL ORDER BY name")?
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (name, version, body) in definitions {
        let mut flow = decode(body)?;
        let before = json!(flow);
        resolve(tx, &name, &mut flow, false).map_err(|_| {
            Problem::conflict(format!(
                "Subflow “{name}” still needs its linked steps, agents, permissions and outputs. Update its definition first."
            ))
        })?;
        if json!(flow) == before {
            continue;
        }
        let next = version
            .checked_add(1)
            .ok_or_else(|| Problem::conflict("Subflow version limit reached."))?;
        let body = serde_json::to_string(&flow).unwrap();
        tx.execute(
            "UPDATE subflows SET version=?,body=? WHERE name=?",
            params![next, body, name],
        )?;
        impact.dependencies.push(crate::changes::fingerprint(&body));
        impact
            .warnings
            .push(format!("Update shared subflow “{name}” to version {next}."));
    }
    Ok(())
}

pub(super) fn refresh_instances(tx: &Transaction<'_>, flow: &mut Flow) -> Result<()> {
    use std::collections::HashMap;
    let mut updates = HashMap::new();
    for link in calls(flow) {
        let (version, definition) = load(tx, &link.name)?;
        if link.version != version {
            let current = Link {
                version,
                ..link.clone()
            };
            let steps = instantiate(definition, &current).map_err(|_| {
                Problem::conflict(format!(
                    "Subflow “{}” no longer fits call “{}”. Check the entry, exits and step IDs.",
                    link.name, link.instance
                ))
            })?;
            updates.insert(link.instance.clone(), steps);
        }
    }
    if updates.is_empty() {
        return Ok(());
    }
    let previous = std::mem::take(&mut flow.steps);
    for step in previous {
        if let Some(link) = &step.subflow
            && let Some(expanded) = updates.get_mut(&link.instance)
        {
            if step.id == link.instance {
                flow.steps.append(expanded);
            }
        } else {
            flow.steps.push(step);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        store::Store,
        workflow::{ProfileEdit, library, save_in},
    };
    use axum::{http::StatusCode, response::IntoResponse};

    fn ok<T>(result: Result<T>) -> T {
        result.unwrap_or_else(|e| panic!("unexpected failure: {:?}", e.into_response()))
    }

    fn fail<T>(result: Result<T>, status: StatusCode) {
        assert_eq!(
            result
                .err()
                .expect("change should be rejected")
                .into_response()
                .status(),
            status
        );
    }

    fn db() -> Store {
        let db = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        db.0.lock().unwrap().execute_batch(r#"
            CREATE TABLE IF NOT EXISTS subflows(name TEXT PRIMARY KEY, version INTEGER NOT NULL, body TEXT);
            INSERT INTO projects(repo) VALUES('org/a'),('org/b');
            INSERT INTO agents VALUES('acct','Initial agent',1,'{"model":"fixture","expertise":"Inspect"}');
            INSERT INTO profiles VALUES('Classify',1,'{"id":"profile","name":"Classify","type":"read","actor":"acct","instructions":"Initial task","outputs":{"x":"number"}}');
        "#).unwrap();
        db
    }

    fn template() -> Flow {
        // Put the entry last so expansion cannot depend on the serialized order.
        serde_json::from_value(json!({"entry":"start","steps":[
            {"id":"details","name":"Detail","actor":"acct","type":"read","inputs":["start"],"yes":"gate","no":"gate"},
            {"id":"gate","name":"Gate","type":"condition","retry":{"target":"details","limit":1},
             "condition":{"mode":"all","rules":[
                {"field":"output","step":"start","key":"x","op":"gt","value":2},
                {"field":"outcome","step":"details","op":"equals","value":"yes"}
             ]}},
            {"id":"start","name":"Measure","type":"read","actor":"acct","outputs":{"x":"number"},
             "origin":{"linked":true,"name":"Classify","version":1},"yes":"details"}
        ]})).unwrap()
    }

    #[test]
    fn only_a_workflow_can_watch_a_schedule_or_issues() {
        for value in [
            json!({"on":"issue","id":"ready","label":"go","entry":"start"}),
            json!({"on":"schedule","id":"daily","time":"02:00","zone":"UTC","entry":"start"}),
        ] {
            let mut flow = template();
            flow.triggers.push(serde_json::from_value(value).unwrap());
            assert!(shape(&flow).is_err());
        }
    }

    fn edit(db: &mut Connection, version: i64, flow: Option<Flow>) -> Result<Impact> {
        let tx = db.transaction()?;
        let mut edit = Edit {
            name: "Check".into(),
            version,
            flow,
        };
        let mut impact = Impact::default();
        edit.normalize()?;
        edit.write(&tx, &mut impact)?;
        library::propagate(&tx, &mut impact, None)?;
        tx.commit()?;
        Ok(impact)
    }

    fn caller(db: &Connection, dependent: bool) -> Flow {
        let mut flow: Flow = serde_json::from_value(json!({"entry":"seed","steps":[
            {"id":"seed","name":"Seed","type":"read","actor":"acct","yes":"call"},
            {"id":"good","name":"Continue","type":"read","actor":"acct"},
            {"id":"bad","name":"Stop","type":"approval","instructions":"Inspect?"}
        ]}))
        .unwrap();
        if dependent {
            flow.steps[1].inputs.push("call__details".into());
        }
        flow.steps.extend(ok(expand(
            db,
            "Check",
            "call",
            Some("good".into()),
            Some("bad".into()),
            vec!["seed".into()],
        )));
        flow
    }

    fn saved(db: &Connection, repo: &str) -> (i64, Flow) {
        db.query_row(
            "SELECT version,body FROM workflows WHERE repo=? ORDER BY version DESC LIMIT 1",
            [repo],
            |r| Ok((r.get(0)?, decode(r.get(1)?)?)),
        )
        .unwrap()
    }

    #[test]
    fn a_call_can_hand_a_result_to_a_message() {
        let store = db();
        let mut db = store.0.lock().unwrap();
        let shared = serde_json::from_value(json!({"entry":"tell","steps":[
            {"id":"tell","name":"Tell","type":"notify","instructions":"Done."}]}));
        ok(edit(&mut db, 0, Some(shared.unwrap())));
        let steps = ok(expand(
            &db,
            "Check",
            "call",
            None,
            None,
            vec!["seed".into()],
        ));
        assert_eq!(steps[0].inputs, ["seed"]);
    }

    #[test]
    fn remaps_references_per_call_and_verifies_exact_membership() {
        let store = db();
        let mut db = store.0.lock().unwrap();
        ok(edit(&mut db, 0, Some(template())));
        let mut flow = caller(&db, true);
        flow.steps[1].yes = Some("again".into());
        let again = ok(expand(
            &db,
            "Check",
            "again",
            None,
            None,
            vec!["good".into()],
        ));
        assert_eq!(again[0].id, "again");
        assert!(again.iter().all(|s| s.identity.is_none()));
        flow.steps.extend(again);
        let start = flow.find("call").unwrap();
        assert_eq!(start.inputs, ["seed"]);
        assert_eq!(start.no.as_deref(), Some("bad"));
        assert_eq!(start.yes.as_deref(), Some("call__details"));
        assert_eq!(flow.find("call__details").unwrap().inputs, ["call"]);
        let gate = flow.find("call__gate").unwrap();
        assert_eq!(gate.yes.as_deref(), Some("good"));
        assert_eq!(gate.no.as_deref(), Some("bad"));
        assert_eq!(gate.retry.as_ref().unwrap().target, "call__details");
        let condition = json!(flow.find("again__gate").unwrap().condition);
        assert_eq!(condition["rules"][0]["step"], "again");
        assert_eq!(condition["rules"][1]["step"], "again__details");
        let tx = db.transaction().unwrap();
        assert_eq!(ok(save_in(&tx, "org/a", 0, &mut flow)), 1);
        ok(verify(&tx, &flow));

        let mut forged = flow.clone();
        let member = forged
            .steps
            .iter_mut()
            .find(|s| s.id == "call__details")
            .unwrap();
        member.instructions = "different task".into();
        fail(
            save_in(&tx, "org/a", 1, &mut forged),
            StatusCode::BAD_REQUEST,
        );
        let mut partial = flow.clone();
        partial.steps.retain(|s| s.id != "call__details");
        fail(verify(&tx, &partial), StatusCode::BAD_REQUEST);
        let mut stale = flow.clone();
        for link in stale.steps.iter_mut().filter_map(|s| s.subflow.as_mut()) {
            link.version += 1;
        }
        fail(verify(&tx, &stale), StatusCode::CONFLICT);
        let mut bypass = flow.clone();
        bypass.steps[0].no = Some("call__details".into());
        fail(verify(&tx, &bypass), StatusCode::BAD_REQUEST);
        let mut profile = ProfileEdit {
            name: "Individual".into(),
            version: 0,
            step: flow.find("call").cloned(),
        };
        fail(profile.normalize(), StatusCode::BAD_REQUEST);
        assert!(detach(&mut flow, "call__gate"));
        assert!(!detach(&mut flow, "call"));
        assert!(flow.find("call__details").unwrap().subflow.is_none());
        assert!(flow.find("again__details").unwrap().subflow.is_some());
        assert_eq!(ok(save_in(&tx, "org/a", 1, &mut flow)), 1);
    }

    #[test]
    fn propagation_is_atomic_and_older_bindings_keep_the_original_definition() {
        let store = db();
        let mut db = store.0.lock().unwrap();
        ok(edit(&mut db, 0, Some(template())));
        let tx = db.transaction().unwrap();
        for repo in ["org/a", "org/b"] {
            let mut flow = caller(&tx, repo == "org/b");
            assert_eq!(ok(save_in(&tx, repo, 0, &mut flow)), 1);
        }
        tx.execute_batch("INSERT INTO runs(id,repo,number,request,state) VALUES(1,'org/a',3,'running','Reviewing');
            INSERT INTO bindings(run,workflow,step) VALUES(1,1,'call');").unwrap();
        tx.commit().unwrap();
        // Removing the details member leaves A valid but breaks B's selected input.
        let shorter: Flow = serde_json::from_value(json!({"entry":"only","steps":[
            {"name":"Only","id":"only","type":"read","actor":"acct"}
        ]}))
        .unwrap();
        fail(edit(&mut db, 1, Some(shorter)), StatusCode::CONFLICT);
        fail(edit(&mut db, 1, None), StatusCode::CONFLICT);
        assert_eq!(ok(definition(&db, "Check")).0, 1);
        assert_eq!(saved(&db, "org/a").0, 1);
        assert_eq!(saved(&db, "org/b").0, 1);

        let mut longer = template();
        longer.steps.last_mut().unwrap().yes = Some("pause".into());
        longer.steps.push(serde_json::from_value(json!({"id":"pause","name":"Brief wait","type":"wait","delayMinutes":1,"yes":"details"})).unwrap());
        let impact = ok(edit(&mut db, 1, Some(longer)));
        assert_eq!(impact.projects.len(), 2);
        for repo in ["org/a", "org/b"] {
            let (version, flow) = saved(&db, repo);
            assert_eq!(version, 2);
            assert_eq!(
                flow.find("call").unwrap().yes.as_deref(),
                Some("call__pause")
            );
            let wait = flow.find("call__pause").unwrap();
            assert!(wait.no.is_none());
            assert_eq!(wait.yes.as_deref(), Some("call__details"));
            assert_eq!(flow.find("call").unwrap().inputs, ["seed"]);
            assert_eq!(
                flow.find("call__gate").unwrap().yes.as_deref(),
                Some("good")
            );
            assert_eq!(flow.find("call__gate").unwrap().no.as_deref(), Some("bad"));
        }
        let held = Store::step_in(&db, 1).unwrap().unwrap();
        assert_eq!(held.subflow.unwrap().version, 1);
        assert_eq!(held.yes.as_deref(), Some("call__details"));
    }

    #[test]
    fn saved_step_and_agent_edits_refresh_definitions_and_calls_together() {
        let store = db();
        let mut db = store.0.lock().unwrap();
        ok(edit(&mut db, 0, Some(template())));
        let tx = db.transaction().unwrap();
        let mut flow = caller(&tx, true);
        assert_eq!(ok(save_in(&tx, "org/a", 0, &mut flow)), 1);
        tx.commit().unwrap();
        for (next, change) in [
            (
                2,
                "UPDATE profiles SET version=version+1,body=json_set(body,'$.instructions','Edited task')",
            ),
            (
                3,
                "UPDATE agents SET version=version+1,name='Edited agent' WHERE id='acct'",
            ),
        ] {
            let tx = db.transaction().unwrap();
            tx.execute(change, []).unwrap();
            let mut impact = Impact::default();
            ok(library::propagate(&tx, &mut impact, None));
            assert_eq!(impact.projects.len(), 1);
            tx.commit().unwrap();
            let (version, definition) = ok(definition(&db, "Check"));
            assert_eq!(version, next);
            assert!(definition.steps.iter().all(|s| s.identity.is_none()));
            let (version, flow) = saved(&db, "org/a");
            assert_eq!(version, next);
            let first = flow.find("call").unwrap();
            assert_eq!(first.instructions, "Edited task");
            assert_eq!(first.subflow.as_ref().unwrap().version, next);
            ok(verify(&db, &flow));
        }
        let (_, flow) = saved(&db, "org/a");
        assert_eq!(
            flow.find("call").unwrap().identity.as_ref().unwrap().name,
            "Edited agent"
        );
        let tx = db.transaction().unwrap();
        tx.execute("UPDATE profiles SET body=NULL", []).unwrap();
        fail(
            library::propagate(&tx, &mut Impact::default(), None),
            StatusCode::CONFLICT,
        );
    }

    #[test]
    fn rejects_nested_calls_and_stale_edits_but_allows_publish_and_recreation() {
        let store = db();
        let mut db = store.0.lock().unwrap();
        let mut flow = template();
        flow.steps.last_mut().unwrap().publish = true;
        ok(edit(&mut db, 0, Some(flow.clone())));
        let mut nested = caller(&db, false);
        assert!(nested.find("call").unwrap().publish);
        fail(
            edit(&mut db, 1, Some(nested.clone())),
            StatusCode::BAD_REQUEST,
        );
        assert!(detach(&mut nested, "call"));
        nested.merged.push(crate::workflow::Merge {
            branch: "main".into(),
            entry: "seed".into(),
        });
        fail(edit(&mut db, 1, Some(nested)), StatusCode::BAD_REQUEST);
        ok(edit(&mut db, 1, None));
        fail(definition(&db, "Check"), StatusCode::CONFLICT);
        ok(edit(&mut db, 0, Some(flow.clone())));
        assert_eq!(ok(definition(&db, "Check")).0, 3);
        fail(edit(&mut db, 1, Some(flow)), StatusCode::CONFLICT);
        let timer = serde_json::from_value(json!({"entry":"pause","steps":[{"id":"pause","type":"wait","name":"Pause","delayMinutes":1}]})).unwrap();
        ok(edit(&mut db, 3, Some(timer)));
        fail(
            expand(&db, "Check", "c", None, Some("outside".into()), vec![]),
            StatusCode::BAD_REQUEST,
        );
        fail(
            expand(&db, "Check", "c", None, None, vec!["outside".into()]),
            StatusCode::BAD_REQUEST,
        );
    }

    #[test]
    fn updates_cannot_bypass_a_merge_restriction() {
        let store = db();
        let mut db = store.0.lock().unwrap();
        let read: Flow = serde_json::from_value(json!({"entry":"review","steps":[
            {"id":"review","name":"Review","type":"read","actor":"acct"}
        ]}))
        .unwrap();
        ok(edit(&mut db, 0, Some(read.clone())));
        let tx = db.transaction().unwrap();
        for repo in ["org/a", "org/b"] {
            let mut flow = caller(&tx, false);
            if repo == "org/b" {
                flow.merged.push(crate::workflow::Merge {
                    branch: "main".into(),
                    entry: "seed".into(),
                });
            }
            assert_eq!(ok(save_in(&tx, repo, 0, &mut flow)), 1);
        }
        tx.commit().unwrap();
        // A review can still be posted on the merged pull request.
        let mut publish = read;
        publish.steps[0].publish = true;
        ok(edit(&mut db, 1, Some(publish)));
        assert_eq!(saved(&db, "org/b").0, 2);
        // Nothing can be pushed to it, because it is closed.
        let push: Flow = serde_json::from_value(json!({"entry":"review","steps":[
            {"id":"review","name":"Review","type":"write","actor":"acct","instructions":"Fix it","pushToBranch":true}
        ]}))
        .unwrap();
        let refused = edit(&mut db, 2, Some(push))
            .err()
            .expect("change should be rejected");
        assert!(refused.to_string().contains("org/b"), "{refused}");
        assert_eq!(ok(definition(&db, "Check")).0, 2);
        assert_eq!(saved(&db, "org/a").0, 2);
        assert_eq!(saved(&db, "org/b").0, 2);
    }
}
