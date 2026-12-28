use std::{
    env,
    io::{self, Read},
    os::unix::net::UnixStream,
    path::PathBuf,
    process::Command,
    sync::atomic::{AtomicI64, Ordering},
    time::Duration,
};
use tauri::{Url, UserAttentionType, WebviewUrl, WebviewWindowBuilder};

fn connect() -> io::Result<(Url, String, bool)> {
    let home = PathBuf::from(env::var_os("HOME").ok_or(io::ErrorKind::NotFound)?);
    let path = home.join("Library/Application Support/MergeYard/control.sock");
    if !path.exists() || UnixStream::connect(&path).is_err() {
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
        let runtime = home.join("Library/Application Support/MergeYard/runtime");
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
        Command::new(service)
            .arg("serve")
            .current_dir(&home)
            .spawn()?;
    }
    for _ in 0..100 {
        // The separately scoped ticket keeps the native window's accounts
        // across launches. A previous engine only supports console pairing.
        let native = path.with_file_name("desktop.sock");
        if let Ok(stream) = UnixStream::connect(if native.try_exists()? { &native } else { &path })
        {
            stream.set_read_timeout(Some(Duration::from_secs(2)))?;
            let mut line = String::new();
            stream.take(512).read_to_string(&mut line)?;
            let (origin, code) = line.split_once(' ').ok_or(io::ErrorKind::InvalidData)?;
            let (code, version) = code.split_once(' ').ok_or(io::ErrorKind::InvalidData)?;
            let update =
                version != option_env!("MERGEYARD_BUILD").unwrap_or(env!("CARGO_PKG_VERSION"));
            let url = Url::parse(origin).map_err(|_| io::ErrorKind::InvalidData)?;
            if url.scheme() != "http"
                || url.host_str() != Some("127.0.0.1")
                || code.len() != 32
                || !code.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err(io::ErrorKind::InvalidData.into());
            }
            return Ok((url, code.to_owned(), update));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err(io::ErrorKind::TimedOut.into())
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
    tauri::Builder::default().setup(|app| {
        let (url,_,update) = match connect(){
           Ok(result)=>result,
           Err(e)=>{
              let mut window=WebviewWindowBuilder::new(app,"error",WebviewUrl::App("index.html".into()));
              window=window.title(format!("MergeYard — {e}"));
              window.build()?;
              return Ok(())
           }
        };
        let origin = url.origin();
        let allowed = origin.clone();
        let last = AtomicI64::new(0);
        WebviewWindowBuilder::new(app,"main",WebviewUrl::External(url))
          .title(if update {"MergeYard — Update pending. Stop the server in Health, then reopen the app."} else {"MergeYard"}).inner_size(1600.,1000.).min_inner_size(720.,500.).prevent_overflow().center()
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
             let Ok((address,code,_))=connect() else {let _=view.set_title("MergeYard — service unavailable. Restart the app.");return};
             if address.origin()!=origin {return}
             let script=format!(r#"if(location.origin === '{}' && window === window.top){{
               fetch('/api/v1/pair', {{method:'POST',headers:{{'Content-Type':'application/json'}},body:JSON.stringify({{code:'{}'}})}}).finally(window.finishPair)
             }}"#,origin.ascii_serialization(),code);
             let _=view.eval(&script);
          }).build()?;
        Ok(())
    }).run(tauri::generate_context!()).expect("MergeYard");
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_icon_counts_what_the_title_counts() {
        assert_eq!(super::waiting("(3) MergeYard"), 3);
        assert_eq!(super::waiting("MergeYard"), 0);
        assert_eq!(super::waiting("(x) MergeYard"), 0);
    }
}
