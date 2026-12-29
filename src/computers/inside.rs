//! `mergeyard job`: this program inside the container of one job. It runs the
//! job in the usual local way. Orders come from the program that started the
//! container, over stdin, and what happens goes back over stdout. When stdin
//! ends, so does everything here.
use super::{Event, Order, group, local, place};
use axum::{
    Router,
    body::{Body, to_bytes},
    extract::{Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use futures_util::FutureExt;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    io,
    panic::AssertUnwindSafe,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    sync::{mpsc, oneshot},
    task::{AbortHandle, JoinSet},
};

/// Into the container, one in each line.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Down {
    Order(Order),
    Account {
        id: u64,
        account: Result<Option<super::agents::borrow::Account>, String>,
    },
    Answer {
        id: u64,
        status: u16,
        body: String,
    },
}
/// Out of the container.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Up {
    Ready,
    Account {
        id: u64,
        agent: String,
        expected: Option<String>,
        refresh: bool,
    },
    Event(Event),
    /// A request to the server. The server may not be reachable from here, and
    /// it only answers under its own name.
    Ask {
        id: u64,
        path: String,
        key: String,
        body: String,
    },
}
/// What a job asks the server for.
pub(super) const PATHS: [&str; 2] = ["/computers/credential", "/computers/tools"];

struct Relay {
    up: mpsc::UnboundedSender<Up>,
    next: AtomicU64,
    waiting: Mutex<HashMap<u64, oneshot::Sender<(u16, String)>>>,
}
async fn relay(State(relay): State<Arc<Relay>>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let path = parts.uri.path().to_owned();
    if parts.method != "POST" || !PATHS.contains(&path.as_str()) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let key = parts
        .headers
        .get("authorization")
        .and_then(|v| v.to_str().ok()?.strip_prefix("Bearer "));
    let Some(key) = key.map(str::to_owned) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let body = to_bytes(body, super::MAX_MESSAGE / 4).await;
    let Some(body) = body.ok().and_then(|b| String::from_utf8(b.into()).ok()) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let id = relay.next.fetch_add(1, Ordering::Relaxed);
    let (sender, answer) = oneshot::channel();
    relay.waiting.lock().unwrap().insert(id, sender);
    let ask = Up::Ask {
        id,
        path,
        key,
        body,
    };
    let _ = relay.up.send(ask);
    let Ok((status, body)) = answer.await else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    let json = [("content-type", "application/json")];
    (status, json, Body::from(body)).into_response()
}

pub async fn run() -> io::Result<()> {
    let (up, mut queue) = mpsc::unbounded_channel::<Up>();
    super::agents::borrow::connect(up.clone());
    let asks = Arc::new(Relay {
        up: up.clone(),
        next: AtomicU64::new(1),
        waiting: Mutex::default(),
    });
    let socket = TcpListener::bind("127.0.0.1:0").await?;
    let here = place::inside(&format!("http://{}", socket.local_addr()?))?;
    let router = Router::new().fallback(relay).with_state(asks.clone());
    tokio::spawn(async move { axum::serve(socket, router).await });
    #[cfg(debug_assertions)]
    fixture().await?;

    let writer = tokio::spawn(async move {
        let mut out = tokio::io::stdout();
        while let Some(message) = queue.recv().await {
            let mut line = serde_json::to_vec(&message)?;
            line.push(b'\n');
            out.write_all(&line).await?;
            out.flush().await?;
        }
        Ok::<_, io::Error>(())
    });
    let _ = up.send(Up::Ready);
    let mut orders = BufReader::new(tokio::io::stdin()).lines();
    let mut jobs = JoinSet::new();
    let mut calls = HashMap::<u64, AbortHandle>::new();
    while let Ok(Some(line)) = orders.next_line().await {
        while jobs.try_join_next().is_some() {}
        calls.retain(|_, call| !call.is_finished());
        match serde_json::from_str(&line)? {
            Down::Account { id, account } => super::agents::borrow::answer(id, account),
            Down::Answer { id, status, body } => {
                if let Some(waiting) = asks.waiting.lock().unwrap().remove(&id) {
                    let _ = waiting.send((status, body));
                }
            }
            Down::Order(Order::Stop { call }) => {
                if let Some(work) = calls.remove(&call) {
                    work.abort();
                }
            }
            Down::Order(Order::Start { call, op }) => {
                let up = up.clone();
                let work = async move {
                    let mut line = |text: &str| {
                        let text = text.to_owned();
                        up.send(Up::Event(Event::Line { call, text }))
                            .map_err(|_| super::LOST.to_owned())
                    };
                    let done = AssertUnwindSafe(local::run(here, *op, &mut line))
                        .catch_unwind()
                        .await
                        .unwrap_or_else(|_| {
                            Err("The work stopped unexpectedly in its container.".into())
                        });
                    let _ = up.send(Up::Event(match done {
                        Ok(reply) => Event::Done { call, reply },
                        Err(reason) => Event::Failed { call, reason },
                    }));
                };
                calls.insert(call, jobs.spawn(work));
            }
        }
    }
    // Usually the container is removed before this. Without the program that
    // started it, nobody else cleans up.
    writer.abort();
    jobs.shutdown().await;
    if let Some(cleanup) = place::clear().await {
        let _ = tokio::time::timeout(Duration::from_secs(60), cleanup).await;
    }
    group::stop();
    // Reading stdin holds a thread that would keep the program alive.
    std::process::exit(0)
}

/// Tests replace GitHub and the model with a server on the computer itself.
/// Its address has to work in the container as well.
#[cfg(debug_assertions)]
async fn fixture() -> io::Result<()> {
    let address = crate::computers::endpoint("");
    let Some(port) = address
        .rsplit(':')
        .next()
        .and_then(|port| port.parse::<u16>().ok())
    else {
        return Ok(());
    };
    let socket = TcpListener::bind(("127.0.0.1", port)).await?;
    tokio::spawn(async move {
        while let Ok((mut near, _)) = socket.accept().await {
            tokio::spawn(async move {
                let mut far =
                    tokio::net::TcpStream::connect(("host.docker.internal", port)).await?;
                tokio::io::copy_bidirectional(&mut near, &mut far).await
            });
        }
    });
    Ok(())
}
