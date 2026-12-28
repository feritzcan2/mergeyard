//! The services that work comes from and results go to, besides GitHub, which
//! every project needs. What a step or an agent only uses is no integration.
//! Each one lives in its own folder and answers the questions below. Assistant
//! hears about it only while it is connected, and only then its steps and
//! settings can be planned.
//!
//! To add one, add a variant and follow the compiler. What Assistant may read
//! and change becomes a variant of its `Read` and its `Operation`.
use crate::{
    changes::{Problem, Result},
    slack::{self, brief},
    workflow::{Flow, Step, StepKind},
};
use rusqlite::Transaction;
use serde_json::Value;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Integration {
    Slack,
}
impl Integration {
    pub(crate) const ALL: [Self; 1] = [Self::Slack];

    pub(crate) fn connected() -> Vec<Self> {
        Self::ALL.into_iter().filter(|i| i.on()).collect()
    }
    /// Saved credentials decide, not the live connection. Assistant must not
    /// forget a service during a short outage.
    pub(crate) fn on(self) -> bool {
        match self {
            Self::Slack => slack::tokens().is_some(),
        }
    }
    fn name(self) -> &'static str {
        match self {
            Self::Slack => "Slack",
        }
    }
    /// Names its data for Assistant and its trigger in the templates.
    pub(crate) fn id(self) -> &'static str {
        match self {
            Self::Slack => "slack",
        }
    }
    /// What Assistant has to know to use it.
    fn guide(self) -> &'static str {
        match self {
            Self::Slack => include_str!("slack/assistant.txt"),
        }
    }
    /// How Assistant removes the steps that `guide` would explain.
    fn removal(self) -> &'static str {
        match self {
            Self::Slack => {
                r#"removeStep removes a notify step. {"kind":"trigger","entry":"","slack":true} removes what follows the approval of a Slack request."#
            }
        }
    }
    /// The views that it adds to the tool read.
    pub(crate) fn views(self) -> &'static [&'static str] {
        match self {
            Self::Slack => &["slack", "requests", "request"],
        }
    }
    /// What Assistant knows about it in a project before it reads anything.
    pub(crate) fn data(self, tx: &Transaction<'_>, repo: &str) -> rusqlite::Result<Value> {
        match self {
            Self::Slack => brief::channels(tx, repo, false),
        }
    }
    /// The one that a step cannot work without.
    fn of(step: &Step) -> Option<Self> {
        match step.kind {
            StepKind::Define | StepKind::Notify => Some(Self::Slack),
            StepKind::Read
            | StepKind::Condition
            | StepKind::Parallel
            | StepKind::Deployment
            | StepKind::Write
            | StepKind::Command
            | StepKind::Approval
            | StepKind::Wait
            | StepKind::Proposal => None,
        }
    }
    pub(crate) fn require(self) -> Result<()> {
        if self.on() {
            return Ok(());
        }
        Err(Problem::invalid(format!(
            "{} is not connected. Connect it under Integrations first.",
            self.name()
        )))
    }
}

/// The part of Assistant's instructions about the integrations. The people of
/// a project still see the steps of a service that was disconnected, so
/// Assistant learns how to explain and remove them.
pub(crate) fn instructions(on: &[Integration], flow: Option<&Flow>) -> String {
    let mut text = String::new();
    for i in Integration::ALL {
        if on.contains(&i) {
            text.push_str(&format!("\n\n{}", i.guide().trim_end()));
        } else if flow.is_some_and(|f| f.steps.iter().any(|s| Integration::of(s) == Some(i))) {
            text.push_str(&format!(
                "\n\n{name}\n{name} is not connected, but this workflow still has steps that need it. They cannot work until someone connects it under Integrations. Add no such steps. {}",
                i.removal(),
                name = i.name(),
            ));
        }
    }
    text
}

/// A change cannot add a step of a service that is not connected. The steps
/// that a workflow already has stay, and everything around them can change.
pub(crate) fn check(flow: &Flow, before: Option<&Flow>) -> Result<()> {
    for step in &flow.steps {
        let kept = || {
            before
                .and_then(|f| f.steps.iter().find(|s| s.id == step.id))
                .is_some_and(|s| s.kind == step.kind)
        };
        if let Some(i) = Integration::of(step)
            && !i.on()
            && !kept()
        {
            return Err(Problem::invalid(format!(
                "“{}” needs {name}, which is not connected. Connect {name} under Integrations → {name} first.",
                step.name,
                name = i.name(),
            )));
        }
    }
    Ok(())
}
