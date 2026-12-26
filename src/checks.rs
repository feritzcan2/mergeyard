use crate::{
    review::{GITHUB, Issue, STORAGE, endpoint, request_json, setting},
    store::{Job, Store},
    workflow::{Step, StepKind},
};
use reqwest::Client;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub interval: u32,
    pub timeout: u32,
    #[serde(default)]
    pub account: u32,
    #[serde(default)]
    pub region: String,
}
impl Config {
    pub fn valid(&self, s: &Step) -> bool {
        self.interval > 0
            && self.interval <= self.timeout
            && self.timeout <= 10080
            && match s.agent {
                StepKind::Deployment => {
                    !s.instructions.trim().is_empty() && s.instructions.len() <= 255
                }
                StepKind::Newrelic => {
                    self.account > 0
                        && self.account <= i32::MAX as u32
                        && matches!(self.region.as_str(), "US" | "EU" | "JP")
                        && s.instructions
                            .trim()
                            .to_ascii_uppercase()
                            .starts_with("SELECT ")
                        && !s.instructions.contains(';')
                }
                _ => false,
            }
    }
}
impl Store {
    pub fn merged_branch(&self, id: i64) -> rusqlite::Result<Option<String>> {
        self.0
            .lock()
            .unwrap()
            .query_row("SELECT branch FROM merged WHERE run=?", [id], |r| r.get(0))
            .optional()
    }
    pub fn defer_check(&self, id: i64, interval: u32, reason: &str) -> rusqlite::Result<bool> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        if tx.execute("UPDATE checks SET due=min(deadline,unixepoch()+?*60) WHERE run=? AND deadline>unixepoch()",params![interval,id])?==0{return Ok(false)}
        tx.execute("UPDATE runs SET state='Waiting',updated=unixepoch(), result=?||' Next check at '||(SELECT datetime(due,'unixepoch') FROM checks WHERE run=?)||' UTC.' WHERE id=? AND state IN ('Preparing','Reviewing')",params![reason,id,id])?;
        tx.commit()?;
        Ok(true)
    }
}
pub fn target<'a>(pr: &'a Value, branch: Option<&str>) -> Option<(&'a str, &'a str)> {
    if let Some(b) = branch {
        let sha = pr["merge_commit_sha"].as_str()?;
        (pr["merged"] == true && pr["base"]["ref"] == b).then_some((sha, sha))
    } else {
        Some((pr["head"]["sha"].as_str()?, pr["base"]["sha"].as_str()?))
    }
}
pub async fn evaluate(
    client: &Client,
    job: &Job,
    step: &Step,
    c: &Config,
    sha: &str,
) -> Result<Option<(String, bool)>, Issue> {
    if sha.len() != 40 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(GITHUB);
    }
    if step.agent == StepKind::Deployment {
        let root = format!(
            "{}/repos/{}/deployments",
            endpoint("https://api.github.com"),
            job.repo
        );
        let get = |url: &str| {
            let req = client.get(url);
            if let Some(t) = setting("MERGEYARD_GITHUB_TOKEN") {
                req.bearer_auth(t)
            } else {
                req
            }
        };
        let env = step.instructions.trim();
        let list = request_json(
            get(&root).query(&[("sha", sha), ("environment", env), ("per_page", "1")]),
            GITHUB,
            true,
        )
        .await?;
        let Some(deployment) = list.as_array().ok_or(GITHUB)?.first() else {
            return Ok(None);
        };
        if deployment["sha"] != sha || deployment["environment"] != env {
            return Err(GITHUB);
        }
        let id = deployment["id"].as_u64().ok_or(GITHUB)?;
        let mut latest = None;
        for page in 1..=20 {
            let statuses = request_json(
                get(&format!("{root}/{id}/statuses?per_page=100&page={page}")),
                GITHUB,
                true,
            )
            .await?;
            let rows = statuses.as_array().ok_or(GITHUB)?;
            for row in rows {
                let state = row["state"].as_str().ok_or(GITHUB)?;
                if state == "success" {
                    return Ok(Some((format!("Deployment to {env} succeeded."), true)));
                }
                if latest.is_none() {
                    latest = Some(state.to_owned());
                }
            }
            if rows.len() < 100 {
                return match latest.as_deref() {
                    Some("failure" | "error") => {
                        Ok(Some((format!("Deployment to {env} failed."), false)))
                    }
                    None | Some("inactive" | "pending" | "in_progress" | "queued") => Ok(None),
                    _ => Err(GITHUB),
                };
            }
        }
        return Err((
            "deployment",
            "Could not read the entire deployment history.",
        ));
    }
    let err = (
        "newrelic",
        "New Relic query failed. Check account, region, permissions and a single numeric result named result.",
    );
    let key = setting("MERGEYARD_NEW_RELIC_KEY")
        .ok_or(("newrelic", "Add a New Relic user API key in Connections."))?;
    let root = endpoint(match c.region.as_str() {
        "EU" => "https://api.eu.newrelic.com",
        "JP" => "https://api.jp.newrelic.com",
        "US" => "https://api.newrelic.com",
        _ => return Err(STORAGE),
    });
    let q = json!(step.instructions.replace("{{sha}}", sha));
    let query = format!(
        "{{ actor {{ account(id: {}) {{ nrql(query: {q}) {{ results }} }} }} }}",
        c.account
    );
    let v = request_json(
        client
            .post(format!("{root}/graphql"))
            .header("API-Key", key)
            .json(&json!({"query":query})),
        err,
        true,
    )
    .await?;
    if !v["errors"].is_null() {
        return Err(err);
    }
    let [row] = v["data"]["actor"]["account"]["nrql"]["results"]
        .as_array()
        .ok_or(err)?
        .as_slice()
    else {
        return Err(err);
    };
    let value = row.get("result").ok_or(err)?;
    if value.is_null() {
        return Ok(None);
    }
    let n = value.as_f64().ok_or(err)?;
    Ok((n > 0.).then(|| (format!("New Relic result: {n}"), true)))
}
