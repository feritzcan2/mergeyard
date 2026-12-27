use crate::{
    Access, App,
    changes::{self, Change, Impact, Problem},
    computers::agents::{Installed, Model},
    integrations::Integration,
};
use axum::Extension;
use axum::{Json, extract::State, http::StatusCode};
use rusqlite::OptionalExtension;
use rusqlite::params;
use serde::{Deserialize, Serialize};

/// The program that does the work of an agent, installed on a computer.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    // Agents of an earlier version called the model from the server.
    #[default]
    #[serde(alias = "server")]
    Claude,
    Codex,
}
impl Provider {
    /// Its name between the server and a computer.
    pub fn id(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
        }
    }
    pub fn title(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
        }
    }
}

/// How much the model thinks. Every program takes the same names.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Effort {
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}
impl Effort {
    pub fn name(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Xhigh => "xhigh",
            Self::Max => "max",
        }
    }
}

/// The program, model and effort of one conversation. The model "default" and
/// no effort are open. `fill` replaces them as soon as the program is known.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Runtime {
    #[serde(default)]
    pub provider: Provider,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<Effort>,
}
impl Runtime {
    fn plain(provider: Provider) -> Self {
        Self {
            provider,
            model: "default".into(),
            effort: None,
        }
    }
    /// A closer choice on top of this one, and this one for what it leaves
    /// open. A model and its effort mean nothing to another program.
    fn with(self, provider: Provider, model: &str, effort: Option<Effort>) -> Self {
        let mut next = if provider == self.provider {
            self
        } else {
            Self::plain(provider)
        };
        if model != "default" {
            next.model = model.into();
        }
        next.effort = effort.or(next.effort);
        next
    }
}
pub(crate) const TABLES: &str = "CREATE TABLE IF NOT EXISTS default_agent(id INTEGER PRIMARY KEY CHECK(id=1),body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS assistant_agent(id INTEGER PRIMARY KEY CHECK(id=1),body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS supplied_agents(name TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS helpers(task TEXT PRIMARY KEY,agent TEXT);";

/// Creates the built-in agents. Each one is supplied once, so an agent that
/// the user edited, renamed or removed stays that way. They follow the default
/// agent. An agent of the user with the same name is kept. One that belongs to
/// an integration comes when that is connected. It leaves with it, unless
/// someone changed the agent or uses it in a step.
pub(crate) fn supply(db: &rusqlite::Connection, on: &[Integration]) -> rusqlite::Result<()> {
    let tx = db.unchecked_transaction()?;
    for new in crate::templates::agents() {
        let agent = Agent {
            provider: Provider::default(),
            model: "default".into(),
            effort: None,
            expertise: new.expertise.into(),
            _paths: Default::default(),
            _full: Default::default(),
        };
        let body = serde_json::to_string(&agent).unwrap();
        if new.integration.is_some_and(|i| !on.contains(&i)) {
            let id = tx
                .query_row(
                    "DELETE FROM agents WHERE name=?1 AND version=1
                       AND json_remove(body,'$.model','$.effort')=json_remove(?2,'$.model','$.effort')
                       AND NOT EXISTS(SELECT 1 FROM workflows w WHERE instr(w.body,agents.id))
                       AND NOT EXISTS(SELECT 1 FROM subflows s WHERE instr(s.body,agents.id))
                       AND NOT EXISTS(SELECT 1 FROM profiles p WHERE instr(p.body,agents.id))
                     RETURNING id",
                    [new.name, &body],
                    |r| r.get::<_, String>(0),
                )
                .optional()?;
            if let Some(id) = id {
                tx.execute("DELETE FROM supplied_agents WHERE name=?", [new.name])?;
                tx.execute("DELETE FROM helpers WHERE agent=?", [id])?;
            }
            continue;
        }
        if tx.execute(
            "INSERT OR IGNORE INTO supplied_agents VALUES(?)",
            [new.name],
        )? == 0
        {
            continue;
        }
        tx.execute(
            "INSERT INTO agents VALUES(?,?,1,?) ON CONFLICT(name) DO NOTHING",
            params![uuid::Uuid::new_v4().to_string(), new.name, body],
        )?;
        // Someone may have chosen another agent for the task, or none.
        if let Some(task) = new.task {
            tx.execute(
                "INSERT OR IGNORE INTO helpers SELECT ?,id FROM agents WHERE name=?",
                [task, new.name],
            )?;
        }
    }
    tx.commit()
}

/// What MergeYard itself asks an agent to do, outside of a workflow. One agent
/// is chosen for each task. Without one the task is not done.
#[derive(Clone, Copy)]
pub(crate) enum Task {
    /// Finds the Slack account of a GitHub user.
    People,
}
impl Task {
    /// The built-in agent for a task names it in the templates.
    pub(crate) fn id(self) -> &'static str {
        match self {
            Self::People => "people",
        }
    }
    /// The ID, the name and the settings of the chosen agent.
    pub(crate) fn agent(
        self,
        db: &rusqlite::Connection,
    ) -> rusqlite::Result<Option<(String, String, Agent)>> {
        let found = db
            .query_row(
                "SELECT a.id,a.name,a.body FROM helpers h JOIN agents a ON a.id=h.agent WHERE h.task=?",
                [self.id()],
                |r| Ok((r.get(0)?, r.get(1)?, r.get::<_, String>(2)?)),
            )
            .optional()?;
        found
            .map(|(id, name, body)| {
                let agent =
                    serde_json::from_str(&body).map_err(|_| rusqlite::Error::InvalidQuery)?;
                Ok((id, name, agent))
            })
            .transpose()
    }
    /// Without an ID nobody does the task. Returns whether the agent exists.
    pub(crate) fn assign(
        self,
        db: &rusqlite::Connection,
        agent: Option<&str>,
    ) -> rusqlite::Result<bool> {
        let saved = db.execute(
            "INSERT INTO helpers SELECT ?1,?2 WHERE ?2 IS NULL OR EXISTS(SELECT 1 FROM agents WHERE id=?2)
             ON CONFLICT(task) DO UPDATE SET agent=excluded.agent",
            params![self.id(), agent],
        )?;
        Ok(saved == 1)
    }
}

/// The models that the computers offer for a program, one list for each.
fn offers(db: &rusqlite::Connection, provider: Provider) -> rusqlite::Result<Vec<Vec<Model>>> {
    let mut rows = db.prepare(
        "SELECT agents FROM computers WHERE agents IS NOT NULL AND revoked IS NULL ORDER BY seen DESC,id",
    )?;
    let rows = rows.query_map([], |r| r.get::<_, String>(0))?;
    let mut all = Vec::new();
    for text in rows {
        let agents: Vec<Installed> = serde_json::from_str(&text?).unwrap_or_default();
        let own = agents.into_iter().find(|a| a.id == provider.id());
        all.extend(own.map(|a| a.models).filter(|m| !m.is_empty()));
    }
    Ok(all)
}
/// Names the model and the effort that are still open, so that everyone sees
/// what an agent runs with. What no computer has told yet stays open.
fn fill(db: &rusqlite::Connection, runtime: &mut Runtime) -> rusqlite::Result<()> {
    if runtime.model != "default" && runtime.effort.is_some() {
        return Ok(());
    }
    // Claude Code does not list its models. These names always exist there.
    if runtime.provider == Provider::Claude {
        if runtime.model == "default" {
            runtime.model = "opus".into();
        }
        runtime.effort.get_or_insert(Effort::Medium);
        return Ok(());
    }
    let offers = offers(db, runtime.provider)?;
    let mut all = offers.iter().flatten();
    if runtime.model == "default" {
        let everywhere = |m: &&Model| offers.iter().all(|o| o.iter().any(|x| x.id == m.id));
        let usual: Vec<_> = all.clone().filter(|m| m.usual).collect();
        // The agent can run on every computer.
        let model = usual.iter().copied().find(everywhere);
        let Some(model) = model.or(usual.first().copied()) else {
            return Ok(());
        };
        runtime.model = model.id.clone();
    }
    if runtime.effort.is_none()
        && let Some(model) = all.find(|m| m.id == runtime.model)
    {
        let effort = serde_json::from_value(model.effort.clone().into());
        runtime.effort = Some(effort.unwrap_or(Effort::Medium));
    }
    Ok(())
}
/// Writes down what agents and Assistant leave open for these programs. They
/// stay the same agents, so their version does too.
fn name(db: &rusqlite::Connection, which: impl Fn(Provider) -> bool) -> rusqlite::Result<()> {
    let mut rows = db.prepare("SELECT id,body FROM agents")?;
    let rows: Vec<(String, String)> = rows
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for (id, body) in rows {
        let Ok(mut agent) = serde_json::from_str::<Agent>(&body) else {
            continue;
        };
        if which(agent.provider) && agent.complete(db)? {
            db.execute(
                "UPDATE agents SET body=? WHERE id=?",
                [serde_json::to_string(&agent).unwrap(), id],
            )?;
        }
    }
    if let Some((own, used)) = assistant(db)?
        && which(own.provider)
        && own != used
    {
        db.execute(
            "UPDATE assistant_agent SET body=?",
            [serde_json::to_string(&used).unwrap()],
        )?;
    }
    Ok(())
}
/// Names every model that is still open and that a computer has told now.
pub(crate) fn settle(db: &rusqlite::Connection) -> rusqlite::Result<()> {
    let saved: Option<String> = db
        .query_row("SELECT body FROM default_agent", [], |r| r.get(0))
        .optional()?;
    let default = crate::store::Store::runtime_in(db, None)?;
    if saved
        .is_some_and(|old| serde_json::from_str::<Runtime>(&old).is_ok_and(|old| old != default))
    {
        db.execute(
            "UPDATE default_agent SET body=?",
            [serde_json::to_string(&default).unwrap()],
        )?;
    }
    // The others follow the default agent, which has both.
    name(db, |provider| provider != default.provider)
}

impl crate::store::Store {
    /// What an agent chose itself, and the default agent for the rest. All
    /// work without an agent of its own uses the default agent.
    pub(crate) fn runtime(&self, own: Option<&Agent>) -> rusqlite::Result<Runtime> {
        Self::runtime_in(&self.0.lock().unwrap(), own)
    }
    pub(crate) fn runtime_in(
        db: &rusqlite::Connection,
        own: Option<&Agent>,
    ) -> rusqlite::Result<Runtime> {
        let saved = db
            .query_row("SELECT body FROM default_agent", [], |r| {
                r.get::<_, String>(0)
            })
            .optional()?;
        let mut default: Runtime = match saved {
            Some(body) => serde_json::from_str(&body).map_err(|_| rusqlite::Error::InvalidQuery)?,
            None => Runtime::plain(Provider::default()),
        };
        fill(db, &mut default)?;
        if let Some(own) = own {
            default = default.with(own.provider, &own.model, own.effort);
            fill(db, &mut default)?;
        }
        Ok(default)
    }
    /// What the operator chose for Assistant alone, on top of the default agent.
    pub(crate) fn assistant_runtime(&self) -> rusqlite::Result<Runtime> {
        let db = self.0.lock().unwrap();
        match assistant(&db)? {
            Some((_, used)) => Ok(used),
            None => Self::runtime_in(&db, None),
        }
    }
}
/// The choice for Assistant as it is saved, and what it runs with.
fn assistant(db: &rusqlite::Connection) -> rusqlite::Result<Option<(Runtime, Runtime)>> {
    let saved: Option<String> = db
        .query_row("SELECT body FROM assistant_agent", [], |r| r.get(0))
        .optional()?;
    let Some(body) = saved else {
        return Ok(None);
    };
    let own: Runtime = serde_json::from_str(&body).map_err(|_| rusqlite::Error::InvalidQuery)?;
    let mut used =
        crate::store::Store::runtime_in(db, None)?.with(own.provider, &own.model, own.effort);
    fill(db, &mut used)?;
    Ok(Some((own, used)))
}
pub async fn save_default(
    State(app): State<App>,
    Json(input): Json<Runtime>,
) -> changes::Result<StatusCode> {
    if !valid_model(&input.model) {
        return Err(Problem::invalid("Enter a valid model ID."));
    }
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    // Agents that followed it cannot follow another program. They keep what
    // they had.
    let old = crate::store::Store::runtime_in(&tx, None)?.provider;
    if old != input.provider {
        name(&tx, |provider| provider == old)?;
    }
    tx.execute(
        "INSERT INTO default_agent VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
        [serde_json::to_string(&input).unwrap()],
    )?;
    settle(&tx)?;
    tx.commit()?;
    Ok(StatusCode::NO_CONTENT)
}
/// Without a choice of its own, Assistant follows the default agent.
pub async fn save_assistant(
    State(app): State<App>,
    Json(input): Json<Option<Runtime>>,
) -> changes::Result<StatusCode> {
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    match input {
        Some(own) if !valid_model(&own.model) => {
            return Err(Problem::invalid("Enter a valid model ID."));
        }
        Some(own) => tx.execute(
            "INSERT INTO assistant_agent VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
            [serde_json::to_string(&own).unwrap()],
        )?,
        None => tx.execute("DELETE FROM assistant_agent", [])?,
    };
    settle(&tx)?;
    tx.commit()?;
    Ok(StatusCode::NO_CONTENT)
}

/// An AI identity. No task, credentials, routing or publication authority.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Agent {
    #[serde(default)]
    pub provider: Provider,
    /// "default" follows the default agent, and so does a missing effort. An
    /// agent of another program always names both.
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<Effort>,
    pub expertise: String,
    // What an agent may change on GitHub depends on its step and the project.
    // Agents of earlier versions still name directories here.
    #[serde(default, rename = "draftPaths", skip_serializing)]
    _paths: serde::de::IgnoredAny,
    #[serde(default, rename = "fullRepository", skip_serializing)]
    _full: serde::de::IgnoredAny,
}

// It becomes a program argument, so it never starts with a dash.
fn valid_model(model: &str) -> bool {
    model
        .as_bytes()
        .first()
        .is_some_and(u8::is_ascii_alphanumeric)
        && model.len() <= 128
        && model
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}
impl Agent {
    /// Names the model and effort that it leaves open. Returns whether that
    /// changed something.
    fn complete(&mut self, db: &rusqlite::Connection) -> rusqlite::Result<bool> {
        let used = crate::store::Store::runtime_in(db, Some(self))?;
        let changed = self.model != used.model || self.effort != used.effort;
        self.model = used.model;
        self.effort = used.effort;
        Ok(changed)
    }
    /// The same, unless it can follow the default agent.
    pub(crate) fn settled(mut self, db: &rusqlite::Connection) -> rusqlite::Result<Self> {
        if crate::store::Store::runtime_in(db, None)?.provider != self.provider {
            self.complete(db)?;
        }
        Ok(self)
    }
    fn valid(&self) -> bool {
        valid_model(&self.model)
            && !self.expertise.trim().is_empty()
            && self.expertise.len() <= 8000
            && !self.expertise.contains('\0')
    }
}

/// In a warning about a change.
fn follows(choice: &str) -> &str {
    match choice {
        "default" => "that of the default agent",
        own => own,
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Edit {
    pub id: Option<String>,
    pub(crate) version: i64,
    pub(crate) name: String,
    // Require an explicit delete so a missing field cannot remove an agent.
    agent: Option<Agent>,
    #[serde(default)]
    remove: bool,
}

pub async fn save(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Json(edit): Json<Edit>,
) -> changes::Result<StatusCode> {
    changes::direct(app, actor, Change::Agent(edit)).await
}
impl Edit {
    pub(crate) fn check_fields(&self) -> changes::Result<()> {
        if self.name.is_empty()
            || self.name.len() > 100
            || self.name.trim() != self.name
            || self.name.chars().any(char::is_control)
            || !(0..i64::MAX).contains(&self.version)
            || self.id.is_none() != (self.version == 0)
            || self.remove != self.agent.is_none()
            || (self.remove && self.version == 0)
            || self.agent.as_ref().is_some_and(|a| !a.valid())
        {
            return Err(Problem::invalid(
                "Check the agent name, model and expertise.",
            ));
        }
        Ok(())
    }

    pub(crate) fn write(
        &self,
        tx: &rusqlite::Transaction<'_>,
        impact: &mut Impact,
    ) -> changes::Result<()> {
        let agent = self.agent.clone().map(|a| a.settled(tx)).transpose()?;
        let body = agent.as_ref().map(|a| serde_json::to_string(a).unwrap());
        if self.version == 0 {
            // Assistant plans reserve one server-generated id for all references
            // to this new Agent. Direct edits still allocate it here.
            let id = self
                .id
                .clone()
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            if tx.execute(
                "INSERT INTO agents VALUES(?,?,1,?) ON CONFLICT(name) DO NOTHING",
                params![id, self.name, body],
            )? == 0
            {
                return Err(Problem::conflict(
                    "That agent name is already in use or the agent has changed.",
                ));
            }
            return Ok(());
        }
        if let Some(id) = &self.id {
            let Some(old) = tx
                .query_row(
                    "SELECT body FROM agents WHERE id=? AND version=?",
                    params![id, self.version],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
            else {
                return Err(Problem::conflict(
                    "This agent changed or was removed. Reload it to continue.",
                ));
            };
            let old: Agent =
                serde_json::from_str(&old).map_err(|_| rusqlite::Error::InvalidQuery)?;
            if let Some(next) = &agent {
                if old.provider != next.provider {
                    impact.separate("Changes the Agent provider.");
                    impact.warnings.push(format!(
                        "Provider changes from {} to {}.",
                        old.provider.title(),
                        next.provider.title()
                    ));
                }
                if old.model != next.model {
                    impact.warnings.push(format!(
                        "Model changes from {} to {}.",
                        follows(&old.model),
                        follows(&next.model)
                    ));
                }
                if old.effort != next.effort {
                    let name = |e: Option<Effort>| follows(e.map_or("default", Effort::name));
                    impact.warnings.push(format!(
                        "Reasoning changes from {} to {}.",
                        name(old.effort),
                        name(next.effort)
                    ));
                }
            } else {
                impact.separate("Removes a shared Agent.");
                impact
                    .warnings
                    .push(format!("Remove the shared agent {}.", self.name));
                if Task::People.agent(tx)?.is_some_and(|(own, ..)| own == *id) {
                    impact.warnings.push(
                        "Nobody looks for people in Slack then. Choose another agent for it under Slack.".into(),
                    );
                }
            }
        }
        let n=match (&self.id,body) {
        (Some(id),Some(body))=>tx.execute("UPDATE OR IGNORE agents SET name=?,body=?,version=version+1 WHERE id=? AND version=?",params![self.name,body,id,self.version])?,
        (Some(id),None)=>tx.execute("DELETE FROM agents WHERE id=? AND version=? AND name=?",params![id,self.version,self.name])?,
        _=>return Err(Problem::invalid("Choose a valid agent change."))
    };
        if n == 0 {
            return Err(Problem::conflict(
                "That agent name is already in use or the agent has changed.",
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn built_in_agents_are_supplied_once_and_follow_the_default_agent() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch(TABLES).unwrap();
        db.execute_batch(
            r#"CREATE TABLE agents(id TEXT PRIMARY KEY,name TEXT UNIQUE COLLATE NOCASE NOT NULL,version INTEGER NOT NULL,body TEXT NOT NULL);
            INSERT INTO agents VALUES('own','code reviewer',3,'{"model":"opus","expertise":"Mine"}');"#,
        )
        .unwrap();
        let count = || {
            db.query_row("SELECT count(*) FROM agents", [], |r| r.get::<_, usize>(0))
                .unwrap()
        };
        db.execute_batch(
            "CREATE TABLE workflows(body TEXT);CREATE TABLE subflows(body TEXT);CREATE TABLE profiles(body TEXT);",
        )
        .unwrap();
        let all = crate::templates::agents()
            .filter(|a| a.integration.is_none())
            .count();
        let supply = |on: &[Integration]| supply(&db, on).unwrap();
        supply(&[]);
        assert_eq!(count(), all);
        let body = |name: &str| {
            db.query_row("SELECT body FROM agents WHERE name=?", [name], |r| {
                r.get::<_, String>(0)
            })
            .unwrap()
        };
        assert!(body("Code reviewer").contains("Mine"));
        let qa: Agent = serde_json::from_str(&body("QA tester")).unwrap();
        assert!(qa.valid());
        assert_eq!((qa.model.as_str(), qa.effort), ("default", None));
        db.execute("DELETE FROM agents WHERE name='QA tester'", [])
            .unwrap();
        supply(&[]);
        assert_eq!(count(), all - 1);

        // The agent of an integration comes and goes with it.
        let finder = || Task::People.agent(&db).unwrap();
        assert!(finder().is_none());
        for _ in 0..2 {
            supply(&[Integration::Slack]);
            supply(&[Integration::Slack]);
            assert_eq!(count(), all);
            assert_eq!(finder().unwrap().1, "People finder");
            supply(&[]);
            assert_eq!(count(), all - 1);
            assert!(finder().is_none());
        }
        // One in use stays, and so does the choice that nobody does the task.
        supply(&[Integration::Slack]);
        let (id, ..) = finder().unwrap();
        db.execute("INSERT INTO workflows VALUES(?)", [format!("x{id}x")])
            .unwrap();
        supply(&[]);
        assert_eq!(finder().unwrap().0, id);
        assert!(!Task::People.assign(&db, Some("nobody")).unwrap());
        assert!(Task::People.assign(&db, None).unwrap());
        supply(&[Integration::Slack]);
        assert!(finder().is_none());
        db.execute("DELETE FROM workflows", []).unwrap();
        supply(&[]);
        supply(&[Integration::Slack]);
        assert!(finder().is_none());
        assert_eq!(count(), all);
    }
    #[test]
    fn an_agent_overrides_only_what_it_chooses() {
        let db =
            crate::store::Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        let used = |body: Option<&str>| {
            let own = body.map(|b| serde_json::from_str::<Agent>(b).unwrap());
            let r = db.runtime(own.as_ref()).unwrap();
            (r.model, r.effort)
        };
        assert_eq!(used(None), ("opus".into(), Some(Effort::Medium)));
        db.0.lock()
            .unwrap()
            .execute(
                r#"INSERT INTO default_agent VALUES(1,'{"model":"opus","effort":"high"}')"#,
                [],
            )
            .unwrap();
        assert_eq!(used(None), ("opus".into(), Some(Effort::High)));
        // Agents saved before the effort existed follow it too.
        let old = r#"{"model":"default","expertise":"x","draftPaths":[]}"#;
        assert_eq!(used(Some(old)), ("opus".into(), Some(Effort::High)));
        let model = r#"{"model":"fable","expertise":"x","draftPaths":[]}"#;
        assert_eq!(used(Some(model)), ("fable".into(), Some(Effort::High)));
        let effort = r#"{"model":"default","effort":"low","expertise":"x","draftPaths":[]}"#;
        assert_eq!(used(Some(effort)), ("opus".into(), Some(Effort::Low)));
        // Another program knows neither the model nor its effort. A computer
        // tells its own ones.
        let codex = r#"{"provider":"codex","model":"default","expertise":"x"}"#;
        assert_eq!(used(Some(codex)), ("default".into(), None));
        let told = |name: &str, usual: &str| {
            let model = |id: &str, effort: &str| serde_json::json!({"id":id,"usual":id==usual,"effort":effort,"efforts":[]});
            let all = serde_json::json!([{"id":"codex","version":"1",
                "models":[model("new", "low"), model("common", "ultra")]}]);
            let sql = "INSERT INTO computers(id,name,digest,pending,expires,agents) VALUES(?1,?1,x'00',0,0,?2)";
            db.0.lock()
                .unwrap()
                .execute(sql, [name, &all.to_string()])
                .unwrap();
        };
        told("a", "new");
        assert_eq!(used(Some(codex)), ("new".into(), Some(Effort::Low)));
        let chosen = r#"{"provider":"codex","model":"common","expertise":"x"}"#;
        // Nobody can choose this effort here.
        assert_eq!(used(Some(chosen)), ("common".into(), Some(Effort::Medium)));
        db.0.lock()
            .unwrap()
            .execute(
                r#"UPDATE default_agent SET body='{"provider":"codex","model":"gpt","effort":"high"}'"#,
                [],
            )
            .unwrap();
        assert_eq!(used(Some(codex)), ("gpt".into(), Some(Effort::High)));
        assert_eq!(used(Some(old)), ("opus".into(), Some(Effort::Medium)));
        assert_eq!(db.runtime(None).unwrap().provider, Provider::Codex);
    }
}
