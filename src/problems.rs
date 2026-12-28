//! What needs a person now. The view `open_problems` derives it from the current
//! state. The table `problems` only adds the reasons.
use crate::App;
use axum::{Json, extract::State, http::StatusCode};
use rusqlite::{Connection, Result, params};

/// Automatic work from before the automation of its project changed. Nothing
/// can continue it.
const OUTDATED: &str =
    "SELECT r.id FROM runs r JOIN automatic a ON a.run=r.id JOIN policies p ON p.repo=r.repo
    WHERE r.state IN ('Blocked','Interrupted') AND p.version<>a.version";

pub(crate) fn install(db: &Connection) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    tx.execute_batch(include_str!("problems.sql"))?;
    // Earlier versions left such runs open. An update of MergeYard is no news
    // for a Slack thread, so the message about the end counts as handled.
    tx.execute(
        &format!(
            "INSERT OR IGNORE INTO request_notes(request,run,kind,body,marker,delivery)
             SELECT -number,max(id),'stopped','','mergeyard-'||lower(hex(randomblob(16))),'Dropped' FROM runs
             WHERE number<0 AND -number NOT IN (SELECT request FROM request_sources) AND number IN (SELECT number FROM runs WHERE id IN ({OUTDATED})) GROUP BY number"
        ),
        [],
    )?;
    tx.execute(
        &format!("UPDATE runs SET state='Superseded' WHERE id IN ({OUTDATED})"),
        [],
    )?;
    tx.commit()
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Dismissal {
    repo: String,
    code: String,
    /// The occurrence that the person saw.
    since: Option<i64>,
}
pub async fn dismiss(State(app): State<App>, Json(d): Json<Dismissal>) -> StatusCode {
    let saved = app.db.0.lock().unwrap().execute(
        "INSERT OR REPLACE INTO dismissed_problems(repo,code,since)
         SELECT repo,code,since FROM open_problems WHERE repo=? AND code=? AND since IS ? AND NOT standing",
        params![d.repo, d.code, d.since],
    );
    match saved {
        Ok(0) => StatusCode::CONFLICT,
        Ok(_) => StatusCode::NO_CONTENT,
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Mute {
    repo: String,
    step: String,
    muted: bool,
}
/// Hides what a step reports about people without a Slack account, or shows it
/// again.
pub async fn mute(State(app): State<App>, Json(m): Json<Mute>) -> StatusCode {
    let sql = if m.muted {
        "INSERT OR IGNORE INTO muted_steps(repo,step)
         SELECT p.repo,b.step FROM open_problems p JOIN bindings b ON b.run=p.run
         WHERE p.repo=? AND b.step=? AND p.code GLOB 'unlinked-*' AND NOT p.muted"
    } else {
        "DELETE FROM muted_steps WHERE repo=? AND step=?"
    };
    match (app.db.0.lock().unwrap()).execute(sql, params![m.repo, m.step]) {
        Ok(0) => StatusCode::CONFLICT,
        Ok(_) => StatusCode::NO_CONTENT,
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

#[cfg(test)]
mod tests {
    use crate::store::Store;
    use rusqlite::Connection;

    /// Project `org/a` has automation with version 2. Every run is automatic
    /// unless a test says otherwise.
    fn store(setup: &str) -> Store {
        let store = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        store
            .0
            .lock()
            .unwrap()
            .execute_batch(&format!(
                "INSERT INTO projects(repo) VALUES('org/a');
                 INSERT INTO policies(repo,enabled,version) VALUES('org/a',1,2);
                 {setup}"
            ))
            .unwrap();
        store
    }
    fn run(id: i64, number: i64, state: &str) -> String {
        format!(
            "INSERT INTO runs(id,repo,number,request,state,result,updated) VALUES({id},'org/a',{number},'r{id}','{state}','Stopped',{id}00);
             INSERT INTO automatic(run,base,version,publish) VALUES({id},'base',2,1);"
        )
    }
    fn reason(code: &str, run: i64) -> String {
        format!(
            "INSERT INTO problems(repo,code,detail,run) VALUES('org/a','{code}','Failed',{run});"
        )
    }
    fn open(store: &Store) -> Vec<String> {
        store
            .0
            .lock()
            .unwrap()
            .prepare("SELECT code FROM open_problems WHERE NOT dismissed ORDER BY code")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    }
    fn change(store: &Store, sql: &str) {
        store.0.lock().unwrap().execute_batch(sql).unwrap();
    }

    #[test]
    fn only_work_that_is_still_stopped_is_open() {
        let db = store(
            &[
                run(1, 1, "Blocked") + &reason("runner-1", 1),
                run(2, 2, "Superseded") + &reason("runner-2", 2),
                run(3, 3, "Interrupted"),
                run(4, 4, "Done"),
            ]
            .concat(),
        );
        assert_eq!(open(&db), ["interrupted-3", "runner-1"]);
        change(&db, "UPDATE runs SET state='Superseded'");
        assert!(open(&db).is_empty());
    }

    #[test]
    fn a_new_start_on_the_same_subject_settles_older_work() {
        let db =
            store(&(run(1, 1, "Blocked") + &reason("runner-1", 1) + &run(2, 2, "Interrupted")));
        // The next step of a chain and a trial by hand are no new start.
        change(
            &db,
            &(run(3, 1, "Queued")
                + "INSERT INTO workflows(repo,version,body) VALUES('org/a',1,'{}');
                   INSERT INTO bindings(run,workflow,parent,step) VALUES(3,1,1,'next');
                   INSERT INTO runs(id,repo,number,request,state) VALUES(4,'org/a',2,'trial','Queued');"),
        );
        assert_eq!(open(&db), ["interrupted-2", "runner-1"]);
        change(&db, &(run(5, 1, "Queued") + &run(6, 2, "Queued")));
        assert!(open(&db).is_empty());
    }

    #[test]
    fn a_message_that_may_be_lost_stays_open_after_a_new_start() {
        let db = store(&(run(1, 1, "Uncertain") + &reason("notice-1", 1) + &run(2, 1, "Queued")));
        assert_eq!(open(&db), ["notice-1"]);
    }

    #[test]
    fn a_dismissed_problem_returns_when_it_happens_again() {
        let db =
            store(&(run(1, 1, "Blocked") + &reason("runner-1", 1) + &run(2, 2, "Interrupted")));
        let dismiss =
            "INSERT OR REPLACE INTO dismissed_problems SELECT repo,code,since FROM open_problems";
        change(&db, dismiss);
        assert!(open(&db).is_empty());
        change(&db, "UPDATE runs SET state='Preparing' WHERE id=2");
        change(
            &db,
            "UPDATE runs SET state='Interrupted',updated=900 WHERE id=2;
             UPDATE problems SET hits=hits+1",
        );
        assert_eq!(open(&db), ["interrupted-2", "runner-1"]);
    }

    #[test]
    fn a_request_whose_runs_ended_can_be_started_again_while_automation_is_on() {
        let db = store(
            &("INSERT INTO requests(id,repo,team,channel,thread,author,state,revision) VALUES(7,'org/a','T','C','50.1','U','Defined',1);
               INSERT INTO request_work(request,answer,state) VALUES(7,1,'Started');"
                .to_owned()
                + &run(1, -7, "Done")
                + &run(2, -7, "Interrupted")),
        );
        assert_eq!(open(&db), ["interrupted-2"]);
        change(&db, "UPDATE runs SET state='Superseded' WHERE id=2");
        assert_eq!(open(&db), ["slack-request-7"]);
        change(&db, "UPDATE policies SET enabled=0");
        assert!(open(&db).is_empty());
        change(
            &db,
            "UPDATE policies SET enabled=1; UPDATE runs SET state='Cancelled' WHERE id=2",
        );
        assert!(open(&db).is_empty());
    }

    #[test]
    fn an_update_ends_work_that_an_earlier_automation_left_behind() {
        let db = store(
            &(run(1, -7, "Interrupted")
                + &run(2, 2, "Blocked")
                + "INSERT INTO requests(id,repo,team,channel,thread,state) VALUES(7,'org/a','T','C','50.1','Defined');
                   UPDATE policies SET version=3;"),
        );
        let conn = db.0.lock().unwrap();
        super::install(&conn).unwrap();
        super::install(&conn).unwrap();
        let ended: i64 = conn
            .query_row(
                "SELECT count(*) FROM runs WHERE state='Superseded'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let note: String = conn
            .query_row("SELECT run||kind||delivery FROM request_notes", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!((ended, note.as_str()), (2, "1stoppedDropped"));
    }
}
