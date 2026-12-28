//! Keep the existing event cursor authoritative for HTTP and SSE alike.
//! Mutations often span several tables. Mark their projections in the same
//! transaction, including mutations by workers without a dashboard request.
use rusqlite::{Connection, OptionalExtension, Result};
use std::collections::{HashMap, HashSet};

pub(crate) fn install(db: &Connection) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    if !tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('events') WHERE name='topic')",
        [],
        |r| r.get::<_, bool>(0),
    )? {
        tx.execute_batch(
            "ALTER TABLE events ADD COLUMN topic TEXT;
             INSERT INTO events(topic) SELECT 'reset' WHERE EXISTS (SELECT 1 FROM events);",
        )?;
    }
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS recent_by_repo ON runs(repo,id);
         CREATE INDEX IF NOT EXISTS problem_run ON problems(run);
         CREATE INDEX IF NOT EXISTS device_expiry ON devices(expires) WHERE revoked IS NULL;
         CREATE TRIGGER IF NOT EXISTS removed_run AFTER DELETE ON runs BEGIN
             INSERT INTO events(run,topic) VALUES(OLD.id,'prune'); END;",
    )?;
    if !tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('runs') WHERE name='schedule')",
        [],
        |r| r.get::<_, bool>(0),
    )? {
        // Classification is not a change to the result of each old run. Keep
        // the existing update trigger intact and invalidate cursors just once.
        let changed: Option<String> = tx
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='changed'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        tx.execute_batch(
            "ALTER TABLE runs ADD COLUMN schedule TEXT; DROP TRIGGER IF EXISTS changed;",
        )?;
        let classified = tx.execute(
            "UPDATE runs SET schedule=(SELECT trigger_id FROM request_sources
            WHERE request=-runs.number AND repo=runs.repo AND kind='schedule')
            WHERE number<0 AND EXISTS(SELECT 1 FROM request_sources
                WHERE request=-runs.number AND repo=runs.repo AND kind='schedule')",
            [],
        )?;
        if let Some(sql) = changed {
            tx.execute_batch(&sql)?;
        }
        if classified > 0 {
            tx.execute("INSERT INTO events(topic) VALUES('reset')", [])?;
        }
    }
    tx.execute_batch("CREATE INDEX IF NOT EXISTS slack_request_history ON requests(id) WHERE team IS NOT NULL;
        CREATE INDEX IF NOT EXISTS ordinary_runs ON runs(id) WHERE schedule IS NULL;
        CREATE INDEX IF NOT EXISTS ordinary_repo_runs ON runs(repo,id) WHERE schedule IS NULL;
        CREATE INDEX IF NOT EXISTS scheduled_runs ON runs(repo,schedule) WHERE schedule IS NOT NULL;
        CREATE TRIGGER IF NOT EXISTS classify_run AFTER INSERT ON runs
            WHEN NEW.number<0 AND EXISTS(SELECT 1 FROM request_sources WHERE request=-NEW.number AND repo=NEW.repo AND kind='schedule') BEGIN
            UPDATE runs SET schedule=(SELECT trigger_id FROM request_sources WHERE request=-NEW.number AND repo=NEW.repo AND kind='schedule')
            WHERE id=NEW.id; END;
        CREATE TRIGGER IF NOT EXISTS ordinary_removed AFTER DELETE ON runs WHEN OLD.schedule IS NULL BEGIN
            INSERT INTO events(run,topic) VALUES(OLD.id,'ordinary-prune:'||OLD.repo); END;
        CREATE TRIGGER IF NOT EXISTS inserted_run AFTER INSERT ON runs BEGIN
            INSERT INTO events(run,topic) VALUES(NEW.id,'inserted-run'); END;
        CREATE TRIGGER IF NOT EXISTS workflow_window AFTER INSERT ON workflows
            WHEN NEW.version=(SELECT max(version) FROM workflows WHERE repo=NEW.repo) BEGIN
            INSERT INTO events(topic) VALUES(json_object('workflow',NEW.repo,'before',
                coalesce((SELECT max(version) FROM workflows WHERE repo=NEW.repo AND version<NEW.version),0))); END;")?;
    // Only fixed table/field names enter this DDL. Runs already have insert
    // and update triggers. Their related rows may also change independently.
    for (topic, tables, key) in [
        (
            "projects",
            "projects project_names default_branches policies workflows trigger_watch scopes project_computers project_ways project_values project_feeds outside_refused outside_work always_accept always_approve introductions",
            "",
        ),
        ("agents", "agents", ""),
        ("defaultAgent", "default_agent", ""),
        ("assistantAgent", "assistant_agent", ""),
        ("profiles", "profiles", ""),
        ("contacts", "contacts", ""),
        ("developers", "developers", ""),
        ("skipped", "skipped_pulls", ""),
        ("chosenDevelopers", "chosen_developers", ""),
        ("searches", "searches", ""),
        ("helpers", "helpers", ""),
        ("slack", "slack_status", ""),
        ("links", "slack_links responders slack_code", ""),
        ("names", "slack_names", ""),
        (
            "requests",
            "requests replies request_messages request_work published",
            "",
        ),
        ("computers", "computers", ""),
        ("problems", "problems", ""),
        ("devices", "devices", ""),
        ("connections", "connection_log", ""),
        ("server", "github_sync", ""),
        (
            "runs",
            "step_outputs manual_chains merged run_scope bindings first_trials automatic commands published",
            "run",
        ),
        ("runs", "parallel_branches", "root"),
        ("assignment", "assignments", "run"),
    ] {
        for table in tables.split_whitespace() {
            for op in ["INSERT", "UPDATE", "DELETE"] {
                let id = match (key, op) {
                    ("", _) => "NULL".to_owned(),
                    (_, "DELETE") => format!("OLD.{key}"),
                    _ => format!("NEW.{key}"),
                };
                tx.execute_batch(&format!(
                    "CREATE TRIGGER IF NOT EXISTS updates_{table}_{op} AFTER {op} ON {table}
                     BEGIN INSERT INTO events(run,topic) VALUES({id},'{topic}'); END;"
                ))?;
            }
        }
    }
    tx.commit()
}

#[derive(Default)]
pub(super) struct Changes {
    pub fields: HashSet<String>,
    pub runs: HashSet<i64>,
    pub removed: HashSet<i64>,
    pub inserted: HashSet<i64>,
    pub workflows: HashMap<String, i64>,
}

// Bound replay on long disconnects. Missing history, a restored database,
// or a pre-migration cursor require a fresh authorized snapshot.
pub(super) fn since(
    db: &Connection,
    since: i64,
    cursor: i64,
    viewer: Option<&str>,
) -> Result<Option<Changes>> {
    if since < 0 || since > cursor || cursor - since > 1024 {
        return Ok(None);
    }
    let mut changes = Changes::default();
    // Keep every sequence number for gap detection, but don't refresh a
    // viewer's window for someone else's work. An assignment can hide a
    // previously visible row, so its membership change still matters.
    let mut stmt = db.prepare(
        "SELECT seq,run,topic,
         CASE WHEN ?2 IS NULL OR run IS NULL OR topic='prune' OR topic='ordinary-prune:'||?2 THEN 1 ELSE EXISTS(
            SELECT 1 FROM runs r WHERE r.id=e.run AND r.repo=?2
            AND (e.topic='assignment' OR NOT EXISTS(SELECT 1 FROM assignments WHERE run=r.id))
         ) END
         FROM events e WHERE seq>?1 ORDER BY seq",
    )?;
    let mut rows = stmt.query(rusqlite::params![since, viewer])?;
    let mut last = since;
    while let Some(row) = rows.next()? {
        let seq: i64 = row.get(0)?;
        let topic: Option<String> = row.get(2)?;
        if seq != last + 1 || topic.as_deref() == Some("reset") {
            return Ok(None);
        }
        last = seq;
        if topic.as_deref() == Some("inserted-run") {
            changes.inserted.insert(row.get::<_, i64>(1)?);
        }
        if !row.get::<_, bool>(3)? {
            continue;
        }
        if let Some(id) = row.get::<_, Option<i64>>(1)? {
            changes.runs.insert(id);
            if topic
                .as_deref()
                .is_some_and(|topic| topic.starts_with("ordinary-prune:"))
                || viewer.is_some()
                    && topic.as_deref() == Some("assignment")
                    && db.query_row(
                        "SELECT EXISTS(SELECT 1 FROM runs WHERE id=? AND schedule IS NULL)",
                        [id],
                        |r| r.get::<_, bool>(0),
                    )?
            {
                changes.removed.insert(id);
            }
        } else if let Some(field) = topic {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&field)
                && let (Some(repo), Some(version)) =
                    (value["workflow"].as_str(), value["before"].as_i64())
            {
                changes.workflows.entry(repo.to_owned()).or_insert(version);
            } else {
                changes.fields.insert(field);
            }
        }
    }
    Ok(Some(changes))
}

#[test]
fn migration_invalidates_legacy_cursors_only_once() -> Result<()> {
    let legacy = Connection::open_in_memory()?;
    legacy.execute_batch(
        "CREATE TABLE events(seq INTEGER PRIMARY KEY AUTOINCREMENT,run INTEGER,
             created INTEGER NOT NULL DEFAULT(unixepoch()));
         INSERT INTO events(run) VALUES(NULL);",
    )?;
    let store = crate::store::Store::init(legacy)?;
    let cursor = store.cursor()?;
    let db = store.0.lock().unwrap();
    assert!(since(&db, 1, cursor, None)?.is_none());
    install(&db)?;
    let after: i64 = db.query_row("SELECT max(seq) FROM events", [], |r| r.get(0))?;
    assert_eq!(cursor, after);
    assert!(since(&db, cursor, after, None)?.is_some());
    Ok(())
}

#[test]
fn v7_schedule_runs_are_classified_once_without_per_run_events() -> Result<()> {
    let store = crate::store::Store::init(Connection::open_in_memory()?)?;
    let db = store.0.lock().unwrap();
    // v0.1.0-7 has request_sources and the original run event triggers, but
    // none of the new classification column, indexes or event markers.
    db.execute_batch("DROP TRIGGER classify_run; DROP TRIGGER ordinary_removed;
        DROP TRIGGER inserted_run; DROP TRIGGER workflow_window;
        DROP INDEX ordinary_runs; DROP INDEX ordinary_repo_runs; DROP INDEX scheduled_runs;
        ALTER TABLE runs DROP COLUMN schedule;
        INSERT INTO projects(repo) VALUES('org/a');
        INSERT INTO requests(id,repo,team) VALUES(1,'org/a','T1'),(2,'org/a',NULL),(3,'org/a',NULL),(4,'org/a',NULL);
        INSERT INTO request_sources VALUES(2,'org/a','issue','issue','2','{}'),
            (3,'org/a','removed','schedule','3','{}'),(4,'org/a','current','schedule','4','{}');
        INSERT INTO runs(repo,number,request,state) VALUES('org/a',42,'pr','Done'),
            ('org/a',-1,'slack','Done'),('org/a',-2,'issue','Done'),
            ('org/a',-3,'schedule-old','Done'),('org/a',-4,'schedule-new','Done');
        CREATE TABLE migration_writes(id INTEGER);
        CREATE TRIGGER count_migration_writes AFTER UPDATE ON runs BEGIN INSERT INTO migration_writes VALUES(NEW.id); END;")?;
    let cursor: i64 = db.query_row("SELECT max(seq) FROM events", [], |r| r.get(0))?;
    install(&db)?;
    assert_eq!(
        db.query_row(
            "SELECT group_concat(id) FROM (SELECT id FROM migration_writes ORDER BY id)",
            [],
            |r| r.get::<_, String>(0)
        )?,
        "4,5"
    );
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM runs WHERE schedule IS NOT NULL",
            [],
            |r| r.get::<_, i64>(0)
        )?,
        2
    );
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM events WHERE seq>? AND run IS NOT NULL",
            [cursor],
            |r| r.get::<_, i64>(0)
        )?,
        0
    );
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM events WHERE seq>? AND topic='reset'",
            [cursor],
            |r| r.get::<_, i64>(0)
        )?,
        1
    );
    install(&db)?;
    assert_eq!(
        db.query_row("SELECT count(*) FROM migration_writes", [], |r| r
            .get::<_, i64>(0))?,
        2
    );
    db.execute("UPDATE runs SET result='changed' WHERE id=1", [])?;
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM events WHERE seq>? AND run=1",
            [cursor],
            |r| r.get::<_, i64>(0)
        )?,
        1
    );
    db.execute(
        "INSERT INTO runs(repo,number,request,state) VALUES('org/a',-3,'later-step','Done')",
        [],
    )?;
    assert_eq!(
        db.query_row(
            "SELECT schedule FROM runs WHERE request='later-step'",
            [],
            |r| r.get::<_, String>(0)
        )?,
        "removed"
    );
    Ok(())
}
