use crate::{App, platform};
use axum::{Json, extract::State, http::StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use std::env;

pub mod check;

/// Claude Code uses it on this Mac and in the project VMs. Model access only.
pub(crate) const CLAUDE_TOKEN: &str = "MERGEYARD_CLAUDE_TOKEN";
const FIELDS: [(&str, &str); 8] = [
    (
        "MERGEYARD_NEW_RELIC_KEY",
        "New Relic · Dedicated read-only user API key",
    ),
    ("MERGEYARD_SLACK_APP_TOKEN", "Slack · Socket Mode app token"),
    ("MERGEYARD_SLACK_BOT_TOKEN", "Slack · Bot token"),
    ("MERGEYARD_GITHUB_TOKEN", "GitHub · Read-only token"),
    ("MERGEYARD_GITHUB_WRITE_TOKEN", "GitHub · Publication token"),
    ("MERGEYARD_ANTHROPIC_KEY", "Anthropic · API key"),
    ("MERGEYARD_MODEL", "Anthropic · Model ID"),
    (CLAUDE_TOKEN, "Claude Code · Subscription token"),
];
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
        .filter(|key| *key != "MERGEYARD_MODEL")
        .chain(["MERGEYARD_NUGET_TOKEN"])
        .filter_map(setting)
        .chain(crate::github::secrets())
        .filter(|v| !v.is_empty())
        .collect()
}
pub fn summary() -> Value {
    json!(FIELDS.iter().map(|(key,label)|{
        let value=setting(key);
        json!({"key":key,"label":label,"configured":value.is_some(),"managed":environment(key).is_some(),
               "model":if *key=="MERGEYARD_MODEL"{value}else{None}})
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
    if store(&db, &actor.device, &input.key, input.value.as_deref()).is_err()
        || db
            .execute("INSERT INTO events(run) VALUES(NULL)", [])
            .is_err()
    {
        return StatusCode::INTERNAL_SERVER_ERROR;
    }
    StatusCode::NO_CONTENT
}
fn valid(value: Option<&str>) -> bool {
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
    // A new sign-in ends the one that a Slack channel was lent.
    if key == CLAUDE_TOKEN {
        db.execute("INSERT INTO events(topic) VALUES('links')", [])
            .map_err(std::io::Error::other)?;
    }
    Ok(())
}
