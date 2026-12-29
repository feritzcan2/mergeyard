//! `mergeyard connect`: runs on a person's computer and works for one server.
use super::system;
use super::{
    Event, Op, Order,
    place::{self, Limits},
};
use crate::service;
use futures_util::{FutureExt, SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env, fs,
    io::{self, IsTerminal, Write},
    panic::AssertUnwindSafe,
    path::PathBuf,
    time::Duration,
};
use tokio::{
    sync::mpsc,
    task::AbortHandle,
    time::{Instant, timeout, timeout_at},
};
use tokio_tungstenite::tungstenite::{
    self, Message, client::IntoClientRequest, http::HeaderValue, protocol::WebSocketConfig,
};

#[derive(Deserialize, Serialize)]
struct Connection {
    server: String,
    token: String,
    /// The owner of this computer decides which projects may use it.
    projects: Vec<String>,
    /// So is this the owner's decision.
    #[serde(default)]
    limits: Limits,
}
fn file() -> PathBuf {
    env::var_os("MERGEYARD_CONNECTION")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env::var_os(system::HOME).unwrap_or_default())
                .join(".mergeyard/connection.json")
        })
}
/// Held before anything else. A second program must not replace the connection
/// that the first one works with.
fn lock() -> io::Result<fs::File> {
    let path = file();
    if let Some(parent) = path.parent() {
        system::private(parent)?;
    }
    let lock = fs::File::create(path.with_extension("lock"))?;
    lock.try_lock().map_err(|_| {
        if service::installed(service::COMPUTER) {
            return io::Error::other(if cfg!(windows) {
                concat!(
                    "This computer is already connected. To connect it to another server, ",
                    "first turn off “Keep this computer connected to its server” in the MergeYard menu in the notification area."
                )
            } else {
                concat!(
                    "This computer is already connected. To connect it to another server, ",
                    "first run “systemctl --user stop mergeyard-connect”."
                )
            });
        }
        io::Error::other("This computer is already connected in another window.")
    })?;
    Ok(lock)
}
fn save(connection: &Connection) -> io::Result<()> {
    let path = file();
    let temporary = path.with_extension("tmp");
    let _ = fs::remove_file(&temporary);
    let mut out = system::secret(&temporary)?;
    out.write_all(&serde_json::to_vec(connection)?)?;
    drop(out);
    fs::rename(temporary, path)
}

/// Trying again cannot help, so a service must not restart after it.
fn give_up(reason: &str) -> ! {
    eprintln!("Error: {reason}");
    std::process::exit(78)
}
fn saved() -> io::Result<Connection> {
    let data = fs::read(file()).map_err(|_| {
        io::Error::other("This computer is not connected yet. Copy the command from Computers.")
    })?;
    Ok(serde_json::from_slice(&data)?)
}
/// A repository on GitHub by its name, or any other one by its address.
fn project(text: &str) -> Option<String> {
    if crate::computers::valid_repo(text) {
        return Some(text.into());
    }
    let source = super::source::Source::parse(text).ok()?;
    source.login.is_none().then_some(source.url)
}
/// GitHub does not tell upper case from lower case. Other servers can.
fn same(a: &str, b: &str) -> bool {
    a == b || crate::computers::valid_repo(a) && a.eq_ignore_ascii_case(b)
}
/// Lets the server run more projects here.
pub fn allow(projects: &[String]) -> io::Result<()> {
    let projects: Option<Vec<_>> = projects.iter().map(|p| project(p)).collect();
    let Some(projects) = projects.filter(|all| !all.is_empty()) else {
        return Err(io::Error::other(
            "Usage: mergeyard allow OWNER/REPO... or the address of a repository without a password",
        ));
    };
    let mut connection = saved()?;
    for project in projects {
        if !connection.projects.iter().any(|p| same(p, &project)) {
            connection.projects.push(project);
        }
    }
    save(&connection)?;
    println!("Connected projects: {}", connection.projects.join(", "));
    Ok(())
}
/// `connect SERVER CODE OWNER/REPO...` pairs once. `connect` alone continues.
pub async fn connect(args: &[String]) -> io::Result<()> {
    let _lock = lock()?;
    let options = args.iter().take_while(|arg| arg.starts_with("--")).count();
    let (options, args) = args.split_at(options);
    let has = |name: &str| options.iter().any(|option| option == name);
    let limits = Limits {
        only_containers: has("--only-containers"),
        docker: has("--allow-docker"),
        folders: has("--show-folders"),
    };
    // Before pairing, which uses up the code.
    let known = ["--only-containers", "--allow-docker", "--show-folders"];
    let usable = options.iter().all(|o| known.contains(&o.as_str()))
        && (options.is_empty() || !args.is_empty())
        && (!limits.docker || limits.only_containers)
        && !(limits.folders && limits.only_containers);
    let connection = match args {
        [] => match saved() {
            Ok(connection) => connection,
            Err(e) => give_up(&e.to_string()),
        },
        [server, code, projects @ ..]
            if usable && !projects.is_empty() && projects.iter().all(|p| project(p).is_some()) =>
        {
            let projects: Vec<_> = projects.iter().filter_map(|p| project(p)).collect();
            let connection = pair(server, code, &projects, limits).await?;
            save(&connection)?;
            connection
        }
        _ => {
            return Err(io::Error::other(
                "Usage: mergeyard connect [--show-folders | --only-containers [--allow-docker]] SERVER CODE OWNER/REPO...",
            ));
        }
    };
    println!(
        "Connected projects: {}\n{}",
        connection.projects.join(", "),
        if connection.limits.only_containers {
            "Each job runs in a container of its own. It does not see your files and can use your network."
        } else {
            "Jobs run with your user account. They can read your files and use your network."
        }
    );
    // The service knows only the usual place of the connection.
    let usual = env::var_os("MERGEYARD_CONNECTION").is_none();
    if !args.is_empty() && usual && service::installed(service::COMPUTER) {
        drop(_lock);
        if service::enable(service::COMPUTER) {
            println!(
                "{}",
                if cfg!(windows) {
                    "MergeYard now works in the background, also after a restart.\nDisconnect: turn off “Keep this computer connected to its server” in the MergeYard menu in the notification area."
                } else {
                    "MergeYard now works in the background, also after a restart.\nStatus: systemctl --user status mergeyard-connect\nDisconnect: systemctl --user disable --now mergeyard-connect"
                }
            );
            return Ok(());
        }
        return Err(io::Error::other(
            "The connection is saved, but the service did not start. Run “mergeyard connect” to work in this window.",
        ));
    }
    place::prepare(&file(), &connection.server, connection.limits)?;
    if io::stdout().is_terminal() {
        println!("Press Ctrl-C to disconnect.");
    }
    let mut wait = 1;
    loop {
        let mut jobs = tokio::task::JoinSet::new();
        let end = session(&connection, &mut jobs).await;
        // Every job ends with its connection, and the server cannot remove
        // what is left of it any more.
        jobs.shutdown().await;
        let cleanup = place::clear().await;
        match end {
            Ok(()) => wait = 1,
            Err(Stop::Rejected) => {
                if let Some(cleanup) = cleanup {
                    let _ = timeout(Duration::from_secs(60), cleanup).await;
                }
                give_up(
                    "The server no longer accepts this computer. Connect it again in Computers.",
                )
            }
            Err(Stop::Newer) => {
                eprintln!(
                    "The server has another version of MergeYard. Install the same one on this computer."
                );
                wait = 30;
            }
            Err(Stop::Lost) => wait = (wait * 2).min(30),
        }
        if replaced() {
            std::process::exit(RESTART);
        }
        eprintln!("Disconnected. Trying again in {wait} s.");
        tokio::time::sleep(Duration::from_secs(wait)).await;
    }
}
/// Reaches the server also where it has a certificate of the company's own
/// authority, which only this computer's system knows.
pub fn http() -> reqwest::Client {
    trusting().build().unwrap_or_default()
}
pub(crate) fn trusting() -> reqwest::ClientBuilder {
    rustls_native_certs::load_native_certs()
        .certs
        .iter()
        .filter_map(|der| reqwest::Certificate::from_der(der).ok())
        .fold(reqwest::Client::builder(), |client, authority| {
            client.add_root_certificate(authority)
        })
}
/// The innermost error names the cause, for example an unknown certificate.
pub(super) fn reason(mut error: &dyn std::error::Error) -> String {
    while let Some(source) = error.source() {
        error = source;
    }
    error.to_string()
}
async fn pair(
    server: &str,
    code: &str,
    projects: &[String],
    limits: Limits,
) -> io::Result<Connection> {
    let server = server.trim_end_matches('/');
    // The code and the later token must not cross a network in the clear.
    if !server.starts_with("https://") && !server.starts_with("http://127.0.0.1:") {
        return Err(io::Error::other("Expected the HTTPS address of the server"));
    }
    let reply = http()
        .post(format!("{server}/computers/pair"))
        .header("origin", server)
        .timeout(Duration::from_secs(20))
        .json(&json!({"code":code,"name":system::name()}))
        .send()
        .await
        .map_err(|e| io::Error::other(format!("Cannot reach the server: {}", reason(&e))))?;
    match reply.status().as_u16() {
        200 => {}
        401 => {
            return Err(io::Error::other(
                "The code is not valid any more. Create a new one in Computers.",
            ));
        }
        other => {
            return Err(io::Error::other(format!(
                "The server answered {other}. Check its address, and the settings of the proxy in front of it."
            )));
        }
    }
    let data: Value = reply.json().await.map_err(io::Error::other)?;
    Ok(Connection {
        server: server.into(),
        token: data["token"].as_str().unwrap_or_default().into(),
        projects: projects.to_vec(),
        limits,
    })
}

/// An order whose operation this program does not know.
#[derive(Deserialize)]
struct Unread {
    start: UnreadCall,
}
#[derive(Deserialize)]
struct UnreadCall {
    call: u64,
}
enum Stop {
    Rejected,
    /// The server says something that this program does not know.
    Newer,
    Lost,
}
async fn session(connection: &Connection, jobs: &mut tokio::task::JoinSet<()>) -> Result<(), Stop> {
    let address = format!("ws{}/computers/link", &connection.server[4..]);
    let mut request = address.into_client_request().map_err(|_| Stop::Rejected)?;
    let bearer = format!("Bearer {}", connection.token);
    request.headers_mut().insert(
        "authorization",
        HeaderValue::from_str(&bearer).map_err(|_| Stop::Rejected)?,
    );
    let limits = WebSocketConfig::default()
        .max_message_size(Some(super::MAX_MESSAGE))
        .max_frame_size(Some(super::MAX_MESSAGE));
    let silence = super::silence();
    let link = tokio_tungstenite::connect_async_with_config(request, Some(limits), true);
    let (socket, _) = match timeout(silence, link).await {
        Ok(Ok(done)) => done,
        Ok(Err(tungstenite::Error::Http(reply))) if reply.status() == 401 => {
            return Err(Stop::Rejected);
        }
        _ => return Err(Stop::Lost),
    };
    println!("Ready for work.");
    let (mut out, mut inbox) = socket.split();
    let (events, mut queue) = mpsc::unbounded_channel::<Event>();
    let mut calls = HashMap::<u64, AbortHandle>::new();
    let mut heard = Instant::now();
    let mut look = tokio::time::interval(Duration::from_secs(10));
    loop {
        tokio::select! {
            _ = look.tick() => {
                if calls.is_empty() && place::idle() && replaced() {
                    println!("A new version of MergeYard is installed. Starting it.");
                    std::process::exit(RESTART);
                }
            }
            message = timeout_at(heard + silence, inbox.next()) => {
                let Ok(Some(Ok(message))) = message else { return Ok(()) };
                heard = Instant::now();
                match message {
                    Message::Text(text) => match serde_json::from_str(&text) {
                        Ok(Order::Start { call, op }) => {
                            let failed = events.clone();
                            let work = AssertUnwindSafe(work(call, *op, events.clone()));
                            let task = async move {
                                if work.catch_unwind().await.is_err() {
                                    let reason = "The work stopped unexpectedly on this computer.".into();
                                    let _ = failed.send(Event::Failed { call, reason });
                                }
                            };
                            calls.insert(call, jobs.spawn(task));
                        }
                        Ok(Order::Stop { call }) => {
                            if let Some(task) = calls.remove(&call) {
                                task.abort();
                            }
                        }
                        // A newer server. Only this one call is lost.
                        Err(_) => match serde_json::from_str::<Unread>(&text) {
                            Ok(Unread { start }) => {
                                let reason = "MergeYard on this computer is too old for this work. Update it there.".into();
                                let _ = events.send(Event::Failed { call: start.call, reason });
                            }
                            Err(_) => return Err(Stop::Newer),
                        },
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
                if !matches!(timeout(silence, out.send(Message::text(text))).await, Ok(Ok(()))) {
                    return Ok(());
                }
            }
            Some(_) = jobs.join_next(), if !jobs.is_empty() => {}
        }
    }
}
/// Tells the app that started this program to start the new one.
const RESTART: i32 = 75;
/// Whether the app has installed another program in place of this one. It
/// names the file that says which program it starts.
fn replaced() -> bool {
    let Some(link) = env::var_os("MERGEYARD_RESTART_WHEN") else {
        return false;
    };
    #[cfg(unix)]
    let named = fs::read_link(link);
    #[cfg(windows)]
    let named = fs::read_to_string(link).map(PathBuf::from);
    let named = named.and_then(fs::canonicalize);
    let current = env::current_exe().and_then(fs::canonicalize);
    matches!((named, current), (Ok(named), Ok(current)) if named != current)
}
async fn work(call: u64, op: Op, events: mpsc::UnboundedSender<Event>) {
    // Every job starts with its source, so this one place covers all of them.
    if matches!(op, Op::Folder { .. }) && !saved().is_ok_and(|c| c.limits.folders) {
        let reason = "The owner of this computer does not show its folders. Enter the address of the repository instead, or connect the computer again with “--show-folders”.".into();
        let _ = events.send(Event::Failed { call, reason });
        return;
    }
    let wanted = match &op {
        Op::Open {
            source: Some(source),
            ..
        }
        | Op::Refs { source } => Some(&source.url),
        Op::Try {
            address: Some(address),
            ..
        } => Some(address),
        Op::Open { repo, .. } | Op::Try { repo, .. } => Some(repo),
        _ => None,
    };
    if let Some(repo) = wanted {
        // Read again for each job, so a project can be added at any time.
        let allowed = saved().is_ok_and(|c| c.projects.iter().any(|p| same(p, repo)));
        if !repo.is_empty() && !allowed {
            let reason = format!(
                "The owner of this computer did not allow {repo}. Run “mergeyard allow {repo}” there."
            );
            let _ = events.send(Event::Failed { call, reason });
            return;
        }
        match &op {
            Op::Try { .. } => println!("Testing how {repo} runs"),
            Op::Refs { .. } => {}
            _ if repo.is_empty() => println!("Answering a question"),
            _ => println!("Working on {repo}"),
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
    let event = match place::run(op, &mut line).await {
        Ok(reply) => Event::Done { call, reply },
        Err(reason) => Event::Failed { call, reason },
    };
    let _ = events.send(event);
}
