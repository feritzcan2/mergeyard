//! Explicit opt-in on this Mac for a pinned PR workflow whose reviews use the
//! local account. Only a change can be published, never a review.
//! The provider remains the original local CLI. No console, team or Assistant
//! request can lend the desktop account to a different workflow.
use super::{Flow, Step, StepKind, decode};
use crate::{
    Access, App,
    agents::Provider,
    changes::{self, Problem, verify_admin},
    publication::Policy,
    store::Store,
    subscriptions::{Binding, Choice},
};
use axum::{Extension, Json, extract::State, http::StatusCode};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OptIn {
    repo: String,
    version: i64,
    identity: String,
    #[serde(default)]
    daily: u32,
    /// Lets the workflow open draft PRs or push, within the project settings.
    #[serde(default)]
    publish: bool,
}

fn allowed(flow: &Flow) -> bool {
    !(flow.entry.is_empty() && flow.slack.is_empty())
        && flow.merged.is_empty()
        && flow.steps.iter().any(|s| s.agent == StepKind::Read)
        && flow.steps.iter().all(|s| {
            !s.publish
                && match s.agent {
                    StepKind::Read => s
                        .personal_agent()
                        .is_some_and(|agent| agent.provider == Provider::Claude),
                    StepKind::Condition
                    | StepKind::Approval
                    | StepKind::Define
                    | StepKind::Parallel
                    | StepKind::Write
                    | StepKind::Command
                    | StepKind::Dotnet
                    | StepKind::Proposal => true,
                    _ => false,
                }
        })
}

pub async fn start(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Json(input): Json<OptIn>,
) -> changes::Result<StatusCode> {
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    verify_admin(&tx, &actor.device)?;
    if !tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM desktop WHERE device=?)",
        [&actor.device],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(Problem::conflict(
            "Start Claude Code monitoring in the Mac app on this device.",
        ));
    }
    let repo = &input.repo;
    let (version, body) = tx
        .query_row(
            "SELECT version,body FROM workflows WHERE repo=? ORDER BY version DESC LIMIT 1",
            [repo],
            |r| Ok((r.get::<_, i64>(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| Problem::conflict("Save a workflow first."))?;
    if version != input.version
        || tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM policies WHERE repo=? AND enabled)",
            [repo],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Err(Problem::conflict(
            "The workflow or automation setting changed. Check this project again.",
        ));
    }
    let flow = decode(body)?;
    if !allowed(&flow) {
        return Err(Problem::conflict(
            "Local monitoring requires a pull request or Slack workflow with Claude Code reviews and no published reviews, Slack messages, timers, external checks or merge triggers.",
        ));
    }
    if flow.steps.iter().any(|s| s.runs_claude())
        && crate::connections::setting(crate::connections::CLAUDE_TOKEN).is_none()
    {
        return Err(Problem::conflict(
            "Claude Code cannot write code yet. Sign in under Accounts > Claude subscription.",
        ));
    }
    for agent in flow.steps.iter().filter_map(|s| s.personal_agent()) {
        Choice::for_agent(agent, &input.identity)
            .ok_or_else(Problem::forbidden)?
            .bind(&app, &actor)?;
    }
    let publish = input.publish && flow.steps.iter().any(|s| s.agent == StepKind::Proposal);
    tx.execute(
        "UPDATE projects SET publish=? WHERE repo=?",
        params![publish, repo],
    )?;
    tx.execute("INSERT INTO policies(repo,enabled) VALUES(?,1) ON CONFLICT(repo) DO UPDATE SET enabled=1,seeded=0,version=version+1,error=NULL",[repo])?;
    tx.execute(
        "INSERT INTO local_watches(repo,device,workflow,identity,daily) VALUES(?,?,?,?,?)",
        params![repo, actor.device, version, input.identity, input.daily],
    )?;
    super::sync_trigger(&tx, repo)?;
    tx.commit()?;
    Ok(StatusCode::NO_CONTENT)
}

/// The consent covers one version. A reviewed change ends it before the next
/// version is saved, and only this Mac can start that one.
pub(crate) fn end(
    tx: &Transaction<'_>,
    repo: &str,
    impact: &mut changes::Impact,
) -> changes::Result<bool> {
    if !active(tx, repo)? {
        return Ok(false);
    }
    let off = Policy {
        repo: repo.into(),
        watch: false,
        publish: false,
    };
    if !Store::policy_in(tx, &off)? {
        return Err(Problem::conflict("Automation could not be stopped."));
    }
    impact.warnings.push(format!(
        "{repo} · Stops automation and its unfinished runs. It uses Claude Code on this Mac and was started for the current version only. Start the new version under Projects → Automation."
    ));
    Ok(true)
}

pub(crate) fn active(db: &Connection, repo: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM local_watches WHERE repo=?)",
        [repo],
        |r| r.get(0),
    )
}

fn pinned(db: &Connection, id: i64, version: i64) -> rusqlite::Result<Option<(String, String)>> {
    db.query_row(
        "SELECT w.device,w.identity FROM runs r JOIN automatic a ON a.run=r.id
        JOIN policies p ON p.repo=r.repo AND p.version=a.version AND p.enabled
        JOIN local_watches w ON w.repo=r.repo JOIN desktop d ON d.device=w.device
        WHERE r.id=? AND w.workflow=? AND NOT a.publish",
        params![id, version],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()
}

// Called inside the same transaction as creation of every automatic step.
// A missing grant is an error, never a request to use a server API key.
pub(super) fn attach(
    tx: &Transaction<'_>,
    id: i64,
    version: i64,
    step: &Step,
) -> rusqlite::Result<()> {
    let (device, identity) = pinned(tx, id, version)?.ok_or(rusqlite::Error::InvalidQuery)?;
    step.personal_agent()
        .filter(|a| a.provider == Provider::Claude && !step.publish)
        .and_then(|a| Choice::for_agent(a, &identity))
        .ok_or(rusqlite::Error::InvalidQuery)?
        .save_chain_step(tx, id, device)
}

pub(crate) fn matches(db: &Connection, id: i64, binding: &Binding) -> rusqlite::Result<bool> {
    let version = db
        .query_row("SELECT workflow FROM bindings WHERE run=?", [id], |r| {
            r.get(0)
        })
        .optional()?;
    let Some(version) = version else {
        return Ok(false);
    };
    Ok(pinned(db, id, version)?
        .is_some_and(|(device, identity)| binding.for_local_watch(&device, &identity)))
}

pub(crate) enum Status {
    Server,
    Paused,
    Local { remaining: Option<u32> },
}

pub(crate) fn status(db: &Connection, repo: &str) -> rusqlite::Result<Status> {
    let Some((device,identity,desktop,remaining))=db.query_row(
        "SELECT w.device,identity,d.device IS NOT NULL,
            CASE WHEN daily>0 THEN max(0,daily-CASE WHEN day=unixepoch()/86400 THEN started ELSE 0 END) END
         FROM local_watches w LEFT JOIN desktop d ON d.device=w.device WHERE w.repo=?",
        [repo],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,bool>(2)?,r.get(3)?))).optional()?
    else {return Ok(Status::Server)};
    if !desktop || !Binding::watch_available(db, &device, &identity) {
        return Ok(Status::Paused);
    }
    Ok(Status::Local { remaining })
}

// An optional cap counts PR starts, not actions, retries or concurrent jobs.
// The insert and the debit share the observation transaction.
impl Status {
    pub(crate) fn take_start(&mut self, db: &Connection, repo: &str) -> rusqlite::Result<bool> {
        if let Status::Local {
            remaining: Some(left),
        } = self
        {
            if *left == 0 {
                return Ok(false);
            }
            db.execute("UPDATE local_watches SET day=unixepoch()/86400,started=CASE WHEN day=unixepoch()/86400 THEN started+1 ELSE 1 END WHERE repo=?",[repo])?;
            *left -= 1;
        }
        Ok(true)
    }
}

pub(crate) fn can_decide(db: &Connection, id: i64, device: &str) -> rusqlite::Result<bool> {
    db.query_row("SELECT NOT EXISTS(SELECT 1 FROM runs r JOIN automatic a ON a.run=r.id JOIN local_watches w ON w.repo=r.repo WHERE r.id=? AND w.device<>?)",params![id,device],|r|r.get(0))
}
