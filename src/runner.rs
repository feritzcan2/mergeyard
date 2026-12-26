use crate::{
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
}
#[derive(Debug)]
struct Task {
    job: Job,
    vm: String,
    setup: bool,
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
        if let Some(id)=tx.query_row("SELECT id FROM runs JOIN commands ON run=id WHERE request=? AND repo=? AND number=? AND setup=?",params![trial.key,trial.repo,trial.number,request.setup],|r|r.get(0)).optional()?{return Ok(Some(id))}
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
        tx.commit()?;
        Ok(Some(id))
    }
    fn next_command(&self) -> rusqlite::Result<Option<Task>> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let task=tx.query_row("SELECT id,repo,number,vm,setup FROM runs r JOIN commands c ON c.run=id JOIN runners USING(repo) WHERE r.state='Queued' ORDER BY id LIMIT 1",[],|row|Ok(Task{job:Job{id:row.get(0)?,repo:row.get(1)?,number:row.get(2)?},vm:row.get(3)?,setup:row.get(4)?})).optional()?;
        if let Some(t) = &task {
            tx.execute("UPDATE runs SET state='Preparing',result='Starting Ubuntu',updated=unixepoch() WHERE id=?",[t.job.id])?;
            tx.execute(
                "UPDATE runners SET state='Busy' WHERE repo=?",
                [&t.job.repo],
            )?;
        }
        tx.commit()?;
        Ok(task)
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
    start(name).await?;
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
            "MemoryMax=5G",
            "-p",
            "CPUQuota=300%",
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
pub async fn work(db: Store) {
    loop {
        let Ok(Some(task)) = db.next_command() else {
            tokio::time::sleep(Duration::from_millis(500)).await;
            continue;
        };
        let id = task.job.id;
        let result = tokio::select! {
          value=tokio::time::timeout(Duration::from_secs(2400),execute(&db,&task))=>value.unwrap_or_else(|_|Err("Runner timed out".into())),
          _=async{while db.active(id){tokio::time::sleep(Duration::from_millis(200)).await}}=>Err("Cancelled".into())
        };
        let stopped = platform::guest(&["stop", &task.vm], vec![]).await.is_ok();
        let state = if !stopped || (task.setup && result.is_err()) {
            "Failed"
        } else {
            "Stopped"
        };
        let _ = db.0.lock().unwrap().execute(
            "UPDATE runners SET state=? WHERE repo=?",
            params![state, task.job.repo],
        );
        let value = match result {
            Ok(out) => Ok(out),
            Err(ref msg) => Err(("runner", msg.as_str())),
        };
        if db.finish(&task.job, value).is_err() {
            eprintln!("Cannot finish runner job {id}")
        }
    }
}
