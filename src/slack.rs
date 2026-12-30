mod answers;
mod blocks;
pub(crate) mod brief;
pub(crate) mod conversation;
pub(crate) mod directory;
pub(crate) mod edit;
mod history;
mod layout;
pub mod notify;
pub(crate) mod people;
pub(crate) mod progress;
pub(crate) mod questions;
pub mod replies;
pub(crate) mod threads;
use crate::{
    App,
    changes::{self, Problem},
    connections::setting,
    review::endpoint,
    store::Store,
};
use axum::{Json, extract::State, http::StatusCode};
use futures_util::{SinkExt, StreamExt};
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;
use tokio_tungstenite::{connect_async, tungstenite::Message};

type Db<T> = rusqlite::Result<T>;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Link {
    repo: String,
    team: String,
    channel: String,
    requesters: String,
    approvers: String,
    prompt: String,
    enabled: bool,
    #[serde(default)]
    respond: bool,
    /// The agent gets a copy of the project's default branch.
    #[serde(default)]
    code: bool,
    /// The administrator agreed that the bot joins this public channel.
    #[serde(default)]
    join: bool,
}
fn valid_id(id: &str, prefix: &str) -> bool {
    (2..=32).contains(&id.len())
        && id.starts_with(|c| prefix.contains(c))
        && id
            .bytes()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
}
fn valid_people(list: &str) -> bool {
    list.len() <= 4096 && list.split(',').all(|u| valid_id(u.trim(), "UW"))
}
fn allows(list: &str, user: &str) -> bool {
    list.split(',').any(|u| u.trim() == user)
}
impl Link {
    fn validate(&self) -> changes::Result<()> {
        if !valid_id(&self.team, "T") || !valid_id(&self.channel, "CG") {
            return Err(Problem::invalid("Choose a Slack channel."));
        }
        if !valid_people(&self.requesters) || !valid_people(&self.approvers) {
            return Err(Problem::invalid(
                "Choose at least one person who can ask and one who can approve.",
            ));
        }
        if self.prompt.trim().is_empty() || self.prompt.len() > 4000 {
            return Err(Problem::invalid(
                "Enter instructions of up to 4,000 characters.",
            ));
        }
        Ok(())
    }
    /// A paused channel is saved without asking Slack.
    fn check(&self) -> Option<Check> {
        self.enabled.then(|| Check {
            team: self.team.clone(),
            channel: self.channel.clone(),
            people: format!("{},{}", self.requesters, self.approvers),
            join: self.join,
        })
    }
}
/// What Slack must confirm before a channel can accept requests.
#[derive(Clone)]
pub(crate) struct Check {
    team: String,
    channel: String,
    people: String,
    join: bool,
}
impl Check {
    /// Joins the channel if that was agreed. Returns names to remember.
    pub(crate) async fn run(&self) -> changes::Result<Vec<(String, String)>> {
        let Some(token) = setting("MERGEYARD_SLACK_BOT_TOKEN") else {
            return Ok(Vec::new());
        };
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|_| Problem::upstream("Could not contact Slack."))?;
        let auth = client
            .post(format!("{}/api/auth.test", endpoint("https://slack.com")))
            .bearer_auth(&token);
        let auth = crate::review::read(auth, ("slack", "Slack unavailable"))
            .await
            .map_err(|_| Problem::upstream("Could not reach Slack. Try again."))?;
        if auth["ok"] != true || auth["team_id"] != self.team {
            return Err(Problem::conflict(
                "This channel belongs to another workspace than the connected bot.",
            ));
        }
        if self.join {
            directory::call(
                &client,
                &token,
                "conversations.join",
                &[("channel", &self.channel)],
            )
            .await
            .map_err(|fail| Problem::unprocessable(fail.message()))?;
            directory::forget();
        }
        tokio::time::timeout(
            Duration::from_secs(25),
            history::verify(&client, &token, &self.channel, &self.people),
        )
        .await
        .map_err(|_| Problem::unprocessable("Slack took too long to answer. Try again."))?
        .map_err(Problem::unprocessable)
    }
}
const TAKEN: &str = "This channel is linked to another project. Remove it there first.";
pub async fn link(State(app): State<App>, Json(data): Json<Link>) -> changes::Result<StatusCode> {
    data.validate()?;
    let names = match data.check() {
        Some(check) => check.run().await?,
        None => Vec::new(),
    };
    let mut conn = app.db.0.lock().unwrap();
    let tx = conn.transaction()?;
    if !configure(&tx, &data)? {
        return Err(Problem::conflict(TAKEN));
    }
    crate::workflow::requests::connect(&tx, &data.repo)?;
    directory::remember(&tx, &names)?;
    tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
    tx.commit()?;
    Ok(StatusCode::NO_CONTENT)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Unlink {
    team: String,
    channel: String,
}
/// Earlier requests stay in the list. The bot stays in the channel.
pub async fn unlink(
    State(app): State<App>,
    Json(data): Json<Unlink>,
) -> changes::Result<StatusCode> {
    let mut conn = app.db.0.lock().unwrap();
    let tx = conn.transaction()?;
    if !forget_channel(&tx, &data.team, &data.channel)? {
        return Err(Problem::conflict("This channel is no longer linked."));
    }
    tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
    tx.commit()?;
    Ok(StatusCode::NO_CONTENT)
}
fn forget_channel(tx: &rusqlite::Transaction<'_>, team: &str, channel: &str) -> Db<bool> {
    let key = params![team, channel];
    tx.execute("DELETE FROM responders WHERE team=? AND channel=?", key)?;
    tx.execute("DELETE FROM slack_code WHERE team=? AND channel=?", key)?;
    tx.execute(
        "DELETE FROM problems WHERE code='slack-history-'||?2
         AND repo=(SELECT repo FROM slack_links WHERE team=?1 AND channel=?2)",
        key,
    )?;
    let found = tx.execute("DELETE FROM slack_links WHERE team=? AND channel=?", key)? == 1;
    sync_problems(tx)?;
    Ok(found)
}
/// Without replies the agent has no access to code.
fn configure(tx: &rusqlite::Transaction<'_>, d: &Link) -> Db<bool> {
    if tx.execute("INSERT INTO slack_links(repo,team,channel,requesters,approvers,prompt,enabled)
        SELECT repo,?2,?3,?4,?5,?6,?7 FROM projects WHERE repo=?1
        ON CONFLICT(team,channel) DO UPDATE SET requesters=excluded.requesters,approvers=excluded.approvers,prompt=excluded.prompt,oldest=CASE WHEN slack_links.enabled=0 THEN unixepoch() ELSE slack_links.oldest END,enabled=excluded.enabled WHERE slack_links.repo=excluded.repo",
        params![d.repo,d.team,d.channel,d.requesters,d.approvers,d.prompt,d.enabled])?!=1{return Ok(false)}
    let key = params![d.team, d.channel];
    tx.execute(
        if d.respond && d.code {
            "INSERT OR IGNORE INTO slack_code(team,channel) VALUES(?,?)"
        } else {
            "DELETE FROM slack_code WHERE team=? AND channel=?"
        },
        key,
    )?;
    tx.execute(
        if d.respond {
            "INSERT OR IGNORE INTO responders(team,channel,after_id) SELECT ?,?,coalesce(max(id),0) FROM requests"
        } else {
            "DELETE FROM responders WHERE team=? AND channel=?"
        },
        key,
    )?;
    if !d.enabled {
        tx.execute(
            "DELETE FROM problems WHERE repo=? AND code=?",
            params![d.repo, format!("slack-history-{}", d.channel)],
        )?;
    }
    sync_problems(tx)?;
    Ok(true)
}
fn field<'a>(obj: &'a Value, key: &str) -> &'a str {
    obj[key].as_str().unwrap_or_default()
}
/// Words exactly as they were written, without markup or mentions. Slack shows
/// a plain_text section without its line breaks.
fn words(text: &str) -> Value {
    json!({"type":"rich_text","elements":[
        {"type":"rich_text_section","elements":[{"type":"text","text":text}]}]})
}
/// The first block of a message, which finds it again by its marker.
fn marked(marker: &str, text: &str) -> Value {
    let mut block = words(text);
    block["block_id"] = json!(marker);
    block
}
fn timestamp(ts: &str) -> bool {
    ts.len() < 32
        && ts.split_once('.').is_some_and(|(a, b)| {
            !a.is_empty() && !b.is_empty() && a.bytes().chain(b.bytes()).all(|v| v.is_ascii_digit())
        })
}
// Only accepted text is retained. The transport ACK follows commit, so a
// reconnect can replay the envelope without creating another request.
fn ingest(db: &Store, team: &str, bot: &str, payload: &Value) -> Db<()> {
    if payload["type"] != "event_callback" || payload["team_id"] != team {
        return Ok(());
    }
    let event = &payload["event"];
    let (kind, channel, user, ts, text, id) = (
        field(event, "type"),
        field(event, "channel"),
        field(event, "user"),
        field(event, "ts"),
        field(event, "text"),
        field(payload, "event_id"),
    );
    if !matches!(kind, "message" | "app_mention")
        || (!event["subtype"].is_null() && event["subtype"] != "file_share")
        || !event["bot_id"].is_null()
        || user == bot
        || !valid_id(user, "UW")
        || !timestamp(ts)
        || text.trim().is_empty()
        || text.len() > 16000
        || id.is_empty()
        || id.len() > 100
    {
        return Ok(());
    }
    let thread = event["thread_ts"].as_str().unwrap_or(ts);
    if !timestamp(thread) {
        return Ok(());
    }
    let mut conn = db.0.lock().unwrap();
    let tx = conn.transaction()?;
    let Some((repo,requesters,approvers,prompt))=tx.query_row("SELECT repo,requesters,approvers,prompt FROM slack_links WHERE team=? AND channel=? AND enabled",params![team,channel],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?))).optional()? else{return Ok(())};
    let existing = tx
        .query_row(
            "SELECT id,author,state FROM requests WHERE team=? AND channel=? AND thread=?",
            params![team, channel, thread],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    let request = if let Some((request, author, state)) = existing {
        if thread == ts
            || !(author == user && allows(&requesters, user) || allows(&approvers, user))
        {
            return Ok(());
        }
        // People go on talking under a settled request. Only a mention of the
        // agent takes it up again, and only when its work never started.
        if matches!(state.as_str(), "Approved" | "Declined" | "Defined")
            && !(text.contains(&format!("<@{bot}>"))
                && crate::workflow::requests::reopen(&tx, request)?)
        {
            return Ok(());
        }
        request
    } else {
        if kind != "app_mention"
            || !text.contains(&format!("<@{bot}>"))
            || !allows(&requesters, user)
        {
            return Ok(());
        }
        let owner = crate::tasks::Identity::slack(team, user);
        let task = crate::tasks::add(&tx, &repo, None, Some(&owner), None)?;
        tx.execute("INSERT INTO requests(repo,source,team,channel,thread,author,prompt,state,task) VALUES(?,'slack',?,?,?,?,?,'Received',?)",params![repo,team,channel,thread,user,prompt,task])?;
        tx.last_insert_rowid()
    };
    if tx.execute("INSERT OR IGNORE INTO request_messages(request,team,event,ts,author,body) VALUES(?,?,?,?,?,?)",params![request,team,id,ts,user,text])?==0{return Ok(())}
    tx.execute(
        "INSERT OR REPLACE INTO request_activity(request) VALUES(?)",
        [request],
    )?;
    tx.execute(
        "UPDATE requests SET revision=revision+1,state='Received' WHERE id=?",
        [request],
    )?;
    crate::workflow::requests::solved(&tx, request)?;
    tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
    tx.commit()
}
fn sync_problems(tx: &rusqlite::Transaction<'_>) -> Db<()> {
    tx.execute("DELETE FROM problems WHERE code='slack-connection'", [])?;
    tx.execute("INSERT INTO problems(repo,code,detail) SELECT DISTINCT repo,'slack-connection','Slack requests are offline. Check both tokens, Socket Mode and the linked workspace.' FROM slack_links l WHERE enabled AND NOT EXISTS(SELECT 1 FROM slack_status s WHERE s.state='Connected' AND s.team=l.team)",[])?;
    Ok(())
}
fn status(db: &Store, state: &str, team: &str) -> Db<()> {
    let mut conn = db.0.lock().unwrap();
    let tx = conn.transaction()?;
    if tx.execute("INSERT INTO slack_status(id,state,team) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,team=excluded.team WHERE state<>excluded.state OR team<>excluded.team",params![state,team])?>0{
        tx.execute("INSERT INTO events(run) VALUES(NULL)",[])?;
    }else{return Ok(())}
    sync_problems(&tx)?;
    tx.commit()
}
async fn connect(db: &Store, app: &str, bot: &str) -> Result<(), ()> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|_| ())?;
    let base = endpoint("https://slack.com");
    let call = |method: &str, token: &str| {
        crate::review::read(
            client
                .post(format!("{base}/api/{method}"))
                .bearer_auth(token),
            ("slack", "Slack connection failed"),
        )
    };
    let auth = call("auth.test", bot).await.map_err(|_| ())?;
    let team = field(&auth, "team_id");
    let user = field(&auth, "user_id");
    if auth["ok"] != true
        || !valid_id(team, "T")
        || !valid_id(user, "UW")
        || auth["bot_id"].as_str().is_none()
    {
        return Err(());
    }
    let session = call("apps.connections.open", app).await.map_err(|_| ())?;
    let url = reqwest::Url::parse(field(&session, "url")).map_err(|_| ())?;
    let local = cfg!(debug_assertions)
        && base.starts_with("http://127.0.0.1:")
        && url.scheme() == "ws"
        && url.host_str() == Some("127.0.0.1");
    if session["ok"] != true
        || !(local
            || url.scheme() == "wss" && url.host_str().is_some_and(|h| h.ends_with(".slack.com")))
    {
        return Err(());
    }
    let (mut socket, _) =
        tokio::time::timeout(Duration::from_secs(15), connect_async(url.as_str()))
            .await
            .map_err(|_| ())?
            .map_err(|_| ())?;
    status(db, "Connected", team).map_err(|_| ())?;
    let (ready, wait) = tokio::sync::oneshot::channel();
    let replies = async {
        let ready = tokio::select! {
            r=wait=>r.is_ok(),
            _=async{while !crate::draining(){tokio::time::sleep(Duration::from_millis(500)).await;}}=>false
        };
        if ready {
            // A model can think for minutes. Progress does not wait for it.
            tokio::join!(
                replies::work(db, team, user, bot),
                progress::work(db, team, user, bot),
                questions::work(db, team, user, bot)
            );
        }
    };
    tokio::pin!(replies);
    let recovery = async {
        let mut ready = Some(ready);
        loop {
            if history::catch_up(db, &client, bot, team, user)
                .await
                .is_err()
            {
                eprintln!("Slack recovery could not be saved")
            }
            if let Some(tx) = ready.take() {
                let _ = tx.send(());
            }
            tokio::time::sleep(Duration::from_secs(600)).await;
        }
    };
    tokio::pin!(recovery);
    loop {
        let message = tokio::select!{ _=&mut replies=>return Err(()), _=&mut recovery=>return Err(()), m=tokio::time::timeout(Duration::from_secs(90),socket.next())=>m }
            .map_err(|_| ())?
            .ok_or(())?
            .map_err(|_| ())?;
        match message {
            Message::Text(body) => {
                let envelope: Value = serde_json::from_str(&body).map_err(|_| ())?;
                if envelope["type"] == "disconnect" {
                    return Ok(());
                }
                let Some(id) = envelope["envelope_id"].as_str() else {
                    continue;
                };
                if envelope["type"] == "interactive" {
                    let payload = &envelope["payload"];
                    replies::action(db, team, payload).map_err(|_| ())?;
                    // Slack waits only seconds for the window.
                    if let Some(view) = answers::window(db, team, payload).map_err(|_| ())? {
                        tokio::spawn(answers::show(client.clone(), bot.to_owned(), view));
                    }
                }
                if envelope["type"] == "events_api" {
                    ingest(db, team, user, &envelope["payload"]).map_err(|_| ())?
                }
                socket
                    .send(Message::Text(json!({"envelope_id":id}).to_string().into()))
                    .await
                    .map_err(|_| ())?;
            }
            Message::Close(_) => return Ok(()),
            Message::Ping(_) => socket.flush().await.map_err(|_| ())?,
            _ => {}
        }
    }
}
/// The app's token and the bot's. Slack is connected with both.
pub(crate) fn tokens() -> Option<(String, String)> {
    setting("MERGEYARD_SLACK_APP_TOKEN").zip(setting("MERGEYARD_SLACK_BOT_TOKEN"))
}
pub async fn work(db: Store) {
    while !crate::draining() {
        let Some((app, bot)) = tokens() else {
            let _ = status(&db, "Not connected", "");
            tokio::time::sleep(Duration::from_secs(3)).await;
            continue;
        };
        let changed = async {
            loop {
                tokio::time::sleep(Duration::from_secs(2)).await;
                if tokens().is_none_or(|(a, b)| a != app || b != bot) {
                    break;
                }
            }
        };
        tokio::select! {
            _=changed=>continue,
            result=connect(&db,&app,&bot)=>{
                if result.is_err() && !crate::draining(){
                    let _=status(&db,"Disconnected","");
                    tokio::time::sleep(Duration::from_secs(10)).await;
                }
            }
        }
    }
}
