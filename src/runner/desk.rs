//! A conversation outside the job queue, for Assistant and Slack. It is the
//! same Claude Code as in a job, on the same computer, with MergeYard's own
//! functions as extra tools.
use super::{Record, agent::claude};
use crate::{
    agents::{Agent, Runtime},
    computers::{self, Op, Turn},
    store::Store,
};
use rusqlite::{OptionalExtension, params};
use serde_json::Value;

/// The computer that answers for a project.
pub(crate) struct Desk {
    computer: String,
    name: String,
    runtime: Runtime,
}
pub(crate) struct Question<'a> {
    pub repo: &'a str,
    /// Give it a copy of the default branch.
    pub code: bool,
    pub system: &'a str,
    pub prompt: String,
    pub seconds: u64,
    /// See [`computers::Tools`].
    pub tools: String,
    /// Where its steps are kept.
    pub record: (&'a Store, Record<'a>),
}
impl Store {
    /// Without a project any connected computer will do.
    /// Without an agent of its own, a conversation uses the default agent.
    pub(crate) fn desk(&self, repo: &str, agent: Option<&Agent>) -> Result<Desk, String> {
        let runtime = self.runtime(agent).map_err(|_| Store::STATUS_ERROR)?;
        let db = self.0.lock().unwrap();
        let known = db
            .prepare(
                "SELECT id,name FROM computers WHERE pending=0 AND revoked IS NULL
                 AND (?1='' OR id=coalesce((SELECT computer FROM project_computers WHERE repo=?1),
                    (SELECT max(id) FROM computers WHERE pending=0 AND revoked IS NULL HAVING count(*)=1)))
                 ORDER BY name,id",
            )
            .and_then(|mut rows| {
                rows.query_map([repo], |r| {
                    Ok(Desk {
                        computer: r.get(0)?,
                        name: r.get(1)?,
                        runtime: runtime.clone(),
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()
            })
            .map_err(|_| Store::STATUS_ERROR)?;
        let any = db
            .query_row(
                "SELECT 1 FROM computers WHERE pending=0 AND revoked IS NULL LIMIT 1",
                [],
                |_| Ok(()),
            )
            .optional()
            .map_err(|_| Store::STATUS_ERROR)?;
        let Some(first) = known.first().map(|d| d.name.clone()) else {
            return Err(if any.is_some() {
                "Choose a computer for this project in its Settings.".into()
            } else {
                "No computer is connected. Connect one under Computers.".into()
            });
        };
        known
            .into_iter()
            .find(|d| computers::online(&d.computer))
            .ok_or_else(|| format!("{first} is not connected. Start MergeYard on that computer."))
    }
    /// Shows why a conversation waits. Returns whether that is new.
    pub(crate) fn waits(&self, repo: &str, code: &str, reason: &str) -> rusqlite::Result<()> {
        let db = self.0.lock().unwrap();
        let changed = db.execute(
            "INSERT INTO problems(repo,code,detail) VALUES(?,?,?)
             ON CONFLICT(repo,code) DO UPDATE SET detail=excluded.detail WHERE detail IS NOT excluded.detail",
            params![repo, code, reason],
        )?;
        if changed > 0 {
            db.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
        }
        Ok(())
    }
}

/// Removes the folder, also when the conversation is stopped.
struct Folder {
    computer: String,
    key: String,
    /// The conversation can read the project on GitHub while it is open.
    _grant: Option<computers::access::Grant>,
}
impl Drop for Folder {
    fn drop(&mut self) {
        let computer = std::mem::take(&mut self.computer);
        let key = std::mem::take(&mut self.key);
        tokio::spawn(async move {
            let _ = computers::call(&computer, Op::Close { key }, &mut |_| Ok(())).await;
        });
    }
}
impl Desk {
    async fn open(&self, repo: &str, commit: String) -> Result<Folder, String> {
        let (pass, grant) = if repo.is_empty() {
            (None, None)
        } else {
            computers::access::grant(repo, crate::github::Access::Read)
                .await?
                .unzip()
        };
        let folder = Folder {
            _grant: grant,
            computer: self.computer.clone(),
            key: format!("chat-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]),
        };
        let op = Op::Open {
            key: folder.key.clone(),
            repo: repo.into(),
            commit,
            pass: pass.map(Box::new),
        };
        let reply = computers::call(&self.computer, op, &mut |_| Ok(())).await?;
        if reply.code == 0 {
            Ok(folder)
        } else {
            Err(reply.out)
        }
    }
    /// Returns the closing message.
    pub(crate) async fn ask(&self, question: Question<'_>) -> Result<String, String> {
        let mut system = question.system.to_owned();
        let mut folder = None;
        let (db, of) = question.record;
        if question.code {
            // The first sign of work, long before Claude Code reports any.
            let title = format!("Get the latest code on {}", self.name);
            let row = db.log_start(of, "tool", &title)?;
            let opened = match crate::workflow::requests::commit(question.repo, None).await {
                Ok((branch, commit)) => self
                    .open(question.repo, commit.clone())
                    .await
                    .map(|f| (f, format!("{branch} at {commit}"))),
                Err(reason) => Err(reason),
            };
            let problem = opened.as_ref().err().map_or("", |reason| reason);
            db.log_end(of, row, problem, opened.is_ok())?;
            match opened {
                Ok((opened, at)) => {
                    system.push_str(&format!(
                        "\n\nYour working directory is a private copy of the repository, branch {at}. It is deleted when you finish."
                    ));
                    folder = Some(opened);
                }
                Err(reason) if reason == computers::LOST => return Err(reason),
                Err(reason) => system.push_str(&format!(
                    "\n\nThe repository is not available, so your working directory is empty. Reason, if it matters for the answer: {reason}"
                )),
            }
        }
        let folder = match folder {
            Some(folder) => folder,
            None => self.open("", String::new()).await?,
        };
        let op = Op::Claude {
            key: folder.key.clone(),
            turn: Turn {
                model: self.runtime.model.clone(),
                effort: self.runtime.effort,
                system,
                prompt: question.prompt,
                session: uuid::Uuid::new_v4().to_string(),
                resume: false,
                seconds: question.seconds,
                partial: false,
                tools: question.tools,
            },
        };
        let mut result = None;
        let mut log = claude::Log::new(db, of);
        let reply = computers::call(&self.computer, op, &mut |line| {
            log.line(line)?;
            if let Ok(event) = serde_json::from_str::<Value>(line)
                && event["type"] == "result"
            {
                result = Some(event);
            }
            Ok(())
        })
        .await?;
        if result.is_none() && reply.code == computers::TIMEOUT {
            return Err("Claude Code did not finish in time. Ask for a smaller step.".into());
        }
        claude::closing(result.as_ref(), &reply, &self.name)
    }
}
