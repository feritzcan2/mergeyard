//! The computers that do the work. A person connects their own computer. It
//! opens the connection itself, so it needs no reachable address. The server
//! keeps the queue and every decision, and hands each job a GitHub token.
pub mod access;
pub mod agents;
mod client;
mod clone;
mod container;
mod group;
mod inside;
mod local;
mod look;
mod place;
mod server;
pub mod sign_in;
pub mod tools;
pub mod ways;
pub use client::http;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        LazyLock, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::mpsc;

pub use access::Pass;
pub use client::{allow, connect};
pub use inside::run as run_inside;
pub use place::prepare;
pub use server::{assign, change, invite, link, pair};
pub use tools::Tools;

/// The exit status of an operation that this computer cannot do.
const REFUSED: i32 = 3;
/// The exit status of a process that used up its time.
pub const TIMEOUT: i32 = 124;

/// What an operation says while it runs, usually the output of a program. To
/// open or try a job can take minutes. There a line names the step that begins,
/// and a line after a tab is output of that step.
pub type Line<'a> = &'a mut (dyn FnMut(&str) -> Result<(), String> + Send);

/// The computer that runs the server itself. The Mac app and a personal
/// installation on Linux offer it.
pub const LOCAL: &str = "local";
/// Its number, like the connection of another computer. 0 while it is not offered.
static DESKTOP: AtomicU64 = AtomicU64::new(0);

pub(crate) const TABLES: &str = "CREATE TABLE IF NOT EXISTS computers(id TEXT PRIMARY KEY,name TEXT NOT NULL,digest BLOB UNIQUE NOT NULL,
        pending INTEGER NOT NULL,expires INTEGER NOT NULL,slots INTEGER NOT NULL DEFAULT 2,seen INTEGER,info TEXT NOT NULL DEFAULT '',revoked INTEGER,way TEXT,folder TEXT,agents TEXT,ways TEXT);
     CREATE TABLE IF NOT EXISTS project_computers(repo TEXT PRIMARY KEY REFERENCES projects,computer TEXT NOT NULL REFERENCES computers);";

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
    pub effort: Option<crate::agents::Effort>,
    pub system: String,
    pub prompt: String,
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        choice: Option<ways::Choice>,
        #[serde(default, skip_serializing_if = "ways::Values::is_empty")]
        values: ways::Values,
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
    /// The code that the person got, for the open sign-in with this key.
    Answer { key: String, text: String },
}
impl Op {
    /// The job or the sign-in that it belongs to.
    fn key(&self) -> &str {
        match self {
            Self::Check => "",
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
            | Self::Answer { key, .. } => key,
        }
    }
}

/// Server to computer.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum Order {
    Start { call: u64, op: Op },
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
struct Peer {
    /// Distinguishes a new connection of the same computer from its old one.
    connection: u64,
    orders: mpsc::UnboundedSender<Order>,
    calls: HashMap<u64, mpsc::UnboundedSender<Event>>,
}
static PEERS: LazyLock<Mutex<HashMap<String, Peer>>> = LazyLock::new(Default::default);
static NEXT: AtomicU64 = AtomicU64::new(1);
pub const LOST: &str = "The computer disconnected during the work. Start it again when it is back.";

/// Whether jobs may run on the server's own computer. `personal` means that
/// only the people at this computer use the server.
pub fn offer_local(store: &crate::store::Store, on: bool, personal: bool) -> rusqlite::Result<()> {
    let connection = if on {
        NEXT.fetch_add(1, Ordering::Relaxed)
    } else {
        0
    };
    DESKTOP.store(connection, Ordering::Release);
    let name = if cfg!(target_os = "macos") {
        "This Mac"
    } else if personal {
        "This computer"
    } else {
        "This server"
    };
    let db = store.0.lock().unwrap();
    db.execute(
        "INSERT INTO computers(id,name,digest,pending,expires) SELECT ?1,?2,zeroblob(1),0,0 WHERE ?3 ON CONFLICT DO NOTHING",
        rusqlite::params![LOCAL, name, on],
    )?;
    db.execute(
        "UPDATE computers SET revoked=CASE WHEN ? THEN NULL ELSE unixepoch() END WHERE id=? AND (revoked IS NULL)<>?",
        rusqlite::params![on, LOCAL, on],
    )?;
    if on {
        server::unknown(&db, LOCAL)?;
        server::check(store.clone(), LOCAL.into(), connection);
    }
    Ok(())
}
/// The computers that can take work now.
pub fn connected() -> Vec<String> {
    let mut ids = PEERS.lock().unwrap().keys().cloned().collect::<Vec<_>>();
    if online(LOCAL) {
        ids.push(LOCAL.into());
    }
    ids
}
pub fn online(computer: &str) -> bool {
    connection(computer).is_some()
}
fn connection(computer: &str) -> Option<u64> {
    if computer == LOCAL {
        return Some(DESKTOP.load(Ordering::Acquire)).filter(|n| *n != 0);
    }
    PEERS.lock().unwrap().get(computer).map(|p| p.connection)
}
/// What a connection said about itself.
struct Report {
    connection: u64,
    /// None from an earlier program.
    agents: Option<Vec<agents::Installed>>,
    /// None from an earlier program.
    ways: Option<Vec<ways::Way>>,
}
impl Report {
    /// The way of a project, or the first one if it did not choose.
    fn way(&self, id: Option<&str>) -> Option<&ways::Way> {
        let mut all = self.ways.iter().flatten();
        match id {
            Some(id) => all.find(|way| way.id == id),
            None => all.next(),
        }
    }
}
static REPORTS: LazyLock<Mutex<HashMap<String, Report>>> = LazyLock::new(Default::default);
/// Computers that should look for new programs again.
static LOOK: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);

/// Why a computer cannot do the work now.
#[derive(Clone, Debug, PartialEq)]
pub enum Lack {
    /// It has just connected and did not say yet what it has.
    Unknown,
    /// Its program is older than the agent.
    Outdated,
    Missing,
    /// Its program is older than what the project chose.
    Older,
    /// It does not have the way that the project chose.
    Way,
    /// In the words of the computer.
    Other(String),
}
impl Lack {
    pub fn reason(self, agent: &str, computer: &str) -> String {
        match self {
            Self::Unknown => format!("{computer} did not say yet which agents it has."),
            Self::Outdated => {
                format!("MergeYard on {computer} is too old to run {agent}. Update it there.")
            }
            Self::Missing => {
                format!("{agent} is not installed on {computer}. Install it there and sign in.")
            }
            Self::Older => format!(
                "MergeYard on {computer} is too old for this project's settings. Update it there."
            ),
            Self::Way => format!(
                "{computer} cannot run jobs in the way that this project chose. Choose another one in the project's Runtime."
            ),
            Self::Other(reason) => format!("{computer} cannot run jobs now. {reason}"),
        }
    }
}
/// How to give an agent its work.
#[derive(Clone, Copy)]
struct Route {
    /// An earlier program knows only Claude Code, with `Op::Claude`.
    earlier: bool,
}
/// Reads what the current connection said.
fn report<T>(computer: &str, read: impl FnOnce(&Report) -> Result<T, Lack>) -> Result<T, Lack> {
    let current = connection(computer);
    let reports = REPORTS.lock().unwrap();
    let report = reports
        .get(computer)
        .filter(|r| Some(r.connection) == current)
        .ok_or(Lack::Unknown)?;
    let result = read(report);
    if matches!(result, Err(Lack::Missing | Lack::Other(_))) {
        LOOK.lock().unwrap().insert(computer.into());
    }
    result
}
fn route(computer: &str, way: Option<&str>, agent: &str) -> Result<Route, Lack> {
    let route = |earlier| Route { earlier };
    report(computer, |report| match &report.agents {
        _ if report.way(way).is_some_and(|way| way.agents) => Ok(route(false)),
        None if agent == crate::agents::Provider::Claude.id() => Ok(route(true)),
        None => Err(Lack::Outdated),
        Some(agents) if agents.iter().any(|a| a.id == agent) => Ok(route(false)),
        Some(_) => Err(Lack::Missing),
    })
}
/// Whether the current connection has what the project chose.
fn offers(computer: &str, setup: &ways::Setup) -> Result<(), Lack> {
    setup.check().map_err(Lack::Other)?;
    let found = report(computer, |report| {
        if report.ways.is_none() {
            return Err(Lack::Older);
        }
        let way = report.way(setup.way()).ok_or(Lack::Way)?;
        match way.problem.as_str() {
            "" => Ok(()),
            problem => Err(Lack::Other(problem.into())),
        }
    });
    match found {
        // Nothing was chosen. An earlier program can do that as well.
        Err(Lack::Unknown | Lack::Older | Lack::Way) if setup.usual() => Ok(()),
        found => found,
    }
}
/// Asks a computer again what it has, for example after something was repaired.
pub(crate) async fn look(db: &crate::store::Store, computer: &str) {
    if let Some(connection) = connection(computer) {
        server::look(db, computer, connection).await;
    }
}
/// Whether the current connection can do work of this project. A script needs
/// no agent.
pub fn ready(computer: &str, setup: &ways::Setup, agent: Option<&str>) -> Result<(), Lack> {
    offers(computer, setup)?;
    match agent {
        Some(agent) => route(computer, setup.way(), agent).map(|_| ()),
        None => Ok(()),
    }
}
/// How long the caller waits for a computer that has just connected.
const ROUNDS: u32 = 900;
/// One job on one connection of a computer. Another connection has no folder for
/// it and can be another program, so the job ends with this one.
#[derive(Clone, Debug)]
pub struct Job {
    computer: String,
    pub key: String,
    connection: u64,
    setup: std::sync::Arc<ways::Setup>,
}
impl Job {
    pub async fn new(computer: &str, key: String, setup: ways::Setup) -> Result<Self, String> {
        let job = Self {
            computer: computer.into(),
            key,
            connection: connection(computer).ok_or(LOST)?,
            setup: setup.into(),
        };
        job.said(|| offers(computer, &job.setup))
            .await?
            .map_err(|lack| lack.reason("", "The computer"))?;
        Ok(job)
    }
    /// Asks until the computer has said what it has. That takes a moment after
    /// it has connected.
    async fn said<T>(&self, ask: impl Fn() -> Result<T, Lack>) -> Result<Result<T, Lack>, String> {
        for round in 0.. {
            // Another connection says nothing about this job.
            if !self.here() {
                return Err(LOST.into());
            }
            match ask() {
                Err(Lack::Unknown) if round < ROUNDS => {}
                done => return Ok(done),
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        unreachable!()
    }
    fn here(&self) -> bool {
        connection(&self.computer) == Some(self.connection)
    }
    /// Whether it can answer `Op::Look`. An earlier program cannot read it.
    pub fn looks(&self) -> bool {
        let way = self.setup.way();
        self.here()
            && report(&self.computer, |report| {
                Ok(report.way(way).is_some_and(|way| way.looks))
            })
            .unwrap_or_default()
    }
    /// The operation that opens it. The project's own settings come along.
    pub async fn open(
        &self,
        repo: String,
        commit: String,
        branch: Option<String>,
        base_branch: Option<String>,
        pass: Option<Pass>,
        line: Line<'_>,
    ) -> Result<Reply, String> {
        let op = Op::Open {
            key: self.key.clone(),
            repo,
            commit,
            branch,
            base_branch,
            pass: pass.map(Box::new),
            choice: self.setup.choice.clone(),
            values: self.setup.values.clone(),
        };
        self.call(op, line).await
    }
    pub async fn call(&self, op: Op, line: Line<'_>) -> Result<Reply, String> {
        let own = &self.setup.values;
        call_with(&self.computer, self.connection, own, op, line).await
    }
}

/// Ends the work on the computer when the caller goes away.
struct Call<'a> {
    computer: &'a str,
    id: u64,
}
impl Drop for Call<'_> {
    fn drop(&mut self) {
        if let Some(peer) = PEERS.lock().unwrap().get_mut(self.computer)
            && peer.calls.remove(&self.id).is_some()
        {
            let _ = peer.orders.send(Order::Stop { call: self.id });
        }
    }
}
/// Runs one operation. A job knows its GitHub token and can print it, so what
/// comes back is free of tokens before anyone keeps or shows it.
async fn call(computer: &str, connection: u64, op: Op, line: Line<'_>) -> Result<Reply, String> {
    call_with(computer, connection, &Default::default(), op, line).await
}
/// The same for a project with secret values of its own.
async fn call_with(
    computer: &str,
    connection: u64,
    own: &ways::Values,
    op: Op,
    line: Line<'_>,
) -> Result<Reply, String> {
    let _busy = (!matches!(op, Op::Check)).then(crate::update::busy);
    let mut saved = crate::connections::secrets();
    saved.extend(own.shown());
    if let Op::Agent { turn, .. } | Op::Claude { turn, .. } = &op {
        saved.push(turn.tools.clone());
    }
    let clean = |text: &str| {
        // The job can get another token while it runs.
        let mut text = text.to_owned();
        let known = crate::github::issued().into_iter().chain(access::keys());
        for secret in saved.iter().cloned().chain(known) {
            if secret.len() >= 8 && text.contains(&secret) {
                text = text.replace(&secret, "[redacted]");
            }
        }
        text
    };
    let mut line = |text: &str| line(&clean(text));
    match send(computer, connection, op, &mut line).await {
        Ok(reply) => Ok(Reply {
            code: reply.code,
            out: clean(&reply.out),
            advice: clean(&reply.advice),
            remedy: clean(&reply.remedy),
            place: reply.place.map(|p| Place {
                way: clean(&p.way),
                folder: clean(&p.folder),
            }),
            agents: reply.agents.map(|all| {
                all.into_iter()
                    .map(|a| agents::Installed {
                        id: clean(&a.id),
                        version: clean(&a.version),
                        signed_out: a.signed_out,
                        signed_in: a.signed_in,
                        models: a.models,
                    })
                    .collect()
            }),
            ways: reply.ways,
        }),
        Err(reason) => Err(clean(&reason)),
    }
}
async fn send(computer: &str, wanted: u64, op: Op, line: Line<'_>) -> Result<Reply, String> {
    if computer == LOCAL {
        if connection(LOCAL) != Some(wanted) {
            return Err(LOST.into());
        }
        return place::run(op, line).await;
    }
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let (events, mut inbox) = mpsc::unbounded_channel();
    {
        let mut peers = PEERS.lock().unwrap();
        // Another connection can be an earlier program that cannot read this.
        let peer = peers
            .get_mut(computer)
            .filter(|peer| peer.connection == wanted)
            .ok_or(LOST)?;
        peer.calls.insert(id, events);
        peer.orders
            .send(Order::Start { call: id, op })
            .map_err(|_| LOST)?;
    }
    let call = Call { computer, id };
    let result = loop {
        match inbox.recv().await {
            Some(Event::Line { text, .. }) => line(&text)?,
            Some(Event::Done { reply, .. }) => break Ok(reply),
            Some(Event::Failed { reason, .. }) => break Err(reason),
            None => break Err(LOST.into()),
        }
    };
    // It is finished, so there is nothing to stop.
    if let Some(peer) = PEERS.lock().unwrap().get_mut(computer) {
        peer.calls.remove(&id);
    }
    drop(call);
    result
}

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
