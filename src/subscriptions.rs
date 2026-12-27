//! Device-local interactive connections. Not part of snapshots, backups,
//! shared Agents, invitations, or the team server API.
mod choice;
use crate::{
    Access, App,
    changes::{Problem, Result, verify_admin},
    connections::CLAUDE_TOKEN,
    platform::subscription::{Profile, Provider, Session},
};
use axum::{Extension, Json, Router, extract::State, http::StatusCode, routing::get};
pub use choice::{Binding, Choice};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        LazyLock, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::time::{sleep, timeout};

pub fn routes(local: bool) -> Router<App> {
    let routes = Router::new();
    if cfg!(target_os = "macos") && local {
        routes
            .route("/api/v1/subscriptions", get(list).post(change))
            .route(
                "/api/v1/local-watch",
                axum::routing::post(crate::workflow::local_watch::start),
            )
    } else {
        routes
    }
}

type Key = (String, Provider);
// Chats, PR work and status checks may share a verified sign-in. Only an
// account change or directory cleanup needs to exclude every other user.
#[derive(Default)]
struct Operation {
    readers: usize,
    changing: bool,
    attempt: Option<String>,
    cancelled: bool,
}
static RUNNING: LazyLock<Mutex<HashMap<Key, Operation>>> = LazyLock::new(Default::default);
struct Lease {
    key: Key,
    writer: bool,
}
impl Lease {
    fn read(profile: &str, provider: Provider) -> Option<Self> {
        let key = (profile.to_owned(), provider);
        let mut running = RUNNING.lock().unwrap();
        let state = running.entry(key.clone()).or_default();
        if state.changing {
            return None;
        }
        state.readers += 1;
        Some(Self { key, writer: false })
    }
    fn take(
        device: &str,
        provider: Provider,
        attempt: Option<String>,
        drain: bool,
    ) -> Result<Self> {
        let key = (device.to_owned(), provider);
        let mut running = RUNNING.lock().unwrap();
        let state = running.entry(key.clone()).or_default();
        if state.changing || (state.readers > 0 && !drain) {
            return Err(Problem::conflict(
                "This account is already in use. Try again shortly.",
            ));
        }
        state.changing = true;
        state.attempt = attempt;
        Ok(Self { key, writer: true })
    }
    // Reserve the writer before waiting. A stream of requests cannot keep a
    // disconnect waiting forever, and it never interrupts an active review.
    async fn drain(&self, app: &App, device: &str) -> Result<()> {
        timeout(Duration::from_secs(130), async {
            while RUNNING.lock().unwrap()[&self.key].readers > 0 {
                self.check(app, device)?;
                sleep(Duration::from_millis(100)).await;
            }
            self.check(app, device)
        })
        .await
        .unwrap_or_else(|_| {
            Err(Problem::conflict(
                "Requests are still finishing. Try Disconnect again.",
            ))
        })
    }
    fn check(&self, app: &App, device: &str) -> Result<()> {
        verify_admin(&app.db.0.lock().unwrap(), device)?;
        if crate::draining() || RUNNING.lock().unwrap()[&self.key].cancelled {
            return Err(Problem::conflict("Sign-in cancelled."));
        }
        Ok(())
    }
    async fn stopped(&self, app: &App, device: &str) -> Problem {
        loop {
            if let Err(e) = self.check(app, device) {
                return e;
            }
            sleep(Duration::from_millis(150)).await;
        }
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        let mut running = RUNNING.lock().unwrap();
        let Some(state) = running.get_mut(&self.key) else {
            return;
        };
        if self.writer {
            state.changing = false;
            state.attempt = None;
            state.cancelled = false;
        } else {
            state.readers -= 1;
        }
        if state.readers == 0 && !state.changing {
            running.remove(&self.key);
        }
    }
}
const CHECK: Duration = Duration::from_secs(12);
// Do not keep launching a broken tool every two seconds after revocation.
static CLEANUP_FAILED: AtomicBool = AtomicBool::new(false);

async fn status(device: &str, p: Provider) -> Value {
    let program = p.program();
    let mut result = json!({"provider":p,"program":program,"state":"missing"});
    let Some(program) = program else {
        if Profile::open(p, device, Default::default())
            .is_ok_and(|profile| profile.linked() || profile.pending())
        {
            result["state"] = json!("unavailable");
            result["problem"] =
                json!("Reinstall the program to sign out, or remove only the local profile.");
        }
        return result;
    };
    let Some(_guard) = Lease::read(device, p) else {
        result["state"] = json!("busy");
        if let Some(Operation { attempt, .. }) =
            RUNNING.lock().unwrap().get(&(device.to_owned(), p))
        {
            result["attempt"] = json!(attempt);
        }
        return result;
    };
    let check = async {
        let profile = Profile::open(p, device, program)?;
        if profile.pending() {
            return Err("A previous sign-in did not finish. Disconnect before trying again.");
        }
        if profile.legacy() {
            // The maintenance below moves it to the shared token.
            if CLEANUP_FAILED.load(Ordering::Relaxed) {
                return Err("The previous sign-in could not end. Remove it, then sign in again.");
            }
            result["state"] = json!("busy");
            return Ok(());
        }
        if !profile.linked() || profile.replaced() {
            result["state"] = json!("signedOut");
            return Ok(());
        }
        let account = profile.account().await?;
        result["state"] = json!(if profile.confirmed(&account) {
            "connected"
        } else {
            "confirm"
        });
        result["email"] = json!(account.email);
        result["plan"] = json!(account.plan);
        result["identity"] = json!(account.identity);
        Ok(())
    };
    if let Err(problem) = timeout(CHECK, check)
        .await
        .unwrap_or(Err("Account check timed out."))
    {
        result["state"] = json!("unavailable");
        result["problem"] = json!(problem);
    }
    result
}

async fn list(State(app): State<App>, Extension(actor): Extension<Access>) -> Result<Json<Value>> {
    verify_admin(&app.db.0.lock().unwrap(), &actor.device)?;
    let (claude, codex) = tokio::join!(
        status(&actor.profile, Provider::Claude),
        status(&actor.profile, Provider::Codex)
    );
    verify_admin(&app.db.0.lock().unwrap(), &actor.device)?;
    Ok(Json(
        json!({"accounts":[claude,codex],"cleanupFailed":CLEANUP_FAILED.load(Ordering::Relaxed)}),
    ))
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    Login {
        provider: Provider,
        attempt: String,
    },
    Cancel {
        provider: Provider,
        attempt: String,
    },
    Confirm {
        provider: Provider,
        identity: String,
    },
    Disconnect {
        provider: Provider,
    },
    Forget {
        provider: Provider,
    },
}

async fn change(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Json(request): Json<Request>,
) -> Result<StatusCode> {
    let db = app.db.clone();
    let device = actor.device;
    let (provider, attempt) = match &request {
        Request::Cancel { provider, attempt } => {
            let mut active = RUNNING.lock().unwrap();
            match active.get_mut(&(actor.profile, *provider)) {
                Some(Operation {
                    attempt: Some(id),
                    cancelled,
                    ..
                }) if id == attempt => *cancelled = true,
                _ => return Err(Problem::conflict("Sign-in has already ended.")),
            }
            return Ok(StatusCode::NO_CONTENT);
        }
        Request::Login { provider, attempt } => {
            if uuid::Uuid::parse_str(attempt).is_err() {
                return Err(Problem::invalid("Invalid sign-in request."));
            }
            (*provider, Some(attempt.clone()))
        }
        Request::Confirm { provider, .. }
        | Request::Disconnect { provider }
        | Request::Forget { provider } => (*provider, None),
    };
    let closing = matches!(request, Request::Disconnect { .. });
    let lease = Lease::take(&actor.profile, provider, attempt, closing)?;
    if closing {
        lease.drain(&app, &device).await?;
    }
    lease.check(&app, &device)?;
    if matches!(request, Request::Forget { .. }) {
        let path = provider.program();
        let installed = path.is_some();
        let profile = Profile::open(provider, &actor.profile, path.unwrap_or_default())
            .map_err(Problem::upstream)?;
        if installed
            && (profile.linked() || profile.pending())
            && matches!(timeout(CHECK, profile.account()).await, Ok(Ok(_)))
        {
            return Err(Problem::conflict(
                "Use Disconnect to sign out in the official program.",
            ));
        }
        lease.check(&app, &device)?;
        profile.discard().map_err(Problem::upstream)?;
        remove_token(&app.db.0.lock().unwrap(), &device, provider)?;
        return changed(&db);
    }
    let path = provider
        .program()
        .ok_or_else(|| Problem::invalid("Install the official sign-in program first."))?;
    let mut profile = Profile::open(provider, &actor.profile, path).map_err(Problem::upstream)?;
    match request {
        Request::Login { .. } => {
            if profile.linked() && !profile.replaced() {
                return Err(Problem::conflict("Disconnect before switching accounts."));
            }
            if provider == Provider::Claude && std::env::var_os(CLAUDE_TOKEN).is_some() {
                return Err(Problem::conflict(
                    "The server environment manages the Claude sign-in.",
                ));
            }
            // The browser may reload during sign-in. Only an explicit cancel,
            // loss of the device, a timeout or shutdown may stop the program.
            tokio::spawn(async move {
                let result = tokio::select! {
                    biased;
                    error = lease.stopped(&app, &device) => Err(error),
                    result = timeout(login_timeout(), profile.login()) => result
                        .unwrap_or(Err("Sign-in timed out. Try again."))
                        .map_err(Problem::upstream)
                        .and_then(|_| lease.check(&app, &device)),
                };
                let result = result.and_then(|_| match provider {
                    Provider::Claude => save_token(&app, &device, &profile),
                    Provider::Codex => Ok(()),
                });
                if result.is_err() {
                    // Let the launcher watchdog terminate any remaining
                    // descendants before signing out of a partial login.
                    if profile.pending() {
                        sleep(Duration::from_millis(300)).await;
                    }
                    disconnect(&profile).await?;
                }
                result
            })
            .await
            .map_err(|_| Problem::upstream("Sign-in stopped."))??;
        }
        Request::Confirm { identity, .. } => {
            if !profile.linked() || profile.legacy() || profile.replaced() {
                return Err(Problem::conflict("Sign in first."));
            }
            let account = timeout(CHECK, profile.account())
                .await
                .unwrap_or(Err("Account check timed out."))
                .map_err(Problem::upstream)?;
            if account.identity != identity {
                return Err(Problem::conflict(
                    "The account changed. Check the current account and try again.",
                ));
            }
            lease.check(&app, &device)?;
            profile.confirm(&account).map_err(Problem::upstream)?;
        }
        Request::Disconnect { .. } => {
            disconnect(&profile).await?;
            remove_token(&app.db.0.lock().unwrap(), &device, provider)?;
        }
        Request::Cancel { .. } | Request::Forget { .. } => unreachable!(),
    }
    changed(&db)
}
/// Slack channels show whether the sign-in they were lent still exists.
fn changed(db: &crate::store::Store) -> Result<StatusCode> {
    db.0.lock()
        .unwrap()
        .execute("INSERT INTO events(topic) VALUES('links')", [])?;
    Ok(StatusCode::NO_CONTENT)
}

/// The project VMs use the same token as the requests on this Mac.
fn save_token(app: &App, device: &str, profile: &Profile) -> Result<()> {
    let Some(token) = profile.token() else {
        return Ok(());
    };
    let db = app.db.0.lock().unwrap();
    verify_admin(&db, device)?;
    crate::connections::store(&db, device, CLAUDE_TOKEN, Some(token))
        .map_err(|_| Problem::upstream("Could not save the sign-in. Try again."))?;
    db.execute("INSERT INTO events(topic) VALUES('connections')", [])?;
    Ok(())
}
fn remove_token(db: &rusqlite::Connection, device: &str, provider: Provider) -> Result<()> {
    if provider == Provider::Claude {
        crate::connections::store(db, device, CLAUDE_TOKEN, None)
            .map_err(|_| Problem::upstream("Could not remove the sign-in. Try again."))?;
        db.execute("INSERT INTO events(topic) VALUES('connections')", [])?;
    }
    Ok(())
}

async fn disconnect(profile: &Profile) -> Result<()> {
    timeout(CHECK, profile.disconnect())
        .await
        .unwrap_or(Err(
            "Disconnect timed out. Try Disconnect again before signing in.",
        ))
        .map_err(Problem::upstream)
}

/// Removes a session that no conversation will continue. The maintenance below
/// finds it again if the account is busy now.
pub(crate) async fn forget(device: String, provider: Provider, id: String) {
    // The program of a stopped request may still be exiting.
    sleep(Duration::from_millis(500)).await;
    let Some(_lease) = Lease::read(&device, provider) else {
        return;
    };
    if let Some(program) = provider.program()
        && let Ok(profile) = Profile::open(provider, &device, program)
        && profile.linked()
    {
        let _ = timeout(CHECK, profile.forget(&id)).await;
    }
}

const SWEEP: Duration = Duration::from_secs(3600);

// Account directories live outside SQLite. Reconcile only private profiles,
// never the user's CLI directories or any remotely hosted installation.
pub async fn maintain(db: crate::store::Store) {
    let mut first = true;
    let mut swept = Instant::now();
    let mut failures = HashMap::<Key, u8>::new();
    while !crate::draining() {
        let sweep = first || swept.elapsed() > SWEEP;
        if sweep {
            swept = Instant::now();
        }
        for (account, provider) in crate::platform::subscription::profiles() {
            let Ok(active)=db.0.lock().unwrap().query_row(
              "SELECT EXISTS(SELECT 1 FROM devices LEFT JOIN desktop USING(device)
                    WHERE role='admin' AND pending=0 AND revoked IS NULL AND
                          (desktop.profile=?1 OR (desktop.profile IS NULL AND device=?1 AND expires>unixepoch())))",
              [&account], |row| row.get::<_,bool>(0)) else {continue};
            let legacy = Profile::open(provider, &account, Default::default())
                .is_ok_and(|profile| profile.legacy());
            if active && !sweep && !legacy {
                continue;
            }
            let Ok(_guard) = Lease::take(&account, provider, None, false) else {
                continue;
            };
            let key = (account, provider);
            if failures.get(&key).is_some_and(|n| *n >= 2) {
                continue;
            }
            let program = provider.program();
            let missing = program.is_none();
            let Ok(profile) = Profile::open(provider, &key.0, program.unwrap_or_default()) else {
                CLEANUP_FAILED.store(true, Ordering::Relaxed);
                continue;
            };
            if active && profile.pending() && !first {
                continue;
            }
            if active && !profile.pending() && !legacy {
                profile.clean_work();
                for id in profile.sessions() {
                    let used = db.0.lock().unwrap().query_row(
                        "SELECT EXISTS(SELECT 1 FROM assistant_chats WHERE json_extract(session,'$.id')=?)",
                        [&id],
                        |row| row.get::<_, bool>(0),
                    );
                    if matches!(used, Ok(false)) {
                        let _ = timeout(CHECK, profile.forget(&id)).await;
                    }
                }
            } else if missing || disconnect(&profile).await.is_err() {
                let count = failures.entry(key).or_default();
                *count += 1;
                if *count >= 2 || active {
                    CLEANUP_FAILED.store(true, Ordering::Relaxed);
                }
            } else {
                failures.remove(&key);
                let db = db.0.lock().unwrap();
                let desktop = db
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM desktop WHERE profile=?)",
                        [&key.0],
                        |row| row.get::<_, bool>(0),
                    )
                    .unwrap_or(false);
                // This Mac already has a token for its VMs. Its app now uses
                // the same one instead of the sign-in that just ended.
                if legacy && active && desktop && profile.token().is_some() {
                    let _ = profile.adopt();
                } else if !legacy
                    && provider == Provider::Claude
                    && crate::connections::setting(CLAUDE_TOKEN).is_some()
                    && !crate::platform::subscription::token_used()
                {
                    let _ = remove_token(&db, &key.0, provider);
                }
            }
        }
        first = false;
        for _ in 0..10 {
            if crate::draining() {
                break;
            }
            sleep(Duration::from_millis(200)).await;
        }
    }
    while !RUNNING.lock().unwrap().is_empty() {
        sleep(Duration::from_millis(100)).await
    }
}

fn login_timeout() -> Duration {
    #[cfg(debug_assertions)]
    if std::env::var_os("MERGEYARD_TEST_SIGNIN_TIMEOUT").is_some() {
        return Duration::from_secs(2);
    }
    Duration::from_secs(300)
}
