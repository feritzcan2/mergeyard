//! Converts a database of the last pre-release, v0.1.0-27, once. Every later
//! start finds nothing to do. This is the only place that knows an old format.
use crate::tasks;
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

/// Messages without threads. A step can ask a second person now, so a question
/// has an ID of its own.
pub(super) fn messages(db: &Connection) -> Result<()> {
    if !exists(
        db,
        "SELECT 1 FROM pragma_table_info('notices') WHERE name='thread'",
    )? {
        db.execute_batch("ALTER TABLE notices ADD COLUMN thread TEXT;")?;
    }
    if !exists(db, "SELECT 1 FROM sqlite_master WHERE name='questions'")?
        || exists(
            db,
            "SELECT 1 FROM pragma_table_info('questions') WHERE name='id'",
        )?
    {
        return Ok(());
    }
    let tx = db.unchecked_transaction()?;
    tx.execute_batch("ALTER TABLE questions RENAME TO old_questions;")?;
    tx.execute_batch(crate::slack::questions::TABLES)?;
    tx.execute_batch(
        "INSERT INTO questions(run,team,member,name,body,marker,channel,ts,sender,answer,delivery,due,tries,closed)
           SELECT run,team,member,name,body,marker,channel,ts,sender,answer,delivery,due,tries,closed FROM old_questions;
         DROP TABLE old_questions;",
    )?;
    tx.commit()
}

/// Gives the work of versions without tasks one. An older issue names nobody by
/// an ID, so its owner stays empty.
pub(super) fn tasks(db: &Connection) -> Result<()> {
    if exists(
        db,
        "SELECT 1 FROM pragma_table_info('runs') WHERE name='task'",
    )? {
        return Ok(());
    }
    let tx = db.unchecked_transaction()?;
    tx.execute_batch(
        "ALTER TABLE runs ADD COLUMN task INTEGER REFERENCES tasks;
         ALTER TABLE requests ADD COLUMN task INTEGER REFERENCES tasks;",
    )?;
    let requests = tx
        .prepare(
            "SELECT id,repo,source,coalesce(team,''),coalesce(author,''),
                (SELECT snapshot FROM request_sources WHERE request=requests.id),
                (SELECT title FROM runs WHERE repo=requests.repo AND number=-requests.id ORDER BY id LIMIT 1)
             FROM requests WHERE repo IS NOT NULL ORDER BY id",
        )?
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, Option<String>>(6)?,
            ))
        })?
        .collect::<Result<Vec<_>>>()?;
    for (id, repo, source, team, author, snapshot, title) in requests {
        let task = if let Some(snapshot) = snapshot {
            let snapshot = serde_json::from_str(&snapshot).unwrap_or_default();
            tasks::found(&tx, &repo, &source, &snapshot)?
        } else {
            let owner = tasks::Identity::slack(&team, &author);
            let owner = (!author.is_empty()).then_some(&owner);
            tasks::add(&tx, &repo, title.as_deref(), owner, None)?
        };
        tx.execute("UPDATE requests SET task=? WHERE id=?", [task, id])?;
        tx.execute(
            "UPDATE runs SET task=? WHERE repo=? AND number=?",
            params![task, repo, -id],
        )?;
    }
    // What a job opened has a higher number than what it was opened for. The
    // other columns are those of the newest run.
    let pulls = tx
        .prepare(
            "SELECT r.repo,r.number,r.title,d.account,d.login,d.bot,max(r.id)
             FROM runs r JOIN automatic a ON a.run=r.id LEFT JOIN run_scope s ON s.run=r.id
             LEFT JOIN developers d ON d.login=s.author
             WHERE r.number>0 GROUP BY r.repo,r.number ORDER BY r.number",
        )?
        .query_map([], |r| {
            let bot = r.get::<_, Option<bool>>(5)?.unwrap_or_default();
            Ok((
                r.get::<_, String>(0)?,
                json!({"number":r.get::<_, i64>(1)?,"title":r.get::<_, Option<String>>(2)?,
                    "user":{"id":r.get::<_, Option<i64>>(3)?,"login":r.get::<_, Option<String>>(4)?,
                        "type":if bot { "Bot" } else { "User" }}}),
            ))
        })?
        .collect::<Result<Vec<_>>>()?;
    for (repo, pr) in pulls {
        let task = tasks::pull(&tx, &repo, &pr)?;
        tx.execute(
            "UPDATE runs SET task=? WHERE repo=? AND number=? AND id IN (SELECT run FROM automatic)",
            params![task, repo, pr["number"].as_i64()],
        )?;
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
    fn an_open_question_survives_the_new_table() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE runs(id INTEGER PRIMARY KEY); INSERT INTO runs VALUES(7);
             CREATE TABLE notices(run INTEGER PRIMARY KEY,ts TEXT);
             CREATE TABLE questions(run INTEGER PRIMARY KEY REFERENCES runs,team TEXT NOT NULL,member TEXT NOT NULL,name TEXT NOT NULL,
               body TEXT NOT NULL,marker TEXT UNIQUE NOT NULL,channel TEXT,ts TEXT,sender TEXT,answer INTEGER,
               delivery TEXT NOT NULL DEFAULT 'Pending',due INTEGER NOT NULL DEFAULT(unixepoch()),
               tries INTEGER NOT NULL DEFAULT 0,closed INTEGER NOT NULL DEFAULT 0);
             INSERT INTO questions(run,team,member,name,body,marker,channel,ts,delivery) VALUES(7,'T1','U1','Ada','Go on?','m','D1','1.0','Delivered');",
        )
        .unwrap();
        for _ in 0..2 {
            messages(&db).unwrap();
            let found = db
                .query_row(
                    "SELECT run||name||marker||ts||delivery||replaced||(SELECT count(*) FROM notices WHERE thread IS NULL) FROM questions",
                    [],
                    |r| r.get::<_, String>(0),
                )
                .unwrap();
            assert_eq!(found, "7Adam1.0Delivered00");
        }
    }
    #[test]
    fn earlier_work_gets_its_tasks_once() {
        let folder = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&folder).unwrap();
        let open = || Store::init(Connection::open(folder.join("old.db")).unwrap()).unwrap();
        open()
            .0
            .lock()
            .unwrap()
            .execute_batch(
                r#"DROP TRIGGER changed_task; DROP INDEX runs_of_task; DROP INDEX requests_of_task;
             ALTER TABLE runs DROP COLUMN task; ALTER TABLE requests DROP COLUMN task;
             DROP TABLE task_pulls; DROP TABLE tasks; DROP TABLE identities;
             INSERT INTO projects(repo) VALUES('org/a');
             INSERT INTO developers(account,login,bot) VALUES(7,'dana',0),(9,'app[bot]',1);
             INSERT INTO requests(id,repo,source,team,channel,thread,author) VALUES(1,'org/a','slack','T1','C1','1.0','U1');
             INSERT INTO requests(id,repo,source,author) VALUES(2,'org/a','issue','ada'),(3,'org/a','issue','ada');
             INSERT INTO request_sources(request,repo,trigger_id,kind,occurrence,snapshot) VALUES
               (2,'org/a','t','issue','retired:2','{"id":50,"title":"Export"}'),(3,'org/a','t','issue','50','{"id":50,"title":"Export"}');
             INSERT INTO runs(id,repo,number,request,state,title) VALUES
               (1,'org/a',-1,'a','Done','Asked'),(2,'org/a',-3,'b','Done','Export'),(3,'org/a',4,'c','Done','Old name'),
               (4,'org/a',4,'d','Done','New name'),(5,'org/a',8,'e','Done','For the issue'),(6,'org/a',4,'f','Done','Question'),
               (7,'org/a',9,'g','Done','Update');
             INSERT INTO automatic(run,base,version,publish) VALUES(3,'b',1,1),(4,'b',1,1),(5,'b',1,1),(7,'b',1,1);
             INSERT INTO run_scope(run,revision,author) VALUES(3,1,'Dana'),(4,1,'Dana'),(5,1,'app[bot]'),(7,1,'app[bot]');
             INSERT INTO published(run,repo,number,branch,target,start,email,remote) VALUES(2,'org/a',-3,'mergeyard/r3','main','s','',8);"#,
            )
            .unwrap();
        for _ in 0..2 {
            let store = open();
            let db = store.0.lock().unwrap();
            let list = |sql: &str| {
                db.prepare(sql)
                    .unwrap()
                    .query_map([], |r| r.get::<_, String>(0))
                    .unwrap()
                    .collect::<Result<Vec<_>>>()
                    .unwrap()
            };
            assert_eq!(
                list(
                    "SELECT title||' '||coalesce((SELECT provider||subject FROM identities WHERE id=owner),'-')
                        ||' '||coalesce((SELECT subject FROM identities WHERE id=developer),'-') FROM tasks ORDER BY id"
                ),
                ["Asked slackU1 -", "Export - -", "New name github7 7", "Update - -"]
            );
            assert_eq!(
                list("SELECT id||':'||coalesce(task,'-') FROM runs ORDER BY id"),
                ["1:1", "2:2", "3:3", "4:3", "5:2", "6:-", "7:4"]
            );
            assert_eq!(
                list("SELECT id||':'||task FROM requests ORDER BY id"),
                ["1:1", "2:2", "3:2"]
            );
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
