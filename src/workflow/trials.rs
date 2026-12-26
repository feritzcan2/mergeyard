//! The first automatic result for a step is held before routing or publication.
//! Manual trials are never eligible for promotion.
use super::{Answer, Flow, Step, StepKind, record_answer};
use crate::{Access, App, store::Job};
use axum::{
    Extension, Json,
    extract::{Path, State},
    http::StatusCode,
};
use rusqlite::{OptionalExtension, Result, Transaction, params};
use serde::Deserialize;
use serde_json::{Value, json};

pub(crate) fn digest(tx: &Transaction<'_>, repo: &str, s: &Step, flow: &Flow) -> Result<String> {
    // Names, graph placement and outgoing edges do not change the calculation.
    let mut definition = s.clone();
    definition.name.clear();
    definition.yes = None;
    definition.no = None;
    definition.retry = None;
    definition.origin = None;
    if let Some(identity) = &mut definition.identity {
        identity.name.clear();
        identity.version = 0;
    }
    let scope = if s.agent == StepKind::Write {
        tx.query_row("SELECT paths FROM draft_policy WHERE repo=?", [repo], |r| {
            r.get::<_, Option<String>>(0)
        })
        .optional()?
        .flatten()
    } else {
        None
    };
    let publishing = (s.agent == StepKind::Notify || s.publish)
        && tx.query_row("SELECT publish FROM projects WHERE repo=?", [repo], |r| {
            r.get::<_, bool>(0)
        })?;
    let prompt =
        matches!(s.agent, StepKind::Read | StepKind::Write).then_some(super::prompt::VERSION);
    // Keep existing proofs for steps whose input contract did not change.
    let mut settings = json!([definition, scope, publishing, prompt]);
    let schemas = flow.input_schemas(s);
    if !schemas.is_empty() {
        settings.as_array_mut().unwrap().push(json!(schemas));
    }
    Ok(crate::edits::fingerprint(&settings.to_string()))
}

pub(super) fn register(tx: &Transaction<'_>, id: i64, step: &Step, flow: &Flow) -> Result<()> {
    // Human decisions already have a gate. A timer has no result to approve.
    if matches!(
        step.agent,
        StepKind::Approval | StepKind::Proposal | StepKind::Wait | StepKind::Parallel
    ) {
        return Ok(());
    }
    let Some(repo) = tx
        .query_row(
            "SELECT repo FROM runs JOIN automatic ON run=id WHERE id=?",
            [id],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    else {
        return Ok(());
    };
    let key = digest(tx, &repo, step, flow)?;
    tx.execute("INSERT INTO first_trials(run,repo,digest)
        SELECT ?1,?2,?3 WHERE NOT EXISTS(SELECT 1 FROM first_trials WHERE repo=?2 AND digest=?3 AND accepted IS NOT NULL)",
        params![id,repo,key])?;
    Ok(())
}
pub(crate) fn release(tx: &Transaction<'_>, job: &Job, answer: bool) -> Result<()> {
    super::advance(tx, job, answer)?;
    tx.execute("INSERT INTO effects(run,marker,state) SELECT run,?,'Pending' FROM automatic WHERE run=? AND publish",params![format!("<!-- mergeyard:{} -->",uuid::Uuid::new_v4()),job.id])?;
    Ok(())
}
// A matching result may already have been accepted while this job was
// computing. Only results produced in the same mode can use that proof.
pub(crate) fn hold(tx: &Transaction<'_>, job: &Job, answer: bool) -> Result<bool> {
    tx.execute("DELETE FROM first_trials AS f WHERE run=? AND accepted IS NULL
      AND EXISTS(SELECT 1 FROM first_trials a WHERE a.repo=f.repo AND a.digest=f.digest AND a.accepted IS NOT NULL)
      AND EXISTS(SELECT 1 FROM step_info WHERE run_id=f.run AND agent NOT IN ('command','notify'))",
       [job.id])?;
    Ok(tx.execute(
        "UPDATE first_trials SET answer=? WHERE run=? AND accepted IS NULL",
        params![answer, job.id],
    )? == 1)
}

// The caller commits both successful promotions and permanent invalidations.
// Permission and identity checks must be complete before recording acceptance.
pub(super) fn promote(tx: &Transaction<'_>, job: &Job, device: &str, pr: &Value) -> Result<bool> {
    let obsolete = |reason: &str| -> Result<bool> {
        tx.execute(
            "UPDATE runs SET state='Superseded',result=?,updated=unixepoch() WHERE id=?",
            params![reason, job.id],
        )?;
        Ok(false)
    };
    let (body,id,key,answer)=tx.query_row("SELECT w.body,b.step,f.digest,f.answer FROM first_trials f JOIN bindings b USING(run)
        JOIN workflows w ON w.repo=f.repo AND w.version=b.workflow WHERE f.run=? AND f.accepted IS NULL AND f.answer IS NOT NULL",
        [job.id],|r|Ok((r.get(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,bool>(3)?)))?;
    let flow = super::decode(body)?;
    let step = flow.find(&id).ok_or(rusqlite::Error::InvalidQuery)?;
    if digest(tx, &job.repo, step, &flow)? != key {
        return obsolete(
            "Step settings or project permissions changed. This first result is no longer valid.",
        );
    }
    if let Some(body) = tx
        .query_row("SELECT body FROM drafts WHERE run=?", [job.id], |r| {
            r.get::<_, String>(0)
        })
        .optional()?
    {
        let drafts: Vec<crate::edits::Edit> =
            serde_json::from_str(&body).map_err(|_| rusqlite::Error::InvalidQuery)?;
        for edit in drafts {
            if let Err(reason) =
                crate::edits::check_access(tx, &job.repo, edit.actor.as_deref(), &edit.path)
            {
                return obsolete(reason);
            }
        }
    }
    let sending = step.agent == StepKind::Notify
        && tx.query_row(
            "SELECT publish FROM projects WHERE repo=?",
            [&job.repo],
            |r| r.get::<_, bool>(0),
        )?;
    if sending
        && !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM trial_recipients t JOIN contacts c ON c.id=t.contact
              JOIN run_scope s ON s.run=t.run WHERE t.run=?1 AND c.repo=?2
              AND c.login=lower(s.author) AND c.login=lower(?3) AND c.account=?4)",
            params![
                job.id,
                job.repo,
                pr["user"]["login"].as_str(),
                pr["user"]["id"].as_i64()
            ],
            |r| r.get::<_, bool>(0),
        )?
    {
        return obsolete("The PR author or linked Slack account changed. No message was sent.");
    }
    tx.execute(
        "UPDATE first_trials SET device=?,accepted=unixepoch() WHERE run=?",
        params![device, job.id],
    )?;
    // A custom script preview has no network. Only a run in the actual
    // environment may decide the outcome or verify a draft for publication.
    // Labels and titles can change without a new head. The administrator
    // accepts the rule; the live PR selects the path once the run resumes.
    if sending || matches!(step.agent, StepKind::Command | StepKind::Condition) {
        tx.execute(
            "UPDATE runs SET state='Queued',result=? WHERE id=?",
            params![
                if sending {
                    "Notification approved"
                } else if step.agent == StepKind::Condition {
                    "Rule approved. Checking the current pull request."
                } else {
                    "Offline preview approved. Waiting to run with network access."
                },
                job.id
            ],
        )?;
    } else {
        release(tx, job, answer)?;
    }
    Ok(true)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Accept {
    sha: String,
}
pub async fn accept(
    State(app): State<App>,
    Path(id): Path<i64>,
    Extension(actor): Extension<Access>,
    Json(request): Json<Accept>,
) -> StatusCode {
    record_answer(
        &app.db,
        id,
        &actor.device,
        Answer {
            proposal: false,
            sha: request.sha,
            yes: true,
        },
        true,
    )
    .await
    .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
}
