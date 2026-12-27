//! One operator request, one saved PR graph, no monitoring or publication.
use super::{Flow, Step, StepKind, bind, decode};
use crate::{
    Access, App,
    changes::{self, Problem, verify_admin},
    review::{Issue, STORAGE},
    store::{Store, Trial},
};
use axum::{Extension, Json, extract::State};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    repo: String,
    number: u32,
    version: i64,
    key: String,
}

/// Jobs of a trial get a credential that can only read, so a coding step or a
/// review that would publish is a dry run. A Slack message is only a preview.
fn supported(step: &Step) -> bool {
    match step.kind {
        StepKind::Read | StepKind::Write => step.actor.is_some() && step.identity.is_some(),
        StepKind::Command
        | StepKind::Notify
        | StepKind::Approval
        | StepKind::Condition
        | StepKind::Parallel => true,
        _ => false,
    }
}

fn changed() -> Problem {
    Problem::conflict("The workflow changed. Review the current version and start a new trial.")
}

fn latest(db: &Connection, trial: &Trial, version: i64) -> changes::Result<Flow> {
    let (current, body) = db
        .query_row(
            "SELECT version,body FROM workflows WHERE repo=? ORDER BY version DESC LIMIT 1",
            [&trial.repo],
            |r| Ok((r.get::<_, i64>(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or_else(changed)?;
    if current != version {
        return Err(changed());
    }
    Ok(decode(body)?)
}

fn authorize(flow: &Flow) -> changes::Result<()> {
    flow.validate()?;
    if flow.entry.is_empty() {
        return Err(Problem::invalid(
            "Choose a pull request entry step before trying this workflow.",
        ));
    }
    // Include both outcomes and bounded retries, but no merge-only path.
    let reached = flow.reachable([flow.entry.as_str()], None);
    for step in flow
        .steps
        .iter()
        .filter(|s| reached.contains(s.id.as_str()))
    {
        if !supported(step) {
            return Err(Problem::invalid(format!(
                "“{}” cannot run in a workflow trial. Use only agents, commands, messages, parallel branches, conditions and human approvals.",
                step.name
            )));
        }
    }
    Ok(())
}

fn replay(
    db: &Connection,
    trial: &Trial,
    device: &str,
    version: i64,
) -> changes::Result<Option<i64>> {
    let item = db
        .query_row(
            "SELECT id, EXISTS(SELECT 1 FROM manual_chains m JOIN bindings b USING(run)
           WHERE m.run=id AND m.root=id AND m.device=? AND b.workflow=?
             AND runs.repo=? AND runs.number=?)
         FROM runs WHERE request=?",
            params![device, version, trial.repo, trial.number, trial.key],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, bool>(1)?)),
        )
        .optional()?;
    match item {
        Some((_, false)) => Err(Problem::conflict(
            "This request key belongs to a different trial.",
        )),
        Some((id, true)) => Ok(Some(id)),
        None => Ok(None),
    }
}

pub(crate) fn eligible(pr: &Value, repo: &str, number: i64) -> bool {
    pr["state"] == "open"
        && pr["draft"] == false
        && pr["number"].as_i64() == Some(number)
        && pr["head"]["repo"]["full_name"]
            .as_str()
            .is_some_and(|s| s.eq_ignore_ascii_case(repo))
}

pub async fn start(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Json(input): Json<Request>,
) -> changes::Result<Json<Value>> {
    let trial = Trial {
        repo: input.repo,
        number: input.number,
        key: input.key,
    };
    let version = input.version;
    if !trial.valid() || version < 1 {
        return Err(Problem::invalid(
            "Check the project, workflow version and PR number.",
        ));
    }
    let flow = {
        let db = app.db.0.lock().unwrap();
        verify_admin(&db, &actor.device)?;
        if let Some(id) = replay(&db, &trial, &actor.device, version)? {
            return Ok(Json(json!({"id":id})));
        }
        latest(&db, &trial, version)?
    };
    authorize(&flow)?;
    // Pin even a first-step human approval before exposing the run. Never
    // hold the database lock during a GitHub read.
    let number = i64::from(trial.number);
    let pr = super::pull_request(&trial.repo, number)
        .await
        .map_err(|(_, message)| Problem::upstream(message))?;
    let (sha, base) = crate::checks::target(&pr, None)
        .filter(|(sha, base)| {
            !sha.is_empty() && !base.is_empty() && eligible(&pr, &trial.repo, number)
        })
        .ok_or_else(|| {
            Problem::conflict("Choose an open, non-draft pull request from this repository.")
        })?;
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    verify_admin(&tx, &actor.device)?;
    if let Some(id) = replay(&tx, &trial, &actor.device, version)? {
        return Ok(Json(json!({"id":id})));
    }
    // Workflow versions are immutable. Recheck that this is still the latest.
    latest(&tx, &trial, version)?;
    let entry = flow.find(&flow.entry).ok_or_else(changed)?;
    tx.execute(
        "INSERT INTO runs(repo,number,request,sha,title,state) VALUES(?,?,?,?,?,'Queued')",
        params![trial.repo, trial.number, trial.key, sha, entry.name],
    )?;
    let id = tx.last_insert_rowid();
    tx.execute(
        "INSERT INTO manual_chains(run,root,device,base,accounts) VALUES(?1,?1,?2,?3,'{}')",
        params![id, actor.device, base],
    )?;
    bind(&tx, id, version, None, entry, &flow)?;
    tx.commit()?;
    Ok(Json(json!({"id":id})))
}

pub(super) fn inherit(
    tx: &Transaction<'_>,
    parent: i64,
    child: i64,
    step: &Step,
) -> rusqlite::Result<()> {
    if tx.execute(
        "INSERT INTO manual_chains(run,root,device,base)
            SELECT ?,root,device,base FROM manual_chains WHERE run=?",
        params![child, parent],
    )? == 1
        && !supported(step)
    {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok(())
}

pub(crate) fn owner(db: &Connection, id: i64) -> rusqlite::Result<Option<String>> {
    db.query_row("SELECT device FROM manual_chains WHERE run=?", [id], |r| {
        r.get(0)
    })
    .optional()
}

pub(crate) fn check_worker(store: &Store, id: i64) -> Result<bool, Issue> {
    let db = store.0.lock().unwrap();
    let Some(device) = owner(&db, id).map_err(|_| STORAGE)? else {
        return Ok(false);
    };
    verify_admin(&db, &device).map_err(|_| {
        (
            "device",
            "The device that started this trial no longer has access.",
        )
    })?;
    Ok(true)
}
