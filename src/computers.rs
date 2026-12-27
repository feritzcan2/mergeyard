//! The computers that do the work. A person connects their own computer. It
//! opens the connection itself, so it needs no reachable address. The server
//! keeps the queue, GitHub access and every decision.
pub mod access;
mod client;
pub mod folder;
mod server;
pub mod tools;
use folder::Line;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{
        LazyLock, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};
use tokio::sync::mpsc;

pub use access::Pass;
pub use client::{allow, connect};
pub use folder::prepare;
pub use server::{assign, change, invite, link, pair};
pub use tools::Tools;

/// How programs on this computer reach the server.
pub struct Reach {
    pub server: String,
}
pub static REACH: std::sync::OnceLock<Reach> = std::sync::OnceLock::new();

/// The computer that runs the server itself. Only the desktop app offers it.
pub const LOCAL: &str = "local";
static DESKTOP: AtomicBool = AtomicBool::new(false);

pub(crate) const TABLES: &str = "CREATE TABLE IF NOT EXISTS computers(id TEXT PRIMARY KEY,name TEXT NOT NULL,digest BLOB UNIQUE NOT NULL,
        pending INTEGER NOT NULL,expires INTEGER NOT NULL,slots INTEGER NOT NULL DEFAULT 2,seen INTEGER,info TEXT NOT NULL DEFAULT '',revoked INTEGER);
     CREATE TABLE IF NOT EXISTS project_computers(repo TEXT PRIMARY KEY REFERENCES projects,computer TEXT NOT NULL REFERENCES computers);";

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Reply {
    pub code: i32,
    pub out: String,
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
        test: String,
        /// Without it Git uses the sign-in of the computer's user.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pass: Option<Box<Pass>>,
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
    /// The project's check as the agent left it.
    Script {
        key: String,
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
struct Peer {
    /// Distinguishes a new connection of the same computer from its old one.
    connection: u64,
    orders: mpsc::UnboundedSender<Order>,
    calls: HashMap<u64, mpsc::UnboundedSender<Event>>,
}
static PEERS: LazyLock<Mutex<HashMap<String, Peer>>> = LazyLock::new(Default::default);
static NEXT: AtomicU64 = AtomicU64::new(1);
pub const LOST: &str = "The computer disconnected during the work. Start it again when it is back.";

/// Whether jobs may run on the server's own computer.
pub fn offer_local(db: &crate::store::Store, on: bool) -> rusqlite::Result<()> {
    DESKTOP.store(on, Ordering::Release);
    let name = if cfg!(target_os = "macos") {
        "This Mac"
    } else {
        "This server"
    };
    let db = db.0.lock().unwrap();
    db.execute(
        "INSERT INTO computers(id,name,digest,pending,expires) SELECT ?1,?2,zeroblob(1),0,0 WHERE ?3 ON CONFLICT DO NOTHING",
        rusqlite::params![LOCAL, name, on],
    )?;
    db.execute(
        "UPDATE computers SET revoked=CASE WHEN ? THEN NULL ELSE unixepoch() END WHERE id=? AND (revoked IS NULL)<>?",
        rusqlite::params![on, LOCAL, on],
    )?;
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
    if computer == LOCAL {
        return DESKTOP.load(Ordering::Acquire);
    }
    PEERS.lock().unwrap().contains_key(computer)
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
            out: clean(&reply.out),
            ..reply
        }),
        Err(reason) => Err(clean(&reason)),
    }
}
async fn send(computer: &str, op: Op, line: Line<'_>) -> Result<Reply, String> {
    if computer == LOCAL {
        if !online(LOCAL) {
            return Err(LOST.into());
        }
        return folder::run(op, line).await;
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
