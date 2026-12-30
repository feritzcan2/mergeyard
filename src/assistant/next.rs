//! An answer belongs to the server and not to the page that asked for it. The
//! page can be closed or loaded again, and finds the answer or its progress.
use super::{Conversations, Message, Scope, project::Operation};
use crate::{
    Access, App,
    changes::{Change, Pending, Problem, Result},
    computers::ways,
};
use axum::{
    Extension, Json,
    extract::{Path, State},
};
use rusqlite::OptionalExtension;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

const PASSED: &str = "The new settings passed their test. Build the project and run its tests with them now, and solve what is still missing.";
const FAILED: &str =
    "The suggested settings for how jobs run failed their test. Find the cause and solve it.";
const OUTSIDE: &str =
    "The approved work on the computer has ended. Check what came of it and go on.";

pub async fn respond(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Path(route): Path<super::workspace::Route>,
    Json(input): Json<Message>,
) -> Result<Json<Value>> {
    let repo = route.scope()?;
    // It goes on when the page closes the connection.
    tokio::spawn(answer(app, actor, repo, input))
        .await
        .map_err(|_| Problem::conflict("The answer was interrupted. Try again."))?
}
async fn answer(app: App, actor: Access, repo: String, input: Message) -> Result<Json<Value>> {
    // An update waits for it.
    let _busy = crate::update::busy();
    let key = (actor.device.clone(), repo.clone());
    let ticket = uuid::Uuid::new_v4().to_string();
    let message = input.message.clone();
    let result = super::answer(&app, actor, repo, input, &ticket).await;
    let mut threads = app.conversations.lock().unwrap();
    if let Some(thread) = threads.get_mut(&key).filter(|t| t.latest == ticket) {
        thread.working = None;
        thread.failed = result
            .as_ref()
            .err()
            .map(|problem| json!({"message":message,"error":problem.to_string()}));
        if let Some(failed) = &mut thread.failed
            && !thread.working_images.is_empty()
        {
            failed["images"] = json!(thread.working_images);
        }
        thread.working_images.clear();
    }
    result
}
impl Conversations {
    /// A stopping server lets the answers end, also those that no page waits for.
    pub async fn finish(&self) {
        while self.lock().unwrap().values().any(|t| t.working.is_some()) {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}

/// What a person approved and what takes a while.
enum Awaited {
    /// The test of these settings.
    Test(Value),
    Outside(i64),
}
enum Now {
    Runs,
    /// The computer needs a repair first. A new test follows it.
    Waits,
    Ended(Option<&'static str>),
}
impl Awaited {
    fn begun(app: &App, repo: &str, change: &Change) -> rusqlite::Result<Option<Self>> {
        let db = app.db.0.lock().unwrap();
        let Change::Project { operation, .. } = change else {
            return Ok(None);
        };
        Ok(match operation {
            Operation::RunsIn(_) => Some(Self::Test(ways::tried(&db, repo)?["suggested"].clone())),
            Operation::Outside { .. } => db
                .query_row(
                    "SELECT id FROM outside_work WHERE repo=? AND run IS NULL ORDER BY id DESC LIMIT 1",
                    [repo],
                    |r| r.get(0),
                )
                .optional()?
                .map(Self::Outside),
            _ => None,
        })
    }
    fn now(&self, app: &App, repo: &str) -> rusqlite::Result<Now> {
        let db = app.db.0.lock().unwrap();
        Ok(match self {
            Self::Test(settings) => {
                let tried = ways::tried(&db, repo)?;
                match tried["state"].as_str() {
                    // Somebody tested something else in the meantime.
                    _ if tried["suggested"] != *settings => Now::Ended(None),
                    Some("running") => Now::Runs,
                    Some("passed") => Now::Ended(Some(PASSED)),
                    _ if ways::remedy(&db, repo)?.is_some() => Now::Waits,
                    _ => Now::Ended(Some(FAILED)),
                }
            }
            Self::Outside(id) => {
                let state: Option<String> = db
                    .query_row("SELECT state FROM outside_work WHERE id=?", [id], |r| {
                        r.get(0)
                    })
                    .optional()?;
                match state.as_deref() {
                    Some("running") => Now::Runs,
                    // Whoever stopped it decides what comes next.
                    None | Some("stopped") => Now::Ended(None),
                    _ => Now::Ended(Some(OUTSIDE)),
                }
            }
        })
    }
}

/// Nobody has to say that Assistant should go on once what they approved has
/// ended.
pub(crate) fn go_on<'a>(
    app: &App,
    actor: &Access,
    scope: &Scope,
    changes: impl IntoIterator<Item = &'a Change>,
) {
    let begun = |change| Awaited::begun(app, &scope.repo, change).ok().flatten();
    let Some(awaited) = changes.into_iter().find_map(begun) else {
        return;
    };
    let key = (actor.device.clone(), scope.repo.clone());
    let id = uuid::Uuid::new_v4().to_string();
    {
        let mut threads = app.conversations.lock().unwrap();
        let Some(thread) = threads.get_mut(&key).filter(|t| t.thread == scope.thread) else {
            return;
        };
        thread.awaits = Some(id.clone());
    }
    let (app, actor, scope) = (app.clone(), actor.clone(), scope.clone());
    tokio::spawn(async move {
        while !crate::draining() {
            tokio::time::sleep(Duration::from_millis(500)).await;
            let Ok(now) = awaited.now(&app, &scope.repo) else {
                continue;
            };
            let message = {
                let mut threads = app.conversations.lock().unwrap();
                // A new conversation or another approval takes its place.
                let Some(thread) = threads
                    .get_mut(&key)
                    .filter(|t| t.awaits.as_ref() == Some(&id))
                else {
                    return;
                };
                let message = match now {
                    Now::Waits => continue,
                    Now::Runs => {
                        thread.expires = Instant::now() + super::SESSION_DURATION;
                        continue;
                    }
                    Now::Ended(message) => message,
                };
                // Another plan that waits for a decision comes first.
                let decides = message.is_some()
                    && app
                        .previews
                        .lock()
                        .unwrap()
                        .get(&(key.0.clone(), Some(key.1.clone())))
                        .is_some_and(Pending::waits);
                if thread.working.is_some() || decides {
                    continue;
                }
                thread.awaits = None;
                message
            };
            if let Some(message) = message {
                let input = Message {
                    message: message.into(),
                    thread: Some(scope.thread.clone()),
                    ..Message::default()
                };
                let _ = answer(app, actor, scope.repo, input).await;
            }
            return;
        }
    });
}
