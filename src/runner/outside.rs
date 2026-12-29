//! Work of Assistant outside of where a project's jobs run, for a job that
//! stopped or because none can start. A person
//! approves each time, for one plan. The project has to allow it before, and
//! the computer says in which of its ways that is possible.
use super::{
    Record,
    agent::cut,
    desk::{self, Question},
};
use crate::{
    Access, App,
    changes::{self, Problem, verify_admin},
    computers::ways,
    store::Store,
    workflow::outputs::{Ask, Repair},
};
use axum::{
    Extension, Json,
    extract::{Path, State},
    http::StatusCode,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
};
use tokio::task::AbortHandle;

/// A row stays as the record of who approved what, and what came of it.
pub(super) const TABLES: &str = "CREATE TABLE IF NOT EXISTS outside_refused(repo TEXT PRIMARY KEY REFERENCES projects);
    CREATE TABLE IF NOT EXISTS outside_work(id INTEGER PRIMARY KEY,repo TEXT NOT NULL REFERENCES projects,run INTEGER REFERENCES runs,ask INTEGER,computer TEXT NOT NULL,approved TEXT NOT NULL,plan TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'running',report TEXT,at INTEGER NOT NULL DEFAULT(unixepoch()));
    CREATE INDEX IF NOT EXISTS outside_work_run ON outside_work(run);
    UPDATE outside_work SET state='stopped',report='MergeYard was restarted.' WHERE state='running';";
const SECONDS: u64 = 3600;

/// What works now, by its row.
static WORK: LazyLock<Mutex<HashMap<i64, AbortHandle>>> = LazyLock::new(Default::default);

/// Whether Assistant works on this computer now. Jobs wait until it is done,
/// because it may restart what they need.
pub(crate) fn busy(db: &Connection, computer: &str) -> rusqlite::Result<bool> {
    db.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM outside_work WHERE computer=? AND state='running')",
    )?
    .query_row([computer], |r| r.get(0))
}
/// The way for it, if this project allows it and its jobs run in another one.
/// With `of` it is about that way instead.
pub(crate) fn way(
    db: &Connection,
    repo: &str,
    of: Option<&str>,
) -> rusqlite::Result<Option<ways::Way>> {
    let refused = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM outside_refused WHERE repo=?)",
        [repo],
        |r| r.get::<_, bool>(0),
    )?;
    if refused {
        Ok(None)
    } else {
        ways::outside(db, repo, of)
    }
}

/// Whether it could start now. Without an agent there, nobody is asked.
pub(super) fn possible(store: &Store, repo: &str) -> rusqlite::Result<bool> {
    let way = way(&store.0.lock().unwrap(), repo, None)?;
    Ok(way.is_some_and(|way| store.outside_desk(repo, way.id).is_ok()))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Allow {
    repo: String,
    allow: bool,
}
pub async fn allow(
    State(app): State<App>,
    Json(input): Json<Allow>,
) -> changes::Result<StatusCode> {
    let db = app.db.0.lock().unwrap();
    let sql = if input.allow {
        "DELETE FROM outside_refused WHERE repo=?"
    } else {
        "INSERT OR IGNORE INTO outside_refused SELECT repo FROM projects WHERE repo=?"
    };
    db.execute(sql, [&input.repo])?;
    Ok(StatusCode::NO_CONTENT)
}

/// What a person approved.
pub(super) struct Approved<'a> {
    /// The stopped job and its question. Without one no job can start.
    pub job: Option<(i64, i64)>,
    pub repo: &'a str,
    pub plan: &'a str,
    pub device: &'a str,
    /// Assistant proposed it in the conversation. Nothing has to be broken.
    /// This is what the approval depends on, and it names the computer.
    pub proposed: Option<&'a [String]>,
}
/// Whether nothing else goes on at this computer now.
fn unused(db: &Connection, computer: &str) -> changes::Result<()> {
    let taken = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM leases WHERE computer=?)",
        [computer],
        |r| r.get::<_, bool>(0),
    )?;
    if taken || busy(db, computer)? {
        return Err(Problem::conflict(
            "Other work goes on at this computer. Approve this once it has ended.",
        ));
    }
    if desk::talking(computer) {
        return Err(Problem::conflict(
            "Assistant answers somebody on this computer now. Approve this once it has ended.",
        ));
    }
    Ok(())
}
/// Starts what somebody approved in the conversation.
pub(crate) fn begin(
    store: &Store,
    repo: &str,
    plan: &str,
    device: &str,
    reviewed: &[String],
) -> changes::Result<()> {
    let approved = Approved {
        job: None,
        repo,
        plan: plan.trim(),
        device,
        proposed: Some(reviewed),
    };
    start(store, approved)
}
/// Starts the work. It holds the only place on this computer until it ends.
pub(super) fn start(store: &Store, approved: Approved<'_>) -> changes::Result<()> {
    let Approved {
        job,
        repo,
        plan,
        device,
        proposed,
    } = approved;
    let (run, ask) = job.unzip();
    let (cure, found) = {
        let db = store.0.lock().unwrap();
        let cure = match job {
            Some(_) => None,
            None if proposed.is_some() => None,
            None => ways::remedy(&db, repo)?,
        };
        let of = cure.as_ref().and_then(|cure| cure.tested.as_deref());
        let found = way(&db, repo, of)?;
        (cure, found)
    };
    let place = found.ok_or_else(|| {
        Problem::conflict(
            "This project does not allow work outside any more, or its computer cannot do it now.",
        )
    })?;
    let desk = store
        .outside_desk(repo, place.id)
        .map_err(Problem::conflict)?;
    let tested = cure.as_ref().is_some_and(|cure| cure.tested.is_some());
    // Before the database, like every test. None starts until the row is there.
    let quiet = ways::quiet();
    let mut work = WORK.lock().unwrap();
    let (about, row) = {
        let mut db = store.0.lock().unwrap();
        let tx = db.transaction()?;
        verify_admin(&tx, device)?;
        let (computer, problem, report) = if let Some(run) = run {
            tx.query_row(
                "SELECT computer,problem,report FROM repairs WHERE run=?",
                [run],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                },
            )?
        } else if let Some(reviewed) = proposed {
            if !reviewed.iter().any(|id| id == desk.computer()) {
                return Err(Problem::conflict(
                    "The project moved to another computer. Ask Assistant for a new plan.",
                ));
            }
            (desk.computer().to_owned(), String::new(), String::new())
        } else {
            // The person approved what the page showed. It can be old by now.
            let cure = cure
                .as_ref()
                .filter(|cure| cure.plan == plan)
                .ok_or_else(|| {
                    Problem::conflict("This is not needed any more. Look at the project's Runtime.")
                })?;
            (
                desk.computer().to_owned(),
                cure.problem.clone(),
                String::new(),
            )
        };
        // The person approved it for this computer and with this permission.
        if way(
            &tx,
            repo,
            cure.as_ref().and_then(|cure| cure.tested.as_deref()),
        )?
        .is_none()
        {
            return Err(Problem::conflict(
                "This project does not allow work outside any more, or its computer cannot do it now.",
            ));
        }
        let now = ways::computer(&tx, repo)?;
        if computer != desk.computer() || now.as_ref() != Some(&computer) {
            return Err(Problem::conflict(
                "The project moved to another computer. Start the step again.",
            ));
        }
        if quiet.tests(&computer) {
            return Err(Problem::conflict(
                "Settings are being tested on this computer. Approve this once the test has ended.",
            ));
        }
        unused(&tx, &computer)?;
        let who = tx
            .query_row("SELECT name FROM devices WHERE device=?", [device], |r| {
                r.get::<_, String>(0)
            })
            .optional()?
            .unwrap_or_default();
        tx.execute(
            "INSERT INTO outside_work(repo,run,ask,computer,approved,plan) VALUES(?,?,?,?,?,?)",
            params![repo, run, ask, computer, who, plan],
        )?;
        let row = tx.last_insert_rowid();
        // The last test says nothing about what comes now, unless this is about
        // that test.
        if run.is_none() && !tested {
            tx.execute("UPDATE project_ways SET tried=NULL WHERE repo=?", [repo])?;
        }
        tx.execute("INSERT INTO events(run) VALUES(?)", [run])?;
        tx.commit()?;
        (
            json!({"plan":plan,"problem":cut(&problem, 4000),"report":report}),
            row,
        )
    };
    drop(quiet);
    if run.is_none() {
        let _ = store.clear_activity(Record::Way(repo));
    }
    let end = End {
        job,
        repo: repo.to_owned(),
        row,
    };
    let _ = store.log_start(end.of(), "repair", plan);
    let store = store.clone();
    let task = tokio::spawn(async move {
        let said = desk
            .ask(Question {
                repo: "",
                code: false,
                system: include_str!("outside.txt"),
                prompt: format!("Do the approved work as your instructions say.\n{about}"),
                seconds: SECONDS,
                tools: String::new(),
                record: (&store, end.of()),
            })
            .await;
        let outcome = said.and_then(|text| {
            Repair::parse(&text, &crate::connections::secrets())
                .map(|mut repair| {
                    repair.report = cut(&repair.report, 4000);
                    repair
                })
                .ok_or_else(|| "It gave no result that the application can read.".into())
        });
        // The computer knows best what works now.
        crate::computers::look(&store, desk.computer()).await;
        // Somebody who stopped it has recorded that already.
        if WORK.lock().unwrap().remove(&row).is_none() {
            return;
        }
        let (state, report) = match &outcome {
            Ok(repair) if repair.solved => ("solved", &repair.report),
            Ok(repair) => ("failed", &repair.report),
            Err(reason) => ("failed", reason),
        };
        let ended = end
            .record(&store, state, report)
            .and_then(|()| match (job, outcome) {
                (Some((run, ask)), Ok(repair)) if repair.solved => {
                    store.solved_outside(run, ask, &repair.report)
                }
                (Some((run, ask)), Ok(repair)) => store.unsolved_outside(run, ask, repair),
                _ => Ok(()),
            });
        if ended.is_err() {
            eprintln!("Cannot record how the work outside for {} ended.", end.repo);
        } else if tested && state == "solved" {
            ways::again(&store, &end.repo);
        }
    });
    work.insert(row, task.abort_handle());
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Remedy {
    repo: String,
    /// What the person saw and approved.
    plan: String,
}
/// Somebody approves what the computer says would solve its problem.
pub async fn remedy(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Json(input): Json<Remedy>,
) -> changes::Result<StatusCode> {
    let approved = Approved {
        job: None,
        repo: &input.repo,
        plan: &input.plan,
        device: &actor.device,
        proposed: None,
    };
    start(&app.db, approved)?;
    Ok(StatusCode::NO_CONTENT)
}

struct End {
    job: Option<(i64, i64)>,
    repo: String,
    row: i64,
}
impl End {
    /// Where its steps show.
    fn of(&self) -> Record<'_> {
        match self.job {
            Some((run, _)) => Record::Run(run),
            None => Record::Way(&self.repo),
        }
    }
    fn record(&self, store: &Store, state: &str, report: &str) -> changes::Result<()> {
        let of = self.of();
        let solved = state == "solved";
        let entry = {
            let db = store.0.lock().unwrap();
            let last = "SELECT max(id) FROM";
            match self.job {
                Some((run, _)) => db.query_row(
                    &format!("{last} agent_activity WHERE run=? AND kind='repair'"),
                    [run],
                    |r| r.get(0),
                ),
                None => db.query_row(
                    &format!("{last} project_way_steps WHERE repo=? AND kind='repair'"),
                    [&self.repo],
                    |r| r.get(0),
                ),
            }?
        };
        if let Some(entry) = entry {
            let _ = store.log_end(of, entry, "", solved);
        }
        if let Ok(last) = store.log_start(of, "repaired", report) {
            let _ = store.log_end(of, last, "", solved);
        }
        let db = store.0.lock().unwrap();
        db.execute(
            "UPDATE outside_work SET state=?,report=? WHERE id=?",
            params![state, report, self.row],
        )?;
        db.execute(
            "INSERT INTO events(run) VALUES(?)",
            [self.job.map(|(run, _)| run)],
        )?;
        Ok(())
    }
}
impl Store {
    fn solved_outside(&self, run: i64, ask: i64, report: &str) -> changes::Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let said = format!("Approved the work outside. Its report: {report}");
        Self::go_on(&tx, run, ask, &said)?;
        tx.commit()?;
        Ok(())
    }
    /// The new question takes the place of the approved one.
    fn unsolved_outside(&self, run: i64, ask: i64, repair: Repair) -> changes::Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let said = format!(
            "Approved the work outside. It did not solve it: {}",
            repair.report
        );
        tx.execute(
            "UPDATE repair_asks SET answer=? WHERE id=?",
            params![said, ask],
        )?;
        tx.execute(
            "INSERT INTO repair_asks(run,body) VALUES(?,?)",
            params![run, json!(Ask::default()).to_string()],
        )?;
        tx.execute(
            "UPDATE repairs SET report=? WHERE run=?",
            params![repair.report, run],
        )?;
        tx.commit()?;
        Ok(())
    }
}

/// Somebody ends the work. What it did so far stays.
fn end(store: &Store, device: &str, run: Option<i64>, repo: Option<&str>) -> changes::Result<()> {
    let found = {
        let db = store.0.lock().unwrap();
        verify_admin(&db, device)?;
        db.query_row(
            "SELECT id,repo,run,ask FROM outside_work
             WHERE state='running' AND run IS ?1 AND (?2 IS NULL OR repo=?2)",
            params![run, repo],
            |r| {
                Ok(End {
                    row: r.get(0)?,
                    repo: r.get(1)?,
                    job: r.get::<_, Option<i64>>(2)?.zip(r.get(3)?),
                })
            },
        )
        .optional()?
    };
    let work = found.and_then(|end| Some((WORK.lock().unwrap().remove(&end.row)?, end)));
    let Some((work, end)) = work else {
        return Err(Problem::conflict("This work has ended."));
    };
    // The computer ends the programs of the conversation with it.
    work.abort();
    let report = "Somebody stopped it. What it did until then was not undone.";
    end.record(store, "stopped", report)
}
pub async fn stop(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Path(run): Path<i64>,
) -> changes::Result<StatusCode> {
    end(&app.db, &actor.device, Some(run), None)?;
    Ok(StatusCode::NO_CONTENT)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Stop {
    repo: String,
}
pub async fn stop_remedy(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Json(input): Json<Stop>,
) -> changes::Result<StatusCode> {
    end(&app.db, &actor.device, None, Some(&input.repo))?;
    Ok(StatusCode::NO_CONTENT)
}
