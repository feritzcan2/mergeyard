use super::{Store, Trigger, enqueue};
use crate::{github, publication, review::endpoint, workflow::requests};
use reqwest::Client;
use rusqlite::{Result, Transaction, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub(super) const MISSING: &str = "Give the GitHub App Issues read access in its settings on GitHub, then approve the change on the installation.";
const ACCESS: &str = "GitHub did not answer or refused the issue request. Check GitHub availability, rate limits and Issues read access for the repository or saved token.";
type Read<T> = std::result::Result<T, &'static str>;

#[derive(Deserialize)]
struct Issue {
    id: i64,
    number: i64,
    title: String,
    body: Option<String>,
    user: Option<User>,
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
            "body":self.body.as_deref().unwrap_or_default(),"author":self.user.as_ref().map_or("", |u| u.login.as_str()),"labels":labels,"url":self.html_url})
    }
}

async fn get(repo: &str, mut request: reqwest::RequestBuilder) -> Read<Value> {
    if let Some(key) = github::credential(repo, github::Access::Read)
        .await
        .map_err(|_| ACCESS)?
    {
        if key.missing_issues {
            return Err(MISSING);
        }
        request = request.bearer_auth(key.token());
    }
    crate::review::read(request, crate::review::GITHUB)
        .await
        .map_err(|_| ACCESS)
}

fn url(repo: &str) -> String {
    format!("{}/repos/{repo}/issues", endpoint("https://api.github.com"))
}

/// Finish all labels before recording any. One issue can appear on several
/// pages, but trigger order, not page order, decides who starts it.
async fn pages(client: &Client, repo: &str, triggers: &[Trigger]) -> Read<Vec<Issue>> {
    let mut issues = BTreeMap::new();
    for t in triggers {
        let Trigger::Issue { label, .. } = t else {
            continue;
        };
        for page in 1.. {
            if crate::draining() {
                return Err(ACCESS);
            }
            let request = client.get(url(repo)).query(&[
                ("state", "open"),
                ("labels", label.as_str()),
                ("per_page", "100"),
                ("page", &page.to_string()),
            ]);
            let Value::Array(rows) = get(repo, request).await? else {
                return Err(ACCESS);
            };
            let last = rows.len() < 100;
            for row in rows {
                if row.get("pull_request").is_none() {
                    let issue: Issue = serde_json::from_value(row).map_err(|_| ACCESS)?;
                    issues.insert(issue.id, issue);
                }
            }
            if last {
                break;
            }
        }
    }
    Ok(issues.into_values().collect())
}

pub(crate) async fn current(repo: &str, snapshot: &Value, t: &Trigger) -> Read<Option<Value>> {
    let Trigger::Issue { label, .. } = t else {
        return Err(ACCESS);
    };
    let number = snapshot["number"].as_i64().ok_or(ACCESS)?;
    let request = publication::github_client().get(format!("{}/{number}", url(repo)));
    let row = get(repo, request).await?;
    if row.get("pull_request").is_some() {
        return Ok(None);
    }
    let issue: Issue = serde_json::from_value(row).map_err(|_| ACCESS)?;
    Ok(
        (snapshot["id"] == issue.id && issue.matches(&label.to_lowercase()))
            .then(|| issue.snapshot(t)),
    )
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
    Ok(())
}

pub(crate) async fn poll(db: &Store, client: &Client, repo: &str, policy: i64) -> Result<()> {
    let version = |conn: &rusqlite::Connection| {
        conn.query_row("SELECT max(w.version) FROM workflows w JOIN policies p USING(repo)
        WHERE repo=? AND p.enabled AND p.version=? AND EXISTS(SELECT 1 FROM trigger_watch WHERE repo=w.repo AND due IS NULL)",
        params![repo,policy],|r|r.get::<_,Option<i64>>(0))
    };
    let Some((start, flow)) = db.read(|conn| {
        if version(conn)?.is_none() {
            return Ok(None);
        }
        requests::latest(conn, repo)
    })?
    else {
        return Ok(());
    };
    let read = tokio::time::timeout(
        publication::operation_timeout(),
        pages(client, repo, &flow.triggers),
    )
    .await
    .unwrap_or(Err(ACCESS));
    if crate::draining() {
        return Ok(());
    }
    let mut db = db.0.lock().unwrap();
    let tx = db.transaction()?;
    if version(&tx)? != Some(start) {
        return Ok(());
    }
    let changed = match read {
        Ok(issues) => {
            observe(&tx, repo, &flow.triggers, &issues)?;
            tx.execute("DELETE FROM problems WHERE repo=? AND code='issues'", [repo])?
        }
        Err(reason) => tx.execute(
                "INSERT INTO problems(repo,code,detail) VALUES(?,'issues',?)
                ON CONFLICT(repo,code) DO UPDATE SET detail=excluded.detail WHERE detail<>excluded.detail",
                params![repo, reason],
            )?,
    };
    // The issue lane shows access alongside the saved workflow.
    if changed != 0 {
        tx.execute("INSERT INTO events(topic) VALUES('projects')", [])?;
    }
    tx.commit()
}
