//! Tells the thread of a Slack request how its work goes on. The engine
//! records what happened in the runs. This worker derives one message per
//! event from them, so a restart neither loses nor repeats a message.
use super::*;
use crate::{review::read, store::Job, workflow::requests};

/// Slack shows at most 3,000 characters of one text.
const TEXT: usize = 2800;
/// An old message would only confuse a thread that went on without it.
const LIFETIME: &str = "n.created>unixepoch()-172800";

fn cut(text: &str) -> String {
    let text = text.trim();
    match text.char_indices().nth(TEXT) {
        Some((end, _)) => format!("{}…\nThe rest is in MergeYard.", &text[..end]),
        None => text.to_owned(),
    }
}

pub(crate) fn add(
    tx: &rusqlite::Connection,
    request: i64,
    run: Option<i64>,
    kind: &str,
    body: &str,
) -> Db<()> {
    tx.execute(
        "INSERT OR IGNORE INTO request_notes(request,run,kind,body,marker)
         SELECT ?1,?2,?3,?4,?5 WHERE EXISTS(SELECT 1 FROM requests WHERE id=?1 AND source='slack')",
        params![
            request,
            run,
            kind,
            cut(body),
            format!("mergeyard-{}", uuid::Uuid::new_v4())
        ],
    )?;
    Ok(())
}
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
        add(
            tx,
            request,
            Some(job.id),
            "review",
            &format!("{label}\n{text}"),
        )?;
    }
    Ok(())
}

struct Event {
    run: i64,
    repo: String,
    request: i64,
    kind: String,
    label: String,
    result: String,
    pull: Option<i64>,
    branch: Option<String>,
    target: Option<String>,
}
impl Event {
    fn text(&self) -> String {
        let Self { label, repo, .. } = self;
        match self.kind.as_str() {
            "approval" => self.result.clone(),
            "trial" => format!("“{label}” has its first result. An administrator reviews it in MergeYard before the work goes on."),
            "problem" => format!("“{label}” needs attention. An administrator can see the reason in MergeYard."),
            "skipped" => format!("“{label}” was skipped. {}", self.result),
            "pull" => format!(
                "Draft PR #{0} is open for review.\nhttps://github.com/{repo}/pull/{0}",
                self.pull.unwrap_or_default()
            ),
            "branch" => format!(
                "The change is on the branch {} and can be merged into {}.",
                self.branch.as_deref().unwrap_or_default(),
                self.target.as_deref().unwrap_or("its starting branch")
            ),
            "stopped" => "The work on this request was stopped. An administrator can start it again in MergeYard.".into(),
            "end" => format!("The work on this request is complete. Last step: “{label}”."),
            _ => format!("The work on this request ended at “{label}” with the result No. Details are in MergeYard."),
        }
    }
}
/// Everything that happened to the runs of requests and has no message yet.
fn events(db: &rusqlite::Connection) -> Db<Vec<Event>> {
    db.prepare_cached(
        "SELECT * FROM (SELECT r.id,r.repo,-r.number,i.label,coalesce(r.result,''),p.remote,p.branch,p.target,CASE
           WHEN r.state='Awaiting approval' AND i.type='approval' THEN 'approval'
           WHEN r.state='Trial ready' THEN 'trial'
           WHEN r.state IN ('Blocked','Interrupted') THEN 'problem'
           WHEN r.state='Skipped' THEN 'skipped'
           WHEN r.state='Done' AND p.remote IS NOT NULL AND NOT EXISTS(SELECT 1 FROM request_notes WHERE request=-r.number AND kind='pull') THEN 'pull'
           WHEN r.state='Done' AND p.tip IS NOT NULL AND r.repo IN (SELECT repo FROM project_sources) AND NOT EXISTS(SELECT 1 FROM request_notes WHERE request=-r.number AND kind='branch') THEN 'branch'
           WHEN r.state IN ('Superseded','Cancelled') AND r.id=(SELECT max(id) FROM runs WHERE number=r.number) THEN 'stopped'
           WHEN r.state='Done' AND i.type<>'notify' AND b.answer IS NOT NULL
             AND NOT EXISTS(SELECT 1 FROM bindings WHERE parent=r.id)
             AND NOT EXISTS(SELECT 1 FROM parallel_branches WHERE fork=r.id OR tip=r.id)
             THEN CASE WHEN b.answer THEN 'end' ELSE 'refused' END
           END AS kind
         FROM runs r JOIN bindings b ON b.run=r.id JOIN step_info i ON i.run_id=r.id
           LEFT JOIN published p ON p.run=r.id
         WHERE r.number<0 AND EXISTS(SELECT 1 FROM requests WHERE id=-r.number AND source='slack') AND r.updated>unixepoch()-172800) AS e
         WHERE kind IS NOT NULL AND NOT EXISTS(SELECT 1 FROM request_notes n WHERE n.run=e.id AND n.kind=e.kind)
         ORDER BY id LIMIT 20",
    )?
    .query_map([], |r| {
        Ok(Event {
            run: r.get(0)?,
            repo: r.get(1)?,
            request: r.get(2)?,
            label: r.get(3)?,
            result: r.get(4)?,
            pull: r.get(5)?,
            branch: r.get(6)?,
            target: r.get(7)?,
            kind: r.get(8)?,
        })
    })?
    .collect()
}
fn record(db: &Store) -> Db<()> {
    if db.read(events)?.is_empty() {
        return Ok(());
    }
    let mut conn = db.0.lock().unwrap();
    let tx = conn.transaction()?;
    // The state can move on between both reads. Only the second one counts.
    for event in events(&tx)? {
        // Two steps can have pushed since the last look. One message is enough.
        if matches!(event.kind.as_str(), "pull" | "branch")
            && tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM request_notes WHERE request=? AND kind=?)",
                params![event.request, event.kind],
                |r| r.get(0),
            )?
        {
            continue;
        }
        add(
            &tx,
            event.request,
            Some(event.run),
            &event.kind,
            &event.text(),
        )?;
    }
    tx.commit()
}

struct Note {
    id: i64,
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
    // A decision in the app can overtake its question in Slack.
    conn.execute(
        "UPDATE request_notes SET delivery='Dropped' WHERE delivery='Pending' AND kind IN ('approval','trial')
           AND NOT EXISTS(SELECT 1 FROM runs WHERE id=run AND state IN ('Awaiting approval','Trial ready'))",
        [],
    )?;
    conn.query_row(
        &format!(
            "SELECT n.id,n.kind,n.body,n.marker,n.delivery='Sending',n.sender,n.tries,q.channel,q.thread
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
            })
        },
    )
    .optional()
}
fn blocks(note: &Note) -> Vec<Value> {
    let mut blocks = vec![marked(&note.marker, &note.body)];
    if note.kind == "approval" {
        let buttons = [("Approve", "yes"), ("Decline", "no")].map(|(text, answer)| {
            json!({"type":"button","text":{"type":"plain_text","text":text},"action_id":format!("mergeyard_step_{answer}"),"value":note.marker})
        });
        blocks.push(json!({"type":"actions","elements":buttons}));
    }
    blocks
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
    let sent = read(
        client
            .post(format!(
                "{}/api/chat.postMessage",
                endpoint("https://slack.com")
            ))
            .bearer_auth(bot)
            .json(
                &json!({"channel":note.place.channel,"thread_ts":note.place.thread,"text":note.body,
                "blocks":blocks(&note),"unfurl_links":false,"unfurl_media":false}),
            ),
        ("slack", "Slack unavailable"),
    )
    .await;
    if let Ok(value) = sent
        && value["ok"] == true
        && value["channel"] == note.place.channel
        && timestamp(field(&value, "ts"))
    {
        settle("Delivered", Some(field(&value, "ts")))?;
    }
    Ok(())
}

/// Buttons of a question that someone answered stop working at once. This
/// also removes them from the message.
async fn close(db: &Store, client: &reqwest::Client, team: &str, bot: &str) -> Db<()> {
    let next = db.0.lock().unwrap().query_row(
        &format!(
            "SELECT n.id,q.channel,n.ts,n.body,a.answer,a.device FROM request_notes n JOIN requests q ON q.id=n.request
             JOIN slack_links l USING(team,channel) JOIN runs r ON r.id=n.run LEFT JOIN approvals a ON a.run=r.id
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
                r.get::<_, Option<bool>>(4)?,
                r.get::<_, Option<String>>(5)?,
            ))
        },
    ).optional()?;
    let Some((id, channel, ts, text, answer, device)) = next else {
        return Ok(());
    };
    let status = match answer {
        Some(yes) => {
            let person = match device.as_deref().and_then(|d| d.strip_prefix("slack:")) {
                Some(member) => brief::label(&db.0.lock().unwrap(), member)?,
                None => "an administrator in MergeYard".into(),
            };
            format!("{} by {person}.", if yes { "Approved" } else { "Declined" })
        }
        None => "This question is closed.".into(),
    };
    let body = json!({"channel":channel,"ts":ts,"text":status,"blocks":[
        words(&text),
        {"type":"context","elements":[{"type":"plain_text","text":status}]}]});
    let ok = read(
        client
            .post(format!("{}/api/chat.update", endpoint("https://slack.com")))
            .bearer_auth(bot)
            .json(&body),
        ("slack", "Cannot update Slack buttons"),
    )
    .await
    .is_ok_and(|v| v["ok"] == true);
    db.0.lock().unwrap().execute(
        "UPDATE request_notes SET closed=?1,due=CASE WHEN ?1 THEN due ELSE unixepoch()+300 END WHERE id=?2",
        params![ok, id],
    )?;
    Ok(())
}

/// Someone pressed a button under a later approval of a request.
pub(super) fn action(db: &Store, team: &str, payload: &Value, yes: bool) -> Db<()> {
    let actor = field(&payload["user"], "id");
    let mut conn = db.0.lock().unwrap();
    let tx = conn.transaction()?;
    let found = tx
        .query_row(
            "SELECT n.run,l.approvers FROM request_notes n JOIN requests q ON q.id=n.request JOIN slack_links l USING(team,channel)
             WHERE q.team=? AND q.channel=? AND q.thread=? AND n.marker=? AND n.ts=? AND n.kind='approval' AND n.delivery='Delivered' AND l.enabled",
            params![
                team,
                field(&payload["channel"], "id"),
                field(&payload["message"], "thread_ts"),
                field(&payload["actions"][0], "value"),
                field(&payload["message"], "ts")
            ],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?;
    let Some((run, approvers)) = found else {
        return Ok(());
    };
    if !allows(&approvers, actor) || !requests::decide(&tx, run, actor, yes)? {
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
        if record(db).is_err() || close(db, &client, team, bot).await.is_err() {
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
