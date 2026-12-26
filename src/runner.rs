use crate::{
    capacity::{Budget, available},
    platform,
    review::{GITHUB, endpoint, read, setting},
    store::{Job, Store, Trial},
};
use reqwest::Client;
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use std::time::Duration;

#[derive(Deserialize)]
pub struct Request {
    #[serde(flatten)]
    pub trial: Trial,
    pub setup: bool,
    pub approve: bool,
    #[serde(default)]
    pub docker: bool,
}
#[derive(Debug)]
struct Task {
    job: Job,
    vm: String,
    setup: bool,
    docker: bool,
    budget: Budget,
}

impl Store {
    pub fn command(&self, request: Request) -> rusqlite::Result<Option<i64>> {
        let trial = request.trial;
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE repo=?)",
            [&trial.repo],
            |r| r.get::<_, bool>(0),
        )? {
            return Ok(None);
        }
        if let Some(id)=tx.query_row("SELECT id FROM runs JOIN commands ON run=id WHERE request=? AND repo=? AND number=? AND setup=? AND (id IN (SELECT run FROM docker_jobs))=?",params![trial.key,trial.repo,trial.number,request.setup,request.docker],|r|r.get(0)).optional()?{return Ok(Some(id))}
        if request.setup {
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
        }
        tx.commit()?;
        Ok(Some(id))
    }
    pub fn limit(&self, repo: &str, max: u32) -> rusqlite::Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        tx.execute("INSERT INTO limits(repo,maximum) VALUES(?,?) ON CONFLICT(repo) DO UPDATE SET maximum=excluded.maximum",params![repo,max])?;
        tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
        tx.commit()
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
    fn reserve(&self, vm: &str) -> rusqlite::Result<Option<Task>> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let active=tx.prepare("SELECT memory,cpu,exclusive FROM reservations JOIN runs ON run=id JOIN runners USING(repo) WHERE vm=?")?
            .query_map([vm],|r|Ok(Budget{memory:r.get(0)?,cpu:r.get(1)?,exclusive:r.get(2)?}))?.collect::<rusqlite::Result<Vec<_>>>()?;
        let Some((job,setup,docker,max,peak,failed))=tx.query_row("SELECT id,repo,number,setup,id IN (SELECT run FROM docker_jobs),coalesce(maximum,3),coalesce(peak,0),m.state='Failed' FROM runs r JOIN commands c ON c.run=id JOIN runners m USING(repo) LEFT JOIN limits USING(repo) WHERE r.state='Queued' AND vm=? ORDER BY id LIMIT 1",[vm],|row|Ok((Job{id:row.get(0)?,repo:row.get(1)?,number:row.get(2)?},row.get::<_,bool>(3)?,row.get::<_,bool>(4)?,row.get(5)?,row.get(6)?,row.get::<_,bool>(7)?))).optional()? else{return Ok(None)};
        let budget = Budget::job(peak, setup || docker);
        if failed && !setup {
            tx.execute("UPDATE runs SET state='Blocked',result='Runner requires setup before it can accept jobs.' WHERE id=?",[job.id])?;
            tx.commit()?;
            return Ok(None);
        }
        if !available(&active, budget, max) {
            let reason = if budget.exclusive || active.iter().any(|b| b.exclusive) {
                "Waiting for exclusive runner access"
            } else {
                "Waiting for CPU, memory or a free slot"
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
            vm: vm.to_owned(),
        }))
    }
    fn release(&self, task: &Task, result: &Result<String, String>) -> rusqlite::Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        if !task.budget.exclusive
            && let Ok(log) = result
            && let Some(peak) = log
                .lines()
                .rev()
                .find_map(|s| s.strip_prefix("Peak MiB: ")?.parse::<u32>().ok())
        {
            tx.execute("INSERT INTO limits(repo,peak) VALUES(?,?) ON CONFLICT(repo) DO UPDATE SET peak=max(peak,excluded.peak)",params![task.job.repo,peak])?;
        }
        tx.execute("DELETE FROM reservations WHERE run=?", [task.job.id])?;
        tx.execute("INSERT INTO events(run) VALUES(?)", [task.job.id])?;
        tx.commit()
    }
    fn stopped(&self, vm: &str, ok: bool) -> rusqlite::Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        tx.execute(
            "UPDATE runners SET state=? WHERE vm=?",
            params![if ok { "Stopped" } else { "Failed" }, vm],
        )?;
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
async fn archive(job: &Job) -> Result<(String, Vec<u8>), String> {
    let github = endpoint("https://api.github.com");
    let client = Client::builder()
        .user_agent("MergeYard")
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|_| "HTTP initialization failed")?;
    let get = |url: String| {
        let req = client.get(url);
        if let Some(token) = setting("MERGEYARD_GITHUB_TOKEN") {
            req.bearer_auth(token)
        } else {
            req
        }
    };
    let pr = read(
        get(format!("{github}/repos/{}/pulls/{}", job.repo, job.number)),
        GITHUB,
    )
    .await
    .map_err(|e| e.1)?;
    if !pr["head"]["repo"]["full_name"]
        .as_str()
        .is_some_and(|s| s.eq_ignore_ascii_case(&job.repo))
    {
        return Err("Only a trusted branch of this repository can run commands.".into());
    }
    let sha = pr["head"]["sha"]
        .as_str()
        .filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or("Invalid commit")?;
    let mut response = get(format!("{github}/repos/{}/tarball/{sha}", job.repo))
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
async fn start(name: &str) -> Result<(), String> {
    if !platform::virtualized() {
        return Err("Hardware virtualization is unavailable. Check KVM access.".into());
    }
    let exists = platform::lima_home().join(name).join("lima.yaml").is_file();
    if exists {
        platform::guest(&["start", "--tty=false", name], vec![]).await?;
    } else {
        let driver = if cfg!(target_os = "macos") {
            "vz"
        } else {
            "qemu"
        };
        platform::guest(
            &[
                "start",
                "--tty=false",
                "--plain",
                "--name",
                name,
                "--vm-type",
                driver,
                "--cpus=4",
                "--memory=8",
                "--disk=64",
                "template:ubuntu-24.04",
            ],
            vec![],
        )
        .await?;
    }
    Ok(())
}
async fn execute(db: &Store, t: &Task) -> Result<String, String> {
    let id = t.job.id;
    let name = t.vm.as_str();

    if t.setup {
        db.progress(id, "Installing Git, Docker, Compose and .NET 10.0.302")?;
        return platform::guest(
            &["shell", "--workdir", "/", name, "sudo", "bash", "-s"],
            include_bytes!("../guest/setup.sh").to_vec(),
        )
        .await;
    }
    db.progress(id, "Fetching the pull request commit")?;
    let (sha, input) = archive(&t.job).await?;
    db.0.lock()
        .unwrap()
        .execute(
            "UPDATE runs SET sha=?,result='Restoring, building and testing' WHERE id=?",
            params![sha, id],
        )
        .map_err(|_| "Cannot save revision")?;
    let relay = crate::feed::open(name, &t.job.repo).await?;
    let feed = relay
        .as_ref()
        .map(|r| r.address.as_str())
        .unwrap_or_default();
    let target = if setting("MERGEYARD_TEST_REPO").as_deref() == Some(&t.job.repo) {
        setting("MERGEYARD_TEST_PROJECT").unwrap_or_default()
    } else {
        String::new()
    };
    if !target.is_empty()
        && (!target.ends_with(".csproj")
            || target.starts_with(['/', '-'])
            || target.contains("..")
            || !target
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"/._-".contains(&c)))
    {
        return Err("Expected a relative test project path".into());
    }
    let unit = format!("mergeyard-{id}");
    platform::guest(
        &[
            "shell",
            "--workdir",
            "/",
            name,
            "sudo",
            "systemd-run",
            "--expand-environment=no",
            "--quiet",
            "--pipe",
            "--wait",
            "--collect",
            "--unit",
            &unit,
            "-p",
            "DynamicUser=yes",
            "-p",
            "PrivateTmp=yes",
            "-p",
            "ProtectHome=yes",
            "-p",
            "NoNewPrivileges=yes",
            "-p",
            &format!("MemoryMax={}M",t.budget.memory),
            "-p","IPAddressDeny=10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 fc00::/7 fe80::/10",
            "-p",if t.docker{"SupplementaryGroups=docker"}else{"PrivateDevices=yes"},
            "-p","ProtectKernelTunables=yes",
            "-p",
            &format!("CPUQuota={}%",t.budget.cpu*100),
            "-p",
            "RuntimeMaxSec=1800",
            "-p",
            "WorkingDirectory=/var/tmp",
            "/bin/bash",
            "-ec",
            include_str!("../guest/test.sh"),
            "test",
            feed,
            &target,
        ],
        input,
    )
    .await
    .and_then(|out| {
        if out
            .lines()
            .last()
            .is_some_and(|s| s.starts_with("Verified test results: "))
        {
            Ok(out)
        } else {
            Err(format!("Test completion was not confirmed.\n{out}"))
        }
    })
}
async fn stop(vm: &str) -> bool {
    matches!(
        tokio::time::timeout(
            Duration::from_secs(90),
            platform::guest(&["stop", vm], vec![])
        )
        .await,
        Ok(Ok(_))
    )
}
async fn cleanup(t: &Task) -> bool {
    let script = r#"set -eu
unit="$1"
systemctl stop "$unit" 2>/dev/null || true
case "$(systemctl show "$unit" --property ActiveState --value)" in inactive|failed) ;; *) exit 1 ;; esac
if [ "$2" = docker ]; then
  for i in {1..75}; do
    containers=$(docker ps -aq)
    volumes=$(docker volume ls -q)
    networks=$(docker network ls -q --filter type=custom)
    if [ -z "$containers$volumes$networks" ]; then exit 0; fi
    sleep 1
  done
  exit 1
fi"#;
    matches!(
        tokio::time::timeout(
            Duration::from_secs(95),
            platform::guest(
                &[
                    "shell",
                    "--workdir",
                    "/",
                    &t.vm,
                    "sudo",
                    "bash",
                    "-ec",
                    script,
                    "cleanup",
                    &format!("mergeyard-{}.service", t.job.id),
                    if t.docker { "docker" } else { "normal" }
                ],
                vec![]
            )
        )
        .await,
        Ok(Ok(_))
    )
}
async fn run_slot(db: Store, task: Task) -> bool {
    let id = task.job.id;
    let mut result = tokio::select! {
      value=tokio::time::timeout(Duration::from_secs(2400),execute(&db,&task))=>value.unwrap_or_else(|_|Err("Runner timed out".into())),
      _=async{while db.active(id){tokio::time::sleep(Duration::from_millis(200)).await}}=>Err("Cancelled".into())
    };
    let clean = if task.setup {
        result.is_ok()
    } else {
        cleanup(&task).await
    };
    if !clean && result.is_ok() {
        result = Err("Runner cleanup could not be verified. Check the VM before setup.".into())
    }
    let saved = clean && db.release(&task, &result).is_ok();
    let value = match result {
        Ok(out) => Ok(out),
        Err(ref msg) => Err(("runner", msg.as_str())),
    };
    db.finish(&task.job, value).is_ok() && clean && saved
}
async fn machine(db: Store, vm: String) {
    let Ok(Some(first)) = db.reserve(&vm) else {
        return;
    };
    let mut jobs = tokio::task::JoinSet::new();
    let mut clean = true;
    match tokio::time::timeout(Duration::from_secs(900), start(&vm)).await {
        Ok(Ok(())) => {
            jobs.spawn(run_slot(db.clone(), first));
        }
        other => {
            let message = if other.is_err() {
                "VM start timed out"
            } else {
                "VM startup failed. Check Lima, disk and virtualization."
            };
            let _ = db.finish(&first.job, Err(("runner", message)));
            clean = false
        }
    }
    while !jobs.is_empty() {
        if clean && let Ok(Some(task)) = db.reserve(&vm) {
            jobs.spawn(run_slot(db.clone(), task));
            continue;
        }
        tokio::select! {
           done=jobs.join_next()=>{clean &= matches!(done,Some(Ok(true)))},
           _=tokio::time::sleep(Duration::from_millis(300))=>{}
        }
    }
    let stopped = stop(&vm).await;
    let _ = db.stopped(&vm, stopped && clean);
}
pub async fn work(db: Store) {
    for vm in db.machines(true).unwrap_or_default() {
        let _ = stop(&vm).await;
        let _ = db.stopped(&vm, false);
    }
    let capacity = platform::capacity();
    let mut running = std::collections::HashMap::<String, tokio::task::JoinHandle<()>>::new();
    loop {
        running.retain(|_, handle| !handle.is_finished());
        for vm in db.machines(false).unwrap_or_default() {
            if running.contains_key(&vm) {
                continue;
            }
            if running.len() >= capacity {
                let _=db.0.lock().unwrap().execute("UPDATE runs SET result='Waiting for 8 GiB host capacity' WHERE state='Queued' AND repo=(SELECT repo FROM runners WHERE vm=?) AND id IN(SELECT run FROM commands) AND result IS NOT 'Waiting for 8 GiB host capacity'",[vm]);
                continue;
            }
            running.insert(vm.clone(), tokio::spawn(machine(db.clone(), vm)));
        }
        tokio::time::sleep(Duration::from_millis(300)).await
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reservations_block_setup_and_preserve_the_next_job() {
        let db = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        db.0.lock().unwrap().execute_batch("INSERT INTO projects VALUES('a/b',0); INSERT INTO runners VALUES('a/b','test','Stopped'); INSERT INTO limits VALUES('a/b',2,800);").unwrap();
        for n in 1..=5 {
            let trial = Trial {
                repo: "a/b".into(),
                number: n,
                key: format!("test-key-{n}"),
            };
            db.command(Request {
                trial,
                setup: false,
                docker: n == 4,
                approve: true,
            })
            .unwrap();
        }
        let first = db.reserve("test").unwrap().unwrap();
        let second = db.reserve("test").unwrap().unwrap();
        assert!(db.reserve("test").unwrap().is_none());
        db.cancel(first.job.id).unwrap();
        assert!(db.reserve("test").unwrap().is_none());
        db.release(&first, &Err("cancelled".into())).unwrap();
        let third = db.reserve("test").unwrap().unwrap();
        assert!(db.reserve("test").unwrap().is_none());
        for task in [second, third] {
            db.release(&task, &Ok(String::new())).unwrap()
        }
        let docker = db.reserve("test").unwrap().unwrap();
        assert!(docker.docker);
        assert!(db.reserve("test").unwrap().is_none());
        db.release(&docker, &Ok(String::new())).unwrap();
        assert_eq!(db.reserve("test").unwrap().unwrap().job.number, 5)
    }
}
