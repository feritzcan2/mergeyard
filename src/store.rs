mod readers;
use crate::{platform, workflow::outputs::Decision};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::Value;
use std::sync::{Arc, Mutex};
type Result<T> = rusqlite::Result<T>;
#[derive(Clone)]
pub struct Store(
    pub(crate) Arc<Mutex<Connection>>,
    Option<Arc<readers::Pool>>,
);
#[derive(Debug, Clone, Deserialize)]
pub struct Trial {
    pub repo: String,
    pub number: u32,
    pub key: String,
}
impl Trial {
    pub fn valid(&self) -> bool {
        self.number > 0
            && self.key.len() <= 128
            && self.key.len() >= 8
            && crate::projects::valid_repo(&self.repo)
    }
}
#[derive(Clone, Debug)]
pub struct Job {
    pub id: i64,
    pub repo: String,
    /// The pull request, 0 without one, or the negative ID of a request.
    pub number: i64,
}
impl Job {
    pub(crate) fn request(&self) -> Option<i64> {
        (self.number < 0).then_some(-self.number)
    }
    /// Names the subject in problem codes.
    pub(crate) fn subject(&self) -> String {
        match self.request() {
            Some(id) => format!("request-{id}"),
            None => self.number.to_string(),
        }
    }
}
/// Earlier versions stored the type of a step as "agent" and had a step type
/// for .NET tests with a project file.
fn upgrade_step(step: &mut Value) -> bool {
    let Some(fields) = step.as_object_mut() else {
        return false;
    };
    let kind = fields.remove("agent");
    let project = fields.remove("project");
    let changed = kind.is_some() || project.is_some();
    if let Some(kind) = kind {
        fields.insert("type".into(), kind);
    }
    if fields.get("type").is_some_and(|kind| kind == "dotnet") {
        // The path was checked when it was saved and contains no quote.
        let target = match project.as_ref().and_then(Value::as_str) {
            Some(path) if !path.is_empty() => format!(" '{path}'"),
            _ => String::new(),
        };
        fields.insert("type".into(), "command".into());
        fields.insert(
            "instructions".into(),
            format!("dotnet build{target} || exit 1\ndotnet test{target} --no-build || exit 10")
                .into(),
        );
        // A shared step would replace the project file of this one.
        fields.remove("origin");
        return true;
    }
    changed
}
fn upgrade_steps(db: &Connection) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    // It would replace the previous version of each saved step. It is created
    // again with the other triggers.
    tx.execute_batch("DROP TRIGGER IF EXISTS remember_step")?;
    for table in ["workflows", "subflows", "profiles", "library_previous"] {
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?)",
            [table],
            |r| r.get::<_, bool>(0),
        )? {
            continue;
        }
        let rows = tx
            .prepare(&format!(
                "SELECT rowid,body FROM {table} WHERE body IS NOT NULL"
            ))?
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
            .collect::<Result<Vec<_>>>()?;
        for (row, body) in rows {
            // An unreadable definition stays as it is and is reported where it is used.
            let Ok(mut body) = serde_json::from_str::<Value>(&body) else {
                continue;
            };
            let changed = match body.get_mut("steps").and_then(Value::as_array_mut) {
                Some(steps) => steps.iter_mut().fold(false, |any, s| upgrade_step(s) | any),
                None => upgrade_step(&mut body),
            };
            if changed {
                tx.execute(
                    &format!("UPDATE {table} SET body=? WHERE rowid=?"),
                    params![body.to_string(), row],
                )?;
            }
        }
    }
    tx.commit()
}
/// Links, Slack and work that still runs know a run or a request by its ID. In
/// earlier versions SQLite would give the highest ones out again after their
/// project was deleted. It can only change that for a new table.
fn keep_ids(db: &Connection) -> Result<()> {
    for table in ["runs", "requests"] {
        let saved = db
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type='table' AND name=? AND sql NOT LIKE '%AUTOINCREMENT%'",
                [table],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        let Some((_, columns)) = saved.as_deref().and_then(|sql| sql.split_once('(')) else {
            continue;
        };
        let columns = columns.replacen("PRIMARY KEY", "PRIMARY KEY AUTOINCREMENT", 1);
        // Other tables, views and triggers go on with the name. The indexes and
        // triggers of the table itself are created again with the others.
        db.execute_batch(&format!(
            "PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON;
             BEGIN IMMEDIATE;
             CREATE TABLE new_{table}({columns};
             INSERT INTO new_{table} SELECT * FROM {table};
             DROP TABLE {table};
             ALTER TABLE new_{table} RENAME TO {table};
             COMMIT;
             PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON;"
        ))?;
    }
    Ok(())
}
impl Store {
    pub fn open() -> Result<Self> {
        let db = Connection::open(platform::home().join("mergeyard.db"))?;
        Self::init(db)
    }
    pub(crate) fn init(db: Connection) -> Result<Self> {
        let version = db.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))?;
        // A backup must pass through offline restore so old device credentials
        // and queued external writes cannot become live by copying a file.
        let application: i32 = db.query_row("PRAGMA application_id", [], |row| row.get(0))?;
        if application != 0 || version > 1 {
            return Err(rusqlite::Error::InvalidQuery);
        }
        upgrade_steps(&db)?;
        keep_ids(&db)?;
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
          CREATE TABLE IF NOT EXISTS projects(repo TEXT PRIMARY KEY);
          CREATE TABLE IF NOT EXISTS runs(id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL REFERENCES projects, number INTEGER NOT NULL, request TEXT UNIQUE NOT NULL, sha TEXT, title TEXT, state TEXT NOT NULL, result TEXT, created INTEGER NOT NULL DEFAULT(unixepoch()), updated INTEGER NOT NULL DEFAULT(unixepoch()));
          CREATE INDEX IF NOT EXISTS run_state ON runs(state);
          CREATE TABLE IF NOT EXISTS project_names(repo TEXT PRIMARY KEY REFERENCES projects,name TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS default_branches(repo TEXT PRIMARY KEY REFERENCES projects,name TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS github_sync(repo TEXT PRIMARY KEY,success INTEGER);
          CREATE TABLE IF NOT EXISTS agent_activity(id INTEGER PRIMARY KEY,run INTEGER NOT NULL REFERENCES runs,kind TEXT NOT NULL,title TEXT NOT NULL,body TEXT,ok INTEGER,created INTEGER NOT NULL DEFAULT(unixepoch()),finished INTEGER);
          CREATE INDEX IF NOT EXISTS agent_activity_run ON agent_activity(run);
          CREATE TABLE IF NOT EXISTS agents(id TEXT PRIMARY KEY,name TEXT UNIQUE COLLATE NOCASE NOT NULL,version INTEGER NOT NULL,body TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS subflows(name TEXT PRIMARY KEY COLLATE NOCASE,version INTEGER NOT NULL,body TEXT);
          CREATE TABLE IF NOT EXISTS profiles(name TEXT PRIMARY KEY COLLATE NOCASE,version INTEGER NOT NULL,body TEXT);
          CREATE TABLE IF NOT EXISTS library_previous(kind TEXT NOT NULL,key TEXT NOT NULL,name TEXT NOT NULL,version INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(kind,key));
          CREATE TRIGGER IF NOT EXISTS remember_agent AFTER UPDATE ON agents BEGIN
            DELETE FROM library_previous WHERE kind='agent' AND key=OLD.id;
            INSERT INTO library_previous VALUES('agent',OLD.id,OLD.name,NEW.version,OLD.body);
          END;
          CREATE TRIGGER IF NOT EXISTS forget_agent AFTER DELETE ON agents BEGIN
            DELETE FROM library_previous WHERE kind='agent' AND key=OLD.id;
          END;
          CREATE TRIGGER IF NOT EXISTS remember_step AFTER UPDATE ON profiles BEGIN
            DELETE FROM library_previous WHERE kind='savedStep' AND key=OLD.name;
            INSERT INTO library_previous SELECT 'savedStep',OLD.name,OLD.name,NEW.version,OLD.body WHERE OLD.body IS NOT NULL AND NEW.body IS NOT NULL;
          END;
          CREATE TABLE IF NOT EXISTS assignments(run INTEGER PRIMARY KEY,kind TEXT NOT NULL,question TEXT NOT NULL,version INTEGER,step TEXT,context TEXT);
          CREATE TABLE IF NOT EXISTS problems(repo TEXT,code TEXT,detail TEXT,run INTEGER REFERENCES runs,hits INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(repo,code));
          CREATE TABLE IF NOT EXISTS commands(run INTEGER PRIMARY KEY,setup INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS devices(device TEXT PRIMARY KEY, name TEXT NOT NULL, repo TEXT REFERENCES projects, role TEXT NOT NULL, digest BLOB UNIQUE NOT NULL, pending INTEGER NOT NULL, expires INTEGER NOT NULL, revoked INTEGER);
          CREATE TABLE IF NOT EXISTS desktop(id INTEGER PRIMARY KEY CHECK(id=1), device TEXT NOT NULL UNIQUE REFERENCES devices, profile TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS manual_chains(
            run INTEGER PRIMARY KEY REFERENCES runs, root INTEGER NOT NULL REFERENCES runs,
            device TEXT NOT NULL REFERENCES devices, base TEXT NOT NULL, accounts TEXT,
            CHECK ((run=root)=(accounts IS NOT NULL)));
          CREATE INDEX IF NOT EXISTS manual_root ON manual_chains(root);
          CREATE TRIGGER IF NOT EXISTS cancel_manual_chains AFTER UPDATE OF revoked ON devices WHEN NEW.revoked IS NOT NULL BEGIN
            UPDATE runs SET state='Cancelled',updated=unixepoch(),result='The device that started this test lost access.'
              WHERE id IN (SELECT run FROM manual_chains WHERE device=NEW.device)
                AND state IN ('Queued','Preparing','Reviewing','Awaiting approval','Waiting','Interrupted','Blocked');
          END;
          CREATE TABLE IF NOT EXISTS scopes(repo TEXT REFERENCES projects, revision INTEGER, excluded TEXT NOT NULL, PRIMARY KEY(repo,revision));
          CREATE TABLE IF NOT EXISTS approvals(run INTEGER PRIMARY KEY REFERENCES runs,device TEXT NOT NULL,sha TEXT NOT NULL,answer INTEGER NOT NULL,created INTEGER DEFAULT(unixepoch()));
          CREATE TABLE IF NOT EXISTS workflows(repo TEXT REFERENCES projects,version INTEGER,body TEXT NOT NULL,PRIMARY KEY(repo,version));
          CREATE TABLE IF NOT EXISTS reviewed_flows(
            repo TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(repo,version),
            FOREIGN KEY(repo,version) REFERENCES workflows(repo,version));
          CREATE TABLE IF NOT EXISTS notices(run INTEGER PRIMARY KEY,team TEXT NOT NULL,member TEXT NOT NULL,marker TEXT UNIQUE,channel TEXT,ts TEXT,bot TEXT,missing INTEGER DEFAULT 0);
          CREATE TABLE IF NOT EXISTS slack_status(id INTEGER PRIMARY KEY,state TEXT,team TEXT);
          CREATE TABLE IF NOT EXISTS slack_code(team TEXT,channel TEXT,PRIMARY KEY(team,channel));
          CREATE TABLE IF NOT EXISTS slack_names(id TEXT PRIMARY KEY,name TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS slack_links(repo TEXT REFERENCES projects,team TEXT,channel TEXT,requesters TEXT,approvers TEXT,prompt TEXT,enabled INTEGER,oldest INTEGER DEFAULT(unixepoch()),PRIMARY KEY(team,channel));
          CREATE TABLE IF NOT EXISTS requests(id INTEGER PRIMARY KEY AUTOINCREMENT,repo TEXT REFERENCES projects,team TEXT,channel TEXT,thread TEXT,author TEXT,prompt TEXT,state TEXT,revision INTEGER DEFAULT 0,UNIQUE(team,channel,thread));
          CREATE TABLE IF NOT EXISTS request_work(request INTEGER PRIMARY KEY REFERENCES requests,answer INTEGER NOT NULL,state TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS request_notes(id INTEGER PRIMARY KEY,request INTEGER NOT NULL REFERENCES requests,run INTEGER REFERENCES runs,kind TEXT NOT NULL,body TEXT NOT NULL,
            marker TEXT UNIQUE NOT NULL,delivery TEXT NOT NULL DEFAULT 'Pending',due INTEGER NOT NULL DEFAULT(unixepoch()),tries INTEGER NOT NULL DEFAULT 0,sender TEXT,ts TEXT,closed INTEGER NOT NULL DEFAULT 0,
            created INTEGER NOT NULL DEFAULT(unixepoch()),UNIQUE(run,kind));
          CREATE INDEX IF NOT EXISTS request_runs ON runs(number) WHERE number<0;
          CREATE TABLE IF NOT EXISTS request_activity(request INTEGER PRIMARY KEY REFERENCES requests,touched INTEGER DEFAULT(unixepoch()));
          CREATE TABLE IF NOT EXISTS request_steps(id INTEGER PRIMARY KEY,request INTEGER NOT NULL REFERENCES requests,revision INTEGER NOT NULL,kind TEXT NOT NULL,title TEXT NOT NULL,body TEXT,ok INTEGER,created INTEGER NOT NULL DEFAULT(unixepoch()),finished INTEGER);
          CREATE INDEX IF NOT EXISTS request_step_turns ON request_steps(request,revision);
          CREATE TABLE IF NOT EXISTS request_retries(request INTEGER REFERENCES requests,revision INTEGER,device TEXT,resend INTEGER,created INTEGER DEFAULT(unixepoch()));
          CREATE TABLE IF NOT EXISTS responders(team TEXT,channel TEXT,after_id INTEGER,PRIMARY KEY(team,channel));
          CREATE TABLE IF NOT EXISTS replies(request INTEGER REFERENCES requests,revision INTEGER,kind TEXT,body TEXT,marker TEXT UNIQUE,delivery TEXT,ts TEXT,actor TEXT,decision TEXT,sender TEXT,refresh INTEGER DEFAULT 0,blocks TEXT,PRIMARY KEY(request,revision));
          CREATE TABLE IF NOT EXISTS request_messages(id INTEGER PRIMARY KEY,request INTEGER REFERENCES requests,team TEXT,event TEXT,ts TEXT,author TEXT,body TEXT,UNIQUE(team,event),UNIQUE(request,ts));
          -- Earlier versions published from the server. `published` reads what they left.
          CREATE TABLE IF NOT EXISTS proposals(run INTEGER PRIMARY KEY REFERENCES runs,repo TEXT,number INTEGER,sha TEXT,branch TEXT UNIQUE,target TEXT,stage TEXT,tip TEXT,remote INTEGER,digest TEXT,UNIQUE(repo,number,sha));
          CREATE TABLE IF NOT EXISTS drafts(run INTEGER PRIMARY KEY REFERENCES runs,body TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS step_outputs(run INTEGER PRIMARY KEY REFERENCES runs, data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS first_trials(run INTEGER PRIMARY KEY REFERENCES runs,repo TEXT NOT NULL,digest TEXT NOT NULL,answer INTEGER,device TEXT,accepted INTEGER);
          -- Projects whose first results nobody reviews any more.
          CREATE TABLE IF NOT EXISTS always_accept(repo TEXT PRIMARY KEY REFERENCES projects,device TEXT NOT NULL,created INTEGER NOT NULL DEFAULT(unixepoch()));
          -- Approval steps that go on with Yes. A changed question is asked again.
          CREATE TABLE IF NOT EXISTS always_approve(repo TEXT REFERENCES projects,step TEXT,question TEXT NOT NULL,device TEXT NOT NULL,created INTEGER NOT NULL DEFAULT(unixepoch()),PRIMARY KEY(repo,step));
          CREATE TABLE IF NOT EXISTS trial_recipients(run INTEGER PRIMARY KEY REFERENCES first_trials,contact INTEGER NOT NULL);
          CREATE INDEX IF NOT EXISTS first_trials_key ON first_trials(repo,digest,accepted);
          CREATE TABLE IF NOT EXISTS bindings(run INTEGER PRIMARY KEY REFERENCES runs,workflow INTEGER NOT NULL,parent INTEGER UNIQUE REFERENCES runs,step TEXT NOT NULL,answer INTEGER);
          CREATE TABLE IF NOT EXISTS parallel_branches(
              fork INTEGER NOT NULL REFERENCES runs,branch TEXT NOT NULL,
              root INTEGER NOT NULL UNIQUE REFERENCES runs,tip INTEGER NOT NULL UNIQUE REFERENCES runs,
              PRIMARY KEY(fork,branch),CHECK(fork<root AND root<=tip));
          -- A stopped branch invalidates its waiting barriers and siblings,
          -- including nested groups. Completed history is never rewritten.
          CREATE TRIGGER IF NOT EXISTS stop_parallel AFTER UPDATE OF state ON runs
          WHEN NEW.state IN ('Cancelled','Superseded') AND OLD.state<>NEW.state
            AND EXISTS(SELECT 1 FROM parallel_branches WHERE tip=NEW.id OR fork=NEW.id)
          BEGIN
            UPDATE runs SET state=NEW.state,updated=unixepoch(),
                result=CASE NEW.state WHEN 'Cancelled' THEN 'Parallel work cancelled.'
                       ELSE 'The parallel workflow is no longer current.' END
              WHERE id IN (WITH RECURSIVE linked(id) AS (
                SELECT NEW.id
                UNION SELECT p.fork FROM parallel_branches p JOIN linked ON p.tip=linked.id
                UNION SELECT p.tip FROM parallel_branches p JOIN linked ON p.fork=linked.id
              ) SELECT id FROM linked)
              AND state IN ('Queued','Preparing','Reviewing','Waiting','Trial ready','Awaiting approval','Blocked','Interrupted');
            DELETE FROM problems WHERE run IN (
              SELECT id FROM runs WHERE repo=NEW.repo AND number=NEW.number AND state IN ('Cancelled','Superseded')
              AND EXISTS(SELECT 1 FROM parallel_branches WHERE tip=id OR fork=id));
          END;
          CREATE TABLE IF NOT EXISTS run_scope(run INTEGER PRIMARY KEY REFERENCES runs, revision INTEGER, author TEXT);
          CREATE TABLE IF NOT EXISTS policies(repo TEXT PRIMARY KEY,enabled INTEGER NOT NULL,version INTEGER NOT NULL DEFAULT 1,seeded INTEGER NOT NULL DEFAULT 0,error TEXT);
          CREATE TABLE IF NOT EXISTS seen(repo TEXT,number INTEGER,sha TEXT, PRIMARY KEY(repo,number,sha));
          CREATE TABLE IF NOT EXISTS automatic(run INTEGER PRIMARY KEY,base TEXT NOT NULL,version INTEGER NOT NULL,publish INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS workspace_changes(device TEXT NOT NULL,kind TEXT NOT NULL,target TEXT NOT NULL,version INTEGER NOT NULL,created INTEGER NOT NULL DEFAULT(unixepoch()));
          CREATE TABLE IF NOT EXISTS assistant_changes(device TEXT NOT NULL,repo TEXT NOT NULL REFERENCES projects,kind TEXT NOT NULL,target TEXT NOT NULL,version INTEGER,created INTEGER NOT NULL DEFAULT(unixepoch()));
          CREATE TABLE IF NOT EXISTS assistant_chats(thread TEXT PRIMARY KEY,owner TEXT NOT NULL,repo TEXT NOT NULL,session TEXT,updated INTEGER NOT NULL DEFAULT(unixepoch()),UNIQUE(owner,repo));
          CREATE TABLE IF NOT EXISTS assistant_messages(id INTEGER PRIMARY KEY,thread TEXT NOT NULL REFERENCES assistant_chats ON DELETE CASCADE,message TEXT NOT NULL,reply TEXT NOT NULL,shared TEXT,diagnostics INTEGER NOT NULL,created INTEGER NOT NULL DEFAULT(unixepoch()));
          CREATE INDEX IF NOT EXISTS assistant_message_thread ON assistant_messages(thread);
          CREATE TABLE IF NOT EXISTS assistant_steps(id INTEGER PRIMARY KEY,turn TEXT NOT NULL,kind TEXT NOT NULL,title TEXT NOT NULL,body TEXT,ok INTEGER,created INTEGER NOT NULL DEFAULT(unixepoch()),finished INTEGER);
          CREATE INDEX IF NOT EXISTS assistant_step_turn ON assistant_steps(turn);
          CREATE TRIGGER IF NOT EXISTS forget_chats AFTER UPDATE OF revoked ON devices WHEN NEW.revoked IS NOT NULL BEGIN
            DELETE FROM assistant_chats WHERE owner=coalesce((SELECT profile FROM desktop WHERE device=NEW.device),NEW.device);
          END;
          CREATE TABLE IF NOT EXISTS connection_log(device TEXT,key TEXT,removed INTEGER,created INTEGER DEFAULT(unixepoch()));
          CREATE TABLE IF NOT EXISTS senders(run INTEGER PRIMARY KEY REFERENCES runs,actor INTEGER NOT NULL);
          DROP VIEW IF EXISTS step_info;
          CREATE VIEW step_info AS SELECT b.run AS run_id,b.workflow,b.step,json_extract(j.value,'$.type') AS type,json_extract(j.value,'$.name') AS label,coalesce(json_extract(j.value,'$.pushToBranch'),0) AS push,json_extract(j.value,'$.labels') AS labels FROM bindings b JOIN runs r ON r.id=b.run JOIN workflows w ON w.repo=r.repo AND w.version=b.workflow JOIN json_each(w.body,'$.steps') j ON json_extract(j.value,'$.id')=b.step;
          CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,run INTEGER,created INTEGER NOT NULL DEFAULT(unixepoch()));
          CREATE TRIGGER IF NOT EXISTS added AFTER INSERT ON runs BEGIN INSERT INTO events(run) VALUES(new.id); END;
          CREATE TRIGGER IF NOT EXISTS changed AFTER UPDATE ON runs BEGIN INSERT INTO events(run) VALUES(new.id); END;
          CREATE TABLE IF NOT EXISTS merge_watch(repo TEXT NOT NULL,branch TEXT NOT NULL,since INTEGER NOT NULL,PRIMARY KEY(repo,branch));
          CREATE TABLE IF NOT EXISTS merge_seen(repo TEXT,number INTEGER,sha TEXT,PRIMARY KEY(repo,number,sha));
          CREATE TABLE IF NOT EXISTS merged(run INTEGER PRIMARY KEY,branch TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS starts(run INTEGER PRIMARY KEY,branch TEXT NOT NULL,sha TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS run_branches(run INTEGER PRIMARY KEY,head TEXT NOT NULL,base TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS checks(run INTEGER PRIMARY KEY,due INTEGER NOT NULL,deadline INTEGER NOT NULL,trial_base TEXT);

          CREATE TABLE IF NOT EXISTS decisions(id INTEGER PRIMARY KEY,run INTEGER,decision TEXT,created INTEGER DEFAULT(unixepoch()));
          -- How long a run worked: its time in a working state, over every
          -- attempt. Time in the queue or waiting for a person is not counted.
          CREATE TABLE IF NOT EXISTS run_work(run INTEGER PRIMARY KEY,worked INTEGER NOT NULL DEFAULT 0,since INTEGER);
          CREATE TRIGGER IF NOT EXISTS work_started AFTER UPDATE OF state ON runs
          WHEN NEW.state IN ('Preparing','Reviewing','Sending') AND OLD.state NOT IN ('Preparing','Reviewing','Sending') BEGIN
            INSERT OR IGNORE INTO run_work(run) VALUES(NEW.id);
            UPDATE run_work SET since=unixepoch() WHERE run=NEW.id;
          END;
          CREATE TRIGGER IF NOT EXISTS work_stopped AFTER UPDATE OF state ON runs
          WHEN OLD.state IN ('Preparing','Reviewing','Sending') AND NEW.state NOT IN ('Preparing','Reviewing','Sending') BEGIN
            UPDATE run_work SET worked=worked+unixepoch()-since,since=NULL WHERE run=NEW.id AND since IS NOT NULL;
          END;
          -- Work that a restart interrupted ended with the last recorded event.
          -- The time the server was down is not work.
          UPDATE run_work SET worked=worked+max(0,coalesce((SELECT created FROM events ORDER BY seq DESC LIMIT 1),since)-since),since=NULL WHERE since IS NOT NULL;
          UPDATE runs SET state='Waiting' WHERE state IN ('Preparing','Reviewing') AND id IN(SELECT run FROM checks);
          -- Other work that the restart interrupted starts again by itself. A
          -- task reads the newest commit, as when a person retries it.
          UPDATE runs SET state='Queued',result=NULL,updated=unixepoch(),
              sha=CASE WHEN id IN(SELECT run FROM assignments) THEN NULL ELSE sha END
            WHERE state IN ('Preparing','Reviewing');")?;
        db.execute_batch(
            "BEGIN IMMEDIATE;
          PRAGMA user_version=1;
          CREATE TABLE IF NOT EXISTS runner_metrics(name TEXT PRIMARY KEY);
          -- Earlier versions previewed commands without network access. Such a
          -- result must not decide a workflow, so run those commands again.
          UPDATE runs SET state='Queued',result=NULL WHERE state='Trial ready'
            AND id IN(SELECT run_id FROM step_info WHERE type='command')
            AND NOT EXISTS(SELECT 1 FROM runner_metrics WHERE name='online-commands');
          INSERT OR IGNORE INTO runner_metrics VALUES('online-commands');
          COMMIT;",
        )?;
        // Earlier versions ran jobs in a virtual machine per project.
        if db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='runners')",
            [],
            |r| r.get::<_, bool>(0),
        )? {
            db.execute_batch(include_str!("runner/migrate.sql"))?;
        }
        // Earlier versions had a switch for publication next to automation.
        // With it off, agents wrote nothing to GitHub and no message went to
        // Slack. Automation alone decides that now, so nothing starts to write
        // by an update: it is turned on again by hand there.
        if db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('projects') WHERE name='publish')",
            [],
            |r| r.get::<_, bool>(0),
        )? {
            db.execute_batch(include_str!("publication.sql"))?;
        }
        db.execute_batch(crate::runner::TABLES)?;
        db.execute_batch(&crate::runner::REPAIRS.concat())?;
        db.execute_batch(crate::assistant::advice::TABLES)?;
        if db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='environments')",
            [],
            |r| r.get::<_, bool>(0),
        )? {
            db.execute_batch(include_str!("runner/checks.sql"))?;
        }
        db.execute_batch(crate::computers::TABLES)?;
        // Earlier versions did not know how and where a computer runs its jobs.
        if !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('computers') WHERE name='way')",
            [],
            |r| r.get::<_, bool>(0),
        )? {
            db.execute_batch(
                "BEGIN IMMEDIATE;
                ALTER TABLE computers ADD COLUMN way TEXT;
                ALTER TABLE computers ADD COLUMN folder TEXT;
                COMMIT;",
            )?;
        }
        // Nor which agents it has.
        if !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('computers') WHERE name='agents')",
            [],
            |r| r.get::<_, bool>(0),
        )? {
            db.execute_batch("ALTER TABLE computers ADD COLUMN agents TEXT")?;
        }
        // Nor the ways that it has to run jobs.
        if !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('computers') WHERE name='ways')",
            [],
            |r| r.get::<_, bool>(0),
        )? {
            db.execute_batch("ALTER TABLE computers ADD COLUMN ways TEXT")?;
        }
        db.execute_batch(crate::computers::ways::TABLES)?;
        db.execute_batch(crate::feeds::TABLES)?;
        // Earlier versions sent every reply as plain words.
        if !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('replies') WHERE name='blocks')",
            [],
            |r| r.get::<_, bool>(0),
        )? {
            db.execute_batch("ALTER TABLE replies ADD COLUMN blocks TEXT")?;
        }
        db.execute_batch(crate::workflow::triggers::TABLES)?;
        db.execute_batch(crate::published::TABLES)?;
        db.execute_batch(crate::agents::TABLES)?;
        db.execute_batch(crate::projects::TABLES)?;
        crate::agents::supply(&db, &crate::integrations::Integration::connected())?;
        crate::agents::settle(&db)?;
        crate::slack::people::install(&db)?;
        crate::developers::install(&db)?;
        db.execute_batch(crate::skipped::TABLES)?;
        crate::api::updates::install(&db)?;
        // Older MergeYard installations tracked just one branch per repository.
        // Preserve the exact cursor, without rereading history on first startup.
        if db.query_row(
            "SELECT pk=0 FROM pragma_table_info('merge_watch') WHERE name='branch'",
            [],
            |r| r.get::<_, bool>(0),
        )? {
            db.execute_batch("BEGIN IMMEDIATE;
                ALTER TABLE merge_watch RENAME TO single_merge_watch;
                CREATE TABLE merge_watch(repo TEXT NOT NULL,branch TEXT NOT NULL,since INTEGER NOT NULL,PRIMARY KEY(repo,branch));
                INSERT INTO merge_watch SELECT repo,branch,since FROM single_merge_watch;
                DROP TABLE single_merge_watch;
                COMMIT;")?;
        }
        crate::problems::install(&db)?;
        crate::slack::notify::uncertain(&db, None)?;
        Self::with_readers(db)
    }
    pub fn enqueue(&self, trial: &Trial) -> Result<Option<i64>> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        tx.execute(
            "INSERT OR IGNORE INTO projects(repo) SELECT ?1 WHERE NOT EXISTS(SELECT 1 FROM projects WHERE repo=?1 COLLATE NOCASE)",
            [&trial.repo],
        )?;
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE repo=?)",
            [&trial.repo],
            |r| r.get::<_, bool>(0),
        )? {
            return Ok(None);
        }
        let created = tx.execute(
            "INSERT OR IGNORE INTO runs(repo,number,request,state) VALUES(?,?,?,'Queued')",
            params![trial.repo, trial.number, trial.key],
        )?;
        let id = tx
            .query_row(
                "SELECT id FROM runs WHERE repo=? AND number=? AND request=? AND id NOT IN(SELECT run FROM bindings UNION SELECT run FROM commands WHERE run NOT IN (SELECT run FROM asks) UNION SELECT run FROM automatic UNION SELECT run FROM assignments)",
                params![trial.repo, trial.number, trial.key],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(id) = id {
            if created == 1 {
                Self::ask_in(&tx, id)?;
            }
            tx.commit()?
        }
        Ok(id)
    }
    pub fn claim(&self) -> Result<Option<Job>> {
        self.0
            .lock()
            .unwrap()
            .query_row(
                "UPDATE runs SET state='Preparing',updated=unixepoch() WHERE id=(
                SELECT id FROM runs WHERE (state='Queued' OR
                    (state='Waiting' AND id IN (SELECT run FROM checks WHERE due<=unixepoch())))
                AND id NOT IN (SELECT run FROM commands)
                ORDER BY id LIMIT 1
            ) RETURNING id,repo,number",
                [],
                |r| {
                    Ok(Job {
                        id: r.get(0)?,
                        repo: r.get(1)?,
                        number: r.get(2)?,
                    })
                },
            )
            .optional()
    }
    pub fn pin(&self, id: i64, sha: &str, title: &str, base: &str) -> Result<bool> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        tx.execute("UPDATE checks SET trial_base=? WHERE run=? AND trial_base IS NULL AND run NOT IN (SELECT run FROM automatic)",params![base,id])?;
        let pinned=tx.execute("UPDATE runs SET sha=?1,title=?2,state='Reviewing',updated=unixepoch() WHERE id=?3 AND state='Preparing' AND (sha IS NULL OR (sha=?1 AND (EXISTS(SELECT 1 FROM automatic WHERE run=id AND base=?4) OR EXISTS(SELECT 1 FROM manual_chains WHERE run=id AND base=?4) OR EXISTS(SELECT 1 FROM checks WHERE run=id AND trial_base=?4))))",params![sha,title,id,base])?==1;
        if pinned {
            tx.commit()?;
        }
        Ok(pinned)
    }
    pub(crate) const STATUS_ERROR: &'static str =
        "Cannot verify run status. Check database access before retrying.";

    pub fn active(&self, id: i64) -> Result<bool> {
        use rusqlite::ErrorCode::{DatabaseBusy, DatabaseLocked};
        let check = |db: &Connection| {
            db.prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM runs WHERE id=? AND state IN ('Preparing','Reviewing','Sending'))",
            )?
            .query_row([id], |row| row.get(0))
        };
        match self.read(check) {
            // After a transient WAL lock, confirm the state once on the serialized
            // writer. A failed check is neither cancellation nor permission to run.
            Err(e) if matches!(e.sqlite_error_code(), Some(DatabaseBusy | DatabaseLocked)) => {
                check(&self.0.lock().unwrap())
            }
            result => result,
        }
    }

    pub async fn wait_until_inactive(&self, id: i64, interval: std::time::Duration) -> Result<()> {
        while self.active(id)? {
            tokio::time::sleep(interval).await;
        }
        Ok(())
    }
    pub fn cancel(&self, id: i64) -> Result<bool> {
        Self::cancel_in(&self.0.lock().unwrap(), id)
    }
    pub(crate) fn cancel_in(db: &Connection, id: i64) -> Result<bool> {
        if let Some(root) = db
            .query_row("SELECT root FROM manual_chains WHERE run=?", [id], |r| {
                r.get::<_, i64>(0)
            })
            .optional()?
        {
            return Ok(db.execute("UPDATE runs SET state='Cancelled',updated=unixepoch(),result='Workflow trial cancelled.'
                WHERE id IN (SELECT run FROM manual_chains WHERE root=?)
                AND state IN ('Queued','Preparing','Reviewing','Awaiting approval','Waiting','Interrupted','Blocked')", [root])? > 0);
        }
        Ok(db.execute("UPDATE runs SET state='Cancelled',updated=unixepoch(),
                result=CASE WHEN state IN ('Queued','Preparing','Reviewing') THEN 'Cancelled by an administrator.' ELSE result END
                WHERE id=? AND (state IN ('Queued','Preparing','Reviewing','Awaiting approval','Waiting','Trial ready')
                  OR (state IN ('Blocked','Interrupted') AND EXISTS(
                    SELECT 1 FROM parallel_branches WHERE fork=id OR tip=id)))",[id])?==1)
    }
    pub fn finish(
        &self,
        job: &Job,
        outcome: std::result::Result<String, (&str, &str)>,
    ) -> Result<()> {
        self.complete(job, outcome.map(|text| (text, true).into()))
    }
    pub fn complete(
        &self,
        job: &Job,
        outcome: std::result::Result<Decision, (&str, &str)>,
    ) -> Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let (state, result) = match &outcome {
            Ok(decision) => ("Done", decision.report.as_str()),
            Err((_, detail)) => ("Blocked", *detail),
        };
        if tx.execute("UPDATE runs SET state=?,result=?,updated=unixepoch() WHERE id=? AND state IN ('Preparing','Reviewing')",params![state,result,job.id])?==0{return Ok(())}
        let manual = crate::workflow::manual::owner(&tx, job.id)?;
        if let Some(device) = &manual
            && crate::changes::verify_admin(&tx, device).is_err()
        {
            tx.execute("UPDATE runs SET state='Interrupted',result='The device that started this test lost access.' WHERE id=?", [job.id])?;
            return tx.commit();
        }
        if let Ok(decision) = &outcome {
            let answer = decision.answer;
            if !decision.data.is_empty() {
                tx.execute(
                    "INSERT INTO step_outputs(run,data) VALUES(?,?)",
                    params![job.id, serde_json::to_string(&decision.data).unwrap()],
                )?;
            }
            // A standalone trial has no execution chain to read its inputs from.
            tx.execute("UPDATE runs SET result=?2||char(10)||result WHERE id=?1
                AND NOT EXISTS(SELECT 1 FROM automatic WHERE run=?1)
                AND NOT EXISTS(SELECT 1 FROM manual_chains WHERE run=?1)
                AND EXISTS(SELECT 1 FROM bindings b JOIN workflows w ON w.repo=runs.repo AND b.workflow=w.version
                    JOIN json_each(w.body,'$.steps') s ON json_extract(s.value,'$.id')=b.step
                    WHERE b.run=?1 AND json_array_length(s.value,'$.inputs')>0)",
                params![job.id, "This test ran without the selected previous results."])?;
            if crate::workflow::trials::hold(&tx, job, answer)? {
                tx.execute("UPDATE runs SET state='Trial ready' WHERE id=?", [job.id])?;
            } else {
                crate::workflow::trials::release(&tx, job, answer)?;
            }
        }
        // A manual trial reports its own failure on the run. Its result must
        // never replace or clear an existing monitoring problem on this PR.
        if manual.is_some() {
            if matches!(outcome, Err(("stale", _))) {
                tx.execute("UPDATE runs SET state='Superseded' WHERE id=?", [job.id])?;
            }
            return tx.commit();
        }
        let standalone = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM assignments WHERE run=?)",
            [job.id],
            |r| r.get::<_, bool>(0),
        )?;
        if let Err((code, detail)) = outcome {
            if code=="stale" && tx.execute("UPDATE runs SET state='Superseded' WHERE id=? AND id IN (SELECT run FROM automatic)",[job.id])?>0{return tx.commit()}
            let key = if standalone {
                format!("assignment-{}", job.id)
            } else if tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM parallel_branches WHERE tip=?)",
                [job.id],
                |r| r.get(0),
            )? {
                format!("{code}-{}-run-{}", job.subject(), job.id)
            } else {
                format!("{code}-{}", job.subject())
            };
            tx.execute("INSERT INTO problems(repo,code,detail,run) VALUES(?,?,?,?) ON CONFLICT(repo,code) DO UPDATE SET hits=hits+1,run=excluded.run,detail=excluded.detail",params![job.repo,key,detail,job.id])?;
        } else if !standalone {
            tx.execute("DELETE FROM problems WHERE repo=? AND code NOT LIKE 'subscription-%' AND code NOT LIKE 'assignment-%' AND code NOT LIKE 'fix-limit-%' AND code NOT LIKE 'notice-%' AND code NOT LIKE 'unlinked-%' AND code NOT LIKE 'advice-%' AND run IN (SELECT id FROM runs WHERE number=? AND id<=?
              AND NOT (state='Blocked' AND EXISTS(SELECT 1 FROM parallel_branches WHERE tip=id OR fork=id))
              AND (id IN (SELECT run FROM commands))=(? IN (SELECT run FROM commands)))",params![job.repo,job.number,job.id,job.id])?;
        }
        tx.commit()
    }
    pub fn cursor(&self) -> Result<i64> {
        self.read(|db| {
            db.prepare_cached("SELECT coalesce(max(seq),0) FROM events")?
                .query_row([], |r| r.get(0))
        })
    }
    #[cfg(test)]
    pub(crate) fn snapshot(&self, viewer_repo: Option<&str>) -> Result<serde_json::Value> {
        self.read(|db| crate::api::view::dashboard(db, viewer_repo, None, crate::api::view::WINDOW))
    }
}

#[cfg(test)]
mod id_tests {
    use super::*;

    #[test]
    fn an_earlier_database_keeps_its_rows_and_gives_no_id_out_twice() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE projects(repo TEXT PRIMARY KEY);
             CREATE TABLE runs(id INTEGER PRIMARY KEY, repo TEXT NOT NULL REFERENCES projects, number INTEGER NOT NULL, request TEXT UNIQUE NOT NULL, sha TEXT, title TEXT, state TEXT NOT NULL, result TEXT, created INTEGER NOT NULL DEFAULT(unixepoch()), updated INTEGER NOT NULL DEFAULT(unixepoch()));
             CREATE TABLE requests(id INTEGER PRIMARY KEY,repo TEXT REFERENCES projects,team TEXT,channel TEXT,thread TEXT,author TEXT,prompt TEXT,state TEXT,revision INTEGER DEFAULT 0,UNIQUE(team,channel,thread));
             CREATE TABLE approvals(run INTEGER PRIMARY KEY REFERENCES runs,device TEXT NOT NULL,sha TEXT NOT NULL,answer INTEGER NOT NULL,created INTEGER DEFAULT(unixepoch()));
             CREATE VIEW earlier AS SELECT id FROM runs;
             INSERT INTO projects VALUES('org/a');
             INSERT INTO runs(id,repo,number,request,state,title) VALUES(4,'org/a',1,'one','Done','Kept'),(9,'org/a',2,'two','Done',NULL);
             INSERT INTO requests(id,repo,thread) VALUES(7,'org/a','1.0');
             INSERT INTO approvals(run,device,sha,answer) VALUES(4,'d','s',1);",
        )
        .unwrap();
        let store = Store::init(db).unwrap();
        let db = store.0.lock().unwrap();
        db.execute_batch(
            "DELETE FROM runs WHERE id=9; DELETE FROM requests;
             INSERT INTO runs(repo,number,request,state) VALUES('org/a',3,'three','Queued');
             INSERT INTO requests(repo,thread) VALUES('org/a','2.0');",
        )
        .unwrap();
        let found: (String, i64) = db
            .query_row(
                "SELECT (SELECT group_concat(id||coalesce(title,'')) FROM runs),(SELECT id FROM requests)",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(found, ("4Kept,10".into(), 8));
        // The references to the table hold, and its triggers are there again.
        assert!(db.execute("DELETE FROM runs WHERE id=4", []).is_err());
        let events = "SELECT count(*) FROM events WHERE run=10";
        let events: i64 = db.query_row(events, [], |r| r.get(0)).unwrap();
        assert!(events > 0);
    }
}

#[cfg(test)]
mod step_type_tests {
    use super::*;
    #[test]
    fn stored_steps_are_upgraded_once_and_keep_everything_else() {
        let db = Connection::open_in_memory().unwrap();
        let step = r#"{"id":"a","agent":"read","name":"The \"agent\":\"read\" step","publish":true,"outputs":{"agent":"string"}}"#;
        let flow = format!(
            r#"{{"entry":"a","steps":[{step},{{"id":"b","agent":"wait","delayMinutes":3}},{{"id":"c","agent":"dotnet","project":"src/a.csproj","instructions":"","origin":{{"linked":true,"name":"T","version":1}}}}]}}"#
        );
        db.execute_batch(
            "CREATE TABLE workflows(body TEXT); CREATE TABLE subflows(body TEXT);
             CREATE TABLE profiles(body TEXT); CREATE TABLE library_previous(body TEXT);
             INSERT INTO subflows VALUES(NULL),('unreadable');
             INSERT INTO library_previous VALUES('{\"model\":\"m\"}');",
        )
        .unwrap();
        db.execute("INSERT INTO workflows VALUES(?)", [&flow])
            .unwrap();
        db.execute("INSERT INTO profiles VALUES(?)", [step])
            .unwrap();
        // The second start finds nothing to do.
        for _ in 0..2 {
            upgrade_steps(&db).unwrap();
            let body = |table: &str| -> serde_json::Value {
                let text: String = db
                    .query_row(&format!("SELECT body FROM {table}"), [], |r| r.get(0))
                    .unwrap();
                serde_json::from_str(&text).unwrap()
            };
            let named = serde_json::json!({"id":"a","type":"read","name":"The \"agent\":\"read\" step",
                "publish":true,"outputs":{"agent":"string"}});
            assert_eq!(body("profiles"), named);
            assert_eq!(
                body("workflows"),
                serde_json::json!({"entry":"a","steps":[named,{"id":"b","type":"wait","delayMinutes":3},{"id":"c","type":"command","instructions":"dotnet build 'src/a.csproj' || exit 1\ndotnet test 'src/a.csproj' --no-build || exit 10"}]})
            );
            assert_eq!(body("library_previous"), serde_json::json!({"model":"m"}));
        }
    }
}

#[cfg(test)]
mod work_tests {
    use super::*;

    const RUN: &str = "INSERT INTO projects(repo) VALUES('org/a');
         INSERT INTO runs(id,repo,number,request,state) VALUES(1,'org/a',1,'one','Queued');";
    fn work(db: &Connection) -> (i64, Option<i64>) {
        db.query_row("SELECT worked,since FROM run_work WHERE run=1", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap()
    }
    fn state(db: &Connection, state: &str) {
        db.execute("UPDATE runs SET state=? WHERE id=1", [state])
            .unwrap();
    }

    #[test]
    fn a_run_counts_the_time_it_worked_over_every_attempt() {
        let store = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        {
            let db = store.0.lock().unwrap();
            db.execute_batch(RUN).unwrap();
            state(&db, "Preparing");
            db.execute("UPDATE run_work SET since=unixepoch()-90", [])
                .unwrap();
            let began = work(&db).1;
            // The next working state continues the same stretch of work.
            state(&db, "Reviewing");
            assert_eq!(work(&db), (0, began));
        }
        let run = &store.snapshot(None).unwrap()["runs"][0];
        assert_eq!(run["worked"], 0);
        assert!(run["workingSince"].is_i64());

        let db = store.0.lock().unwrap();
        state(&db, "Awaiting approval");
        let (first, since) = work(&db);
        assert!((90..93).contains(&first) && since.is_none());
        // Waiting for a person and for a free computer adds nothing.
        state(&db, "Queued");
        assert_eq!(work(&db), (first, None));
        state(&db, "Preparing");
        db.execute("UPDATE run_work SET since=unixepoch()-30", [])
            .unwrap();
        state(&db, "Done");
        let (both, since) = work(&db);
        assert!((first + 30..first + 33).contains(&both) && since.is_none());
    }

    #[test]
    fn a_request_counts_each_answer_of_its_agent() {
        let store = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        let db = store.0.lock().unwrap();
        db.execute_batch(
            "INSERT INTO projects(repo) VALUES('org/a');
             INSERT INTO requests(id,repo,team,channel,thread,author,prompt,state,revision)
                VALUES(1,'org/a','T','C','1.0','U','','Received',2);
             INSERT INTO request_activity(request,touched) VALUES(1,700);
             INSERT INTO request_steps(request,revision,kind,title,created,finished) VALUES
                (1,1,'tool','a',100,110),(1,1,'tool','b',110,140),(1,2,'tool','c',705,NULL);",
        )
        .unwrap();
        drop(db);
        // The answer in progress counts from the arrival of its message.
        let request = &store.snapshot(None).unwrap()["requests"][0];
        assert_eq!(
            (&request["worked"], &request["workingSince"]),
            (&40.into(), &700.into())
        );
        store
            .0
            .lock()
            .unwrap()
            .execute_batch(
                "UPDATE request_steps SET finished=730 WHERE revision=2;
                 UPDATE requests SET state='Defined';",
            )
            .unwrap();
        let request = &store.snapshot(None).unwrap()["requests"][0];
        assert_eq!(
            (&request["worked"], &request["workingSince"]),
            (&65.into(), &Value::Null)
        );
    }

    #[test]
    fn work_that_a_restart_interrupted_starts_again() {
        let folder = std::env::temp_dir().join(format!("mergeyard-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&folder).unwrap();
        let open = || Store::init(Connection::open(folder.join("mergeyard.db")).unwrap()).unwrap();
        open()
            .0
            .lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO projects(repo) VALUES('org/repo');
                 INSERT INTO runs(id,repo,number,request,state,sha,result) VALUES
                   (1,'org/repo',1,'step','Preparing','a','Agent'),
                   (2,'org/repo',2,'review','Reviewing','a',NULL),
                   (3,'org/repo',3,'lost','Interrupted','a','The computer disconnected.'),
                   (4,'org/repo',4,'failed','Blocked','a','Failed');
                 INSERT INTO commands(run,setup) VALUES(1,0);",
            )
            .unwrap();
        let store = open();
        let db = store.0.lock().unwrap();
        let states: String = db
            .query_row(
                "SELECT group_concat(state||':'||coalesce(result,'')||':'||sha,'|') FROM (SELECT * FROM runs ORDER BY id)",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            states,
            "Queued::a|Queued::a|Interrupted:The computer disconnected.:a|Blocked:Failed:a"
        );
        drop(db);
        drop(store);
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn a_restart_does_not_count_the_time_the_server_was_down() {
        let folder = std::env::temp_dir().join(format!("mergeyard-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&folder).unwrap();
        let open = || Store::init(Connection::open(folder.join("mergeyard.db")).unwrap()).unwrap();
        {
            let store = open();
            let db = store.0.lock().unwrap();
            db.execute_batch(RUN).unwrap();
            state(&db, "Preparing");
            // It worked for 100 seconds. The server stopped 500 seconds ago.
            db.execute_batch(
                "UPDATE run_work SET since=unixepoch()-600;
                 UPDATE events SET created=unixepoch()-500 WHERE seq=(SELECT max(seq) FROM events);",
            )
            .unwrap();
        }
        let store = open();
        let db = store.0.lock().unwrap();
        assert_eq!(work(&db), (100, None));
        drop(db);
        drop(store);
        std::fs::remove_dir_all(&folder).unwrap();
    }
}
