//! Reviewed edits share the exact same transaction as direct admin edits.
//! The server holds only the latest unconfirmed plan per device and scope.
mod plan;
use crate::{
    Access, App, agents,
    assistant::{self, Scope},
    integrations,
    workflow::{ProfileEdit, library, subflows},
};
use axum::{
    Extension, Json,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
};
pub(crate) use plan::{Checks, Item, Plan};
use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

pub(crate) struct Problem(StatusCode, String);
pub(crate) type Result<T> = std::result::Result<T, Problem>;
impl Problem {
    pub fn edit(self, index: usize, total: usize) -> Self {
        if total > 1 {
            Self(self.0, format!("Edit {index} of {total} · {}", self.1))
        } else {
            self
        }
    }
    /// A plan that asks for something this project can never do.
    pub fn into_invalid(self) -> Self {
        match self.0 {
            StatusCode::CONFLICT => Self(StatusCode::BAD_REQUEST, self.1),
            _ => self,
        }
    }
    pub fn invalid(reason: impl Into<String>) -> Self {
        Self(StatusCode::BAD_REQUEST, reason.into())
    }
    pub fn conflict(reason: impl Into<String>) -> Self {
        Self(StatusCode::CONFLICT, reason.into())
    }
    pub fn unprocessable(reason: impl Into<String>) -> Self {
        Self(StatusCode::UNPROCESSABLE_ENTITY, reason.into())
    }
    pub fn upstream(reason: impl Into<String>) -> Self {
        Self(StatusCode::BAD_GATEWAY, reason.into())
    }
    pub fn forbidden() -> Self {
        Self(
            StatusCode::FORBIDDEN,
            "Administrator access is required.".into(),
        )
    }
}
impl std::fmt::Display for Problem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.1)
    }
}
impl From<rusqlite::Error> for Problem {
    fn from(_: rusqlite::Error) -> Self {
        Self(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Unable to verify or save this change.".into(),
        )
    }
}
impl IntoResponse for Problem {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error":self.1}))).into_response()
    }
}

#[derive(Clone, Serialize, Default)]
pub struct Impact {
    pub projects: Vec<Project>,
    pub profiles: Vec<String>,
    pub active: i64,
    pub warnings: Vec<String>,
    /// Display only. The next occurrence can move while a plan is open.
    #[serde(rename = "triggerInfo", skip_serializing_if = "Vec::is_empty")]
    pub trigger_info: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lists: Option<[Vec<String>; 2]>,
    /// Settings that change, as the reviewer reads them.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub fields: Vec<Field>,
    // Pin dependencies that are not edited directly, such as a saved step's
    // selected agent. Never give these internal guards to the model.
    #[serde(skip)]
    pub dependencies: Vec<String>,
    /// What matters most about this change, shown without opening it.
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
    // The change starts or stops work, or removes something. It never applies
    // together with others.
    #[serde(skip)]
    alone: bool,
    // The runs in progress of each project, so that a project which several
    // changes touch counts once.
    #[serde(skip)]
    runs: Vec<(String, i64)>,
}
#[derive(Clone, Serialize, PartialEq)]
pub struct Field {
    pub label: String,
    /// Nothing for a setting that is new.
    pub before: Option<String>,
    pub after: Option<String>,
}
#[derive(Clone, Serialize, PartialEq)]
pub struct Project {
    pub repo: String,
    pub version: i64,
    pub steps: Vec<String>,
    pub trials: Vec<String>,
}
impl Impact {
    pub(crate) fn note(&mut self, reason: &'static str) {
        self.reason.get_or_insert(reason);
    }
    pub(crate) fn alone(&mut self, reason: &'static str) {
        self.reason = Some(reason);
        self.alone = true;
    }

    // Informational activity counts change continuously. Only the settings
    // and their actual dependants are part of the approval.
    fn matches(&self, other: &Self) -> bool {
        self.projects == other.projects
            && self.profiles == other.profiles
            && self.warnings == other.warnings
            && self.lists == other.lists
            && self.fields == other.fields
            && self.dependencies == other.dependencies
            && self.reason == other.reason
            && self.alone == other.alone
    }
    pub fn project(&mut self, tx: &Transaction<'_>, project: Project) -> Result<()> {
        let active = tx.query_row("SELECT count(*) FROM runs WHERE repo=? AND state IN ('Preparing','Reviewing','Waiting','Queued','Trial ready','Awaiting approval','Sending')",
            [&project.repo],|r|r.get::<_,i64>(0))?;
        self.active += active;
        self.runs.push((project.repo.clone(), active));
        self.projects.push(project);
        Ok(())
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Change {
    #[serde(skip_deserializing)]
    CreateProject {
        name: String,
    },
    #[serde(skip_deserializing)]
    Project {
        operation: assistant::project::Operation,
        #[serde(skip)]
        audit: (String, Option<i64>),
    },
    Agent(agents::Edit),
    SavedStep(Box<ProfileEdit>),
    #[serde(skip_deserializing)]
    Subflow(Box<subflows::Edit>),
    Workflow {
        version: i64,
        flow: crate::workflow::Flow,
        #[serde(skip)]
        replacement: bool,
    },
}

impl Change {
    fn check_fields(&mut self) -> Result<()> {
        match self {
            Self::CreateProject { .. } | Self::Project { .. } => Ok(()),
            Self::Agent(edit) => edit.check_fields(),
            Self::SavedStep(edit) => edit.normalize(),
            Self::Subflow(edit) => edit.normalize(),
            Self::Workflow { version, flow, .. } => {
                flow.validate()?;
                if !(0..i64::MAX).contains(version)
                    || flow.steps.iter().any(|s| s.identity.is_some())
                {
                    return Err(Problem::invalid(
                        "Check the proposed workflow, its step types, required fields and connections.",
                    ));
                }
                Ok(())
            }
        }
    }

    fn stage(
        &mut self,
        tx: &Transaction<'_>,
        scope: Option<&Scope>,
        impact: &mut Impact,
    ) -> Result<()> {
        let agent = match self {
            Self::CreateProject { name } => {
                if scope.is_none_or(|s| s.repo != assistant::WORKSPACE) {
                    return Err(Problem::forbidden());
                }
                let project = crate::projects::Project {
                    repo: name.clone(),
                    revision: 0,
                    excluded: Vec::new(),
                };
                if !project.valid() {
                    return Err(Problem::invalid("Use a GitHub owner and repository name."));
                }
                if !crate::store::Store::save_project_in(tx, &project)? {
                    return Err(Problem::conflict(
                        "That project already exists. Select it from the project list.",
                    ));
                }
                impact.warnings.push(format!(
                    "Automation of the new project {name} starts with its first workflow."
                ));
                return Ok(());
            }
            Self::Project { operation, audit } => {
                let scope = scope.ok_or_else(Problem::forbidden)?;
                *audit = operation.stage(tx, &scope.repo, impact)?;
                return Ok(());
            }
            Self::Agent(edit) => {
                edit.write(tx, impact)?;
                edit.id.as_deref()
            }
            Self::Subflow(edit) => {
                if scope.is_none() {
                    return Err(Problem::forbidden());
                }
                let before = subflows::definition(tx, &edit.name).ok();
                edit.write(tx, impact)?;
                use crate::workflow::StepKind;
                if let Some(flow) = &edit.flow {
                    integrations::check(flow, before.as_ref().map(|(_, flow)| flow))?;
                    if flow.steps.iter().any(|s| {
                        s.publish
                            || matches!(
                                s.kind,
                                StepKind::Command | StepKind::Notify | StepKind::Write
                            )
                    }) {
                        impact.note(
                            "Defines a shared subflow with code execution or external effects.",
                        );
                    }
                } else {
                    impact.alone("Removes a shared subflow.");
                }
                None
            }
            Self::SavedStep(edit) => {
                edit.write(tx, impact)?;
                if let Some(step) = &edit.step {
                    use crate::workflow::StepKind;
                    match step.kind {
                        StepKind::Command => {
                            impact.note("Defines a shared step that runs repository code.")
                        }
                        StepKind::Write => {
                            impact.note("Defines a shared step that writes code and publishes it.")
                        }
                        _ => (),
                    }
                } else {
                    impact.alone("Removes a shared step.");
                }
                None
            }
            Self::Workflow {
                version,
                flow,
                replacement,
            } => {
                let scope = scope.ok_or_else(Problem::forbidden)?;
                return assistant::workflow_change(
                    tx,
                    &scope.repo,
                    *version,
                    flow,
                    *replacement,
                    impact,
                );
            }
        };
        library::propagate(tx, impact, agent)?;
        if let Some(scope) = scope {
            if impact.projects.iter().any(|p| p.repo != scope.repo) {
                impact.note("Changes linked workflows in other projects.");
            }
            let count = impact.projects.len();
            let noun = if count == 1 { "workflow" } else { "workflows" };
            impact.warnings.insert(0, format!("This shared definition is available to every project. {count} linked {noun} will change."));
        }
        Ok(())
    }
}

pub(crate) fn verify_admin(tx: &rusqlite::Connection, device: &str) -> Result<()> {
    if !tx.query_row("SELECT EXISTS(SELECT 1 FROM devices WHERE device=? AND role='admin' AND pending=0 AND revoked IS NULL AND expires>unixepoch())",[device],|r|r.get::<_,bool>(0))? {
        return Err(Problem::forbidden());
    }
    Ok(())
}

pub struct Pending {
    id: String,
    expires: Instant,
    scope: Option<Scope>,
    plan: Plan,
}
impl Pending {
    pub(crate) fn belongs(&self, id: &str, scope: &Scope, now: Instant) -> bool {
        self.id == id && self.current(scope, now)
    }
    /// Whether this is still the suggestion that a conversation talks about,
    /// whatever became of the settings.
    pub(crate) fn pending(&self, id: &str, scope: &Scope, now: Instant) -> bool {
        self.id == id
            && self.expires > now
            && (self.scope.as_ref()).is_some_and(|old| scope.same_conversation(old))
    }
    /// Whether the next approval saves a workflow.
    pub(crate) fn saves_workflow(&self) -> bool {
        (self.plan.groups.front()).is_some_and(|group| {
            (group.items.iter()).any(|item| matches!(item.change, Change::Workflow { .. }))
        })
    }
    pub(crate) fn current(&self, scope: &Scope, now: Instant) -> bool {
        self.expires > now
            && self
                .scope
                .as_ref()
                .is_some_and(|old| scope.same_settings(old))
    }
    pub(crate) fn count(&self) -> usize {
        self.plan.groups.len()
    }
    pub(crate) fn sequenced(&self) -> bool {
        self.plan.approved > 0 || self.plan.items().nth(1).is_some()
    }
    pub(crate) fn renew(&mut self, now: Instant) {
        self.expires = now + assistant::SESSION_DURATION;
    }
    pub(crate) fn response(&self) -> Value {
        let first = &self.plan.groups[0];
        let mut result = json!({
            "id":self.id,
            "repo":self.scope.as_ref().map(|s| &s.repo),
            "change":first.items[0].change,
            "impact":first.impact(),
            "total":0,
            "later":[]
        });
        if let Some(scope) = &self.scope {
            result["target"] = json!(self.plan.created().unwrap_or(&scope.repo));
            result["total"] = json!(self.plan.approved + self.count());
            result["later"] = json!(
                self.plan
                    .groups
                    .iter()
                    .skip(1)
                    .map(plan::Group::title)
                    .collect::<Vec<_>>()
            );
            result["groups"] = json!(self.plan.groups);
        }
        result
    }
    pub(crate) fn workflow_version(&self) -> Option<i64> {
        match self.plan.workflow()? {
            Change::Workflow { version, .. } => Some(*version),
            _ => None,
        }
    }
    /// Whether somebody can still decide about it.
    pub(crate) fn waits(&self) -> bool {
        self.expires > Instant::now()
    }
    /// The whole plan for the agent, and whether diagnostics led to it.
    pub(crate) fn shown(&self) -> (Value, bool) {
        let items = self.plan.items();
        let all: Vec<_> = items
            .map(|item| json!({"change":item.change,"fields":item.impact.fields}))
            .collect();
        let diagnostics = self.scope.as_ref().is_some_and(|s| s.read_diagnostics);
        (json!(all), diagnostics)
    }
    pub(crate) fn workflow_draft(
        &self,
        scope: &mut Scope,
    ) -> Option<(crate::workflow::Flow, bool)> {
        let Change::Workflow {
            flow, replacement, ..
        } = self.plan.workflow()?
        else {
            return None;
        };
        let old = self.scope.as_ref()?;
        scope.edited.clone_from(&old.edited);
        scope.read_diagnostics = old.read_diagnostics;
        scope.draft = Some(self.plan.clone());
        let mut flow = flow.clone();
        for step in &mut flow.steps {
            step.identity = None;
        }
        Some((flow, *replacement))
    }
}
pub type Previews = Arc<Mutex<HashMap<(String, Option<String>), Pending>>>;

// Every item, including its audit record, must still have exactly the reviewed
// effect. A late failure undoes all writes, generated events and propagation.
fn commit(
    app: &App,
    actor: &Access,
    mut scope: Option<&mut Scope>,
    items: &mut [Item],
    reviewed: Option<plan::Verification>,
) -> Result<()> {
    let mut conn = app.db.0.lock().unwrap();
    let tx = conn.transaction()?;
    verify_admin(&tx, &actor.device)?;
    if let Some(scope) = scope.as_ref() {
        scope.check(&tx)?;
    }
    let count = items.len();
    for (index, item) in items.iter_mut().enumerate() {
        let mut impact = item
            .stage(&tx, scope.as_deref())
            .map_err(|e| e.edit(index + 1, count))?;
        if let Some(verification) = &reviewed {
            if matches!(item.change, Change::CreateProject { .. }) {
                verification.report(&mut impact);
            }
            if !item.impact.matches(&impact) {
                return Err(Problem::conflict(
                    "The affected projects or settings changed. Preview the change again.",
                )
                .edit(index + 1, count));
            }
        } else if !impact.projects.is_empty()
            || !impact.profiles.is_empty()
            || !impact.warnings.is_empty()
        {
            return Err(Problem::conflict(
                "Review the shared change before applying it.",
            ));
        }
        if let Some(scope) = scope.as_deref_mut() {
            assistant::record(&tx, &actor.device, &scope.repo, &item.change)?;
            if let Change::CreateProject { name, .. } = &item.change {
                scope.repo.clone_from(name);
            }
        }
    }
    if let Some(verification) = &reviewed {
        crate::slack::directory::remember(&tx, &verification.names)?;
    }
    if let Some(scope) = scope {
        // Pin the next approval to the state created by this transaction.
        scope.refresh(&tx)?;
    }
    tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
    tx.commit()?;
    Ok(())
}

pub async fn direct(app: App, actor: Access, mut change: Change) -> Result<StatusCode> {
    change.check_fields()?;
    commit(
        &app,
        &actor,
        None,
        &mut [Item::new(String::new(), change)],
        None,
    )?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn plan(app: &App, actor: &Access, mut change: Change) -> Result<Json<Value>> {
    change.check_fields()?;
    let mut item = Item::new(String::new(), change);
    {
        let mut db = app.db.0.lock().unwrap();
        let tx = db.transaction()?;
        verify_admin(&tx, &actor.device)?;
        item.impact = item.stage(&tx, None)?;
        tx.rollback()?;
    }
    let mut plan = Plan::default();
    plan.push(item);
    prepare(app, actor, None, plan, None)
}

pub(crate) fn prepare(
    app: &App,
    actor: &Access,
    scope: Option<Scope>,
    plan: Plan,
    prior: Option<&str>,
) -> Result<Json<Value>> {
    let db = app.db.0.lock().unwrap();
    verify_admin(&db, &actor.device)?;
    if let Some(scope) = &scope {
        scope.check(&db)?;
    }
    let key = (actor.device.clone(), scope.as_ref().map(|s| s.repo.clone()));
    let mut pending = app.previews.lock().unwrap();
    let now = Instant::now();
    pending.retain(|_, p| p.expires > now);
    if prior.is_some_and(|id| pending.get(&key).is_none_or(|p| p.id != id)) {
        return Err(Problem::conflict(
            "That suggestion was discarded or replaced.",
        ));
    }
    let item = Pending {
        id: uuid::Uuid::new_v4().to_string(),
        expires: now
            + if scope.is_some() {
                assistant::SESSION_DURATION
            } else {
                Duration::from_secs(600)
            },
        scope,
        plan,
    };
    let response = Json(item.response());
    pending.insert(key, item);
    Ok(response)
}

pub async fn preview(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Json(edit): Json<Change>,
) -> Result<Json<Value>> {
    plan(&app, &actor, edit).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Apply {
    id: String,
    repo: Option<String>,
    #[serde(default)]
    acknowledge: bool,
}
pub async fn discard(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Json(request): Json<Apply>,
) -> StatusCode {
    // Ignoring an old discard is safe. It must not erase a newer suggestion.
    let key = (actor.device, request.repo);
    let mut pending = app.previews.lock().unwrap();
    if pending.get(&key).is_some_and(|p| p.id == request.id) {
        pending.remove(&key);
    }
    StatusCode::NO_CONTENT
}

pub async fn apply(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Json(request): Json<Apply>,
) -> Result<Response> {
    let key = (actor.device.clone(), request.repo);
    let expired = || {
        Problem::conflict("This preview expired or was already applied. Preview the change again.")
    };
    let current = |p: &&Pending| p.id == request.id && p.expires > Instant::now();
    let checks = {
        let db = app.db.0.lock().unwrap();
        verify_admin(&db, &actor.device)?;
        let mut previews = app.previews.lock().unwrap();
        let p = previews.get(&key).filter(current).ok_or_else(expired)?;
        if let Some(scope) = &p.scope
            && let Err(problem) = scope.check(&db)
        {
            previews.remove(&key);
            return Err(problem);
        }
        let group = &p.plan.groups[0];
        if !request.acknowledge && group.needs_acknowledgement() {
            return Err(Problem::invalid(
                "Acknowledge the highlighted changes first.",
            ));
        }
        Checks::from_items(group.items.iter())
    };
    let verified = checks.verify(true).await;
    // A discard, a newer turn or a concurrent approval during provider checks
    // invalidates this exact request. Never consume a different preview.
    let (mut pending, verified) = {
        let mut previews = app.previews.lock().unwrap();
        previews.get(&key).filter(current).ok_or_else(expired)?;
        // A failed provider check leaves the reviewed plan and its original
        // deadline intact for another explicit approval.
        let verified = verified?;
        (previews.remove(&key).unwrap(), verified)
    };
    let created = pending.plan.created().map(str::to_owned);
    let mut group = pending.plan.groups.pop_front().unwrap();
    commit(
        &app,
        &actor,
        pending.scope.as_mut(),
        &mut group.items,
        Some(verified),
    )?;
    let started = pending.scope.as_ref().map_or(Ok(()), |scope| {
        group.items.iter().try_for_each(|item| match &item.change {
            Change::Project { operation, .. } => operation.follow(
                &app.db,
                &scope.repo,
                &actor.device,
                &item.impact.dependencies,
            ),
            _ => Ok(()),
        })
    });
    // Nothing began, so the same plan can be approved again.
    if let Err(problem) = started {
        pending.plan.groups.push_front(group);
        let mut previews = app.previews.lock().unwrap();
        previews.entry(key).or_insert(pending);
        return Err(problem);
    }
    if let Some(scope) = &pending.scope {
        assistant::go_on(
            &app,
            &actor,
            scope,
            group.items.iter().map(|item| &item.change),
        );
    }
    pending.plan.approved += 1;
    let mut result = json!({});
    if let Some(name) = &created {
        result["createdProject"] = json!(name);
    }
    if let Some(scope) = pending.scope.filter(|_| !pending.plan.groups.is_empty()) {
        let later = pending
            .plan
            .groups
            .iter()
            .map(plan::Group::title)
            .collect::<Vec<_>>()
            .join(", ");
        match assistant::following(&app, &actor, scope, pending.plan, created.is_some()) {
            Ok(next) => result["next"] = next,
            Err(reason) => {
                result["notice"] =
                    json!(format!("Change saved. Not applied · {later}. {}", reason.1))
            }
        }
    } else if created.is_none() {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    Ok(Json(result).into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Previous {
    kind: String,
    key: String,
    version: i64,
}
pub async fn previous(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Json(input): Json<Previous>,
) -> Result<Json<Value>> {
    let Some((name, body)) = app
        .db
        .0
        .lock()
        .unwrap()
        .query_row(
            "SELECT name,body FROM library_previous WHERE kind=? AND key=? AND version=?",
            params![input.kind, input.key, input.version],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?
    else {
        return Err(Problem::conflict(
            "The previous version is no longer available.",
        ));
    };
    let body: Value = serde_json::from_str(&body)
        .map_err(|_| Problem::conflict("Cannot read the previous version."))?;
    let data = match input.kind.as_str() {
        "agent" => {
            json!({"kind":"agent","id":input.key,"name":name,"agent":body,"version":input.version})
        }
        "savedStep" => json!({"kind":"savedStep","name":name,"step":body,"version":input.version}),
        _ => return Err(Problem::invalid("Unknown library type.")),
    };
    plan(
        &app,
        &actor,
        serde_json::from_value(data)
            .map_err(|_| Problem::conflict("The previous version is incompatible."))?,
    )
    .await
}
/// Names a content independent of its line endings.
pub(crate) fn fingerprint(text: &str) -> String {
    use ring::digest::{SHA256, digest};
    digest(&SHA256, text.replace("\r\n", "\n").as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
