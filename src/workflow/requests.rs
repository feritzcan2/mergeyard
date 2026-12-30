//! Slack, schedules and issues share one queue. Only Slack settles a definition.
//! Its path begins with Define, which the channel agent and the people in the
//! thread settle. An approval directly after it is given on the definition.
//! Every later step is an ordinary run. Such a run carries the negative ID of
//! its request where others carry a pull request number, and it works on one
//! pinned commit of a branch.
use super::{
    Flow, Step, StepKind, bind, decode,
    triggers::{self, Trigger},
};
use crate::{
    changes::Problem,
    integrations,
    review::{GITHUB, endpoint},
    store::{Job, Store},
};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::{Value, json};
use std::{collections::BTreeSet, time::Duration};

/// The question of the approval that every linked channel has.
pub(crate) const QUESTION: &str = "Approve this definition?";

fn plain(id: &str, gate: &str) -> [Step; 2] {
    [
        json!({"id":id,"name":"Define","type":"define","yes":gate,"no":null}),
        json!({"id":gate,"name":"Approve","type":"approval","instructions":QUESTION,"yes":null,"no":null}),
    ]
    .map(|step| serde_json::from_value(step).unwrap())
}

/// The name, or with a number behind it if it is taken.
pub(crate) fn free(name: &str, taken: impl Fn(&str) -> bool) -> String {
    (1..)
        .map(|n| match n {
            1 => name.to_owned(),
            n => format!("{name}-{n}"),
        })
        .find(|id| !taken(id))
        .unwrap()
}

impl Flow {
    /// A linked channel defines and approves requests. A workflow without a
    /// trigger for them gets it, with these two steps.
    pub(crate) fn with_requests(mut self) -> Self {
        if self.request_entry().is_none() {
            let step = |id: &str| self.find(id).is_some();
            let steps = plain(&free("define", step), &free("approve", step));
            let id = free("slack", |id| self.triggers.iter().any(|t| t.id() == id));
            let entry = steps[0].id.clone();
            self.triggers.push(Trigger::Slack { id, entry });
            self.steps.extend(steps);
        }
        self
    }
    pub(crate) fn only_requests() -> Self {
        Self {
            merged: Vec::new(),
            triggers: vec![],
            entry: String::new(),
            steps: Vec::new(),
        }
        .with_requests()
    }
    /// The define step where requests from an integration begin.
    pub(crate) fn request_entry(&self) -> Option<&str> {
        self.triggers
            .iter()
            .find(|t| !t.watched())
            .map(Trigger::entry)
    }
    /// Whether a pull request or a merge can reach this step.
    pub(crate) fn serves_pulls(&self, id: &str) -> bool {
        self.reachable(
            std::iter::once(self.entry.as_str())
                .chain(self.merged.iter().map(|m| m.entry.as_str())),
            None,
        )
        .contains(id)
    }
    /// Remove only steps that depended on a trigger we disconnected.
    pub(crate) fn drop_detached(&mut self, entries: &[String]) {
        let kept: Vec<_> = {
            let detached = self.reachable(entries.iter().map(String::as_str), None);
            let reached = self.reachable(self.entries(), None);
            self.steps
                .iter()
                .map(|s| !detached.contains(s.id.as_str()) || reached.contains(s.id.as_str()))
                .collect()
        };
        let mut kept = kept.into_iter();
        self.steps.retain(|_| kept.next().unwrap_or(true));
    }
    /// The first step that works on a request once its definition stands.
    pub(crate) fn request_work(&self) -> Option<&Step> {
        first(self, true)
    }
    /// The approval that people give on the definition itself.
    pub(crate) fn request_gate(&self) -> Option<&Step> {
        let define = self.find(self.request_entry()?)?;
        self.find(define.yes.as_deref()?)
            .filter(|s| s.kind == StepKind::Approval)
    }
    /// People settle this step in the conversation, so no run has a result for it.
    pub(super) fn settled_in_conversation(&self, id: &str) -> bool {
        self.find(id).is_some_and(|s| s.kind == StepKind::Define)
            || self.request_gate().is_some_and(|gate| gate.id == id)
    }
    pub(super) fn validate_requests(&self) -> Result<(), Problem> {
        let define = self.steps.iter().find(|s| s.kind == StepKind::Define);
        if self.triggers.iter().filter(|t| !t.watched()).count() > 1 {
            return Err(Problem::invalid(
                "Use one Slack trigger. It serves all Slack channels of the project.",
            ));
        }
        let Some(entry) = self.request_entry() else {
            return match define {
                None => Ok(()),
                Some(s) => Err(Problem::invalid(format!(
                    "“{}” only starts Slack requests. Make it the Slack trigger or remove it.",
                    s.name
                ))),
            };
        };
        let define = define
            .filter(|s| s.id == entry)
            .ok_or_else(|| Problem::invalid("Start the Slack trigger with a define step."))?;
        if self
            .steps
            .iter()
            .any(|s| s.kind == StepKind::Define && s.id != define.id)
        {
            return Err(Problem::invalid(
                "Use one define step. It serves all Slack channels of the project.",
            ));
        }
        let arrives = |id: &str| {
            self.steps
                .iter()
                .any(|s| s.id != define.id && s.routes().any(|next| next == id))
        };
        if self.entries().filter(|id| *id == define.id).count() > 1 {
            return Err(Problem::invalid(format!(
                "“{}” only starts Slack requests. Choose another first step for the other triggers.",
                define.name
            )));
        }
        if arrives(&define.id) {
            return Err(Problem::invalid(format!(
                "No step can lead back to “{}”. In Slack, Change returns a request to it.",
                define.name
            )));
        }
        if let Some(gate) = self.request_gate()
            && (gate.retry.is_some()
                || arrives(&gate.id)
                || self.entries().any(|entry| entry == gate.id))
        {
            return Err(Problem::invalid(format!(
                "“{}” is given in Slack on the definition. It cannot repeat or belong to another path. Add a separate approval.",
                gate.name
            )));
        }
        self.validate_path(&define.id, true)
    }

    pub(super) fn validate_path(&self, entry: &str, thread: bool) -> Result<(), Problem> {
        let mut start: Option<&Step> = None;
        let path = self.reachable([entry], None);
        for step in self.steps.iter().filter(|s| path.contains(s.id.as_str())) {
            if !thread && step.kind == StepKind::Notify && step.recipient.is_none() {
                return Err(Problem::invalid(format!(
                    "“{}” needs a recipient on a path that a schedule, an issue or a branch starts. Choose one Slack person or #channel.",
                    step.name
                )));
            }
            if step.push {
                return Err(Problem::invalid(format!(
                    "This path has no pull request branch, so “{}” cannot push to one. Let it open a draft PR.",
                    step.name
                )));
            }
            if step.kind != StepKind::Write {
                continue;
            }
            if let Some(first) = start.replace(step)
                && first.start != step.start
            {
                return Err(Problem::invalid(format!(
                    "All work on this path starts from one branch. Use the same start for “{}” and “{}”.",
                    first.name, step.name
                )));
            }
        }
        Ok(())
    }
    /// Whether a coding step on this path names another branch.
    pub(super) fn starts_elsewhere(&self, entry: &str, branch: &str) -> bool {
        self.request_branch(entry).is_some_and(|b| b != branch)
    }
    /// Whether a run of this step can belong to a Slack request.
    pub(crate) fn serves_requests(&self, id: &str) -> bool {
        self.request_entry()
            .and_then(|id| self.find(id))
            .is_some_and(|define| self.reachable(define.routes(), None).contains(id))
    }
    /// The branch that the work of a request starts from. None is the default.
    fn request_branch(&self, step: &str) -> Option<&str> {
        let path = self.reachable([step], None);
        self.steps
            .iter()
            .find(|s| s.kind == StepKind::Write && path.contains(s.id.as_str()))
            .map(|s| s.start.as_str())
            .filter(|s| !s.is_empty() && *s != super::TARGET)
    }
}

/// Linked channels define and approve requests, whatever the workflow says.
pub(crate) fn linked(db: &Connection, repo: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM slack_links WHERE repo=?)",
        [repo],
        |r| r.get(0),
    )
}
/// Gives the saved workflow of a project its trigger for requests, when a
/// channel is linked. Without a workflow, the first one gets it: saving one
/// here would start the automation of the project.
/// Returns whether the workflow changed.
pub(crate) fn connect(tx: &Transaction<'_>, repo: &str) -> crate::changes::Result<bool> {
    let Some((version, flow)) = latest(tx, repo)? else {
        return Ok(false);
    };
    if flow.request_entry().is_some() {
        return Ok(false);
    }
    let flow = flow.with_requests();
    if flow.steps.len() > 32 {
        return Err(Problem::invalid(
            "The first Slack channel adds two steps to the workflow, which can have 32 in total. Remove steps first.",
        ));
    }
    write(tx, repo, version, &flow)?;
    Ok(true)
}
/// The same for a database of an earlier version. An unreadable workflow stays
/// as it is and is reported where it is used.
pub(crate) fn link(tx: &Transaction<'_>, repo: &str) -> rusqlite::Result<()> {
    match latest(tx, repo) {
        Ok(Some((version, flow))) if flow.request_entry().is_none() => {
            write(tx, repo, version, &flow.with_requests())
        }
        _ => Ok(()),
    }
}
fn write(tx: &Transaction<'_>, repo: &str, version: i64, flow: &Flow) -> rusqlite::Result<()> {
    tx.execute(
        "INSERT INTO workflows(repo,version,body) VALUES(?,?+1,?)",
        params![repo, version, json!(flow).to_string()],
    )?;
    // The steps that somebody reviewed are the same as before.
    tx.execute(
        "INSERT INTO reviewed_flows(repo,version) SELECT repo,version+1 FROM reviewed_flows WHERE repo=? AND version=?",
        params![repo, version],
    )?;
    Ok(())
}
/// The graph that the snapshot shows for a project without a workflow: the
/// steps of its channels. None leaves the saved one.
pub(crate) fn shown(db: &Connection, project: &Value) -> rusqlite::Result<Option<String>> {
    if project["graph"].is_string() || !linked(db, project["repo"].as_str().unwrap_or_default())? {
        return Ok(None);
    }
    Ok(Some(json!(Flow::only_requests()).to_string()))
}
pub(crate) fn latest(db: &Connection, repo: &str) -> rusqlite::Result<Option<(i64, Flow)>> {
    db.query_row(
        "SELECT version,body FROM workflows WHERE repo=? ORDER BY version DESC LIMIT 1",
        [repo],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()?
    .map(|(version, body)| Ok((version, decode(body)?)))
    .transpose()
}

/// The approval to ask for under a new definition, or None to go on without.
pub(crate) fn question(db: &Connection, repo: &str) -> rusqlite::Result<Option<String>> {
    Ok(match latest(db, repo)? {
        Some((_, flow)) if flow.request_entry().is_some() => {
            flow.request_gate().map(|gate| gate.instructions.clone())
        }
        _ => Some(QUESTION.into()),
    })
}

/// The first step that needs a run, after the definition was settled.
fn first(flow: &Flow, yes: bool) -> Option<&Step> {
    let route = match flow.request_gate() {
        Some(gate) if yes => &gate.yes,
        Some(gate) => &gate.no,
        None if yes => &flow.find(flow.request_entry()?)?.yes,
        None => &None,
    };
    flow.find(route.as_deref()?)
}

/// Records that work may start, in the transaction of the decision. A worker
/// begins the runs, because pinning the commit needs GitHub.
pub(crate) fn release(
    tx: &Transaction<'_>,
    id: i64,
    repo: &str,
    yes: bool,
) -> rusqlite::Result<bool> {
    if latest(tx, repo)?.is_none_or(|(_, flow)| first(&flow, yes).is_none()) {
        return Ok(false);
    }
    tx.execute(
        "INSERT OR IGNORE INTO request_work(request,answer,state) VALUES(?,?,'Pending')",
        params![id, yes],
    )?;
    Ok(true)
}

/// Starts blocked work again, or all of it after someone stopped the runs.
pub(crate) fn restart(tx: &Transaction<'_>, id: i64) -> rusqlite::Result<bool> {
    let again = tx.execute(
        // A draft that reached GitHub is continued there, never opened twice.
        "UPDATE request_work SET state='Pending' WHERE request=?1 AND NOT EXISTS(SELECT 1 FROM published WHERE number=-?1 AND tip IS NOT NULL)
         AND (state='Blocked' OR (state='Started'
           AND (SELECT state FROM runs WHERE number=-?1 ORDER BY id DESC LIMIT 1) IN ('Superseded','Cancelled')
           AND NOT EXISTS(SELECT 1 FROM runs WHERE number=-?1 AND state NOT IN ('Superseded','Cancelled','Done','Skipped'))))",
        [id],
    )? == 1;
    if again {
        solved(tx, id)?;
    }
    Ok(again)
}

/// Takes a request up again whose work could not start. The agent answers the
/// new message, and the work follows from that answer.
pub(crate) fn reopen(tx: &Transaction<'_>, id: i64) -> rusqlite::Result<bool> {
    let open = tx.execute(
        "DELETE FROM request_work WHERE request=?1 AND state='Blocked'
         AND NOT EXISTS(SELECT 1 FROM published WHERE number=-?1 AND tip IS NOT NULL)",
        [id],
    )? == 1;
    if open {
        solved(tx, id)?;
    }
    Ok(open)
}
pub(crate) fn solved(tx: &Transaction<'_>, id: i64) -> rusqlite::Result<()> {
    tx.execute(
        "DELETE FROM problems WHERE code=?",
        [format!("slack-request-{id}")],
    )?;
    Ok(())
}

/// The words of a message without Slack's markup, on one line.
fn title(text: &str, id: i64) -> String {
    let mut words = String::new();
    let mut rest = text;
    while let Some((before, after)) = rest.split_once('<') {
        words.push_str(before);
        let Some((mark, after)) = after.split_once('>') else {
            break;
        };
        if !mark.starts_with(['@', '#', '!']) {
            words.push_str(mark.rsplit('|').next().unwrap_or_default());
        }
        rest = after;
    }
    words.push_str(rest);
    let line = words.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.is_empty() {
        return format!("Slack request #{id}");
    }
    let mut short: String = line.chars().take(90).collect();
    if short.len() < line.len() {
        short.push('…');
    }
    // GitHub must not notify anyone because of these words.
    short.replace('@', "＠")
}

pub(crate) struct Text {
    pub title: String,
    pub definition: String,
}
/// The final definition is the reply to the newest message.
pub(crate) fn text(db: &Connection, id: i64) -> rusqlite::Result<Text> {
    db.query_row(
        "SELECT (SELECT body FROM request_messages WHERE request=q.id ORDER BY id LIMIT 1),p.body
         FROM requests q JOIN replies p ON p.request=q.id AND p.revision=q.revision WHERE q.id=?",
        [id],
        |r| {
            Ok(Text {
                title: title(&r.get::<_, Option<String>>(0)?.unwrap_or_default(), id),
                definition: r.get(1)?,
            })
        },
    )
}

/// What people wrote before the definition and what the channel's agent
/// answered, for reading. The definition itself is not part of it.
fn thread(db: &Connection, id: i64, secrets: &[String]) -> rusqlite::Result<String> {
    let mut rows = db.prepare(
        "SELECT coalesce((SELECT name FROM slack_names WHERE id=m.author LIMIT 1),m.author),m.body,
           (SELECT p.body FROM replies p JOIN requests q ON q.id=p.request
            WHERE p.request=?1 AND p.revision=m.n AND p.revision<q.revision AND p.delivery='Delivered')
         FROM (SELECT author,body,row_number() OVER (ORDER BY id) n FROM request_messages
               WHERE request=?1) m ORDER BY m.n",
    )?;
    let mut rows = rows.query([id])?;
    let mut text = String::new();
    while let Some(row) = rows.next()? {
        let (name, body) = (row.get::<_, String>(0)?, row.get::<_, String>(1)?);
        text.push_str(&format!("{name}:\n{body}\n\n"));
        if let Some(reply) = row.get::<_, Option<String>>(2)? {
            text.push_str(&format!("Agent:\n{reply}\n\n"));
        }
    }
    Ok(super::inputs::redact(text, secrets))
}

impl Store {
    /// What a run of a request works on, in the shape GitHub gives a
    /// pull request. None for a run of a pull request.
    pub(crate) fn request_subject(&self, job: &Job) -> rusqlite::Result<Option<Value>> {
        let Some(id) = job.request() else {
            return Ok(None);
        };
        let paths = self.published_files(job.id)?;
        let secrets = crate::connections::secrets();
        self.read(|db| {
            let (branch, sha, author) = db.query_row(
                "SELECT s.branch,s.sha,coalesce(n.name,q.author) FROM starts s JOIN requests q ON q.id=?
                 LEFT JOIN slack_names n ON n.id=q.author WHERE s.run=?",
                params![id, job.id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                },
            )?;
            let (data, author, thread) = match triggers::source(db, id)? {
                Some(data) => {
                    let login = data["author"].as_str().unwrap_or_default().to_owned();
                    (data, login, None)
                }
                None => {
                    let text = text(db, id)?;
                    let data = json!({"title":text.title,"definition":text.definition});
                    (data, author, Some(thread(db, id, &secrets)?))
                }
            };
            let labels: Vec<_> = data["labels"].as_array().into_iter().flatten()
                .map(|name| json!({"name":name})).collect();
            let place = json!({"ref":branch,"sha":sha,"repo":{"full_name":job.repo}});
            Ok(Some(json!({
                "state":"open","draft":false,"title":data["title"],"labels":labels,
                "user":{"login":author},"head":place,"base":place,
                "changed_files":paths.len(),"paths":paths,"request":data,"thread":thread,
            })))
        })
    }
}

const OFF: &str = "The request was approved, but automation is off for this project, so no work started. Turn it on in the Settings of the project, then choose Start work.";
const CHANGED: &str =
    "The workflow or its automation changed while the work was starting. Try again.";
const STORAGE: &str = "Cannot read the workflow. Check available disk space, then try again.";

struct Plan {
    entry: String,
    trigger: Option<Trigger>,
    version: i64,
    policy: i64,
    branch: Option<String>,
}
/// Whether the work may start now. The error tells what to change first.
fn check(
    db: &Connection,
    repo: &str,
    yes: bool,
    data: Option<&Value>,
) -> rusqlite::Result<Result<Option<Plan>, &'static str>> {
    let Some((version, flow)) = latest(db, repo)? else {
        return Ok(Ok(None));
    };
    let trigger = data.and_then(|s| {
        flow.triggers
            .iter()
            .find(|t| s["triggerId"] == t.id() && s["kind"] == t.kind())
    });
    let step = match data {
        Some(_) => trigger.and_then(|t| flow.find(t.entry())),
        None => first(&flow, yes),
    };
    let Some(step) = step else {
        return Ok(Ok(None));
    };
    let policy = db
        .query_row(
            "SELECT version FROM policies WHERE repo=? AND enabled",
            [repo],
            |r| r.get::<_, i64>(0),
        )
        .optional()?;
    let Some(policy) = policy else {
        return Ok(Err(OFF));
    };
    Ok(Ok(Some(Plan {
        entry: step.id.clone(),
        trigger: trigger.cloned(),
        version,
        policy,
        branch: flow.request_branch(&step.id).map(str::to_owned),
    })))
}

/// Why work cannot start from a branch.
enum Missing {
    Client,
    Repository,
    /// In the words of the computer that asked.
    Source(String),
    Branch {
        name: String,
        default: String,
    },
}
/// The branch to start from and its present commit.
pub(crate) async fn commit(
    db: &Store,
    repo: &str,
    branch: Option<String>,
) -> Result<(String, String), String> {
    pin(db, repo, branch)
        .await
        .map(|(branch, sha, _)| (branch, sha))
}
/// Asks a project's own Git server again before the work stops. Reading from
/// GitHub has its own way to do that.
async fn patient(
    db: &Store,
    repo: &str,
    branch: Option<String>,
) -> Result<(String, String, bool), String> {
    let known = db.read(|conn| crate::projects::source::known(conn, repo));
    for wait in [2, 10] {
        let found = pin(db, repo, branch.clone()).await;
        if found.is_ok() || !matches!(known, Ok(true)) || crate::draining() {
            return found;
        }
        tokio::time::sleep(Duration::from_secs(wait)).await;
    }
    pin(db, repo, branch).await
}
async fn pin(
    db: &Store,
    repo: &str,
    branch: Option<String>,
) -> Result<(String, String, bool), String> {
    find(db, repo, branch).await.map_err(|missing| match missing {
        Missing::Client => "MergeYard cannot start a GitHub client. Restart it.".into(),
        Missing::Repository => format!("MergeYard cannot read {repo} on GitHub. Give it access to this repository under Integrations → GitHub."),
        Missing::Source(reason) => reason,
        Missing::Branch { name, default } => format!("The repository did not show the branch “{name}”. The default branch is “{default}”. Ask Assistant to change where the work starts."),
    })
}
/// Tells Assistant about a start that does not exist, before anyone approves
/// it. Without an answer from GitHub nothing is known to be wrong.
pub(crate) async fn wrong_start(db: &Store, repo: &str, plan: &Value) -> Option<String> {
    fn named<'a>(value: &'a Value, found: &mut BTreeSet<&'a str>) {
        match value {
            Value::Object(fields) => {
                for (key, value) in fields {
                    match value.as_str() {
                        Some(name) if key == "startFrom" => drop(found.insert(name)),
                        _ => named(value, found),
                    }
                }
            }
            Value::Array(items) => items.iter().for_each(|item| named(item, found)),
            _ => {}
        }
    }
    let mut names = BTreeSet::new();
    named(plan, &mut names);
    for name in names {
        if name.is_empty() || name == super::TARGET {
            continue;
        }
        if let Err(Missing::Branch { name, default }) = find(db, repo, Some(name.to_owned())).await
        {
            return Some(format!(
                "{repo} has no branch “{name}”. Its default branch is “{default}”. Omit startFrom to start there. Ask the operator only if they clearly named a branch."
            ));
        }
    }
    None
}
async fn find(
    db: &Store,
    repo: &str,
    branch: Option<String>,
) -> Result<(String, String, bool), Missing> {
    if let Some(refs) = crate::projects::source::refs(db, repo)
        .await
        .map_err(Missing::Source)?
    {
        let default = refs.default.unwrap_or_default();
        let branch = branch.unwrap_or_else(|| default.clone());
        return match refs.branches.get(&branch) {
            Some(sha) => Ok((branch.clone(), sha.clone(), branch == default)),
            None => Err(Missing::Branch {
                name: branch,
                default,
            }),
        };
    }
    let client = reqwest::Client::builder()
        .user_agent("MergeYard")
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|_| Missing::Client)?;
    let get = async |path: String| {
        let mut wait = 400;
        loop {
            let request = client.get(format!(
                "{}/repos/{repo}{path}",
                endpoint("https://api.github.com")
            ));
            match crate::github::read(request, repo).await {
                Err(issue) if issue == GITHUB && wait <= 1600 => {
                    tokio::time::sleep(Duration::from_millis(wait)).await;
                    wait *= 2;
                }
                result => return result.ok(),
            }
        }
    };
    // Without this, a repository that MergeYard may not read looks like a
    // wrong branch name.
    let default = get(String::new())
        .await
        .and_then(|v| Some(v["default_branch"].as_str()?.to_owned()))
        .ok_or(Missing::Repository)?;
    let branch = branch.unwrap_or_else(|| default.clone());
    let is_default = branch == default;
    let sha = get(format!("/git/ref/heads/{branch}"))
        .await
        .and_then(|v| Some(v["object"]["sha"].as_str()?.to_owned()))
        .filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(|| Missing::Branch {
            name: branch.clone(),
            default,
        })?;
    Ok((branch, sha, is_default))
}

/// Creates the first run. It inherits every gate of an automatic run.
fn begin(
    tx: &Transaction<'_>,
    id: i64,
    repo: &str,
    plan: &Plan,
    data: Option<&Value>,
    (branch, sha, is_default): &(String, String, bool),
) -> rusqlite::Result<()> {
    let (version, flow) = latest(tx, repo)?.ok_or(rusqlite::Error::InvalidQuery)?;
    let step = flow
        .find(&plan.entry)
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let title = if let Some(source) = data {
        if source["kind"] == "issue" {
            tx.execute("UPDATE request_sources SET snapshot=json_set(snapshot,'$.defaultTarget',json(?)) WHERE request=?",params![is_default.to_string(),id])?;
        }
        source["title"]
            .as_str()
            .ok_or(rusqlite::Error::InvalidQuery)?
            .to_owned()
    } else {
        text(tx, id)?.title
    };
    // A request in Slack has its title once it is defined.
    tx.execute(
        "UPDATE tasks SET title=? WHERE title IS NULL AND id=(SELECT task FROM requests WHERE id=?)",
        params![title, id],
    )?;
    tx.execute(
        "INSERT INTO runs(repo,number,request,state,sha,title,task) SELECT ?,?,?,'Queued',?,?,task FROM requests WHERE id=?",
        params![repo, -id, uuid::Uuid::new_v4().to_string(), sha, title, id],
    )?;
    let run = tx.last_insert_rowid();
    tx.execute(
        "INSERT INTO run_scope(run,revision,author) SELECT ?,coalesce((SELECT max(revision) FROM scopes WHERE repo=?),1),author FROM requests WHERE id=?",
        params![run, repo, id],
    )?;
    tx.execute(
        "INSERT INTO automatic(run,base,version,publish) VALUES(?,?,?,1)",
        params![run, sha, plan.policy],
    )?;
    tx.execute(
        "INSERT INTO starts(run,branch,sha) VALUES(?,?,?)",
        params![run, branch, sha],
    )?;
    integrations::started(tx, id, run, repo)?;
    bind(tx, run, version, None, step, &flow)
}

async fn start(db: &Store, id: i64, repo: &str, yes: bool) -> rusqlite::Result<()> {
    let data = db.read(|conn| triggers::source(conn, id))?;
    let settle = |state: &str, problem: Option<&str>| -> rusqlite::Result<()> {
        let mut conn = db.0.lock().unwrap();
        let tx = conn.transaction()?;
        if tx.execute(
            "UPDATE request_work SET state=? WHERE request=? AND state='Pending'",
            params![state, id],
        )? == 1
            && let Some(detail) = problem
        {
            if let Some(source) = &data {
                if state == "Skipped" {
                    tx.execute("INSERT INTO runs(repo,number,request,state,title,result,task) SELECT ?,?,?,'Skipped',?,?,task FROM requests WHERE id=?",
                        params![repo,-id,uuid::Uuid::new_v4().to_string(),source["title"].as_str(),detail,id])?;
                } else {
                    let trigger = source["triggerId"].as_str().unwrap_or_default();
                    let issue = source["number"]
                        .as_i64()
                        .map(|n| format!(" for issue #{n}"))
                        .or_else(|| Some(format!(" for {}", source["key"].as_str()?)))
                        .unwrap_or_default();
                    let why = format!("Could not start {trigger}{issue}. {detail}");
                    tx.execute("INSERT INTO problems(repo,code,detail) VALUES(?,?,?) ON CONFLICT(repo,code) DO UPDATE SET hits=hits+1,detail=excluded.detail",params![repo,format!("trigger-start-{id}"),why])?;
                    integrations::say(
                        &tx,
                        id,
                        "blocked",
                        "MergeYard could not start work on this issue. An administrator can see the reason in MergeYard.",
                    )?;
                }
                return tx.commit();
            }
            tx.execute(
                "INSERT INTO problems(repo,code,detail) VALUES(?,?,?) ON CONFLICT(repo,code) DO UPDATE SET hits=hits+1,detail=excluded.detail",
                params![repo, format!("slack-request-{id}"), detail],
            )?;
            integrations::say(
                &tx,
                id,
                "blocked",
                &format!(
                    "Work on this request could not start. {detail}\nOnce it is solved, you can also mention me here to try again."
                ),
            )?;
        }
        tx.commit()
    };
    let checked = check(&db.0.lock().unwrap(), repo, yes, data.as_ref());
    let plan = match checked {
        Err(_) => return settle("Blocked", Some(STORAGE)),
        Ok(Err(reason)) => return settle("Blocked", Some(reason)),
        Ok(Ok(None)) => return settle("Ended", None),
        Ok(Ok(Some(plan))) => plan,
    };
    // Without a branch of its own, the work starts on the default branch.
    if let Some(Trigger::Schedule { id, .. }) = &plan.trigger {
        match triggers::open_pull(db, repo, id).await {
            Ok(Some(n)) => {
                return settle(
                    "Skipped",
                    Some(&format!(
                        "Skipped because pull request #{n} from this schedule is still open."
                    )),
                );
            }
            Ok(None) => (),
            Err(why) => return settle("Blocked", Some(why)),
        }
    }
    // New commits are the subject themselves, also when more follow.
    let pinned = match (&plan.trigger, &data) {
        (Some(Trigger::Branch { branch, .. }), Some(data)) => data["sha"]
            .as_str()
            .map(|sha| (branch.clone(), sha.to_owned(), false)),
        _ => None,
    };
    let found = match pinned {
        Some(source) => Ok(source),
        None => patient(db, repo, plan.branch.clone()).await,
    };
    // The computer went away meanwhile, so this waits for it like any other.
    if found.is_err() && db.read(|conn| crate::projects::source::away(conn, repo))? {
        return Ok(());
    }
    let source = match found {
        Ok(source) => source,
        Err(reason) => {
            if data.is_some() {
                return settle("Blocked", Some(&reason));
            }
            let detail = format!("{reason} Then choose Start work in Requests.");
            return settle("Blocked", Some(&detail));
        }
    };
    let mut fresh = None;
    if let (Some(t @ (Trigger::Issue { .. } | Trigger::Jira { .. })), Some(snapshot)) =
        (&plan.trigger, &data)
    {
        match triggers::current(repo, snapshot, t).await {
            // The search leaves out the long texts of an issue in Jira.
            Ok(Some(now)) => fresh = matches!(t, Trigger::Jira { .. }).then_some(now),
            Ok(None) => {
                let restarted = db.read(|conn| {
                    conn.query_row(
                        "SELECT EXISTS(SELECT 1 FROM runs WHERE repo=? AND number=-?)",
                        params![repo, id],
                        |r| r.get::<_, bool>(0),
                    )
                })?;
                if restarted {
                    return settle(
                        "Skipped",
                        Some(
                            "Skipped because the issue closed or lost the trigger label before work started.",
                        ),
                    );
                }
                return settle("Ended", None);
            }
            Err(why) => return settle("Blocked", Some(&why)),
        }
    }
    let created = || -> rusqlite::Result<Result<(), &'static str>> {
        let mut conn = db.0.lock().unwrap();
        let tx = conn.transaction()?;
        match check(&tx, repo, yes, data.as_ref())? {
            Err(reason) => return Ok(Err(reason)),
            Ok(Some(now)) if now.version == plan.version && now.policy == plan.policy => {}
            Ok(_) => return Ok(Err(CHANGED)),
        }
        if tx.execute(
            "UPDATE request_work SET state='Started' WHERE request=? AND state='Pending'",
            [id],
        )? == 0
        {
            return Ok(Ok(()));
        }
        if let Some(now) = &fresh {
            tx.execute(
                "UPDATE request_sources SET snapshot=? WHERE request=?",
                params![now.to_string(), id],
            )?;
        }
        begin(
            &tx,
            id,
            repo,
            &plan,
            fresh.as_ref().or(data.as_ref()),
            &source,
        )?;
        if source.2 {
            crate::publication::default_branch(&tx, repo, &source.0)?;
        }
        tx.commit()?;
        Ok(Ok(()))
    };
    match created() {
        Ok(Ok(())) => Ok(()),
        Ok(Err(reason)) => settle("Blocked", Some(reason)),
        Err(_) => settle("Blocked", Some(STORAGE)),
    }
}

/// The next request of each project. It waits while the computer that has to
/// say where the branches are is away.
fn pending(db: &Connection) -> rusqlite::Result<Vec<(i64, String, bool)>> {
    let all = db
        .prepare_cached(
            "SELECT min(q.id),q.repo,w.answer FROM request_work w JOIN requests q ON q.id=w.request
             WHERE w.state='Pending' GROUP BY q.repo ORDER BY 1",
        )?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<Vec<(i64, String, bool)>>>()?;
    let mut ready = Vec::new();
    for next in all {
        if !crate::projects::source::away(db, &next.1)? {
            ready.push(next);
        }
    }
    Ok(ready)
}
pub(crate) async fn work(db: Store) {
    let mut starts = super::per_project::PerProject::default();
    while !crate::draining() {
        match db.read(pending) {
            Ok(next) => {
                for (id, repo, yes) in next {
                    let (db, of) = (db.clone(), repo.clone());
                    starts.start(&repo, async move {
                        if start(&db, id, &of, yes).await.is_err() {
                            eprintln!("Cannot start work on a request")
                        }
                    });
                }
            }
            Err(_) => eprintln!("Cannot load pending requests"),
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    starts.finish().await;
}

/// An approver answered a later approval in the request's thread.
pub(crate) fn decide(
    tx: &Transaction<'_>,
    run: i64,
    member: &str,
    yes: bool,
    text: Option<&str>,
) -> rusqlite::Result<bool> {
    let step = Store::step_in(tx, run)?;
    let Ok(text) = super::words(step.as_ref(), yes, text) else {
        return Ok(false);
    };
    if tx.execute(
        "UPDATE runs SET state='Done',updated=unixepoch() WHERE id=? AND number<0 AND state='Awaiting approval'
           AND -number IN (SELECT id FROM requests WHERE source='slack')
           AND id IN (SELECT run_id FROM step_info WHERE type='approval')
           AND EXISTS(SELECT 1 FROM automatic a JOIN policies p ON p.repo=runs.repo WHERE a.run=runs.id AND p.enabled AND p.version=a.version)",
        [run],
    )? != 1
    {
        return Ok(false);
    }
    let job = tx.query_row("SELECT repo,number FROM runs WHERE id=?", [run], |r| {
        Ok(Job {
            id: run,
            repo: r.get(0)?,
            number: r.get(1)?,
        })
    })?;
    super::conclude(tx, &job, &format!("slack:{member}"), yes, text.as_deref())?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flow(value: Value) -> Flow {
        serde_json::from_value(value).unwrap()
    }
    #[test]
    fn a_start_waits_for_the_computer_that_reaches_the_repository() {
        let store = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        let db = store.0.lock().unwrap();
        db.execute_batch(
            "INSERT INTO computers(id,name,digest,pending,expires) VALUES('desk','Desk',x'01',0,0);
             INSERT INTO projects(repo) VALUES('app-1'),('org/a');
             INSERT INTO project_sources(repo,url) VALUES('app-1','https://git.example.com/a');
             INSERT INTO project_computers(repo,computer) VALUES('app-1','desk');
             INSERT INTO requests(id,repo,source) VALUES(1,'app-1','schedule'),(2,'org/a','schedule');
             INSERT INTO request_work(request,answer,state) VALUES(1,1,'Pending'),(2,1,'Pending');",
        )
        .unwrap();
        let repos = |db: &Connection| -> Vec<String> {
            pending(db)
                .unwrap()
                .into_iter()
                .map(|(_, repo, _)| repo)
                .collect()
        };
        assert_eq!(repos(&db), ["org/a"]);
        // Without a computer it goes on, to say that one has to be chosen.
        db.execute("DELETE FROM project_computers", []).unwrap();
        assert_eq!(repos(&db), ["app-1", "org/a"]);
    }
    fn reason(result: Result<(), Problem>) -> String {
        result.err().map(|p| p.to_string()).unwrap_or_default()
    }
    fn error(value: Value) -> String {
        reason(flow(value).validate())
    }

    #[test]
    fn a_workflow_gets_the_steps_of_a_channel_once() {
        let saved = json!({"entry":"define","steps":[
            {"id":"define","name":"Review","type":"read","actor":"a","yes":null,"no":null}]});
        let linked = flow(saved).with_requests();
        assert_eq!(linked.request_entry(), Some("define-2"));
        assert_eq!(linked.request_gate().unwrap().id, "approve");
        assert_eq!(reason(linked.validate()), "");
        assert_eq!(json!(linked.clone().with_requests()), json!(linked));
        assert_eq!(reason(Flow::only_requests().validate()), "");
    }

    #[test]
    fn a_slack_path_takes_any_step_but_has_no_pull_request_branch() {
        let path = |push: bool, after: &str| {
            json!({"entry":"","triggers":[{"on":"slack","id":"slack","entry":"d"}],"steps":[
                {"id":"d","name":"Define","type":"define","yes":after,"no":null},
                {"id":"ok","name":"Approve","type":"approval","instructions":"Go?","yes":"code","no":null},
                {"id":"code","name":"Code","type":"write","actor":"a","instructions":"Do it","pushToBranch":push,"yes":"test","no":null},
                {"id":"test","name":"Test","type":"command","instructions":"npm test","yes":null,"no":"tell"},
                {"id":"tell","name":"Tell","type":"notify","instructions":"Failed","yes":null,"no":null}]})
        };
        let good = flow(path(false, "ok"));
        assert_eq!(reason(good.validate()), "");
        assert_eq!(first(&good, true).unwrap().id, "code");
        assert!(first(&good, false).is_none());
        assert_eq!(good.request_branch("code"), None);
        assert!(error(path(true, "ok")).contains("no pull request branch"));
        // A test step is optional.
        let mut untested = path(false, "ok");
        untested["steps"][2]["yes"] = json!(null);
        untested["steps"].as_array_mut().unwrap().truncate(3);
        assert_eq!(error(untested), "");
        // Without an approval the work starts from the definition alone.
        let mut open = path(false, "code");
        open["steps"].as_array_mut().unwrap().remove(1);
        let open = flow(open);
        assert_eq!(reason(open.validate()), "");
        assert!(open.request_gate().is_none());
        assert_eq!(first(&open, true).unwrap().id, "code");
    }

    #[test]
    fn only_define_starts_a_request_and_nothing_returns_to_it() {
        assert!(
            error(json!({"entry":"d","steps":[{"id":"d","name":"Define","type":"define","yes":null,"no":null}]}))
                .contains("Slack trigger")
        );
        assert!(
            error(json!({"entry":"","triggers":[{"on":"slack","id":"slack","entry":"a"}],"steps":[
                {"id":"a","name":"Ask","type":"approval","instructions":"Go?","yes":null,"no":null}]}))
                .contains("define step")
        );
        assert!(
            error(
                json!({"entry":"","triggers":[{"on":"slack","id":"slack","entry":"d"}],"steps":[
                {"id":"d","name":"Define","type":"define","yes":"a","no":null},
                {"id":"a","name":"Ask","type":"approval","instructions":"Go?","yes":null,"no":null,
                 "retry":{"target":"a","limit":1}}]})
            )
            .contains("cannot repeat")
        );
    }

    #[test]
    fn titles_have_no_slack_markup() {
        assert_eq!(
            title("<@UBOT01>  add <https://a.test|an export>\nplease", 4),
            "add an export please"
        );
        assert_eq!(title("<@UBOT01>", 4), "Slack request #4");
        assert_eq!(title(&"é".repeat(200), 4).chars().count(), 91);
    }
}
