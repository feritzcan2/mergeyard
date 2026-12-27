//! Resolve every dependency inside one rollback transaction. Each edit has
//! one concrete effect, and edits with independent risks form approval boundaries.
use super::{
    Access, App, Change, Flow, Problem, Result, Scope, changes, connections, generated,
    intent::{self, Intent, Mode},
    project::Operation,
    protected,
};
use crate::projects::PushMode;
use serde_json::{Value, json};
use std::{collections::HashMap, time::Instant};

// One concrete change can contain several connected workflow edits.
struct Proposal {
    edits: Vec<Intent>,
    reworded: bool,
}
impl Proposal {
    fn title(&self) -> String {
        match &self.edits[0] {
            Intent::CreateProject { owner, name } => format!("Create project · {owner}/{name}"),
            Intent::Agent { name, .. } => format!("Agent · {name}"),
            Intent::SavedStep { name, .. } => format!("Saved step · {name}"),
            Intent::Subflow { name, .. } => format!("Subflow · {name}"),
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
                Operation::PrepareEnvironment { .. } => "Prepare environment".into(),
                Operation::StepTrial { number, .. } => format!("Step trial · PR #{number}"),
                Operation::Assignment { number, .. } => format!("Read-only task · PR #{number}"),
                Operation::CancelRun { id } => format!("Cancel run #{id}"),
                Operation::RetryRun { id } => format!("Retry run #{id}"),
                Operation::Slack(edit) => edit.title(),
            },
            _ => "Workflow".into(),
        }
    }
}

enum Input {
    Requested(Proposal),
    Retained(Box<changes::Item>),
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
        } => 7,
        Intent::SavedStep {
            mode: Mode::Remove, ..
        } => 6,
        Intent::Agent { .. } => 1,
        Intent::SavedStep { .. } => 2,
        Intent::Subflow {
            mode: Mode::Remove, ..
        } => 5,
        Intent::Subflow { .. } => 3,
        Intent::Project {
            operation:
                Operation::DraftAccess {
                    all,
                    add,
                    auto_publish,
                    branch_push,
                    actions_files,
                    ..
                },
        } if *all
            || !add.is_empty()
            || *auto_publish == Some(true)
            || *actions_files == Some(true)
            || branch_push.is_some_and(|mode| mode != PushMode::Off) =>
        {
            3
        }
        // Keep a publication-free start with its workflow, before any
        // separately approved job. A publish request is always independent.
        Intent::Project {
            operation:
                Operation::Automation {
                    watch: Some(true),
                    publish: None | Some(false),
                },
        } => 5,
        Intent::Project {
            operation: Operation::Automation { .. },
        } => 9,
        Intent::Project {
            operation: Operation::Slack(edit),
        } if edit.last() => 9,
        Intent::Project { .. } => 8,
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
) -> Result<Option<changes::Plan>> {
    if actions.is_empty() {
        reply.push_str("\n\nNo changes were made.");
        return Ok(None);
    }
    if actions.iter().any(|a| matches!(a, Intent::Inspect { .. })) {
        if actions.len() != 1 {
            return Err(Problem::invalid(
                "Ask for information separately from changes.",
            ));
        }
        let mut db = app.db.0.lock().unwrap();
        let tx = db.transaction()?;
        changes::verify_admin(&tx, &actor.device)?;
        scope.check(&tx)?;
        actions
            .pop()
            .unwrap()
            .resolve(&tx, scope, draft.focus, draft.prior, reply)?;
        return Ok(None);
    }
    if draft.has_prior {
        if draft.prior.is_none() {
            return Err(Problem::invalid(
                "Only workflow suggestions can be revised. Apply or discard the current suggestion before requesting a different change.",
            ));
        }
        if actions.iter().any(|a| !a.workflow_edit()) {
            return Err(Problem::invalid(
                "Apply or discard your pending workflow before changing other settings.",
            ));
        }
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
        && !draft.has_prior
        && scope.repo == super::WORKSPACE
        && actions.iter().any(|a| {
            !matches!(
                a,
                Intent::Agent { .. } | Intent::SavedStep { .. } | Intent::Subflow { .. }
            )
        })
    {
        return Err(Problem::invalid(
            "Choose the project before requesting this change.",
        ));
    }
    let created = actions.iter().find_map(|a| match a {
        Intent::CreateProject { owner, name } => Some(format!("{owner}/{name}")),
        _ => None,
    });
    let repo = created.unwrap_or_else(|| scope.repo.clone());
    for action in &mut actions {
        if let Intent::Project {
            operation: Operation::Slack(edit),
        } = action
            && let Err(question) = edit
                .resolve(app, actor, &repo, scope.personal.as_ref())
                .await?
        {
            // One open question stops the whole plan. The next message
            // continues the conversation with the answer.
            *reply = format!("{question}\n\nNo changes were made.");
            return Ok(None);
        }
    }
    actions.sort_by_key(|a| (!matches!(a, Intent::CreateProject { .. }), order(a)));
    let mut proposals = Vec::<Proposal>::new();
    let secrets = connections::secrets();
    for mut action in actions {
        if let Intent::Project { operation } = &mut action {
            operation.bind_run(scope.selected_run)?;
        }
        if let Intent::CreateProject { owner, name } = &action {
            let repo = format!("{owner}/{name}");
            if !super::workspace::named_in(message, &repo) {
                return Err(Problem::invalid(
                    "Include the exact GitHub owner/repository in your message. Assistant cannot pick or rename it.",
                ));
            }
        }
        let data = json!(action);
        if protected(&data, &secrets) {
            return Err(Problem::invalid(
                "Remove sensitive or hidden text from the proposed changes.",
            ));
        }
        let reworded = generated(&data, message);
        if action.workflow_edit()
            && let Some(group) = proposals.last_mut().filter(|g| g.edits[0].workflow_edit())
        {
            if matches!(action, Intent::Workflow { .. }) {
                return Err(Problem::invalid(
                    "Only the first edit may replace the whole workflow.",
                ));
            }
            group.edits.push(action);
            group.reworded |= reworded;
        } else {
            proposals.push(Proposal {
                edits: vec![action],
                reworded,
            });
        }
    }
    let mut plan = rehearse(app, actor, scope, proposals, draft)?;
    let verified = changes::Checks::from_items(plan.items())
        .verify(false)
        .await?;
    if plan.created().is_some() {
        verified.report(&mut plan.groups[0].items[0].impact);
    }
    let count = plan.items().count();
    *reply = match (count, plan.groups.len()) {
        (1, _) => "Review the proposed change before applying it.".to_owned(),
        (_, 1) => format!("{count} changes to review and apply together."),
        (_, n) => format!("{count} changes to review in {n} separate approvals."),
    };
    Ok(Some(plan))
}

// Revisions replace only the workflow. Reuse all other resolved items so a
// new interpretation cannot pick a different Agent, project, account or job.
fn rehearse(
    app: &App,
    actor: &Access,
    scope: &mut Scope,
    mut proposals: Vec<Proposal>,
    mut draft: Draft,
) -> Result<changes::Plan> {
    let mut plan = changes::Plan::default();
    let mut inputs = vec![];
    if let Some(prior) = scope.draft.take() {
        plan.approved = prior.approved;
        for item in prior.groups.into_iter().flat_map(|group| group.items) {
            if matches!(item.change, Change::Workflow { .. }) {
                let mut revision = proposals
                    .pop()
                    .ok_or_else(|| Problem::invalid("Expected a workflow revision."))?;
                revision.reworded |= item.reworded;
                inputs.push(Input::Requested(revision));
            } else {
                inputs.push(Input::Retained(Box::new(item)));
            }
        }
    } else {
        inputs.extend(proposals.into_iter().map(Input::Requested));
    }
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    changes::verify_admin(&tx, &actor.device)?;
    scope.check(&tx)?;
    // Never let an earlier simulated job supply a guessed cancel/retry target.
    for input in &inputs {
        if let Input::Requested(group) = input
            && let Intent::Project {
                operation: Operation::CancelRun { id } | Operation::RetryRun { id },
            } = &group.edits[0]
        {
            super::project::select_run(&tx, &scope.repo, *id)?;
        }
    }
    let mut current = Scope::capture(&tx, &scope.repo)?;
    current.personal.clone_from(&scope.personal);
    current.read_diagnostics = scope.read_diagnostics;
    current.edited.clone_from(&scope.edited);
    let count = inputs.len();
    for (index, input) in inputs.into_iter().enumerate() {
        let annotate = |e: Problem| e.edit(index + 1, count);
        let mut item = match input {
            Input::Retained(item) => *item,
            Input::Requested(group) => {
                let title = group.title();
                let change =
                    resolve(&tx, &mut current, group.edits, &mut draft).map_err(annotate)?;
                let mut item = changes::Item::new(title, change, group.reworded);
                item.resolve(&tx).map_err(annotate)?;
                item
            }
        };
        item.impact = item.stage(&tx, Some(&current)).map_err(annotate)?;
        match &item.change {
            Change::CreateProject { name, .. } => current.repo.clone_from(name),
            Change::Workflow { .. } => scope.edited.clone_from(&current.edited),
            _ => (),
        }
        plan.push(item);
    }
    tx.rollback()?;
    Ok(plan)
}

fn resolve(
    tx: &rusqlite::Transaction<'_>,
    scope: &mut Scope,
    actions: Vec<Intent>,
    draft: &mut Draft,
) -> Result<Change> {
    let mut prior = draft.prior.take();
    let mut next = None;
    let count = actions.len();
    let mut tails = HashMap::new();
    for (index, mut action) in actions.into_iter().enumerate() {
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
            .resolve(
                tx,
                scope,
                draft.focus.clone(),
                prior.take(),
                &mut String::new(),
            )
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
    next.ok_or_else(|| Problem::invalid("Expected a change."))
}

// The next group was already shown. Issue a fresh ID without asking the model
// to interpret it again or silently accepting a newer set of dependencies.
pub(crate) fn following(
    app: &App,
    actor: &Access,
    mut scope: Scope,
    plan: changes::Plan,
    created: bool,
) -> Result<Value> {
    let previous = if created {
        super::WORKSPACE
    } else {
        &scope.repo
    };
    let key = (actor.device.clone(), previous.to_owned());
    let destination = (actor.device.clone(), scope.repo.clone());
    let mut threads = app.conversations.lock().unwrap();
    let now = Instant::now();
    if threads
        .get(&key)
        .is_none_or(|t| t.thread != scope.thread || t.expires <= now)
        || (created && threads.contains_key(&destination))
        || app
            .previews
            .lock()
            .unwrap()
            .contains_key(&(actor.device.clone(), Some(scope.repo.clone())))
    {
        return Err(Problem::conflict(
            "The conversation changed. Reopen Assistant to see its current suggestion.",
        ));
    }
    if created {
        scope.thread = uuid::Uuid::new_v4().to_string();
    }
    let thread = scope.thread.clone();
    let result = changes::prepare(app, actor, Some(scope), plan, None)?.0;
    let expires = now + super::SESSION_DURATION;
    if created {
        threads.insert(destination, super::Conversation::new(thread, expires));
    } else if let Some(active) = threads.get_mut(&key) {
        active.expires = expires;
    }
    Ok(result)
}
