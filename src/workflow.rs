pub(crate) mod brief;
pub(crate) mod condition;
pub(crate) mod inputs;
pub(crate) mod library;
pub(crate) mod local_watch;
pub(crate) mod manual;
pub(crate) mod merge_triggers;
pub(crate) mod outputs;
mod parallel;
pub(crate) mod prompt;
pub(crate) mod requests;
pub(crate) mod subflows;
pub(crate) mod trials;
use crate::{
    Access, App,
    changes::{self, Change, Impact, Problem},
    store::{Job, Store},
};
use axum::{Json, extract::State, http::StatusCode};
use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Clone, Deserialize, Serialize, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum StepKind {
    Read,
    Condition,
    Parallel,
    Notify,
    Deployment,
    Newrelic,
    Dotnet,
    Write,
    Command,
    Approval,
    Wait,
    Proposal,
    /// The channel agent and the people in Slack settle what to do.
    Define,
}

#[derive(Clone, Deserialize, Serialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Origin {
    #[serde(default)]
    linked: bool,
    name: String,
    version: u32,
}
#[derive(Clone, Deserialize, Serialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Step {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub branches: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub join: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub condition: Option<condition::Condition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) subflow: Option<subflows::Link>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub inputs: Vec<String>,
    #[serde(
        default,
        deserialize_with = "outputs::fields",
        skip_serializing_if = "outputs::Schema::is_empty"
    )]
    pub(crate) outputs: outputs::Schema,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<library::Identity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    origin: Option<Origin>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check: Option<crate::checks::Config>,
    #[serde(
        default,
        rename = "delayMinutes",
        skip_serializing_if = "Option::is_none"
    )]
    pub delay: Option<u32>,
    pub id: String,
    pub name: String,
    pub agent: StepKind,
    #[serde(default)]
    pub instructions: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub criteria: String,
    #[serde(default)]
    pub project: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub publish: bool,
    #[serde(default)]
    pub exclusive: bool,
    /// Minutes a coding agent may work.
    #[serde(default, rename = "timeLimit", skip_serializing_if = "Option::is_none")]
    pub time_limit: Option<u32>,
    /// Model tokens a coding agent may use, without cache reads.
    #[serde(
        default,
        rename = "tokenLimit",
        skip_serializing_if = "Option::is_none"
    )]
    pub token_limit: Option<u64>,
    /// Branch a coding agent starts from. Empty means the pull request.
    #[serde(
        default,
        rename = "startFrom",
        skip_serializing_if = "String::is_empty"
    )]
    pub start: String,
    /// Add the tested change to the pull request branch, not to a draft PR.
    #[serde(
        default,
        rename = "pushToBranch",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub push: bool,
    pub yes: Option<String>,
    pub no: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry: Option<Retry>,
}
#[derive(Clone, Deserialize, Serialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Retry {
    pub(crate) target: String,
    pub(crate) limit: u8,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Merge {
    pub(crate) branch: String,
    pub(crate) entry: String,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Flow {
    #[serde(
        default,
        with = "merge_triggers",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub(crate) merged: Vec<Merge>,
    pub(crate) entry: String,
    /// The define step where a Slack request begins. Empty means that
    /// linked channels only define and approve requests.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) slack: String,
    pub(crate) steps: Vec<Step>,
}
#[derive(Deserialize)]
pub struct Edit {
    repo: String,
    version: i64,
    flow: Flow,
}

fn valid_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

impl Flow {
    fn find(&self, id: &str) -> Option<&Step> {
        self.steps.iter().find(|s| s.id == id)
    }
    fn visit<'a>(
        &'a self,
        id: &'a str,
        active: &mut HashSet<&'a str>,
        done: &mut HashSet<&'a str>,
    ) -> bool {
        if done.contains(id) {
            return true;
        }
        let Some(step) = self.find(id) else {
            return false;
        };
        if !active.insert(id) {
            return false;
        }
        for target in step.ordinary_routes() {
            if !self.visit(target, active, done) {
                return false;
            }
        }
        active.remove(id);
        done.insert(id);
        true
    }
    // Ordinary edges form a DAG. Include every bounded return when checking
    // reachability, including returns nested in another retry path.
    fn reachable<'a>(
        &'a self,
        starts: impl IntoIterator<Item = &'a str>,
        skip: Option<&str>,
    ) -> HashSet<&'a str> {
        let mut pending = Vec::from_iter(starts);
        let mut seen = HashSet::new();
        while let Some(id) = pending.pop() {
            if Some(id) == skip || !seen.insert(id) {
                continue;
            }
            if let Some(step) = self.find(id) {
                pending.extend(step.routes());
            }
        }
        seen
    }
    fn entries(&self) -> impl Iterator<Item = &str> {
        [self.entry.as_str(), self.slack.as_str()]
            .into_iter()
            .filter(|id| !id.is_empty())
            .chain(self.merged.iter().map(|m| m.entry.as_str()))
    }
    pub(crate) fn valid(&self) -> bool {
        self.validate().is_ok()
    }
    pub(crate) fn validate(&self) -> Result<(), Problem> {
        if self.steps.is_empty()
            || self.steps.len() > 32
            || self.entries().next().is_none()
            || self.entries().any(|id| self.find(id).is_none())
        {
            return Err(Problem::invalid(
                "Use 1–32 steps and choose an existing step for each trigger.",
            ));
        }
        subflows::validate_links(self)?;
        let mut branches = HashSet::new();
        if self.merged.len() > 8 {
            return Err(Problem::invalid(
                "Choose up to eight target branches for merge triggers.",
            ));
        }
        for m in &self.merged {
            if !branches.insert(m.branch.as_str()) {
                return Err(Problem::invalid(format!(
                    "There is already a merge trigger for “{}”.",
                    m.branch
                )));
            }
            let merged = self.reachable([m.entry.as_str()], None);
            if m.branch.is_empty()
                || m.branch.len() > 200
                || !m
                    .branch
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b))
                || self.steps.iter().any(|s| {
                    merged.contains(s.id.as_str())
                        && (matches!(s.agent, StepKind::Proposal | StepKind::Notify) || s.publish)
                })
            {
                return Err(Problem::invalid(
                    "Use a valid merge branch and keep publication, notifications and draft PRs off the merge path.",
                ));
            }
        }
        let mut ordinary = HashSet::new();
        let reachable = self.reachable(self.entries(), None);
        if !self
            .steps
            .iter()
            .all(|s| self.visit(&s.id, &mut HashSet::new(), &mut ordinary))
            || ordinary.len() != self.steps.len()
        {
            return Err(Problem::invalid(
                "Use unique step IDs and existing route destinations. Return to a previous step only with a bounded retry.",
            ));
        }
        if let Some(s) = self
            .steps
            .iter()
            .find(|s| !reachable.contains(s.id.as_str()))
        {
            return Err(Problem::invalid(format!(
                "No trigger reaches the step “{}”. Connect it or remove it.",
                s.name
            )));
        }
        self.parallel_layout()?;
        for s in &self.steps {
            if !s.valid_outputs() {
                return Err(Problem::invalid(format!(
                    "Only AI Read steps can declare outputs. In “{}” use up to 16 names with 1–64 letters, digits, hyphens or underscores.",
                    s.name
                )));
            }
            let valid = valid_id(&s.id)
                && !s.name.trim().is_empty()
                && s.name.len() <= 100
                && s.origin.as_ref().is_none_or(|o| {
                    o.version > 0 && o.name.len() <= 100 && !o.name.trim().is_empty()
                })
                && s.instructions.len() <= 4000
                && !s.instructions.contains('\0')
                && s.criteria.len() <= 2000
                && !s.criteria.contains('\0')
                && (s.criteria.is_empty() || matches!(s.agent, StepKind::Read | StepKind::Write))
                && (s.agent == StepKind::Wait || s.delay.is_none())
                && (s.agent == StepKind::Write
                    || (s.time_limit.is_none() && s.token_limit.is_none() && s.start.is_empty()))
                && (s.start.is_empty() || valid_start(&s.start))
                && (s.agent == StepKind::Proposal || !s.push)
                && s.time_limit.is_none_or(|n| (5..=720).contains(&n))
                && s.token_limit
                    .is_none_or(|n| (50_000..=100_000_000).contains(&n))
                && (s.agent == StepKind::Condition || s.condition.is_none())
                && (s.agent == StepKind::Parallel || (s.branches.is_empty() && s.join.is_none()))
                && match s.agent {
                    StepKind::Parallel => {
                        s.yes.is_none()
                            && s.no.is_none()
                            && s.retry.is_none()
                            && s.actor.is_none()
                            && s.identity.is_none()
                            && s.origin.is_none()
                            && !s.publish
                            && !s.exclusive
                            && s.project.is_empty()
                            && s.path.is_empty()
                            && s.check.is_none()
                            && s.instructions.is_empty()
                    }
                    StepKind::Condition => {
                        !s.publish
                            && !s.exclusive
                            && s.project.is_empty()
                            && s.path.is_empty()
                            && s.check.is_none()
                            && s.instructions.is_empty()
                            && s.condition.as_ref().is_some_and(|c| c.valid(self, s))
                    }
                    StepKind::Define => {
                        !s.publish
                            && !s.exclusive
                            && s.project.is_empty()
                            && s.path.is_empty()
                            && s.check.is_none()
                            && s.instructions.is_empty()
                            && s.no.is_none()
                            && s.retry.is_none()
                    }
                    StepKind::Wait => {
                        matches!(s.delay, Some(1..=10080))
                            && !s.publish
                            && s.project.is_empty()
                            && s.check.is_none()
                            && s.path.is_empty()
                            && s.instructions.is_empty()
                            && !s.exclusive
                            && s.no.is_none()
                            && s.retry.is_none()
                    }
                    StepKind::Notify => {
                        !s.publish
                            && s.project.is_empty()
                            && !s.instructions.trim().is_empty()
                            && s.instructions.len() <= 2000
                            && s.yes.is_none()
                            && s.no.is_none()
                            && s.retry.is_none()
                    }
                    StepKind::Deployment | StepKind::Newrelic => {
                        !s.publish
                            && s.project.is_empty()
                            && s.check.as_ref().is_some_and(|c| c.valid(s))
                    }
                    StepKind::Write => {
                        !s.publish
                            && s.project.is_empty()
                            && !s.instructions.trim().is_empty()
                            && (s.path.is_empty() || crate::edits::safe_path(&s.path))
                    }
                    StepKind::Read => s.project.is_empty(),
                    StepKind::Command => {
                        !s.publish
                            && s.project.is_empty()
                            && !s.instructions.trim().is_empty()
                            && !s.instructions.contains('\0')
                    }
                    StepKind::Proposal => {
                        !s.publish
                            && s.project.is_empty()
                            && s.instructions.is_empty()
                            && s.yes.is_none()
                            && s.no.is_none()
                            && s.retry.is_none()
                            && s.id != self.entry
                            && self.steps.iter().all(|other| {
                                other.no.as_ref() != Some(&s.id)
                                    && (other.yes.as_ref() != Some(&s.id)
                                        || matches!(
                                            other.agent,
                                            StepKind::Dotnet | StepKind::Command
                                        ))
                            })
                    }
                    StepKind::Approval => {
                        !s.publish && s.project.is_empty() && !s.instructions.trim().is_empty()
                    }
                    StepKind::Dotnet => {
                        !s.publish
                            && s.instructions.is_empty()
                            && (s.project.is_empty() || valid_target(&s.project))
                    }
                };
            if !valid {
                return Err(Problem::invalid(if s.agent == StepKind::Condition {
                    format!(
                        "Check the rules in “{}”. Use 1–16 rules and only results available on every incoming path.",
                        s.name
                    )
                } else if s.agent == StepKind::Proposal {
                    format!(
                        "“{}” publishes a tested change. Put it directly on the Yes of a command or .NET test step, with nothing after it.",
                        s.name
                    )
                } else if s.agent == StepKind::Define {
                    format!(
                        "“{}” takes its instructions, model and code access from the Slack channel. Give it only a name and the step that follows.",
                        s.name
                    )
                } else {
                    format!("Check the fields and allowed connections of “{}”.", s.name)
                }));
            }
        }
        if let Some((s, id)) = self
            .steps
            .iter()
            .flat_map(|s| s.inputs.iter().map(move |id| (s, id)))
            .find(|(_, id)| self.settled_in_slack(id))
        {
            return Err(Problem::invalid(format!(
                "“{}” receives the definition of its Slack request anyway. Remove “{}” from its previous results.",
                s.name,
                self.find(id).map_or("", |s| s.name.as_str())
            )));
        }
        if !self.valid_inputs() {
            return Err(Problem::invalid(
                "Select only previous results that are available on every path to the receiving AI step.",
            ));
        }
        self.validate_starts()?;
        self.validate_requests()?;
        self.validate_retries()
    }
    // Later steps build, test and publish on the commit where the coding
    // began. One path can therefore have a single starting branch.
    fn validate_starts(&self) -> Result<(), Problem> {
        let layout = self.parallel_layout()?;
        for step in self.steps.iter().filter(|s| s.agent == StepKind::Write) {
            if !step.start.is_empty() && layout.get(step.id.as_str()).is_some_and(|s| s.is_some()) {
                return Err(Problem::invalid(format!(
                    "Move “{}” out of the parallel branch, or let it start from the pull request.",
                    step.name
                )));
            }
            for next in self.reachable(step.routes(), None) {
                let Some(next) = self.find(next) else {
                    continue;
                };
                if next.agent == StepKind::Write && next.start != step.start {
                    return Err(Problem::invalid(format!(
                        "“{}” and “{}” are on the same path. Let them start from the same branch.",
                        step.name, next.name
                    )));
                }
                if next.push && !step.start.is_empty() {
                    return Err(Problem::invalid(format!(
                        "“{}” starts from another branch, so “{}” cannot push to the pull request. Open a draft PR instead.",
                        step.name, next.name
                    )));
                }
            }
        }
        Ok(())
    }
    fn validate_retries(&self) -> Result<(), Problem> {
        let mut bound = self.steps.len();
        let mut longest = (0, "");
        for step in &self.steps {
            // A publication may be downstream of a retry but never on a cycle,
            // even if returning requires traversing several different detours.
            if step.publish
                && self
                    .reachable(step.routes(), None)
                    .contains(step.id.as_str())
            {
                return Err(Problem::invalid(format!(
                    "Publishing step “{}” cannot be repeated. Publish after the retry loop.",
                    step.name
                )));
            }
            if let Some(rule) = &step.retry {
                let mut branch = HashSet::new();
                if !(1..=3).contains(&rule.limit)
                    || !self.visit(&rule.target, &mut HashSet::new(), &mut branch)
                    || !branch.contains(step.id.as_str())
                {
                    return Err(Problem::invalid(format!(
                        "Retry “{}” up to 1–3 times, directly or through a path back to it.",
                        step.name
                    )));
                }
                // Reachable ordinary nodes decrease by at least one per hop.
                // A return restores the difference plus that hop. Each source
                // spends its own counter only once per chain, even when nested.
                let mut suffix = HashSet::new();
                self.visit(&step.id, &mut HashSet::new(), &mut suffix);
                let extra = (branch.len() - suffix.len() + 1) * usize::from(rule.limit);
                bound += extra;
                if extra > longest.0 {
                    longest = (extra, step.name.as_str());
                }
            }
        }
        if bound > 128 {
            return Err(Problem::invalid(format!(
                "These retry paths allow up to {bound} steps. Shorten the return path at “{}” or reduce retry limits to stay within 128.",
                longest.1
            )));
        }
        Ok(())
    }
}
impl Step {
    fn ordinary_routes(&self) -> impl Iterator<Item = &str> {
        self.yes
            .iter()
            .chain(&self.no)
            .chain(&self.branches)
            .chain(&self.join)
            .map(String::as_str)
    }
    fn routes(&self) -> impl Iterator<Item = &str> {
        self.ordinary_routes()
            .chain(self.retry.as_ref().map(|r| r.target.as_str()))
    }
}
/// The pull request's target branch, whatever its name is.
pub(crate) const TARGET: &str = "@target";
fn valid_start(s: &str) -> bool {
    s == TARGET
        || (s.len() <= 200
            && !s.starts_with(['-', '/', '.'])
            && !s.ends_with(['/', '.'])
            && !s.starts_with("refs/")
            && !s.contains("..")
            && !s.contains("//")
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b)))
}
pub fn valid_target(s: &str) -> bool {
    s.len() <= 512
        && s.ends_with(".csproj")
        && !s.starts_with(['/', '-'])
        && !s.contains("..")
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"/._-".contains(&c))
}
pub async fn save(
    State(app): State<App>,
    Json(mut edit): Json<Edit>,
) -> changes::Result<StatusCode> {
    // A linked step's output types come from its saved definition. Validate
    // references only after save_in resolves that definition in its transaction.
    if edit.flow.steps.len() > 32 || edit.version < 0 || edit.version == i64::MAX {
        return Err(Problem::invalid(
            "Check the workflow version and the 32-step limit.",
        ));
    }
    if app.db.save_flow(&mut edit)? == 1 {
        Ok(StatusCode::NO_CONTENT)
    } else {
        edit.flow.validate()?;
        Err(Problem::conflict(
            "Check this workflow's version, linked steps, agents and project permissions.",
        ))
    }
}
impl Store {
    fn save_flow(&self, e: &mut Edit) -> changes::Result<usize> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let n = save_in(&tx, &e.repo, e.version, &mut e.flow)?;
        if n > 0 {
            tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
            tx.commit()?;
        }
        Ok(n)
    }
}
pub(crate) fn save_in(
    tx: &Transaction<'_>,
    repo: &str,
    version: i64,
    flow: &mut Flow,
) -> changes::Result<usize> {
    subflows::verify(tx, flow)?;
    for s in &mut flow.steps {
        if !s.resolve(tx, true)?
            || !s.has_required_actor()
            || (s.agent == StepKind::Write && !crate::projects::allows_step(tx, repo, &s.path)?)
        {
            return Ok(0);
        }
    }
    flow.drop_plain_requests();
    flow.validate()?;
    outputs::check_names(&flow.steps, || {
        tx.query_row(
            "SELECT body FROM workflows WHERE repo=? AND version=?",
            (repo, version),
            |r| Ok(decode(r.get(0)?)?.steps),
        )
        .optional()
    })?;
    flow.check_policy(tx, repo)?;
    let n = tx.execute(
        "INSERT INTO workflows(repo,version,body)
          SELECT repo,?2+1,?3 FROM projects WHERE repo=?1
          AND coalesce((SELECT max(version) FROM workflows WHERE repo=?1),0)=?2",
        params![repo, version, serde_json::to_string(&flow).unwrap()],
    )?;
    if n > 0 {
        sync_trigger(tx, repo)?;
        refresh_draft_problem(tx, repo)?;
    }
    Ok(n)
}
impl Store {
    pub fn step(&self, id: i64) -> rusqlite::Result<Option<Step>> {
        self.read(|db| Self::step_in(db, id))
    }
    pub(crate) fn step_in(db: &rusqlite::Connection, id: i64) -> rusqlite::Result<Option<Step>> {
        db.query_row("SELECT body,step FROM bindings b JOIN runs r ON r.id=b.run JOIN workflows w ON w.repo=r.repo AND w.version=b.workflow WHERE run=?",[id],|r|{
            let flow=decode(r.get(0)?)?;
            flow.find(&r.get::<_,String>(1)?).cloned().ok_or(rusqlite::Error::InvalidQuery)
        }).optional()
    }
}
pub(crate) fn decode(body: String) -> rusqlite::Result<Flow> {
    serde_json::from_str(&body).map_err(|_| rusqlite::Error::InvalidQuery)
}

pub(crate) fn refresh_draft_problem(tx: &Transaction<'_>, repo: &str) -> rusqlite::Result<()> {
    let body = tx
        .query_row(
            "SELECT body FROM workflows WHERE repo=? ORDER BY version DESC LIMIT 1",
            [repo],
            |r| r.get::<_, String>(0),
        )
        .optional()?;
    let mut count = 0;
    if let Some(body) = body {
        for step in decode(body)?.steps {
            if step.agent == StepKind::Write && !crate::projects::allows_step(tx, repo, &step.path)?
            {
                count += 1;
            }
        }
    }
    if count == 0 {
        tx.execute(
            "DELETE FROM problems WHERE repo=? AND code='draft-access'",
            [repo],
        )?;
    } else {
        tx.execute("INSERT INTO problems(repo,code,detail) VALUES(?,'draft-access',?) ON CONFLICT(repo,code) DO UPDATE SET detail=excluded.detail",params![repo,format!("Draft access blocks {count} workflow step(s). Change the source path or update Draft access in Projects.")])?;
    }
    Ok(())
}

// The parent, policy and graph are pinned before dispatch. Only the selected
// agent adapter decides which queue the run enters.
fn bind(
    tx: &Transaction<'_>,
    id: i64,
    version: i64,
    parent: Option<i64>,
    step: &Step,
    flow: &Flow,
) -> rusqlite::Result<()> {
    // Decide this first. A local review never publishes, even in a project
    // whose workflow may push.
    if !step.publish {
        tx.execute("UPDATE automatic SET publish=0 WHERE run=?", [id])?;
    }
    if step.personal_agent().is_some()
        && tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM automatic WHERE run=?)",
            [id],
            |r| r.get(0),
        )?
    {
        local_watch::attach(tx, id, version, step)?;
    }
    // Keep the unique linear child (the join) in bindings. Each branch
    // root has its own durable edge to the same parent in parallel_branches.
    tx.execute(
        "INSERT INTO bindings(run,workflow,parent,step)
         VALUES(?1,?2,nullif(?3,(SELECT fork FROM parallel_branches WHERE root=?1)),?4)",
        params![id, version, parent, step.id],
    )?;
    tx.execute(
        "INSERT INTO drafts(run,body) SELECT ?,body FROM drafts WHERE run=?",
        params![id, parent],
    )?;
    tx.execute(
        "INSERT INTO merged SELECT ?,branch FROM merged WHERE run=?",
        params![id, parent],
    )?;
    tx.execute(
        "INSERT INTO starts SELECT ?,branch,sha FROM starts WHERE run=?",
        params![id, parent],
    )?;
    if let Some(c) = &step.check
        && matches!(step.agent, StepKind::Deployment | StepKind::Newrelic)
    {
        tx.execute(
            "INSERT INTO checks(run,due,deadline) VALUES(?,unixepoch(),unixepoch()+?*60)",
            params![id, c.timeout],
        )?;
    }
    if step.agent == StepKind::Wait {
        let minutes = step.delay.ok_or(rusqlite::Error::InvalidQuery)?;
        // The timer is due once. A transient failure checking the commit
        // after wake-up has a separate, bounded day to recover.
        tx.execute(
            "INSERT INTO checks(run,due,deadline) VALUES(?1,unixepoch()+?2*60,unixepoch()+?2*60+86400)",
            params![id, minutes],
        )?;
        tx.execute("UPDATE runs SET state='Waiting',result='Waiting until '||(SELECT datetime(due,'unixepoch') FROM checks WHERE run=?1)||' UTC.' WHERE id=?1",[id])?;
    }
    if step.agent == StepKind::Parallel {
        return parallel::start(tx, id, version, step, flow);
    }
    trials::register(tx, id, step, flow)?;
    if step.agent == StepKind::Proposal {
        crate::proposal::bind(tx, id, step.push)?;
    }
    if step.agent == StepKind::Approval {
        tx.execute(
            "UPDATE runs SET state='Awaiting approval',result=? WHERE id=?",
            params![step.instructions, id],
        )?;
    }
    if matches!(
        step.agent,
        StepKind::Dotnet | StepKind::Command | StepKind::Write
    ) {
        tx.execute("INSERT INTO commands(run,setup) VALUES(?,0)", [id])?;
        if step.exclusive {
            tx.execute("INSERT INTO exclusive_jobs VALUES(?)", [id])?;
        }
        if step.agent == StepKind::Write {
            let repo = tx.query_row("SELECT repo FROM runs WHERE id=?", [id], |r| {
                r.get::<_, String>(0)
            })?;
            if let Err(reason) =
                crate::edits::check_step(tx, &repo, step.actor.as_deref(), &step.path)
            {
                tx.execute(
                    "UPDATE runs SET state='Blocked',result=? WHERE id=?",
                    params![reason, id],
                )?;
                tx.execute("INSERT INTO problems(repo,code,detail) VALUES(?,'draft-access',?) ON CONFLICT(repo,code) DO UPDATE SET hits=hits+1",params![repo,reason])?;
                return Ok(());
            }
        }
        let reason = "This step needs a ready runner. Prepare the runner in Projects.";
        if tx.execute("UPDATE runs SET state='Blocked',result=? WHERE id=? AND NOT EXISTS(SELECT 1 FROM runners WHERE repo=runs.repo AND state IN ('Ready','Busy','Stopped'))",params![reason,id])?>0{
            tx.execute("INSERT INTO problems(repo,code,detail,run) SELECT repo,'runner-'||CASE WHEN number<0 THEN 'request-'||-number ELSE number END,?,id FROM runs WHERE id=? ON CONFLICT(repo,code) DO UPDATE SET hits=hits+1,detail=excluded.detail,run=excluded.run",params![reason,id])?;
        }
    }
    Ok(())
}
pub fn sync_trigger(tx: &Transaction<'_>, repo: &str) -> rusqlite::Result<()> {
    let branches=tx.query_row("SELECT body FROM workflows JOIN policies USING(repo) WHERE repo=? AND enabled ORDER BY workflows.version DESC LIMIT 1",[repo],|r|r.get::<_,String>(0))
        .optional()?.map(decode).transpose()?.map(|f| f.merged.into_iter().map(|m|m.branch).collect::<Vec<_>>()).unwrap_or_default();
    // Keep the existing cursors of all unchanged branches across graph edits.
    tx.execute(
        "DELETE FROM merge_watch WHERE repo=? AND branch NOT IN (SELECT value FROM json_each(?))",
        params![repo, serde_json::json!(&branches).to_string()],
    )?;
    for branch in branches {
        tx.execute(
            "INSERT OR IGNORE INTO merge_watch VALUES(?,?,unixepoch())",
            params![repo, branch],
        )?;
    }
    Ok(())
}
pub fn begin(tx: &Transaction<'_>, id: i64, repo: &str) -> rusqlite::Result<()> {
    let (version, body) = tx.query_row(
        "SELECT version,body FROM workflows WHERE repo=? ORDER BY version DESC LIMIT 1",
        [repo],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let flow = decode(body)?;
    let branch = tx
        .query_row("SELECT branch FROM merged WHERE run=?", [id], |r| {
            r.get::<_, String>(0)
        })
        .optional()?;
    let entry = if let Some(branch) = branch {
        &flow
            .merged
            .iter()
            .find(|m| m.branch == branch)
            .ok_or(rusqlite::Error::InvalidQuery)?
            .entry
    } else {
        &flow.entry
    };
    bind(
        tx,
        id,
        version,
        None,
        flow.find(entry).ok_or(rusqlite::Error::InvalidQuery)?,
        &flow,
    )
}
pub fn advance(tx: &Transaction<'_>, job: &Job, yes: bool) -> rusqlite::Result<()> {
    let Some((version, body, step)) = tx
        .query_row(
            "SELECT b.workflow,w.body,b.step FROM bindings b JOIN runs r ON r.id=b.run
         JOIN workflows w ON w.repo=r.repo AND w.version=b.workflow
         WHERE b.run=? AND b.answer IS NULL
           AND (EXISTS(SELECT 1 FROM automatic a JOIN policies p ON p.repo=r.repo
                       WHERE a.run=b.run AND p.enabled AND p.version=a.version)
                OR EXISTS(SELECT 1 FROM manual_chains WHERE run=b.run))",
            [job.id],
            |r| Ok((r.get::<_, i64>(0)?, r.get(1)?, r.get::<_, String>(2)?)),
        )
        .optional()?
    else {
        tx.execute("UPDATE bindings SET answer=? WHERE run=? AND answer IS NULL AND run NOT IN (SELECT run FROM automatic)",params![yes,job.id])?;
        return Ok(());
    };
    let flow = decode(body)?;
    let source = flow.find(&step).ok_or(rusqlite::Error::InvalidQuery)?;
    tx.execute(
        "UPDATE bindings SET answer=? WHERE run=?",
        params![yes, job.id],
    )?;
    let mut route = if yes {
        source.yes.as_ref()
    } else {
        source.no.as_ref()
    };
    if !yes && let Some(rule) = &source.retry {
        // Count only this chain. Restarts and changes to other PRs cannot reset it.
        let prior: u32 = tx.query_row(
            concat!(include_str!("workflow/history.sql"),
                "SELECT count(*) FROM chain c JOIN bindings b ON b.run=c.id WHERE b.step=?2 AND b.answer=0"),
            params![job.id, source.id],
            |r| r.get(0),
        )?;
        if prior < u32::from(rule.limit) {
            route = Some(&rule.target)
        } else {
            tx.execute(
                "UPDATE runs SET result=coalesce(result,'')||char(10)||? WHERE id=?",
                params![
                    format!(
                        "Retry limit reached ({}). Following the No outcome.",
                        rule.limit
                    ),
                    job.id
                ],
            )?;
        }
    }
    parallel::route(tx, job.id, version, &flow, route.map(String::as_str))
}

fn enqueue(
    tx: &Transaction<'_>,
    parent: i64,
    version: i64,
    flow: &Flow,
    target: &str,
    branch_root: bool,
) -> rusqlite::Result<()> {
    let next = flow.find(target).ok_or(rusqlite::Error::InvalidQuery)?;
    tx.execute("INSERT INTO runs(repo,number,request,sha,title,state) SELECT repo,number,?,sha,?,'Queued' FROM runs WHERE id=?",
        params![uuid::Uuid::new_v4().to_string(),next.name,parent])?;
    let child = tx.last_insert_rowid();
    manual::inherit(tx, parent, child, next)?;
    tx.execute("INSERT INTO automatic SELECT ?,base,version,projects.publish AND run NOT IN (SELECT run FROM merged) FROM automatic JOIN runs ON run=id JOIN projects USING(repo) WHERE run=?",params![child,parent])?;
    tx.execute(
        "INSERT INTO run_scope SELECT ?,revision,author FROM run_scope WHERE run=?",
        params![child, parent],
    )?;
    if branch_root {
        tx.execute(
            "INSERT INTO parallel_branches(fork,branch,root,tip) VALUES(?1,?2,?3,?3)",
            params![parent, target, child],
        )?;
    } else {
        tx.execute(
            "UPDATE parallel_branches SET tip=? WHERE tip=?",
            params![child, parent],
        )?;
    }
    bind(tx, child, version, Some(parent), next, flow)
}

#[derive(Deserialize)]
pub struct Answer {
    #[serde(default)]
    proposal: bool,
    sha: String,
    yes: bool,
}
pub async fn answer(
    State(app): State<App>,
    axum::extract::Path(id): axum::extract::Path<i64>,
    axum::Extension(actor): axum::Extension<crate::Access>,
    Json(input): Json<Answer>,
) -> StatusCode {
    match record_answer(&app.db, id, &actor.device, input, false).await {
        Ok(status) => status,
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
}
async fn pull_request(repo: &str, number: i64) -> Result<serde_json::Value, crate::review::Issue> {
    use crate::review::GITHUB;
    let client = reqwest::Client::builder()
        .user_agent("MergeYard")
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|_| GITHUB)?;
    crate::github::Pull::new(&client, repo, number)
        .read("")
        .await
}

async fn record_answer(
    db: &Store,
    id: i64,
    device: &str,
    input: Answer,
    trial: bool,
) -> rusqlite::Result<StatusCode> {
    let state = if trial {
        "Trial ready"
    } else {
        "Awaiting approval"
    };
    let Some((job, base, manual)) =
        db.0.lock()
            .unwrap()
            .query_row(
                "SELECT repo,number,coalesce(a.base,m.base),m.run IS NOT NULL FROM runs
         LEFT JOIN automatic a ON a.run=id LEFT JOIN manual_chains m ON m.run=id
         WHERE id=? AND sha=? AND state=? AND (a.run IS NOT NULL OR (?=0 AND m.device=?))",
                params![id, input.sha, state, trial, device],
                |r| {
                    Ok((
                        Job {
                            id,
                            repo: r.get(0)?,
                            number: r.get(1)?,
                        },
                        r.get::<_, String>(2)?,
                        r.get::<_, bool>(3)?,
                    ))
                },
            )
            .optional()?
    else {
        return Ok(StatusCode::CONFLICT);
    };
    let pr = match db.request_subject(&job)? {
        Some(subject) => subject,
        None => match pull_request(&job.repo, job.number).await {
            Ok(pr) => pr,
            Err(_) => return Ok(StatusCode::BAD_GATEWAY),
        },
    };
    let branch = db.merged_branch(id)?;
    let mut conn = db.0.lock().unwrap();
    let tx = conn.transaction()?;
    if !local_watch::can_decide(&tx, id, device)? {
        return Ok(StatusCode::CONFLICT);
    }
    if (branch.is_none() && (pr["state"] != "open" || pr["draft"] != false))
        || (manual && !manual::eligible(&pr, &job.repo, job.number))
        || crate::checks::target(&pr, branch.as_deref())
            != Some((input.sha.as_str(), base.as_str()))
        || !pr["head"]["repo"]["full_name"]
            .as_str()
            .is_some_and(|s| s.eq_ignore_ascii_case(&job.repo))
    {
        tx.execute("UPDATE runs SET state='Superseded',result='The pull request changed before approval.' WHERE id=? AND state=?",params![id,state])?;
        tx.commit()?;
        return Ok(StatusCode::CONFLICT);
    }
    if tx.execute("UPDATE runs SET state='Done',updated=unixepoch() WHERE id=?1 AND state=?2
        AND EXISTS(SELECT 1 FROM devices WHERE device=?3 AND role='admin' AND pending=0 AND revoked IS NULL AND expires>unixepoch())
        AND (EXISTS(SELECT 1 FROM automatic a JOIN policies p ON p.repo=runs.repo WHERE a.run=runs.id AND p.enabled AND p.version=a.version)
             OR (?4=0 AND EXISTS(SELECT 1 FROM manual_chains WHERE run=?1 AND device=?3)))",
        params![id,state,device,trial])?!=1{return Ok(StatusCode::CONFLICT)}
    if trial {
        let promoted = trials::promote(&tx, &job, device, &pr)?;
        tx.commit()?;
        return Ok(if promoted {
            StatusCode::NO_CONTENT
        } else {
            StatusCode::CONFLICT
        });
    }
    tx.execute(
        "INSERT INTO approvals(run,device,sha,answer) VALUES(?,?,?,?)",
        params![id, device, input.sha, input.yes],
    )?;
    let proposal: bool = tx.query_row(
        "SELECT agent='proposal' FROM step_info WHERE run_id=?",
        [id],
        |r| r.get(0),
    )?;
    if proposal
        && input.yes
        && (!input.proposal || !crate::proposal::enqueue(&tx, &job, &input.sha, &pr)?)
    {
        return Ok(StatusCode::CONFLICT);
    }
    advance(&tx, &job, input.yes)?;
    tx.commit()?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct StepTrial {
    #[serde(flatten)]
    pub(crate) trial: crate::store::Trial,
    pub(crate) version: i64,
    pub(crate) step: String,
    #[serde(default)]
    pub(crate) approve: bool,
}
pub async fn trial(
    State(app): State<App>,
    axum::Extension(actor): axum::Extension<Access>,
    Json(input): Json<crate::api::Manual<StepTrial>>,
) -> changes::Result<Json<serde_json::Value>> {
    let (data, personal) = input.bind(&app, &actor)?;
    if !data.trial.valid() {
        return Err(Problem::invalid(
            "Check the repository and pull request number.",
        ));
    }
    let id = app.db.trial_step(data, personal.as_ref())?.ok_or_else(|| {
        Problem::conflict(if personal.is_some() {
            "Use a read-only AI step, its saved version and the same account."
        } else {
            "Check the saved step, version and required permissions."
        })
    })?;
    Ok(Json(serde_json::json!({"id":id})))
}
impl Store {
    fn trial_step(
        &self,
        data: StepTrial,
        personal: Option<&crate::subscriptions::Binding>,
    ) -> changes::Result<Option<i64>> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let out = Self::trial_step_in(&tx, data, personal)?;
        if out.is_some() {
            tx.commit()?;
        }
        Ok(out)
    }
    pub(crate) fn trial_step_in(
        tx: &rusqlite::Transaction<'_>,
        data: StepTrial,
        personal: Option<&crate::subscriptions::Binding>,
    ) -> changes::Result<Option<i64>> {
        let t = data.trial;
        let Some(body) = tx
            .query_row(
                "SELECT body FROM workflows WHERE repo=? AND version=?",
                params![t.repo, data.version],
                |r| r.get(0),
            )
            .optional()?
        else {
            return Ok(None);
        };
        let flow = decode(body)?;
        let Some(step) = flow.find(&data.step) else {
            return Ok(None);
        };
        step.check_provider(personal)?;
        if matches!(
            step.agent,
            StepKind::Approval
                | StepKind::Proposal
                | StepKind::Wait
                | StepKind::Parallel
                | StepKind::Define
        ) || matches!(
            step.agent,
            StepKind::Dotnet | StepKind::Command | StepKind::Write
        ) && !data.approve
        {
            return Ok(None);
        }
        if tx.execute(
            "INSERT OR IGNORE INTO runs(repo,number,request,state,title) VALUES(?,?,?,'Queued',?)",
            params![t.repo, t.number, t.key, step.name],
        )? == 0
        {
            let old=tx.query_row("SELECT id FROM runs JOIN bindings ON run=id WHERE request=? AND repo=? AND number=? AND workflow=? AND step=? AND id NOT IN(SELECT run FROM automatic UNION ALL SELECT run FROM manual_chains)",params![t.key,t.repo,t.number,data.version,step.id],|r|r.get(0)).optional()?;
            return Ok(crate::subscriptions::Binding::matching(tx, old, personal)?);
        }
        let id = tx.last_insert_rowid();
        bind(tx, id, data.version, None, step, &flow)?;
        if let Some(b) = personal {
            b.save(tx, id)?;
        }
        Ok(Some(id))
    }
}

// Linked steps follow library changes. Previous workflow versions are immutable.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ProfileEdit {
    pub(crate) name: String,
    pub(crate) version: i64,
    #[serde(deserialize_with = "Option::deserialize")]
    pub(crate) step: Option<Step>,
}
pub async fn profile(
    State(app): State<App>,
    axum::Extension(actor): axum::Extension<Access>,
    Json(edit): Json<ProfileEdit>,
) -> changes::Result<StatusCode> {
    changes::direct(app, actor, Change::SavedStep(Box::new(edit))).await
}
impl ProfileEdit {
    pub(crate) fn normalize(&mut self) -> changes::Result<()> {
        if self.name.is_empty()
            || self.name.trim() != self.name
            || self.name.len() > 100
            || self.name.chars().any(char::is_control)
            || !(0..i64::MAX).contains(&self.version)
        {
            return Err(Problem::invalid(
                "Check the saved step name, type, agent and instructions.",
            ));
        }
        self.step = if let Some(mut s) = self.step.take() {
            if s.subflow.is_some() {
                return Err(Problem::invalid(
                    "Detach this step's subflow before saving it as an individual step.",
                ));
            }
            if !matches!(
                s.agent,
                StepKind::Read | StepKind::Write | StepKind::Dotnet | StepKind::Command
            ) || s.check.is_some()
            {
                return Err(Problem::invalid(
                    "Check the saved step name, type, agent and instructions.",
                ));
            }
            if !s.has_required_actor() {
                return Err(Problem::invalid(
                    "Check the saved step name, type, agent and instructions.",
                ));
            }
            s.inputs.clear();
            s.origin = None;
            s.identity = None;
            s.name = self.name.clone();
            s.id = "profile".into();
            s.yes = None;
            s.no = None;
            s.retry = None;
            s.publish = false;
            let flow = Flow {
                entry: s.id.clone(),
                steps: vec![s],
                merged: vec![],
                slack: String::new(),
            };
            if !flow.valid() {
                return Err(Problem::invalid(
                    "Check the saved step name, type, agent and instructions.",
                ));
            }
            flow.steps.into_iter().next()
        } else if self.version > 0 {
            None
        } else {
            return Err(Problem::invalid(
                "Check the saved step name, type, agent and instructions.",
            ));
        };

        Ok(())
    }
    pub(crate) fn write(&self, tx: &Transaction<'_>, impact: &mut Impact) -> changes::Result<()> {
        let body = self
            .step
            .as_ref()
            .map(|s| serde_json::to_string(s).unwrap());
        if let Some(step) = &self.step {
            outputs::check_names(std::slice::from_ref(step), || {
                tx.query_row(
                    "SELECT body FROM profiles WHERE name=? AND version=? AND body IS NOT NULL",
                    (&self.name, self.version),
                    |r| {
                        let old = serde_json::from_str(&r.get::<_, String>(0)?)
                            .map_err(|_| rusqlite::Error::InvalidQuery)?;
                        Ok(vec![old])
                    },
                )
                .optional()
            })?;
            if let Some(id) = &step.actor {
                let Some(version) = tx
                    .query_row("SELECT version FROM agents WHERE id=?", [id], |r| {
                        r.get::<_, i64>(0)
                    })
                    .optional()?
                else {
                    return Err(Problem::conflict("The selected agent no longer exists."));
                };
                impact.dependencies.push(format!("{id}/{version}"));
            }
            if step.agent == StepKind::Command && self.version > 0 {
                impact.warnings.push("The script runs PR code with network and package access after its first result is approved.".into());
            }
        } else {
            impact
                .warnings
                .push(format!("Remove shared step {}.", self.name));
        }
        let n = if self.version == 0 {
            tx.execute("INSERT INTO profiles(name,version,body) VALUES(?,1,?) ON CONFLICT(name) DO UPDATE SET body=excluded.body,version=version+1 WHERE body IS NULL",params![self.name,body])?
        } else {
            tx.execute("UPDATE profiles SET version=version+1,body=? WHERE name=? AND version=? AND body IS NOT NULL",params![body,self.name,self.version])?
        };
        if n == 0 {
            return Err(Problem::conflict(
                "A saved step with this name exists or its version changed.",
            ));
        }
        Ok(())
    }
}
