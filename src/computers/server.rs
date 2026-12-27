//! The server's side of a connected computer: pairing, its connection and the
//! choice of a computer for a project.
use super::{Event, LOCAL, NEXT, Op, Outgoing, PEERS, Peer};
use crate::{
    App,
    access::digest,
    changes::{Problem, Result},
    store::Store,
};
use axum::{
    Json,
    extract::{
        State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::{SinkExt, StreamExt};
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::atomic::Ordering, time::Duration};
use tokio::sync::mpsc;

/// The changes of earlier steps, or the changes that a step made.
pub(super) const MAX_MESSAGE: usize = 128 * 1024 * 1024;

fn secret() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}
/// Creates a single-use code for a new computer.
pub async fn invite(State(app): State<App>) -> Result<Json<Value>> {
    let code = secret();
    let db = app.db.0.lock().unwrap();
    db.execute(
        "DELETE FROM computers WHERE pending=1 AND expires<unixepoch()",
        [],
    )?;
    db.execute(
        "INSERT INTO computers(id,name,digest,pending,expires) VALUES(?,'New computer',?,1,unixepoch()+900)",
        params![uuid::Uuid::new_v4().to_string(), digest(&code)],
    )?;
    Ok(Json(json!({"code":code})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Pair {
    code: String,
    name: String,
}
/// Called by the computer itself, which has no session. The code is its proof.
pub async fn pair(
    State(app): State<App>,
    Json(input): Json<Pair>,
) -> std::result::Result<Json<Value>, StatusCode> {
    let token = secret();
    let name = input
        .name
        .chars()
        .filter(|c| !c.is_control())
        .take(64)
        .collect::<String>();
    let db = app.db.0.lock().unwrap();
    let changed = db
        .execute(
            "UPDATE computers SET pending=0,name=?,digest=? WHERE pending=1 AND digest=? AND expires>unixepoch()",
            params![name, digest(&token), digest(&input.code)],
        )
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if changed == 0 {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let _ = db.execute("INSERT INTO events(run) VALUES(NULL)", []);
    Ok(Json(json!({"token":token})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Change {
    id: String,
    slots: Option<u32>,
    #[serde(default)]
    remove: bool,
}
pub async fn change(State(app): State<App>, Json(input): Json<Change>) -> Result<StatusCode> {
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    if input.remove {
        if input.id == LOCAL {
            return Err(Problem::invalid("This computer is always available."));
        }
        tx.execute(
            "UPDATE computers SET revoked=unixepoch() WHERE id=?",
            [&input.id],
        )?;
        tx.execute(
            "DELETE FROM project_computers WHERE computer=?",
            [&input.id],
        )?;
        // Its running jobs end with the connection.
        PEERS.lock().unwrap().remove(&input.id);
    } else if let Some(slots) = input.slots {
        if !(1..=16).contains(&slots) {
            return Err(Problem::invalid("Choose 1 to 16 jobs at the same time."));
        }
        tx.execute(
            "UPDATE computers SET slots=? WHERE id=? AND revoked IS NULL",
            params![slots, input.id],
        )?;
    }
    tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
    tx.commit()?;
    Ok(StatusCode::NO_CONTENT)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Assign {
    repo: String,
    computer: String,
}
pub async fn assign(State(app): State<App>, Json(input): Json<Assign>) -> Result<StatusCode> {
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    let known = tx.execute(
        "INSERT INTO project_computers SELECT ?1,id FROM computers WHERE id=?2 AND pending=0 AND revoked IS NULL
         ON CONFLICT(repo) DO UPDATE SET computer=excluded.computer",
        params![input.repo, input.computer],
    )?;
    if known == 0 {
        return Err(Problem::invalid("Choose a connected computer."));
    }
    tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
    tx.commit()?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn link(
    State(app): State<App>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    let token = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or_default();
    let found = app
        .db
        .0
        .lock()
        .unwrap()
        .query_row(
            "SELECT id FROM computers WHERE digest=? AND pending=0 AND revoked IS NULL",
            [digest(token)],
            |r| r.get::<_, String>(0),
        )
        .optional();
    match found {
        Ok(Some(id)) => upgrade
            .max_message_size(MAX_MESSAGE)
            .max_frame_size(MAX_MESSAGE)
            .on_upgrade(move |socket| serve(app.db, id, socket)),
        Ok(None) => StatusCode::UNAUTHORIZED.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}
fn seen(db: &Store, id: &str, info: Option<&str>) {
    let db = db.0.lock().unwrap();
    let _ = db.execute(
        "UPDATE computers SET seen=unixepoch(),info=coalesce(?,info) WHERE id=?",
        params![info, id],
    );
    let _ = db.execute("INSERT INTO events(run) VALUES(NULL)", []);
}
async fn serve(db: Store, id: String, socket: WebSocket) {
    let connection = NEXT.fetch_add(1, Ordering::Relaxed);
    let (orders, mut queue) = mpsc::unbounded_channel::<Outgoing>();
    // A new connection replaces an old one. Dropping it ends its calls.
    PEERS.lock().unwrap().insert(
        id.clone(),
        Peer {
            connection,
            orders,
            calls: HashMap::new(),
        },
    );
    seen(&db, &id, None);
    let (checked, computer) = (db.clone(), id.clone());
    tokio::spawn(async move {
        if let Ok(reply) = super::call(&computer, Op::Check, Vec::new(), &mut |_| Ok(())).await {
            seen(&checked, &computer, Some(&reply.out));
        }
    });
    let (mut out, mut inbox) = socket.split();
    let mut ping = tokio::time::interval(Duration::from_secs(30));
    loop {
        tokio::select! {
            order = queue.recv() => {
                // The peer was replaced or removed.
                let Some(Outgoing { order, body }) = order else { break };
                let Ok(text) = serde_json::to_string(&order) else { break };
                if out.send(Message::text(text)).await.is_err() {
                    break;
                }
                if !body.is_empty() && out.send(Message::binary(body)).await.is_err() {
                    break;
                }
            }
            message = tokio::time::timeout(Duration::from_secs(75), inbox.next()) => {
                let Ok(Some(Ok(message))) = message else { break };
                let Message::Text(text) = message else { continue };
                let Ok(event) = serde_json::from_str::<Event>(&text) else { break };
                let (Event::Line { call, .. } | Event::Done { call, .. } | Event::Failed { call, .. }) = &event;
                let peers = PEERS.lock().unwrap();
                if let Some(peer) = peers.get(&id).filter(|p| p.connection == connection)
                    && let Some(inbox) = peer.calls.get(call)
                {
                    let _ = inbox.send(event);
                }
            }
            _ = ping.tick() => if out.send(Message::Ping(Default::default())).await.is_err() {
                break;
            }
        }
    }
    {
        let mut peers = PEERS.lock().unwrap();
        if peers.get(&id).is_some_and(|p| p.connection == connection) {
            peers.remove(&id);
        }
    }
    seen(&db, &id, None);
}
