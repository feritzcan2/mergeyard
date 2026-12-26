//! Reviewed edits share the exact same transaction as direct admin edits.
//! The server holds only the latest unconfirmed edit per device and scope.
use crate::{
    Access, App, agents,
    assistant::{self, Scope},
    workflow::{ProfileEdit, library},
};
use axum::{
    Extension, Json,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
};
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
    pub fn invalid(reason: impl Into<String>) -> Self {
        Self(StatusCode::BAD_REQUEST, reason.into())
    }
    pub fn conflict(reason: impl Into<String>) -> Self {
        Self(StatusCode::CONFLICT, reason.into())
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

#[derive(Serialize, Default)]
pub struct Impact {
    pub projects: Vec<Project>,
    pub profiles: Vec<String>,
    pub active: i64,
    pub warnings: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lists: Option<[Vec<String>; 2]>,
    // Pin dependencies that are not edited directly, such as a saved step's
    // selected agent. Never give these internal guards to the model.
    #[serde(skip)]
    pub dependencies: Vec<String>,
}
#[derive(Serialize, PartialEq)]
pub struct Project {
    pub repo: String,
    pub version: i64,
    pub steps: Vec<String>,
    pub trials: Vec<String>,
}
impl Impact {
    // Informational activity counts change continuously. Only the settings
    // and their actual dependants are part of the approval.
    fn matches(&self, other: &Self) -> bool {
        self.projects == other.projects
            && self.profiles == other.profiles
            && self.warnings == other.warnings
            && self.lists == other.lists
            && self.dependencies == other.dependencies
    }
    pub fn project(&mut self, tx: &Transaction<'_>, project: Project) -> Result<()> {
        self.active+=tx.query_row("SELECT count(*) FROM runs WHERE repo=? AND state IN ('Preparing','Reviewing','Waiting','Queued','Trial ready','Awaiting approval','Sending')",
            [&project.repo],|r|r.get::<_,i64>(0))?;
        self.projects.push(project);
        Ok(())
    }
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Change {
    #[serde(skip_deserializing)]
    CreateProject {
        name: String,
        #[serde(skip)]
        visible: bool,
    },
    #[serde(skip_deserializing)]
    Project {
        operation: assistant::project::Operation,
        #[serde(skip)]
        audit: (String, Option<i64>),
    },
    Agent(agents::Edit),
    SavedStep(Box<ProfileEdit>),
    Workflow {
        version: i64,
        flow: crate::workflow::Flow,
        #[serde(skip)]
        replacement: bool,
    },
}

impl Change {
    pub(crate) async fn validate(&mut self, app: &App) -> Result<()> {
        self.check_fields()?;
        match self {
            Self::CreateProject { name, visible } => {
                *visible = assistant::workspace::visible(name).await;
                Ok(())
            }
            Self::Agent(edit) => {
                let model = edit.changed_model(&app.db.0.lock().unwrap())?;
                if let Some(model) = model {
                    agents::check_model(&model).await?;
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    fn check_fields(&mut self) -> Result<()> {
        match self {
            Self::CreateProject { .. } | Self::Project { .. } => Ok(()),
            Self::Agent(edit) => edit.check_fields(),
            Self::SavedStep(edit) => edit.normalize(),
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

    /// Only in the Assistant's rollback transaction. Defer network checks
    /// until the transaction has ended and the database lock is released.
    pub(crate) fn rehearse(
        &mut self,
        tx: &Transaction<'_>,
        scope: &Scope,
    ) -> Result<Option<String>> {
        self.check_fields()?;
        let model = match self {
            Self::Agent(edit) => edit.changed_model(tx)?,
            _ => None,
        };
        self.stage(tx, Some(scope), &mut Impact::default())?;
        Ok(model)
    }

    fn stage(
        &mut self,
        tx: &Transaction<'_>,
        scope: Option<&Scope>,
        impact: &mut Impact,
    ) -> Result<()> {
        let agent = match self {
            Self::CreateProject { name, visible } => {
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
                if !*visible {
                    impact.warnings.push("GitHub access could not be verified. Check the name and read connection before enabling monitoring.".into());
                }
                impact.warnings.push(format!(
                    "Create {name} with monitoring, publication and draft access off."
                ));
                return Ok(());
            }
            Self::Project { operation, audit } => {
                let scope = scope.ok_or_else(Problem::forbidden)?;
                *audit = operation.stage(tx, &scope.repo, impact, scope.personal.as_ref())?;
                return Ok(());
            }
            Self::Agent(edit) => {
                edit.write(tx, impact)?;
                edit.id.as_deref()
            }
            Self::SavedStep(edit) => {
                edit.write(tx, impact)?;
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
        if scope.is_some() {
            impact.warnings.insert(0,format!("This shared definition is available to every project. {} linked workflows will change.",impact.projects.len()));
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
    change: Change,
    scope: Option<Scope>,
    impact: Impact,
}
impl Pending {
    pub(crate) fn belongs(&self, id: &str, scope: &Scope, now: Instant) -> bool {
        self.id == id && self.current(scope, now)
    }
    pub(crate) fn current(&self, scope: &Scope, now: Instant) -> bool {
        self.expires > now
            && self
                .scope
                .as_ref()
                .is_some_and(|old| scope.same_settings(old))
    }
    pub(crate) fn count(&self) -> usize {
        1 + self.scope.as_ref().map_or(0, |s| s.remaining.len())
    }
    pub(crate) fn sequenced(&self) -> bool {
        self.scope.as_ref().is_some_and(|s| s.remaining.started)
    }
    pub(crate) fn renew(&mut self, now: Instant) {
        self.expires = now + assistant::SESSION_DURATION;
    }
    pub(crate) fn response(&self) -> Value {
        json!({"id":self.id,"repo": self.scope.as_ref().map(|s| &s.repo),"change":self.change,"impact":self.impact, "total":self.scope.as_ref().map_or(0,|s|s.remaining.total),"later":self.scope.as_ref().map(|s|s.remaining.titles()).unwrap_or_default()})
    }
    pub(crate) fn workflow_draft(
        &self,
        scope: &mut Scope,
    ) -> Option<(crate::workflow::Flow, bool)> {
        let Change::Workflow {
            flow, replacement, ..
        } = &self.change
        else {
            return None;
        };
        let mut flow = flow.clone();
        let old = self.scope.as_ref()?;
        scope.edited = old.edited.clone();
        scope.remaining.clone_from(&old.remaining);
        scope.reworded = old.reworded;
        for step in &mut flow.steps {
            step.identity = None;
        }
        Some((flow, *replacement))
    }
}
pub type Previews = Arc<Mutex<HashMap<(String, Option<String>), Pending>>>;

fn transact(
    app: &App,
    actor: &Access,
    change: &mut Change,
    scope: Option<&Scope>,
    commit: bool,
    expected: Option<&Impact>,
) -> Result<Impact> {
    let mut conn = app.db.0.lock().unwrap();
    let tx = conn.transaction()?;
    verify_admin(&tx, &actor.device)?;
    let mut impact = Impact::default();
    if let Some(scope) = scope {
        scope.check(&tx)?;
    }
    change.stage(&tx, scope, &mut impact)?;
    if scope.is_some_and(|s| s.reworded) {
        impact.warnings.push("The assistant drafted or reworded text. Read the full instructions, question or script before applying.".into());
    }
    if commit
        && expected.is_none()
        && (!impact.projects.is_empty()
            || !impact.profiles.is_empty()
            || !impact.warnings.is_empty())
    {
        return Err(Problem::conflict(
            "Review the shared change before applying it.",
        ));
    }
    if expected.is_some_and(|shown| !shown.matches(&impact)) {
        return Err(Problem::conflict(
            "The affected projects or settings changed. Preview the change again.",
        ));
    }
    if commit {
        if let Some(scope) = scope {
            assistant::record(&tx, &actor.device, &scope.repo, change)?;
        }
        tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
        tx.commit()?;
    }
    Ok(impact)
}

pub async fn direct(app: App, actor: Access, mut change: Change) -> Result<StatusCode> {
    change.validate(&app).await?;
    transact(&app, &actor, &mut change, None, true, None)?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn plan(app: &App, actor: &Access, mut change: Change) -> Result<Json<Value>> {
    change.validate(app).await?;
    prepare(app, actor, None, change)
}

pub(crate) fn prepare(
    app: &App,
    actor: &Access,
    scope: Option<Scope>,
    mut change: Change,
) -> Result<Json<Value>> {
    let impact = transact(app, actor, &mut change, scope.as_ref(), false, None)?;
    let repo = scope.as_ref().map(|s| s.repo.clone());
    let id = uuid::Uuid::new_v4().to_string();
    let mut pending = app.previews.lock().unwrap();
    let now = Instant::now();
    pending.retain(|_, p| p.expires > now);
    let item = Pending {
        id,
        expires: now
            + if scope.is_some() {
                assistant::SESSION_DURATION
            } else {
                Duration::from_secs(600)
            },
        change,
        scope,
        impact,
    };
    let response = Json(item.response());
    pending.insert((actor.device.clone(), repo), item);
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
    let mut pending = {
        let mut previews = app.previews.lock().unwrap();
        let Some(p) = previews
            .get(&key)
            .filter(|p| p.id == request.id && p.expires > Instant::now())
        else {
            return Err(Problem::conflict(
                "This preview expired or was already applied. Preview the change again.",
            ));
        };
        if !request.acknowledge && !p.impact.warnings.is_empty() {
            return Err(Problem::invalid(
                "Acknowledge the highlighted changes first.",
            ));
        }
        previews.remove(&key).unwrap()
    };
    transact(
        &app,
        &actor,
        &mut pending.change,
        pending.scope.as_ref(),
        true,
        Some(&pending.impact),
    )?;
    let created = match &pending.change {
        Change::CreateProject { name, .. } => Some(name.as_str()),
        _ => None,
    };
    if let Some(scope) = pending.scope.filter(|s| !s.remaining.is_empty()) {
        // This response reports only the already approved change as applied.
        let later = scope.remaining.titles().join(", ");
        let mut result = match assistant::following(&app, &actor, scope, created).await {
            Ok(next) => json!({"next":next}),
            Err(reason) => {
                json!({"notice": format!("Change saved. Not applied · {later}. {}",reason.1)})
            }
        };
        if let Some(name) = created {
            result["createdProject"] = json!(name);
        }
        return Ok(Json(result).into_response());
    }
    if let Some(name) = created {
        return Ok(Json(json!({"createdProject":name})).into_response());
    }
    Ok(StatusCode::NO_CONTENT.into_response())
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
