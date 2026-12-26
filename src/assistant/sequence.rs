//! A message can describe dependent changes. Each one needs its own single-use
//! approval. Only a group of edits to one workflow shares a transaction.
use super::{
    Access, App, Change, Flow, Problem, Result, Scope, changes, connections, generated,
    intent::{self, Intent, Mode},
    project::Operation,
    protected,
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    time::Instant,
};

#[derive(Clone)]
pub(super) struct Group {
    edits: Vec<Intent>,
    reworded: bool,
}
impl Group {
    fn title(&self) -> String {
        match &self.edits[0] {
            Intent::CreateProject { owner, name } => format!("Create project · {owner}/{name}"),
            Intent::Agent { name, .. } => format!("Agent · {name}"),
            Intent::SavedStep { name, .. } => format!("Saved step · {name}"),
            Intent::Project { operation } => match operation {
                Operation::Automation {
                    publish: Some(true),
                    ..
                } => "Enable publication".into(),
                Operation::Automation {
                    watch: Some(true), ..
                } => "Start monitoring".into(),
                Operation::Automation { .. } => "Change automation".into(),
                Operation::Developers { .. } => "Developer exclusions".into(),
                Operation::DraftAccess { .. } => "Draft permissions".into(),
                Operation::RunnerLimit { .. } => "Runner limit".into(),
                Operation::SetupRunner {} => "Runner setup".into(),
                Operation::StepTrial { number, .. } => format!("Step trial · PR #{number}"),
                Operation::Assignment { number, .. } => format!("Read-only task · PR #{number}"),
                Operation::CancelRun { id } => format!("Cancel run #{id}"),
                Operation::RetryRun { id } => format!("Retry run #{id}"),
            },
            _ => "Workflow".into(),
        }
    }
}

#[derive(Default, Clone)]
pub(crate) struct Queue {
    groups: VecDeque<Group>,
    selected: Option<String>,
    pub started: bool,
    pub total: usize,
}
impl Queue {
    pub fn titles(&self) -> Vec<String> {
        self.groups.iter().map(Group::title).collect()
    }
    pub fn len(&self) -> usize {
        self.groups.len()
    }
    pub fn is_empty(&self) -> bool {
        self.groups.is_empty()
    }
}

#[derive(Default)]
pub(super) struct Draft {
    pub focus: Option<String>,
    pub prior: Option<(Flow, bool)>,
    pub has_prior: bool,
}

// Keep edits stable within their category. An explicit stop comes before a
// reconfiguration. Definitions must exist before their consumers, and removal
// comes after detaching. A start or publication change is never implicit.
fn order(action: &Intent) -> u8 {
    match action {
        Intent::CreateProject { .. } => 0,
        Intent::Project {
            operation: Operation::Automation {
                watch: Some(false), ..
            },
        } => 0,
        Intent::Agent {
            mode: Mode::Remove, ..
        } => 6,
        Intent::SavedStep {
            mode: Mode::Remove, ..
        } => 5,
        Intent::Agent { .. } => 1,
        Intent::SavedStep { .. } => 2,
        Intent::Project {
            operation: Operation::DraftAccess { all, add, .. },
        } if *all || !add.is_empty() => 3,
        Intent::Project {
            operation: Operation::Automation { .. },
        } => 8,
        Intent::Project { .. } => 7,
        _ => 4,
    }
}

pub(super) async fn first(
    app: &App,
    actor: &Access,
    scope: &mut Scope,
    mut actions: Vec<Intent>,
    message: &str,
    draft: Draft,
    reply: &mut String,
) -> Result<Option<Change>> {
    if actions.is_empty() {
        reply.push_str("\n\nNo changes were made.");
        return Ok(None);
    }
    if actions.len() > 1 && actions.iter().any(|a| matches!(a, Intent::Inspect { .. })) {
        return Err(Problem::invalid(
            "Ask for information separately from changes.",
        ));
    }
    let creating = actions
        .iter()
        .filter(|a| matches!(a, Intent::CreateProject { .. }))
        .count();
    if creating > 1 || (creating == 1 && scope.repo != super::WORKSPACE) {
        return Err(Problem::invalid(
            "Select Workspace and add one project at a time.",
        ));
    }
    if creating == 0
        && scope.repo == super::WORKSPACE
        && actions.iter().any(|a| {
            !matches!(
                a,
                Intent::Inspect { .. } | Intent::Agent { .. } | Intent::SavedStep { .. }
            )
        })
    {
        return Err(Problem::invalid(
            "Choose the project before requesting this change.",
        ));
    }
    actions.sort_by_key(|a| (!matches!(a, Intent::CreateProject { .. }), order(a)));
    let mut groups = VecDeque::<Group>::new();
    let secrets = connections::secrets();
    for mut action in actions {
        // Bind before grouping so a later approval cannot retarget this request.
        if let Intent::Project { operation } = &mut action {
            operation.bind_run(scope.selected_run)?;
        }
        if let Intent::CreateProject { owner, name } = &action
            && !super::workspace::named_in(message, &format!("{owner}/{name}"))
        {
            return Err(Problem::invalid(
                "Include the exact GitHub owner/repository in your message. Assistant cannot pick or rename it.",
            ));
        }
        let data = json!(action);
        if protected(&data, &secrets) {
            return Err(Problem::invalid(
                "Remove sensitive or hidden text from the proposed changes.",
            ));
        }
        let reworded = generated(&data, message);
        if action.workflow_edit()
            && let Some(group) = groups.back_mut().filter(|g| g.edits[0].workflow_edit())
        {
            if matches!(action, Intent::Workflow { .. }) {
                return Err(Problem::invalid(
                    "Only the first edit may replace the whole workflow.",
                ));
            }
            group.edits.push(action);
            group.reworded |= reworded;
        } else {
            groups.push_back(Group {
                edits: vec![action],
                reworded,
            });
        }
    }
    if groups.len() > 1 {
        let models = rehearse(app, actor, scope, &groups, draft.focus.clone())?;
        // The first group is about to be verified by propose. Check the
        // remaining distinct model IDs before offering any approval.
        for (index, model) in models {
            if index != 0 {
                crate::agents::check_model(&model)
                    .await
                    .map_err(|e| e.edit(index + 1, groups.len()))?;
            }
        }
    }
    // The provider never observes the application. It cannot truthfully
    // report that a proposal was saved, enabled, sent or already applied.
    *reply = match groups.len() {
        1 => "Review the proposed change before applying it.".to_owned(),
        n => format!("{n} changes to review. Each requires your approval."),
    };
    let first = groups.pop_front().unwrap();
    if !groups.is_empty() {
        if scope.remaining.started {
            return Err(Problem::invalid(
                "Finish reviewing this sequence before adding more changes.",
            ));
        }
        scope.remaining = Queue {
            total: groups.len() + 1,
            groups,
            selected: draft.focus.clone(),
            started: true,
        };
    }
    propose(app, actor, scope, first, draft, reply).await
}

// Catch invalid dependencies before offering even the first approval. This
// simulates each group against the previous group's writes. No job, event,
// proposal or generated identity escapes the rollback transaction.
fn rehearse(
    app: &App,
    actor: &Access,
    scope: &Scope,
    groups: &VecDeque<Group>,
    focus: Option<String>,
) -> Result<Vec<(usize, String)>> {
    let mut models = vec![];
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    changes::verify_admin(&tx, &actor.device)?;
    scope.check(&tx)?;
    let mut repo = scope.repo.clone();
    for (index, group) in groups.iter().enumerate() {
        let mut current = Scope::capture(&tx, &repo)?;
        current.personal = scope.personal.clone();
        current.remaining.started = true;
        let draft = Draft {
            focus: focus.clone(),
            ..Default::default()
        };
        let mut change = resolve(&tx, &mut current, group.clone(), draft, &mut String::new())
            .map_err(|e| e.edit(index + 1, groups.len()))?
            .ok_or_else(|| Problem::invalid("Expected a change."))?;
        if let Some(model) = change
            .rehearse(&tx, &current)
            .map_err(|e| e.edit(index + 1, groups.len()))?
            && !models.iter().any(|(_, id)| id == &model)
        {
            models.push((index, model));
        }
        if let Change::CreateProject { name, .. } = change {
            repo = name;
        }
    }
    tx.rollback()?;
    Ok(models)
}

async fn propose(
    app: &App,
    actor: &Access,
    scope: &mut Scope,
    group: Group,
    draft: Draft,
    reply: &mut String,
) -> Result<Option<Change>> {
    let mut suggestion = {
        let mut db = app.db.0.lock().unwrap();
        let tx = db.transaction()?;
        changes::verify_admin(&tx, &actor.device)?;
        scope.check(&tx)?;
        resolve(&tx, scope, group, draft, reply)?
    };
    if let Some(ref mut edit) = suggestion {
        edit.validate(app).await?;
    }
    Ok(suggestion)
}

fn resolve(
    tx: &rusqlite::Transaction<'_>,
    scope: &mut Scope,
    group: Group,
    draft: Draft,
    reply: &mut String,
) -> Result<Option<Change>> {
    let Draft {
        focus,
        mut prior,
        has_prior,
    } = draft;
    let actions = group.edits;
    scope.reworded |= group.reworded;
    if let Some(selected) = &focus
        && prior.is_none()
        && scope.remaining.started
        && !intent::workflow(tx, &scope.repo)?
            .1
            .is_some_and(|f| f.steps.iter().any(|s| &s.id == selected))
    {
        return Err(Problem::conflict(
            "The selected step no longer exists. Select a step in the current workflow.",
        ));
    }
    let mut next = None;
    let count = actions.len();
    let mut tails = HashMap::new();
    for (index, mut action) in actions.into_iter().enumerate() {
        if has_prior && prior.is_none() && !matches!(action, intent::Intent::Inspect { .. }) {
            return Err(Problem::invalid(
                "Only workflow suggestions can be revised. Apply or discard the current suggestion before requesting a different change.",
            ));
        }
        if prior.is_some()
            && !action.workflow_edit()
            && !matches!(action, intent::Intent::Inspect { .. })
        {
            return Err(Problem::invalid(
                "Apply or discard your pending workflow before changing other settings.",
            ));
        }
        // Repeated insertions on the same outlet keep their spoken order.
        // A second branch still starts at the selected step, not at the tail.
        if let intent::Intent::AddStep {
            after,
            branch,
            step,
        } = &mut action
        {
            if let Some(id) = step.get("id").and_then(Value::as_str)
                && let Some(previous) = tails.insert((after.clone(), *branch), id.to_owned())
            {
                *after = previous;
                *branch = intent::Branch::Yes;
            }
        } else {
            tails.clear();
        }
        let edit = action
            .resolve(tx, scope, focus.clone(), prior.take(), reply)
            .map_err(|problem| problem.edit(index + 1, count))?;
        // Compose on the detached draft. Intermediate edges can point to
        // steps created later. Only the complete graph may be approved.
        if index + 1 == count {
            next = edit;
        } else if let Some(Change::Workflow {
            flow, replacement, ..
        }) = edit
        {
            prior = Some((flow, replacement));
        } else {
            return Err(Problem::invalid("Expected a workflow edit."));
        }
    }
    if let Some(edit) = &next
        && protected(&json!(edit), &connections::secrets())
    {
        return Err(Problem::invalid(
            "The proposed change contains sensitive or hidden text. Remove it before continuing.",
        ));
    }
    Ok(next)
}

// The previous transaction is already committed. Prepare a detached preview
// using current versions, without asking the model for another interpretation.
pub(crate) async fn following(
    app: &App,
    actor: &Access,
    mut previous: Scope,
    created: Option<&str>,
) -> Result<Value> {
    let key = (actor.device.clone(), previous.repo.clone());
    let outdated = || {
        Problem::conflict(
            "The conversation changed. Reopen Assistant to see its current suggestion.",
        )
    };
    let (ticket, mut scope) = {
        let threads = app.conversations.lock().unwrap();
        let thread = threads
            .get(&key)
            .filter(|t| t.thread == previous.thread && t.expires > Instant::now())
            .ok_or_else(outdated)?;
        let mut db = app.db.0.lock().unwrap();
        let tx = db.transaction()?;
        changes::verify_admin(&tx, &actor.device)?;
        (
            thread.latest.clone(),
            Scope::capture(&tx, created.unwrap_or(&previous.repo))?,
        )
    };
    let group = previous.remaining.groups.pop_front().ok_or_else(outdated)?;
    scope.personal = previous.personal;
    scope.remaining = previous.remaining;
    scope.thread = if created.is_some() {
        uuid::Uuid::new_v4().to_string()
    } else {
        previous.thread.clone()
    };
    let focus = scope.remaining.selected.clone();
    let change = propose(
        app,
        actor,
        &mut scope,
        group,
        Draft {
            focus,
            ..Draft::default()
        },
        &mut String::new(),
    )
    .await?
    .ok_or_else(outdated)?;
    let mut threads = app.conversations.lock().unwrap();
    if threads.get(&key).is_none_or(|t| {
        t.thread != previous.thread || t.latest != ticket || t.expires <= Instant::now()
    }) || app
        .previews
        .lock()
        .unwrap()
        .contains_key(&(actor.device.clone(), Some(scope.repo.clone())))
    {
        return Err(outdated());
    }
    let device = actor.device.clone();
    let destination = (device, scope.repo.clone());
    if created.is_some() && threads.contains_key(&destination) {
        return Err(outdated());
    }
    let thread = scope.thread.clone();
    let result = changes::prepare(app, actor, Some(scope), change)?.0;
    if created.is_some() {
        threads.insert(
            destination,
            super::Conversation {
                thread,
                expires: Instant::now() + super::SESSION_DURATION,
                latest: String::new(),
                client_turn: None,
            },
        );
    } else if let Some(active) = threads.get_mut(&key) {
        // The freshly prepared suggestion and its conversation expire together.
        active.expires = Instant::now() + super::SESSION_DURATION;
    }
    Ok(result)
}
