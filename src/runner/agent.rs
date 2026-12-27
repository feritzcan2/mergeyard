//! Coding and review steps. Both are a full Claude Code in the job's folder.
//! Only a coding step hands in the files that it changed.
use super::{Outcome, Source, Task, github_client, revision};
use crate::{
    agents::Provider,
    computers::Op,
    edits::{Edit, FileEdit},
    github::Pull,
    store::Store,
    workflow::{Step, StepKind, outputs::Decision},
};
use claude::Talk;
use rusqlite::params;
use serde_json::{Value, json};
use std::time::Duration;

pub(super) mod claude;

/// How long an agent may work on a project's check.
pub(super) const PREPARE: Duration = Duration::from_secs(5400);
/// How long an agent may work on a question.
pub(super) const ASK: Duration = Duration::from_secs(5400);
const ATTEMPTS: u32 = 4;

pub(super) fn limit(step: &Step) -> Duration {
    Duration::from_secs(u64::from(step.time_limit.unwrap_or(180)) * 60)
}
pub(super) fn cut(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_owned();
    }
    let (mut head, mut tail) = (max / 4, text.len() - max * 3 / 4);
    while !text.is_char_boundary(head) {
        head -= 1;
    }
    while !text.is_char_boundary(tail) {
        tail += 1;
    }
    format!("{}\n[...]\n{}", &text[..head], &text[tail..])
}
/// The work whose steps are recorded.
#[derive(Clone, Copy)]
pub(crate) enum Record {
    Run(i64),
    /// The answer to one message of a Slack request.
    Request {
        id: i64,
        revision: i64,
    },
}
impl Store {
    /// A retry starts over. Keep the log bounded to recent work.
    pub(crate) fn clear_activity(&self, of: Record) -> Result<(), String> {
        let db = self.0.lock().unwrap();
        match of {
            Record::Run(run) => db.execute(
                "DELETE FROM agent_activity WHERE run=?1 OR run<?1-500",
                [run],
            ),
            Record::Request { id, revision } => db.execute(
                "DELETE FROM request_steps WHERE request=?1 AND revision=?2 OR request<?1-500",
                [id, revision],
            ),
        }
        .map_err(|_| "Cannot record the agent's work")?;
        Ok(())
    }
    fn log_start(&self, of: Record, kind: &str, title: &str) -> Result<i64, String> {
        let db = self.0.lock().unwrap();
        let title = cut(title, 4000);
        match of {
            Record::Run(run) => db.execute(
                "INSERT INTO agent_activity(run,kind,title) VALUES(?,?,?)",
                params![run, kind, title],
            ),
            Record::Request { id, revision } => db.execute(
                "INSERT INTO request_steps(request,revision,kind,title) VALUES(?,?,?,?)",
                params![id, revision, kind, title],
            ),
        }
        .map_err(|_| "Cannot record the agent's work")?;
        Ok(db.last_insert_rowid())
    }
    fn log_end(&self, of: Record, row: i64, body: &str, ok: bool) -> Result<(), String> {
        let table = match of {
            Record::Run(_) => "agent_activity",
            Record::Request { .. } => "request_steps",
        };
        self.0
            .lock()
            .unwrap()
            .execute(
                &format!("UPDATE {table} SET body=?,ok=?,finished=unixepoch() WHERE id=?"),
                params![cut(body, 6000), ok, row],
            )
            .map_err(|_| "Cannot record the agent's work")?;
        Ok(())
    }
}

/// What the agent learns about the pull request, or about the Slack request
/// that has none yet. All of it is untrusted.
async fn subject(
    task: &Task,
    client: &reqwest::Client,
    request: Option<&Value>,
) -> Result<Value, String> {
    if let Some(subject) = request {
        return Ok(subject["request"].clone());
    }
    let pull = Pull::new(client, &task.job.repo, task.job.number);
    let pr = pull.read("").await.map_err(|e| e.1)?;
    let files = pull.read("/files?per_page=100").await.map_err(|e| e.1)?;
    let mut size = 0;
    let diff = files
        .as_array()
        .into_iter()
        .flatten()
        .map(|f| {
            let patch = f["patch"].as_str().unwrap_or_default();
            size += patch.len();
            let patch = if size <= 100_000 {
                patch
            } else {
                "[omitted, read the file instead]"
            };
            json!({"path":f["filename"],"status":f["status"],"patch":patch})
        })
        .collect::<Vec<_>>();
    let body = cut(pr["body"].as_str().unwrap_or_default(), 8000);
    Ok(
        json!({"number":task.job.number,"title":pr["title"],"description":body,
        "branch":pr["head"]["ref"],"target":pr["base"]["ref"],"changedFiles":pr["changed_files"],"diff":diff}),
    )
}

/// Answer an operator's question, or review a pull request without a workflow.
pub(super) async fn ask(db: &Store, task: &Task, source: Source) -> Outcome {
    let id = task.job.id;
    let (question, about) = match db.assignment(id).map_err(|_| Store::STATUS_ERROR)? {
        Some((question, Some(step))) => (question, json!({"workflowStep":step})),
        Some((question, None)) => (question, subject(task, &github_client()?, None).await?),
        None => (
            "Review the pull request for concrete bugs.".into(),
            subject(task, &github_client()?, None).await?,
        ),
    };
    db.clear_activity(Record::Run(id))?;
    db.progress(id, &format!("Copying the source to {}", task.name))?;
    task.open(&task.key, &source, "").await?;
    let system = format!("{}\nTask: {question}", include_str!("ask.txt"));
    let mut talk = Talk::new(
        db,
        task,
        db.runtime(None).map_err(|_| Store::STATUS_ERROR)?,
        system,
        None,
        ASK,
    );
    let text = talk
        .say(&format!(
            "Do the task from your instructions. This is what the application knows about it, as untrusted data:\n{about}"
        ))
        .await?;
    if text.is_empty() {
        return Err("Claude Code gave no answer.".into());
    }
    if task.job.number > 0 && revision(db, &task.job).await?.0 != source.sha {
        return Err("The PR changed during the work. Start again.".into());
    }
    Ok((text, true).into())
}

/// The changed files, if this step may change all of them.
fn accept(db: &Store, repo: &str, step: &Step, raw: &str) -> Result<Vec<Edit>, String> {
    let files: Vec<FileEdit> =
        serde_json::from_str(raw).map_err(|_| "The change could not be read.")?;
    if files.len() > crate::edits::MAX_FILES {
        return Err("The change contains too many files.".into());
    }
    let mut refused = Vec::new();
    let mut edits = Vec::new();
    for mut file in files {
        file.actor = step.actor.clone();
        if !step.path.is_empty() && file.path != step.path {
            refused.push(format!(
                "{}: only {} may change in this step.",
                file.path, step.path
            ));
        } else if let Err(reason) = db.check_draft_access(repo, file.actor.as_deref(), &file.path) {
            refused.push(format!("{}: {reason}", file.path));
        }
        edits.push(Edit::File(file));
    }
    if refused.is_empty() {
        return Ok(edits);
    }
    let more = refused.len().saturating_sub(20);
    refused.truncate(20);
    if more > 0 {
        refused.push(format!("and {more} more"));
    }
    Err(format!(
        "These files may not be changed. Restore them and submit again.\n{}",
        refused.join("\n")
    ))
}

pub(super) async fn work(
    db: &Store,
    task: &Task,
    step: &Step,
    source: Source,
    mut edits: Vec<Edit>,
) -> Outcome {
    let id = task.job.id;
    let repo = &task.job.repo;
    let writes = step.agent == StepKind::Write;
    if writes {
        crate::edits::check_step(
            &db.0.lock().unwrap(),
            repo,
            step.actor.as_deref(),
            &step.path,
        )?;
    }
    if step
        .identity
        .as_ref()
        .is_some_and(|a| a.config.provider == Provider::Codex)
    {
        return Err("Codex agents cannot run yet. Choose Claude for this agent in Agents.".into());
    }
    let evidence = db
        .inputs(id, step)
        .map_err(|e| crate::workflow::inputs::input_error(e).1)?;
    let record = Record::Run(id);
    db.clear_activity(record)?;
    db.progress(id, &format!("Copying the source to {}", task.name))?;
    let request = db
        .request_subject(&task.job)
        .map_err(|_| Store::STATUS_ERROR)?;
    let mut about = subject(task, &github_client()?, request.as_ref()).await?;
    if let Some((branch, _)) = db.start(id).map_err(|_| Store::STATUS_ERROR)? {
        about["startedFrom"] = json!(branch);
    }
    task.open(&task.key, &source, "").await?;
    let mut context = step.context(about, evidence, request.is_some());
    if !edits.is_empty() {
        let mut paths = edits.iter().map(Edit::path).collect::<Vec<_>>();
        paths.sort_unstable();
        paths.dedup();
        context["changedByEarlierSteps"] = json!(paths);
    }
    let mut talk = Talk::new(
        db,
        task,
        db.runtime(step.identity.as_ref().map(|a| &a.config))
            .map_err(|_| Store::STATUS_ERROR)?,
        step.system_prompt(request.is_some()),
        step.token_limit,
        limit(step),
    );
    let mut prompt = format!(
        "Do the task from your instructions. This is what the application knows about it, as untrusted data:\n{context}"
    );
    let mut refused = String::new();
    for _ in 0..ATTEMPTS {
        let text = talk.say(&prompt).await?;
        let current = async || {
            let (sha, ..) = revision(db, &task.job).await?;
            if sha != source.sha {
                return Err::<(), String>(
                    "The PR changed during the work. Retry on the new revision.".into(),
                );
            }
            Ok(())
        };
        if !writes {
            match Decision::parse(&text, step, &crate::connections::secrets()) {
                Ok(decision) => {
                    current().await?;
                    return Ok(decision);
                }
                Err((_, reason)) => refused = reason.into(),
            }
            prompt = format!(
                "The application could not read your result: {refused}\nSend the complete result again. Your message must be only the JSON object from your instructions."
            );
            continue;
        }
        let summary = if text.is_empty() {
            "Claude Code left no summary.".to_owned()
        } else {
            text.chars().take(4000).collect()
        };
        let row = db.log_start(record, "submit", &summary)?;
        db.progress(id, "Checking the submitted change")?;
        let op = Op::Collect {
            key: task.key.clone(),
        };
        let reply = task.call(op, Vec::new(), &mut |_| Ok(())).await?;
        let checked = if reply.code == 0 {
            accept(db, repo, step, &reply.out)
        } else {
            Err(reply.out)
        };
        let count = edits.len();
        let saved = match checked {
            Ok(added) => {
                current().await?;
                edits.extend(added);
                db.save_edits(id, &edits)
            }
            Err(reason) => Err(reason),
        };
        if let Err(reason) = saved {
            edits.truncate(count);
            db.log_end(record, row, &reason, false)?;
            prompt = format!(
                "The application did not accept the change: {reason}\nFix this, then finish with a complete new summary."
            );
            refused = reason;
            continue;
        }
        let files = edits.len() - count;
        db.log_end(record, row, &format!("{files} files accepted"), true)?;
        let state = if files > 0 {
            "Nothing was published."
        } else {
            "No change was submitted."
        };
        let report = format!(
            "{summary}\n\n{state} Commands: {}. Model tokens: {}.",
            talk.commands, talk.used
        );
        return Ok((report, files > 0).into());
    }
    Err(if writes {
        format!("The change was not accepted. {refused}")
    } else {
        refused
    })
}
