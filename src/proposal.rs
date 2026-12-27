// Draft PRs use an exclusively named, create-only ref. Neither the source
// branch nor an existing ref is ever updated. One publisher per project posts.
use crate::{
    edits::{Edit, fingerprint, source_path},
    review::{GITHUB, endpoint, read, setting},
    store::{Job, Store},
};
use reqwest::Client;
use rusqlite::{OptionalExtension, Transaction, params};
use serde_json::{Value, json};
use std::collections::BTreeMap;
type Db<T> = rusqlite::Result<T>;
type Remote<T> = Result<T, &'static str>;

pub fn bind(tx: &Transaction<'_>, id: i64) -> Db<()> {
    let reason:Option<String>=tx.query_row("SELECT CASE
        WHEN p.publish=0 THEN 'Draft PR skipped. Project publication is off.'
        WHEN d.body IS NULL OR b.answer<>1 OR i.agent NOT IN ('command','dotnet') THEN 'Draft PR skipped. A verified draft is required.'
        WHEN (SELECT count(*) FROM proposals WHERE repo=r.repo AND number=r.number)>=3 THEN 'Draft PR skipped. Three publication attempts already exist for this PR.'
        END FROM runs r JOIN projects p USING(repo) JOIN bindings c ON c.run=r.id JOIN bindings b ON b.run=c.parent
        JOIN step_info i ON i.run_id=b.run LEFT JOIN drafts d ON d.run=r.id WHERE r.id=?", [id],|r|r.get(0))?;
    let (state, msg) = match reason.as_deref() {
        Some(reason) => ("Skipped", reason),
        None => (
            "Awaiting approval",
            "Review the tested draft. Approval creates a new branch and opens a draft PR targeting the source PR branch.",
        ),
    };
    tx.execute(
        "UPDATE runs SET state=?,result=? WHERE id=?",
        params![state, msg, id],
    )?;
    Ok(())
}
pub fn enqueue(tx: &Transaction<'_>, job: &Job, sha: &str, pr: &Value) -> Db<bool> {
    let Some(target) = pr["head"]["ref"].as_str().filter(|s| {
        !s.is_empty()
            && !s.starts_with("mergeyard/")
            && !s.starts_with("refs/")
            && *s != pr["base"]["ref"].as_str().unwrap_or_default()
    }) else {
        tx.execute("UPDATE runs SET state='Skipped',result='Cannot target this branch. Choose a pull request from a separate feature branch outside the reserved mergeyard/ namespace.' WHERE id=?",[job.id])?;
        return Ok(true);
    };
    let draft: String = tx.query_row("SELECT body FROM drafts WHERE run=?", [job.id], |r| {
        r.get(0)
    })?;
    let edits: Vec<Edit> =
        serde_json::from_str(&draft).map_err(|_| rusqlite::Error::InvalidQuery)?;
    if edits.is_empty()
        || edits.iter().any(|e| {
            crate::edits::check_access(tx, &job.repo, e.actor.as_deref(), &e.path).is_err()
        })
    {
        return Ok(false);
    }
    let branch = format!("mergeyard/{}-{}", job.number, uuid::Uuid::new_v4().simple());
    if tx.execute("INSERT OR IGNORE INTO proposals(run,repo,number,sha,branch,target,stage,digest)
        SELECT ?1,?2,?3,?4,?5,?6,'Pending',?7 FROM projects p JOIN policies w USING(repo) JOIN automatic a ON a.run=?1
        WHERE p.repo=?2 AND w.enabled AND w.version=a.version AND p.publish AND (SELECT count(*) FROM proposals WHERE repo=?2 AND number=?3)<3
        AND EXISTS(SELECT 1 FROM drafts WHERE run=?1)",params![job.id,job.repo,job.number,sha,branch,target,fingerprint(&draft)])?!=1{return Ok(false)}
    tx.execute(
        "UPDATE runs SET state='Publishing',result='Preparing approved draft PR' WHERE id=?",
        [job.id],
    )?;
    Ok(true)
}
struct Proposal<'a> {
    db: &'a Store,
    client: &'a Client,
    id: i64,
    repo: String,
    number: u32,
    sha: String,
    base: String,
    branch: String,
    target: String,
    stage: String,
    tip: Option<String>,
    draft: String,
    digest: Option<String>,
    url: String,
    token: String,
}
fn oid(value: &Value) -> Remote<String> {
    value
        .as_str()
        .filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_owned)
        .ok_or("GitHub returned an invalid object ID.")
}
impl Proposal<'_> {
    async fn get(&self, path: &str) -> Remote<Value> {
        read(
            self.client
                .get(format!("{}{path}", self.url))
                .bearer_auth(&self.token),
            GITHUB,
        )
        .await
        .map_err(|e| e.1)
    }
    fn enabled(&self) -> Remote<()> {
        if self.digest.as_deref() != Some(&fingerprint(&self.draft)) {
            return Err("The approved draft has changed.");
        }
        let edits: Vec<crate::edits::Edit> =
            serde_json::from_str(&self.draft).map_err(|_| "Invalid draft.")?;
        self.db.check_draft(&self.repo, &edits)?;
        if self.token.is_empty()
            || setting("MERGEYARD_GITHUB_WRITE_TOKEN").as_deref() != Some(&self.token)
        {
            return Err("Check the GitHub publication token.");
        }
        let ok=self.db.0.lock().unwrap().query_row("SELECT EXISTS(SELECT 1 FROM automatic a JOIN runs r ON r.id=a.run JOIN projects p USING(repo) JOIN policies w USING(repo) JOIN approvals v ON v.run=a.run JOIN devices d ON d.device=v.device WHERE a.run=? AND r.state='Publishing' AND w.version=a.version AND w.enabled AND p.publish AND v.answer AND d.revoked IS NULL AND d.expires>unixepoch() AND d.role='admin')",[self.id],|r|r.get::<_,bool>(0)).unwrap_or(false);
        if !ok {
            return Err("Publication policy or approval has changed.");
        }
        Ok(())
    }
    async fn current(&self) -> Remote<()> {
        self.enabled()?;
        let pr = self.get(&format!("/pulls/{}", self.number)).await?;
        if pr["state"] != "open"
            || pr["draft"] != false
            || pr["head"]["sha"] != self.sha
            || pr["head"]["ref"] != self.target
            || pr["base"]["sha"] != self.base
            || !pr["head"]["repo"]["full_name"]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case(&self.repo))
        {
            return Err("The original pull request changed. No further writes allowed.");
        }
        Ok(())
    }
    async fn post(&self, path: &str, body: Value) -> Remote<Value> {
        self.enabled()?;
        read(
            self.client
                .post(format!("{}{path}", self.url))
                .bearer_auth(&self.token)
                .json(&body),
            GITHUB,
        )
        .await
        .map_err(|e| e.1)
    }
    fn stage(&self, stage: &str, tip: Option<&str>) -> Remote<()> {
        self.db
            .0
            .lock()
            .unwrap()
            .execute(
                "UPDATE proposals SET stage=?,tip=? WHERE run=?",
                params![stage, tip, self.id],
            )
            .map_err(|_| "Cannot persist publication intent.")?;
        Ok(())
    }
    async fn create_commit(&self) -> Remote<String> {
        self.current().await?;
        let edits: Vec<Edit> =
            serde_json::from_str(&self.draft).map_err(|_| "Draft needs to be verified again.")?;
        let root = oid(&self.get(&format!("/git/commits/{}", self.sha)).await?["tree"]["sha"])?;
        let mut files = BTreeMap::<String, (String, String)>::new();
        for edit in edits {
            if !source_path(&edit.path) || edit.before.is_empty() {
                return Err("Invalid draft path or change.");
            }
            if !files.contains_key(&edit.path) {
                let mut tree = root.clone();
                let mut parts = edit.path.split('/').peekable();
                while let Some(part) = parts.next() {
                    let node = self.get(&format!("/git/trees/{tree}")).await?;
                    let item = node["tree"]
                        .as_array()
                        .and_then(|items| items.iter().find(|i| i["path"] == part))
                        .ok_or("Could not verify the draft source tree.")?;
                    if parts.peek().is_some() {
                        if item["type"] != "tree" {
                            return Err("Expected a source directory.");
                        }
                        tree = oid(&item["sha"])?;
                    } else {
                        if item["type"] != "blob" || item["mode"] != "100644" {
                            return Err("Only regular, non-executable files can be published.");
                        }
                        let blob = self
                            .get(&format!("/git/blobs/{}", oid(&item["sha"])?))
                            .await?;
                        use base64::{Engine, engine::general_purpose::STANDARD};
                        let raw = STANDARD
                            .decode(
                                blob["content"]
                                    .as_str()
                                    .ok_or("Missing source blob.")?
                                    .replace(['\n', '\r'], ""),
                            )
                            .map_err(|_| "Invalid source blob.")?;
                        let source = String::from_utf8(raw).map_err(|_| "Invalid source text.")?;
                        files.insert(edit.path.clone(), (source.clone(), source));
                    }
                }
            }
            let (_, source) = files.get_mut(&edit.path).ok_or("Missing draft file.")?;
            if fingerprint(source) != edit.source || source.matches(&edit.before).count() != 1 {
                return Err("The draft no longer matches the original source.");
            }
            *source = source.replacen(&edit.before, &edit.after, 1);
        }
        let tree:Vec<_>=files.into_iter().filter(|(_, (a,b))|a!=b).map(|(path,(_,content))|json!({"path":path,"type":"blob","mode":"100644","content":content})).collect();
        if tree.is_empty() {
            return Err("The draft has no net changes.");
        }
        // A crash during either POST leaves the remote outcome unknown.
        // Record intent before the first write, even without a commit ID.
        self.stage("Commit", None)?;
        let tree = oid(&self
            .post("/git/trees", json!({"base_tree":root,"tree":tree}))
            .await?["sha"])?;
        oid(&self.post("/git/commits",json!({"tree":tree,"parents":[self.sha],"message":format!("Apply reviewed draft for PR {}\n\nMergeYard {}",self.number,self.branch)})).await?["sha"])
    }
    async fn verify_ref(&self, tip: &str) -> Remote<()> {
        let found = self.get(&format!("/git/ref/heads/{}", self.branch)).await?;
        if found["object"]["sha"] != tip || found["object"]["type"] != "commit" {
            return Err("The reserved draft branch does not match the approved commit.");
        }
        Ok(())
    }
    fn matches(&self, pr: &Value, tip: &str) -> Option<u64> {
        (pr["head"]["sha"] == tip
            && pr["head"]["ref"] == self.branch
            && pr["base"]["ref"] == self.target
            && pr["head"]["repo"]["full_name"]
                .as_str()?
                .eq_ignore_ascii_case(&self.repo)
            && pr["body"]
                .as_str()?
                .contains(&format!("<!-- {} -->", self.branch)))
        .then(|| pr["number"].as_u64())
        .flatten()
    }
    async fn deliver(&self) -> Remote<u64> {
        if self.stage == "Lookup" && self.tip.is_none() {
            return Err("No commit was recorded. No branch was created.");
        }
        // Only a human can authorize a retry. Never touch an existing ref.
        if self.stage == "Retry"
            && let Some(tip) = &self.tip
        {
            if let Some(n) = self.lookup(tip).await? {
                return Ok(n);
            }
            self.current().await?;
            let res = self
                .client
                .get(format!("{}/git/ref/heads/{}", self.url, self.branch))
                .bearer_auth(&self.token)
                .send()
                .await
                .map_err(|_| "Cannot check the reserved branch.")?;
            if res.status() == reqwest::StatusCode::NOT_FOUND {
                self.stage("Ref", Some(tip))?;
                let _ = self
                    .post(
                        "/git/refs",
                        json!({"ref":format!("refs/heads/{}",self.branch),"sha":tip}),
                    )
                    .await;
            } else if !res.status().is_success() {
                return Err("Cannot check the reserved branch.");
            }
        }
        let tip = if let Some(tip) = &self.tip {
            tip.clone()
        } else if matches!(self.stage.as_str(), "Pending" | "Retry") {
            let tip = self.create_commit().await?;
            self.current().await?;
            self.stage("Ref", Some(&tip))?;
            let _ = self
                .post(
                    "/git/refs",
                    json!({"ref":format!("refs/heads/{}",self.branch),"sha":tip}),
                )
                .await;
            tip
        } else {
            return Err("Draft commit creation was interrupted before its ID was recorded.");
        };
        if self.stage != "Pull" && self.stage != "Lookup" {
            self.verify_ref(&tip).await?;
            self.current().await?;
            self.stage("Pull", Some(&tip))?;
            let body = json!({"title":format!("Proposed changes for PR {}",self.number),"draft":true,"head":self.branch,"base":self.target,"body":format!("Verified against {}.\n\n<!-- {} -->",self.sha,self.branch)});
            if let Ok(pr) = self.post("/pulls", body).await
                && let Some(n) = self.matches(&pr, &tip)
            {
                return Ok(n);
            }
        }
        self.lookup(&tip)
            .await?
            .ok_or("Draft PR delivery is uncertain. Check the reserved branch on GitHub.")
    }
    async fn lookup(&self, tip: &str) -> Remote<Option<u64>> {
        let owner = self.repo.split('/').next().unwrap_or_default();
        let list = self
            .get(&format!(
                "/pulls?state=all&head={owner}:{}&per_page=100",
                self.branch
            ))
            .await?;
        let prs = list.as_array().ok_or("Cannot verify draft PR history.")?;
        if prs.is_empty() {
            return Ok(None);
        }
        prs.iter()
            .find_map(|pr| self.matches(pr, tip))
            .map(Some)
            .ok_or("A different PR already uses the reserved branch.")
    }
}
pub async fn work(db: &Store, client: &Client, run: i64) -> Db<()> {
    let next=db.0.lock().unwrap().query_row("SELECT p.run,p.repo,p.number,p.sha,a.base,p.branch,p.target,p.stage,p.tip,d.body,p.digest FROM proposals p JOIN automatic a USING(run) JOIN drafts d USING(run) WHERE p.run=? AND stage IN ('Pending','Commit','Ref','Pull','Lookup','Retry')",[run],|r|{
        let repo:String=r.get(1)?;
        Ok(Proposal{db,client,id:r.get(0)?,url:format!("{}/repos/{repo}",endpoint("https://api.github.com")),repo,number:r.get(2)?,sha:r.get(3)?,base:r.get(4)?,branch:r.get(5)?,target:r.get(6)?,stage:r.get(7)?,tip:r.get(8)?,draft:r.get(9)?,digest:r.get(10)?,token:setting("MERGEYARD_GITHUB_WRITE_TOKEN").unwrap_or_default()})
    }).optional()?;
    let Some(p) = next else { return Ok(()) };
    // A long series of object reads should not occupy a worker indefinitely.
    // Treat a timeout like any other ambiguous delivery, never a blind retry.
    let outcome = tokio::time::timeout(crate::publication::operation_timeout(), p.deliver())
        .await
        .unwrap_or(Err("Draft PR operation timed out."));
    let mut conn = db.0.lock().unwrap();
    let tx = conn.transaction()?;
    let (stage, state, detail, remote) = match outcome {
        Ok(n) => (
            "Published",
            "Done",
            format!("Draft PR #{n} opened from {}", p.branch),
            Some(n),
        ),
        Err(reason) => {
            let before_write: bool = tx.query_row(
                "SELECT stage IN ('Pending','Retry') AND tip IS NULL FROM proposals WHERE run=?",
                [p.id],
                |r| r.get(0),
            )?;
            let detail = if before_write {
                format!(
                    "{reason} This attempt sent no writes. Retry the approved draft after resolving the issue."
                )
            } else {
                format!(
                    "{reason} Check {} before making changes. No automatic resend.",
                    p.branch
                )
            };
            tx.execute(
                "INSERT OR REPLACE INTO problems(repo,code,detail,run) VALUES(?,?,?,?)",
                params![p.repo, format!("proposal-{}", p.id), detail, p.id],
            )?;
            ("Check", "Blocked", detail, None)
        }
    };
    tx.execute(
        "UPDATE proposals SET stage=?,remote=? WHERE run=?",
        params![stage, remote, p.id],
    )?;
    tx.execute(
        "UPDATE runs SET state=?,result=?,updated=unixepoch() WHERE id=?",
        params![state, detail, p.id],
    )?;
    tx.commit()
}
