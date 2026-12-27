// Draft PRs use an exclusively named, create-only ref. A step that pushes to
// the pull request adds one commit on top of the reviewed one and never forces.
// No other existing ref is ever updated. One publisher per project posts.
use crate::{
    edits::{Edit, blob_id, fingerprint},
    github::{Access, Credential, Pull, credential},
    projects::PushMode,
    review::{GITHUB, endpoint, read},
    store::{Job, Store},
    workflow::requests::{self, Text},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::Client;
use rusqlite::{OptionalExtension, Transaction, params};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
type Db<T> = rusqlite::Result<T>;
type Remote<T> = Result<T, &'static str>;

// The project setting stands in for the approval. The publisher picks the run
// up, reads the live PR and then follows the same path as an approved draft.
const AUTO: &str = "The project setting opens this draft PR automatically.";
const AUTO_PUSH: &str = "The project setting pushes this change to the pull request automatically.";
const MOVED: &str = "The original pull request changed. No further writes allowed.";
const NO_ACCESS: &str = "Check the GitHub App or publication token under Integrations → GitHub.";
const NEWER: &str = "A newer commit arrived on the pull request branch. Nothing was pushed.";
/// Fixes and draft PRs that one pull request can receive.
const LIMIT: u32 = 3;

pub fn bind(tx: &Transaction<'_>, id: i64, push: bool) -> Db<()> {
    let (repo, request) = tx.query_row("SELECT repo,number<0 FROM runs WHERE id=?", [id], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?))
    })?;
    let mode = crate::projects::push_mode(tx, &repo)?;
    if push && mode == PushMode::Off {
        tx.execute("UPDATE runs SET state='Skipped',result='Push skipped. This project does not allow pushes to pull request branches. Change it under Draft access in Projects.' WHERE id=?",[id])?;
        return Ok(());
    }
    let full = tx.query_row(
        "SELECT count(*)>=?2 FROM proposals p JOIN runs r USING(repo,number) WHERE r.id=?1",
        params![id, LIMIT],
        |r| r.get::<_, bool>(0),
    )?;
    if push && full {
        let detail = format!(
            "This pull request already received {LIMIT} fixes. Continue by hand or decide on the remaining findings."
        );
        tx.execute(
            "UPDATE runs SET state='Skipped',result=? WHERE id=?",
            params![detail, id],
        )?;
        tx.execute("INSERT INTO problems(repo,code,detail,run) SELECT repo,'fix-limit-'||number,?,id FROM runs WHERE id=? ON CONFLICT(repo,code) DO UPDATE SET hits=hits+1,detail=excluded.detail,run=excluded.run",params![detail,id])?;
        return Ok(());
    }
    let reason:Option<String>=tx.query_row("SELECT CASE
        WHEN p.publish=0 THEN 'Draft PR skipped. Project publication is off.'
        WHEN d.body IS NULL OR b.answer<>1 THEN 'Draft PR skipped. No step changed code before it.'
        WHEN (SELECT count(*) FROM proposals WHERE repo=r.repo AND number=r.number)>=3 THEN 'Draft PR skipped. Three publication attempts already exist for this work.'
        END FROM runs r JOIN projects p USING(repo) JOIN bindings c ON c.run=r.id JOIN bindings b ON b.run=c.parent
        JOIN step_info i ON i.run_id=b.run LEFT JOIN drafts d ON d.run=r.id WHERE r.id=?", [id],|r|r.get(0))?;
    let auto = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM automatic WHERE run=?)",
        [id],
        |r| r.get::<_, bool>(0),
    )? && if push {
        mode == PushMode::Auto
    } else {
        crate::projects::publishes_drafts(tx, &repo)?
    };
    let (state, msg) = match reason.as_deref() {
        Some(reason) => ("Skipped", reason),
        None if auto => ("Awaiting approval", if push { AUTO_PUSH } else { AUTO }),
        None if push => (
            "Awaiting approval",
            "Review the change. Approval adds it to the pull request branch as a new commit.",
        ),
        None if request => (
            "Awaiting approval",
            "Review the change. Approval opens a draft PR for the branch it started from.",
        ),
        None => (
            "Awaiting approval",
            "Review the change. Approval creates a new branch and opens a draft PR targeting the source PR branch.",
        ),
    };
    tx.execute(
        "UPDATE runs SET state=?,result=? WHERE id=?",
        params![state, msg, id],
    )?;
    Ok(())
}
pub fn enqueue(tx: &Transaction<'_>, job: &Job, sha: &str, pr: &Value) -> Db<bool> {
    let push = tx
        .query_row("SELECT push FROM step_info WHERE run_id=?", [job.id], |r| {
            r.get::<_, bool>(0)
        })
        .optional()?
        .unwrap_or(false);
    if push && crate::projects::push_mode(tx, &job.repo)? == PushMode::Off {
        return Ok(false);
    }
    let started = tx
        .query_row("SELECT branch FROM starts WHERE run=?", [job.id], |r| {
            r.get::<_, String>(0)
        })
        .optional()?;
    // Work that began on another branch goes back to that branch.
    let target = started.as_deref().or_else(|| {
        pr["head"]["ref"].as_str().filter(|s| {
            !s.is_empty()
                && !s.starts_with("mergeyard/")
                && !s.starts_with("refs/")
                && *s != pr["base"]["ref"].as_str().unwrap_or_default()
                && (!push || pr["base"]["repo"]["default_branch"] != **s)
        })
    });
    let Some(target) = target else {
        tx.execute("UPDATE runs SET state='Skipped',result='Cannot target this branch. Choose a pull request from a separate feature branch outside the reserved mergeyard/ namespace.' WHERE id=?",[job.id])?;
        return Ok(true);
    };
    let draft: String = tx.query_row("SELECT body FROM drafts WHERE run=?", [job.id], |r| {
        r.get(0)
    })?;
    let edits: Vec<Edit> =
        serde_json::from_str(&draft).map_err(|_| rusqlite::Error::InvalidQuery)?;
    if edits.is_empty()
        || edits
            .iter()
            .any(|e| crate::edits::check_access(tx, &job.repo, e.actor(), e.path()).is_err())
    {
        return Ok(false);
    }
    let branch = format!(
        "mergeyard/{}-{}",
        job.subject(),
        uuid::Uuid::new_v4().simple()
    );
    if tx.execute("INSERT OR IGNORE INTO proposals(run,repo,number,sha,branch,target,stage,digest)
        SELECT ?1,?2,?3,?4,?5,?6,'Pending',?7 FROM projects p JOIN policies w USING(repo) JOIN automatic a ON a.run=?1
        WHERE p.repo=?2 AND w.enabled AND w.version=a.version AND p.publish AND (SELECT count(*) FROM proposals WHERE repo=?2 AND number=?3)<3
        AND EXISTS(SELECT 1 FROM drafts WHERE run=?1)",params![job.id,job.repo,job.number,sha,branch,target,fingerprint(&draft)])?!=1{return Ok(false)}
    tx.execute(
        "UPDATE runs SET state='Publishing',result=? WHERE id=?",
        params![
            if push {
                "Preparing the commit"
            } else {
                "Preparing approved draft PR"
            },
            job.id
        ],
    )?;
    Ok(true)
}
struct File {
    original: Option<(String, String)>,
    mode: String,
    /// Object ID of the current state. None when the file does not exist.
    sha: Option<String>,
    data: Option<Vec<u8>>,
    crlf: bool,
}
impl File {
    fn set(&mut self, data: Vec<u8>) {
        self.sha = Some(blob_id(&data));
        self.data = Some(data);
        if self.mode.is_empty() {
            self.mode = "100644".into();
        }
    }
    fn published(&self) -> Option<Vec<u8>> {
        let data = self.data.clone()?;
        if !self.crlf {
            return Some(data);
        }
        Some(match String::from_utf8(data) {
            Ok(text) => text
                .replace("\r\n", "\n")
                .replace('\n', "\r\n")
                .into_bytes(),
            Err(e) => e.into_bytes(),
        })
    }
}
struct Proposal<'a> {
    db: &'a Store,
    client: &'a Client,
    id: i64,
    repo: String,
    number: i64,
    /// The Slack request that this work belongs to instead of a pull request.
    request: Option<Text>,
    sha: String,
    base: String,
    branch: String,
    target: String,
    stage: String,
    tip: Option<String>,
    draft: String,
    digest: Option<String>,
    url: String,
    credential: Credential,
    /// Commit the work began on, when it is not the pull request's.
    start: Option<String>,
    push: bool,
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
                .bearer_auth(self.credential.token()),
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
        if !self.credential.current() {
            return Err(NO_ACCESS);
        }
        let ok=self.db.0.lock().unwrap().query_row("SELECT EXISTS(SELECT 1 FROM automatic a JOIN runs r ON r.id=a.run JOIN projects p USING(repo) JOIN policies w USING(repo) WHERE a.run=? AND r.state='Publishing' AND w.version=a.version AND w.enabled AND p.publish AND (
            EXISTS(SELECT 1 FROM approvals v JOIN devices d ON d.device=v.device WHERE v.run=a.run AND v.answer AND d.revoked IS NULL AND d.expires>unixepoch() AND d.role='admin')
            OR (NOT EXISTS(SELECT 1 FROM approvals v WHERE v.run=a.run) AND CASE WHEN ?2 THEN EXISTS(SELECT 1 FROM push_policy c WHERE c.repo=r.repo AND c.mode=2) ELSE EXISTS(SELECT 1 FROM code_policy c WHERE c.repo=r.repo AND c.auto_publish) END))
            AND (NOT ?2 OR EXISTS(SELECT 1 FROM push_policy c WHERE c.repo=r.repo AND c.mode>0)))",params![self.id,self.push],|r|r.get::<_,bool>(0)).unwrap_or(false);
        if !ok {
            return Err("Publication policy or approval has changed.");
        }
        Ok(())
    }
    async fn current(&self) -> Remote<()> {
        self.enabled()?;
        // Only the approved change and its fixed starting commit count here.
        if self.request.is_some() {
            return Ok(());
        }
        let pr = self.get(&format!("/pulls/{}", self.number)).await?;
        if self.push && pr["state"] == "open" && pr["head"]["sha"] != self.sha {
            return Err(NEWER);
        }
        if pr["state"] != "open"
            || pr["draft"] != false
            || pr["head"]["sha"] != self.sha
            || (self.start.is_none() && pr["head"]["ref"] != self.target)
            || pr["base"]["sha"] != self.base
            || !pr["head"]["repo"]["full_name"]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case(&self.repo))
        {
            return Err(MOVED);
        }
        Ok(())
    }
    async fn post(&self, path: &str, body: Value) -> Remote<Value> {
        self.send(reqwest::Method::POST, path, body).await
    }
    async fn send(&self, method: reqwest::Method, path: &str, body: Value) -> Remote<Value> {
        self.enabled()?;
        read(
            self.client
                .request(method, format!("{}{path}", self.url))
                .bearer_auth(self.credential.token())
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
    /// The file at the original commit, or None when the path does not exist.
    async fn original(
        &self,
        trees: &mut HashMap<String, Value>,
        root: &str,
        path: &str,
    ) -> Remote<Option<(String, String)>> {
        let mut tree = root.to_owned();
        let mut parts = path.split('/').peekable();
        while let Some(part) = parts.next() {
            if !trees.contains_key(&tree) {
                let node = self.get(&format!("/git/trees/{tree}")).await?;
                trees.insert(tree.clone(), node);
            }
            let node = &trees[&tree];
            let item = node["tree"]
                .as_array()
                .ok_or("Could not verify the draft source tree.")?
                .iter()
                .find(|i| i["path"] == part);
            let Some(item) = item else {
                if node["truncated"] == true {
                    return Err("Could not verify the draft source tree.");
                }
                return Ok(None);
            };
            if parts.peek().is_none() {
                let mode = item["mode"].as_str().unwrap_or_default();
                if item["type"] != "blob" || !matches!(mode, "100644" | "100755") {
                    return Err("Only regular files can be published.");
                }
                return Ok(Some((mode.to_owned(), oid(&item["sha"])?)));
            }
            if item["type"] != "tree" {
                return Ok(None);
            }
            tree = oid(&item["sha"])?;
        }
        Ok(None)
    }
    async fn blob(&self, sha: &str) -> Remote<Vec<u8>> {
        let blob = self.get(&format!("/git/blobs/{sha}")).await?;
        STANDARD
            .decode(
                blob["content"]
                    .as_str()
                    .ok_or("Missing source blob.")?
                    .replace(['\n', '\r'], ""),
            )
            .map_err(|_| "Invalid source blob.")
    }
    async fn create_commit(&self) -> Remote<String> {
        const MOVED: &str = "The draft no longer matches the original source.";
        self.current().await?;
        let parent = self.start.as_deref().unwrap_or(&self.sha);
        let edits: Vec<Edit> =
            serde_json::from_str(&self.draft).map_err(|_| "Draft needs to be verified again.")?;
        if edits.iter().any(|e| !self.credential.may_change(e.path())) {
            return Err(
                "The GitHub App may not change workflow files. Give it write access to Workflows on GitHub.",
            );
        }
        let root = oid(&self.get(&format!("/git/commits/{parent}")).await?["tree"]["sha"])?;
        let mut trees = HashMap::new();
        let mut files = BTreeMap::<String, File>::new();
        for edit in edits {
            let path = edit.path().to_owned();
            if !crate::edits::safe_path(&path) {
                return Err("Invalid draft path or change.");
            }
            if !files.contains_key(&path) {
                let original = self.original(&mut trees, &root, &path).await?;
                let (mode, sha) = original.clone().unzip();
                files.insert(
                    path.clone(),
                    File {
                        original,
                        mode: mode.unwrap_or_default(),
                        sha,
                        data: None,
                        crlf: false,
                    },
                );
            }
            let file = files.get_mut(&path).ok_or("Missing draft file.")?;
            match edit {
                Edit::Text(e) => {
                    let raw = match (&file.data, &file.sha) {
                        (Some(data), _) => data.clone(),
                        (None, Some(sha)) => self.blob(sha).await?,
                        _ => return Err(MOVED),
                    };
                    let source = String::from_utf8(raw).map_err(|_| "Invalid source text.")?;
                    if e.before.is_empty()
                        || fingerprint(&source) != e.source
                        || source.matches(&e.before).count() != 1
                    {
                        return Err(MOVED);
                    }
                    file.set(source.replacen(&e.before, &e.after, 1).into_bytes());
                }
                Edit::File(e) => {
                    if e.base != file.sha {
                        // Git stores some checkouts with other line endings
                        // than the committed blob. Keep the original style.
                        let (Some(base), Some(sha), None) = (&e.base, &file.sha, &file.data) else {
                            return Err(MOVED);
                        };
                        let raw = self.blob(sha).await?;
                        let text = std::str::from_utf8(&raw).map_err(|_| MOVED)?;
                        let plain = text.replace("\r\n", "\n");
                        if blob_id(plain.as_bytes()) != *base
                            || text.matches("\r\n").count() != text.matches('\n').count()
                        {
                            return Err(MOVED);
                        }
                        file.crlf = true;
                    }
                    match e.bytes()? {
                        Some(data) if matches!(e.mode.as_str(), "100644" | "100755") => {
                            file.mode = e.mode.clone();
                            file.set(data);
                        }
                        None => {
                            file.sha = None;
                            file.data = None;
                        }
                        _ => return Err("Only regular files can be published."),
                    }
                }
            }
        }
        let mut tree = Vec::new();
        for (path, file) in files {
            let old = file.original.as_ref();
            let Some(sha) = &file.sha else {
                if old.is_some() {
                    tree.push(json!({"path":path,"mode":"100644","type":"blob","sha":null}));
                }
                continue;
            };
            let data = file.published();
            let same = match &data {
                Some(data) => old.is_some_and(|(_, original)| *original == blob_id(data)),
                None => old.is_some_and(|(_, original)| original == sha),
            };
            if same && old.is_some_and(|(mode, _)| *mode == file.mode) {
                continue;
            }
            let mut item = json!({"path":path,"type":"blob","mode":file.mode});
            match data.map(String::from_utf8) {
                None => item["sha"] = json!(sha),
                Some(Ok(text)) if !text.contains('\0') => item["content"] = json!(text),
                Some(data) => {
                    self.stage("Commit", None)?;
                    let data = data.map_or_else(|e| e.into_bytes(), String::into_bytes);
                    let made = self
                        .post(
                            "/git/blobs",
                            json!({"content":STANDARD.encode(&data),"encoding":"base64"}),
                        )
                        .await?;
                    let made = oid(&made["sha"])?;
                    if made != blob_id(&data) {
                        return Err("GitHub stored a different file than the reviewed one.");
                    }
                    item["sha"] = json!(made);
                }
            }
            tree.push(item);
        }
        if tree.is_empty() {
            return Err("The draft has no net changes.");
        }
        // A crash during either POST leaves the remote outcome unknown.
        // Record intent before the first write, even without a commit ID.
        self.stage("Commit", None)?;
        let tree = oid(&self
            .post("/git/trees", json!({"base_tree":root,"tree":tree}))
            .await?["sha"])?;
        let message = match &self.request {
            Some(text) => format!(
                "{}\n\nSlack request {}\nMergeYard {}",
                text.title, -self.number, self.branch
            ),
            None => format!(
                "Apply {}draft for PR {}\n\nMergeYard {}",
                if self.approved() { "reviewed " } else { "" },
                self.number,
                self.branch
            ),
        };
        oid(&self
            .post(
                "/git/commits",
                json!({"tree":tree,"parents":[parent],"message":message}),
            )
            .await?["sha"])
    }
    fn description(&self) -> (String, String) {
        let proof = format!(
            "Based on {}. {}\n\n<!-- {} -->",
            self.sha,
            if self.tested() {
                "A test step of the workflow passed."
            } else {
                "No test step of the workflow ran on this change."
            },
            self.branch
        );
        match &self.request {
            Some(text) => (
                text.title.clone(),
                format!(
                    "Slack request {}\n\n{}\n\n{proof}",
                    -self.number, text.definition
                ),
            ),
            None => (format!("Proposed changes for PR {}", self.number), proof),
        }
    }
    /// Whether a test step passed after the last step that wrote code.
    fn tested(&self) -> bool {
        self.db
            .0
            .lock()
            .unwrap()
            .query_row(
                "WITH RECURSIVE earlier(run) AS (
                    SELECT parent FROM bindings WHERE run=?
                    UNION SELECT b.parent FROM earlier e JOIN bindings b USING(run)
                        JOIN step_info i ON i.run_id=e.run WHERE i.type<>'write')
                 SELECT EXISTS(SELECT 1 FROM earlier e JOIN bindings b USING(run)
                    JOIN step_info i ON i.run_id=e.run
                    WHERE i.type='command' AND b.answer=1)",
                [self.id],
                |r| r.get(0),
            )
            .unwrap_or(false)
    }
    fn approved(&self) -> bool {
        self.db
            .0
            .lock()
            .unwrap()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM approvals WHERE run=?)",
                [self.id],
                |r| r.get(0),
            )
            .unwrap_or(false)
    }
    async fn verify_ref(&self, tip: &str) -> Remote<()> {
        let found = self.get(&format!("/git/ref/heads/{}", self.branch)).await?;
        if found["object"]["sha"] != tip || found["object"]["type"] != "commit" {
            return Err("The reserved draft branch does not match the approved commit.");
        }
        Ok(())
    }
    async fn head(&self) -> Remote<String> {
        let found = self.get(&format!("/git/ref/heads/{}", self.target)).await?;
        oid(&found["object"]["sha"])
    }
    async fn pushed(&self, tip: &str) -> Remote<bool> {
        let head = self.head().await?;
        if head == tip || head == self.sha {
            return Ok(head == tip);
        }
        // Someone may have continued on top of an earlier, successful push.
        let status = self.get(&format!("/compare/{tip}...{head}")).await?;
        match status["status"].as_str() {
            Some("ahead" | "identical") => Ok(true),
            Some("behind" | "diverged") => Err(NEWER),
            _ => Err("Cannot compare the pull request branch with the prepared commit."),
        }
    }
    async fn push(&self) -> Remote<String> {
        let tip = match &self.tip {
            Some(tip) => {
                if self.pushed(tip).await? {
                    return Ok(tip.clone());
                }
                // Only a human can authorize another attempt.
                if self.stage != "Retry" {
                    return Err("The commit is not on the pull request branch.");
                }
                tip.clone()
            }
            None if matches!(self.stage.as_str(), "Pending" | "Retry") => {
                self.create_commit().await?
            }
            None => return Err("No commit was recorded. Nothing was pushed."),
        };
        self.current().await?;
        self.stage("Ref", Some(&tip))?;
        // The commit has the reviewed one as its parent, so a fast-forward
        // is refused as soon as the branch contains anything else.
        let _ = self
            .send(
                reqwest::Method::PATCH,
                &format!("/git/refs/heads/{}", self.target),
                json!({"sha":tip,"force":false}),
            )
            .await;
        if self.pushed(&tip).await? {
            return Ok(tip);
        }
        Err(
            "GitHub did not accept the push. Check branch protection and the write access of the GitHub App or publication token.",
        )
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
                .bearer_auth(self.credential.token())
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
            let (title, text) = self.description();
            let body = json!({"title":title,"draft":true,"head":self.branch,"base":self.target,"body":text});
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
// Drafts that need no approval. After a failed attempt, wait a while.
pub(crate) const AUTOMATIC: &str =
    "FROM runs r JOIN automatic a ON a.run=r.id JOIN step_info i ON i.run_id=r.id
     JOIN projects p USING(repo) JOIN policies w USING(repo)
     WHERE r.state='Awaiting approval' AND i.type='proposal' AND p.publish
       AND CASE WHEN i.push THEN EXISTS(SELECT 1 FROM push_policy c WHERE c.repo=r.repo AND c.mode=2)
           ELSE EXISTS(SELECT 1 FROM code_policy c WHERE c.repo=r.repo AND c.auto_publish) END
       AND w.enabled AND w.version=a.version
       AND (r.result LIKE 'The project setting %' OR r.updated<=unixepoch()-30)";
// Queue one draft whose project opens draft PRs without an approval.
async fn enqueue_automatic(db: &Store, client: &Client, run: i64) -> Db<()> {
    let next =
        db.0.lock()
            .unwrap()
            .query_row(
                &format!("SELECT r.id,r.repo,r.number,r.sha,a.base {AUTOMATIC} AND r.id=?"),
                [run],
                |r| {
                    Ok((
                        Job {
                            id: r.get(0)?,
                            repo: r.get(1)?,
                            number: r.get(2)?,
                        },
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                    ))
                },
            )
            .optional()?;
    let Some((job, sha, base)) = next else {
        return Ok(());
    };
    let pr = if let Some(subject) = db.request_subject(&job)? {
        Ok(subject)
    } else {
        Pull::new(client, &job.repo, job.number).read("").await
    };
    let mut conn = db.0.lock().unwrap();
    let tx = conn.transaction()?;
    let wait = |reason: &str| {
        tx.execute(
            "UPDATE runs SET result=?,updated=unixepoch() WHERE id=? AND state='Awaiting approval'",
            params![reason, job.id],
        )
    };
    match pr {
        Err(_) => {
            wait("GitHub is unavailable. Publication continues automatically once it responds.")?;
        }
        Ok(pr)
            if pr["state"] != "open"
                || pr["draft"] != false
                || crate::checks::target(&pr, None) != Some((sha.as_str(), base.as_str()))
                || !pr["head"]["repo"]["full_name"]
                    .as_str()
                    .is_some_and(|s| s.eq_ignore_ascii_case(&job.repo)) =>
        {
            tx.execute("UPDATE runs SET state='Superseded',result='The pull request changed before publication.' WHERE id=? AND state='Awaiting approval'",[job.id])?;
        }
        Ok(pr) => {
            if !enqueue(&tx, &job, &sha, &pr)? {
                wait(
                    "Automatic publication is no longer allowed for this change. Approve or decline it here.",
                )?;
            }
        }
    }
    tx.execute("INSERT INTO events(run) VALUES(?)", [job.id])?;
    tx.commit()
}
pub async fn work(db: &Store, client: &Client, run: i64) -> Db<()> {
    enqueue_automatic(db, client, run).await?;
    let push = db.step(run)?.is_some_and(|s| s.push);
    let start = db.start(run)?.map(|(_, sha)| sha);
    let next=db.0.lock().unwrap().query_row("SELECT p.run,p.repo,p.number,p.sha,a.base,p.branch,p.target,p.stage,p.tip,d.body,p.digest FROM proposals p JOIN automatic a USING(run) JOIN drafts d USING(run) WHERE p.run=? AND stage IN ('Pending','Commit','Ref','Pull','Lookup','Retry')",[run],|r|{
        let repo:String=r.get(1)?;
        Ok(Proposal{db,client,request:None,id:r.get(0)?,url:format!("{}/repos/{repo}",endpoint("https://api.github.com")),repo,number:r.get(2)?,sha:r.get(3)?,base:r.get(4)?,branch:r.get(5)?,target:r.get(6)?,stage:r.get(7)?,tip:r.get(8)?,draft:r.get(9)?,digest:r.get(10)?,credential:Credential::default(),start,push})
    }).optional()?;
    let Some(mut p) = next else { return Ok(()) };
    if p.number < 0 {
        p.request = Some(requests::text(&db.0.lock().unwrap(), -p.number)?);
    }
    // A long series of object reads should not occupy a worker indefinitely.
    // Treat a timeout like any other ambiguous delivery, never a blind retry.
    let delivery = async {
        p.credential = credential(&p.repo, Access::Publish)
            .await
            .map_err(|e| e.1)?
            .ok_or(NO_ACCESS)?;
        if !p.push {
            let n = p.deliver().await?;
            return Ok((format!("Draft PR #{n} opened from {}", p.branch), Some(n)));
        }
        let tip = p.push().await?;
        let short = tip.get(..7).unwrap_or(&tip);
        Ok((format!("Pushed commit {short} to {}", p.target), None))
    };
    let outcome = tokio::time::timeout(crate::publication::operation_timeout(), delivery)
        .await
        .unwrap_or(Err("GitHub publication timed out."));
    let mut conn = db.0.lock().unwrap();
    let tx = conn.transaction()?;
    let (stage, state, detail, remote) = match outcome {
        Ok((detail, remote)) => ("Published", "Done", detail, remote),
        // The newer commit starts its own review. Nothing is left to resolve.
        Err(NEWER) => ("Abandoned", "Superseded", NEWER.into(), None),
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
                    if p.push { &p.target } else { &p.branch }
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
