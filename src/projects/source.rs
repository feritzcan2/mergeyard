//! Projects whose repository MergeYard reaches only with Git, by its address.
//! A project without such an address is one on GitHub. Pull requests, issues
//! and deployments belong to a service and not to Git, so work here starts
//! from a schedule or a request, and its result is a branch.
use crate::{
    Access, App,
    access::digest,
    changes::{Problem, Result, verify_admin},
    computers::{
        self, Op,
        source::{Login, Refs, Source},
        ways,
    },
    platform,
    store::Store,
    workflow::{Flow, StepKind, triggers::Trigger},
};
use axum::{
    Extension, Json,
    extract::State,
    http::{HeaderMap, StatusCode, header::HOST},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;

/// The secret of a saved sign-in is in a file of its own. `username` says that
/// there is one.
pub(crate) const TABLES: &str = "CREATE TABLE IF NOT EXISTS project_sources(repo TEXT PRIMARY KEY REFERENCES projects,url TEXT UNIQUE NOT NULL,username TEXT,lend INTEGER NOT NULL DEFAULT 1);";

/// What Assistant has to know to plan work for such a project.
pub(crate) const GUIDE: &str = include_str!("source.txt");

fn file(repo: &str) -> String {
    let name: String = digest(&format!("sign-in of {repo}"))[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    format!("SOURCE_{name}")
}
pub(crate) fn forget(repo: &str) {
    if let Err(e) = platform::save_private(&file(repo), None) {
        eprintln!("Cannot remove the sign-in of a deleted project: {e}");
    }
}
/// None for a project on GitHub.
pub(crate) fn of(db: &Connection, repo: &str) -> rusqlite::Result<Option<Source>> {
    db.query_row(
        "SELECT url,username,lend FROM project_sources WHERE repo=?",
        [repo],
        |r| {
            let username: Option<String> = r.get(1)?;
            Ok(Source {
                url: r.get(0)?,
                // One that is lost stays empty, and no job starts with it.
                login: username.map(|username| {
                    let saved = platform::saved_value(&file(repo)).ok().flatten();
                    let saved = saved.and_then(|text| serde_json::from_str::<Login>(&text).ok());
                    // During a change the file can be newer than this row. Two
                    // sign-ins must not become one.
                    saved
                        .filter(|login| login.username == username)
                        .unwrap_or(Login {
                            username,
                            secret: String::new(),
                        })
                }),
                lend: r.get(2)?,
                author: None,
            })
        },
    )
    .optional()
}
pub(crate) fn known(db: &Connection, repo: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM project_sources WHERE repo=?)",
        [repo],
        |r| r.get(0),
    )
}

/// A new key that people can recognize, because it stands where the other
/// projects have their repository. Two servers can have the same name.
fn key(url: &str) -> String {
    let last = url.trim_end_matches('/').rsplit(['/', ':']).next();
    let name: String = last
        .unwrap_or_default()
        .trim_end_matches(".git")
        .to_ascii_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let name = name.get(..40).unwrap_or(&name).trim_matches('-');
    let name = if name.is_empty() { "git" } else { name };
    format!("{name}-{}", &uuid::Uuid::new_v4().simple().to_string()[..8])
}

/// Asks a computer, because the server may not reach the address itself.
async fn ask(
    store: &Store,
    computer: Option<String>,
    source: Source,
) -> std::result::Result<Refs, String> {
    let computer = computer.ok_or("Choose a computer for this project in its Runtime.")?;
    let setup = ways::Setup {
        source: Some(source.clone()),
        ..Default::default()
    };
    setup.check()?;
    let name: String = store
        .read(|db| {
            db.query_row("SELECT name FROM computers WHERE id=?", [&computer], |r| {
                r.get(0)
            })
        })
        .map_err(|_| Store::STATUS_ERROR)?;
    let op = Op::Refs {
        source: Box::new(source),
    };
    let reply = computers::ask(&computer, &name, &setup, op, Duration::from_secs(90)).await?;
    match reply.refs {
        Some(refs) if reply.code == 0 => Ok(refs.checked()),
        _ => Err(reply.out),
    }
}
/// Whether its computer is away. Work that needs the branches can wait for it.
pub(crate) fn away(db: &Connection, repo: &str) -> rusqlite::Result<bool> {
    Ok(known(db, repo)?
        && ways::computer(db, repo)?.is_some_and(|computer| !computers::answers(&computer)))
}
/// The branches now. None for a project on GitHub.
pub(crate) async fn refs(store: &Store, repo: &str) -> std::result::Result<Option<Refs>, String> {
    let found = store
        .read(|db| Ok((of(db, repo)?, ways::computer(db, repo)?)))
        .map_err(|_| Store::STATUS_ERROR)?;
    match found {
        (None, _) => Ok(None),
        (Some(source), computer) => ask(store, computer, source).await.map(Some),
    }
}

/// What needs more than Git.
pub(crate) fn fits(db: &Connection, repo: &str, flow: &Flow) -> Result<()> {
    if !known(db, repo)? {
        if flow
            .triggers
            .iter()
            .any(|t| matches!(t, Trigger::Branch { .. }))
        {
            return Err(Problem::invalid(
                "A branch trigger is for a project with only a Git address. On GitHub, start with opened pull requests or with a merge into the branch.",
            ));
        }
        return Ok(());
    }
    if !flow.entry.is_empty()
        || !flow.merged.is_empty()
        || flow
            .triggers
            .iter()
            .any(|t| matches!(t, Trigger::Issue { .. }))
    {
        return Err(Problem::invalid(
            "This project is connected by its Git address, so MergeYard does not see its pull requests or issues. Start its work with new commits on a branch, a schedule, a Slack request or a Jira issue.",
        ));
    }
    if let Some(step) = flow.steps.iter().find(|s| s.kind == StepKind::Deployment) {
        return Err(Problem::invalid(format!(
            "“{}” waits for a deployment on GitHub, which this project does not have. Use a command step that checks the deployment.",
            step.name
        )));
    }
    Ok(())
}

/// A sign-in as the page sends it.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SignIn {
    username: String,
    secret: String,
}
impl SignIn {
    fn login(self) -> Login {
        Login {
            username: self.username.trim().into(),
            secret: self.secret,
        }
    }
}
/// Last, because a file does not come back with a transaction.
fn commit(
    tx: rusqlite::Transaction<'_>,
    repo: &str,
    before: Option<&Login>,
    login: Option<&Login>,
) -> Result<()> {
    if before == login {
        return Ok(tx.commit()?);
    }
    let keep = |login: Option<&Login>| {
        let text = login.map(serde_json::to_string).transpose()?;
        platform::save_private(&file(repo), text.as_deref())
    };
    let done = keep(login)
        .map_err(|_| Problem::conflict("Cannot save the sign-in. Check the free disk space."))
        .and_then(|()| Ok(tx.commit()?));
    if done.is_err() && keep(before).is_err() {
        eprintln!("Cannot restore the sign-in of {repo}");
    }
    done
}
fn save(db: &Connection, repo: &str, source: &Source) -> Result<()> {
    db.execute(
        "INSERT INTO project_sources(repo,url,username,lend) VALUES(?,?,?,?)
         ON CONFLICT(repo) DO UPDATE SET username=excluded.username,lend=excluded.lend",
        params![
            repo,
            source.url,
            source.login.as_ref().map(|login| &login.username),
            source.lend
        ],
    )?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Add {
    name: String,
    address: String,
    computer: String,
    login: Option<SignIn>,
    /// Coding agents can push, unless a person turns it off.
    #[serde(default = "yes")]
    lend: bool,
}
fn yes() -> bool {
    true
}
const TAKEN: &str = "This repository already has a project. Choose it at the top of the menu.";
/// A new project, once its computer could read the repository.
pub async fn add(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Json(input): Json<Add>,
) -> Result<Json<Value>> {
    let name = super::name(&input.name)?;
    let mut source = Source::parse(&input.address).map_err(Problem::invalid)?;
    if let Some(login) = input.login {
        source.login = Some(login.login());
    }
    source.lend = input.lend;
    source.check().map_err(Problem::invalid)?;
    let free = |db: &Connection| -> Result<()> {
        verify_admin(db, &actor.device)?;
        let taken: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM project_sources WHERE url=?)",
            [&source.url],
            |r| r.get(0),
        )?;
        if taken {
            return Err(Problem::conflict(TAKEN));
        }
        Ok(())
    };
    free(&app.db.0.lock().unwrap())?;
    let refs = ask(&app.db, Some(input.computer.clone()), source.clone())
        .await
        .map_err(Problem::conflict)?;
    if refs.branches.is_empty() {
        return Err(Problem::conflict(
            "This repository has no branch yet. Push a first commit to it.",
        ));
    }
    let repo = key(&source.url);
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    free(&tx)?;
    super::create(&tx, &repo, name)?;
    let placed = tx.execute(
        "INSERT INTO project_computers SELECT ?1,id FROM computers WHERE id=?2 AND pending=0 AND revoked IS NULL",
        params![repo, input.computer],
    )?;
    if placed == 0 {
        return Err(Problem::invalid("Choose a connected computer."));
    }
    if let Some(branch) = &refs.default {
        crate::publication::default_branch(&tx, &repo, branch)?;
    }
    save(&tx, &repo, &source)?;
    tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
    commit(tx, &repo, None, source.login.as_ref())?;
    Ok(Json(json!({ "repo": repo })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Change {
    repo: String,
    /// `None` keeps the saved one.
    login: Option<SignIn>,
    /// Goes back to the sign-in of the computer.
    #[serde(default)]
    remove: bool,
    lend: bool,
    /// The one that the person saw. The sign-in is not for any other.
    computer: Option<String>,
}
/// Another sign-in counts once the computer could read the repository with it.
pub async fn change(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Json(input): Json<Change>,
) -> Result<StatusCode> {
    let repo = &input.repo;
    let read = |db: &Connection| -> Result<_> {
        verify_admin(db, &actor.device)?;
        let source = of(db, repo)?
            .ok_or_else(|| Problem::conflict("This project does not have a Git address."))?;
        Ok((source, ways::computer(db, repo)?))
    };
    let (before, computer) = read(&app.db.0.lock().unwrap())?;
    if input.computer.is_some() && input.computer != computer {
        return Err(Problem::conflict(
            "This project now runs on another computer. Check it and enter your change again.",
        ));
    }
    let mut source = before.clone();
    source.lend = input.lend;
    if input.remove {
        source.login = None;
    } else if let Some(login) = input.login {
        source.login = Some(login.login());
    }
    source.check().map_err(Problem::invalid)?;
    if source.login != before.login {
        ask(&app.db, computer.clone(), source.clone())
            .await
            .map_err(Problem::conflict)?;
    }
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    if read(&tx)? != (before.clone(), computer) {
        return Err(Problem::conflict(
            "Someone changed this setting meanwhile. Check it and enter your change again.",
        ));
    }
    save(&tx, repo, &source)?;
    tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
    commit(tx, repo, before.login.as_ref(), source.login.as_ref())?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Look {
    computer: String,
    #[serde(default)]
    path: String,
    /// Opens a window for it on the screen of the computer.
    #[serde(default)]
    ask: bool,
}
/// Whether the person's browser and this server are on one computer, as far as
/// the address of the page can tell.
fn here(headers: &HeaderMap) -> bool {
    let host = headers.get(HOST).and_then(|host| host.to_str().ok());
    host.and_then(|host| reqwest::Url::parse(&format!("http://{host}")).ok())
        .is_some_and(|url| matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))
}
/// A folder on a computer, to choose a repository that is already there.
pub async fn folder(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    headers: HeaderMap,
    Json(input): Json<Look>,
) -> Result<Json<Value>> {
    let name = {
        let db = app.db.0.lock().unwrap();
        verify_admin(&db, &actor.device)?;
        db.query_row(
            "SELECT name FROM computers WHERE id=? AND pending=0 AND revoked IS NULL",
            [&input.computer],
            |r| r.get::<_, String>(0),
        )
        .optional()?
        .ok_or_else(|| Problem::invalid("Choose a connected computer."))?
    };
    // On another computer the window would open where nobody sees it.
    let near = input.computer == computers::LOCAL && here(&headers);
    if input.ask && !near {
        return Err(Problem::invalid(
            "The window would open on another computer. Choose the folder in the list.",
        ));
    }
    let op = Op::Folder {
        path: input.path,
        ask: input.ask,
    };
    let setup = ways::Setup::default();
    let time = Duration::from_secs(if input.ask { 960 } else { 30 });
    let reply = computers::ask(&input.computer, &name, &setup, op, time)
        .await
        .map_err(Problem::conflict)?;
    let folder = reply.folder.map(|mut folder| {
        folder.window &= near;
        folder
    });
    Ok(Json(json!(folder)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_says_which_repository_it_is() {
        for (url, name) in [
            ("https://git.example.com/group/Shop_App.git", "shop-app-"),
            ("git@example.com:tool", "tool-"),
            ("https://example.com/é", "git-"),
        ] {
            let key = key(url);
            assert!(key.starts_with(name), "{key}");
            assert!(crate::projects::valid_project(&key) && !crate::projects::valid_repo(&key));
        }
        let long = format!("https://example.com/{}", "a-".repeat(80));
        assert!(crate::projects::valid_project(&key(&long)));
    }
    #[test]
    fn a_project_with_only_git_takes_no_work_from_pull_requests() {
        let store = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        let db = store.0.lock().unwrap();
        db.execute_batch(
            "INSERT INTO projects(repo) VALUES('git-1'),('org/a');
             INSERT INTO project_sources(repo,url) VALUES('git-1','https://git.example.com/a');",
        )
        .unwrap();
        let flow = |entry: &str, kind: &str| -> Flow {
            serde_json::from_value(json!({"entry":entry,"triggers":[
                {"on":"schedule","id":"daily","entry":"a","time":"09:00","zone":"UTC"}],
                "steps":[{"id":"a","name":"A","type":kind,"instructions":"test","yes":null,"no":null}]}))
            .unwrap()
        };
        assert!(fits(&db, "git-1", &flow("", "command")).is_ok());
        assert!(fits(&db, "git-1", &flow("a", "command")).is_err());
        assert!(fits(&db, "git-1", &flow("", "deployment")).is_err());
        assert!(fits(&db, "org/a", &flow("a", "deployment")).is_ok());
    }
}
