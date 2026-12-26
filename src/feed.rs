// Expose only the package content endpoints of an administrator-selected V3
// source. Credentials and redirect URLs are confined to this host process.
use crate::{platform, review::setting};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
};
use reqwest::{Client, Url};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{process::Child, task::JoinHandle};
#[derive(Clone)]
struct Source {
    url: Url,
    client: Client,
    token: String,
    prefixes: Vec<String>,
    address: String,
}
pub struct Relay {
    pub address: String,
    server: JoinHandle<()>,
    _tunnel: Child,
}
impl Drop for Relay {
    fn drop(&mut self) {
        self.server.abort()
    }
}
fn safe(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 150
        && !s.starts_with('.')
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-+".contains(&c))
}
fn allowed(path: &str, prefixes: &[String]) -> bool {
    let parts = path.split('/').collect::<Vec<_>>();
    if !parts.iter().all(|s| safe(s)) || !prefixes.iter().any(|p| parts[0].starts_with(p)) {
        return false;
    }
    match parts.as_slice() {
        [_, "index.json"] => true,
        [id, version, file] => {
            *file == format!("{id}.{version}.nupkg") || *file == format!("{id}.nuspec")
        }
        _ => false,
    }
}
async fn package(State(source): State<Source>, Path(path): Path<String>) -> Response {
    if !allowed(&path, &source.prefixes) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(url) = source.url.join(&path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(mut response) = source
        .client
        .get(url)
        .basic_auth("mergeyard", Some(&source.token))
        .send()
        .await
    else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    if response.status().is_redirection() {
        let Some(url) = response
            .headers()
            .get("location")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| Url::parse(v).ok())
            .filter(|u| {
                u.scheme() == "https"
                    && u.host_str().is_some_and(|s| {
                        s.ends_with(".vsblob.vsassets.io") || s.ends_with(".blob.core.windows.net")
                    })
            })
        else {
            return StatusCode::BAD_GATEWAY.into_response();
        };
        let Ok(data) = source.client.get(url).send().await else {
            return StatusCode::BAD_GATEWAY.into_response();
        };
        response = data;
    }
    if !response.status().is_success() {
        return response.status().into_response();
    }
    let mut bytes = Vec::new();
    while let Ok(Some(chunk)) = response.chunk().await {
        if bytes.len() + chunk.len() > 100 * 1024 * 1024 {
            return StatusCode::PAYLOAD_TOO_LARGE.into_response();
        }
        bytes.extend_from_slice(&chunk)
    }
    if path.ends_with(".json") {
        let Ok(data) = serde_json::from_slice::<Value>(&bytes) else {
            return StatusCode::BAD_GATEWAY.into_response();
        };
        return Json(json!({"versions":data["versions"]})).into_response();
    }
    bytes.into_response()
}
async fn index(State(s): State<Source>) -> Json<Value> {
    Json(
        json!({"version":"3.0.0","resources":[{"@id":format!("{}/flat/",s.address),"@type":"PackageBaseAddress/3.0.0"}]}),
    )
}
pub async fn open(vm: &str, repo: &str) -> Result<Option<Relay>, String> {
    if setting("MERGEYARD_NUGET_REPO").as_deref() != Some(repo) {
        return Ok(None);
    }
    let prefixes = setting("MERGEYARD_NUGET_PREFIXES")
        .ok_or("Missing private package prefixes")?
        .split(',')
        .map(|s| s.trim().to_ascii_lowercase())
        .collect::<Vec<_>>();
    if !prefixes.iter().all(|p| safe(p)) {
        return Err("Invalid private package prefix".into());
    }
    let url = Url::parse(&setting("MERGEYARD_NUGET_FLAT_URL").ok_or("Missing package base URL")?)
        .map_err(|_| "Invalid package base URL")?;
    if !(url.scheme() == "https" || cfg!(debug_assertions) && url.host_str() == Some("127.0.0.1"))
        || !url.path().ends_with('/')
        || url.query().is_some()
    {
        return Err("Expected HTTPS package base URL".into());
    }
    let token = setting("MERGEYARD_NUGET_TOKEN").ok_or("Missing package credential")?;
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|_| "Cannot start package client")?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|_| "Cannot open package relay")?;
    let port = listener.local_addr().unwrap().port();
    let path = format!("/{}", uuid::Uuid::new_v4().simple());
    let address = format!("http://127.0.0.1:{port}{path}");
    let source = Source {
        url,
        client,
        token,
        prefixes,
        address: address.clone(),
    };
    let app = Router::new()
        .route(&format!("{path}/index.json"), get(index))
        .route(&format!("{path}/flat/{{*path}}"), get(package))
        .with_state(source);
    let tunnel = platform::forward(vm, port).await?;
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    Ok(Some(Relay {
        server,
        _tunnel: tunnel,
        address: format!("{address}/index.json"),
    }))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn package_allowlist() {
        let prefixes = vec!["private.".into()];
        for path in [
            "private.lib/index.json",
            "private.lib/1.2.3/private.lib.1.2.3.nupkg",
        ] {
            assert!(allowed(path, &prefixes))
        }
        for path in [
            "other/index.json",
            "private.lib/../index.json",
            "private.lib/%2f/file",
            "private.lib/0/file",
            "private.lib/index.json?url=test",
        ] {
            assert!(!allowed(path, &prefixes))
        }
    }
}
