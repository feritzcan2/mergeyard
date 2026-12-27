//! One supervisor per worker slot. A replacement can start only after the
//! old future has been dropped. Never put panic payloads into public health
//! or durable diagnostics.
use crate::{draining, store::Store};
use axum::{Json, http::StatusCode};
use futures_util::FutureExt;
use serde_json::{Value, json};
use std::{
    panic::AssertUnwindSafe,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{task::JoinSet, time::sleep};

#[derive(Clone)]
pub struct Health {
    db: Store,
    failures: Arc<AtomicUsize>,
}

impl Health {
    pub fn degraded(&self) -> bool {
        self.failures.load(Ordering::Acquire) > 0
            || self.db.0.is_poisoned()
            || crate::runner::halted()
    }

    pub fn response(&self) -> (StatusCode, Json<Value>) {
        let mut body = json!({"service":"mergeyard","version":env!("CARGO_PKG_VERSION")});
        if self.degraded() {
            body["status"] = json!("degraded");
            (StatusCode::SERVICE_UNAVAILABLE, Json(body))
        } else {
            (StatusCode::OK, Json(body))
        }
    }
}

pub struct Workers {
    tasks: JoinSet<()>,
    pub health: Health,
    probation: Duration,
}

impl Workers {
    pub fn new(db: Store) -> std::io::Result<Self> {
        // A service restart creates a fresh set of workers. This scope cannot
        // collide with owner/repository names or leak into project snapshots.
        report(&db, "*", 0, None).map_err(std::io::Error::other)?;
        Ok(Self {
            tasks: JoinSet::new(),
            health: Health {
                db,
                failures: Default::default(),
            },
            probation: Duration::from_secs(30),
        })
    }

    pub fn once<F>(&mut self, name: &str, work: impl FnOnce(Store) -> F + Send + 'static)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let mut work = Some(work);
        self.watch(name.to_owned(), move |db| work.take().unwrap()(db), &[]);
    }

    pub fn restartable<F>(
        &mut self,
        name: impl Into<String>,
        work: impl Fn(Store) -> F + Send + 'static,
    ) where
        F: Future<Output = ()> + Send + 'static,
    {
        self.watch(name.into(), work, &[1, 2]);
    }

    fn watch<F>(
        &mut self,
        name: String,
        mut work: impl FnMut(Store) -> F + Send + 'static,
        delays: &'static [u64],
    ) where
        F: Future<Output = ()> + Send + 'static,
    {
        let health = self.health.clone();
        let probation = self.probation;
        self.tasks.spawn(async move {
            let db = &health.db;
            let mut failures = 0;
            while !draining() && !db.0.is_poisoned() {
                let result = {
                    let task = AssertUnwindSafe(async { work(db.clone()).await }).catch_unwind();
                    tokio::pin!(task);
                    tokio::select! {
                        done = &mut task => done,
                        _ = sleep(probation), if failures > 0 => {
                            // Require a stable replacement before clearing the
                            // incident and resetting its restart budget.
                            if report(db, &name, 0, None).is_ok() {
                                failures = 0;
                                health.failures.fetch_sub(1, Ordering::Release);
                            }
                            task.await
                        }
                    }
                };
                if result.is_ok() && draining() {
                    return;
                }
                if failures == 0 {
                    health.failures.fetch_add(1, Ordering::Release);
                }
                let delay = delays.get(failures).copied().filter(|_| !draining());
                failures += 1;
                eprintln!("MergeYard worker {name} stopped unexpectedly ({failures})");
                if report(db, &name, failures, delay).is_err() {
                    eprintln!("Could not record worker failure. Check the database.");
                    return;
                }
                let Some(seconds) = delay else { return };
                sleep(Duration::from_secs(seconds)).await;
            }
        });
    }

    // Axum polls this from startup, not just after a drain request.
    pub async fn monitor(mut self) {
        while let Some(done) = self.tasks.join_next().await {
            if done.is_err() {
                self.health.failures.fetch_add(1, Ordering::Release);
                let _ = report(&self.health.db, "supervisor", 1, None);
                eprintln!("Worker supervision failed. Restart MergeYard.");
            }
        }
        // Keep diagnostics reachable even if every worker has stopped.
        wait_for_drain().await;
    }
}

pub async fn wait_for_drain() {
    while !draining() {
        sleep(Duration::from_millis(100)).await;
    }
}

pub(crate) fn report(
    db: &Store,
    name: &str,
    failures: usize,
    delay: Option<u64>,
) -> rusqlite::Result<()> {
    let mut db = db.0.lock().map_err(|_| rusqlite::Error::InvalidQuery)?;
    let tx = db.transaction()?;
    let code = format!("worker-{name}");
    if failures == 0 {
        if tx.execute(
            "DELETE FROM problems WHERE repo='MergeYard' AND code GLOB ?",
            [code],
        )? == 0
        {
            return Ok(());
        }
    } else {
        let detail = match delay {
            Some(seconds) => format!(
                "Worker stopped unexpectedly. Restarting after {seconds}s and checking recovery."
            ),
            None => {
                "Worker stopped unexpectedly. Check the server logs and restart MergeYard.".into()
            }
        };
        tx.execute(
            "INSERT INTO problems(repo,code,detail,hits) VALUES('MergeYard',?,?,?)
             ON CONFLICT(repo,code) DO UPDATE SET detail=excluded.detail,hits=excluded.hits",
            rusqlite::params![code, detail, failures],
        )?;
    }
    tx.commit()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::{Instant, timeout};

    fn setup() -> Workers {
        let db = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        Workers::new(db).unwrap()
    }

    #[tokio::test]
    async fn repeated_panics_share_one_bounded_incident() {
        let mut workers = setup();
        let db = workers.health.db.clone();
        let started = Instant::now();
        let (status, Json(body)) = workers.health.response();
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            body,
            json!({"service":"mergeyard","version":env!("CARGO_PKG_VERSION")})
        );
        workers.restartable("slack", |_| async { panic!("private-panic-text") });
        timeout(Duration::from_secs(8), workers.tasks.join_next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(started.elapsed() >= Duration::from_secs(3));
        let problems = db.snapshot(None).unwrap()["problems"].take();
        assert_eq!(problems.as_array().unwrap().len(), 1);
        assert_eq!(problems[0]["repo"], "MergeYard");
        assert_eq!(problems[0]["code"], "worker-slack");
        assert_eq!(problems[0]["hits"], 3);
        assert!(problems[0]["run"].is_null());
        assert!(!problems.to_string().contains("private-panic-text"));
        let (status, Json(body)) = workers.health.response();
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            body,
            json!({"service":"mergeyard","version":env!("CARGO_PKG_VERSION"),"status":"degraded"})
        );
        assert!(
            timeout(Duration::from_millis(10), workers.monitor())
                .await
                .is_err()
        );
        db.0.lock()
            .unwrap()
            .execute(
                "INSERT INTO problems(repo,code,detail) VALUES('org/a','worker-slack','project')",
                [],
            )
            .unwrap();
        let _started = Workers::new(db.clone()).unwrap();
        let remaining = db.snapshot(None).unwrap()["problems"].take();
        assert_eq!(remaining.as_array().unwrap().len(), 1);
        assert_eq!(remaining[0]["repo"], "org/a");
    }

    #[tokio::test]
    async fn a_stable_replacement_clears_only_its_own_problem() {
        let mut workers = setup();
        workers.probation = Duration::from_millis(40);
        let db = workers.health.db.clone();
        let attempts = Arc::new(AtomicUsize::new(0));
        let count = attempts.clone();
        workers.watch(
            "publication".into(),
            move |_| {
                let attempt = count.fetch_add(1, Ordering::Relaxed);
                async move {
                    if attempt > 0 {
                        std::future::pending::<()>().await;
                    }
                }
            },
            &[0],
        );
        workers.once("runner", |_| async {});
        timeout(Duration::from_secs(2), async {
            // The number of event rows is not a recovery signal. Wait for
            // the replacement to be stable and the other incident to remain.
            while attempts.load(Ordering::Acquire) != 2
                || workers.health.failures.load(Ordering::Acquire) != 1
                || db.snapshot(None).unwrap()["problems"][0]["code"] != "worker-runner"
            {
                sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(attempts.load(Ordering::Relaxed), 2);
        assert_eq!(workers.health.failures.load(Ordering::Acquire), 1);
        let problems = db.snapshot(None).unwrap()["problems"].take();
        assert_eq!(problems.as_array().unwrap().len(), 1);
        assert_eq!(problems[0]["code"], "worker-runner");
        assert_eq!(problems[0]["hits"], 1);
        assert_eq!(workers.health.response().0, StatusCode::SERVICE_UNAVAILABLE);
    }
}
