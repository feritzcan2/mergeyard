use crate::{App, store::Store};
use axum::{Json, extract::State, http::StatusCode};
use rusqlite::params;
use serde::Deserialize;

#[derive(Deserialize)]
pub struct Project {
    repo: String,
    #[serde(default)]
    excluded: Vec<String>,
    #[serde(default)]
    revision: i64,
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
        tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
        tx.commit()?;
        Ok(true)
    }
}
pub async fn save(State(app): State<App>, Json(p): Json<Project>) -> StatusCode {
    if !valid_repo(&p.repo)
        || p.revision < 0
        || p.revision == i64::MAX
        || p.excluded.len() > 500
        || p.excluded.iter().any(|name| {
            name.is_empty()
                || name.len() > 100
                || !name
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_[]".contains(&c))
        })
    {
        return StatusCode::BAD_REQUEST;
    }
    match app.db.save_project(&p) {
        Ok(true) => StatusCode::NO_CONTENT,
        Ok(false) => StatusCode::CONFLICT,
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
}
