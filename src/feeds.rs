//! Private NuGet feeds. The configuration on a project's default branch names
//! them, so a person only enters the token. Each job gets it in the environment
//! variable that NuGet itself reads. All that MergeYard knows about .NET is in
//! this file.
//! https://learn.microsoft.com/en-us/nuget/consume-packages/consuming-packages-authenticated-feeds
use crate::{
    App,
    changes::{Problem, Result},
    computers::ways,
    connections, github,
    review::endpoint,
    store::Store,
};
use axum::{Json, extract::State, http::StatusCode};
use base64::Engine;
use reqwest::{Client, Url, header::CONTENT_TYPE};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

/// `state` is `missing`, `ok`, `rejected` or `skipped`. `given` is the address
/// that the token was entered for. Another one never gets it.
pub(crate) const TABLES: &str = "CREATE TABLE IF NOT EXISTS project_feeds(repo TEXT NOT NULL REFERENCES projects,name TEXT NOT NULL,url TEXT NOT NULL,state TEXT NOT NULL,given TEXT,PRIMARY KEY(repo,name));";
const EVERY: Duration = Duration::from_secs(600);
/// GitHub answers with at most 7 MB.
const MOST: usize = 10_000_000;

fn variable(feed: &str) -> String {
    format!("NuGetPackageSourceCredentials_{feed}")
}
fn credential(user: &str, token: &str) -> String {
    format!("Username={user};Password={token};ValidAuthenticationTypes=Basic")
}
fn parts(credential: &str) -> Option<(&str, &str)> {
    credential
        .strip_prefix("Username=")?
        .strip_suffix(";ValidAuthenticationTypes=Basic")?
        .split_once(";Password=")
}

#[derive(Clone, Debug, PartialEq)]
struct Feed {
    name: String,
    url: String,
    /// The password that the file itself has, or the variable for it as in
    /// `%TOKEN%`.
    password: Option<String>,
}
struct Tag {
    name: String,
    ends: bool,
    empty: bool,
    values: HashMap<String, String>,
}
/// The tags of a configuration file, which holds nothing else.
fn tags(text: &str) -> Vec<Tag> {
    let mut all = Vec::new();
    let mut rest = text;
    while let Some(at) = rest.find('<') {
        rest = &rest[at + 1..];
        if let Some(comment) = rest.strip_prefix("!--") {
            rest = comment.find("-->").map_or("", |end| &comment[end + 3..]);
            continue;
        }
        let mut quote = None;
        let end = rest.find(|c| match quote {
            Some(q) => {
                if c == q {
                    quote = None;
                }
                false
            }
            None => {
                if c == '"' || c == '\'' {
                    quote = Some(c);
                }
                c == '>'
            }
        });
        let Some(end) = end else { break };
        let tag = &rest[..end];
        rest = &rest[end + 1..];
        let ends = tag.starts_with('/');
        let empty = tag.ends_with('/');
        let tag = tag.trim_matches('/');
        let (name, mut left) = tag.split_once(char::is_whitespace).unwrap_or((tag, ""));
        let mut values = HashMap::new();
        while let Some((key, after)) = left.split_once('=') {
            let after = after.trim_start();
            let Some(quote) = after.chars().next().filter(|c| "\"'".contains(*c)) else {
                break;
            };
            let Some((value, after)) = after[1..].split_once(quote) else {
                break;
            };
            values.insert(key.trim().to_owned(), plain(value));
            left = after;
        }
        all.push(Tag {
            name: name.to_owned(),
            ends,
            empty,
            values,
        });
    }
    all
}
fn plain(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}
fn feeds(text: &str) -> Vec<Feed> {
    let mut found: Vec<Feed> = Vec::new();
    let mut passwords = HashMap::new();
    let mut inside: Vec<String> = Vec::new();
    for tag in tags(text) {
        if tag.ends {
            inside.pop();
            continue;
        }
        let path: Vec<_> = inside.iter().map(String::as_str).collect();
        let value = |key: &str| tag.values.get(key).map(|v| v.trim().to_owned());
        match (&path[..], tag.name.as_str()) {
            (["configuration", "packageSources"], "clear") => found.clear(),
            (["configuration", "packageSources"], "add") => {
                if let (Some(name), Some(url)) = (value("key"), value("value"))
                    && usable(&name, &url)
                {
                    found.retain(|feed| feed.name != name);
                    found.push(Feed {
                        name,
                        url,
                        password: None,
                    });
                }
            }
            (["configuration", "packageSourceCredentials", feed], "add")
                if value("key").is_some_and(|key| key.ends_with("Password")) =>
            {
                // A name that is no name for a tag has its spaces written out.
                let feed = feed.replace("_x0020_", " ");
                passwords.insert(feed, value("value").unwrap_or_default());
            }
            _ => {}
        }
        if !tag.empty && !tag.name.starts_with(['?', '!']) {
            inside.push(tag.name);
        }
    }
    for feed in &mut found {
        feed.password = passwords.remove(&feed.name);
    }
    found
}
/// A token travels only over an encrypted connection.
fn usable(name: &str, url: &str) -> bool {
    let odd = |c: char| c.is_control() || c == '=';
    !name.is_empty()
        && name.len() <= 100
        && !name.contains(odd)
        && url.len() <= 2000
        && Url::parse(url).is_ok_and(|url| {
            url.scheme() == "https" && url.username().is_empty() && url.password().is_none()
        })
}
fn host(url: &str) -> String {
    Url::parse(url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned))
        .unwrap_or_default()
}

fn client() -> Option<Client> {
    Client::builder()
        .user_agent("MergeYard")
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .build()
        .ok()
}
async fn github(client: &Client, repo: &str, part: &str) -> Option<Value> {
    let base = endpoint("https://api.github.com");
    let request = client.get(format!("{base}/repos/{repo}/{part}"));
    let request = github::authorize(request, repo).await.ok()?;
    let mut res = request.send().await.ok()?;
    if !res.status().is_success() {
        return None;
    }
    let mut body = Vec::new();
    while let Some(part) = res.chunk().await.ok()? {
        if body.len() + part.len() > MOST {
            return None;
        }
        body.extend_from_slice(&part);
    }
    serde_json::from_slice(&body).ok()
}
/// The newest commit of the default branch and the feeds that it names. None
/// when GitHub does not tell.
async fn read(
    client: &Client,
    repo: &str,
    known: Option<&(String, Vec<Feed>)>,
) -> Option<(String, Vec<Feed>)> {
    let commit = github(client, repo, "commits/HEAD").await?;
    let sha = commit["sha"].as_str()?.to_owned();
    if let Some(known) = known.filter(|(at, _)| *at == sha) {
        return Some(known.clone());
    }
    let tree = github(client, repo, &format!("git/trees/{sha}?recursive=1")).await?;
    let mut files: Vec<_> = tree["tree"]
        .as_array()?
        .iter()
        .filter(|entry| entry["type"] == "blob" && entry["size"].as_u64() < Some(200_000))
        .filter_map(|entry| Some((entry["path"].as_str()?, entry["sha"].as_str()?)))
        .filter(|(path, _)| {
            let name = path.rsplit('/').next().unwrap_or(path);
            name.eq_ignore_ascii_case("nuget.config")
        })
        .collect();
    files.sort_by_key(|(path, _)| (path.matches('/').count(), *path));
    let mut all: Vec<Feed> = Vec::new();
    for (_, blob) in files.into_iter().take(10) {
        let blob = github(client, repo, &format!("git/blobs/{blob}")).await?;
        let text = blob["content"].as_str()?.replace(['\n', '\r'], "");
        let text = base64::engine::general_purpose::STANDARD
            .decode(text)
            .ok()?;
        for feed in feeds(&String::from_utf8_lossy(&text)) {
            // NuGet knows one token for each name.
            if all.len() < 20 && all.iter().all(|other| other.name != feed.name) {
                all.push(feed);
            }
        }
    }
    Some((sha, all))
}
/// Whether the feed answers. None when it does not say.
async fn opens(client: &Client, url: &str, login: Option<(&str, &str)>) -> Option<bool> {
    let at = Url::parse(url).ok()?;
    let origin = at.origin().ascii_serialization();
    let request = client.get(endpoint(&origin) + &url[origin.len().min(url.len())..]);
    let request = match login {
        Some((user, token)) => request.basic_auth(user, Some(token)),
        None => request,
    };
    let res = request.send().await.ok()?;
    let page = res
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|kind| kind.to_str().ok())
        .is_some_and(|kind| kind.starts_with("text/html"));
    match res.status().as_u16() {
        401 | 403 => Some(false),
        200 if !page => Some(true),
        // Some answer a wrong token with their sign-in page.
        200 | 203 | 302 if login.is_some() => Some(false),
        _ => None,
    }
}

#[derive(Clone, PartialEq)]
struct Row {
    url: String,
    state: String,
    given: Option<String>,
}
fn rows(db: &Connection, repo: &str) -> rusqlite::Result<HashMap<String, Row>> {
    db.prepare_cached("SELECT name,url,state,given FROM project_feeds WHERE repo=?")?
        .query_map([repo], |r| {
            let row = Row {
                url: r.get(1)?,
                state: r.get(2)?,
                given: r.get(3)?,
            };
            Ok((r.get(0)?, row))
        })?
        .collect()
}
fn write(db: &Connection, repo: &str, name: &str, row: &Row) -> rusqlite::Result<usize> {
    db.execute(
        "INSERT INTO project_feeds SELECT repo,?2,?3,?4,?5 FROM projects WHERE repo=?1
         ON CONFLICT(repo,name) DO UPDATE SET url=excluded.url,state=excluded.state,given=excluded.given",
        params![repo, name, row.url, row.state, row.given],
    )
}
/// What is known about one feed after it was asked.
async fn ask(
    client: &Client,
    feed: &Feed,
    old: Option<&Row>,
    values: &ways::Values,
) -> Option<Row> {
    let row = |state: &str, given: Option<&String>| {
        Some(Row {
            url: feed.url.clone(),
            state: state.into(),
            given: given.cloned(),
        })
    };
    let own = feed.password.as_ref().is_some_and(|password| {
        match password.strip_prefix('%').and_then(|p| p.strip_suffix('%')) {
            Some(name) => values.0.contains_key(name),
            None => !password.is_empty(),
        }
    });
    if own {
        return None;
    }
    let old = old.filter(|old| old.url == feed.url);
    let given = old.and_then(|old| old.given.as_ref());
    match values.0.get(&variable(&feed.name)) {
        Some(value) if given.is_some() => match opens(client, &feed.url, parts(value)).await {
            Some(true) => row("ok", given),
            Some(false) => row("rejected", given),
            None => old.cloned(),
        },
        // Somebody entered the variable by hand.
        Some(_) => None,
        _ if old.is_some_and(|old| old.state == "skipped") => old.cloned(),
        _ => match opens(client, &feed.url, None).await {
            Some(true) => None,
            Some(false) => row("missing", None),
            None => old.cloned(),
        },
    }
}
async fn look(
    client: &Client,
    store: &Store,
    repo: &str,
    known: &mut HashMap<String, (String, Vec<Feed>)>,
) -> Option<()> {
    let found = read(client, repo, known.get(repo)).await?;
    known.insert(repo.into(), found.clone());
    let (before, values) = {
        let mut db = store.0.lock().unwrap();
        let tx = db.transaction().ok()?;
        let before = rows(&tx, repo).ok()?;
        // The token was entered for another address.
        for (name, row) in &before {
            let moved = |feed: &Feed| feed.name == *name && feed.url != row.url;
            if row.given.is_some() && found.1.iter().any(moved) {
                ways::put(&tx, repo, &variable(name), None).ok()?;
            }
        }
        tx.commit().ok()?;
        (before, ways::saved(repo)?)
    };
    let mut after = HashMap::new();
    for feed in &found.1 {
        if let Some(row) = ask(client, feed, before.get(&feed.name), &values).await {
            after.insert(feed.name.clone(), row);
        }
    }
    let mut db = store.0.lock().unwrap();
    let tx = db.transaction().ok()?;
    let now = rows(&tx, repo).ok()?;
    let names: std::collections::HashSet<_> = before.keys().chain(after.keys()).collect();
    for name in names {
        // Somebody changed it in the meantime.
        if now.get(name) != before.get(name) {
            continue;
        }
        match after.get(name) {
            Some(row) if now.get(name) != Some(row) => {
                write(&tx, repo, name, row).ok()?;
            }
            None if now.contains_key(name) => {
                tx.execute(
                    "DELETE FROM project_feeds WHERE repo=? AND name=?",
                    [repo, name],
                )
                .ok()?;
            }
            _ => {}
        }
    }
    tx.commit().ok()
}
/// Looks at every project again and again, so a job does not find out by itself
/// that a token has expired. Without a computer no job needs one, and a restored
/// copy asks nobody anything.
pub async fn work(store: Store) {
    // The stand-ins of other tests count every request.
    #[cfg(debug_assertions)]
    if connections::setting("MERGEYARD_FIXTURE_URL").is_some()
        && connections::setting("MERGEYARD_FIXTURE_FEEDS").is_none()
    {
        return crate::supervisor::wait_for_drain().await;
    }
    let Some(client) = client() else { return };
    let mut looked: HashMap<String, Instant> = HashMap::new();
    let mut known = HashMap::new();
    while !crate::draining() {
        let repos = store
            .0
            .lock()
            .unwrap()
            .prepare_cached("SELECT repo FROM projects WHERE EXISTS(SELECT 1 FROM computers WHERE pending=0 AND revoked IS NULL) AND repo NOT IN(SELECT repo FROM project_sources)")
            .and_then(|mut all| {
                all.query_map([], |r| r.get(0))?
                    .collect::<rusqlite::Result<Vec<String>>>()
            })
            .unwrap_or_default();
        looked.retain(|repo, _| repos.contains(repo));
        known.retain(|repo, _| repos.contains(repo));
        for repo in repos {
            if crate::draining() {
                return;
            }
            if looked.get(&repo).is_none_or(|at| at.elapsed() >= EVERY) {
                let _ = look(&client, &store, &repo, &mut known).await;
                looked.insert(repo, Instant::now());
            }
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}
/// A variable that somebody enters by hand needs no question about its feed.
pub(crate) fn by_hand(db: &Connection, repo: &str, name: &str) -> rusqlite::Result<usize> {
    db.execute(
        "DELETE FROM project_feeds WHERE repo=? AND ?=?||name",
        params![repo, name, variable("")],
    )
}
/// Why the jobs of a project wait. A token that nobody entered stops nothing:
/// the computer can have access of its own, and not every job needs packages.
pub(crate) fn refused(db: &Connection, repo: &str) -> rusqlite::Result<Option<String>> {
    let name: Option<String> = db
        .prepare_cached(
            "SELECT name FROM project_feeds WHERE repo=? AND state='rejected' ORDER BY name LIMIT 1",
        )?
        .query_row([repo], |r| r.get(0))
        .optional()?;
    Ok(name.map(|name| {
        format!(
            "The package feed {name} does not accept its token any more. Enter a new one in the project's Runtime."
        )
    }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Change {
    repo: String,
    name: String,
    /// Without one the saved token is removed.
    token: Option<String>,
    user: Option<String>,
    /// The jobs have access without a token.
    #[serde(default)]
    skip: bool,
}
pub async fn change(State(app): State<App>, Json(input): Json<Change>) -> Result<StatusCode> {
    let Change {
        repo, name, token, ..
    } = &input;
    let find = |db: &Connection| {
        rows(db, repo)?
            .remove(name)
            .ok_or_else(|| Problem::conflict("This project does not use this feed any more."))
    };
    let mut row = find(&app.db.0.lock().unwrap())?;
    let before = row.clone();
    let value = match token {
        Some(token) => {
            let user = input.user.as_deref().unwrap_or("mergeyard");
            let odd = user.contains([';', ':']);
            if odd || !connections::valid(Some(user)) || !connections::valid(Some(token)) {
                return Err(Problem::invalid(
                    "The token or the user name contains spaces or unsupported characters.",
                ));
            }
            let at = host(&row.url);
            let client = client().ok_or_else(|| Problem::upstream("Could not start the check."))?;
            match opens(&client, &row.url, Some((user, token))).await {
                Some(true) => {}
                Some(false) => {
                    return Err(Problem::unprocessable(format!(
                        "{at} does not accept this token. Check that it is complete, can read packages and has not expired."
                    )));
                }
                None => {
                    return Err(Problem::upstream(format!(
                        "Could not reach {at}. Check the network and try again."
                    )));
                }
            }
            row.state = "ok".into();
            row.given = Some(row.url.clone());
            Some(credential(user, token))
        }
        None => {
            row.state = if input.skip { "skipped" } else { "missing" }.into();
            row.given = None;
            None
        }
    };
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    // The token was tried at this address and belongs to no other.
    if find(&tx)?.url != before.url {
        return Err(Problem::conflict(
            "The address of this feed has just changed. Look at it and try again.",
        ));
    }
    write(&tx, repo, name, &row)?;
    ways::put(&tx, repo, &variable(name), value)?;
    tx.commit()?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_configuration_names_its_feeds() {
        let text = r#"<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources>
    <add key="Gone" value="https://gone.example/index.json" />
    <clear />
    <!-- <add key="Old" value="https://old.example/index.json" /> -->
    <add key="nuget.org" value="https://api.nuget.org/v3/index.json" protocolVersion="3" />
    <add value='https://feed.example/a?x=1&amp;y=2' key='Own > feed'></add>
    <add key="Plain" value="http://feed.example/index.json" />
    <add key="Folder" value="./packages" />
    <add key="In" value="https://user:pass@feed.example/index.json" />
    <add key="My feed" value="https://feed.example/b" />
  </packageSources>
  <packageSourceMapping>
    <packageSource key="nuget.org"><package pattern="*" /></packageSource>
  </packageSourceMapping>
  <packageSourceCredentials>
    <My_x0020_feed>
      <add key="Username" value="x" />
      <add key="ClearTextPassword" value="%FEED%" />
    </My_x0020_feed>
  </packageSourceCredentials>
</configuration>"#;
        let feed = |name: &str, url: &str, password: Option<&str>| Feed {
            name: name.into(),
            url: url.into(),
            password: password.map(Into::into),
        };
        assert_eq!(
            feeds(text),
            [
                feed("nuget.org", "https://api.nuget.org/v3/index.json", None),
                feed("Own > feed", "https://feed.example/a?x=1&y=2", None),
                feed("My feed", "https://feed.example/b", Some("%FEED%")),
            ]
        );
        for broken in ["", "<", "<add key=\"a", "<a b=c>", "</a></b><c", "<!--"] {
            assert_eq!(feeds(broken), []);
        }
    }

    #[test]
    fn a_credential_is_read_as_it_was_written() {
        let text = credential("me", "a;Password=b");
        assert_eq!(parts(&text), Some(("me", "a;Password=b")));
        assert_eq!(parts("something else"), None);
    }
}
