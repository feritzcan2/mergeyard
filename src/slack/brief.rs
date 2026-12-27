//! What Assistant may know about the Slack requests of one project. People
//! and channels appear by name. Tokens and accounts never do.
use super::*;
use rusqlite::{Connection, Transaction};

/// The saved name, or the ID while Slack has not told one.
pub(super) fn label(db: &Connection, id: &str) -> Db<String> {
    let name = db
        .query_row("SELECT name FROM slack_names WHERE id=?", [id], |r| {
            r.get::<_, String>(0)
        })
        .optional()?;
    Ok(match name {
        Some(name) if valid_id(id, "CG") => format!("#{name}"),
        Some(name) => name,
        None => id.to_owned(),
    })
}
pub(super) fn ids(list: &str) -> Vec<String> {
    list.split(',')
        .map(|id| id.trim().to_owned())
        .filter(|id| !id.is_empty())
        .collect()
}
fn labels(db: &Connection, list: &str) -> Db<Vec<String>> {
    ids(list).iter().map(|id| label(db, id)).collect()
}
/// The model of the server API, once it can be used.
pub(super) fn server_model() -> Option<String> {
    setting("MERGEYARD_ANTHROPIC_KEY")?;
    setting("MERGEYARD_MODEL").filter(|m| !m.is_empty())
}
/// Who replies in a channel, as the review and Assistant name it.
pub(super) fn source(lent: Option<&Binding>, device: Option<&str>) -> String {
    match lent {
        Some(account) if device.is_none_or(|d| d == account.owner()) => {
            format!("Subscription · {}", account.describe())
        }
        Some(account) => format!(
            "Another administrator’s subscription · {}",
            account.describe()
        ),
        None => server_model().map_or("No model connected".to_owned(), |model| {
            format!("Server API · {model}")
        }),
    }
}

/// The channels of a project. The details add what only an edit needs.
pub(crate) fn channels(tx: &Transaction<'_>, repo: &str, detailed: bool) -> Db<Value> {
    let state = tx
        .query_row("SELECT state FROM slack_status WHERE id=1", [], |r| {
            r.get::<_, String>(0)
        })
        .optional()?;
    let rows = tx
        .prepare(
            "SELECT team,channel,requesters,approvers,prompt,enabled,
              EXISTS(SELECT 1 FROM responders s WHERE s.team=l.team AND s.channel=l.channel),
              EXISTS(SELECT 1 FROM slack_code c WHERE c.team=l.team AND c.channel=l.channel),
              (SELECT json_group_object(state,n) FROM (SELECT state,count(*) n FROM requests r
                WHERE r.team=l.team AND r.channel=l.channel AND r.repo=l.repo GROUP BY state))
             FROM slack_links l WHERE repo=? ORDER BY channel LIMIT 20",
        )?
        .query_map([repo], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                json!({
                    "canAsk":r.get::<_, String>(2)?,
                    "canApprove":r.get::<_, String>(3)?,
                    "instructions":r.get::<_, String>(4)?,
                    "acceptsRequests":r.get::<_, bool>(5)?,
                    "agentReplies":r.get::<_, bool>(6)?,
                    "readsCode":r.get::<_, bool>(7)?,
                    "requests":serde_json::from_str::<Value>(&r.get::<_, String>(8)?).unwrap_or_default(),
                }),
            ))
        })?
        .collect::<Db<Vec<_>>>()?;
    let mut linked = Vec::new();
    for (team, id, mut channel) in rows {
        channel["channel"] = json!(label(tx, &id)?);
        for key in ["canAsk", "canApprove"] {
            channel[key] = json!(labels(tx, field(&channel, key))?);
        }
        if channel["agentReplies"] == true {
            let lent = Binding::lent(tx, &team, &id)?;
            channel["model"] = json!(source(lent.as_ref(), None));
        }
        if !detailed {
            channel.as_object_mut().unwrap().remove("instructions");
        }
        linked.push(channel);
    }
    let mut data =
        json!({"connection":state.unwrap_or_else(|| "Not connected".into()),"channels":linked});
    if detailed {
        let people = tx
            .prepare("SELECT login,member FROM contacts WHERE repo=? ORDER BY login LIMIT 100")?
            .query_map([repo], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<Db<Vec<_>>>()?;
        data["recipients"] = json!(
            people
                .iter()
                .map(|(login, member)| Ok(json!({"github":login,"slack":label(tx, member)?})))
                .collect::<Db<Vec<_>>>()?
        );
        let taken = tx
            .prepare("SELECT channel FROM slack_links")?
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<Db<Vec<_>>>()?;
        data["canBeLinked"] = json!(directory::unlinked(&taken));
    }
    Ok(data)
}

/// Requests of a project, newest first. One more than a page shows.
pub(crate) const REQUESTS: &str =
    "SELECT json_object('id',r.id,'state',r.state,'channel',coalesce('#'||n.name,r.channel),
        'title',substr((SELECT body FROM request_messages WHERE request=r.id ORDER BY id LIMIT 1),1,300),
        'work',(SELECT state FROM request_work WHERE request=r.id),
        'draftPullRequest',(SELECT max(remote) FROM proposals p WHERE p.repo=r.repo AND p.number=-r.id),
        'problem',(SELECT detail FROM problems p WHERE p.repo=r.repo AND p.code='slack-request-'||r.id))
       FROM requests r LEFT JOIN slack_names n ON n.id=r.channel WHERE r.repo=?1 ORDER BY r.id DESC LIMIT 21 OFFSET ?2";

/// One thread as the channel agent saw it, with every reply of the agent.
pub(crate) fn request(tx: &Transaction<'_>, repo: &str, id: i64) -> Db<Option<Value>> {
    let found = tx
        .query_row(
            "SELECT state,channel,prompt,(SELECT detail FROM problems WHERE repo=r.repo AND code='slack-request-'||r.id)
             FROM requests r WHERE repo=? AND id=?",
            params![repo, id],
            |r| {
                Ok(json!({
                    "id":id,
                    "state":r.get::<_, String>(0)?,
                    "channel":r.get::<_, String>(1)?,
                    "instructions":r.get::<_, String>(2)?,
                    "problem":r.get::<_, Option<String>>(3)?,
                }))
            },
        )
        .optional()?;
    let Some(mut data) = found else {
        return Ok(None);
    };
    // The runs that followed the approval, newest first.
    let runs = tx
        .prepare("SELECT r.id,r.state,i.label FROM runs r LEFT JOIN step_info i ON i.run_id=r.id WHERE r.repo=? AND r.number=? ORDER BY r.id DESC LIMIT 20")?
        .query_map(params![repo, -id], |r| {
            Ok(json!({"id":r.get::<_, i64>(0)?,"state":r.get::<_, String>(1)?,"step":r.get::<_, Option<String>>(2)?}))
        })?
        .collect::<Db<Vec<_>>>()?;
    data["runs"] = json!(runs);
    data["channel"] = json!(label(tx, field(&data, "channel"))?);
    let mut messages = Vec::new();
    for row in tx
        .prepare(
            "SELECT author,body FROM request_messages WHERE request=? ORDER BY id DESC LIMIT 20",
        )?
        .query_map([id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?
    {
        let (author, text) = row?;
        messages.insert(0, json!({"from":label(tx, &author)?,"text":text}));
    }
    data["messages"] = json!(messages);
    let mut replies = Vec::new();
    for row in tx
        .prepare("SELECT kind,body,delivery,actor,decision FROM replies WHERE request=? ORDER BY revision DESC LIMIT 5")?
        .query_map([id], |r| {
            Ok((
                json!({"kind":r.get::<_, String>(0)?,"text":r.get::<_, String>(1)?,
                       "delivery":r.get::<_, String>(2)?,"decision":r.get::<_, Option<String>>(4)?}),
                r.get::<_, Option<String>>(3)?,
            ))
        })?
    {
        let (mut reply, actor) = row?;
        if let Some(actor) = actor {
            reply["decidedBy"] = json!(label(tx, &actor)?);
        }
        replies.insert(0, reply);
    }
    data["replies"] = json!(replies);
    Ok(Some(data))
}
