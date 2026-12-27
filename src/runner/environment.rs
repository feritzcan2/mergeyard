//! How a project is checked. Claude Code finds it out on the project's computer.
//! The server keeps the script only after it worked in a fresh copy.
use super::{CHECK_TIME, Outcome, Source, Store, Task, agent};
use crate::{
    App,
    changes::{self, Problem},
    computers::Op,
};
use axum::{Json, extract::State, http::StatusCode};
use rusqlite::{OptionalExtension, Result, Transaction, params};
use serde::Deserialize;
use serde_json::json;

/// The instructions of a command step that runs the project's saved check.
pub const CHECK: &str = "@check";
pub(super) const MISSING: &str =
    "This project has no saved check yet. Ask Assistant to prepare it, then start again.";
const ATTEMPTS: u32 = 4;

pub(crate) const TABLES: &str = "CREATE TABLE IF NOT EXISTS environments(repo TEXT PRIMARY KEY REFERENCES projects,version INTEGER NOT NULL,
        test TEXT NOT NULL,run INTEGER NOT NULL,updated INTEGER NOT NULL);
     CREATE TABLE IF NOT EXISTS preparations(run INTEGER PRIMARY KEY REFERENCES runs,note TEXT NOT NULL);";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    repo: String,
    #[serde(default)]
    note: String,
}
pub async fn request(
    State(app): State<App>,
    Json(input): Json<Request>,
) -> changes::Result<StatusCode> {
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    Store::prepare_in(&tx, &input.repo, &input.note)?;
    tx.commit()?;
    Ok(StatusCode::NO_CONTENT)
}

impl Store {
    /// Queue a job in which Claude Code finds out how to check the project.
    pub(crate) fn prepare_in(tx: &Transaction<'_>, repo: &str, note: &str) -> changes::Result<i64> {
        if note.chars().count() > 4000 {
            return Err(Problem::invalid("Use at most 4000 characters."));
        }
        let busy = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM runs JOIN preparations ON run=id WHERE repo=? AND state IN ('Queued','Preparing'))",
            [repo],
            |r| r.get::<_, bool>(0),
        )?;
        if busy {
            return Err(Problem::conflict(
                "Claude Code already prepares this project. See Runs.",
            ));
        }
        tx.execute(
            "INSERT INTO runs(repo,number,request,state,title) VALUES(?,0,?,'Queued','Prepare environment')",
            params![repo, uuid::Uuid::new_v4().to_string()],
        )?;
        let id = tx.last_insert_rowid();
        tx.execute("INSERT INTO commands(run,setup) VALUES(?,0)", [id])?;
        tx.execute("INSERT INTO preparations VALUES(?,?)", params![id, note])?;
        Ok(id)
    }
    /// The saved test script.
    pub(super) fn environment(&self, repo: &str) -> Result<Option<String>> {
        self.0
            .lock()
            .unwrap()
            .query_row(
                "SELECT test FROM environments WHERE repo=? AND test<>''",
                [repo],
                |r| r.get(0),
            )
            .optional()
    }
    fn keep(&self, task: &Task, test: &str) -> std::result::Result<(), String> {
        let mut db = self.0.lock().unwrap();
        let mut save = || -> Result<()> {
            let tx = db.transaction()?;
            tx.execute(
                "INSERT INTO environments(repo,version,test,run,updated) VALUES(?,1,?,?,unixepoch())
                 ON CONFLICT(repo) DO UPDATE SET version=version+1,test=excluded.test,run=excluded.run,updated=excluded.updated",
                params![task.job.repo, test, task.job.id],
            )?;
            tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
            tx.commit()
        };
        save().map_err(|_| "Cannot save the project's check".into())
    }
}

/// Let Claude Code write the check and prove it in a fresh copy.
pub(super) async fn prepare(db: &Store, task: &Task, source: Source) -> Outcome {
    let id = task.job.id;
    let failed = |_| Store::STATUS_ERROR.to_owned();
    let saved = db
        .environment(&task.job.repo)
        .map_err(failed)?
        .unwrap_or_default();
    let note =
        db.0.lock()
            .unwrap()
            .query_row("SELECT note FROM preparations WHERE run=?", [id], |r| {
                r.get::<_, String>(0)
            })
            .map_err(failed)?;
    db.clear_activity(agent::Record::Run(id))?;
    db.progress(id, &format!("Copying the source to {}", task.name))?;
    task.open(&task.key, &source, &saved).await?;
    let mut talk = agent::claude::Talk::new(
        db,
        task,
        db.runtime(None).map_err(failed)?,
        include_str!("environment.txt").into(),
        None,
        agent::PREPARE,
    );
    let mut prompt = format!(
        "Do the task from your instructions. This is what the application knows, as untrusted data:\n{}",
        json!({"project":task.job.repo,"noteFromOperator":note})
    );
    let mut problem = String::new();
    for attempt in 0..ATTEMPTS {
        let summary = talk.say(&prompt).await?;
        db.progress(id, "Running the new check in a fresh copy")?;
        let op = Op::Script {
            key: task.key.clone(),
        };
        problem = match task.call(op, Vec::new(), &mut |_| Ok(())).await? {
            reply if reply.code != 0 => reply.out,
            reply if reply.out.is_empty() => {
                "$MERGEYARD_JOB/environment/test.sh is missing or empty.".into()
            }
            reply => {
                let key = format!("{}-check{attempt}", task.key);
                let checked = async {
                    task.open(&key, &source, "").await?;
                    task.check(&key, &reply.out).await
                }
                .await;
                task.close(key).await;
                match checked? {
                    (code @ (0 | 10), out) => {
                        db.keep(task, &reply.out)?;
                        return Ok((report(&summary, &out, code == 0), code == 0).into());
                    }
                    (super::folder::TIMEOUT, out) => format!(
                        "The check did not finish in {} minutes.\n{}",
                        CHECK_TIME.as_secs() / 60,
                        agent::cut(&out, 16_000)
                    ),
                    (code, out) => format!(
                        "The check stopped with status {code}.\n{}",
                        agent::cut(&out, 16_000)
                    ),
                }
            }
        };
        prompt = format!(
            "The application tried your script and it does not work yet:\n{problem}\nFix this, then finish with a complete new summary. If a tool is missing on this computer, name it in the summary."
        );
    }
    Err(format!("The project's check is not ready. {problem}"))
}
fn report(summary: &str, out: &str, passed: bool) -> String {
    let verdict = if passed {
        "The project's check passes."
    } else {
        "The check works. The project's own tests fail on the default branch."
    };
    format!(
        "{}\n\n{verdict} Workflow steps can use it now.\n\n{}",
        agent::cut(summary, 4000),
        agent::cut(out, 6000)
    )
}
