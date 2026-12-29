//! The server's view of connected computers and their running jobs.
use super::{
    Event, Line, Op, Order, Pass, Place, Reply, access, agents, place, server, source::Login, ways,
};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        LazyLock, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::mpsc;

/// The computer that runs the server itself. The Mac app and a personal
/// installation on Linux offer it.
pub const LOCAL: &str = "local";
/// Its number, like the connection of another computer. 0 while it is not offered.
static DESKTOP: AtomicU64 = AtomicU64::new(0);

pub(crate) const TABLES: &str = "CREATE TABLE IF NOT EXISTS computers(id TEXT PRIMARY KEY,name TEXT NOT NULL,digest BLOB UNIQUE NOT NULL,
        pending INTEGER NOT NULL,expires INTEGER NOT NULL,slots INTEGER NOT NULL DEFAULT 2,seen INTEGER,info TEXT NOT NULL DEFAULT '',revoked INTEGER,way TEXT,folder TEXT,agents TEXT,ways TEXT);
     CREATE TABLE IF NOT EXISTS project_computers(repo TEXT PRIMARY KEY REFERENCES projects,computer TEXT NOT NULL REFERENCES computers);";

pub(super) struct Peer {
    /// Distinguishes a new connection of the same computer from its old one.
    pub(super) connection: u64,
    pub(super) orders: mpsc::UnboundedSender<Order>,
    pub(super) calls: HashMap<u64, mpsc::UnboundedSender<Event>>,
}
pub(super) static PEERS: LazyLock<Mutex<HashMap<String, Peer>>> = LazyLock::new(Default::default);
pub(super) static NEXT: AtomicU64 = AtomicU64::new(1);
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
/// Whether it is connected and has said what it can do.
pub(crate) fn answers(computer: &str) -> bool {
    report(computer, |_| Ok(())).is_ok()
}
pub fn online(computer: &str) -> bool {
    connection(computer).is_some()
}
pub(super) fn connection(computer: &str) -> Option<u64> {
    if computer == LOCAL {
        return Some(DESKTOP.load(Ordering::Acquire)).filter(|n| *n != 0);
    }
    PEERS.lock().unwrap().get(computer).map(|p| p.connection)
}
/// What a connection said about itself.
pub(super) struct Report {
    pub(super) connection: u64,
    /// None from an earlier program.
    pub(super) agents: Option<Vec<agents::Installed>>,
    /// None from an earlier program.
    pub(super) ways: Option<Vec<ways::Way>>,
    pub(super) sources: bool,
}
impl Report {
    /// The way of a project, or the first one if it did not choose.
    pub(super) fn way(&self, id: Option<&str>) -> Option<&ways::Way> {
        let mut all = self.ways.iter().flatten();
        match id {
            Some(id) => all.find(|way| way.id == id),
            None => all.next(),
        }
    }
}
pub(super) static REPORTS: LazyLock<Mutex<HashMap<String, Report>>> =
    LazyLock::new(Default::default);
/// Computers that should look for new programs again.
pub(super) static LOOK: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);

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
pub(super) struct Route {
    /// An earlier program knows only Claude Code, with `Op::Claude`.
    pub(super) earlier: bool,
}
/// Reads what the current connection said.
pub(super) fn report<T>(
    computer: &str,
    read: impl FnOnce(&Report) -> Result<T, Lack>,
) -> Result<T, Lack> {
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
pub(super) fn route(computer: &str, way: Option<&str>, agent: &str) -> Result<Route, Lack> {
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
        if report.ways.is_none() || setup.source.is_some() && !report.sources {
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
    pub(super) computer: String,
    pub key: String,
    connection: u64,
    pub(super) setup: std::sync::Arc<ways::Setup>,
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
    pub(super) async fn said<T>(
        &self,
        ask: impl Fn() -> Result<T, Lack>,
    ) -> Result<Result<T, Lack>, String> {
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
            source: self.setup.source.clone().map(Box::new),
            choice: self.setup.choice.clone(),
            values: self.setup.values.clone(),
        };
        self.call(op, line).await
    }
    pub async fn call(&self, op: Op, line: Line<'_>) -> Result<Reply, String> {
        call_with(&self.computer, self.connection, &self.setup, op, line).await
    }
}

/// One operation without a job, on a computer that a person chose.
pub(crate) async fn ask(
    computer: &str,
    name: &str,
    setup: &ways::Setup,
    op: Op,
    time: Duration,
) -> Result<Reply, String> {
    let connection =
        connection(computer).ok_or_else(|| format!("{name} is offline. Start MergeYard there."))?;
    let able = report(computer, |report| {
        report.sources.then_some(()).ok_or(Lack::Older)
    });
    able.map_err(|lack| match lack {
        Lack::Unknown => format!("{name} has just connected. Try again in a moment."),
        _ => format!("MergeYard on {name} is too old for this. Update it there."),
    })?;
    let mut quiet = |_: &str| Ok(());
    let work = call_with(computer, connection, setup, op, &mut quiet);
    tokio::time::timeout(time, work)
        .await
        .map_err(|_| format!("{name} did not answer in time."))?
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
pub(super) async fn call(
    computer: &str,
    connection: u64,
    op: Op,
    line: Line<'_>,
) -> Result<Reply, String> {
    call_with(computer, connection, &Default::default(), op, line).await
}
/// The same for a project with secret values of its own.
pub(super) async fn call_with(
    computer: &str,
    connection: u64,
    own: &ways::Setup,
    op: Op,
    line: Line<'_>,
) -> Result<Reply, String> {
    let _busy = (!matches!(op, Op::Check)).then(crate::update::busy);
    let mut saved = crate::connections::secrets();
    saved.extend(own.secrets());
    if let Op::Agent { turn, .. } | Op::Claude { turn, .. } = &op {
        saved.push(turn.tools.clone());
    }
    // A short one is hidden as well, unless it could be a part of any word.
    let source = match &op {
        Op::Refs { source } => Some(&**source),
        _ => own.source.as_ref(),
    };
    let given = source.and_then(|s| s.login.as_ref());
    let given = given.map(Login::forms).unwrap_or_default();
    let clean = |text: &str| {
        // The job can get another token while it runs.
        let mut text = text.to_owned();
        let known = crate::github::issued().into_iter().chain(access::keys());
        for secret in saved.iter().cloned().chain(known) {
            if secret.len() >= 8 && text.contains(&secret) {
                text = text.replace(&secret, "[redacted]");
            }
        }
        super::source::hidden(text, &given)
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
                        computer_account: a.computer_account,
                        account_problem: clean(&a.account_problem),
                        models: a.models,
                    })
                    .collect()
            }),
            ways: reply.ways,
            sources: reply.sources,
            refs: reply.refs,
            folder: reply.folder,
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
            .send(Order::Start {
                call: id,
                op: op.into(),
            })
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
