use crate::{
    review::{endpoint, setting},
    skipped::Reason,
    store::Store,
};
use futures_util::{StreamExt, stream::FuturesUnordered};
use reqwest::Client;
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::Mutex,
    time::Duration,
};
use tokio::{
    sync::oneshot,
    time::{Instant, MissedTickBehavior},
};
type Result<T> = rusqlite::Result<T>;
#[derive(serde::Deserialize)]
// An older dashboard also sent whether to publish. Refusing its request is
// safer than starting what it meant as a dry run.
#[serde(deny_unknown_fields)]
pub struct Policy {
    pub repo: String,
    pub watch: bool,
}
struct Project {
    repo: String,
    version: i64,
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
            let saved = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM workflows WHERE repo=?)",
                [&p.repo],
                |r| r.get::<_, bool>(0),
            )?;
            if !saved {
                // Nothing can start yet. Taking back an earlier choice of
                // manual work lets the first workflow start by itself again.
                let taken = tx.execute(
                    "DELETE FROM policies WHERE repo=? AND NOT enabled",
                    [&p.repo],
                )?;
                return Ok(taken == 1);
            }
        }
        // Only a known project gets a policy.
        if tx.execute("INSERT INTO policies(repo,enabled) SELECT repo,?2 FROM projects WHERE repo=?1 ON CONFLICT(repo) DO UPDATE SET enabled=excluded.enabled,seeded=CASE WHEN enabled=excluded.enabled THEN seeded ELSE 0 END,version=version+1,error=NULL",params![p.repo,p.watch])? == 0 {
            return Ok(false);
        }
        crate::workflow::sync_trigger(tx, &p.repo)?;
        // Merged jobs go on under the new version.
        if p.watch {
            tx.execute("UPDATE automatic SET version=(SELECT version FROM policies WHERE repo=?1),publish=0 WHERE run IN(SELECT id FROM runs JOIN merged ON run=id WHERE repo=?1 AND state IN ('Queued','Preparing','Reviewing','Awaiting approval','Waiting','Trial ready','Blocked','Interrupted')) AND version=(SELECT version-1 FROM policies WHERE repo=?1)",[&p.repo])?;
        }
        tx.execute("UPDATE runs SET state='Superseded' WHERE repo=? AND id IN (SELECT run FROM automatic) AND (?=0 OR id NOT IN(SELECT run FROM merged)) AND state IN ('Queued','Preparing','Reviewing','Awaiting approval','Waiting','Trial ready','Blocked','Interrupted')",params![p.repo,p.watch])?;
        Ok(true)
    }
    pub fn decide(&self, id: i64, decision: &str) -> Result<bool> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let out = Self::decide_in(&tx, id, decision)?;
        if out {
            tx.commit()?;
        }
        Ok(out)
    }
    pub(crate) fn decide_in(
        tx: &rusqlite::Transaction<'_>,
        id: i64,
        decision: &str,
    ) -> rusqlite::Result<bool> {
        let count=match decision{
           "retry-assignment"=>tx.execute("UPDATE runs SET state='Queued',result=NULL,sha=NULL,updated=unixepoch() WHERE id=? AND id IN(SELECT run FROM assignments) AND state IN ('Interrupted','Blocked')",[id])?,
           "notice-confirm"|"notice-dismiss"=>{
             let confirmed=decision=="notice-confirm";
             let n=tx.execute("UPDATE runs SET state=?,result=? WHERE id=? AND state='Uncertain' AND id IN(SELECT run FROM notices)",params![if confirmed{"Done"}else{"Cancelled"},if confirmed{"Slack delivery confirmed by administrator."}else{"Administrator closed uncertain Slack delivery."},id])?;
             if confirmed && n==1 {tx.execute("UPDATE bindings SET answer=1 WHERE run=?",[id])?;}
             n
           },
           "resume"=>tx.execute("UPDATE runs SET state='Queued',result=NULL WHERE id=? AND id IN (SELECT run FROM resumable_runs)",[id])?,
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
    fn monitored(&self) -> Result<Vec<Project>> {
        let db = self.0.lock().unwrap();
        db.prepare(
            "SELECT repo,version FROM policies
             WHERE enabled AND EXISTS(SELECT 1 FROM workflows WHERE repo=policies.repo)
             AND repo NOT IN(SELECT repo FROM project_sources) ORDER BY repo",
        )?
        .query_map([], |r| {
            Ok(Project {
                repo: r.get(0)?,
                version: r.get(1)?,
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
        let Some(seeded) = tx
            .query_row(
                "SELECT seeded FROM policies WHERE repo=? AND enabled AND version=?",
                params![repo, version],
                |r| r.get::<_, bool>(0),
            )
            .optional()?
        else {
            return Ok(());
        };
        let error = if !poll.complete() {
            Some("Cannot sync pull requests. Check GitHub access.")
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
        let named = poll
            .open
            .iter()
            .chain(poll.closed.iter().filter_map(|(_, items)| items.as_ref()))
            .flatten()
            .find_map(|pr| pr["base"]["repo"]["default_branch"].as_str());
        if let Some(name) = named {
            default_branch(&tx, repo, name)?;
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
            // The project's own list of authors to leave out.
            let skips = |pr: &Value| {
                let author = pr["user"]["login"].as_str().unwrap_or_default();
                !excluded.is_empty()
                    && (author.is_empty()
                        || excluded
                            .split(',')
                            .any(|name| name.eq_ignore_ascii_case(author)))
            };
            // Only a complete, successful open-PR poll may retire pending results.
            // Post-merge runs use a different trigger and keep their own lifetime.
            let open: Option<Vec<u64>> = prs.iter().map(|pr| pr["number"].as_u64()).collect();
            if opened && let Some(open) = open {
                crate::skipped::keep_open(&tx, repo, &json!(open).to_string())?;
                tx.execute("UPDATE runs SET state='Superseded',updated=unixepoch(),result='Pull request is no longer open.'
                    WHERE repo=? AND state IN ('Trial ready','Awaiting approval','Waiting') AND id IN(SELECT run FROM automatic) AND id NOT IN(SELECT run FROM merged)
                    AND number>0 AND number NOT IN (SELECT value FROM json_each(?))",
                    params![repo,serde_json::json!(open).to_string()])?;
                // Stopped work keeps its reason below the new one.
                tx.execute("UPDATE runs SET state='Superseded',updated=unixepoch(),result='Pull request is no longer open.'||coalesce(char(10)||result,'')
                    WHERE repo=? AND state IN ('Blocked','Interrupted') AND id IN(SELECT run FROM automatic) AND id NOT IN(SELECT run FROM merged)
                    AND number>0 AND number NOT IN (SELECT value FROM json_each(?))",
                    params![repo,serde_json::json!(open).to_string()])?;
            }
            for (pr, branch) in prs.iter().map(|p| (p, None)).chain(closed) {
                let inside = pr["head"]["repo"]["full_name"]
                    .as_str()
                    .is_some_and(|s| s.eq_ignore_ascii_case(repo));
                // Nothing ever starts for a pull request from a fork.
                if inside {
                    crate::developers::seen(&tx, pr)?;
                }
                let (Some(n), Some(sha), Some(base)) = (
                    pr["number"].as_u64(),
                    pr["head"]["sha"].as_str(),
                    pr["base"]["sha"].as_str(),
                ) else {
                    continue;
                };
                let trusted = pr["draft"] != true && inside;
                if branch.is_none() && crate::published::busy(&tx, repo, n)? {
                    continue;
                }
                if branch.is_none() {
                    // A read from before a job's push still shows the old head.
                    // This includes base changes on an already observed head.
                    tx.execute("UPDATE runs SET state='Superseded',result='Parallel review target changed.',updated=unixepoch()
                        WHERE repo=? AND number=? AND state='Waiting' AND id IN(SELECT fork FROM parallel_branches)
                        AND id NOT IN(SELECT run FROM merged)
                        AND (NOT ? OR (sha<>? AND NOT EXISTS(SELECT 1 FROM published p WHERE p.repo=runs.repo AND p.tip=runs.sha)) OR EXISTS(SELECT 1 FROM automatic WHERE run=id AND base<>?))",
                        params![repo,n,trusted,sha,base])?;
                }
                if !trusted {
                    continue;
                }
                let head = pr["head"]["ref"].as_str();
                if crate::published::own(&tx, repo, n, head, sha, branch.is_some())? {
                    continue;
                }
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
                    let new = tx.execute(
                        "INSERT OR IGNORE INTO seen VALUES(?,?,?)",
                        params![repo, n, sha],
                    )? > 0;
                    if !open_enabled {
                        continue;
                    }
                    if !new || !seeded {
                        if crate::skipped::unlisted(&tx, repo, n)? {
                            let reason = if skips(pr) {
                                Reason::Author
                            } else {
                                Reason::Earlier
                            };
                            crate::skipped::record(&tx, repo, pr, sha, reason)?;
                        }
                        continue;
                    }
                    tx.execute("UPDATE runs SET state='Superseded',result='Newer commit received.' WHERE repo=? AND number=? AND sha<>? AND state IN ('Awaiting approval','Waiting','Trial ready') AND id NOT IN (SELECT run FROM merged)",params![repo,n,sha])?;
                    (sha, base)
                };
                let reason = if skips(pr) {
                    Some(Reason::Author)
                } else if !crate::developers::may_start(&tx, repo, pr)? {
                    Some(Reason::Developer)
                } else {
                    None
                };
                if let Some(reason) = reason {
                    // Only open pull requests appear in the skipped list.
                    if branch.is_none() {
                        crate::skipped::record(&tx, repo, pr, sha, reason)?;
                    }
                    continue;
                }
                let request = uuid::Uuid::new_v4().to_string();
                let branch = branch.map(String::as_str);
                queue(
                    &tx,
                    repo,
                    pr,
                    (sha, base),
                    (version, revision),
                    branch,
                    &request,
                )?;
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
}
/// Starts the saved workflow for a pull request, or for its merge into `branch`.
pub(crate) fn queue(
    tx: &rusqlite::Transaction<'_>,
    repo: &str,
    pr: &Value,
    (sha, base): (&str, &str),
    (policy, scope): (i64, i64),
    branch: Option<&str>,
    request: &str,
) -> Result<i64> {
    let task = crate::tasks::pull(tx, repo, pr)?;
    tx.execute(
        "INSERT INTO runs(repo,number,request,state,sha,title,task) VALUES(?,?,?,'Queued',?,?,?)",
        params![
            repo,
            pr["number"].as_u64(),
            request,
            sha,
            pr["title"].as_str(),
            task
        ],
    )?;
    let id = tx.last_insert_rowid();
    tx.execute(
        "INSERT INTO run_scope(run,revision,author) VALUES(?,?,?)",
        params![id, scope, pr["user"]["login"].as_str().unwrap_or_default()],
    )?;
    tx.execute(
        "INSERT INTO automatic(run,base,version,publish) VALUES(?,?,?,?)",
        params![id, base, policy, branch.is_none()],
    )?;
    if let Some(branch) = branch {
        tx.execute("INSERT INTO merged VALUES(?,?)", params![id, branch])?;
    } else {
        crate::skipped::started(tx, repo, pr["number"].as_u64())?;
    }
    crate::workflow::begin(tx, id, repo)?;
    Ok(id)
}
/// Keeps the name of a repository's default branch for the workflow page.
/// Nothing asks GitHub for it alone: every pull request carries it, and the
/// start of a Slack request reads it.
pub(crate) fn default_branch(db: &rusqlite::Connection, repo: &str, name: &str) -> Result<()> {
    if !name.is_empty() {
        db.execute(
            "INSERT INTO default_branches(repo,name) VALUES(?1,?2)
             ON CONFLICT(repo) DO UPDATE SET name=excluded.name WHERE name<>excluded.name",
            params![repo, name],
        )?;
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
pub(crate) async fn pages(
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
async fn run_project(
    db: &Store,
    client: &Client,
    project: Project,
    first: usize,
    period: Duration,
) -> (String, Option<NextPoll>) {
    let repo = project.repo;
    let version = project.version;
    if !crate::draining()
        && let Ok(Some(windows)) = db.merge_windows(&repo, version)
    {
        let started = Instant::now();
        // A job that stopped early may have pushed. Find out before its commit
        // looks like a new one.
        let _ = crate::published::reconcile(db, client, &repo).await;
        let next_first = (first + 1) % (windows.len() + 1);
        // An issue permission or a slow page must not delay recording PRs.
        let pulls = async {
            let result = poll(client, &repo, windows, first).await;
            let complete = result.complete();
            if !crate::draining() && db.observe(&repo, version, result).is_err() {
                eprintln!("Could not record pull request sync for {repo}");
                return false;
            }
            complete
        };
        let (complete, issues) = tokio::join!(
            pulls,
            crate::workflow::triggers::poll(db, client, &repo, version)
        );
        if issues.is_err() {
            eprintln!("Could not record issue sync for {repo}");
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

pub(crate) fn github_client() -> Client {
    Client::builder()
        .user_agent("MergeYard")
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()
        .unwrap()
}

#[derive(serde::Deserialize)]
pub struct PullQuery {
    branch: Option<String>,
}

// This explicit lookup never seeds monitoring, queues work or sends data to
// a model. Recheck access after GitHub has answered.
pub async fn open_prs(
    axum::extract::State(app): axum::extract::State<crate::App>,
    axum::Extension(actor): axum::Extension<crate::Access>,
    axum::extract::Path((owner, project)): axum::extract::Path<(String, String)>,
    axum::extract::Query(query): axum::extract::Query<PullQuery>,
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
    let window = query.branch.as_ref().map(|b| (b.clone(), String::new()));
    let prs = pages(
        &github_client(),
        &repo,
        window.as_ref(),
        Instant::now() + Duration::from_secs(30),
    )
    .await
    .ok_or_else(|| {
        Problem::upstream("Could not read the pull requests. Check GitHub access for this project.")
    })?;
    authorize()?;
    let items = prs.iter().filter_map(|pr| {
        let number = u32::try_from(pr["number"].as_u64()?).ok().filter(|n| *n != 0)?;
        if let Some(branch) = &query.branch
            && (!crate::workflow::manual::merged_eligible(pr, &repo, number.into())
                || pr["base"]["ref"] != *branch)
        {
            return None;
        }
        let reason = if query.branch.is_some() {
            ""
        } else if pr["draft"] == true {
            "Draft"
        } else if !crate::workflow::manual::eligible(pr, &repo, number.into()) {
            "Unavailable for this workflow"
        } else {
            ""
        };
        Some(json!({"number":number,"title":pr["title"].as_str().unwrap_or("").chars().take(180).collect::<String>(),"reason":reason,"author":pr["user"]["login"].as_str().unwrap_or_default()}))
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
                let Ok(projects) = db.monitored() else {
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
                    if projects.iter().any(|p| p.repo == request.0) {
                        waiting.push(request);
                    }
                }
                for project in projects {
                    let recent = next
                        .get(&project.repo)
                        .is_some_and(|p| p.version == project.version && p.due > now);
                    if !recent && scheduled.insert(project.repo.clone()) {
                        ready.push_back(project);
                    }
                }
            }
            // Stop admitting work on drain and wait for any active scans.
            else => return,
        }
    }
}
