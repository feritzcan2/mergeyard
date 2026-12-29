//! Creates the server's own GitHub App. GitHub fills in its form from a
//! manifest, and sends the browser back with a code for the App and its key.
//! That browser may have no MergeYard session: the Mac window opens GitHub in
//! the default browser. The one-time state proves that an admin started this.
use super::{APP, GitHubApp, forget, saved};
use crate::{
    App,
    changes::{Problem, Result, verify_admin},
    connections::{check, store},
    review::endpoint,
};
use axum::{
    Extension, Json,
    extract::{Query, State},
    http::StatusCode,
    response::{Html, IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

/// GitHub's code lasts an hour as well.
const LIFETIME: Duration = Duration::from_secs(60 * 60);
const RETURN: &str = "/github-app/return";
/// GitHub wants an address even while the webhook is off, and refuses one on
/// this computer. Nothing is ever sent to it.
const WEBHOOK: &str = "https://example.com/mergeyard-webhook-is-off";
const EXISTS: &str = "Remove the current GitHub App before you create another one.";

struct Pending {
    device: String,
    organization: Option<String>,
    expires: Instant,
}
static PENDING: LazyLock<Mutex<HashMap<String, Pending>>> = LazyLock::new(Default::default);

/// What an admin sees of the App. The key stays in its file.
pub fn summary() -> Value {
    match saved() {
        Ok(Some(app)) => json!({
            "id":app.id,"name":app.name,"owner":app.owner,"page":app.page(),
            "install":app.install_page(),"settings":app.settings_page(),
        }),
        Ok(None) => Value::Null,
        Err(_) => json!({"unreadable":true}),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Begin {
    #[serde(default)]
    organization: String,
}
pub async fn begin(
    Extension(actor): Extension<crate::Access>,
    Json(input): Json<Begin>,
) -> Result<Json<Value>> {
    if !matches!(saved(), Ok(None)) {
        return Err(Problem::conflict(EXISTS));
    }
    let organization = Some(input.organization.trim().to_owned()).filter(|s| !s.is_empty());
    if organization.as_deref().is_some_and(|s| !valid_owner(s)) {
        return Err(Problem::invalid(
            "Enter the organization as in its GitHub address: letters, digits and single hyphens.",
        ));
    }
    let state = uuid::Uuid::new_v4().simple().to_string();
    let mut pending = PENDING.lock().unwrap();
    // A second start replaces the first one of the same device.
    pending.retain(|_, p| p.expires > Instant::now() && p.device != actor.device);
    pending.insert(
        state.clone(),
        Pending {
            device: actor.device,
            organization,
            expires: Instant::now() + LIFETIME,
        },
    );
    Ok(Json(
        json!({"page":format!("/github-app/new?state={state}")}),
    ))
}
fn valid_owner(login: &str) -> bool {
    login.len() <= 39
        && !login.starts_with('-')
        && !login.ends_with('-')
        && !login.contains("--")
        && login
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-')
}

/// Posts the manifest to GitHub, which accepts it only from a form.
pub async fn new(State(app): State<App>, Query(query): Query<HashMap<String, String>>) -> Response {
    let state = query.get("state").map_or("", String::as_str);
    let organization = match PENDING.lock().unwrap().get(state) {
        Some(p) if p.expires > Instant::now() => p.organization.clone(),
        _ => return expired(),
    };
    let github = endpoint("https://github.com");
    let action = match &organization {
        Some(login) => format!("{github}/organizations/{login}/settings/apps/new"),
        None => format!("{github}/settings/apps/new"),
    };
    let body = format!(
        r#"<form method="post" action="{action}?state={state}">
<input type="hidden" name="manifest" value="{}">
<p>Taking you to GitHub to create the app.</p>
<p><button class="primary">Continue to GitHub</button></p>
</form>
<script nonce="{state}">document.forms[0].submit()</script>"#,
        escape(&manifest(&app.origin, organization.as_deref()).to_string())
    );
    let mut page = page(StatusCode::OK, "Create the GitHub App", &body);
    let policy = format!(
        "default-src 'self'; script-src 'nonce-{state}'; form-action {github}; frame-ancestors 'none'; base-uri 'none'; object-src 'none'"
    );
    page.headers_mut()
        .insert("content-security-policy", policy.parse().unwrap());
    page
}
fn manifest(origin: &str, organization: Option<&str>) -> Value {
    // Names are unique on GitHub. Its page lets the person change this one.
    let name = match organization {
        Some(login) => format!("MergeYard {login}"),
        None => format!("MergeYard {}", &uuid::Uuid::new_v4().to_string()[..6]),
    };
    json!({
        "name":name.chars().take(34).collect::<String>().trim_end(),
        "url":origin,
        "redirect_url":format!("{origin}{RETURN}"),
        "public":false,
        "hook_attributes":{"url":WEBHOOK,"active":false},
        "default_permissions":{
            "metadata":"read","contents":"write","pull_requests":"write","deployments":"read","issues":"read",
        },
        "default_events":[],
    })
}

/// GitHub sends the browser here. The code is good for one exchange.
pub async fn finish(
    State(app): State<App>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let text = |key: &str| query.get(key).map_or("", String::as_str);
    let code = text("code");
    if code.is_empty()
        || code.len() > 256
        || !code
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        return expired();
    }
    let started = PENDING.lock().unwrap().remove(text("state"));
    let Some(started) = started.filter(|p| p.expires > Instant::now()) else {
        return expired();
    };
    match create(&app, &started.device, code).await {
        Ok(created) => page(
            StatusCode::OK,
            "The GitHub App is ready",
            &format!(
                r#"<p>Now install <b>{}</b> on the repositories that MergeYard works on. Then go back to MergeYard.</p>
<p><a class="linkButton primary" href="{}">Install on GitHub</a></p>"#,
                escape(&created.name),
                escape(&created.install_page())
            ),
        ),
        Err(reason) => page(
            StatusCode::BAD_GATEWAY,
            "The GitHub App was not saved",
            &format!("<p>{}</p>", escape(&reason)),
        ),
    }
}
async fn create(app: &App, device: &str, code: &str) -> std::result::Result<GitHubApp, String> {
    const LOST: &str = "GitHub created the app, but MergeYard did not receive its key. Delete the app on GitHub and start again under Integrations → GitHub.";
    let client = super::CLIENT.as_ref().ok_or(LOST)?;
    let request = client
        .post(format!(
            "{}/app-manifests/{code}/conversions",
            endpoint("https://api.github.com")
        ))
        .header("accept", "application/vnd.github+json");
    let (status, _, body) = check::reply("GitHub", request).await.map_err(|_| LOST)?;
    if status != 201 {
        return Err(
            "GitHub did not accept this code. Start again under Integrations → GitHub.".into(),
        );
    }
    let field = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    let created = GitHubApp {
        id: body["id"].as_u64().unwrap_or_default(),
        slug: field(&body["slug"]),
        name: check::name(&body["name"]).unwrap_or_default(),
        owner: field(&body["owner"]["login"]),
        organization: body["owner"]["type"] == "Organization",
        key: field(&body["pem"]),
    };
    if !created.valid() {
        return Err(LOST.into());
    }
    let text = serde_json::to_string(&created).map_err(|_| LOST)?;
    let db = app.db.0.lock().unwrap();
    // The exchange can outlast the session that asked for it.
    if verify_admin(&db, device).is_err() {
        return Err(
            "The device that started this is no longer an administrator. Delete the app on GitHub."
                .into(),
        );
    }
    if !matches!(saved(), Ok(None)) {
        return Err(EXISTS.into());
    }
    store(&db, device, APP, Some(&text)).map_err(|_| LOST)?;
    forget();
    check::created();
    let _ = db.execute("INSERT INTO events(topic) VALUES('connections')", []);
    Ok(created)
}

/// The app itself stays on GitHub until its owner deletes it there.
pub async fn remove(
    State(app): State<App>,
    Extension(actor): Extension<crate::Access>,
) -> Result<StatusCode> {
    let db = app.db.0.lock().unwrap();
    verify_admin(&db, &actor.device)?;
    store(&db, &actor.device, APP, None)
        .map_err(|_| Problem::upstream("Could not remove the GitHub App. Try again."))?;
    forget();
    db.execute("INSERT INTO events(topic) VALUES('connections')", [])?;
    Ok(StatusCode::NO_CONTENT)
}

fn expired() -> Response {
    page(
        StatusCode::NOT_FOUND,
        "This page has expired",
        "<p>It works once and for an hour. Go back to MergeYard and create the GitHub App again under Integrations → GitHub.</p>",
    )
}
pub(crate) fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}
pub(crate) fn page(status: StatusCode, title: &str, body: &str) -> Response {
    let html = format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title} · MergeYard</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="stylesheet" href="/app.css">
</head>
<body>
<main class="githubPage"><h1>{title}</h1>
{body}
</main>
</body>
</html>"#
    );
    (status, Html(html)).into_response()
}
