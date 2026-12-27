//! `mergeyard connect`: runs on a person's computer and works for one server.
use super::{Event, Op, Order, folder};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env, fs,
    io::{self, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::PathBuf,
    time::Duration,
};
use tokio::{sync::mpsc, task::AbortHandle};
use tokio_tungstenite::tungstenite::{
    self, Message, client::IntoClientRequest, http::HeaderValue, protocol::WebSocketConfig,
};

#[derive(Deserialize, Serialize)]
struct Connection {
    server: String,
    token: String,
    /// The owner of this computer decides which projects may use it.
    projects: Vec<String>,
}
fn file() -> PathBuf {
    env::var_os("MERGEYARD_CONNECTION")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env::var_os("HOME").unwrap_or_default())
                .join(".mergeyard/connection.json")
        })
}
fn save(connection: &Connection) -> io::Result<()> {
    let path = file();
    if let Some(parent) = path.parent() {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)?;
    }
    let temporary = path.with_extension("tmp");
    let _ = fs::remove_file(&temporary);
    let mut out = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&temporary)?;
    out.write_all(&serde_json::to_vec(connection)?)?;
    fs::rename(temporary, path)
}

fn saved() -> io::Result<Connection> {
    let data = fs::read(file()).map_err(|_| {
        io::Error::other("This computer is not connected yet. Copy the command from Computers.")
    })?;
    Ok(serde_json::from_slice(&data)?)
}
/// Lets the server run more projects here.
pub fn allow(projects: &[String]) -> io::Result<()> {
    if projects.is_empty() || !projects.iter().all(|p| crate::projects::valid_repo(p)) {
        return Err(io::Error::other("Usage: mergeyard allow OWNER/REPO..."));
    }
    let mut connection = saved()?;
    for project in projects {
        if !connection
            .projects
            .iter()
            .any(|p| p.eq_ignore_ascii_case(project))
        {
            connection.projects.push(project.clone());
        }
    }
    save(&connection)?;
    println!("Connected projects: {}", connection.projects.join(", "));
    Ok(())
}
/// `connect SERVER CODE OWNER/REPO...` pairs once. `connect` alone continues.
pub async fn connect(args: &[String]) -> io::Result<()> {
    let connection = match args {
        [] => saved()?,
        [server, code, projects @ ..]
            if !projects.is_empty() && projects.iter().all(|p| crate::projects::valid_repo(p)) =>
        {
            let connection = pair(server, code, projects).await?;
            save(&connection)?;
            connection
        }
        _ => {
            return Err(io::Error::other(
                "Usage: mergeyard connect SERVER CODE OWNER/REPO...",
            ));
        }
    };
    let file = file();
    let lock = fs::File::create(file.with_extension("lock"))?;
    lock.try_lock()
        .map_err(|_| io::Error::other("This computer is already connected in another window."))?;
    folder::prepare(&file)?;
    let server = connection.server.clone();
    let _ = super::REACH.set(super::Reach { server });
    println!(
        "Connected projects: {}\nJobs run with your user account. They can read your files and use your network.\nPress Ctrl-C to disconnect.",
        connection.projects.join(", ")
    );
    let mut wait = 1;
    loop {
        match session(&connection).await {
            Ok(()) => wait = 1,
            Err(Stop::Rejected) => {
                return Err(io::Error::other(
                    "The server no longer accepts this computer. Connect it again in Computers.",
                ));
            }
            Err(Stop::Lost) => wait = (wait * 2).min(30),
        }
        eprintln!("Disconnected. Trying again in {wait} s.");
        tokio::time::sleep(Duration::from_secs(wait)).await;
    }
}
fn name() -> String {
    std::process::Command::new("hostname")
        .output()
        .ok()
        .and_then(|out| String::from_utf8(out.stdout).ok())
        .map(|name| name.trim().trim_end_matches(".local").to_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "Computer".into())
}
async fn pair(server: &str, code: &str, projects: &[String]) -> io::Result<Connection> {
    let server = server.trim_end_matches('/');
    // The code and the later token must not cross a network in the clear.
    if !server.starts_with("https://") && !server.starts_with("http://127.0.0.1:") {
        return Err(io::Error::other("Expected the HTTPS address of the server"));
    }
    let reply = reqwest::Client::new()
        .post(format!("{server}/computers/pair"))
        .header("origin", server)
        .timeout(Duration::from_secs(20))
        .json(&json!({"code":code,"name":name()}))
        .send()
        .await
        .map_err(|_| io::Error::other("Cannot reach the server"))?;
    if !reply.status().is_success() {
        return Err(io::Error::other(
            "The code is not valid any more. Create a new one in Computers.",
        ));
    }
    let data: Value = reply.json().await.map_err(io::Error::other)?;
    Ok(Connection {
        server: server.into(),
        token: data["token"].as_str().unwrap_or_default().into(),
        projects: projects.to_vec(),
    })
}

enum Stop {
    Rejected,
    Lost,
}
async fn session(connection: &Connection) -> Result<(), Stop> {
    let address = format!("ws{}/computers/link", &connection.server[4..]);
    let mut request = address.into_client_request().map_err(|_| Stop::Rejected)?;
    let bearer = format!("Bearer {}", connection.token);
    request.headers_mut().insert(
        "authorization",
        HeaderValue::from_str(&bearer).map_err(|_| Stop::Rejected)?,
    );
    let limits = WebSocketConfig::default()
        .max_message_size(Some(super::server::MAX_MESSAGE))
        .max_frame_size(Some(super::server::MAX_MESSAGE));
    let (socket, _) =
        match tokio_tungstenite::connect_async_with_config(request, Some(limits), true).await {
            Ok(done) => done,
            Err(tungstenite::Error::Http(reply)) if reply.status() == 401 => {
                return Err(Stop::Rejected);
            }
            Err(_) => return Err(Stop::Lost),
        };
    println!("Ready for work.");
    let (mut out, mut inbox) = socket.split();
    let (events, mut queue) = mpsc::unbounded_channel::<Event>();
    // Dropping the set ends every job when the connection is gone.
    let mut jobs = tokio::task::JoinSet::new();
    let mut calls = HashMap::<u64, AbortHandle>::new();
    let mut waiting = None;
    loop {
        tokio::select! {
            message = tokio::time::timeout(Duration::from_secs(75), inbox.next()) => {
                // The server sends a ping twice a minute.
                let Ok(Some(Ok(message))) = message else { return Ok(()) };
                match message {
                    Message::Text(text) => match serde_json::from_str(&text) {
                        Ok(Order::Start { call, op, body: true }) => waiting = Some((call, op)),
                        Ok(Order::Start { call, op, body: false }) => {
                            let task = work(call, op, Vec::new(), events.clone());
                            calls.insert(call, jobs.spawn(task));
                        }
                        Ok(Order::Stop { call }) => {
                            if let Some(task) = calls.remove(&call) {
                                task.abort();
                            }
                        }
                        // A newer server. This program needs an update.
                        Err(_) => return Err(Stop::Lost),
                    },
                    Message::Binary(body) => if let Some((call, op)) = waiting.take() {
                        let task = work(call, op, body.into(), events.clone());
                        calls.insert(call, jobs.spawn(task));
                    },
                    Message::Close(_) => return Ok(()),
                    _ => {}
                }
            }
            Some(event) = queue.recv() => {
                if let Event::Done { call, .. } | Event::Failed { call, .. } = &event {
                    calls.remove(call);
                }
                let text = serde_json::to_string(&event).map_err(|_| Stop::Lost)?;
                if out.send(Message::text(text)).await.is_err() {
                    return Ok(());
                }
            }
            Some(_) = jobs.join_next(), if !jobs.is_empty() => {}
        }
    }
}
async fn work(call: u64, op: Op, body: Vec<u8>, events: mpsc::UnboundedSender<Event>) {
    // Every job starts with its source, so this one place covers all of them.
    if let Op::Open { repo, .. } = &op {
        // Read again for each job, so a project can be added at any time.
        let allowed =
            saved().is_ok_and(|c| c.projects.iter().any(|p| p.eq_ignore_ascii_case(repo)));
        if !repo.is_empty() && !allowed {
            let reason = format!(
                "The owner of this computer did not allow {repo}. Run “mergeyard allow {repo}” there."
            );
            let _ = events.send(Event::Failed { call, reason });
            return;
        }
        if repo.is_empty() {
            println!("Answering a question");
        } else {
            println!("Working on {repo}");
        }
    }
    let mut line = |text: &str| {
        events
            .send(Event::Line {
                call,
                text: text.into(),
            })
            .map_err(|_| "Disconnected".to_owned())
    };
    let event = match folder::run(op, body, &mut line).await {
        Ok(reply) => Event::Done { call, reply },
        Err(reason) => Event::Failed { call, reason },
    };
    let _ = events.send(event);
}
