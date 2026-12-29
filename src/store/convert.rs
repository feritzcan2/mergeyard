//! Converts a database of the last pre-release, v0.1.0-27, once. Every later
//! start finds nothing to do. This is the only place that knows an old format.
use rusqlite::{Connection, Result, params};
use serde_json::{Value, json};
use std::collections::HashSet;

fn exists(db: &Connection, sql: &str) -> Result<bool> {
    db.query_row(&format!("SELECT EXISTS({sql})"), [], |r| r.get(0))
}

pub(super) fn run(db: &Connection) -> Result<()> {
    // The last pre-release still had this table. A new database does not.
    if !exists(db, "SELECT 1 FROM sqlite_master WHERE name='proposals'")? {
        return Ok(());
    }
    if !exists(
        db,
        "SELECT 1 FROM pragma_table_info('runs') WHERE name='schedule'",
    )? {
        eprintln!(
            "This database is older than MergeYard v0.1.0-27. Start v0.1.0-27 with it once, then start this version again."
        );
        return Err(rusqlite::Error::InvalidQuery);
    }
    let tx = db.unchecked_transaction()?;
    // Views name the tables that go away. They and `remember_step`, which would
    // replace the previous version of each saved step, are created again.
    tx.execute_batch(
        "DROP VIEW IF EXISTS open_problems;
         DROP TRIGGER IF EXISTS remember_step;
         DROP TRIGGER IF EXISTS remember_agent;
         DROP TRIGGER IF EXISTS cancel_manual_chains;
         UPDATE runs SET state='Superseded',updated=unixepoch(),result='MergeYard was updated. Start this test again.'
           WHERE id IN (SELECT run FROM manual_chains)
             AND state IN ('Queued','Preparing','Reviewing','Awaiting approval','Waiting','Interrupted','Blocked');
         DROP TABLE manual_chains;
         DROP TABLE proposals;
         DROP TABLE drafts;
         DROP TABLE runner_metrics;
         DROP INDEX IF EXISTS advice_step;
         ALTER TABLE advice DROP COLUMN digest;
         ALTER TABLE commands DROP COLUMN setup;
         DROP INDEX IF EXISTS slack_request_history;
         ALTER TABLE requests ADD COLUMN source TEXT NOT NULL DEFAULT 'slack';
         UPDATE requests SET source=(SELECT kind FROM request_sources WHERE request=requests.id)
           WHERE id IN (SELECT request FROM request_sources);",
    )?;
    for table in [
        "workflows",
        "subflows",
        "profiles",
        "library_previous",
        "agents",
        "default_agent",
        "assistant_agent",
    ] {
        let rows = tx
            .prepare(&format!(
                "SELECT rowid,body FROM {table} WHERE body IS NOT NULL"
            ))?
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
            .collect::<Result<Vec<_>>>()?;
        for (row, text) in rows {
            // An unreadable definition stays as it is and is reported where it is used.
            let Ok(mut body) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            let before = body.clone();
            definition(&mut body);
            if body != before {
                tx.execute(
                    &format!("UPDATE {table} SET body=? WHERE rowid=?"),
                    params![body.to_string(), row],
                )?;
            }
        }
    }
    // Reading a workflow used to add the steps of a linked channel.
    let linked = tx
        .prepare("SELECT DISTINCT repo FROM slack_links WHERE repo IS NOT NULL")?
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>>>()?;
    for repo in linked {
        crate::workflow::requests::link(&tx, &repo)?;
    }
    tx.commit()
}

/// A workflow, a subflow, a saved step or an agent.
fn definition(body: &mut Value) {
    if body["steps"].is_array() {
        flow(body);
    } else if body.get("type").is_some() {
        step(body);
    } else {
        agent(body);
    }
}
fn agent(body: &mut Value) {
    let Some(fields) = body.as_object_mut() else {
        return;
    };
    fields.remove("draftPaths");
    fields.remove("fullRepository");
    if fields.get("provider") == Some(&json!("server")) {
        fields.insert("provider".into(), json!("claude"));
    }
}
fn step(body: &mut Value) {
    if let Some(config) = body.pointer_mut("/identity/config") {
        agent(config);
    }
    if let Some(recipient) = body["recipient"].as_object_mut() {
        recipient.insert("integration".into(), json!("slack"));
    }
    let path = body.as_object_mut().and_then(|s| s.remove("path"));
    if let Some(path) = path.as_ref().and_then(Value::as_str)
        && !path.is_empty()
        && body["type"] == "write"
    {
        let task = body["instructions"].as_str().unwrap_or_default();
        body["instructions"] = json!(format!("{task}\n\nChange only the file {path}."));
    }
}
/// Slack is a trigger like the others. The merge triggers are always a list. A coding step publishes its own work,
/// so the step at the end that did it before goes away.
fn flow(body: &mut Value) {
    match body.get("merged") {
        Some(Value::Object(_)) => body["merged"] = json!([body["merged"]]),
        Some(Value::Null) => drop(body.as_object_mut().unwrap().remove("merged")),
        _ => {}
    }
    if let Some(entry) = body.as_object_mut().and_then(|f| f.remove("slack")) {
        if !body["triggers"].is_array() {
            body["triggers"] = json!([]);
        }
        let triggers = body["triggers"].as_array_mut().unwrap();
        let id =
            crate::workflow::requests::free("slack", |id| triggers.iter().any(|t| t["id"] == id));
        triggers.push(json!({"on":"slack","id":id,"entry":entry}));
    }
    let Some(steps) = body["steps"].as_array_mut() else {
        return;
    };
    steps.iter_mut().for_each(step);
    let ended = |s: &Value| s["type"] == "proposal";
    let id = |s: &Value| s["id"].as_str().unwrap_or_default().to_owned();
    let old: HashSet<_> = steps.iter().filter(|s| ended(s)).map(id).collect();
    if old.is_empty() {
        return;
    }
    let pushed: HashSet<_> = (steps.iter())
        .filter(|s| ended(s) && s["pushToBranch"] == true)
        .map(id)
        .collect();
    let leads = |start: &Value| {
        let next = |s: &Value| {
            let lists = [&s["branches"]].into_iter().filter_map(Value::as_array);
            [&s["yes"], &s["no"], &s["join"], &s["retry"]["target"]]
                .into_iter()
                .chain(lists.flatten())
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect::<Vec<_>>()
        };
        let mut open = next(start);
        let mut seen = HashSet::new();
        while let Some(at) = open.pop() {
            if seen.insert(at.clone())
                && let Some(s) = steps.iter().find(|s| s["id"] == *at)
            {
                open.extend(next(s));
            }
        }
        !seen.is_disjoint(&pushed)
    };
    let pushes: Vec<_> = (steps.iter())
        .map(|s| s["type"] == "write" && leads(s))
        .collect();
    for (step, push) in steps.iter_mut().zip(pushes) {
        if push {
            step["pushToBranch"] = json!(true);
        }
        for route in ["yes", "no"] {
            if step[route].as_str().is_some_and(|to| old.contains(to)) {
                step[route] = Value::Null;
            }
        }
    }
    steps.retain(|s| !ended(s));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;

    #[test]
    fn a_workflow_keeps_its_meaning_in_the_new_format() {
        for push in [true, false] {
            let mut body = json!({"entry":"review","merged":null,"steps":[
                {"id":"review","name":"Review","type":"read","actor":"a","yes":null,"no":"fix",
                 "identity":{"name":"A","version":1,"config":{"provider":"server","model":"opus","expertise":"x","draftPaths":[]}}},
                {"id":"fix","name":"Fix","type":"write","actor":"a","path":"src/a.rs","instructions":"Fix it","yes":"test","no":null},
                {"id":"test","name":"Test","type":"command","path":"","instructions":"test","yes":"publish","no":null,"retry":{"target":"fix","limit":1}},
                {"id":"publish","name":"Publish","type":"proposal","pushToBranch":push,"yes":null,"no":null}]});
            definition(&mut body);
            let flow = crate::workflow::decode(body.to_string()).unwrap();
            assert!(flow.valid());
            assert_eq!(flow.steps.len(), 3);
            assert_eq!(flow.steps[1].push, push);
            assert!(
                flow.steps[1]
                    .instructions
                    .ends_with("only the file src/a.rs.")
            );
            assert!(flow.steps[2].yes.is_none());
            assert!(body.get("merged").is_none());
        }
        let mut body = json!({"entry":"","merged":{"branch":"main","entry":"a"},"steps":[]});
        definition(&mut body);
        assert_eq!(body["merged"], json!([{"branch":"main","entry":"a"}]));
    }

    #[test]
    fn slack_becomes_a_trigger_with_an_id_of_its_own() {
        let issue = json!({"on":"issue","id":"slack","entry":"a","label":"b"});
        let mut body = json!({"entry":"","slack":"define","triggers":[issue],"steps":[]});
        definition(&mut body);
        assert_eq!(
            body["triggers"],
            json!([issue, {"on":"slack","id":"slack-2","entry":"define"}])
        );
        assert!(body.get("slack").is_none());
    }

    #[test]
    fn the_last_pre_release_is_converted_once_and_keeps_its_work() {
        let folder = std::env::temp_dir().join(format!("mergeyard-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&folder).unwrap();
        let open = || Store::init(Connection::open(folder.join("mergeyard.db")).unwrap());
        // What v0.1.0-27 had on top of the present tables.
        open().unwrap().0.lock().unwrap().execute_batch(
            r#"DROP VIEW open_problems; DROP INDEX advice_step;
             ALTER TABLE advice ADD COLUMN digest TEXT NOT NULL DEFAULT '';
             CREATE INDEX advice_step ON advice(step,digest);
             ALTER TABLE commands ADD COLUMN setup INTEGER NOT NULL DEFAULT 0;
             CREATE TABLE proposals(run INTEGER PRIMARY KEY); CREATE TABLE drafts(run INTEGER PRIMARY KEY);
             CREATE TABLE runner_metrics(name TEXT PRIMARY KEY);
             CREATE TABLE manual_chains(run INTEGER PRIMARY KEY REFERENCES runs,root INTEGER,device TEXT,base TEXT);
             DROP INDEX request_history;
             ALTER TABLE requests DROP COLUMN source;
             INSERT INTO projects(repo) VALUES('org/a'),('org/chat');
             INSERT INTO slack_links(repo,team,channel,requesters,approvers,prompt,enabled) VALUES('org/chat','T1','C1','','','',1);
             INSERT INTO requests(id,repo,team) VALUES(1,'org/chat','T1'),(2,'org/a',NULL);
             INSERT INTO request_sources VALUES(2,'org/a','night','schedule','2','{}');
             INSERT INTO workflows VALUES('org/chat',4,'{"entry":"tell","steps":[{"id":"tell","name":"Tell","type":"notify","instructions":"Hi","publish":false,"yes":null,"no":null,"recipient":{"team":"T123456","id":"U123456","name":"Ada"}}]}');
             INSERT INTO agents VALUES('x','Own',3,'{"provider":"server","model":"opus","expertise":"x","draftPaths":[],"fullRepository":true}');
             INSERT INTO profiles(name,version,body) VALUES('Saved',2,'{"id":"profile","name":"Saved","type":"command","path":"","instructions":"test"}');
             INSERT INTO workflows VALUES('org/a',1,'{"entry":"","merged":{"branch":"main","entry":"a"},"steps":[{"id":"a","name":"A","type":"command","path":"","instructions":"test"}]}');
             INSERT INTO runs(id,repo,number,request,state) VALUES(1,'org/a',1,'one','Queued'),(2,'org/a',2,'two','Waiting');
             INSERT INTO commands(run) VALUES(1);
             INSERT INTO manual_chains VALUES(2,2,'d','b');"#,
        ).unwrap();
        for _ in 0..2 {
            let store = open().unwrap();
            let db = store.0.lock().unwrap();
            let text = |sql: &str| db.query_row(sql, [], |r| r.get::<_, String>(0)).unwrap();
            assert_eq!(
                text("SELECT group_concat(state) FROM (SELECT state FROM runs ORDER BY id)"),
                "Queued,Superseded"
            );
            assert_eq!(
                text("SELECT version||body FROM agents WHERE id='x'"),
                r#"3{"expertise":"x","model":"opus","provider":"claude"}"#
            );
            assert!(!text("SELECT body FROM profiles").contains("path"));
            let flow =
                crate::workflow::decode(text("SELECT body FROM workflows WHERE repo='org/a'"))
                    .unwrap();
            assert_eq!(flow.merged[0].branch, "main");
            assert_eq!(
                text("SELECT group_concat(id||source) FROM (SELECT * FROM requests ORDER BY id)"),
                "1slack,2schedule"
            );
            let chat = text(
                "SELECT version||body FROM workflows WHERE repo='org/chat' ORDER BY version DESC LIMIT 1",
            );
            let chat = crate::workflow::decode(chat.strip_prefix('5').unwrap().into()).unwrap();
            assert_eq!(chat.request_entry(), Some("define"));
            assert_eq!(chat.steps[0].recipient.as_ref().unwrap().name(), "Ada");
            assert!(chat.valid());
            assert!(!exists(&db, "SELECT 1 FROM library_previous").unwrap());
            assert!(!exists(&db, "SELECT 1 FROM sqlite_master WHERE name IN ('proposals','drafts','manual_chains','runner_metrics')").unwrap());
        }
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn a_database_that_is_too_old_stays_as_it_is() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE proposals(run INTEGER); CREATE TABLE runs(id INTEGER);")
            .unwrap();
        assert!(Store::init(db).is_err());
    }
}
