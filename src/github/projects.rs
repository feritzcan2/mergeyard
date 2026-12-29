//! Which account each project works as, and what GitHub lets it do there. An
//! account that lacks access shows up here before an agent has done the work.
use super::accounts::{self, Account};
use crate::{
    App,
    changes::{Problem, Result, verify_admin},
    connections::{
        check::{self, Fail},
        setting,
    },
    platform,
    review::{GITHUB, endpoint},
};
use axum::{Extension, Json, extract::State, http::StatusCode};
use futures_util::{StreamExt, stream};
use reqwest::{Client, header::HeaderMap};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::Duration,
};

/// In the order of what a project can do with them.
#[derive(Clone, Copy, Debug, PartialEq, PartialOrd)]
enum Access {
    /// GitHub did not answer.
    Unknown,
    Closed,
    /// It reads, and there is no publication token.
    Reads,
    /// It reads, and its publication token may not write here.
    Refused,
    /// The user may write. GitHub does not tell whether this token may.
    Unconfirmed,
    Ready,
}
impl Access {
    fn name(self) -> &'static str {
        match self {
            Access::Unknown => "unknown",
            Access::Closed => "closed",
            Access::Reads => "reads",
            Access::Refused => "refused",
            Access::Unconfirmed => "unconfirmed",
            Access::Ready => "ready",
        }
    }
    fn writes(self) -> bool {
        self >= Access::Unconfirmed
    }
}

/// The exact values that were tried. Another one makes the result worthless.
type Tried = Vec<Option<String>>;
/// Kept in memory only, like the other checks.
static RESULTS: LazyLock<Mutex<HashMap<String, (Tried, Value)>>> = LazyLock::new(Default::default);
/// The user behind the default token: the token, the name and GitHub's number.
type Login = (String, String, Option<u64>);
static LOGIN: LazyLock<Mutex<Option<Login>>> = LazyLock::new(Default::default);

fn default_token() -> Option<String> {
    setting(super::READ).or_else(|| setting(super::WRITE))
}
fn usual() -> Tried {
    vec![
        platform::private_value(super::APP),
        setting(super::READ),
        setting(super::WRITE),
    ]
}
fn tried(all: &[Account], repo: &str, complete: bool) -> Tried {
    let of = |a: &Account| {
        [
            Some(a.id().to_owned()),
            Some(a.read.clone()),
            a.write.clone(),
        ]
    };
    if complete {
        // The account that could do more can be any of them.
        let mut keys = usual();
        keys.push(all.iter().find(|a| a.has(repo)).map(|a| a.id().to_owned()));
        keys.extend(all.iter().flat_map(of));
        return keys;
    }
    match all.iter().find(|a| a.has(repo)) {
        Some(account) => {
            // The App decides who the default account would be.
            let mut keys = vec![platform::private_value(super::APP)];
            keys.extend(of(account));
            keys
        }
        None => usual(),
    }
}
pub(crate) fn remember(token: &str, login: &str, user: Option<u64>) {
    *LOGIN.lock().unwrap() = Some((token.to_owned(), login.to_owned(), user));
}
/// Whether a result is about the values that are saved now.
fn current(all: &[Account], repo: &str, (keys, result): &(Tried, Value)) -> bool {
    *keys == tried(all, repo, result["access"] != Access::Ready.name())
}
/// What is known now, and the name of the default account.
pub fn summary() -> Value {
    let all = accounts::saved().unwrap_or_default();
    let known = RESULTS.lock().unwrap();
    let projects: serde_json::Map<_, _> = known
        .iter()
        .filter(|(repo, found)| current(&all, repo, found))
        .map(|(repo, (_, result))| (repo.clone(), result.clone()))
        .collect();
    let login = LOGIN.lock().unwrap().clone();
    let login = login.filter(|(token, ..)| default_token().as_ref() == Some(token));
    let (login, user) = login.map_or((None, None), |(_, login, user)| (Some(login), user));
    json!({"login":login,"user":user,"projects":projects})
}

struct Look<'a> {
    client: &'a Client,
    repo: &'a str,
}
impl Look<'_> {
    async fn get(&self, token: Option<&str>, part: &str) -> check::Probe<(u16, HeaderMap, Value)> {
        let url = format!(
            "{}/repos/{}{part}",
            endpoint("https://api.github.com"),
            self.repo
        );
        let request = self.client.get(url).header("user-agent", "MergeYard");
        let request = match token {
            Some(token) => request.bearer_auth(token),
            None => request,
        };
        check::reply("GitHub", request).await
    }
    /// Reading a public repository needs no token.
    async fn reads(&self, token: Option<&str>) -> Access {
        match self.get(token, "/pulls?per_page=1").await {
            Ok((200, ..)) => Access::Reads,
            Err(Fail::Unavailable(_)) => Access::Unknown,
            _ => Access::Closed,
        }
    }
    async fn tokens(&self, read: Option<&str>, write: Option<&str>) -> Access {
        let reads = self.reads(read).await;
        let (Access::Reads, Some(write)) = (reads, write) else {
            return reads;
        };
        match self.get(Some(write), "").await {
            Ok((200, headers, repo)) if repo["permissions"]["push"] == true => {
                match check::scopes(&headers) {
                    // Only classic tokens have scopes.
                    Some(scopes) => {
                        let has = |name: &str| scopes.split(',').any(|s| s.trim() == name);
                        if has("repo") || has("public_repo") && repo["private"] == false {
                            Access::Ready
                        } else {
                            Access::Refused
                        }
                    }
                    None => Access::Unconfirmed,
                }
            }
            Err(Fail::Unavailable(_)) => Access::Unknown,
            _ => Access::Refused,
        }
    }
    /// The access without a chosen account.
    async fn usual(&self) -> Access {
        match super::usual(self.repo, super::Access::Publish, 0).await {
            Ok(Some((app, writes))) if app.is_app() => match self.reads(Some(app.token())).await {
                Access::Reads if writes => Access::Ready,
                Access::Reads => Access::Refused,
                other => other,
            },
            Ok(write) => {
                let read = setting(super::READ);
                let write = write.as_ref().map(|(found, _)| found.token());
                self.tokens(read.as_deref(), write).await
            }
            Err(issue) if issue == GITHUB => Access::Unknown,
            Err(_) => Access::Closed,
        }
    }
    async fn account(&self, account: &Account) -> Access {
        self.tokens(Some(&account.read), account.write.as_deref())
            .await
    }
    async fn result(&self, all: &[Account]) -> Value {
        let chosen = all.iter().find(|a| a.has(self.repo));
        let access = match chosen {
            Some(account) => self.account(account).await,
            None => self.usual().await,
        };
        // Someone else that can do more. "" is the default account.
        let mut better: Option<(Access, &str)> = None;
        if access != Access::Unknown && !access.writes() {
            let mut offer = |found: Access, id| {
                let least = better.map_or(access, |(best, _)| best);
                // Two ways to only read are the same.
                if found > least && (found.writes() || access == Access::Closed) {
                    better = Some((found, id));
                }
            };
            if chosen.is_some() {
                offer(self.usual().await, "");
            }
            for account in all.iter().filter(|a| !a.has(self.repo)) {
                offer(self.account(account).await, account.id());
            }
        }
        let app = super::by_app(self.repo).await;
        json!({
            "access":access.name(),"app":app,"better":better.map(|(_, id)| id),"checked":super::now(),
        })
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Check {
    /// Every project if missing.
    repos: Option<Vec<String>>,
}
pub async fn check(State(app): State<App>, Json(input): Json<Check>) -> Result<StatusCode> {
    let mut repos = known(&app.db.0.lock().unwrap())?;
    if let Some(wanted) = input.repos {
        repos.retain(|repo| wanted.contains(repo));
    }
    let all = accounts::load()?;
    let client = Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| Problem::upstream("Could not start the check."))?;
    if let Some(token) = default_token() {
        let request = check::github(&client, &token, "/user");
        if let Ok((200, _, body)) = check::reply("GitHub", request).await
            && let Some(login) = check::name(&body["login"])
        {
            remember(&token, &login, body["id"].as_u64());
        }
    }
    let (client, all) = (&client, &all);
    let found: Vec<_> = stream::iter(repos)
        .map(|repo| async move {
            let everything = tried(all, &repo, true);
            let own = tried(all, &repo, false);
            let look = Look {
                client,
                repo: &repo,
            };
            let result = look.result(all).await;
            let ready = result["access"] == Access::Ready.name();
            (repo, (if ready { own } else { everything }, result))
        })
        .buffer_unordered(6)
        .collect()
        .await;
    // Another choice or token can be saved during the check. Its own result may
    // be here already.
    let all = accounts::load()?;
    let found = found
        .into_iter()
        .filter(|(repo, found)| current(&all, repo, found));
    RESULTS.lock().unwrap().extend(found);
    let db = app.db.0.lock().unwrap();
    db.execute("INSERT INTO events(topic) VALUES('connections')", [])?;
    Ok(StatusCode::NO_CONTENT)
}
fn known(db: &rusqlite::Connection) -> rusqlite::Result<Vec<String>> {
    db.prepare("SELECT repo FROM projects WHERE repo NOT IN(SELECT repo FROM project_sources) ORDER BY repo")?
        .query_map([], |r| r.get(0))?
        .collect()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Choice {
    repos: Vec<String>,
    /// Without one, the App where it is installed and else the default tokens.
    account: Option<String>,
}
pub async fn choose(
    State(app): State<App>,
    Extension(actor): Extension<crate::Access>,
    Json(input): Json<Choice>,
) -> Result<StatusCode> {
    let db = app.db.0.lock().unwrap();
    verify_admin(&db, &actor.device)?;
    let projects = known(&db)?;
    if input.repos.is_empty() || input.repos.iter().any(|repo| !projects.contains(repo)) {
        return Err(Problem::invalid("Choose existing projects."));
    }
    accounts::assign(&db, &actor.device, input.account.as_deref(), &input.repos)?;
    Ok(StatusCode::NO_CONTENT)
}
