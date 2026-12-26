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
use axum::{
    body::Bytes,
    http::header::{CACHE_CONTROL, ETAG, HeaderValue, IF_NONE_MATCH},
};
use reqwest::{Client, Url};
use serde_json::{Value, json};
use std::{collections::VecDeque, sync::Mutex, time::Duration};

// Only the upstream can populate this cache. Every hit requires an authenticated
// conditional request. No job directories, credentials, or signed blob URLs persist.
struct Entry {
    key: String,
    tag: HeaderValue,
    body: Bytes,
}
static PACKAGES: Mutex<VecDeque<Entry>> = Mutex::new(VecDeque::new());
fn remember(key: String, tag: HeaderValue, body: Bytes) {
    const MAX: usize = 64 * 1024 * 1024;
    if body.is_empty() || body.len() > MAX {
        return;
    }
    let mut entries = PACKAGES.lock().unwrap();
    entries.retain(|e| e.key != key);
    let mut size = entries.iter().map(|e| e.body.len()).sum::<usize>() + body.len();
    while entries.len() >= 256 || size > MAX {
        size -= entries.pop_front().unwrap().body.len();
    }
    entries.push_back(Entry { key, tag, body });
}
use tokio::{process::Child, task::JoinHandle};
#[derive(Clone)]
struct Source {
    repo: String,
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
    let mut key = format!("{} {}", source.repo, url);
    let mut request = source
        .client
        .get(url)
        .basic_auth("mergeyard", Some(&source.token));
    let mut redirected = false;
    let mut response = loop {
        let cached = PACKAGES
            .lock()
            .unwrap()
            .iter()
            .find(|e| e.key == key)
            .map(|e| (e.tag.clone(), e.body.clone()));
        let mut attempt = request.try_clone().unwrap();
        if let Some((tag, _)) = &cached {
            attempt = attempt.header(IF_NONE_MATCH, tag);
        }
        let Ok(mut response) = attempt.send().await else {
            return StatusCode::BAD_GATEWAY.into_response();
        };
        if response.status() == StatusCode::NOT_MODIFIED {
            if let Some((tag, body)) = cached
                && response.headers().get(ETAG) == Some(&tag)
            {
                return body.into_response();
            }
            PACKAGES.lock().unwrap().retain(|e| e.key != key);
            let Ok(fresh) = request.send().await else {
                return StatusCode::BAD_GATEWAY.into_response();
            };
            response = fresh;
        }
        if response.status() == StatusCode::OK {
            break response;
        }
        if !response.status().is_redirection() {
            return if response.status().is_success() {
                StatusCode::BAD_GATEWAY.into_response()
            } else {
                response.status().into_response()
            };
        }
        if redirected || response.status() == StatusCode::NOT_MODIFIED {
            return StatusCode::BAD_GATEWAY.into_response();
        }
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
        // A signed redirect is not a content validator. Revalidate at the
        // blob itself, without forwarding feed credentials or storing the query.
        redirected = true;
        key.push_str(" -> ");
        key.push_str(&url.origin().ascii_serialization());
        key.push_str(url.path());
        request = source.client.get(url);
    };
    let tag = response
        .headers()
        .get(ETAG)
        .filter(|tag| {
            path.ends_with(".nupkg")
                && response.status() == StatusCode::OK
                && tag.as_bytes().starts_with(b"\"")
                && tag.as_bytes().ends_with(b"\"")
                && response.headers().get_all(CACHE_CONTROL).iter().all(|v| {
                    v.to_str()
                        .is_ok_and(|s| !s.to_ascii_lowercase().contains("no-store"))
                })
        })
        .cloned();
    let mut bytes = Vec::new();
    loop {
        let chunk = match response.chunk().await {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break,
            Err(_) => return StatusCode::BAD_GATEWAY.into_response(),
        };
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
    let body = Bytes::from(bytes);
    if let Some(tag) = tag {
        remember(key, tag, body.clone());
    }
    body.into_response()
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
        repo: repo.to_owned(),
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
    #[tokio::test]
    async fn warm_package_requires_fresh_authorization_and_matching_validator() {
        use axum::http::HeaderMap;
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
        let router = Router::new().fallback(move |headers: HeaderMap| {
            let n = count.fetch_add(1, Ordering::SeqCst);
            async move {
                assert!(headers.contains_key("authorization"));
                if matches!(n, 0 | 4 | 6 | 7) {
                    assert!(!headers.contains_key(IF_NONE_MATCH));
                    return ([(ETAG, "\"v1\"")], "original").into_response();
                }
                assert_eq!(headers[IF_NONE_MATCH], "\"v1\"");
                match n {
                    1 => (StatusCode::NOT_MODIFIED, [(ETAG, "\"v1\"")]).into_response(),
                    2 => StatusCode::FORBIDDEN.into_response(),
                    5 => StatusCode::NOT_MODIFIED.into_response(),
                    _ => (StatusCode::NOT_MODIFIED, [(ETAG, "\"v2\"")]).into_response(),
                }
            }
        });
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let mut source = Source {
            repo: "one/repo".into(),
            url,
            client: Client::new(),
            token: "fixture".into(),
            prefixes: vec!["private.".into()],
            address: String::new(),
        };
        for (i, want) in [200, 200, 403, 200, 200, 200].into_iter().enumerate() {
            if i == 5 {
                source.repo = "other/repo".into();
            }
            let result = package(
                State(source.clone()),
                Path("private.lib/1/private.lib.1.nupkg".into()),
            )
            .await;
            assert_eq!(result.status().as_u16(), want);
            if want == 200 {
                assert_eq!(
                    axum::body::to_bytes(result.into_body(), 100).await.unwrap(),
                    "original"
                );
            }
        }
        let denied = package(State(source), Path("other/1/other.1.nupkg".into())).await;
        assert_eq!(denied.status(), StatusCode::NOT_FOUND);
        assert_eq!(calls.load(Ordering::SeqCst), 8);
        task.abort();
    }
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
