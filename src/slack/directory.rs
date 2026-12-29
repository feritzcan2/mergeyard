//! What the Slack page shows by name: the app, its channels and its people.
use super::*;
use crate::{
    changes::Result,
    connections::check::{Fail, Probe, name, reply, scopes},
};
use axum::extract::Query;
use reqwest::Client;
use std::{
    sync::{LazyLock, Mutex},
    time::Instant,
};

/// Every bot permission that requests and notifications use, and nothing else.
const SCOPES: [&str; 10] = [
    "app_mentions:read",
    "channels:history",
    "channels:join",
    "channels:read",
    "chat:write",
    "groups:history",
    "groups:read",
    "im:history",
    "im:write",
    "users:read",
];
// Slack answers about 20 list pages a minute.
const PAGES: usize = 10;
const KEPT: Duration = Duration::from_secs(120);
static KNOWN: LazyLock<Mutex<Option<(String, Instant, Value)>>> = LazyLock::new(Default::default);

pub(crate) fn forget() {
    *KNOWN.lock().unwrap() = None;
}

/// Slack's page for a new app, with everything MergeYard needs filled in.
fn create_url() -> String {
    let manifest = json!({
        "display_information": {
            "name": "MergeYard",
            "description": "Turns requests from a channel into approved definitions of work.",
        },
        "features": {"bot_user": {"display_name": "MergeYard", "always_online": true}},
        "oauth_config": {"scopes": {"bot": SCOPES}},
        "settings": {
            "event_subscriptions": {
                "bot_events": ["app_mention", "message.channels", "message.groups"],
            },
            "interactivity": {"is_enabled": true},
            "org_deploy_enabled": false,
            "socket_mode_enabled": true,
            "token_rotation_enabled": false,
        },
    });
    let mut url = reqwest::Url::parse("https://api.slack.com/apps?new_app=1").expect("fixed URL");
    url.query_pairs_mut()
        .append_pair("manifest_json", &manifest.to_string());
    // Form encoding writes a space as "+", which is literal in some parsers.
    url.as_str().replace('+', "%20")
}

/// The body of a successful call and the permissions Slack reports with it.
pub(crate) async fn call(
    client: &Client,
    token: &str,
    method: &str,
    params: &[(&str, &str)],
) -> Probe<(Value, Option<String>)> {
    let request = client
        .post(format!("{}/api/{method}", endpoint("https://slack.com")))
        .bearer_auth(token)
        .form(params);
    let (status, headers, body) = reply("Slack", request).await?;
    let scopes = scopes(&headers);
    if status == 200 && body["ok"] == true {
        return Ok((body, scopes));
    }
    let which = if method == "apps.connections.open" {
        "app"
    } else {
        "bot"
    };
    Err(match field(&body, "error") {
        "ratelimited" | "internal_error" | "fatal_error" | "service_unavailable" => {
            Fail::Unavailable("Slack could not answer. Try again later.".into())
        }
        "missing_scope" => Fail::Rejected(match name(&body["needed"]) {
            Some(scope) => format!("The Slack {which} token is missing the scope {scope}."),
            None => format!("The Slack {which} token is missing a required scope."),
        }),
        "invalid_auth"
        | "not_authed"
        | "account_inactive"
        | "token_revoked"
        | "token_expired"
        | "not_allowed_token_type" => Fail::Rejected(format!(
            "The Slack {which} token was rejected. Check that it is complete and active."
        )),
        other => Fail::Rejected(format!(
            "Slack refused this request ({}).",
            name(&json!(other)).unwrap_or_else(|| "unknown reason".into())
        )),
    })
}

pub(crate) struct Workspace {
    pub id: String,
    pub name: Option<String>,
    pub bot: Option<String>,
    pub bot_id: String,
    /// Empty when Slack does not report permissions.
    pub missing: Vec<&'static str>,
}
pub(crate) async fn workspace(client: &Client, token: &str) -> Probe<Workspace> {
    let (auth, scopes) = call(client, token, "auth.test", &[]).await?;
    let Some(bot_id) = auth["bot_id"].as_str() else {
        return Err(Fail::Rejected(
            "The Slack bot token belongs to a user. Use the one that starts with xoxb-.".into(),
        ));
    };
    let missing = scopes.map_or_else(Vec::new, |granted| {
        let granted: Vec<_> = granted.split(',').map(str::trim).collect();
        SCOPES
            .into_iter()
            .filter(|scope| !granted.contains(scope))
            .collect()
    });
    Ok(Workspace {
        id: field(&auth, "team_id").to_owned(),
        name: name(&auth["team"]),
        bot: name(&auth["user"]),
        bot_id: bot_id.to_owned(),
        missing,
    })
}

fn channel(c: &Value) -> Option<Value> {
    let id = c["id"].as_str().filter(|id| valid_id(id, "CG"))?;
    let (private, member) = (c["is_private"] == true, c["is_member"] == true);
    if c["is_archived"] == true || (private && !member) {
        return None;
    }
    Some(json!({"id":id,"name":name(&c["name"])?,"private":private,"member":member}))
}
pub(super) fn person_name(u: &Value) -> Option<String> {
    let profile = &u["profile"];
    [
        &profile["display_name"],
        &profile["real_name"],
        &u["real_name"],
        &u["name"],
    ]
    .into_iter()
    .find_map(name)
}
/// Keeps names from a check for screens that must not wait for Slack.
pub(crate) fn remember(
    db: &rusqlite::Connection,
    names: &[(String, String)],
) -> rusqlite::Result<()> {
    let mut save = db.prepare(
        "INSERT INTO slack_names(id,name) VALUES(?,?)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name WHERE name<>excluded.name",
    )?;
    for (id, name) in names {
        save.execute([id, name])?;
    }
    Ok(())
}
fn person(u: &Value) -> Option<Value> {
    let id = u["id"].as_str().filter(|id| valid_id(id, "UW"))?;
    if u["deleted"] == true || u["is_bot"] == true || id == "USLACKBOT" {
        return None;
    }
    let shown = person_name(u)?;
    let guest = u["is_restricted"] == true || u["is_ultra_restricted"] == true;
    // The full name tells two people with the same display name apart.
    let full = name(&u["profile"]["real_name"]).filter(|full| *full != shown);
    Some(json!({"id":id,"name":shown,"full":full,"guest":guest}))
}

/// Everything Slack lists, or a part of it with the reason for the rest.
async fn list(
    client: &Client,
    token: &str,
    method: &str,
    key: &str,
    filter: &[(&str, &str)],
    pick: fn(&Value) -> Option<Value>,
) -> Value {
    let mut items = Vec::new();
    let mut cursor = String::new();
    let mut note = Some("Slack has more than are listed here.".to_owned());
    for _ in 0..PAGES {
        let mut params = filter.to_vec();
        params.extend([("limit", "500"), ("cursor", cursor.as_str())]);
        match call(client, token, method, &params).await {
            Ok((body, _)) => {
                items.extend(body[key].as_array().into_iter().flatten().filter_map(pick));
                cursor = field(&body["response_metadata"], "next_cursor").to_owned();
            }
            Err(fail) => {
                note = Some(fail.message());
                break;
            }
        }
        if cursor.is_empty() {
            note = None;
            break;
        }
    }
    items.sort_by_cached_key(|item| field(item, "name").to_lowercase());
    json!({"items":items,"note":note})
}

/// Channels from the last answer of Slack that no project uses yet.
pub(super) fn unlinked(taken: &[String]) -> Vec<String> {
    let known = KNOWN.lock().unwrap();
    let Some((token, _, value)) = &*known else {
        return Vec::new();
    };
    if setting("MERGEYARD_SLACK_BOT_TOKEN").as_ref() != Some(token) {
        return Vec::new();
    }
    value["channels"]["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|c| !taken.iter().any(|id| c["id"] == *id))
        .take(100)
        .map(|c| format!("#{}", field(c, "name")))
        .collect()
}

#[derive(Deserialize)]
pub struct Options {
    #[serde(default)]
    refresh: bool,
}
pub async fn show(Query(options): Query<Options>) -> Result<Json<Value>> {
    load(options.refresh).await.map(Json)
}
/// Without a bot token Slack is not asked. An `issue` says why it did not answer.
pub(crate) async fn load(refresh: bool) -> Result<Value> {
    let create = create_url();
    let Some(token) = setting("MERGEYARD_SLACK_BOT_TOKEN") else {
        return Ok(json!({"create":create}));
    };
    if !refresh
        && let Some((of, at, value)) = &*KNOWN.lock().unwrap()
        && *of == token
        && at.elapsed() < KEPT
    {
        return Ok(value.clone());
    }
    let client = Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| crate::changes::Problem::upstream("Could not contact Slack."))?;
    let workspace = match workspace(&client, &token).await {
        Ok(workspace) => workspace,
        Err(fail) => return Ok(json!({"create":create,"issue":fail.message()})),
    };
    // Asking for private channels without permission would hide the public ones.
    let types = if workspace.missing.contains(&"groups:read") {
        "public_channel"
    } else {
        "public_channel,private_channel"
    };
    let filter = [("types", types), ("exclude_archived", "true")];
    let (channels, people) = tokio::join!(
        list(
            &client,
            &token,
            "conversations.list",
            "channels",
            &filter,
            channel
        ),
        list(&client, &token, "users.list", "members", &[], person),
    );
    let value = json!({
        "create":create,
        "team":{"id":workspace.id,"name":workspace.name},
        "bot":workspace.bot,
        "missing":workspace.missing,
        "channels":channels,
        "people":people,
    });
    *KNOWN.lock().unwrap() = Some((token, Instant::now(), value.clone()));
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_create_link_carries_the_whole_manifest() {
        let link = create_url();
        assert!(!link.contains('+'));
        let url = reqwest::Url::parse(&link).unwrap();
        assert_eq!(url.host_str(), Some("api.slack.com"));
        let (_, manifest) = url
            .query_pairs()
            .find(|(key, _)| key == "manifest_json")
            .unwrap();
        let manifest: Value = serde_json::from_str(&manifest).unwrap();
        assert_eq!(manifest["oauth_config"]["scopes"]["bot"], json!(SCOPES));
        assert_eq!(manifest["settings"]["socket_mode_enabled"], true);
    }

    #[test]
    fn lists_leave_out_what_cannot_be_chosen() {
        let c = |private, member, archived| {
            channel(
                &json!({"id":"C1","name":"ops","is_private":private,"is_member":member,"is_archived":archived}),
            )
        };
        assert!(c(false, false, false).is_some());
        assert!(c(true, true, false).is_some());
        assert!(c(true, false, false).is_none());
        assert!(c(false, true, true).is_none());
        let p = person(
            &json!({"id":"U1","name":"a","profile":{"display_name":"","real_name":"Ada L"}}),
        );
        assert_eq!(p.unwrap()["name"], "Ada L");
        for flag in ["deleted", "is_bot"] {
            let mut user = json!({"id":"U1","name":"a"});
            user[flag] = json!(true);
            assert!(person(&user).is_none());
        }
    }
}
