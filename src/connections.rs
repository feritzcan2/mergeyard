use crate::{App, platform};
use axum::{Json, extract::State, http::StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use std::env;

pub mod check;

const FIELDS: [(&str, &str); 7] = [
    ("MERGEYARD_SLACK_APP_TOKEN", "Slack · Socket Mode app token"),
    ("MERGEYARD_SLACK_BOT_TOKEN", "Slack · Bot token"),
    ("MERGEYARD_GITHUB_TOKEN", "GitHub · Read-only token"),
    ("MERGEYARD_GITHUB_WRITE_TOKEN", "GitHub · Publication token"),
    (crate::jira::SITE, "Jira · Site"),
    (crate::jira::EMAIL, "Jira · Email address"),
    (crate::jira::TOKEN, "Jira · API token"),
];
/// Where and as whom MergeYard signs in. Texts may show both.
const OPEN: [&str; 2] = [crate::jira::SITE, crate::jira::EMAIL];
fn managed(key: &str) -> bool {
    FIELDS.iter().any(|(name, _)| *name == key)
}
fn environment(key: &str) -> Option<String> {
    env::var(key).ok().filter(|s| !s.is_empty())
}
pub fn setting(key: &str) -> Option<String> {
    environment(key).or_else(|| {
        if managed(key) {
            platform::private_value(key)
        } else {
            None
        }
    })
}
pub fn secrets() -> Vec<String> {
    FIELDS
        .iter()
        .map(|(key, _)| *key)
        .filter(|key| !OPEN.contains(key))
        .filter_map(setting)
        .chain(crate::github::secrets())
        .chain(crate::sso::secrets())
        .filter(|v| !v.is_empty())
        .collect()
}
pub fn summary() -> Value {
    json!(FIELDS.iter().map(|(key,label)|{
        let value=setting(key);
        json!({"key":key,"label":label,"configured":value.is_some(),"managed":environment(key).is_some()})
    }).collect::<Vec<_>>())
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Change {
    key: String,
    value: Option<String>,
}
pub async fn change(
    State(app): State<App>,
    axum::Extension(actor): axum::Extension<crate::Access>,
    Json(input): Json<Change>,
) -> StatusCode {
    if !managed(&input.key) {
        return StatusCode::BAD_REQUEST;
    }
    if environment(&input.key).is_some() {
        return StatusCode::CONFLICT;
    }
    if !valid(input.value.as_deref()) {
        return StatusCode::BAD_REQUEST;
    }
    let db = app.db.0.lock().unwrap();
    // Somebody may have lost this access since the request came in.
    if crate::changes::verify_admin(&db, &actor.device).is_err() {
        return StatusCode::FORBIDDEN;
    }
    if store(&db, &actor.device, &input.key, input.value.as_deref()).is_err()
        || db
            .execute("INSERT INTO events(run) VALUES(NULL)", [])
            .is_err()
    {
        return StatusCode::INTERNAL_SERVER_ERROR;
    }
    StatusCode::NO_CONTENT
}
pub(crate) fn valid(value: Option<&str>) -> bool {
    value
        .is_none_or(|s| !s.is_empty() && s.len() <= 4096 && s.bytes().all(|c| c.is_ascii_graphic()))
}
pub(crate) fn store(
    db: &rusqlite::Connection,
    device: &str,
    key: &str,
    value: Option<&str>,
) -> std::io::Result<()> {
    platform::save_private(key, value)?;
    db.execute(
        "INSERT INTO connection_log(device,key,removed) VALUES(?,?,?)",
        rusqlite::params![device, key, value.is_none()],
    )
    .map_err(std::io::Error::other)?;
    if managed(key) {
        // An integration can bring an agent, and take it along.
        crate::agents::supply(db, &crate::integrations::Integration::connected())
            .and_then(|()| crate::agents::settle(db))
            .and_then(|()| crate::integrations::resume(db))
            .map_err(std::io::Error::other)?;
    }
    Ok(())
}
