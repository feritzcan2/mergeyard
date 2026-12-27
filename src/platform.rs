use std::{
    env, fs, io,
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::PathBuf,
};
use tokio::{io::AsyncWriteExt, net::UnixListener};

pub mod subscription;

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
    let path = home().join(name);
    if path.exists() {
        fs::remove_file(&path)?
    }
    UnixListener::bind(path)
}

pub async fn pair(socket: UnixListener, url: String, issue: impl Fn() -> String) {
    while let Ok((mut stream, _)) = socket.accept().await {
        let response = format!(
            "{} {} {}",
            url,
            issue(),
            option_env!("MERGEYARD_BUILD").unwrap_or(env!("CARGO_PKG_VERSION"))
        );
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

const TOOL_PATH: &str = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
pub fn lima_program() -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let packaged = env::current_exe()
        .ok()?
        .parent()?
        .join("../Resources/lima/bin/limactl");
    let user = PathBuf::from(env::var_os("HOME")?).join(".local/bin/limactl");
    [packaged, user]
        .into_iter()
        .chain(env::split_paths(TOOL_PATH).map(|p| p.join("limactl")))
        .find(|p| {
            p.metadata()
                .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        })
}
pub fn lima() -> tokio::process::Command {
    let program = lima_program().unwrap_or_else(|| PathBuf::from("limactl"));
    let mut cmd = tokio::process::Command::new(program);
    cmd.env_clear()
        .env("PATH", TOOL_PATH)
        .env("HOME", env::var_os("HOME").unwrap())
        .env("LIMA_HOME", lima_home())
        .current_dir("/")
        .kill_on_drop(true);
    cmd
}
pub fn lima_home() -> PathBuf {
    #[cfg(debug_assertions)]
    if let Some(path) = env::var_os("MERGEYARD_TEST_LIMA_HOME") {
        return path.into();
    }
    home().join("lima")
}
pub fn virtualized() -> bool {
    cfg!(target_os = "macos")
        || fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open("/dev/kvm")
            .is_ok()
}
pub async fn guest(args: &[&str], input: Vec<u8>) -> Result<String, String> {
    let (status, out) = guest_status(args, input).await?;
    if status == 0 { Ok(out) } else { Err(out) }
}
pub async fn guest_status(args: &[&str], input: Vec<u8>) -> Result<(i32, String), String> {
    guest_output(args, input, 65536).await
}
async fn tail(mut pipe: impl tokio::io::AsyncRead + Unpin, limit: usize) -> io::Result<String> {
    use tokio::io::AsyncReadExt;
    let mut bytes = Vec::new();
    let mut buffer = [0; 8192];
    loop {
        let len = pipe.read(&mut buffer).await?;
        if len == 0 {
            break;
        }
        bytes.extend_from_slice(&buffer[..len]);
        if bytes.len() > limit {
            bytes.drain(..limit / 2);
        }
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}
/// Follows a long command line by line. Very long lines are skipped.
pub async fn guest_stream(
    args: &[&str],
    input: Vec<u8>,
    line: &mut (dyn FnMut(&str) -> Result<(), String> + Send),
) -> Result<(i32, String), String> {
    use std::process::Stdio;
    use tokio::io::AsyncReadExt;
    const LINE: usize = 8 * 1024 * 1024;
    let mut child = lima()
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| "Lima is unavailable. Check the installation.".to_string())?;
    let mut stdin = child.stdin.take().unwrap();
    let mut out = child.stdout.take().unwrap();
    let err = child.stderr.take().unwrap();
    let read = async {
        let mut kept = Vec::new();
        let mut skip = false;
        let mut buffer = [0; 65536];
        loop {
            let len = out
                .read(&mut buffer)
                .await
                .map_err(|_| "Runner transport interrupted.")?;
            for part in buffer[..len].split_inclusive(|b| *b == b'\n') {
                if !skip {
                    kept.extend_from_slice(part);
                }
                skip |= kept.len() > LINE;
                if part.ends_with(b"\n") {
                    if !skip {
                        line(String::from_utf8_lossy(&kept).trim_end())?;
                    }
                    kept.clear();
                    skip = false;
                }
            }
            if len == 0 {
                return Ok::<_, String>(());
            }
        }
    };
    let write = async {
        // The command may end without reading everything.
        let _ = stdin.write_all(&input).await;
        drop(stdin);
        Ok(())
    };
    let (_, _, stderr) = tokio::try_join!(read, write, async {
        Ok(tail(err, 65536).await.unwrap_or_default())
    })?;
    let code = child
        .wait()
        .await
        .ok()
        .and_then(|s| s.code())
        .ok_or("Runner transport interrupted.")?;
    Ok((code, stderr))
}
/// Keeps the end of a longer output. A complete result needs a large limit.
pub async fn guest_output(
    args: &[&str],
    input: Vec<u8>,
    limit: usize,
) -> Result<(i32, String), String> {
    use std::process::Stdio;
    let mut child = lima()
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| "Lima is unavailable. Check the installation.".to_string())?;
    let mut stdin = child.stdin.take().unwrap();
    let out = child.stdout.take().unwrap();
    let err = child.stderr.take().unwrap();
    let (status, stdout, stderr, write) = tokio::join!(
        child.wait(),
        tail(out, limit),
        tail(err, 65536),
        async move { stdin.write_all(&input).await }
    );
    let stdout = stdout.unwrap_or_default();
    let stderr = stderr.unwrap_or_default();
    let code = status
        .ok()
        .and_then(|s| s.code())
        .filter(|_| write.is_ok())
        .ok_or_else(|| format!("Runner transport interrupted. {stderr}"))?;
    Ok((
        code,
        if code == 0 {
            stdout
        } else {
            format!("{stdout}\n{stderr}")
        },
    ))
}
pub async fn forward(vm: &str, port: u16) -> Result<tokio::process::Child, String> {
    let mut child = tokio::process::Command::new("/usr/bin/ssh")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .arg("-F")
        .arg(lima_home().join(vm).join("ssh.config"))
        .args([
            "-S",
            "none",
            "-o",
            "ControlMaster=no",
            "-o",
            "ExitOnForwardFailure=yes",
            "-o",
            "BatchMode=yes",
            "-N",
            "-R",
            &format!("127.0.0.1:{port}:127.0.0.1:{port}"),
            &format!("lima-{vm}"),
        ])
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "Cannot open runner package tunnel")?;
    tokio::time::sleep(std::time::Duration::from_millis(450)).await;
    if child
        .try_wait()
        .map_err(|_| "Check package tunnel")?
        .is_some()
    {
        return Err("Could not start package tunnel".into());
    }
    Ok(child)
}
pub fn resources() -> (u32, u32) {
    static INFO: std::sync::OnceLock<(u32, u32)> = std::sync::OnceLock::new();
    *INFO.get_or_init(|| {
        let memory = if cfg!(target_os = "macos") {
            std::process::Command::new("/usr/sbin/sysctl")
                .args(["-n", "hw.memsize"])
                .output()
                .ok()
                .and_then(|v| String::from_utf8(v.stdout).ok()?.trim().parse::<u64>().ok())
        } else {
            fs::read_to_string("/proc/meminfo")
                .ok()
                .and_then(|s| {
                    s.lines()
                        .find(|l| l.starts_with("MemTotal:"))?
                        .split_whitespace()
                        .nth(1)?
                        .parse::<u64>()
                        .ok()
                })
                .map(|n| n * 1024)
        };
        let cores = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1);
        ((memory.unwrap_or_default() >> 30) as u32, cores as u32)
    })
}

pub fn private_value(key: &str) -> Option<String> {
    let path = home().join(format!("{key}.secret"));
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.permissions().mode() & 0o077 != 0 {
        return None;
    }
    fs::read_to_string(path).ok().filter(|v| !v.is_empty())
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
        let available = tokio::process::Command::new("/bin/df")
            .arg("-Pk")
            .arg(home())
            .output()
            .await
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| String::from_utf8(o.stdout).ok())
            .and_then(|s| {
                s.lines()
                    .nth(1)?
                    .split_whitespace()
                    .nth(3)?
                    .parse::<u64>()
                    .ok()
            });
        FREE_MIB.store(
            available.map_or(u64::MAX, |kb| kb / 1024),
            std::sync::atomic::Ordering::Relaxed,
        );
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
    }
}
static FREE_MIB: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(u64::MAX);
pub fn free_mib() -> Option<u64> {
    let value = FREE_MIB.load(std::sync::atomic::Ordering::Relaxed);
    (value != u64::MAX).then_some(value)
}
