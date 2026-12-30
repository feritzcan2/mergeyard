//! One conversation with an agent on the job's computer. It has all of its own
//! tools and is signed in there.
use super::{Record, cut};
use crate::{
    agents::Runtime,
    computers::{
        Reply, TIMEOUT, Turn,
        agents::{self, Progress},
        ways,
    },
    runner::Task,
    store::Store,
};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

/// Records what an agent reports while it works.
pub(in super::super) struct Log<'a> {
    db: &'a Store,
    of: Record<'a>,
    /// Who works, in the line that everyone can see.
    who: &'static str,
    commands: u32,
    calls: HashMap<String, i64>,
    limit: Option<u64>,
    /// The tokens of the conversation before this turn, and with it.
    before: u64,
    used: u64,
    end: Option<End>,
}
/// How a turn ended.
struct End {
    ok: bool,
    text: String,
    signed_out: bool,
}
impl<'a> Log<'a> {
    pub fn new(db: &'a Store, of: Record<'a>) -> Self {
        Self {
            db,
            of,
            who: "Agent",
            commands: 0,
            calls: HashMap::new(),
            limit: None,
            before: 0,
            used: 0,
            end: None,
        }
    }
    pub fn event(&mut self, event: Progress) -> Result<(), String> {
        match event {
            Progress::Note { text } => {
                let row = self.db.log_start(self.of, "note", &text)?;
                self.db.log_end(self.of, row, "", true)?;
            }
            Progress::Started { id, command, title } => {
                if command {
                    self.commands += 1;
                    if let Record::Run(run) = self.of {
                        // Everyone can see this line. The command itself is for administrators.
                        self.db
                            .progress(run, &format!("{} · command {}", self.who, self.commands))?;
                    }
                }
                let kind = if command { "command" } else { "tool" };
                let row = self.db.log_start(self.of, kind, &title)?;
                self.calls.insert(id, row);
            }
            Progress::Ended { id, text, ok } => {
                if let Some(row) = self.calls.remove(&id) {
                    self.db.log_end(self.of, row, &text, ok)?;
                }
            }
            Progress::Used { tokens } => self.count(self.before + tokens)?,
            Progress::Total { tokens } => self.count(tokens)?,
            Progress::Finished {
                ok,
                text,
                signed_out,
            } => {
                self.end = Some(End {
                    ok,
                    text,
                    signed_out,
                });
            }
            Progress::Unknown => {}
        }
        Ok(())
    }
    fn count(&mut self, tokens: u64) -> Result<(), String> {
        self.used = self.used.max(tokens);
        // What is finished stays finished. The next turn does not begin.
        match self.end {
            None => within(self.used, self.limit),
            Some(_) => Ok(()),
        }
    }
    /// Whether the agent ended because nobody is signed in.
    pub fn signed_out(&self) -> bool {
        self.end.as_ref().is_some_and(|end| end.signed_out)
    }
    /// The closing message, or why there is none.
    pub fn closing(self, reply: &Reply, agent: &str, computer: &str) -> Result<String, String> {
        let Some(end) = self.end else {
            return Err(format!(
                "{agent} stopped unexpectedly with status {} on {computer}. {}",
                reply.code,
                cut(reply.out.trim(), 600)
            ));
        };
        if end.ok {
            return Ok(end.text);
        }
        // Earlier programs send no advice.
        let advice = if reply.advice.is_empty() && end.signed_out {
            format!("{agent} is not signed in where this job runs.")
        } else {
            reply.advice.clone()
        };
        let said = cut(&end.text, 1000);
        let stop = if said.is_empty() || said.ends_with(['.', '!', '?', '…']) {
            ""
        } else {
            "."
        };
        let text = format!("{agent} could not finish on {computer}. {said}{stop} {advice}");
        Err(text.trim_end().into())
    }
    /// Whether the time was up before the agent finished.
    pub fn late(&self, reply: &Reply) -> bool {
        self.end.is_none() && reply.code == TIMEOUT
    }
}
fn within(used: u64, limit: Option<u64>) -> Result<(), String> {
    match limit.filter(|max| used >= *max) {
        Some(max) => Err(format!(
            "The agent reached its limit of {max} model tokens without finishing."
        )),
        None => Ok(()),
    }
}

pub(in super::super) struct Talk<'a> {
    db: &'a Store,
    task: &'a Task,
    runtime: Runtime,
    system: String,
    /// The most model tokens this conversation may use.
    limit: Option<u64>,
    end: Instant,
    /// Assistant works here for the job, not the job's agent.
    repairs: bool,
    session: String,
    started: bool,
    pub commands: u32,
    pub used: u64,
}
impl<'a> Talk<'a> {
    pub fn new(
        db: &'a Store,
        task: &'a Task,
        runtime: Runtime,
        system: String,
        limit: Option<u64>,
        time: Duration,
    ) -> Self {
        Self {
            db,
            task,
            runtime,
            system,
            limit,
            end: Instant::now() + time,
            repairs: false,
            session: uuid::Uuid::new_v4().to_string(),
            started: false,
            commands: 0,
            used: 0,
        }
    }
    /// The conversation of Assistant about what is in the way of the job.
    pub fn repair(
        db: &'a Store,
        task: &'a Task,
        runtime: Runtime,
        system: String,
        time: Duration,
    ) -> Self {
        Self {
            repairs: true,
            ..Self::new(db, task, runtime, system, None, time)
        }
    }
    /// Time in which the agent could not work does not count.
    pub fn extend(&mut self, by: Duration) {
        self.end += by;
    }
    /// Let the agent work until it finishes. Returns its closing message.
    pub async fn say(&mut self, prompt: &str) -> Result<String, String> {
        const OUT_OF_TIME: &str = "The agent reached its time limit without finishing. Raise the limit on this step or make the task smaller.";
        let late = if self.repairs {
            "It took too long."
        } else {
            OUT_OF_TIME
        };
        within(self.used, self.limit)?;
        let id = self.task.job.id;
        let seconds = self.end.saturating_duration_since(Instant::now()).as_secs();
        if seconds == 0 {
            return Err(late.into());
        }
        let agent = self.runtime.provider;
        let place = &self.task.name;
        let doing = if self.repairs {
            format!("Assistant is repairing a technical problem on {place}")
        } else {
            format!("{} is working on {place}", agent.title())
        };
        self.db.progress(id, &doing)?;
        let mut log = Log {
            commands: self.commands,
            limit: self.limit,
            before: self.used,
            used: self.used,
            who: if self.repairs {
                "Assistant repairs"
            } else {
                "Agent"
            },
            ..Log::new(self.db, Record::Run(id))
        };
        let turn = Turn {
            model: self.runtime.model.clone(),
            effort: self.runtime.effort,
            system: self.system.clone(),
            prompt: prompt.into(),
            images: Vec::new(),
            session: self.session.clone(),
            resume: self.started,
            seconds,
            partial: self.limit.is_some(),
            tools: String::new(),
        };
        self.started = true;
        let place = self.task.place()?;
        let reply = agents::talk(place, agent.id(), turn, &mut |event| log.event(event)).await?;
        self.commands = log.commands;
        self.used = log.used;
        if log.late(&reply) {
            return Err(late.into());
        }
        let Task {
            job,
            computer,
            name,
            setup,
            ..
        } = self.task;
        if log.signed_out() {
            ways::signed_out(self.db, &job.repo, computer, setup, agent.id()).await;
        }
        log.closing(&reply, agent.title(), &ways::spot(computer, name, setup))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> Store {
        Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap()
    }
    fn finished(ok: bool, text: &str, signed_out: bool) -> Progress {
        Progress::Finished {
            ok,
            text: text.into(),
            signed_out,
        }
    }

    #[test]
    fn a_limit_ends_the_work_but_not_what_is_finished() {
        let db = store();
        let log = || Log {
            limit: Some(100),
            before: 60,
            used: 60,
            ..Log::new(&db, Record::Chat("one"))
        };
        let mut streamed = log();
        streamed.event(Progress::Used { tokens: 39 }).unwrap();
        // A program can repeat an older number.
        streamed.event(Progress::Total { tokens: 50 }).unwrap();
        assert_eq!(streamed.used, 99);
        assert!(streamed.event(Progress::Used { tokens: 40 }).is_err());
        assert!(log().event(Progress::Total { tokens: 100 }).is_err());
        let mut late = log();
        late.event(finished(true, "Done", false)).unwrap();
        late.event(Progress::Total { tokens: 140 }).unwrap();
        assert_eq!(late.used, 140);
        assert!(within(late.used, late.limit).is_err());
    }

    #[test]
    fn a_refused_sign_in_says_what_to_do() {
        let db = store();
        let closing = |event: Option<Progress>, reply: &Reply| {
            let mut log = Log::new(&db, Record::Chat("one"));
            if let Some(event) = event {
                log.event(event).unwrap();
            }
            log.closing(reply, "Codex", "Desk")
        };
        let mut reply = Reply::default();
        let refused = || Some(finished(false, "Invalid key", true));
        assert_eq!(
            closing(refused(), &reply).unwrap_err(),
            "Codex could not finish on Desk. Invalid key. Codex is not signed in where this job runs."
        );
        reply.advice = "Do this.".into();
        assert_eq!(
            closing(refused(), &reply).unwrap_err(),
            "Codex could not finish on Desk. Invalid key. Do this."
        );
        reply.advice.clear();
        assert_eq!(
            closing(Some(finished(false, "Overloaded.", false)), &reply).unwrap_err(),
            "Codex could not finish on Desk. Overloaded."
        );
        assert_eq!(
            closing(Some(finished(true, "I fixed /login", false)), &reply).unwrap(),
            "I fixed /login"
        );
        reply.code = 2;
        reply.out = "bad option".into();
        assert_eq!(
            closing(None, &reply).unwrap_err(),
            "Codex stopped unexpectedly with status 2 on Desk. bad option"
        );
    }
}
