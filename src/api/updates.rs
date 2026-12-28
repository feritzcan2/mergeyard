//! Keep the existing event cursor authoritative for HTTP and SSE alike.
//! Mutations often span several tables. Mark their projections in the same
//! transaction, including mutations by workers without a dashboard request.
use rusqlite::{Connection, Result};
use std::collections::HashSet;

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
    // Only fixed table/field names enter this DDL. Runs already have insert
    // and update triggers. Their related rows may also change independently.
    for (topic, tables, key) in [
        (
            "projects",
            "projects project_names default_branches policies workflows trigger_watch scopes project_computers project_ways project_values project_feeds outside_projects outside_work always_accept always_approve introductions",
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
    pub removed: usize,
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
         CASE WHEN ?2 IS NULL OR run IS NULL OR topic='prune' THEN 1 ELSE EXISTS(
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
        if !row.get::<_, bool>(3)? {
            continue;
        }
        if let Some(id) = row.get::<_, Option<i64>>(1)? {
            changes.runs.insert(id);
            if topic.as_deref() == Some("prune")
                || viewer.is_some() && topic.as_deref() == Some("assignment")
            {
                changes.removed += 1;
            }
        } else if let Some(field) = topic {
            changes.fields.insert(field);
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
