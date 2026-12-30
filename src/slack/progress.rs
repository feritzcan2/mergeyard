//! Tells the thread of a Slack request how its work goes on.
use super::*;
use crate::{
    integrations::Integration,
    store::Job,
    workflow::{progress, requests},
};

/// An old message would only confuse a thread that went on without it.
const LIFETIME: &str = "n.created>unixepoch()-172800";

/// Without a pull request to comment on, a review goes to the thread.
pub(crate) fn publish(tx: &rusqlite::Transaction<'_>, job: &Job) -> Db<()> {
    let report = tx
        .query_row(
            "SELECT i.label,r.result FROM automatic a JOIN runs r ON r.id=a.run JOIN step_info i ON i.run_id=r.id
             WHERE a.run=? AND a.publish AND i.type='read' AND NOT EXISTS(SELECT 1 FROM published p WHERE p.number=r.number AND p.remote IS NOT NULL)",
            [job.id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?;
    if let (Some((label, text)), Some(request)) = (report, job.request()) {
        progress::add(
            tx,
            Integration::Slack,
            request,
            Some(job.id),
            "review",
            &format!("{label}\n{text}"),
        )?;
    }
    Ok(())
}

struct Note {
    id: i64,
    run: Option<i64>,
    kind: String,
    body: String,
    marker: String,
    sent: bool,
    sender: Option<String>,
    tries: u32,
    place: replies::Place,
}
fn next(db: &Store, team: &str) -> Db<Option<Note>> {
    let conn = db.0.lock().unwrap();
    progress::drop_answered(&conn)?;
    conn.query_row(
        &format!(
            "SELECT n.id,n.kind,n.body,n.marker,n.delivery='Sending',n.sender,n.tries,q.channel,q.thread,n.run
             FROM request_notes n JOIN requests q ON q.id=n.request JOIN slack_links l USING(team,channel)
             WHERE q.team=? AND l.enabled AND n.delivery IN ('Pending','Sending') AND n.due<=unixepoch() AND {LIFETIME}
             ORDER BY n.id LIMIT 1"
        ),
        [team],
        |r| {
            Ok(Note {
                id: r.get(0)?,
                kind: r.get(1)?,
                body: r.get(2)?,
                marker: r.get(3)?,
                sent: r.get(4)?,
                sender: r.get(5)?,
                tries: r.get(6)?,
                place: replies::Place {
                    channel: r.get(7)?,
                    thread: r.get(8)?,
                },
                run: r.get(9)?,
            })
        },
    )
    .optional()
}
fn blocks(db: &rusqlite::Connection, note: &Note) -> Db<Vec<Value>> {
    let mut blocks = layout::message(&note.marker, &note.body);
    if note.kind == "approval" {
        let step = match note.run {
            Some(run) => Store::step_in(db, run)?,
            None => None,
        };
        let reply = step.and_then(|s| s.reply);
        blocks.push(answers::buttons(
            answers::Kind::Step,
            &note.marker,
            reply.as_ref(),
        ));
    }
    Ok(blocks)
}
/// Slack reads markup in this text, and an agent can have written it.
pub(super) fn escaped(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}
async fn deliver(
    db: &Store,
    client: &reqwest::Client,
    note: Note,
    user: &str,
    bot: &str,
) -> Db<()> {
    let settle = |delivery: &str, ts: Option<&str>| {
        db.0.lock().unwrap().execute(
            "UPDATE request_notes SET delivery=?,ts=?,due=unixepoch() WHERE id=?",
            params![delivery, ts, note.id],
        )
    };
    // An earlier attempt may have arrived although its answer was lost.
    if note.sent {
        let sender = note.sender.as_deref().unwrap_or(user);
        match replies::lookup(client, bot, &note.place, &note.marker, sender).await {
            Ok(Some(ts)) => return settle("Delivered", Some(&ts)).map(|_| ()),
            Ok(None) => {}
            Err(()) if note.tries < 10 => {
                db.0.lock().unwrap().execute(
                    "UPDATE request_notes SET due=unixepoch()+60,tries=tries+1 WHERE id=?",
                    [note.id],
                )?;
                return Ok(());
            }
            Err(()) => return settle("Failed", None).map(|_| ()),
        }
    }
    if note.tries >= 5 {
        return settle("Failed", None).map(|_| ());
    }
    if setting("MERGEYARD_SLACK_BOT_TOKEN").as_deref() != Some(bot) {
        return Ok(());
    }
    db.0.lock().unwrap().execute(
        "UPDATE request_notes SET delivery='Sending',sender=?,tries=tries+1,due=unixepoch()+60 WHERE id=?",
        params![user, note.id],
    )?;
    let blocks = blocks(&db.0.lock().unwrap(), &note)?;
    let place = &note.place;
    let sent = threads::post(
        client,
        bot,
        &place.channel,
        Some(&place.thread),
        blocks,
        &note.body,
    )
    .await;
    if let threads::Sent::Yes(ts) = sent {
        settle("Delivered", Some(&ts))?;
    }
    Ok(())
}

/// Buttons of a question that someone answered stop working at once. This
/// also removes them from the message.
async fn close(db: &Store, client: &reqwest::Client, team: &str, bot: &str) -> Db<()> {
    let next = db.0.lock().unwrap().query_row(
        &format!(
            "SELECT n.id,q.channel,n.ts,n.body,n.run FROM request_notes n JOIN requests q ON q.id=n.request
             JOIN slack_links l USING(team,channel) JOIN runs r ON r.id=n.run
             WHERE q.team=? AND l.enabled AND n.kind='approval' AND n.delivery='Delivered' AND n.closed=0
               AND r.state<>'Awaiting approval' AND n.due<=unixepoch() AND {LIFETIME} ORDER BY n.id LIMIT 1"
        ),
        [team],
        |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)?,
            ))
        },
    ).optional()?;
    let Some((id, channel, ts, text, run)) = next else {
        return Ok(());
    };
    let status = answers::verdict(&db.0.lock().unwrap(), run)?;
    let ok = answers::settle(client, bot, &channel, &ts, &status, layout::blocks(&text)).await;
    db.0.lock().unwrap().execute(
        "UPDATE request_notes SET closed=?1,due=CASE WHEN ?1 THEN due ELSE unixepoch()+300 END WHERE id=?2",
        params![ok, id],
    )?;
    Ok(())
}

/// The run whose question in a thread this person may answer.
pub(super) fn open(
    db: &rusqlite::Connection,
    team: &str,
    press: &answers::Press,
) -> Db<Option<i64>> {
    let found = db
        .query_row(
            "SELECT n.run,l.approvers FROM request_notes n JOIN requests q ON q.id=n.request JOIN slack_links l USING(team,channel)
             WHERE q.team=? AND q.channel=? AND q.thread=? AND n.marker=? AND n.ts=? AND n.kind='approval' AND n.delivery='Delivered' AND l.enabled
               AND n.run IN (SELECT r.id FROM runs r JOIN step_info i ON i.run_id=r.id WHERE r.state='Awaiting approval' AND i.recipient IS NULL)",
            params![team, press.channel, press.thread, press.marker, press.ts],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?;
    Ok(found
        .filter(|(_, approvers)| allows(approvers, &press.user))
        .map(|(run, _)| run))
}
/// Someone answered a later approval of a request.
pub(super) fn action(db: &Store, team: &str, press: &answers::Press) -> Db<()> {
    let mut conn = db.0.lock().unwrap();
    let tx = conn.transaction()?;
    let Some(run) = open(&tx, team, press)? else {
        return Ok(());
    };
    let text = press.words(&tx, run)?;
    if !requests::decide(&tx, run, &press.user, press.yes, text.as_deref())? {
        return Ok(());
    }
    tx.commit()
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
        if progress::record(db, Integration::Slack, |event| Some(event.text())).is_err()
            || close(db, &client, team, bot).await.is_err()
        {
            eprintln!("Cannot record the progress of a Slack request")
        }
        match next(db, team) {
            Ok(Some(note)) => {
                if deliver(db, &client, note, user, bot).await.is_err() {
                    eprintln!("Cannot save a Slack progress message")
                }
            }
            Ok(None) => {}
            Err(_) => eprintln!("Cannot load Slack progress messages"),
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}
