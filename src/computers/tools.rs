//! MergeYard's own functions as extra tools of a Claude Code conversation. The
//! computer reaches them over the server's address with a token that lives as
//! long as the conversation. Protocol: MCP over HTTP, without a stream.
use super::Reach;
use axum::{
    Json,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
};
use tokio::sync::{mpsc, oneshot};

pub struct Request {
    pub name: String,
    pub input: Value,
    answer: oneshot::Sender<Result<String, String>>,
}
impl Request {
    pub fn answer(self, result: Result<String, String>) {
        let _ = self.answer.send(result);
    }
}
struct Open {
    list: Value,
    calls: mpsc::UnboundedSender<Request>,
}
static OPEN: LazyLock<Mutex<HashMap<String, Open>>> = LazyLock::new(Default::default);

/// The tools of one conversation. Dropping it ends the access.
pub struct Tools {
    token: String,
    calls: mpsc::UnboundedReceiver<Request>,
}
impl Tools {
    /// `list` holds the name, description and inputSchema of each tool.
    pub fn open(list: Value) -> Self {
        let token = uuid::Uuid::new_v4().simple().to_string();
        let (sender, calls) = mpsc::unbounded_channel();
        let open = Open {
            list,
            calls: sender,
        };
        OPEN.lock().unwrap().insert(token.clone(), open);
        Self { token, calls }
    }
    pub fn token(&self) -> String {
        self.token.clone()
    }
    pub async fn next(&mut self) -> Request {
        match self.calls.recv().await {
            Some(request) => request,
            None => std::future::pending().await,
        }
    }
}
impl Drop for Tools {
    fn drop(&mut self) {
        OPEN.lock().unwrap().remove(&self.token);
    }
}

/// The configuration file of Claude Code for these tools.
pub(super) fn config(reach: &Reach, token: &str) -> Value {
    json!({"mcpServers":{"mergeyard":{
        "type":"http",
        "url":format!("{}/computers/tools", reach.server),
        "headers":{"Authorization":format!("Bearer {token}"),"Origin":reach.server},
    }}})
}

pub async fn serve(headers: HeaderMap, Json(message): Json<Value>) -> Response {
    let token = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok()?.strip_prefix("Bearer "))
        .unwrap_or_default();
    let (list, calls) = match OPEN.lock().unwrap().get(token) {
        Some(open) => (open.list.clone(), open.calls.clone()),
        None => return StatusCode::UNAUTHORIZED.into_response(),
    };
    let Some(id) = message.get("id").cloned() else {
        return StatusCode::ACCEPTED.into_response();
    };
    let params = &message["params"];
    let result = match message["method"].as_str().unwrap_or_default() {
        "initialize" => json!({
            "protocolVersion": params["protocolVersion"],
            "capabilities": {"tools":{}},
            "serverInfo": {"name":"mergeyard","version":env!("CARGO_PKG_VERSION")},
        }),
        "ping" => json!({}),
        "tools/list" => json!({"tools":list}),
        "tools/call" => {
            let (answer, result) = oneshot::channel();
            let request = Request {
                name: params["name"].as_str().unwrap_or_default().to_owned(),
                input: params["arguments"].clone(),
                answer,
            };
            let _ = calls.send(request);
            let (text, failed) = match result.await {
                Ok(Ok(text)) => (text, false),
                Ok(Err(text)) => (text, true),
                Err(_) => ("The conversation ended.".into(), true),
            };
            json!({"content":[{"type":"text","text":text}],"isError":failed})
        }
        _ => {
            let error = json!({"code":-32601,"message":"Method not found"});
            return Json(json!({"jsonrpc":"2.0","id":id,"error":error})).into_response();
        }
    };
    Json(json!({"jsonrpc":"2.0","id":id,"result":result})).into_response()
}
