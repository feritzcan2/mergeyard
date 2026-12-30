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
    jira,
    review::{Issue, STORAGE},
    slack::{self, brief},
    store::{Job, Store},
    tasks::{self, Role},
    workflow::{
        Flow, Step, StepKind, progress,
        triggers::{self, Trigger},
    },
};
use axum::http::StatusCode;
use reqwest::Client;
use rusqlite::{Connection, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Integration {
    Slack,
    Jira,
}
impl Integration {
    pub(crate) const ALL: [Self; 2] = [Self::Slack, Self::Jira];

    pub(crate) fn connected() -> Vec<Self> {
        Self::ALL.into_iter().filter(|i| i.on()).collect()
    }
    /// Saved credentials decide, not the live connection. Assistant must not
    /// forget a service during a short outage.
    pub(crate) fn on(self) -> bool {
        match self {
            Self::Slack => slack::tokens().is_some(),
            Self::Jira => jira::account().is_some(),
        }
    }
    fn name(self) -> &'static str {
        match self {
            Self::Slack => "Slack",
            Self::Jira => "Jira",
        }
    }
    /// Names its data for Assistant, its trigger, its requests and its recipients.
    pub(crate) fn id(self) -> &'static str {
        match self {
            Self::Slack => "slack",
            Self::Jira => "jira",
        }
    }
    /// What Assistant has to know to use it.
    fn guide(self) -> &'static str {
        match self {
            Self::Slack => include_str!("slack/assistant.txt"),
            Self::Jira => include_str!("jira/assistant.txt"),
        }
    }
    /// How Assistant removes the steps that `guide` would explain.
    fn removal(self) -> &'static str {
        match self {
            Self::Slack => {
                r#"removeStep removes a notify step. removeTrigger with the ID of the Slack trigger removes what follows the approval of a Slack request. An approval with a recipient still waits for an answer in the app, and its recipient null asks only there."#
            }
            Self::Jira => {
                r#"removeTrigger with the ID of the Jira trigger removes it, together with the steps that nothing else starts."#
            }
        }
    }
    /// The views that it adds to the tool read.
    pub(crate) fn views(self) -> &'static [&'static str] {
        match self {
            Self::Slack => &["slack", "requests", "request"],
            Self::Jira => &["jira"],
        }
    }
    /// What Assistant knows about it in a project before it reads anything.
    pub(crate) fn data(self, tx: &Transaction<'_>, repo: &str) -> rusqlite::Result<Value> {
        match self {
            Self::Slack => brief::channels(tx, repo, false),
            Self::Jira => Ok(json!({"site":jira::account().map(|a| a.site)})),
        }
    }
    /// Its data and its trigger use this name, and so do requests and recipients.
    pub(crate) fn named(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|i| i.id() == id)
    }
    /// Whether people settle a request there before its work starts.
    pub(crate) fn converses(self) -> bool {
        match self {
            Self::Slack => true,
            Self::Jira => false,
        }
    }
    /// Without a review on GitHub, a report goes to the people of the request.
    pub(crate) fn publish(self, tx: &Transaction<'_>, job: &Job) -> rusqlite::Result<()> {
        match self {
            Self::Slack => slack::progress::publish(tx, job),
            Self::Jira => Ok(()),
        }
    }
    /// The part of a task that belongs to it, for the page of the task. Who
    /// only watches does not see where people talk.
    fn section(self, db: &Connection, task: i64, admin: bool) -> rusqlite::Result<Vec<Value>> {
        match self {
            Self::Slack if admin => slack::threads::section(db, task),
            Self::Slack => Ok(Vec::new()),
            Self::Jira => jira::watch::section(db, task),
        }
    }
    /// The one that a step cannot work without. A message without a recipient
    /// goes to the conversation of the request or to the author of the pull
    /// request, and only Slack has either.
    fn of(step: &Step) -> Option<Self> {
        match step.kind {
            StepKind::Define => Some(Self::Slack),
            StepKind::Notify => Some(
                step.recipient
                    .as_ref()
                    .map_or(Self::Slack, Recipient::integration),
            ),
            // Without one, it is answered in the app.
            StepKind::Approval => step.recipient.as_ref().map(Recipient::integration),
            StepKind::Read
            | StepKind::Condition
            | StepKind::Parallel
            | StepKind::Deployment
            | StepKind::Write
            | StepKind::Command
            | StepKind::Wait => None,
        }
    }
    fn missing(self, what: &str) -> Problem {
        Problem::invalid(format!(
            "{what} needs {name}, which is not connected. Connect {name} under Integrations → {name} first.",
            name = self.name(),
        ))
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
        } else if flow.is_some_and(|f| {
            f.steps.iter().any(|s| Integration::of(s) == Some(i))
                || f.triggers.iter().any(|t| t.integration() == Some(i))
        }) {
            text.push_str(&format!(
                "\n\n{name}\n{name} is not connected, but this workflow still has steps or a trigger that need it. They cannot work until someone connects it under Integrations. Add no such steps. {}",
                i.removal(),
                name = i.name(),
            ));
        }
    }
    text
}

/// A change cannot add a step or a trigger of a service that is not
/// connected, and it cannot choose a recipient there. What a workflow already
/// has stays, and everything around it can change.
pub(crate) fn check(flow: &Flow, before: Option<&Flow>) -> Result<()> {
    for step in &flow.steps {
        check_step(
            step,
            before.and_then(|f| f.steps.iter().find(|s| s.id == step.id)),
        )?;
    }
    for i in flow.triggers.iter().filter_map(Trigger::integration) {
        let kept = before.is_some_and(|f| f.triggers.iter().any(|t| t.integration() == Some(i)));
        if !kept && !i.on() {
            return Err(i.missing("This trigger"));
        }
    }
    Ok(())
}
fn check_step(step: &Step, before: Option<&Step>) -> Result<()> {
    let kept = before.is_some_and(|s| {
        s.kind == step.kind && (step.recipient.is_none() || s.recipient == step.recipient)
    });
    match Integration::of(step) {
        Some(i) if !kept && !i.on() => Err(i.missing(&format!("“{}”", step.name))),
        _ => Ok(()),
    }
}

/// Where a message goes, resolved by the server from the name that somebody gave.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "integration", rename_all = "lowercase")]
pub enum Recipient {
    Slack(slack::notify::To),
}
impl Recipient {
    pub(crate) fn integration(&self) -> Integration {
        match self {
            Self::Slack(_) => Integration::Slack,
        }
    }
    pub(crate) fn name(&self) -> &str {
        match self {
            Self::Slack(r) => r.name(),
        }
    }
    pub(crate) fn valid(&self) -> bool {
        match self {
            Self::Slack(r) => r.valid(),
        }
    }
    /// Whether it is one person, who can answer a question alone.
    pub(crate) fn person(&self) -> bool {
        match self {
            Self::Slack(r) => r.person(),
        }
    }
    /// The names stand for whoever has the role in the task when the step runs.
    fn role(name: &str) -> Option<Role> {
        [Role::Owner, Role::Developer]
            .into_iter()
            .find(|role| role.word().eq_ignore_ascii_case(name.trim()))
    }
    /// Finds the one with this name, or returns a question.
    pub(crate) async fn find(name: &str) -> Result<std::result::Result<Self, String>> {
        if let Some(role) = Self::role(name) {
            return Ok(Ok(Self::Slack(slack::notify::To::Role { role })));
        }
        Ok(slack::edit::message_recipient(name)
            .await?
            .map(|to| Self::Slack(slack::notify::To::Place(to))))
    }
}

/// What each service keeps about a task, in the order of the page.
pub(crate) fn sections(db: &Connection, task: i64, admin: bool) -> rusqlite::Result<Vec<Value>> {
    let mut all = vec![("GitHub", tasks::github(db, task)?)];
    for i in Integration::ALL {
        all.push((i.name(), i.section(db, task, admin)?));
    }
    all.retain(|(_, facts)| !facts.is_empty());
    Ok(all
        .into_iter()
        .map(|(name, facts)| json!({"name":name,"facts":facts}))
        .collect())
}
/// A role of a task or an account behind it changed.
pub(crate) fn people_changed(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    slack::questions::renew(tx)
}

/// Sends the message of a step.
pub(crate) async fn deliver(
    client: &Client,
    db: &Store,
    job: &Job,
    pr: &Value,
    step: &Step,
) -> std::result::Result<(String, bool), Issue> {
    let recipient = step.recipient.as_ref().map(|Recipient::Slack(r)| r);
    let mut parts = db
        .news(job.id, step)
        .map_err(crate::workflow::inputs::input_error)?;
    parts.insert(0, step.instructions.trim().to_owned());
    parts.retain(|part| !part.is_empty());
    let text = progress::cut(&parts.join("\n\n"));
    slack::notify::deliver(client, db, job, pr, &text, recipient).await
}
/// Asks the recipient of an approval step, which waits for the answer.
pub(crate) fn ask(tx: &Transaction<'_>, run: i64, step: &Step) -> rusqlite::Result<()> {
    match &step.recipient {
        Some(Recipient::Slack(to)) => slack::questions::ask(tx, run, to, &step.instructions),
        None => Ok(()),
    }
}
/// The work on a request begins with this run.
pub(crate) fn started(
    tx: &Transaction<'_>,
    request: i64,
    run: i64,
    repo: &str,
) -> rusqlite::Result<()> {
    match triggers::origin(tx, request)? {
        Some(Integration::Jira) => jira::comments::started(tx, request, run, repo),
        // The thread shows it under the approval.
        Some(Integration::Slack) | None => Ok(()),
    }
}
/// Tells the people of a request something where they asked for it.
pub(crate) fn say(
    tx: &Transaction<'_>,
    request: i64,
    kind: &str,
    body: &str,
) -> rusqlite::Result<()> {
    match triggers::origin(tx, request)? {
        Some(from) => progress::add(tx, from, request, None, kind, body),
        None => Ok(()),
    }
}
/// Marks messages that were on their way when the server stopped. Nobody
/// knows whether they arrived, so none is sent again by itself.
pub(crate) fn uncertain(db: &Connection, run: Option<i64>) -> rusqlite::Result<()> {
    slack::notify::uncertain(db, run)
}
/// Looks for an uncertain message in its service.
pub(crate) async fn lookup(db: &Store, run: i64, resend: bool) -> StatusCode {
    slack::notify::lookup(db, run, resend).await
}
/// A message waits while its service is not connected, and other work goes on.
pub(crate) fn wait(db: &Store, job: &Job, i: Integration) -> Issue {
    let save = || -> rusqlite::Result<()> {
        let mut conn = db.0.lock().unwrap();
        let tx = conn.transaction()?;
        // `resume` wakes it. The hour is for the case that nothing does.
        tx.execute(
            "INSERT INTO checks(run,due,deadline) VALUES(?1,unixepoch()+3600,unixepoch()+3600)
             ON CONFLICT(run) DO UPDATE SET due=excluded.due",
            [job.id],
        )?;
        tx.execute(
            "UPDATE runs SET state='Waiting',updated=unixepoch(),result=?
             WHERE id=? AND state='Reviewing'",
            params![
                format!(
                    "Waits for {name}, which is not connected. Connect it under Integrations → {name}.",
                    name = i.name()
                ),
                job.id
            ],
        )?;
        tx.commit()
    };
    match save() {
        Ok(()) => ("waiting", "The service of this message is not connected."),
        Err(_) => STORAGE,
    }
}
/// Waiting messages look again whether their service is connected.
pub(crate) fn resume(db: &Connection) -> rusqlite::Result<()> {
    slack::people::wake(db)
}
