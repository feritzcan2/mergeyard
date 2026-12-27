//! A plan contains only server-resolved changes. Its first group is the
//! complete authority of one opaque approval ID. Later groups have no IDs.
use super::{Change, Impact, Result, Scope, agents};
use rusqlite::Transaction;
use serde::Serialize;
use std::collections::{HashSet, VecDeque};

#[derive(Clone, Serialize)]
pub(crate) struct Item {
    pub title: String,
    pub change: Change,
    pub impact: Impact,
    #[serde(skip)]
    pub reworded: bool,
    #[serde(skip)]
    model: Option<String>,
}

impl Item {
    pub fn new(title: String, change: Change, reworded: bool) -> Self {
        Self {
            title,
            change,
            reworded,
            impact: Impact::default(),
            model: None,
        }
    }

    // Validate untrusted fields before allocating a persistent identifier.
    // Replayed items have already been resolved and never pass through JSON.
    pub fn resolve(&mut self, tx: &Transaction<'_>) -> Result<()> {
        self.change.check_fields()?;
        if let Change::Agent(edit) = &mut self.change {
            self.model = edit.changed_model(tx)?;
            if edit.id.is_none() {
                edit.id = Some(uuid::Uuid::new_v4().to_string());
            }
        }
        Ok(())
    }

    pub fn stage(&mut self, tx: &Transaction<'_>, scope: Option<&Scope>) -> Result<Impact> {
        let mut impact = Impact::default();
        self.change.stage(tx, scope, &mut impact)?;
        if let Some(scope) = scope {
            if let Some(reason) = impact.reason
                && impact.warnings.is_empty()
            {
                impact.warnings.push(reason.into());
            }
            if self.reworded {
                impact.warnings.push("The assistant drafted or reworded text. Read the full instructions, question or script before applying.".into());
            }
            if scope.read_diagnostics {
                impact.warnings.push("Assistant read untrusted run or problem details. Check that each proposed change matches your request before approving.".into());
            }
        }
        Ok(impact)
    }
}

#[derive(Clone, Serialize)]
pub(crate) struct Group {
    reason: Option<&'static str>,
    pub items: Vec<Item>,
}

impl Group {
    pub fn title(&self) -> String {
        self.items
            .iter()
            .map(|i| i.title.as_str())
            .collect::<Vec<_>>()
            .join(" + ")
    }

    pub fn needs_acknowledgement(&self) -> bool {
        self.items.len() > 1
            || self.reason.is_some()
            || self.items.iter().any(|i| !i.impact.warnings.is_empty())
    }

    // Keep individual lists and effects on each item. The review header
    // summarizes only this approval and counts active runs once per project.
    pub fn impact(&self) -> Impact {
        if let [only] = self.items.as_slice() {
            return only.impact.clone();
        }
        let merge = |to: &mut Vec<String>, from: &[String]| {
            for name in from {
                if !to.contains(name) {
                    to.push(name.clone());
                }
            }
        };
        let mut summary = Impact::default();
        for item in &self.items {
            let impact = &item.impact;
            // Cross-project propagation always has a dedicated approval.
            // A combined group can therefore touch at most one project.
            for project in &impact.projects {
                if let Some(known) = summary.projects.iter_mut().find(|p| p.repo == project.repo) {
                    known.version = project.version;
                    merge(&mut known.steps, &project.steps);
                    merge(&mut known.trials, &project.trials);
                } else {
                    summary.projects.push(project.clone());
                    summary.active += impact.active;
                }
            }
            merge(&mut summary.profiles, &impact.profiles);
            merge(&mut summary.warnings, &impact.warnings);
        }
        summary
    }
}

#[derive(Clone, Default)]
pub(crate) struct Plan {
    pub groups: VecDeque<Group>,
    pub approved: usize,
}

impl Plan {
    pub fn push(&mut self, item: Item) {
        let reason = item.impact.reason;
        if reason.is_none()
            && let Some(group) = self.groups.back_mut().filter(|g| g.reason.is_none())
        {
            group.items.push(item);
        } else {
            self.groups.push_back(Group {
                reason,
                items: vec![item],
            });
        }
    }

    pub fn items(&self) -> impl Iterator<Item = &Item> {
        self.groups.iter().flat_map(|group| &group.items)
    }

    pub fn workflow(&self) -> Option<&Change> {
        self.items()
            .map(|i| &i.change)
            .find(|c| matches!(c, Change::Workflow { .. }))
    }

    pub fn created(&self) -> Option<&str> {
        match &self.groups.front()?.items.first()?.change {
            Change::CreateProject { name, .. } => Some(name),
            _ => None,
        }
    }
}

// Only model IDs and the explicitly named project leave the approval lock.
// Never hold a SQLite transaction open across a provider request.
#[derive(Default)]
pub(crate) struct Checks {
    models: Vec<(usize, String)>,
    count: usize,
    repo: Option<String>,
    slack: Vec<(usize, crate::slack::Check)>,
}

impl Checks {
    pub fn from_items<'a>(items: impl Iterator<Item = &'a Item>) -> Self {
        let mut checks = Self::default();
        let mut seen = HashSet::new();
        for item in items {
            checks.count += 1;
            if let Some(model) = &item.model
                && seen.insert(model)
            {
                checks.models.push((checks.count, model.clone()));
            }
            if let Change::Project { operation, .. } = &item.change
                && let Some(check) = operation.slack_check()
            {
                checks.slack.push((checks.count, check.clone()));
            }
            if let Change::CreateProject { name } = &item.change {
                checks.repo = Some(name.clone());
            }
        }
        checks
    }

    /// Slack is only asked, and a channel only joined, for an approved group.
    pub async fn verify(self, approved: bool) -> Result<Verification> {
        for (index, model) in self.models {
            agents::check_model(&model)
                .await
                .map_err(|e| e.edit(index, self.count))?;
        }
        let unverified = match self.repo {
            Some(repo) => !crate::assistant::workspace::visible(&repo).await,
            None => false,
        };
        let mut names = Vec::new();
        for (index, check) in self.slack.iter().filter(|_| approved) {
            names.extend(check.run().await.map_err(|e| e.edit(*index, self.count))?);
        }
        Ok(Verification { unverified, names })
    }
}

pub(crate) struct Verification {
    unverified: bool,
    pub(super) names: Vec<(String, String)>,
}
impl Verification {
    pub fn report(&self, impact: &mut Impact) {
        if self.unverified {
            impact.warnings.insert(0, "GitHub access could not be verified. Check the name and read connection before enabling monitoring.".into());
        }
    }
}
