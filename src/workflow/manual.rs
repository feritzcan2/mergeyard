//! One operator request, one saved PR graph, no monitoring or publication.
//! Accounts belong to the root request. Each Read gets only its own binding.
use super::{Flow, Step, StepKind, bind, decode};
use crate::{
    Access, App,
    agents::Provider,
    changes::{self, Problem, verify_admin},
    review::{self, Issue, STORAGE},
    store::{Store, Trial},
    subscriptions::{Binding, Choice},
};
use axum::{Extension, Json, extract::State};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Account {
    provider: Provider,
    identity: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    repo: String,
    number: u32,
    version: i64,
    key: String,
    accounts: Vec<Account>,
}

type Accounts = BTreeMap<Provider, String>;

fn supported(step: &Step) -> bool {
    !step.publish
        && match step.agent {
            StepKind::Read => step.actor.is_some() && step.identity.is_some(),
            StepKind::Approval | StepKind::Condition | StepKind::Parallel => true,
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

fn authorize(
    app: &App,
    actor: &Access,
    flow: &Flow,
    accounts: &Accounts,
) -> changes::Result<Vec<Binding>> {
    flow.validate()?;
    if flow.entry.is_empty() {
        return Err(Problem::invalid(
            "Choose a pull request entry step before trying this workflow.",
        ));
    }
    // Include both outcomes and bounded retries, but no merge-only path.
    let reached = flow.reachable([flow.entry.as_str()], None);
    let mut required = BTreeSet::new();
    let mut approved = Vec::new();
    for step in flow
        .steps
        .iter()
        .filter(|s| reached.contains(s.id.as_str()))
    {
        if !supported(step) {
            return Err(Problem::invalid(format!(
                "“{}” cannot run in a workflow trial. Use only AI reviews with an agent, parallel branches, conditions and human approvals, with publication off.",
                step.name
            )));
        }
        if let Some(agent) = step.personal_agent() {
            if required.insert(agent.provider) {
                let choice = accounts
                    .get(&agent.provider)
                    .and_then(|identity| Choice::for_agent(agent, identity))
                    .ok_or_else(|| {
                        Problem::invalid(format!(
                            "“{}” requires your connected {} account.",
                            step.name,
                            agent.provider.title()
                        ))
                    })?;
                approved.push(choice.bind(app, actor)?);
            }
        } else if step.agent == StepKind::Read
            && review::setting("MERGEYARD_ANTHROPIC_KEY").is_none()
        {
            return Err(Problem::invalid(format!(
                "“{}” requires Server API. Configure its API key or choose a personal agent.",
                step.name
            )));
        }
    }
    if required.len() != accounts.len() {
        return Err(Problem::invalid(
            "Choose only the accounts required by the pull request path.",
        ));
    }
    Ok(approved)
}

fn replay(
    db: &Connection,
    trial: &Trial,
    device: &str,
    version: i64,
    accounts: &str,
) -> changes::Result<Option<i64>> {
    let item = db
        .query_row(
            "SELECT id, EXISTS(SELECT 1 FROM manual_chains m JOIN bindings b USING(run)
           WHERE m.run=id AND m.root=id AND m.device=? AND m.accounts=? AND b.workflow=?
             AND runs.repo=? AND runs.number=?)
         FROM runs WHERE request=?",
            params![
                device,
                accounts,
                version,
                trial.repo,
                trial.number,
                trial.key
            ],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, bool>(1)?)),
        )
        .optional()?;
    match item {
        Some((_, false)) => Err(Problem::conflict(
            "This request key belongs to a different trial or account.",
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
    if !trial.valid() || version < 1 || input.accounts.len() > 2 {
        return Err(Problem::invalid(
            "Check the project, workflow version, PR number and accounts.",
        ));
    }
    let mut accounts = Accounts::new();
    for account in input.accounts {
        if account.provider.is_server()
            || accounts
                .insert(account.provider, account.identity)
                .is_some()
        {
            return Err(Problem::invalid(
                "Choose one account per personal provider.",
            ));
        }
    }
    let encoded = json!(accounts).to_string();
    let flow = {
        let db = app.db.0.lock().unwrap();
        verify_admin(&db, &actor.device)?;
        if let Some(id) = replay(&db, &trial, &actor.device, version, &encoded)? {
            return Ok(Json(json!({"id":id})));
        }
        latest(&db, &trial, version)?
    };
    let approved = authorize(&app, &actor, &flow, &accounts)?;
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
    if let Some(id) = replay(&tx, &trial, &actor.device, version, &encoded)? {
        return Ok(Json(json!({"id":id})));
    }
    // Workflow versions are immutable. Recheck that this is still the latest.
    latest(&tx, &trial, version)?;
    if approved.iter().any(|b| !b.available(&tx, &actor.device)) {
        return Err(Problem::conflict(
            "The selected account changed. Confirm it in Personal subscriptions and try again.",
        ));
    }
    let entry = flow.find(&flow.entry).ok_or_else(changed)?;
    tx.execute(
        "INSERT INTO runs(repo,number,request,sha,title,state) VALUES(?,?,?,?,?,'Queued')",
        params![trial.repo, trial.number, trial.key, sha, entry.name],
    )?;
    let id = tx.last_insert_rowid();
    tx.execute(
        "INSERT INTO manual_chains(run,root,device,base,accounts) VALUES(?1,?1,?2,?3,?4)",
        params![id, actor.device, base, encoded],
    )?;
    attach(&tx, id, entry)?;
    bind(&tx, id, version, None, entry, &flow)?;
    tx.commit()?;
    Ok(Json(json!({"id":id})))
}

fn attach(tx: &Transaction<'_>, id: i64, step: &Step) -> rusqlite::Result<()> {
    if !supported(step) {
        return Err(rusqlite::Error::InvalidQuery);
    }
    if let Some(agent) = step.personal_agent() {
        let (device, data) = tx.query_row(
            "SELECT root.device,root.accounts FROM manual_chains m JOIN manual_chains root ON root.run=m.root WHERE m.run=?",
            [id],|r| Ok((r.get(0)?,r.get::<_,String>(1)?))
        )?;
        let accounts: Accounts =
            serde_json::from_str(&data).map_err(|_| rusqlite::Error::InvalidQuery)?;
        accounts
            .get(&agent.provider)
            .and_then(|identity| Choice::for_agent(agent, identity))
            .ok_or(rusqlite::Error::InvalidQuery)?
            .save_chain_step(tx, id, device)?;
    }
    Ok(())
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
    {
        attach(tx, child, step)?;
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
