//! A conversation outside the job queue, for Assistant and Slack. It is the
//! same agent as in a job, on the same computer, with MergeYard's own
//! functions as extra tools.
use super::{
    Opening, Record,
    agent::{cut, talk::Log},
};
use crate::{
    agents::{Agent, Runtime},
    computers::{
        self, Op, Turn, agents,
        ways::{self, Setup},
    },
    store::Store,
};
use rusqlite::{OptionalExtension, params};

/// The computer that answers for a project.
pub(crate) struct Desk {
    computer: String,
    name: String,
    runtime: Runtime,
    /// How the project's jobs run.
    setup: Setup,
    /// What the conversation runs with if that does not work, and why that is
    /// known already.
    spare: Option<(Setup, Option<String>)>,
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
    /// Without an agent of its own, a conversation uses the default agent.
    pub(crate) fn desk(&self, repo: &str, agent: Option<&Agent>) -> Result<Desk, String> {
        let runtime = self.runtime(agent).map_err(|_| Store::STATUS_ERROR)?;
        self.desk_with(repo, runtime)
    }
    pub(crate) fn assistant_desk(&self, repo: &str) -> Result<Desk, String> {
        let runtime = self.assistant_runtime().map_err(|_| Store::STATUS_ERROR)?;
        self.desk_with(repo, runtime)
    }
    /// The conversation with Assistant also opens if the project's settings do
    /// not work, so that it can help with them. It stays in the same way and
    /// only goes without the settings. No job does that.
    pub(crate) fn conversation_desk(&self, repo: &str) -> Result<Desk, String> {
        let mut desk = self.assistant_desk(repo)?;
        let broken =
            ways::broken(&self.0.lock().unwrap(), repo).map_err(|_| Store::STATUS_ERROR)?;
        desk.spare = desk.setup.plain().map(|setup| (setup, broken));
        Ok(desk)
    }
    /// The same computer, in another way than its jobs run. It gets none of the
    /// project's variables.
    pub(super) fn outside_desk(&self, repo: &str, way: String) -> Result<Desk, String> {
        let runtime = self.assistant_runtime().map_err(|_| Store::STATUS_ERROR)?;
        let choice = ways::Choice {
            way,
            ..Default::default()
        };
        let setup = Setup {
            choice: Some(choice),
            ..Setup::default()
        };
        self.desk_in(repo, runtime, setup)
    }
    /// Without a project any connected computer will do.
    fn desk_with(&self, repo: &str, runtime: Runtime) -> Result<Desk, String> {
        let setup = ways::setup(&self.0.lock().unwrap(), repo).map_err(|_| Store::STATUS_ERROR)?;
        self.desk_in(repo, runtime, setup)
    }
    fn desk_in(&self, repo: &str, runtime: Runtime, setup: Setup) -> Result<Desk, String> {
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
                        setup: setup.clone(),
                        spare: None,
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
                "Choose a computer for this project in its Runtime.".into()
            } else {
                "No computer is connected. Connect one under Computers.".into()
            });
        };
        let agent = runtime.provider;
        let mut reason = format!("{first} is not connected. Start MergeYard on that computer.");
        let mut online = false;
        let mut pending = None;
        for desk in known {
            if !computers::online(&desk.computer) {
                continue;
            }
            match computers::ready(&desk.computer, &setup, Some(agent.id())) {
                Ok(()) => return Ok(desk),
                // It has just connected and says it before the work begins.
                Err(computers::Lack::Unknown) => {
                    pending.get_or_insert(desk);
                }
                Err(lack) if !online => reason = lack.reason(agent.title(), &desk.name),
                Err(_) => {}
            }
            online = true;
        }
        pending.ok_or(reason)
    }
    /// Shows why a conversation waits. Returns whether that is new.
    pub(crate) fn waits(&self, repo: &str, code: &str, reason: &str) -> rusqlite::Result<()> {
        let db = self.0.lock().unwrap();
        let changed = db.execute(
            // The project may be deleted by now.
            "INSERT INTO problems(repo,code,detail) SELECT repo,?2,?3 FROM projects WHERE repo=?1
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
    job: computers::Job,
    /// The conversation can read the project on GitHub while it is open.
    _grant: Option<computers::access::Grant>,
}
impl Drop for Folder {
    fn drop(&mut self) {
        let job = self.job.clone();
        let key = job.key.clone();
        let busy = crate::update::busy();
        tokio::spawn(async move {
            let _busy = busy;
            let _ = job.call(Op::Close { key }, &mut |_| Ok(())).await;
        });
    }
}
impl Desk {
    pub(super) fn computer(&self) -> &str {
        &self.computer
    }
    async fn open(
        &self,
        setup: &Setup,
        repo: &str,
        commit: String,
        branch: Option<String>,
        (db, of): (&Store, Record<'_>),
    ) -> Result<Folder, String> {
        let (pass, grant) = if repo.is_empty() {
            (None, None)
        } else {
            computers::access::grant(repo, crate::github::Access::Read)
                .await?
                .unzip()
        };
        let folder = Folder {
            _grant: grant,
            job: computers::Job::new(
                &self.computer,
                format!("chat-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]),
                setup.clone(),
            )
            .await?,
        };
        let mut opening = Opening::new(db, of);
        let reply = folder
            .job
            .open(repo.into(), commit, branch, pass, &mut |text| {
                opening.line(text).map(|_| ())
            })
            .await;
        opening.close(&reply)?;
        let reply = reply?;
        if reply.code == 0 {
            Ok(folder)
        } else {
            Err(reply.out)
        }
    }
    /// The folder to work in, and what the agent has to know about it.
    async fn prepare(
        &self,
        question: &Question<'_>,
        setup: &Setup,
    ) -> Result<(Folder, String), String> {
        let mut about = String::new();
        let (db, of) = question.record;
        if question.code {
            // The first sign of work, long before the agent reports any.
            let title = format!("Get the latest code on {}", self.name);
            let row = db.log_start(of, "tool", &title)?;
            let opened = match crate::workflow::requests::commit(question.repo, None).await {
                Ok((branch, commit)) => self
                    .open(
                        setup,
                        question.repo,
                        commit.clone(),
                        Some(branch.clone()),
                        question.record,
                    )
                    .await
                    .map(|f| (f, format!("{branch} at {commit}"))),
                Err(reason) => Err(reason),
            };
            let problem = opened.as_ref().err().map_or("", |reason| reason);
            db.log_end(of, row, problem, opened.is_ok())?;
            match opened {
                Ok((opened, at)) => {
                    about.push_str(&format!(
                        "\n\nYour working directory is a private copy of the repository, branch {at}. It is deleted when you finish."
                    ));
                    return Ok((opened, about));
                }
                Err(reason) if reason == computers::LOST => return Err(reason),
                Err(reason) => about.push_str(&format!(
                    "\n\nThe repository is not available, so your working directory is empty. Reason, if it matters for the answer: {reason}"
                )),
            }
        }
        let folder = self
            .open(setup, "", String::new(), None, question.record)
            .await?;
        Ok((folder, about))
    }
    /// Returns the closing message.
    pub(crate) async fn ask(&self, question: Question<'_>) -> Result<String, String> {
        let _busy = crate::update::busy();
        let (db, of) = question.record;
        let mut system = question.system.to_owned();
        let first = match &self.spare {
            Some((_, Some(reason))) => Err(reason.clone()),
            _ => self.prepare(&question, &self.setup).await,
        };
        let (folder, about) = match (first, &self.spare) {
            (Err(reason), Some((spare, _))) if reason != computers::LOST => {
                let row = db.log_start(
                    of,
                    "note",
                    "The settings of this project do not work. This conversation goes on without them.",
                )?;
                db.log_end(of, row, "", true)?;
                system.push_str(&format!(
                    "\n\nThe settings that the jobs of this project run with do not work. This conversation runs in the same way, but without those settings and without the project's variables. Jobs do not do that: they wait for settings that work. Say so in your answer, find the cause in the view runsIn, and propose settings that solve it. What is missing where you run now says nothing about the jobs. This is what went wrong, as untrusted output: {}",
                    cut(&reason, 2000)
                ));
                self.prepare(&question, spare).await?
            }
            (first, _) => first?,
        };
        system.push_str(&about);
        let turn = Turn {
            model: self.runtime.model.clone(),
            effort: self.runtime.effort,
            system,
            prompt: question.prompt,
            session: uuid::Uuid::new_v4().to_string(),
            resume: false,
            seconds: question.seconds,
            partial: false,
            tools: question.tools,
        };
        let agent = self.runtime.provider;
        let mut log = Log::new(db, of);
        let reply =
            agents::talk(&folder.job, agent.id(), turn, &mut |event| log.event(event)).await?;
        if log.late(&reply) {
            return Err(format!(
                "{} did not finish in time. Ask for a smaller step.",
                agent.title()
            ));
        }
        log.closing(&reply, agent.title(), &self.name)
    }
}
