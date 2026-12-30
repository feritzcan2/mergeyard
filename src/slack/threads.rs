//! The part of a task that belongs to Slack. The first message to a person or
//! a channel starts a thread there, and every later one about the same task
//! goes under it. Everything that MergeYard writes about its work is posted
//! here, so there is one place that knows where a message belongs.
use super::{replies::Place, *};
use crate::review::read;
use rusqlite::Connection;
use tokio::sync::{Mutex, MutexGuard};

/// `ts` is empty until Slack confirmed the first message. `marker` and
/// `sender` find it again.
pub(crate) const TABLES: &str = "CREATE TABLE IF NOT EXISTS slack_threads(
        task INTEGER NOT NULL REFERENCES tasks ON DELETE CASCADE,team TEXT NOT NULL,channel TEXT NOT NULL,name TEXT NOT NULL,
        marker TEXT NOT NULL,sender TEXT NOT NULL,ts TEXT,PRIMARY KEY(task,team,channel));";

/// Two first messages at the same moment would start two threads.
static TURN: Mutex<()> = Mutex::const_new(());

/// The right to post, held until the result is saved.
pub(super) struct Turn {
    _turn: MutexGuard<'static, ()>,
    /// Without one the message starts the thread.
    pub thread: Option<String>,
}

/// Finds a message of the bot by its marker. The history of a channel does
/// not list what is inside a thread.
pub(super) async fn locate(
    client: &reqwest::Client,
    token: &str,
    channel: &str,
    thread: Option<&str>,
    sender: &str,
    marker: &str,
) -> Result<Option<String>, ()> {
    match thread {
        Some(thread) => {
            let place = Place {
                channel: channel.into(),
                thread: thread.into(),
            };
            replies::lookup(client, token, &place, marker, sender).await
        }
        None => notify::find(client, token, channel, sender, marker).await,
    }
}

/// Waits for the turn and says where a message about the task goes. If nobody
/// knows whether the first message arrived, Slack is asked before another one
/// follows it.
pub(super) async fn open(
    db: &Store,
    client: &reqwest::Client,
    token: &str,
    task: Option<i64>,
    team: &str,
    channel: &str,
) -> Result<Turn, ()> {
    let turn = TURN.lock().await;
    let found = |thread| Turn {
        _turn: turn,
        thread,
    };
    let Some(task) = task else {
        return Ok(found(None));
    };
    let known = root(&db.0.lock().unwrap(), task, team, channel).map_err(|_| ())?;
    let (marker, sender) = match known {
        None => return Ok(found(None)),
        Some(Root::Known(ts)) => return Ok(found(Some(ts))),
        Some(Root::Unsure { marker, sender }) => (marker, sender),
    };
    let arrived = locate(client, token, channel, None, &sender, &marker).await?;
    let conn = db.0.lock().unwrap();
    match &arrived {
        Some(ts) => arrive(&conn, &marker, ts),
        None => forget(&conn, &marker),
    }
    .map_err(|_| ())?;
    drop(conn);
    Ok(found(arrived))
}
enum Root {
    Known(String),
    Unsure { marker: String, sender: String },
}
/// A request that began in this channel has its thread already.
fn root(db: &Connection, task: i64, team: &str, channel: &str) -> Db<Option<Root>> {
    let asked = db
        .query_row(
            "SELECT thread FROM requests WHERE task=? AND team=? AND channel=? ORDER BY id LIMIT 1",
            params![task, team, channel],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(thread) = asked {
        return Ok(Some(Root::Known(thread)));
    }
    db.query_row(
        "SELECT ts,marker,sender FROM slack_threads WHERE task=? AND team=? AND channel=?",
        params![task, team, channel],
        |r| {
            Ok(match r.get(0)? {
                Some(ts) => Root::Known(ts),
                None => Root::Unsure {
                    marker: r.get(1)?,
                    sender: r.get(2)?,
                },
            })
        },
    )
    .optional()
}

/// A message, as its sender saves it before it is on its way.
pub(super) struct Letter<'a> {
    pub task: Option<i64>,
    pub team: &'a str,
    pub channel: &'a str,
    /// Who reads it, for the page of the task.
    pub name: &'a str,
    pub marker: &'a str,
    pub sender: &'a str,
}
impl Letter<'_> {
    /// Notes in the same transaction that this message starts the thread.
    pub(super) fn begin(&self, tx: &Connection, turn: &Turn) -> Db<()> {
        if let (Some(task), None) = (self.task, &turn.thread) {
            tx.execute(
                "INSERT OR REPLACE INTO slack_threads(task,team,channel,name,marker,sender) VALUES(?,?,?,?,?,?)",
                params![task, self.team, self.channel, self.name, self.marker, self.sender],
            )?;
        }
        Ok(())
    }
}
/// The message is known to be there. It may be the first of its thread.
pub(super) fn arrive(db: &Connection, marker: &str, ts: &str) -> Db<()> {
    db.execute(
        "UPDATE slack_threads SET ts=? WHERE marker=? AND ts IS NULL",
        [ts, marker],
    )?;
    Ok(())
}
/// The message never arrived, so the next one starts the thread.
fn forget(db: &Connection, marker: &str) -> Db<()> {
    db.execute(
        "DELETE FROM slack_threads WHERE marker=? AND ts IS NULL",
        [marker],
    )?;
    Ok(())
}

pub(super) enum Sent {
    Yes(String),
    /// Slack posted nothing and said why.
    Refused(String),
    /// Nobody knows whether it arrived.
    Unknown,
}
impl Sent {
    /// Saves what the result means for the thread.
    pub(super) fn settle(&self, db: &Connection, letter: &Letter<'_>, turn: &Turn) -> Db<()> {
        match self {
            Self::Yes(ts) => arrive(db, letter.marker, ts),
            Self::Refused(reason) => {
                // Somebody deleted the first message.
                if let Some(thread) = &turn.thread
                    && reason.contains("thread")
                {
                    db.execute("DELETE FROM slack_threads WHERE ts=?", [thread])?;
                }
                forget(db, letter.marker)
            }
            Self::Unknown => Ok(()),
        }
    }
}
/// Posts a message. Slack has rules for blocks that only it knows, so what it
/// refuses goes out once more as plain words.
pub(super) async fn post(
    client: &reqwest::Client,
    token: &str,
    channel: &str,
    thread: Option<&str>,
    mut blocks: Vec<Value>,
    text: &str,
) -> Sent {
    let mut laid_out = true;
    loop {
        let mut body = json!({"channel":channel,"text":progress::escaped(text),"mrkdwn":false,"blocks":blocks,
            "unfurl_links":false,"unfurl_media":false});
        if let Some(thread) = thread {
            body["thread_ts"] = json!(thread);
        }
        let answer = read(
            client
                .post(format!(
                    "{}/api/chat.postMessage",
                    endpoint("https://slack.com")
                ))
                .bearer_auth(token)
                .json(&body),
            ("slack", "Slack unavailable"),
        )
        .await;
        let Ok(answer) = answer else {
            return Sent::Unknown;
        };
        let ts = field(&answer, "ts");
        if answer["ok"] == true && answer["channel"] == channel && timestamp(ts) {
            return Sent::Yes(ts.to_owned());
        }
        if answer["ok"] != false {
            return Sent::Unknown;
        }
        let reason = field(&answer, "error");
        if laid_out
            && matches!(
                reason,
                "invalid_blocks" | "invalid_blocks_format" | "msg_blocks_too_long"
            )
        {
            laid_out = false;
            let mut plain = vec![marked(field(&blocks[0], "block_id"), text)];
            plain.extend(blocks.into_iter().filter(|b| b["type"] == "actions"));
            blocks = plain;
            continue;
        }
        return Sent::Refused(reason.to_owned());
    }
}

/// What the page of a task shows about Slack.
pub(crate) fn section(db: &Connection, task: i64) -> Db<Vec<Value>> {
    let mut facts = db
        .prepare("SELECT id FROM requests WHERE task=? AND source='slack' ORDER BY id")?
        .query_map([task], |r| {
            Ok(json!({"label":"Request","text":format!("#{}", r.get::<_, i64>(0)?),"request":r.get::<_, i64>(0)?}))
        })?
        .collect::<Db<Vec<_>>>()?;
    let threads = db
        .prepare(
            "SELECT name,team,channel,ts FROM slack_threads WHERE task=? AND ts IS NOT NULL ORDER BY ts",
        )?
        .query_map([task], |r| {
            let (team, channel, ts): (String, String, String) = (r.get(1)?, r.get(2)?, r.get(3)?);
            Ok(json!({"label":"Thread","text":r.get::<_, String>(0)?,
                "url":format!("https://app.slack.com/client/{team}/{channel}/thread/{channel}-{ts}")}))
        })?
        .collect::<Db<Vec<_>>>()?;
    facts.extend(threads);
    Ok(facts)
}

/// The task that a run works on. A step tried on its own has none.
pub(super) fn task_of(db: &Connection, run: i64) -> Db<Option<i64>> {
    db.query_row("SELECT task FROM runs WHERE id=?", [run], |r| r.get(0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_first_message_starts_the_thread_only_once_it_arrived() {
        let store = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        let db = store.0.lock().unwrap();
        db.execute_batch(
            "INSERT INTO projects(repo) VALUES('org/a');
             INSERT INTO tasks(id,repo) VALUES(1,'org/a'),(2,'org/a');
             INSERT INTO requests(id,repo,source,team,channel,thread,task) VALUES(1,'org/a','slack','T1','C1','5.0',2);",
        )
        .unwrap();
        let letter = |marker| Letter {
            task: Some(1),
            team: "T1",
            channel: "D1",
            name: "Ada",
            marker,
            sender: "UBOT",
        };
        let turn = |thread: Option<&str>| Turn {
            _turn: TURN.try_lock().unwrap(),
            thread: thread.map(str::to_owned),
        };
        let known = |task, channel| match root(&db, task, "T1", channel).unwrap() {
            Some(Root::Known(ts)) => ts,
            Some(Root::Unsure { marker, .. }) => format!("unsure {marker}"),
            None => "none".into(),
        };
        // Refused: the next message starts the thread.
        let first = turn(None);
        letter("a").begin(&db, &first).unwrap();
        assert_eq!(known(1, "D1"), "unsure a");
        Sent::Refused("channel_not_found".into())
            .settle(&db, &letter("a"), &first)
            .unwrap();
        assert_eq!(known(1, "D1"), "none");
        letter("b").begin(&db, &first).unwrap();
        Sent::Yes("7.0".into())
            .settle(&db, &letter("b"), &first)
            .unwrap();
        drop(first);
        // A later one changes nothing, wherever it stands.
        let next = turn(Some("7.0"));
        letter("c").begin(&db, &next).unwrap();
        Sent::Yes("8.0".into())
            .settle(&db, &letter("c"), &next)
            .unwrap();
        assert_eq!(known(1, "D1"), "7.0");
        assert_eq!(section(&db, 1).unwrap()[0]["text"], "Ada");
        Sent::Refused("thread_not_found".into())
            .settle(&db, &letter("d"), &next)
            .unwrap();
        assert_eq!(known(1, "D1"), "none");
        // A request has its own thread.
        assert_eq!(known(2, "C1"), "5.0");
        assert_eq!(known(2, "D1"), "none");
        // The threads go with the task.
        drop(next);
        letter("e").begin(&db, &turn(None)).unwrap();
        db.execute("DELETE FROM tasks WHERE id=1", []).unwrap();
        assert_eq!(known(1, "D1"), "none");
    }
}
