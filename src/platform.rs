use std::{
    env, fs, io,
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::PathBuf,
};
use tokio::{io::AsyncWriteExt, net::UnixListener};

/// Which build this is. The Linux installer keeps each one in a folder of this
/// name.
pub const BUILD: &str = match option_env!("MERGEYARD_BUILD") {
    Some(build) => build,
    None => env!("CARGO_PKG_VERSION"),
};

pub fn listen_for_drain() -> io::Result<()> {
    use tokio::signal::unix::{SignalKind, signal};
    let mut stop = signal(SignalKind::user_defined1())?;
    tokio::spawn(async move {
        if stop.recv().await.is_some() {
            crate::drain().await;
        }
    });
    Ok(())
}
pub fn home() -> PathBuf {
    env::var_os("MERGEYARD_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let home = PathBuf::from(env::var_os("HOME").expect("Missing HOME"));
            home.join(if cfg!(target_os = "macos") {
                "Library/Application Support/MergeYard"
            } else {
                ".local/share/mergeyard"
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
        return Err(io::Error::other(
            "MergeYard needs a private directory (0700)",
        ));
    }
    use std::os::unix::fs::OpenOptionsExt;
    let path = dir.join("server.lock");
    if path.symlink_metadata().is_ok_and(|m| !m.is_file()) {
        return Err(io::Error::other("Expected a regular server lock file"));
    }
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(path)?;
    lock.try_lock()
        .map_err(|_| io::Error::other("MergeYard is already running"))?;
    Ok(lock)
}

pub fn check_empty_home() -> io::Result<()> {
    for entry in fs::read_dir(home())? {
        if entry?.file_name() != "server.lock" {
            return Err(io::Error::other(
                "Restore needs an empty MERGEYARD_HOME. Choose a new directory if a prior attempt was interrupted.",
            ));
        }
    }
    Ok(())
}

pub fn database_path(path: &std::path::Path, private: bool) -> io::Result<PathBuf> {
    let meta = path.symlink_metadata()?;
    if !meta.is_file() || (private && meta.permissions().mode() & 0o077 != 0) {
        return Err(io::Error::other(
            "Expected a regular file. Backups must be private (0600).",
        ));
    }
    path.canonicalize()
}

/// Stage in a new private directory on the destination filesystem. Hard-link
/// only the closed, verified file, atomically refusing any existing target.
pub fn publish_database(
    destination: &std::path::Path,
    build: impl FnOnce(&std::path::Path) -> io::Result<()>,
) -> io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let parent = destination
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| std::path::Path::new("."))
        .canonicalize()?;
    if destination != home().join("mergeyard.db") && parent.starts_with(home().canonicalize()?) {
        return Err(io::Error::other(
            "Choose a backup file outside the MergeYard data directory.",
        ));
    }
    let staging = parent.join(format!(".mergeyard-{}", uuid::Uuid::new_v4()));
    fs::DirBuilder::new().mode(0o700).create(&staging)?;
    let path = staging.join("snapshot.db");
    let result = (|| {
        let handle = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&path)?;
        build(&path)?;
        handle.sync_all()?;
        fs::hard_link(&path, destination)?;
        fs::File::open(&parent)?.sync_all()
    })();
    // Only the private staging directory created by this invocation is removed.
    let _ = fs::remove_dir_all(&staging);
    result
}

pub fn socket(name: &str) -> io::Result<UnixListener> {
    no_socket(name)?;
    UnixListener::bind(home().join(name))
}
/// An earlier start with other settings can have left it behind.
pub fn no_socket(name: &str) -> io::Result<()> {
    match fs::remove_file(home().join(name)) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

pub async fn pair(socket: UnixListener, url: String, issue: impl Fn() -> String) {
    while let Ok((mut stream, _)) = socket.accept().await {
        let response = format!("{} {} {BUILD}", url, issue());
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
    let requested = env::var("MERGEYARD_PORT")
        .ok()
        .or_else(|| fs::read_to_string(&path).ok())
        .unwrap_or_else(|| "0".into());
    let port = requested
        .trim()
        .parse::<u16>()
        .map_err(|_| io::ErrorKind::InvalidInput)?;
    let socket = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    if env::var_os("MERGEYARD_PORT").is_none() {
        fs::write(path, socket.local_addr()?.port().to_string())?
    }
    Ok(socket)
}

pub fn private_value(key: &str) -> Option<String> {
    saved_value(key).ok().flatten()
}
/// None only if nothing was saved. A file that is there but cannot be used is
/// an error, for values whose absence means something else.
pub fn saved_value(key: &str) -> io::Result<Option<String>> {
    let path = home().join(format!("{key}.secret"));
    let meta = match path.symlink_metadata() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        other => other?,
    };
    if !meta.is_file() || meta.permissions().mode() & 0o077 != 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let value = fs::read_to_string(path)?;
    if value.is_empty() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Some(value))
}
pub fn save_private(key: &str, value: Option<&str>) -> io::Result<()> {
    use std::{io::Write, os::unix::fs::OpenOptionsExt};
    let path = home().join(format!("{key}.secret"));
    let Some(value) = value else {
        return match fs::remove_file(path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            other => other,
        };
    };
    let temp = home().join(format!(".{}.tmp", uuid::Uuid::new_v4()));
    let mut file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&temp)?;
    let result = file
        .write_all(value.as_bytes())
        .and_then(|_| file.sync_all())
        .and_then(|_| fs::rename(&temp, path));
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

pub async fn disk_monitor() {
    loop {
        let free = rustix::fs::statvfs(home()).map(|disk| disk.f_bavail * disk.f_frsize);
        FREE_MIB.store(
            free.map_or(u64::MAX, |bytes| bytes / 1024 / 1024),
            std::sync::atomic::Ordering::Relaxed,
        );
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
    }
}
static FREE_MIB: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(u64::MAX);
/// Measured now, not at the last regular look.
pub fn free_now() -> Option<u64> {
    let disk = rustix::fs::statvfs(home()).ok()?;
    Some(disk.f_bavail.saturating_mul(disk.f_frsize) / (1 << 20))
}
pub fn free_mib() -> Option<u64> {
    let value = FREE_MIB.load(std::sync::atomic::Ordering::Relaxed);
    (value != u64::MAX).then_some(value)
}
