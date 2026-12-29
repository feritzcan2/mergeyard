//! The account and operating system of a computer running jobs.
pub(super) use std::os::unix::fs::symlink;
use std::{
    env, fs, io,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    process::Command,
    signal::unix::{SignalKind, signal},
};
pub(super) const BASH: &str = "bash";
pub(super) const HOME: &str = "HOME";

pub(super) fn matches_key(a: &str, b: &str) -> bool {
    a == b
}
pub(super) fn shell_path(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}
pub(super) fn canonical(path: &Path) -> io::Result<PathBuf> {
    path.canonicalize()
}
pub(super) fn working_folder(_: &Path) -> Result<(), String> {
    Ok(())
}
pub(super) fn writable(job: &Path) {
    let _ = std::process::Command::new("chmod")
        .args(["-R", "u+rwX"])
        .arg(job)
        .stderr(Stdio::null())
        .status();
}
pub(crate) fn secret(path: &Path) -> io::Result<fs::File> {
    fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(path)
}
pub(super) fn on_stop() -> io::Result<impl Future<Output = ()>> {
    use std::{future::poll_fn, task::Poll};
    let mut signals = Vec::new();
    for kind in [
        SignalKind::interrupt(),
        SignalKind::terminate(),
        SignalKind::hangup(),
    ] {
        signals.push(signal(kind)?);
    }
    Ok(async move {
        poll_fn(|cx| {
            if signals.iter_mut().any(|s| s.poll_recv(cx).is_ready()) {
                Poll::Ready(())
            } else {
                Poll::Pending
            }
        })
        .await;
    })
}
pub(super) fn name() -> String {
    let system = rustix::system::uname();
    let name = system.nodename().to_string_lossy();
    match name.trim_end_matches(".local") {
        "" => "Computer".into(),
        name => name.to_owned(),
    }
}
pub(crate) fn private(path: &Path) -> io::Result<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)
}

pub(super) fn find(values: &[(String, String)], program: &str) -> Option<PathBuf> {
    env::split_paths(super::local::search(values))
        .map(|dir| dir.join(program))
        .find(|file| {
            file.metadata()
                .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        })
}
/// Where the installers of the agents put their programs.
pub(super) fn agent_folders(values: &[(String, String)]) -> Vec<PathBuf> {
    let home = values.iter().find(|(key, _)| key == HOME);
    home.map(|(_, home)| Path::new(home).join(".local/bin"))
        .into_iter()
        .collect()
}
/// Unpacks what GitHub publishes for this system. On a Mac that is a zip, which
/// another tar on the PATH may not read.
pub(super) fn tar() -> PathBuf {
    let program = if cfg!(target_os = "macos") {
        "/usr/bin/tar"
    } else {
        "tar"
    };
    program.into()
}
/// Runs an installer from the web. A download that breaks off runs nothing.
pub(super) fn installer(url: &str, shell: &str) -> (&'static str, Vec<String>) {
    const RUN: &str = r#"if command -v curl >/dev/null; then script=$(curl -fsSL "$1")
elif command -v wget >/dev/null; then script=$(wget -qO- "$1")
else echo "Install curl on this computer first." >&2; exit 1
fi || { echo "Cannot download $1." >&2; exit 1; }
printf '%s\n' "$script" | "$2""#;
    let url = format!("{url}.sh");
    let arguments = ["-c", RUN, "sh", &url, shell];
    ("sh", arguments.map(String::from).into())
}
/// Runs it without the terminal that MergeYard may have been started from. An
/// interactive shell takes hold of its terminal, and the system stops it there
/// for good if it is in the background.
pub(super) fn without_terminal(command: &mut Command) {
    // SAFETY: setsid is a plain system call, which is allowed after a fork.
    unsafe {
        command.pre_exec(|| Ok(rustix::process::setsid().map(drop)?));
    }
}
pub(super) async fn shell_values() -> Option<Vec<(String, String)>> {
    const MARK: &str = "__mergeyard_environment__";
    let shell = env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
    let mut command = Command::new(shell);
    command
        .args(["-lic", &format!("printf %s {MARK}; /usr/bin/env -0")])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    without_terminal(&mut command);
    let found = tokio::time::timeout(Duration::from_secs(15), command.output()).await;
    let text = match found {
        Ok(Ok(out)) => String::from_utf8_lossy(&out.stdout).into_owned(),
        _ => String::new(),
    };
    let mut values: Vec<_> = text
        .split_once(MARK)
        .map(|(_, rest)| rest)
        .unwrap_or_default()
        .split('\0')
        .filter_map(|pair| pair.split_once('='))
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
    if values.is_empty() {
        return None;
    }
    super::local::keep_out(&mut values);
    Some(values)
}
pub(super) fn install_gh(bin: &Path, gh: &Path, fresh: &str) -> io::Result<()> {
    use std::io::Write;
    fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o700)
        .open(bin.join("gh"))?
        .write_all(
            format!(
                "#!/bin/sh\n{fresh}exec {} \"$@\"\n",
                super::access::quoted(gh)
            )
            .as_bytes(),
        )?;
    Ok(())
}
pub(super) const DEFAULT_PATH: &str = "/usr/local/bin:/usr/bin:/bin";
