use super::Pass;
use crate::github::{self, Access};
use axum::{
    Json,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::json;
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
};
// The server's side.

static OPEN: LazyLock<Mutex<HashMap<String, (String, Access)>>> = LazyLock::new(Default::default);

/// While this exists, the job can get new tokens.
#[derive(Debug)]
pub struct Grant {
    key: String,
    access: Access,
}
impl Grant {
    pub(crate) fn access(&self) -> Access {
        self.access
    }
}
impl Drop for Grant {
    fn drop(&mut self) {
        OPEN.lock().unwrap().remove(&self.key);
    }
}
/// The keys that can still get a token. Nobody may see them.
pub(in crate::computers) fn keys() -> Vec<String> {
    OPEN.lock().unwrap().keys().cloned().collect()
}
/// None means that the server has no credential for this repository.
pub(crate) async fn grant(repo: &str, wanted: Access) -> Result<Option<(Pass, Grant)>, String> {
    let Some((credential, access)) = github::lend(repo, wanted).await.map_err(|e| e.1)? else {
        return Ok(None);
    };
    let (name, email) = if access == Access::Publish {
        github::identity(&credential).await.map_err(|e| e.1)?
    } else {
        Default::default()
    };
    let key = uuid::Uuid::new_v4().simple().to_string();
    let known = (repo.to_owned(), access);
    OPEN.lock().unwrap().insert(key.clone(), known);
    let pass = Pass {
        token: credential.token().into(),
        key: key.clone(),
        name,
        email,
    };
    Ok(Some((pass, Grant { key, access })))
}
pub async fn serve(headers: HeaderMap) -> Response {
    let known = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok()?.strip_prefix("Bearer "))
        .and_then(|key| OPEN.lock().unwrap().get(key).cloned());
    let Some((repo, access)) = known else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    match github::lend(&repo, access).await {
        Ok(Some((credential, _))) => Json(json!({"token":credential.token()})).into_response(),
        _ => StatusCode::BAD_GATEWAY.into_response(),
    }
}
