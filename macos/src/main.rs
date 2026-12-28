use std::{
    env,
    io::{self, Read},
    os::unix::net::UnixStream,
    path::PathBuf,
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicI64, Ordering},
    },
    time::Duration,
};
use tauri::{Url, UserAttentionType, WebviewUrl, WebviewWindowBuilder};

fn data_home() -> io::Result<PathBuf> {
    Ok(env::var_os("MERGEYARD_HOME").map(PathBuf::from).unwrap_or(
        PathBuf::from(env::var_os("HOME").ok_or(io::ErrorKind::NotFound)?)
            .join("Library/Application Support/MergeYard"),
    ))
}
fn connect() -> io::Result<(Url, String, String)> {
    let home = PathBuf::from(env::var_os("HOME").ok_or(io::ErrorKind::NotFound)?);
    let data = data_home()?;
    let path = data.join("control.sock");
    let bundled = env::current_exe()?
        .parent()
        .and_then(|p| p.parent())
        .is_some_and(|p| p.file_name().is_some_and(|n| n == "Contents"));
    if bundled
        || UnixStream::connect(&path).is_err()
        || ["switching", "started", "returning"]
            .iter()
            .any(|state| data.join("update").join(state).exists())
    {
        let exe = env::current_exe()?;
        if exe
            .components()
            .any(|c| c.as_os_str() == "AppTranslocation")
            || exe.starts_with("/Volumes/MergeYard")
        {
            return Err(io::Error::other(
                "Move MergeYard to Applications before opening it.",
            ));
        }
        // Keep this build's signed engine available if the app bundle is replaced.
        let contents = exe
            .parent()
            .and_then(|p| p.parent())
            .ok_or(io::ErrorKind::InvalidData)?;
        let runtime = data.join("runtime");
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .mode(0o700)
            .recursive(true)
            .create(&runtime)?;
        let build = option_env!("MERGEYARD_BUILD").unwrap_or(env!("CARGO_PKG_VERSION"));
        let dest = runtime.join(build);
        if !dest.exists() {
            let tmp = runtime.join(format!(".{}-{}", build, std::process::id()));
            std::fs::create_dir(&tmp)?;
            // The engine finds the other one beside it. That runs in containers,
            // and a build for development can be without it.
            let engine = contents.join("MacOS/mergeyard-engine");
            let linux = contents.join("Resources/mergeyard-linux-aarch64");
            for file in [Some(engine), Some(linux).filter(|file| file.exists())]
                .into_iter()
                .flatten()
            {
                let inside = file.strip_prefix(contents).map_err(io::Error::other)?;
                if !Command::new("/usr/bin/ditto")
                    .arg(&file)
                    .arg(tmp.join(inside))
                    .status()?
                    .success()
                {
                    return Err(io::Error::other("Cannot prepare runtime"));
                }
            }
            std::fs::rename(tmp, &dest)?;
        }
        let service = dest.join("MacOS/mergeyard-engine");
        let bundle = contents.parent().ok_or(io::ErrorKind::InvalidData)?;
        let registered = Command::new(&service)
            .arg("mac-register")
            .arg(bundle)
            .status();
        if !registered.is_ok_and(|status| status.success()) {
            eprintln!(
                "Cannot register the Mac app for automatic updates. Continuing to start the engine."
            );
        }
        let keeper = runtime.join("keeper");
        let start = Command::new(if keeper.is_file() { keeper } else { service })
            .arg("mac-start")
            .current_dir(&home)
            .status()?;
        if !start.success() {
            return Err(io::Error::other(
                "Cannot start MergeYard; inspect its update record",
            ));
        }
    }
    ticket()
}
/// Reloading an existing window only reads a ticket. In particular it never
/// inspects the window executable, whose bundle may have just been exchanged.
fn ticket() -> io::Result<(Url, String, String)> {
    ticket_from(&data_home()?.join("control.sock"))
}
fn ticket_from(path: &std::path::Path) -> io::Result<(Url, String, String)> {
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while std::time::Instant::now() < deadline {
        let read = || -> io::Result<(Url, String, String)> {
            let native = path.with_file_name("desktop.sock");
            let stream = UnixStream::connect(if native.try_exists()? {
                native.as_path()
            } else {
                path
            })?;
            stream.set_read_timeout(Some(Duration::from_secs(1)))?;
            let mut line = String::new();
            stream.take(512).read_to_string(&mut line)?;
            let (origin, code) = line.split_once(' ').ok_or(io::ErrorKind::InvalidData)?;
            let (code, build) = code.split_once(' ').ok_or(io::ErrorKind::InvalidData)?;
            let url = Url::parse(origin).map_err(|_| io::ErrorKind::InvalidData)?;
            if url.scheme() != "http"
                || url.host_str() != Some("127.0.0.1")
                || code.len() != 32
                || !code.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err(io::ErrorKind::InvalidData.into());
            }
            Ok((url, code.to_owned(), build.trim().to_owned()))
        };
        if let Ok(ticket) = read() {
            return Ok(ticket);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err(io::ErrorKind::TimedOut.into())
}
fn engine_older(engine: &str, window: &str) -> bool {
    let time = |build: &str| {
        build
            .rsplit('-')
            .next()
            .filter(|part| part.len() == 14)
            .and_then(|part| part.parse::<u64>().ok())
    };
    matches!((time(engine), time(window)), (Some(engine), Some(window)) if engine < window)
}
const PENDING: &str =
    " — An earlier version is still running. Stop the server in Health, then reopen the app.";
fn window_title(title: &str, pending: bool) -> String {
    format!(
        "{}{}",
        title.trim_end_matches(PENDING),
        if pending { PENDING } else { "" }
    )
}
/// The page counts what waits for a person in its title, as in "(3) MergeYard".
fn waiting(title: &str) -> i64 {
    title
        .strip_prefix('(')
        .and_then(|rest| rest.split_once(')'))
        .and_then(|(count, _)| count.parse().ok())
        .unwrap_or(0)
}
fn main() {
    if env::args().nth(1).as_deref() == Some("--build") {
        println!(
            "{}",
            option_env!("MERGEYARD_BUILD").unwrap_or(env!("CARGO_PKG_VERSION"))
        );
        return;
    }
    tauri::Builder::default().setup(|app| {
        let (url,_,engine) = match connect(){
           Ok(result)=>result,
           Err(e)=>{
              let mut window=WebviewWindowBuilder::new(app,"error",WebviewUrl::App("index.html".into()));
              window=window.title(format!("MergeYard — {e}"));
              window.build()?;
              return Ok(())
           }
        };
        use tauri::menu::{CheckMenuItem, Menu};
        let automatic = data_home()?.join("update/automatic");
        let eligible = !cfg!(debug_assertions) || env::var("MERGEYARD_TEST_UPDATE").as_deref() == Ok("1");
        let enabled = eligible && std::fs::read_to_string(&automatic).map_or(true, |v| v == "1");
        let item = CheckMenuItem::with_id(app, "automatic", "Automatically Install Updates", eligible, enabled, None::<&str>)?;
        let menu = Menu::default(app.handle())?;
        if let Some(submenu) = menu.items()?.first().and_then(|item| item.as_submenu()) {
            submenu.insert(&item, 1)?;
        }
        app.set_menu(menu)?;
        app.on_menu_event(move |_, event| {
            if event.id().as_ref() == "automatic" {
                let result = (|| -> io::Result<()> {
                    std::fs::create_dir_all(automatic.parent().unwrap())?;
                    let stage = automatic.with_extension(format!("{}.tmp", std::process::id()));
                    std::fs::write(&stage, if item.is_checked().unwrap_or(false) { "1" } else { "0" })?;
                    std::fs::rename(stage, &automatic)
                })();
                if let Err(e) = result { eprintln!("Cannot save the automatic update setting: {e}"); let _ = item.set_checked(!item.is_checked().unwrap_or(false)); }
            }
        });
        let origin = url.origin();
        let allowed = origin.clone();
        let last = AtomicI64::new(0);
        let build = option_env!("MERGEYARD_BUILD").unwrap_or(env!("CARGO_PKG_VERSION"));
        let pending = Arc::new(AtomicBool::new(engine_older(&engine, build)));
        let title_pending = pending.clone();
        let waiting_engine = pending.clone();
        let watched_origin = origin.clone();
        let window = WebviewWindowBuilder::new(app,"main",WebviewUrl::External(url));
        // Fixture windows must keep receiving events even when another test
        // window is in front. Release apps retain WebKit's normal policy.
        let window = if cfg!(debug_assertions) && env::var("MERGEYARD_TEST_UPDATE").as_deref()==Ok("1") {
            window.background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
        } else { window };
        let window = window.title(window_title("MergeYard", pending.load(Ordering::Relaxed))).inner_size(1600.,1000.).min_inner_size(720.,500.).prevent_overflow().center()
          .on_navigation(move |next|{
             // The app pages of Slack and GitHub open in the browser, never in
             // this window. The page that sends a new app to GitHub does, too.
             let inside=next.origin()==allowed;
             if next.scheme()=="https" && matches!(next.host_str(),Some("api.slack.com"|"github.com"))
               || inside && next.path()=="/github-app/new" {
               let _=Command::new("/usr/bin/open").arg(next.as_str()).spawn();
               return false
             }
             inside
          })
          .on_document_title_changed(move |view,title|{
             let _=view.set_title(&window_title(&title,title_pending.load(Ordering::Relaxed)));
             let count=waiting(&title);
             let _=view.set_badge_count((count>0).then_some(count));
             // Something new bounces the icon once while the window is not in front.
             if count>last.swap(count,Ordering::Relaxed) && !view.is_focused().unwrap_or(true) {
               let _=view.request_user_attention(Some(UserAttentionType::Informational));
             }
          })
          .initialization_script("window.mergeyardReady = new Promise(resolve => window.finishPair = resolve)")
          .on_page_load(move |view,payload|{
             if payload.url().origin()!=origin || !matches!(payload.event(),tauri::webview::PageLoadEvent::Finished){return}
             let view = view.clone();
             let origin = origin.clone();
             let pending = pending.clone();
             std::thread::spawn(move || {
                 let pair = match ticket() {
                     Ok((address, code, engine)) if address.origin()==origin => {
                         let older = engine_older(&engine, build);
                         pending.store(older, Ordering::Relaxed);
                         if let Ok(title) = view.title() { let _ = view.set_title(&window_title(&title, older)); }
                         format!(r#"fetch('/api/v1/pair', {{method:'POST',headers:{{'Content-Type':'application/json'}},body:JSON.stringify({{code:'{}'}})}}).finally(window.finishPair)"#,code)
                     },
                     _ => {
                         eprintln!("Could not renew the native page's ticket. Trying its existing session.");
                         "window.finishPair()".into()
                     }
                 };
                 let _=view.eval(format!("if(location.origin === '{}' && window === window.top){{{pair}}}",origin.ascii_serialization()));
             });
          }).build()?;
        // A draft can keep the page from reloading after an engine update.
        // Retire its pending title independently, without disturbing that page.
        if waiting_engine.load(Ordering::Relaxed) {
            std::thread::spawn(move || {
                while waiting_engine.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_secs(5));
                    if window.title().is_err() { break }
                    if let Ok((address, _, engine)) = ticket()
                        && address.origin() == watched_origin
                        && !engine_older(&engine, build) {
                        waiting_engine.store(false, Ordering::Relaxed);
                        if let Ok(title) = window.title() { let _ = window.set_title(&window_title(&title, false)); }
                    }
                }
            });
        }
        Ok(())
    }).run(tauri::generate_context!()).expect("MergeYard");
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_reloaded_page_retries_an_interrupted_ticket() {
        use std::{io::Write, os::unix::net::UnixListener};
        let root = std::env::temp_dir().join(format!("mergeyard-ticket-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let path = root.join("control.sock");
        let listener = UnixListener::bind(&path).unwrap();
        let server = std::thread::spawn(move || {
            let (mut first, _) = listener.accept().unwrap();
            first.write_all(b"interrupted").unwrap();
            drop(first);
            let (mut second, _) = listener.accept().unwrap();
            second
                .write_all(b"http://127.0.0.1:1234 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa next")
                .unwrap();
        });
        let (origin, code, build) = super::ticket_from(&path).unwrap();
        assert_eq!(origin.as_str(), "http://127.0.0.1:1234/");
        assert_eq!(code, "a".repeat(32));
        assert_eq!(build, "next");
        server.join().unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn only_an_older_engine_marks_the_window_pending() {
        let old = "0.1.0-old-20261228000000";
        let new = "0.1.0-new-20261228000100";
        assert!(super::engine_older(old, new));
        assert!(!super::engine_older(new, old));
        assert!(!super::engine_older(new, new));
        assert!(!super::engine_older("0.1.0", new));
        let pending = super::window_title("(3) MergeYard", true);
        assert!(pending.contains("earlier version is still running"));
        assert_eq!(super::window_title(&pending, false), "(3) MergeYard");
    }
    #[test]
    fn the_icon_counts_what_the_title_counts() {
        assert_eq!(super::waiting("(3) MergeYard"), 3);
        assert_eq!(super::waiting("MergeYard"), 0);
        assert_eq!(super::waiting("(x) MergeYard"), 0);
    }
}
