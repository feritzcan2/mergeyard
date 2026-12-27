mod readers;
use crate::{platform, workflow::outputs::Decision};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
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
    pub number: u32,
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
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
          CREATE TABLE IF NOT EXISTS projects(repo TEXT PRIMARY KEY, publish INTEGER NOT NULL DEFAULT 0);
          CREATE TABLE IF NOT EXISTS runs(id INTEGER PRIMARY KEY, repo TEXT NOT NULL REFERENCES projects, number INTEGER NOT NULL, request TEXT UNIQUE NOT NULL, sha TEXT, title TEXT, state TEXT NOT NULL, result TEXT, created INTEGER NOT NULL DEFAULT(unixepoch()), updated INTEGER NOT NULL DEFAULT(unixepoch()));
          CREATE INDEX IF NOT EXISTS run_state ON runs(state);
          CREATE TABLE IF NOT EXISTS github_sync(repo TEXT PRIMARY KEY,success INTEGER);
          CREATE TABLE IF NOT EXISTS draft_policy(repo TEXT PRIMARY KEY REFERENCES projects,version INTEGER NOT NULL,paths TEXT);
          CREATE TRIGGER IF NOT EXISTS new_project_drafts AFTER INSERT ON projects BEGIN
            INSERT INTO draft_policy VALUES(new.repo,0,'[]'); END;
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
          CREATE TABLE IF NOT EXISTS runners(repo TEXT PRIMARY KEY,vm TEXT NOT NULL UNIQUE,state TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS retired(repo TEXT,vm TEXT,created INTEGER);
          CREATE TABLE IF NOT EXISTS limits(repo TEXT PRIMARY KEY,maximum INTEGER DEFAULT 3, peak INTEGER DEFAULT 0);
          CREATE TABLE IF NOT EXISTS runner_samples(id INTEGER PRIMARY KEY,vm TEXT NOT NULL,profile TEXT NOT NULL,peak INTEGER NOT NULL);
          CREATE INDEX IF NOT EXISTS samples_by_step ON runner_samples(vm,profile,id);
          CREATE TABLE IF NOT EXISTS limit_revisions(repo TEXT PRIMARY KEY,version INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS reservations(run INTEGER PRIMARY KEY,memory INTEGER NOT NULL,cpu INTEGER NOT NULL,exclusive INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS exclusive_jobs(run INTEGER PRIMARY KEY REFERENCES runs);
          CREATE TABLE IF NOT EXISTS docker_jobs(run INTEGER PRIMARY KEY);
          CREATE TABLE IF NOT EXISTS commands(run INTEGER PRIMARY KEY,setup INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS devices(device TEXT PRIMARY KEY, name TEXT NOT NULL, repo TEXT REFERENCES projects, role TEXT NOT NULL, digest BLOB UNIQUE NOT NULL, pending INTEGER NOT NULL, expires INTEGER NOT NULL, revoked INTEGER);
          CREATE TABLE IF NOT EXISTS desktop(id INTEGER PRIMARY KEY CHECK(id=1), device TEXT NOT NULL UNIQUE REFERENCES devices, profile TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS personal_runs(run INTEGER PRIMARY KEY REFERENCES runs, device TEXT NOT NULL REFERENCES devices, choice TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS manual_chains(
            run INTEGER PRIMARY KEY REFERENCES runs, root INTEGER NOT NULL REFERENCES runs,
            device TEXT NOT NULL REFERENCES devices, base TEXT NOT NULL, accounts TEXT,
            CHECK ((run=root)=(accounts IS NOT NULL)));
          CREATE INDEX IF NOT EXISTS manual_root ON manual_chains(root);
          CREATE TRIGGER IF NOT EXISTS cancel_manual_chains AFTER UPDATE OF revoked ON devices WHEN NEW.revoked IS NOT NULL BEGIN
            UPDATE runs SET state='Cancelled',updated=unixepoch(),result='The device that started this trial lost access.'
              WHERE id IN (SELECT run FROM manual_chains WHERE device=NEW.device)
                AND state IN ('Queued','Preparing','Reviewing','Awaiting approval','Waiting','Interrupted','Blocked');
          END;
          CREATE TABLE IF NOT EXISTS scopes(repo TEXT REFERENCES projects, revision INTEGER, excluded TEXT NOT NULL, PRIMARY KEY(repo,revision));
          CREATE TABLE IF NOT EXISTS approvals(run INTEGER PRIMARY KEY REFERENCES runs,device TEXT NOT NULL,sha TEXT NOT NULL,answer INTEGER NOT NULL,created INTEGER DEFAULT(unixepoch()));
          CREATE TABLE IF NOT EXISTS workflows(repo TEXT REFERENCES projects,version INTEGER,body TEXT NOT NULL,PRIMARY KEY(repo,version));
          CREATE TABLE IF NOT EXISTS reviewed_flows(
            repo TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(repo,version),
            FOREIGN KEY(repo,version) REFERENCES workflows(repo,version));
          CREATE TABLE IF NOT EXISTS contacts(id INTEGER PRIMARY KEY AUTOINCREMENT,repo TEXT NOT NULL REFERENCES projects,account INTEGER NOT NULL,login TEXT NOT NULL,team TEXT NOT NULL,member TEXT NOT NULL,UNIQUE(repo,account),UNIQUE(repo,login),UNIQUE(repo,team,member));
          CREATE TABLE IF NOT EXISTS notices(run INTEGER PRIMARY KEY,team TEXT NOT NULL,member TEXT NOT NULL,marker TEXT UNIQUE,channel TEXT,ts TEXT,bot TEXT,missing INTEGER DEFAULT 0);
          CREATE TABLE IF NOT EXISTS slack_status(id INTEGER PRIMARY KEY,state TEXT,team TEXT);
          CREATE TABLE IF NOT EXISTS slack_links(repo TEXT REFERENCES projects,team TEXT,channel TEXT,requesters TEXT,approvers TEXT,prompt TEXT,enabled INTEGER,oldest INTEGER DEFAULT(unixepoch()),PRIMARY KEY(team,channel));
          CREATE TABLE IF NOT EXISTS requests(id INTEGER PRIMARY KEY,repo TEXT REFERENCES projects,team TEXT,channel TEXT,thread TEXT,author TEXT,prompt TEXT,state TEXT,revision INTEGER DEFAULT 0,UNIQUE(team,channel,thread));
          CREATE TABLE IF NOT EXISTS request_activity(request INTEGER PRIMARY KEY REFERENCES requests,touched INTEGER DEFAULT(unixepoch()));
          CREATE TABLE IF NOT EXISTS request_retries(request INTEGER REFERENCES requests,revision INTEGER,device TEXT,resend INTEGER,created INTEGER DEFAULT(unixepoch()));
          CREATE TABLE IF NOT EXISTS responders(team TEXT,channel TEXT,after_id INTEGER,PRIMARY KEY(team,channel));
          CREATE TABLE IF NOT EXISTS replies(request INTEGER REFERENCES requests,revision INTEGER,kind TEXT,body TEXT,marker TEXT UNIQUE,delivery TEXT,ts TEXT,actor TEXT,decision TEXT,sender TEXT,refresh INTEGER DEFAULT 0,PRIMARY KEY(request,revision));
          CREATE TABLE IF NOT EXISTS request_messages(id INTEGER PRIMARY KEY,request INTEGER REFERENCES requests,team TEXT,event TEXT,ts TEXT,author TEXT,body TEXT,UNIQUE(team,event),UNIQUE(request,ts));
          CREATE TABLE IF NOT EXISTS proposals(run INTEGER PRIMARY KEY REFERENCES runs,repo TEXT,number INTEGER,sha TEXT,branch TEXT UNIQUE,target TEXT,stage TEXT,tip TEXT,remote INTEGER,digest TEXT,UNIQUE(repo,number,sha));
          CREATE TABLE IF NOT EXISTS drafts(run INTEGER PRIMARY KEY REFERENCES runs,body TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS step_outputs(run INTEGER PRIMARY KEY REFERENCES runs, data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS first_trials(run INTEGER PRIMARY KEY REFERENCES runs,repo TEXT NOT NULL,digest TEXT NOT NULL,answer INTEGER,device TEXT,accepted INTEGER);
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
          CREATE TABLE IF NOT EXISTS connection_log(device TEXT,key TEXT,removed INTEGER,created INTEGER DEFAULT(unixepoch()));
          CREATE TABLE IF NOT EXISTS senders(run INTEGER PRIMARY KEY REFERENCES runs,actor INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS effects(run INTEGER PRIMARY KEY,marker TEXT UNIQUE NOT NULL,state TEXT NOT NULL,remote INTEGER);
          CREATE VIEW IF NOT EXISTS step_info AS SELECT b.run AS run_id,b.workflow,b.step,json_extract(j.value,'$.agent') AS agent,json_extract(j.value,'$.name') AS label FROM bindings b JOIN runs r ON r.id=b.run JOIN workflows w ON w.repo=r.repo AND w.version=b.workflow JOIN json_each(w.body,'$.steps') j ON json_extract(j.value,'$.id')=b.step;
          CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,run INTEGER,created INTEGER NOT NULL DEFAULT(unixepoch()));
          CREATE TRIGGER IF NOT EXISTS added AFTER INSERT ON runs BEGIN INSERT INTO events(run) VALUES(new.id); END;
          CREATE TRIGGER IF NOT EXISTS changed AFTER UPDATE ON runs BEGIN INSERT INTO events(run) VALUES(new.id); END;
          CREATE TABLE IF NOT EXISTS merge_watch(repo TEXT NOT NULL,branch TEXT NOT NULL,since INTEGER NOT NULL,PRIMARY KEY(repo,branch));
          CREATE TABLE IF NOT EXISTS merge_seen(repo TEXT,number INTEGER,sha TEXT,PRIMARY KEY(repo,number,sha));
          CREATE TABLE IF NOT EXISTS merged(run INTEGER PRIMARY KEY,branch TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS checks(run INTEGER PRIMARY KEY,due INTEGER NOT NULL,deadline INTEGER NOT NULL,trial_base TEXT);

          CREATE TABLE IF NOT EXISTS decisions(id INTEGER PRIMARY KEY,run INTEGER,decision TEXT,created INTEGER DEFAULT(unixepoch()));
          UPDATE runs SET state='Interrupted',result='Service restarted. Resume this workflow trial from its original device.'
           WHERE state IN ('Queued','Preparing','Reviewing') AND id IN(SELECT run FROM manual_chains);
          UPDATE runs SET state='Waiting' WHERE state IN ('Preparing','Reviewing') AND id IN(SELECT run FROM checks);
          UPDATE runs SET state='Queued' WHERE state IN ('Preparing','Reviewing') AND id IN (SELECT run FROM automatic) AND id NOT IN (SELECT run FROM commands);
           UPDATE runs SET state='Interrupted',result='Service restarted. Check the runner and retry.' WHERE state IN ('Preparing','Reviewing');")?;
        db.execute_batch("BEGIN IMMEDIATE;
          PRAGMA user_version=1;
          CREATE TABLE IF NOT EXISTS runner_metrics(name TEXT PRIMARY KEY);
          UPDATE limits SET peak=0 WHERE NOT EXISTS (SELECT 1 FROM runner_metrics WHERE name='working-set');
          INSERT OR IGNORE INTO runner_metrics VALUES('working-set');
          COMMIT;")?;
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
        if !cfg!(target_os = "macos") || std::env::var_os("MERGEYARD_ORIGIN").is_some() {
            db.execute(
                "UPDATE runs SET state='Blocked',updated=unixepoch(),
                result='This personal request requires the original local Mac and account.'
                WHERE state='Queued' AND id IN (SELECT run FROM personal_runs)",
                [],
            )?;
        }
        crate::slack::notify::uncertain(&db, None)?;
        Self::with_readers(db)
    }
    pub fn enqueue(
        &self,
        trial: &Trial,
        personal: Option<&crate::subscriptions::Binding>,
    ) -> Result<Option<i64>> {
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
                "SELECT id FROM runs WHERE repo=? AND number=? AND request=? AND id NOT IN(SELECT run FROM bindings UNION SELECT run FROM commands UNION SELECT run FROM automatic UNION SELECT run FROM assignments)",
                params![trial.repo, trial.number, trial.key],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(id) = id {
            if created == 1 {
                if let Some(binding) = personal {
                    binding.save(&tx, id)?;
                }
            } else if crate::subscriptions::Binding::read(&tx, id)?.as_ref() != personal {
                return Ok(None);
            }
            tx.commit()?
        }
        Ok(id)
    }
    pub fn claim(&self, personal: bool) -> Result<Option<Job>> {
        self.0
            .lock()
            .unwrap()
            .query_row(
                "UPDATE runs SET state='Preparing',updated=unixepoch() WHERE id=(
                SELECT id FROM runs WHERE (state='Queued' OR
                    (state='Waiting' AND id IN (SELECT run FROM checks WHERE due<=unixepoch())))
                AND id NOT IN (SELECT run FROM commands)
                AND EXISTS(SELECT 1 FROM personal_runs WHERE run=runs.id)=?
                ORDER BY id LIMIT 1
            ) RETURNING id,repo,number",
                [personal],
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
            tx.execute("UPDATE runs SET state='Interrupted',result='The device that started this trial lost access.' WHERE id=?", [job.id])?;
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
                params![job.id, "Standalone trial ran without the selected previous results."])?;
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
            let key = if code.starts_with("subscription-") {
                code.to_owned()
            } else if standalone {
                format!("assignment-{}", job.id)
            } else if tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM parallel_branches WHERE tip=?)",
                [job.id],
                |r| r.get(0),
            )? {
                format!("{code}-{}-run-{}", job.number, job.id)
            } else {
                format!("{code}-{}", job.number)
            };
            tx.execute("INSERT INTO problems(repo,code,detail,run) VALUES(?,?,?,?) ON CONFLICT(repo,code) DO UPDATE SET hits=hits+1,run=excluded.run,detail=excluded.detail",params![job.repo,key,detail,job.id])?;
        } else if !standalone {
            if let Some(personal) = crate::subscriptions::Binding::read(&tx, job.id)? {
                tx.execute(
                    "DELETE FROM problems WHERE repo=? AND code=? AND run<=?",
                    params![job.repo, personal.issue(), job.id],
                )?;
            }
            tx.execute("DELETE FROM problems WHERE repo=? AND code NOT LIKE 'subscription-%' AND code NOT LIKE 'assignment-%' AND code NOT LIKE 'publication-%' AND code NOT LIKE 'proposal-%' AND code NOT LIKE 'notice-%' AND code NOT LIKE 'unlinked-%' AND run IN (SELECT id FROM runs WHERE number=? AND id<=?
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
    pub fn snapshot(&self, viewer_repo: Option<&str>) -> Result<Value> {
        let db = self.0.lock().unwrap();
        let query = |sql: &str| -> Result<Vec<Value>> {
            let mut stmt = db.prepare(sql)?;
            let names = stmt
                .column_names()
                .into_iter()
                .map(str::to_owned)
                .collect::<Vec<_>>();
            let args: [&dyn rusqlite::ToSql; 1] = [&viewer_repo];
            let bound = if stmt.parameter_count() == 1 {
                &args[..]
            } else {
                &args[..0]
            };
            stmt.query_map(bound, |row| {
                let mut value = json!({});
                for (n, name) in names.iter().enumerate() {
                    value[name] = match row.get_ref(n)? {
                        rusqlite::types::ValueRef::Text(s) if name == "data" => {
                            serde_json::from_slice(s).unwrap_or(Value::Null)
                        }
                        rusqlite::types::ValueRef::Text(s) => json!(String::from_utf8_lossy(s)),
                        rusqlite::types::ValueRef::Integer(i) => json!(i),
                        _ => Value::Null,
                    }
                }
                Ok(value)
            })?
            .collect()
        };
        Ok(
            json!({"cursor":db.query_row("SELECT coalesce(max(seq),0) FROM events",[],|r|r.get::<_,i64>(0))?,
         "agents":query("SELECT id,name,version,body,EXISTS(SELECT 1 FROM library_previous WHERE kind='agent' AND key=agents.id AND version=agents.version) AS canUndo FROM agents ORDER BY name")?,
         "profiles":query("SELECT name,version,body,EXISTS(SELECT 1 FROM library_previous WHERE kind='savedStep' AND key=profiles.name AND version=profiles.version) AS canUndo FROM profiles WHERE body IS NOT NULL ORDER BY name")?,
         "contacts":query("SELECT repo,login,team,member FROM contacts ORDER BY repo,login")?,
         "slack":query("SELECT state,team FROM slack_status")?,
         "links":query("SELECT l.*,EXISTS(SELECT 1 FROM responders s WHERE s.team=l.team AND s.channel=l.channel) AS respond FROM slack_links l ORDER BY repo,channel")?,
         "requests":query("SELECT r.id,r.repo,r.channel,r.team,r.thread,r.author,r.state,r.revision,(SELECT body FROM replies WHERE request=r.id AND revision=r.revision) AS reply,(SELECT actor FROM replies WHERE request=r.id AND revision=r.revision) AS actor,(SELECT body FROM request_messages WHERE request=r.id ORDER BY id LIMIT 1) AS title,(SELECT body FROM request_messages WHERE request=r.id ORDER BY id DESC LIMIT 1) AS latest FROM requests r ORDER BY id DESC LIMIT 100")?,
         "retired":query("SELECT repo,vm,created FROM retired ORDER BY created DESC")?,
         "projects":query("SELECT repo,publish,enabled,seeded,error,(SELECT paths FROM draft_policy WHERE repo=projects.repo) AS draftPaths,coalesce((SELECT version FROM draft_policy WHERE repo=projects.repo),0) AS draftVersion,coalesce((SELECT max(version) FROM workflows WHERE repo=projects.repo),0) AS workflow,(SELECT body FROM workflows WHERE repo=projects.repo ORDER BY version DESC LIMIT 1) AS graph,coalesce((SELECT max(revision) FROM scopes WHERE repo=projects.repo),1) AS revision,coalesce((SELECT excluded FROM scopes WHERE repo=projects.repo ORDER BY revision DESC LIMIT 1),'') AS excluded,runners.state AS runner, coalesce(maximum,3) AS slots,peak FROM projects LEFT JOIN limits USING(repo) LEFT JOIN policies USING(repo) LEFT JOIN runners USING(repo) ORDER BY repo")?,
         "runs":query("SELECT id,repo,number,title,sha,state,result,created,updated,
            (SELECT data FROM step_outputs WHERE run=id AND ?1 IS NULL) AS data,
            (SELECT root FROM manual_chains WHERE run=id AND ?1 IS NULL) AS manualChain,
            (SELECT json_extract(choice,'$.provider') FROM personal_runs WHERE run=id AND ?1 IS NULL) AS provider,
            (SELECT json_extract(choice,'$.model') FROM personal_runs WHERE run=id AND ?1 IS NULL) AS personalModel,(SELECT kind FROM assignments WHERE run=id) AS assignment,(SELECT question FROM assignments WHERE run=id) AS question,(SELECT version FROM assignments WHERE run=id) AS helper_version,(SELECT step FROM assignments WHERE run=id) AS helper_step,(SELECT branch FROM merged WHERE run=id) AS merged,(SELECT label FROM step_info WHERE run_id=id) AS label,(SELECT agent FROM step_info WHERE run_id=id) AS agent,(SELECT revision FROM run_scope WHERE run=id) AS scope,(SELECT workflow FROM bindings WHERE run=id) AS version,
            coalesce((SELECT parent FROM bindings WHERE run=id),(SELECT fork FROM parallel_branches WHERE root=id)) AS parent,
            (SELECT branch FROM parallel_branches WHERE root=id) AS branchRoot,
            (SELECT parent FROM bindings WHERE run=id AND EXISTS(SELECT 1 FROM parallel_branches WHERE fork=parent)) AS joinedFork,
            (SELECT step FROM bindings WHERE run=id) AS step,(SELECT answer FROM bindings WHERE run=id) AS answer,(SELECT answer FROM first_trials WHERE run=id AND accepted IS NULL) AS trialAnswer,(SELECT digest FROM first_trials WHERE run=id AND accepted IS NULL) AS trialKey,(SELECT publish FROM automatic WHERE run=id) AS canPublish,(SELECT memory FROM reservations WHERE run=id) AS memory,(SELECT cpu FROM reservations WHERE run=id) AS cpu,(SELECT setup FROM commands WHERE run=id) AS setup,(SELECT state FROM effects WHERE run=id) AS delivery,EXISTS(SELECT 1 FROM automatic WHERE run=id) AS automatic FROM runs WHERE id IN (SELECT id FROM runs WHERE ?1 IS NULL OR (repo=?1 AND id NOT IN(SELECT run FROM assignments)) ORDER BY id DESC LIMIT 200)
          OR (?1 IS NULL AND state IN ('Trial ready','Awaiting approval')) ORDER BY id DESC")?,
         "problems":query("SELECT p.*,(SELECT kind FROM assignments WHERE run=r.id) AS assignment,r.number,i.label,i.step,i.workflow AS version,i.agent,(SELECT setup FROM commands WHERE run=r.id) AS setup,EXISTS(SELECT 1 FROM automatic WHERE run=r.id) AS automatic,(SELECT state FROM effects WHERE run=r.id) AS delivery FROM problems p LEFT JOIN runs r ON r.id=p.run LEFT JOIN step_info i ON i.run_id=p.run ORDER BY p.run DESC")?}),
        )
    }
}
