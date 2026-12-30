//! Keep the existing event cursor authoritative for HTTP and SSE alike.
//! Mutations often span several tables. Mark their projections in the same
//! transaction, including mutations by workers without a dashboard request.
use rusqlite::{Connection, Result};
use std::collections::{HashMap, HashSet};

pub(crate) fn install(db: &Connection) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS recent_by_repo ON runs(repo,id);
         CREATE INDEX IF NOT EXISTS problem_run ON problems(run);
         CREATE INDEX IF NOT EXISTS device_expiry ON devices(expires) WHERE revoked IS NULL;
         CREATE TRIGGER IF NOT EXISTS removed_run AFTER DELETE ON runs BEGIN
             INSERT INTO events(run,topic) VALUES(OLD.id,'prune'); END;",
    )?;
    tx.execute_batch("DROP INDEX IF EXISTS slack_request_history;
        CREATE INDEX IF NOT EXISTS request_history ON requests(source,id);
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
    // The pages of tasks read again after every event.
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS runs_of_task ON runs(task);
         CREATE INDEX IF NOT EXISTS requests_of_task ON requests(task);
         CREATE TRIGGER IF NOT EXISTS changed_task AFTER UPDATE ON tasks BEGIN
            INSERT INTO events(topic) VALUES('tasks'); END;",
    )?;
    // Only fixed table/field names enter this DDL. Runs already have insert
    // and update triggers. Their related rows may also change independently.
    for (topic, tables, key) in [
        (
            "projects",
            "projects project_names default_branches policies workflows trigger_watch scopes project_computers project_ways project_sources project_values project_feeds outside_refused outside_work always_accept always_approve introductions",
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
        ("people", "people person_projects", ""),
        ("connections", "connection_log", ""),
        ("server", "github_sync", ""),
        (
            "runs",
            "step_outputs merged run_scope bindings first_trials automatic commands published",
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

// Bound replay on long disconnects. Missing history or a restored database
// requires a fresh authorized snapshot.
pub(super) fn since(
    db: &Connection,
    since: i64,
    cursor: i64,
    viewer: Option<&[String]>,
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
         CASE WHEN ?2 IS NULL OR run IS NULL OR topic='prune' OR topic IN (SELECT 'ordinary-prune:'||value FROM json_each(?2)) THEN 1 ELSE EXISTS(
            SELECT 1 FROM runs r WHERE r.id=e.run AND r.repo IN (SELECT value FROM json_each(?2))
            AND (e.topic='assignment' OR NOT EXISTS(SELECT 1 FROM assignments WHERE run=r.id))
         ) END
         FROM events e WHERE seq>?1 ORDER BY seq",
    )?;
    let mut rows = stmt.query(rusqlite::params![since, super::view::scope(viewer)])?;
    let mut last = since;
    while let Some(row) = rows.next()? {
        let seq: i64 = row.get(0)?;
        let topic: Option<String> = row.get(2)?;
        if seq != last + 1 {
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
fn a_run_belongs_to_the_schedule_that_started_it() -> Result<()> {
    let store = crate::store::Store::init(Connection::open_in_memory()?)?;
    let db = store.0.lock().unwrap();
    db.execute_batch(
        "INSERT INTO projects(repo) VALUES('org/a');
         INSERT INTO requests(id,repo,source) VALUES(1,'org/a','slack'),(2,'org/a','issue'),(3,'org/a','schedule');
         INSERT INTO request_sources VALUES(2,'org/a','issue','issue','2','{}'),
             (3,'org/a','night','schedule','3','{}');
         INSERT INTO runs(repo,number,request,state) VALUES('org/a',42,'pr','Done'),
             ('org/a',-1,'slack','Done'),('org/a',-2,'issue','Done'),('org/a',-3,'schedule','Done');",
    )?;
    let schedules: String = db.query_row(
        "SELECT group_concat(request||':'||schedule) FROM runs WHERE schedule IS NOT NULL",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(schedules, "schedule:night");
    Ok(())
}
