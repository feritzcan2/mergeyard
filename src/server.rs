//! The server and its commands.
use super::computers;
pub(super) mod access;
pub(super) use access::{Access, Ticket, issue};
pub(super) mod agents;
pub(super) mod api;
pub(super) mod assignments;
pub(super) mod assistant;
pub(super) mod changes;
pub(super) mod checks;
pub(super) mod connections;
pub(super) mod developers;
pub(super) mod feeds;
pub(super) mod github;
pub(super) mod integrations;
pub(super) mod jira;
pub(super) mod maintenance;
pub(super) mod platform;
pub(super) mod problems;
pub(super) mod projects;
pub(super) mod publication;
pub(super) mod published;
pub(super) mod reach;
pub(super) mod review;
pub(super) mod runner;
pub(super) mod service;
pub(super) mod skipped;
pub(super) mod slack;
pub(super) mod sso;
pub(super) mod store;
pub(super) mod supervisor;
pub(super) mod tasks;
pub(super) mod templates;
pub(super) mod update;
pub(super) mod workflow;

use axum::{
    Json, Router,
    extract::{ConnectInfo, DefaultBodyLimit, Request, State},
    http::{HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Instant,
};
static DRAIN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
pub(super) fn draining() -> bool {
    DRAIN.load(std::sync::atomic::Ordering::Acquire)
}
/// Someone stops the server.
pub(super) async fn drain() -> StatusCode {
    update::stop();
    drain_now();
    StatusCode::NO_CONTENT
}
pub(super) fn drain_now() {
    DRAIN.store(true, std::sync::atomic::Ordering::Release);
}
pub(super) type Tickets = Arc<Mutex<HashMap<String, Ticket>>>;
#[derive(Clone)]
pub(super) struct App {
    pub(super) health: supervisor::Health,
    pub(super) db: store::Store,
    pub(super) origin: String,
    pub(super) tickets: Tickets,
    pub(super) previews: changes::Previews,
    pub(super) conversations: assistant::Conversations,
}
impl App {
    pub(super) fn team(&self) -> bool {
        self.origin.starts_with("https://")
    }
    pub(super) fn cookie_name(&self) -> &'static str {
        if self.team() {
            "__Host-mergeyard"
        } else {
            "mergeyard"
        }
    }
    pub(super) fn session_cookie(&self, token: &str, ttl: i64) -> String {
        let secure = if self.team() { "; Secure" } else { "" };
        format!(
            "{}={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={ttl}{secure}",
            self.cookie_name()
        )
    }
}
pub(super) fn cookie<'a>(app: &App, req: &'a Request) -> &'a str {
    named_cookie(req, app.cookie_name())
}
pub(super) fn named_cookie<'a>(req: &'a Request, wanted: &str) -> &'a str {
    req.headers()
        .get("cookie")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .split(';')
        .find_map(|pair| {
            let (name, value) = pair.trim().split_once('=')?;
            (name == wanted).then_some(value)
        })
        .unwrap_or_default()
}
async fn gate(State(app): State<App>, mut req: Request, next: Next) -> Response {
    let path = req.uri().path();
    if draining()
        && req.method() != "GET"
        // A job that is still running has to be able to finish its work.
        && !matches!(path, "/api/v1/pair" | "/api/v1/sso/start" | "/api/v1/logout" | "/api/v1/drain" | "/computers/credential" | "/computers/tools")
        && !(path.starts_with("/api/v1/runs/") && path.ends_with("/cancel"))
    {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let host = app.origin.split_once("://").unwrap().1;
    let headers = req.headers();
    // The listener is loopback-only. A team deployment uses a single
    // configured origin and a TLS terminator that overwrites this header.
    // Forwarded host names never determine where a pairing request belongs.
    let scheme = headers.get("x-forwarded-proto");
    if (app.team() && scheme.is_none_or(|v| v != "https"))
        || (!app.team() && scheme.is_some())
        || ["host", "origin", "x-forwarded-proto"]
            .iter()
            .any(|key| headers.get_all(*key).iter().nth(1).is_some())
        // GitHub and the company's sign-in send the browser back to these.
        || (!(matches!(path, "/github-app/return" | sso::RETURN) && req.method() == "GET")
            && headers
                .get("sec-fetch-site")
                .is_some_and(|v| v != "same-origin" && v != "none"))
        || headers.get("host").is_none_or(|v| v != host)
        || headers
            .get("origin")
            .is_some_and(|v| v != app.origin.as_str())
        || (req.method() != "GET" && !headers.contains_key("origin"))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    // What somebody needs before they are signed in.
    let open = matches!(path, "/api/v1/pair" | "/api/v1/sso" | "/api/v1/sso/start");
    if path.starts_with("/api/") && !open {
        let Some(user) = access::current(&app, cookie(&app, &req)) else {
            return StatusCode::UNAUTHORIZED.into_response();
        };
        let viewer_route = match (req.method().as_str(), path) {
            (
                "GET",
                "/api/v1/snapshot" | "/api/v1/updates" | "/api/v1/events" | "/api/v1/me"
                | "/api/v1/tasks",
            )
            | ("POST", "/api/v1/logout") => true,
            ("GET", path) => path
                .strip_prefix("/api/v1/runs/")
                .or_else(|| path.strip_prefix("/api/v1/tasks/"))
                .is_some_and(|id| id.parse::<i64>().is_ok()),
            _ => false,
        };
        if !user.admin() && !viewer_route {
            return StatusCode::FORBIDDEN.into_response();
        }
        req.extensions_mut().insert(user);
    }
    let path = req.uri().path();
    let changes = req.method() != "GET" && path.starts_with("/api/") && path != "/api/v1/drain";
    let busy = if changes { update::act() } else { None };
    if changes && busy.is_none() {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let mut res = next.run(req).await;
    if busy.is_some() {
        update::acted();
    }
    drop(busy);
    let h = res.headers_mut();
    h.insert("cache-control", HeaderValue::from_static("no-store"));
    // The pictures of GitHub accounts are the only thing from another site.
    h.entry("content-security-policy").or_insert(HeaderValue::from_static("default-src 'self'; img-src 'self' data: https://avatars.githubusercontent.com; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'"));
    h.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    res
}
async fn login(
    State(app): State<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(data): Json<Value>,
) -> Response {
    let Some(code) = data["code"].as_str() else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let owner = {
        let mut tickets = app.tickets.lock().unwrap();
        if tickets.get(code).is_some_and(|t| !t.accepts(peer)) {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        tickets.remove(code).filter(|t| t.expires > Instant::now())
    };
    let (token, ttl) = match access::exchange(&app, code, owner) {
        Ok(Some(pair)) => pair,
        Ok(None) => return StatusCode::UNAUTHORIZED.into_response(),
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    (
        [("set-cookie", app.session_cookie(&token, ttl))],
        Json(json!({"ok":true})),
    )
        .into_response()
}
async fn logout(State(app): State<App>, req: Request) -> Response {
    let status = access::logout(&app, cookie(&app, &req));
    if status == StatusCode::NO_CONTENT {
        (status, [("set-cookie", app.session_cookie("", 0))]).into_response()
    } else {
        status.into_response()
    }
}
pub(super) async fn command(args: Vec<std::ffi::OsString>) -> std::io::Result<()> {
    #[cfg(unix)]
    if args.first().is_some_and(|cmd| cmd == "job") {
        return computers::run_inside().await;
    }
    match args.as_slice() {
        #[cfg(target_os = "macos")]
        [cmd] if cmd == "mac-start" => return update::mac::start(),
        #[cfg(target_os = "macos")]
        [cmd, bundle] if cmd == "mac-register" => {
            return update::mac::register(std::path::Path::new(bundle));
        }
        #[cfg(windows)]
        [cmd] if cmd == "windows-start" => return update::windows::start(),
        #[cfg(windows)]
        [cmd, folder] if cmd == "windows-register" => {
            return update::windows::register(std::path::Path::new(folder));
        }
        // The app pairs its window with what this prints.
        #[cfg(windows)]
        [cmd] if cmd == "windows-code" => {
            print!("{}", platform::read_code("desktop.sock")?);
            return Ok(());
        }
        [cmd] if cmd == "stop" => return platform::stop(),
        [cmd] if cmd == "open" => return service::open(),
        [cmd] if cmd == "pair" => return platform::print_code(),
        // The Linux installer asks before it restarts anything.
        [cmd] if cmd == "idle" => return platform::idle(),
        [cmd] if cmd == "diagnose" => return maintenance::diagnose(),
        [cmd, file] if cmd == "backup" || cmd == "restore" => {
            return maintenance::snapshot(std::path::Path::new(file), cmd == "restore");
        }
        [cmd] if cmd == "recover-update" => return update::recover(),
        [cmd] if cmd == "try-database" => return update::rehearse(),
        [cmd] if cmd == "serve" => {}
        _ => {
            return Err(std::io::Error::other(
                "Usage: mergeyard serve | open | pair | stop | connect | allow | diagnose | backup FILE | restore FILE | version",
            ));
        }
    }
    serve(runner::work).await
}

async fn serve<F>(run: impl FnOnce(store::Store) -> F + Send + 'static) -> std::io::Result<()>
where
    F: Future<Output = ()> + Send + 'static,
{
    let _lock = platform::prepare()?;
    update::check_start()?;
    let socket = platform::socket("control.sock")?;
    let listener = platform::listen().await?;
    let local = format!("http://{}", listener.local_addr()?);
    let origin = env::var("MERGEYARD_ORIGIN").unwrap_or_else(|_| local.clone());
    if origin != local
        && (!origin.starts_with("https://")
            || reqwest::Url::parse(&origin)
                .ok()
                .is_none_or(|u| u.origin().ascii_serialization() != origin))
    {
        return Err(std::io::Error::other("Expected canonical HTTPS origin"));
    }
    let db = store::Store::open().map_err(std::io::Error::other)?;
    let mut workers = supervisor::Workers::new(db.clone())?;
    let last = db.clone();
    let app = App {
        health: workers.health.clone(),
        origin: origin.clone(),
        tickets: Default::default(),
        previews: Default::default(),
        conversations: assistant::Conversations::new(db.clone()),
        db,
    };
    let conversations = app.conversations.clone();
    // Only the people at this computer use it. A server for a team has an
    // address of its own.
    let personal = local == app.origin;
    if personal {
        let tickets = app.tickets.clone();
        let desktop = platform::socket("desktop.sock")?;
        tokio::spawn(platform::pair(desktop, origin.clone(), move || {
            platform::Reply {
                code: issue(&tickets, true),
                more: String::new(),
            }
        }));
    } else {
        platform::no_socket("desktop.sock")?;
    }
    let tickets = app.tickets.clone();
    let state = app.db.clone();
    tokio::spawn(platform::pair(socket, origin, move || platform::Reply {
        code: issue(&tickets, false),
        more: format!(
            " {} {}",
            access::lifetime(false).as_secs(),
            if update::working(&state) {
                "working"
            } else {
                platform::IDLE
            }
        ),
    }));
    platform::listen_for_drain()?;
    workers.restartable("disk", |_| async {
        tokio::select! {
            _ = platform::disk_monitor() => (),
            _ = supervisor::wait_for_drain() => (),
        }
    });
    let local_work = env::var("MERGEYARD_LOCAL").map_or(
        (cfg!(target_os = "macos") || cfg!(windows)) && personal,
        |v| v == "1",
    );
    if local_work {
        computers::prepare(&platform::home(), &app.origin, Default::default())?;
    }
    computers::offer_local(&app.db, local_work, personal).map_err(std::io::Error::other)?;
    // Everything is ready. From here on the server works and changes things.
    update::accept()?;
    workers.once("runner", run);
    // Both delivery loops persist their sending markers before external
    // writes and reconcile unresolved deliveries on the next pass.
    workers.restartable("slack", slack::work);
    workers.restartable("people", slack::people::work);
    workers.restartable("jira", jira::watch::work);
    workers.restartable("jira-comments", jira::comments::work);
    workers.restartable("schedules", workflow::triggers::clock);
    workers.restartable("branches", workflow::triggers::branches);
    workers.restartable("requests", workflow::requests::work);
    workers.restartable("publication", publication::work);
    for slot in 1..=3 {
        workers.restartable(format!("review-{slot}"), review::work);
    }
    workers.restartable("advice", assistant::advice::work);
    workers.restartable("update", update::work);
    if local_work && !personal {
        let origin = app.origin.clone();
        workers.restartable("reach", move |db| {
            let origin = origin.clone();
            async move {
                tokio::select! {
                    _ = reach::work(db, origin) => (),
                    _ = supervisor::wait_for_drain() => (),
                }
            }
        });
    }
    workers.restartable("feeds", feeds::work);
    let health = workers.health.clone();
    let router = Router::new()
        .route("/api/v1/drain", post(drain))
        .route("/api/v1/update", post(update::ask))
        .route("/api/v1/starts/{id}/retry", post(workflow::triggers::retry))
        .route(
            "/api/v1/schedules/{id}/run",
            post(workflow::triggers::run_now),
        )
        .route(
            "/api/v1/slack/requests/{id}/retry",
            post(slack::replies::retry),
        )
        .route(
            "/api/v1/slack/requests/{id}",
            get(slack::conversation::show),
        )
        .route("/api/v1/developers", post(developers::set))
        .route("/api/v1/developers/chosen", post(developers::choose))
        .route("/api/v1/tasks", get(api::tasks))
        .route("/api/v1/tasks/{id}", get(api::task).post(tasks::change))
        .route("/api/v1/slack/contacts", post(slack::notify::link))
        .route("/api/v1/slack/finder", post(slack::people::choose))
        .route("/api/v1/slack/searches/again", post(slack::people::again))
        .route("/api/v1/slack/links", post(slack::link))
        .route("/api/v1/slack/links/remove", post(slack::unlink))
        .route("/api/v1/slack/directory", get(slack::directory::show))
        .route("/api/v1/connections", post(connections::change))
        .route("/api/v1/connections/check", post(connections::check::check))
        .route("/api/v1/github-accounts", post(github::accounts::save))
        .route(
            "/api/v1/github-accounts/remove",
            post(github::accounts::remove),
        )
        .route("/api/v1/github-projects", post(github::projects::choose))
        .route(
            "/api/v1/github-projects/check",
            post(github::projects::check),
        )
        .route("/api/v1/github-app", post(github::app::begin))
        .route("/api/v1/github-app/remove", post(github::app::remove))
        .route("/github-app/new", get(github::app::new))
        .route("/github-app/return", get(github::app::finish))
        .route("/api/v1/snapshot", get(api::snapshot))
        .route("/api/v1/updates", get(api::updates))
        .route("/api/v1/events", get(api::events))
        .route("/api/v1/runs/{id}", get(api::run))
        .route("/api/v1/runs/{id}/activity", get(api::activity))
        .route("/api/v1/runs/{id}/look", get(api::look))
        .route("/api/v1/runs/{id}/brief", get(workflow::brief::brief))
        .route("/api/v1/runs/{id}/answer", post(workflow::answer))
        .route("/api/v1/runs/{id}/decision", post(api::decision))
        .route("/api/v1/runs/{id}/provide", post(runner::repair::provide))
        .route("/api/v1/step-trials", post(workflow::trial))
        .route("/api/v1/workflow-trials", post(workflow::manual::start))
        .route(
            "/api/v1/projects/{owner}/{project}/pulls",
            get(publication::open_prs),
        )
        .route(
            "/api/v1/runs/{id}/accept-trial",
            post(workflow::trials::accept),
        )
        .route(
            "/api/v1/projects/first-results",
            post(workflow::trials::choose),
        )
        .route("/api/v1/projects/ask-again", post(workflow::ask_again))
        .route("/api/v1/workflows", post(workflow::save))
        .route("/api/v1/workflows/preview", post(workflow::prompt::preview))
        .route("/api/v1/projects", post(projects::save))
        .route("/api/v1/projects/setup", post(projects::setup))
        .route("/api/v1/projects/address", post(projects::source::add))
        .route("/api/v1/projects/source", post(projects::source::change))
        .route("/api/v1/folders", post(projects::source::folder))
        .route("/api/v1/projects/delete", post(projects::delete::delete))
        .route("/api/v1/projects/leave-introduction", post(projects::leave))
        .route("/api/v1/repositories", get(projects::repositories))
        .route(
            "/api/v1/assistant",
            get(assistant::pending)
                .post(assistant::respond)
                .layer(DefaultBodyLimit::max(12 * 1024 * 1024)),
        )
        .route("/api/v1/assistant/stop", post(assistant::stop))
        .route("/api/v1/assistant/activity", get(assistant::activity))
        .route(
            "/api/v1/projects/{owner}/{project}/assistant",
            get(assistant::pending)
                .post(assistant::respond)
                .layer(DefaultBodyLimit::max(12 * 1024 * 1024)),
        )
        .route(
            "/api/v1/projects/{owner}/{project}/assistant/stop",
            post(assistant::stop),
        )
        .route(
            "/api/v1/projects/{owner}/{project}/assistant/activity",
            get(assistant::activity),
        )
        // A project that is not on GitHub has a key without an owner.
        .route(
            "/api/v1/projects/{owner}/assistant",
            get(assistant::pending)
                .post(assistant::respond)
                .layer(DefaultBodyLimit::max(12 * 1024 * 1024)),
        )
        .route(
            "/api/v1/projects/{owner}/assistant/stop",
            post(assistant::stop),
        )
        .route(
            "/api/v1/projects/{owner}/assistant/activity",
            get(assistant::activity),
        )
        .route("/api/v1/problems/dismiss", post(problems::dismiss))
        .route("/api/v1/problems/mute", post(problems::mute))
        .route("/api/v1/policy", post(api::policy))
        .route("/api/v1/projects/scan", post(publication::scan))
        .route("/api/v1/library/preview", post(changes::preview))
        .route("/api/v1/library/previous", post(changes::previous))
        .route("/api/v1/changes/apply", post(changes::apply))
        .route("/api/v1/changes/discard", post(changes::discard))
        .route("/api/v1/agents", post(agents::save))
        .route("/api/v1/agents/default", post(agents::save_default))
        .route("/api/v1/agents/assistant", post(agents::save_assistant))
        .route("/api/v1/profiles", post(workflow::profile))
        .route("/api/v1/assignments", post(assignments::create))
        .route("/api/v1/trials", post(api::trial))
        .route("/api/v1/runs/{id}/cancel", post(api::cancel))
        .route(
            "/app.js",
            get(|| async {
                (
                    [("content-type", "text/javascript")],
                    include_str!("../dist/app.js"),
                )
            }),
        )
        .route(
            "/favicon.svg",
            get(|| async {
                (
                    [("content-type", "image/svg+xml")],
                    include_str!("../docs/brand/favicon.svg"),
                )
            }),
        )
        .route(
            "/mergeyard-logo.svg",
            get(|| async {
                (
                    [("content-type", "image/svg+xml")],
                    include_str!("../docs/brand/mergeyard-logo-dark.svg"),
                )
            }),
        )
        .route(
            "/app.css",
            get(|| async {
                (
                    [("content-type", "text/css")],
                    include_str!("../dist/app.css"),
                )
            }),
        )
        .route(
            "/",
            get(|| async { Html(include_str!("../ui/index.html")) }),
        )
        .route("/health", get(move || async move { health.response() }))
        .route("/computers/pair", post(computers::pair))
        .route("/computers/link", get(computers::link))
        .route("/computers/credential", post(computers::access::serve))
        .route("/computers/tools", post(computers::tools::serve))
        .route("/api/v1/computers/invite", post(computers::invite))
        .route("/api/v1/computers", post(computers::change))
        .route(
            "/api/v1/computers/install",
            post(computers::sign_in::install),
        )
        .route("/api/v1/computers/sign-in", post(computers::sign_in::start))
        .route(
            "/api/v1/computers/sign-in/{id}",
            get(computers::sign_in::state).post(computers::sign_in::answer),
        )
        .route("/api/v1/projects/computer", post(computers::assign))
        .route("/api/v1/projects/way", post(computers::ways::choose))
        .route("/api/v1/projects/outside", post(runner::outside::allow))
        .route(
            "/api/v1/projects/outside/start",
            post(runner::outside::remedy),
        )
        .route(
            "/api/v1/projects/outside/stop",
            post(runner::outside::stop_remedy),
        )
        .route(
            "/api/v1/runs/{id}/advice",
            get(assistant::advice::activity).post(assistant::advice::ask),
        )
        .route(
            "/api/v1/runs/{id}/outside/stop",
            post(runner::outside::stop),
        )
        .route("/api/v1/projects/way/test", post(computers::ways::test))
        .route("/api/v1/projects/way/clear", post(computers::ways::clear))
        .route("/api/v1/projects/way/steps", get(computers::ways::steps))
        .route("/api/v1/projects/value", post(computers::ways::value))
        .route("/api/v1/projects/feed", post(feeds::change))
        .route("/api/v1/pair", post(login))
        .route("/api/v1/logout", post(logout))
        .route("/api/v1/sso", get(sso::available))
        .route("/api/v1/sso/start", post(sso::start))
        .route("/api/v1/sso/settings", post(sso::change))
        .route("/api/v1/sso/remove", post(sso::remove))
        .route("/api/v1/people", post(sso::allow))
        .route(sso::RETURN, get(sso::finish))
        .route("/api/v1/me", get(access::me))
        .route("/api/v1/devices/invite", post(access::invite))
        .route("/api/v1/devices/{device}/revoke", post(access::revoke))
        .layer(middleware::from_fn_with_state(app.clone(), gate))
        .with_state(app);
    let router = router.into_make_service_with_connect_info::<SocketAddr>();
    axum::serve(listener, router)
        .with_graceful_shutdown(workers.monitor())
        .await?;
    conversations.finish().await;
    if update::finish(&last) {
        #[cfg(target_os = "macos")]
        {
            drop(_lock);
            return Err(update::mac::restart());
        }
        #[cfg(windows)]
        {
            drop(_lock);
            return update::windows::restart();
        }
        // The lock ends with the process, after everything is on the disk.
        #[cfg(target_os = "linux")]
        std::process::exit(update::RESTART.into());
    }
    Ok(())
}
