use crate::{
    review::{GITHUB, Issue, endpoint},
    store::{Job, Store},
    workflow::{Step, StepKind},
};
use reqwest::Client;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub interval: u32,
    pub timeout: u32,
}
impl Config {
    pub fn valid(&self, s: &Step) -> bool {
        self.interval > 0
            && self.interval <= self.timeout
            && self.timeout <= 10080
            && s.kind == StepKind::Deployment
            && !s.instructions.trim().is_empty()
            && s.instructions.len() <= 255
    }
}
impl Store {
    pub fn merged_branch(&self, id: i64) -> rusqlite::Result<Option<String>> {
        self.read(|db| {
            db.query_row("SELECT branch FROM merged WHERE run=?", [id], |r| r.get(0))
                .optional()
        })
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
    sha: &str,
) -> Result<Option<(String, bool)>, Issue> {
    if sha.len() != 40 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(GITHUB);
    }
    let root = format!(
        "{}/repos/{}/deployments",
        endpoint("https://api.github.com"),
        job.repo
    );
    let env = step.instructions.trim();
    let list = crate::github::fetch(
        client
            .get(&root)
            .query(&[("sha", sha), ("environment", env), ("per_page", "1")]),
        &job.repo,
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
        let statuses = crate::github::fetch(
            client.get(format!("{root}/{id}/statuses?per_page=100&page={page}")),
            &job.repo,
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
    Err((
        "deployment",
        "Could not read the entire deployment history.",
    ))
}
