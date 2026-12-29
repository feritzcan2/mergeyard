//! The coding agents that a computer can run. Each one has a file here that
//! starts its program, says in common events what it does, and removes what it
//! leaves behind. Nothing outside knows the output of any of them.
pub(super) mod borrow;
mod claude;
mod codex;
mod imports;
pub use imports::Credential;
pub(super) use imports::{import, overlay};

use super::Op;
use super::{Line, Reply, TIMEOUT, Turn, local, place::Here};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::Duration,
};
use tokio::{process::Command, sync::mpsc};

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
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Installed {
    pub id: String,
    pub version: String,
    /// The program itself says that nobody is signed in. Work still goes to it,
    /// because a project can bring a sign-in of its own.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub signed_out: bool,
    /// The program itself says that somebody is signed in. Where it says
    /// neither, nobody knows.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub signed_in: bool,
    /// The agent uses the account of the computer that started this job.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub computer_account: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub account_problem: String,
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
/// Asks the program about its sign-in and its models. That uses no model.
/// `run` is the program without arguments.
pub(super) async fn look(agent: &str, version: String, run: Command) -> Installed {
    let shared_run = borrow::command(&run);
    let (signed_in, models) = match agent {
        claude::ID => (claude::has_sign_in(run).await, Vec::new()),
        codex::ID => codex::look(run).await,
        _ => Default::default(),
    };
    let mut installed = Installed {
        id: agent.into(),
        version,
        signed_out: signed_in == Some(false),
        signed_in: signed_in == Some(true),
        models,
        ..Installed::default()
    };
    if signed_in == Some(false) && borrow::eligible(agent, &shared_run) {
        match borrow::request(agent, None, false).await {
            Ok(Some(account)) => {
                let accepted = match &account {
                    borrow::Account::Claude { token } if agent == claude::ID => {
                        let mut run = shared_run;
                        run.env("CLAUDE_CODE_OAUTH_TOKEN", token);
                        claude::has_sign_in(run).await
                    }
                    borrow::Account::Codex { .. } if agent == codex::ID => {
                        let (signed, models) = codex::look_shared(shared_run, Some(&account)).await;
                        installed.models = models;
                        signed
                    }
                    _ => Some(false),
                };
                installed.computer_account = accepted == Some(true);
                installed.signed_in = installed.computer_account;
                installed.signed_out = !installed.signed_in;
                if !installed.signed_in {
                    installed.account_problem = "The agent could not use this computer's account. Update the agent in the container or sign in separately.".into();
                }
            }
            Err(reason) => installed.account_problem = reason,
            Ok(None) => (),
        }
    }
    installed
}

/// The ID of each agent and its program.
pub(super) const PROGRAMS: [(&str, &str); 2] =
    [(claude::ID, claude::PROGRAM), (codex::ID, codex::PROGRAM)];

/// Where the maker of a program offers its installer. It is a script for Unix
/// and another one for Windows, and needs no administrator.
struct Installer {
    site: &'static str,
    /// Without the ending.
    path: &'static str,
    /// What runs it on Unix.
    shell: &'static str,
}
/// Seconds for the download and the installation.
pub(super) const INSTALL_TIME: u64 = 900;
/// Installs the program for this computer's user, as the person would do it in
/// a terminal.
pub(super) async fn install(agent: &str) -> Result<Reply, String> {
    let (program, installer) = match agent {
        claude::ID => (claude::PROGRAM, claude::INSTALLER),
        codex::ID => (codex::PROGRAM, codex::INSTALLER),
        _ => {
            return Err(
                "MergeYard on this computer does not know this agent. Update it there.".into(),
            );
        }
    };
    let url = super::endpoint(installer.site) + installer.path;
    let (runner, arguments) = super::system::installer(&url, installer.shell);
    let mut run = local::program(runner)
        .await
        .ok_or_else(|| format!("Cannot find {runner} on this computer."))?;
    // Nobody is there to answer a question.
    run.args(arguments).env("CODEX_NON_INTERACTIVE", "1");
    let mut said = String::new();
    let mut line = |text: &str| {
        if !text.trim().is_empty() {
            said = text.trim().into();
        }
        Ok(())
    };
    let mut reply = local::follow(run, b"", INSTALL_TIME, &mut line).await?;
    if reply.code == TIMEOUT {
        reply.out = "The installation took too long. Try again.".into();
    } else if reply.code != 0 {
        let lines: Vec<_> = reply.out.lines().filter(|l| !l.trim().is_empty()).collect();
        let reason = lines[lines.len().saturating_sub(3)..].join("\n");
        let reason = if reason.is_empty() { said } else { reason };
        reply.out = format!("The installer failed. {reason}").trim_end().into();
    } else if local::program(program).await.is_none() {
        return Err(format!(
            "The installer finished, but {program} was not found on this computer afterwards."
        ));
    }
    Ok(reply)
}

/// What a person does to sign in, on any device with a browser.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Ask {
    pub url: String,
    /// What to enter on that page. Without it the page shows a code, and the
    /// program waits for that one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}
/// Who pays for the work of Claude Code.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Account {
    /// A plan of a person or an organization.
    Subscription,
    /// An organization in the Anthropic Console, which pays for what it uses.
    Console,
}
/// Seconds for the person.
const PATIENCE: u64 = 900;
/// The open sign-ins that wait for a code.
static WAITING: LazyLock<Mutex<HashMap<String, mpsc::UnboundedSender<Vec<u8>>>>> =
    LazyLock::new(Default::default);
struct Waiting(String);
impl Drop for Waiting {
    fn drop(&mut self) {
        WAITING.lock().unwrap().remove(&self.0);
    }
}
/// The program's own sign-in. It saves the result where it always does.
pub(super) async fn sign_in(
    key: String,
    agent: &str,
    account: Option<Account>,
    line: Line<'_>,
) -> Result<Reply, String> {
    let program = PROGRAMS.iter().find(|(id, _)| *id == agent);
    let (_, program) =
        program.ok_or("MergeYard on this computer does not know this agent. Update it there.")?;
    let run = local::program(program)
        .await
        .ok_or_else(|| format!("Cannot find {program}. Install it on this computer."))?;
    let token_file = (agent == claude::ID).then(|| imports::claude_file(&run));
    let mut ask = |ask: Ask| line(&serde_json::json!(ask).to_string());
    let mut reply = match agent {
        codex::ID => codex::sign_in(run, &mut ask).await?,
        _ => {
            let (sender, input) = mpsc::unbounded_channel();
            WAITING.lock().unwrap().insert(key.clone(), sender);
            let _waiting = Waiting(key);
            let account = account.ok_or("Choose an account for Claude Code.")?;
            claude::sign_in(run, account, input, &mut ask).await?
        }
    };
    if reply.code == 0
        && let Some(file) = token_file
    {
        imports::forget_token(&file)?;
    }
    if reply.code == TIMEOUT {
        reply.out = "Nobody finished the sign-in in time. Start it again.".into();
    } else if reply.code != 0 && reply.out.trim().is_empty() {
        reply.out = "The program did not sign in and gave no reason.".into();
    }
    Ok(reply)
}
pub(super) fn answer(key: &str, text: &str) -> Result<Reply, String> {
    let waiting = WAITING.lock().unwrap();
    let sender = waiting.get(key).ok_or("This sign-in has ended.")?;
    sender
        .send(format!("{text}\n").into_bytes())
        .map_err(|_| "This sign-in has ended.")?;
    Ok(Reply::default())
}
type Show<'a> = &'a mut (dyn FnMut(Ask) -> Result<(), String> + Send);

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
    let route = job
        .said(|| super::route(&job.computer, job.setup.way(), agent))
        .await?
        .map_err(|lack| lack.reason(agent, "the computer"))?;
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
        .find(|(key, _)| super::system::matches_key(key, name))
        .map(|(_, value)| value.as_str())
}
fn home(values: &[(String, String)]) -> PathBuf {
    PathBuf::from(value(values, super::system::HOME).unwrap_or_default())
}
