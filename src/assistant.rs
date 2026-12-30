//! A model may request scoped reads or propose edits. Only the server selects
//! application data and only a separate human approval may commit a proposal.
pub(crate) mod advice;
mod chat;
mod context;
mod intent;
mod next;
mod sequence;
pub(crate) mod workspace;
pub(crate) use context::mask;
pub(crate) use next::go_on;
pub use next::respond;
pub(crate) use sequence::following;
pub(crate) use workspace::WORKSPACE;
pub(crate) mod project;
use crate::{
    Access, App,
    changes::{self, Change, Impact, Problem, Project, Result},
    computers::images::{self, Image},
    connections, integrations, projects,
    workflow::{self, Flow, StepKind},
};
use axum::{
    Extension, Json,
    extract::{Path, State},
};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

pub(crate) const SESSION_DURATION: Duration = Duration::from_secs(3600);
const INSTRUCTIONS: &str = include_str!("assistant/instructions.txt");
/// Added to them in the first conversation of a project.
const INTRODUCTION: &str = include_str!("assistant/introduction.txt");
/// Stands in for the message of a person when the agent begins.
const OPENING: &str = include_str!("assistant/opening.txt");

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Message {
    #[serde(default)]
    message: String,
    #[serde(default)]
    images: Vec<Image>,
    /// The agent begins the first conversation of a project, without a message.
    #[serde(default)]
    start: bool,
    zone: Option<String>,
    thread: Option<String>,
    focus: Option<Focus>,
    run: Option<i64>,
    /// The code of an open problem. Its run can be selected along with it.
    problem: Option<String>,
    /// The name of a shared agent.
    agent: Option<String>,
    prior: Option<String>,
    turn: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Focus {
    step: String,
    version: i64,
}
fn asks_to_apply(message: &str, pending: bool) -> bool {
    let words = message
        .trim()
        .trim_end_matches(['.', '!', '?'])
        .replace(',', "")
        .to_lowercase();
    if matches!(words.as_str(), "evet" | "yes" | "tamam") {
        return pending;
    }
    matches!(
        words.as_str(),
        "uygula"
            | "evet uygula"
            | "onayla"
            | "onaylıyorum"
            | "evet onaylıyorum"
            | "apply"
            | "yes apply"
            | "confirm"
            | "apply it"
            | "yes apply it"
    )
}
struct Answer {
    reply: String,
    actions: Vec<intent::Intent>,
}

// The active part of a conversation. `chat` keeps its exchanges for later.
pub struct Conversation {
    thread: String,
    expires: Instant,
    latest: String,
    client_turn: Option<String>,
    /// The message that the agent answers now.
    working: Option<String>,
    working_images: Vec<Image>,
    /// The last message, if it got no answer, and why.
    failed: Option<Value>,
    /// The agent goes on by itself once what this names has ended.
    awaits: Option<String>,
    history: context::History,
    /// Short answers that the agent offers to its last question.
    offers: Vec<String>,
}
impl Conversation {
    fn new(thread: String, expires: Instant) -> Self {
        Self {
            thread,
            expires,
            latest: String::new(),
            client_turn: None,
            working: None,
            working_images: Vec::new(),
            failed: None,
            awaits: None,
            history: Default::default(),
            offers: vec![],
        }
    }
}
type Threads = HashMap<(String, String), Conversation>;
#[derive(Clone)]
pub struct Conversations(Arc<Mutex<Threads>>);
impl Conversations {
    fn lock(&self) -> std::sync::LockResult<std::sync::MutexGuard<'_, Threads>> {
        self.0.lock()
    }
}
impl Conversations {
    pub fn new(db: crate::store::Store) -> Self {
        // Expiry is enforced on access. Also drop idle and expired histories
        // if nobody sends another message.
        let conversations = Self(Arc::default());
        // No turn survives a restart.
        let _ =
            db.0.lock()
                .unwrap()
                .execute("DELETE FROM assistant_steps", []);
        let weak = Arc::downgrade(&conversations.0);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(60)).await;
                let Some(active) = weak.upgrade() else {
                    break;
                };
                let now = Instant::now();
                active.lock().unwrap().retain(|_, t| t.expires > now);
                let _ = chat::expire(&db.0.lock().unwrap());
            }
        });
        conversations
    }
    /// Deletes a project and ends the conversations about it. No turn can save
    /// an answer in between.
    pub fn end(&self, repo: &str, delete: impl FnOnce() -> Result<()>) -> Result<()> {
        let mut threads = self.0.lock().unwrap();
        delete()?;
        threads.retain(|(_, of), _| of != repo);
        Ok(())
    }
}
// Bring back a saved conversation that is not active.
fn revive(threads: &mut Threads, db: &Connection, key: &(String, String)) -> Result<()> {
    if threads.get(key).is_none_or(|t| t.expires <= Instant::now()) {
        threads.remove(key);
        if let Some(saved) = chat::load(db, &key.0, &key.1)? {
            threads.insert(key.clone(), saved);
        }
    }
    Ok(())
}

#[derive(Clone)]
pub(crate) struct Scope {
    pub repo: String,
    guard: String,
    pub(crate) read_diagnostics: bool,
    pub edited: Option<String>,
    selected_run: Option<project::SelectedRun>,
    pub(crate) draft: Option<changes::Plan>,
    thread: String,
}
impl Scope {
    fn capture(db: &Connection, repo: &str) -> Result<Self> {
        // Pin settings, never activity or queue length. This data stays here.
        // Connections are checked with their service when a change is approved.
        let versions = if repo == WORKSPACE {
            workspace::versions(db)?
        } else {
            db.query_row("SELECT json_array(
            coalesce((SELECT max(version) FROM workflows WHERE repo=p.repo),0),
            coalesce((SELECT version FROM policies WHERE repo=p.repo),0),
            coalesce((SELECT enabled FROM policies WHERE repo=p.repo),0),
            coalesce((SELECT max(revision) FROM scopes WHERE repo=p.repo),1),
            coalesce((SELECT computer FROM project_computers WHERE repo=p.repo),''),
            (SELECT json_group_array(json_array(id,version)) FROM (SELECT id,version FROM agents ORDER BY id)),
            (SELECT json_group_array(json_array(name,version)) FROM (SELECT name,version FROM profiles ORDER BY name)),
            (SELECT json_group_array(json_array(name,version)) FROM (SELECT name,version FROM subflows ORDER BY name)))
            FROM projects p WHERE p.repo=?",[repo],|r|r.get::<_,String>(0)).optional()?
            .ok_or_else(||Problem::invalid("Select an existing project."))?
        };
        Ok(Self {
            repo: repo.into(),
            guard: changes::fingerprint(&versions),
            read_diagnostics: false,
            edited: None,
            selected_run: None,
            draft: None,
            thread: String::new(),
        })
    }
    pub fn same_settings(&self, previous: &Scope) -> bool {
        self.guard == previous.guard && self.same_conversation(previous)
    }
    pub fn same_conversation(&self, previous: &Scope) -> bool {
        self.repo == previous.repo && (self.thread.is_empty() || self.thread == previous.thread)
    }
    pub(crate) fn refresh(&mut self, db: &Connection) -> Result<()> {
        self.guard = Self::capture(db, &self.repo)?.guard;
        Ok(())
    }
    pub fn check(&self, db: &Connection) -> Result<()> {
        if Self::capture(db, &self.repo)?.guard != self.guard {
            return Err(Problem::conflict(
                "Settings changed while you were reviewing. Ask for a new suggestion.",
            ));
        }
        Ok(())
    }
}

/// Replace a longer registered value before a credential that prefixes it.
fn sort(secrets: &mut Vec<String>) {
    secrets.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    secrets.dedup();
}
fn protected(value: &Value, secrets: &[String]) -> bool {
    match value {
        Value::String(s) => {
            s.contains("[redacted]")
                || s.chars()
                    .any(|c| matches!(c,'\0'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
                || context::mask(s, secrets) != *s
        }
        Value::Array(values) => values.iter().any(|v| protected(v, secrets)),
        Value::Object(obj) => {
            obj.contains_key("identity")
                || obj
                    .iter()
                    .any(|(key, v)| context::mask(key, secrets) != *key || protected(v, secrets))
        }
        _ => false,
    }
}

// Recover only this device's own conversation and pending change.
pub async fn pending(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Path(route): Path<workspace::Route>,
) -> Result<Json<Value>> {
    current(&app, actor.device, route.scope()?, None)
}
/// What the agent has done so far for the message in progress.
pub async fn activity(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Path(route): Path<workspace::Route>,
) -> Result<Json<Value>> {
    let key = (actor.device, route.scope()?);
    let turn = app
        .conversations
        .lock()
        .unwrap()
        .get(&key)
        .map(|t| t.latest.clone())
        .unwrap_or_default();
    let db = app.db.0.lock().unwrap();
    changes::verify_admin(&db, &key.0)?;
    Ok(Json(json!(steps(&db, turn)?)))
}
fn steps(db: &Connection, turn: String) -> rusqlite::Result<Vec<Value>> {
    crate::api::entries(
        db,
        "SELECT id,kind,title,body,ok,created,finished FROM assistant_steps WHERE turn=? ORDER BY id DESC LIMIT 200",
        turn,
    )
}
#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Stop {
    Turn { turn: String },
    Reset { thread: String },
}

pub async fn stop(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Path(route): Path<workspace::Route>,
    Json(input): Json<Stop>,
) -> Result<Json<Value>> {
    current(&app, actor.device, route.scope()?, Some(input))
}
fn current(app: &App, device: String, repo: String, stop: Option<Stop>) -> Result<Json<Value>> {
    let mut threads = app.conversations.lock().unwrap();
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    changes::verify_admin(&tx, &device)?;
    let mut scope = Scope::capture(&tx, &repo)?;
    revive(&mut threads, &tx, &(device.clone(), repo.clone()))?;
    let now = Instant::now();
    let drafts = app.previews.lock().unwrap();
    if let Some(Stop::Reset { thread }) = &stop {
        let key = (device.clone(), repo.clone());
        if threads.get(&key).is_some_and(|t| t.thread != *thread) {
            return Err(Problem::conflict("Another conversation replaced this one."));
        }
        scope.thread.clone_from(thread);
        if drafts
            .get(&(device, Some(repo)))
            .is_some_and(|p| p.current(&scope, now))
        {
            return Err(Problem::conflict(
                "Discard the pending suggestion before starting a new conversation.",
            ));
        }
        threads.remove(&key);
        chat::remove(&tx, &key.0, thread)?;
        crate::runner::desk::leave(thread);
        tx.commit()?;
        return Ok(Json(json!({})));
    }
    let mut response = json!({});
    if repo == WORKSPACE {
        let mut continuations = vec![];
        for ((owner, project), item) in drafts.iter() {
            if let Some(project) = project
                && owner == &device
                && project != WORKSPACE
                && item.sequenced()
                && threads
                    .get(&(device.clone(), project.clone()))
                    .is_some_and(|t| t.expires > now)
                && item.current(&Scope::capture(&tx, project)?, now)
            {
                continuations.push(json!({"repo":project,"count":item.count()}));
            }
        }
        if !continuations.is_empty() {
            response["continuations"] = json!(continuations);
        }
    }
    let Some(thread) = threads
        .get_mut(&(device.clone(), repo.clone()))
        .filter(|t| t.expires > now)
    else {
        return Ok(Json(response));
    };
    // Mark only this exact turn as obsolete. A late provider reply cannot
    // replace the draft, even if the client's aborted fetch reached the server.
    scope.thread.clone_from(&thread.thread);
    if let Some(Stop::Turn { turn }) = stop
        && thread.client_turn.as_ref() == Some(&turn)
    {
        thread.latest.clear();
        thread.client_turn = None;
        thread.working = None;
        thread.working_images.clear();
    }
    let preview = drafts
        .get(&(device, Some(repo)))
        .filter(|p| p.current(&scope, now))
        .map(changes::Pending::response);
    response["thread"] = json!(thread.thread);
    response["preview"] = json!(preview);
    if let Some(message) = &thread.working {
        response["working"] = json!({"turn":thread.client_turn,"message":message});
        if !thread.working_images.is_empty() {
            response["working"]["images"] = json!(thread.working_images);
        }
    }
    if let Some(failed) = &thread.failed {
        response["failed"] = failed.clone();
    }
    if thread.awaits.is_some() {
        response["awaits"] = json!(true);
    }
    if !thread.offers.is_empty() {
        response["offers"] = json!(thread.offers);
    }
    let secrets = connections::secrets();
    response["history"] = json!(chat::shown(&tx, &thread.thread, &secrets)?);
    Ok(Json(response))
}

/// Turns an answer into a plan on a copy of the scope, so that a refused plan
/// leaves nothing behind.
struct Rehearsal<'a> {
    app: &'a App,
    actor: &'a Access,
    scope: &'a Scope,
    input: &'a Message,
    prior: Option<&'a (Flow, bool)>,
    /// The first conversation of a project, which the agent leads.
    introducing: bool,
}
/// Stands for the answer of an agent that only proposed something.
const UNSAID: &str = "Please review this suggestion.";
struct Outcome {
    scope: Scope,
    reply: String,
    plan: Option<changes::Plan>,
    local_display: bool,
    read_diagnostics: bool,
    offers: Vec<String>,
}
impl Rehearsal<'_> {
    /// `version` is the workflow that the agent knows.
    async fn run(&self, answer: Answer, read_diagnostics: bool, version: i64) -> Result<Outcome> {
        let Answer { mut reply, actions } = answer;
        let local_display = matches!(actions.as_slice(), [intent::Intent::Inspect { .. }]);
        // The agent explains its plan in its own words. What became of the plan
        // the server says itself, after them.
        let words = (!reply.is_empty()).then(|| reply.clone());
        let quiet = actions.is_empty();
        let mut scope = self.scope.clone();
        scope.read_diagnostics |= read_diagnostics;
        {
            // The settings may have changed since the message. The plan applies
            // to the current ones, but never undoes what somebody else saved.
            let mut db = self.app.db.0.lock().unwrap();
            let tx = db.transaction()?;
            scope.refresh(&tx)?;
            let whole = self.prior.is_some() && !quiet
                || (actions.iter()).any(|a| matches!(a, intent::Intent::Workflow { .. }));
            if whole && intent::saved_workflow(&tx, &scope.repo)?.0 != version {
                return Err(Problem::conflict(if self.prior.is_some() {
                    "Somebody saved this workflow in the meantime, so the pending suggestion no longer fits. Ask for it again."
                } else {
                    "Somebody saved this workflow in the meantime. Read the workflow again before you replace it, or edit single steps."
                }));
            }
        }
        let draft = sequence::Draft {
            focus: self.input.focus.as_ref().map(|f| f.step.clone()),
            prior: self.prior.cloned(),
            has_prior: self.input.prior.is_some(),
        };
        let plan = sequence::first(
            self.app,
            self.actor,
            &mut scope,
            actions,
            &self.input.message,
            draft,
            &mut reply,
        )
        .await?;
        if let Some(words) = words {
            if self.introducing && (quiet || plan.is_some()) {
                reply = words;
            } else if plan.is_some() && words != UNSAID {
                reply = format!("{words}\n\n{reply}");
            }
        }
        Ok(Outcome {
            scope,
            reply,
            plan,
            local_display,
            read_diagnostics,
            offers: vec![],
        })
    }
}

async fn answer(
    app: &App,
    actor: Access,
    repo: String,
    mut input: Message,
    ticket: &str,
) -> Result<Json<Value>> {
    if input.start
        && (!input.message.is_empty()
            || !input.images.is_empty()
            || input.focus.is_some()
            || input.run.is_some()
            || input.problem.is_some()
            || input.agent.is_some()
            || input.prior.is_some())
    {
        return Err(Problem::invalid("The agent cannot begin like this."));
    }
    if (repo == WORKSPACE
        && ((input.focus.is_some() && input.prior.is_none()) || input.run.is_some()))
        || [
            input.focus.is_some(),
            input.agent.is_some(),
            input.run.is_some() || input.problem.is_some(),
        ]
        .into_iter()
        .filter(|selected| *selected)
        .count()
            > 1
    {
        return Err(Problem::invalid("Choose one step or run in a project."));
    }
    if input
        .turn
        .as_ref()
        .is_some_and(|id| uuid::Uuid::parse_str(id).is_err())
        || (!input.start && input.message.trim().is_empty() && input.images.is_empty())
        || input.message.chars().count() > 4000
    {
        return Err(Problem::invalid(
            "Choose a project and enter a message of up to 4000 characters.",
        ));
    }
    images::validate(&input.images).map_err(Problem::invalid)?;
    let mut secrets = connections::secrets();
    sort(&mut secrets);
    if protected(&json!(input.message), &secrets) {
        return Err(Problem::invalid(
            "Remove credentials and hidden control characters from the message.",
        ));
    }
    let (mut scope, introducing) = {
        let mut db = app.db.0.lock().unwrap();
        let tx = db.transaction()?;
        changes::verify_admin(&tx, &actor.device)?;
        let mut scope = Scope::capture(&tx, &repo)?;
        let introducing = projects::introducing(&tx, &repo)?;
        if input.start && (!introducing || chat::begun(&tx, &actor.device, &repo)?) {
            return Err(Problem::conflict(
                "The first conversation of this project has already begun.",
            ));
        }
        if let Some(id) = input.run {
            scope.selected_run = Some(project::select_run(&tx, &repo, id)?);
        }
        if let Some(selected) = &input.focus
            && input.prior.is_none()
        {
            let (version, saved) = intent::workflow(&tx, &repo)?;
            if selected.version != version
                || !saved.is_some_and(|f| f.steps.iter().any(|s| s.id == selected.step))
            {
                return Err(Problem::conflict(
                    "This workflow changed. Select the step again.",
                ));
            }
        }
        (scope, introducing)
    };
    // The conversation keeps what the person wrote, which is nothing here.
    let said = input.message.clone();
    if input.start {
        input.message = OPENING.trim_end().to_owned();
    }
    let key = (actor.device.clone(), repo.clone());
    let prior = {
        if input.prior.is_some() && input.thread.is_none() {
            return Err(Problem::conflict(
                "Continue a suggestion in its original conversation.",
            ));
        }
        let mut threads = app.conversations.lock().unwrap();
        let now = Instant::now();
        threads.retain(|_, t| t.expires > now);
        if input.thread.is_some() {
            revive(&mut threads, &app.db.0.lock().unwrap(), &key)?;
        }
        let k = (actor.device.clone(), Some(repo.clone()));
        let mut pending = app.previews.lock().unwrap();
        if input.prior.is_none()
            && pending
                .get(&k)
                .is_some_and(|p| p.current(&scope, now) && p.sequenced())
        {
            return Err(Problem::conflict(
                "Review or discard the current sequence before requesting a new change.",
            ));
        }
        if let Some(thread) = input.thread.as_deref() {
            if threads.get(&key).is_none_or(|t| t.thread != thread) {
                return Err(Problem::conflict(
                    "This conversation expired or was replaced in another tab. The saved workflow remains in effect. Reopen Assistant.",
                ));
            }
        } else {
            threads.insert(
                key.clone(),
                Conversation::new(uuid::Uuid::new_v4().to_string(), now + SESSION_DURATION),
            );
        }
        let thread = threads.get_mut(&key).unwrap();
        scope.thread.clone_from(&thread.thread);
        let confirm = asks_to_apply(
            &input.message,
            pending.get(&k).is_some_and(|p| p.current(&scope, now)),
        );
        let previous = if let Some(id) = input.prior.as_deref() {
            let item = pending.get_mut(&k).filter(|p| p.belongs(id,&scope,now))
                .ok_or_else(|| Problem::conflict("That suggestion expired or the settings changed. Request a new suggestion."))?;
            if input
                .focus
                .as_ref()
                .is_some_and(|f| item.workflow_version() != Some(f.version))
            {
                return Err(Problem::conflict(
                    "This workflow changed. Select the step again.",
                ));
            }
            item.renew(now);
            Some(item)
        } else {
            None
        };
        thread.expires = now + SESSION_DURATION;
        thread.latest = ticket.into();
        // Whoever opens the page later can stop it as well.
        thread.client_turn = Some(input.turn.clone().unwrap_or_else(|| ticket.into()));
        thread.working = Some(said.clone());
        thread.working_images.clone_from(&input.images);
        thread.failed = None;
        // A conversational acknowledgement can never authorize a change.
        if confirm {
            let current = pending.get(&k).filter(|p| p.current(&scope, now));
            let place = if current.is_some_and(changes::Pending::saves_workflow) {
                "Look through the map and use Save workflow."
            } else {
                "Use the button beside the change."
            };
            let mut response = json!({"thread":thread.thread,"reply":format!("{place} A chat message cannot approve a change.")});
            if let Some(p) = current {
                response["preview"] = p.response();
            }
            return Ok(Json(response));
        }
        // Preserve the last good suggestion on failed turns and read-only questions.
        // Only a new, successfully validated preview replaces the previous one.
        let draft = previous.and_then(|p| p.workflow_draft(&mut scope));
        scope.read_diagnostics |= thread.history.includes_diagnostics();
        if let Some(step) = &input.focus
            && input.prior.is_some()
            && !draft
                .as_ref()
                .is_some_and(|(flow, _)| flow.steps.iter().any(|s| s.id == step.step))
        {
            return Err(Problem::conflict("Choose a step on the current draft."));
        }
        draft
    };
    let turn = context::Turn {
        app,
        key: &key,
        ticket,
    };
    let draft = match scope.draft.as_ref().and_then(changes::Plan::workflow) {
        Some(Change::Workflow { flow, .. }) => Some(flow),
        _ => prior.as_ref().map(|(flow, _)| flow),
    };
    let rehearsal = Rehearsal {
        app,
        actor: &actor,
        scope: &scope,
        input: &input,
        prior: prior.as_ref(),
        introducing,
    };
    let Outcome {
        scope,
        reply,
        plan: suggestion,
        local_display,
        read_diagnostics,
        offers,
    } = tokio::select! {
        biased;
        problem = turn.stopped() => return Err(problem),
        result = turn.ask(&rehearsal, draft, &secrets) => result?,
    };
    let mut threads = app.conversations.lock().unwrap();
    let thread = threads
        .get_mut(&key)
        .filter(|t| t.latest == ticket && t.expires > Instant::now())
        .ok_or_else(|| Problem::conflict("Another conversation replaced this request."))?;
    changes::verify_admin(&app.db.0.lock().unwrap(), &actor.device)?;
    // A connection may have been saved during the turn.
    secrets.extend(connections::secrets());
    sort(&mut secrets);
    let mut reply = context::mask(&reply, &secrets);
    thread.offers = offers
        .iter()
        .map(|text| context::mask(text, &secrets))
        .collect();
    let mut response = json!({"thread":thread.thread});
    if !thread.offers.is_empty() {
        response["offers"] = json!(thread.offers);
    }
    if let Some(change) = suggestion {
        turn.check_prior(&scope, input.prior.as_deref())?;
        // The answer stays, also when its suggestion was overtaken just now.
        match changes::prepare(app, &actor, Some(scope), change, input.prior.as_deref()) {
            Ok(preview) => response["preview"] = preview.0,
            Err(problem) => reply = format!("{reply}\n\n{problem}"),
        }
    } else if let Some(id) = input.prior
        && let Some(p) = app
            .previews
            .lock()
            .unwrap()
            .get(&(actor.device.clone(), Some(repo)))
            .filter(|p| p.belongs(&id, &scope, Instant::now()))
    {
        response["preview"] = p.response();
    }
    response["reply"] = json!(reply);
    // Local displays can include member names, connection status or records
    // outside the provider's read vocabulary. Keep their contents local.
    let shared = local_display.then_some("Summary displayed locally.");
    chat::save(
        &mut app.db.0.lock().unwrap(),
        &key,
        &thread.thread,
        &chat::Exchange {
            message: &said,
            images: &input.images,
            reply: &reply,
            shared,
            diagnostics: read_diagnostics,
        },
    )?;
    thread.history.push(
        &said,
        shared.unwrap_or(&reply),
        read_diagnostics,
        &input.images,
    );
    thread.expires = Instant::now() + SESSION_DURATION;
    Ok(Json(response))
}

fn target(steps: &[workflow::Step], id: Option<&str>) -> String {
    steps
        .iter()
        .find(|s| Some(s.id.as_str()) == id)
        .map(|s| s.name.clone())
        .unwrap_or_else(|| "End".into())
}

pub fn workflow_change(
    tx: &Transaction<'_>,
    repo: &str,
    version: i64,
    flow: &mut Flow,
    replacement: bool,
    impact: &mut Impact,
) -> Result<()> {
    let old = tx
        .query_row(
            "SELECT body FROM workflows WHERE repo=? AND version=?",
            params![repo, version],
            |r| r.get::<_, String>(0),
        )
        .optional()?
        .map(workflow::decode)
        .transpose()
        .map_err(|_| Problem::conflict("Cannot load this workflow."))?;
    let (_, known) = intent::saved_workflow(tx, repo)?;
    if workflow::starts_automation(tx, repo, version)? {
        impact.fields.push(changes::Field {
            label: "Automation".into(),
            before: None,
            after: Some("On".into()),
        });
        // The same words as for a start that is asked for.
        impact.warnings.push(if !flow.triggers.iter().any(|t| t.watched()) {
            "Automation starts with this first workflow. New commits and merges run it. The first scan skips existing PR heads."
        } else {
            "Automation starts with this first workflow. Schedules start from now. The first scan skips existing matches."
        }.into());
        impact.warnings.push(project::WRITES.into());
    }
    if workflow::save_in(tx, repo, version, flow)? != 1 {
        return Err(Problem::conflict(
            "Check this workflow's version, linked steps, agents and project permissions.",
        ));
    }
    integrations::check(flow, known.as_ref())?;
    impact.trigger_info = workflow::triggers::info(tx, repo, &flow.triggers)?;
    let uses_model = |flow: &Flow, trigger: &workflow::triggers::Trigger| {
        let path = flow.reachable([trigger.entry()], None);
        flow.steps.iter().any(|s| {
            path.contains(s.id.as_str()) && matches!(s.kind, StepKind::Read | StepKind::Write)
        })
    };
    for trigger in &flow.triggers {
        if let workflow::triggers::Trigger::Schedule {
            every: Some(minutes),
            ..
        } = trigger
        {
            let previous = old
                .as_ref()
                .and_then(|old| old.triggers.iter().find(|t| t.id() == trigger.id()));
            let changed = !previous.is_some_and(|t| trigger.same_watch(t));
            if changed {
                impact.warnings.push(format!(
                    "{} · Starts up to {} times a day.",
                    workflow::triggers::interval_words(*minutes),
                    1440_u16.div_ceil(*minutes)
                ));
            }
            if *minutes < 60
                && uses_model(flow, trigger)
                && (changed || !previous.is_some_and(|t| uses_model(old.as_ref().unwrap(), t)))
            {
                impact.warnings.push("Each start on this frequent schedule uses the model when it reaches an agent step.".into());
            }
        }
    }

    if old.as_ref().is_some_and(|old| json!(old) == json!(flow)) {
        return Err(Problem::invalid(
            "This workflow already has those settings.",
        ));
    }
    let slack = |f: &Flow| f.request_entry().is_some();
    let linked = workflow::requests::linked(tx, repo)?;
    // The first saved workflow already finds the steps of the channels.
    let plain = (old.is_none() && linked).then(Flow::only_requests);
    let previous = (old.as_ref().or(plain.as_ref()))
        .map(|f| f.steps.as_slice())
        .unwrap_or_default();
    let mut project = Project {
        repo: repo.into(),
        version: version + 1,
        steps: vec![],
        trials: vec![],
    };
    for s in &flow.steps {
        let thread = flow.serves_requests(&s.id);
        if workflow::trials::requires_trial(s, true, thread) {
            let digest = workflow::trials::digest(s, flow);
            if !workflow::trials::settled(tx, repo, &digest)? {
                project.trials.push(s.name.clone());
            }
        }
        let before = previous.iter().find(|p| p.id == s.id);
        let inputs_changed = before.zip(old.as_ref()).is_some_and(|(p, prior)| {
            p.inputs != s.inputs || prior.input_schemas(p) != flow.input_schemas(s)
        });
        if !inputs_changed && before.is_some_and(|p| json!(p) == json!(s)) {
            continue;
        }
        // Classify the resolved graph. A saved step has the same authority
        // as a directly supplied step after its shared fields are loaded.
        match s.kind {
            StepKind::Command => impact.note("Changes a step that executes repository code."),
            StepKind::Notify => impact.note("Changes a step that can send Slack messages."),
            StepKind::Write if s.push => {
                impact.note("Changes a step that writes code and pushes it to the pull request.")
            }
            StepKind::Write => {
                impact.note("Changes a step that writes code and opens a draft pull request.")
            }
            _ if s.publish => impact.note("Changes a step that can publish a GitHub review."),
            _ => (),
        }
        project.steps.push(s.name.clone());
        let mut warn = |text: &str| impact.warnings.push(format!("{} · {text}", s.name));
        if s.has_origin() != before.is_some_and(|p| p.has_origin()) {
            warn(if s.has_origin() {
                "Follows changes to a shared step."
            } else {
                "Stops following changes to a shared step."
            });
        }
        // A step can serve pull requests, Slack requests or both.
        let asked = flow.serves_requests(&s.id);
        let reviews = !asked || flow.serves_pulls(&s.id);
        if s.publish && !before.is_some_and(|p| p.publish) {
            if reviews {
                warn("The agent posts its review on GitHub.")
            }
            if asked {
                warn("Posts its report in the Slack thread of the request.")
            }
        }
        if !s.inputs.is_empty() && (before.is_none() || inputs_changed) {
            warn(if s.addresses_people() {
                "The message includes what earlier steps say about their results."
            } else {
                "Sends selected prior results to the model provider."
            })
        }
        if s.quotes_last_agent() && !before.is_some_and(|p| p.quotes_last_agent()) {
            warn("Includes what the agent before it says about its result.")
        }
        if s.retry.is_some() && json!(before.and_then(|p| p.retry.as_ref())) != json!(s.retry) {
            warn("Includes an automatic retry. Check the target and retry limit.")
        }
        let changed_kind = before.is_none_or(|p| p.kind != s.kind);
        let changed_content = changed_kind
            || before
                .is_some_and(|p| p.instructions != s.instructions || p.exclusive != s.exclusive);
        match s.kind {
            StepKind::Condition
                if before.is_some_and(|p| json!(p.condition) != json!(s.condition)) =>
            {
                warn("Changes which requests take the Yes and No paths.")
            }
            StepKind::Command if changed_content => warn(
                "Runs repository code with network and package access after first result approval.",
            ),
            StepKind::Notify
                if changed_content || before.is_some_and(|p| p.recipient != s.recipient) =>
            {
                if let Some(recipient) = &s.recipient {
                    warn(&format!(
                        "Sends a message to {} in Slack.",
                        recipient.name()
                    ));
                } else {
                    if reviews {
                        warn("Can send a Slack direct message to the task’s developer.")
                    }
                    if asked {
                        warn("Can write in the Slack thread of the request.")
                    }
                }
            }
            StepKind::Approval if before.is_none_or(|p| p.recipient != s.recipient) => {
                if let Some(recipient) = &s.recipient {
                    warn(&format!(
                        "Asks {} in Slack, who can approve or decline there without access to MergeYard.",
                        recipient.name()
                    ));
                }
            }
            StepKind::Write
                if changed_kind
                    || before.is_some_and(|p| {
                        p.push != s.push
                            || p.actor != s.actor
                            || p.time_limit != s.time_limit
                            || p.token_limit != s.token_limit
                            || p.start != s.start
                    }) =>
            {
                warn(if s.push {
                    "Runs a coding agent with all of its tools on the project's computer. It pushes its commits to the pull request by itself, before later steps check them. One pull request receives at most 3 fixes."
                } else {
                    "Runs a coding agent with all of its tools on the project's computer. It pushes a branch and opens a draft PR by itself, before later steps check the change."
                });
                // For a request this is the default branch, where it starts anyway.
                let usual = asked && !reviews && s.start == workflow::TARGET;
                if !s.start.is_empty() && !usual {
                    impact.warnings.push(format!(
                        "{} · Starts from {}{}. Its draft PR targets that branch.",
                        s.name,
                        if s.start == workflow::TARGET {
                            "the pull request's target branch"
                        } else {
                            &s.start
                        },
                        if reviews {
                            ", not from the pull request"
                        } else {
                            ""
                        }
                    ));
                }
            }
            _ => (),
        }
        if let Some(p) = before {
            for (label, a, b) in [("Yes", &p.yes, &s.yes), ("No", &p.no, &s.no)] {
                if a != b {
                    project.steps.push(format!(
                        "{} · {label}: {} → {}",
                        s.name,
                        target(previous, a.as_deref()),
                        target(&flow.steps, b.as_deref())
                    ));
                }
            }
        }
    }
    let work = |f: Option<&Flow>| f.and_then(Flow::request_work).map(|s| s.name.clone());
    let (before, after) = (work(old.as_ref()), work(Some(flow)));
    if let Some(name) = &after
        && before != after
    {
        impact.note("Changes what an approved Slack request starts.");
        impact.warnings.push(format!(
            "“{name}” starts once the definition of a Slack request is approved. Automation must be on for this project."
        ));
    }
    if slack(flow) && !linked {
        impact.warnings.push(
            "No Slack channel is linked to this project, so nobody can start a request yet.".into(),
        );
    }
    let gated = |f: &Flow| slack(f) && f.request_gate().is_some();
    if slack(flow) && !gated(flow) && old.as_ref().is_none_or(gated) {
        impact.warnings.push(if after.is_some() {
            "Nobody approves the definition of a Slack request. Everyone who can ask in the channel can start this work.".into()
        } else {
            "Slack requests end with their definition. The approval buttons go away.".into()
        });
    }
    let mut removed = 0;
    for step in previous
        .iter()
        .filter(|p| !flow.steps.iter().any(|s| s.id == p.id))
    {
        project.steps.push(format!("Remove {}", step.name));
        removed += 1;
    }
    if let Some(old) = &old {
        if removed > 0 {
            impact.note("Removes existing workflow steps.");
        }
        if replacement {
            impact.warnings.insert(
                0,
                format!("Replace the entire workflow. Steps removed: {removed}."),
            );
        } else if removed > 0 {
            impact
                .warnings
                .push("Remove the listed step and reconnect its incoming paths.".into());
        }
        if flow.entry != old.entry {
            if flow.entry.is_empty() {
                impact.note("Removes the pull request trigger.");
            }
            impact.warnings.push(format!(
                "Pull request trigger: {} → {}",
                target(previous, Some(&old.entry)),
                target(&flow.steps, Some(&flow.entry))
            ));
        }
        for t in &old.triggers {
            if !flow
                .triggers
                .iter()
                .any(|next| next.id() == t.id() && next.kind() == t.kind())
            {
                impact.note("Removes an existing workflow trigger.");
                impact.warnings.push(if t.watched() {
                    format!(
                        "Remove {} trigger “{}” and retire its pending starts.",
                        t.kind(),
                        t.id()
                    )
                } else {
                    "Remove the Slack trigger. Slack requests start nothing any more.".into()
                });
            }
        }
        if json!(old.merged) != json!(flow.merged) {
            for removed in old
                .merged
                .iter()
                .filter(|m| !flow.merged.iter().any(|next| next.branch == m.branch))
            {
                impact.note("Removes an existing merge trigger.");
                impact.warnings.push(format!("Remove merge trigger for {}. Restoring it later starts from that time and skips intervening merges.",removed.branch));
            }
            let merge = |f: &Flow| {
                if f.merged.is_empty() {
                    return "Off".to_owned();
                }
                f.merged
                    .iter()
                    .map(|m| format!("{} · {}", m.branch, target(&f.steps, Some(&m.entry))))
                    .collect::<Vec<_>>()
                    .join(", ")
            };
            impact
                .warnings
                .push(format!("Merge trigger: {} → {}", merge(old), merge(flow)));
        }
        for gate in previous.iter().filter(|s| {
            matches!(
                s.kind,
                StepKind::Approval | StepKind::Wait | StepKind::Condition | StepKind::Parallel
            )
        }) {
            if !flow
                .steps
                .iter()
                .any(|s| s.id == gate.id && s.kind == gate.kind)
                || flow.steps.iter().any(|s| {
                    s.id != gate.id
                        && previous.iter().any(|p| p.id == s.id)
                        && !old.bypasses(&gate.id, &s.id)
                        && flow.bypasses(&gate.id, &s.id)
                })
            {
                impact.note("Allows a route to skip an existing gate.");
                impact.warnings.push(format!(
                    "A route can skip the previous gate: {}.",
                    gate.name
                ));
            }
        }
    }
    impact
        .warnings
        .extend(flow.new_approval_warnings(old.as_ref()));
    impact
        .dependencies
        .push(changes::fingerprint(&json!(flow).to_string()));
    impact.project(tx, project)
}

pub fn record(tx: &Transaction<'_>, device: &str, repo: &str, change: &Change) -> Result<()> {
    let (kind, target, version) = match change {
        Change::CreateProject { name, .. } => ("createProject", name.as_str(), 1),
        Change::Agent(e) => (
            "agent",
            e.name.as_str(),
            tx.query_row("SELECT version FROM agents WHERE name=?", [&e.name], |r| {
                r.get::<_, i64>(0)
            })
            .optional()?
            .unwrap_or(e.version),
        ),
        Change::Subflow(e) => (
            "subflow",
            e.name.as_str(),
            tx.query_row(
                "SELECT version FROM subflows WHERE name=?",
                [&e.name],
                |r| r.get(0),
            )?,
        ),
        Change::SavedStep(e) => (
            "savedStep",
            e.name.as_str(),
            tx.query_row(
                "SELECT version FROM profiles WHERE name=?",
                [&e.name],
                |r| r.get(0),
            )?,
        ),
        Change::Workflow { version, .. } => {
            // Only a committed, device-bound Assistant confirmation reaches
            // this point. Never infer grants from historical audit entries,
            // direct API saves, previews or shared-library propagation.
            tx.execute(
                "INSERT INTO reviewed_flows(repo,version) VALUES(?,?)",
                params![repo, version + 1],
            )?;
            ("workflow", repo, version + 1)
        }
        Change::Project { operation, audit } => {
            let kind = json!(operation);
            tx.execute(
                "INSERT INTO assistant_changes(device,repo,kind,target,version) VALUES(?,?,?,?,?)",
                params![device, repo, kind["type"].as_str(), audit.0, audit.1],
            )?;
            return Ok(());
        }
    };
    if repo == WORKSPACE && !matches!(change, Change::CreateProject { .. }) {
        tx.execute(
            "INSERT INTO workspace_changes(device,kind,target,version) VALUES(?,?,?,?)",
            params![device, kind, target, version],
        )?;
    } else {
        let project = if repo == WORKSPACE { target } else { repo };
        tx.execute(
            "INSERT INTO assistant_changes(device,repo,kind,target,version) VALUES(?,?,?,?,?)",
            params![device, project, kind, target, version],
        )?;
    }
    Ok(())
}
