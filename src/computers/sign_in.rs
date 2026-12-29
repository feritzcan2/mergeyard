//! Installs an agent's program or GitHub CLI on a computer, and signs the agent
//! in, from MergeYard's page. The program there does its own sign-in and keeps the result. The browser can be on any
//! device, so the computer needs none. Nothing of it is saved here.
use super::{Op, agents, call, connection, github_cli, server, ways};
use crate::{
    App,
    changes::{Problem, Result},
};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::Duration,
};
use tokio::task::AbortHandle;

struct SignIn {
    computer: String,
    agent: String,
    connection: u64,
    /// What the computer does before the program there can start.
    step: Option<String>,
    /// What the person has to do, once the program has said it.
    ask: Option<agents::Ask>,
    /// Why it failed. Empty when the program is signed in.
    end: Option<String>,
    work: Option<AbortHandle>,
}
impl Drop for SignIn {
    fn drop(&mut self) {
        // The program on the computer ends with it.
        if let Some(work) = &self.work {
            work.abort();
        }
    }
}
static OPEN: LazyLock<Mutex<HashMap<String, SignIn>>> = LazyLock::new(Default::default);

fn gone() -> Problem {
    Problem::conflict("This sign-in is not open any more. Start it again.")
}
fn with(id: &str, change: impl FnOnce(&mut SignIn)) {
    if let Some(open) = OPEN.lock().unwrap().get_mut(id) {
        change(open);
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Start {
    computer: String,
    agent: String,
    account: Option<agents::Account>,
    credential: Option<agents::Credential>,
    /// Signs in where the jobs of this project run, which can be apart from
    /// the computer itself.
    project: Option<String>,
}
fn known(agent: &str) -> Result<()> {
    if agents::PROGRAMS.iter().any(|(id, _)| *id == agent) {
        return Ok(());
    }
    Err(Problem::invalid("Choose Claude Code or Codex."))
}
pub async fn start(State(app): State<App>, Json(input): Json<Start>) -> Result<Json<Value>> {
    let Start {
        computer,
        agent,
        account,
        credential,
        project,
    } = input;
    known(&agent)?;
    if let Some(credential) = &credential {
        if account.is_some() || !credential.valid_size() {
            return Err(Problem::invalid(
                "Choose either browser sign-in or a credential of at most 64 KB.",
            ));
        }
    } else if (agent == crate::agents::Provider::Claude.id()) != account.is_some() {
        return Err(Problem::invalid(
            "Choose a subscription or the Anthropic Console for Claude Code.",
        ));
    }
    let choice = project.as_ref().and_then(|repo| ways::of(&app.db, repo));
    begin(app, computer, agent.clone(), project, |key| {
        if let Some(credential) = credential {
            Op::Import {
                key,
                agent,
                credential,
                choice,
            }
        } else {
            Op::SignIn {
                key,
                agent,
                account,
                choice,
            }
        }
    })
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Install {
    computer: String,
    agent: String,
}
/// The page follows and cancels it in the same way as a sign-in.
pub async fn install(State(app): State<App>, Json(input): Json<Install>) -> Result<Json<Value>> {
    let Install { computer, agent } = input;
    if agent != github_cli::ID {
        known(&agent)?;
    }
    begin(app, computer, agent.clone(), None, |key| Op::Install {
        key,
        agent,
    })
}
fn begin(
    app: App,
    computer: String,
    agent: String,
    project: Option<String>,
    op: impl FnOnce(String) -> Op,
) -> Result<Json<Value>> {
    let connection = connection(&computer).ok_or_else(|| {
        Problem::invalid("This computer is offline. Start MergeYard there and try again.")
    })?;
    let id = uuid::Uuid::new_v4().to_string();
    let mut all = OPEN.lock().unwrap();
    // Only the newest one counts, also when a page was closed in between.
    all.retain(|_, s| s.computer != computer || s.agent != agent);
    all.insert(
        id.clone(),
        SignIn {
            computer: computer.clone(),
            agent,
            connection,
            step: None,
            ask: None,
            end: None,
            work: None,
        },
    );
    let key = id.clone();
    let op = op(id.clone());
    let work = tokio::spawn(async move {
        let mut line = |text: &str| {
            if !text.starts_with('{') {
                if !text.starts_with('\t') {
                    with(&key, |s| s.step = Some(text.into()));
                }
                return Ok(());
            }
            let ask: agents::Ask = serde_json::from_str(text)
                .map_err(|_| "The computer sent a sign-in that MergeYard cannot read.")?;
            // It becomes a link on the page.
            if !ask.url.starts_with("https://") {
                return Err("The sign-in page has no HTTPS address.".into());
            }
            with(&key, |s| s.ask = Some(ask));
            Ok(())
        };
        let end = match call(&computer, connection, op, &mut line).await {
            Ok(reply) if reply.code == 0 => {
                // The page shows at once that the program can work.
                server::look(&app.db, &computer, connection).await;
                if let Some(repo) = project {
                    let _ = ways::begin(&app.db, &repo, "An agent was signed in.", None);
                }
                String::new()
            }
            Ok(reply) => reply.out,
            Err(reason) => reason,
        };
        with(&key, |s| s.end = Some(end));
        // The page asks for the result.
        tokio::time::sleep(Duration::from_secs(300)).await;
        OPEN.lock().unwrap().remove(&key);
    });
    if let Some(open) = all.get_mut(&id) {
        open.work = Some(work.abort_handle());
    }
    Ok(Json(json!({"id":id})))
}
pub async fn state(Path(id): Path<String>) -> Result<Json<Value>> {
    let all = OPEN.lock().unwrap();
    let open = all.get(&id).ok_or_else(gone)?;
    Ok(Json(json!({
        "step":open.step,
        "url":open.ask.as_ref().map(|a| &a.url),
        "code":open.ask.as_ref().and_then(|a| a.code.as_ref()),
        "done":open.end.is_some(),
        "problem":open.end.as_ref().filter(|e| !e.is_empty()),
    })))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Answer {
    /// The code from the sign-in page. Without it the sign-in is cancelled.
    code: Option<String>,
}
pub async fn answer(Path(id): Path<String>, Json(input): Json<Answer>) -> Result<StatusCode> {
    let Some(code) = input.code else {
        OPEN.lock().unwrap().remove(&id);
        return Ok(StatusCode::NO_CONTENT);
    };
    let text = code.trim().to_owned();
    if text.is_empty() || text.len() > 4096 || text.chars().any(|c| c.is_control()) {
        return Err(Problem::invalid("Paste the code from the sign-in page."));
    }
    let (computer, connection) = {
        let all = OPEN.lock().unwrap();
        let open = all.get(&id).filter(|s| s.end.is_none()).ok_or_else(gone)?;
        (open.computer.clone(), open.connection)
    };
    let op = Op::Answer { key: id, text };
    call(&computer, connection, op, &mut |_| Ok(()))
        .await
        .map_err(|_| gone())?;
    Ok(StatusCode::NO_CONTENT)
}
