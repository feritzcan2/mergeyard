use crate::{
    capacity::{Budget, Limits},
    review::{GITHUB, endpoint, setting},
    store::{Job, Store, Trial},
};
use futures_util::FutureExt;
use reqwest::Client;
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use std::time::Duration;

mod agent;
pub(crate) mod environment;
#[cfg(all(test, target_os = "linux", debug_assertions))]
mod kvm_test;
mod lima;
mod linux;
#[cfg(test)]
mod sizing_tests;
use lima::Lima as Active;
enum Health {
    Ready,
    Wait(&'static str),
    Broken(&'static str),
}
trait Machine: Send + Sync + 'static {
    type Tunnel: Send;
    const LIMITS: Limits;
    fn capacity() -> usize;
    fn health() -> Health;
    fn start(name: &str) -> impl Future<Output = Result<(), String>> + Send;
    fn stop(name: &str) -> impl Future<Output = bool> + Send;
    fn run(
        name: &str,
        args: &[&str],
        input: Vec<u8>,
    ) -> impl Future<Output = Result<(i32, String), String>> + Send;
    /// Hands over each output line as it arrives. An error from `line` stops
    /// the transport. Returns the exit status and the end of stderr.
    fn stream(
        name: &str,
        args: &[&str],
        input: Vec<u8>,
        line: &mut (dyn FnMut(&str) -> Result<(), String> + Send),
    ) -> impl Future<Output = Result<(i32, String), String>> + Send;
    /// A complete, possibly large result.
    fn fetch(
        name: &str,
        args: &[&str],
    ) -> impl Future<Output = Result<(i32, String), String>> + Send;
    fn expose(name: &str, port: u16) -> impl Future<Output = Result<Self::Tunnel, String>> + Send;
}
pub fn issue() -> Option<&'static str> {
    match Active::health() {
        Health::Ready => None,
        Health::Wait(s) | Health::Broken(s) => Some(s),
    }
}
pub fn capacity() -> usize {
    Active::capacity()
}
impl Task {
    fn unit(&self) -> linux::Unit<'_> {
        linux::Unit {
            name: &self.vm,
            id: self.job.id,
            docker: false,
            docker_access: self.docker,
            workspace: false,
            budget: self.budget,
        }
    }
}

#[derive(Deserialize)]
pub struct Request {
    #[serde(flatten)]
    pub trial: Trial,
    pub setup: bool,
    pub approve: bool,
    #[serde(default)]
    pub docker: bool,
    #[serde(default)]
    pub rebuild: bool,
}
#[derive(Debug)]
struct Task {
    job: Job,
    vm: String,
    setup: bool,
    docker: bool,
    budget: Budget,
    step: Option<crate::workflow::Step>,
    profile: String,
    /// Claude Code finds out what the project needs.
    prepare: bool,
}

const DOCKER_WAIT: &str =
    "Docker is unavailable. Run setup again in Projects to resume the waiting jobs.";

impl Store {
    fn wait_for_docker(&self, job: &Job) -> rusqlite::Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        // Never start untrusted code before the isolation rules and baseline
        // are ready. Keep unrelated work and a new setup eligible to run.
        tx.execute(
            "INSERT OR IGNORE INTO problems(repo,code,detail) VALUES(?,'runner-docker',?)",
            params![job.repo, DOCKER_WAIT],
        )?;
        tx.execute(
            "UPDATE runs SET state='Waiting',result=?,updated=unixepoch()
             WHERE repo=? AND id IN (SELECT run FROM docker_jobs)
               AND (state='Queued' OR (id=? AND state='Preparing'))",
            params![DOCKER_WAIT, job.repo, job.id],
        )?;
        tx.execute("INSERT INTO events(run) VALUES(?)", [job.id])?;
        tx.commit()
    }

    pub async fn prepare_command(&self, request: Request) -> rusqlite::Result<Option<i64>> {
        let old = if request.rebuild && request.setup {
            self.0
                .lock()
                .unwrap()
                .query_row(
                    "SELECT vm FROM runners WHERE repo=? AND state='Failed'",
                    [&request.trial.repo],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
        } else {
            None
        };
        if let Some(vm) = old.as_deref()
            && !Active::stop(vm).await
        {
            return Ok(None);
        }
        self.command(request, old.as_deref())
    }
    fn command(&self, request: Request, stopped_vm: Option<&str>) -> rusqlite::Result<Option<i64>> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let out = Self::command_in(&tx, request, stopped_vm)?;
        if out.is_some() {
            tx.commit()?;
        }
        Ok(out)
    }
    pub(crate) fn command_in(
        tx: &rusqlite::Transaction<'_>,
        request: Request,
        stopped_vm: Option<&str>,
    ) -> rusqlite::Result<Option<i64>> {
        let trial = request.trial;
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE repo=?)",
            [&trial.repo],
            |r| r.get::<_, bool>(0),
        )? {
            return Ok(None);
        }
        if let Some(id)=tx.query_row("SELECT id FROM runs JOIN commands ON run=id WHERE request=? AND repo=? AND number=? AND setup=? AND (id IN (SELECT run FROM docker_jobs))=?",params![trial.key,trial.repo,trial.number,request.setup,request.docker],|r|r.get(0)).optional()?{return Ok(Some(id))}
        if request.setup {
            if tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM runners WHERE repo=? AND state='Failed')",
                [&trial.repo],
                |r| r.get::<_, bool>(0),
            )? {
                if !request.rebuild || !tx.query_row("SELECT EXISTS(SELECT 1 FROM runners WHERE repo=? AND vm=? AND state='Failed')",params![trial.repo,stopped_vm],|r|r.get::<_,bool>(0))? {
                    return Ok(None);
                }
                tx.execute("DELETE FROM runner_samples WHERE vm=?", [stopped_vm])?;
                tx.execute("UPDATE limits SET peak=0 WHERE repo=?", [&trial.repo])?;
                tx.execute(
                    "INSERT INTO retired SELECT repo,vm,unixepoch() FROM runners WHERE repo=?",
                    [&trial.repo],
                )?;
                tx.execute(
                    "UPDATE runners SET vm=?,state='New' WHERE repo=?",
                    params![
                        format!("m{}", &uuid::Uuid::new_v4().simple().to_string()[..10]),
                        trial.repo
                    ],
                )?;
            }
            tx.execute(
                "INSERT OR IGNORE INTO runners(repo,vm,state) VALUES(?,?,'New')",
                params![
                    trial.repo,
                    format!("m{}", &uuid::Uuid::new_v4().simple().to_string()[..10])
                ],
            )?;
        }
        if !tx.query_row("SELECT EXISTS(SELECT 1 FROM runners WHERE repo=? AND (? OR state IN ('Ready','Stopped','Busy')))",params![trial.repo,request.setup],|r|r.get::<_,bool>(0))?{return Ok(None)}
        let label = if request.setup {
            "Prepare Ubuntu runner"
        } else {
            "Run .NET tests"
        };
        if tx.execute(
            "INSERT OR IGNORE INTO runs(repo,number,request,state,title) VALUES(?,?,?,'Queued',?)",
            params![trial.repo, trial.number, trial.key, label],
        )? == 0
        {
            return Ok(None);
        }
        let id = tx.last_insert_rowid();
        tx.execute(
            "INSERT INTO commands(run,setup) VALUES(?,?)",
            params![id, request.setup],
        )?;
        if request.docker {
            tx.execute("INSERT INTO docker_jobs VALUES(?)", [id])?;
            tx.execute(
                "UPDATE runs SET state='Waiting',result=? WHERE id=? AND EXISTS(
                 SELECT 1 FROM problems WHERE repo=? AND code='runner-docker')",
                params![DOCKER_WAIT, id, trial.repo],
            )?;
        }
        Ok(Some(id))
    }
    pub fn limit(&self, repo: &str, max: u32) -> rusqlite::Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        Self::limit_in(&tx, repo, max)?;
        tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
        tx.commit()
    }
    pub(crate) fn limit_in(
        tx: &rusqlite::Transaction<'_>,
        repo: &str,
        max: u32,
    ) -> rusqlite::Result<()> {
        tx.execute("INSERT INTO limits(repo,maximum) VALUES(?,?) ON CONFLICT(repo) DO UPDATE SET maximum=excluded.maximum",params![repo,max])?;
        tx.execute("INSERT INTO limit_revisions(repo,version) VALUES(?,1) ON CONFLICT(repo) DO UPDATE SET version=version+1",[repo])?;
        Ok(())
    }
    fn machines(&self, busy: bool) -> rusqlite::Result<Vec<String>> {
        let db = self.0.lock().unwrap();
        let sql = if busy {
            "SELECT vm FROM runners WHERE state='Busy'"
        } else {
            "SELECT vm FROM runs r JOIN commands c ON c.run=id JOIN runners USING(repo) WHERE r.state='Queued' GROUP BY vm ORDER BY min(id)"
        };
        db.prepare(sql)?.query_map([], |r| r.get(0))?.collect()
    }
    fn reserve(
        &self,
        vm: &str,
        limits: Limits,
        host_slots: usize,
    ) -> rusqlite::Result<Option<Task>> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let active=tx.prepare("SELECT memory,cpu,exclusive FROM reservations JOIN runs ON run=id JOIN runners USING(repo) WHERE vm=?")?
            .query_map([vm],|r|Ok(Budget{memory:r.get(0)?,cpu:r.get(1)?,exclusive:r.get(2)?}))?.collect::<rusqlite::Result<Vec<_>>>()?;
        // Only the oldest queued job competes for freed resources. Small
        // arrivals cannot keep an unknown or exclusive job waiting forever.
        let Some((job, setup, docker, exclusive, max, failed)) = tx
            .query_row(
                "SELECT id,repo,number,setup,id IN (SELECT run FROM docker_jobs),
                id IN (SELECT run FROM exclusive_jobs),coalesce(maximum,3),m.state='Failed'
             FROM runs r JOIN commands c ON c.run=id JOIN runners m USING(repo)
             LEFT JOIN limits USING(repo) WHERE r.state='Queued' AND vm=? ORDER BY id LIMIT 1",
                [vm],
                |row| {
                    Ok((
                        Job {
                            id: row.get(0)?,
                            repo: row.get(1)?,
                            number: row.get(2)?,
                        },
                        row.get::<_, bool>(3)?,
                        row.get::<_, bool>(4)?,
                        row.get::<_, bool>(5)?,
                        row.get(6)?,
                        row.get::<_, bool>(7)?,
                    ))
                },
            )
            .optional()?
        else {
            return Ok(None);
        };
        if failed {
            tx.execute("UPDATE runs SET state='Blocked',result='Runner is quarantined. Rebuild it before submitting a new job.' WHERE id=?",[job.id])?;
            tx.commit()?;
            return Ok(None);
        }
        // Let this VM drain if an older job on a different, stopped VM
        // cannot start until a host slot is free. Do not interrupt siblings.
        if tx.query_row(
            "SELECT (SELECT count(*) FROM runners WHERE state='Busy')>=?1 AND EXISTS(
                SELECT 1 FROM runs r JOIN commands c ON c.run=r.id JOIN runners m USING(repo)
                WHERE r.id<?2 AND r.state='Queued' AND m.vm<>?3 AND m.state IN ('New','Stopped','Ready'))",
            params![host_slots,job.id,vm],|r|r.get::<_,bool>(0)
        )? {
            tx.execute("UPDATE runs SET result='Waiting for host capacity' WHERE id=? AND result IS NOT 'Waiting for host capacity'", [job.id])?;
            tx.commit()?;
            return Ok(None);
        }
        let step = Self::step_in(&tx, job.id)?;
        // Keep the learning boundary at the project VM and step. Display
        // text, permissions, routing and provider settings never run here.
        let profile = match &step {
            Some(s) => {
                let script = (s.agent == crate::workflow::StepKind::Command)
                    .then_some(s.instructions.as_str());
                crate::edits::fingerprint(
                    &serde_json::json!([
                        s.id,
                        s.agent,
                        s.project,
                        s.path,
                        script,
                        s.exclusive,
                        // Keeps the sizes measured by earlier versions.
                        false
                    ])
                    .to_string(),
                )
            }
            None => "manual-dotnet".to_owned(),
        };
        let peak = tx.query_row(
            "SELECT coalesce(max(peak),0) FROM runner_samples WHERE vm=? AND profile=?",
            params![vm, profile],
            |row| row.get(0),
        )?;
        // A coding agent starts with one small share, so that several can work
        // side by side. It gets the whole machine when it needs root or Docker.
        let peak = match &step {
            Some(s) if s.agent == crate::workflow::StepKind::Write && peak == 0 => 1024,
            _ => peak,
        };
        // Claude Code may use root and Docker at any time in its own tools.
        let claude = step.as_ref().is_some_and(|s| s.runs_claude());
        let prepare = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM preparations WHERE run=?)",
            [job.id],
            |r| r.get::<_, bool>(0),
        )?;
        // The project's own check says whether it needs Docker.
        let docker = docker
            || (step
                .as_ref()
                .is_some_and(|s| s.agent == crate::workflow::StepKind::Command)
                && environment::needs_docker(&tx, &job.repo)?);
        if docker {
            tx.execute("INSERT OR IGNORE INTO docker_jobs VALUES(?)", [job.id])?;
        }
        let install = !setup && environment::pending(&tx, &job.repo, vm)?;
        let budget = limits.job(
            peak,
            setup || docker || exclusive || claude || prepare || install,
        );
        if !limits.available(&active, budget, max) {
            let reason = if budget.exclusive || active.iter().any(|b| b.exclusive) {
                "Waiting for exclusive runner access".to_string()
            } else if active.len() >= max as usize {
                format!("Waiting for a free slot (project limit {max})")
            } else if peak == 0 {
                "Waiting to measure this step on an idle runner".to_string()
            } else {
                format!(
                    "Waiting for {} MiB and {} CPU on the runner",
                    budget.memory, budget.cpu
                )
            };
            tx.execute(
                "UPDATE runs SET result=? WHERE id=? AND result IS NOT ?",
                params![reason, job.id, reason],
            )?;
            tx.commit()?;
            return Ok(None);
        }
        tx.execute(
            "INSERT INTO reservations VALUES(?,?,?,?)",
            params![job.id, budget.memory, budget.cpu, budget.exclusive],
        )?;
        tx.execute("UPDATE runs SET state='Preparing',result='Starting Ubuntu',updated=unixepoch() WHERE id=?",[job.id])?;
        tx.execute("UPDATE runners SET state='Busy' WHERE vm=?", [vm])?;
        tx.commit()?;
        Ok(Some(Task {
            job,
            setup,
            docker,
            budget,
            step,
            profile,
            prepare,
            vm: vm.to_owned(),
        }))
    }
    fn release(&self, task: &Task, peak: Option<u32>) -> rusqlite::Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        // Setup is released only after the fixed setup script succeeds.
        if task.setup
            && tx.execute(
                "DELETE FROM problems WHERE code='runner-docker' AND repo=? AND EXISTS(
                SELECT 1 FROM runs WHERE id=? AND state='Preparing')",
                params![task.job.repo, task.job.id],
            )? > 0
        {
            tx.execute(
                "UPDATE runs SET state='Queued',result=NULL,updated=unixepoch()
                 WHERE repo=? AND state='Waiting' AND id IN (SELECT run FROM docker_jobs)",
                [&task.job.repo],
            )?;
        }
        if !task.budget.exclusive
            && let Some(peak) = peak.filter(|p| *p > 0)
            && tx.query_row(
                "SELECT state='Preparing' FROM runs WHERE id=?",
                [task.job.id],
                |r| r.get::<_, bool>(0),
            )?
        {
            // Track the last five completions of this definition on this VM.
            // limits.peak remains an informational value for older clients.
            tx.execute(
                "INSERT INTO runner_samples(vm,profile,peak) VALUES(?,?,?)",
                params![task.vm, task.profile, peak],
            )?;
            tx.execute("DELETE FROM runner_samples WHERE id IN
                       (SELECT id FROM runner_samples WHERE vm=? AND profile=? ORDER BY id DESC LIMIT -1 OFFSET 5)",
                params![task.vm,task.profile])?;
            tx.execute(
                "INSERT INTO limits(repo,peak) VALUES(?,?)
                        ON CONFLICT(repo) DO UPDATE SET peak=excluded.peak",
                params![task.job.repo, peak],
            )?;
        }
        tx.execute("DELETE FROM reservations WHERE run=?", [task.job.id])?;
        tx.execute("INSERT INTO events(run) VALUES(?)", [task.job.id])?;
        tx.commit()
    }
    /// Take the whole VM for a running job. New jobs wait at once, running
    /// ones finish first. Only one job can hold or wait for this at a time, so
    /// two agents can never block each other.
    fn claim_machine(&self, id: i64) -> rusqlite::Result<bool> {
        self.0
            .lock()
            .unwrap()
            .execute(
                "UPDATE reservations SET exclusive=1 WHERE run=?1 AND NOT EXISTS(
             SELECT 1 FROM reservations o JOIN runs r ON r.id=o.run
             WHERE o.exclusive AND o.run<>?1 AND r.repo=(SELECT repo FROM runs WHERE id=?1))",
                [id],
            )
            .map(|n| n == 1)
    }
    fn machine_is_free(&self, id: i64) -> rusqlite::Result<bool> {
        self.0.lock().unwrap().query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM reservations o JOIN runs r ON r.id=o.run
             WHERE o.run<>?1 AND r.repo=(SELECT repo FROM runs WHERE id=?1))",
            [id],
            |r| r.get(0),
        )
    }
    fn wait_for_host(&self, issue: Option<&str>) -> rusqlite::Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let mut changed=tx.execute("DELETE FROM problems WHERE code='runner-host' AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM runs r JOIN commands c ON c.run=r.id WHERE r.repo=problems.repo AND r.state='Queued'))",[issue])?;
        if let Some(reason) = issue {
            changed+=tx.execute("UPDATE runs SET result=?1 WHERE state='Queued' AND id IN(SELECT run FROM commands) AND result IS NOT ?1",[reason])?;
            changed+=tx.execute("INSERT INTO problems(repo,code,detail,run)
                 SELECT repo,'runner-host',?1,min(id) FROM runs JOIN commands ON run=id WHERE state='Queued' GROUP BY repo
                 ON CONFLICT(repo,code) DO UPDATE SET detail=excluded.detail,run=excluded.run
                 WHERE problems.detail IS NOT excluded.detail OR problems.run IS NOT excluded.run",[reason])?;
        }
        if changed > 0 {
            tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
        }
        tx.commit()
    }
    fn no_capacity(&self, vm: &str, reason: &str) -> rusqlite::Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;

        let id=tx.query_row("UPDATE runs SET state='Blocked',result=?1 WHERE id=(SELECT id FROM runs JOIN commands ON run=id JOIN runners USING(repo) WHERE vm=?2 AND runs.state='Queued' ORDER BY id LIMIT 1) RETURNING id",params![reason,vm],|r|r.get::<_,i64>(0)).optional()?;
        if let Some(id) = id {
            tx.execute("INSERT INTO problems(repo,code,detail,run) SELECT repo,'runner-capacity',?1,id FROM runs WHERE id=?2 ON CONFLICT(repo,code) DO UPDATE SET hits=hits+1,run=excluded.run,detail=excluded.detail",params![reason,id])?;
            tx.execute("INSERT INTO events(run) VALUES(?)", [id])?;
        }
        tx.commit()
    }
    fn stopped(&self, vm: &str, ok: bool) -> rusqlite::Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        tx.execute(
            "UPDATE runners SET state=? WHERE vm=?",
            params![if ok { "Stopped" } else { "Failed" }, vm],
        )?;
        if !ok {
            // A panicked slot may still have its reservation. Never replay it.
            tx.execute("UPDATE runs SET state='Interrupted',result='Runner stopped unexpectedly. Check the runner and retry.',updated=unixepoch()
                WHERE state IN ('Preparing','Reviewing') AND id IN (
                  SELECT run FROM reservations JOIN runs ON id=run JOIN runners USING(repo) WHERE vm=?)", [vm])?;
            // A setup queued before the crash must never release quarantine.
            tx.execute("UPDATE runs SET state='Blocked',result='Runner is quarantined. Rebuild it before submitting a new job.',updated=unixepoch() WHERE state='Queued' AND repo=(SELECT repo FROM runners WHERE vm=?) AND id IN(SELECT run FROM commands)", [vm])?;
            tx.execute("INSERT INTO problems(repo,code,detail) SELECT repo,'runner-quarantine','Runner shutdown or cleanup could not be verified. Rebuild the runner in Projects.' FROM runners WHERE vm=? ON CONFLICT(repo,code) DO UPDATE SET hits=hits+1",[vm])?;
        } else {
            tx.execute("DELETE FROM problems WHERE code='runner-quarantine' AND repo=(SELECT repo FROM runners WHERE vm=?)",[vm])?;
        }
        tx.execute("DELETE FROM reservations WHERE run IN(SELECT id FROM runs JOIN runners USING(repo) WHERE vm=?)",[vm])?;
        tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
        tx.commit()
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
/// The pinned commit, a client and the pull request's target branch.
async fn revision(db: &Store, job: &Job) -> Result<(String, Client, String), String> {
    let github = endpoint("https://api.github.com");
    let client = github_client()?;
    let request = db
        .request_subject(job)
        .map_err(|_| "Cannot read the Slack request")?;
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
                "SELECT sha,base FROM runs JOIN automatic ON run=id WHERE id=?",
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
    let target = pr["base"]["ref"].as_str().unwrap_or_default().to_owned();
    db.note_branches(job, &pr);
    Ok((sha.to_owned(), client, target))
}
/// Where the code comes from when a step does not start from the pull request.
/// The first coding step pins the commit for everything that follows it.
async fn start(
    db: &Store,
    task: &Task,
    client: &Client,
    target: &str,
) -> Result<Option<String>, String> {
    let id = task.job.id;
    if let Some((_, sha)) = db.start(id).map_err(|_| Store::STATUS_ERROR)? {
        return Ok(Some(sha));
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
    Ok(Some(sha.to_owned()))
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
async fn archive(db: &Store, task: &Task) -> Result<(String, Vec<u8>), String> {
    let job = &task.job;
    let (sha, client, source) = if task.prepare {
        let (_, sha) = crate::workflow::requests::commit(&job.repo, None)
            .await
            .map_err(|_| "Cannot read the default branch. Check the GitHub connection.")?;
        (sha, github_client()?, None)
    } else {
        let (sha, client, target) = revision(db, job).await?;
        let source = start(db, task, &client, &target).await?;
        (sha, client, source)
    };
    let source = source.as_deref().unwrap_or(&sha);
    let github = endpoint("https://api.github.com");
    let request = client.get(format!("{github}/repos/{}/tarball/{source}", job.repo));
    let mut response = crate::github::authorize(request, &job.repo)
        .await
        .map_err(|e| e.1)?
        .send()
        .await
        .map_err(|_| "Cannot download repository")?;
    if response.status().is_redirection() {
        let url = response
            .headers()
            .get("location")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| reqwest::Url::parse(s).ok())
            .filter(|u| u.scheme() == "https" && u.host_str() == Some("codeload.github.com"))
            .ok_or("Invalid source location")?;
        response = client
            .get(url)
            .send()
            .await
            .map_err(|_| "Source download failed")?;
    }
    if !response.status().is_success() {
        return Err("GitHub source is unavailable".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Source download interrupted")?
    {
        if bytes.len() + chunk.len() > 256 * 1024 * 1024 {
            return Err("Repository archive exceeds 256 MiB".into());
        }
        bytes.extend_from_slice(&chunk)
    }
    Ok((sha.to_owned(), bytes))
}
async fn execute<M: Machine>(
    db: &Store,
    t: &Task,
    unit: &mut linux::Unit<'_>,
) -> Result<(String, bool), String> {
    let id = t.job.id;
    let name = t.vm.as_str();

    if t.setup {
        db.progress(id, "Installing Git, Docker, Compose and .NET 10.0.302")?;
        return linux::setup::<M>(name).await.map(|out| (out, true));
    }
    linux::disk::<M>(name).await?;
    db.progress(
        id,
        if t.job.request().is_some() {
            "Fetching the starting commit"
        } else {
            "Fetching the pull request commit"
        },
    )?;
    let (sha, archive) = archive(db, t).await?;
    let pinned = db.0.lock()
        .unwrap()
        .execute(
            "UPDATE runs SET sha=?1,result='Restoring, building and testing' WHERE id=?2 AND state='Preparing' AND (sha IS NULL OR sha=?1)",
            params![sha, id],
        )
        .map_err(|_| "Cannot save revision")?;
    if pinned == 0 {
        return Err(
            "The job stopped or the PR changed. Start a new run for the current commit.".into(),
        );
    }
    if !db.active(id).map_err(|_| Store::STATUS_ERROR)? {
        return Err("Run no longer active".into());
    }
    let step = &t.step;
    if t.prepare {
        let source = environment::Source {
            sha: &sha,
            changes: b"[]".to_vec(),
            archive,
        };
        // A coding job is large. On the heap it cannot exhaust a worker's stack.
        return Box::pin(environment::prepare::<M>(db, t, unit, source, None))
            .await
            .map(|(out, _)| (out, true));
    }
    let edits = db.inherited_edits(id)?;
    db.check_draft(&t.job.repo, &edits)?;
    let changes = crate::edits::guest_changes(&edits)?;
    if let Some(s) = step
        .as_ref()
        .filter(|s| s.agent == crate::workflow::StepKind::Write)
    {
        // The agent has root and can go on without them.
        let _ = environment::apply::<M>(db, t, unit).await;
        return Box::pin(agent::work::<M>(
            db, t, unit, s, &sha, edits, changes, archive,
        ))
        .await;
    }
    let command = step
        .as_ref()
        .filter(|s| s.agent == crate::workflow::StepKind::Command)
        .map(|s| s.instructions.trim())
        .unwrap_or_default();
    let saved = db
        .environment(&t.job.repo)
        .map_err(|_| Store::STATUS_ERROR)?;
    let command = match (&saved, command) {
        (_, script) if script != environment::CHECK => script,
        (Some(saved), _) if !saved.test.is_empty() => &saved.test,
        _ => return Err(environment::MISSING.into()),
    };
    environment::apply::<M>(db, t, unit).await?;
    if !command.is_empty() {
        db.progress(id, "Running configured command")?;
    }
    let relay = if command.is_empty() {
        crate::feed::open(&t.job.repo).await?
    } else {
        None
    };
    let _tunnel = match &relay {
        Some(r) => Some(M::expose(name, r.port).await?),
        None => None,
    };
    let feed = relay
        .as_ref()
        .map(|r| r.address.as_str())
        .unwrap_or_default();
    let target = if let Some(step) = step {
        step.project.clone()
    } else if setting("MERGEYARD_TEST_REPO").as_deref() == Some(&t.job.repo) {
        setting("MERGEYARD_TEST_PROJECT").unwrap_or_default()
    } else {
        String::new()
    };
    if !target.is_empty() && !crate::workflow::valid_target(&target) {
        return Err("Expected a relative test project path".into());
    }
    // Never place the private relay capability in the systemd description or argv.
    let input = payload(feed, command, &changes, &archive);
    let redact = |text: String| match feed.split('/').nth(3) {
        Some(secret) if !secret.is_empty() => text.replace(secret, "[private-feed]"),
        _ => text,
    };
    if t.docker && unit.prepare_docker::<M>().await.is_err() {
        db.wait_for_docker(&t.job)
            .map_err(|_| "Cannot record Docker outage")?;
        return Err(DOCKER_WAIT.into());
    }
    let (code, out) = unit.execute::<M>(&target, input).await.map_err(redact)?;
    // A long-running check may have raced a push. Re-read before any
    // decision or draft can enter the next step.
    if step.is_some() && matches!(code, 0 | 10) {
        let (current, ..) = revision(db, &t.job).await?;
        if current != sha {
            return Err("The PR changed during the trial. Retry on the new revision.".into());
        }
    }
    match code {
        0 => Ok((redact(out), true)),
        10 => Ok((redact(out), false)),
        // Only a project that Claude Code prepared before gets this help.
        other
            if !command.is_empty()
                && saved.is_some()
                && setting(crate::connections::CLAUDE_TOKEN).is_some()
                // More memory is the scheduler's business. Its cleanup reports it.
                && !unit.out_of_memory::<M>().await? =>
        {
            let out = redact(out);
            let source = environment::Source {
                sha: &sha,
                changes,
                archive,
            };
            let failure = environment::Failure {
                command,
                output: &out,
            };
            let done = Box::pin(environment::prepare::<M>(
                db,
                t,
                unit,
                source,
                Some(failure),
            ))
            .await;
            if done.is_ok() && step.is_some() && revision(db, &t.job).await?.0 != sha {
                return Err("The PR changed during the trial. Retry on the new revision.".into());
            }
            done.map_err(|reason| {
                format!("Execution stopped with status {other}.\n{out}\n\n{reason}")
            })
        }
        other => Err(format!(
            "Execution stopped with status {other}.\n{}",
            redact(out)
        )),
    }
}
/// What guest/test.sh reads: the relay, the script, the earlier changes and
/// the source archive.
fn payload(feed: &str, command: &str, changes: &[u8], archive: &[u8]) -> Vec<u8> {
    let mut input = format!(
        "{feed}\n{}\n{}\n",
        serde_json::json!(command),
        changes.len()
    )
    .into_bytes();
    input.extend(changes);
    input.extend(archive);
    input
}
async fn run_slot<M: Machine>(db: Store, task: Task) -> bool {
    let id = task.job.id;
    let mut unit = task.unit();
    // A coding agent has its own limit and ends by itself. This only covers
    // the time around it.
    let limit = match &task.step {
        Some(s) if s.agent == crate::workflow::StepKind::Write => agent::limit(s).as_secs() + 2400,
        Some(s) if s.agent == crate::workflow::StepKind::Command => agent::REPAIR.as_secs() + 7200,
        None if task.prepare => agent::REPAIR.as_secs() + 7200,
        _ => 2400,
    };
    let mut result = tokio::select! {
      value=tokio::time::timeout(Duration::from_secs(limit),Box::pin(execute::<M>(&db,&task,&mut unit)))=>value.unwrap_or_else(|_|Err("Runner timed out".into())),
      stopped = db.wait_until_inactive(id, Duration::from_millis(200)) => match stopped {
          Ok(()) => Err("Cancelled".into()),
          Err(_) => Err(Store::STATUS_ERROR.into()),
      },
    };
    let mut peak = None;
    let clean = if task.setup {
        result.is_ok()
    } else {
        match unit.cleanup::<M>().await {
            Ok(status) => {
                if let Ok((out, true)) = &mut result {
                    peak = status
                        .lines()
                        .find_map(|s| s.strip_prefix("working-set=")?.parse::<u32>().ok());
                    if let Some(value) = peak {
                        out.push_str(&format!("\nWorking set MiB: {value}"));
                    }
                }
                if status.lines().any(|s| s.trim() == "oom-kill") {
                    // A retry needs the full allocation, but only this step did.
                    peak = Some(M::LIMITS.memory);
                    result = Err(if task.docker || task.budget.memory == M::LIMITS.memory {
                        "Memory limit reached at maximum capacity. Reduce the workload.".into()
                    } else {
                        "Memory limit reached. Retry to use the full job budget.".into()
                    });
                }
                true
            }
            Err(error) => {
                let detail = error
                    .lines()
                    .find(|line| line.starts_with("Remaining Docker resources:"))
                    .unwrap_or_default();
                result = Err(format!(
                    "Runner cleanup could not be verified. Rebuild the runner. {detail}"
                ));
                false
            }
        }
    };
    let saved = clean && db.release(&task, peak).is_ok();
    let value = match result {
        Ok(decision) => Ok(decision.into()),
        Err(ref msg) => Err(("runner", msg.as_str())),
    };
    db.complete(&task.job, value).is_ok() && clean && saved
}
async fn machine<M: Machine>(db: Store, vm: String) -> rusqlite::Result<()> {
    let host_slots = M::capacity();
    if crate::draining() || halted() {
        return Ok(());
    }
    let Ok(Some(first)) = db.reserve(&vm, M::LIMITS, host_slots) else {
        return Ok(());
    };
    let mut jobs = tokio::task::JoinSet::new();
    let mut clean = true;
    match tokio::time::timeout(Duration::from_secs(900), linux::start::<M>(&vm)).await {
        Ok(Ok(())) => {
            jobs.spawn(run_slot::<M>(db.clone(), first));
        }
        other => {
            let message = if other.is_err() {
                "VM start timed out"
            } else {
                "Runner startup failed. Check server health, disk and virtualization."
            };
            let _ = db.finish(&first.job, Err(("runner", message)));
            clean = false
        }
    }
    while !jobs.is_empty() {
        if let Some(done) = jobs.try_join_next() {
            clean &= matches!(done, Ok(true));
            continue;
        }
        if clean
            && !crate::draining()
            && !halted()
            && matches!(M::health(), Health::Ready)
            && let Ok(Some(task)) = db.reserve(&vm, M::LIMITS, host_slots)
        {
            jobs.spawn(run_slot::<M>(db.clone(), task));
            continue;
        }
        tokio::select! {
           done=jobs.join_next()=>{clean &= matches!(done,Some(Ok(true)))},
           _=tokio::time::sleep(Duration::from_millis(300))=>{}
        }
    }
    let stopped = M::stop(&vm).await;
    db.stopped(&vm, stopped && clean)
}
async fn reconcile<M: Machine>(db: &Store) -> rusqlite::Result<()> {
    for vm in db.machines(true)? {
        let privileged=db.0.lock().unwrap().query_row("SELECT EXISTS(SELECT 1 FROM reservations JOIN runs ON run=id JOIN runners USING(repo) WHERE vm=? AND exclusive AND (run IN (SELECT run FROM docker_jobs) OR run IN (SELECT run FROM commands WHERE setup)))",[&vm],|r|r.get::<_,bool>(0)).unwrap_or(true);
        let stopped = M::stop(&vm).await;
        db.stopped(&vm, stopped && !privileged)?;
    }
    Ok(())
}
pub async fn work(db: Store) {
    schedule::<Active>(db).await
}

// Like drain, a scheduler failure stops admissions for the rest of the
// process. Already running VM owners still need to finish and stop their VMs.
static HALTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
pub fn halted() -> bool {
    HALTED.load(std::sync::atomic::Ordering::Acquire)
}
type MachineHandle = tokio::task::JoinHandle<rusqlite::Result<()>>;
type Machines = std::collections::HashMap<String, MachineHandle>;

async fn join_machine<M: Machine>(
    db: &Store,
    vm: &str,
    handle: MachineHandle,
) -> rusqlite::Result<()> {
    if !matches!(handle.await, Ok(Ok(()))) {
        // Losing the VM owner is never evidence of a clean shutdown.
        M::stop(vm).await;
        if !db.0.is_poisoned() {
            db.stopped(vm, false)?;
        }
    }
    Ok(())
}

async fn schedule<M: Machine>(db: Store) {
    let mut running = Machines::new();
    let dispatch = std::panic::AssertUnwindSafe(dispatch::<M>(&db, &mut running));
    let result = dispatch.catch_unwind().await;
    if !matches!(result, Ok(Ok(()))) {
        HALTED.store(true, std::sync::atomic::Ordering::Release);
        if !running.is_empty() {
            let _ = crate::supervisor::report(&db, "runner", 1, None);
            for (vm, handle) in running {
                let _ = join_machine::<M>(&db, &vm, handle).await;
            }
        }
        if let Err(panic) = result {
            std::panic::resume_unwind(panic);
        }
    }
}

async fn dispatch<M: Machine>(db: &Store, running: &mut Machines) -> rusqlite::Result<()> {
    reconcile::<M>(db).await?;
    let capacity = M::capacity();
    loop {
        let drain = crate::draining();
        for (vm, handle) in running.extract_if(|_, handle| drain || handle.is_finished()) {
            join_machine::<M>(db, &vm, handle).await?;
        }
        if drain {
            return Ok(());
        }
        let health = M::health();
        let issue = if let Health::Wait(reason) = health {
            Some(reason)
        } else {
            None
        };
        if db.wait_for_host(issue).is_err() || issue.is_some() {
            tokio::time::sleep(Duration::from_secs(2)).await;
            continue;
        }
        for vm in db.machines(false).unwrap_or_default() {
            if running.contains_key(&vm) {
                continue;
            }
            if let Health::Broken(reason) = health {
                let _ = db.no_capacity(&vm, reason);
                continue;
            }
            if running.len() >= capacity {
                let _=db.0.lock().unwrap().execute("UPDATE runs SET result='Waiting for host capacity' WHERE state='Queued' AND repo=(SELECT repo FROM runners WHERE vm=?) AND id IN(SELECT run FROM commands) AND result IS NOT 'Waiting for host capacity'",[vm]);
                continue;
            }
            running.insert(vm.clone(), tokio::spawn(machine::<M>(db.clone(), vm)));
        }
        tokio::time::sleep(Duration::from_millis(300)).await
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn old_peak_is_discarded_once_without_resetting_the_slot_limit() {
        let db = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        let db = std::sync::Arc::try_unwrap(db.0)
            .unwrap()
            .into_inner()
            .unwrap();
        db.execute_batch("INSERT INTO projects VALUES('a/b',0); INSERT INTO limits VALUES('a/b',2,2302); DELETE FROM runner_metrics;").unwrap();
        let reopened = Store::init(db).unwrap();
        let db = std::sync::Arc::try_unwrap(reopened.0)
            .unwrap()
            .into_inner()
            .unwrap();
        assert_eq!(
            db.query_row("SELECT maximum,peak FROM limits", [], |row| Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?
            )))
            .unwrap(),
            (2, 0)
        );
        db.execute("UPDATE limits SET peak=1024", []).unwrap();
        let reopened = Store::init(db).unwrap();
        assert_eq!(
            reopened.snapshot(None).unwrap()["projects"][0]["peak"],
            1024
        );
    }
    #[test]
    fn temporary_disk_pressure_preserves_queue_and_emits_one_problem() {
        let db = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        db.0.lock().unwrap().execute_batch("INSERT INTO projects VALUES('a/b',0); INSERT INTO runners VALUES('a/b','probe','Stopped'); INSERT INTO runs(repo,number,request,state) VALUES('a/b',1,'one','Queued'),('a/b',2,'two','Queued'); INSERT INTO commands VALUES(1,0),(2,0);").unwrap();
        db.wait_for_host(Some("Low disk")).unwrap();
        let cursor = db.cursor().unwrap();
        for _ in 0..30 {
            db.wait_for_host(Some("Low disk")).unwrap();
        }
        assert_eq!(db.cursor().unwrap(), cursor);
        let snap = db.snapshot(None).unwrap();
        assert_eq!(snap["problems"].as_array().unwrap().len(), 1);
        assert!(
            snap["runs"]
                .as_array()
                .unwrap()
                .iter()
                .all(|r| r["state"] == "Queued")
        );
        db.wait_for_host(None).unwrap();
        assert!(
            db.snapshot(None).unwrap()["problems"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            db.reserve("probe", Active::LIMITS, 1)
                .unwrap()
                .unwrap()
                .job
                .number,
            1
        );
    }
    #[test]
    fn no_capacity_does_not_quarantine_or_mark_unprepared_vm_ready() {
        let db = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        db.0.lock().unwrap().execute_batch("INSERT INTO projects VALUES('a/b',0);INSERT INTO runners VALUES('a/b','probe','New'); INSERT INTO runs(repo,number,request,state) VALUES('a/b',0,'setup-one','Queued'); INSERT INTO commands VALUES(1,1);").unwrap();
        db.no_capacity("probe", "Insufficient host memory").unwrap();
        let snapshot = db.snapshot(None).unwrap();
        assert_eq!(snapshot["projects"][0]["runner"], "New");
        assert_eq!(snapshot["runs"][0]["state"], "Blocked");
        assert_eq!(snapshot["problems"][0]["code"], "runner-capacity");
    }
    #[test]
    fn reservations_block_setup_and_preserve_the_next_job() {
        let db = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        db.0.lock().unwrap().execute_batch("INSERT INTO projects VALUES('a/b',0); INSERT INTO runners VALUES('a/b','test','Stopped'); INSERT INTO limits VALUES('a/b',2,800); INSERT INTO runner_samples(vm,profile,peak) VALUES('test','manual-dotnet',800);").unwrap();
        for n in 1..=5 {
            let trial = Trial {
                repo: "a/b".into(),
                number: n,
                key: format!("test-key-{n}"),
            };
            db.command(
                Request {
                    trial,
                    setup: false,
                    docker: n == 4,
                    rebuild: false,
                    approve: true,
                },
                None,
            )
            .unwrap();
        }
        let first = db.reserve("test", Active::LIMITS, 1).unwrap().unwrap();
        let second = db.reserve("test", Active::LIMITS, 1).unwrap().unwrap();
        assert!(db.reserve("test", Active::LIMITS, 1).unwrap().is_none());
        db.cancel(first.job.id).unwrap();
        assert!(db.reserve("test", Active::LIMITS, 1).unwrap().is_none());
        db.release(&first, None).unwrap();
        let third = db.reserve("test", Active::LIMITS, 1).unwrap().unwrap();
        assert!(db.reserve("test", Active::LIMITS, 1).unwrap().is_none());
        for task in [second, third] {
            db.release(&task, None).unwrap()
        }
        let docker = db.reserve("test", Active::LIMITS, 1).unwrap().unwrap();
        assert!(docker.docker);
        assert!(db.reserve("test", Active::LIMITS, 1).unwrap().is_none());
        db.release(&docker, None).unwrap();
        assert_eq!(
            db.reserve("test", Active::LIMITS, 1)
                .unwrap()
                .unwrap()
                .job
                .number,
            5
        )
    }
}

#[cfg(test)]
mod machine_tests {
    use super::*;
    struct Fake;
    impl Machine for Fake {
        type Tunnel = ();
        const LIMITS: Limits = Limits {
            memory: 3072,
            cpu: 1,
        };
        fn capacity() -> usize {
            1
        }
        fn health() -> Health {
            Health::Ready
        }
        async fn start(name: &str) -> Result<(), String> {
            if name == "panic" {
                panic!("VM startup panic");
            }
            Ok(())
        }
        async fn stop(name: &str) -> bool {
            name != "stuck"
        }
        async fn fetch(_: &str, _: &[&str]) -> Result<(i32, String), String> {
            Err("Nothing to read".into())
        }
        async fn stream(
            _: &str,
            _: &[&str],
            _: Vec<u8>,
            _: &mut (dyn FnMut(&str) -> Result<(), String> + Send),
        ) -> Result<(i32, String), String> {
            Err("Nothing to follow".into())
        }
        async fn expose(_: &str, _: u16) -> Result<(), String> {
            Err("No tunnel".into())
        }
        async fn run(name: &str, args: &[&str], _: Vec<u8>) -> Result<(i32, String), String> {
            if args.contains(&"cleanup") {
                assert!(args.contains(&"mergeyard-1.service"));
                if name == "denied" {
                    assert!(
                        args.contains(&"normal"),
                        "No Docker baseline exists before dispatch"
                    );
                }
                return Ok((if name == "dirty" { 1 } else { 0 }, String::new()));
            }
            if args.contains(&"df") {
                if name == "denied" {
                    return Err("Workspace check failed".into());
                }
                return std::future::pending().await;
            }
            assert!(args.contains(&"bash"));
            Ok((0, String::new()))
        }
    }
    fn queue(name: &str, setup: bool) -> Store {
        let db = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        let c = db.0.lock().unwrap();
        c.execute_batch("INSERT INTO projects VALUES('a/b',0); INSERT INTO runs(repo,number,request,state) VALUES('a/b',1,'one','Queued');").unwrap();
        c.execute("INSERT INTO runners VALUES('a/b',?,'Stopped')", [name])
            .unwrap();
        c.execute("INSERT INTO commands VALUES(1,?)", [setup])
            .unwrap();
        drop(c);
        db
    }
    #[tokio::test]
    async fn manager_quarantines_a_panicked_machine_instead_of_dispatching_again() {
        let db = queue("panic", true);
        db.0.lock()
            .unwrap()
            .execute_batch(
                "
            INSERT INTO runs(repo,number,request,state) VALUES('a/b',0,'next','Queued');
            INSERT INTO commands VALUES(2,1);
        ",
            )
            .unwrap();
        let scheduler = tokio::spawn(schedule::<Fake>(db.clone()));
        tokio::time::timeout(Duration::from_secs(3), async {
            while db.snapshot(None).unwrap()["projects"][0]["runner"] != "Failed" {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        let snap = db.snapshot(None).unwrap();
        assert_eq!(snap["runs"][1]["state"], "Interrupted");
        assert_eq!(snap["runs"][0]["state"], "Blocked");
        assert_eq!(snap["problems"][0]["code"], "runner-quarantine");
        assert!(db.machines(false).unwrap().is_empty());
        scheduler.abort();
    }

    #[tokio::test]
    async fn manager_runs_setup_and_reconciles_crashes() {
        let db = queue("clean", true);
        machine::<Fake>(db.clone(), "clean".into()).await.unwrap();
        assert_eq!(db.snapshot(None).unwrap()["runs"][0]["state"], "Done");
        for (name, setup, expected) in [
            ("clean", false, "Stopped"),
            ("clean", true, "Failed"),
            ("stuck", false, "Failed"),
        ] {
            let db = queue(name, setup);
            let task = db.reserve(name, Fake::LIMITS, 1).unwrap().unwrap();
            assert_eq!(task.budget.memory, 3072);
            reconcile::<Fake>(&db).await.unwrap();
            assert_eq!(
                db.snapshot(None).unwrap()["projects"][0]["runner"],
                expected
            );
        }
    }
    #[tokio::test]
    async fn docker_preflight_error_does_not_quarantine_an_unused_runner() {
        let db = queue("denied", false);
        db.0.lock()
            .unwrap()
            .execute("INSERT INTO docker_jobs VALUES(1)", [])
            .unwrap();
        machine::<Fake>(db.clone(), "denied".into()).await.unwrap();
        let snap = db.snapshot(None).unwrap();
        assert_eq!(snap["runs"][0]["state"], "Blocked");
        assert_eq!(snap["runs"][0]["result"], "Workspace check failed");
        assert_eq!(snap["projects"][0]["runner"], "Stopped");
    }
    #[test]
    fn failed_docker_setup_parks_only_docker_jobs_until_repaired() {
        let db = queue("clean", false);
        db.0.lock()
            .unwrap()
            .execute("INSERT INTO docker_jobs VALUES(1)", [])
            .unwrap();
        let submit = |n, setup, docker| {
            db.command(
                Request {
                    trial: Trial {
                        repo: "a/b".into(),
                        number: n,
                        key: format!("request-{n}"),
                    },
                    setup,
                    docker,
                    approve: true,
                    rebuild: false,
                },
                None,
            )
            .unwrap()
            .unwrap()
        };
        let reserve = || db.reserve("clean", Fake::LIMITS, 1).unwrap().unwrap();
        let second = submit(2, false, true);
        let first = reserve();
        db.wait_for_docker(&first.job).unwrap();
        db.release(&first, None).unwrap();
        db.finish(&first.job, Err(("runner", DOCKER_WAIT))).unwrap();
        let third = submit(3, false, true);
        let snap = db.snapshot(None).unwrap();
        assert_eq!(snap["problems"].as_array().unwrap().len(), 1);
        assert!(
            snap["runs"]
                .as_array()
                .unwrap()
                .iter()
                .all(|r| r["state"] == "Waiting" && r["memory"].is_null())
        );
        assert!(db.machines(false).unwrap().is_empty());
        assert!(db.cancel(second).unwrap());
        let ordinary = submit(4, false, false);
        let job = reserve();
        assert_eq!(job.job.id, ordinary);
        db.release(&job, None).unwrap();
        let setup = submit(0, true, false);
        let repair = reserve();
        assert_eq!(repair.job.id, setup);
        db.release(&repair, None).unwrap();
        assert_eq!(
            db.snapshot(None).unwrap()["problems"]
                .as_array()
                .unwrap()
                .len(),
            0
        );
        let resumed = reserve();
        assert_eq!(resumed.job.id, first.job.id);
        db.release(&resumed, None).unwrap();
        assert_eq!(reserve().job.id, third);
    }

    #[tokio::test]
    async fn cancellation_waits_for_cleanup_and_quarantines_only_on_failure() {
        for (name, expected) in [("clean", "Stopped"), ("dirty", "Failed")] {
            let db = queue(name, false);
            let job = tokio::spawn(machine::<Fake>(db.clone(), name.into()));
            tokio::time::timeout(Duration::from_secs(2), async {
                while db.machines(true).unwrap().is_empty() {
                    tokio::task::yield_now().await
                }
                assert!(db.cancel(1).unwrap());
                job.await.unwrap().unwrap();
            })
            .await
            .unwrap();
            let snap = db.snapshot(None).unwrap();
            assert_eq!(snap["runs"][0]["state"], "Cancelled");
            assert_eq!(snap["projects"][0]["runner"], expected);
        }
    }
}
