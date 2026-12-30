pub(crate) mod updates;
pub(crate) mod view;
use crate::{App, cookie, store::Trial};
use axum::{
    Json,
    extract::{Path, Query, Request, State},
    http::StatusCode,
    response::{
        IntoResponse, Sse,
        sse::{Event, KeepAlive},
    },
};
use serde_json::{Value, json};
use std::time::Duration;

// Check the cookie again inside the same read transaction as the rows and
// cursor. A session can expire or be revoked after passing the route gate.
fn read(
    app: &App,
    req: &Request,
    fetch: impl FnOnce(&rusqlite::Connection, Option<&[String]>) -> rusqlite::Result<Value>,
) -> Result<Value, StatusCode> {
    let token = cookie(app, req);
    app.db
        .read(|db| {
            let Some(user) = crate::access::lookup(db, token)? else {
                return Ok(None);
            };
            let viewer = (!user.admin()).then_some(&user.repos[..]);
            let mut data = fetch(db, viewer)?;
            if user.admin()
                && let Some(server) = data.get_mut("server")
            {
                server["degraded"] = json!(app.health.degraded());
            }
            crate::access::filter(&user, &mut data);
            Ok(Some(data))
        })
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::UNAUTHORIZED)
}

/// How many runs the page lists. It keeps to one size between two snapshots.
fn newest() -> usize {
    view::WINDOW
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Size {
    #[serde(default = "newest")]
    runs: usize,
}

pub async fn snapshot(
    State(app): State<App>,
    Query(q): Query<Size>,
    req: Request,
) -> Result<Json<Value>, StatusCode> {
    read(&app, &req, |db, viewer| {
        view::dashboard(db, viewer, None, q.runs)
    })
    .map(Json)
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Since {
    since: i64,
    #[serde(default = "newest")]
    runs: usize,
}

pub async fn updates(
    State(app): State<App>,
    Query(q): Query<Since>,
    req: Request,
) -> Result<Json<Value>, StatusCode> {
    read(&app, &req, |db, viewer| {
        view::dashboard(db, viewer, Some(q.since), q.runs)
    })
    .map(Json)
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Project {
    #[serde(alias = "project")]
    repo: Option<String>,
}

pub async fn run(
    State(app): State<App>,
    Path(id): Path<i64>,
    Query(q): Query<Project>,
    req: Request,
) -> Result<impl IntoResponse, StatusCode> {
    if id <= 0
        || q.repo
            .as_deref()
            .is_some_and(|s| !crate::projects::valid_project(s))
    {
        return Err(StatusCode::NOT_FOUND);
    }
    let mut result = read(&app, &req, |db, viewer| {
        view::detail(db, viewer, id, q.repo.as_deref())
    })?;
    let row = result["runs"]
        .as_array_mut()
        .and_then(Vec::pop)
        .ok_or(StatusCode::NOT_FOUND)?;
    let device = result["me"]["device"].as_str().unwrap().to_owned();
    Ok(([("x-mergeyard-device", device)], Json(row)))
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Tasks {
    repo: Option<String>,
    #[serde(default = "newest")]
    size: usize,
}
pub async fn tasks(
    State(app): State<App>,
    Query(q): Query<Tasks>,
    req: Request,
) -> Result<Json<Value>, StatusCode> {
    read(&app, &req, |db, viewer| {
        Ok(json!({"tasks":view::tasks(db, viewer, q.repo.as_deref(), None, q.size)?}))
    })
    .map(Json)
}
pub async fn task(
    State(app): State<App>,
    Path(id): Path<i64>,
    req: Request,
) -> Result<Json<Value>, StatusCode> {
    let found = read(&app, &req, |db, viewer| {
        let tasks = view::tasks(db, viewer, None, Some(id), 1)?;
        let mut found = json!({"runs":view::runs_of(db, viewer, id)?});
        if tasks.as_array().is_some_and(|t| !t.is_empty()) {
            let sections = crate::integrations::sections(db, id, viewer.is_none())?;
            found["sections"] = json!(sections);
        }
        found["tasks"] = tasks;
        Ok(found)
    })?;
    match found["tasks"].as_array() {
        Some(tasks) if tasks.is_empty() => Err(StatusCode::NOT_FOUND),
        _ => Ok(Json(found)),
    }
}
pub async fn trial(
    State(app): State<App>,
    Json(data): Json<Trial>,
) -> Result<Json<Value>, crate::changes::Problem> {
    if !data.valid() {
        return Err(crate::changes::Problem::invalid(
            "Choose a valid repository and pull request.",
        ));
    }
    let id = app.db.enqueue(&data)?.ok_or_else(|| {
        crate::changes::Problem::conflict("Request key already in use for another test.")
    })?;
    Ok(Json(json!({"id":id})))
}
pub async fn cancel(State(app): State<App>, Path(id): Path<i64>) -> StatusCode {
    match app.db.cancel(id) {
        Ok(true) => StatusCode::NO_CONTENT,
        Ok(false) => StatusCode::CONFLICT,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    }
}
pub async fn events(State(app): State<App>, req: Request) -> impl IntoResponse {
    let token = cookie(&app, &req).to_owned();
    let mut last = req
        .headers()
        .get("last-event-id")
        .and_then(|v| v.to_str().ok()?.parse::<i64>().ok())
        .unwrap_or(-1);
    let stream = async_stream::stream! {
       let mut degraded = false;
       loop{
         if crate::draining(){break}
         let Some(user) = crate::access::current(&app,&token) else{break};
         let Ok(cursor)=app.db.cursor() else{break};
         // A poisoned writer cannot record a problem or advance the cursor.
         let status = user.admin() && app.health.degraded();
         if last!=cursor || status!=degraded{
             degraded=status;
             last=cursor;
             yield Ok::<_,std::convert::Infallible>(Event::default().id(cursor.to_string()).data("snapshot"));
         }
         tokio::time::sleep(Duration::from_millis(650)).await;
       }
    };
    Sse::new(stream).keep_alive(KeepAlive::default())
}
pub async fn policy(
    State(app): State<App>,
    Json(p): Json<crate::publication::Policy>,
) -> crate::changes::Result<StatusCode> {
    Ok(if app.db.policy(&p)? {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::CONFLICT
    })
}
pub async fn decision(
    State(app): State<App>,
    Path(id): Path<i64>,
    Json(data): Json<Value>,
) -> StatusCode {
    if let Some(action @ ("notice-lookup" | "notice-resend")) = data["decision"].as_str() {
        return crate::integrations::lookup(&app.db, id, action == "notice-resend").await;
    }
    match app
        .db
        .decide(id, data["decision"].as_str().unwrap_or_default())
    {
        Ok(true) => StatusCode::NO_CONTENT,
        Ok(false) => StatusCode::CONFLICT,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    }
}
// What a coding agent did, oldest first. Administrators only, because it can quote source.
pub async fn activity(
    State(app): State<App>,
    Path(id): Path<i64>,
) -> Result<Json<Value>, StatusCode> {
    entries(
        &app.db.0.lock().unwrap(),
        "SELECT id,kind,title,body,ok,created,finished FROM agent_activity WHERE run=? ORDER BY id DESC LIMIT 200",
        id,
    )
    .map(|rows| Json(json!(rows)))
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}
/// What the computer last said about the surroundings of a job. For
/// administrators only, because logs can hold data of customers.
pub async fn look(State(app): State<App>, Path(id): Path<i64>) -> Result<Json<Value>, StatusCode> {
    let body = app.db.0.lock().unwrap().query_row(
        "SELECT (SELECT body FROM run_looks WHERE run=?)",
        [id],
        |r| r.get::<_, Option<String>>(0),
    );
    let body = body.map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(
        body.and_then(|body| serde_json::from_str(&body).ok())
            .unwrap_or_default(),
    ))
}
/// The query returns the newest steps of an agent first.
pub(crate) fn entries(
    db: &rusqlite::Connection,
    sql: &str,
    of: impl rusqlite::ToSql,
) -> rusqlite::Result<Vec<Value>> {
    let mut rows = db
        .prepare(sql)?
        .query_map([of], |r| {
            Ok(json!({"id":r.get::<_,i64>(0)?,"kind":r.get::<_,String>(1)?,"title":r.get::<_,String>(2)?,
                "body":r.get::<_,Option<String>>(3)?,"ok":r.get::<_,Option<bool>>(4)?,
                "created":r.get::<_,i64>(5)?,"finished":r.get::<_,Option<i64>>(6)?}))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    rows.reverse();
    Ok(rows)
}
