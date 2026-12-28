//! The server's side of a connected computer: pairing, its connection and the
//! choice of a computer for a project.
use super::{Event, LOCAL, NEXT, Op, Order, PEERS, Peer, REPORTS, Reply, Report};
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
use tokio::{
    sync::mpsc,
    time::{Instant, timeout, timeout_at},
};

/// One line of output, with every character escaped.
pub(super) const MAX_MESSAGE: usize = 64 * 1024 * 1024;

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
    drop(db);
    super::ways::moved(&app.db, &input.repo)?;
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
fn seen(db: &Store, id: &str) {
    let db = db.0.lock().unwrap();
    let _ = db.execute("UPDATE computers SET seen=unixepoch() WHERE id=?", [id]);
    let _ = db.execute("INSERT INTO events(run) VALUES(NULL)", []);
}
/// What an earlier connection said about its jobs may not be true any more.
pub(super) fn unknown(db: &rusqlite::Connection, id: &str) -> rusqlite::Result<usize> {
    db.execute(
        "UPDATE computers SET way=NULL,folder=NULL,agents=NULL,ways=NULL WHERE id=?",
        [id],
    )
}
/// Asks the computer about its programs, and how and where it runs jobs. While
/// something is missing it asks again, as long as the connection lasts.
pub(super) fn check(db: Store, id: String, connection: u64) {
    // Tests do not wait for a minute.
    let pause = if crate::review::endpoint("").is_empty() {
        60
    } else {
        1
    };
    tokio::spawn(async move {
        while super::connection(&id) == Some(connection) {
            // What is asked for from now on needs another look.
            super::LOOK.lock().unwrap().remove(&id);
            if let Ok(reply) = super::call(&id, connection, Op::Check, &mut |_| Ok(())).await {
                let passed = reply.code == 0;
                // A sign-in that is missing should show up soon.
                let signed_out = reply.agents.iter().flatten().any(|a| a.signed_out);
                let rounds = if signed_out { 2 } else { 5 };
                record(&db, &id, connection, reply);
                if passed {
                    // It asks again when work needs an agent that was missing,
                    // and now and then for what someone installed or removed.
                    for round in 1.. {
                        tokio::time::sleep(Duration::from_secs(pause)).await;
                        if super::connection(&id) != Some(connection) {
                            return;
                        }
                        if round >= rounds || super::LOOK.lock().unwrap().contains(&id) {
                            break;
                        }
                    }
                    continue;
                }
            }
            tokio::time::sleep(Duration::from_secs(pause)).await;
        }
    });
}
/// Asks again at once.
pub(super) async fn look(db: &Store, id: &str, connection: u64) {
    if let Ok(reply) = super::call(id, connection, Op::Check, &mut |_| Ok(())).await {
        record(db, id, connection, reply);
    }
}
/// Keeps the answer of a check, unless the computer has connected again.
fn record(db: &Store, id: &str, connection: u64, reply: Reply) {
    let (way, folder) = reply.place.map(|p| (p.way, p.folder)).unzip();
    // A new connection forgets the old answer under the same lock.
    let db = db.0.lock().unwrap();
    if super::connection(id) != Some(connection) {
        return;
    }
    let (agents, ways) = (reply.agents, reply.ways);
    let listed = agents.as_ref().map(|all| json!(all).to_string());
    let offered = ways.as_ref().map(|all| json!(all).to_string());
    let report = Report {
        connection,
        agents,
        ways,
    };
    REPORTS.lock().unwrap().insert(id.into(), report);
    let changed = db.execute(
        "UPDATE computers SET info=?1,way=?2,folder=?3,agents=?5,ways=?6 WHERE id=?4 AND (info,way,folder,agents,ways) IS NOT (?1,?2,?3,?5,?6)",
        params![reply.out, way, folder, id, listed, offered],
    );
    if changed == Ok(1) {
        if let Err(e) = crate::agents::settle(&db) {
            eprintln!("Cannot save the models of the agents: {e}");
        }
        let _ = db.execute("INSERT INTO events(run) VALUES(NULL)", []);
    }
}
fn sent<T, E, L>(done: std::result::Result<std::result::Result<T, E>, L>) -> bool {
    matches!(done, Ok(Ok(_)))
}
async fn serve(db: Store, id: String, socket: WebSocket) {
    let connection = NEXT.fetch_add(1, Ordering::Relaxed);
    let (orders, mut queue) = mpsc::unbounded_channel::<Order>();
    // A new connection replaces an old one. Dropping it ends its calls.
    PEERS.lock().unwrap().insert(
        id.clone(),
        Peer {
            connection,
            orders,
            calls: HashMap::new(),
        },
    );
    let _ = unknown(&db.0.lock().unwrap(), &id);
    seen(&db, &id);
    check(db.clone(), id.clone(), connection);
    let (mut out, mut inbox) = socket.split();
    let silence = super::silence();
    let mut pause = tokio::time::interval(silence * 2 / 5);
    let mut heard = Instant::now();
    loop {
        tokio::select! {
            order = queue.recv() => {
                // The peer was replaced or removed.
                let Some(order) = order else { break };
                let Ok(text) = serde_json::to_string(&order) else { break };
                if !sent(timeout(silence, out.send(Message::text(text))).await) {
                    break;
                }
            }
            message = timeout_at(heard + silence, inbox.next()) => {
                let Ok(Some(Ok(message))) = message else { break };
                heard = Instant::now();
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
            _ = pause.tick() => {
                let ping = out.send(Message::Ping(Default::default()));
                if !sent(timeout(silence, ping).await) {
                    break;
                }
            }
        }
    }
    {
        let mut peers = PEERS.lock().unwrap();
        if peers.get(&id).is_some_and(|p| p.connection == connection) {
            peers.remove(&id);
        }
    }
    seen(&db, &id);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::computers::Place;

    #[test]
    fn only_the_current_connection_says_where_jobs_run() {
        let store = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        store
            .0
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO computers(id,name,digest,pending,expires) VALUES('late','Late',x'00',0,0)",
                [],
            )
            .unwrap();
        let connect = |connection| {
            let (orders, _) = mpsc::unbounded_channel();
            let peer = Peer {
                connection,
                orders,
                calls: HashMap::new(),
            };
            PEERS.lock().unwrap().insert("late".into(), peer);
            unknown(&store.0.lock().unwrap(), "late").unwrap();
        };
        let answer = |connection, folder: &str| {
            let place = Some(Place {
                way: "Way".into(),
                folder: folder.into(),
            });
            let reply = Reply {
                place,
                ..Reply::default()
            };
            record(&store, "late", connection, reply);
        };
        let folder = || -> Option<String> {
            let db = store.0.lock().unwrap();
            db.query_row("SELECT folder FROM computers WHERE id='late'", [], |r| {
                r.get(0)
            })
            .unwrap()
        };
        connect(1);
        answer(1, "/one");
        assert_eq!(folder().as_deref(), Some("/one"));
        connect(2);
        assert_eq!(folder(), None);
        answer(1, "/one");
        assert_eq!(folder(), None);
        answer(2, "/two");
        assert_eq!(folder().as_deref(), Some("/two"));
        PEERS.lock().unwrap().remove("late");
        answer(2, "/three");
        assert_eq!(folder().as_deref(), Some("/two"));
    }
}
