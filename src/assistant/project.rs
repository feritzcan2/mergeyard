//! Project operations share the existing handlers' transaction bodies.
//! Preview rolls back, so workers cannot observe or claim a prospective job.
use super::intent;
use crate::{
    assignments::Assignment,
    changes::{Field, Impact, Problem, Result},
    projects::{self, DraftPolicy, Project, PushMode},
    publication::Policy,
    runner::Request,
    store::{Store, Trial},
    subscriptions::Binding,
    workflow::{self, StepTrial},
};
use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};

#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum Operation {
    Automation {
        watch: Option<bool>,
        publish: Option<bool>,
    },
    Developers {
        #[serde(default)]
        add: Vec<String>,
        #[serde(default)]
        remove: Vec<String>,
        #[serde(default)]
        clear: bool,
    },
    DraftAccess {
        #[serde(default)]
        all: bool,
        #[serde(default)]
        add: Vec<String>,
        #[serde(default)]
        remove: Vec<String>,
        #[serde(default)]
        clear: bool,
        #[serde(default, rename = "autoPublish")]
        auto_publish: Option<bool>,
        #[serde(default, rename = "branchPush")]
        branch_push: Option<PushMode>,
        #[serde(default, rename = "actionsFiles")]
        actions_files: Option<bool>,
    },
    RunnerLimit {
        max: u32,
    },
    SetupRunner {},
    PrepareEnvironment {
        #[serde(default)]
        note: String,
    },
    StepTrial {
        #[serde(default)]
        number: u32,
        step: String,
    },
    Assignment {
        #[serde(default)]
        number: u32,
        question: String,
    },
    CancelRun {
        #[serde(default)]
        id: i64,
    },
    RetryRun {
        #[serde(default)]
        id: i64,
    },
    #[serde(untagged)]
    Slack(crate::slack::edit::Edit),
}

fn missing() -> Problem {
    Problem::conflict(
        "This operation is unavailable in the selected project. Refresh and check its current state.",
    )
}
fn invalid() -> Problem {
    Problem::invalid("Check the proposed project settings or job parameters.")
}
// An explicit selection is resolved locally. Keep the provider from guessing
// a neighbouring run, and recheck the project when reading the result.
#[derive(Clone, Copy)]
pub(super) struct SelectedRun {
    id: i64,
    number: i64,
}

pub(super) fn select_run(tx: &Transaction<'_>, repo: &str, id: i64) -> Result<SelectedRun> {
    tx.query_row(
        "SELECT number FROM runs WHERE repo=? AND id=?",
        params![repo, id],
        |r| {
            Ok(SelectedRun {
                id,
                number: r.get(0)?,
            })
        },
    )
    .optional()?
    .ok_or_else(missing)
}

pub(super) fn describe_run(
    tx: &Transaction<'_>,
    repo: &str,
    selected: Option<SelectedRun>,
) -> Result<String> {
    let id = selected.ok_or_else(no_run)?.id;
    let (state, number, sha, version, result) = tx
        .query_row(
            "SELECT state, number, substr(sha,1,8), workflow, coalesce(result,'')
           FROM runs r LEFT JOIN bindings b ON b.run=r.id
          WHERE r.id=? AND r.repo=?",
            params![id, repo],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<i64>>(3)?,
                    r.get::<_, String>(4)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(missing)?;
    let mut text = format!("Run #{id} · {state}");
    if number > 0 {
        text.push_str(&format!(" · PR #{number}"));
    } else if number < 0 {
        text.push_str(&format!(" · Slack request #{}", -number));
    }
    if let Some(sha) = sha {
        text.push_str(&format!(" · {sha}"));
    }
    if let Some(version) = version {
        text.push_str(&format!(" · Workflow v{version}"));
    }
    if let Some(step) = Store::step_in(tx, id)? {
        text.push_str(&format!(" · {}", step.name));
    }
    if !result.is_empty() {
        let (safe, _) = workflow::inputs::bounded(result, &crate::connections::secrets());
        text.push_str("\n\nRecorded result\n");
        text.push_str(&safe);
    }
    Ok(text)
}

fn no_run() -> Problem {
    Problem::invalid("Open a run and choose Discuss this run first.")
}

fn key() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn adjust(old: &[String], add: &[String], remove: &[String], clear: bool) -> Result<Vec<String>> {
    if clear && (!add.is_empty() || !remove.is_empty())
        || remove.iter().any(|v| !old.contains(v) || add.contains(v))
    {
        return Err(invalid());
    }
    let mut next = if clear {
        vec![]
    } else {
        old.iter()
            .filter(|v| !remove.contains(v))
            .cloned()
            .collect()
    };
    for v in add {
        if !next.contains(v) {
            next.push(v.clone());
        }
    }
    if next == old {
        return Err(Problem::invalid("These settings are already in effect."));
    }
    Ok(next)
}
/// Settings beside the directories. Returns whether one of them changes.
fn switch(
    tx: &Transaction<'_>,
    repo: &str,
    auto_publish: Option<bool>,
    branch_push: Option<PushMode>,
    actions_files: Option<bool>,
    impact: &mut Impact,
) -> Result<bool> {
    let mut change = |label, before: &str, after: &str| {
        impact.fields.push(Field {
            label,
            before: Some(before.into()),
            after: Some(after.into()),
        });
    };
    let mut reasons = Vec::new();
    let opens = |auto: bool| {
        if auto {
            "Opened automatically after the tests pass"
        } else {
            "Wait for approval"
        }
    };
    let now = projects::publishes_drafts(tx, repo)?;
    if let Some(next) = auto_publish.filter(|next| *next != now) {
        change("Draft PRs", opens(now), opens(next));
        if next {
            reasons.push("Draft PRs open without your approval. Each change must still pass the workflow’s tests. A new branch can start repository CI with access to secrets.");
        }
    }
    let pushes = |mode: PushMode| match mode {
        PushMode::Off => "Not allowed",
        PushMode::Ask => "Wait for approval",
        PushMode::Auto => "Pushed automatically after the tests pass",
    };
    let now = projects::push_mode(tx, repo)?;
    if let Some(next) = branch_push.filter(|next| *next != now) {
        change("Pushes to pull request branches", pushes(now), pushes(next));
        match next {
            PushMode::Off => (),
            PushMode::Ask => reasons.push("Tested changes can be pushed to a pull request’s own branch after your approval. One pull request receives at most 3 fixes."),
            PushMode::Auto => reasons.push("Tested changes are pushed to a pull request’s own branch without your approval. Each push can start repository CI with access to secrets. One pull request receives at most 3 fixes."),
        }
    }
    let files = |allowed: bool| {
        if allowed {
            "Agents may change them"
        } else {
            "Protected"
        }
    };
    let now = projects::allows_automation(tx, repo)?;
    if let Some(next) = actions_files.filter(|next| *next != now) {
        change("GitHub Actions files", files(now), files(next));
        if next {
            reasons.push(
                "Agents may change GitHub Actions files. These files can use repository secrets.",
            );
        }
    }
    let changed = !impact.fields.is_empty();
    if !reasons.is_empty() {
        impact.separate("Expands what may happen to tested code changes.");
        impact
            .warnings
            .extend(reasons.into_iter().map(str::to_owned));
    }
    Ok(changed)
}
impl Operation {
    pub(super) fn bind_run(&mut self, selected: Option<SelectedRun>) -> Result<()> {
        if let Self::StepTrial { number, .. } | Self::Assignment { number, .. } = self {
            if *number == 0 {
                *number = selected
                    .map(|target| target.number)
                    .and_then(|n| u32::try_from(n).ok())
                    .filter(|n| *n > 0)
                    .ok_or_else(|| {
                        Problem::invalid("Select a run with a pull request or specify a PR number.")
                    })?;
            }
            if selected.is_some_and(|target| target.number != i64::from(*number)) {
                return Err(Problem::invalid(
                    "The requested PR differs from the selected run. Clear the selection to change PRs.",
                ));
            }
        }
        if let Self::CancelRun { id } | Self::RetryRun { id } = self {
            if *id == 0 {
                *id = selected.ok_or_else(no_run)?.id;
            }
            if selected.is_some_and(|target| target.id != *id) {
                return Err(Problem::invalid(
                    "The run in the suggestion differs from the selected run. Clear the selection to target a different run.",
                ));
            }
        }
        Ok(())
    }

    pub(crate) fn slack_check(&self) -> Option<&crate::slack::Check> {
        match self {
            Self::Slack(edit) => edit.check(),
            _ => None,
        }
    }

    /// Returns only an audit target and revision. No question, script or reply
    /// is copied into the audit log.
    pub fn stage(
        &mut self,
        tx: &Transaction<'_>,
        repo: &str,
        impact: &mut Impact,
        selected: Option<&Binding>,
    ) -> Result<(String, Option<i64>)> {
        let request = |account: &Binding| -> Result<String> {
            if !account.available(tx, account.owner()) {
                return Err(Problem::conflict(
                    "Your selected account changed. Check Personal subscriptions, then ask again.",
                ));
            }
            Ok(account.describe())
        };
        let version = match self {
            Self::Slack(edit) => return Ok((edit.stage(tx, repo, impact)?, None)),
            Self::Automation { watch, publish } => {
                let (enabled,live,revision)=tx.query_row("SELECT coalesce(a.enabled,0),p.publish,coalesce(a.version,0) FROM projects p LEFT JOIN policies a USING(repo) WHERE p.repo=?",[repo],
                    |r|Ok((r.get::<_,bool>(0)?,r.get::<_,bool>(1)?,r.get::<_,i64>(2)?)))?;
                let watch = watch.unwrap_or(enabled);
                let publish = publish.unwrap_or(watch && live);
                if (publish && !watch) || (watch == enabled && live == publish) {
                    return Err(invalid());
                }
                let policy = Policy {
                    repo: repo.into(),
                    watch,
                    publish,
                };
                let active=tx.prepare("SELECT id FROM runs WHERE repo=? AND id IN (SELECT run FROM automatic) AND (?=0 OR id NOT IN(SELECT run FROM merged)) AND state IN ('Queued','Preparing','Reviewing','Awaiting approval','Waiting','Trial ready') ORDER BY id")?
                    .query_map(params![repo,watch], |r|r.get::<_,i64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
                if !Store::policy_in(tx, &policy).map_err(Problem::into_invalid)? {
                    return Err(Problem::conflict(
                        "Save a workflow before enabling monitoring.",
                    ));
                }
                if !active.is_empty() {
                    impact.separate("Supersedes active automation runs.");
                    impact.warnings.push(format!(
                        "Changing automation supersedes the following runs: {active:?}."
                    ));
                }
                if watch && !enabled {
                    impact.warnings.push("Monitoring will process new commits and merges. The initial scan skips existing PR heads.".into())
                }
                if publish && !live {
                    impact.separate("Enables external publication.");
                    impact.warnings.push("Enables GitHub and Slack delivery. A second installation could duplicate these actions.".into())
                }
                if !watch {
                    impact.separate("Stops project monitoring.");
                }
                Some(revision + 1)
            }
            Self::Developers { add, remove, clear } => {
                let (revision,old)=tx.query_row("SELECT revision,excluded FROM scopes WHERE repo=? ORDER BY revision DESC LIMIT 1",[repo],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?))).optional()?.unwrap_or((1,String::new()));
                let names: Vec<_> = old
                    .split(',')
                    .filter(|v| !v.is_empty())
                    .map(str::to_owned)
                    .collect();
                let lower = |items: &[String]| {
                    items
                        .iter()
                        .map(|s| s.to_ascii_lowercase())
                        .collect::<Vec<_>>()
                };
                let excluded = adjust(&names, &lower(add), &lower(remove), *clear)?;
                impact.lists = Some([names, excluded.clone()]);
                let p = Project {
                    repo: repo.into(),
                    revision,
                    excluded: excluded.clone(),
                };
                if revision < 1 || !p.valid() {
                    return Err(invalid());
                }
                let enabled: Vec<_> = old
                    .split(',')
                    .filter(|v| {
                        !v.is_empty() && !excluded.iter().any(|e| e.eq_ignore_ascii_case(v))
                    })
                    .collect();
                if !enabled.is_empty() {
                    impact.separate("Allows more developers to trigger automation.");
                    impact.warnings.push(format!(
                        "New PR activity from {} can trigger automation again.",
                        enabled.join(", ")
                    ));
                }
                if !Store::save_project_in(tx, &p)? {
                    return Err(missing());
                }
                Some(revision + 1)
            }
            Self::DraftAccess {
                all,
                add,
                remove,
                clear,
                auto_publish,
                branch_push,
                actions_files,
            } => {
                let switches = switch(
                    tx,
                    repo,
                    *auto_publish,
                    *branch_push,
                    *actions_files,
                    impact,
                )?;
                let directories = *all || *clear || !add.is_empty() || !remove.is_empty();
                let (version, raw) = tx
                    .query_row(
                        "SELECT version,paths FROM draft_policy WHERE repo=?",
                        [repo],
                        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?)),
                    )
                    .optional()?
                    .unwrap_or((0, None));
                let old = raw
                    .as_deref()
                    .map(serde_json::from_str::<Vec<String>>)
                    .transpose()
                    .map_err(|_| missing())?;
                if !directories && !switches {
                    return Err(Problem::invalid("These settings are already in effect."));
                }
                if directories
                    && ((*all
                        && (*clear || old.is_none() || !add.is_empty() || !remove.is_empty()))
                        || (old.is_none() && (!*clear || !add.is_empty() || !remove.is_empty())))
                {
                    return Err(Problem::invalid(
                        "Clear unrestricted access before adding individual directories.",
                    ));
                }
                let all = if directories { *all } else { old.is_none() };
                let paths = match &old {
                    Some(old) if !directories => old.clone(),
                    Some(old) if !all => adjust(old, add, remove, *clear)?,
                    _ => Vec::new(),
                };
                if directories {
                    let unrestricted = || vec!["All files".to_string()];
                    impact.lists = Some([
                        old.unwrap_or_else(unrestricted),
                        if all { unrestricted() } else { paths.clone() },
                    ]);
                }
                let policy = DraftPolicy {
                    repo: repo.into(),
                    version,
                    all,
                    paths: paths.clone(),
                    auto_publish: *auto_publish,
                    automation: *actions_files,
                    branch_push: *branch_push,
                };
                if !policy.valid() {
                    return Err(invalid());
                }
                let mut wider = directories && all;
                for path in &paths {
                    wider |= !crate::projects::allows_draft(tx, repo, path)?;
                }
                if wider {
                    impact.separate("Expands project draft access.");
                    impact.warnings.push(
                        "Expands project draft access. Existing Agent restrictions still apply."
                            .into(),
                    )
                }
                if !policy.save(tx)? {
                    return Err(missing());
                }
                workflow::refresh_draft_problem(tx, repo)?;
                if let Some(detail) = tx
                    .query_row(
                        "SELECT detail FROM problems WHERE repo=? AND code='draft-access'",
                        [repo],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()?
                {
                    impact.warnings.push(detail);
                }
                Some(version + 1)
            }
            Self::RunnerLimit { max } => {
                if !(1..=3).contains(max) {
                    return Err(invalid());
                }
                let previous = tx
                    .query_row("SELECT maximum FROM limits WHERE repo=?", [repo], |r| {
                        r.get::<_, u32>(0)
                    })
                    .optional()?
                    .unwrap_or(3);
                if previous == *max {
                    return Err(invalid());
                }
                if *max > previous {
                    impact.separate("Raises the concurrent job limit.");
                    impact.warnings.push(format!("Raises the concurrent job limit from {previous} to {max}. This can use more CPU and memory."))
                }
                Store::limit_in(tx, repo, *max)?;
                Some(tx.query_row(
                    "SELECT version FROM limit_revisions WHERE repo=?",
                    [repo],
                    |r| r.get(0),
                )?)
            }
            Self::SetupRunner {} => {
                impact.separate("Queues runner setup.");
                if tx.query_row("SELECT EXISTS(SELECT 1 FROM runs JOIN commands ON run=id WHERE repo=? AND setup=1 AND state IN ('Queued','Preparing','Reviewing'))",[repo],|r|r.get::<_,bool>(0))?{return Err(missing());}
                let current = tx
                    .query_row("SELECT vm FROM runners WHERE repo=?", [repo], |r| {
                        r.get::<_, String>(0)
                    })
                    .optional()?;
                impact.dependencies.push(current.unwrap_or_default());
                impact.warnings.push("Queues the built-in Ubuntu setup in a dedicated VM. This may download an image and install packages as root inside the VM.".into());
                let job = Request {
                    trial: Trial {
                        repo: repo.into(),
                        number: 0,
                        key: key(),
                    },
                    setup: true,
                    approve: true,
                    docker: false,
                    rebuild: false,
                };
                let id = Store::command_in(tx, job, None)?.ok_or_else(missing)?;
                return Ok((format!("run:{id}"), None));
            }
            Self::PrepareEnvironment { note } => {
                impact.separate("Runs Claude Code on the project's runner.");
                let version = tx
                    .query_row(
                        "SELECT version FROM environments WHERE repo=?",
                        [repo],
                        |r| r.get::<_, i64>(0),
                    )
                    .optional()?
                    .unwrap_or(0);
                impact.dependencies.push(format!("environment/{version}"));
                impact.warnings.push("Claude Code installs the project's tools in its VM, builds and tests the default branch and saves the scripts that worked. It uses your Claude subscription, root access inside the VM and the internet. Your repository stays unchanged.".into());
                let id = Store::prepare_in(tx, repo, note)?;
                return Ok((format!("run:{id}"), None));
            }
            Self::StepTrial { number, step } => {
                impact.separate("Runs a workflow step on a pull request.");
                let (version, flow) = intent::saved_workflow(tx, repo)?;
                let flow = flow.ok_or_else(missing)?;
                let s = &flow.steps[intent::index(&flow, step)?];
                impact.dependencies.push(format!("{version}/{}", s.id));
                let trial = Trial {
                    repo: repo.into(),
                    number: *number,
                    key: key(),
                };
                if !trial.valid() {
                    return Err(invalid());
                }
                if selected.is_some() && s.agent == workflow::StepKind::Write && !s.runs_claude() {
                    return Err(Problem::invalid(
                        "Personal requests can review a diff. Choose Server API or a Claude Code agent for a write step.",
                    ));
                }
                let configured;
                let personal = if let Some(agent) = s.personal_agent() {
                    configured = selected.and_then(|b| b.for_agent(agent));
                    configured.as_ref()
                } else {
                    selected.filter(|_| s.agent == workflow::StepKind::Read)
                };
                s.check_provider(personal)?;
                if let Some(b) = personal {
                    impact.warnings.push(format!("Try {} on PR #{} with {}. The Agent instructions and PR diff go to your personal account. No previous results, publication, workflow advancement or first-result approval.",s.name,number,request(b)?));
                } else {
                    impact.warnings.push(format!("Try {} on PR #{}. The step may use the configured provider, runner or integrations. No publication or workflow advancement.",s.name,number));
                }
                let id = Store::trial_step_in(
                    tx,
                    StepTrial {
                        trial,
                        version,
                        step: s.id.clone(),
                        approve: true,
                    },
                    personal,
                )?
                .ok_or_else(missing)?;
                return Ok((format!("run:{id}"), Some(version)));
            }
            Self::Assignment { number, question } => {
                impact.separate("Sends a separate task to a model provider.");
                let task = Assignment {
                    repo: repo.into(),
                    number: *number,
                    key: key(),
                    question: question.clone(),
                    version: None,
                    step: None,
                };
                if *number == 0 || !task.valid() {
                    return Err(invalid());
                }
                let dest = selected
                    .map(request)
                    .transpose()?
                    .unwrap_or_else(|| "the server model".to_owned());
                impact.warnings.push(format!("Sends this question and the diff of PR #{number} to {dest} as a separate read-only task."));
                let id = Store::assign_in(tx, &task, selected)?.ok_or_else(missing)?;
                return Ok((format!("run:{id}"), None));
            }
            Self::CancelRun { id } | Self::RetryRun { id } => {
                let id = *id;
                // Resolve against this repository first. Neither a forged id nor
                // a retry after the run changed may address another job.
                let (state, assignment, seq, workflow) = tx
                    .query_row(
                        "SELECT state, EXISTS(SELECT 1 FROM assignments WHERE run=r.id),
                      coalesce((SELECT max(seq) FROM events WHERE run=r.id),0), b.workflow
                     FROM runs r LEFT JOIN bindings b ON b.run=r.id WHERE id=? AND repo=?",
                        params![id, repo],
                        |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, bool>(1)?,
                                r.get::<_, i64>(2)?,
                                r.get::<_, Option<i64>>(3)?,
                            ))
                        },
                    )
                    .optional()?
                    .ok_or_else(missing)?;
                impact.dependencies.push(format!("{id}/{seq}"));
                let changed = if matches!(self, Self::CancelRun { .. }) {
                    impact.separate("Cancels a run.");
                    impact.warnings.push(format!(
                        "Cancel run #{id} ({state}). Its remaining steps will not run."
                    ));
                    Store::cancel_in(tx, id)?
                } else {
                    impact.separate("Retries a run.");
                    let original = workflow.map_or_else(
                        || "its original settings".to_owned(),
                        |v| format!("the original workflow v{v}"),
                    );
                    if let Some(saved) = Binding::read(tx, id)? {
                        if selected != Some(&saved) {
                            return Err(Problem::invalid(
                                "Only the original device, personal account and model can retry this task.",
                            ));
                        }
                        impact.warnings.push(format!("Retry personal task #{id} using {}. The question and updated PR diff will be sent again.",request(&saved)?));
                    } else {
                        if assignment && selected.is_some() {
                            return Err(Problem::invalid(
                                "This task used Server API. Choose Server API to retry it, or start a new personal task.",
                            ));
                        }
                        impact.warnings.push(format!("Retry run #{id} ({state}) under {original}. An automatic workflow can continue to publication."));
                    }
                    Store::decide_in(
                        tx,
                        id,
                        if assignment {
                            "retry-assignment"
                        } else {
                            "resume"
                        },
                        selected.map_or("", Binding::owner),
                    )?
                };
                if !changed {
                    return Err(missing());
                }
                return Ok((format!("run:{id}"), None));
            }
        };
        Ok((repo.to_owned(), version))
    }
}
