//! Connects a coding agent's tools to its workspace in the project VM.
use super::{Machine, Task, linux, revision};
use crate::{
    coder::{Call, Reply, Session, Tools},
    edits::{Edit, FileEdit},
    github::Pull,
    review::{endpoint, setting},
    store::Store,
    workflow::Step,
};
use rusqlite::params;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

pub(super) mod claude;

/// How long an agent may work on a project's environment.
pub(super) const REPAIR: Duration = Duration::from_secs(5400);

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
impl Store {
    /// A retry starts over. Keep the log bounded to recent runs.
    pub(super) fn clear_activity(&self, run: i64) -> Result<(), String> {
        self.0
            .lock()
            .unwrap()
            .execute(
                "DELETE FROM agent_activity WHERE run=?1 OR run<?1-500",
                [run],
            )
            .map_err(|_| "Cannot record the agent's work")?;
        Ok(())
    }
    fn log_start(&self, run: i64, kind: &str, title: &str) -> Result<i64, String> {
        let db = self.0.lock().unwrap();
        db.execute(
            "INSERT INTO agent_activity(run,kind,title) VALUES(?,?,?)",
            params![run, kind, cut(title, 4000)],
        )
        .map_err(|_| "Cannot record the agent's work")?;
        Ok(db.last_insert_rowid())
    }
    fn log_end(&self, id: i64, body: &str, ok: bool) -> Result<(), String> {
        self.0
            .lock()
            .unwrap()
            .execute(
                "UPDATE agent_activity SET body=?,ok=?,finished=unixepoch() WHERE id=?",
                params![cut(body, 6000), ok, id],
            )
            .map_err(|_| "Cannot record the agent's work")?;
        Ok(())
    }
}

pub(super) struct Bench<'a, 'b, M> {
    db: &'a Store,
    task: &'a Task,
    /// None while an agent works on the machine instead of the code.
    step: Option<&'a Step>,
    sha: &'a str,
    pub(super) unit: &'a mut linux::Unit<'b>,
    edits: Vec<Edit>,
    commands: u32,
    /// The job holds the whole VM.
    whole: bool,
    /// Root and Docker access is prepared.
    shared: bool,
    end: Instant,
    machine: std::marker::PhantomData<fn() -> M>,
}
impl<'a, 'b, M: Machine> Bench<'a, 'b, M> {
    pub(super) fn new(
        db: &'a Store,
        task: &'a Task,
        step: Option<&'a Step>,
        sha: &'a str,
        unit: &'a mut linux::Unit<'b>,
        edits: Vec<Edit>,
    ) -> Self {
        Self {
            db,
            task,
            step,
            sha,
            unit,
            edits,
            commands: 0,
            whole: false,
            shared: false,
            end: Instant::now() + step.map_or(REPAIR, limit),
            machine: std::marker::PhantomData,
        }
    }
    /// Give this job the whole VM. Other jobs finish first.
    async fn reserve(&mut self) -> Result<Result<(), String>, String> {
        if self.whole {
            return Ok(Ok(()));
        }
        let id = self.task.job.id;
        let failed = |_| "Cannot reserve the runner".to_owned();
        if !self.db.claim_machine(id).map_err(failed)? {
            return Ok(Err("Another job already uses or waits for the whole machine. Continue without it, or try again later.".into()));
        }
        while !self.db.machine_is_free(id).map_err(failed)? {
            self.db
                .progress(id, "Waiting for other jobs to use the whole machine")?;
            if Instant::now() >= self.end {
                return Ok(Err("Other jobs did not finish in time.".into()));
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        self.unit.budget.memory = M::LIMITS.memory;
        self.unit.budget.cpu = M::LIMITS.cpu;
        self.whole = true;
        Ok(Ok(()))
    }
    /// Root and Docker reach beyond one job, so they need the VM alone.
    async fn share(&mut self) -> Result<Result<(), String>, String> {
        if self.shared {
            return Ok(Ok(()));
        }
        if let Err(reason) = self.reserve().await? {
            return Ok(Err(reason));
        }
        self.unit.prepare_shared::<M>().await?;
        self.shared = true;
        Ok(Ok(()))
    }
    fn accept(&self, raw: &str) -> Result<Vec<Edit>, String> {
        let step = self.step.ok_or("This job submits no code.")?;
        let files: Vec<FileEdit> =
            serde_json::from_str(raw).map_err(|_| "The change could not be read.")?;
        if files.is_empty() {
            return Err("No files differ from the starting commit. Files ignored by Git are not submitted. If no change is needed, submit with changed set to false.".into());
        }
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
            } else if let Err(reason) =
                self.db
                    .check_draft_access(&self.task.job.repo, file.actor.as_deref(), &file.path)
            {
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
}
impl<M: Machine> Tools for Bench<'_, '_, M> {
    async fn run(&mut self, call: Call) -> Result<Reply, String> {
        let id = self.task.job.id;
        self.commands += 1;
        let kind = if call.root {
            "root"
        } else if call.docker {
            "docker"
        } else {
            "command"
        };
        let row = self.db.log_start(id, kind, &call.line)?;
        if (call.root || call.docker)
            && let Err(reason) = self.share().await?
        {
            self.db.log_end(row, &reason, false)?;
            return Ok(Reply {
                text: reason,
                ok: false,
            });
        }
        self.db.progress(
            id,
            // Everyone can see this line. The command itself is for administrators.
            &format!("Agent · command {}", self.commands),
        )?;
        let started = Instant::now();
        let result = self
            .unit
            .command::<M>(&linux::Command {
                line: &call.line,
                seconds: call.seconds,
                root: call.root,
                docker: call.docker,
            })
            .await?;
        let (text, ok) = match result {
            Some((0, out)) => (out, true),
            Some((124 | 137, out)) if started.elapsed().as_secs() >= call.seconds => (
                format!("Stopped after {} seconds.\n{out}", call.seconds),
                false,
            ),
            Some((code, out)) => (format!("Exit status {code}\n{out}"), false),
            None => {
                let used = self.unit.budget.memory;
                let hint = if self.whole {
                    "Use less memory, for example fewer parallel build workers.".into()
                } else {
                    match self.reserve().await? {
                        Ok(()) => format!(
                            "You now have {} MiB. Run it again.",
                            self.unit.budget.memory
                        ),
                        Err(reason) => reason,
                    }
                };
                (
                    format!(
                        "The machine stopped this command. It probably needed more than its {used} MiB of memory. {hint}"
                    ),
                    false,
                )
            }
        };
        self.db.log_end(row, &text, ok)?;
        let text = if text.trim().is_empty() {
            "(no output)".into()
        } else {
            text
        };
        Ok(Reply { text, ok })
    }
    async fn submit(&mut self, summary: &str, changed: bool) -> Result<Result<(), String>, String> {
        let id = self.task.job.id;
        let row = self.db.log_start(id, "submit", summary)?;
        self.db.progress(id, "Checking the submitted change")?;
        let checked = if changed {
            match self.unit.collect::<M>().await? {
                Ok(raw) => self.accept(&raw),
                Err(reason) => Err(reason),
            }
        } else {
            Ok(Vec::new())
        };
        let added = match checked {
            Ok(added) => added,
            Err(reason) => {
                self.db.log_end(row, &reason, false)?;
                return Ok(Err(reason));
            }
        };
        let (current, ..) = revision(self.db, &self.task.job).await?;
        if current != self.sha {
            return Err("The PR changed during the work. Retry on the new revision.".into());
        }
        let text = format!("{} files accepted", added.len());
        let count = self.edits.len();
        self.edits.extend(added);
        if let Err(reason) = self.db.save_edits(id, &self.edits) {
            self.edits.truncate(count);
            self.db.log_end(row, &reason, false)?;
            return Ok(Err(reason));
        }
        self.db.log_end(row, &text, true)?;
        Ok(Ok(()))
    }
    fn note(&mut self, text: &str) {
        // The next command reports a storage error. A note alone never ends work.
        if let Ok(row) = self.db.log_start(self.task.job.id, "note", text) {
            let _ = self.db.log_end(row, "", true);
        }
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

#[allow(clippy::too_many_arguments)]
pub(super) async fn work<M: Machine>(
    db: &Store,
    task: &Task,
    unit: &mut linux::Unit<'_>,
    step: &Step,
    sha: &str,
    edits: Vec<Edit>,
    changes: Vec<u8>,
    archive: Vec<u8>,
) -> Result<(String, bool), String> {
    let id = task.job.id;
    let (repo, actor) = (&task.job.repo, step.actor.as_deref());
    crate::edits::check_step(&db.0.lock().unwrap(), repo, actor, &step.path)?;
    let own = step.runs_claude();
    let key = if own {
        setting(crate::connections::CLAUDE_TOKEN).ok_or(claude::SIGN_IN)?
    } else {
        setting("MERGEYARD_ANTHROPIC_KEY").ok_or("Missing model connection")?
    };
    let model = step
        .model()
        .or_else(|| setting("MERGEYARD_MODEL"))
        .ok_or("Missing model")?;
    let evidence = db
        .inputs(id, step)
        .map_err(|e| crate::workflow::inputs::input_error(e).1)?;
    db.clear_activity(id)?;
    db.progress(id, "Preparing the agent's workspace")?;
    let client = reqwest::Client::builder()
        .user_agent("MergeYard")
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|_| "Cannot start client")?;
    let request = db
        .request_subject(&task.job)
        .map_err(|_| Store::STATUS_ERROR)?;
    let mut source = subject(task, &client, request.as_ref()).await?;
    if let Some((branch, _)) = db.start(id).map_err(|_| Store::STATUS_ERROR)? {
        source["startedFrom"] = json!(branch);
    }
    unit.open_workspace::<M>(changes, archive).await?;
    db.progress(id, "Agent is reading the task")?;
    let time = limit(step);
    let mut bench = Bench::<M>::new(db, task, Some(step), sha, unit, edits);
    let url = endpoint("https://api.anthropic.com");
    let system = step.system_prompt(request.is_some());
    let session = Session {
        url: &url,
        key: &key,
        model: &model,
        system: &system,
        context: step
            .context(source, evidence, request.is_some())
            .to_string(),
        time,
        tokens: step.token_limit,
    };
    let done = if own {
        claude::work(session, &mut bench).await?
    } else {
        crate::coder::work(session, &mut bench).await?
    };
    let state = if done.changed {
        "Nothing was published."
    } else {
        "No change was submitted."
    };
    Ok((
        format!(
            "{}\n\n{state} Commands: {}. Model tokens: {}.",
            done.summary, bench.commands, done.tokens
        ),
        done.changed,
    ))
}
