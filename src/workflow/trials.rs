//! An approved Assistant plan covers read-only results for that exact version.
//! Other automated steps retain their first-result gate before the workflow goes on.
//! An administrator can switch that gate off for a project.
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

pub(crate) fn digest(s: &Step, flow: &Flow) -> String {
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
    // The definition says this as well. It stays here so that results accepted
    // by earlier versions keep their digest.
    let publishing = matches!(s.kind, StepKind::Notify | StepKind::Write) || s.publish;
    let prompt =
        matches!(s.kind, StepKind::Read | StepKind::Write).then(|| super::prompt::version(s));
    // Keep existing proofs for steps whose input contract did not change.
    let mut definition = json!(definition);
    // Steps had these fields when the first proofs were made.
    let fields = definition.as_object_mut().unwrap();
    let kind = fields.remove("type").unwrap();
    fields.insert("agent".into(), kind);
    fields.insert("project".into(), json!(""));
    fields.insert("path".into(), json!(""));
    let mut settings = json!([definition, null, publishing, prompt]);
    // A step for Slack requests reads a definition instead of a pull request.
    if prompt.is_some() && flow.serves_requests(&s.id) {
        settings.as_array_mut().unwrap().push(json!("request"));
    }
    if prompt.is_some() {
        let kinds: std::collections::BTreeSet<_> = flow
            .triggers
            .iter()
            .filter(|t| flow.reachable([t.entry()], None).contains(s.id.as_str()))
            .map(|t| t.kind())
            .collect();
        if !kinds.is_empty() {
            settings.as_array_mut().unwrap().push(json!(kinds));
        }
    }
    let schemas = flow.input_schemas(s);
    if !schemas.is_empty() {
        settings.as_array_mut().unwrap().push(json!(schemas));
    }
    crate::changes::fingerprint(&settings.to_string())
}

// The preview and dispatch must classify effects identically. An agent that
// may write to GitHub does so before anyone sees its first result. The gate
// only decides whether the workflow goes on from there. A report for a Slack
// thread is different, because the server posts it after the acceptance. This
// grant never creates a reusable trial digest.
pub(crate) fn requires_trial(step: &Step, reviewed: bool, thread: bool) -> bool {
    match step.kind {
        StepKind::Read if step.publish && thread => true,
        StepKind::Read | StepKind::Condition | StepKind::Deployment => !reviewed,
        StepKind::Write | StepKind::Command | StepKind::Notify => true,
        // Human decisions already have a gate. Timers and forks have no decision.
        StepKind::Approval
        | StepKind::Wait
        | StepKind::Parallel
        | StepKind::Define
        | StepKind::Proposal => false,
    }
}

/// Whether nobody has to review the first result of a step with these settings:
/// it was accepted before, or the project always accepts.
pub(crate) fn settled(tx: &Transaction<'_>, repo: &str, digest: &str) -> Result<bool> {
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM first_trials WHERE repo=?1 AND digest=?2 AND accepted IS NOT NULL)
             OR EXISTS(SELECT 1 FROM always_accept WHERE repo=?1)",
        params![repo, digest],
        |r| r.get(0),
    )
}

/// Returns whether the project exists. Results that already wait keep waiting,
/// because a person was asked about them.
fn always(tx: &Transaction<'_>, repo: &str, device: &str) -> Result<bool> {
    tx.execute(
        "INSERT INTO always_accept(repo,device) SELECT repo,?2 FROM projects WHERE repo=?1
         ON CONFLICT(repo) DO NOTHING",
        params![repo, device],
    )?;
    // `hold` settles the steps that are at work. A message has to know before
    // it starts, because it is only sent once nothing holds it.
    tx.execute(
        "DELETE FROM first_trials WHERE repo=? AND accepted IS NULL AND answer IS NULL
         AND run IN (SELECT id FROM runs WHERE state='Queued')
         AND run NOT IN (SELECT run FROM trial_recipients)",
        [repo],
    )?;
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM always_accept WHERE repo=?)",
        [repo],
        |r| r.get(0),
    )
}

pub(super) fn register(tx: &Transaction<'_>, id: i64, step: &Step, flow: &Flow) -> Result<()> {
    let Some((repo, reviewed, thread)) = tx
        .query_row(
            "SELECT r.repo,v.version IS NOT NULL,a.publish AND r.number<0 AND NOT EXISTS(SELECT 1 FROM request_sources WHERE request=-r.number) FROM runs r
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
    if !requires_trial(step, reviewed, thread) {
        return Ok(());
    }
    let key = digest(step, flow);
    if !settled(tx, &repo, &key)? {
        tx.execute(
            "INSERT INTO first_trials(run,repo,digest) VALUES(?,?,?)",
            params![id, repo, key],
        )?;
    }
    Ok(())
}
pub(crate) fn release(tx: &Transaction<'_>, job: &Job, answer: bool) -> Result<()> {
    super::advance(tx, job, answer)?;
    if let Some(id) = job.request()
        && super::triggers::is_slack(tx, id)?
    {
        return crate::slack::progress::publish(tx, job);
    }
    Ok(())
}
// A matching result may already have been accepted while this job was
// computing. Only results produced in the same mode can use that proof.
pub(crate) fn hold(tx: &Transaction<'_>, job: &Job, answer: bool) -> Result<bool> {
    tx.execute("DELETE FROM first_trials AS f WHERE run=? AND accepted IS NULL
      AND (EXISTS(SELECT 1 FROM first_trials a WHERE a.repo=f.repo AND a.digest=f.digest AND a.accepted IS NOT NULL)
        OR EXISTS(SELECT 1 FROM always_accept a WHERE a.repo=f.repo))
      AND EXISTS(SELECT 1 FROM step_info WHERE run_id=f.run AND type<>'notify')",
       [job.id])?;
    Ok(tx.execute(
        "UPDATE first_trials SET answer=? WHERE run=? AND accepted IS NULL",
        params![answer, job.id],
    )? == 1)
}

/// What an acceptance covers besides the result itself.
#[derive(Clone, Copy, PartialEq)]
pub(super) enum Grant {
    /// Later runs of the step with the same settings.
    Settings,
    /// Every later first result of the project.
    Project,
}

// The caller commits both successful promotions and permanent invalidations.
// Permission and identity checks must be complete before recording acceptance.
pub(super) fn promote(
    tx: &Transaction<'_>,
    job: &Job,
    device: &str,
    pr: &Value,
    grant: Grant,
) -> Result<bool> {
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
    if digest(step, &flow) != key {
        return obsolete(
            "Step settings or project permissions changed. This first result is no longer valid.",
        );
    }
    let sending = step.kind == StepKind::Notify;
    // A request's message goes to the thread that asked. It has no recipient.
    if sending
        && step.recipient.is_none()
        && job.request().is_none()
        && !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM trial_recipients t JOIN contacts c ON c.id=t.contact
              JOIN run_scope s ON s.run=t.run WHERE t.run=?1
              AND lower(s.author)=lower(?2) AND c.account=?3)",
            params![
                job.id,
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
    // Before the release, which starts the next step.
    if grant == Grant::Project {
        always(tx, &job.repo, device)?;
    }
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
    /// Also accept every later first result of the project.
    #[serde(default)]
    always: bool,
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
            sha: request.sha,
            yes: true,
            always: false,
        },
        Some(if request.always {
            Grant::Project
        } else {
            Grant::Settings
        }),
    )
    .await
    .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
}

/// Whether the first results of a project wait for a review.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Choice {
    repo: String,
    always: bool,
}
pub async fn choose(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Json(choice): Json<Choice>,
) -> crate::changes::Result<StatusCode> {
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    crate::changes::verify_admin(&tx, &actor.device)?;
    if !choice.always {
        tx.execute("DELETE FROM always_accept WHERE repo=?", [&choice.repo])?;
    } else if !always(&tx, &choice.repo, &actor.device)? {
        return Ok(StatusCode::CONFLICT);
    }
    tx.commit()?;
    Ok(StatusCode::NO_CONTENT)
}
