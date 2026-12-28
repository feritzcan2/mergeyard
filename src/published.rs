//! What coding agents published. An agent commits, pushes and opens its pull
//! request itself. Afterwards the server reads on GitHub what is there, so
//! later steps run on that commit and the scan starts no workflow for it.
use crate::{
    github::{self, Pull},
    review::{Issue, STORAGE, endpoint},
    store::{Job, Store},
};
use reqwest::Client;
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::Duration;

/// Fixes that one pull request can receive, and pull requests that can come
/// from one. Without a limit two workflows could answer each other forever.
const LIMIT: u32 = 3;

// `target` is NULL for a push to the pull request's own branch. A row stays
// `open` until the server has read the result, even if the job was lost.
pub(crate) const TABLES: &str = "CREATE TABLE IF NOT EXISTS published(run INTEGER PRIMARY KEY REFERENCES runs,repo TEXT NOT NULL,number INTEGER NOT NULL,
        branch TEXT NOT NULL,target TEXT,start TEXT NOT NULL,email TEXT NOT NULL,tip TEXT,remote INTEGER,files TEXT NOT NULL DEFAULT '[]',open INTEGER NOT NULL DEFAULT 1);
     CREATE INDEX IF NOT EXISTS published_tip ON published(repo,tip);
     CREATE TABLE IF NOT EXISTS duties(run INTEGER PRIMARY KEY REFERENCES runs,body TEXT NOT NULL);
     -- Earlier versions published from the server, after a separate step. What
     -- they published still counts. What waited for that step starts again.
     INSERT OR IGNORE INTO published(run,repo,number,branch,target,start,email,tip,remote,open)
       SELECT p.run,p.repo,p.number,CASE WHEN i.push THEN p.target ELSE p.branch END,CASE WHEN i.push THEN NULL ELSE p.target END,p.sha,'',p.tip,p.remote,0
       FROM proposals p LEFT JOIN step_info i ON i.run_id=p.run WHERE p.repo IS NOT NULL AND p.number IS NOT NULL AND p.sha IS NOT NULL AND p.branch IS NOT NULL AND p.target IS NOT NULL;
     UPDATE runs SET state='Superseded',updated=unixepoch(),result='MergeYard was updated. A coding step now publishes its own work. Start this workflow again.'
       WHERE state IN ('Queued','Preparing','Reviewing','Publishing','Awaiting approval','Waiting','Trial ready','Blocked','Interrupted')
         AND (EXISTS(SELECT 1 FROM drafts WHERE run=runs.id) OR EXISTS(SELECT 1 FROM step_info WHERE run_id=runs.id AND type='proposal'));
     DELETE FROM problems WHERE code='draft-access' OR code LIKE 'publication-%' OR code LIKE 'proposal-%';";

/// What an agent does on GitHub besides reading. Nothing else decides it: the
/// job's credential and the repository's own rules set what is possible.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub(crate) enum Duty {
    /// Reads only. A coding agent works, but nothing can leave its folder.
    Nothing,
    /// Pushes to the pull request that it fixes.
    Push { branch: String },
    /// Opens a draft pull request, or goes on with the one of an earlier step.
    Open {
        branch: String,
        target: String,
        pull: Option<i64>,
    },
    /// Posts its review on this pull request. After a merge the pull request
    /// is closed and the commit is its merge commit.
    Review {
        pull: Option<i64>,
        commit: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        merged: bool,
    },
}

/// The newest commit that a chain of steps published.
#[derive(Clone, Debug)]
pub(crate) struct Work {
    pub branch: String,
    pub target: Option<String>,
    pub tip: String,
    pub pull: Option<i64>,
}
struct Row {
    repo: String,
    number: i64,
    branch: String,
    target: Option<String>,
    start: String,
    email: String,
    tip: Option<String>,
    /// Where the work of the whole chain began.
    base: String,
}

/// What the server found on GitHub.
#[derive(Debug, Default)]
pub(crate) struct Found {
    /// The newest commit of the job, from this or an earlier attempt.
    pub tip: Option<String>,
    pub pull: Option<i64>,
    /// Somebody else pushed after the job or instead of it.
    pub newer: bool,
    files: Vec<String>,
}

/// A step that may publish stops here once its pull request had enough.
pub(crate) fn full(tx: &Transaction<'_>, run: i64, push: bool) -> rusqlite::Result<bool> {
    let publishes: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM automatic WHERE run=?)",
        [run],
        |r| r.get(0),
    )?;
    // A step that goes on with a draft PR of its chain opens no new one.
    if !publishes || (!push && work_in(tx, run)?.is_some_and(|w| w.target.is_some())) {
        return Ok(false);
    }
    let count: u32 = tx.query_row(
        "SELECT CASE WHEN ?2 THEN count(DISTINCT tip) FILTER(WHERE target IS NULL) ELSE count(DISTINCT branch) FILTER(WHERE target IS NOT NULL) END
         FROM published p JOIN runs r USING(repo,number) WHERE r.id=?1 AND tip IS NOT NULL",
        params![run, push],
        |r| r.get(0),
    )?;
    if count < LIMIT {
        return Ok(false);
    }
    let detail = if push {
        format!(
            "This pull request already received {LIMIT} fixes. Continue by hand or decide on the remaining findings."
        )
    } else {
        format!("{LIMIT} draft PRs were already opened for this work. Continue with one of them.")
    };
    tx.execute(
        "UPDATE runs SET state='Skipped',result=? WHERE id=?",
        params![detail, run],
    )?;
    tx.execute(
        "INSERT INTO problems(repo,code,detail,run) SELECT repo,'fix-limit-'||number,?,id FROM runs WHERE id=?
         ON CONFLICT(repo,code) DO UPDATE SET hits=hits+1,detail=excluded.detail,run=excluded.run",
        params![detail, run],
    )?;
    Ok(true)
}

/// A retry of the run gets the same name.
fn new_branch(db: &Connection, job: &Job) -> rusqlite::Result<String> {
    let key: String = db.query_row("SELECT request FROM runs WHERE id=?", [job.id], |r| {
        r.get(0)
    })?;
    let key = key.chars().filter(char::is_ascii_alphanumeric).take(8);
    let key = key.collect::<String>();
    Ok(format!("mergeyard/{}-{key}", job.subject()))
}
pub(crate) fn work_in(db: &Connection, run: i64) -> rusqlite::Result<Option<Work>> {
    db.query_row(
        concat!(include_str!("workflow/history.sql"),
            "SELECT branch,target,tip,remote FROM published WHERE tip IS NOT NULL AND (run=?1 OR run IN chain) ORDER BY run DESC LIMIT 1"),
        [run],
        |r| {
            Ok(Work {
                branch: r.get(0)?,
                target: r.get(1)?,
                tip: r.get(2)?,
                pull: r.get(3)?,
            })
        },
    )
    .optional()
}

/// Whether the scan has to leave this pull request alone. A job may be pushing
/// to it, or its head is a job's commit that nobody told the scan about yet.
pub(crate) fn busy(db: &Connection, repo: &str, number: u64) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM published WHERE repo=? AND number=? AND target IS NULL AND open)",
        params![repo, number],
        |r| r.get(0),
    )
}
/// A pull request that a job opened, or a commit that a job pushed, starts no
/// workflow. A merged fix still starts the merge path.
pub(crate) fn own(
    db: &Connection,
    repo: &str,
    number: u64,
    branch: Option<&str>,
    sha: &str,
    merged: bool,
) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM published WHERE repo=?1 AND CASE WHEN target IS NULL
           THEN tip=?4 AND NOT ?5 ELSE branch=?3 OR remote=?2 OR tip=?4 END)",
        params![repo, number, branch, sha, merged],
        |r| r.get(0),
    )
}

/// Whose change a pull request belongs to that a job opened.
pub(crate) enum Origin {
    /// A request in Slack, so nobody's pull request.
    Asked,
    /// Whoever opened the pull request that the first job worked on.
    Author(String),
}
/// `None` for a pull request that no job opened.
pub(crate) fn origin(
    db: &Connection,
    repo: &str,
    number: i64,
    branch: Option<&str>,
) -> rusqlite::Result<Option<Origin>> {
    let (mut number, mut branch) = (number, branch);
    let mut origin = None;
    // A fix can itself be opened for a fix.
    for _ in 0..5 {
        let job = db
            .query_row(
                "SELECT number,coalesce((SELECT author FROM run_scope WHERE run=p.run),'') FROM published p
                 WHERE repo=?1 AND target IS NOT NULL AND (remote=?2 OR branch=?3) ORDER BY run DESC LIMIT 1",
                params![repo, number, branch],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?;
        let Some((of, author)) = job else { break };
        if of < 0 {
            return Ok(Some(Origin::Asked));
        }
        origin = Some(Origin::Author(author));
        (number, branch) = (of, None);
    }
    Ok(origin)
}

/// The characters of a branch name that a URL would misread.
pub(crate) fn encoded(branch: &str) -> String {
    branch
        .bytes()
        .map(|b| match b {
            b if b.is_ascii_alphanumeric() || b"-._~/".contains(&b) => char::from(b).to_string(),
            b => format!("%{b:02X}"),
        })
        .collect()
}

impl Store {
    pub(crate) fn work(&self, run: i64) -> rusqlite::Result<Option<Work>> {
        work_in(&self.0.lock().unwrap(), run)
    }
    /// The files that the steps before and including this run changed.
    pub(crate) fn published_files(&self, run: i64) -> rusqlite::Result<Vec<String>> {
        let body = self.0.lock().unwrap().query_row(
            concat!(include_str!("workflow/history.sql"),
                "SELECT files FROM published WHERE tip IS NOT NULL AND (run=?1 OR run IN chain) ORDER BY run DESC LIMIT 1"),
            [run],
            |r| r.get::<_, String>(0),
        ).optional()?;
        body.map_or(Ok(Vec::new()), |b| {
            serde_json::from_str(&b).map_err(|_| rusqlite::Error::InvalidQuery)
        })
    }
    /// The branch for a new change of this run.
    pub(crate) fn new_branch(&self, job: &Job) -> rusqlite::Result<String> {
        new_branch(&self.0.lock().unwrap(), job)
    }
    /// Remembers where the agent will publish, before it can do so.
    pub(crate) fn reserve_place(
        &self,
        job: &Job,
        push: bool,
        pr: &Value,
        commit: &str,
        email: &str,
    ) -> rusqlite::Result<Duty> {
        let head = pr["head"]["ref"].as_str().unwrap_or_default();
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let duty = if push {
            Duty::Push {
                branch: head.into(),
            }
        } else if let Some(Work {
            branch,
            target: Some(target),
            pull,
            ..
        }) = work_in(&tx, job.id)?
        {
            Duty::Open {
                branch,
                target,
                pull,
            }
        } else {
            // Work goes back to the branch that it began on.
            let target = tx.query_row(
                "SELECT coalesce((SELECT branch FROM starts WHERE run=id),(SELECT branch FROM merged WHERE run=id)) FROM runs WHERE id=?",
                [job.id],
                |r| r.get::<_, Option<String>>(0),
            )?;
            Duty::Open {
                branch: new_branch(&tx, job)?,
                target: target.unwrap_or_else(|| head.into()),
                pull: None,
            }
        };
        let (branch, target, pull) = match &duty {
            Duty::Push { branch } => (branch, None, None),
            Duty::Open {
                branch,
                target,
                pull,
            } => (branch, Some(target), *pull),
            _ => return Err(rusqlite::Error::InvalidQuery),
        };
        tx.execute(
            "INSERT INTO published(run,repo,number,branch,target,start,email,remote) VALUES(?,?,?,?,?,?,?,?)
             ON CONFLICT(run) DO UPDATE SET start=excluded.start,email=excluded.email,open=1",
            params![job.id, job.repo, job.number, branch, target, commit, email, pull],
        )?;
        tx.commit()?;
        Ok(duty)
    }
    /// The page of a run shows the agent's instructions with this part.
    pub(crate) fn note_duty(&self, run: i64, duty: &Duty) -> rusqlite::Result<()> {
        self.0.lock().unwrap().execute(
            "INSERT OR REPLACE INTO duties(run,body) VALUES(?,?)",
            params![run, json!(duty).to_string()],
        )?;
        Ok(())
    }
    pub(crate) fn duty(&self, run: i64) -> rusqlite::Result<Option<Duty>> {
        self.read(|db| {
            db.query_row("SELECT body FROM duties WHERE run=?", [run], |r| {
                r.get::<_, String>(0)
            })
            .optional()?
            .map(|body| serde_json::from_str(&body).map_err(|_| rusqlite::Error::InvalidQuery))
            .transpose()
        })
    }
    fn place(&self, run: i64) -> rusqlite::Result<Option<Row>> {
        self.0
            .lock()
            .unwrap()
            .query_row(
                "SELECT p.repo,p.number,p.branch,p.target,p.start,p.email,p.tip,
                    coalesce((SELECT sha FROM starts WHERE run=p.run),r.sha,p.start)
                 FROM published p JOIN runs r ON r.id=p.run WHERE p.run=?",
                [run],
                |r| {
                    Ok(Row {
                        repo: r.get(0)?,
                        number: r.get(1)?,
                        branch: r.get(2)?,
                        target: r.get(3)?,
                        start: r.get(4)?,
                        email: r.get(5)?,
                        tip: r.get(6)?,
                        base: r.get(7)?,
                    })
                },
            )
            .optional()
    }
    /// Keeps what was found. Later steps and the scan rely on it.
    pub(crate) fn settle(&self, run: i64, found: &Found) -> rusqlite::Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        tx.execute(
            "UPDATE published SET tip=coalesce(?2,tip),remote=coalesce(?3,remote),files=CASE WHEN ?2 IS NULL THEN files ELSE ?4 END,open=0 WHERE run=?1",
            params![run, found.tip, found.pull, json!(found.files).to_string()],
        )?;
        // The job's own push is the revision that its workflow goes on with.
        if let Some(tip) = &found.tip
            && tx.execute(
                "INSERT OR IGNORE INTO seen(repo,number,sha) SELECT repo,number,?2 FROM published WHERE run=?1 AND target IS NULL",
                params![run, tip],
            )? == 1
        {
            tx.execute("UPDATE runs SET sha=? WHERE id=?", params![tip, run])?;
        }
        tx.commit()
    }
}

/// Reads on GitHub what the job of this run has published so far.
pub(crate) async fn look(db: &Store, client: &Client, run: i64) -> Result<Found, Issue> {
    let Some(row) = db.place(run).map_err(|_| STORAGE)? else {
        return Ok(Found::default());
    };
    let url = format!("{}/repos/{}", endpoint("https://api.github.com"), row.repo);
    let get =
        async |path: String| github::read(client.get(format!("{url}{path}")), &row.repo).await;
    // Unlike a single ref, a missing branch is an empty list here.
    let branch = encoded(&row.branch);
    let refs = get(format!("/git/matching-refs/heads/{branch}")).await?;
    let name = format!("refs/heads/{}", row.branch);
    let head = refs
        .as_array()
        .into_iter()
        .flatten()
        .find(|r| r["ref"] == name.as_str())
        .and_then(|r| r["object"]["sha"].as_str());
    let mut found = Found {
        tip: row.tip,
        ..Default::default()
    };
    let Some(head) = head else { return Ok(found) };
    if row.target.is_none() {
        if head != row.start && found.tip.as_deref() != Some(head) {
            // People push to this branch as well.
            let commit = get(format!("/commits/{head}")).await?;
            if commit["commit"]["committer"]["email"] == row.email.as_str() {
                found.tip = Some(head.into());
            } else {
                found.newer = true;
            }
        }
        return Ok(found);
    }
    if head != row.start || found.tip.is_some() {
        found.tip = Some(head.into());
    }
    let owner = row.repo.split('/').next().unwrap_or_default();
    let pulls = get(format!("/pulls?state=open&head={owner}:{branch}")).await?;
    found.pull = pulls
        .as_array()
        .into_iter()
        .flatten()
        .find(|p| p["head"]["ref"] == row.branch.as_str())
        .and_then(|p| p["number"].as_i64());
    // Without a pull request of its own, GitHub cannot list these for a rule.
    if row.number < 0
        && let Some(tip) = &found.tip
    {
        let changes = get(format!("/compare/{}...{tip}", row.base)).await?;
        found.files = changes["files"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|f| f["filename"].as_str().map(str::to_owned))
            .collect();
    }
    Ok(found)
}
/// GitHub can show a pull request's old head for a moment after a push.
pub(crate) async fn arrived(client: &Client, job: &Job, tip: &str) {
    for _ in 0..10 {
        let pr = Pull::new(client, &job.repo, job.number).read("").await;
        if pr.is_ok_and(|pr| pr["head"]["sha"] == tip) {
            return;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}
/// Finishes what a stopped or lost job left open.
pub(crate) async fn reconcile(db: &Store, client: &Client, repo: &str) -> Result<(), Issue> {
    let read = || -> rusqlite::Result<Vec<i64>> {
        db.0.lock()
            .unwrap()
            .prepare_cached(
                "SELECT p.run FROM published p JOIN runs r ON r.id=p.run WHERE p.repo=? AND p.open
                 AND r.state NOT IN ('Preparing','Reviewing') AND p.run NOT IN (SELECT run FROM leases)",
            )?
            .query_map([repo], |r| r.get(0))?
            .collect()
    };
    for run in read().map_err(|_| STORAGE)? {
        finish(db, client, run).await?;
    }
    Ok(())
}
pub(crate) async fn finish(db: &Store, client: &Client, run: i64) -> Result<(), Issue> {
    let found = look(db, client, run).await?;
    db.settle(run, &found).map_err(|_| STORAGE)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TIP: &str = "1111111111111111111111111111111111111111";

    fn store() -> Store {
        let db = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        db.0.lock().unwrap().execute_batch(r#"
          INSERT INTO projects(repo) VALUES('org/a');
          INSERT INTO workflows(repo,version,body) VALUES('org/a',1,'{"entry":"fix","steps":[
            {"id":"fix","name":"Fix","agent":"write","instructions":"Fix it","yes":"test","no":null},
            {"id":"test","name":"Test","agent":"command","instructions":"test","yes":null,"no":null}]}');
          INSERT INTO runs(id,repo,number,request,state,sha) VALUES
            (1,'org/a',3,'11112222-aa','Preparing','old'),(2,'org/a',3,'second','Queued','old');
          INSERT INTO bindings VALUES(1,1,NULL,'fix',NULL),(2,1,1,'test',NULL);
          INSERT INTO automatic VALUES(1,'base',1,0),(2,'base',1,0);
        "#).unwrap();
        db
    }
    fn job() -> Job {
        Job {
            id: 1,
            repo: "org/a".into(),
            number: 3,
        }
    }
    fn pr() -> Value {
        json!({"head":{"ref":"fix/#7"},"base":{"ref":"main"}})
    }
    fn found(pull: Option<i64>) -> Found {
        Found {
            tip: Some(TIP.into()),
            pull,
            ..Default::default()
        }
    }

    #[test]
    fn a_push_to_the_pull_request_is_its_new_revision_and_not_a_new_commit() {
        let db = store();
        let duty = db.reserve_place(&job(), true, &pr(), "old", "bot").unwrap();
        let branch = "fix/#7".to_owned();
        assert_eq!(duty, Duty::Push { branch });
        assert!(busy(&db.0.lock().unwrap(), "org/a", 3).unwrap());
        db.settle(1, &found(None)).unwrap();
        let conn = db.0.lock().unwrap();
        assert!(!busy(&conn, "org/a", 3).unwrap());
        let sha: String = conn
            .query_row(
                "SELECT sha FROM runs JOIN seen USING(repo,number,sha) WHERE id=1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(sha, TIP);
        let own = |sha, merged| own(&conn, "org/a", 3, Some("fix/#7"), sha, merged).unwrap();
        assert!(own(TIP, false));
        // Someone's next commit counts, and so does the merge.
        assert!(!own("other", false) && !own(TIP, true));
    }

    #[test]
    fn later_steps_go_on_with_the_draft_that_a_step_opened() {
        let db = store();
        let duty = db
            .reserve_place(&job(), false, &pr(), "old", "bot")
            .unwrap();
        let branch = "mergeyard/3-11112222".to_owned();
        let target = "fix/#7".to_owned();
        assert_eq!(
            duty,
            Duty::Open {
                branch: branch.clone(),
                target: target.clone(),
                pull: None
            }
        );
        assert!(db.work(2).unwrap().is_none());
        db.settle(1, &found(Some(9))).unwrap();
        assert_eq!(db.work(2).unwrap().unwrap().tip, TIP);
        let next = Job { id: 2, ..job() };
        assert_eq!(
            db.reserve_place(&next, false, &pr(), TIP, "bot").unwrap(),
            Duty::Open {
                branch,
                target,
                pull: Some(9)
            }
        );
        let conn = db.0.lock().unwrap();
        assert!(!busy(&conn, "org/a", 3).unwrap());
        for merged in [true, false] {
            assert!(own(&conn, "org/a", 9, Some("mergeyard/3-11112222"), "x", merged).unwrap());
            assert!(!own(&conn, "org/a", 3, Some("fix/#7"), "x", merged).unwrap());
        }
    }

    #[test]
    fn a_pull_request_receives_three_fixes() {
        let db = store();
        for (run, expected) in [(10, false), (11, false), (12, false), (13, true)] {
            let mut conn = db.0.lock().unwrap();
            let tx = conn.transaction().unwrap();
            tx.execute_batch(&format!(
                "INSERT INTO runs(id,repo,number,request,state) VALUES({run},'org/a',3,'{run}','Queued');
                 INSERT INTO automatic VALUES({run},'base',1,0);"
            ))
            .unwrap();
            assert_eq!(full(&tx, run, true).unwrap(), expected, "{run}");
            assert!(!full(&tx, run, false).unwrap());
            tx.execute(
                "INSERT INTO published(run,repo,number,branch,start,email,tip) VALUES(?1,'org/a',3,'fix','a','b',?1)",
                [run],
            )
            .unwrap();
            tx.commit().unwrap();
        }
    }

    #[test]
    fn an_update_keeps_what_the_server_published_and_ends_what_waited_for_it() {
        let db = store();
        let conn = db.0.lock().unwrap();
        conn.execute_batch(
            "INSERT INTO runs(id,repo,number,request,sha,state) VALUES
               (20,'org/a',5,'a','old','Done'),(21,'org/a',6,'b','old','Done'),
               (22,'org/a',7,'c','old','Awaiting approval'),(23,'org/a',8,'d','old','Queued');
             INSERT INTO proposals(run,repo,number,sha,branch,target,stage,tip,remote) VALUES
               (20,'org/a',5,'old','mergeyard/old-draft','main','Done','t20',50),
               (21,'org/a',6,'old','mergeyard/old-push','feature','Done','t21',6);
             INSERT INTO workflows VALUES('org/a',9,'{\"steps\":[{\"id\":\"p\",\"type\":\"proposal\",\"pushToBranch\":true}]}');
             INSERT INTO bindings(run,workflow,step) VALUES(21,9,'p');
             INSERT INTO drafts VALUES(22,'[]');",
        )
        .unwrap();
        // The tables are checked at every start.
        for _ in 0..2 {
            conn.execute_batch(TABLES).unwrap();
        }
        // Neither the old draft PR nor the old push starts a workflow now.
        assert!(own(&conn, "org/a", 50, None, "x", false).unwrap());
        assert!(own(&conn, "org/a", 6, Some("feature"), "t21", false).unwrap());
        assert!(!own(&conn, "org/a", 6, Some("feature"), "x", false).unwrap());
        let states: String = conn
            .query_row(
                "SELECT group_concat(state) FROM (SELECT state FROM runs WHERE id>=20 ORDER BY id)",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(states, "Done,Done,Superseded,Queued");
    }

    #[test]
    fn a_branch_name_fits_into_a_url() {
        assert_eq!(encoded("fix/#7 ü%"), "fix/%237%20%C3%BC%25");
    }
}
