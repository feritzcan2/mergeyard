use crate::computers::system;
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
};
use tokio::io::AsyncWriteExt;

pub use crate::BUILD;

#[cfg(unix)]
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
/// Windows has no signal that a service manager sends. The app opens a pipe
/// instead, and a console, a sign-out or a shutdown stop the server as well.
#[cfg(windows)]
pub fn listen_for_drain() -> io::Result<()> {
    use tokio::signal::windows::{ctrl_break, ctrl_c, ctrl_close, ctrl_logoff, ctrl_shutdown};
    let (mut c, mut brk, mut close, mut logoff, mut shutdown) = (
        ctrl_c()?,
        ctrl_break()?,
        ctrl_close()?,
        ctrl_logoff()?,
        ctrl_shutdown()?,
    );
    let pipe = system::pipe(&pipe_name("stop"), true)?;
    tokio::spawn(async move {
        tokio::select! {
            _ = c.recv() => (),
            _ = brk.recv() => (),
            _ = close.recv() => (),
            _ = logoff.recv() => (),
            _ = shutdown.recv() => (),
            _ = pipe.connect() => (),
        }
        crate::drain().await;
    });
    Ok(())
}
/// `mergeyard stop`: asks the server to finish what runs and end.
pub fn stop() -> io::Result<()> {
    #[cfg(windows)]
    {
        let pipe = fs::File::open(pipe_name("stop"))
            .map_err(|_| io::Error::other("MergeYard is not running."))?;
        if !system::served_by_me(&pipe) {
            return Err(io::Error::other("Another user serves this pipe."));
        }
        Ok(())
    }
    #[cfg(unix)]
    Err(io::Error::other(
        "Stop MergeYard with its service or its app.",
    ))
}
pub fn home() -> PathBuf {
    if let Some(home) = env::var_os("MERGEYARD_HOME") {
        return PathBuf::from(home);
    }
    if cfg!(windows) {
        let local = env::var_os("LOCALAPPDATA").expect("Missing LOCALAPPDATA");
        return PathBuf::from(local).join("MergeYard");
    }
    let home = PathBuf::from(env::var_os("HOME").expect("Missing HOME"));
    home.join(if cfg!(target_os = "macos") {
        "Library/Application Support/MergeYard"
    } else {
        ".local/share/mergeyard"
    })
}

/// Whether only this user can read the file or folder.
pub fn private(path: &Path) -> io::Result<bool> {
    #[cfg(unix)]
    {
        let meta = path.symlink_metadata()?;
        Ok(!meta.file_type().is_symlink() && meta.permissions().mode() & 0o077 == 0)
    }
    #[cfg(windows)]
    system::only_mine(path)
}
/// A new file that only this user can read.
pub fn private_file(path: &Path) -> io::Result<fs::File> {
    system::secret(path)
}
/// A new folder that only this user can open.
pub fn private_folder(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(path)
    }
    #[cfg(windows)]
    {
        if path.exists() {
            return Err(io::ErrorKind::AlreadyExists.into());
        }
        system::private(path)
    }
}
/// Makes the names in a folder survive a loss of power. NTFS journals its
/// names, and Windows cannot flush a folder.
pub fn settle(folder: &Path) -> io::Result<()> {
    #[cfg(unix)]
    return fs::File::open(folder)?.sync_all();
    #[cfg(windows)]
    {
        let _ = folder;
        Ok(())
    }
}

pub fn prepare() -> io::Result<fs::File> {
    let dir = home();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)?;
    }
    #[cfg(windows)]
    system::private(&dir)?;
    if !private(&dir)? {
        return Err(io::Error::other(if cfg!(windows) {
            "MergeYard needs a folder that only you can open. Remove the other users from its permissions."
        } else {
            "MergeYard needs a private directory (0700)"
        }));
    }
    let path = dir.join("server.lock");
    if path.symlink_metadata().is_ok_and(|m| !m.is_file()) {
        return Err(io::Error::other("Expected a regular server lock file"));
    }
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    options.mode(0o600);
    let lock = options.open(path)?;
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

pub fn database_path(path: &Path, private: bool) -> io::Result<PathBuf> {
    let meta = path.symlink_metadata()?;
    if !meta.is_file() || (private && !self::private(path)?) {
        return Err(io::Error::other(if cfg!(windows) {
            "Expected a regular file. Backups must be private: only you may read them."
        } else {
            "Expected a regular file. Backups must be private (0600)."
        }));
    }
    path.canonicalize()
}

/// Stage in a new private directory on the destination filesystem. Hard-link
/// only the closed, verified file, atomically refusing any existing target.
pub fn publish_database(
    destination: &Path,
    build: impl FnOnce(&Path) -> io::Result<()>,
) -> io::Result<()> {
    let parent = destination
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
        .canonicalize()?;
    if destination != home().join("mergeyard.db") && parent.starts_with(home().canonicalize()?) {
        return Err(io::Error::other(
            "Choose a backup file outside the MergeYard data directory.",
        ));
    }
    let staging = parent.join(format!(".mergeyard-{}", uuid::Uuid::new_v4()));
    private_folder(&staging)?;
    let path = staging.join("snapshot.db");
    let result = (|| {
        // Windows lets nobody else open it while this handle is open.
        drop(private_file(&path)?);
        build(&path)?;
        fs::OpenOptions::new().write(true).open(&path)?.sync_all()?;
        fs::hard_link(&path, destination)?;
        settle(&parent)
    })();
    // Only the private staging directory created by this invocation is removed.
    let _ = fs::remove_dir_all(&staging);
    result
}

/// Where a person's programs ask the server for a code. On Windows that is a
/// named pipe, whose name the app derives from the data folder in the same way.
#[cfg(windows)]
pub fn pipe_name(name: &str) -> String {
    let home = home().to_string_lossy().replace('\\', "/");
    format!(r"\\.\pipe\mergeyard{home}/{name}")
}
#[cfg(unix)]
pub struct Listener(tokio::net::UnixListener);
#[cfg(windows)]
pub struct Listener(String, tokio::net::windows::named_pipe::NamedPipeServer);

pub fn socket(name: &str) -> io::Result<Listener> {
    #[cfg(unix)]
    {
        no_socket(name)?;
        tokio::net::UnixListener::bind(home().join(name)).map(Listener)
    }
    #[cfg(windows)]
    {
        let name = pipe_name(name);
        // Another program of the same name must not answer in its place.
        let first = system::pipe(&name, true)?;
        Ok(Listener(name, first))
    }
}
/// An earlier start with other settings can have left it behind.
pub fn no_socket(name: &str) -> io::Result<()> {
    #[cfg(unix)]
    return match fs::remove_file(home().join(name)) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        other => other,
    };
    #[cfg(windows)]
    {
        // A pipe ends with its server.
        let _ = name;
        Ok(())
    }
}

pub async fn pair(socket: Listener, url: String, issue: impl Fn() -> String) {
    #[cfg(unix)]
    while let Ok((mut stream, _)) = socket.0.accept().await {
        let response = format!("{} {} {BUILD}", url, issue());
        let _ = stream.write_all(response.as_bytes()).await;
    }
    #[cfg(windows)]
    {
        let Listener(name, mut next) = socket;
        while next.connect().await.is_ok() {
            let mut stream = next;
            next = match system::pipe(&name, false) {
                Ok(pipe) => pipe,
                Err(e) => {
                    eprintln!("Cannot keep answering for codes. {e}");
                    return;
                }
            };
            let response = format!("{} {} {BUILD}", url, issue());
            tokio::spawn(async move {
                let _ = stream.write_all(response.as_bytes()).await;
                // Closing keeps what the reader has not read yet, unlike a
                // disconnect.
                drop(stream);
            });
        }
    }
}

/// What the server answers on its control socket: its address, a code and its
/// build.
pub fn read_code(name: &str) -> io::Result<String> {
    use std::io::Read;
    let mut reply = String::new();
    #[cfg(unix)]
    std::os::unix::net::UnixStream::connect(home().join(name))?.read_to_string(&mut reply)?;
    #[cfg(windows)]
    {
        let mut pipe = fs::File::open(pipe_name(name))?;
        if !system::served_by_me(&pipe) {
            return Err(io::Error::other(
                "Another user answers in place of MergeYard.",
            ));
        }
        pipe.read_to_string(&mut reply)?;
    }
    Ok(reply)
}
pub fn print_code() -> io::Result<()> {
    let reply = read_code("control.sock")?;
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
    if !meta.is_file() || !private(&path)? {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let value = fs::read_to_string(path)?;
    if value.is_empty() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Some(value))
}
pub fn save_private(key: &str, value: Option<&str>) -> io::Result<()> {
    use std::io::Write;
    let path = home().join(format!("{key}.secret"));
    let Some(value) = value else {
        return match fs::remove_file(path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            other => other,
        };
    };
    let temp = home().join(format!(".{}.tmp", uuid::Uuid::new_v4()));
    let mut file = private_file(&temp)?;
    let result = file
        .write_all(value.as_bytes())
        .and_then(|_| file.sync_all())
        .and_then(|_| {
            drop(file);
            fs::rename(&temp, path)
        });
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

fn free_bytes() -> io::Result<u64> {
    #[cfg(unix)]
    return rustix::fs::statvfs(home())
        .map(|disk| disk.f_bavail.saturating_mul(disk.f_frsize))
        .map_err(io::Error::from);
    #[cfg(windows)]
    system::free_space(&home())
}
pub async fn disk_monitor() {
    loop {
        FREE_MIB.store(
            free_bytes().map_or(u64::MAX, |bytes| bytes / 1024 / 1024),
            std::sync::atomic::Ordering::Relaxed,
        );
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
    }
}
static FREE_MIB: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(u64::MAX);
/// Measured now, not at the last regular look.
pub fn free_now() -> Option<u64> {
    free_bytes().ok().map(|bytes| bytes / (1 << 20))
}
pub fn free_mib() -> Option<u64> {
    let value = FREE_MIB.load(std::sync::atomic::Ordering::Relaxed);
    (value != u64::MAX).then_some(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_files_and_folders_are_only_for_this_user() {
        let root = env::temp_dir().join(format!("mergeyard-private-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let folder = root.join("folder");
        private_folder(&folder).unwrap();
        assert!(private(&folder).unwrap());
        assert!(private_folder(&folder).is_err());
        let file = folder.join("file");
        drop(private_file(&file).unwrap());
        assert!(private(&file).unwrap());
        assert!(private_file(&file).is_err());
        // An ordinary folder in the temporary folder lets others in, at least
        // through the folder above it on Unix.
        let open = root.join("open");
        fs::write(&open, "").unwrap();
        #[cfg(unix)]
        fs::set_permissions(&open, fs::Permissions::from_mode(0o644)).unwrap();
        #[cfg(windows)]
        assert!(
            std::process::Command::new("icacls")
                .arg(&open)
                .args(["/grant", "*S-1-1-0:R"])
                .output()
                .unwrap()
                .status
                .success()
        );
        assert!(!private(&open).unwrap());
        fs::remove_dir_all(root).unwrap();
    }
}
