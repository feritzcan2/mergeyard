use crate::{
    github::{Access, credential},
    review::{GITHUB, endpoint, read, setting},
    store::Store,
};
use futures_util::{FutureExt, StreamExt, stream::FuturesUnordered};
use reqwest::Client;
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    panic::{AssertUnwindSafe, resume_unwind},
    sync::Mutex,
    time::Duration,
};
use tokio::{
    sync::oneshot,
    time::{Instant, MissedTickBehavior},
};
type Result<T> = rusqlite::Result<T>;
#[derive(serde::Deserialize)]
pub struct Policy {
    pub repo: String,
    pub watch: bool,
    pub publish: bool,
}
#[derive(Debug)]
struct Effect {
    sender: Option<u64>,
    run: i64,
    repo: String,
    number: u32,
    sha: String,
    base: String,
    text: String,
    marker: String,
    state: String,
}
struct Project {
    repo: String,
    poll_version: Option<i64>,
    publication_run: Option<i64>,
}
struct NextPoll {
    version: i64,
    due: Instant,
    first: usize,
}

impl Store {
    pub fn policy(&self, p: &Policy) -> crate::changes::Result<bool> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let out = Self::policy_in(&tx, p)?;
        if out {
            tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
            tx.commit()?;
        }
        Ok(out)
    }
    pub(crate) fn policy_in(
        tx: &rusqlite::Transaction<'_>,
        p: &Policy,
    ) -> crate::changes::Result<bool> {
        if p.watch {
            let Some(body) = tx
                .query_row(
                    "SELECT body FROM workflows WHERE repo=? ORDER BY version DESC LIMIT 1",
                    [&p.repo],
                    |r| r.get(0),
                )
                .optional()?
            else {
                return Ok(false);
            };
            crate::workflow::decode(body)?.check_monitoring(&p.repo)?;
        }
        if tx.execute(
            "UPDATE projects SET publish=? WHERE repo=?",
            params![p.publish, p.repo],
        )? != 1
        {
            return Ok(false);
        }
        tx.execute("INSERT INTO policies(repo,enabled) VALUES(?,?) ON CONFLICT(repo) DO UPDATE SET enabled=excluded.enabled,seeded=CASE WHEN enabled=excluded.enabled THEN seeded ELSE 0 END,version=version+1,error=NULL",params![p.repo,p.watch])?;
        crate::workflow::sync_trigger(tx, &p.repo)?;
        // A change to PR publishing cannot grant merged jobs publication rights.
        if p.watch {
            tx.execute("UPDATE automatic SET version=(SELECT version FROM policies WHERE repo=?1),publish=0 WHERE run IN(SELECT id FROM runs JOIN merged ON run=id WHERE repo=?1 AND state IN ('Queued','Preparing','Reviewing','Awaiting approval','Waiting','Trial ready','Blocked','Interrupted')) AND version=(SELECT version-1 FROM policies WHERE repo=?1)",[&p.repo])?;
        }
        tx.execute("UPDATE runs SET state='Superseded' WHERE repo=? AND id IN (SELECT run FROM automatic) AND (?=0 OR id NOT IN(SELECT run FROM merged)) AND state IN ('Queued','Preparing','Reviewing','Awaiting approval','Waiting','Trial ready')",params![p.repo,p.watch])?;
        Ok(true)
    }
    pub fn decide(&self, id: i64, decision: &str, device: &str) -> Result<bool> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let out = Self::decide_in(&tx, id, decision, device)?;
        if out {
            tx.commit()?;
        }
        Ok(out)
    }
    pub(crate) fn decide_in(
        tx: &rusqlite::Transaction<'_>,
        id: i64,
        decision: &str,
        device: &str,
    ) -> rusqlite::Result<bool> {
        if !crate::workflow::local_watch::can_decide(tx, id, device)? {
            return Ok(false);
        }
        let manual = crate::workflow::manual::owner(tx, id)?;
        if let Some(owner) = &manual
            && (decision != "resume"
                || device != owner
                || crate::changes::verify_admin(tx, device).is_err())
        {
            return Ok(false);
        }
        if let Some(binding) = crate::subscriptions::Binding::read(tx, id)?
            && ((manual.is_none()
                && decision != "retry-assignment"
                && !(decision == "resume"
                    && crate::workflow::local_watch::matches(tx, id, &binding)?))
                || !binding.available(tx, device))
        {
            return Ok(false);
        }
        let count=match decision{
           "resume" if manual.is_some()=>tx.execute("UPDATE runs SET state='Queued',result=NULL,updated=unixepoch()
                WHERE id=? AND state IN ('Interrupted','Blocked') AND sha IS NOT NULL
                  AND EXISTS(SELECT 1 FROM bindings WHERE run=id AND answer IS NULL)", [id])?,
           "retry-assignment"=>tx.execute("UPDATE runs SET state='Queued',result=NULL,sha=NULL,updated=unixepoch() WHERE id=? AND id IN(SELECT run FROM assignments) AND state IN ('Interrupted','Blocked')",[id])?,
           "notice-confirm"|"notice-dismiss"=>{
             let confirmed=decision=="notice-confirm";
             let n=tx.execute("UPDATE runs SET state=?,result=? WHERE id=? AND state='Uncertain' AND id IN(SELECT run FROM notices)",params![if confirmed{"Done"}else{"Cancelled"},if confirmed{"Slack delivery confirmed by administrator."}else{"Administrator closed uncertain Slack delivery."},id])?;
             if confirmed && n==1 {tx.execute("UPDATE bindings SET answer=1 WHERE run=?",[id])?;}
             n
           },
           "delivered"=>tx.execute("UPDATE effects SET state='Confirmed' WHERE run=? AND state='Uncertain'",[id])?,
           "retry"=>tx.execute("UPDATE effects SET state=CASE state WHEN 'Uncertain' THEN 'Recheck' ELSE 'Pending' END WHERE run=? AND state IN ('Uncertain','Failed')",[id])?,
           "lookup"|"abandon"|"retry-proposal"=>{
               let lookup=decision!="abandon";
               let n=tx.execute("UPDATE proposals SET stage=? WHERE run=? AND stage='Check'",params![if decision=="retry-proposal"{"Retry"}else if lookup{"Lookup"}else{"Abandoned"},id])?;
               if n==1{tx.execute("UPDATE runs SET state=?,result=? WHERE id=?",params![if lookup{"Publishing"}else{"Cancelled"},if lookup{"Checking GitHub"}else{"Tracking stopped by administrator."},id])?;}
               n
           },
           "resume"=>tx.execute("UPDATE runs SET state='Queued',result=NULL WHERE id=? AND id NOT IN(SELECT run FROM proposals) AND id NOT IN(SELECT fork FROM parallel_branches) AND state IN ('Blocked','Interrupted') AND (id NOT IN (SELECT run FROM commands) OR EXISTS(SELECT 1 FROM runners WHERE repo=runs.repo AND state IN ('Stopped','Ready','Busy'))) AND EXISTS (SELECT 1 FROM automatic a JOIN policies p ON p.repo=runs.repo WHERE a.run=runs.id AND p.enabled AND p.version=a.version)",[id])?,
           _=>0,
        };
        if count == 0 {
            return Ok(false);
        }
        tx.execute(
            "INSERT INTO decisions(run,decision) VALUES(?,?)",
            params![id, decision],
        )?;
        tx.execute("DELETE FROM problems WHERE run=?", [id])?;
        tx.execute("INSERT INTO events(run) VALUES(?)", [id])?;
        Ok(true)
    }
    // Load only IDs. One turn can deliver the oldest pending review or
    // draft, then poll. Recovery must also work with monitoring disabled.
    fn publication_projects(&self) -> Result<Vec<Project>> {
        let db = self.0.lock().unwrap();
        db.prepare(&format!(
            "SELECT repo,max(version),min(run) FROM (
            SELECT repo,version,NULL AS run FROM policies
              WHERE enabled AND EXISTS(SELECT 1 FROM workflows WHERE repo=policies.repo)
            UNION ALL SELECT r.repo,NULL,e.run FROM effects e JOIN runs r ON r.id=e.run JOIN automatic USING(run)
              WHERE e.state IN ('Pending','Sending','Recheck')
            UNION ALL SELECT repo,NULL,run FROM proposals JOIN automatic USING(run) JOIN drafts USING(run)
              WHERE stage IN ('Pending','Commit','Ref','Pull','Lookup','Retry')
            UNION ALL SELECT r.repo,NULL,r.id {}
          ) GROUP BY repo ORDER BY repo",
            crate::proposal::AUTOMATIC
        ))?
        .query_map([], |r| {
            Ok(Project {
                repo: r.get(0)?,
                poll_version: r.get(1)?,
                publication_run: r.get(2)?,
            })
        })?
        .collect()
    }
    fn merge_windows(&self, repo: &str, version: i64) -> Result<Option<Vec<Window>>> {
        let db = self.0.lock().unwrap();
        if !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM policies WHERE repo=? AND enabled AND version=?)",
            params![repo, version],
            |r| r.get::<_, bool>(0),
        )? {
            return Ok(None);
        }
        db.prepare(
            "SELECT branch,strftime('%Y-%m-%dT%H:%M:%SZ',since,'unixepoch')
             FROM merge_watch WHERE repo=? ORDER BY branch",
        )?
        .query_map([repo], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<_>>()
        .map(Some)
    }
    fn observe(&self, repo: &str, version: i64, poll: Poll) -> Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let Some((seeded,publish))=tx.query_row("SELECT seeded,publish FROM policies JOIN projects USING(repo) WHERE repo=? AND enabled AND version=?",params![repo,version],|r|Ok((r.get::<_,bool>(0)?,r.get::<_,bool>(1)?))).optional()? else{return Ok(())};
        use crate::workflow::local_watch::{self, Status};
        let mut watch = local_watch::status(&tx, repo)?;
        if matches!(watch, Status::Paused) {
            // A resumed subscription must not consume a backlog of old PRs.
            tx.execute("UPDATE policies SET seeded=0,error=? WHERE repo=? AND (seeded OR error IS NOT ?1)",params!["Local monitoring paused. The Claude sign-in it was started with has ended. Switch Automation to Manual, then start it again. It continues with new commits only.",repo])?;
            return tx.commit();
        }
        let error = if !poll.complete() {
            Some("Cannot sync pull requests. Check GitHub access.")
        } else if matches!(watch, Status::Local { remaining: Some(0) }) {
            Some("Daily workflow limit reached. New commits can start runs after midnight UTC.")
        } else {
            None
        };
        if tx.execute(
            "UPDATE policies SET error=? WHERE repo=? AND error IS NOT ?",
            params![error, repo, error],
        )? > 0
        {
            tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
        }
        let opened = poll.open.is_some();
        if opened || !poll.closed.is_empty() {
            let prs = poll.open.unwrap_or_default();
            let mut closed = Vec::new();
            for ((branch, since), items) in &poll.closed {
                // A failed read or concurrent trigger removal affects only this branch.
                let Some(items) = items else { continue };
                if tx.execute("UPDATE merge_watch SET since=max(since,unixepoch()-600) WHERE repo=? AND branch=? AND since=unixepoch(?)",params![repo,branch,since])?==0 {
                    continue;
                }
                for item in items {
                    if item["base"]["ref"] == *branch
                        && item["merged_at"]
                            .as_str()
                            .is_some_and(|t| t >= since.as_str())
                    {
                        closed.push((item, Some(branch)));
                    }
                }
            }
            let open_enabled=tx.query_row("SELECT json_extract(body,'$.entry')<>'' FROM workflows WHERE repo=? ORDER BY version DESC LIMIT 1",[repo],|r|r.get::<_,bool>(0)).optional()?.unwrap_or(false);
            let (revision,excluded)=tx.query_row("SELECT revision,excluded FROM scopes WHERE repo=? ORDER BY revision DESC LIMIT 1",[repo],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?))).optional()?.unwrap_or((1,String::new()));
            // Only a complete, successful open-PR poll may retire pending results.
            // Post-merge runs use a different trigger and keep their own lifetime.
            let open: Option<Vec<u64>> = prs.iter().map(|pr| pr["number"].as_u64()).collect();
            if opened && let Some(open) = open {
                tx.execute("UPDATE runs SET state='Superseded',updated=unixepoch(),result='Pull request is no longer open.'
                    WHERE repo=? AND state IN ('Trial ready','Awaiting approval','Waiting') AND id IN(SELECT run FROM automatic) AND id NOT IN(SELECT run FROM merged)
                    AND number>0 AND number NOT IN (SELECT value FROM json_each(?))",
                    params![repo,serde_json::json!(open).to_string()])?;
            }
            for (pr, branch) in prs.iter().map(|p| (p, None)).chain(closed) {
                let (Some(n), Some(sha), Some(base)) = (
                    pr["number"].as_u64(),
                    pr["head"]["sha"].as_str(),
                    pr["base"]["sha"].as_str(),
                ) else {
                    continue;
                };
                let trusted = (!matches!(watch, Status::Local { .. })
                    || (branch.is_none()
                        && i64::try_from(n).is_ok_and(|number| {
                            crate::workflow::manual::eligible(pr, repo, number)
                        })))
                    && pr["draft"] != true
                    && pr["head"]["repo"]["full_name"]
                        .as_str()
                        .is_some_and(|s| s.eq_ignore_ascii_case(repo));
                if branch.is_none() {
                    // This includes base changes on an already observed head.
                    tx.execute("UPDATE runs SET state='Superseded',result='Parallel review target changed.',updated=unixepoch()
                        WHERE repo=? AND number=? AND state='Waiting' AND id IN(SELECT fork FROM parallel_branches)
                        AND id NOT IN(SELECT run FROM merged)
                        AND (NOT ? OR sha<>? OR EXISTS(SELECT 1 FROM automatic WHERE run=id AND base<>?))",
                        params![repo,n,trusted,sha,base])?;
                }
                if !trusted {
                    continue;
                }
                if tx.query_row("SELECT EXISTS(SELECT 1 FROM proposals WHERE repo=? AND (branch=? OR (tip=? AND (target<>?2 OR remote IS NOT NULL)) OR remote=?))",params![repo,pr["head"]["ref"].as_str(),sha,n],|r|r.get::<_,bool>(0))?{continue}
                let (sha, base) = if branch.is_some() {
                    let Some(tip) = pr["merge_commit_sha"]
                        .as_str()
                        .filter(|v| v.len() == 40 && v.bytes().all(|b| b.is_ascii_hexdigit()))
                    else {
                        continue;
                    };
                    if tx.execute(
                        "INSERT OR IGNORE INTO merge_seen VALUES(?,?,?)",
                        params![repo, n, tip],
                    )? == 0
                    {
                        continue;
                    }
                    (tip, tip)
                } else {
                    if tx.execute(
                        "INSERT OR IGNORE INTO seen VALUES(?,?,?)",
                        params![repo, n, sha],
                    )? == 0
                        || !seeded
                        || !open_enabled
                    {
                        continue;
                    }
                    tx.execute("UPDATE runs SET state='Superseded',result='Newer commit received.' WHERE repo=? AND number=? AND sha<>? AND state IN ('Awaiting approval','Waiting','Trial ready') AND id NOT IN (SELECT run FROM merged)",params![repo,n,sha])?;
                    (sha, base)
                };
                let author = pr["user"]["login"].as_str().unwrap_or_default();
                if !excluded.is_empty()
                    && (author.is_empty()
                        || excluded
                            .split(',')
                            .any(|name| name.eq_ignore_ascii_case(author)))
                {
                    continue;
                }
                if !watch.take_start(&tx, repo)? {
                    continue;
                }
                tx.execute("INSERT INTO runs(repo,number,request,state,sha,title) VALUES(?,?,?,'Queued',?,?)",params![repo,n,uuid::Uuid::new_v4().to_string(),sha,pr["title"].as_str()])?;
                let id = tx.last_insert_rowid();
                tx.execute(
                    "INSERT INTO run_scope(run,revision,author) VALUES(?,?,?)",
                    params![id, revision, author],
                )?;
                tx.execute(
                    "INSERT INTO automatic(run,base,version,publish) VALUES(?,?,?,?)",
                    params![id, base, version, publish && branch.is_none()],
                )?;
                if let Some(branch) = branch {
                    tx.execute("INSERT INTO merged VALUES(?,?)", params![id, branch])?;
                }
                crate::workflow::begin(&tx, id, repo)?;
            }
            if error.is_none() {
                tx.execute("INSERT INTO github_sync VALUES(?,unixepoch()) ON CONFLICT(repo) DO UPDATE SET success=excluded.success",[repo])?;
            }
            if opened {
                tx.execute("UPDATE policies SET seeded=1 WHERE repo=?", [repo])?;
            }
        }
        if !seeded && error.is_none() {
            tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
        }
        tx.commit()
    }
    fn review_effect(&self, run: i64) -> Result<Option<Effect>> {
        let db = self.0.lock().unwrap();
        db.query_row(
            "SELECT run,repo,number,sha,base,result,marker,e.state,(SELECT actor FROM senders WHERE run=e.run)
              FROM effects e JOIN runs r ON r.id=run JOIN automatic USING(run)
              WHERE e.run=? AND e.state IN ('Pending','Sending','Recheck')",
            [run],
            |r| Ok(Effect {
                run:r.get(0)?, repo:r.get(1)?, number:r.get(2)?, sha:r.get(3)?,
                base:r.get(4)?, text:r.get(5)?, marker:r.get(6)?, state:r.get(7)?,
                sender:r.get(8)?,
            }),
        ).optional()
    }
    fn sending(&self, id: i64, actor: u64) -> Result<bool> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        if tx.execute("UPDATE effects SET state='Sending' WHERE run=? AND state='Pending' AND EXISTS (SELECT 1 FROM automatic a JOIN runs r ON r.id=a.run JOIN projects p USING(repo) JOIN policies w USING(repo) WHERE a.run=? AND a.publish AND p.publish AND w.enabled AND a.version=w.version)",params![id,id])?==0{return Ok(false)}
        tx.execute(
            "INSERT OR REPLACE INTO senders(run,actor) VALUES(?,?)",
            params![id, actor],
        )?;
        tx.commit()?;
        Ok(true)
    }
    fn settle(&self, id: i64, state: &str, remote: Option<u64>) -> Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        tx.execute(
            "UPDATE effects SET state=?,remote=? WHERE run=?",
            params![state, remote, id],
        )?;
        if state == "Uncertain" || state == "Failed" {
            tx.execute("INSERT OR REPLACE INTO problems(repo,code,detail,run) SELECT repo,'publication-'||id,?,id FROM runs WHERE id=?",params![if state=="Uncertain"{"Comment delivery is uncertain. Check the PR before taking action."}else{"GitHub could not accept this review. Check PR permissions before retrying."},id])?;
        }
        tx.execute("INSERT INTO events(run) VALUES(?)", [id])?;
        tx.commit()
    }

    // Rely on durable intent, not the failed future's in-memory progress.
    // A panic after a successful commit must leave that receipt untouched.
    fn interrupted_delivery(&self, run: i64) -> Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let effect = tx.query_row(
            "UPDATE effects SET state=CASE state WHEN 'Pending' THEN 'Failed' ELSE 'Uncertain' END
             WHERE run=? AND state IN ('Pending','Sending','Recheck') RETURNING state",
            [run], |r|r.get::<_,String>(0)
        ).optional()?;
        let (prefix, detail) = if let Some(state) = effect {
            tx.execute("INSERT INTO events(run) VALUES(?)", [run])?;
            let detail = if state == "Failed" {
                "Review delivery stopped before sending. Retry the review."
            } else {
                "Review delivery was interrupted. Check the PR before retrying."
            };
            ("publication-", detail)
        } else if tx.execute(
            "UPDATE proposals SET stage='Check' WHERE run=?
             AND stage IN ('Pending','Commit','Ref','Pull','Lookup','Retry')",
            [run],
        )? == 1
        {
            let detail = "Draft PR delivery was interrupted. Check GitHub before retrying.";
            tx.execute(
                "UPDATE runs SET state='Blocked',result=?,updated=unixepoch() WHERE id=?",
                params![detail, run],
            )?;
            ("proposal-", detail)
        } else {
            return Ok(());
        };
        tx.execute(
            "INSERT OR REPLACE INTO problems(repo,code,detail,run) SELECT repo,?||id,?,id FROM runs WHERE id=?",
            params![prefix, detail, run],
        )?;
        tx.commit()
    }
}
fn safe_body(text: &str) -> String {
    text.chars()
        .take(12000)
        .map(|c| match c {
            '#' => '＃',
            ':' => '：',
            '@' => '＠',
            '`' => 'ˋ',
            '~' => '～',
            '<' => '＜',
            '>' => '＞',
            '[' => '［',
            ']' => '］',
            _ => c,
        })
        .collect()
}
async fn publish(client: &Client, db: &Store, e: Effect) -> Result<()> {
    let uncertain = e.state != "Pending";
    let Ok(Some(credential)) = credential(&e.repo, Access::Publish).await else {
        return db.settle(e.run, if uncertain { "Uncertain" } else { "Failed" }, None);
    };
    let token = credential.token();
    let url = format!("{}/repos/{}", endpoint("https://api.github.com"), e.repo);
    let comments = format!("{url}/pulls/{}/reviews", e.number);
    if uncertain {
        let history = read(
            client
                .get(format!("{comments}?per_page=100"))
                .bearer_auth(token),
            GITHUB,
        )
        .await;
        if let Ok(history) = history
            && let Some(items) = history.as_array()
        {
            let ids = items
                .iter()
                .filter(|c| {
                    e.sender.is_none_or(|uid| c["user"]["id"] == uid)
                        && c["body"].as_str().is_some_and(|b| b.ends_with(&e.marker))
                })
                .filter_map(|c| c["id"].as_u64())
                .collect::<Vec<_>>();
            if ids.is_empty() && items.len() < 100 && e.state == "Recheck" && e.sender.is_some() {
                return db.settle(e.run, "Pending", None);
            }
            if ids.len() == 1 {
                return db.settle(e.run, "Published", Some(ids[0]));
            }
        }
        return db.settle(e.run, "Uncertain", None);
    }
    let actor = read(
        client
            .get(format!(
                "{}{}",
                endpoint("https://api.github.com"),
                credential.account()
            ))
            .bearer_auth(token),
        GITHUB,
    )
    .await;
    let Some(sender) = actor.ok().and_then(|v| v["id"].as_u64()) else {
        return db.settle(e.run, "Failed", None);
    };
    let mut latest = None;
    for delay in [0, 1, 3] {
        tokio::time::sleep(Duration::from_secs(delay)).await;
        if crate::draining() {
            return Ok(());
        }
        latest = read(
            client
                .get(format!("{url}/pulls/{}", e.number))
                .bearer_auth(token),
            GITHUB,
        )
        .await
        .ok();
        if latest.is_some() {
            break;
        }
    }
    let Some(pr) = latest else {
        return db.settle(e.run, "Failed", None);
    };
    if crate::draining() {
        return Ok(());
    }
    if pr["state"] != "open"
        || pr["draft"] == true
        || pr["head"]["sha"] != e.sha
        || pr["base"]["sha"] != e.base
        || !db.sending(e.run, sender)?
    {
        return db.settle(e.run, "Skipped", None);
    }
    let body = format!(
        "MergeYard review for {}\n\n{}\n\n{}",
        e.sha,
        safe_body(&e.text),
        e.marker
    );
    if let Ok(response) = client
        .post(comments)
        .bearer_auth(token)
        .json(&json!({"body":body,"event":"COMMENT","commit_id":e.sha}))
        .send()
        .await
    {
        if matches!(response.status().as_u16(), 401 | 403 | 404 | 422 | 429) {
            db.settle(e.run, "Failed", None)?;
        } else if response.status().is_success()
            && let Ok(result) = response.json::<Value>().await
            && let Some(id) = result["id"].as_u64()
        {
            db.settle(e.run, "Published", Some(id))?;
        }
    }
    Ok(())
}
type Window = (String, String);
struct Poll {
    open: Option<Vec<Value>>,
    closed: Vec<(Window, Option<Vec<Value>>)>,
}
impl Poll {
    fn complete(&self) -> bool {
        self.open.is_some() && self.closed.iter().all(|(_, items)| items.is_some())
    }
}
pub(crate) fn operation_timeout() -> Duration {
    #[cfg(debug_assertions)]
    if setting("MERGEYARD_FIXTURE_URL").is_some_and(|url| url.starts_with("http://127.0.0.1:"))
        && let Some(ms) =
            setting("MERGEYARD_FIXTURE_GITHUB_TIMEOUT_MS").and_then(|v| v.parse().ok())
    {
        return Duration::from_millis(ms);
    }
    Duration::from_secs(120)
}
async fn poll(client: &Client, repo: &str, windows: Vec<Window>, first: usize) -> Poll {
    // Rotate the first read across open PRs and all merge windows. A slow
    // source cannot consume every scan, and partial pages never move a cursor.
    let deadline = Instant::now() + operation_timeout();
    let mut result = Poll {
        open: None,
        closed: windows.into_iter().map(|w| (w, None)).collect(),
    };
    let count = result.closed.len() + 1;
    for offset in 0..count {
        match (first + offset) % count {
            0 => result.open = pages(client, repo, None, deadline).await,
            i => {
                let (window, changes) = &mut result.closed[i - 1];
                *changes = pages(client, repo, Some(window), deadline).await;
            }
        }
    }
    result
}
async fn pages(
    client: &Client,
    repo: &str,
    window: Option<&(String, String)>,
    deadline: Instant,
) -> Option<Vec<Value>> {
    let mut list = vec![];
    for page in 1..=20 {
        if crate::draining() || Instant::now() >= deadline {
            return None;
        }
        let state = if window.is_some() { "closed" } else { "open" };
        let mut req = client.get(format!(
            "{}/repos/{repo}/pulls?state={state}&per_page=100&page={page}",
            endpoint("https://api.github.com")
        ));
        if let Some((branch, _)) = window {
            req = req.query(&[
                ("base", branch.as_str()),
                ("sort", "updated"),
                ("direction", "desc"),
            ]);
        }
        let page = tokio::time::timeout_at(deadline, crate::github::read(req, repo))
            .await
            .ok()?
            .ok()?;
        let items = page.as_array()?;
        list.extend_from_slice(items);
        if items.len() < 100
            || window.is_some_and(|(_, since)| {
                items
                    .last()
                    .and_then(|v| v["updated_at"].as_str())
                    .is_some_and(|t| t < since.as_str())
            })
        {
            return Some(list);
        }
    }
    None
}
async fn deliver(db: &Store, client: &Client, run: i64) -> Result<()> {
    if let Some(effect) = db.review_effect(run)? {
        publish(client, db, effect).await
    } else {
        crate::proposal::work(db, client, run).await
    }
}

async fn guard_delivery(
    db: &Store,
    run: i64,
    delivery: impl Future<Output = Result<()>>,
) -> Result<()> {
    match AssertUnwindSafe(delivery).catch_unwind().await {
        Ok(result) => result,
        // A poisoned store affects every worker and belongs to the supervisor.
        Err(panic) if db.0.is_poisoned() => resume_unwind(panic),
        Err(_) => db.interrupted_delivery(run),
    }
}

async fn run_project(
    db: &Store,
    client: &Client,
    project: Project,
    first: usize,
    period: Duration,
) -> (String, Option<NextPoll>) {
    let repo = project.repo;
    if !crate::draining()
        && let Some(run) = project.publication_run
        && guard_delivery(db, run, deliver(db, client, run))
            .await
            .is_err()
    {
        eprintln!("Cannot record publication for {repo}");
    }
    if !crate::draining()
        && let Some(version) = project.poll_version
        && let Ok(Some(windows)) = db.merge_windows(&repo, version)
    {
        let started = Instant::now();
        let next_first = (first + 1) % (windows.len() + 1);
        let result = poll(client, &repo, windows, first).await;
        let mut complete = result.complete();
        if !crate::draining() && db.observe(&repo, version, result).is_err() {
            eprintln!("Could not record pull request sync for {repo}");
            complete = false;
        }
        // A timeout may already have consumed the entire interval.
        let due = if complete { started } else { Instant::now() } + period;
        return (
            repo,
            Some(NextPoll {
                version,
                due,
                first: next_first,
            }),
        );
    }
    (repo, None)
}

const PROJECT_LIMIT: usize = 4;

fn github_client() -> Client {
    Client::builder()
        .user_agent("MergeYard")
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()
        .unwrap()
}

// This explicit lookup never seeds monitoring, queues work or sends data to
// a model. Recheck access after GitHub has answered.
pub async fn open_prs(
    axum::extract::State(app): axum::extract::State<crate::App>,
    axum::Extension(actor): axum::Extension<crate::Access>,
    axum::extract::Path((owner, project)): axum::extract::Path<(String, String)>,
) -> crate::changes::Result<axum::Json<Value>> {
    use crate::changes::{Problem, verify_admin};
    let repo = format!("{owner}/{project}");
    let authorize = || -> crate::changes::Result<()> {
        if !crate::projects::valid_repo(&repo) {
            return Err(Problem::invalid("Choose a saved project."));
        }
        let db = app.db.0.lock().unwrap();
        verify_admin(&db, &actor.device)?;
        if !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE repo=?)",
            [&repo],
            |r| r.get::<_, bool>(0),
        )? {
            return Err(Problem::invalid("Choose a saved project."));
        }
        Ok(())
    };
    authorize()?;
    let prs = pages(
        &github_client(),
        &repo,
        None,
        Instant::now() + Duration::from_secs(30),
    )
    .await
    .ok_or_else(|| {
        Problem::upstream(
            "Could not read the open pull requests. Check GitHub access for this project.",
        )
    })?;
    authorize()?;
    let items = prs.iter().filter_map(|pr| {
        let number=u32::try_from(pr["number"].as_u64()?).ok().filter(|n|*n!=0)?;
        let reason = if pr["draft"]==true { "Draft" }
            else if !crate::workflow::manual::eligible(pr,&repo,number.into()) { "Unavailable for this workflow" } else { "" };
        Some(json!({"number":number,"title":pr["title"].as_str().unwrap_or("").chars().take(180).collect::<String>(),"reason":reason}))
    }).collect::<Vec<_>>();
    Ok(axum::Json(json!({"pulls":items})))
}

/// Administrators who do not want to wait for the next regular scan.
static REQUESTED: Mutex<Vec<(String, oneshot::Sender<()>)>> = Mutex::new(Vec::new());

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Scan {
    repo: String,
}
/// Scan a monitored project now, under the same rules as a regular scan.
pub async fn scan(
    axum::extract::State(app): axum::extract::State<crate::App>,
    axum::Json(input): axum::Json<Scan>,
) -> crate::changes::Result<axum::Json<Value>> {
    use crate::changes::Problem;
    let repo = input.repo;
    let read = |after: i64| {
        app.db.0.lock().unwrap().query_row(
            "SELECT seeded,error,(SELECT coalesce(max(id),0) FROM runs),
                (SELECT count(*) FROM runs r JOIN automatic a ON a.run=r.id JOIN bindings b ON b.run=r.id
                  WHERE r.repo=policies.repo AND r.id>? AND b.parent IS NULL)
              FROM policies WHERE repo=? AND enabled",
            params![after, repo],
            |r| {
                Ok((
                    r.get::<_, bool>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            },
        )
        .optional()
    };
    let off = || Problem::conflict("Turn on automation for this project first.");
    let (seeded, _, last, _) = read(i64::MAX)?.ok_or_else(off)?;
    let (done, finished) = oneshot::channel();
    REQUESTED.lock().unwrap().push((repo.clone(), done));
    if !matches!(
        tokio::time::timeout(Duration::from_secs(60), finished).await,
        Ok(Ok(()))
    ) {
        return Err(Problem::upstream(
            "GitHub has not answered yet. MergeYard keeps checking in the background.",
        ));
    }
    let (_, error, _, started) = read(last)?.ok_or_else(off)?;
    Ok(axum::Json(
        json!({"started":started,"error":error,"first":!seeded}),
    ))
}

pub async fn work(db: Store) {
    let client = github_client();
    let period = Duration::from_secs(
        if cfg!(debug_assertions) && setting("MERGEYARD_FIXTURE_URL").is_some() {
            setting("MERGEYARD_FIXTURE_SCAN_SECONDS")
                .and_then(|v| v.parse().ok())
                .unwrap_or(1)
        } else {
            120
        },
    );
    let mut waiting = Vec::<(String, oneshot::Sender<()>)>::new();
    let mut next = HashMap::<String, NextPoll>::new();
    let mut scheduled = HashSet::new();
    let mut ready = VecDeque::<Project>::new();
    let mut running = FuturesUnordered::new();
    let mut scan = tokio::time::interval(Duration::from_millis(500));
    scan.set_missed_tick_behavior(MissedTickBehavior::Skip);
    loop {
        // A project owns one place from enqueue through completion. Returning
        // projects go to the tail, and a slow peer never holds a batch open.
        while !crate::draining()
            && running.len() < PROJECT_LIMIT
            && let Some(project) = ready.pop_front()
        {
            let first = next.get(&project.repo).map_or(0, |p| p.first);
            running.push(run_project(&db, &client, project, first, period));
        }
        tokio::select! {
            Some((repo, poll)) = running.next(), if !running.is_empty() => {
                scheduled.remove(&repo);
                // Without a scan the sender is dropped, which reports a failure.
                let (answered, rest) = waiting.into_iter().partition(|(r, _)| *r == repo);
                waiting = rest;
                if let Some(poll) = poll {
                    next.insert(repo, poll);
                    for (_, done) in answered {
                        let _ = done.send(());
                    }
                }
            }
            _ = scan.tick(), if !crate::draining() => {
                let Ok(projects) = db.publication_projects() else {
                    eprintln!("Cannot read GitHub work");
                    continue;
                };
                let now = Instant::now();
                // A scan that already runs may have missed the newest commit,
                // so a request waits for one that starts after it.
                for request in REQUESTED.lock().unwrap().extract_if(.., |(repo, _)| !scheduled.contains(repo)) {
                    if let Some(poll) = next.get_mut(&request.0) {
                        poll.due = now;
                    }
                    if projects.iter().any(|p| p.repo == request.0 && p.poll_version.is_some()) {
                        waiting.push(request);
                    }
                }
                for mut project in projects {
                    if next.get(&project.repo)
                        .is_some_and(|p| Some(p.version) == project.poll_version && p.due > now)
                    {
                        project.poll_version = None;
                    }
                    if (project.poll_version.is_some() || project.publication_run.is_some())
                        && scheduled.insert(project.repo.clone()) {
                        ready.push_back(project);
                    }
                }
            }
            // Stop admitting work on drain and wait for any active sends.
            else => return,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_panicking_delivery_leaves_peers_and_committed_receipts_alone() {
        let db = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        db.0.lock()
            .unwrap()
            .execute_batch(
                "
          INSERT INTO projects(repo) VALUES('org/a'),('org/b');
          INSERT INTO runs(id,repo,number,request,state) VALUES
            (1,'org/a',1,'before','Done'), (2,'org/a',2,'during','Done'),
            (3,'org/a',3,'lookup','Done'), (4,'org/a',4,'after','Done'),
            (5,'org/a',5,'draft','Publishing'), (6,'org/b',6,'peer','Done');
          INSERT INTO effects VALUES
            (1,'a','Pending',NULL), (2,'b','Sending',NULL), (3,'c','Recheck',NULL),
            (4,'d','Published',40), (6,'e','Sending',NULL);
          INSERT INTO proposals(run,repo,stage) VALUES(5,'org/a','Pull');
        ",
            )
            .unwrap();
        let (failed, peer) = tokio::join!(
            guard_delivery(&db, 2, async { panic!("interrupted while sending") }),
            guard_delivery(&db, 6, async {
                tokio::task::yield_now().await;
                db.settle(6, "Published", Some(60))
            })
        );
        failed.unwrap();
        peer.unwrap();
        for id in [1, 3, 4, 5] {
            guard_delivery(&db, id, async { panic!("interrupted") })
                .await
                .unwrap();
        }
        let conn = db.0.lock().unwrap();
        let check = |query| {
            conn.query_row(query, [], |r| r.get::<_, String>(0))
                .unwrap()
        };
        assert_eq!(
            check(
                "SELECT group_concat(state||coalesce(remote,'')) FROM (SELECT * FROM effects ORDER BY run)"
            ),
            "Failed,Uncertain,Uncertain,Published40,Published60"
        );
        assert_eq!(
            check("SELECT stage||'/'||state FROM proposals JOIN runs ON run=id"),
            "Check/Blocked"
        );
        assert_eq!(
            check("SELECT group_concat(code) FROM (SELECT code FROM problems ORDER BY run)"),
            "publication-1,publication-2,publication-3,proposal-5"
        );
    }

    #[tokio::test]
    async fn a_poisoned_store_reaches_the_supervisor() {
        let db = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        let result = AssertUnwindSafe(guard_delivery(&db, 1, async {
            let _guard = db.0.lock().unwrap();
            panic!("database panic")
        }))
        .catch_unwind()
        .await;
        assert!(db.0.is_poisoned());
        assert_eq!(
            result.unwrap_err().downcast_ref::<&str>(),
            Some(&"database panic")
        );
    }
}
