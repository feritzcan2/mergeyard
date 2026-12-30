//! Saved conversations. One per profile and scope, kept for 30 days without
//! activity.
use super::{Conversation, SESSION_DURATION, context};
use crate::changes::Result;
use crate::computers::images::Image;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::time::Instant;

const DAYS: i64 = 30;
const EXCHANGES: i64 = 100;
const OWNER: &str = "coalesce((SELECT profile FROM desktop WHERE device=?1),?1)";

// Reopening the Mac app after its sign-in expired creates a new device with
// the same profile. Its conversations stay available.
fn owner(db: &Connection, device: &str) -> rusqlite::Result<String> {
    db.query_row(&format!("SELECT {OWNER}"), [device], |r| r.get(0))
}

pub(super) struct Exchange<'a> {
    pub message: &'a str,
    pub images: &'a [Image],
    pub reply: &'a str,
    /// What a model may see of the reply, if that is less than the operator.
    pub shared: Option<&'a str>,
    pub diagnostics: bool,
}

pub(super) fn save(
    db: &mut Connection,
    (device, repo): &(String, String),
    thread: &str,
    exchange: &Exchange,
) -> Result<()> {
    let tx = db.transaction()?;
    let owner = owner(&tx, device)?;
    tx.execute(
        "DELETE FROM assistant_chats WHERE owner=? AND repo=? AND thread<>?",
        params![owner, repo, thread],
    )?;
    tx.execute(
        "INSERT INTO assistant_chats(thread,owner,repo) VALUES(?,?,?)
         ON CONFLICT(thread) DO UPDATE SET updated=unixepoch()",
        params![thread, owner, repo],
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
    let message = tx.last_insert_rowid();
    for (position, image) in exchange.images.iter().enumerate() {
        tx.execute(
            "INSERT INTO assistant_images(message,position,media_type,data) VALUES(?,?,?,?)",
            params![message, position, image.media_type, image.data],
        )?;
    }
    tx.execute(
        "DELETE FROM assistant_messages WHERE thread=?1 AND id NOT IN
         (SELECT id FROM assistant_messages WHERE thread=?1 ORDER BY id DESC LIMIT ?2)",
        params![thread, EXCHANGES],
    )?;
    tx.commit()?;
    Ok(())
}

/// Whether a saved conversation of this person is there to continue.
pub(super) fn begun(db: &Connection, device: &str, repo: &str) -> rusqlite::Result<bool> {
    db.query_row(
        &format!(
            "SELECT EXISTS(SELECT 1 FROM assistant_chats JOIN assistant_messages USING(thread)
             WHERE owner={OWNER} AND repo=?2 AND updated>unixepoch()-?3)"
        ),
        params![device, repo, DAYS * 86400],
        |r| r.get(0),
    )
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
        "SELECT message,coalesce(shared,reply),diagnostics,id FROM assistant_messages
         WHERE thread=? ORDER BY id",
    )?;
    let mut rows = rows.query([&chat.thread])?;
    while let Some(row) = rows.next()? {
        chat.history.push(
            &row.get::<_, String>(0)?,
            &row.get::<_, String>(1)?,
            row.get(2)?,
            &images(db, row.get(3)?)?,
        );
    }
    Ok(Some(chat))
}

/// The conversation as its owner saw it. Never sent to a model.
pub(super) fn shown(db: &Connection, thread: &str, secrets: &[String]) -> Result<Vec<Value>> {
    let mut rows =
        db.prepare("SELECT message,reply,id FROM assistant_messages WHERE thread=? ORDER BY id")?;
    let list = rows
        .query_map([thread], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                images(db, r.get(2)?)?,
            ))
        })?
        .map(|row| {
            // A credential may have been registered since.
            row.map(|(message, reply, images)| {
                let mut shown = json!({
                    "message": context::mask(&message, secrets),
                    "reply": context::mask(&reply, secrets),
                });
                if !images.is_empty() {
                    shown["images"] = json!(images);
                }
                shown
            })
        })
        .collect::<rusqlite::Result<_>>()?;
    Ok(list)
}

fn images(db: &Connection, message: i64) -> rusqlite::Result<Vec<Image>> {
    db.prepare("SELECT media_type,data FROM assistant_images WHERE message=? ORDER BY position")?
        .query_map([message], |r| {
            Ok(Image {
                media_type: r.get(0)?,
                data: r.get(1)?,
            })
        })?
        .collect()
}

pub(super) fn remove(db: &Connection, device: &str, thread: &str) -> Result<()> {
    db.execute(
        "DELETE FROM assistant_chats WHERE thread=? AND owner=?",
        [thread, &owner(db, device)?],
    )?;
    Ok(())
}

pub(super) fn expire(db: &Connection) -> rusqlite::Result<usize> {
    db.execute(
        "DELETE FROM assistant_chats WHERE updated<=unixepoch()-?",
        [DAYS * 86400],
    )
}
