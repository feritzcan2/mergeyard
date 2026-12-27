//! The coding agents that a computer can run. Each one has a file here that
//! starts its program, says in common events what it does, and removes what it
//! leaves behind. Nothing outside knows the output of any of them.
mod claude;
mod codex;

use super::{Lack, Line, Op, Reply, Turn, place::Here};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::process::Command;

/// What an agent reports while it works on one turn, one line for each.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum Progress {
    Note {
        text: String,
    },
    /// A command or another tool. `id` connects it with its end.
    Started {
        id: String,
        command: bool,
        title: String,
    },
    Ended {
        id: String,
        text: String,
        ok: bool,
    },
    /// Model tokens without cache reads, since this turn began.
    Used {
        tokens: u64,
    },
    /// The same since the conversation began.
    Total {
        tokens: u64,
    },
    /// The closing message, or why there is none. Without this event the
    /// program stopped by itself.
    Finished {
        ok: bool,
        text: String,
        #[serde(default)]
        signed_out: bool,
    },
    /// Something that only a newer program says.
    #[serde(other)]
    Unknown,
}
pub type Watch<'a> = &'a mut (dyn FnMut(Progress) -> Result<(), String> + Send);

/// An agent that is installed on a computer, in the answer to `Check`.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Installed {
    pub id: String,
    pub version: String,
    /// Empty where the program does not list them.
    #[serde(default)]
    pub models: Vec<Model>,
}
/// A model that the program offers to this computer's user.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Model {
    pub id: String,
    /// What the program uses when nobody chooses.
    #[serde(default)]
    pub usual: bool,
    pub effort: String,
    pub efforts: Vec<String>,
}
/// `run` is the program without arguments.
pub(super) async fn models(agent: &str, run: Command) -> Vec<Model> {
    match agent {
        codex::ID => codex::models(run).await,
        _ => Vec::new(),
    }
}

/// The ID of each agent and its program.
pub(super) const PROGRAMS: [(&str, &str); 2] =
    [(claude::ID, claude::PROGRAM), (codex::ID, codex::PROGRAM)];

/// One turn of an agent with all of its own tools and the sign-in of this
/// computer's user.
pub(super) async fn run(
    here: &Here,
    job: &Path,
    agent: &str,
    turn: Turn,
    line: Line<'_>,
) -> Result<Reply, String> {
    let mut signed_out = false;
    let mut watch = |event: Progress| {
        if let Progress::Finished {
            signed_out: out, ..
        } = &event
        {
            signed_out = *out;
        }
        line(&serde_json::to_string(&event).map_err(|_| "Cannot report the agent's work")?)
    };
    let (mut reply, advice) = match agent {
        claude::ID => (
            claude::run(here, job, turn, &mut watch).await?,
            claude::SIGN_IN,
        ),
        codex::ID => (
            codex::run(here, job, turn, &mut watch).await?,
            codex::SIGN_IN,
        ),
        _ => {
            return Err(
                "MergeYard on this computer does not know this agent. Update it there.".into(),
            );
        }
    };
    if signed_out {
        reply.advice = advice.into();
    }
    Ok(reply)
}
/// The way of earlier servers. They read the output of Claude Code themselves.
pub(super) async fn raw(
    here: &Here,
    job: &Path,
    turn: Turn,
    line: Line<'_>,
) -> Result<Reply, String> {
    claude::raw(here, job, turn, line).await
}
/// Where an agent keeps the conversations of a job by its folder. It has to be
/// asked while the job is still in the folder that it ran in.
pub(super) async fn history(job: &Path) -> Option<PathBuf> {
    claude::history(job).await
}
/// The agents keep every conversation. The server has its own record, and the
/// user's list of conversations should not fill up with jobs.
pub(super) async fn forget(job: &Path, history: Option<PathBuf>) {
    if let Some(history) = history {
        let _ = tokio::task::spawn_blocking(|| fs::remove_dir_all(history)).await;
    }
    let time = Duration::from_secs(60);
    if tokio::time::timeout(time, codex::forget(job))
        .await
        .is_err()
    {
        eprintln!("Removing the Codex conversations of a job took too long.");
    }
}

/// Lets an agent work on one turn. `agent` is one of the IDs above.
pub async fn talk(
    job: &super::Job,
    agent: &str,
    turn: Turn,
    watch: Watch<'_>,
) -> Result<Reply, String> {
    // A computer that has just connected says it in a moment.
    let mut rounds = 0;
    let route = loop {
        // Another connection says nothing about this job.
        if !job.here() {
            return Err(super::LOST.into());
        }
        match super::route(&job.computer, agent) {
            Ok(route) => break route,
            Err(Lack::Unknown) if rounds < 900 => rounds += 1,
            Err(lack) => return Err(lack.reason(agent, "the computer")),
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    let key = job.key.clone();
    if route.earlier {
        let mut decoder = claude::Decoder::default();
        return job
            .call(Op::Claude { key, turn }, &mut |line| {
                decoder.line(line).into_iter().try_for_each(&mut *watch)
            })
            .await;
    }
    let agent = agent.to_owned();
    job.call(
        Op::Agent { key, agent, turn },
        &mut |line| match serde_json::from_str(line) {
            Ok(event) => watch(event),
            Err(_) => Ok(()),
        },
    )
    .await
}

fn count(usage: &serde_json::Value, key: &str) -> u64 {
    usage[key].as_u64().unwrap_or_default()
}
fn value<'a>(values: &'a [(String, String)], name: &str) -> Option<&'a str> {
    values
        .iter()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.as_str())
}
fn home(values: &[(String, String)]) -> PathBuf {
    PathBuf::from(value(values, "HOME").unwrap_or_default())
}
