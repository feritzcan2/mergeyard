use super::{Store, Trigger, enqueue};
use crate::{github, publication, review::endpoint, workflow::requests};
use reqwest::Client;
use rusqlite::{Result, Transaction, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeSet;

const ACCESS: &str = "Cannot read GitHub issues. Grant Issues read access to the GitHub App and approve the installation change, or give the saved token Issues read access. Check GitHub availability and rate limits.";

#[derive(Deserialize)]
struct Issue {
    id: i64,
    number: i64,
    title: String,
    body: Option<String>,
    user: User,
    labels: Vec<Label>,
    html_url: String,
    state: String,
}
#[derive(Deserialize)]
struct User {
    login: String,
}
#[derive(Deserialize)]
struct Label {
    name: String,
}

impl Issue {
    fn matches(&self, label: &str) -> bool {
        self.state == "open" && self.labels.iter().any(|l| l.name.to_lowercase() == label)
    }
    fn snapshot(&self, t: &Trigger) -> Value {
        let labels: Vec<_> = self.labels.iter().map(|l| &l.name).collect();
        json!({"kind":"issue","triggerId":t.id(),"id":self.id,"number":self.number,"title":self.title,
            "body":self.body.as_deref().unwrap_or_default(),"author":self.user.login,"labels":labels,"url":self.html_url})
    }
}

async fn get(client: &Client, repo: &str, suffix: &str) -> Option<Value> {
    let url = format!(
        "{}/repos/{repo}/issues{suffix}",
        endpoint("https://api.github.com")
    );
    let mut request = client.get(url);
    if let Some(key) = github::credential(repo, github::Access::Read).await.ok()? {
        if key.missing_issues {
            return None;
        }
        request = request.bearer_auth(key.token());
    }
    crate::review::read(request, crate::review::GITHUB)
        .await
        .ok()
}

/// All labels use the same complete list. A failed page never establishes
/// a baseline or gives a later trigger priority over an earlier one.
async fn pages(client: &Client, repo: &str) -> Option<Vec<Issue>> {
    let mut issues = Vec::new();
    for page in 1.. {
        if crate::draining() {
            return None;
        }
        let Value::Array(rows) = get(
            client,
            repo,
            &format!("?state=open&per_page=100&page={page}"),
        )
        .await?
        else {
            return None;
        };
        let last = rows.len() < 100;
        for row in rows {
            if row.get("pull_request").is_none() {
                issues.push(serde_json::from_value(row).ok()?);
            }
        }
        if last {
            return Some(issues);
        }
    }
    None
}

pub(crate) async fn still_matches(
    repo: &str,
    snapshot: &Value,
    label: &str,
) -> std::result::Result<bool, &'static str> {
    let number = snapshot["number"].as_i64().ok_or(ACCESS)?;
    let row = get(&publication::github_client(), repo, &format!("/{number}"))
        .await
        .ok_or(ACCESS)?;
    if row.get("pull_request").is_some() {
        return Ok(false);
    }
    let issue: Issue = serde_json::from_value(row).map_err(|_| ACCESS)?;
    Ok(snapshot["id"] == issue.id && issue.matches(&label.to_lowercase()))
}

fn observe(tx: &Transaction<'_>, repo: &str, triggers: &[Trigger], issues: &[Issue]) -> Result<()> {
    let mut claimed = BTreeSet::new();
    for t in triggers {
        let Trigger::Issue { id, label, .. } = t else {
            continue;
        };
        let label = label.to_lowercase();
        let previous: Option<String> = tx.query_row(
            "SELECT baseline FROM trigger_watch WHERE repo=? AND id=?",
            params![repo, id],
            |r| r.get(0),
        )?;
        let seen: BTreeSet<i64> = previous
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .map_err(|_| rusqlite::Error::InvalidQuery)?
            .unwrap_or_default();
        let mut current = BTreeSet::new();
        for issue in issues.iter().filter(|i| i.matches(&label)) {
            current.insert(issue.id);
            if claimed.insert(issue.id) && previous.is_some() && !seen.contains(&issue.id) {
                enqueue(tx, repo, t, &issue.id.to_string(), &issue.snapshot(t))?;
            }
        }
        if previous.is_none() || current != seen {
            tx.execute(
                "UPDATE trigger_watch SET baseline=? WHERE repo=? AND id=?",
                params![json!(current).to_string(), repo, id],
            )?;
        }
    }
    tx.execute(
        "DELETE FROM problems WHERE repo=? AND code='issues'",
        [repo],
    )?;
    Ok(())
}

pub(crate) async fn poll(db: &Store, client: &Client, repo: &str, policy: i64) -> Result<()> {
    let version = |conn: &rusqlite::Connection| {
        conn.query_row("SELECT max(w.version) FROM workflows w JOIN policies p USING(repo)
        WHERE repo=? AND p.enabled AND p.version=? AND EXISTS(SELECT 1 FROM trigger_watch WHERE repo=w.repo AND due IS NULL)",
        params![repo,policy],|r|r.get::<_,Option<i64>>(0))
    };
    let Some(start) = db.read(version)? else {
        return Ok(());
    };
    let read = tokio::time::timeout(publication::operation_timeout(), pages(client, repo))
        .await
        .ok()
        .flatten();
    if crate::draining() {
        return Ok(());
    }
    let mut db = db.0.lock().unwrap();
    let tx = db.transaction()?;
    if version(&tx)? != Some(start) {
        return Ok(());
    }
    if let Some(issues) = read {
        if let Some((_, flow)) = requests::latest(&tx, repo)? {
            observe(&tx, repo, &flow.triggers, &issues)?;
        }
    } else {
        tx.execute(
            "INSERT OR IGNORE INTO problems(repo,code,detail) VALUES(?,'issues',?)",
            params![repo, ACCESS],
        )?;
    }
    tx.commit()
}
