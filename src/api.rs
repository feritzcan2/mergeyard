use crate::{App, cookie, store::Trial};
use axum::{
    Json,
    extract::{Path, Request, State},
    http::StatusCode,
    response::{
        IntoResponse, Sse,
        sse::{Event, KeepAlive},
    },
};
use serde_json::{Value, json};
use std::time::Duration;
pub async fn snapshot(State(app): State<App>, req: Request) -> Result<Json<Value>, StatusCode> {
    let user = crate::access::current(&app, cookie(&req)).ok_or(StatusCode::UNAUTHORIZED)?;
    let mut snapshot = app
        .db
        .snapshot(user.repo.as_deref())
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    for p in snapshot["projects"].as_array_mut().unwrap() {
        p["docker"] = json!(
            crate::review::setting("MERGEYARD_TRUSTED_DOCKER_REPO").as_deref()
                == p["repo"].as_str()
        );
    }
    crate::access::filter(&app, user, &mut snapshot)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(snapshot))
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
    let token = cookie(&req).to_owned();
    let mut last = req
        .headers()
        .get("last-event-id")
        .and_then(|v| v.to_str().ok()?.parse::<i64>().ok())
        .unwrap_or(-1);
    let stream = async_stream::stream! {
       loop{
         if crate::draining() || crate::access::current(&app,&token).is_none(){break}
         let Ok(cursor)=app.db.cursor() else{break};
         if last!=cursor{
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
) -> StatusCode {
    if p.publish && !p.watch {
        return StatusCode::BAD_REQUEST;
    }
    match app.db.policy(&p) {
        Ok(true) => StatusCode::NO_CONTENT,
        Ok(false) => StatusCode::CONFLICT,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    }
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
            Ok(Json(json!(
                changes
                    .iter()
                    .map(|c| json!({"path":c.path,"before":c.before,"after":c.after}))
                    .collect::<Vec<_>>()
            )))
        }
        None => Ok(Json(json!([]))),
    }
}
