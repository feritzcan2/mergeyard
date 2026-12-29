//! How the jobs of a project run. A computer describes the ways that it has in
//! its own words, and the page shows them as they are. The server keeps what a
//! person chose and sends it along with each job. It does not know what a way
//! means.
use super::{Op, agents, call_with, connection, source::Source};
use crate::{
    App,
    access::digest,
    changes::{Problem, Result},
    platform,
    runner::{Opening, Record},
    store::Store,
};
use axum::{
    Json,
    extract::{Query, State},
    http::StatusCode,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    sync::{LazyLock, Mutex, MutexGuard},
};
use tokio::task::AbortHandle;

pub(crate) const TABLES: &str =
    "CREATE TABLE IF NOT EXISTS project_ways(repo TEXT PRIMARY KEY REFERENCES projects,choice TEXT,tried TEXT);
     CREATE TABLE IF NOT EXISTS project_values(repo TEXT NOT NULL REFERENCES projects,name TEXT NOT NULL,PRIMARY KEY(repo,name));
     CREATE TABLE IF NOT EXISTS project_way_steps(id INTEGER PRIMARY KEY,repo TEXT NOT NULL REFERENCES projects,kind TEXT NOT NULL,title TEXT NOT NULL,body TEXT,ok INTEGER,created INTEGER NOT NULL DEFAULT(unixepoch()),finished INTEGER);
     CREATE INDEX IF NOT EXISTS project_way_step_repo ON project_way_steps(repo);
     UPDATE project_ways SET tried=NULL WHERE json_extract(tried,'$.state')='running';";

pub use super::description::*;
/// What every job of a project gets.
#[derive(Clone, Debug, Default)]
pub struct Setup {
    pub choice: Option<Choice>,
    pub values: Values,
    /// Where the code is, if not on GitHub.
    pub source: Option<Source>,
}
impl Setup {
    /// What must not show up in anything that a job says.
    pub fn secrets(&self) -> Vec<String> {
        let mut all = self.values.shown();
        let login = self.source.as_ref().and_then(|s| s.login.as_ref());
        all.extend(login.map(|login| login.secret.clone()));
        all
    }
    /// For one job. Only one that may publish gets a sign-in that is lent.
    pub(crate) fn lending(&self, publishes: bool) -> Self {
        let mut setup = self.clone();
        if let Some(source) = &mut setup.source {
            source.lend &= publishes;
        }
        setup
    }
    /// The same way without what this project set, and with every switch off,
    /// because one that starts on can be what fails. None if that is the same.
    pub fn plain(&self, ways: &[Way]) -> Option<Self> {
        let way = match &self.choice {
            Some(choice) => ways.iter().find(|way| way.id == choice.way),
            None => ways.first(),
        };
        let on = way.into_iter().flat_map(|way| &way.fields).filter(|f| f.on);
        let settings: BTreeMap<_, _> = on.map(|f| (f.id.clone(), "off".to_owned())).collect();
        let id = match &self.choice {
            Some(choice) => Some(&choice.way),
            None => way.filter(|_| !settings.is_empty()).map(|way| &way.id),
        };
        let choice = id.map(|id| Choice {
            way: id.clone(),
            settings,
        });
        (choice != self.choice || !self.values.is_empty()).then(|| Self {
            choice,
            source: self.source.clone(),
            ..Self::default()
        })
    }
    /// Nothing that only a current program understands.
    pub fn usual(&self) -> bool {
        self.choice.is_none() && self.values.is_empty() && self.source.is_none()
    }
    pub fn way(&self) -> Option<&str> {
        self.choice.as_ref().map(|choice| choice.way.as_str())
    }
    /// A value that is lost is empty, and nobody can save an empty one.
    pub fn check(&self) -> std::result::Result<(), String> {
        let login = self.source.as_ref().and_then(|s| s.login.as_ref());
        if login.is_some_and(|login| login.secret.is_empty()) {
            return Err(
                "The saved sign-in of the repository cannot be read. Enter it again in the project's Settings.".into(),
            );
        }
        match self.values.0.iter().find(|(_, value)| value.is_empty()) {
            None => Ok(()),
            Some((name, _)) => Err(format!(
                "The value of {name} cannot be read. Enter it again in the project's Runtime."
            )),
        }
    }
}

fn file(repo: &str) -> String {
    let digest = digest(&format!("values of {}", repo.to_lowercase()));
    let name: String = digest[..8].iter().map(|b| format!("{b:02x}")).collect();
    format!("PROJECT_{name}")
}
pub(crate) fn saved(repo: &str) -> Option<Values> {
    match platform::saved_value(&file(repo)) {
        Ok(None) => Some(Values::default()),
        Ok(Some(text)) => serde_json::from_str(&text).ok(),
        Err(_) => None,
    }
}
fn save(repo: &str, values: &Values) -> std::io::Result<()> {
    let text = serde_json::to_string(values)?;
    let text = (!values.is_empty()).then_some(text);
    platform::save_private(&file(repo), text.as_deref())
}
fn chosen(db: &Connection, repo: &str) -> rusqlite::Result<Option<Choice>> {
    let choice = db
        .query_row(
            "SELECT choice FROM project_ways WHERE repo=?",
            [repo],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten();
    Ok(choice.and_then(|text| serde_json::from_str(&text).ok()))
}
/// What the jobs of this project get. Without a project it is the usual way.
pub(crate) fn setup(db: &Connection, repo: &str) -> rusqlite::Result<Setup> {
    let names = db
        .prepare_cached("SELECT name FROM project_values WHERE repo=?")?
        .query_map([repo], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut values = Values::default();
    if !names.is_empty() {
        values = saved(repo).unwrap_or_default();
        values.0.retain(|name, _| names.contains(name));
        // A job must not start without something that it needs.
        for name in names {
            values.0.entry(name).or_default();
        }
    }
    Ok(Setup {
        choice: chosen(db, repo)?,
        values,
        source: crate::projects::source::of(db, repo)?,
    })
}
/// The secret file goes with its project.
pub(crate) fn forget(repo: &str) {
    if let Err(e) = platform::save_private(&file(repo), None) {
        eprintln!("Cannot remove the values of a deleted project: {e}");
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Choose {
    repo: String,
    choice: Choice,
}
pub async fn choose(State(app): State<App>, Json(input): Json<Choose>) -> Result<StatusCode> {
    if !input.choice.valid() {
        return Err(Problem::invalid("Check the settings of this way."));
    }
    let changed = app.db.0.lock().unwrap().execute(
        "INSERT INTO project_ways(repo,choice) SELECT repo,?2 FROM projects WHERE repo=?1
         ON CONFLICT(repo) DO UPDATE SET choice=excluded.choice,tried=NULL",
        params![input.repo, json!(input.choice).to_string()],
    )?;
    if changed == 0 {
        return Err(Problem::conflict("This project does not exist any more."));
    }
    // Whoever changes it wants to know whether it works.
    let _ = begin(&app.db, &input.repo, "The settings changed.", None);
    Ok(StatusCode::NO_CONTENT)
}

/// What Assistant suggests about how the jobs of a project run. It names only
/// what changes.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Suggestion {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    way: Option<String>,
    /// Null empties a setting.
    #[serde(default)]
    settings: BTreeMap<String, Option<String>>,
}
/// One setting before and after, in the words of the computer.
#[derive(Serialize)]
pub struct Difference {
    pub name: String,
    pub before: String,
    pub after: String,
    /// What the computer says about something that is turned on or chosen.
    pub about: Option<String>,
}
impl Suggestion {
    /// The whole choice that this leads to, and what is different about it.
    pub fn resolve(&self, db: &Connection, repo: &str) -> Result<(Choice, Vec<Difference>)> {
        let computer = computer(db, repo)?.ok_or_else(|| {
            Problem::conflict(
                "This project has no computer. Choose one in the project's Runtime first.",
            )
        })?;
        // It tries the settings before they count.
        let ways = super::report(&computer, |report| Ok(report.ways.clone()))
            .ok()
            .flatten()
            .ok_or_else(|| {
                Problem::conflict(
                    "The project's computer is offline or did not say yet how it can run jobs.",
                )
            })?;
        let find = |id: &str| ways.iter().find(|way| way.id == id);
        let now = chosen(db, repo)?;
        let old = match &now {
            Some(choice) => find(&choice.way),
            None => ways.first(),
        };
        let way = match &self.way {
            Some(id) => find(id),
            None => old,
        }
        .ok_or_else(|| {
            let ids: Vec<_> = ways.iter().map(|way| way.id.as_str()).collect();
            Problem::invalid(format!("way must be one of {}.", ids.join(", ")))
        })?;
        if !way.problem.is_empty() {
            return Err(Problem::conflict(way.problem.clone()));
        }
        let same = old.is_some_and(|old| old.id == way.id);
        let kept = now.filter(|_| same).map(|choice| choice.settings);
        let before = kept.unwrap_or_default();
        let mut choice = Choice {
            way: way.id.clone(),
            settings: before.clone(),
        };
        for (id, value) in &self.settings {
            let Some(field) = way.fields.iter().find(|field| field.id == *id) else {
                return Err(Problem::invalid(format!(
                    "{} has no setting {id}. Read the view runsIn.",
                    way.name
                )));
            };
            let value = value.as_ref().map(|v| v.replace("\r\n", "\n"));
            match value.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
                Some(value) if field.kind == Kind::Switch && !["on", "off"].contains(&value) => {
                    return Err(Problem::invalid(format!(
                        "{id} is \"on\", \"off\" or null."
                    )));
                }
                // As it starts, so there is nothing to keep.
                Some(value) if field.kind == Kind::Switch && (value == "on") == field.on => {
                    choice.settings.remove(id)
                }
                Some(value) => choice.settings.insert(id.clone(), value.into()),
                None => choice.settings.remove(id),
            };
        }
        if !choice.valid() {
            return Err(Problem::invalid("Check the settings of this way."));
        }
        let mut changes = Vec::new();
        if !same {
            changes.push(Difference {
                name: "Runs in".into(),
                before: old.map_or("Not offered any more", |old| &old.name).into(),
                after: way.name.clone(),
                about: Some(way.about.clone()).filter(|about| !about.is_empty()),
            });
        }
        for field in &way.fields {
            let (old, new) = (before.get(&field.id), choice.settings.get(&field.id));
            let shown = |value: Option<&String>| match (field.kind, value) {
                (Kind::Switch, value) if field.is_on(value) => "On".into(),
                (Kind::Switch, _) => "Off".into(),
                (_, Some(value)) => value.clone(),
                (_, None) => "Not set".to_owned(),
            };
            if shown(old) == shown(new) {
                continue;
            }
            // What a switch opens and how a script runs decides about it.
            let on = match field.kind {
                Kind::Switch => field.is_on(new),
                Kind::Lines => new.is_some(),
                Kind::Text => false,
            } && !field.about.is_empty();
            changes.push(Difference {
                name: field.name.clone(),
                before: shown(old),
                after: shown(new),
                about: on.then(|| format!("{}: {}", field.name, field.about)),
            });
        }
        if changes.is_empty() {
            return Err(Problem::invalid("These settings are already in effect."));
        }
        Ok((choice, changes))
    }
    /// Tries a suggestion that a person approved for a stopped job, and lets
    /// `then` go on with it.
    pub(crate) fn start_then(
        &self,
        store: &Store,
        repo: &str,
        then: impl FnOnce(&Store) + Send + 'static,
    ) -> Result<()> {
        let (choice, _) = self.resolve(&store.0.lock().unwrap(), repo)?;
        let why = "Somebody approved new settings for a stopped job.";
        begin_then(store, repo, why, Some(choice), then).map_err(Problem::conflict)
    }
    /// Tries an approved suggestion. It counts from the moment that it passed,
    /// so jobs, and Assistant itself, never depend on settings that fail.
    pub fn start(&self, store: &Store, repo: &str) {
        let resolved = self.resolve(&store.0.lock().unwrap(), repo);
        let started = resolved
            .map_err(|problem| problem.to_string())
            .and_then(|(choice, _)| {
                begin(store, repo, "Somebody approved new settings.", Some(choice))
            });
        if let Err(reason) = started {
            let id = uuid::Uuid::new_v4().simple().to_string();
            let tried = json!({"state":"failed","detail":reason,"suggested":self,"id":id});
            record(store, repo, tried);
        }
    }
}

/// The ways of a computer that is connected now.
pub(crate) fn offered(computer: &str) -> Vec<Way> {
    let ways = super::report(computer, |report| Ok(report.ways.clone()));
    ways.ok().flatten().unwrap_or_default()
}
/// The way for work outside of where this project's jobs run now, or outside of
/// the given way.
pub(crate) fn outside(
    db: &Connection,
    repo: &str,
    of: Option<&str>,
) -> rusqlite::Result<Option<Way>> {
    let Some(computer) = computer(db, repo)? else {
        return Ok(None);
    };
    let ways = offered(&computer);
    let now = match of.map(str::to_owned) {
        None => chosen(db, repo)?.map(|choice| choice.way),
        given => given,
    };
    let now = match now {
        Some(way) => Some(way),
        None => ways.first().map(|way| way.id.clone()),
    };
    Ok(ways
        .into_iter()
        .find(|way| way.outside && way.problem.is_empty())
        .filter(|way| now.is_some_and(|now| now != way.id)))
}
/// What Assistant could do on the computer, as the page shows it.
pub(crate) struct Cure {
    pub problem: String,
    pub plan: String,
    /// The way that does not work, if a test found that and not the computer.
    pub tested: Option<String>,
}
/// The failed test of a project, if the computer said what would solve it, and
/// the settings that were only suggested.
fn curable(db: &Connection, repo: &str) -> rusqlite::Result<Option<(Cure, Option<Choice>)>> {
    let tried = tried(db, repo)?;
    let (Some("failed"), Some(plan)) = (tried["state"].as_str(), tried["remedy"].as_str()) else {
        return Ok(None);
    };
    let suggested: Option<Choice> = serde_json::from_value(tried["suggested"].clone()).ok();
    let way = match &suggested {
        Some(choice) => Some(choice.way.clone()),
        None => chosen(db, repo)?.map(|choice| choice.way),
    };
    let cure = way.map(|way| Cure {
        problem: tried["detail"].as_str().unwrap_or_default().into(),
        plan: plan.into(),
        tested: Some(way),
    });
    Ok(cure.map(|cure| (cure, suggested)))
}
/// Tries the settings again whose test failed, after their problem was solved.
/// Not if somebody chose something else in the meantime.
pub(crate) fn again(store: &Store, repo: &str) {
    let failed = curable(&store.0.lock().unwrap(), repo);
    if let Ok(Some((_, suggested))) = failed {
        let _ = begin(store, repo, "Assistant repaired the computer.", suggested);
    }
}
/// Why no job of this project can start now, or why the test of its settings
/// failed, and what would solve it.
pub(crate) fn remedy(db: &Connection, repo: &str) -> rusqlite::Result<Option<Cure>> {
    let Some(computer) = computer(db, repo)? else {
        return Ok(None);
    };
    let chosen = chosen(db, repo)?;
    let id = chosen.as_ref().map(|choice| choice.way.as_str());
    let found = super::report(&computer, |report| {
        Ok(report
            .way(id)
            .filter(|way| !way.problem.is_empty() && !way.remedy.is_empty())
            .map(|way| Cure {
                problem: way.problem.clone(),
                plan: way.remedy.clone(),
                tested: None,
            }))
    });
    match found.ok().flatten() {
        None => Ok(curable(db, repo)?.map(|(cure, _)| cure)),
        found => Ok(found),
    }
}
/// Why the test of the saved settings failed, if it did.
pub(crate) fn broken(db: &Connection, repo: &str) -> rusqlite::Result<Option<String>> {
    db.query_row(
        "SELECT tried->>'detail' FROM project_ways WHERE repo=?
         AND tried->>'state'='failed' AND tried->>'suggested' IS NULL",
        [repo],
        |r| r.get(0),
    )
    .optional()
}
/// How the jobs of a project run, for Assistant. It has the names of the
/// variables and never their values.
pub fn describe(db: &Connection, repo: &str, detailed: bool) -> rusqlite::Result<Value> {
    let computer = computer(db, repo)?;
    let known = computer.as_deref().map(|id| {
        db.query_row("SELECT name,ways FROM computers WHERE id=?", [id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
        })
    });
    let (name, ways) = known.transpose()?.unzip();
    let ways: Vec<Way> = ways
        .flatten()
        .and_then(|ways| serde_json::from_str(&ways).ok())
        .unwrap_or_default();
    let tried: Option<String> = db
        .query_row("SELECT tried FROM project_ways WHERE repo=?", [repo], |r| {
            r.get(0)
        })
        .optional()?
        .flatten();
    let mut tried: Value = tried
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    let now = chosen(db, repo)?.or_else(|| {
        ways.first().map(|way| Choice {
            way: way.id.clone(),
            settings: BTreeMap::new(),
        })
    });
    let mut all = json!({
        "computer": name,
        "online": computer.as_deref().is_some_and(super::online),
        "about": now
            .as_ref()
            .and_then(|now| ways.iter().find(|way| way.id == now.way))
            .map(|way| &way.about),
        "now": now,
    });
    if !detailed {
        all["lastTest"] = tried["state"].take();
        return Ok(all);
    }
    let names = db
        .prepare_cached("SELECT name FROM project_values WHERE repo=? ORDER BY name")?
        .query_map([repo], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    // The end of an output says why a step failed.
    let mut steps = db
        .prepare_cached(
            "SELECT title,ok,coalesce(finished,unixepoch())-created,
                    substr(coalesce(body,''),iif(ok=0,-6000,-400)) FROM project_way_steps
              WHERE repo=? ORDER BY id DESC LIMIT 40",
        )?
        .query_map([repo], |r| {
            Ok(json!({
                "step": r.get::<_, String>(0)?,
                "ok": r.get::<_, Option<bool>>(1)?,
                "seconds": r.get::<_, i64>(2)?,
                "output": r.get::<_, String>(3)?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    steps.reverse();
    all["ways"] = json!(ways);
    all["outsideAllowed"] = json!(crate::runner::outside::way(db, repo, None)?.is_some());
    all["lastOutsideWork"] = db
        .query_row(
            "SELECT state,plan,report FROM outside_work WHERE repo=? ORDER BY id DESC LIMIT 1",
            [repo],
            |r| {
                Ok(json!({
                    "state": r.get::<_, String>(0)?,
                    "plan": r.get::<_, String>(1)?,
                    "report": r.get::<_, Option<String>>(2)?,
                }))
            },
        )
        .optional()?
        .unwrap_or_default();
    all["variables"] = json!(names);
    if !tried.is_null() {
        tried["steps"] = json!(steps);
    }
    all["lastTest"] = tried;
    Ok(all)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Change {
    repo: String,
    name: String,
    /// Without one the value is removed.
    value: Option<String>,
}
/// Whether a project may have a variable of this name.
pub(crate) fn variable(name: &str) -> bool {
    let letter = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    !name.is_empty()
        && name.len() <= 100
        && name.bytes().all(letter)
        && !name.as_bytes()[0].is_ascii_digit()
        && !name.to_ascii_uppercase().starts_with("MERGEYARD_")
}
pub async fn value(State(app): State<App>, Json(input): Json<Change>) -> Result<StatusCode> {
    let Change { repo, name, value } = input;
    if !variable(&name) {
        return Err(Problem::invalid(
            "Use letters, digits and _ for the name. It cannot start with a digit or with MERGEYARD_.",
        ));
    }
    if value
        .as_ref()
        .is_some_and(|v| v.is_empty() || v.len() > 32 * 1024 || v.contains('\0'))
    {
        return Err(Problem::invalid(
            "Enter a value of up to 32,768 characters.",
        ));
    }
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    let known = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM projects WHERE repo=?)",
        [&repo],
        |r| r.get::<_, bool>(0),
    )?;
    if !known {
        return Err(Problem::conflict("This project does not exist any more."));
    }
    crate::feeds::by_hand(&tx, &repo, &name)?;
    put(&tx, &repo, &name, value)?;
    tx.commit()?;
    Ok(StatusCode::NO_CONTENT)
}
/// Saves or removes one value. The caller commits right after it, because a
/// file does not come back with the transaction.
pub(crate) fn put(tx: &Connection, repo: &str, name: &str, value: Option<String>) -> Result<()> {
    let mut values = saved(repo).unwrap_or_default();
    match value {
        Some(value) => {
            tx.execute(
                "INSERT OR IGNORE INTO project_values VALUES(?,?)",
                [repo, name],
            )?;
            values.0.insert(name.into(), value);
        }
        None => {
            tx.execute(
                "DELETE FROM project_values WHERE repo=? AND name=?",
                [repo, name],
            )?;
            values.0.remove(name);
        }
    }
    if values.0.len() > 100 {
        return Err(Problem::invalid("A project can have 100 values."));
    }
    save(repo, &values)
        .map_err(|_| Problem::invalid("Cannot save the value. Check the free disk space."))
}

struct Running {
    key: String,
    computer: String,
    handle: AbortHandle,
}
type Tests = HashMap<String, Running>;
/// The tests that run now, one for each project. Whoever needs the database as
/// well locks this first. The other order can stop the server for good.
static TESTS: LazyLock<Mutex<Tests>> = LazyLock::new(Default::default);
/// No test starts or ends while this is held. Do not hold the database when
/// you ask for it.
pub(crate) struct Quiet(MutexGuard<'static, Tests>);
pub(crate) fn quiet() -> Quiet {
    Quiet(TESTS.lock().unwrap())
}
impl Quiet {
    pub(crate) fn tests(&self, computer: &str) -> bool {
        self.0.values().any(|test| test.computer == computer)
    }
}
/// Whether the settings of this project are being tried now.
pub(crate) fn testing(repo: &str) -> bool {
    TESTS.lock().unwrap().contains_key(repo)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Test {
    repo: String,
}
pub async fn test(State(app): State<App>, Json(input): Json<Test>) -> Result<StatusCode> {
    // A suggestion that failed only because of the computer gets another chance.
    let last = tried(&app.db.0.lock().unwrap(), &input.repo)?;
    let suggested = (last["state"] == "failed" && last["blocked"] == true)
        .then(|| serde_json::from_value(last["suggested"].clone()).ok())
        .flatten();
    begin(
        &app.db,
        &input.repo,
        "Somebody started this test.",
        suggested,
    )
    .map_err(Problem::invalid)?;
    Ok(StatusCode::NO_CONTENT)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Clear {
    repo: String,
    field: String,
}
/// Deletes what a switch of the chosen way keeps, and says what became of it.
pub async fn clear(State(app): State<App>, Json(input): Json<Clear>) -> Result<Json<Value>> {
    let (computer, choice) = {
        let db = app.db.0.lock().unwrap();
        (computer(&db, &input.repo)?, chosen(&db, &input.repo)?)
    };
    let gone = || Problem::conflict("The project's computer is offline or does not offer this.");
    let (computer, way) = computer.zip(choice).ok_or_else(gone)?;
    let way = way.way;
    let connection = super::report(&computer, |report| {
        let offered = report.way(Some(&way)).is_some_and(|way| {
            way.fields
                .iter()
                .any(|field| field.id == input.field && !field.clear.is_empty())
        });
        Ok(offered.then_some(report.connection))
    })
    .ok()
    .flatten()
    .ok_or_else(gone)?;
    let op = Op::Clear {
        key: uuid::Uuid::new_v4().simple().to_string(),
        repo: input.repo,
        way,
        field: input.field,
    };
    let time = std::time::Duration::from_secs(120);
    let mut quiet = |_: &str| Ok(());
    let own = Setup::default();
    let work = call_with(&computer, connection, &own, op, &mut quiet);
    let reply = tokio::time::timeout(time, work)
        .await
        .map_err(|_| Problem::conflict("The computer did not answer in time."))?
        .map_err(Problem::conflict)?;
    Ok(Json(json!({ "text": reply.out })))
}
#[derive(Deserialize)]
pub struct Tested {
    repo: String,
}
/// What the last test did, for administrators.
pub async fn steps(
    State(app): State<App>,
    Query(input): Query<Tested>,
) -> std::result::Result<Json<Value>, StatusCode> {
    crate::api::entries(
        &app.db.0.lock().unwrap(),
        "SELECT id,kind,title,body,ok,created,finished FROM project_way_steps WHERE repo=? ORDER BY id DESC LIMIT 200",
        input.repo,
    )
    .map(|rows| Json(json!(rows)))
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}
/// The computer that runs the jobs of a project, if there is one. The only one
/// needs no choice, except where a sign-in was entered for another.
pub(crate) fn computer(db: &Connection, repo: &str) -> rusqlite::Result<Option<String>> {
    db.query_row(
        "SELECT id FROM computers WHERE pending=0 AND revoked IS NULL
         AND id=coalesce((SELECT computer FROM project_computers WHERE repo=?1),
            (SELECT max(id) FROM computers WHERE pending=0 AND revoked IS NULL HAVING count(*)=1
                AND NOT EXISTS(SELECT 1 FROM project_sources WHERE repo=?1)))",
        [repo],
        |r| r.get(0),
    )
    .optional()
}
/// Tries the chosen way with the project's settings, without its code. A newer
/// test replaces one that still runs. It says why it runs, because it can start
/// by itself. Settings that were only suggested are saved once they pass.
pub(super) fn begin(
    store: &Store,
    repo: &str,
    why: &str,
    suggested: Option<Choice>,
) -> std::result::Result<(), String> {
    begin_then(store, repo, why, suggested, |_| ())
}
/// `then` runs once suggested settings have passed and are in effect.
fn begin_then(
    store: &Store,
    repo: &str,
    why: &str,
    suggested: Option<Choice>,
    then: impl FnOnce(&Store) + Send + 'static,
) -> std::result::Result<(), String> {
    let (computer, mut setup) = {
        let db = store.0.lock().unwrap();
        let found = computer(&db, repo).and_then(|c| Ok((c, setup(&db, repo)?)));
        found.map_err(|_| Store::STATUS_ERROR)?
    };
    setup.check()?;
    let computer = computer.ok_or("Choose a computer for this project first.")?;
    let connection = connection(&computer)
        .ok_or("This computer is offline. Start MergeYard there and try again.")?;
    let before = setup
        .choice
        .as_ref()
        .map(|choice| json!(choice).to_string());
    if suggested.is_some() {
        setup.choice.clone_from(&suggested);
    }
    // What the page shows while and after it tries a suggestion.
    let note = move |mut tried: Value| {
        if let Some(choice) = &suggested {
            tried["suggested"] = json!(choice);
        }
        tried
    };
    let key = format!("test-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    // Until the new test is in there, the old one cannot record any more.
    let mut tests = TESTS.lock().unwrap();
    // Such work starts only while nobody holds the tests, so neither of the two
    // can begin during the other.
    if crate::runner::outside::busy(&store.0.lock().unwrap(), &computer)
        .map_err(|_| Store::STATUS_ERROR)?
    {
        return Err("Assistant works on this computer now. Try again once it has finished.".into());
    }
    store.clear_activity(Record::Way(repo))?;
    Opening::new(store, Record::Way(repo)).note(why)?;
    record(
        store,
        repo,
        note(json!({"state":"running","detail":"Starting"})),
    );
    let (store, name, own) = (store.clone(), repo.to_owned(), key.clone());
    let at = computer.clone();
    let work = tokio::spawn(async move {
        let op = Op::Try {
            key: key.clone(),
            repo: name.clone(),
            address: setup.source.as_ref().map(|source| source.url.clone()),
            choice: setup.choice.clone(),
            values: setup.values.clone(),
        };
        let mut opening = Opening::new(&store, Record::Way(&name));
        let mut line = |text: &str| {
            let tests = TESTS.lock().unwrap();
            if tests.get(&name).is_none_or(|test| test.key != key) {
                return Err("A newer test replaced this one.".into());
            }
            if opening.line(text)? {
                let text: String = text.chars().take(200).collect();
                record(
                    &store,
                    &name,
                    note(json!({"state":"running","detail":text})),
                );
            }
            Ok(())
        };
        let reply = call_with(&computer, connection, &setup, op, &mut line).await;
        // The page can then say when this problem is gone.
        let blocked = !matches!(&reply, Ok(reply) if reply.code == 0)
            && has_problem(&store, &computer, connection, setup.way()).await;
        let mut tests = TESTS.lock().unwrap();
        if tests.get(&name).is_none_or(|test| test.key != key) {
            return;
        }
        tests.remove(&name);
        let _ = opening.close(&reply);
        let mut tried = match reply {
            Ok(reply) => {
                let agents = reply.agents.unwrap_or_default();
                let state = if reply.code == 0 { "passed" } else { "failed" };
                let mut tried = json!({"state":state,"detail":reply.out,"agents":agents.iter().map(shorter).collect::<Vec<_>>()});
                if reply.code != 0 && !reply.remedy.is_empty() {
                    tried["remedy"] = json!(reply.remedy);
                }
                tried
            }
            Err(reason) => json!({"state":"failed","detail":reason}),
        };
        // The page loads the steps of a test that it did not see run.
        tried["id"] = json!(key);
        if blocked {
            tried["blocked"] = json!(true);
        }
        let tried = note(tried);
        let mut saved = false;
        if tried["state"] == "passed" && !tried["suggested"].is_null() {
            // Not if somebody chose something else in the meantime.
            let changed = store.0.lock().unwrap().execute(
                "UPDATE project_ways SET choice=?2 WHERE repo=?1 AND choice IS ?3",
                params![name, tried["suggested"].to_string(), before],
            );
            saved = matches!(changed, Ok(1..));
        }
        record(&store, &name, tried);
        drop(tests);
        if saved {
            then(&store);
        }
    });
    let running = Running {
        key: own,
        computer: at,
        handle: work.abort_handle(),
    };
    if let Some(old) = tests.insert(repo.into(), running) {
        old.handle.abort();
    }
    Ok(())
}
/// Whether the computer is gone, or cannot run jobs in this way now.
async fn has_problem(store: &Store, computer: &str, connection: u64, way: Option<&str>) -> bool {
    super::server::look(store, computer, connection).await;
    super::report(computer, |report| {
        Ok(report.connection == connection
            && report.way(way).is_none_or(|way| way.problem.is_empty()))
    })
    .ok()
        != Some(true)
}
/// What the last test of this project came to. Null without one.
pub(crate) fn tried(db: &Connection, repo: &str) -> rusqlite::Result<Value> {
    let tried: Option<String> = db
        .query_row("SELECT tried FROM project_ways WHERE repo=?", [repo], |r| {
            r.get(0)
        })
        .optional()?
        .flatten();
    Ok(tried
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default())
}
/// An agent found out during its work that nobody is signed in where it runs.
/// The page then offers the sign-in for that place.
pub(crate) async fn signed_out(
    store: &Store,
    repo: &str,
    computer: &str,
    setup: &Setup,
    agent: &str,
) {
    let apart = offered(computer)
        .iter()
        .find(|way| setup.way().is_none_or(|id| way.id == id))
        .is_some_and(|way| way.agents);
    if !apart {
        return super::look(store, computer).await;
    }
    if repo.is_empty() || testing(repo) {
        return;
    }
    let Ok(mut last) = tried(&store.0.lock().unwrap(), repo) else {
        return;
    };
    if last.is_null() {
        // Only a test looks there.
        let _ = begin(store, repo, "An agent was not signed in.", None);
        return;
    }
    let mut agents = last["agents"].as_array().cloned().unwrap_or_default();
    agents.retain(|found| found["id"] != agent);
    agents.push(json!({"id":agent,"signedOut":true,"signedIn":false}));
    last["agents"] = json!(agents);
    record(store, repo, last);
}
fn shorter(agent: &agents::Installed) -> Value {
    let mut result = json!({"id":agent.id,"signedOut":agent.signed_out,"signedIn":agent.signed_in});
    if agent.computer_account {
        result["computerAccount"] = json!(true);
    }
    if !agent.account_problem.is_empty() {
        result["accountProblem"] = json!(agent.account_problem);
    }
    result
}
fn record(store: &Store, repo: &str, tried: Value) {
    let db = store.0.lock().unwrap();
    let _ = db.execute(
        "INSERT INTO project_ways(repo,tried) SELECT repo,?2 FROM projects WHERE repo=?1
         ON CONFLICT(repo) DO UPDATE SET tried=excluded.tried",
        params![repo, tried.to_string()],
    );
}
/// The choice for an agent's sign-in, which every project on this computer
/// with the same way shares.
pub(super) fn of(store: &Store, repo: &str) -> Option<Choice> {
    chosen(&store.0.lock().unwrap(), repo).ok().flatten()
}
/// Where a project's jobs run now, in words for people. An earlier program does
/// not say how.
pub fn place(db: &Connection, computer: &str, name: &str, setup: &Setup) -> String {
    let ways = db.query_row("SELECT ways FROM computers WHERE id=?", [computer], |r| {
        r.get::<_, Option<String>>(0)
    });
    let ways: Vec<Way> = ways
        .ok()
        .flatten()
        .and_then(|ways| serde_json::from_str(&ways).ok())
        .unwrap_or_default();
    // Without a choice it is the usual one.
    let way = ways
        .iter()
        .find(|way| setup.way().is_none_or(|id| way.id == id));
    way.map_or_else(|| name.into(), |way| format!("{name} · {}", way.name))
}
/// The same in the words of a message. It names the way only if agents have a
/// sign-in of their own there.
pub(crate) fn spot(computer: &str, name: &str, setup: &Setup) -> String {
    offered(computer)
        .iter()
        .find(|way| setup.way().is_none_or(|id| way.id == id))
        .filter(|way| way.agents)
        .map_or_else(
            || name.into(),
            |way| format!("{name} ({})", way.name.to_lowercase()),
        )
}
/// What was tried on another computer says nothing about this one.
pub(crate) fn moved(store: &Store, repo: &str) -> rusqlite::Result<usize> {
    let mut tests = TESTS.lock().unwrap();
    if let Some(old) = tests.remove(repo) {
        old.handle.abort();
    }
    let db = store.0.lock().unwrap();
    db.execute("UPDATE project_ways SET tried=NULL WHERE repo=?", [repo])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_choice_has_only_short_plain_settings() {
        let choice = |way: &str, value: &str| Choice {
            way: way.into(),
            settings: [("image".to_owned(), value.to_owned())].into(),
        };
        assert!(choice("container", "debian:13").valid());
        assert!(choice("container", "one\n\ttwo").valid());
        for (way, value) in [("", "a"), ("container", " "), ("container", "a\rb")] {
            assert!(!choice(way, value).valid());
        }
        assert!(!choice("container", &"a".repeat(8001)).valid());
    }

    #[test]
    fn a_lost_value_stops_the_work_and_a_secret_is_never_printed() {
        let mut setup = Setup::default();
        assert!(setup.usual() && setup.check().is_ok());
        assert!(setup.plain(&[]).is_none());
        setup.values.0.insert("FEED".into(), "secret-1".into());
        assert!(!setup.usual() && setup.check().is_ok());
        assert!(setup.plain(&[]).unwrap().usual());
        // A switch that starts on can be what fails.
        let field = json!({"id":"docker","name":"Docker","kind":"switch","on":true});
        let way = json!({"id":"container","name":"Container","fields":[field]});
        let ways: Vec<Way> = vec![serde_json::from_value(way).unwrap()];
        let bare = Setup::default().plain(&ways).unwrap();
        assert_eq!(bare.choice.as_ref().unwrap().settings["docker"], "off");
        assert!(bare.plain(&ways).is_none());
        assert!(!format!("{setup:?}").contains("secret-1"));
        setup.values.0.insert("KEY".into(), "one\"1\ntwo".into());
        let shown = setup.values.shown();
        for text in [
            "secret-1",
            "one\"1\ntwo",
            "one\\\"1\\ntwo",
            "one\\\"1",
            "two",
        ] {
            assert!(shown.iter().any(|s| s == text), "{text}");
        }
        let feed = "Username=me;Password=secret-2;ValidAuthenticationTypes=Basic";
        setup.values.0.insert("NUGET".into(), feed.into());
        assert!(setup.values.shown().iter().any(|s| s == "secret-2"));
        setup.values.0.insert("TOKEN".into(), String::new());
        assert!(setup.check().unwrap_err().contains("TOKEN"));
    }
}
