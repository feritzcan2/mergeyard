//! An approved Assistant plan covers read-only results for that exact version.
//! Other automated steps retain their first-result gate before routing or publication.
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
    // Names, answer labels, graph placement and outgoing edges do not change the calculation.
    let mut definition = s.clone();
    definition.name.clear();
    definition.labels = None;
    definition.yes = None;
    definition.no = None;
    definition.retry = None;
    definition.origin = None;
    definition.subflow = None;
    if let Some(identity) = &mut definition.identity {
        identity.name.clear();
        identity.version = 0;
    }
    let scope = if s.kind == StepKind::Write {
        tx.query_row("SELECT paths FROM draft_policy WHERE repo=?", [repo], |r| {
            r.get::<_, Option<String>>(0)
        })
        .optional()?
        .flatten()
    } else {
        None
    };
    let publishing = (s.kind == StepKind::Notify || s.publish)
        && tx.query_row("SELECT publish FROM projects WHERE repo=?", [repo], |r| {
            r.get::<_, bool>(0)
        })?;
    let prompt =
        matches!(s.kind, StepKind::Read | StepKind::Write).then(|| super::prompt::version(s));
    // Keep existing proofs for steps whose input contract did not change.
    let mut definition = json!(definition);
    // Steps had these fields when the first proofs were made.
    let fields = definition.as_object_mut().unwrap();
    let kind = fields.remove("type").unwrap();
    fields.insert("agent".into(), kind);
    fields.insert("project".into(), json!(""));
    let mut settings = json!([definition, scope, publishing, prompt]);
    if s.kind == StepKind::Write && crate::projects::allows_automation(tx, repo)? {
        settings.as_array_mut().unwrap().push(json!("automation"));
    }
    // A step for Slack requests reads a definition instead of a pull request.
    if prompt.is_some() && flow.serves_requests(&s.id) {
        settings.as_array_mut().unwrap().push(json!("request"));
    }
    let schemas = flow.input_schemas(s);
    if !schemas.is_empty() {
        settings.as_array_mut().unwrap().push(json!(schemas));
    }
    Ok(crate::edits::fingerprint(&settings.to_string()))
}

// The preview and dispatch must classify effects identically. Publishing can
// be enabled later without editing the graph, so check the live permission
// again for each bound run. This grant never creates a reusable trial digest.
pub(crate) fn requires_trial(step: &Step, reviewed: bool, publishing: bool) -> bool {
    match step.kind {
        StepKind::Read => !reviewed || (step.publish && publishing),
        StepKind::Condition | StepKind::Deployment => !reviewed,
        StepKind::Write | StepKind::Command | StepKind::Notify => true,
        // Human decisions already have a gate. Timers and forks have no decision.
        StepKind::Approval
        | StepKind::Proposal
        | StepKind::Wait
        | StepKind::Parallel
        | StepKind::Define => false,
    }
}

pub(super) fn register(tx: &Transaction<'_>, id: i64, step: &Step, flow: &Flow) -> Result<()> {
    let Some((repo, reviewed, publishing)) = tx
        .query_row(
            "SELECT r.repo,v.version IS NOT NULL,a.publish FROM runs r
             JOIN automatic a ON a.run=r.id JOIN bindings b ON b.run=r.id
             LEFT JOIN reviewed_flows v ON v.repo=r.repo AND v.version=b.workflow
             WHERE r.id=?",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, bool>(1)?,
                    r.get::<_, bool>(2)?,
                ))
            },
        )
        .optional()?
    else {
        return Ok(());
    };
    if !requires_trial(step, reviewed, publishing) {
        return Ok(());
    }
    let key = digest(tx, &repo, step, flow)?;
    tx.execute("INSERT INTO first_trials(run,repo,digest)
        SELECT ?1,?2,?3 WHERE NOT EXISTS(SELECT 1 FROM first_trials WHERE repo=?2 AND digest=?3 AND accepted IS NOT NULL)",
        params![id,repo,key])?;
    Ok(())
}
pub(crate) fn release(tx: &Transaction<'_>, job: &Job, answer: bool) -> Result<()> {
    super::advance(tx, job, answer)?;
    if job.request().is_some() {
        return crate::slack::progress::publish(tx, job);
    }
    tx.execute("INSERT INTO effects(run,marker,state) SELECT run,?,'Pending' FROM automatic WHERE run=? AND publish",params![format!("<!-- mergeyard:{} -->",uuid::Uuid::new_v4()),job.id])?;
    Ok(())
}
// A matching result may already have been accepted while this job was
// computing. Only results produced in the same mode can use that proof.
pub(crate) fn hold(tx: &Transaction<'_>, job: &Job, answer: bool) -> Result<bool> {
    tx.execute("DELETE FROM first_trials AS f WHERE run=? AND accepted IS NULL
      AND EXISTS(SELECT 1 FROM first_trials a WHERE a.repo=f.repo AND a.digest=f.digest AND a.accepted IS NOT NULL)
      AND EXISTS(SELECT 1 FROM step_info WHERE run_id=f.run AND type<>'notify')",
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
                crate::edits::check_access(tx, &job.repo, edit.actor(), edit.path())
            {
                return obsolete(reason);
            }
        }
    }
    let sending = step.kind == StepKind::Notify
        && tx.query_row(
            "SELECT publish FROM projects WHERE repo=?",
            [&job.repo],
            |r| r.get::<_, bool>(0),
        )?;
    // A request's message goes to the thread that asked. It has no recipient.
    if sending
        && job.request().is_none()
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
    // Labels and titles can change without a new head. The administrator
    // accepts the rule; the live PR selects the path once the run resumes.
    if sending || step.kind == StepKind::Condition {
        tx.execute(
            "UPDATE runs SET state='Queued',result=? WHERE id=?",
            params![
                if sending {
                    "Notification approved"
                } else {
                    "Rule approved. Checking the current pull request."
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
