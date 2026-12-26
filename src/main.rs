mod api;
mod capacity;
mod feed;
mod platform;
mod publication;
mod review;
mod runner;
mod store;
use axum::{
    Json, Router,
    extract::{Request, State},
    http::{HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
type Tickets = Arc<Mutex<HashMap<String, Instant>>>;
#[derive(Clone)]
struct App {
    db: store::Store,
    origin: String,
    tickets: Tickets,
    sessions: Tickets,
}
fn issue(set: &Tickets, seconds: u64) -> String {
    let ticket = uuid::Uuid::new_v4().simple().to_string();
    let mut guard = set.lock().unwrap();
    guard.retain(|_, expiry| *expiry > Instant::now());
    guard.insert(
        ticket.clone(),
        Instant::now() + Duration::from_secs(seconds),
    );
    ticket
}
fn cookie(req: &Request) -> &str {
    req.headers()
        .get("cookie")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .split(';')
        .find_map(|s| s.trim().strip_prefix("mergeyard="))
        .unwrap_or_default()
}
async fn gate(State(app): State<App>, req: Request, next: Next) -> Response {
    let host = app.origin.split_once("://").unwrap().1;
    let headers = req.headers();
    if headers
        .get("sec-fetch-site")
        .is_some_and(|v| v != "same-origin" && v != "none")
        || headers.get("host").is_none_or(|v| v != host)
        || headers
            .get("origin")
            .is_some_and(|v| v != app.origin.as_str())
        || (req.method() != "GET" && !headers.contains_key("origin"))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    if req.uri().path().starts_with("/api/")
        && req.uri().path() != "/api/v1/pair"
        && app
            .sessions
            .lock()
            .unwrap()
            .get(cookie(&req))
            .is_none_or(|e| *e <= Instant::now())
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert("cache-control", HeaderValue::from_static("no-store"));
    h.insert("content-security-policy",HeaderValue::from_static("default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'"));
    h.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    res
}
async fn login(State(app): State<App>, Json(data): Json<Value>) -> Response {
    let Some(code) = data["code"].as_str() else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if app
        .tickets
        .lock()
        .unwrap()
        .remove(code)
        .is_none_or(|e| e <= Instant::now())
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let token = issue(&app.sessions, 12 * 3600);
    let secure = if app.origin.starts_with("https://") {
        "; Secure"
    } else {
        ""
    };
    (
        [(
            "set-cookie",
            format!("mergeyard={token}; HttpOnly; SameSite=Strict; Path=/{secure}"),
        )],
        Json(json!({"ok":true})),
    )
        .into_response()
}
async fn logout(State(app): State<App>, req: Request) -> StatusCode {
    app.sessions.lock().unwrap().remove(cookie(&req));
    StatusCode::NO_CONTENT
}
#[tokio::main]
async fn main() -> std::io::Result<()> {
    match env::args().nth(1).as_deref() {
        Some("pair") => return platform::print_code(),
        Some("serve") => {}
        _ => return Err(std::io::Error::other("Usage: mergeyard serve | pair")),
    }
    let _lock = platform::prepare()?;
    let socket = platform::socket()?;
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
    let app = App {
        origin: origin.clone(),
        tickets: Default::default(),
        sessions: Default::default(),
        db: store::Store::open().map_err(std::io::Error::other)?,
    };
    let tickets = app.tickets.clone();
    tokio::spawn(platform::pair(socket, origin, move || issue(&tickets, 120)));
    tokio::spawn(runner::work(app.db.clone()));
    tokio::spawn(publication::work(app.db.clone()));
    for _ in 0..2 {
        tokio::spawn(review::work(app.db.clone()));
    }
    let router = Router::new()
        .route("/api/v1/snapshot", get(api::snapshot))
        .route("/api/v1/events", get(api::events))
        .route("/api/v1/runs/{id}/decision", post(api::decision))
        .route("/api/v1/policy", post(api::policy))
        .route("/api/v1/limit", post(api::limit))
        .route("/api/v1/commands", post(api::command))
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
        .route(
            "/health",
            get(|| async {
                Json(json!({"service":"mergeyard","version":env!("CARGO_PKG_VERSION")}))
            }),
        )
        .route("/api/v1/pair", post(login))
        .route("/api/v1/logout", post(logout))
        .route(
            "/api/v1/me",
            get(|| async { Json(json!({"role":"admin"})) }),
        )
        .layer(middleware::from_fn_with_state(app.clone(), gate))
        .with_state(app);
    axum::serve(listener, router).await
}
