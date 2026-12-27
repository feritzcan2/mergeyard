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
    fetch: impl FnOnce(&rusqlite::Connection, Option<&str>) -> rusqlite::Result<Value>,
) -> Result<Value, StatusCode> {
    let token = cookie(app, req);
    app.db
        .read(|db| {
            let Some(user) = crate::access::lookup(db, token)? else {
                return Ok(None);
            };
            let viewer = if user.admin() {
                None
            } else if let Some(repo) = user.repo.as_deref() {
                Some(repo)
            } else {
                return Ok(None);
            };
            let mut data = fetch(db, viewer)?;
            if user.admin()
                && let Some(server) = data.get_mut("server")
            {
                server["degraded"] = json!(app.health.degraded());
            }
            crate::access::filter(db, &user, &mut data)?;
            Ok(Some(data))
        })
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::UNAUTHORIZED)
}

pub async fn snapshot(State(app): State<App>, req: Request) -> Result<Json<Value>, StatusCode> {
    read(&app, &req, |db, viewer| view::dashboard(db, viewer, None)).map(Json)
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Since {
    since: i64,
}

pub async fn updates(
    State(app): State<App>,
    Query(q): Query<Since>,
    req: Request,
) -> Result<Json<Value>, StatusCode> {
    read(&app, &req, |db, viewer| {
        view::dashboard(db, viewer, Some(q.since))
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
            .is_some_and(|s| !crate::projects::valid_repo(s))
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
pub struct Manual<T> {
    #[serde(flatten)]
    data: T,
    personal: Option<crate::subscriptions::Choice>,
}

impl<T> Manual<T> {
    pub fn bind(
        self,
        app: &App,
        actor: &crate::Access,
    ) -> crate::changes::Result<(T, Option<crate::subscriptions::Binding>)> {
        let binding = self
            .personal
            .map(|choice| choice.bind(app, actor))
            .transpose()?;
        Ok((self.data, binding))
    }
}

pub async fn trial(
    State(app): State<App>,
    axum::Extension(actor): axum::Extension<crate::Access>,
    Json(input): Json<Manual<Trial>>,
) -> Result<Json<Value>, crate::changes::Problem> {
    let (data, personal) = input.bind(&app, &actor)?;
    if !data.valid() {
        return Err(crate::changes::Problem::invalid(
            "Choose a valid repository and pull request.",
        ));
    }
    let id = app.db.enqueue(&data, personal.as_ref())?.ok_or_else(|| {
        crate::changes::Problem::conflict(
            "Request key already in use for another trial or account.",
        )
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
    if p.publish && !p.watch {
        return Ok(StatusCode::BAD_REQUEST);
    }
    Ok(if app.db.policy(&p)? {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::CONFLICT
    })
}
pub async fn decision(
    State(app): State<App>,
    axum::Extension(actor): axum::Extension<crate::Access>,
    Path(id): Path<i64>,
    Json(data): Json<Value>,
) -> StatusCode {
    if let Some(action @ ("notice-lookup" | "notice-resend")) = data["decision"].as_str() {
        return crate::slack::notify::lookup(&app.db, id, action == "notice-resend").await;
    }
    match app.db.decide(
        id,
        data["decision"].as_str().unwrap_or_default(),
        &actor.device,
    ) {
        Ok(true) => StatusCode::NO_CONTENT,
        Ok(false) => StatusCode::CONFLICT,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    }
}
pub async fn command(
    State(app): State<App>,
    Json(data): Json<crate::runner::Request>,
) -> Result<Json<Value>, StatusCode> {
    if data.docker
        && (data.setup
            || crate::review::setting("MERGEYARD_TRUSTED_DOCKER_REPO").as_deref()
                != Some(&data.trial.repo))
    {
        return Err(StatusCode::FORBIDDEN);
    }
    if !data.approve || (data.setup != (data.trial.number == 0)) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let mut check = data.trial.clone();
    check.number = 1;
    if !check.valid() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let id = app
        .db
        .prepare_command(data)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::CONFLICT)?;
    Ok(Json(json!({"id":id})))
}
pub async fn limit(State(app): State<App>, Json(data): Json<Value>) -> StatusCode {
    let (Some(repo), Some(max @ 1..=3)) = (data["repo"].as_str(), data["max"].as_u64()) else {
        return StatusCode::BAD_REQUEST;
    };
    if app.db.limit(repo, max as u32).is_ok() {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::INTERNAL_SERVER_ERROR
    }
}

// The route gate permits only administrators to fetch source excerpts.
pub async fn draft(State(app): State<App>, Path(id): Path<i64>) -> Result<Json<Value>, StatusCode> {
    use rusqlite::OptionalExtension;
    let body=app.db.0.lock().unwrap().query_row(
        "SELECT body FROM drafts JOIN runs ON run=id WHERE run=? AND state IN ('Done','Awaiting approval','Trial ready')",
        [id],|row|row.get::<_,String>(0)).optional().map_err(|_|StatusCode::INTERNAL_SERVER_ERROR)?;
    match body {
        Some(text) => {
            let changes: Vec<crate::edits::Edit> =
                serde_json::from_str(&text).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            Ok(Json(json!(crate::edits::review(&changes))))
        }
        None => Ok(Json(json!([]))),
    }
}

// What a coding agent did, oldest first. Administrators only, like the draft.
pub async fn activity(
    State(app): State<App>,
    Path(id): Path<i64>,
) -> Result<Json<Value>, StatusCode> {
    let read = || -> rusqlite::Result<Vec<Value>> {
        let db = app.db.0.lock().unwrap();
        db.prepare("SELECT id,kind,title,body,ok,created,finished FROM agent_activity WHERE run=? ORDER BY id DESC LIMIT 200")?
            .query_map([id], |r| {
                Ok(json!({"id":r.get::<_,i64>(0)?,"kind":r.get::<_,String>(1)?,"title":r.get::<_,String>(2)?,
                    "body":r.get::<_,Option<String>>(3)?,"ok":r.get::<_,Option<bool>>(4)?,
                    "created":r.get::<_,i64>(5)?,"finished":r.get::<_,Option<i64>>(6)?}))
            })?
            .collect()
    };
    let mut rows = read().map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    rows.reverse();
    Ok(Json(json!(rows)))
}
