use crate::{
    App,
    changes::Problem,
    connections::{check, setting},
    store::Store,
};
use axum::{Extension, Json, extract::State, http::StatusCode};
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;

pub mod delete;
pub mod source;

#[derive(Deserialize)]
pub struct Project {
    pub(crate) repo: String,
    #[serde(default)]
    pub(crate) excluded: Vec<String>,
    #[serde(default)]
    pub(crate) revision: i64,
}

pub use crate::computers::valid_repo;
/// How a project is named in addresses and tables: by its repository on
/// GitHub, or by a key of its own.
pub(crate) fn valid_project(repo: &str) -> bool {
    valid_repo(repo) || crate::computers::source::valid_key(repo)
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
pub async fn save(
    State(app): State<App>,
    Json(p): Json<Project>,
) -> crate::changes::Result<StatusCode> {
    use crate::changes::Problem;
    if !p.valid() {
        return Err(Problem::invalid(if valid_repo(&p.repo) {
            "Enter up to 500 GitHub usernames, separated by commas."
        } else {
            "Enter a repository as owner/name."
        }));
    }
    if !app.db.save_project(&p)? {
        return Err(Problem::conflict(if p.revision == 0 {
            "This project already exists."
        } else {
            "Someone changed this setting meanwhile. Check it and enter your change again."
        }));
    }
    Ok(StatusCode::NO_CONTENT)
}

/// The projects from the setup wizard whose first conversation goes on. It
/// ends with the first workflow, or earlier when a person leaves it.
pub(crate) const TABLES: &str =
    "CREATE TABLE IF NOT EXISTS introductions(repo TEXT PRIMARY KEY REFERENCES projects);";
/// Whether the agent still introduces itself to the people of this project.
pub(crate) fn introducing(db: &rusqlite::Connection, repo: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM introductions WHERE repo=?1)
            AND NOT EXISTS(SELECT 1 FROM workflows WHERE repo=?1)",
        [repo],
        |r| r.get(0),
    )
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Leave {
    repo: String,
}
/// A person goes on without the first conversation.
pub async fn leave(
    State(app): State<App>,
    Json(input): Json<Leave>,
) -> crate::changes::Result<StatusCode> {
    app.db
        .0
        .lock()
        .unwrap()
        .execute("DELETE FROM introductions WHERE repo=?", [&input.repo])?;
    Ok(StatusCode::NO_CONTENT)
}

fn name(text: &str) -> crate::changes::Result<&str> {
    let name = text.trim();
    if name.is_empty() || name.chars().count() > 80 || name.chars().any(char::is_control) {
        return Err(Problem::invalid(
            "Enter a project name of up to 80 characters.",
        ));
    }
    Ok(name)
}
fn create(tx: &rusqlite::Transaction<'_>, repo: &str, name: &str) -> crate::changes::Result<()> {
    let project = Project {
        repo: repo.into(),
        excluded: Vec::new(),
        revision: 0,
    };
    if !Store::save_project_in(tx, &project)? {
        return Err(Problem::conflict(
            "This repository already has a project. Choose it at the top of the menu.",
        ));
    }
    tx.execute(
        "INSERT INTO project_names(repo,name) VALUES(?,?)",
        params![repo, name],
    )?;
    tx.execute("INSERT INTO introductions(repo) VALUES(?)", [repo])?;
    Ok(())
}

/// A new project from the setup wizard.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Setup {
    name: String,
    repo: String,
    /// The added GitHub account that listed the repository.
    account: Option<String>,
}
impl Store {
    // One transaction: the wizard never leaves a project without its name.
    fn setup_project(&self, input: &Setup) -> crate::changes::Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        // A repeated request after a lost answer changes nothing.
        let known = tx
            .query_row(
                "SELECT name FROM project_names WHERE repo=?",
                [&input.repo],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        if known.as_deref() == Some(input.name.trim()) {
            return Ok(());
        }
        create(&tx, &input.repo, input.name.trim())?;
        tx.commit()?;
        Ok(())
    }
}
pub async fn setup(
    State(app): State<App>,
    Extension(actor): Extension<crate::Access>,
    Json(input): Json<Setup>,
) -> crate::changes::Result<StatusCode> {
    name(&input.name)?;
    if !valid_repo(&input.repo) {
        return Err(Problem::invalid("Choose a GitHub repository."));
    }
    app.db.setup_project(&input)?;
    if let Some(account) = &input.account {
        let db = app.db.0.lock().unwrap();
        crate::github::accounts::assign(
            &db,
            &actor.device,
            Some(account),
            std::slice::from_ref(&input.repo),
        )?;
    }
    Ok(StatusCode::NO_CONTENT)
}

/// The repositories that the GitHub App and the saved read-only tokens can list,
/// newest first.
pub async fn repositories() -> crate::changes::Result<Json<Value>> {
    const PAGES: usize = 5;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| Problem::upstream("Could not contact GitHub."))?;
    let mut sources = Vec::new();
    for token in crate::github::listing().await.map_err(|_| {
        Problem::upstream(
            "GitHub did not list the repositories of the GitHub App. Check it under Integrations → GitHub.",
        )
    })? {
        sources.push((token, "/installation/repositories?", None));
    }
    if let Some(token) = setting("MERGEYARD_GITHUB_TOKEN") {
        sources.push((token, "/user/repos?sort=pushed&", None));
    }
    // Last, so that a repository keeps the usual access where that reaches it.
    let accounts = crate::github::accounts::saved().map_err(|issue| Problem::conflict(issue.1))?;
    for account in accounts {
        let of = json!({"id":account.id(),"name":account.name});
        sources.push((account.read, "/user/repos?sort=pushed&", Some(of)));
    }
    let mut found = Vec::new();
    let mut seen = HashSet::new();
    let mut more = false;
    // An added account that fails does not hide the repositories of the others.
    let mut failed = Vec::new();
    'sources: for (token, path, account) in sources {
        for page in 1..=PAGES {
            let path = format!("{path}per_page=100&page={page}");
            let reply = check::reply("GitHub", check::github(&client, &token, &path)).await;
            if let Some(account) = &account
                && !matches!(reply, Ok((200, ..)))
            {
                failed.push(account["name"].clone());
                continue 'sources;
            }
            let (status, _, body) = reply.map_err(|e| Problem::upstream(e.message()))?;
            // An installation wraps its list in an object.
            let list = body["repositories"].as_array().or(body.as_array());
            let Some(items) = list.filter(|_| status == 200) else {
                return Err(Problem::upstream(
                    "GitHub did not list repositories for the saved access.",
                ));
            };
            for r in items {
                if let Some(repo) = r["full_name"].as_str().filter(|s| valid_repo(s))
                    && r["archived"] != true
                    && seen.insert(repo.to_ascii_lowercase())
                {
                    let pushed = r["pushed_at"].as_str().unwrap_or_default().to_owned();
                    let mut item = json!({"repo":repo,"private":r["private"]==true});
                    if let Some(account) = &account {
                        item["account"] = account.clone();
                    }
                    found.push((pushed, item));
                }
            }
            if items.len() < 100 {
                break;
            }
            more |= page == PAGES;
        }
    }
    // The two lists are ordered differently.
    found.sort_by(|a, b| b.0.cmp(&a.0));
    let found: Vec<_> = found.into_iter().map(|(_, repo)| repo).collect();
    Ok(Json(
        json!({"repositories":found,"more":more,"failed":failed}),
    ))
}

impl Project {
    pub(crate) fn valid(&self) -> bool {
        valid_project(&self.repo)
            && (self.revision > 0 || valid_repo(&self.repo))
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
