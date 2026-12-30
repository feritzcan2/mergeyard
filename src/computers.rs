//! The computers that do the work. A person connects their own computer. It
//! opens the connection itself, so it needs no reachable address. The server
//! keeps the queue and every decision, and hands each job a GitHub token.
pub mod access;
pub mod agents;
mod client;
mod clone;
mod container;
mod coordination;
pub use coordination::*;
mod description;
mod github_cli;
#[cfg_attr(unix, path = "computers/group/unix.rs")]
#[cfg_attr(windows, path = "computers/group/windows.rs")]
mod group;
pub mod images;
// Only the Linux program in a container runs jobs this way.
#[cfg_attr(not(unix), allow(dead_code))]
mod inside;
mod local;
mod look;
mod place;
mod server;
pub mod sign_in;
pub mod source;
#[cfg_attr(unix, path = "computers/system/unix.rs")]
#[cfg_attr(windows, path = "computers/system/windows.rs")]
pub(crate) mod system;
pub mod tools;
pub mod ways;
mod window;
pub use access::Pass;
pub(crate) use client::trusting;
pub use client::{allow, connect};
pub use client::{http, reason};
#[cfg(unix)]
pub use inside::run as run_inside;
pub use place::prepare;
use serde::{Deserialize, Serialize};
pub use server::{assign, change, invite, link, pair};
use std::time::Duration;
pub use tools::Tools;

/// The exit status of an operation that this computer cannot do.
const REFUSED: i32 = 3;
/// The exit status of a process that used up its time.
pub const TIMEOUT: i32 = 124;

/// What an operation says while it runs, usually the output of a program. To
/// open or try a job can take minutes. There a line names the step that begins,
/// and a line after a tab is output of that step.
pub type Line<'a> = &'a mut (dyn FnMut(&str) -> Result<(), String> + Send);

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Reply {
    pub code: i32,
    pub out: String,
    /// What a person can do there about a failure of the agent.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub advice: String,
    /// What Assistant could do on the computer about a failed `Try`, as the plan
    /// that a person approves.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub remedy: String,
    /// The answer to `Check`. Earlier programs leave it out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub place: Option<Place>,
    /// The agents that it can run, in the answer to `Check`. An earlier program
    /// leaves it out. It can only run Claude Code, with `Op::Claude`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agents: Option<Vec<agents::Installed>>,
    /// The ways to run jobs that it has, in the answer to `Check`. An earlier
    /// program leaves them out. It only has the usual one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ways: Option<Vec<ways::Way>>,
    /// Whether it can get code from any address, in the answer to `Check`. An
    /// earlier program would look for the project on GitHub.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub sources: bool,
    /// The answer to `Refs`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refs: Option<Box<source::Refs>>,
    /// The answer to `Folder`. None if the person closed the window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<Box<source::Folder>>,
}
/// How and where a computer runs its jobs, in its own words. The server only
/// keeps and shows them.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Place {
    pub way: String,
    pub folder: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Turn {
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<Effort>,
    pub system: String,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<images::Image>,
    pub session: String,
    pub resume: bool,
    pub seconds: u64,
    /// Report token use while the agent works, where that has to be asked for.
    pub partial: bool,
    /// Opens MergeYard's own tools. Empty without them.
    pub tools: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Op {
    /// Whether the required programs are installed.
    Check,
    /// Without a commit the folder stays empty.
    Open {
        key: String,
        repo: String,
        commit: String,
        /// The branch to have the commit on. Without it, as from an earlier
        /// server, the commit is on none.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        branch: Option<String>,
        /// The target branch, for computers that keep build output.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        base_branch: Option<String>,
        /// Without it Git uses the sign-in of the computer's user.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pass: Option<Box<Pass>>,
        /// Where the code comes from, if the project is not one on GitHub.
        /// `repo` then only names it in folders.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<Box<source::Source>>,
        /// The way that the project chose. Without it the computer uses its
        /// first one.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        choice: Option<ways::Choice>,
        #[serde(default, skip_serializing_if = "ways::Values::is_empty")]
        values: ways::Values,
    },
    /// Starts a way without any code, to see whether jobs can run in it. The
    /// output says what it does, and the reply is the one of `Check` there.
    Try {
        key: String,
        repo: String,
        /// The address that its owner has to allow, instead of `repo`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        address: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        choice: Option<ways::Choice>,
        #[serde(default, skip_serializing_if = "ways::Values::is_empty")]
        values: ways::Values,
    },
    /// The branches of a repository. It needs no job.
    Refs { source: Box<source::Source> },
    /// What is in a folder of this computer, so that a person can choose a
    /// repository that is already there.
    Folder {
        path: String,
        /// Lets the person choose it in a window on this computer's screen.
        #[serde(default)]
        ask: bool,
    },
    /// Keeps a text as a file for the agent, outside the source. The reply is
    /// the folder of these files.
    Give {
        key: String,
        name: String,
        text: String,
    },
    Shell {
        key: String,
        script: String,
        seconds: u64,
    },
    /// One turn of an agent. The output is one `agents::Progress` in each line.
    Agent {
        key: String,
        agent: String,
        turn: Turn,
    },
    /// The same for Claude Code with its own output. Only earlier programs and
    /// earlier servers use it.
    Claude { key: String, turn: Turn },
    /// What goes on around the job now, as one `look::Look`. Only for a way
    /// that says it can tell.
    Look { key: String },
    /// Something was installed for the job. What it runs from now on finds it.
    Refresh { key: String },
    /// Deletes what a switch of this way keeps for a project between its jobs.
    /// Only for a switch that says it can. The output says what it did.
    Clear {
        key: String,
        repo: String,
        way: String,
        field: String,
    },
    Close {
        key: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        completed: bool,
    },
    /// The sign-in of an agent's program for this computer's user. The output
    /// is what the person has to do, as one `agents::Ask`. The exit status says
    /// whether it worked.
    SignIn {
        key: String,
        agent: String,
        /// Which kind of account, where the program knows more than one.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        account: Option<agents::Account>,
        /// Where the program is, as in `Open`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        choice: Option<ways::Choice>,
    },
    /// Imports a subscription sign-in on the computer, never on the server.
    Import {
        key: String,
        agent: String,
        credential: agents::Credential,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        choice: Option<ways::Choice>,
    },
    /// Installs an agent's program for this computer's user, with the installer
    /// of its maker, or GitHub CLI. The exit status says whether it worked.
    Install { key: String, agent: String },
    /// The code that the person got, for the open sign-in with this key.
    Answer { key: String, text: String },
}
impl Op {
    /// The job or the sign-in that it belongs to.
    fn key(&self) -> &str {
        match self {
            Self::Check | Self::Refs { .. } | Self::Folder { .. } => "",
            Self::Open { key, .. }
            | Self::Try { key, .. }
            | Self::Give { key, .. }
            | Self::Shell { key, .. }
            | Self::Agent { key, .. }
            | Self::Claude { key, .. }
            | Self::Look { key }
            | Self::Refresh { key }
            | Self::Clear { key, .. }
            | Self::Close { key, .. }
            | Self::SignIn { key, .. }
            | Self::Import { key, .. }
            | Self::Install { key, .. }
            | Self::Answer { key, .. } => key,
        }
    }
}

/// Server to computer.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum Order {
    Start { call: u64, op: Box<Op> },
    Stop { call: u64 },
}
/// Computer to server.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum Event {
    Line { call: u64, text: String },
    Done { call: u64, reply: Reply },
    Failed { call: u64, reason: String },
}
/// How long a link may be silent. The server sends a ping more than twice in
/// this time. Sending can still seem to work long after the other end is gone,
/// so only what arrives counts.
fn silence() -> Duration {
    // Tests do not wait for a minute.
    let shorter = std::env::var("MERGEYARD_FIXTURE_SILENCE").ok();
    let seconds = shorter.filter(|_| cfg!(debug_assertions));
    Duration::from_secs(seconds.and_then(|v| v.parse().ok()).unwrap_or(75))
}

/// How much the model thinks. Every program takes the same names.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Effort {
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}
impl Effort {
    pub fn name(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Xhigh => "xhigh",
            Self::Max => "max",
        }
    }
}

pub fn valid_repo(repo: &str) -> bool {
    !repo.is_empty()
        && repo.len() <= 150
        && repo.split('/').count() == 2
        && repo.split('/').all(|s| {
            !s.is_empty()
                && s != "."
                && s != ".."
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        })
}

pub(crate) fn endpoint(default: &str) -> String {
    #[cfg(debug_assertions)]
    if let Some(base) = std::env::var("MERGEYARD_FIXTURE_URL")
        .ok()
        .filter(|s| s.starts_with("http://127.0.0.1:"))
    {
        return base;
    }
    default.to_owned()
}

/// One line of output, with every character escaped.
const MAX_MESSAGE: usize = 64 * 1024 * 1024;

#[cfg(test)]
mod protocol_tests {
    use super::Op;

    #[test]
    fn older_messages_do_not_request_retention() {
        let open: Op =
            serde_json::from_str(r#"{"op":"open","key":"one","repo":"org/repo","commit":"abc"}"#)
                .unwrap();
        assert!(matches!(
            open,
            Op::Open {
                base_branch: None,
                ..
            }
        ));
        let close: Op = serde_json::from_str(r#"{"op":"close","key":"one"}"#).unwrap();
        assert!(matches!(
            close,
            Op::Close {
                completed: false,
                ..
            }
        ));
    }
}
