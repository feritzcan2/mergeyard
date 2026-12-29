//! Deletes a project with everything that MergeYard keeps about it. What is on
//! GitHub and in Slack stays there.
use crate::{
    Access, App,
    changes::{Problem, Result, verify_admin},
    github::accounts,
    slack::people,
};
use axum::{Extension, Json, extract::State, http::StatusCode};
use rusqlite::Transaction;
use serde::Deserialize;

/// Tables say by the name of a column whose rows they hold, so a new table
/// needs no change here. The project itself comes last, because the others are
/// found through its runs and requests.
const OWNERS: [(&str, &str); 4] = [
    ("run", "SELECT id FROM runs WHERE repo=?1"),
    ("fork", "SELECT id FROM runs WHERE repo=?1"),
    ("request", "SELECT id FROM requests WHERE repo=?1"),
    ("repo", "SELECT ?1"),
];
/// These only mention a run. People stay linked for the other projects, and a
/// job keeps its place on the computer until it has ended there.
const MENTIONS: [&str; 3] = ["contacts", "events", "leases"];

/// Returns whether the project was there.
fn delete_in(tx: &Transaction<'_>, repo: &str) -> rusqlite::Result<bool> {
    let known = "SELECT EXISTS(SELECT 1 FROM projects WHERE repo=?)";
    if !tx.query_row(known, [repo], |r| r.get::<_, bool>(0))? {
        return Ok(false);
    }
    // The rows refer to each other. The commit checks that nothing is left.
    tx.execute_batch("PRAGMA defer_foreign_keys=ON")?;
    // What a linked channel may do is kept under the channel alone.
    for table in ["responders", "slack_code"] {
        let sql = format!(
            "DELETE FROM {table} WHERE (team,channel) IN
             (SELECT team,channel FROM slack_links WHERE repo=?)"
        );
        tx.execute(&sql, [repo])?;
    }
    for (column, owner) in OWNERS {
        let tables = tx
            .prepare(
                "SELECT t.name FROM sqlite_master t JOIN pragma_table_info(t.name) c
                 WHERE t.type='table' AND c.name=?",
            )?
            .query_map([column], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for table in tables {
            // The request of a run is the key that started it.
            if MENTIONS.contains(&table.as_str()) || (table == "runs" && column == "request") {
                continue;
            }
            let sql = format!("DELETE FROM \"{table}\" WHERE \"{column}\" IN ({owner})");
            tx.execute(&sql, [repo])?;
        }
    }
    people::without_runs(tx)?;
    tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
    Ok(true)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Delete {
    repo: String,
}
/// Work that goes on notices by itself that its run is gone, like after a
/// cancellation, and what it still reports is dropped.
pub async fn delete(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Json(input): Json<Delete>,
) -> Result<StatusCode> {
    let repo = &input.repo;
    app.conversations.end(repo, || {
        let mut db = app.db.0.lock().unwrap();
        let tx = db.transaction()?;
        verify_admin(&tx, &actor.device)?;
        // Its row keeps jobs away from the computer until it has ended.
        let working = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM outside_work WHERE repo=? AND state='running')",
            [repo],
            |r| r.get::<_, bool>(0),
        )?;
        if working {
            return Err(Problem::conflict(
                "Assistant works on the computer for this project now. Stop it first, or wait until it has ended.",
            ));
        }
        let github = !super::source::known(&tx, repo)?;
        if !delete_in(&tx, repo)? {
            return Err(Problem::conflict("This project was already deleted."));
        }
        // Last, because a file does not come back with the transaction.
        if github {
            accounts::release(&tx, &actor.device, repo)?;
        }
        tx.commit()?;
        crate::computers::ways::forget(repo);
        super::source::forget(repo);
        Ok(())
    })?;
    let mut previews = app.previews.lock().unwrap();
    previews.retain(|(_, scope), _| scope.as_ref() != Some(repo));
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;
    use rusqlite::Connection;

    fn list(db: &Connection, sql: &str) -> Vec<(String, String)> {
        db.prepare(sql)
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    }
    fn delete(db: &mut Connection, repo: &str) -> bool {
        let tx = db.transaction().unwrap();
        let found = delete_in(&tx, repo).unwrap();
        tx.commit().unwrap();
        found
    }
    /// Two projects with one row each in every table that belongs to projects.
    fn full() -> Store {
        let store = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        let db = store.0.lock().unwrap();
        db.execute_batch(
            "PRAGMA foreign_keys=OFF; PRAGMA ignore_check_constraints=ON;
             CREATE TABLE code_policy(repo TEXT PRIMARY KEY REFERENCES projects);
             INSERT INTO projects VALUES('org/a'),('org/b');
             INSERT INTO runs(id,repo,number,request,state) VALUES(1,'org/a',1,'first','Reviewing'),(2,'org/b',1,'second','Reviewing');
             INSERT INTO requests(id,repo,source,team,channel,thread) VALUES(1,'org/a','slack','1','1','1'),(2,'org/b','slack','2','2','2');
             INSERT INTO responders VALUES('1','1',0),('2','2',0);
             INSERT INTO slack_code VALUES('1','1'),('2','2');
             INSERT INTO assistant_messages(thread,message,reply,diagnostics) VALUES('1','','',0),('2','','',0);",
        )
        .unwrap();
        // A problem that is written again is no longer dismissed.
        let tables = list(
            &db,
            "SELECT t.name,group_concat(c.name) FROM sqlite_master t JOIN pragma_table_info(t.name) c
             WHERE t.type='table' AND t.name NOT IN ('projects','runs','requests','events')
               AND (c.pk OR c.\"notnull\" OR c.name IN ('run','fork','request','repo','team','channel'))
             GROUP BY t.name HAVING max(c.name IN ('run','fork','request','repo')) ORDER BY t.name DESC",
        );
        assert!(tables.len() > 50);
        for (table, columns) in tables {
            for (id, repo) in [(1, "org/a"), (2, "org/b")] {
                let (id, repo) = (id.to_string(), format!("'{repo}'"));
                let values = columns.split(',').map(|c| match c {
                    "repo" => repo.as_str(),
                    _ => id.as_str(),
                });
                let values = values.collect::<Vec<_>>().join(",");
                let sql = format!("INSERT INTO {table}({columns}) VALUES({values})");
                db.execute(&sql, [])
                    .unwrap_or_else(|e| panic!("{sql}: {e}"));
            }
        }
        db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA ignore_check_constraints=OFF;")
            .unwrap();
        drop(db);
        store
    }

    #[test]
    fn nothing_of_a_deleted_project_is_left_and_another_one_keeps_everything() {
        let store = full();
        let mut db = store.0.lock().unwrap();
        // What refers to a project has to be found through one of the columns.
        let hidden = list(
            &db,
            "SELECT DISTINCT t.name,f.\"table\" FROM sqlite_master t JOIN pragma_foreign_key_list(t.name) f
             WHERE f.\"table\" IN ('projects','runs','requests') AND NOT EXISTS(
                SELECT 1 FROM pragma_table_info(t.name) WHERE name IN ('run','fork','request','repo'))",
        );
        assert_eq!(hidden, []);
        let tables = list(
            &db,
            "SELECT t.name,min(c.name) FROM sqlite_master t JOIN pragma_table_info(t.name) c
             WHERE t.type='table' AND c.name IN ('run','fork','request','repo') AND t.name<>'events' GROUP BY t.name",
        );
        let count = |db: &Connection, sql: String| db.query_row(&sql, [], |r| r.get::<_, i64>(0));
        assert!(delete(&mut db, "org/a"));
        for (table, column) in &tables {
            let of = if column == "repo" { "'org/a'" } else { "1" };
            let left = count(
                &db,
                format!("SELECT count(*) FROM {table} WHERE {column}={of}"),
            );
            // The job still has to end on its computer.
            assert_eq!(left.unwrap(), i64::from(table == "leases"), "{table}");
            let kept = count(&db, format!("SELECT count(*) FROM {table}"));
            let both = matches!(table.as_str(), "leases" | "contacts");
            assert_eq!(kept.unwrap(), 1 + i64::from(both), "{table}");
        }
        for table in ["responders", "slack_code", "assistant_messages"] {
            let kept = count(&db, format!("SELECT count(*) FROM {table}"));
            assert_eq!(kept.unwrap(), 1, "{table}");
        }
        assert!(!delete(&mut db, "org/a"));
        assert!(!delete(&mut db, "ORG/B"));
    }

    #[test]
    fn a_new_project_never_gets_the_ids_of_a_deleted_one() {
        let store = full();
        let mut db = store.0.lock().unwrap();
        assert!(delete(&mut db, "org/b"));
        db.execute_batch(
            "INSERT INTO runs(repo,number,request,state) VALUES('org/a',1,'third','Queued');
             INSERT INTO requests(repo,source,team,channel,thread) VALUES('org/a','slack','1','1','3');",
        )
        .unwrap();
        let newest: (i64, i64) = db
            .query_row(
                "SELECT (SELECT max(id) FROM runs),(SELECT max(id) FROM requests)",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(newest, (3, 3));
    }
}
