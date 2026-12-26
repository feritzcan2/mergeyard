use std::{
    env,
    io::{self, Read},
    os::unix::net::UnixStream,
    path::PathBuf,
    process::Command,
    time::Duration,
};
use tauri::{Url, WebviewUrl, WebviewWindowBuilder};

fn connect() -> io::Result<(Url, String)> {
    let home = PathBuf::from(env::var_os("HOME").ok_or(io::ErrorKind::NotFound)?);
    let path = home.join("Library/Application Support/MergeYard/control.sock");
    if !path.exists() || UnixStream::connect(&path).is_err() {
        let service = env::current_exe()?.with_file_name("mergeyard-engine");
        Command::new(service)
            .arg("serve")
            .current_dir(&home)
            .spawn()?;
    }
    for _ in 0..100 {
        if let Ok(stream) = UnixStream::connect(&path) {
            stream.set_read_timeout(Some(Duration::from_secs(2)))?;
            let mut line = String::new();
            stream.take(512).read_to_string(&mut line)?;
            let (origin, code) = line.split_once(' ').ok_or(io::ErrorKind::InvalidData)?;
            let (code, version) = code.split_once(' ').ok_or(io::ErrorKind::InvalidData)?;
            if version != env!("CARGO_PKG_VERSION") {
                return Err(io::Error::other(
                    "MergeYard engine version mismatch. Finish active jobs and restart the service.",
                ));
            }
            let url = Url::parse(origin).map_err(|_| io::ErrorKind::InvalidData)?;
            if url.scheme() != "http"
                || url.host_str() != Some("127.0.0.1")
                || code.len() != 32
                || !code.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err(io::ErrorKind::InvalidData.into());
            }
            return Ok((url, code.to_owned()));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err(io::ErrorKind::TimedOut.into())
}
fn main() {
    tauri::Builder::default().setup(|app| {
        let (url,_) = match connect(){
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
        WebviewWindowBuilder::new(app,"main",WebviewUrl::External(url))
          .title("MergeYard").inner_size(1240.,820.).min_inner_size(720.,500.)
          .on_navigation(move |next|next.origin()==allowed)
          .initialization_script("window.mergeyardReady = new Promise(resolve => window.finishPair = resolve)")
          .on_page_load(move |view,payload|{
             if payload.url().origin()!=origin || !matches!(payload.event(),tauri::webview::PageLoadEvent::Finished){return}
             let Ok((address,code))=connect() else {let _=view.set_title("MergeYard — service unavailable. Restart the app.");return};
             if address.origin()!=origin {return}
             let script=format!(r#"if(location.origin === '{}' && window === window.top){{
               fetch('/api/v1/pair', {{method:'POST',headers:{{'Content-Type':'application/json'}},body:JSON.stringify({{code:'{}'}})}}).finally(window.finishPair)
             }}"#,origin.ascii_serialization(),code);
             let _=view.eval(&script);
          }).build()?;
        Ok(())
    }).run(tauri::generate_context!()).expect("MergeYard");
}
