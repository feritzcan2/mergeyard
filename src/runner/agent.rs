//! Coding and review steps. Both are a full coding agent in the job's folder.
//! A coding step publishes its own work, and a review step its own review.
use super::{Outcome, Source, Task, github_client, repair, revision};
use crate::{
    computers::{Op, Reply},
    github::{Access, Pull},
    published::{self, Duty, Found},
    store::Store,
    workflow::{
        Step, StepKind,
        inputs::{Evidence, Files},
        outputs::{Decision, split_message},
    },
};
use rusqlite::params;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

pub(super) mod talk;
use talk::Talk;

/// How long an agent may work on a question.
pub(super) const ASK: Duration = Duration::from_secs(5400);
/// How often an agent may correct a result that the application cannot read.
pub(super) const ATTEMPTS: u32 = 4;
/// How often the application looks for the work of a coding agent.
const DELIVERIES: u32 = 2;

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
pub(crate) enum Record<'a> {
    Run(i64),
    /// The answer to one message of a Slack request.
    Request {
        id: i64,
        revision: i64,
    },
    /// One turn of Assistant, kept only while it works.
    Chat(&'a str),
    /// The last test of the way that a project's jobs run.
    Way(&'a str),
}
impl Store {
    /// A retry starts over. Keep the log bounded to recent work.
    pub(crate) fn clear_activity(&self, of: Record) -> Result<(), String> {
        let db = self.0.lock().unwrap();
        match of {
            Record::Run(run) => db
                .execute("DELETE FROM run_looks WHERE run=?1 OR run<?1-500", [run])
                .and_then(|_| {
                    db.execute(
                        "DELETE FROM agent_activity WHERE run=?1 OR run<?1-500",
                        [run],
                    )
                }),
            Record::Request { id, revision } => db.execute(
                "DELETE FROM request_steps WHERE request=?1 AND revision=?2 OR request<?1-500",
                [id, revision],
            ),
            Record::Chat(turn) => db.execute("DELETE FROM assistant_steps WHERE turn=?", [turn]),
            Record::Way(repo) => db.execute("DELETE FROM project_way_steps WHERE repo=?", [repo]),
        }
        .map_err(|_| "Cannot record the agent's work")?;
        Ok(())
    }
    pub(super) fn log_start(&self, of: Record, kind: &str, title: &str) -> Result<i64, String> {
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
            Record::Chat(turn) => db.execute(
                "INSERT INTO assistant_steps(turn,kind,title) VALUES(?,?,?)",
                params![turn, kind, title],
            ),
            Record::Way(repo) => db.execute(
                "INSERT INTO project_way_steps(repo,kind,title) VALUES(?,?,?)",
                params![repo, kind, title],
            ),
        }
        .map_err(|_| "Cannot record the agent's work")?;
        Ok(db.last_insert_rowid())
    }
    pub(super) fn log_end(&self, of: Record, row: i64, body: &str, ok: bool) -> Result<(), String> {
        self.log_body(of, row, &cut(body, 6000), Some(ok))
    }
    /// Without a result the step goes on.
    fn log_body(&self, of: Record, row: i64, body: &str, ok: Option<bool>) -> Result<(), String> {
        let table = match of {
            Record::Run(_) => "agent_activity",
            Record::Request { .. } => "request_steps",
            Record::Chat(_) => "assistant_steps",
            Record::Way(_) => "project_way_steps",
        };
        self.0
            .lock()
            .unwrap()
            .execute(
                &format!(
                    "UPDATE {table} SET body=?1,ok=?2,finished=iif(?2 IS NULL,NULL,unixepoch()) WHERE id=?3"
                ),
                params![body, ok, row],
            )
            .map_err(|_| "Cannot record the agent's work")?;
        Ok(())
    }
}

/// Records what a computer does before the work begins. [`computers::Line`]
/// says how it tells its steps.
///
/// [`computers::Line`]: crate::computers::Line
pub(crate) struct Opening<'a> {
    db: &'a Store,
    of: Record<'a>,
    step: Option<i64>,
    out: String,
    /// Whether there is output that is not saved yet.
    fresh: bool,
    saved: Instant,
}
impl<'a> Opening<'a> {
    /// What is kept of the output of one step.
    const OUTPUT: usize = 20_000;

    pub(crate) fn new(db: &'a Store, of: Record<'a>) -> Self {
        Self {
            db,
            of,
            step: None,
            out: String::new(),
            fresh: false,
            saved: Instant::now(),
        }
    }
    pub(crate) fn note(&mut self, text: &str) -> Result<(), String> {
        let row = self.db.log_start(self.of, "note", text)?;
        self.db.log_end(self.of, row, "", true)
    }
    /// Returns whether a new step begins.
    pub(crate) fn line(&mut self, text: &str) -> Result<bool, String> {
        let Some(out) = text.strip_prefix('\t') else {
            self.end("")?;
            self.step = Some(self.db.log_start(self.of, "tool", text)?);
            return Ok(true);
        };
        self.out.push_str(out);
        self.out.push('\n');
        if self.out.len() > 2 * Self::OUTPUT {
            self.out = cut(&self.out, Self::OUTPUT);
        }
        self.fresh = true;
        self.save()?;
        Ok(false)
    }
    /// Shows the output so far, at most once a second.
    pub(crate) fn save(&mut self) -> Result<(), String> {
        if let Some(step) = self.step
            && self.fresh
            && self.saved.elapsed() > Duration::from_secs(1)
        {
            self.fresh = false;
            self.saved = Instant::now();
            let out = cut(&self.out, Self::OUTPUT);
            self.db.log_body(self.of, step, &out, None)?;
        }
        Ok(())
    }
    /// The last step is over, either well or with a problem.
    pub(crate) fn end(&mut self, problem: &str) -> Result<(), String> {
        let out = std::mem::take(&mut self.out) + problem;
        self.fresh = false;
        let Some(step) = self.step.take() else {
            return Ok(());
        };
        let out = cut(&out, Self::OUTPUT);
        self.db
            .log_body(self.of, step, &out, Some(problem.is_empty()))
    }
    /// The same for the answer of the computer.
    pub(crate) fn close(&mut self, reply: &Result<Reply, String>) -> Result<(), String> {
        self.end(match reply {
            Ok(reply) if reply.code == 0 => "",
            Ok(reply) => &reply.out,
            Err(reason) => reason,
        })
    }
}

/// The changed files with their patches. GitHub lists at most 3,000.
async fn changes(pull: &Pull<'_>) -> Result<Vec<Value>, String> {
    let mut all = Vec::new();
    for page in 1..=30 {
        let next = if page == 1 {
            String::new()
        } else {
            format!("&page={page}")
        };
        let part = pull.read(&format!("/files?per_page=100{next}")).await;
        let Value::Array(part) = part.map_err(|e| e.1)? else {
            break;
        };
        let last = part.len() < 100;
        all.extend(part);
        if last {
            break;
        }
    }
    Ok(all)
}
/// The patches that fit into a prompt. One big file must not push out the
/// others, so the prompt points to the file with the whole diff for it.
fn diff(changes: &[Value], files: &mut Files) -> (Vec<Value>, Option<&'static str>) {
    const FILE: &str = "pull-request.diff";
    const ONE: usize = 30_000;
    let mut room: usize = 100_000;
    let mut whole = String::new();
    let mut left = false;
    let shown = changes
        .iter()
        .map(|f| {
            let patch = f["patch"].as_str();
            whole.push_str(&format!(
                "=== {} ({})\n{}\n\n",
                f["filename"].as_str().unwrap_or_default(),
                f["status"].as_str().unwrap_or_default(),
                patch.unwrap_or("[GitHub has no patch for this file]")
            ));
            let patch = match patch {
                None => "[GitHub has no patch, so read the change with git]",
                Some(patch) if patch.len() <= ONE.min(room) => {
                    room -= patch.len();
                    patch
                }
                Some(_) => {
                    left = true;
                    "[too long for here, see diffFile]"
                }
            };
            json!({"path":f["filename"],"status":f["status"],"patch":patch})
        })
        .collect();
    if left {
        files.0.push((FILE.into(), whole));
    }
    (shown, left.then_some(FILE))
}

/// What the agent learns about the pull request or the work that started
/// without one. All of it is untrusted. Long text goes into `files`.
async fn subject(
    task: &Task,
    client: &reqwest::Client,
    request: Option<&Value>,
    files: &mut Files,
) -> Result<Value, String> {
    if let Some(subject) = request {
        let mut about = subject["request"].clone();
        if let Some(body) = about["body"].as_str().filter(|s| s.len() > 8000) {
            files.0.push(("issue.txt".into(), body.into()));
            about["body"] = json!(cut(body, 8000));
            about["descriptionFile"] = json!("issue.txt");
        }
        if let Some(talk) = about["comments"].as_str().filter(|s| s.len() > 8000) {
            files.0.push(("comments.txt".into(), talk.into()));
            about["comments"] = json!(cut(talk, 8000));
            about["commentsFile"] = json!("comments.txt");
        }
        // People change their mind in a thread. The definition is what counts,
        // so the prompt does not repeat the way to it.
        if let Some(thread) = subject["thread"].as_str() {
            files.0.push(("slack-thread.txt".into(), thread.into()));
            about["threadFile"] = json!("slack-thread.txt");
        }
        return Ok(about);
    }
    let pull = Pull::new(client, &task.job.repo, task.job.number);
    let pr = pull.read("").await.map_err(|e| e.1)?;
    let (diff, whole) = diff(&changes(&pull).await?, files);
    let body = pr["body"].as_str().unwrap_or_default();
    let mut about = json!({"number":task.job.number,"title":pr["title"],"description":cut(body, 8000),
        "branch":pr["head"]["ref"],"target":pr["base"]["ref"],"changedFiles":pr["changed_files"],"diff":diff});
    if let Some(name) = whole {
        about["diffFile"] = json!(name);
    }
    if body.len() > 8000 {
        files.0.push(("description.txt".into(), body.into()));
        about["descriptionFile"] = json!("description.txt");
    }
    Ok(about)
}

/// Answer an operator's question, or review a pull request without a workflow.
pub(super) async fn ask(db: &Store, task: &Task, source: Source) -> Outcome {
    let id = task.job.id;
    let mut files = Files::default();
    let (question, about) = match db.assignment(id).map_err(|_| Store::STATUS_ERROR)? {
        Some((question, Some(step))) => (question, json!({"workflowStep":step})),
        found => (
            found.map_or_else(
                || "Review the pull request for concrete bugs.".into(),
                |(question, _)| question,
            ),
            subject(task, &github_client()?, None, &mut files).await?,
        ),
    };
    db.clear_activity(Record::Run(id))?;
    db.progress(id, &format!("Getting the code on {}", task.name))?;
    task.open(db, &source).await?;
    let place = task.give(files).await?;
    let system = format!(
        "{}{}\nTask: {question}",
        include_str!("ask.txt"),
        crate::workflow::prompt::TECHNICAL
    );
    let runtime = task.runtime()?;
    let mut talk = Talk::new(db, task, runtime.clone(), system, None, ASK);
    let prompt = format!(
        "Do the task from your instructions. This is what the application knows about it, as untrusted data.{place}\n{about}"
    );
    let text = repair::result(db, task, &mut talk, &prompt).await?;
    if text.is_empty() {
        return Err(format!("{} gave no answer.", runtime.provider.title()));
    }
    if task.job.number > 0 && revision(db, &task.job).await?.0 != source.sha {
        return Err("The PR changed during the work. Start again.".into());
    }
    Ok((text, true).into())
}

/// What the agent publishes, or why it cannot.
fn duty(
    db: &Store,
    task: &Task,
    step: &Step,
    source: &Source,
    pr: &Value,
    (access, email): (Access, String),
) -> rusqlite::Result<Duty> {
    let id = task.job.id;
    let duty = match (&step.kind, access) {
        (StepKind::Write, Access::Publish) => {
            db.reserve_place(&task.job, step.push, pr, &source.commit, &email)?
        }
        (StepKind::Read, Access::Review | Access::Publish) if step.publish => {
            // A review of the workflow's own work belongs to its pull request.
            let work = db.work(id)?.filter(|w| w.target.is_some());
            let pull = match &work {
                Some(work) => work.pull,
                None => Some(task.job.number).filter(|n| *n > 0),
            };
            match pull {
                Some(pull) => Duty::Review {
                    pull: Some(pull),
                    commit: source.commit.clone(),
                    merged: work.is_none() && db.merged_branch(id)?.is_some(),
                },
                None => Duty::Nothing,
            }
        }
        _ => Duty::Nothing,
    };
    db.note_duty(id, &duty)?;
    Ok(duty)
}

/// What the job itself says about the commit on its branch.
enum Pushed {
    /// It is the commit that the job ended with. These files changed.
    All(Vec<String>),
    /// The job has newer commits.
    Part,
    /// The job does not build on it, so somebody else pushed it.
    Other,
}
async fn pushed(task: &Task, base: &str, tip: &str) -> Result<Pushed, String> {
    let mut files = Vec::new();
    let op = Op::Shell {
        key: task.key.clone(),
        script: format!(
            "git merge-base --is-ancestor {tip} HEAD 2>/dev/null || exit 3; test \"$(git rev-parse HEAD)\" = {tip} || exit 4; git -c core.quotePath=false diff --name-only {base} {tip}"
        ),
        seconds: 60,
    };
    let done = task
        .call(op, &mut |line| {
            files.push(line.to_owned());
            Ok(())
        })
        .await?;
    match done.code {
        0 => Ok(Pushed::All(files)),
        3 => Ok(Pushed::Other),
        4 => Ok(Pushed::Part),
        // A rule about the changed files must not see an empty list instead.
        _ => Err(format!(
            "Cannot tell which files changed. {}",
            done.out.trim()
        )),
    }
}

/// Checks on GitHub what a coding step published. What is missing is for the
/// agent, which can still make up for it.
async fn delivered(
    db: &Store,
    client: &reqwest::Client,
    task: &Task,
    duty: &Duty,
) -> Result<(Found, Option<String>), String> {
    let job = &task.job;
    let mut found = published::look(db, client, job.id).await.map_err(|e| e.1)?;
    if let Duty::Deliver { branch, .. } = duty {
        let Some((base, tip)) = published::range(db, job.id, &found) else {
            let missing = format!(
                "There is no new commit of yours on the branch {branch}. If your work changed something, commit it and push it there. If the Git server refuses that, say so: “Let agents push with this sign-in” in the Settings of the project may be off, or the sign-in may only read."
            );
            return Ok((found, Some(missing)));
        };
        let missing = match pushed(task, &base, &tip).await? {
            Pushed::All(files) => {
                found.changed(files);
                return Ok((found, None));
            }
            Pushed::Part => format!(
                "The branch {branch} is at {tip}, but you have checked out a newer commit. Push all of your work there."
            ),
            Pushed::Other => format!(
                "The newest commit on the branch {branch} is {tip}, which is not part of what you have checked out. Somebody else or an earlier attempt may have pushed it. Get it, make your work fit to it without losing either, and push the result there. Finish with that commit checked out."
            ),
        };
        // Later steps must not go on with it.
        found.tip = None;
        found.newer = true;
        return Ok((found, Some(missing)));
    }
    if found.newer {
        // The newer commit has its own workflow. This also ends the run.
        revision(db, job).await?;
        return Err("Someone pushed a newer commit to the pull request during the work.".into());
    }
    let missing = match duty {
        Duty::Push { branch } | Duty::Open { branch, .. } if found.tip.is_none() => format!(
            "There is no new commit of yours on the branch {branch}. If your work changed something, commit it and push it there."
        ),
        Duty::Open { branch, .. } if found.pull.is_none() => {
            format!(
                "Your commit is on the branch {branch}, but there is no open pull request from it. Open it."
            )
        }
        _ => return Ok((found, None)),
    };
    Ok((found, Some(missing)))
}

pub(super) async fn work(
    db: &Store,
    task: &Task,
    step: &Step,
    source: Source,
    pr: &Value,
) -> Outcome {
    let id = task.job.id;
    let writes = step.kind == StepKind::Write;
    let runtime = task.runtime()?;
    let Evidence {
        chosen,
        others,
        mut files,
    } = db
        .inputs(id, step)
        .map_err(|e| crate::workflow::inputs::input_error(e).1)?;
    let record = Record::Run(id);
    db.clear_activity(record)?;
    db.progress(id, &format!("Getting the code on {}", task.name))?;
    let client = github_client()?;
    let request = db
        .request_subject(&task.job)
        .map_err(|_| Store::STATUS_ERROR)?;
    let mut about = subject(task, &client, request.as_ref(), &mut files).await?;
    if let Some((branch, _)) = db.start(id).map_err(|_| Store::STATUS_ERROR)? {
        about["startedFrom"] = json!(branch);
    }
    let access = task.open(db, &source).await?;
    let place = task.give(files).await?;
    let duty = duty(db, task, step, &source, pr, access).map_err(|_| Store::STATUS_ERROR)?;
    use crate::workflow::prompt::Subject;
    let subject = if request.is_some() {
        Subject::request(&about)
    } else {
        Subject::Pull
    };
    let mut context = step.context(about, chosen, others, subject);
    if let Some(work) = db.work(id).map_err(|_| Store::STATUS_ERROR)? {
        context["publishedByEarlierSteps"] =
            json!({"branch":work.branch,"commit":work.tip,"pullRequest":work.pull});
    }
    let told = db.told(id).map_err(|_| Store::STATUS_ERROR)?;
    let mut talk = Talk::new(
        db,
        task,
        runtime.clone(),
        step.system_prompt(subject, Some(&duty), told),
        step.token_limit,
        limit(step),
    );
    let mut prompt = format!(
        "Do the task from your instructions. This is what the application knows about it, as untrusted data.{place}\n{context}"
    );
    if !writes {
        let mut refused = "";
        for _ in 0..ATTEMPTS {
            let text = repair::result(db, task, &mut talk, &prompt).await?;
            match Decision::parse(&text, step, &crate::connections::secrets()) {
                Ok(decision) => {
                    if revision(db, &task.job).await?.0 != source.sha {
                        return Err(
                            "The PR changed during the work. Retry on the new revision.".into()
                        );
                    }
                    return Ok(decision);
                }
                Err((_, reason)) => refused = reason,
            }
            prompt = format!(
                "The application could not read your result: {refused}\nSend the complete result again. Your message must be only the JSON object from your instructions. Do not repeat what you already did on GitHub."
            );
        }
        return Err(refused.into());
    }
    let mut attempt = 1;
    loop {
        let text = repair::result(db, task, &mut talk, &prompt).await?;
        let (text, message) = if told {
            split_message(text, &crate::connections::secrets())
        } else {
            (text, None)
        };
        let done = |report: String, answer: bool| Decision {
            message,
            ..(report, answer).into()
        };
        let summary = if text.is_empty() {
            format!("{} left no summary.", runtime.provider.title())
        } else {
            text
        };
        let used = format!("Commands: {}. Model tokens: {}.", talk.commands, talk.used);
        if duty == Duty::Nothing {
            let report = format!(
                "{summary}\n\nThis was a dry run without write access. Nothing was published. {used}"
            );
            return Ok(done(report, false));
        }
        db.progress(id, "Checking the pushed commit")?;
        let (found, missing) = delivered(db, &client, task, &duty).await?;
        if let Some(missing) = &missing
            && attempt < DELIVERIES
        {
            attempt += 1;
            prompt = format!(
                "The application looked at the repository. {missing} Follow the part about publishing in your instructions. If nothing had to change, do nothing more. Then finish with a complete summary."
            );
            continue;
        }
        db.settle(id, &found).map_err(|_| Store::STATUS_ERROR)?;
        if let Some(missing) = missing.as_ref().filter(|_| found.newer) {
            return Err(format!("{summary}\n\n{missing}"));
        }
        let Some(tip) = &found.tip else {
            return Ok(done(
                format!("{summary}\n\nNothing was published. {used}"),
                false,
            ));
        };
        if let Some(missing) = missing {
            return Err(format!("{summary}\n\n{missing}"));
        }
        let (branch, place) = match (&duty, found.pull) {
            (Duty::Push { branch }, _) => {
                published::arrived(&client, &task.job, tip).await;
                (branch, String::new())
            }
            (Duty::Deliver { branch, .. }, _) => (branch, String::new()),
            (Duty::Open { branch, .. }, Some(pull)) => (branch, format!(" Pull request #{pull}.")),
            _ => return Err(Store::STATUS_ERROR.into()),
        };
        let short = tip.get(..7).unwrap_or(tip);
        let report = format!("{summary}\n\nPushed {short} to {branch}.{place} {used}");
        return Ok(done(report, true));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_big_patch_leaves_room_for_the_others_and_stays_readable() {
        let change = |name: &str, patch: Option<String>| json!({"filename":name,"status":"modified","patch":patch});
        let mut files = Files::default();
        let small = [change("a.txt", Some("+a".into())), change("b.png", None)];
        let (shown, file) = diff(&small, &mut files);
        assert_eq!(shown[0]["patch"], "+a");
        assert!(shown[1]["patch"].as_str().unwrap().contains("with git"));
        assert!(file.is_none() && files.0.is_empty());

        let big = format!("+{}", "x".repeat(200_000));
        let mut all = vec![change("lock", Some(big.clone()))];
        all.extend((0..150).map(|i| change(&format!("{i}.txt"), Some(format!("+{i}")))));
        let (shown, file) = diff(&all, &mut files);
        assert_eq!(shown.len(), 151);
        assert_eq!(shown[0]["patch"], "[too long for here, see diffFile]");
        assert_eq!(shown[150]["patch"], "+149");
        assert_eq!(file, Some("pull-request.diff"));
        assert!(files.0[0].1.contains(&big) && files.0[0].1.contains("=== 149.txt"));
    }
}
