//! Project operations share the existing handlers' transaction bodies.
//! Preview rolls back, so workers cannot observe or claim a prospective job.
use super::intent;
use crate::{
    assignments::Assignment,
    changes::{Field, Impact, Problem, Result},
    computers::ways::Suggestion,
    projects::Project,
    publication::Policy,
    runner::outside,
    store::{Store, Trial},
    workflow::{self, StepTrial},
};
use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};

/// What a person approves with every start of automation.
pub(super) const WRITES: &str = "Coding agents push and open pull requests, reviews are posted on GitHub, and messages go to Slack. Each push can start repository CI with access to secrets. A second installation could duplicate these actions.";

/// How the automation of a project stands, in words. A project that never
/// chose starts with its first workflow.
pub(super) fn automation(chosen: Option<bool>, saved: bool) -> &'static str {
    match chosen {
        Some(true) => "on",
        None if !saved => "starts with the first workflow",
        _ => "off",
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum Operation {
    Automation {
        watch: bool,
    },
    Developers {
        #[serde(default)]
        add: Vec<String>,
        #[serde(default)]
        remove: Vec<String>,
        #[serde(default)]
        clear: bool,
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
    /// How the jobs of the project run.
    RunsIn(Suggestion),
    /// Work on the computer itself, outside of where the jobs run.
    Outside {
        plan: String,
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
        if let Some(data) = workflow::triggers::source(tx, -number)? {
            text.push_str(&format!(
                " · {}",
                data["triggerId"].as_str().unwrap_or_default()
            ));
        } else {
            text.push_str(&format!(" · Slack request #{}", -number));
        }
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

    /// What begins once the change is saved. `reviewed` is what the approval
    /// depends on, such as the computer.
    pub(crate) fn follow(
        &self,
        db: &Store,
        repo: &str,
        device: &str,
        reviewed: &[String],
    ) -> Result<()> {
        match self {
            Self::RunsIn(suggestion) => suggestion.start(db, repo),
            Self::Outside { plan } => outside::begin(db, repo, plan, device, reviewed)?,
            _ => {}
        }
        Ok(())
    }

    /// Returns only an audit target and revision. No question, script or reply
    /// is copied into the audit log.
    pub fn stage(
        &mut self,
        tx: &Transaction<'_>,
        repo: &str,
        impact: &mut Impact,
    ) -> Result<(String, Option<i64>)> {
        let version = match self {
            Self::Slack(edit) => return Ok((edit.stage(tx, repo, impact)?, None)),
            Self::RunsIn(suggestion) => {
                let (_, changes) = suggestion.resolve(tx, repo)?;
                impact.note("Changes how every job of this project runs.");
                impact.warnings.push("MergeYard tests these settings first. New jobs use them once the test passes. If it fails, the earlier settings stay.".into());
                for change in changes {
                    impact.warnings.extend(change.about);
                    impact.fields.push(Field {
                        label: change.name,
                        before: Some(change.before),
                        after: Some(change.after),
                    });
                }
                None
            }
            Self::Outside { plan } => {
                let plan = plan.trim();
                if plan.is_empty() || plan.chars().count() > 4000 {
                    return Err(Problem::invalid("plan is a text of 1 to 4000 characters."));
                }
                if outside::way(tx, repo, None)?.is_none() {
                    return Err(Problem::conflict(
                        "Work on the computer itself is not possible here. Either the jobs of this project already run directly on it, or the project's Runtime does not allow it, or the computer is offline.",
                    ));
                }
                let (id, name): (String, String) = tx.query_row(
                    "SELECT id,name FROM computers WHERE id=?",
                    [crate::computers::ways::computer(tx, repo)?],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                // The approval is for this computer and no other.
                impact.dependencies.push(id);
                impact.fields.push(Field {
                    label: "Computer".into(),
                    before: None,
                    after: Some(name),
                });
                impact.alone("Assistant works directly on the project's computer, once.");
                impact.warnings.push("It uses the account of that computer's user and can reach their files, keys and sign-ins there. No job starts on the computer until it is done.".into());
                impact.fields.push(Field {
                    label: "Plan".into(),
                    before: None,
                    after: Some(plan.into()),
                });
                None
            }
            Self::Automation { watch } => {
                let watch = *watch;
                let (chosen,revision,saved)=tx.query_row("SELECT a.enabled,coalesce(a.version,0),EXISTS(SELECT 1 FROM workflows WHERE repo=p.repo) FROM projects p LEFT JOIN policies a USING(repo) WHERE p.repo=?",[repo],
                    |r|Ok((r.get::<_,Option<bool>>(0)?,r.get::<_,i64>(1)?,r.get::<_,bool>(2)?)))?;
                // A project that never chose starts with its first workflow.
                // Before that, only a choice of manual work changes anything.
                if chosen == Some(watch) || (chosen.is_none() && !watch && saved) {
                    return Err(invalid());
                }
                let policy = Policy {
                    repo: repo.into(),
                    watch,
                };
                let active=tx.prepare("SELECT id FROM runs WHERE repo=? AND id IN (SELECT run FROM automatic) AND (?=0 OR id NOT IN(SELECT run FROM merged)) AND state IN ('Queued','Preparing','Reviewing','Awaiting approval','Waiting','Trial ready') ORDER BY id")?
                    .query_map(params![repo,watch], |r|r.get::<_,i64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
                if !Store::policy_in(tx, &policy).map_err(Problem::into_invalid)? {
                    return Err(Problem::conflict(
                        "Save a workflow first. Automation starts with it.",
                    ));
                }
                if !active.is_empty() {
                    impact.alone("Supersedes active automation runs.");
                    impact.warnings.push(format!(
                        "Changing automation supersedes the following runs: {active:?}."
                    ));
                }
                if watch && !saved {
                    impact
                        .warnings
                        .push("Automation will start with the first workflow.".into());
                } else if watch {
                    // A step that writes was approved alone when it was added.
                    impact.warnings.push("Monitoring will process new commits and merges. The initial scan skips existing PR heads.".into());
                    impact.warnings.push(WRITES.into())
                } else if chosen == Some(true) {
                    impact.note("Stops project monitoring.");
                } else {
                    impact.warnings.push(
                        "Automation stays off. The first workflow will not start by itself.".into(),
                    )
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
                    impact.note("Allows more developers to trigger automation.");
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
            Self::StepTrial { number, step } => {
                impact.alone("Runs a workflow step on a pull request.");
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
                impact.warnings.push(format!("Try {} on PR #{}. The step may use the project's computer or integrations. No publication or workflow advancement.",s.name,number));
                let id = Store::trial_step_in(
                    tx,
                    StepTrial {
                        trial,
                        version,
                        step: s.id.clone(),
                        approve: true,
                    },
                )?
                .ok_or_else(missing)?;
                return Ok((format!("run:{id}"), Some(version)));
            }
            Self::Assignment { number, question } => {
                impact.alone("Starts a separate task.");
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
                impact.warnings.push(format!("An agent answers this question about PR #{number} on the project's computer. It changes nothing on GitHub."));
                let id = Store::assign_in(tx, &task)?.ok_or_else(missing)?;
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
                    impact.alone("Cancels a run.");
                    impact.warnings.push(format!(
                        "Cancel run #{id} ({state}). Its remaining steps will not run."
                    ));
                    Store::cancel_in(tx, id)?
                } else {
                    impact.alone("Retries a run.");
                    let original = workflow.map_or_else(
                        || "its original settings".to_owned(),
                        |v| format!("the original workflow v{v}"),
                    );
                    impact.warnings.push(format!("Retry run #{id} ({state}) under {original}. An automatic workflow can continue to publication."));
                    Store::decide_in(
                        tx,
                        id,
                        if assignment {
                            "retry-assignment"
                        } else {
                            "resume"
                        },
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
