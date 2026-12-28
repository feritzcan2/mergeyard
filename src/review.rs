use crate::store::{Job, Store};
use crate::workflow::outputs::Decision;
use futures_util::FutureExt;
use reqwest::{Client, RequestBuilder};
use serde_json::Value;
use std::time::Duration;
pub(crate) type Issue = (&'static str, &'static str);
pub(crate) const GITHUB: Issue = (
    "github",
    "Cannot read this pull request. Check the repository, PR number and GitHub access.",
);
pub(crate) const TEMPORARY: Issue = ("transient", "Temporary service failure or rate limit.");
pub(crate) const STORAGE: Issue = (
    "storage",
    "Cannot persist this run. Check available disk space.",
);
pub(crate) use crate::connections::setting;
pub(crate) fn endpoint(default: &str) -> String {
    #[cfg(debug_assertions)]
    if let Some(base) =
        setting("MERGEYARD_FIXTURE_URL").filter(|s| s.starts_with("http://127.0.0.1:"))
    {
        return base;
    }
    default.to_owned()
}
pub(crate) async fn read(request: RequestBuilder, issue: Issue) -> Result<Value, Issue> {
    request_json(request, issue, false).await
}
pub(crate) async fn request_json(
    request: RequestBuilder,
    issue: Issue,
    checking: bool,
) -> Result<Value, Issue> {
    let temporary = if checking { TEMPORARY } else { issue };
    let mut res = request.send().await.map_err(|_| temporary)?;
    if checking
        && (res.status().is_server_error()
            || matches!(res.status().as_u16(), 408 | 429)
            || (res.status().as_u16() == 403
                && res
                    .headers()
                    .get("x-ratelimit-remaining")
                    .is_some_and(|v| v == "0")))
    {
        return Err(temporary);
    }
    if !res.status().is_success() {
        return Err(match (issue.0, res.status().as_u16()) {
            ("github", 401) => {
                crate::github::forget();
                ("github", "GitHub 401. Reconnect your account.")
            }
            ("github", 403) => (
                "github",
                "GitHub 403. Check repository permissions and rate limits.",
            ),
            ("github", 404) => (
                "github",
                "GitHub 404. Check the repository, PR number and account access.",
            ),
            ("github", 429) => ("github", "GitHub 429. Rate limit reached. Retry later."),
            _ => issue,
        });
    }
    let mut body = Vec::new();
    while let Some(part) = res.chunk().await.map_err(|_| temporary)? {
        if body.len() + part.len() > 2_000_000 {
            return Err(issue);
        }
        body.extend_from_slice(&part);
    }
    serde_json::from_slice(&body).map_err(|_| issue)
}
async fn review(client: &Client, db: &Store, job: &Job) -> Result<Decision, Issue> {
    let pull = crate::github::Pull::new(client, &job.repo, job.number);
    let step = db.step(job.id).map_err(|_| STORAGE)?;
    let manual = crate::workflow::manual::check_worker(db, job.id)?;
    let check_step = step
        .as_ref()
        .filter(|s| s.kind == crate::workflow::StepKind::Deployment);
    let timer = step
        .as_ref()
        .is_some_and(|s| s.kind == crate::workflow::StepKind::Wait);
    // A Slack request has no pull request. Its stored subject stands in.
    let request = db.request_subject(job).map_err(|_| STORAGE)?;
    let fetch = async |checking: bool| match &request {
        Some(subject) => Ok(subject.clone()),
        None => pull.fetch("", checking).await,
    };
    let pr = fetch(check_step.is_some() || timer).await?;
    let branch = db.merged_branch(job.id).map_err(|_| STORAGE)?;
    let target = |pr: &Value| {
        if manual
            && request.is_none()
            && !crate::workflow::manual::eligible(pr, &job.repo, job.number)
        {
            return None;
        }
        crate::checks::target(pr, branch.as_deref()).map(|(h, b)| (h.to_string(), b.to_string()))
    };
    let stale = ("stale", "Review target changed.");
    let (head, base) = target(&pr).ok_or(stale)?;
    db.note_branches(job, &pr);
    let sha = head.as_str();
    if !db
        .pin(job.id, sha, pr["title"].as_str().ok_or(GITHUB)?, &base)
        .map_err(|_| STORAGE)?
    {
        return Err(("stale", "Review target changed."));
    }
    let condition = step.as_ref().and_then(|s| s.condition.as_ref());
    // A branch or its join can finish between two polling cycles. The SHA
    // alone does not tell us that a formerly open PR is still eligible.
    let guarded = timer
        || condition.is_some()
        || (step.is_some() && {
            let connection = db.0.lock().unwrap();
            connection
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM parallel_branches
                 WHERE tip=?1 OR fork=(SELECT parent FROM bindings WHERE run=?1))",
                    [job.id],
                    |r| r.get::<_, bool>(0),
                )
                .map_err(|_| STORAGE)?
        });
    let changed = |pr: &Value| {
        guarded
            && ((branch.is_none() && (pr["state"] != "open" || pr["draft"] != false))
                || !pr["head"]["repo"]["full_name"]
                    .as_str()
                    .is_some_and(|name| name.eq_ignore_ascii_case(&job.repo)))
    };
    if changed(&pr) {
        return Err((
            "stale",
            "The pull request is closed, in draft or from another repository.",
        ));
    }
    if timer || condition.is_some() {
        if let Some(predicate) = condition {
            return predicate
                .evaluate(db, job.id, &pr, &pull)
                .await
                .map(Into::into);
        }
        return Ok(("Wait completed.".into(), true).into());
    }
    if let Some(s) = &step
        && s.kind == crate::workflow::StepKind::Notify
    {
        return crate::slack::notify::deliver(
            client,
            db,
            job,
            &pr,
            &s.instructions,
            s.recipient.as_ref(),
        )
        .await
        .map(Into::into);
    }
    if let Some(s) = check_step {
        let config = s.check.as_ref().ok_or(STORAGE)?;
        let result = crate::checks::evaluate(client, job, s, sha).await?;
        let current = fetch(true).await?;
        if crate::checks::target(&current, branch.as_deref()) != Some((sha, base.as_str()))
            || (branch.is_none() && current["state"] != "open")
            || changed(&current)
        {
            return Err(stale);
        }
        if let Some(answer) = result {
            return Ok(answer.into());
        }
        if db
            .defer_check(job.id, config.interval, "Not yet.")
            .map_err(|_| STORAGE)?
        {
            return Err(("waiting", "Not yet"));
        }
        return Ok(("Check timed out without a positive result.".into(), false).into());
    }
    // Everything else runs on a computer and never reaches this worker.
    Err(("step", "This step cannot run on the server."))
}
// A replacement must claim fresh work. Never put this worker's active job
// back on the queue, or change another worker's in-flight notification.
async fn claimed<T>(db: &Store, job: &Job, task: impl Future<Output = T>) -> T {
    match std::panic::AssertUnwindSafe(task).catch_unwind().await {
        Ok(value) => value,
        Err(panic) => {
            if !db.0.is_poisoned() {
                let _ = db.finish(
                    job,
                    Err((
                        "review",
                        "Review worker stopped. Check this run before retrying.",
                    )),
                );
                if let Ok(db) = db.0.lock() {
                    let _ = crate::slack::notify::uncertain(&db, Some(job.id));
                }
            }
            std::panic::resume_unwind(panic);
        }
    }
}

async fn process(client: &Client, db: &Store, job: &Job) {
    let result = tokio::select! {
        result=review(client,db,job)=>result,
        stopped = db.wait_until_inactive(job.id, Duration::from_millis(100)) => match stopped {
            Ok(()) => return,
            Err(_) => {
                // Dropping an in-flight notification leaves delivery unknown.
                let _ = crate::slack::notify::uncertain(&db.0.lock().unwrap(), Some(job.id));
                Err(("storage", Store::STATUS_ERROR))
            }
        },
    };
    let outcome = match result {
        Ok(decision) => db.complete(job, Ok(decision)),
        Err(("waiting", _)) => return,
        Err(("transient", detail)) => {
            let interval = db.step(job.id).ok().flatten().and_then(|s| match s.kind {
                crate::workflow::StepKind::Wait => Some(5),
                _ => s.check.map(|c| c.interval),
            });
            if let Some(minutes) = interval
                && db.defer_check(job.id, minutes, detail).unwrap_or(false)
            {
                return;
            }
            db.finish(job,Err(("service","Check deadline reached during a service outage. Retry when the service recovers.")))
        }
        Err(issue) => db.finish(job, Err(issue)),
    };
    if outcome.is_err() {
        eprintln!("Failed to persist review {}", job.id)
    }
}

pub async fn work(db: Store) {
    let client = Client::builder()
        .user_agent("MergeYard")
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(90))
        .build()
        .unwrap();
    while !crate::draining() {
        let Some(admitted) = crate::update::enter() else {
            tokio::time::sleep(Duration::from_millis(350)).await;
            continue;
        };
        match db.claim() {
            Ok(Some(job)) => {
                claimed(&db, &job, process(&client, &db, &job)).await;
            }
            other => {
                if other.is_err() {
                    eprintln!("Unable to claim queued work")
                }
                drop(admitted);
                tokio::time::sleep(Duration::from_millis(350)).await
            }
        }
    }
}

pub(crate) fn json_body(text: &str) -> &str {
    let raw = text.trim();
    let body = raw
        .strip_prefix("```json")
        .or_else(|| raw.strip_prefix("```"))
        .and_then(|v| v.strip_suffix("```"))
        .unwrap_or(raw);
    body.trim()
}

#[tokio::test]
async fn review_panic_never_requeues_or_resends_and_leaves_peers_alone() {
    let db = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
    db.0.lock()
        .unwrap()
        .execute_batch(
            "
        INSERT INTO projects(repo) VALUES('org/a');
        INSERT INTO runs(repo,number,request,state) VALUES
            ('org/a',1,'one','Reviewing'),('org/a',2,'two','Sending'),('org/a',3,'three','Sending');
        INSERT INTO notices(run,team,member,marker) VALUES(2,'T1','U1','sent'),(3,'T1','U2','peer');
    ",
        )
        .unwrap();
    for id in 1..=2 {
        let job = Job {
            id,
            number: id,
            repo: "org/a".into(),
        };
        let task = claimed(&db, &job, async { panic!("failed job") });
        assert!(
            std::panic::AssertUnwindSafe(task)
                .catch_unwind()
                .await
                .is_err()
        );
    }
    let state: String =
        db.0.lock()
            .unwrap()
            .query_row(
                "SELECT group_concat(state,',') FROM (SELECT state FROM runs ORDER BY id)",
                [],
                |r| r.get(0),
            )
            .unwrap();
    assert_eq!(state, "Blocked,Uncertain,Sending");
    assert!(db.claim().unwrap().is_none());
}
