//! Asks one person the question of an approval step in a direct message. A
//! button there counts like an answer in the app, and the first one wins.
use super::*;
use crate::{
    review::read,
    workflow::{self, progress::cut, triggers},
};
use rusqlite::{Connection, Transaction};

/// `answer` is what the person pressed. A worker applies it, because a pull
/// request is looked up first and Slack waits only seconds for a button.
pub(crate) const TABLES: &str = "CREATE TABLE IF NOT EXISTS questions(
        run INTEGER PRIMARY KEY REFERENCES runs,team TEXT NOT NULL,member TEXT NOT NULL,name TEXT NOT NULL,
        body TEXT NOT NULL,marker TEXT UNIQUE NOT NULL,channel TEXT,ts TEXT,sender TEXT,answer INTEGER,
        delivery TEXT NOT NULL DEFAULT 'Pending',due INTEGER NOT NULL DEFAULT(unixepoch()),
        tries INTEGER NOT NULL DEFAULT 0,closed INTEGER NOT NULL DEFAULT 0);";

/// Queues the question of a run that waits for its answer.
pub(crate) fn add(tx: &Transaction<'_>, run: i64, to: &notify::Recipient, text: &str) -> Db<()> {
    tx.execute(
        "INSERT INTO questions(run,team,member,name,body,marker)
         SELECT id,?2,?3,?4,?5,?6 FROM runs WHERE id=?1 AND state='Awaiting approval'
           AND EXISTS(SELECT 1 FROM automatic WHERE run=?1)",
        params![
            run,
            to.team,
            to.id,
            to.name,
            cut(text),
            format!("mergeyard-{}", uuid::Uuid::new_v4())
        ],
    )?;
    // The answer names them.
    tx.execute(
        "INSERT OR IGNORE INTO slack_names(id,name) VALUES(?,?)",
        params![to.id, to.name],
    )?;
    Ok(())
}

struct Question {
    run: i64,
    member: String,
    marker: String,
    channel: Option<String>,
    sender: Option<String>,
    sent: bool,
    tries: u32,
}
fn next(db: &Store, team: &str) -> Db<Option<Question>> {
    db.0.lock()
        .unwrap()
        .query_row(
            "SELECT q.run,q.member,q.marker,q.channel,q.sender,q.delivery='Sending',q.tries
             FROM questions q JOIN runs r ON r.id=q.run JOIN automatic a ON a.run=q.run JOIN policies p ON p.repo=r.repo
             WHERE q.team=? AND r.state='Awaiting approval' AND p.enabled AND p.version=a.version
               AND q.delivery IN ('Pending','Sending') AND q.due<=unixepoch() ORDER BY q.due,q.run LIMIT 1",
            [team],
            |r| {
                Ok(Question {
                    run: r.get(0)?,
                    member: r.get(1)?,
                    marker: r.get(2)?,
                    channel: r.get(3)?,
                    sender: r.get(4)?,
                    sent: r.get(5)?,
                    tries: r.get(6)?,
                })
            },
        )
        .optional()
}
/// The question below what it is about, with a link where there is one.
fn blocks(db: &Connection, run: i64) -> Db<(String, Vec<Value>)> {
    let (repo, number, title, text, marker) = db.query_row(
        "SELECT r.repo,r.number,coalesce(r.title,''),q.body,q.marker FROM questions q JOIN runs r ON r.id=q.run WHERE q.run=?",
        [run],
        |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
            ))
        },
    )?;
    let (label, url) = if number > 0 {
        (
            format!("PR #{number}"),
            Some(format!("https://github.com/{repo}/pull/{number}")),
        )
    } else {
        let source = triggers::source(db, -number)?.unwrap_or_default();
        (
            notify::started_by(&source).unwrap_or_else(|| format!("Slack request #{}", -number)),
            source["url"].as_str().map(str::to_owned),
        )
    };
    let mut about = vec![json!({"type":"text","text":format!("{repo} · ")})];
    about.push(match url {
        Some(url) => json!({"type":"link","url":url,"text":label}),
        None => json!({"type":"text","text":label}),
    });
    if !title.trim().is_empty() {
        about.push(json!({"type":"text","text":format!(" · {}", title.trim())}));
    }
    let about = json!({"type":"rich_text","block_id":marker,"elements":[
        {"type":"rich_text_section","elements":about}]});
    let shown = words(&text);
    Ok((text, vec![about, shown]))
}
async fn deliver(
    db: &Store,
    client: &reqwest::Client,
    q: Question,
    user: &str,
    bot: &str,
) -> Db<()> {
    let settle = |delivery: &str, ts: Option<&str>, wait: i64| {
        db.0.lock().unwrap().execute(
            "UPDATE questions SET delivery=?,ts=coalesce(?,ts),due=unixepoch()+? WHERE run=? AND delivery<>'Delivered'",
            params![delivery, ts, wait, q.run],
        )
    };
    // An earlier attempt may have arrived although its answer was lost.
    if let Some(channel) = q.channel.as_deref().filter(|_| q.sent) {
        let sender = q.sender.as_deref().unwrap_or(user);
        match notify::find(client, bot, channel, sender, &q.marker).await {
            Ok(Some(ts)) => return settle("Delivered", Some(&ts), 0).map(|_| ()),
            Ok(None) => {}
            Err(()) if q.tries < 10 => {
                db.0.lock().unwrap().execute(
                    "UPDATE questions SET due=unixepoch()+60,tries=tries+1 WHERE run=?",
                    [q.run],
                )?;
                return Ok(());
            }
            Err(()) => return unreachable(db, q.run),
        }
    }
    if q.tries >= 5 {
        return unreachable(db, q.run);
    }
    db.0.lock().unwrap().execute(
        "UPDATE questions SET tries=tries+1,due=unixepoch()+60 WHERE run=?",
        [q.run],
    )?;
    let Some(channel) = notify::conversation(client, bot, &q.member).await else {
        return Ok(());
    };
    if setting("MERGEYARD_SLACK_BOT_TOKEN").as_deref() != Some(bot) {
        return Ok(());
    }
    let (text, mut blocks) = {
        let conn = db.0.lock().unwrap();
        // Somebody can have answered in the app meanwhile.
        if conn.execute(
            "UPDATE questions SET delivery='Sending',channel=?,sender=? WHERE run=?
               AND run IN (SELECT id FROM runs WHERE state='Awaiting approval')",
            params![channel, user, q.run],
        )? != 1
        {
            return Ok(());
        }
        self::blocks(&conn, q.run)?
    };
    blocks.push(progress::buttons("mergeyard_ask", &q.marker));
    let sent = read(
        client
            .post(format!(
                "{}/api/chat.postMessage",
                endpoint("https://slack.com")
            ))
            .bearer_auth(bot)
            .json(
                &json!({"channel":channel,"text":progress::escaped(&text),"blocks":blocks,
                "unfurl_links":false,"unfurl_media":false}),
            ),
        ("slack", "Slack unavailable"),
    )
    .await;
    if let Ok(value) = sent {
        if value["ok"] == true && value["channel"] == channel && timestamp(field(&value, "ts")) {
            settle("Delivered", Some(field(&value, "ts")), 0)?;
        } else if value["ok"] == false {
            settle("Pending", None, 60)?;
        }
    }
    Ok(())
}
/// The step still waits, and its page says that nobody was asked.
fn unreachable(db: &Store, run: i64) -> Db<()> {
    let mut conn = db.0.lock().unwrap();
    let tx = conn.transaction()?;
    tx.execute("UPDATE questions SET delivery='Failed' WHERE run=?", [run])?;
    tx.execute(
        "UPDATE runs SET result=coalesce(result,'')||char(10)||char(10)||'Slack could not deliver this question to '
           ||(SELECT name FROM questions WHERE run=?1)||'. Answer it here.' WHERE id=?1 AND state='Awaiting approval'",
        [run],
    )?;
    tx.execute("INSERT INTO events(run) VALUES(?)", [run])?;
    tx.commit()
}

/// Somebody pressed a button under a question. The marker is known only from
/// the message, so it also proves one whose delivery was not confirmed.
pub(super) fn action(db: &Store, team: &str, payload: &Value, yes: bool) -> Db<()> {
    let ts = field(&payload["message"], "ts");
    if !timestamp(ts) {
        return Ok(());
    }
    db.0.lock().unwrap().execute(
        "UPDATE questions SET answer=?,ts=?,delivery='Delivered',due=unixepoch(),tries=0
         WHERE marker=? AND team=? AND member=? AND channel=? AND answer IS NULL
           AND run IN (SELECT id FROM runs WHERE state='Awaiting approval')",
        params![
            yes,
            ts,
            field(&payload["actions"][0], "value"),
            team,
            field(&payload["user"], "id"),
            field(&payload["channel"], "id"),
        ],
    )?;
    Ok(())
}
/// Applies an answer like one from the app.
async fn answer(db: &Store) -> Db<()> {
    let next = db
        .0
        .lock()
        .unwrap()
        .query_row(
            "SELECT q.run,q.member,q.answer FROM questions q JOIN runs r ON r.id=q.run
             WHERE q.answer IS NOT NULL AND r.state='Awaiting approval' AND q.due<=unixepoch() ORDER BY q.due LIMIT 1",
            [],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((run, member, yes)) = next else {
        return Ok(());
    };
    match workflow::answer_asked(db, run, &format!("slack:{member}"), yes).await? {
        StatusCode::NO_CONTENT => {}
        // GitHub did not say whether the pull request is still the same.
        StatusCode::BAD_GATEWAY => {
            db.0.lock()
                .unwrap()
                .execute("UPDATE questions SET due=unixepoch()+30 WHERE run=?", [run])?;
        }
        // It did not count. If the step still waits, the person can try again.
        _ => {
            db.0.lock()
                .unwrap()
                .execute("UPDATE questions SET answer=NULL WHERE run=?", [run])?;
        }
    }
    Ok(())
}
/// Takes the buttons away once the step no longer waits.
async fn close(db: &Store, client: &reqwest::Client, team: &str, bot: &str) -> Db<()> {
    let found = {
        let conn = db.0.lock().unwrap();
        let next = conn
            .query_row(
                "SELECT q.run,q.channel,q.ts,a.answer,a.device FROM questions q JOIN runs r ON r.id=q.run
                 LEFT JOIN approvals a ON a.run=q.run
                 WHERE q.team=? AND q.delivery='Delivered' AND q.closed=0 AND r.state<>'Awaiting approval'
                   AND q.due<=unixepoch() AND q.tries<20 ORDER BY q.due LIMIT 1",
                [team],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get(3)?,
                        r.get(4)?,
                    ))
                },
            )
            .optional()?;
        match next {
            Some((run, channel, ts, answer, device)) => {
                let status = progress::verdict(&conn, answer, device)?;
                Some((run, channel, ts, status, blocks(&conn, run)?.1))
            }
            None => None,
        }
    };
    let Some((run, channel, ts, status, blocks)) = found else {
        return Ok(());
    };
    let ok = progress::settle(client, bot, &channel, &ts, &status, blocks).await;
    db.0.lock().unwrap().execute(
        "UPDATE questions SET closed=?1,tries=tries+1,due=unixepoch()+300 WHERE run=?2",
        params![ok, run],
    )?;
    Ok(())
}

pub(super) async fn work(db: &Store, team: &str, user: &str, bot: &str) {
    let Ok(client) = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()
    else {
        return;
    };
    while !crate::draining() {
        if answer(db).await.is_err() || close(db, &client, team, bot).await.is_err() {
            eprintln!("Cannot save the answer to a question in Slack")
        }
        let asked = match next(db, team) {
            Ok(Some(question)) => deliver(db, &client, question, user, bot).await,
            Ok(None) => Ok(()),
            Err(e) => Err(e),
        };
        if asked.is_err() {
            eprintln!("Cannot save a question for Slack")
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}
