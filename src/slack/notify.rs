// The text is the administrator's own, and what the steps they chose for it say.
use super::*;
use crate::{
    integrations::Integration,
    review::{GITHUB, Issue, STORAGE, read},
    store::Job,
    workflow::progress,
};
use reqwest::Client;

/// A single destination resolved from the administrator's name by the server.
#[derive(Clone, Debug, Deserialize, serde::Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Recipient {
    pub team: String,
    pub id: String,
    pub name: String,
}
impl Recipient {
    pub(crate) fn valid(&self) -> bool {
        valid_id(&self.team, "T")
            && valid_id(&self.id, "UWCG")
            && !self.name.trim().is_empty()
            && self.name.chars().count() <= 100
            && !self.name.chars().any(char::is_control)
    }
}

/// Check a destination in this workspace. Joining is allowed only for a public
/// channel at delivery, never during a trial or a history lookup.
async fn destination(
    client: &Client,
    token: &str,
    team: &str,
    id: &str,
    join: bool,
) -> Result<(String, Option<String>), Issue> {
    if valid_id(id, "UW") {
        return member(client, token, team, id).await;
    }
    let auth = read(
        client
            .post(format!("{}/api/auth.test", endpoint("https://slack.com")))
            .bearer_auth(token),
        ACCOUNT,
    )
    .await?;
    if auth["ok"] != true || auth["team_id"] != team || !valid_id(field(&auth, "user_id"), "UW") {
        return Err(ACCOUNT);
    }
    let data = history::get(client, token, "conversations.info", &[("channel", id)])
        .await
        .map_err(|_| CHANNEL)?;
    let channel = &data["channel"];
    if channel["id"] != id || channel["is_archived"] == true {
        return Err(CHANNEL);
    }
    if channel["is_member"] != true {
        if channel["is_private"] == true || !join {
            return Err(CHANNEL);
        }
        let joined = read(
            client
                .post(format!(
                    "{}/api/conversations.join",
                    endpoint("https://slack.com")
                ))
                .bearer_auth(token)
                .json(&json!({"channel":id})),
            CHANNEL,
        )
        .await?;
        if joined["ok"] != true || joined["channel"]["id"] != id {
            return Err(CHANNEL);
        }
    }
    Ok((
        field(&auth, "user_id").to_owned(),
        channel["name"].as_str().map(|name| format!("#{name}")),
    ))
}
const CHANNEL: Issue = (
    "recipient",
    "Slack could not access this channel. Check the workspace and channel; for a private channel, invite the bot first.",
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Contact {
    login: String,
    team: String,
    member: String,
    #[serde(default)]
    remove: bool,
}
const ACCOUNT: Issue = (
    "recipient",
    "Check the Slack workspace, bot permissions and active member in Slack settings.",
);
const LINK: Issue = (
    "recipient",
    "Link this PR author's GitHub account to a Slack member under Developers.",
);
/// The bot's own ID, and the name of an active member of its workspace.
pub(super) async fn member(
    client: &Client,
    token: &str,
    team: &str,
    member: &str,
) -> Result<(String, Option<String>), Issue> {
    let auth = read(
        client
            .post(format!("{}/api/auth.test", endpoint("https://slack.com")))
            .bearer_auth(token),
        ACCOUNT,
    )
    .await?;
    if auth["ok"] != true || auth["team_id"] != team {
        return Err(ACCOUNT);
    }
    let data = history::get(client, token, "users.info", &[("user", member)])
        .await
        .map_err(|_| ACCOUNT)?;
    let user = &data["user"];
    if user["id"] != member
        || user["team_id"] != team
        || user["deleted"] != false
        || user["is_bot"] != false
    {
        return Err(ACCOUNT);
    }
    let bot = field(&auth, "user_id");
    if !valid_id(bot, "UW") {
        return Err(ACCOUNT);
    }
    Ok((bot.to_owned(), directory::person_name(user)))
}
/// A user of GitHub, not of one repository.
pub(super) async fn github_user(client: &Client, login: &str) -> Result<Value, Issue> {
    let mut request = client.get(format!(
        "{}/users/{login}",
        endpoint("https://api.github.com")
    ));
    if let Some(token) = crate::github::general().await {
        request = request.bearer_auth(token)
    }
    read(request, GITHUB).await
}
impl Contact {
    pub(super) fn new(login: &str, team: &str, member: &str, remove: bool) -> Self {
        Self {
            login: login.to_owned(),
            team: team.to_owned(),
            member: member.to_owned(),
            remove,
        }
    }
    pub(super) fn valid(&self) -> bool {
        valid_id(&self.team, "T") && valid_id(&self.member, "UW") && valid_login(&self.login)
    }
    /// The GitHub account behind the login, once Slack knows the member too.
    pub(super) async fn account(&self) -> Result<i64, StatusCode> {
        let client = Client::builder()
            .user_agent("MergeYard")
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(12))
            .build()
            .map_err(|_| StatusCode::BAD_GATEWAY)?;
        let token = setting("MERGEYARD_SLACK_BOT_TOKEN").ok_or(StatusCode::CONFLICT)?;
        let user = github_user(&client, &self.login)
            .await
            .map_err(|_| StatusCode::BAD_GATEWAY)?;
        let id = user["id"]
            .as_i64()
            .filter(|n| *n > 0)
            .ok_or(StatusCode::CONFLICT)?;
        if !field(&user, "login").eq_ignore_ascii_case(&self.login)
            || user["type"] != "User"
            || member(&client, &token, &self.team, &self.member)
                .await
                .is_err()
        {
            return Err(StatusCode::CONFLICT);
        }
        Ok(id)
    }
    /// An `account` links the person. Without one the link is removed.
    pub(super) fn save(&self, tx: &rusqlite::Transaction<'_>, account: Option<i64>) -> Db<bool> {
        match account {
            Some(id) => people::link(tx, id, &self.login, &self.team, &self.member),
            None => people::unlink(tx, &self.login, &self.team, &self.member),
        }
    }
}
pub(super) fn valid_login(login: &str) -> bool {
    (1..=39).contains(&login.len())
        && login
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
}
pub async fn link(State(app): State<App>, Json(data): Json<Contact>) -> StatusCode {
    if !data.valid() {
        return StatusCode::BAD_REQUEST;
    }
    let account = if data.remove {
        None
    } else {
        match data.account().await {
            Ok(id) => Some(id),
            Err(status) => return status,
        }
    };
    let save = || -> Db<bool> {
        let mut db = app.db.0.lock().unwrap();
        let tx = db.transaction()?;
        let saved = data.save(&tx, account)?;
        if saved {
            tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
        }
        tx.commit()?;
        Ok(saved)
    };
    match save() {
        Ok(true) => StatusCode::NO_CONTENT,
        Ok(false) => StatusCode::CONFLICT,
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

pub async fn deliver(
    client: &Client,
    db: &Store,
    job: &Job,
    pr: &Value,
    text: &str,
    recipient: Option<&Recipient>,
) -> Result<(String, bool), Issue> {
    let message = match job.request() {
        Some(_) if pr["request"]["kind"] == "schedule" => format!(
            "{} · Schedule {}\n{}",
            job.repo,
            field(&pr["request"], "time"),
            text.trim()
        ),
        Some(_) if pr["request"]["kind"] == "branch" => format!(
            "{} · New commits on {}\n{}",
            job.repo,
            field(&pr["request"], "branch"),
            text.trim()
        ),
        Some(_) if pr["request"]["kind"] == "issue" => format!(
            "{} · Issue #{}\n{}",
            job.repo,
            pr["request"]["number"],
            text.trim()
        ),
        Some(_) if pr["request"]["kind"] == "jira" => format!(
            "{} · {}\n{}",
            job.repo,
            field(&pr["request"], "key"),
            text.trim()
        ),
        Some(_) if recipient.is_some() => format!(
            "{} · Slack request #{}\n{}",
            job.repo,
            -job.number,
            text.trim()
        ),
        Some(_) => text.trim().to_owned(),
        None => format!("{} · PR #{}\n{}", job.repo, job.number, text.trim()),
    };
    let allowed=db.0.lock().unwrap().query_row("SELECT EXISTS(SELECT 1 FROM automatic JOIN runs ON run=id JOIN policies USING(repo) WHERE run=? AND enabled AND automatic.version=policies.version)",[job.id],|r|r.get::<_,bool>(0)).map_err(|_|STORAGE)?;
    if !allowed {
        return Ok((
            format!(
                "Preview only. No Slack message sent{}.\n{message}",
                recipient.map_or(String::new(), |r| format!(" to {}", r.name))
            ),
            true,
        ));
    }
    let trial = db
        .read(|conn| {
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM first_trials WHERE run=? AND accepted IS NULL)",
                [job.id],
                |r| r.get::<_, bool>(0),
            )
        })
        .map_err(|_| STORAGE)?;
    // Sending needs only this token. The other one brings events.
    if !trial && setting("MERGEYARD_SLACK_BOT_TOKEN").is_none() {
        return Err(crate::integrations::wait(db, job, Integration::Slack));
    }
    if let Some(request) = job.request()
        && recipient.is_none()
    {
        return in_thread(db, job, request, message, trial).map_err(|_| STORAGE);
    }
    let (contact, team, member, proof) = if let Some(recipient) = recipient {
        if !recipient.valid() {
            return Err(ACCOUNT);
        }
        if trial {
            return Ok((
                format!(
                    "Slack message to {}. No message sent.\n{message}",
                    recipient.name
                ),
                true,
            ));
        }
        (None, recipient.team.clone(), recipient.id.clone(), None)
    } else {
        let account = pr["user"]["id"].as_i64().ok_or(LINK)?;
        let contact =
            people::linked(&db.0.lock().unwrap(), account, job.id).map_err(|_| STORAGE)?;
        let Some(people::Linked {
            id: contact,
            team,
            member,
            proof,
        }) = contact
        else {
            return people::missing(db, job, &pr["user"], account);
        };
        // Keep approval bound to the exact mapping the operator saw. Contact ids
        // are never reused, including when a GitHub login is linked again.
        {
            let conn = db.0.lock().unwrap();
            let held = conn
                .execute(
                    "INSERT OR REPLACE INTO trial_recipients(run,contact)
             SELECT run,?2 FROM first_trials WHERE run=?1 AND accepted IS NULL
               AND EXISTS(SELECT 1 FROM contacts WHERE id=?2)",
                    params![job.id, contact],
                )
                .map_err(|_| STORAGE)?;
            if held == 1 {
                let author = pr["user"]["login"].as_str().ok_or(LINK)?;
                return Ok((
                    format!(
                        "Slack DM to {author} ({team} / {member}). No message sent.\n{message}"
                    ),
                    true,
                ));
            }
            if conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM first_trials f LEFT JOIN trial_recipients t USING(run)
             WHERE f.run=?1 AND (f.accepted IS NULL OR t.contact IS NOT ?2))",
                params![job.id, contact],
                |r| r.get::<_, bool>(0),
            )
            .map_err(|_| STORAGE)?
        {
            return Err(LINK);
        }
        }
        (Some(contact), team, member, proof)
    };
    let token = setting("MERGEYARD_SLACK_BOT_TOKEN").ok_or(ACCOUNT)?;
    let (bot, name) = destination(client, &token, &team, &member, true).await?;
    let channel = if valid_id(&member, "CG") {
        member.clone()
    } else {
        let opened = read(
            client
                .post(format!(
                    "{}/api/conversations.open",
                    endpoint("https://slack.com")
                ))
                .bearer_auth(&token)
                .json(&json!({"users":member})),
            ACCOUNT,
        )
        .await?;
        let channel = field(&opened["channel"], "id");
        if opened["ok"] != true || !valid_id(channel, "D") {
            return Err(ACCOUNT);
        }
        channel.to_owned()
    };
    if job.request().is_none() {
        let now = crate::github::Pull::new(client, &job.repo, job.number)
            .read("")
            .await?;
        // After a merge the pull request is closed, and its merge commit counts.
        let branch = db.merged_branch(job.id).map_err(|_| STORAGE)?;
        let current = crate::checks::target(&now, branch.as_deref());
        if (branch.is_none() && (now["state"] != "open" || now["draft"] != false))
            || current.is_none()
            || current != crate::checks::target(pr, branch.as_deref())
            || now["user"]["id"] != pr["user"]["id"]
            || !field(&now["head"]["repo"], "full_name").eq_ignore_ascii_case(&job.repo)
        {
            return Err(("stale", "The PR changed before Slack delivery."));
        }
    }
    let prior =
        db.0.lock()
            .unwrap()
            .query_row(
                "SELECT marker,team,member,channel,bot FROM notices WHERE run=?",
                [job.id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                    ))
                },
            )
            .optional()
            .map_err(|_| STORAGE)?;
    let marker = match prior {
        Some((m, t, u, c, b)) if t == team && u == member && c == channel && b == bot => m,
        Some(_) => return Err(ACCOUNT),
        None => uuid::Uuid::new_v4().to_string(),
    };
    let payload = json!({"channel":channel,"text":message.lines().next().unwrap_or("MergeYard"),"unfurl_links":false,"unfurl_media":false,"blocks":[marked(&marker, &message)]});
    if setting("MERGEYARD_SLACK_BOT_TOKEN").as_ref() != Some(&token) {
        return Err(ACCOUNT);
    }
    {
        let mut conn = db.0.lock().unwrap();
        let tx = conn.transaction().map_err(|_| STORAGE)?;
        if tx.execute("UPDATE runs SET state='Sending',result='Sending Slack notification' WHERE id=?1 AND state='Reviewing' AND EXISTS(SELECT 1 FROM automatic a JOIN policies p ON p.repo=runs.repo WHERE a.run=?1 AND p.enabled AND p.version=a.version) AND (?2 IS NULL OR EXISTS(SELECT 1 FROM contacts WHERE id=?2))",params![job.id,contact]).map_err(|_|STORAGE)?!=1{return Err(LINK)}
        tx.execute(
            "INSERT INTO notices(run,team,member,marker,channel,bot) VALUES(?,?,?,?,?,?) ON CONFLICT(run) DO UPDATE SET missing=0",
            params![job.id, team, member, marker,channel,bot],
        )
        .map_err(|_| STORAGE)?;
        tx.commit().map_err(|_| STORAGE)?;
    }
    let response = read(
        client
            .post(format!(
                "{}/api/chat.postMessage",
                endpoint("https://slack.com")
            ))
            .bearer_auth(token)
            .json(&payload),
        ACCOUNT,
    )
    .await;
    if let Ok(v) = &response
        && v["ok"] == false
    {
        let reason = field(v, "error");
        if matches!(
            reason,
            "missing_scope"
                | "not_authed"
                | "channel_not_found"
                | "invalid_auth"
                | "account_inactive"
                | "not_in_channel"
                | "restricted_action"
                | "invalid_blocks"
                | "ratelimited"
                | "token_revoked"
        ) {
            let detail =
                format!("Slack rejected this message ({reason}). Check the bot and retry.");
            let mut conn = db.0.lock().unwrap();
            let tx = conn.transaction().map_err(|_| STORAGE)?;
            tx.execute(
                "UPDATE runs SET state='Blocked',result=? WHERE id=? AND state='Sending'",
                params![detail, job.id],
            )
            .map_err(|_| STORAGE)?;
            tx.execute("INSERT INTO problems(repo,code,detail,run) VALUES(?,'recipient-rejected-'||?2,?3,?2)",params![job.repo,job.id,detail]).map_err(|_|STORAGE)?;
            tx.commit().map_err(|_| STORAGE)?;
            return Ok((detail, false));
        }
    }
    let result = response
        .ok()
        .filter(|v| v["ok"] == true && v["channel"] == channel && timestamp(field(v, "ts")));
    let mut report = format!("Sent to {} in Slack.", name.as_deref().unwrap_or(&member));
    if let Some(proof) = proof {
        let author = field(&pr["user"], "login");
        report += &format!(
            " The agent found this account for {author}. {}",
            people::because(&proof)
        );
    }
    report += &format!("\n\n{message}");
    finish(db, job, result.as_ref(), &report).map_err(|_| STORAGE)?;
    Ok(("Slack delivery recorded".into(), true))
}
/// The people of a Slack request read its thread, so the message goes there.
/// Another worker sends it.
fn in_thread(
    db: &Store,
    job: &Job,
    request: i64,
    message: String,
    trial: bool,
) -> Db<(String, bool)> {
    if trial {
        return Ok((
            format!("Message to the Slack thread of the request. No message sent.\n{message}"),
            true,
        ));
    }
    let mut conn = db.0.lock().unwrap();
    let tx = conn.transaction()?;
    progress::add(
        &tx,
        Integration::Slack,
        request,
        Some(job.id),
        "notify",
        &message,
    )?;
    tx.commit()?;
    Ok((
        format!("Queued for the Slack thread of the request.\n{message}"),
        true,
    ))
}
fn finish(db: &Store, job: &Job, result: Option<&Value>, report: &str) -> Db<()> {
    let id = job.id;
    let mut conn = db.0.lock().unwrap();
    let tx = conn.transaction()?;
    if let Some(v) = result {
        tx.execute(
            "UPDATE notices SET channel=?,ts=? WHERE run=?",
            params![field(v, "channel"), field(v, "ts"), id],
        )?;
        if tx.execute("UPDATE runs SET state='Done',result=?,updated=unixepoch() WHERE id=? AND state='Sending'",params![report,id])? == 1 {
            sent(&tx, job)?;
        }
    } else {
        uncertain(&tx, Some(id))?;
    }
    tx.commit()
}
/// The message is out. The step behind it, if there is one, comes next.
fn sent(tx: &rusqlite::Transaction<'_>, job: &Job) -> Db<()> {
    crate::workflow::advance(tx, job, true)?;
    tx.execute("UPDATE bindings SET answer=1 WHERE run=?", [job.id])?;
    Ok(())
}
pub fn uncertain(tx: &rusqlite::Connection, id: Option<i64>) -> Db<()> {
    tx.execute("UPDATE runs SET state='Uncertain',result='Look up this message in the bot’s Slack history. MergeYard will not resend automatically.' WHERE state='Sending' AND (?1 IS NULL OR id=?1) AND id IN(SELECT run FROM notices WHERE ts IS NULL)",[id])?;
    tx.execute("INSERT OR IGNORE INTO problems(repo,code,detail,run) SELECT repo,'notice-'||id,result,id FROM runs WHERE state='Uncertain' AND id IN (SELECT run FROM notices WHERE missing=0)",[])?;
    Ok(())
}

async fn find(
    client: &Client,
    token: &str,
    channel: &str,
    bot: &str,
    marker: &str,
) -> Result<Option<String>, ()> {
    let mut cursor = String::new();
    for _ in 0..100 {
        let page = history::get(
            client,
            token,
            "conversations.history",
            &[("channel", channel), ("cursor", &cursor), ("limit", "100")],
        )
        .await?;
        for msg in page["messages"].as_array().ok_or(())? {
            if msg["user"] == bot && msg["blocks"][0]["block_id"] == marker {
                let ts = field(msg, "ts");
                if !timestamp(ts) {
                    return Err(());
                }
                return Ok(Some(ts.to_owned()));
            }
        }
        cursor = field(&page["response_metadata"], "next_cursor").to_owned();
        if cursor.is_empty() {
            if page["has_more"] == true {
                return Err(());
            }
            return Ok(None);
        }
    }
    Err(())
}
pub async fn lookup(db: &Store, id: i64, resend: bool) -> StatusCode {
    let Ok((team,member,channel,bot,marker,missing))=db.0.lock().unwrap().query_row("SELECT team,member,channel,bot,marker,missing FROM notices JOIN runs ON run=id WHERE run=? AND state='Uncertain'",[id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?,r.get::<_,String>(4)?,r.get::<_,bool>(5)?))) else{return StatusCode::CONFLICT};
    if resend && !missing {
        return StatusCode::CONFLICT;
    }
    let Some(token) = setting("MERGEYARD_SLACK_BOT_TOKEN") else {
        return StatusCode::BAD_GATEWAY;
    };
    let Ok(client) = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(12))
        .build()
    else {
        return StatusCode::BAD_GATEWAY;
    };
    if !destination(&client, &token, &team, &member, false)
        .await
        .is_ok_and(|(now, _)| now == bot)
    {
        return StatusCode::BAD_GATEWAY;
    }
    let Ok(Ok(found)) = tokio::time::timeout(
        Duration::from_secs(30),
        find(&client, &token, &channel, &bot, &marker),
    )
    .await
    else {
        return StatusCode::BAD_GATEWAY;
    };
    let record = || -> Db<bool> {
        let mut conn = db.0.lock().unwrap();
        let tx = conn.transaction()?;
        if !tx.query_row("SELECT EXISTS(SELECT 1 FROM runs JOIN notices ON run=id WHERE id=? AND state='Uncertain' AND marker=? AND missing=?)",params![id,marker,missing],|r|r.get::<_,bool>(0))?{return Ok(false)}
        let decision = if let Some(ts) = found {
            tx.execute("UPDATE notices SET ts=? WHERE run=?", params![ts, id])?;
            tx.execute("UPDATE runs SET state='Done',result='Found the original Slack notification.' WHERE id=?",[id])?;
            let job = tx.query_row("SELECT number,repo FROM runs WHERE id=?", [id], |r| {
                Ok(Job {
                    id,
                    number: r.get(0)?,
                    repo: r.get(1)?,
                })
            })?;
            sent(&tx, &job)?;
            "notice-found"
        } else if resend {
            if tx.execute("UPDATE runs SET state='Queued',result=NULL WHERE id=? AND EXISTS(SELECT 1 FROM automatic a JOIN policies p ON p.repo=runs.repo WHERE a.run=runs.id AND p.enabled AND p.version=a.version)",[id])?!=1{return Ok(false)}
            "notice-resend"
        } else {
            tx.execute("UPDATE notices SET missing=1 WHERE run=?", [id])?;
            tx.execute("UPDATE problems SET code='notice-missing-'||run,detail='Message not found in available Slack history. A delayed or deleted message may be missed.' WHERE run=?",[id])?;
            tx.execute("INSERT INTO events(run) VALUES(?)", [id])?;
            "notice-lookup"
        };
        if decision != "notice-lookup" {
            tx.execute("DELETE FROM problems WHERE run=?", [id])?;
        }
        tx.execute(
            "INSERT INTO decisions(run,decision) VALUES(?,?)",
            params![id, decision],
        )?;
        tx.commit()?;
        Ok(true)
    };
    match record() {
        Ok(true) => StatusCode::NO_CONTENT,
        Ok(false) => StatusCode::CONFLICT,
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
}
