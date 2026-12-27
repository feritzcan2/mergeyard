use crate::{App, store::Store};
use axum::{Json, extract::State, http::StatusCode};
use rusqlite::params;
use serde::Deserialize;

#[derive(Deserialize)]
pub struct Project {
    pub(crate) repo: String,
    #[serde(default)]
    pub(crate) excluded: Vec<String>,
    #[serde(default)]
    pub(crate) revision: i64,
}

pub fn valid_repo(repo: &str) -> bool {
    !repo.is_empty()
        && repo.len() <= 150
        && repo.split('/').count() == 2
        && repo.split('/').all(|s| {
            !s.is_empty()
                && s != "."
                && s != ".."
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        })
}

impl Store {
    fn save_project(&self, p: &Project) -> rusqlite::Result<bool> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let out = Self::save_project_in(&tx, p)?;
        if out {
            tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
            tx.commit()?;
        }
        Ok(out)
    }
    pub(crate) fn save_project_in(
        tx: &rusqlite::Transaction<'_>,
        p: &Project,
    ) -> rusqlite::Result<bool> {
        if p.revision==0 {
            if tx.execute("INSERT INTO projects(repo) SELECT ?1 WHERE NOT EXISTS (SELECT 1 FROM projects WHERE repo=?1 COLLATE NOCASE)",[&p.repo])?==0 {
                return Ok(false)
            }
        }else if !tx.query_row("SELECT EXISTS(SELECT 1 FROM projects WHERE repo=? AND coalesce((SELECT max(revision) FROM scopes WHERE repo=projects.repo),1)=?)",params![p.repo,p.revision], |row|row.get::<_,bool>(0))? {
            return Ok(false)
        }
        let mut logins = p
            .excluded
            .iter()
            .map(|name| name.to_ascii_lowercase())
            .collect::<Vec<_>>();
        logins.sort();
        logins.dedup();
        tx.execute(
            "INSERT INTO scopes(repo,revision,excluded) VALUES(?,?,?)",
            params![p.repo, p.revision + 1, logins.join(",")],
        )?;
        Ok(true)
    }
}
pub async fn save(State(app): State<App>, Json(p): Json<Project>) -> StatusCode {
    if !p.valid() {
        return StatusCode::BAD_REQUEST;
    }
    match app.db.save_project(&p) {
        Ok(true) => StatusCode::NO_CONTENT,
        Ok(false) => StatusCode::CONFLICT,
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

// No row preserves existing project behavior. An explicit empty allow-list
// revokes all drafts, including previously approved but unpublished edits.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct DraftPolicy {
    pub(crate) repo: String,
    pub(crate) version: i64,
    pub(crate) all: bool,
    pub(crate) paths: Vec<String>,
    // Omitted settings keep their current value.
    #[serde(default)]
    pub(crate) auto_publish: Option<bool>,
    #[serde(default)]
    pub(crate) automation: Option<bool>,
    #[serde(default)]
    pub(crate) branch_push: Option<PushMode>,
}
/// May tested changes go to the pull request's own branch?
#[derive(Clone, Copy, Deserialize, serde::Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum PushMode {
    Off,
    Ask,
    Auto,
}
pub(crate) fn push_mode(db: &rusqlite::Connection, repo: &str) -> rusqlite::Result<PushMode> {
    let mode = db.query_row(
        "SELECT coalesce((SELECT mode FROM push_policy WHERE repo=?),0)",
        [repo],
        |r| r.get::<_, i64>(0),
    )?;
    Ok(match mode {
        1 => PushMode::Ask,
        2 => PushMode::Auto,
        _ => PushMode::Off,
    })
}
fn code_setting(db: &rusqlite::Connection, repo: &str, column: &str) -> rusqlite::Result<bool> {
    db.query_row(
        &format!("SELECT coalesce((SELECT {column} FROM code_policy WHERE repo=?),0)"),
        [repo],
        |r| r.get(0),
    )
}
/// May a change include files that GitHub Actions runs with secrets?
pub(crate) fn allows_automation(db: &rusqlite::Connection, repo: &str) -> rusqlite::Result<bool> {
    code_setting(db, repo, "automation")
}
/// May a tested change open its draft PR without an administrator?
pub(crate) fn publishes_drafts(db: &rusqlite::Connection, repo: &str) -> rusqlite::Result<bool> {
    code_setting(db, repo, "auto_publish")
}
/// A step without a selected file needs at least one allowed directory.
pub(crate) fn allows_step(
    db: &rusqlite::Connection,
    repo: &str,
    path: &str,
) -> rusqlite::Result<bool> {
    if !path.is_empty() {
        return Ok(allows_draft(db, repo, path)?
            && (!crate::edits::automation_path(path) || allows_automation(db, repo)?));
    }
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM projects p LEFT JOIN draft_policy d USING(repo)
        WHERE p.repo=? AND (d.paths IS NULL OR json_array_length(d.paths)>0))",
        [repo],
        |r| r.get(0),
    )
}
pub(crate) fn allows_draft(
    db: &rusqlite::Connection,
    repo: &str,
    path: &str,
) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM projects p LEFT JOIN draft_policy d USING(repo)
        WHERE p.repo=?1 AND (d.paths IS NULL OR EXISTS(
           SELECT 1 FROM json_each(d.paths) WHERE instr(?2,value)=1)))",
        params![repo, path],
        |r| r.get(0),
    )
}

impl DraftPolicy {
    pub(crate) fn save(&self, tx: &rusqlite::Transaction<'_>) -> rusqlite::Result<bool> {
        let paths = (!self.all).then(|| serde_json::to_string(&self.paths).unwrap());
        if tx.execute(
            "INSERT INTO draft_policy(repo,version,paths)
            SELECT repo,?2+1,?3 FROM projects WHERE repo=?1
              AND coalesce((SELECT version FROM draft_policy WHERE repo=?1),0)=?2
            ON CONFLICT(repo) DO UPDATE SET paths=excluded.paths,version=excluded.version",
            params![self.repo, self.version, paths],
        )? != 1
        {
            return Ok(false);
        }
        tx.execute(
            "INSERT INTO code_policy(repo,auto_publish,automation) VALUES(?1,coalesce(?2,0),coalesce(?3,0))
             ON CONFLICT(repo) DO UPDATE SET auto_publish=coalesce(?2,auto_publish),automation=coalesce(?3,automation)",
            params![self.repo, self.auto_publish, self.automation],
        )?;
        if let Some(mode) = self.branch_push {
            tx.execute(
                "INSERT INTO push_policy(repo,mode) VALUES(?1,?2)
                 ON CONFLICT(repo) DO UPDATE SET mode=excluded.mode",
                params![self.repo, mode as i64],
            )?;
        }
        Ok(true)
    }
}
pub async fn drafts(State(app): State<App>, Json(policy): Json<DraftPolicy>) -> StatusCode {
    if !policy.valid() {
        return StatusCode::BAD_REQUEST;
    }
    let write = || -> rusqlite::Result<bool> {
        let mut db = app.db.0.lock().unwrap();
        let tx = db.transaction()?;
        if !policy.save(&tx)? {
            return Ok(false);
        }
        crate::workflow::refresh_draft_problem(&tx, &policy.repo)?;
        tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
        tx.commit()?;
        Ok(true)
    };
    match write() {
        Ok(true) => StatusCode::NO_CONTENT,
        Ok(false) => StatusCode::CONFLICT,
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

impl Project {
    pub(crate) fn valid(&self) -> bool {
        valid_repo(&self.repo)
            && (0..i64::MAX).contains(&self.revision)
            && self.excluded.len() <= 500
            && self.excluded.iter().all(|name| {
                !name.is_empty()
                    && name.len() <= 100
                    && name
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"-_[]".contains(&c))
            })
    }
}

impl DraftPolicy {
    pub(crate) fn valid(&self) -> bool {
        valid_repo(&self.repo)
            && (0..i64::MAX).contains(&self.version)
            && (!self.all || self.paths.is_empty())
            && crate::agents::valid_paths(&self.paths)
    }
}
