//! Automatic updates of a Linux server. The page shows a new release at once.
//! It is installed at the first moment without work.
use crate::{
    platform::{self, BUILD},
    service,
    store::Store,
};
use std::{
    env,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::{process::Command, time::sleep};

const EVERY: Duration = Duration::from_secs(5 * 60);
/// Someone may still read or write on the page this long after an action.
const QUIET: Duration = Duration::from_secs(5 * 60);

static READY: Mutex<Option<String>> = Mutex::new(None);
static ACTION: Mutex<Option<Instant>> = Mutex::new(None);

/// The version that waits for a moment without work.
pub fn ready() -> Option<String> {
    READY.lock().unwrap().clone()
}
/// Someone changed something on the page.
pub fn action() {
    *ACTION.lock().unwrap() = Some(Instant::now());
}

/// The time at the end of a build's name. A program that somebody built later
/// than the release stays.
fn time(build: &str) -> Option<u64> {
    let time = build.rsplit('-').next()?;
    (time.len() == 14).then(|| time.parse().ok())?
}
fn newer(build: &str) -> bool {
    matches!((time(build), time(BUILD)), (Some(next), Some(now)) if next > now)
}
fn script() -> Option<PathBuf> {
    let file = PathBuf::from(env::var_os("HOME")?).join(".local/lib/mergeyard/update.sh");
    (env::var("MERGEYARD_AUTO_UPDATE").is_ok_and(|v| v == "1")
        && service::installed(service::SERVER)
        && file.is_file())
    .then_some(file)
}
fn show(db: &Store, build: Option<String>) {
    // The page reads this with the database locked, so never hold both here.
    let changed = std::mem::replace(&mut *READY.lock().unwrap(), build.clone()) != build;
    if changed {
        let _ =
            db.0.lock()
                .unwrap()
                .execute("INSERT INTO events(topic) VALUES('server')", []);
    }
}
fn idle(db: &Store) -> bool {
    let acting = ACTION
        .lock()
        .unwrap()
        .is_some_and(|at| at.elapsed() < QUIET);
    !acting
        && crate::computers::working() == 0
        && db
            .0
            .lock()
            .unwrap()
            .query_row(
                "SELECT NOT EXISTS(SELECT 1 FROM leases) AND NOT EXISTS(
                    SELECT 1 FROM runs WHERE state IN ('Preparing','Reviewing','Sending'))",
                [],
                |r| r.get(0),
            )
            .unwrap_or(false)
}

pub async fn work(db: Store) {
    let Some(script) = script() else {
        return crate::supervisor::wait_for_drain().await;
    };
    tokio::select! {
        _ = watch(&db, &script) => (),
        _ = crate::supervisor::wait_for_drain() => (),
    }
}
async fn watch(db: &Store, script: &Path) {
    loop {
        let checked = Command::new("bash")
            .arg(script)
            .arg("check")
            .kill_on_drop(true)
            .output()
            .await;
        // Without an answer, what was ready before still is.
        match checked {
            Ok(done) if done.status.success() => {
                let build = String::from_utf8_lossy(&done.stdout).trim().to_owned();
                show(db, newer(&build).then_some(build));
            }
            Ok(done) => eprintln!(
                "Could not check for an update. {}",
                String::from_utf8_lossy(&done.stderr).trim()
            ),
            Err(e) => eprintln!("Could not check for an update. {e}"),
        }
        let next = Instant::now() + EVERY;
        while Instant::now() < next {
            if ready().is_some() && idle(db) {
                start(script).await;
                // It stops this program. If it could not, try again later.
                sleep(Duration::from_secs(60)).await;
            }
            sleep(Duration::from_secs(5)).await;
        }
    }
}
/// As a unit of its own, because it goes on while this service is stopped.
async fn start(script: &Path) {
    let mut run = Command::new("systemd-run");
    run.args(["--user", "--collect", "--quiet", "--unit=mergeyard-update"]);
    run.arg(format!(
        "--setenv=MERGEYARD_HOME={}",
        platform::home().display()
    ));
    let done = run.arg("bash").arg(script).arg("apply").status().await;
    if !done.is_ok_and(|status| status.success()) {
        eprintln!("Could not start the update.");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_build_names_its_time() {
        assert_eq!(time("0.1.0-c221302-20261227185742"), Some(20261227185742));
        assert_eq!(time("0.1.0"), None);
        assert_eq!(time(""), None);
    }
    #[test]
    fn it_waits_for_work_to_end() {
        let db = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        db.0.lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO projects VALUES('a/b');
                 INSERT INTO runs(repo,number,request,state) VALUES('a/b',1,'one','Queued');",
            )
            .unwrap();
        let run = |sql: &str| db.0.lock().unwrap().execute(sql, []).unwrap();
        assert!(idle(&db));
        run("INSERT INTO leases VALUES(1,'local')");
        assert!(!idle(&db));
        run("DELETE FROM leases");
        run("UPDATE runs SET state='Sending'");
        assert!(!idle(&db));
        run("UPDATE runs SET state='Done'");
        assert!(idle(&db));
        action();
        assert!(!idle(&db));
    }
}
