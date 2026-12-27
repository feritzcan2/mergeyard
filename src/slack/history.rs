use super::*;
use std::collections::BTreeSet;

pub(super) async fn get(
    client: &reqwest::Client,
    token: &str,
    method: &str,
    params: &[(&str, &str)],
) -> Result<Value, ()> {
    let request = client
        .get(format!("{}/api/{method}", endpoint("https://slack.com")))
        .query(params)
        .bearer_auth(token);
    let response = crate::review::read(request, ("slack", "Slack history unavailable"))
        .await
        .map_err(|_| ())?;
    if response["ok"] == true {
        Ok(response)
    } else {
        Err(())
    }
}
/// Returns the names of the channel and its people. The error tells an
/// administrator what to correct.
pub async fn verify(
    client: &reqwest::Client,
    token: &str,
    channel: &str,
    users: &str,
) -> Result<Vec<(String, String)>, String> {
    let data = get(client, token, "conversations.info", &[("channel", channel)])
        .await
        .map_err(|_| format!("Slack does not show channel {channel} to the bot. Invite the bot to it or check its permissions."))?;
    if data["channel"]["id"] != channel || data["channel"]["is_archived"] == true {
        return Err(format!("Channel {channel} is archived or unavailable."));
    }
    if data["channel"]["is_member"] != true {
        return Err("The bot is not in this channel. Invite it in Slack, then save again.".into());
    }
    let mut names = Vec::new();
    if let Some(name) = crate::connections::check::name(&data["channel"]["name"]) {
        names.push((channel.to_owned(), name));
    }
    for id in users.split(',').map(str::trim).collect::<BTreeSet<_>>() {
        let person = get(client, token, "users.info", &[("user", id)])
            .await
            .unwrap_or_default();
        let user = &person["user"];
        if user["id"] != id || user["deleted"] == true || user["is_bot"] == true {
            return Err(format!(
                "Slack could not confirm {id} as an active person. Remove them or check the bot’s permissions."
            ));
        }
        if let Some(name) = directory::person_name(user) {
            names.push((id.to_owned(), name));
        }
    }
    Ok(names)
}
struct Channel<'a> {
    db: &'a Store,
    client: &'a reqwest::Client,
    token: &'a str,
    team: &'a str,
    bot: &'a str,
    channel: String,
    oldest: String,
    until: String,
}
impl Channel<'_> {
    async fn collect(&self, thread: Option<&str>) -> Result<(), ()> {
        let mut cursor = String::new();
        let method = if thread.is_some() {
            "conversations.replies"
        } else {
            "conversations.history"
        };
        let mut seen = BTreeSet::new();
        loop {
            let mut query = vec![
                ("channel", self.channel.as_str()),
                ("oldest", &self.oldest),
                ("latest", &self.until),
                ("limit", "100"),
            ];
            if let Some(ts) = thread {
                query.push(("ts", ts))
            }
            if !cursor.is_empty() {
                query.push(("cursor", &cursor))
            }
            let data = get(self.client, self.token, method, &query).await?;
            for message in data["messages"].as_array().ok_or(())? {
                let ts = field(message, "ts");
                if thread == Some(ts) {
                    continue;
                }
                let mut event = message.clone();
                if !event.is_object() {
                    return Err(());
                }
                event["channel"] = json!(self.channel);
                if let Some(root) = thread {
                    if event["thread_ts"] != root {
                        continue;
                    }
                } else if field(message, "text").contains(&format!("<@{}>", self.bot)) {
                    event["type"] = json!("app_mention");
                }
                ingest(self.db,self.team,self.bot,&json!({"type":"event_callback","team_id":self.team,"event_id":format!("history-{}-{ts}",self.channel),"event":event})).map_err(|_|())?;
            }
            cursor = field(&data["response_metadata"], "next_cursor").to_owned();
            if !seen.insert(cursor.clone()) {
                return Err(());
            }
            if cursor.is_empty() {
                return if data["has_more"] == true {
                    Err(())
                } else {
                    Ok(())
                };
            }
        }
    }
    async fn backfill(&self) -> Result<(), ()> {
        self.collect(None).await?;
        let threads = {
            let db = self.db.0.lock().unwrap();
            db.prepare("SELECT thread FROM requests LEFT JOIN request_activity ON request=id WHERE coalesce(touched,unixepoch())>=unixepoch()-1209600 AND team=? AND channel=? AND state NOT IN ('Approved','Declined')").map_err(|_|())?.query_map(params![self.team,self.channel],|r|r.get::<_,String>(0)).map_err(|_|())?.collect::<Db<Vec<_>>>().map_err(|_|())?
        };
        for ts in threads {
            self.collect(Some(&ts)).await?
        }
        Ok(())
    }
}
pub async fn catch_up(
    db: &Store,
    client: &reqwest::Client,
    token: &str,
    team: &str,
    bot: &str,
) -> Db<()> {
    let links = {
        let conn = db.0.lock().unwrap();
        conn.prepare("SELECT repo,channel,oldest,unixepoch(),requesters||','||approvers FROM slack_links WHERE team=? AND enabled")?
            .query_map([team],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,i64>(2)?,r.get::<_,i64>(3)?,r.get::<_,String>(4)?)))?.collect::<Db<Vec<_>>>()?
    };
    for (repo, channel, oldest, now, users) in links {
        let c = Channel {
            db,
            client,
            token,
            team,
            bot,
            channel,
            oldest: format!("{oldest}.000000"),
            until: format!("{now}.000000"),
        };
        let names = verify(client, token, &c.channel, &users).await;
        let verified = names.is_ok();
        let success = verified && c.backfill().await.is_ok();
        let mut conn = db.0.lock().unwrap();
        let tx = conn.transaction()?;
        let code = format!("slack-history-{}", c.channel);
        if tx.execute("UPDATE slack_links SET oldest=? WHERE team=? AND channel=? AND oldest=? AND enabled AND requesters||','||approvers=?",params![if success{now.max(oldest)}else{oldest},team,c.channel,oldest,users])?==0{continue}
        directory::remember(&tx, &names.unwrap_or_default())?;
        let changed = if success {
            tx.execute(
                "DELETE FROM problems WHERE repo=? AND code=?",
                params![repo, code],
            )?
        } else {
            let msg = if verified {
                "Slack could not recover all messages. Check channel history permissions and rate limits."
            } else {
                "Check Slack channel membership and requester and approver IDs."
            };
            tx.execute("INSERT INTO problems(repo,code,detail) VALUES(?,?,?) ON CONFLICT(repo,code) DO UPDATE SET hits=hits+1,detail=excluded.detail",params![repo,code,msg])?
        };
        if changed > 0 {
            tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
        }
        tx.commit()?;
    }
    Ok(())
}
