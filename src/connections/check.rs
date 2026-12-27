// Asks each service about a credential before it replaces the saved one.
// Every request is read-only and carries nothing but that credential.
use super::{environment, setting, store, valid};
use crate::{App, changes::Problem, github::Access, review::endpoint, slack::directory};
use axum::{Extension, Json, extract::State};
use futures_util::{StreamExt, stream};
use reqwest::{Client, RequestBuilder};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const APP: &str = crate::github::APP;
const READ: &str = "MERGEYARD_GITHUB_TOKEN";
const WRITE: &str = "MERGEYARD_GITHUB_WRITE_TOKEN";
const ANTHROPIC: &str = "MERGEYARD_ANTHROPIC_KEY";
const MODEL: &str = "MERGEYARD_MODEL";
const SLACK_APP: &str = "MERGEYARD_SLACK_APP_TOKEN";
const SLACK_BOT: &str = "MERGEYARD_SLACK_BOT_TOKEN";
const NEW_RELIC: &str = "MERGEYARD_NEW_RELIC_KEY";
// Each result belongs to the exact values that were tried.
const PARTS: [(&str, &str, &[&str]); 6] = [
    ("github", "app", &[APP]),
    ("github", "read", &[READ]),
    ("github", "publish", &[WRITE]),
    ("anthropic", "anthropic", &[ANTHROPIC, MODEL]),
    ("slack", "slack", &[SLACK_APP, SLACK_BOT]),
    ("newrelic", "newrelic", &[NEW_RELIC]),
];

const NOT_INSTALLED: &str = "Not installed yet";

struct Outcome {
    values: Vec<Option<String>>,
    state: &'static str,
    detail: String,
    checked: u64,
}
// Kept in memory only: a restarted server reports "not checked" again.
static RESULTS: LazyLock<Mutex<HashMap<&'static str, Outcome>>> = LazyLock::new(Default::default);

/// The App has a page of its own, so it cannot be entered as a value.
fn saved(key: &str) -> Option<String> {
    if key == APP {
        crate::platform::private_value(key)
    } else {
        setting(key)
    }
}
/// A new App works nowhere until it is installed.
pub(crate) fn created() {
    RESULTS.lock().unwrap().insert(
        "app",
        Outcome {
            values: vec![saved(APP)],
            state: "warning",
            detail: NOT_INSTALLED.into(),
            checked: now(),
        },
    );
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

pub fn results() -> Value {
    let known = RESULTS.lock().unwrap();
    let mut out = json!({});
    for (_, part, keys) in PARTS {
        if let Some(o) = known.get(part)
            && keys.iter().map(|k| saved(k)).eq(o.values.iter().cloned())
        {
            out[part] = json!({"state":o.state,"detail":o.detail,"checked":o.checked});
        }
    }
    out
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Input {
    service: String,
    #[serde(default)]
    values: HashMap<String, Option<String>>,
}
pub(crate) enum Fail {
    Rejected(String),
    Unavailable(String),
}
impl Fail {
    pub(crate) fn message(self) -> String {
        match self {
            Fail::Rejected(m) | Fail::Unavailable(m) => m,
        }
    }
}
pub(crate) type Probe<T> = Result<T, Fail>;
struct Passed {
    state: &'static str,
    detail: String,
}
fn connected(detail: impl Into<String>) -> Passed {
    Passed {
        state: "ok",
        detail: detail.into(),
    }
}

pub async fn check(
    State(app): State<App>,
    Extension(actor): Extension<crate::Access>,
    Json(input): Json<Input>,
) -> crate::changes::Result<Json<Value>> {
    let parts: Vec<_> = PARTS
        .iter()
        .filter(|(service, ..)| *service == input.service)
        .collect();
    for (key, value) in &input.values {
        if key == APP || !parts.iter().any(|(.., keys)| keys.contains(&key.as_str())) {
            return Err(Problem::invalid("Choose a valid connection."));
        }
        if environment(key).is_some() {
            return Err(Problem::conflict(
                "This value is managed by the server environment.",
            ));
        }
        if !valid(value.as_deref()) {
            return Err(Problem::invalid(
                "A value contains spaces or unsupported characters.",
            ));
        }
    }
    let candidate = |key: &str| match input.values.get(key) {
        Some(value) => value.clone(),
        None => saved(key),
    };
    let trying = !input.values.is_empty();
    let client = Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| Problem::upstream("Could not start the check."))?;
    let mut models = Value::Null;
    let mut results = Vec::new();
    let projects = || {
        app.db
            .0
            .lock()
            .unwrap()
            .prepare("SELECT repo FROM projects ORDER BY repo")?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()
    };
    for (_, part, keys) in parts {
        let values: Vec<_> = keys.iter().map(|k| candidate(k)).collect();
        let answer = match (*part, &values[..]) {
            // An App that does not work must not keep a new token out.
            ("app", [Some(_)]) if !trying => github_app(&client, projects()?).await,
            ("read", [Some(token)]) => github_read(&client, token, projects()?).await,
            ("publish", [Some(token)]) => github_publish(&client, token).await,
            ("anthropic", [Some(key), model]) => {
                anthropic(&client, key, model.as_deref(), &mut models).await
            }
            ("slack", [Some(app), Some(bot)]) => slack(&client, app, bot).await,
            ("newrelic", [Some(key)]) => new_relic(&client, key).await,
            _ => continue,
        };
        results.push((*part, values, answer));
    }
    if results.is_empty() {
        return Err(Problem::invalid(
            "Enter the missing credentials to check this connection.",
        ));
    }
    let failure = results.iter().find_map(|(.., answer)| match answer {
        Err(Fail::Rejected(m)) => Some(("rejected", m.clone())),
        _ => None,
    });
    let failure = failure.or_else(|| {
        results.iter().find_map(|(.., answer)| match answer {
            Err(Fail::Unavailable(m)) => Some(("unavailable", m.clone())),
            _ => None,
        })
    });
    if trying && let Some((state, message)) = failure {
        // The saved credentials and what is known about them stay as they were.
        return Ok(Json(
            json!({"state":state,"message":message,"models":models}),
        ));
    }
    {
        let db = app.db.0.lock().unwrap();
        // The check can outlast the session that asked for it.
        if !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM devices WHERE device=? AND revoked IS NULL)",
            [&actor.device],
            |r| r.get::<_, bool>(0),
        )? {
            return Err(Problem::forbidden());
        }
        for (key, value) in &input.values {
            store(&db, &actor.device, key, value.as_deref())
                .map_err(|_| Problem::upstream("Could not save this connection. Try again."))?;
        }
        let checked = now();
        let mut known = RESULTS.lock().unwrap();
        for (part, values, answer) in results {
            let (state, detail) = match answer {
                Ok(p) => (p.state, p.detail),
                Err(Fail::Rejected(m)) => ("rejected", m),
                Err(Fail::Unavailable(m)) => ("unavailable", m),
            };
            known.insert(
                part,
                Outcome {
                    values,
                    state,
                    detail,
                    checked,
                },
            );
        }
        db.execute("INSERT INTO events(topic) VALUES('connections')", [])?;
    }
    Ok(Json(json!({"state":"checked","models":models})))
}

// A status and body, or the reason the service gave no usable answer.
async fn ask(service: &str, request: RequestBuilder) -> Probe<(u16, Value)> {
    let (status, _, body) = reply(service, request).await?;
    Ok((status, body))
}
// The same, with the token permissions that Slack reports in a header.
pub(crate) async fn reply(
    service: &str,
    request: RequestBuilder,
) -> Probe<(u16, Option<String>, Value)> {
    let down = || {
        Fail::Unavailable(format!(
            "Could not reach {service}. Check the network and try again."
        ))
    };
    let mut res = request.send().await.map_err(|_| down())?;
    let status = res.status().as_u16();
    let scopes = res
        .headers()
        .get("x-oauth-scopes")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let limited = status == 429
        || (status == 403
            && res
                .headers()
                .get("x-ratelimit-remaining")
                .is_some_and(|v| v == "0"));
    if limited {
        return Err(Fail::Unavailable(format!(
            "{service} is limiting requests. Try again later."
        )));
    }
    if status >= 500 || status == 408 {
        return Err(down());
    }
    let mut body = Vec::new();
    while let Some(part) = res.chunk().await.map_err(|_| down())? {
        if body.len() + part.len() > 2_000_000 {
            return Err(down());
        }
        body.extend_from_slice(&part);
    }
    Ok((
        status,
        scopes,
        serde_json::from_slice(&body).unwrap_or(Value::Null),
    ))
}
// Names come from the service, so keep them short and on one line.
pub(crate) fn name(value: &Value) -> Option<String> {
    let text: String = value
        .as_str()?
        .chars()
        .filter(|c| !c.is_control())
        .take(80)
        .collect();
    (!text.is_empty()).then_some(text)
}

pub(crate) fn github(client: &Client, token: &str, path: &str) -> RequestBuilder {
    client
        .get(format!("{}{path}", endpoint("https://api.github.com")))
        .header("user-agent", "MergeYard")
        .bearer_auth(token)
}
async fn github_app(client: &Client, repos: Vec<String>) -> Probe<Passed> {
    crate::github::forget();
    let accounts = crate::github::accounts().await.map_err(|issue| {
        if issue == crate::review::GITHUB {
            Fail::Unavailable("Could not reach GitHub. Check the network and try again.".into())
        } else {
            Fail::Rejected(issue.1.into())
        }
    })?;
    if accounts.is_empty() {
        return Ok(Passed {
            state: "warning",
            detail: NOT_INSTALLED.into(),
        });
    }
    let names = |suspended: bool| {
        let names: Vec<_> = accounts
            .iter()
            .filter(|(_, s)| *s == suspended)
            .map(|(name, _)| name.as_str())
            .collect();
        (!names.is_empty()).then(|| names.join(", "))
    };
    let suspended = names(true);
    let closed = Some(closed(client, None, repos).await).filter(|list| !list.is_empty());
    let warning = suspended.is_some() || closed.is_some();
    let detail: Vec<_> = [
        names(false).map(|s| format!("Installed for {s}")),
        suspended.map(|s| format!("Suspended for {s}")),
        closed.map(|list| format!("No access to {}", list.join(", "))),
    ]
    .into_iter()
    .flatten()
    .collect();
    Ok(Passed {
        state: if warning { "warning" } else { "ok" },
        detail: detail.join(" · "),
    })
}
/// The projects whose pull requests stay unreadable. Without a token, this is
/// about the App. Each answers only for the projects that it works on.
async fn closed(client: &Client, token: Option<&str>, repos: Vec<String>) -> Vec<String> {
    stream::iter(repos)
        .map(|repo| async move {
            let app = match crate::github::credential(&repo, Access::Read).await {
                Ok(found) => found.filter(|c| c.is_app()),
                Err(_) => return token.is_none().then_some(repo),
            };
            let token = match (&app, token) {
                (Some(app), None) => app.token(),
                (None, Some(token)) => token,
                (Some(_), Some(_)) => return None,
                (None, None) => return setting(READ).is_none().then_some(repo),
            };
            let path = format!("/repos/{repo}/pulls?per_page=1");
            let answer = ask("GitHub", github(client, token, &path)).await;
            (!matches!(answer, Ok((200, _)))).then_some(repo)
        })
        .buffered(6)
        .filter_map(|repo| async { repo })
        .collect()
        .await
}
async fn github_read(client: &Client, token: &str, repos: Vec<String>) -> Probe<Passed> {
    let (status, user) = ask("GitHub", github(client, token, "/user")).await?;
    let who = match status {
        200 => name(&user["login"]).map_or("Connected".into(), |n| format!("Connected as {n}")),
        // An app installation token works but has no user.
        403 => "Connected".into(),
        _ => {
            return Err(Fail::Rejected(
                "GitHub rejected the read-only token. Check that it is complete and has not expired."
                    .into(),
            ));
        }
    };
    let closed = closed(client, Some(token), repos).await;
    Ok(if closed.is_empty() {
        connected(who)
    } else {
        Passed {
            state: "warning",
            detail: format!("{who} · Cannot read pull requests in {}", closed.join(", ")),
        }
    })
}
async fn github_publish(client: &Client, token: &str) -> Probe<Passed> {
    // Publishing needs a user account to recognize its own reviews.
    match ask("GitHub", github(client, token, "/user")).await? {
        (200, user) if user["id"].is_u64() => Ok(connected(
            name(&user["login"]).map_or("Connected".into(), |n| format!("Connected as {n}")),
        )),
        _ => Err(Fail::Rejected(
            "GitHub rejected the publication token. Use an unexpired token that belongs to a user account."
                .into(),
        )),
    }
}

async fn anthropic(
    client: &Client,
    key: &str,
    model: Option<&str>,
    models: &mut Value,
) -> Probe<Passed> {
    let get = |path: String| {
        client
            .get(format!("{}{path}", endpoint("https://api.anthropic.com")))
            .header("anthropic-version", "2023-06-01")
            .header("x-api-key", key)
    };
    let (status, list) = ask("Anthropic", get("/v1/models?limit=1000".into())).await?;
    let Some(items) = list["data"].as_array().filter(|_| status == 200) else {
        return Err(Fail::Rejected(
            "Anthropic rejected the API key. Check that it is complete and active.".into(),
        ));
    };
    let items: Vec<Value> = items
        .iter()
        .filter_map(|m| {
            let id = name(&m["id"])?;
            let label = name(&m["display_name"]).unwrap_or_else(|| id.clone());
            Some(json!({"id":id,"name":label}))
        })
        .collect();
    let listed = |model: &str| items.iter().any(|m| m["id"] == model);
    let missing = model.filter(|m| !listed(m));
    // Sent even when the model fails, so another one can be chosen.
    *models = json!(items);
    if let Some(model) = missing {
        // Aliases are valid but not listed.
        let plain = model
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.:@".contains(&c))
            && model.bytes().any(|c| c != b'.');
        let found = plain && {
            let (status, v) = ask("Anthropic", get(format!("/v1/models/{model}"))).await?;
            status == 200 && v["type"] == "model"
        };
        if !found {
            return Err(Fail::Rejected(
                "The default model is not available to this API key. Choose another model.".into(),
            ));
        }
    }
    Ok(connected("Connected"))
}

async fn slack(client: &Client, app: &str, bot: &str) -> Probe<Passed> {
    let workspace = directory::workspace(client, bot).await?;
    directory::call(client, app, "apps.connections.open", &[]).await?;
    // An app token names its app. With another app's bot, Slack would accept
    // both tokens and never deliver a message.
    if let Some(id) = app.split('-').nth(2).filter(|id| id.starts_with('A'))
        && let Ok((info, _)) =
            directory::call(client, bot, "bots.info", &[("bot", &workspace.bot_id)]).await
        && info["bot"]["app_id"].as_str().is_some_and(|of| of != id)
    {
        return Err(Fail::Rejected(
            "The two Slack tokens belong to different apps. Copy both from the same app.".into(),
        ));
    }
    let accepted = workspace.name.map_or("Tokens accepted".into(), |n| {
        format!("Tokens accepted for {n}")
    });
    Ok(if workspace.missing.is_empty() {
        connected(accepted)
    } else {
        Passed {
            state: "warning",
            detail: format!(
                "{accepted} · Missing bot scopes: {}",
                workspace.missing.join(", ")
            ),
        }
    })
}

async fn new_relic(client: &Client, key: &str) -> Probe<Passed> {
    // A key belongs to one region and does not say which.
    let region = |name: &'static str, host: &'static str| async move {
        let answer = ask(
            "New Relic",
            client
                .post(format!("{}/graphql", endpoint(host)))
                .header("API-Key", key)
                .json(&json!({"query":"{ actor { accounts { id } } }"})),
        )
        .await;
        (name, answer)
    };
    let (us, eu, jp) = tokio::join!(
        region("US", "https://api.newrelic.com"),
        region("EU", "https://api.eu.newrelic.com"),
        region("JP", "https://api.jp.newrelic.com"),
    );
    let mut down = None;
    for (name, answer) in [us, eu, jp] {
        match answer {
            Ok((200, v)) => {
                if let Some(accounts) = v["data"]["actor"]["accounts"].as_array() {
                    if accounts.is_empty() {
                        return Ok(Passed {
                            state: "warning",
                            detail: format!("Connected · {name} region · No accounts available"),
                        });
                    }
                    let n = accounts.len();
                    return Ok(connected(format!(
                        "Connected · {name} region · {n} account{}",
                        if n == 1 { "" } else { "s" }
                    )));
                }
            }
            Ok(_) => {}
            Err(e) => down = Some(e),
        }
    }
    Err(down.unwrap_or_else(|| {
        Fail::Rejected(
            "New Relic rejected the key. Use a user API key, which starts with NRAK-.".into(),
        )
    }))
}
