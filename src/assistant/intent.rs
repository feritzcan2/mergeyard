//! Resolve user-facing names locally. No repository field in this vocabulary.
use crate::{
    agents,
    changes::{Change, Problem, Result},
    workflow::{Flow, Merge, Step, StepKind, subflows, triggers::Trigger},
};
use rusqlite::{OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    entry: String,
    #[serde(
        default,
        with = "crate::workflow::merge_triggers",
        skip_serializing_if = "Vec::is_empty"
    )]
    merged: Vec<Merge>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    triggers: Vec<Trigger>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    slack: String,
    steps: Vec<Map<String, Value>>,
}

impl Plan {
    fn expand(self, tx: &Transaction<'_>, allow_calls: bool) -> Result<Flow> {
        let mut steps = Vec::new();
        for fields in self.steps {
            if !allow_calls && fields.contains_key("subflow") {
                return Err(Problem::invalid(
                    "A subflow can use saved steps, but cannot call another subflow.",
                ));
            }
            let block = expand_step(tx, fields)?;
            ensure_new_ids(&steps, &block)?;
            steps.extend(block);
        }
        Ok(Flow {
            entry: self.entry,
            merged: self.merged,
            triggers: self.triggers,
            slack: self.slack,
            steps,
        })
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Call {
    id: String,
    subflow: String,
    yes: Option<String>,
    no: Option<String>,
    #[serde(default)]
    inputs: Vec<String>,
}

fn expand_step(tx: &Transaction<'_>, fields: Map<String, Value>) -> Result<Vec<Step>> {
    if !fields.contains_key("subflow") {
        return Ok(vec![new_step(tx, fields)?]);
    }
    let call: Call = serde_json::from_value(Value::Object(fields)).map_err(|_| {
        Problem::invalid(
            "Use an ID, a shared subflow name and optional yes, no and inputs for a call.",
        )
    })?;
    subflows::expand(tx, &call.subflow, &call.id, call.yes, call.no, call.inputs)
}
fn ensure_new_ids(current: &[Step], block: &[Step]) -> Result<()> {
    if current.len() + block.len() > 32 {
        return Err(Problem::invalid(
            "The workflow exceeds 32 steps after expanding its subflows.",
        ));
    }
    if let Some(duplicate) = block
        .iter()
        .find(|step| current.iter().any(|s| s.id == step.id))
    {
        return Err(Problem::invalid(format!(
            "Step ID already in use: {}.",
            duplicate.id
        )));
    }
    Ok(())
}
fn linked_error(call: &subflows::Link) -> Problem {
    Problem::invalid(format!(
        "This step belongs to subflow “{}”. Edit the shared definition, change the call's exits, or detach the call first.",
        call.name
    ))
}

// Replace the whole expansion rather than overwriting a single member.
fn change_call(tx: &Transaction<'_>, flow: &mut Flow, link: subflows::Link) -> Result<usize> {
    let pos = flow
        .steps
        .iter()
        .position(|s| {
            s.subflow
                .as_ref()
                .is_some_and(|l| l.instance == link.instance)
        })
        .ok_or_else(invalid)?;
    let block = subflows::expand(
        tx,
        &link.name,
        &link.instance,
        link.yes,
        link.no,
        link.inputs,
    )?;
    flow.steps.retain(|s| {
        s.subflow
            .as_ref()
            .is_none_or(|l| l.instance != link.instance)
    });
    let after = pos + block.len();
    flow.steps.splice(pos..pos, block);
    Ok(after)
}

// A reference to a saved step is resolved locally, including its type. The
// assistant never has to guess a version, agent id or shared instructions.
fn new_step(tx: &Transaction<'_>, mut fields: Map<String, Value>) -> Result<Step> {
    if fields.contains_key("origin")
        || fields.contains_key("identity")
        || fields.contains_key("subflow")
    {
        return Err(invalid());
    }
    crate::templates::fill("steps", &mut fields)?;
    let mut step = if let Some(saved) = fields.remove("saved") {
        let saved = saved.as_str().ok_or_else(invalid)?;
        if !fields.contains_key("id")
            || fields.keys().any(|key| {
                !matches!(
                    key.as_str(),
                    "id" | "name" | "path" | "yes" | "no" | "inputs" | "retry" | "publish"
                )
            })
        {
            return Err(invalid());
        }
        let (version, text) = tx
            .query_row(
                "SELECT version,body FROM profiles WHERE name=? AND body IS NOT NULL",
                [saved],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?
            .ok_or_else(|| {
                Problem::invalid("No saved step has that name. Ask for the saved steps.")
            })?;
        let mut data: Map<String, Value> = serde_json::from_str(&text).map_err(|_| invalid())?;
        data.insert(
            "origin".into(),
            json!({"linked":true,"name":saved,"version":version}),
        );
        data.insert("name".into(), json!(saved));
        data.extend(fields);
        serde_json::from_value(Value::Object(data)).map_err(unreadable)?
    } else {
        serde_json::from_value(Value::Object(fields)).map_err(unreadable)?
    };
    resolve_actor(tx, &mut step)?;
    Ok(step)
}

#[derive(Serialize, Deserialize, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    Create,
    Update,
    Remove,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub enum View {
    Overview,
    Run,
    Runs,
    Problems,
    Members,
    Requests,
    Health,
    Connections,
    Projects,
    Agents,
    SavedSteps,
    Workflow,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Intent {
    CreateProject {
        owner: String,
        name: String,
    },
    Project {
        operation: super::project::Operation,
    },
    NewStep {
        step: Map<String, Value>,
    },
    AddStep {
        after: String,
        branch: Branch,
        step: Map<String, Value>,
    },
    RemoveStep {
        name: String,
        keep: Branch,
    },
    SetTrigger {
        trigger: Trigger,
    },
    RemoveTrigger {
        id: String,
    },
    Trigger {
        entry: String,
        branch: Option<String>,
        /// The define step where Slack requests begin.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        slack: bool,
    },
    Inspect {
        view: View,
    },
    Workflow {
        flow: Plan,
    },
    Detach {
        name: String,
    },
    Revise {
        fields: Map<String, Value>,
    },
    Step {
        name: String,
        fields: Map<String, Value>,
    },
    Agent {
        mode: Mode,
        name: String,
        rename: Option<String>,
        fields: Option<Map<String, Value>>,
    },
    Subflow {
        mode: Mode,
        name: String,
        flow: Option<Plan>,
    },
    SavedStep {
        mode: Mode,
        name: String,
        fields: Option<Map<String, Value>>,
    },
}
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Branch {
    Yes,
    No,
}
impl Branch {
    fn link(self, step: &mut Step) -> &mut Option<String> {
        match self {
            Self::Yes => &mut step.yes,
            Self::No => &mut step.no,
        }
    }
}
pub(super) fn index(flow: &Flow, name: &str) -> Result<usize> {
    let mut found = flow
        .steps
        .iter()
        .enumerate()
        .filter(|(_, s)| s.id == name || s.name == name);
    let Some((i, _)) = found.next() else {
        let names = flow
            .steps
            .iter()
            .map(|s| s.name.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        return Err(Problem::invalid(format!(
            "Step not found: {name}. Select a step or use one of these names: {names}."
        )));
    };
    if found.next().is_some() {
        return Err(Problem::invalid(
            "More than one step matches. Use its unique ID.",
        ));
    }
    Ok(i)
}
/// The agent that suggested the change can correct it with this.
fn unreadable(error: serde_json::Error) -> Problem {
    Problem::invalid(format!(
        "Check the suggested fields. {error}. Nothing was changed."
    ))
}
fn invalid() -> Problem {
    Problem::invalid("Check the suggested fields, step type and exact name. Nothing was changed.")
}

pub(super) fn workflow(tx: &Transaction<'_>, repo: &str) -> Result<(i64, Option<Flow>)> {
    let (version, mut flow) = saved_workflow(tx, repo)?;
    if let Some(f) = &mut flow {
        for s in &mut f.steps {
            s.identity = None;
        }
    }
    Ok((version, flow))
}

// Trials use the immutable saved identities. Edits resolve them again.
pub(super) fn saved_workflow(tx: &Transaction<'_>, repo: &str) -> Result<(i64, Option<Flow>)> {
    let item = tx
        .query_row(
            "SELECT version,body FROM workflows WHERE repo=? ORDER BY version DESC LIMIT 1",
            [repo],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?;
    let slack = crate::workflow::requests::linked(tx, repo)?;
    match item {
        None => Ok((0, slack.then(Flow::only_requests))),
        Some((version, body)) => {
            // A workflow saved by an earlier version can still hold steps that
            // are gone. Runs leave them out, and Assistant must not see them.
            let f = crate::workflow::decode(body).map_err(|_| invalid())?;
            Ok((version, Some(if slack { f.with_requests() } else { f })))
        }
    }
}

fn describe(tx: &Transaction<'_>, repo: &str, view: View, draft: Option<&Flow>) -> Result<String> {
    let rows=match view{
        View::Agents|View::SavedSteps=>{
            let agents=matches!(view,View::Agents);
            let sql=if agents{"SELECT name,version,body FROM agents ORDER BY name"}
            else{"SELECT name,version,json_extract(body,'$.type') FROM profiles WHERE body IS NOT NULL ORDER BY name"};
            let rows=tx.prepare(sql)?.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            let mut lines=Vec::new();
            for (name,version,what) in rows{
                let what=if agents{
                    let agent=serde_json::from_str(&what).map_err(|_| invalid())?;
                    let used=crate::store::Store::runtime_in(tx,Some(&agent))?;
                    let effort=used.effort.map_or(String::new(),|e|format!(" · {} reasoning",e.name()));
                    format!("{} · {}{effort}",used.provider.title(),used.model)
                }else{what};
                lines.push(format!("{name} · v{version} · {what}"));
            }
            lines
        }
        View::Workflow if repo!=super::WORKSPACE || draft.is_some()=>{
            let (version,saved)=workflow(tx,repo)?;
            let Some(flow)=draft.or(saved.as_ref()) else{return Ok("No workflow has been saved for this project. Describe its trigger and first step to get started.".into())};
            let title=if draft.is_some(){"Proposed workflow · not yet saved".to_owned()}else{format!("Workflow v{version}")};
            let mut lines=vec![format!("{repo} · {title}")];
            let label=|id:&str|flow.steps.iter().find(|s|s.id==id).map_or("Off",|s|s.name.as_str());
            lines.push(format!("Pull request → {}",label(&flow.entry)));
            if !flow.slack.is_empty(){lines.push(format!("Slack request → {}",label(&flow.slack)));}
            for m in &flow.merged{lines.push(format!("Merge to {} → {}",m.branch,label(&m.entry)));}
            for (t,info) in flow.triggers.iter().zip(crate::workflow::triggers::info(tx,repo,&flow.triggers)?) {
                lines.push(format!("{} → {}",info["description"].as_str().unwrap_or_default(),label(t.entry())));
            }
            for s in &flow.steps {
                let route=|id:&Option<String>|id.as_ref().and_then(|id|flow.steps.iter().find(|step|step.id==*id)).map(|step|step.name.as_str()).unwrap_or("End");
                lines.push(format!("{} · {:?}\n  Yes → {} · No → {}",s.name,s.kind,route(&s.yes),route(&s.no)));
            }
            lines
        }
        View::Overview if repo!=super::WORKSPACE=>return Ok(tx.query_row("SELECT a.enabled,(SELECT count(*) FROM runs WHERE repo=p.repo AND state='Blocked'),coalesce((SELECT name FROM project_computers JOIN computers ON id=computer WHERE repo=p.repo),'Not chosen'),
            EXISTS(SELECT 1 FROM workflows WHERE repo=p.repo)
            FROM projects p LEFT JOIN policies a USING(repo) WHERE p.repo=?",[repo],
            |r|Ok(format!("{repo}\nAutomation {}\nComputer {}\nBlocked runs {}",super::project::automation(r.get(0)?,r.get(3)?),r.get::<_,String>(2)?,r.get::<_,i64>(1)?)))?),
        other=>return super::workspace::summary(tx,repo,other),
    };
    Ok(if rows.is_empty() {
        "No definitions yet.".to_owned()
    } else {
        rows.join("\n")
    })
}

fn merge(
    mode: &Mode,
    old: Option<&str>,
    fields: Option<Map<String, Value>>,
) -> Result<Option<Value>> {
    if (*mode == Mode::Create) != old.is_none() {
        return Err(Problem::conflict(
            "That name is already in use or the selected definition was not found.",
        ));
    }
    if *mode == Mode::Remove {
        if fields.is_some() {
            return Err(invalid());
        }
        return Ok(None);
    }
    let mut body: Value = old
        .map(serde_json::from_str)
        .transpose()
        .map_err(|_| invalid())?
        .unwrap_or_else(|| json!({}));
    let patch = fields.filter(|f| !f.is_empty()).ok_or_else(invalid)?;
    body.as_object_mut().ok_or_else(invalid)?.extend(patch);
    Ok(Some(body))
}

fn resolve_actor(tx: &Transaction<'_>, step: &mut Step) -> Result<()> {
    if step.identity.is_some() {
        return Err(invalid());
    }
    if matches!(step.kind, StepKind::Read | StepKind::Write)
        && (step.actor.is_none() || step.actor.as_deref() == Some("@only"))
    {
        let agents = tx
            .prepare("SELECT id,name FROM agents ORDER BY name")?
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        match agents.as_slice() {
            [] => {
                return Err(Problem::invalid(
                    "Create a shared agent first. Tell Assistant its name and expertise.",
                ));
            }
            [(id, _)] => step.actor = Some(id.clone()),
            _ => {
                return Err(Problem::invalid(format!(
                    "Choose an agent by name: {}.",
                    agents
                        .iter()
                        .map(|(_, name)| name.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                )));
            }
        }
    } else if let Some(name) = &step.actor {
        step.actor = Some(
            tx.query_row(
                "SELECT id FROM agents WHERE name=?1 OR id=?1 ORDER BY id=?1 DESC LIMIT 1",
                [name],
                |r| r.get(0),
            )
            .optional()?
            .ok_or_else(|| Problem::invalid("Choose an existing shared agent by name."))?,
        );
    }
    Ok(())
}

impl Intent {
    pub(super) async fn recipients(
        &mut self,
        previous: &[Flow],
    ) -> Result<std::result::Result<(), String>> {
        // Step IDs are local to a workflow, not shared with subflow definitions
        // or newly added steps that happen to use the same name.
        let previous = if matches!(self, Self::Workflow { .. }) {
            previous
        } else {
            &[]
        };
        let fields: Vec<&mut Map<String, Value>> = match self {
            Self::Workflow { flow }
            | Self::Subflow {
                flow: Some(flow), ..
            } => flow.steps.iter_mut().collect(),
            Self::NewStep { step } | Self::AddStep { step, .. } => vec![step],
            Self::Step { fields, .. }
            | Self::Revise { fields }
            | Self::SavedStep {
                fields: Some(fields),
                ..
            } => vec![fields],
            _ => vec![],
        };
        for fields in fields {
            let id = fields.get("id").and_then(Value::as_str).map(str::to_owned);
            if let Some(value) = fields.get_mut("recipient") {
                if value.is_null() {
                    continue;
                }
                let Some(name) = value.as_str() else {
                    return Err(Problem::invalid(
                        "Name one Slack person or #channel in recipient. The server resolves IDs.",
                    ));
                };
                if let Some(recipient) = previous
                    .iter()
                    .flat_map(|flow| &flow.steps)
                    .filter(|step| Some(step.id.as_str()) == id.as_deref())
                    .filter_map(|step| step.recipient.as_ref())
                    .find(|recipient| recipient.name == name)
                {
                    *value = json!(recipient);
                    continue;
                }
                match crate::slack::edit::message_recipient(name).await? {
                    Ok(recipient) => *value = json!(recipient),
                    Err(question) => return Ok(Err(question)),
                }
            }
        }
        Ok(Ok(()))
    }
    pub(super) fn workflow_edit(&self) -> bool {
        matches!(
            self,
            Self::AddStep { .. }
                | Self::NewStep { .. }
                | Self::RemoveStep { .. }
                | Self::SetTrigger { .. }
                | Self::RemoveTrigger { .. }
                | Self::Trigger { .. }
                | Self::Workflow { .. }
                | Self::Detach { .. }
                | Self::Step { .. }
                | Self::Revise { .. }
        )
    }
    pub fn resolve(
        self,
        tx: &Transaction<'_>,
        scope: &mut super::Scope,
        focus: Option<String>,
        prior: Option<(Flow, bool)>,
        reply: &mut String,
        detached: &mut Vec<String>,
    ) -> Result<Option<Change>> {
        let repo = &scope.repo;
        let last = scope.edited.take();
        let selected = |name: &str| -> Result<String> {
            if name != "@selected" {
                return Ok(name.to_owned());
            }
            focus.as_ref().or(last.as_ref()).cloned().ok_or_else(|| {
                Problem::invalid("Select a step using Discuss this step, or give its name.")
            })
        };
        let resolve = |flow: &Flow, name: &str| index(flow, &selected(name)?);
        let action = if let Self::Revise { fields } = self {
            let name = last.as_ref().filter(|_| prior.is_some()).ok_or_else(|| {
                Problem::invalid(
                    "Choose a step in the pending workflow by name, or ask for a new suggestion.",
                )
            })?;
            Self::Step {
                name: name.clone(),
                fields,
            }
        } else {
            self
        };
        if let Self::Inspect { view } = action {
            *reply = if matches!(view, View::Run) {
                super::project::describe_run(tx, repo, scope.selected_run)?
            } else {
                let target = if matches!(view, View::Workflow) {
                    scope
                        .draft
                        .as_ref()
                        .and_then(crate::changes::Plan::created)
                        .unwrap_or(repo)
                } else {
                    repo
                };
                describe(tx, target, view, prior.as_ref().map(|(f, _)| f))?
            };
            return Ok(None);
        }
        if repo == super::WORKSPACE
            && !matches!(
                action,
                Self::CreateProject { .. }
                    | Self::Agent { .. }
                    | Self::SavedStep { .. }
                    | Self::Subflow { .. }
            )
        {
            return Err(Problem::invalid(
                "Choose a project to change its workflow, settings or jobs.",
            ));
        }
        let base = || -> Result<(i64, Flow, bool)> {
            let (version, current) = workflow(tx, repo)?;
            let (flow, replacement) = match prior {
                Some(draft) => draft,
                None => (
                    current.ok_or_else(|| {
                        Problem::invalid("Describe a new workflow and its trigger first.")
                    })?,
                    false,
                ),
            };
            Ok((version, flow, replacement))
        };
        let change = match action {
            Self::Revise { .. } => unreachable!(),
            Self::CreateProject { owner, name } => {
                if repo != super::WORKSPACE {
                    return Err(Problem::invalid("Choose Workspace to add a project."));
                }
                Change::CreateProject {
                    name: format!("{owner}/{name}"),
                }
            }
            Self::Project { mut operation } => {
                if let super::project::Operation::StepTrial { step, .. } = &mut operation {
                    *step = selected(step)?;
                }
                Change::Project {
                    operation,
                    audit: Default::default(),
                }
            }
            Self::Inspect { .. } => unreachable!(),
            Self::Workflow { flow } => {
                let (version, _) = workflow(tx, repo)?;
                let flow = flow.expand(tx, true)?;
                if let [s] = flow.steps.as_slice() {
                    scope.edited = Some(s.id.clone());
                }
                Change::Workflow {
                    version,
                    flow,
                    replacement: true,
                }
            }
            Self::NewStep { step } => {
                let (version, mut flow, replacement) = base()?;
                let block = expand_step(tx, step)?;
                ensure_new_ids(&flow.steps, &block)?;
                scope.edited = Some(block[0].id.clone());
                flow.steps.extend(block);
                Change::Workflow {
                    version,
                    flow,
                    replacement,
                }
            }
            Self::AddStep {
                after,
                branch,
                step,
            } => {
                let (version, mut flow, replacement) = base()?;
                let i = resolve(&flow, &after)?;
                let mut fields = step;
                // Routes take names too. A target that does not exist yet may
                // be created later in the plan. The complete graph decides.
                let route = |target: &mut Value| {
                    if let Value::String(name) = target
                        && let Ok(i) = resolve(&flow, name)
                    {
                        name.clone_from(&flow.steps[i].id);
                    }
                };
                for edge in ["yes", "no"] {
                    if let Some(target) = fields.get_mut(edge) {
                        route(target);
                    }
                }
                if let Some(target) = fields.get_mut("retry").and_then(|r| r.get_mut("target")) {
                    route(target);
                }
                if let Some(Value::Array(inputs)) = fields.get_mut("inputs") {
                    for source in inputs {
                        *source = json!(
                            flow.steps[resolve(&flow, source.as_str().ok_or_else(invalid)?)?].id
                        );
                    }
                }
                let id = fields
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(invalid)?
                    .to_owned();
                let mut pos = i + 1;
                // The caller's exit is distinct from a linked entry step's own path.
                let displaced = if let Some(mut call) = flow.steps[i].subflow.clone() {
                    if flow.steps[i].id != call.instance {
                        return Err(linked_error(&call));
                    }
                    let target = match branch {
                        Branch::Yes => &mut call.yes,
                        Branch::No => &mut call.no,
                    };
                    let old = target.replace(id.clone());
                    pos = change_call(tx, &mut flow, call)?;
                    old
                } else {
                    branch.link(&mut flow.steps[i]).replace(id.clone())
                };
                if fields.get("yes").is_none_or(Value::is_null) {
                    fields.insert("yes".into(), json!(displaced));
                }
                let mut block = expand_step(tx, fields)?;
                ensure_new_ids(&flow.steps, &block)?;
                if block[0].subflow.is_none()
                    && let Some(c) = &mut block[0].condition
                {
                    for source in c.sources_mut() {
                        *source = flow.steps[resolve(&flow, source)?].id.clone();
                    }
                }
                scope.edited = Some(id);
                flow.steps.splice(pos..pos, block);
                Change::Workflow {
                    version,
                    flow,
                    replacement,
                }
            }
            Self::Detach { name } => {
                let (version, mut flow, replacement) = base()?;
                let i = resolve(&flow, &name)?;
                let id = flow.steps[i].id.clone();
                if !subflows::detach(&mut flow, &id) && !flow.steps[i].detach() {
                    return Err(Problem::invalid("This step is already local."));
                }
                scope.edited = Some(flow.steps[i].id.clone());
                Change::Workflow {
                    version,
                    flow,
                    replacement,
                }
            }
            Self::RemoveStep { name, keep } => {
                let (version, mut flow, replacement) = base()?;
                let i = resolve(&flow, &name)?;
                if flow.steps[i].id == flow.slack {
                    return Err(Problem::invalid(format!(
                        "Every Slack request starts with “{}”. Remove the steps after it instead.",
                        flow.steps[i].name
                    )));
                }
                let mut drop = flow.steps.remove(i);
                let next = if let Some(call) = &drop.subflow {
                    if drop.id != call.instance {
                        return Err(linked_error(call));
                    }
                    flow.steps.retain(|s| {
                        s.subflow
                            .as_ref()
                            .is_none_or(|l| l.instance != call.instance)
                    });
                    match keep {
                        Branch::Yes => call.yes.clone(),
                        Branch::No => call.no.clone(),
                    }
                } else {
                    keep.link(&mut drop).take()
                };
                if let Some(id) = &next {
                    scope.edited = Some(id.clone());
                }
                for s in &mut flow.steps {
                    for edge in [&mut s.yes, &mut s.no] {
                        if edge.as_ref() == Some(&drop.id) {
                            *edge = next.clone();
                        }
                    }
                    if let Some(link) = &mut s.subflow {
                        for edge in [&mut link.yes, &mut link.no] {
                            if edge.as_ref() == Some(&drop.id) {
                                *edge = next.clone();
                            }
                        }
                    }
                    for edge in s.branches.iter_mut().chain(&mut s.join) {
                        if *edge == drop.id {
                            *edge=next.clone().ok_or_else(|| Problem::invalid("Reconnect parallel branches and their join before removing this step."))?;
                        }
                    }
                }
                if flow.entry == drop.id {
                    flow.entry = next.clone().ok_or_else(invalid)?
                }
                for t in flow.triggers.iter_mut().filter(|t| t.entry() == drop.id) {
                    t.set_entry(next.clone().ok_or_else(invalid)?);
                }
                for m in flow.merged.iter_mut().filter(|m| m.entry == drop.id) {
                    m.entry = next.clone().ok_or_else(invalid)?
                }
                Change::Workflow {
                    version,
                    flow,
                    replacement,
                }
            }
            Self::SetTrigger { mut trigger } => {
                let (version, mut flow, replacement) = base()?;
                let entry = flow.steps[resolve(&flow, trigger.entry())?].id.clone();
                trigger.set_entry(entry.clone());
                scope.edited = Some(entry);
                if let Some(old) = flow.triggers.iter_mut().find(|t| t.id() == trigger.id()) {
                    detached.push(old.entry().to_owned());
                    *old = trigger;
                } else {
                    flow.triggers.push(trigger);
                }
                Change::Workflow {
                    version,
                    flow,
                    replacement,
                }
            }
            Self::RemoveTrigger { id } => {
                let (version, mut flow, replacement) = base()?;
                let i = flow
                    .triggers
                    .iter()
                    .position(|t| t.id() == id)
                    .ok_or_else(|| {
                        Problem::invalid(format!(
                            "There is no schedule or issue trigger named “{id}”."
                        ))
                    })?;
                detached.push(flow.triggers.remove(i).entry().to_owned());
                Change::Workflow {
                    version,
                    flow,
                    replacement,
                }
            }
            Self::Trigger {
                entry,
                branch,
                slack,
            } => {
                let (version, mut flow, replacement) = base()?;
                let id = if entry.is_empty() {
                    String::new()
                } else {
                    flow.steps[resolve(&flow, &entry)?].id.clone()
                };
                scope.edited = (!id.is_empty()).then(|| id.clone());
                if slack {
                    if branch.is_some() {
                        return Err(invalid());
                    }
                    if id.is_empty() {
                        detached.push(flow.slack.clone());
                    }
                    flow.slack = id;
                } else if let Some(branch) = branch {
                    if id.is_empty() {
                        let index=flow.merged.iter().position(|m|m.branch==branch)
                            .ok_or_else(||Problem::invalid(format!("Merge trigger “{branch}” was not found. Name the branch to remove.")))?;
                        flow.merged.remove(index);
                    } else if let Some(m) = flow.merged.iter_mut().find(|m| m.branch == branch) {
                        m.entry = id;
                    } else {
                        flow.merged.push(Merge { branch, entry: id });
                    }
                } else {
                    flow.entry = id;
                }
                Change::Workflow {
                    version,
                    flow,
                    replacement,
                }
            }
            Self::Step { name, mut fields } => {
                let (version, mut flow, replacement) = base()?;
                let i = resolve(&flow, &name)?;
                if fields.is_empty()
                    || ["id", "identity", "origin", "subflow"]
                        .iter()
                        .any(|key| fields.contains_key(*key))
                {
                    return Err(invalid());
                }
                for edge in ["yes", "no", "join"] {
                    if let Some(Value::String(target)) = fields.get_mut(edge) {
                        *target = flow.steps[resolve(&flow, target)?].id.clone();
                    }
                }
                if let Some(condition) = fields.get_mut("condition").filter(|c| !c.is_null()) {
                    let mut c = serde_json::from_value::<crate::workflow::condition::Condition>(
                        condition.take(),
                    )
                    .map_err(unreadable)?;
                    for source in c.sources_mut() {
                        *source = flow.steps[resolve(&flow, source)?].id.clone();
                    }
                    *condition = json!(c);
                }
                for field in ["inputs", "branches"] {
                    if let Some(Value::Array(inputs)) = fields.get_mut(field) {
                        for input in inputs {
                            let target = input.as_str().ok_or_else(invalid)?;
                            *input = json!(flow.steps[resolve(&flow, target)?].id);
                        }
                    }
                }
                if let Some(Value::String(target)) =
                    fields.get_mut("retry").and_then(|v| v.get_mut("target"))
                {
                    *target = flow.steps[resolve(&flow, target)?].id.clone();
                }
                if let Some(link) = flow.steps[i].subflow.clone() {
                    if link.instance != flow.steps[i].id
                        || fields
                            .keys()
                            .any(|k| !matches!(k.as_str(), "yes" | "no" | "inputs"))
                    {
                        return Err(linked_error(&link));
                    }
                    let data_id = link.instance.clone();
                    let mut data = json!(link);
                    data.as_object_mut().unwrap().extend(fields);
                    let link = serde_json::from_value(data).map_err(unreadable)?;
                    change_call(tx, &mut flow, link)?;
                    scope.edited = Some(data_id);
                    return Ok(Some(Change::Workflow {
                        version,
                        flow,
                        replacement,
                    }));
                }
                let step = &mut flow.steps[i];
                if step.has_origin()
                    && [
                        "type",
                        "actor",
                        "instructions",
                        "criteria",
                        "labels",
                        "outputs",
                        "exclusive",
                        "timeLimit",
                        "tokenLimit",
                        "startFrom",
                    ]
                    .iter()
                    .any(|key| fields.contains_key(*key))
                {
                    return Err(Problem::invalid(
                        "That field belongs to a shared step. Edit the shared definition or detach it first.",
                    ));
                }
                scope.edited = Some(step.id.clone());
                let mut data = json!(step);
                data.as_object_mut().unwrap().extend(fields);
                *step = serde_json::from_value(data).map_err(unreadable)?;
                resolve_actor(tx, step)?;
                Change::Workflow {
                    version,
                    flow,
                    replacement,
                }
            }
            Self::Agent {
                mode,
                name,
                rename,
                mut fields,
            } => {
                let old = tx
                    .query_row(
                        "SELECT id,version,body FROM agents WHERE name=?",
                        [&name],
                        |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, i64>(1)?,
                                r.get::<_, String>(2)?,
                            ))
                        },
                    )
                    .optional()?;
                if mode != Mode::Update && rename.is_some() {
                    return Err(invalid());
                }
                if let Some(fields) = &mut fields {
                    crate::templates::fill("agents", fields)?;
                }
                let has = |key| fields.as_ref().is_some_and(|f| f.contains_key(key));
                let (has_model, has_effort) = (has("model"), has("effort"));
                let mut body = merge(&mode, old.as_ref().map(|r| r.2.as_str()), fields)?;
                if let Some(data) = body.as_mut() {
                    let provider: agents::Provider = data
                        .get("provider")
                        .map(|p| serde_json::from_value(p.clone()))
                        .transpose()
                        .map_err(unreadable)?
                        .unwrap_or_default();
                    let previous = old
                        .as_ref()
                        .map(|r| serde_json::from_str::<agents::Agent>(&r.2))
                        .transpose()
                        .map_err(|_| invalid())?;
                    // Never carry a model or its effort across providers.
                    if previous.is_none_or(|a| a.provider != provider) {
                        if !has_model {
                            data["model"] = json!("default");
                        }
                        if !has_effort && let Some(data) = data.as_object_mut() {
                            data.remove("effort");
                        }
                    }
                }
                // The review shows the model that the agent will have.
                let body = body
                    .map(|data| serde_json::from_value::<agents::Agent>(data).map_err(unreadable))
                    .transpose()?
                    .map(|agent| agent.settled(tx))
                    .transpose()?;
                let edit = json!({"id":old.as_ref().map(|r|&r.0),"name":rename.unwrap_or(name),"version":old.as_ref().map_or(0,|r|r.1),"remove":mode==Mode::Remove,"agent":body});
                Change::Agent(serde_json::from_value::<agents::Edit>(edit).map_err(unreadable)?)
            }
            Self::Subflow { mode, name, flow } => {
                let current = tx
                    .query_row(
                        "SELECT version FROM subflows WHERE name=? AND body IS NOT NULL",
                        [&name],
                        |r| r.get::<_, i64>(0),
                    )
                    .optional()?;
                if (mode == Mode::Create) != current.is_none() {
                    return Err(Problem::conflict(if current.is_some() {
                        format!("Subflow “{name}” already exists. Ask to update its definition.")
                    } else {
                        format!("Subflow “{name}” does not exist.")
                    }));
                }
                if (mode == Mode::Remove) != flow.is_none() {
                    return Err(Problem::invalid(
                        "Include a definition when creating or updating a subflow. Omit it on removal.",
                    ));
                }
                let flow = flow.map(|f| f.expand(tx, false)).transpose()?;
                Change::Subflow(Box::new(subflows::Edit {
                    name,
                    version: current.unwrap_or(0),
                    flow,
                }))
            }
            Self::SavedStep {
                mode,
                name,
                mut fields,
            } => {
                if let Some(fields) = &mut fields {
                    crate::templates::fill("steps", fields)?;
                }
                let old = tx
                    .query_row(
                        "SELECT version,body FROM profiles WHERE name=? AND body IS NOT NULL",
                        [&name],
                        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
                    )
                    .optional()?;
                if fields.as_ref().is_some_and(|f| {
                    f.keys().any(|k| {
                        !matches!(
                            k.as_str(),
                            "type"
                                | "actor"
                                | "instructions"
                                | "criteria"
                                | "labels"
                                | "outputs"
                                | "exclusive"
                                | "timeLimit"
                                | "tokenLimit"
                                | "startFrom"
                                | "path"
                        )
                    })
                }) {
                    return Err(invalid());
                }
                let body = merge(&mode, old.as_ref().map(|r| r.1.as_str()), fields)?;
                let step = body
                    .map(|mut data| -> Result<Step> {
                        data["id"] = json!("profile");
                        data["name"] = json!(name);
                        let mut step = serde_json::from_value(data).map_err(unreadable)?;
                        resolve_actor(tx, &mut step)?;
                        Ok(step)
                    })
                    .transpose()?;
                Change::SavedStep(Box::new(crate::workflow::ProfileEdit {
                    name,
                    version: old.map_or(0, |r| r.0),
                    step,
                }))
            }
        };
        Ok(Some(change))
    }
}
