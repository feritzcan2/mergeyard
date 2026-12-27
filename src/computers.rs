//! The computers that do the work. A person connects their own computer. It
//! opens the connection itself, so it needs no reachable address. The server
//! keeps the queue and every decision, and hands each job a GitHub token.
pub mod access;
mod client;
mod clone;
mod local;
mod place;
mod server;
pub mod tools;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{
        LazyLock, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::mpsc;

pub use access::Pass;
pub use client::{allow, connect};
pub use place::prepare;
pub use server::{assign, change, invite, link, pair};
pub use tools::Tools;

/// The exit status of an operation that this computer cannot do.
const REFUSED: i32 = 3;
/// The exit status of a process that used up its time.
pub const TIMEOUT: i32 = 124;

pub type Line<'a> = &'a mut (dyn FnMut(&str) -> Result<(), String> + Send);

/// The computer that runs the server itself. The Mac app and a personal
/// installation on Linux offer it.
pub const LOCAL: &str = "local";
/// Its number, like the connection of another computer. 0 while it is not offered.
static DESKTOP: AtomicU64 = AtomicU64::new(0);

pub(crate) const TABLES: &str = "CREATE TABLE IF NOT EXISTS computers(id TEXT PRIMARY KEY,name TEXT NOT NULL,digest BLOB UNIQUE NOT NULL,
        pending INTEGER NOT NULL,expires INTEGER NOT NULL,slots INTEGER NOT NULL DEFAULT 2,seen INTEGER,info TEXT NOT NULL DEFAULT '',revoked INTEGER,way TEXT,folder TEXT);
     CREATE TABLE IF NOT EXISTS project_computers(repo TEXT PRIMARY KEY REFERENCES projects,computer TEXT NOT NULL REFERENCES computers);";

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Reply {
    pub code: i32,
    pub out: String,
    /// What a person can do there about a failure of Claude Code.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub advice: String,
    /// The answer to `Check`. Earlier programs leave it out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub place: Option<Place>,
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
    /// Report token use while the agent works.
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
        /// Without it Git uses the sign-in of the computer's user.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pass: Option<Box<Pass>>,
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
    Claude {
        key: String,
        turn: Turn,
    },
    Close {
        key: String,
    },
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
/// Whether the last report of Claude Code says that nobody is signed in.
pub fn signed_out(result: &serde_json::Value) -> bool {
    (result["is_error"] != false || result["subtype"] != "success")
        && (matches!(result["api_error_status"].as_u64(), Some(401 | 403))
            || result["result"]
                .as_str()
                .is_some_and(|text| text.contains("/login")))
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
pub async fn call(computer: &str, op: Op, line: Line<'_>) -> Result<Reply, String> {
    let saved = crate::connections::secrets();
    let clean = |text: &str| {
        // The job can get another token while it runs.
        let mut text = text.to_owned();
        for secret in saved.iter().cloned().chain(crate::github::issued()) {
            if secret.len() >= 8 && text.contains(&secret) {
                text = text.replace(&secret, "[redacted]");
            }
        }
        text
    };
    let mut line = |text: &str| line(&clean(text));
    match send(computer, op, &mut line).await {
        Ok(reply) => Ok(Reply {
            code: reply.code,
            out: clean(&reply.out),
            advice: clean(&reply.advice),
            place: reply.place.map(|p| Place {
                way: clean(&p.way),
                folder: clean(&p.folder),
            }),
        }),
        Err(reason) => Err(clean(&reason)),
    }
}
async fn send(computer: &str, op: Op, line: Line<'_>) -> Result<Reply, String> {
    if computer == LOCAL {
        if !online(LOCAL) {
            return Err(LOST.into());
        }
        return place::run(op, line).await;
    }
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let (events, mut inbox) = mpsc::unbounded_channel();
    {
        let mut peers = PEERS.lock().unwrap();
        let peer = peers.get_mut(computer).ok_or(LOST)?;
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
