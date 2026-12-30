pub(crate) mod brief;
pub(crate) mod condition;
pub(crate) mod inputs;
pub(crate) mod library;
pub(crate) mod manual;
pub(crate) mod outputs;
mod parallel;
pub(crate) mod per_project;
pub(crate) mod progress;
pub(crate) mod prompt;
pub(crate) mod reply;
pub(crate) mod requests;
pub(crate) mod subflows;
pub(crate) mod trials;
pub(crate) mod triggers;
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
    Write,
    Command,
    Approval,
    Wait,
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
    pub recipient: Option<crate::integrations::Recipient>,
    /// An approval that asks for words or a choice. Without it, only Yes or No.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) reply: Option<reply::Reply>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) subflow: Option<subflows::Link>,
    /// Earlier results that it builds on. A message or a question without any
    /// includes what the agent before it says.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub inputs: Vec<String>,
    /// A message or a question that includes no result.
    #[serde(
        default,
        rename = "onlyText",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub(crate) only_text: bool,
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
    #[serde(rename = "type")]
    pub kind: StepKind,
    #[serde(default)]
    pub instructions: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub criteria: String,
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
    /// A coding agent pushes to the pull request that it fixes. Otherwise it
    /// opens a draft PR of its own.
    #[serde(
        default,
        rename = "pushToBranch",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub push: bool,
    /// Words the app shows for this step's Yes and No.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub labels: Option<Labels>,
    pub yes: Option<String>,
    pub no: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry: Option<Retry>,
}
#[derive(Clone, Deserialize, Serialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Labels {
    pub(crate) yes: String,
    pub(crate) no: String,
}
impl Labels {
    fn valid(&self) -> bool {
        let word = |s: &str| {
            !s.is_empty()
                && s.trim() == s
                && s.chars().count() <= 24
                && !s.chars().any(char::is_control)
        };
        word(&self.yes) && word(&self.no) && self.yes != self.no
    }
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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) merged: Vec<Merge>,
    pub(crate) entry: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) triggers: Vec<triggers::Trigger>,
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
    pub(crate) fn reachable<'a>(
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
    /// Whether a rule about changed files comes before any coding step.
    fn looks_at_files_first(&self, entry: &str) -> bool {
        let mut pending = vec![entry];
        let mut seen = HashSet::new();
        while let Some(step) = pending.pop().and_then(|id| self.find(id)) {
            if !seen.insert(step.id.as_str()) || step.kind == StepKind::Write {
                continue;
            }
            if step.condition.as_ref().is_some_and(|c| c.has_paths()) {
                return true;
            }
            pending.extend(step.routes());
        }
        false
    }
    fn entries(&self) -> impl Iterator<Item = &str> {
        std::iter::once(self.entry.as_str())
            .filter(|id| !id.is_empty())
            .chain(self.merged.iter().map(|m| m.entry.as_str()))
            .chain(self.triggers.iter().map(triggers::Trigger::entry))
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
            if m.branch.is_empty()
                || m.branch.len() > 200
                || !m
                    .branch
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b))
            {
                return Err(Problem::invalid(
                    "Use a valid branch name for each merge trigger.",
                ));
            }
            // The merged pull request is closed, so nobody would see a push
            // to its branch. Reviews and notifications still reach it.
            let merged = self.reachable([m.entry.as_str()], None);
            if let Some(s) = self
                .steps
                .iter()
                .find(|s| s.push && merged.contains(s.id.as_str()))
            {
                return Err(Problem::invalid(format!(
                    "“{}” runs after the merge, when the pull request is closed, so it cannot push to it. Let it open a draft PR.",
                    s.name
                )));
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
            if s.labels.as_ref().is_some_and(|l| {
                !matches!(s.kind, StepKind::Read | StepKind::Command) || !l.valid()
            }) {
                return Err(Problem::invalid(format!(
                    "Only read and command steps can name their answers. In “{}” use two different labels of 1–24 characters.",
                    s.name
                )));
            }
            s.check_lengths()?;
            let valid = valid_id(&s.id)
                && !s.name.trim().is_empty()
                && s.origin.as_ref().is_none_or(|o| {
                    o.version > 0 && o.name.chars().count() <= 100 && !o.name.trim().is_empty()
                })
                && !s.instructions.contains('\0')
                && !s.criteria.contains('\0')
                && (s.criteria.is_empty() || matches!(s.kind, StepKind::Read | StepKind::Write))
                && (s.kind == StepKind::Wait || s.delay.is_none())
                && (s.kind == StepKind::Write
                    || (s.time_limit.is_none() && s.token_limit.is_none() && s.start.is_empty()))
                && (s.start.is_empty() || valid_start(&s.start))
                && (!s.push || (s.kind == StepKind::Write && s.start.is_empty()))
                && s.time_limit.is_none_or(|n| (5..=720).contains(&n))
                && s.token_limit
                    .is_none_or(|n| (50_000..=100_000_000).contains(&n))
                && (s.kind == StepKind::Condition || s.condition.is_none())
                && (s.kind == StepKind::Approval || s.reply.is_none())
                && (!s.only_text || (s.addresses_people() && s.inputs.is_empty()))
                && (s.kind == StepKind::Parallel || (s.branches.is_empty() && s.join.is_none()))
                && match s.kind {
                    StepKind::Parallel => {
                        s.yes.is_none()
                            && s.no.is_none()
                            && s.retry.is_none()
                            && s.actor.is_none()
                            && s.identity.is_none()
                            && s.origin.is_none()
                            && !s.publish
                            && !s.exclusive
                            && s.check.is_none()
                            && s.instructions.is_empty()
                    }
                    StepKind::Condition => {
                        !s.publish
                            && !s.exclusive
                            && s.check.is_none()
                            && s.instructions.is_empty()
                            && s.condition.as_ref().is_some_and(|c| c.valid(self, s))
                    }
                    StepKind::Define => {
                        !s.publish
                            && !s.exclusive
                            && s.check.is_none()
                            && s.instructions.is_empty()
                            && s.no.is_none()
                            && s.retry.is_none()
                    }
                    StepKind::Wait => {
                        matches!(s.delay, Some(1..=10080))
                            && !s.publish
                            && s.check.is_none()
                            && s.instructions.is_empty()
                            && !s.exclusive
                            && s.no.is_none()
                            && s.retry.is_none()
                    }
                    // The workflow goes on behind a message, sent or not.
                    StepKind::Notify => {
                        s.recipient.as_ref().is_none_or(|r| r.valid())
                            && !s.publish
                            && (!s.instructions.trim().is_empty() || !s.inputs.is_empty())
                            && s.no.is_none()
                            && s.retry.is_none()
                    }
                    StepKind::Deployment => {
                        !s.publish && s.check.as_ref().is_some_and(|c| c.valid(s))
                    }
                    StepKind::Write => !s.publish && !s.instructions.trim().is_empty(),
                    StepKind::Read => true,
                    StepKind::Command => {
                        !s.publish
                            && !s.instructions.trim().is_empty()
                            && !s.instructions.contains('\0')
                    }
                    StepKind::Approval => {
                        s.recipient.as_ref().is_none_or(|r| r.valid())
                            && !s.publish
                            && !s.instructions.trim().is_empty()
                    }
                };
            if !valid {
                return Err(Problem::invalid(if s.kind == StepKind::Condition {
                    format!(
                        "Check the rules in “{}”. Use 1–16 rules and only results available on every incoming path.",
                        s.name
                    )
                } else if s.push && !s.start.is_empty() {
                    format!(
                        "“{}” starts from another branch, so it cannot push to the pull request. Let it open a draft PR instead.",
                        s.name
                    )
                } else if s.kind == StepKind::Define {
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
            .find(|(_, id)| self.settled_in_conversation(id))
        {
            return Err(Problem::invalid(format!(
                "“{}” receives the definition of its Slack request anyway. Remove “{}” from its previous results.",
                s.name,
                self.find(id).map_or("", |s| s.name.as_str())
            )));
        }
        if !self.valid_inputs() {
            return Err(Problem::invalid(
                "Select only previous results that are available on every path to the receiving step. Only AI, message and approval steps receive them, and messages and approvals only those of AI and command steps and of approvals with a reply. The approval of a definition takes none.",
            ));
        }
        self.validate_starts()?;
        self.validate_requests()?;
        for s in &self.steps {
            let Some(reply) = &s.reply else {
                continue;
            };
            if self.settled_in_conversation(&s.id) {
                return Err(Problem::invalid(format!(
                    "“{}” is given on the definition, where people approve, change or decline it. Remove its reply or add a separate approval.",
                    s.name
                )));
            }
            if !reply.valid() {
                return Err(Problem::invalid(format!(
                    "Give “{}” 2 to 10 different choices with at most 75 characters each.",
                    s.name
                )));
            }
        }
        for s in &self.steps {
            let Some(recipient) = &s.recipient else {
                continue;
            };
            match s.kind {
                StepKind::Notify => {}
                StepKind::Approval if self.settled_in_conversation(&s.id) => {
                    return Err(Problem::invalid(format!(
                        "“{}” is given in Slack on the definition, by the people who can approve in the channel. Remove its recipient or add a separate approval.",
                        s.name
                    )));
                }
                StepKind::Approval if !recipient.person() => {
                    return Err(Problem::invalid(format!(
                        "“{}” can ask one person, not a channel.",
                        s.name
                    )));
                }
                StepKind::Approval => {}
                _ => {
                    return Err(Problem::invalid(
                        "Only a message or an approval step can have a recipient.",
                    ));
                }
            }
        }
        self.validate_triggers()?;
        self.validate_retries()
    }
    // Later steps go on with what a coding step pushed. The coding steps of
    // one path therefore work on one branch.
    fn validate_starts(&self) -> Result<(), Problem> {
        let layout = self.parallel_layout()?;
        for step in self.steps.iter().filter(|s| s.kind == StepKind::Write) {
            if layout.get(step.id.as_str()).is_some_and(|s| s.is_some()) {
                return Err(Problem::invalid(format!(
                    "Move “{}” out of the parallel branch. A coding step pushes its work, and the steps after it go on from there.",
                    step.name
                )));
            }
            for next in self.reachable(step.routes(), None) {
                let Some(next) = self.find(next) else {
                    continue;
                };
                if next.kind == StepKind::Write && next.start != step.start {
                    return Err(Problem::invalid(format!(
                        "“{}” and “{}” are on the same path. Let them start from the same branch.",
                        step.name, next.name
                    )));
                }
                if next.kind == StepKind::Write && next.push != step.push {
                    return Err(Problem::invalid(format!(
                        "“{}” and “{}” are on the same path. Let both push to the pull request, or both to a draft PR.",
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
/// The longest task of an agent or question to a person, in characters.
pub(crate) const INSTRUCTIONS: usize = 16_000;
/// The longest success criteria of an agent's step, in characters.
pub(crate) const CRITERIA: usize = 8_000;

impl Step {
    /// The limits of a step's texts, in characters. A letter outside ASCII
    /// counts once, as the person who wrote it sees it.
    pub(crate) fn check_lengths(&self) -> Result<(), Problem> {
        let name = self.name.chars().count();
        if name > 100 {
            let start: String = self.name.chars().take(40).collect();
            return Err(Problem::invalid(format!(
                "Shorten the step name “{start}…” from {name} to at most 100 characters."
            )));
        }
        // Slack takes a message of this length in one block. A script that
        // needs more room belongs in a file of the repository.
        let (text, limit) = match self.kind {
            StepKind::Notify => ("message", 2000),
            StepKind::Command => ("script", 4000),
            StepKind::Approval => ("question", INSTRUCTIONS),
            _ => ("instructions", INSTRUCTIONS),
        };
        for (text, value, limit) in [
            (text, &self.instructions, limit),
            ("success criteria", &self.criteria, CRITERIA),
        ] {
            let count = value.chars().count();
            if count > limit {
                return Err(Problem::invalid(format!(
                    "Shorten the {text} of “{}” from {count} to at most {limit} characters.",
                    self.name
                )));
            }
        }
        Ok(())
    }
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
/// Automation is on unless someone chose otherwise. It starts with the first
/// workflow of a project, because there is nothing to run before.
pub(crate) fn starts_automation(
    tx: &Transaction<'_>,
    repo: &str,
    version: i64,
) -> rusqlite::Result<bool> {
    Ok(version == 0
        && !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM policies WHERE repo=?)",
            [repo],
            |r| r.get::<_, bool>(0),
        )?)
}
pub(crate) fn save_in(
    tx: &Transaction<'_>,
    repo: &str,
    version: i64,
    flow: &mut Flow,
) -> changes::Result<usize> {
    subflows::verify(tx, flow)?;
    for s in &mut flow.steps {
        if !s.resolve(tx, true)? || !s.has_required_actor() {
            return Ok(0);
        }
    }
    if requests::linked(tx, repo)? {
        *flow = flow.clone().with_requests();
    }
    flow.validate()?;
    crate::projects::source::fits(tx, repo, flow)?;
    outputs::check_names(&flow.steps)?;
    let starts = starts_automation(tx, repo, version)?;
    let n = tx.execute(
        "INSERT INTO workflows(repo,version,body)
          SELECT repo,?2+1,?3 FROM projects WHERE repo=?1
          AND coalesce((SELECT max(version) FROM workflows WHERE repo=?1),0)=?2",
        params![repo, version, serde_json::to_string(&flow).unwrap()],
    )?;
    if n > 0 {
        if starts {
            let start = crate::publication::Policy {
                repo: repo.into(),
                watch: true,
            };
            crate::store::Store::policy_in(tx, &start)?;
        } else {
            sync_trigger(tx, repo)?;
        }
    }
    Ok(n)
}
impl Store {
    pub fn step(&self, id: i64) -> rusqlite::Result<Option<Step>> {
        self.read(|db| Self::step_in(db, id))
    }
    pub(crate) fn step_in(db: &rusqlite::Connection, id: i64) -> rusqlite::Result<Option<Step>> {
        let found = db.query_row("SELECT body,step FROM bindings b JOIN runs r ON r.id=b.run JOIN workflows w ON w.repo=r.repo AND w.version=b.workflow WHERE run=?",[id],|r|{
            Ok(decode(r.get(0)?)?.find(&r.get::<_,String>(1)?).cloned())
        }).optional()?;
        Ok(found.flatten())
    }
}
pub(crate) fn decode(body: String) -> rusqlite::Result<Flow> {
    serde_json::from_str(&body).map_err(|_| rusqlite::Error::InvalidQuery)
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
    // Keep the unique linear child (the join) in bindings. Each branch
    // root has its own durable edge to the same parent in parallel_branches.
    tx.execute(
        "INSERT INTO bindings(run,workflow,parent,step)
         VALUES(?1,?2,nullif(?3,(SELECT fork FROM parallel_branches WHERE root=?1)),?4)",
        params![id, version, parent, step.id],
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
        && step.kind == StepKind::Deployment
    {
        tx.execute(
            "INSERT INTO checks(run,due,deadline) VALUES(?,unixepoch(),unixepoch()+?*60)",
            params![id, c.timeout],
        )?;
    }
    if step.kind == StepKind::Wait {
        let minutes = step.delay.ok_or(rusqlite::Error::InvalidQuery)?;
        // The timer is due once. A transient failure checking the commit
        // after wake-up has a separate, bounded day to recover.
        tx.execute(
            "INSERT INTO checks(run,due,deadline) VALUES(?1,unixepoch()+?2*60,unixepoch()+?2*60+86400)",
            params![id, minutes],
        )?;
        tx.execute("UPDATE runs SET state='Waiting',result='Waiting until '||(SELECT datetime(due,'unixepoch') FROM checks WHERE run=?1)||' UTC.' WHERE id=?1",[id])?;
    }
    if step.kind == StepKind::Parallel {
        return parallel::start(tx, id, version, step, flow);
    }
    if step.kind == StepKind::Write && crate::published::full(tx, id, step.push)? {
        return Ok(());
    }
    trials::register(tx, id, step, flow)?;
    if step.kind == StepKind::Approval {
        tx.execute(
            "UPDATE runs SET state='Awaiting approval',result=? WHERE id=?",
            params![step.instructions, id],
        )?;
        approve_always(tx, id, step)?;
        return crate::integrations::ask(tx, id, step);
    }
    if matches!(
        step.kind,
        StepKind::Command | StepKind::Write | StepKind::Read
    ) {
        tx.execute("INSERT INTO commands(run) VALUES(?)", [id])?;
    }
    Ok(())
}
/// What an approval asks where people do not see the results that it is about,
/// which the page of the run shows. A missing one keeps nobody from deciding.
pub(crate) fn question(tx: &Transaction<'_>, id: i64, step: &Step) -> rusqlite::Result<String> {
    match Store::words_in(tx, id, step) {
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(step.instructions.clone()),
        words => words,
    }
}
/// Goes on with Yes where an administrator chose that for this question. The
/// trial of a single step has no chain and still asks.
fn approve_always(tx: &Transaction<'_>, id: i64, step: &Step) -> rusqlite::Result<()> {
    // Nobody can know the words of a later answer.
    if step.reply.is_some() {
        return Ok(());
    }
    if tx.execute(
        "INSERT INTO approvals(run,device,sha,answer)
         SELECT r.id,'always:'||a.device,r.sha,1 FROM runs r JOIN always_approve a ON a.repo=r.repo
         WHERE r.id=? AND a.step=? AND a.question=? AND r.sha IS NOT NULL
           AND EXISTS(SELECT 1 FROM automatic WHERE run=r.id)",
        params![id, step.id, step.instructions],
    )? == 0
    {
        return Ok(());
    }
    tx.execute(
        "UPDATE runs SET state='Done',updated=unixepoch(),result=trim(result||char(10)||'Always approved. Nobody was asked.',char(10)) WHERE id=?",
        [id],
    )?;
    let job = tx.query_row("SELECT repo,number FROM runs WHERE id=?", [id], |r| {
        Ok(Job {
            id,
            repo: r.get(0)?,
            number: r.get(1)?,
        })
    })?;
    advance(tx, &job, true)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AskAgain {
    repo: String,
    step: String,
}
/// Takes back that a step is always approved.
pub async fn ask_again(
    State(app): State<App>,
    axum::Extension(actor): axum::Extension<crate::Access>,
    Json(input): Json<AskAgain>,
) -> changes::Result<StatusCode> {
    let db = app.db.0.lock().unwrap();
    changes::verify_admin(&db, &actor.device)?;
    db.execute(
        "DELETE FROM always_approve WHERE repo=? AND step=?",
        params![input.repo, input.step],
    )?;
    Ok(StatusCode::NO_CONTENT)
}
pub fn sync_trigger(tx: &Transaction<'_>, repo: &str) -> rusqlite::Result<()> {
    let flow=tx.query_row("SELECT body FROM workflows JOIN policies USING(repo) WHERE repo=? AND enabled ORDER BY workflows.version DESC LIMIT 1",[repo],|r|r.get::<_,String>(0))
        .optional()?.map(decode).transpose()?;
    triggers::sync(
        tx,
        repo,
        flow.as_ref().map_or(&[], |f| f.triggers.as_slice()),
    )?;
    let branches = flow
        .map(|f| f.merged.into_iter().map(|m| m.branch).collect::<Vec<_>>())
        .unwrap_or_default();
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
    follow(tx, job, Some(yes))
}
/// Goes on behind a step that did nothing, such as a message that nobody
/// could get. The step keeps no answer, and its path continues as after Yes.
pub(crate) fn skip(tx: &Transaction<'_>, job: &Job) -> rusqlite::Result<()> {
    follow(tx, job, None)
}
fn follow(tx: &Transaction<'_>, job: &Job, answer: Option<bool>) -> rusqlite::Result<()> {
    let Some((version, body, step)) = tx
        .query_row(
            "SELECT b.workflow,w.body,b.step FROM bindings b JOIN runs r ON r.id=b.run
         JOIN workflows w ON w.repo=r.repo AND w.version=b.workflow
         WHERE b.run=? AND b.answer IS NULL
           AND EXISTS(SELECT 1 FROM automatic a JOIN policies p ON p.repo=r.repo
                      WHERE a.run=b.run AND p.enabled AND p.version=a.version)",
            [job.id],
            |r| Ok((r.get::<_, i64>(0)?, r.get(1)?, r.get::<_, String>(2)?)),
        )
        .optional()?
    else {
        tx.execute("UPDATE bindings SET answer=? WHERE run=? AND answer IS NULL AND run NOT IN (SELECT run FROM automatic)",params![answer,job.id])?;
        return Ok(());
    };
    let flow = decode(body)?;
    let source = flow.find(&step).ok_or(rusqlite::Error::InvalidQuery)?;
    let Some(yes) = answer else {
        return parallel::route(tx, job.id, version, &flow, source.yes.as_deref());
    };
    tx.execute(
        "UPDATE bindings SET answer=? WHERE run=?",
        params![yes, job.id],
    )?;
    let (route, spent) = destination(tx, job.id, source, yes)?;
    if spent && let Some(rule) = &source.retry {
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
    parallel::route(tx, job.id, version, &flow, route)
}
/// The step that an answer of this run leads to, and whether No has used up
/// its retries.
fn destination<'a>(
    db: &rusqlite::Connection,
    run: i64,
    source: &'a Step,
    yes: bool,
) -> rusqlite::Result<(Option<&'a str>, bool)> {
    if yes {
        return Ok((source.yes.as_deref(), false));
    }
    let Some(rule) = &source.retry else {
        return Ok((source.no.as_deref(), false));
    };
    // Count only this chain. Restarts and changes to other PRs cannot reset it.
    let prior: u32 = db.query_row(
        concat!(include_str!("workflow/history.sql"),
            "SELECT count(*) FROM chain c JOIN bindings b ON b.run=c.id WHERE b.step=?2 AND b.answer=0"),
        params![run, source.id],
        |r| r.get(0),
    )?;
    Ok(if prior < u32::from(rule.limit) {
        (Some(&rule.target), false)
    } else {
        (source.no.as_deref(), true)
    })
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
    // The title says what the whole chain works on. The step has its own name.
    tx.execute("INSERT INTO runs(repo,number,request,sha,title,task,state) SELECT repo,number,?,sha,title,task,'Queued' FROM runs WHERE id=?",
        params![uuid::Uuid::new_v4().to_string(),parent])?;
    let child = tx.last_insert_rowid();
    tx.execute("INSERT INTO automatic SELECT ?,base,version,run NOT IN (SELECT run FROM merged) FROM automatic WHERE run=?",params![child,parent])?;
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
    sha: String,
    yes: bool,
    /// Also approve the step in every later run.
    #[serde(default)]
    always: bool,
    /// The words or the choice, where the step asks for them.
    #[serde(default)]
    text: Option<String>,
}
/// Saves the answer to an approval step, and the workflow goes on.
fn conclude(
    tx: &Transaction<'_>,
    job: &Job,
    device: &str,
    yes: bool,
    text: Option<&str>,
) -> rusqlite::Result<()> {
    tx.execute(
        "INSERT INTO approvals(run,device,sha,answer) SELECT id,?,sha,? FROM runs WHERE id=?",
        params![device, yes, job.id],
    )?;
    if let Some(text) = text {
        let text = inputs::redact(text.into(), &crate::connections::secrets());
        tx.execute(
            "INSERT INTO step_outputs(run,data) VALUES(?,?)",
            params![job.id, serde_json::json!({reply::OUTPUT:text}).to_string()],
        )?;
        tx.execute(
            "UPDATE runs SET result=coalesce(result,'')||char(10)||char(10)||'Answer: '||? WHERE id=?",
            params![text, job.id],
        )?;
    }
    advance(tx, job, yes)
}
/// What an answer says besides Yes or No. A step that asks for it does not
/// go on with Yes alone.
fn words(step: Option<&Step>, yes: bool, text: Option<&str>) -> Result<Option<String>, ()> {
    match step.and_then(|s| s.reply.as_ref()) {
        Some(reply) if yes => reply.accept(text.unwrap_or_default()).map(Some).ok_or(()),
        _ => Ok(None),
    }
}
pub async fn answer(
    State(app): State<App>,
    axum::extract::Path(id): axum::extract::Path<i64>,
    axum::Extension(actor): axum::Extension<crate::Access>,
    Json(input): Json<Answer>,
) -> StatusCode {
    match record_answer(&app.db, id, By::Administrator(&actor.device), input, None).await {
        Ok(status) => status,
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
}
/// The answer of the person that the step asked. An administrator chose them,
/// so they need no access to MergeYard.
pub(crate) async fn answer_asked(
    db: &Store,
    id: i64,
    (question, person): (i64, &str),
    yes: bool,
    text: Option<String>,
) -> rusqlite::Result<StatusCode> {
    let sha = db.read(|c| c.query_row("SELECT sha FROM runs WHERE id=?", [id], |r| r.get(0)))?;
    let input = Answer {
        sha,
        yes,
        always: false,
        text,
    };
    record_answer(db, id, By::Asked(question, person), input, None).await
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

#[derive(Clone, Copy)]
enum By<'a> {
    Administrator(&'a str),
    /// The question that the person answered.
    Asked(i64, &'a str),
}
async fn record_answer(
    db: &Store,
    id: i64,
    by: By<'_>,
    input: Answer,
    grant: Option<trials::Grant>,
) -> rusqlite::Result<StatusCode> {
    let (device, asked) = match by {
        By::Administrator(device) => (device, None),
        By::Asked(question, person) => (person, Some(question)),
    };
    let state = if grant.is_some() {
        "Trial ready"
    } else {
        "Awaiting approval"
    };
    let Some((job, base)) =
        db.0.lock()
            .unwrap()
            .query_row(
                "SELECT repo,number,a.base FROM runs JOIN automatic a ON a.run=id
         WHERE id=? AND sha=? AND state=?",
                params![id, input.sha, state],
                |r| {
                    Ok((
                        Job {
                            id,
                            repo: r.get(0)?,
                            number: r.get(1)?,
                        },
                        r.get::<_, String>(2)?,
                    ))
                },
            )
            .optional()?
    else {
        return Ok(StatusCode::CONFLICT);
    };
    let step = db.step(id)?;
    let Ok(text) = words(step.as_ref(), input.yes, input.text.as_deref()) else {
        return Ok(StatusCode::BAD_REQUEST);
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
    if (branch.is_none() && (pr["state"] != "open" || pr["draft"] != false))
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
        -- Somebody else can have been asked instead while GitHub was read.
        AND CASE WHEN ?4 IS NOT NULL THEN EXISTS(SELECT 1 FROM questions WHERE id=?4 AND run=?1 AND answer IS NOT NULL AND NOT replaced) ELSE EXISTS(SELECT 1 FROM devices WHERE device=?3 AND role='admin' AND pending=0 AND revoked IS NULL AND expires>unixepoch()) END
        AND EXISTS(SELECT 1 FROM automatic a JOIN policies p ON p.repo=runs.repo WHERE a.run=runs.id AND p.enabled AND p.version=a.version)",
        params![id,state,device,asked])?!=1{return Ok(StatusCode::CONFLICT)}
    if let Some(grant) = grant {
        let promoted = trials::promote(&tx, &job, device, &pr, grant)?;
        tx.commit()?;
        return Ok(if promoted {
            StatusCode::NO_CONTENT
        } else {
            StatusCode::CONFLICT
        });
    }
    // Before the next step starts, because the workflow can come back here.
    if input.yes && input.always && text.is_none() {
        let step = step.ok_or(rusqlite::Error::InvalidQuery)?;
        tx.execute(
            "INSERT OR REPLACE INTO always_approve(repo,step,question,device) VALUES(?,?,?,?)",
            params![job.repo, step.id, step.instructions, device],
        )?;
    }
    conclude(&tx, &job, device, input.yes, text.as_deref())?;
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
    Json(data): Json<StepTrial>,
) -> changes::Result<Json<serde_json::Value>> {
    if !data.trial.valid() {
        return Err(Problem::invalid(
            "Check the repository and pull request number.",
        ));
    }
    let id = app.db.trial_step(data)?.ok_or_else(|| {
        Problem::conflict("Check the saved step, version and required permissions.")
    })?;
    Ok(Json(serde_json::json!({"id":id})))
}
impl Store {
    fn trial_step(&self, data: StepTrial) -> changes::Result<Option<i64>> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let out = Self::trial_step_in(&tx, data)?;
        if out.is_some() {
            tx.commit()?;
        }
        Ok(out)
    }
    pub(crate) fn trial_step_in(
        tx: &rusqlite::Transaction<'_>,
        data: StepTrial,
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
        if matches!(
            step.kind,
            StepKind::Approval | StepKind::Wait | StepKind::Parallel | StepKind::Define
        ) || matches!(
            step.kind,
            StepKind::Command | StepKind::Write | StepKind::Read
        ) && !data.approve
        {
            return Ok(None);
        }
        if tx.execute(
            "INSERT OR IGNORE INTO runs(repo,number,request,state,title) VALUES(?,?,?,'Queued',?)",
            params![t.repo, t.number, t.key, step.name],
        )? == 0
        {
            let old=tx.query_row("SELECT id FROM runs JOIN bindings ON run=id WHERE request=? AND repo=? AND number=? AND workflow=? AND step=? AND id NOT IN(SELECT run FROM automatic)",params![t.key,t.repo,t.number,data.version,step.id],|r|r.get(0)).optional()?;
            return Ok(old);
        }
        let id = tx.last_insert_rowid();
        bind(tx, id, data.version, None, step, &flow)?;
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
        if self.name.chars().count() > 100 {
            return Err(Problem::invalid(
                "Shorten the saved step name to at most 100 characters.",
            ));
        }
        if self.name.is_empty()
            || self.name.trim() != self.name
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
            if !matches!(s.kind, StepKind::Read | StepKind::Write | StepKind::Command)
                || s.check.is_some()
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
            s.push = false;
            s.origin = None;
            s.identity = None;
            s.name = self.name.clone();
            s.id = "profile".into();
            s.yes = None;
            s.no = None;
            s.retry = None;
            s.publish = false;
            s.check_lengths()?;
            let flow = Flow {
                entry: s.id.clone(),
                steps: vec![s],
                merged: vec![],
                triggers: vec![],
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
            outputs::check_names(std::slice::from_ref(step))?;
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
            if step.kind == StepKind::Command && self.version > 0 {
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn flow(steps: Value) -> Flow {
        decode(json!({"entry":"review","steps":steps}).to_string()).unwrap()
    }
    fn problem(steps: Value) -> String {
        flow(steps)
            .validate()
            .err()
            .map_or(String::new(), |p| p.to_string())
    }

    #[test]
    fn coding_steps_of_one_path_publish_in_one_place() {
        let steps = |second: Value| {
            json!([
                {"id":"review","name":"Review","type":"write","actor":"a","instructions":"Do it","pushToBranch":true,"yes":"more","no":null},
                second])
        };
        let more = json!({"id":"more","name":"More","type":"write","actor":"a","instructions":"Go on","pushToBranch":true,"yes":null,"no":null});
        assert_eq!(problem(steps(more.clone())), "");
        let mut other = more.clone();
        other["pushToBranch"] = json!(false);
        assert!(problem(steps(other)).contains("same path"));
        let mut other = more;
        other["startFrom"] = json!("main");
        assert!(problem(steps(other)).contains("cannot push to the pull request"));
    }

    #[test]
    fn a_merge_path_reviews_and_notifies_but_cannot_push_to_the_closed_pull_request() {
        let problem = |last: Value| {
            let flow = json!({"entry":"","merged":[{"branch":"main","entry":"review"}],"steps":[
                {"id":"review","name":"Review","type":"read","actor":"a","publish":true,"yes":"tell","no":"fix"},
                {"id":"tell","name":"Tell","type":"notify","instructions":"Merged and checked."},
                last]});
            decode(flow.to_string())
                .unwrap()
                .validate()
                .err()
                .map_or(String::new(), |p| p.to_string())
        };
        let fix = json!({"id":"fix","name":"Fix","type":"write","actor":"a","instructions":"Fix it","yes":null,"no":null});
        assert_eq!(problem(fix.clone()), "");
        let mut push = fix;
        push["pushToBranch"] = json!(true);
        let text = problem(push);
        assert!(text.contains("“Fix” runs after the merge"), "{text}");
    }

    #[test]
    fn a_review_inside_a_retry_loop_is_posted_again() {
        assert_eq!(
            problem(json!([
                {"id":"review","name":"Review","type":"read","actor":"a","publish":true,"yes":null,"no":null,"retry":{"target":"fix","limit":2}},
                {"id":"fix","name":"Fix","type":"write","actor":"a","pushToBranch":true,"instructions":"Fix it","yes":"review","no":null}])),
            ""
        );
        // The loop itself stays bounded.
        let text = problem(json!([
            {"id":"review","name":"Review","type":"read","actor":"a","publish":true,"yes":null,"no":null,"retry":{"target":"fix","limit":4}},
            {"id":"fix","name":"Fix","type":"write","actor":"a","pushToBranch":true,"instructions":"Fix it","yes":"review","no":null}]));
        assert_ne!(text, "");
    }

    #[test]
    fn a_message_can_be_followed_by_another_step() {
        let after = |route: Value| {
            let mut tell =
                json!({"id":"tell","name":"Tell","type":"notify","instructions":"Checking now."});
            for (key, value) in route.as_object().unwrap() {
                tell[key] = value.clone();
            }
            problem(json!([
                {"id":"review","name":"Review","type":"read","actor":"a","yes":"tell","no":"check"},
                tell,
                {"id":"check","name":"Check","type":"command","instructions":"test","yes":null,"no":null}]))
        };
        assert_eq!(after(json!({"yes":"check"})), "");
        assert_eq!(after(json!({})), "");
        // A message has no answer, so there is no other way on.
        assert_ne!(after(json!({"yes":"check","no":"check"})), "");
        assert_ne!(
            after(json!({"yes":"check","retry":{"target":"review","limit":1}})),
            ""
        );
    }

    #[test]
    fn a_message_is_never_a_result_for_a_later_step() {
        let reads = |source: &str| {
            problem(json!([
                {"id":"review","name":"Review","type":"read","actor":"a","yes":"tell","no":null},
                {"id":"tell","name":"Tell","type":"notify","instructions":"Checking now.","yes":"sum"},
                {"id":"sum","name":"Sum","type":"read","actor":"a","inputs":[source],"yes":null,"no":null}]))
        };
        assert_eq!(reads("review"), "");
        assert!(
            reads("tell").contains("previous results"),
            "{}",
            reads("tell")
        );
    }

    #[test]
    fn reviews_and_messages_run_inside_parallel_branches() {
        assert_eq!(
            problem(json!([
                {"id":"review","name":"Fork","type":"parallel","branches":["left","right"],"join":"end"},
                {"id":"left","name":"Left","type":"read","actor":"a","publish":true,"yes":null,"no":null},
                {"id":"right","name":"Right","type":"notify","instructions":"Started.","yes":"look"},
                {"id":"look","name":"Look","type":"read","actor":"a","yes":"end","no":"end"},
                {"id":"end","name":"End","type":"read","actor":"a","inputs":["look"],"yes":null,"no":null}])),
            ""
        );
    }

    #[test]
    fn text_limits_count_characters_and_the_problem_names_them() {
        let with = |kind: &str, name: String, text: String| {
            problem(json!([
                {"id":"review","name":name,"type":kind,"actor":"a","instructions":text,"yes":null,"no":null}]))
        };
        // A letter of two bytes is one character.
        assert_eq!(with("read", "Review".into(), "ü".repeat(16_000)), "");
        assert_eq!(
            with("read", "Review".into(), "ü".repeat(16_001)),
            "Shorten the instructions of “Review” from 16001 to at most 16000 characters."
        );
        assert_eq!(with("approval", "Ask".into(), "ü".repeat(16_000)), "");
        // A long script belongs in the repository.
        assert_eq!(with("command", "Test".into(), "ü".repeat(4000)), "");
        assert_eq!(
            with("command", "Test".into(), "ü".repeat(4001)),
            "Shorten the script of “Test” from 4001 to at most 4000 characters."
        );
        let criteria = |text: String| {
            problem(json!([
                {"id":"review","name":"Review","type":"read","actor":"a","criteria":text,"yes":null,"no":null}]))
        };
        assert_eq!(criteria("ü".repeat(8000)), "");
        assert_eq!(
            criteria("ü".repeat(8001)),
            "Shorten the success criteria of “Review” from 8001 to at most 8000 characters."
        );
        assert_eq!(with("read", "ü".repeat(100), "Look".into()), "");
        assert!(
            with("read", "ü".repeat(101), "Look".into())
                .ends_with("from 101 to at most 100 characters."),
        );
        let tell = |text: String| {
            problem(json!([
                {"id":"review","name":"Tell","type":"notify","instructions":text}]))
        };
        assert_eq!(tell("ü".repeat(2000)), "");
        assert_eq!(
            tell("ü".repeat(2001)),
            "Shorten the message of “Tell” from 2001 to at most 2000 characters."
        );
    }

    #[test]
    fn a_coding_step_stays_out_of_parallel_branches() {
        let text = problem(json!([
            {"id":"review","name":"Fork","type":"parallel","branches":["left","right"],"join":"end"},
            {"id":"left","name":"Left","type":"write","actor":"a","instructions":"Edit","yes":null,"no":null},
            {"id":"right","name":"Right","type":"read","actor":"a","yes":null,"no":null},
            {"id":"end","name":"End","type":"command","instructions":"test"}]));
        assert!(text.contains("out of the parallel branch"), "{text}");
    }
}
