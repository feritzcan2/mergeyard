//! Asks one person the question of an approval step in a direct message. A
//! button there counts like an answer in the app, and the first one wins.
use super::*;
use crate::workflow::{self, progress::cut, triggers};
use rusqlite::{Connection, Transaction};

/// `answer` is what the person pressed and `text` what they wrote or chose. A
/// worker applies it, because a pull request is looked up first and Slack
/// waits only seconds for a button. `replaced` marks a question that another
/// person got instead, because the role that the step asks changed hands.
pub(crate) const TABLES: &str = "CREATE TABLE IF NOT EXISTS questions(
        id INTEGER PRIMARY KEY,run INTEGER NOT NULL REFERENCES runs,team TEXT NOT NULL,member TEXT NOT NULL,name TEXT NOT NULL,
        body TEXT NOT NULL,marker TEXT UNIQUE NOT NULL,channel TEXT,thread TEXT,ts TEXT,sender TEXT,answer INTEGER,text TEXT,
        delivery TEXT NOT NULL DEFAULT 'Pending',due INTEGER NOT NULL DEFAULT(unixepoch()),
        tries INTEGER NOT NULL DEFAULT 0,closed INTEGER NOT NULL DEFAULT 0,replaced INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS questions_of_run ON questions(run);";

/// Queues the question of a run that waits for its answer. For a role it goes
/// to whoever has it now. The same call again changes only what is different.
pub(crate) fn ask(
    tx: &Transaction<'_>,
    run: i64,
    to: &notify::To,
    step: &workflow::Step,
) -> Db<()> {
    let role = match to {
        notify::To::Place(to) => return add(tx, run, &to.team, &to.id, &to.name, step),
        notify::To::Role { role } => *role,
    };
    let waits = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM runs WHERE id=?1 AND state='Awaiting approval')
            AND EXISTS(SELECT 1 FROM automatic WHERE run=?1)",
        [run],
        |r| r.get::<_, bool>(0),
    )?;
    if !waits {
        return Ok(());
    }
    let reach = people::reach(tx, run, role)?;
    let asked = tx
        .query_row(
            "SELECT id,team,member FROM questions WHERE run=? AND NOT replaced",
            [run],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    if let (Some((_, team, member)), people::Reach::Member(to)) = (&asked, &reach)
        && *team == to.team
        && *member == to.member
    {
        return Ok(());
    }
    if let Some((id, ..)) = asked {
        tx.execute(
            "UPDATE questions SET replaced=1,due=unixepoch(),tries=0 WHERE id=?",
            [id],
        )?;
    }
    let why = match reach {
        people::Reach::Member(to) => {
            add(tx, run, &to.team, &to.member, &to.name, step)?;
            None
        }
        people::Reach::Unlinked { account, login } => {
            Some(if people::look(tx, run, account, &login)? {
                format!(
                    "The {}, {login}, is looked up in Slack and asked there once they are found.",
                    role.word()
                )
            } else {
                format!(
                    "The {}, {login}, could not be asked in Slack. Link their account under Developers, or choose somebody else on the page of the task.",
                    role.word()
                )
            })
        }
        people::Reach::Nobody(why) => Some(why),
    };
    // An administrator can always answer in the app, and reads there why
    // nobody was asked.
    let shown = match why {
        Some(why) => format!("{}\n\n{why}", step.instructions),
        None => step.instructions.clone(),
    };
    tx.execute(
        "UPDATE runs SET result=?1 WHERE id=?2 AND result IS NOT ?1",
        params![shown, run],
    )?;
    Ok(())
}
/// Somebody else has a role now, or a Slack account became known. Questions
/// that are open go to the right person.
pub(crate) fn renew(tx: &Transaction<'_>) -> Db<()> {
    let open = tx
        .prepare(
            "SELECT id FROM runs WHERE state='Awaiting approval' AND id IN (SELECT run FROM automatic)",
        )?
        .query_map([], |r| r.get::<_, i64>(0))?
        .collect::<Db<Vec<_>>>()?;
    for run in open {
        if let Some(step) = Store::step_in(tx, run)?
            && let Some(crate::integrations::Recipient::Slack(to @ notify::To::Role { .. })) =
                &step.recipient
        {
            ask(tx, run, to, &step)?;
        }
    }
    Ok(())
}
fn add(
    tx: &Transaction<'_>,
    run: i64,
    team: &str,
    member: &str,
    name: &str,
    step: &workflow::Step,
) -> Db<()> {
    tx.execute(
        "INSERT INTO questions(run,team,member,name,body,marker)
         SELECT id,?2,?3,?4,?5,?6 FROM runs WHERE id=?1 AND state='Awaiting approval'
           AND EXISTS(SELECT 1 FROM automatic WHERE run=?1)",
        params![
            run,
            team,
            member,
            name,
            cut(&workflow::question(tx, run, step)?),
            format!("mergeyard-{}", uuid::Uuid::new_v4())
        ],
    )?;
    // The answer names them.
    tx.execute(
        "INSERT OR IGNORE INTO slack_names(id,name) VALUES(?,?)",
        [member, name],
    )?;
    Ok(())
}

struct Question {
    id: i64,
    run: i64,
    task: Option<i64>,
    team: String,
    member: String,
    name: String,
    marker: String,
    channel: Option<String>,
    thread: Option<String>,
    sender: Option<String>,
    sent: bool,
    replaced: bool,
    tries: u32,
}
/// A replaced question is only looked for, so that its buttons go away.
fn next(db: &Store, team: &str) -> Db<Option<Question>> {
    db.0.lock()
        .unwrap()
        .query_row(
            "SELECT q.id,q.run,r.task,q.team,q.member,q.name,q.marker,q.channel,q.thread,q.sender,q.delivery='Sending',q.replaced,q.tries
             FROM questions q JOIN runs r ON r.id=q.run JOIN automatic a ON a.run=q.run JOIN policies p ON p.repo=r.repo
             WHERE q.team=? AND r.state='Awaiting approval' AND p.enabled AND p.version=a.version
               AND (q.delivery='Sending' OR q.delivery='Pending' AND NOT q.replaced) AND q.due<=unixepoch()
             ORDER BY q.due,q.id LIMIT 1",
            [team],
            |r| {
                Ok(Question {
                    id: r.get(0)?,
                    run: r.get(1)?,
                    task: r.get(2)?,
                    team: r.get(3)?,
                    member: r.get(4)?,
                    name: r.get(5)?,
                    marker: r.get(6)?,
                    channel: r.get(7)?,
                    thread: r.get(8)?,
                    sender: r.get(9)?,
                    sent: r.get(10)?,
                    replaced: r.get(11)?,
                    tries: r.get(12)?,
                })
            },
        )
        .optional()
}
/// The question below what it is about, with a link where there is one.
fn blocks(db: &Connection, id: i64) -> Db<(String, Vec<Value>)> {
    let (repo, number, title, text, marker) = db.query_row(
        "SELECT r.repo,r.number,coalesce(r.title,''),q.body,q.marker FROM questions q JOIN runs r ON r.id=q.run WHERE q.id=?",
        [id],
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
    let mut shown = vec![about];
    shown.extend(layout::blocks(&text));
    Ok((text, shown))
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
            "UPDATE questions SET delivery=?,ts=coalesce(?,ts),due=unixepoch()+? WHERE id=? AND delivery<>'Delivered'",
            params![delivery, ts, wait, q.id],
        )
    };
    // An earlier attempt may have arrived although its answer was lost.
    if let Some(channel) = q.channel.as_deref().filter(|_| q.sent) {
        let sender = q.sender.as_deref().unwrap_or(user);
        match threads::locate(client, bot, channel, q.thread.as_deref(), sender, &q.marker).await {
            Ok(Some(ts)) => {
                threads::arrive(&db.0.lock().unwrap(), &q.marker, &ts)?;
                return settle("Delivered", Some(&ts), 0).map(|_| ());
            }
            Ok(None) if q.replaced => return settle("Failed", None, 0).map(|_| ()),
            Ok(None) => {}
            Err(()) if q.tries < 10 => {
                db.0.lock().unwrap().execute(
                    "UPDATE questions SET due=unixepoch()+60,tries=tries+1 WHERE id=?",
                    [q.id],
                )?;
                return Ok(());
            }
            Err(()) => return unreachable(db, &q),
        }
    }
    if q.tries >= 5 {
        return unreachable(db, &q);
    }
    db.0.lock().unwrap().execute(
        "UPDATE questions SET tries=tries+1,due=unixepoch()+60 WHERE id=?",
        [q.id],
    )?;
    let Some(channel) = notify::conversation(client, bot, &q.member).await else {
        return Ok(());
    };
    // Slack cannot say yet where the thread begins. It is tried again.
    let Ok(turn) = threads::open(db, client, bot, q.task, &q.team, &channel).await else {
        return Ok(());
    };
    if setting("MERGEYARD_SLACK_BOT_TOKEN").as_deref() != Some(bot) {
        return Ok(());
    }
    let letter = threads::Letter {
        task: q.task,
        team: &q.team,
        channel: &channel,
        name: &q.name,
        marker: &q.marker,
        sender: user,
    };
    let (text, mut blocks) = {
        let mut conn = db.0.lock().unwrap();
        let tx = conn.transaction()?;
        // Somebody can have answered in the app meanwhile.
        if tx.execute(
            "UPDATE questions SET delivery='Sending',channel=?,thread=?,sender=? WHERE id=? AND NOT replaced
               AND run IN (SELECT id FROM runs WHERE state='Awaiting approval')",
            params![channel, turn.thread, user, q.id],
        )? != 1
        {
            return Ok(());
        }
        letter.begin(&tx, &turn)?;
        let (text, mut blocks) = self::blocks(&tx, q.id)?;
        let reply = Store::step_in(&tx, q.run)?.and_then(|s| s.reply);
        blocks.push(answers::buttons(
            answers::Kind::Ask,
            &q.marker,
            reply.as_ref(),
        ));
        tx.commit()?;
        (text, blocks)
    };
    if turn.thread.is_some() {
        layout::mention(&mut blocks, &q.member);
    }
    let sent = threads::post(client, bot, &channel, turn.thread.as_deref(), blocks, &text).await;
    sent.settle(&db.0.lock().unwrap(), &letter, &turn)?;
    match &sent {
        threads::Sent::Yes(ts) => settle("Delivered", Some(ts), 0)?,
        threads::Sent::Refused(_) => settle("Pending", None, 60)?,
        threads::Sent::Unknown => 0,
    };
    Ok(())
}
/// The step still waits, and its page says that nobody was asked.
fn unreachable(db: &Store, q: &Question) -> Db<()> {
    let mut conn = db.0.lock().unwrap();
    let tx = conn.transaction()?;
    tx.execute("UPDATE questions SET delivery='Failed' WHERE id=?", [q.id])?;
    if !q.replaced {
        tx.execute(
            "UPDATE runs SET result=coalesce(result,'')||char(10)||char(10)||'Slack could not deliver this question to '
               ||?2||'. Answer it here.' WHERE id=?1 AND state='Awaiting approval'",
            params![q.run, q.name],
        )?;
        tx.execute("INSERT INTO events(run) VALUES(?)", [q.run])?;
    }
    tx.commit()
}

/// The run whose question in a direct message this person may answer. The
/// marker is known only from the message, so it also proves one whose delivery
/// was not confirmed.
pub(super) fn open(db: &Connection, team: &str, press: &answers::Press) -> Db<Option<i64>> {
    db.query_row(
        "SELECT run FROM questions WHERE marker=? AND team=? AND member=? AND channel=? AND answer IS NULL AND NOT replaced
           AND run IN (SELECT id FROM runs WHERE state='Awaiting approval')",
        params![press.marker, team, press.user, press.channel],
        |r| r.get(0),
    )
    .optional()
}
/// Somebody answered a question.
pub(super) fn action(db: &Store, team: &str, press: &answers::Press) -> Db<()> {
    let mut conn = db.0.lock().unwrap();
    let tx = conn.transaction()?;
    let Some(run) = open(&tx, team, press)? else {
        return Ok(());
    };
    tx.execute(
        "UPDATE questions SET answer=?,text=?,ts=?,delivery='Delivered',due=unixepoch(),tries=0 WHERE marker=?",
        params![press.yes, press.words(&tx, run)?, press.ts, press.marker],
    )?;
    threads::arrive(&tx, &press.marker, &press.ts)?;
    tx.commit()
}
/// Applies an answer like one from the app.
async fn answer(db: &Store) -> Db<()> {
    let next = db
        .0
        .lock()
        .unwrap()
        .query_row(
            "SELECT q.id,q.run,q.member,q.answer,q.text FROM questions q JOIN runs r ON r.id=q.run
             WHERE q.answer IS NOT NULL AND NOT q.replaced AND r.state='Awaiting approval' AND q.due<=unixepoch() ORDER BY q.due LIMIT 1",
            [],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get(3)?,
                    r.get(4)?,
                ))
            },
        )
        .optional()?;
    let Some((id, run, member, yes, text)) = next else {
        return Ok(());
    };
    match workflow::answer_asked(db, run, (id, &format!("slack:{member}")), yes, text).await? {
        StatusCode::NO_CONTENT => {}
        // GitHub did not say whether the pull request is still the same.
        StatusCode::BAD_GATEWAY => {
            db.0.lock()
                .unwrap()
                .execute("UPDATE questions SET due=unixepoch()+30 WHERE id=?", [id])?;
        }
        // It did not count. If the step still waits, the person can try again.
        _ => {
            db.0.lock().unwrap().execute(
                "UPDATE questions SET answer=NULL,text=NULL WHERE id=?",
                [id],
            )?;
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
                "SELECT q.id,q.channel,q.ts,q.run,q.replaced FROM questions q JOIN runs r ON r.id=q.run
                 WHERE q.team=? AND q.delivery='Delivered' AND q.closed=0 AND (q.replaced OR r.state<>'Awaiting approval')
                   AND q.due<=unixepoch() AND q.tries<20 ORDER BY q.due LIMIT 1",
                [team],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, bool>(4)?,
                    ))
                },
            )
            .optional()?;
        match next {
            Some((id, channel, ts, run, replaced)) => {
                let status = if replaced {
                    "This question went to somebody else.".into()
                } else {
                    answers::verdict(&conn, run)?
                };
                Some((id, channel, ts, status, blocks(&conn, id)?.1))
            }
            None => None,
        }
    };
    let Some((id, channel, ts, status, blocks)) = found else {
        return Ok(());
    };
    let ok = answers::settle(client, bot, &channel, &ts, &status, blocks).await;
    db.0.lock().unwrap().execute(
        "UPDATE questions SET closed=?1,tries=tries+1,due=unixepoch()+300 WHERE id=?2",
        params![ok, id],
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
