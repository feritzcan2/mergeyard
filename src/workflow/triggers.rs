//! Schedules, labeled issues and requests from an integration start work
//! without a pull request.
//! Watching and accepting the work happen together. Pinning the branch can wait.
mod branches;
mod issues;
mod schedule;

use super::Flow;
use crate::{changes::Problem, integrations::Integration, jira::watch, store::Store};
use rusqlite::{Connection, OptionalExtension, Result, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashSet};

pub(crate) use branches::work as branches;
pub(crate) use issues::poll;
pub(crate) use schedule::{clock, run_now};

pub(crate) const TABLES: &str = "
    CREATE TABLE IF NOT EXISTS trigger_watch(
        repo TEXT REFERENCES projects, id TEXT NOT NULL, config TEXT NOT NULL,
        due INTEGER, baseline TEXT, PRIMARY KEY(repo,id));
    CREATE TABLE IF NOT EXISTS request_sources(
        request INTEGER PRIMARY KEY REFERENCES requests, repo TEXT NOT NULL REFERENCES projects,
        trigger_id TEXT NOT NULL, kind TEXT NOT NULL, occurrence TEXT NOT NULL,
        snapshot TEXT NOT NULL, UNIQUE(repo,kind,occurrence));
    CREATE INDEX IF NOT EXISTS trigger_requests ON request_sources(repo,trigger_id,kind);";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "on", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum Trigger {
    Schedule {
        id: String,
        entry: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        time: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        every: Option<u16>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        days: Vec<String>,
        zone: String,
    },
    Issue {
        id: String,
        entry: String,
        label: String,
    },
    /// New commits on a branch, in a project with only a Git address.
    Branch {
        id: String,
        entry: String,
        branch: String,
    },
    /// A mention in a linked channel. The entry is the define step.
    Slack { id: String, entry: String },
    /// A label on an open issue in one project of Jira.
    Jira {
        id: String,
        entry: String,
        project: String,
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        component: Option<String>,
    },
}

pub(crate) fn interval_words(minutes: u16) -> String {
    if minutes.is_multiple_of(60) {
        let hours = minutes / 60;
        format!(
            "Every {hours} {}",
            if hours == 1 { "hour" } else { "hours" }
        )
    } else {
        format!("Every {minutes} minutes")
    }
}

impl Trigger {
    pub(crate) fn id(&self) -> &str {
        match self {
            Self::Schedule { id, .. }
            | Self::Issue { id, .. }
            | Self::Branch { id, .. }
            | Self::Slack { id, .. }
            | Self::Jira { id, .. } => id,
        }
    }
    pub(crate) fn entry(&self) -> &str {
        match self {
            Self::Schedule { entry, .. }
            | Self::Issue { entry, .. }
            | Self::Branch { entry, .. }
            | Self::Slack { entry, .. }
            | Self::Jira { entry, .. } => entry,
        }
    }
    pub(crate) fn set_entry(&mut self, step: String) {
        match self {
            Self::Issue { entry, .. }
            | Self::Schedule { entry, .. }
            | Self::Branch { entry, .. }
            | Self::Slack { entry, .. }
            | Self::Jira { entry, .. } => *entry = step,
        }
    }
    /// The integration that its work comes from.
    pub(crate) fn integration(&self) -> Option<Integration> {
        match self {
            Self::Slack { .. } => Some(Integration::Slack),
            Self::Jira { .. } => Some(Integration::Jira),
            Self::Schedule { .. } | Self::Issue { .. } | Self::Branch { .. } => None,
        }
    }
    /// Whether MergeYard itself looks for its work. Slack tells it about
    /// requests.
    pub(crate) fn watched(&self) -> bool {
        !matches!(self, Self::Slack { .. })
    }

    pub(crate) fn same_watch(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Issue { label: a, .. }, Self::Issue { label: b, .. }) => {
                a.to_lowercase() == b.to_lowercase()
            }
            (Self::Branch { branch: a, .. }, Self::Branch { branch: b, .. }) => a == b,
            (Self::Jira { .. }, Self::Jira { .. }) => self.jira() == other.jira(),
            (Self::Schedule { .. }, Self::Schedule { .. }) => {
                schedule::timing(self) == schedule::timing(other)
            }
            _ => false,
        }
    }

    /// What a Jira trigger looks for. Jira does not tell cases apart.
    fn jira(&self) -> Option<(&str, String, Option<String>)> {
        match self {
            Self::Jira {
                project,
                label,
                component,
                ..
            } => Some((
                project,
                label.to_lowercase(),
                component.as_ref().map(|c| c.to_lowercase()),
            )),
            _ => None,
        }
    }
    /// The one that a branch trigger watches.
    fn branch(&self) -> Option<&str> {
        match self {
            Self::Branch { branch, .. } => Some(branch),
            _ => None,
        }
    }
    pub(crate) fn kind(&self) -> &'static str {
        match self {
            Self::Schedule { .. } => "schedule",
            Self::Issue { .. } => "issue",
            Self::Branch { .. } => "branch",
            Self::Slack { .. } => "slack",
            Self::Jira { .. } => "jira",
        }
    }
}

/// Why MergeYard cannot look for the work of these triggers.
fn problem(db: &Connection, repo: &str, code: &str) -> Result<Option<String>> {
    db.query_row(
        "SELECT detail FROM problems WHERE repo=? AND code=?",
        [repo, code],
        |r| r.get(0),
    )
    .optional()
}

/// Keep changing dates and access separate from the editable graph.
pub(crate) fn info(db: &Connection, repo: &str, triggers: &[Trigger]) -> Result<Vec<Value>> {
    let mut list = Vec::new();
    for t in triggers {
        let id = t.id();
        match t {
            Trigger::Slack { .. } => list.push(json!({
                "id":id,
                "description":"When someone mentions the app in a linked Slack channel",
            })),
            Trigger::Branch { branch, .. } => list.push(json!({
                "id":id,
                "description":format!("When {branch} gets new commits"),
                "problem":problem(db, repo, "branches")?,
            })),
            Trigger::Jira { project, label, component, .. } => list.push(json!({
                "id":id,
                "description":format!(
                    "When an open Jira issue in {project}{} gets the label {label}. Issues that already have it do not start.",
                    component.as_ref().map_or(String::new(), |c| format!(" with the component {c}")),
                ),
                "problem":problem(db, repo, "jira")?,
            })),
            Trigger::Issue { label, .. } => {
                let reason = problem(db, repo, "issues")?;
                list.push(json!({
                    "id":id,
                    "description":format!("When an issue gets the label {label}. Issues that already have it do not start."),
                    "issuesAccessMissing":reason.as_deref()==Some(issues::MISSING),
                    "problem":reason
                }));
            }
            Trigger::Schedule {
                time,
                every,
                days,
                zone,
                ..
            } => {
                let watch = db.query_row(
                    "SELECT due,config FROM trigger_watch WHERE repo=? AND id=? AND due IS NOT NULL",
                    params![repo,id], |r| Ok((r.get::<_, i64>(0)?,r.get::<_,String>(1)?)),
                ).optional()?;
                // A draft may have a different time from the saved watch.
                let next = match watch {
                    Some((due, body)) if decode(&body).is_ok_and(|saved| t.same_watch(&saved)) => {
                        Some(due)
                    }
                    _ if db.query_row(
                        "SELECT EXISTS(SELECT 1 FROM policies WHERE repo=? AND NOT enabled)",
                        [repo],
                        |r| r.get(0),
                    )? =>
                    {
                        None
                    }
                    _ => schedule::slots(t, jiff::Timestamp::now().as_second())
                        .ok()
                        .map(|(_, next)| next),
                };
                let when = if days.is_empty() || days.len() == 7 {
                    "Every day".into()
                } else {
                    let names = days
                        .iter()
                        .map(|day| match day.as_str() {
                            "mon" => "Monday",
                            "tue" => "Tuesday",
                            "wed" => "Wednesday",
                            "thu" => "Thursday",
                            "fri" => "Friday",
                            "sat" => "Saturday",
                            _ => "Sunday",
                        })
                        .collect::<Vec<_>>();
                    format!("Every {}", names.join(", "))
                };
                let mut description = match every {
                    Some(n) => format!(
                        "{}{} ({zone})",
                        interval_words(*n),
                        if days.is_empty() || days.len() == 7 {
                            String::new()
                        } else {
                            format!(" on {}", when.trim_start_matches("Every "))
                        }
                    ),
                    None => format!("{when} at {} ({zone})", time.as_deref().unwrap_or_default()),
                };
                if let Some(date) = next
                    .and_then(|n| jiff::Timestamp::from_second(n).ok())
                    .and_then(|at| at.in_tz(zone).ok())
                {
                    description
                        .push_str(&format!(", next on {}", date.strftime("%a %-d %b, %H:%M")));
                }
                list.push(json!({"id":id,"description":description,"next":next}));
            }
        }
    }
    Ok(list)
}

impl Flow {
    pub(super) fn validate_triggers(&self) -> std::result::Result<(), Problem> {
        if self.triggers.iter().filter(|t| t.watched()).count() > 8 {
            return Err(Problem::invalid(
                "Use at most eight schedules, issue triggers, branch triggers and Jira triggers in total.",
            ));
        }
        let mut ids = HashSet::new();
        let mut labels = HashSet::new();
        let mut times = HashSet::new();
        let mut branches = HashSet::new();
        let mut jira = HashSet::new();
        for t in &self.triggers {
            if !super::valid_id(t.id()) || !ids.insert(t.id()) {
                return Err(Problem::invalid("Give each trigger a unique ID."));
            }
            match t {
                // `validate_requests` checks the path of a request.
                Trigger::Slack { .. } => continue,
                Trigger::Issue { label, .. } => {
                    if label.contains(',') {
                        return Err(Problem::invalid(
                            "Choose a label without a comma. GitHub uses commas to separate labels.",
                        ));
                    }
                    if label.is_empty()
                        || label.trim() != label
                        || label.chars().any(char::is_control)
                        || !labels.insert(label.to_lowercase())
                    {
                        return Err(Problem::invalid(
                            "Choose one distinct label for each issue trigger.",
                        ));
                    }
                }
                Trigger::Branch { branch, entry, .. } => {
                    if branch.is_empty()
                        || branch == super::TARGET
                        || !super::valid_start(branch)
                        || !branches.insert(branch)
                    {
                        return Err(Problem::invalid(
                            "Choose one distinct branch for each branch trigger.",
                        ));
                    }
                    if self.looks_at_files_first(entry) {
                        return Err(Problem::invalid(format!(
                            "A rule about changed files sees only what a coding step changed, and not the new commits on “{branch}”. Let an agent step look at them instead. It gets the commit before them and the newest one."
                        )));
                    }
                    if self.starts_elsewhere(entry, branch) {
                        return Err(Problem::invalid(format!(
                            "Work that new commits on “{branch}” start is about that branch. Remove the other start of its coding steps."
                        )));
                    }
                }
                Trigger::Jira {
                    project,
                    label,
                    component,
                    ..
                } => {
                    if !watch::valid_project(project) {
                        return Err(Problem::invalid(
                            "Choose a Jira project by its key, such as APP.",
                        ));
                    }
                    if !watch::valid_label(label) {
                        return Err(Problem::invalid(
                            "Choose one Jira label. Jira allows no spaces in it.",
                        ));
                    }
                    if component
                        .as_ref()
                        .is_some_and(|c| !watch::valid_component(c))
                    {
                        return Err(Problem::invalid("Choose a component of the Jira project."));
                    }
                    if !jira.insert(t.jira()) {
                        return Err(Problem::invalid(
                            "Two Jira triggers look for the same issues. Remove one of them.",
                        ));
                    }
                }
                Trigger::Schedule { .. } => {
                    let Some(timing) = schedule::timing(t) else {
                        return Err(Problem::invalid(
                            "Choose exactly one of time (HH:MM) or every (5–1440 whole minutes), weekdays from mon to sun and an IANA time zone.",
                        ));
                    };
                    if !times.insert(timing) {
                        return Err(Problem::invalid("This schedule already starts work."));
                    }
                }
            }
            self.validate_path(t.entry(), false)?;
        }
        Ok(())
    }
}

fn decode(s: &str) -> Result<Trigger> {
    serde_json::from_str(s).map_err(|_| rusqlite::Error::InvalidQuery)
}

/// Keep watches across unrelated edits. A request still waiting to start
/// cannot be handed to a replacement trigger, even one with the same ID.
pub(super) fn sync(tx: &Transaction<'_>, repo: &str, triggers: &[Trigger]) -> Result<()> {
    let triggers: Vec<_> = triggers.iter().filter(|t| t.watched()).collect();
    let old = tx
        .prepare("SELECT id,config FROM trigger_watch WHERE repo=?")?
        .query_map([repo], |r| {
            Ok((r.get::<_, String>(0)?, decode(&r.get::<_, String>(1)?).ok()))
        })?
        .collect::<Result<Vec<_>>>()?;
    for (id, previous) in &old {
        let next = triggers.iter().copied().find(|t| t.id() == id);
        if next.is_some() && next == previous.as_ref() {
            continue;
        }
        let uncovered = match previous {
            Some(t @ Trigger::Branch { .. }) => stuck(tx, repo, t, true)?,
            _ => None,
        };
        let key = params![repo, id];
        tx.execute(
            "DELETE FROM problems WHERE repo=?1 AND code IN (
                SELECT 'trigger-start-'||request FROM request_sources WHERE repo=?1 AND trigger_id=?2)",
            key,
        )?;
        tx.execute(
            "UPDATE request_work SET state='Ended' WHERE state IN ('Pending','Blocked')
             AND request IN (SELECT request FROM request_sources WHERE repo=? AND trigger_id=?)",
            key,
        )?;
        tx.execute(
            "DELETE FROM problems WHERE repo=? AND code='schedule-'||?",
            key,
        )?;
        if let Some(t) = next
            && previous.as_ref().is_some_and(|p| p.same_watch(t))
        {
            // Nobody has worked on what the ended starts were for.
            if let Some(before) = uncovered {
                tx.execute(
                    "UPDATE trigger_watch SET baseline=? WHERE repo=? AND id=?",
                    params![before, repo, id],
                )?;
            }
            tx.execute(
                "UPDATE trigger_watch SET config=? WHERE repo=? AND id=?",
                params![json!(t).to_string(), repo, t.id()],
            )?;
        } else {
            tx.execute("DELETE FROM trigger_watch WHERE repo=? AND id=?", key)?;
        }
    }
    if !triggers.iter().any(|t| matches!(t, Trigger::Issue { .. })) {
        tx.execute(
            "DELETE FROM problems WHERE repo=? AND code='issues'",
            [repo],
        )?;
    }
    if !triggers.iter().any(|t| matches!(t, Trigger::Branch { .. })) {
        tx.execute(
            "DELETE FROM problems WHERE repo=? AND code='branches'",
            [repo],
        )?;
    }
    if !triggers.iter().any(|t| matches!(t, Trigger::Jira { .. })) {
        tx.execute("DELETE FROM problems WHERE repo=? AND code='jira'", [repo])?;
    }
    let now = jiff::Timestamp::now().as_second();
    for t in triggers {
        if old
            .iter()
            .any(|(id, a)| id == t.id() && a.as_ref().is_some_and(|p| p.same_watch(t)))
        {
            continue;
        }
        let due = match t {
            Trigger::Schedule { .. } => Some(schedule::slots(t, now)?.1),
            Trigger::Issue { .. }
            | Trigger::Branch { .. }
            | Trigger::Slack { .. }
            | Trigger::Jira { .. } => None,
        };
        tx.execute(
            "INSERT OR IGNORE INTO trigger_watch(repo,id,config,due) VALUES(?,?,?,?)",
            params![repo, t.id(), json!(t).to_string(), due],
        )?;
    }
    Ok(())
}

/// Started outlives the work. Look at every branch, including a decision
/// still waiting for a person and any publication with an uncertain outcome.
/// Starts for another branch under the same ID are not its business.
fn busy(db: &Connection, repo: &str, t: &Trigger) -> Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM request_sources s JOIN request_work w USING(request)
         WHERE s.repo=? AND trigger_id=? AND kind=? AND json_extract(snapshot,'$.branch') IS ? AND (w.state='Pending' OR
         EXISTS(SELECT 1 FROM runs WHERE repo=s.repo AND number=-s.request
            AND state NOT IN ('Done','Cancelled','Skipped','Superseded','Blocked','Interrupted'))))",
        params![repo, t.id(), t.kind(), t.branch()],
        |r| r.get(0),
    )
}
/// The commit before the oldest start that got stuck, or that only waits.
fn stuck(db: &Connection, repo: &str, t: &Trigger, waiting: bool) -> Result<Option<String>> {
    db.query_row(
        "SELECT json_extract(snapshot,'$.before') FROM request_sources s JOIN request_work w USING(request)
         WHERE s.repo=?1 AND trigger_id=?2 AND kind=?3 AND json_extract(snapshot,'$.branch') IS ?4
         AND (w.state='Blocked' OR ?5 AND w.state='Pending' OR EXISTS(SELECT 1 FROM runs
            WHERE repo=s.repo AND number=-s.request AND state IN ('Blocked','Interrupted')))
         ORDER BY s.request LIMIT 1",
        params![repo, t.id(), t.kind(), t.branch(), waiting],
        |r| r.get(0),
    )
    .optional()
    .map(Option::flatten)
}
/// A new start replaces an earlier one of the same trigger that got stuck.
fn replace_stuck(tx: &Connection, repo: &str, t: &Trigger) -> Result<()> {
    let key = params![repo, t.id(), t.kind(), t.branch()];
    tx.execute(
        "DELETE FROM problems WHERE repo=?1 AND code IN (
        SELECT 'trigger-start-'||request FROM request_sources JOIN request_work USING(request)
        WHERE repo=?1 AND trigger_id=?2 AND kind=?3 AND json_extract(snapshot,'$.branch') IS ?4 AND state='Blocked')",
        key,
    )?;
    tx.execute(
        "UPDATE request_work SET state='Ended' WHERE state='Blocked' AND request IN (
        SELECT request FROM request_sources WHERE repo=? AND trigger_id=? AND kind=? AND json_extract(snapshot,'$.branch') IS ?)",
        key,
    )?;
    tx.execute(
        "UPDATE runs SET state='Superseded',updated=unixepoch() WHERE repo=?1
        AND state IN ('Blocked','Interrupted') AND number IN (
        SELECT -request FROM request_sources WHERE repo=?1 AND trigger_id=?2 AND kind=?3 AND json_extract(snapshot,'$.branch') IS ?4)",
        key,
    )?;
    Ok(())
}

/// The transaction owns the writer. Check before allocating an ID so a
/// repeated page or a second matching label leaves no orphan request.
fn enqueue(
    tx: &Connection,
    repo: &str,
    t: &Trigger,
    occurrence: &str,
    snapshot: &Value,
) -> Result<Option<i64>> {
    if tx.execute(
        "INSERT INTO requests(repo,source,author) SELECT ?1,?3,?2 WHERE NOT EXISTS(
        SELECT 1 FROM request_sources WHERE repo=?1 AND kind=?3 AND occurrence=?4)",
        params![
            repo,
            snapshot["author"].as_str().unwrap_or_default(),
            t.kind(),
            occurrence
        ],
    )? == 0
    {
        return Ok(None);
    }
    let id = tx.last_insert_rowid();
    let task = crate::tasks::found(tx, repo, t.kind(), snapshot)?;
    tx.execute("UPDATE requests SET task=? WHERE id=?", [task, id])?;
    tx.execute("INSERT INTO request_sources(request,repo,trigger_id,kind,occurrence,snapshot) VALUES(?,?,?,?,?,?)",
        params![id,repo,t.id(),t.kind(),occurrence,snapshot.to_string()])?;
    // Only a settled definition uses the answer to select a route.
    tx.execute(
        "INSERT INTO request_work(request,answer,state) VALUES(?,1,'Pending')",
        [id],
    )?;
    Ok(Some(id))
}

/// Queues what matches a trigger now and did not match before. The first scan
/// only remembers it. An item that several triggers match belongs to the first.
pub(crate) fn observe(
    tx: &Transaction<'_>,
    repo: &str,
    found: &[(&Trigger, Vec<(i64, Value)>)],
) -> Result<()> {
    let mut claimed = BTreeSet::new();
    for (t, matches) in found {
        let previous: Option<String> = tx.query_row(
            "SELECT baseline FROM trigger_watch WHERE repo=? AND id=?",
            params![repo, t.id()],
            |r| r.get(0),
        )?;
        let seen: BTreeSet<i64> = previous
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .map_err(|_| rusqlite::Error::InvalidQuery)?
            .unwrap_or_default();
        let mut current = BTreeSet::new();
        for (id, snapshot) in matches {
            current.insert(*id);
            if claimed.insert(*id) && previous.is_some() && !seen.contains(id) {
                enqueue(tx, repo, t, &id.to_string(), snapshot)?;
            }
        }
        if previous.is_none() || current != seen {
            tx.execute(
                "UPDATE trigger_watch SET baseline=? WHERE repo=? AND id=?",
                params![json!(current).to_string(), repo, t.id()],
            )?;
        }
    }
    Ok(())
}

/// The integration that a request came from.
pub(crate) fn origin(db: &Connection, id: i64) -> Result<Option<Integration>> {
    Ok(db
        .query_row("SELECT source FROM requests WHERE id=?", [id], |r| {
            r.get::<_, String>(0)
        })
        .optional()?
        .and_then(|source| Integration::named(&source)))
}
/// The integration in which people talk about a request before its work
/// starts. A schedule or an issue has no such conversation.
pub(crate) fn conversation(db: &Connection, id: i64) -> Result<Option<Integration>> {
    Ok(origin(db, id)?.filter(|i| i.converses()))
}

pub(crate) fn source(db: &Connection, id: i64) -> Result<Option<Value>> {
    db.query_row(
        "SELECT snapshot FROM request_sources WHERE request=?",
        [id],
        |r| {
            serde_json::from_str(&r.get::<_, String>(0)?).map_err(|_| rusqlite::Error::InvalidQuery)
        },
    )
    .optional()
}

/// The issue behind a start as it stands now. None if it no longer matches.
pub(super) async fn current(
    repo: &str,
    snapshot: &Value,
    t: &Trigger,
) -> std::result::Result<Option<Value>, String> {
    match t {
        Trigger::Jira { .. } => watch::current(snapshot, t).await,
        _ => issues::current(repo, snapshot, t).await.map_err(Into::into),
    }
}

/// The original work can have finished days ago. A later schedule still
/// waits for its PR, even if somebody has marked the draft ready for review.
pub(super) async fn open_pull(
    db: &Store,
    repo: &str,
    id: &str,
) -> std::result::Result<Option<i64>, &'static str> {
    let opened = db
        .read(|conn| {
            conn.prepare(
                "SELECT DISTINCT p.remote FROM request_sources s
            JOIN published p ON p.repo=s.repo AND p.number=-s.request
            WHERE s.repo=? AND s.trigger_id=? AND s.kind='schedule'
            AND p.remote IS NOT NULL AND p.target IS NOT NULL",
            )?
            .query_map(params![repo, id], |r| r.get::<_, i64>(0))?
            .collect::<Result<HashSet<_>>>()
        })
        .map_err(|_| "Cannot read earlier scheduled work.")?;
    if opened.is_empty() {
        return Ok(None);
    }
    let deadline = tokio::time::Instant::now() + crate::publication::operation_timeout();
    let error = "Cannot check earlier pull requests. Check GitHub access and try again.";
    let pulls =
        crate::publication::pages(&crate::publication::github_client(), repo, None, deadline)
            .await
            .ok_or(error)?;
    for pull in pulls {
        let n = pull["number"].as_i64().ok_or(error)?;
        if opened.contains(&n) && pull["state"] != "closed" {
            return Ok(Some(n));
        }
    }
    Ok(None)
}

/// A blocked start has no run yet. A deliberate restart after a run uses
/// the issue as it stands now. Never hold the writer while asking GitHub.
pub(crate) async fn retry(
    axum::extract::State(app): axum::extract::State<crate::App>,
    axum::extract::Path(id): axum::extract::Path<i64>,
) -> std::result::Result<axum::http::StatusCode, (axum::http::StatusCode, axum::Json<Value>)> {
    use axum::{Json, http::StatusCode};
    let error = |message: &str| (StatusCode::CONFLICT, Json(json!({"error":message})));
    let storage = |_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error":"Cannot read the request."})),
        )
    };
    let restart = app
        .db
        .read(|db| {
            db.query_row(
                "SELECT repo,config,run FROM restartable_issues WHERE request=?",
                [id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                    ))
                },
            )
            .optional()
        })
        .map_err(storage)?;
    let refresh = if let Some((repo, config, run)) = restart {
        let t = decode(&config).map_err(storage)?;
        let data = app
            .db
            .read(|db| source(db, id))
            .map_err(storage)?
            .ok_or_else(|| error("This issue has changed."))?;
        let fresh = current(&repo, &data, &t)
            .await
            .map_err(|why| error(&why))?
            .ok_or_else(|| error("The issue is closed or no longer has the trigger label."))?;
        Some((config, run, fresh))
    } else {
        None
    };
    let save = || -> Result<bool> {
        let mut db = app.db.0.lock().unwrap();
        let tx = db.transaction()?;
        let changed = if let Some((config, run, fresh)) = refresh {
            let changed = tx.execute(
                "UPDATE request_work SET state='Pending' WHERE request=? AND request IN
                 (SELECT request FROM restartable_issues WHERE config=? AND run=?)",
                params![id, config, run],
            )?;
            if changed == 1 {
                tx.execute(
                    "UPDATE request_sources SET snapshot=? WHERE request=?",
                    params![fresh.to_string(), id],
                )?;
                tx.execute(
                    "UPDATE requests SET author=? WHERE id=?",
                    params![fresh["author"].as_str(), id],
                )?;
            }
            changed
        } else {
            tx.execute(
                "UPDATE request_work SET state='Pending' WHERE request=? AND state='Blocked'
                 AND request IN (SELECT request FROM request_sources JOIN policies USING(repo) WHERE enabled)",
                [id],
            )?
        };
        if changed == 0 {
            return Ok(false);
        }
        tx.execute(
            "DELETE FROM problems WHERE code=?",
            [format!("trigger-start-{id}")],
        )?;
        tx.execute(
            "INSERT INTO events(run) SELECT id FROM runs WHERE number<0 AND number=-?",
            [id],
        )?;
        tx.commit()?;
        Ok(true)
    };
    if save().map_err(storage)? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(error(
            "This request cannot start again. Check its workflow, automation and current runs.",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_valid_trigger_can_reach_an_ordinary_path() {
        let schedule = json!({"on":"schedule","id":"night","entry":"a","time":"02:00","days":["mon"],"zone":"UTC"});
        let issue = json!({"on":"issue","id":"ready","entry":"a","label":"ready-for-dev"});
        let workflow = |t: &Value| {
            serde_json::from_value::<Flow>(json!({"entry":"","triggers":[t],"steps":[
            {"id":"a","name":"Check","type":"read","actor":"a","yes":"b","no":"c","publish":true},
            {"id":"b","name":"Implement","type":"write","actor":"a","instructions":"Fix it"},
            {"id":"c","name":"Plan","type":"write","actor":"a","instructions":"Document it"}
        ]})).unwrap()
        };
        for t in [&schedule, &issue] {
            let mut f = workflow(t);
            assert!(f.valid());
            assert!(!f.serves_pulls("a") && !f.serves_requests("a"));
            f.steps[1].push = true;
            assert!(!f.valid());
            f.steps[1].push = false;
            f.steps[1].start = "dev".into();
            assert!(!f.valid());
            f.steps[1] = serde_json::from_value(
                json!({"id":"b","name":"Tell","type":"notify","instructions":"Hi"}),
            )
            .unwrap();
            assert!(!f.valid());
            f.steps[1].recipient = Some(crate::integrations::Recipient::Slack(
                crate::slack::notify::To::Place(crate::slack::notify::Recipient {
                    team: "T1".into(),
                    id: "U1".into(),
                    name: "Ada".into(),
                }),
            ));
            assert!(f.valid());
            f.entry = "a".into();
            assert!(
                f.valid(),
                "A PR and a schedule or issue can share this message step"
            );
            let mut unknown = t.clone();
            unknown["extra"] = json!(true);
            assert!(serde_json::from_value::<Trigger>(unknown).is_err());
        }
        let mut both = workflow(&issue);
        both.triggers.push(workflow(&schedule).triggers.remove(0));
        assert!(both.valid());
        let mut many = both.clone();
        for n in 3..=9 {
            many.triggers.push(Trigger::Issue {
                id: format!("ready{n}"),
                label: format!("label{n}"),
                entry: "a".into(),
            });
            assert_eq!(many.valid(), n <= 8);
        }
        both.triggers[1] = serde_json::from_value(
            json!({"id":"ready","on":"schedule","entry":"a","time":"02:00","zone":"UTC"}),
        )
        .unwrap();
        assert!(!both.valid());
        for (t, key, value) in [
            (&issue, "label", json!("")),
            (&issue, "label", json!("one,two")),
            (&issue, "entry", json!("missing")),
            (&schedule, "time", json!("2:00")),
            (&schedule, "time", json!("24:00")),
            (&schedule, "zone", json!("Mars/Here")),
            (&schedule, "days", json!(["mon", "mon"])),
            (&schedule, "days", json!(["mo"])),
        ] {
            let mut invalid = t.clone();
            invalid[key] = value;
            assert!(!workflow(&invalid).valid());
        }
    }

    #[test]
    fn each_occurrence_has_one_queue_row_and_retired_work_never_comes_back() {
        let db = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        let mut conn = db.0.lock().unwrap();
        let tx = conn.transaction().unwrap();
        let config = json!({"on":"issue","id":"ready","entry":"a","label":"go"});
        let t: Trigger = serde_json::from_value(config.clone()).unwrap();
        let flow = json!({"entry":"","triggers":[config],"steps":[{"id":"a","name":"Review","type":"approval","instructions":"Ready?"}]});
        tx.execute("INSERT INTO projects VALUES('org/a')", [])
            .unwrap();
        tx.execute(
            "INSERT INTO workflows VALUES('org/a',1,?)",
            [flow.to_string()],
        )
        .unwrap();
        let policy = |watch| {
            Store::policy_in(
                &tx,
                &crate::publication::Policy {
                    repo: "org/a".into(),
                    watch,
                },
            )
            .unwrap_or_else(|e| panic!("{e}"))
        };
        policy(true);
        let add = |n: &str| {
            enqueue(
                &tx,
                "org/a",
                &t,
                n,
                &json!({"kind":"issue","triggerId":"ready"}),
            )
            .unwrap()
        };
        assert_eq!(add("1"), Some(1));
        assert_eq!(add("1"), None);
        tx.execute("UPDATE trigger_watch SET baseline='[1,2]'", [])
            .unwrap();
        let other =
            serde_json::from_value(json!({"on":"issue","id":"ready","entry":"b","label":"go"}))
                .unwrap();
        sync(&tx, "org/a", &[other]).unwrap();
        let baseline: String = tx
            .query_row("SELECT baseline FROM trigger_watch", [], |r| r.get(0))
            .unwrap();
        assert_eq!(baseline, "[2]");
        sync(&tx, "org/a", &[]).unwrap();
        sync(&tx, "org/a", std::slice::from_ref(&t)).unwrap();
        assert_eq!(add("1"), Some(2));
        policy(false);
        policy(true);
        assert_eq!(
            tx.query_row("SELECT group_concat(state) FROM request_work", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap(),
            "Ended,Ended"
        );
        assert_eq!(
            tx.query_row("SELECT count(*) FROM requests", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            2
        );
    }
}
