use std::{
    env, fs, io,
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::PathBuf,
};
use tokio::{io::AsyncWriteExt, net::UnixListener};

pub fn home() -> PathBuf {
    env::var_os("MERGEON_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let home = PathBuf::from(env::var_os("HOME").expect("Missing HOME"));
            home.join(if cfg!(target_os = "macos") {
                "Library/Application Support/Mergeon"
            } else {
                ".local/share/mergeon"
            })
        })
}

pub fn prepare() -> io::Result<fs::File> {
    let dir = home();
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)?;
    if dir.symlink_metadata()?.file_type().is_symlink()
        || dir.metadata()?.permissions().mode() & 0o077 != 0
    {
        return Err(io::Error::other("Mergeon needs a private directory (0700)"));
    }
    let lock = fs::File::create(dir.join("server.lock"))?;
    lock.try_lock()
        .map_err(|_| io::Error::other("Mergeon is already running"))?;
    Ok(lock)
}

pub fn socket() -> io::Result<UnixListener> {
    let path = home().join("control.sock");
    if path.exists() {
        fs::remove_file(&path)?
    }
    UnixListener::bind(path)
}

pub async fn pair(socket: UnixListener, url: String, issue: impl Fn() -> String) {
    while let Ok((mut stream, _)) = socket.accept().await {
        let response = format!("{} {} {}", url, issue(), env!("CARGO_PKG_VERSION"));
        let _ = stream.write_all(response.as_bytes()).await;
    }
}

pub fn print_code() -> io::Result<()> {
    use std::io::Read;
    let mut stream = std::os::unix::net::UnixStream::connect(home().join("control.sock"))?;
    let mut reply = String::new();
    stream.read_to_string(&mut reply)?;
    let (url, code) = reply.split_once(' ').ok_or(io::ErrorKind::InvalidData)?;
    let code = code
        .split_whitespace()
        .next()
        .ok_or(io::ErrorKind::InvalidData)?;
    println!("Open {url}\nOne-time admin code (expires in 2 minutes)\n{code}");
    Ok(())
}

pub async fn listen() -> io::Result<tokio::net::TcpListener> {
    let path = home().join("port");
    let requested = env::var("MERGEON_PORT")
        .ok()
        .or_else(|| fs::read_to_string(&path).ok())
        .unwrap_or_else(|| "0".into());
    let port = requested
        .trim()
        .parse::<u16>()
        .map_err(|_| io::ErrorKind::InvalidInput)?;
    let socket = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    if env::var_os("MERGEON_PORT").is_none() {
        fs::write(path, socket.local_addr()?.port().to_string())?
    }
    Ok(socket)
}
