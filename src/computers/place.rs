//! Where the jobs of this computer run. Everything that starts a job here comes
//! through `run`, so this is the one place that knows more than one way.
use super::{Line, Op, Reply, local};
use std::{
    env, fs,
    future::poll_fn,
    io,
    path::{Path, PathBuf},
    sync::OnceLock,
    task::Poll,
};
use tokio::signal::unix::{SignalKind, signal};

/// What the ways to run a job share on this computer.
pub(super) struct Here {
    /// The folder of everything that MergeYard keeps for jobs.
    pub base: PathBuf,
    /// The jobs of this connection.
    pub jobs: PathBuf,
    /// How a job reaches the server.
    pub server: String,
}
static HERE: OnceLock<Here> = OnceLock::new();

/// Not under Application Support: many build tools break on a space in a path.
fn base() -> PathBuf {
    env::var_os("MERGEYARD_WORK")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env::var_os("HOME").unwrap_or_default()).join(".mergeyard")
        })
}

/// Servers and connections of one user must not touch each other's folders.
/// `owner` is a path that its caller has locked. No job runs yet, so this also
/// removes what a stopped program left behind.
pub fn prepare(owner: &Path, server: &str) -> io::Result<()> {
    let here = HERE.get_or_init(|| {
        let digest = crate::access::digest(&owner.to_string_lossy());
        let name: String = digest[..4].iter().map(|b| format!("{b:02x}")).collect();
        let base = base();
        Here {
            jobs: base.join("work").join(name),
            base,
            server: server.into(),
        }
    });
    super::access::remember();
    let _ = fs::remove_dir_all(&here.jobs);
    let mut signals = Vec::new();
    for kind in [
        SignalKind::interrupt(),
        SignalKind::terminate(),
        SignalKind::hangup(),
    ] {
        signals.push(signal(kind)?);
    }
    tokio::spawn(async move {
        poll_fn(|cx| {
            if signals.iter_mut().any(|s| s.poll_recv(cx).is_ready()) {
                Poll::Ready(())
            } else {
                Poll::Pending
            }
        })
        .await;
        local::stop();
        let _ = fs::remove_dir_all(&here.jobs);
        std::process::exit(143);
    });
    Ok(())
}

/// Removes what is left of the jobs of a connection that has ended.
pub async fn clear() {
    if let Some(here) = HERE.get() {
        let _ = tokio::task::spawn_blocking(|| local::remove(&here.jobs)).await;
    }
}

/// Runs one operation of a job. Another way to run a job is another arm here.
pub async fn run(op: Op, line: Line<'_>) -> Result<Reply, String> {
    let here = HERE.get().ok_or("This computer is not ready for jobs")?;
    local::run(here, op, line).await
}
