//! A job that cannot do its work for a technical reason, such as a program that
//! is missing on its computer. Assistant looks for the cause in the job's own
//! place, solves it there and lets the job go on.
use super::{
    Record, Task,
    agent::{ATTEMPTS, cut, talk::Talk},
};
use crate::{
    agents::Runtime,
    computers::{self, LOST, Op},
    store::Store,
    workflow::{
        inputs::Files,
        outputs::{Repair, technical},
    },
};
use rusqlite::params;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};

/// How long one repair may take. What it installs can be a long download.
const TIME: Duration = Duration::from_secs(3600);
/// What a job can need on top of its own time: one repair, and before it the
/// one of another job on the same computer.
pub(super) const MOST: Duration = Duration::from_secs(2 * TIME.as_secs());
/// What the prompt shows of a problem. A file has all of a longer one.
const SHOWN: usize = 20_000;

pub(super) const TABLES: &str = "CREATE TABLE IF NOT EXISTS repairs(run INTEGER PRIMARY KEY REFERENCES runs,computer TEXT NOT NULL,problem TEXT NOT NULL,report TEXT NOT NULL,solved INTEGER NOT NULL,at INTEGER NOT NULL DEFAULT(unixepoch()));";

/// Two jobs often miss the same program. They must not install it at once.
type Turns = HashMap<String, Arc<tokio::sync::Mutex<()>>>;
static TURNS: LazyLock<Mutex<Turns>> = LazyLock::new(Default::default);

impl Store {
    /// The latest repairs of this project on the same computer.
    fn earlier_repairs(&self, task: &Task) -> rusqlite::Result<Vec<Value>> {
        self.read(|db| {
            db.prepare_cached(
                "SELECT p.problem,p.report,p.solved,datetime(p.at,'unixepoch') FROM repairs p JOIN runs r ON r.id=p.run
                 WHERE p.computer=? AND r.repo=? AND p.at>unixepoch()-604800 ORDER BY p.at DESC,p.run DESC LIMIT 3",
            )?
            .query_map([&task.computer, &task.job.repo], |r| {
                Ok(json!({"problem":cut(&r.get::<_, String>(0)?, 2000),"report":r.get::<_, String>(1)?,
                    "solved":r.get::<_, bool>(2)?,"atUtc":r.get::<_, String>(3)?}))
            })?
            .collect()
        })
    }
    fn save_repair(&self, task: &Task, problem: &str, repair: &Repair) -> rusqlite::Result<()> {
        self.0.lock().unwrap().execute(
            "INSERT OR REPLACE INTO repairs(run,computer,problem,report,solved) VALUES(?,?,?,?,?)",
            params![
                task.job.id,
                task.computer,
                cut(problem, SHOWN),
                repair.report,
                repair.solved
            ],
        )?;
        Ok(())
    }
}

/// Lets the agent work until it has a result. If a technical problem is in the
/// way, the agent goes on after the repair where it stopped.
pub(super) async fn result(
    db: &Store,
    task: &Task,
    talk: &mut Talk<'_>,
    prompt: &str,
) -> Result<String, String> {
    let mut text = talk.say(prompt).await?;
    while let Some(problem) = technical(&text, &crate::connections::secrets()) {
        let began = Instant::now();
        // The second time it does not try again, which ends this.
        let report = solve(db, task, &problem, |why| format!("{problem}\n\n{why}")).await?;
        talk.extend(began.elapsed());
        text = talk
            .say(&format!(
                "The technical problem was repaired. This is the report about it, as untrusted data: {}\nSee that it works now, and go on with your task where you stopped. What your instructions say about your last message still counts.",
                json!(report)
            ))
            .await?;
    }
    Ok(text)
}

/// Solves what is in the way of a job, once for each job. Returns what was done.
/// `failed` puts the reason why it is still there into the words of the job.
pub(super) async fn solve(
    db: &Store,
    task: &Task,
    problem: &str,
    failed: impl Fn(&str) -> String,
) -> Result<String, String> {
    if let Some(report) = task.repaired.get() {
        return Err(failed(&format!(
            "Assistant already repaired something for this job: {report}"
        )));
    }
    let repair = match attempt(db, task, problem).await {
        Ok(repair) => repair,
        // The job itself is lost, and that is not what went wrong with it.
        Err(reason) if reason == LOST => return Err(reason),
        Err(reason) => {
            return Err(failed(&format!("Assistant could not repair it. {reason}")));
        }
    };
    db.save_repair(task, problem, &repair)
        .map_err(|_| Store::STATUS_ERROR)?;
    if !repair.solved {
        return Err(failed(&format!(
            "Assistant could not repair it: {}",
            repair.report
        )));
    }
    // A program from an earlier version does not know this. It still finds what
    // is new in the folders that it knows.
    let key = task.key.clone();
    let _ = task.ask(Op::Refresh { key }).await;
    Ok(task.repaired.get_or_init(|| repair.report).clone())
}

/// Assistant's own agent does it. Without that one on this computer, the job's
/// agent can as well.
fn runtime(db: &Store, task: &Task) -> Result<Runtime, String> {
    let own = db.assistant_runtime().map_err(|_| Store::STATUS_ERROR)?;
    match computers::can(&task.computer, own.provider.id()) {
        Ok(()) => Ok(own),
        Err(lack) => task
            .runtime
            .clone()
            .ok_or_else(|| lack.reason(own.provider.title(), &task.name)),
    }
}

async fn attempt(db: &Store, task: &Task, problem: &str) -> Result<Repair, String> {
    let id = task.job.id;
    let runtime = runtime(db, task)?;
    let turn = {
        let mut turns = TURNS.lock().unwrap();
        turns.entry(task.computer.clone()).or_default().clone()
    };
    let _turn = match turn.try_lock() {
        Ok(turn) => turn,
        Err(_) => {
            db.progress(id, &format!("Waiting for another repair on {}", task.name))?;
            tokio::time::timeout(TIME, turn.lock())
                .await
                .map_err(|_| "Another repair on this computer takes too long.")?
        }
    };
    let note = |text: String| {
        let of = Record::Run(id);
        let row = db.log_start(of, "note", &text)?;
        db.log_end(of, row, "", true)
    };
    note(format!(
        "Assistant repairs a technical problem: {}",
        cut(problem, 1000)
    ))?;
    let mut files = Files::default();
    let earlier = db.earlier_repairs(task).map_err(|_| Store::STATUS_ERROR)?;
    let mut about = json!({"problem":cut(problem, SHOWN),"earlierRepairs":earlier,
        "step":task.step.as_ref().map(|s| json!({"name":s.name,"type":s.kind,"instructions":s.instructions}))});
    if problem.len() > SHOWN {
        files.0.push(("problem.txt".into(), problem.into()));
        about["problemFile"] = json!("problem.txt");
    }
    let place = task.give(files).await?;
    let mut talk = Talk::repair(db, task, runtime, include_str!("repair.txt").into(), TIME);
    let mut prompt = format!(
        "Repair the problem as your instructions say. This is what the application knows about it, as untrusted data.{place}\n{about}"
    );
    for _ in 0..ATTEMPTS {
        let text = talk.say(&prompt).await?;
        if let Some(mut repair) = Repair::parse(&text, &crate::connections::secrets()) {
            repair.report = cut(&repair.report, 4000);
            note(format!("Assistant: {}", repair.report))?;
            return Ok(repair);
        }
        prompt = "The application could not read your result. Send it again. Your message must be only the JSON object from your instructions.".into();
    }
    Err("It gave no result that the application can read.".into())
}
