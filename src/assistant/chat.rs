//! Saved conversations. One per profile and scope, kept for 30 days without
//! activity. The program's own session is only a faster way to continue: the
//! exchanges saved here are enough to start a new one.
use super::{Conversation, INSTRUCTIONS, SESSION_DURATION, context};
use crate::{
    changes::Result,
    edits::fingerprint,
    platform::subscription::Provider,
    subscriptions::{self, Binding},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::Instant;

const DAYS: i64 = 30;
const EXCHANGES: i64 = 100;
// Start a new session well before a program would have to compact this one.
const SESSION_BYTES: usize = 256 * 1024;
const OWNER: &str = "coalesce((SELECT profile FROM desktop WHERE device=?1),?1)";

#[derive(Deserialize, Serialize)]
struct Session {
    id: Option<String>,
    provider: Provider,
    // The account, model and instructions this session was started with.
    key: String,
    bytes: usize,
    diagnostics: bool,
}

/// A session in use. It is taken out of the database first and returned only
/// with a completed exchange. Anything else, including a dropped request,
/// removes it, so an unfinished turn can never be continued.
pub(super) struct Held {
    owner: String,
    session: Option<Session>,
}
impl Held {
    pub(super) fn take(
        db: &Connection,
        device: &str,
        thread: &str,
        binding: Option<&Binding>,
    ) -> Result<Self> {
        let owner = owner(db, device)?;
        let saved: Option<String> = db
            .query_row(
                "SELECT session FROM assistant_chats WHERE thread=? AND owner=?",
                [thread, &owner],
                |r| r.get(0),
            )
            .optional()?
            .flatten();
        db.execute(
            "UPDATE assistant_chats SET session=NULL WHERE thread=? AND owner=?",
            [thread, &owner],
        )?;
        let mut held = Self {
            owner,
            session: parse(saved),
        };
        let key = binding.map(|b| fingerprint(&(b.session_key() + INSTRUCTIONS)));
        // A session that missed an exchange, or belongs to another account or
        // model, must not continue.
        if held
            .session
            .as_ref()
            .is_some_and(|s| Some(&s.key) != key.as_ref() || s.bytes > SESSION_BYTES)
        {
            held.discard();
        }
        if held.session.is_none()
            && let Some((binding, key)) = binding.zip(key)
        {
            held.session = Some(Session {
                id: None,
                provider: binding.provider(),
                key,
                bytes: 0,
                diagnostics: false,
            });
        }
        Ok(held)
    }

    pub(super) fn diagnostics(&self) -> bool {
        self.session.as_ref().is_some_and(|s| s.diagnostics)
    }

    /// `next` continues the session. `full` can start one without it.
    pub(super) async fn ask(
        &mut self,
        binding: &Binding,
        db: &crate::store::Store,
        next: &str,
        full: &str,
    ) -> std::result::Result<String, &'static str> {
        let Some(session) = &mut self.session else {
            return binding.ask(db, INSTRUCTIONS, full).await;
        };
        let before = session.id.clone();
        let reply = binding
            .converse(db, INSTRUCTIONS, next, full, &mut session.id)
            .await?;
        if before.is_some() && before == session.id {
            session.bytes += next.len();
        } else {
            session.bytes = full.len();
        }
        session.bytes += reply.len();
        Ok(reply)
    }

    fn discard(&mut self) {
        if let Some(session) = self.session.take() {
            forget(self.owner.clone(), session);
        }
    }
}
impl Drop for Held {
    fn drop(&mut self) {
        self.discard();
    }
}

fn parse(saved: Option<String>) -> Option<Session> {
    saved.and_then(|text| serde_json::from_str(&text).ok())
}
fn forget(owner: String, session: Session) {
    if let Some(id) = session.id {
        tokio::spawn(subscriptions::forget(owner, session.provider, id));
    }
}
// Reopening the Mac app after its sign-in expired creates a new device with
// the same profile. Its conversations stay available.
fn owner(db: &Connection, device: &str) -> rusqlite::Result<String> {
    db.query_row(&format!("SELECT {OWNER}"), [device], |r| r.get(0))
}

pub(super) struct Exchange<'a> {
    pub message: &'a str,
    pub reply: &'a str,
    /// What a model may see of the reply, if that is less than the operator.
    pub shared: Option<&'a str>,
    pub diagnostics: bool,
}

pub(super) fn save(
    db: &mut Connection,
    repo: &str,
    thread: &str,
    exchange: &Exchange,
    mut held: Held,
    diagnostics: bool,
) -> Result<()> {
    let tx = db.transaction()?;
    let replaced: Option<String> = tx
        .query_row(
            "SELECT session FROM assistant_chats WHERE owner=? AND repo=? AND thread<>?",
            params![held.owner, repo, thread],
            |r| r.get(0),
        )
        .optional()?
        .flatten();
    tx.execute(
        "DELETE FROM assistant_chats WHERE owner=? AND repo=? AND thread<>?",
        params![held.owner, repo, thread],
    )?;
    if let Some(session) = &mut held.session {
        session.diagnostics = diagnostics;
    }
    let session = held
        .session
        .as_ref()
        .filter(|s| s.id.is_some())
        .map(|s| json!(s).to_string());
    tx.execute(
        "INSERT INTO assistant_chats(thread,owner,repo,session) VALUES(?,?,?,?)
         ON CONFLICT(thread) DO UPDATE SET session=excluded.session,updated=unixepoch()",
        params![thread, held.owner, repo, session],
    )?;
    tx.execute(
        "INSERT INTO assistant_messages(thread,message,reply,shared,diagnostics) VALUES(?,?,?,?,?)",
        params![
            thread,
            exchange.message,
            exchange.reply,
            exchange.shared,
            exchange.diagnostics
        ],
    )?;
    tx.execute(
        "DELETE FROM assistant_messages WHERE thread=?1 AND id NOT IN
         (SELECT id FROM assistant_messages WHERE thread=?1 ORDER BY id DESC LIMIT ?2)",
        params![thread, EXCHANGES],
    )?;
    tx.commit()?;
    // The database owns the session now.
    held.session = None;
    if let Some(session) = parse(replaced) {
        forget(held.owner.clone(), session);
    }
    Ok(())
}

pub(super) fn load(db: &Connection, device: &str, repo: &str) -> Result<Option<Conversation>> {
    let thread: Option<String> = db
        .query_row(
            &format!(
                "SELECT thread FROM assistant_chats
                 WHERE owner={OWNER} AND repo=?2 AND updated>unixepoch()-?3"
            ),
            params![device, repo, DAYS * 86400],
            |r| r.get(0),
        )
        .optional()?;
    let Some(thread) = thread else {
        return Ok(None);
    };
    let mut chat = Conversation::new(thread, Instant::now() + SESSION_DURATION);
    let mut rows = db.prepare(
        "SELECT message,coalesce(shared,reply),diagnostics FROM assistant_messages
         WHERE thread=? ORDER BY id",
    )?;
    let mut rows = rows.query([&chat.thread])?;
    while let Some(row) = rows.next()? {
        chat.history.push(
            &row.get::<_, String>(0)?,
            &row.get::<_, String>(1)?,
            row.get(2)?,
        );
    }
    Ok(Some(chat))
}

/// The conversation as its owner saw it. Never sent to a model.
pub(super) fn shown(db: &Connection, thread: &str, secrets: &[String]) -> Result<Vec<Value>> {
    let mut rows =
        db.prepare("SELECT message,reply FROM assistant_messages WHERE thread=? ORDER BY id")?;
    let list = rows
        .query_map([thread], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?
        .map(|row| {
            // A credential may have been registered since.
            row.map(|(message, reply)| {
                json!({
                    "message": context::mask(&message, secrets),
                    "reply": context::mask(&reply, secrets),
                })
            })
        })
        .collect::<rusqlite::Result<_>>()?;
    Ok(list)
}

pub(super) fn remove(db: &Connection, device: &str, thread: &str) -> Result<()> {
    // Dropping it removes the program's session as well.
    let held = Held::take(db, device, thread, None)?;
    db.execute(
        "DELETE FROM assistant_chats WHERE thread=? AND owner=?",
        [thread, &held.owner],
    )?;
    Ok(())
}

/// Sessions of expired conversations are removed by the account maintenance.
pub(super) fn expire(db: &Connection) -> rusqlite::Result<usize> {
    db.execute(
        "DELETE FROM assistant_chats WHERE updated<=unixepoch()-?",
        [DAYS * 86400],
    )
}
