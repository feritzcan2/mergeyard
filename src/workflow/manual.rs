//! An administrator starts the saved workflow for an opened or merged pull request.
use super::{Flow, decode};
use crate::{
    Access, App,
    changes::{self, Problem, verify_admin},
    store::Trial,
};
use axum::{Extension, Json, extract::State};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    repo: String,
    number: u32,
    version: i64,
    key: String,
    branch: Option<String>,
}

fn changed() -> Problem {
    Problem::conflict("The workflow changed. Review the current version and start it again.")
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

/// The version of the project's automation. It is the switch for writing to
/// GitHub, so a run that an administrator starts needs it as well.
pub(super) fn policy(db: &Connection, repo: &str) -> changes::Result<i64> {
    db.query_row(
        "SELECT version FROM policies WHERE repo=? AND enabled",
        [repo],
        |r| r.get(0),
    )
    .optional()?
    .ok_or_else(|| {
        Problem::conflict(
            "Automation is off for this project. Start it in the project settings, then run the workflow.",
        )
    })
}

fn replay(
    db: &Connection,
    trial: &Trial,
    version: i64,
    branch: Option<&str>,
) -> changes::Result<Option<i64>> {
    let item = db
        .query_row(
            "SELECT id, repo=? AND number=? AND EXISTS(SELECT 1 FROM automatic JOIN bindings USING(run)
                WHERE run=id AND workflow=? AND parent IS NULL)
                AND (SELECT branch FROM merged WHERE run=id) IS ?
             FROM runs WHERE request=?",
            params![trial.repo, trial.number, version, branch, trial.key],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, bool>(1)?)),
        )
        .optional()?;
    match item {
        Some((_, false)) => Err(Problem::conflict(
            "This request key belongs to a different run.",
        )),
        Some((id, true)) => Ok(Some(id)),
        None => Ok(None),
    }
}

/// Do not overlap runs of the same trigger on one pull request.
fn idle(db: &Connection, trial: &Trial, branch: Option<&str>) -> changes::Result<()> {
    let active = db
        .query_row(
            "SELECT id FROM runs WHERE repo=? AND number=? AND id IN(SELECT run FROM automatic)
               AND (SELECT branch FROM merged WHERE run=id) IS ?
               AND state IN ('Queued','Preparing','Reviewing','Sending','Waiting','Awaiting approval','Trial ready')
             ORDER BY id DESC LIMIT 1",
            params![trial.repo, trial.number, branch],
            |r| r.get::<_, i64>(0),
        )
        .optional()?;
    match active {
        Some(id) => Err(Problem::conflict(format!(
            "The workflow is already running on this pull request. Finish or cancel run #{id} first."
        ))),
        None => Ok(()),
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

pub(crate) fn merged_eligible(pr: &Value, repo: &str, number: i64) -> bool {
    pr["state"] == "closed"
        && pr["merged_at"].as_str().is_some_and(|s| !s.is_empty())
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
    let branch = input.branch.as_deref();
    if !trial.valid() || version < 1 {
        return Err(Problem::invalid(
            "Check the project, workflow version and PR number.",
        ));
    }
    let flow = {
        let db = app.db.0.lock().unwrap();
        verify_admin(&db, &actor.device)?;
        if let Some(id) = replay(&db, &trial, version, branch)? {
            return Ok(Json(json!({"id":id})));
        }
        policy(&db, &trial.repo)?;
        idle(&db, &trial, branch)?;
        latest(&db, &trial, version)?
    };
    if branch.map_or(flow.entry.is_empty(), |b| {
        !flow.merged.iter().any(|m| m.branch == b)
    }) {
        return Err(Problem::invalid(
            "This workflow has no step for the selected pull request trigger.",
        ));
    }
    // Never hold the database lock during a GitHub read.
    let number = i64::from(trial.number);
    let pr = super::pull_request(&trial.repo, number)
        .await
        .map_err(|(_, message)| Problem::upstream(message))?;
    let (sha, base) = crate::checks::target(&pr, branch)
        .filter(|(sha, base)| {
            !sha.is_empty()
                && !base.is_empty()
                && if branch.is_some() {
                    merged_eligible(&pr, &trial.repo, number)
                        && sha.len() == 40
                        && sha.bytes().all(|b| b.is_ascii_hexdigit())
                } else {
                    eligible(&pr, &trial.repo, number)
                }
        })
        .ok_or_else(|| {
            Problem::conflict(if branch.is_some() {
                "Choose a pull request merged into the selected branch from this repository."
            } else {
                "Choose an open, non-draft pull request from this repository."
            })
        })?;
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    verify_admin(&tx, &actor.device)?;
    if let Some(id) = replay(&tx, &trial, version, branch)? {
        return Ok(Json(json!({"id":id})));
    }
    // Workflow versions are immutable. Recheck that this is still the latest.
    latest(&tx, &trial, version)?;
    let policy = policy(&tx, &trial.repo)?;
    idle(&tx, &trial, branch)?;
    let scope = tx.query_row(
        "SELECT coalesce(max(revision),1) FROM scopes WHERE repo=?",
        [&trial.repo],
        |r| r.get(0),
    )?;
    // The next scan must not start the same commit once more.
    tx.execute(
        if branch.is_some() {
            "INSERT OR IGNORE INTO merge_seen VALUES(?,?,?)"
        } else {
            "INSERT OR IGNORE INTO seen VALUES(?,?,?)"
        },
        params![trial.repo, trial.number, sha],
    )?;
    let id = crate::publication::queue(
        &tx,
        &trial.repo,
        &pr,
        (sha, base),
        (policy, scope),
        branch,
        &trial.key,
    )?;
    tx.commit()?;
    Ok(Json(json!({"id":id})))
}
