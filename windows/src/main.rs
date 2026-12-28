//! The MergeYard app for Windows. It lives in the notification area, keeps the
//! server of this computer running, keeps this computer connected to a server
//! when that is wanted, and shows the page in a window of its own.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod common;
use common::*;
use std::{
    env, fs, io,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    ptr::null_mut,
    sync::{
        Mutex,
        atomic::{AtomicBool, AtomicI64, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::{
    AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE},
    Storage::FileSystem::ReadFile,
    System::{
        Pipes::{ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe},
        Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
            PROCESS_SYNCHRONIZE, PROCESS_TERMINATE, TerminateProcess, WaitForSingleObject,
        },
    },
};

/// The app ends, and nothing starts again.
static QUITTING: AtomicBool = AtomicBool::new(false);
/// It also ends the server and the connection.
static STOPPING: AtomicBool = AtomicBool::new(false);
static CONNECTOR: Mutex<Option<Child>> = Mutex::new(None);
static STARTING: Mutex<()> = Mutex::new(());
/// A newer app stops an earlier server only once.
static RETIRED: AtomicBool = AtomicBool::new(false);
const UPDATE_STATES: [&str; 3] = ["switching", "started", "returning"];

fn own_folder() -> io::Result<PathBuf> {
    env::current_exe()?
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| io::ErrorKind::NotFound.into())
}
/// The engine that runs now, as the update journal points to it, otherwise the
/// one beside the app.
fn engine() -> io::Result<PathBuf> {
    let current = data_home().join(r"runtime\current");
    if let Ok(text) = fs::read_to_string(current) {
        let program = PathBuf::from(text.trim());
        if program.is_file() {
            return Ok(program);
        }
    }
    let own = own_folder()?.join(ENGINE);
    if own.is_file() {
        Ok(own)
    } else {
        Err(io::Error::other(
            "The engine is missing next to the app. Install MergeYard again.",
        ))
    }
}
fn quiet(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut command = Command::new(program);
    command.creation_flags(NO_WINDOW).stdin(Stdio::null());
    command
}
fn pending() -> bool {
    let update = data_home().join("update");
    UPDATE_STATES
        .iter()
        .any(|state| update.join(state).exists())
}
fn server_runs() -> bool {
    pipe_exists(&engine_pipe("desktop.sock")) || pipe_exists(&engine_pipe("control.sock"))
}
fn log_file(name: &str) -> io::Result<fs::File> {
    let path = data_home().join(name);
    if fs::metadata(&path).is_ok_and(|m| m.len() > 10 << 20) {
        let _ = fs::rename(&path, path.with_extension("log.1"));
    }
    fs::OpenOptions::new().create(true).append(true).open(path)
}

/// Copies the engine of this build into the data folder, records where the app
/// is, and starts the server. The keeper of the engine decides which build runs.
fn start_server() -> io::Result<()> {
    let folder = own_folder()?;
    let installed = folder.join(ENGINE);
    if !installed.is_file() {
        return Err(io::Error::other(
            "The engine is missing next to the app. Install MergeYard again.",
        ));
    }
    // This also makes the data folder, so that only this user can open it.
    let registered = quiet(&installed)
        .arg("windows-register")
        .arg(&folder)
        .status();
    if !registered.is_ok_and(|s| s.success()) {
        eprintln!("Cannot register the app for automatic updates. Starting the server anyway.");
    }
    let home = data_home();
    if !home.is_dir() {
        return Err(io::Error::other(format!(
            "Cannot create the data folder {}.",
            home.display()
        )));
    }
    let runtime = home.join("runtime");
    fs::create_dir_all(&runtime)?;
    let own = runtime.join(BUILD);
    if !own.join(ENGINE).is_file() {
        // The installed files can be replaced while this engine runs.
        let stage = runtime.join(format!(".{BUILD}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&stage);
        fs::create_dir(&stage)?;
        for name in [ENGINE, LINUX] {
            if folder.join(name).is_file() {
                fs::copy(folder.join(name), stage.join(name))?;
            }
        }
        if fs::rename(&stage, &own).is_err() {
            let _ = fs::remove_dir_all(&stage);
            if !own.join(ENGINE).is_file() {
                return Err(io::Error::other(
                    "Cannot copy the engine into the data folder.",
                ));
            }
        }
    }
    let keeper = fs::read_to_string(runtime.join("keeper"))
        .ok()
        .map(|text| PathBuf::from(text.trim()))
        .filter(|program| program.is_file())
        .unwrap_or_else(|| own.join(ENGINE));
    let started = quiet(keeper)
        .arg("windows-start")
        .current_dir(&runtime)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()?;
    if !started.success() {
        return Err(io::Error::other(format!(
            "The server did not start. Its log is {}.",
            home.join("server.log").display()
        )));
    }
    Ok(())
}
fn ensure_server() -> io::Result<()> {
    let _one = STARTING.lock().unwrap_or_else(|e| e.into_inner());
    if server_runs() && !pending() {
        return Ok(());
    }
    start_server()?;
    let deadline = Instant::now() + Duration::from_secs(30);
    while !server_runs() {
        if Instant::now() >= deadline {
            return Err(io::Error::other(format!(
                "The server does not answer. Its log is {}.",
                data_home().join("server.log").display()
            )));
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    Ok(())
}

/// The address of the server, a code for the window and the server's build.
fn ticket() -> io::Result<(Url, String, String)> {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let out = quiet(engine()?)
            .arg("windows-code")
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output();
        if let Ok(out) = out
            && out.status.success()
            && let Some(ticket) = parse_ticket(&String::from_utf8_lossy(&out.stdout))
        {
            return Ok(ticket);
        }
        if Instant::now() >= deadline {
            return Err(io::ErrorKind::TimedOut.into());
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}
fn parse_ticket(line: &str) -> Option<(Url, String, String)> {
    let (origin, rest) = line.trim().split_once(' ')?;
    let (code, build) = rest.split_once(' ')?;
    let url = Url::parse(origin).ok()?;
    (url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && code.len() == 32
        && code.bytes().all(|b| b.is_ascii_hexdigit()))
    .then(|| (url, code.to_owned(), build.trim().to_owned()))
}
fn time(build: &str) -> Option<u64> {
    build
        .rsplit('-')
        .next()
        .filter(|part| part.len() == 14)
        .and_then(|part| part.parse().ok())
}
fn older(build: &str, than: &str) -> bool {
    matches!((time(build), time(than)), (Some(a), Some(b)) if a < b)
}
/// The page counts what waits for a person in its title, as in "(3) MergeYard".
fn waiting(title: &str) -> i64 {
    title
        .strip_prefix('(')
        .and_then(|rest| rest.split_once(')'))
        .and_then(|(count, _)| count.parse().ok())
        .unwrap_or(0)
}
fn browse(url: &str) {
    let _ = quiet("rundll32.exe")
        .args(["url.dll,FileProtocolHandler", url])
        .spawn();
}
fn status(app: &AppHandle, text: &str) {
    if let Some(tray) = app.tray_by_id("tray") {
        let _ = tray.set_tooltip(Some(text));
    }
}

/// A server of an earlier version keeps running when a newer app was
/// installed by hand. It ends after its jobs, and the newer one starts.
fn retire_older_server(app: &AppHandle, engine_build: &str) {
    if older(engine_build, BUILD) && !pending() && !RETIRED.swap(true, Ordering::Relaxed) {
        if let Ok(engine) = engine() {
            let _ = quiet(engine).arg("stop").status();
        }
        status(app, "MergeYard — updating after the running jobs");
    }
}

fn open_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let ticket = ensure_server().and_then(|()| ticket());
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Err(e) = build_window(&handle, ticket) {
                eprintln!("Cannot open the window: {e}");
            }
        });
    });
}
fn build_window(app: &AppHandle, found: io::Result<(Url, String, String)>) -> tauri::Result<()> {
    let (url, _, engine_build) = match found {
        Ok(ticket) => ticket,
        Err(e) => {
            if app.get_webview_window("error").is_none() {
                WebviewWindowBuilder::new(app, "error", WebviewUrl::App("index.html".into()))
                    .title(format!("MergeYard — {e}"))
                    .inner_size(720., 300.)
                    .build()?;
            }
            return Ok(());
        }
    };
    retire_older_server(app, &engine_build);
    let origin = url.origin();
    let allowed = origin.clone();
    let tray = app.clone();
    let last = AtomicI64::new(0);
    WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
        .title("MergeYard")
        .inner_size(1600., 1000.)
        .min_inner_size(720., 500.)
        .prevent_overflow()
        .center()
        .on_navigation(move |next| {
            // The app pages of Slack and GitHub open in the browser, never in
            // this window. The page that sends a new app to GitHub does, too.
            let inside = next.origin() == allowed;
            if next.scheme() == "https"
                && matches!(next.host_str(), Some("api.slack.com" | "github.com"))
                || inside && next.path() == "/github-app/new"
            {
                browse(next.as_str());
                return false;
            }
            inside
        })
        .on_document_title_changed(move |view, title| {
            let _ = view.set_title(&title);
            let count = waiting(&title);
            let text = match count {
                0 => "MergeYard".to_owned(),
                n => format!("MergeYard — {n} waiting"),
            };
            status(&tray, &text);
            // Something new flashes the window once while it is not in front.
            if count > last.swap(count, Ordering::Relaxed) && !view.is_focused().unwrap_or(true) {
                let _ = view.request_user_attention(Some(tauri::UserAttentionType::Informational));
            }
        })
        .initialization_script(
            "window.mergeyardReady = new Promise(resolve => window.finishPair = resolve)",
        )
        .on_page_load(move |view, payload| {
            if payload.url().origin() != origin
                || !matches!(payload.event(), tauri::webview::PageLoadEvent::Finished)
            {
                return;
            }
            let (view, origin) = (view.clone(), origin.clone());
            std::thread::spawn(move || {
                let pair = match ticket() {
                    Ok((address, code, _)) if address.origin() == origin => format!(
                        "fetch('/api/v1/pair', {{method:'POST',headers:{{'Content-Type':'application/json'}},body:JSON.stringify({{code:'{code}'}})}}).finally(window.finishPair)"
                    ),
                    _ => {
                        eprintln!("Could not renew the window's ticket. Trying its existing session.");
                        "window.finishPair()".into()
                    }
                };
                let _ = view.eval(format!(
                    "if(location.origin === '{}' && window === window.top){{{pair}}}",
                    origin.ascii_serialization()
                ));
            });
        })
        .build()?;
    Ok(())
}

fn alive(pid: u32) -> bool {
    // SAFETY: the handle is closed, and the exit code is a live u32.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return false;
        }
        let mut code = 0;
        let done = GetExitCodeProcess(process, &mut code);
        CloseHandle(process);
        done != 0 && code == 259
    }
}
fn kill(pid: u32) {
    // SAFETY: the handle is closed after use.
    unsafe {
        let process = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if !process.is_null() {
            TerminateProcess(process, 1);
            CloseHandle(process);
        }
    }
}
fn wait_for(pid: u32, time: Duration) {
    // SAFETY: the handle is closed after use.
    unsafe {
        let process = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if !process.is_null() {
            WaitForSingleObject(process, time.as_millis() as u32);
            CloseHandle(process);
        }
    }
}

/// The connection of this computer to a server, which `mergeyard connect`
/// made. The file `connect` in the data folder says that it is wanted.
fn connector_wanted() -> bool {
    data_home().join("connect").exists()
}
/// A connector that an earlier app started. It finishes its jobs first.
fn earlier_connector() -> Option<u32> {
    let pid = fs::read_to_string(data_home().join("connector.pid")).ok()?;
    let pid = pid.trim().parse().ok()?;
    let ours = CONNECTOR
        .lock()
        .ok()
        .and_then(|c| c.as_ref().map(Child::id))
        == Some(pid);
    (!ours && alive(pid)).then_some(pid)
}
fn stop_connector() {
    if let Some(mut child) = CONNECTOR.lock().unwrap_or_else(|e| e.into_inner()).take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    if let Some(pid) = earlier_connector() {
        kill(pid);
    }
    let _ = fs::remove_file(data_home().join("connector.pid"));
}
fn supervise_connector(app: AppHandle, item: CheckMenuItem<tauri::Wry>) {
    let mut retry_at = Instant::now();
    let mut delay = 2;
    let mut started = Instant::now();
    loop {
        std::thread::sleep(Duration::from_secs(1));
        if QUITTING.load(Ordering::Relaxed) {
            return;
        }
        let wanted = connector_wanted();
        let _ = item.set_checked(wanted);
        let mut slot = CONNECTOR.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(child) = slot.as_mut() {
            if !wanted {
                drop(slot);
                stop_connector();
                continue;
            }
            let Ok(Some(done)) = child.try_wait() else {
                continue;
            };
            *slot = None;
            let _ = fs::remove_file(data_home().join("connector.pid"));
            if started.elapsed() > Duration::from_secs(60) {
                delay = 2;
            }
            match done.code() {
                // A newer engine takes over.
                Some(75) => retry_at = Instant::now(),
                // The server refused this computer, or it was never connected.
                Some(78) => {
                    let _ = fs::remove_file(data_home().join("connect"));
                    status(
                        &app,
                        "MergeYard — this computer is not connected. See connector.log.",
                    );
                }
                _ => {
                    retry_at = Instant::now() + Duration::from_secs(delay);
                    delay = (delay * 2).min(60);
                }
            }
            continue;
        }
        if !wanted || Instant::now() < retry_at || earlier_connector().is_some() {
            continue;
        }
        let spawned = (|| {
            let (out, err) = (log_file("connector.log")?, log_file("connector.log")?);
            quiet(engine()?)
                .arg("connect")
                .env(
                    "MERGEYARD_RESTART_WHEN",
                    data_home().join(r"runtime\current"),
                )
                .stdout(out)
                .stderr(err)
                .spawn()
        })();
        match spawned {
            Ok(child) => {
                let _ = fs::write(data_home().join("connector.pid"), child.id().to_string());
                *slot = Some(child);
                started = Instant::now();
            }
            Err(e) => {
                status(
                    &app,
                    &format!("MergeYard — cannot connect this computer: {e}"),
                );
                retry_at = Instant::now() + Duration::from_secs(30);
            }
        }
    }
}

/// Starts the app that an update has put in place, and ends this one. The
/// server and the connection keep running.
fn relaunch(app: &AppHandle, folder: &Path) {
    let program = folder.join(APP);
    if !program.is_file() {
        return;
    }
    let mut command = Command::new(program);
    command.arg("--after").arg(std::process::id().to_string());
    if app.get_webview_window("main").is_none() {
        command.arg("--background");
    }
    if command.spawn().is_ok() {
        QUITTING.store(true, Ordering::Relaxed);
        app.exit(0);
    }
}
/// The engine replaces the installed app after an update and records it.
fn replaced(app: &AppHandle) {
    let Ok(text) = fs::read(data_home().join(r"update\desktop")) else {
        return;
    };
    let Ok(desktop) = serde_json::from_slice::<serde_json::Value>(&text) else {
        return;
    };
    let (Some(build), Some(path)) = (desktop["build"].as_str(), desktop["path"].as_str()) else {
        return;
    };
    let same = |a: &Path, b: &Path| matches!((a.canonicalize(), b.canonicalize()), (Ok(a), Ok(b)) if a == b);
    if older(BUILD, build) && own_folder().is_ok_and(|own| same(&own, Path::new(path))) {
        relaunch(app, Path::new(path));
    }
}
fn watch(app: AppHandle) {
    loop {
        std::thread::sleep(Duration::from_secs(10));
        if QUITTING.load(Ordering::Relaxed) {
            return;
        }
        if !server_runs() && !pending() {
            match ensure_server() {
                Ok(()) => status(&app, "MergeYard"),
                Err(e) => status(&app, &format!("MergeYard — {e}")),
            }
        }
        replaced(&app);
    }
}

fn quit(app: &AppHandle) {
    QUITTING.store(true, Ordering::Relaxed);
    STOPPING.store(true, Ordering::Relaxed);
    stop_connector();
    // The server ends after the work that runs now.
    if let Ok(engine) = engine() {
        let _ = quiet(engine).arg("stop").status();
    }
    app.exit(0);
}
fn save_automatic(on: bool) -> io::Result<()> {
    let file = data_home().join(r"update\automatic");
    fs::create_dir_all(file.parent().unwrap())?;
    let stage = file.with_extension(format!("{}.tmp", std::process::id()));
    fs::write(&stage, if on { "1" } else { "0" })?;
    fs::rename(stage, file)
}

/// The one running app takes words from others on its pipe.
fn claim() -> Option<HANDLE> {
    let name = wide(app_pipe().as_ref());
    // Inbound, first instance only, bytes, no remote clients, one instance.
    // SAFETY: the name is terminated.
    let pipe = unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            0x1 | 0x0008_0000,
            0x8,
            1,
            0,
            256,
            0,
            null_mut(),
        )
    };
    (pipe != INVALID_HANDLE_VALUE).then_some(pipe)
}
fn listen(pipe: HANDLE, app: AppHandle) {
    let pipe = pipe as usize;
    std::thread::spawn(move || {
        let pipe = pipe as HANDLE;
        loop {
            // SAFETY: the pipe handle lives as long as the app, and the buffer
            // has the size given.
            let word = unsafe {
                ConnectNamedPipe(pipe, null_mut());
                let mut buffer = [0u8; 64];
                let mut read = 0;
                ReadFile(pipe, buffer.as_mut_ptr(), 64, &mut read, null_mut());
                DisconnectNamedPipe(pipe);
                String::from_utf8_lossy(&buffer[..read as usize])
                    .trim()
                    .to_owned()
            };
            match word.as_str() {
                "open" => open_window(&app),
                "quit" => quit(&app),
                "replace" => relaunch(&app, &install_dir()),
                _ => {}
            }
        }
    });
}

fn uninstall(quietly: bool) {
    let home = data_home();
    if !quietly
        && !confirm(&format!(
            "Remove MergeYard from this computer? Jobs that run now end. Your data stays in {}.",
            home.display()
        ))
    {
        return;
    }
    if tell_app("quit") {
        let deadline = Instant::now() + Duration::from_secs(30);
        while pipe_exists(&app_pipe()) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(200));
        }
    }
    if let Ok(engine) = engine() {
        let _ = quiet(engine).arg("stop").status();
    }
    stop_connector();
    let _ = fs::remove_file(home.join("connect"));
    let _ = fs::remove_file(home.join("app"));
    let _ = fs::remove_file(home.join(r"update\desktop"));
    delete_value(RUN, "MergeYard");
    delete_key(UNINSTALL);
    let _ = fs::remove_file(shortcut());
    if let Ok(folder) = own_folder() {
        let _ = user_path(&folder, false);
        // Only a folder that holds MergeYard and nothing else of note.
        if folder.join(ENGINE).is_file() && folder.ends_with(r"Programs\MergeYard") {
            let mut command = quiet("cmd.exe");
            command.raw_arg(format!(
                "/d /c \"ping -n 4 127.0.0.1 >nul & rmdir /s /q \"{}\"\"",
                folder.display()
            ));
            let _ = command.spawn();
        }
    }
    if !quietly {
        message(
            &format!(
                "MergeYard is removed. Your data stays in {}.",
                home.display()
            ),
            false,
        );
    }
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let has = |flag: &str| args.iter().any(|a| a == flag);
    if has("--build") {
        println!("{BUILD}");
        return;
    }
    if has("--uninstall") {
        uninstall(has("--quiet"));
        return;
    }
    let background = has("--background");
    if let Some(pid) = args
        .iter()
        .position(|a| a == "--after")
        .and_then(|i| args.get(i + 1))
        .and_then(|pid| pid.parse().ok())
    {
        wait_for(pid, Duration::from_secs(30));
    }
    let mut pipe = claim();
    if pipe.is_none() && tell_app(if background { "background" } else { "open" }) {
        return;
    }
    // An app that is just ending can still hold the pipe.
    for _ in 0..50 {
        if pipe.is_some() {
            break;
        }
        std::thread::sleep(Duration::from_millis(200));
        pipe = claim();
    }
    let Some(pipe) = pipe else {
        message(
            "MergeYard is already running. Find it in the notification area.",
            true,
        );
        return;
    };
    // A handle is a number that the setup can take along to another thread.
    let pipe = pipe as usize;
    if let Ok(folder) = own_folder() {
        remove_old(&folder);
    }
    let app = tauri::Builder::default()
        .setup(move |app| {
            let handle = app.handle().clone();
            let installed = own_folder()
                .ok()
                .and_then(|f| f.join(APP).canonicalize().ok())
                .zip(install_dir().join(APP).canonicalize().ok())
                .is_some_and(|(a, b)| a == b);
            let eligible =
                !cfg!(debug_assertions) || env::var("MERGEYARD_TEST_UPDATE").as_deref() == Ok("1");
            let automatic = eligible
                && fs::read_to_string(data_home().join(r"update\automatic"))
                    .map_or(true, |v| v.trim() == "1");
            let open = MenuItem::with_id(app, "open", "Open MergeYard", true, None::<&str>)?;
            let connect = CheckMenuItem::with_id(
                app,
                "connect",
                "Keep this computer connected to its server",
                true,
                connector_wanted(),
                None::<&str>,
            )?;
            let login = CheckMenuItem::with_id(
                app,
                "login",
                "Start at sign-in",
                installed,
                starts_at_sign_in(),
                None::<&str>,
            )?;
            let updates = CheckMenuItem::with_id(
                app,
                "automatic",
                "Install updates automatically",
                eligible,
                automatic,
                None::<&str>,
            )?;
            let logs = MenuItem::with_id(app, "logs", "Show logs", true, None::<&str>)?;
            let exit = MenuItem::with_id(app, "quit", "Quit MergeYard", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &open,
                    &PredefinedMenuItem::separator(app)?,
                    &connect,
                    &login,
                    &updates,
                    &PredefinedMenuItem::separator(app)?,
                    &logs,
                    &exit,
                ],
            )?;
            let (connect_item, login_item, updates_item) =
                (connect.clone(), login.clone(), updates.clone());
            // Without a notification area, such as on a server, the app still
            // keeps MergeYard running.
            let tray = TrayIconBuilder::with_id("tray")
                .icon(app.default_window_icon().cloned().ok_or("No icon")?)
                .tooltip("MergeYard")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, event| match event.id().as_ref() {
                    "open" => open_window(app),
                    "connect" => {
                        let on = connect_item.is_checked().unwrap_or(false);
                        let file = data_home().join("connect");
                        let _ = if on {
                            fs::write(file, "1")
                        } else {
                            fs::remove_file(file)
                        };
                    }
                    "login" => {
                        let on = login_item.is_checked().unwrap_or(false);
                        if let Ok(exe) = env::current_exe()
                            && start_at_sign_in(&exe, on).is_err()
                        {
                            let _ = login_item.set_checked(!on);
                        }
                    }
                    "automatic" => {
                        let on = updates_item.is_checked().unwrap_or(false);
                        if let Err(e) = save_automatic(on) {
                            eprintln!("Cannot save the automatic update setting: {e}");
                            let _ = updates_item.set_checked(!on);
                        }
                    }
                    "logs" => {
                        let _ = Command::new("explorer.exe").arg(data_home()).spawn();
                    }
                    "quit" => quit(app),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        open_window(tray.app_handle());
                    }
                })
                .build(app);
            if let Err(e) = tray {
                eprintln!("Cannot show MergeYard in the notification area: {e}");
            }
            listen(pipe as HANDLE, handle.clone());
            let start = handle.clone();
            std::thread::spawn(move || {
                match ensure_server() {
                    Ok(()) => {
                        if background && let Ok((_, _, build)) = ticket() {
                            retire_older_server(&start, &build);
                        }
                    }
                    Err(e) => status(&start, &format!("MergeYard — {e}")),
                }
                if !background {
                    open_window(&start);
                }
                watch(start);
            });
            let supervised = handle.clone();
            std::thread::spawn(move || supervise_connector(supervised, connect));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("MergeYard");
    app.run(|_, event| {
        // Closing the window leaves the app in the notification area.
        if let RunEvent::ExitRequested {
            code: None, api, ..
        } = event
        {
            api.prevent_exit();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tickets_are_checked() {
        let (url, code, build) =
            parse_ticket("http://127.0.0.1:1234 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa next\n").unwrap();
        assert_eq!(url.as_str(), "http://127.0.0.1:1234/");
        assert_eq!(code, "a".repeat(32));
        assert_eq!(build, "next");
        assert!(parse_ticket("http://example.com aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa x").is_none());
        assert!(parse_ticket("http://127.0.0.1:1 short x").is_none());
        assert!(parse_ticket("interrupted").is_none());
    }
    #[test]
    fn builds_are_ordered_by_their_time() {
        assert!(older("0.1.0-a-20261228000000", "0.1.0-b-20261228000100"));
        assert!(!older("0.1.0-b-20261228000100", "0.1.0-a-20261228000000"));
        assert!(!older("0.1.0", "0.1.0-b-20261228000100"));
    }
    #[test]
    fn the_tooltip_counts_what_the_title_counts() {
        assert_eq!(waiting("(3) MergeYard"), 3);
        assert_eq!(waiting("MergeYard"), 0);
    }
    #[test]
    fn replacing_keeps_all_or_nothing() {
        let root = env::temp_dir().join(format!("mergeyard-app-{}", std::process::id()));
        let (folder, next) = (root.join("a"), root.join("b"));
        fs::create_dir_all(&folder).unwrap();
        fs::create_dir_all(&next).unwrap();
        fs::write(folder.join("x"), "old").unwrap();
        fs::write(next.join("x"), "new").unwrap();
        assert!(replace(&folder, &next, &["x", "missing"]).is_err());
        assert_eq!(fs::read(folder.join("x")).unwrap(), b"old");
        replace(&folder, &next, &["x"]).unwrap();
        assert_eq!(fs::read(folder.join("x")).unwrap(), b"new");
        remove_old(&folder);
        assert!(!folder.join("x.old").exists());
        fs::remove_dir_all(root).unwrap();
    }
}
