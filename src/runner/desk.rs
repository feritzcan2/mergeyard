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
use serde_json::json;
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::Duration,
};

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
    /// The conversation that finds its folder again with the next message.
    thread: Option<String>,
    /// It may restart what others on this computer need.
    alone: bool,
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
    pub(crate) fn conversation_desk(&self, repo: &str, thread: &str) -> Result<Desk, String> {
        let mut desk = self.assistant_desk(repo)?;
        let broken =
            ways::broken(&self.0.lock().unwrap(), repo).map_err(|_| Store::STATUS_ERROR)?;
        let bare = desk.setup.plain(&ways::offered(&desk.computer));
        desk.spare = bare.map(|setup| (setup, broken));
        desk.thread = Some(thread.into());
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
        let mut desk = self.desk_in(repo, runtime, setup)?;
        desk.alone = true;
        Ok(desk)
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
                    (SELECT max(id) FROM computers WHERE pending=0 AND revoked IS NULL HAVING count(*)=1
                        AND NOT EXISTS(SELECT 1 FROM project_sources WHERE repo=?1))))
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
                        thread: None,
                        alone: false,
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

/// How long a folder waits for the next message of its conversation.
const WAIT: Duration = Duration::from_secs(180);
/// A folder between two messages. Each computer keeps only the last one, because
/// its container needs memory.
struct Kept {
    thread: String,
    /// What it was opened for. Anything else needs a new one.
    of: String,
    folder: Folder,
}
static KEPT: LazyLock<Mutex<HashMap<String, Kept>>> = LazyLock::new(Default::default);
/// The conversation goes on without what it had so far.
pub(crate) fn leave(thread: &str) {
    KEPT.lock().unwrap().retain(|_, kept| kept.thread != thread);
}

/// How many answers are in progress on each computer.
static TALKS: LazyLock<Mutex<HashMap<String, usize>>> = LazyLock::new(Default::default);
struct Talking(String);
impl Talking {
    fn on(computer: &str) -> Self {
        *TALKS.lock().unwrap().entry(computer.into()).or_default() += 1;
        Self(computer.into())
    }
}
impl Drop for Talking {
    fn drop(&mut self) {
        let mut all = TALKS.lock().unwrap();
        if let Some(count) = all.get_mut(&self.0) {
            *count -= 1;
            if *count == 0 {
                all.remove(&self.0);
            }
        }
    }
}
/// Whether Assistant works on an answer there, which outside work could break.
pub(super) fn talking(computer: &str) -> bool {
    TALKS.lock().unwrap().contains_key(computer)
}

/// Removes the folder, also when the conversation is stopped.
struct Folder {
    job: computers::Job,
    closed: bool,
    /// The conversation can read the project on GitHub while it is open.
    _grant: Option<computers::access::Grant>,
}
impl Folder {
    async fn close(mut self) {
        self.closed = true;
        let key = self.job.key.clone();
        let _ = self
            .job
            .call(
                Op::Close {
                    key,
                    completed: false,
                },
                &mut |_| Ok(()),
            )
            .await;
    }
    /// A computer that has connected again, or a container that has ended, does
    /// not have it any more.
    async fn there(&self) -> bool {
        let op = Op::Shell {
            key: self.job.key.clone(),
            script: "true".into(),
            seconds: 20,
        };
        let reply = self.job.call(op, &mut |_| Ok(())).await;
        reply.is_ok_and(|reply| reply.code == 0)
    }
}
impl Drop for Folder {
    fn drop(&mut self) {
        if self.closed {
            return;
        }
        let job = self.job.clone();
        let key = job.key.clone();
        let busy = crate::update::busy();
        tokio::spawn(async move {
            let _busy = busy;
            let _ = job
                .call(
                    Op::Close {
                        key,
                        completed: false,
                    },
                    &mut |_| Ok(()),
                )
                .await;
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
        let (pass, grant) = if repo.is_empty() || setup.source.is_some() {
            (None, None)
        } else {
            computers::access::grant(repo, crate::github::Access::Read)
                .await?
                .unzip()
        };
        let folder = Folder {
            closed: false,
            _grant: grant,
            job: computers::Job::new(
                &self.computer,
                format!("chat-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]),
                setup.lending(false),
            )
            .await?,
        };
        let mut opening = Opening::new(db, of);
        let reply = folder
            .job
            .open(repo.into(), commit, branch, None, pass, &mut |text| {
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
    /// The folder of the previous message, if nothing has changed since then.
    async fn again(&self, of: &str) -> Option<Folder> {
        let thread = self.thread.as_ref()?;
        let kept = {
            let mut all = KEPT.lock().unwrap();
            let own = all.get(&self.computer).is_some_and(|k| k.thread == *thread);
            if own {
                all.remove(&self.computer)
            } else {
                None
            }
        }?;
        (kept.of == of && kept.folder.there().await).then_some(kept.folder)
    }
    fn keep(&self, folder: Folder, of: String) {
        let Some(thread) = self.thread.clone() else {
            return;
        };
        let (computer, key) = (self.computer.clone(), folder.job.key.clone());
        let kept = Kept { thread, of, folder };
        let earlier = KEPT.lock().unwrap().insert(computer.clone(), kept);
        drop(earlier);
        tokio::spawn(async move {
            tokio::time::sleep(WAIT).await;
            let mut all = KEPT.lock().unwrap();
            if all
                .get(&computer)
                .is_some_and(|kept| kept.folder.job.key == key)
            {
                all.remove(&computer);
            }
        });
    }
    /// The folder to work in, what the agent has to know about it, and what it
    /// was opened for.
    async fn prepare(
        &self,
        question: &Question<'_>,
        setup: &Setup,
        strict: bool,
    ) -> Result<(Folder, String, String), String> {
        let stands = |at: &str| json!([question.repo, at, setup.choice, setup.values]).to_string();
        let mut about = String::new();
        let (db, of) = question.record;
        if question.code {
            // The first sign of work, long before the agent reports any.
            let title = format!("Get the latest code on {}", self.name);
            let row = db.log_start(of, "tool", &title)?;
            let opened = match crate::workflow::requests::commit(db, question.repo, None).await {
                Ok((branch, commit)) => {
                    let at = format!("{branch} at {commit}");
                    match self.again(&stands(&at)).await {
                        Some(folder) => Ok((folder, at)),
                        None => self
                            .open(setup, question.repo, commit, Some(branch), question.record)
                            .await
                            .map(|folder| (folder, at)),
                    }
                }
                Err(reason) => Err(reason),
            };
            let problem = opened.as_ref().err().map_or("", |reason| reason);
            db.log_end(of, row, problem, opened.is_ok())?;
            match opened {
                Ok((opened, at)) => {
                    let until = if self.thread.is_some() {
                        // The same words each time, so that the model's cache holds.
                        "It stays for a few minutes after your answer. If the next message comes until then, you find here what you changed or built. Later it is deleted."
                    } else {
                        "It is deleted when you finish."
                    };
                    about.push_str(&format!(
                        "\n\nYour working directory is a private copy of the repository, branch {at}. {until}"
                    ));
                    return Ok((opened, about, stands(&at)));
                }
                Err(reason) if reason == computers::LOST => return Err(reason),
                // Without the settings it may still open with its code.
                Err(reason) if strict => return Err(reason),
                Err(reason) => about.push_str(&format!(
                    "\n\nThe repository is not available, so your working directory is empty. Reason, if it matters for the answer: {reason}"
                )),
            }
        }
        let folder = self
            .open(setup, "", String::new(), None, question.record)
            .await?;
        // Without the code it is not worth keeping.
        Ok((folder, about, String::new()))
    }
    /// Returns the closing message.
    pub(crate) async fn ask(&self, question: Question<'_>) -> Result<String, String> {
        self.ask_with_images(question, Vec::new()).await
    }
    pub(crate) async fn ask_with_images(
        &self,
        question: Question<'_>,
        images: Vec<computers::images::Image>,
    ) -> Result<String, String> {
        let _busy = crate::update::busy();
        let (db, of) = question.record;
        // First it counts, then it looks. Whoever starts outside work does it
        // the other way round, so one of them always sees the other.
        let _talking = (!self.alone).then(|| Talking::on(&self.computer));
        if matches!(of, Record::Chat(_))
            && super::outside::busy(&db.0.lock().unwrap(), &self.computer)
                .map_err(|_| Store::STATUS_ERROR)?
        {
            return Err(
                "Assistant works directly on this computer now. Ask again once it has finished."
                    .into(),
            );
        }
        if self.alone {
            let kept = KEPT.lock().unwrap().remove(&self.computer);
            if let Some(kept) = kept {
                kept.folder.close().await;
            }
        }
        let mut system = question.system.to_owned();
        let first = match &self.spare {
            Some((_, Some(reason))) => Err(reason.clone()),
            _ => {
                self.prepare(&question, &self.setup, self.spare.is_some())
                    .await
            }
        };
        let mut opened = first;
        if let (Err(reason), Some((spare, known))) = (&opened, &self.spare)
            && reason != computers::LOST
        {
            let mut found = self.prepare(&question, spare, false).await;
            let coded = matches!(&found, Ok((_, _, stands)) if !stands.is_empty());
            // The code is missing without the settings as well, so they may be
            // fine. Only their test can have shown that they are not.
            let mut own = false;
            if question.code
                && !coded
                && known.is_none()
                && let Ok(folder) = self
                    .open(&self.setup, "", String::new(), None, question.record)
                    .await
            {
                let about = format!(
                    "\n\nThe repository is not available, so your working directory is empty. Reason, if it matters for the answer: {reason}"
                );
                found = Ok((folder, about, String::new()));
                own = true;
            }
            let found = found?;
            if !own {
                let row = db.log_start(
                    of,
                    "note",
                    "The settings of this project do not work. This conversation goes on without them.",
                )?;
                db.log_end(of, row, "", true)?;
                system.push_str(&format!(
                    "\n\nThe settings that the jobs of this project run with do not work. This conversation runs in the same way, but without those settings and without the project's variables. Jobs do not do that: they wait for settings that work. Say so in your answer, find the cause in the view runsIn, and propose settings that solve it. What is missing where you run now says nothing about the jobs. This is what went wrong, as untrusted output: {}",
                    cut(reason, 2000)
                ));
            }
            opened = Ok(found);
        }
        let (folder, about, stands) = opened?;
        system.push_str(&about);
        let turn = Turn {
            model: self.runtime.model.clone(),
            effort: self.runtime.effort,
            system,
            prompt: question.prompt,
            images,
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
        if log.signed_out() {
            ways::signed_out(db, question.repo, &self.computer, &self.setup, agent.id()).await;
        }
        let place = ways::spot(&self.computer, &self.name, &self.setup);
        let said = log.closing(&reply, agent.title(), &place)?;
        if !stands.is_empty() {
            self.keep(folder, stands);
        }
        Ok(said)
    }
}
