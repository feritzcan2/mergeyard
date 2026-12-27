//! More GitHub accounts than the App and the default tokens. A project that
//! chose one works only as that account. If its tokens stop working, so does
//! the work: it never moves to another identity by itself.
use crate::{
    App,
    changes::{Problem, Result, verify_admin},
    connections::{
        check::{self, Fail, Probe},
        store, valid,
    },
    platform,
    review::Issue,
};
use axum::{Extension, Json, extract::State, http::StatusCode};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::Duration,
};

/// All of them, in one owner-only file like the App.
const ACCOUNTS: &str = "MERGEYARD_GITHUB_ACCOUNTS";
const UNREADABLE: Issue = (
    "github",
    "The saved GitHub accounts cannot be read. Make MERGEYARD_GITHUB_ACCOUNTS.secret in the server's data folder readable only for its owner, or delete it and add them again.",
);
const GONE: &str = "This GitHub account was removed. Add it again.";

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Account {
    id: String,
    pub(crate) name: String,
    /// GitHub's number of the user. A login can change.
    user: u64,
    login: String,
    pub(crate) read: String,
    pub(crate) write: Option<String>,
    /// The projects that chose this account.
    repos: Vec<String>,
}
impl Account {
    pub(crate) fn id(&self) -> &str {
        &self.id
    }
    pub(crate) fn has(&self, repo: &str) -> bool {
        self.repos.iter().any(|r| r.eq_ignore_ascii_case(repo))
    }
}

/// The last check of each account. Kept in memory only.
static RESULTS: LazyLock<Mutex<HashMap<String, Value>>> = LazyLock::new(Default::default);

pub(crate) fn saved() -> std::result::Result<Vec<Account>, Issue> {
    match platform::saved_value(ACCOUNTS) {
        Ok(None) => Ok(Vec::new()),
        Ok(Some(text)) => serde_json::from_str(&text).map_err(|_| UNREADABLE),
        Err(_) => Err(UNREADABLE),
    }
}
/// The account that this project chose.
pub(super) fn chosen(repo: &str) -> std::result::Result<Option<Account>, Issue> {
    Ok(saved()?.into_iter().find(|a| a.has(repo)))
}
pub(super) fn secrets() -> Vec<String> {
    let all = saved().unwrap_or_default().into_iter();
    all.flat_map(|a| [Some(a.read), a.write])
        .flatten()
        .collect()
}
/// What an admin sees. The tokens stay in their file. Null if it is damaged.
pub fn summary() -> Value {
    let Ok(all) = saved() else {
        return Value::Null;
    };
    let known = RESULTS.lock().unwrap();
    all.iter()
        .map(|a| {
            json!({
                "id":a.id,"name":a.name,"login":a.login,"user":a.user,"writes":a.write.is_some(),
                "repos":a.repos,"checks":known.get(&a.id).unwrap_or(&json!({})),
            })
        })
        .collect()
}

fn keep(db: &rusqlite::Connection, device: &str, all: &[Account]) -> Result<()> {
    let failed = || Problem::upstream("Could not save the GitHub accounts. Try again.");
    let text = serde_json::to_string(all).map_err(|_| failed())?;
    let text = (!all.is_empty()).then_some(text.as_str());
    store(db, device, ACCOUNTS, text).map_err(|_| failed())
}
pub(super) fn load() -> Result<Vec<Account>> {
    saved().map_err(|issue| Problem::conflict(issue.1))
}
/// These projects work as this account from now on. Without one, they use the
/// App or the default tokens.
pub(crate) fn assign(
    db: &rusqlite::Connection,
    device: &str,
    id: Option<&str>,
    repos: &[String],
) -> Result<()> {
    let mut all = load()?;
    for account in &mut all {
        account
            .repos
            .retain(|r| !repos.iter().any(|new| new.eq_ignore_ascii_case(r)));
    }
    if let Some(id) = id {
        let account = all.iter_mut().find(|a| a.id == id);
        let account = account.ok_or_else(|| Problem::conflict(GONE))?;
        account.repos.extend_from_slice(repos);
        account.repos.sort();
        account.repos.dedup();
    }
    keep(db, device, &all)?;
    check::forget(|detail| repos.iter().any(|repo| detail.contains(repo.as_str())));
    db.execute("INSERT INTO events(topic) VALUES('connections')", [])?;
    Ok(())
}
/// A deleted project has no account any more, also if it is added again.
pub(crate) fn release(db: &rusqlite::Connection, device: &str, repo: &str) -> Result<()> {
    if load()?.iter().any(|a| a.has(repo)) {
        assign(db, device, None, &[repo.to_owned()])?;
    }
    Ok(())
}

/// Without `id` this adds an account. With only `id` it checks the saved one.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Input {
    id: Option<String>,
    name: Option<String>,
    read: Option<String>,
    /// An empty value removes the token.
    write: Option<String>,
}

async fn user(client: &Client, token: &str, kind: &str) -> Probe<(u64, String)> {
    let (status, _, body) = check::reply("GitHub", check::github(client, token, "/user")).await?;
    match (status, body["id"].as_u64(), check::name(&body["login"])) {
        (200, Some(id), Some(login)) => Ok((id, login)),
        _ => Err(Fail::Rejected(format!(
            "GitHub rejected the {kind} token. Use an unexpired token that belongs to a user account."
        ))),
    }
}

pub async fn save(
    State(app): State<App>,
    Extension(actor): Extension<crate::Access>,
    Json(input): Json<Input>,
) -> Result<Json<Value>> {
    let wrong = |value: &Option<String>| value.as_deref().is_some_and(|v| !valid(Some(v)));
    let removes = input.write.as_deref() == Some("");
    if wrong(&input.read) || !removes && wrong(&input.write) {
        return Err(Problem::invalid(
            "A value contains spaces or unsupported characters.",
        ));
    }
    let name = input.name.as_deref().map(str::trim).unwrap_or_default();
    if name.chars().count() > 80 || name.chars().any(char::is_control) {
        return Err(Problem::invalid(
            "Enter an account name of up to 80 characters.",
        ));
    }
    let before = match &input.id {
        Some(id) => Some(
            load()?
                .into_iter()
                .find(|a| a.id == *id)
                .ok_or_else(|| Problem::conflict(GONE))?,
        ),
        None => None,
    };
    let old = before.as_ref();
    let read = input.read.clone().or(old.map(|a| a.read.clone()));
    let read = read.ok_or_else(|| Problem::invalid("Enter a read-only token."))?;
    let write = match &input.write {
        Some(_) if removes => None,
        Some(token) => Some(token.clone()),
        None => old.and_then(|a| a.write.clone()),
    };

    let client = Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| Problem::upstream("Could not start the check."))?;
    let reader = user(&client, &read, "read-only").await;
    let mut writer = match &write {
        Some(token) => Some(user(&client, token, "publication").await),
        None => None,
    };
    // The account that this one has to be: its own from before, or the reader.
    let owner = old
        .map(|a| (a.user, a.login.clone()))
        .or(reader.as_ref().ok().cloned());
    let same = |found: Probe<(u64, String)>| match (found, &owner) {
        (Ok((id, login)), Some((user, expected))) if id != *user => Err(Fail::Rejected(format!(
            "This token belongs to {login}, not to {expected}. Add {login} as another account."
        ))),
        (found, _) => found,
    };
    let reader = same(reader);
    writer = writer.map(same);

    // New tokens replace the saved ones only if they work.
    if old.is_none() || input.read.is_some() || (input.write.is_some() && !removes) {
        let failures = [
            reader.as_ref().err(),
            writer.as_ref().and_then(|w| w.as_ref().err()),
        ];
        let mut failures: Vec<_> = failures
            .into_iter()
            .flatten()
            .map(|failure| match failure {
                Fail::Rejected(m) => ("rejected", m.clone()),
                Fail::Unavailable(m) => ("unavailable", m.clone()),
            })
            .collect();
        // "rejected" says more than "unavailable".
        failures.sort();
        if let Some((state, message)) = failures.into_iter().next() {
            return Ok(Json(json!({"state":state,"message":message})));
        }
    }
    let mut results = json!({});
    let mut report = |part: &str, found: Probe<(u64, String)>| {
        let (state, detail) = match found {
            Ok((_, login)) => ("ok", format!("Connected as {login}")),
            Err(Fail::Rejected(m)) => ("rejected", m),
            Err(Fail::Unavailable(m)) => ("unavailable", m),
        };
        results[part] = json!({"state":state,"detail":detail,"checked":super::now()});
    };
    let login = reader.as_ref().ok().map(|(_, login)| login.clone());
    report("read", reader);
    if let Some(writer) = writer {
        report("publish", writer);
    }

    // The check can outlast the session that asked for it, and other changes.
    let db = app.db.0.lock().unwrap();
    verify_admin(&db, &actor.device)?;
    let mut all = load()?;
    let id = match (&input.id, &owner) {
        (Some(id), _) => id.clone(),
        (None, Some((user, login))) => {
            let id = uuid::Uuid::new_v4().simple().to_string();
            all.push(Account {
                id: id.clone(),
                name: login.clone(),
                user: *user,
                login: login.clone(),
                read: read.clone(),
                write: None,
                repos: Vec::new(),
            });
            id
        }
        (None, None) => return Err(Problem::upstream("Could not check this account.")),
    };
    let account = all.iter_mut().find(|a| a.id == id);
    let account = account.ok_or_else(|| Problem::conflict(GONE))?;
    // Another change since then was checked by itself. Keep its tokens.
    if let Some(token) = input.read {
        account.read = token;
    }
    if input.write.is_some() {
        account.write = write.clone();
    }
    if !name.is_empty() {
        account.name = name.to_owned();
    }
    if let Some(login) = login {
        account.login = login;
    }
    let current = account.read == read && account.write == write;
    let title = account.name.to_lowercase();
    if all
        .iter()
        .any(|a| a.id != id && a.name.to_lowercase() == title)
    {
        return Err(Problem::conflict(
            "Another account already has this name. Enter a different one.",
        ));
    }
    keep(&db, &actor.device, &all)?;
    let mut known = RESULTS.lock().unwrap();
    if current {
        known.insert(id.clone(), results);
    } else {
        known.remove(&id);
    }
    drop(known);
    db.execute("INSERT INTO events(topic) VALUES('connections')", [])?;
    Ok(Json(json!({"state":"checked","id":id})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Remove {
    id: String,
}
/// Its projects go back to the App or the default tokens. The person who
/// removes the account sees which ones.
pub async fn remove(
    State(app): State<App>,
    Extension(actor): Extension<crate::Access>,
    Json(input): Json<Remove>,
) -> Result<StatusCode> {
    let db = app.db.0.lock().unwrap();
    verify_admin(&db, &actor.device)?;
    let mut all = load()?;
    all.retain(|a| a.id != input.id);
    keep(&db, &actor.device, &all)?;
    RESULTS.lock().unwrap().remove(&input.id);
    db.execute("INSERT INTO events(topic) VALUES('connections')", [])?;
    Ok(StatusCode::NO_CONTENT)
}
