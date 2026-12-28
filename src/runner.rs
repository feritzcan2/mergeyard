//! Takes queued jobs and runs them on the computer chosen for their project.
//! The server fetches the source, keeps the queue and decides what a result
//! means. The computer only gets the source and works on it.
use crate::{
    agents::{Provider, Runtime},
    computers::{
        self, Lack, Op,
        ways::{self, Setup},
    },
    github::Access,
    published,
    review::{GITHUB, endpoint},
    store::{Job, Store},
    workflow::{StepKind, inputs::Files},
};
use reqwest::Client;
use rusqlite::{OptionalExtension, params};
use serde_json::Value;
use std::{collections::HashMap, time::Duration};

mod agent;
pub(crate) use agent::{Opening, Record};
pub(crate) mod desk;
pub(crate) mod outside;
pub(crate) mod repair;

/// A test script may run this long.
const CHECK_TIME: Duration = Duration::from_secs(7200);
/// What is kept of a script's output. The middle of a longer one is left out.
const OUTPUT: usize = 4 * 1024 * 1024;
/// Every view of a run loads its result, so that only has the end of a long
/// output. The agents of later steps get all that is kept.
const RESULT: usize = 128 * 1024;

pub(crate) const REPAIRS: [&str; 2] = [repair::TABLES, outside::TABLES];
pub(crate) const TABLES: &str =
    "CREATE TABLE IF NOT EXISTS leases(run INTEGER PRIMARY KEY,computer TEXT NOT NULL);
     CREATE TABLE IF NOT EXISTS asks(run INTEGER PRIMARY KEY REFERENCES runs);
     CREATE TABLE IF NOT EXISTS run_places(run INTEGER PRIMARY KEY REFERENCES runs,computer TEXT NOT NULL,sha TEXT,branch TEXT);
     CREATE TABLE IF NOT EXISTS long_outputs(run INTEGER PRIMARY KEY REFERENCES runs,text TEXT NOT NULL);
     CREATE TABLE IF NOT EXISTS run_looks(run INTEGER PRIMARY KEY REFERENCES runs,body TEXT NOT NULL);
     DELETE FROM leases;";

#[derive(Debug)]
struct Task {
    job: Job,
    computer: String,
    /// The computer's name, for messages.
    name: String,
    /// Names the job on its computer.
    key: String,
    /// Its folder, once that was asked for.
    place: std::sync::OnceLock<computers::Job>,
    /// How its project's jobs run.
    setup: Setup,
    step: Option<crate::workflow::Step>,
    /// A question of the operator, without a workflow step.
    asked: bool,
    /// What the job may do on GitHub.
    access: Access,
    /// The agent that works on it. None for a script.
    runtime: Option<Runtime>,
    /// It can ask for new GitHub tokens until the job ends.
    grants: std::sync::Mutex<Vec<computers::access::Grant>>,
    /// What Assistant repaired for it. It does that once.
    repaired: std::sync::OnceLock<String>,
}
impl Task {
    fn runtime(&self) -> Result<&Runtime, String> {
        self.runtime
            .as_ref()
            .ok_or_else(|| "This job has no agent.".into())
    }
    fn place(&self) -> Result<&computers::Job, String> {
        self.place
            .get()
            .ok_or_else(|| "The job has no folder yet.".into())
    }
    async fn call(&self, op: Op, line: computers::Line<'_>) -> Result<computers::Reply, String> {
        self.place()?.call(op, line).await
    }
    /// An operation without output lines. A refusal becomes an error.
    async fn ask(&self, op: Op) -> Result<String, String> {
        let reply = self.call(op, &mut |_| Ok(())).await?;
        if reply.code == 0 {
            Ok(reply.out)
        } else {
            Err(reply.out)
        }
    }
    /// Returns what the job may really do on GitHub, and the address of the
    /// commits that it makes to publish.
    async fn open(&self, db: &Store, source: &Source) -> Result<(Access, String), String> {
        let grant = computers::access::grant(&self.job.repo, self.access).await?;
        let (pass, granted) = match grant {
            Some((pass, grant)) => {
                let granted = (grant.access(), pass.email().to_owned());
                self.grants.lock().unwrap().push(grant);
                (Some(pass), granted)
            }
            None => (None, (Access::Read, String::new())),
        };
        // Everything after this happens on the same connection.
        let place =
            computers::Job::new(&self.computer, self.key.clone(), self.setup.clone()).await?;
        let _ = self.place.set(place);
        let (repo, commit) = (self.job.repo.clone(), source.commit.clone());
        let mut opening = Opening::new(db, Record::Run(self.job.id));
        let reply = self
            .place()?
            .open(
                repo,
                commit,
                source.branch.clone(),
                source.base_branch.clone(),
                pass,
                &mut |text| {
                    if opening.line(text)? {
                        db.progress(self.job.id, &format!("{text} on {}", self.name))?;
                    }
                    Ok(())
                },
            )
            .await;
        opening.close(&reply)?;
        let reply = reply?;
        if reply.code == 0 {
            Ok(granted)
        } else {
            Err(reply.out)
        }
    }
    /// Puts texts next to the source. Returns the words that tell the agent
    /// where they are, or nothing without a text.
    async fn give(&self, files: Files) -> Result<String, String> {
        let mut folder = None;
        for (name, text) in files.0 {
            let key = self.key.clone();
            folder = Some(self.ask(Op::Give { key, name, text }).await?);
        }
        Ok(folder.map_or(String::new(), |folder| {
            format!(" The files that it names are in {folder}.")
        }))
    }
    /// Keeps what the computer says about the surroundings of the job, if it
    /// can. Best effort.
    async fn look(&self, db: &Store) {
        if !self.place.get().is_some_and(computers::Job::looks) {
            return;
        }
        let key = self.key.clone();
        let asked = self.ask(Op::Look { key });
        let time = Duration::from_secs(10);
        let Ok(Ok(body)) = tokio::time::timeout(time, asked).await else {
            return;
        };
        if serde_json::from_str::<Value>(&body).is_ok() {
            // The project may be deleted by now.
            let _ = db.0.lock().unwrap().execute(
                "INSERT OR REPLACE INTO run_looks SELECT id,?2 FROM runs WHERE id=?1",
                params![self.job.id, body],
            );
        }
    }
    async fn keep_looking(&self, db: &Store) -> std::convert::Infallible {
        loop {
            tokio::time::sleep(Duration::from_secs(3)).await;
            self.look(db).await;
        }
    }
    /// Runs a check and returns its exit status and output. The output is also
    /// there while it runs.
    async fn check(&self, db: &Store, script: &str) -> Result<(i32, String), String> {
        let log = std::sync::Mutex::new(Opening::new(db, Record::Run(self.job.id)));
        log.lock().unwrap().line("Run the command")?;
        let mut out = String::new();
        let op = Op::Shell {
            key: self.key.clone(),
            script: script.into(),
            seconds: CHECK_TIME.as_secs(),
        };
        let mut line = |line: &str| {
            log.lock().unwrap().line(&format!("\t{line}"))?;
            out.push_str(line);
            out.push('\n');
            if out.len() > 2 * OUTPUT {
                out = agent::cut(&out, OUTPUT);
            }
            Ok(())
        };
        let mut call = Box::pin(self.call(op, &mut line));
        // A command can print something and then be silent for long.
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        let reply = loop {
            tokio::select! {
                reply = &mut call => break reply,
                _ = tick.tick() => log.lock().unwrap().save()?,
            }
        };
        drop(call);
        log.lock().unwrap().end(&match &reply {
            // Both are an answer.
            Ok(reply) if matches!(reply.code, 0 | 10) => String::new(),
            Ok(reply) => format!("Exit status {}", reply.code),
            Err(reason) => reason.clone(),
        })?;
        let reply = reply?;
        Ok((reply.code, agent::cut(&out, OUTPUT)))
    }
    /// Takes back everything that a script left in the source.
    async fn clean(&self, commit: &str) -> Result<(), String> {
        let op = Op::Shell {
            key: self.key.clone(),
            script: format!("git reset -q --hard '{commit}' && git clean -qffdx"),
            seconds: 600,
        };
        let reply = self.call(op, &mut |_| Ok(())).await?;
        if reply.code == 0 {
            return Ok(());
        }
        Err(format!(
            "Cannot clean the job folder for another try. {}",
            agent::cut(reply.out.trim(), 600)
        ))
    }
    /// Best effort. An unreachable computer removes what is left when it starts.
    async fn close(&self, completed: bool) {
        let key = self.key.clone();
        let done = self.ask(Op::Close { key, completed });
        let _ = tokio::time::timeout(Duration::from_secs(120), done).await;
    }
}
/// What a job does, and the agent for it.
struct Work {
    step: Option<crate::workflow::Step>,
    asked: bool,
    runtime: Option<Runtime>,
}
/// The code a job works on.
struct Source {
    base_branch: Option<String>,
    /// The revision that the job belongs to.
    sha: String,
    /// The commit that the work starts from.
    commit: String,
    /// The branch that the commit is on, or that a new change will get.
    branch: Option<String>,
}

impl Store {
    /// Let an agent answer a question about a pull request or a step.
    pub(crate) fn ask_in(tx: &rusqlite::Transaction<'_>, run: i64) -> rusqlite::Result<()> {
        tx.execute("INSERT INTO commands(run,setup) VALUES(?,0)", [run])?;
        tx.execute("INSERT INTO asks VALUES(?)", [run])?;
        Ok(())
    }
    /// Keeps a long output for the agents of later steps. Returns what the
    /// result of the run shows of it.
    fn keep_output(&self, run: i64, text: String) -> rusqlite::Result<String> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        // A retry replaces it. Only recent work still has later steps.
        tx.execute(
            "DELETE FROM long_outputs WHERE run=?1 OR run NOT IN
             (SELECT run FROM long_outputs ORDER BY run DESC LIMIT 200)",
            [run],
        )?;
        let mut shown = None;
        if text.len() > RESULT {
            tx.execute("INSERT INTO long_outputs VALUES(?,?)", params![run, text])?;
            let mut start = text.len() - RESULT;
            while !text.is_char_boundary(start) {
                start += 1;
            }
            shown = Some(format!(
                "[This is the end of a long output. Agents of later steps get all of it.]\n{}",
                &text[start..]
            ));
        }
        tx.commit()?;
        Ok(shown.unwrap_or(text))
    }
    /// Give the oldest job that can start a place on its computer, and tell the
    /// others what they wait for.
    fn reserve(
        &self,
        online: impl Fn(&str) -> bool,
        ready: impl Fn(&str, &Setup, Option<Provider>) -> Result<(), Lack>,
    ) -> rusqlite::Result<Option<Task>> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let mut used = tx
            .prepare_cached("SELECT computer,count(*) FROM leases GROUP BY computer")?
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u32>(1)?)))?
            .collect::<rusqlite::Result<HashMap<_, _>>>()?;
        type Place = Option<(String, String, u32)>;
        // A single connected computer needs no choice.
        let queued = tx
            .prepare_cached(
                "SELECT r.id,r.repo,r.number,r.result,c.id,c.name,c.slots FROM runs r JOIN commands ON run=r.id
                 LEFT JOIN computers c ON c.id=coalesce(
                    (SELECT computer FROM project_computers WHERE repo=r.repo),
                    (SELECT max(id) FROM computers WHERE pending=0 AND revoked IS NULL HAVING count(*)=1))
                   AND c.pending=0 AND c.revoked IS NULL
                 WHERE r.state='Queued' ORDER BY r.id",
            )?
            .query_map([], |r| {
                let place = match r.get::<_, Option<String>>(4)? {
                    Some(id) => Some((id, r.get(5)?, r.get(6)?)),
                    None => None,
                };
                let job = Job {
                    id: r.get(0)?,
                    repo: r.get(1)?,
                    number: r.get(2)?,
                };
                Ok((job, r.get::<_, Option<String>>(3)?, place))
            })?
            .collect::<rusqlite::Result<Vec<(Job, Option<String>, Place)>>>()?;
        let mut next = None;
        let mut missing = HashMap::new();
        let mut changed = 0;
        for (job, result, place) in queued {
            let (reason, problem) = match place {
                None => (
                    "Choose a computer for this project in its Runtime.".to_owned(),
                    true,
                ),
                Some((id, name, _)) if !online(&id) => (
                    format!("Waiting for {name}. Start MergeYard on that computer."),
                    true,
                ),
                Some((id, name, _)) if outside::busy(&tx, &id)? => (
                    format!("Waiting until Assistant has finished its work on {name}."),
                    false,
                ),
                Some((id, name, slots)) => {
                    let used = used.entry(id.clone()).or_default();
                    if *used >= slots {
                        (format!("Waiting for a free place on {name}."), false)
                    } else if next.is_some() {
                        // It gets its turn in the next round.
                        continue;
                    } else {
                        let work = Self::work_in(&tx, job.id)?;
                        let agent = work.runtime.as_ref().map(|r| r.provider);
                        let setup = ways::setup(&tx, &job.repo)?;
                        let ready = match crate::feeds::refused(&tx, &job.repo)? {
                            Some(reason) => Err(Lack::Other(reason)),
                            None => ready(&id, &setup, agent),
                        };
                        match ready {
                            Ok(()) => {
                                next = Some((job, id, name, work, setup));
                                continue;
                            }
                            Err(lack) => {
                                let title = agent.map_or("", Provider::title);
                                let problem = lack != Lack::Unknown;
                                (lack.reason(title, &name), problem)
                            }
                        }
                    }
                }
            };
            if result.as_ref() != Some(&reason) {
                changed += tx.execute(
                    "UPDATE runs SET result=? WHERE id=?",
                    params![reason, job.id],
                )?;
            }
            if problem {
                missing.entry(job.repo).or_insert((reason, job.id));
            }
        }
        for (repo, (reason, run)) in &missing {
            changed += tx.execute(
                "INSERT INTO problems(repo,code,detail,run) VALUES(?,'computer',?,?)
                 ON CONFLICT(repo,code) DO UPDATE SET detail=excluded.detail,run=excluded.run
                 WHERE problems.detail IS NOT excluded.detail OR problems.run IS NOT excluded.run",
                params![repo, reason, run],
            )?;
        }
        changed += tx.execute(
            "DELETE FROM problems WHERE code='computer' AND repo NOT IN (SELECT value FROM json_each(?))",
            [serde_json::json!(missing.keys().collect::<Vec<_>>()).to_string()],
        )?;
        let task = if let Some((job, computer, name, work, setup)) = next {
            tx.execute(
                "INSERT OR REPLACE INTO leases VALUES(?,?)",
                params![job.id, computer],
            )?;
            // Stays after the lease, for whoever looks into the run later.
            tx.execute(
                "INSERT OR REPLACE INTO run_places(run,computer) VALUES(?,?)",
                params![job.id, ways::place(&tx, &computer, &name, &setup)],
            )?;
            tx.execute(
                "UPDATE runs SET state='Preparing',result=?,updated=unixepoch() WHERE id=?",
                params![format!("Starting on {name}"), job.id],
            )?;
            let Work {
                step,
                asked,
                runtime,
            } = work;
            let access = Self::access_in(&tx, &job, step.as_ref())?;
            let suffix = &uuid::Uuid::new_v4().simple().to_string()[..8];
            Some(Task {
                key: format!("{}-{suffix}", job.id),
                place: Default::default(),
                setup,
                job,
                computer,
                name,
                access,
                grants: Default::default(),
                repaired: Default::default(),
                step,
                asked,
                runtime,
            })
        } else {
            None
        };
        if changed > 0 {
            tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
        }
        if changed > 0 || task.is_some() {
            tx.commit()?;
        }
        Ok(task)
    }
    fn work_in(tx: &rusqlite::Transaction<'_>, run: i64) -> rusqlite::Result<Work> {
        let step = Self::step_in(tx, run)?;
        let asked = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM asks WHERE run=?)",
            [run],
            |r| r.get(0),
        )?;
        let runtime = match &step {
            _ if asked => Some(Self::runtime_in(tx, None)?),
            Some(s) if matches!(s.kind, StepKind::Write | StepKind::Read) => Some(
                Self::runtime_in(tx, s.identity.as_ref().map(|a| &a.config))?,
            ),
            _ => None,
        };
        Ok(Work {
            step,
            asked,
            runtime,
        })
    }
    /// Only the steps of a workflow that automation started write to GitHub: a
    /// coding step, and a review that posts its report. Trials and questions
    /// read.
    fn access_in(
        tx: &rusqlite::Transaction<'_>,
        job: &Job,
        step: Option<&crate::workflow::Step>,
    ) -> rusqlite::Result<Access> {
        let run = job.id;
        let wanted = match step {
            Some(s) if s.kind == StepKind::Write => Access::Publish,
            Some(s) if s.kind == StepKind::Read && s.publish => {
                if let Some(id) = job.request()
                    && !crate::workflow::triggers::is_slack(tx, id)?
                    && published::work_in(tx, run)?.and_then(|w| w.pull).is_none()
                {
                    return Ok(Access::Read);
                }
                Access::Review
            }
            _ => return Ok(Access::Read),
        };
        let automatic: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM automatic WHERE run=?)",
            [run],
            |r| r.get(0),
        )?;
        Ok(if automatic { wanted } else { Access::Read })
    }
    fn release(&self, id: i64) -> rusqlite::Result<()> {
        let db = self.0.lock().unwrap();
        db.execute("DELETE FROM leases WHERE run=?", [id])?;
        db.execute("INSERT INTO events(run) VALUES(?)", [id])?;
        Ok(())
    }
    /// The work is lost, but nothing is wrong with it. It can start again.
    fn interrupt(&self, id: i64, reason: &str) -> rusqlite::Result<()> {
        self.0.lock().unwrap().execute(
            "UPDATE runs SET state='Interrupted',result=?,updated=unixepoch() WHERE id=? AND state IN ('Preparing','Reviewing')",
            params![reason, id],
        )?;
        Ok(())
    }
    fn progress(&self, id: i64, msg: &str) -> Result<(), String> {
        self.0
            .lock()
            .unwrap()
            .execute(
                "UPDATE runs SET result=?,updated=unixepoch() WHERE id=? AND state='Preparing'",
                params![msg, id],
            )
            .map_err(|_| "Could not record progress".to_string())?;
        Ok(())
    }
}
fn github_client() -> Result<Client, String> {
    Client::builder()
        .user_agent("MergeYard")
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|_| "HTTP initialization failed".into())
}
/// The pinned commit, a client and the pull request. A push of the workflow's
/// own coding step moves the pin along, any other new commit ends the workflow.
async fn revision(db: &Store, job: &Job) -> Result<(String, Client, Value), String> {
    let github = endpoint("https://api.github.com");
    let client = github_client()?;
    let request = db
        .request_subject(job)
        .map_err(|_| "Cannot read the request")?;
    let mut retries = 0;
    let pr = loop {
        if let Some(subject) = &request {
            break subject.clone();
        }
        let request = client
            .get(format!("{github}/repos/{}/pulls/{}", job.repo, job.number))
            .timeout(Duration::from_secs(15));
        match crate::github::read(request, &job.repo).await {
            Ok(data) => break data,
            Err(error)
                if error == GITHUB
                    && retries < 2
                    && db.active(job.id).map_err(|_| Store::STATUS_ERROR)? =>
            {
                retries += 1;
                tokio::time::sleep(Duration::from_millis(400 * retries)).await;
            }
            Err(error) => return Err(error.1.into()),
        }
    };
    if !pr["head"]["repo"]["full_name"]
        .as_str()
        .is_some_and(|s| s.eq_ignore_ascii_case(&job.repo))
    {
        return Err("Only a trusted branch of this repository can run commands.".into());
    }
    let branch = db.merged_branch(job.id).map_err(|_| "Cannot check merge")?;
    let (sha, actual_base) =
        crate::checks::target(&pr, branch.as_deref()).ok_or("Cannot verify target revision")?;
    let sha = Some(sha)
        .filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or("Invalid commit")?;
    let pin =
        db.0.lock()
            .unwrap()
            .query_row(
                "SELECT sha,base FROM runs JOIN (SELECT run,base FROM automatic UNION ALL SELECT run,base FROM manual_chains) ON run=id WHERE id=?",
                [job.id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(|_| "Cannot verify workflow revision")?;
    if let Some((head, base)) = pin
        && (head != sha
            || actual_base != base
            || (branch.is_none() && (pr["state"] != "open" || pr["draft"] != false)))
    {
        db.0.lock().unwrap().execute("UPDATE runs SET state='Superseded',result='The pull request changed. This step no longer applies.' WHERE id=? AND state='Preparing'",[job.id]).map_err(|_|"Cannot update test run")?;
        return Err("Outdated workflow revision".into());
    }
    db.note_branches(job, &pr);
    db.0.lock()
        .unwrap()
        .execute(
            "UPDATE runs SET title=? WHERE id=? AND title IS NULL",
            params![pr["title"].as_str(), job.id],
        )
        .map_err(|_| "Cannot save revision")?;
    Ok((sha.to_owned(), client, pr))
}
/// Where the code comes from when a step does not start from the pull request.
/// The first coding step pins the commit for everything that follows it.
async fn start(
    db: &Store,
    task: &Task,
    client: &Client,
    target: &str,
) -> Result<Option<(String, String)>, String> {
    let id = task.job.id;
    if let Some(started) = db.start(id).map_err(|_| Store::STATUS_ERROR)? {
        return Ok(Some(started));
    }
    let Some(step) = task.step.as_ref().filter(|s| !s.start.is_empty()) else {
        return Ok(None);
    };
    let branch = if step.start == crate::workflow::TARGET {
        target
    } else {
        &step.start
    };
    let request = client.get(format!(
        "{}/repos/{}/git/ref/heads/{branch}",
        endpoint("https://api.github.com"),
        task.job.repo
    ));
    let found = crate::github::read(request, &task.job.repo)
        .await
        .map_err(|_| {
            format!("Cannot read the starting branch “{branch}”. Check its name in the workflow.")
        })?;
    let sha = found["object"]["sha"]
        .as_str()
        .filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or("Invalid starting commit")?;
    db.0.lock()
        .unwrap()
        .execute(
            "INSERT INTO starts(run,branch,sha) VALUES(?,?,?)",
            params![id, branch, sha],
        )
        .map_err(|_| "Cannot save the starting commit")?;
    Ok(Some((branch.to_owned(), sha.to_owned())))
}
impl Store {
    pub(crate) fn start(&self, run: i64) -> rusqlite::Result<Option<(String, String)>> {
        self.0
            .lock()
            .unwrap()
            .query_row("SELECT branch,sha FROM starts WHERE run=?", [run], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()
    }
}
/// The code of the job and its pull request.
async fn source(db: &Store, task: &Task) -> Result<(Source, Value), String> {
    let job = &task.job;
    if task.asked && task.job.number == 0 {
        let (branch, sha) = crate::workflow::requests::commit(&job.repo, None)
            .await
            .map_err(|_| "Cannot read the default branch. Check the GitHub connection.")?;
        let source = Source {
            base_branch: None,
            commit: sha.clone(),
            sha,
            branch: Some(branch),
        };
        return Ok((source, Value::Null));
    }
    let push = task.step.as_ref().is_some_and(|s| s.push);
    if task.access == Access::Publish {
        // An earlier attempt of this run may have pushed before it stopped.
        published::finish(db, &github_client()?, job.id)
            .await
            .map_err(|e| e.1)?;
    }
    let (sha, client, pr) = revision(db, job).await?;
    let base_branch = pr["base"]["ref"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let head = match db.merged_branch(job.id).map_err(|_| Store::STATUS_ERROR)? {
        // The merge commit is on the branch that it went to.
        Some(branch) => Some(branch),
        None => pr["head"]["ref"].as_str().map(str::to_owned),
    };
    if push {
        let source = Source {
            base_branch,
            commit: sha.clone(),
            sha,
            branch: head,
        };
        return Ok((source, pr));
    }
    let target = pr["base"]["ref"].as_str().unwrap_or_default();
    let started = start(db, task, &client, target).await?;
    // Later steps go on with what a coding step pushed.
    let work = db.work(job.id).map_err(|_| Store::STATUS_ERROR)?;
    let opened = work.as_ref().is_some_and(|w| w.target.is_some());
    let (mut branch, commit) = match work.map(|w| (w.branch, w.tip)).or(started) {
        Some((branch, commit)) => (Some(branch), commit),
        None => (head, sha.clone()),
    };
    let writes = |s: &crate::workflow::Step| matches!(s.kind, StepKind::Write);
    if !opened && task.step.as_ref().is_some_and(writes) {
        // The change gets a branch of its own, and the job is on it already.
        branch = Some(db.new_branch(job).map_err(|_| Store::STATUS_ERROR)?);
    }
    let source = Source {
        base_branch,
        sha,
        commit,
        branch,
    };
    Ok((source, pr))
}

type Outcome = Result<crate::workflow::outputs::Decision, String>;
async fn execute(db: &Store, t: &Task) -> Outcome {
    let id = t.job.id;
    db.progress(
        id,
        if t.job.request().is_some() {
            "Fetching the starting commit"
        } else {
            "Fetching the pull request commit"
        },
    )?;
    let (source, pr) = source(db, t).await?;
    let pinned = db.0.lock()
        .unwrap()
        .execute(
            "UPDATE runs SET sha=?1,result='Getting the code' WHERE id=?2 AND state='Preparing' AND (sha IS NULL OR sha=?1)",
            params![source.sha, id],
        )
        .map_err(|_| "Cannot save revision")?;
    if pinned == 0 {
        return Err(
            "The job stopped or the PR changed. Start a new run for the current commit.".into(),
        );
    }
    db.0.lock()
        .unwrap()
        .execute(
            "UPDATE run_places SET sha=?,branch=? WHERE run=?",
            params![source.commit, source.branch, id],
        )
        .map_err(|_| Store::STATUS_ERROR)?;
    if t.asked {
        // A coding job is large. On the heap it cannot exhaust a worker's stack.
        return Box::pin(agent::ask(db, t, source)).await;
    }
    let kind = t.step.as_ref().map(|s| (s, &s.kind));
    if let Some((step, StepKind::Write | StepKind::Read)) = kind {
        return Box::pin(agent::work(db, t, step, source, &pr)).await;
    }
    let script = match kind {
        // Earlier versions kept one check per project under this name.
        Some((step, StepKind::Command)) if step.instructions.trim() == "@check" => {
            return Err(crate::workflow::NO_CHECK.into());
        }
        Some((step, StepKind::Command)) => step.instructions.trim().to_owned(),
        _ => return Err("This job belongs to an earlier version. Start a new run.".into()),
    };
    db.clear_activity(Record::Run(id))?;
    t.open(db, &source).await?;
    let running = format!("Running the check on {}", t.name);
    db.progress(id, &running)?;
    let (mut code, full) = t.check(db, &script).await?;
    let mut problem = String::new();
    if !matches!(code, 0 | 10 | computers::TIMEOUT) {
        problem = stopped(code, "", &full);
    }
    let mut out = db.keep_output(id, full).map_err(|_| Store::STATUS_ERROR)?;
    if !problem.is_empty() {
        repair::solve(db, t, &problem, |why| stopped(code, why, &out)).await?;
        t.clean(&source.commit).await?;
        db.progress(id, &running)?;
        let (again, full) = t.check(db, &script).await?;
        code = again;
        out = db.keep_output(id, full).map_err(|_| Store::STATUS_ERROR)?;
    }
    // A long-running check may have raced a push. Re-read before its result
    // decides the next step.
    if t.step.is_some() && matches!(code, 0 | 10) {
        let (current, ..) = revision(db, &t.job).await?;
        if current != source.sha {
            return Err("The PR changed during the test. Test the new revision.".into());
        }
    }
    match code {
        0 => Ok((format!("{out}\nCommand decision: yes"), true).into()),
        10 => Ok((format!("{out}\nCommand decision: no"), false).into()),
        computers::TIMEOUT => Err(format!("The check did not finish in two hours.\n{out}")),
        other => {
            let report = t.repaired.get().map_or("", String::as_str);
            let why = format!("Assistant repaired something, and it still fails: {report}");
            Err(stopped(other, &why, &out))
        }
    }
}
/// A script that ended with neither of its two answers.
fn stopped(code: i32, why: &str, out: &str) -> String {
    let first = format!("Execution stopped with status {code}. {why}");
    format!("{}\n{out}", first.trim_end())
}
async fn run_job(db: Store, task: Task) {
    let id = task.job.id;
    // An agent has its own limit and ends by itself. This only covers the
    // time around it.
    let limit = match &task.step {
        Some(s) if matches!(s.kind, StepKind::Write | StepKind::Read) => {
            agent::limit(s) + Duration::from_secs(2400)
        }
        None if task.asked => agent::ASK + Duration::from_secs(2400),
        // A script can run a second time after a repair.
        _ => 2 * CHECK_TIME + Duration::from_secs(2400),
    } + repair::MOST;
    let result = tokio::select! {
        value = tokio::time::timeout(limit, Box::pin(execute(&db, &task))) => {
            value.unwrap_or_else(|_| Err("The job timed out".into()))
        }
        stopped = db.wait_until_inactive(id, Duration::from_millis(200)) => match stopped {
            Ok(()) => Err("Cancelled".into()),
            Err(_) => Err(Store::STATUS_ERROR.into()),
        },
        never = task.keep_looking(&db) => match never {},
    };
    // Its surroundings go away with the job.
    task.look(&db).await;
    let completed = result.is_ok();
    let saved = match result {
        Err(reason) if reason == computers::LOST => db.interrupt(id, &reason),
        Ok(decision) => db.complete(&task.job, Ok(decision)),
        Err(reason) => db.complete(&task.job, Err(("runner", &reason))),
    };
    if saved.is_err() {
        eprintln!("Failed to persist run {id}");
    }
    let completed = completed
        && saved.is_ok()
        && db
            .0
            .lock()
            .unwrap()
            .query_row(
                "SELECT state IN ('Done','Trial ready') FROM runs WHERE id=?",
                [id],
                |r| r.get::<_, bool>(0),
            )
            .unwrap_or(false);
    task.close(completed).await;
    let _ = db.release(id);
}
pub async fn work(db: Store) {
    let mut running = tokio::task::JoinSet::new();
    let mut jobs = HashMap::new();
    loop {
        while let Some(done) = running.try_join_next_with_id() {
            let (id, ok) = match done {
                Ok((id, ())) => (id, true),
                Err(error) => (error.id(), false),
            };
            if let Some(run) = jobs.remove(&id)
                && !ok
                && !db.0.is_poisoned()
            {
                let _ = db.interrupt(run, "The job stopped unexpectedly. Start it again.");
                let _ = db.release(run);
            }
        }
        if crate::draining() {
            if running.is_empty() {
                return;
            }
        } else if let Some(_admitted) = crate::update::enter() {
            while let Ok(Some(task)) = db.reserve(computers::online, |id, setup, agent| {
                computers::ready(id, setup, agent.map(Provider::id))
            }) {
                let run = task.job.id;
                jobs.insert(running.spawn(run_job(db.clone(), task)).id(), run);
            }
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(computers: &str) -> Store {
        let db = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        db.0.lock().unwrap().execute_batch(&format!("INSERT INTO projects VALUES('a/b'),('a/c');
            INSERT INTO computers(id,name,digest,pending,expires,slots) VALUES {computers};
            INSERT INTO runs(repo,number,request,state) VALUES('a/b',1,'one','Queued'),('a/b',2,'two','Queued'),('a/c',3,'three','Queued');
            INSERT INTO commands VALUES(1,0),(2,0),(3,0);")).unwrap();
        db
    }
    fn result(db: &Store, id: i64) -> String {
        db.0.lock()
            .unwrap()
            .query_row(
                "SELECT coalesce(result,'') FROM runs WHERE id=?",
                [id],
                |r| r.get(0),
            )
            .unwrap()
    }
    #[test]
    fn a_long_output_is_kept_whole_until_a_retry_replaces_it() {
        let db = project("('one','Desk',x'01',0,0,2)");
        let kept = || {
            db.0.lock()
                .unwrap()
                .query_row("SELECT text FROM long_outputs WHERE run=1", [], |r| {
                    r.get::<_, String>(0)
                })
                .optional()
                .unwrap()
        };
        assert_eq!(db.keep_output(1, "short".into()).unwrap(), "short");
        assert_eq!(kept(), None);
        let long = format!("first\n{}\nlast", "測".repeat(RESULT));
        let shown = db.keep_output(1, long.clone()).unwrap();
        assert!(shown.starts_with("[This is the end") && shown.ends_with("\nlast"));
        assert!(shown.len() < RESULT + 200);
        assert_eq!(kept(), Some(long));
        db.keep_output(1, "fixed".into()).unwrap();
        assert_eq!(kept(), None);
    }
    #[test]
    fn a_full_computer_makes_later_jobs_wait() {
        let db = project("('one','Desk',x'01',0,0,2)");
        for id in [1, 2] {
            let task = db.reserve(|_| true, |_, _, _| Ok(())).unwrap().unwrap();
            assert_eq!((task.job.id, task.computer.as_str()), (id, "one"));
        }
        assert!(db.reserve(|_| true, |_, _, _| Ok(())).unwrap().is_none());
        assert_eq!(result(&db, 3), "Waiting for a free place on Desk.");
        db.release(1).unwrap();
        assert_eq!(
            db.reserve(|_| true, |_, _, _| Ok(()))
                .unwrap()
                .unwrap()
                .job
                .id,
            3
        );
    }
    #[test]
    fn a_missing_computer_blocks_only_its_own_projects() {
        let db = project("('one','Desk',x'01',0,0,2),('two','Rack',x'02',0,0,1)");
        db.0.lock()
            .unwrap()
            .execute("INSERT INTO project_computers VALUES('a/c','two')", [])
            .unwrap();
        let task = db
            .reserve(|id| id == "two", |_, _, _| Ok(()))
            .unwrap()
            .unwrap();
        assert_eq!((task.job.id, task.name.as_str()), (3, "Rack"));
        assert!(db.reserve(|_| true, |_, _, _| Ok(())).unwrap().is_none());
        assert_eq!(
            result(&db, 1),
            "Choose a computer for this project in its Runtime."
        );
        let cursor = db.cursor().unwrap();
        assert!(db.reserve(|_| true, |_, _, _| Ok(())).unwrap().is_none());
        assert_eq!(db.cursor().unwrap(), cursor);
        db.0.lock()
            .unwrap()
            .execute("INSERT INTO project_computers VALUES('a/b','one')", [])
            .unwrap();
        assert!(db.reserve(|_| false, |_, _, _| Ok(())).unwrap().is_none());
        assert!(result(&db, 1).starts_with("Waiting for Desk."));
        assert_eq!(
            db.reserve(|_| true, |_, _, _| Ok(()))
                .unwrap()
                .unwrap()
                .job
                .id,
            1
        );
        db.reserve(|_| true, |_, _, _| Ok(())).unwrap();
        let left: i64 =
            db.0.lock()
                .unwrap()
                .query_row("SELECT count(*) FROM problems", [], |r| r.get(0))
                .unwrap();
        assert_eq!(left, 0);
    }
    #[test]
    fn work_waits_for_its_agent_and_a_script_needs_none() {
        let db = project("('one','Desk',x'01',0,0,2)");
        db.0.lock()
            .unwrap()
            .execute_batch(
                r#"INSERT INTO asks VALUES(1);
                INSERT INTO default_agent VALUES(1,'{"provider":"codex","model":"gpt"}');"#,
            )
            .unwrap();
        let only = |lack: Lack| {
            move |_: &str, _: &Setup, agent| match agent {
                Some(Provider::Codex) => Err(lack.clone()),
                _ => Ok(()),
            }
        };
        let problems = || {
            db.0.lock()
                .unwrap()
                .query_row("SELECT count(*) FROM problems", [], |r| r.get::<_, i64>(0))
                .unwrap()
        };
        // The later job is a script, so it goes first.
        let task = db.reserve(|_| true, only(Lack::Missing)).unwrap().unwrap();
        assert_eq!((task.job.id, task.runtime), (2, None));
        assert!(result(&db, 1).starts_with("Codex is not installed on Desk."));
        assert_eq!(problems(), 1);
        db.release(2).unwrap();
        db.reserve(|_| true, only(Lack::Unknown)).unwrap().unwrap();
        assert_eq!(problems(), 0);
        let task = db.reserve(|_| true, |_, _, _| Ok(())).unwrap().unwrap();
        let runtime = task.runtime.unwrap();
        assert_eq!((task.job.id, runtime.model.as_str()), (1, "gpt"));
        assert_eq!(runtime.provider, Provider::Codex);
    }
}
