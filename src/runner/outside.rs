//! Work of Assistant for a stopped job outside of where the job runs. A person
//! approves each time, for one plan. The project has to allow it before, and
//! the computer says in which of its ways that is possible.
use super::{Record, agent::cut, desk::Question};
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
pub(super) const TABLES: &str = "CREATE TABLE IF NOT EXISTS outside_projects(repo TEXT PRIMARY KEY REFERENCES projects);
    CREATE TABLE IF NOT EXISTS outside_repairs(id INTEGER PRIMARY KEY,run INTEGER NOT NULL REFERENCES runs,ask INTEGER NOT NULL,computer TEXT NOT NULL,approved TEXT NOT NULL,plan TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'running',report TEXT,at INTEGER NOT NULL DEFAULT(unixepoch()));
    CREATE INDEX IF NOT EXISTS outside_repairs_run ON outside_repairs(run);
    UPDATE outside_repairs SET state='stopped',report='MergeYard was restarted.' WHERE state='running';";
const SECONDS: u64 = 3600;

/// What works now, by its run.
static WORK: LazyLock<Mutex<HashMap<i64, AbortHandle>>> = LazyLock::new(Default::default);

/// Whether Assistant works on this computer now. Jobs wait until it is done,
/// because it may restart what they need.
pub(super) fn busy(db: &Connection, computer: &str) -> rusqlite::Result<bool> {
    db.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM outside_repairs WHERE computer=? AND state='running')",
    )?
    .query_row([computer], |r| r.get(0))
}
/// The way for it, if this project allows it and its jobs run in another one.
pub(super) fn way(db: &Connection, repo: &str) -> rusqlite::Result<Option<ways::Way>> {
    let allowed = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM outside_projects WHERE repo=?)",
        [repo],
        |r| r.get::<_, bool>(0),
    )?;
    if allowed {
        ways::outside(db, repo)
    } else {
        Ok(None)
    }
}

/// Whether it could start now. Without an agent there, nobody is asked.
pub(super) fn possible(store: &Store, repo: &str) -> rusqlite::Result<bool> {
    let way = way(&store.0.lock().unwrap(), repo)?;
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
        "INSERT OR IGNORE INTO outside_projects SELECT repo FROM projects WHERE repo=?"
    } else {
        "DELETE FROM outside_projects WHERE repo=?"
    };
    db.execute(sql, [&input.repo])?;
    Ok(StatusCode::NO_CONTENT)
}

/// What a person approved.
pub(super) struct Approved<'a> {
    pub run: i64,
    pub ask: i64,
    pub repo: &'a str,
    pub plan: &'a str,
    pub device: &'a str,
}
/// Starts the work. It holds the only place on this computer until it ends.
pub(super) fn start(store: &Store, approved: Approved<'_>) -> changes::Result<()> {
    let Approved {
        run,
        ask,
        repo,
        plan,
        device,
    } = approved;
    let way = way(&store.0.lock().unwrap(), repo)?.ok_or_else(|| {
        Problem::conflict(
            "This project does not allow work outside any more, or its computer cannot do it now.",
        )
    })?;
    let desk = store
        .outside_desk(repo, way.id)
        .map_err(Problem::conflict)?;
    let mut work = WORK.lock().unwrap();
    let (about, row) = {
        let mut db = store.0.lock().unwrap();
        let tx = db.transaction()?;
        verify_admin(&tx, device)?;
        let (computer, problem, report) = tx.query_row(
            "SELECT computer,problem,report FROM repairs WHERE run=?",
            [run],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )?;
        if computer != desk.computer() {
            return Err(Problem::conflict(
                "The project moved to another computer. Start the step again.",
            ));
        }
        let taken = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM leases WHERE computer=?)",
            [&computer],
            |r| r.get::<_, bool>(0),
        )?;
        if taken || busy(&tx, &computer)? {
            return Err(Problem::conflict(
                "Other work goes on at this computer. Approve this once it has ended.",
            ));
        }
        let who = tx
            .query_row("SELECT name FROM devices WHERE device=?", [device], |r| {
                r.get::<_, String>(0)
            })
            .optional()?
            .unwrap_or_default();
        tx.execute(
            "INSERT INTO outside_repairs(run,ask,computer,approved,plan) VALUES(?,?,?,?,?)",
            params![run, ask, computer, who, plan],
        )?;
        let row = tx.last_insert_rowid();
        tx.execute("INSERT INTO events(run) VALUES(?)", [run])?;
        tx.commit()?;
        (
            json!({"plan":plan,"problem":cut(&problem, 4000),"report":report}),
            row,
        )
    };
    let entry = store.log_start(Record::Run(run), "repair", plan).ok();
    let (store, device) = (store.clone(), device.to_owned());
    let task = tokio::spawn(async move {
        let said = desk
            .ask(Question {
                repo: "",
                code: false,
                system: include_str!("outside.txt"),
                prompt: format!("Do the approved work as your instructions say.\n{about}"),
                seconds: SECONDS,
                tools: String::new(),
                record: (&store, Record::Run(run)),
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
        // Somebody who stopped it has recorded that already.
        if WORK.lock().unwrap().remove(&run).is_none() {
            return;
        }
        let end = End { run, row, entry };
        let ended = match outcome {
            Ok(repair) if repair.solved => end
                .record(&store, "solved", &repair.report)
                .and_then(|()| store.solved_outside(run, ask, &repair.report, &device)),
            Ok(repair) => end
                .record(&store, "failed", &repair.report)
                .and_then(|()| store.unsolved_outside(run, ask, repair)),
            Err(reason) => end.record(&store, "failed", &reason),
        };
        if ended.is_err() {
            eprintln!("Cannot record how the work for run {run} ended.");
        }
    });
    work.insert(run, task.abort_handle());
    Ok(())
}

struct End {
    run: i64,
    row: i64,
    /// Where the activity of the run begins to show it.
    entry: Option<i64>,
}
impl End {
    fn record(&self, store: &Store, state: &str, report: &str) -> changes::Result<()> {
        let of = Record::Run(self.run);
        let solved = state == "solved";
        if let Some(entry) = self.entry {
            let _ = store.log_end(of, entry, "", solved);
        }
        if let Ok(last) = store.log_start(of, "repaired", report) {
            let _ = store.log_end(of, last, "", solved);
        }
        let db = store.0.lock().unwrap();
        db.execute(
            "UPDATE outside_repairs SET state=?,report=? WHERE id=?",
            params![state, report, self.row],
        )?;
        db.execute("INSERT INTO events(run) VALUES(?)", [self.run])?;
        Ok(())
    }
}
impl Store {
    fn solved_outside(
        &self,
        run: i64,
        ask: i64,
        report: &str,
        device: &str,
    ) -> changes::Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let said = format!("Approved the work outside. Its report: {report}");
        Self::go_on(&tx, run, ask, &said, device)?;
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
pub async fn stop(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Path(run): Path<i64>,
) -> changes::Result<StatusCode> {
    verify_admin(&app.db.0.lock().unwrap(), &actor.device)?;
    let Some(work) = WORK.lock().unwrap().remove(&run) else {
        return Err(Problem::conflict("This work has ended."));
    };
    // The computer ends the programs of the conversation with it.
    work.abort();
    let (row, entry) = {
        let db = app.db.0.lock().unwrap();
        (
            db.query_row(
                "SELECT id FROM outside_repairs WHERE run=? AND state='running'",
                [run],
                |r| r.get(0),
            )?,
            db.query_row(
                "SELECT max(id) FROM agent_activity WHERE run=? AND kind='repair'",
                [run],
                |r| r.get(0),
            )?,
        )
    };
    let report = "Somebody stopped it. What it did until then was not undone.";
    End { run, row, entry }.record(&app.db, "stopped", report)?;
    Ok(StatusCode::NO_CONTENT)
}
