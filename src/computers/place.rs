//! Where the jobs of this computer run. Everything that starts a job here comes
//! through `run`, so this is the one place that knows more than one way.
use super::{Line, Op, Place, Reply, container, group, local, ways::Way};
use serde::{Deserialize, Serialize};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
    sync::OnceLock,
    time::Duration,
};

/// What the ways to run a job share on this computer.
pub(super) struct Here {
    /// The folder of everything that MergeYard keeps for jobs.
    pub base: PathBuf,
    /// The jobs of this connection.
    pub jobs: PathBuf,
    /// The source volume, only inside a container whose job holds it.
    pub kept: Option<PathBuf>,
    /// How a job reaches the server.
    pub server: String,
    /// Tells apart what belongs to this program where all share one space.
    pub name: String,
    pub limits: Limits,
}
/// What the owner of a computer allows there. A server cannot change it.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    /// No job runs in a folder, with the rights of the user.
    #[serde(default)]
    pub only_containers: bool,
    /// Containers may have rights that reach this computer. Without the limit
    /// above a job has them anyway.
    #[serde(default)]
    pub docker: bool,
    /// The server's administrators can look through the names of its folders to
    /// find a repository.
    #[serde(default)]
    pub folders: bool,
}
impl Here {
    /// What is left of the jobs of earlier connections.
    fn old(&self) -> PathBuf {
        self.jobs.with_extension("old")
    }
}
static HERE: OnceLock<Here> = OnceLock::new();
/// Of this container alone, unlike the home folder, which outlives it.
static ALONE: OnceLock<PathBuf> = OnceLock::new();
/// Where a job keeps what other jobs of its project must not read.
pub(super) fn own(job: &Path) -> PathBuf {
    match (ALONE.get(), job.file_name()) {
        (Some(alone), Some(name)) => alone.join(name),
        _ => job.to_owned(),
    }
}

/// Not under Application Support: many build tools break on a space in a path.
fn base() -> PathBuf {
    env::var_os("MERGEYARD_WORK")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env::var_os(super::system::HOME).unwrap_or_default()).join(".mergeyard")
        })
}

/// Servers and connections of one user must not touch each other's folders.
/// `owner` is a path that its caller has locked. No job runs yet, so this also
/// removes what a stopped program left behind.
pub fn prepare(owner: &Path, server: &str, limits: Limits) -> io::Result<()> {
    let here = HERE.get_or_init(|| {
        let digest =
            ring::digest::digest(&ring::digest::SHA256, owner.to_string_lossy().as_bytes());
        let name: String = digest.as_ref()[..4]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let base = base();
        Here {
            jobs: base.join("work").join(&name),
            kept: None,
            base,
            server: server.into(),
            name,
            limits,
        }
    });
    super::access::remember();
    let _ = fs::remove_dir_all(&here.jobs);
    let _ = fs::remove_dir_all(here.old());
    let stopping = super::system::on_stop()?;
    tokio::spawn(container::daily(here));
    tokio::spawn(async move {
        stopping.await;
        std::thread::scope(|scope| {
            scope.spawn(container::stop);
            group::stop();
        });
        let _ = fs::remove_dir_all(&here.jobs);
        std::process::exit(143);
    });
    Ok(())
}

/// Whether no job has a folder here.
pub fn idle() -> bool {
    HERE.get()
        .is_none_or(|here| fs::read_dir(&here.jobs).map_or(true, |mut jobs| jobs.next().is_none()))
}

/// Removes what is left of the jobs of a connection that has ended.
/// The next connection does not wait for the task that this returns.
pub async fn clear() -> Option<tokio::task::JoinHandle<()>> {
    let here = HERE.get()?;
    container::clear();
    group::settled().await;
    let old = here.old().join(uuid::Uuid::new_v4().to_string());
    if !here.jobs.exists() {
        return None;
    }
    let mut jobs = Vec::new();
    for job in fs::read_dir(&here.jobs).into_iter().flatten().flatten() {
        let history = if job.path().join("source").is_symlink() {
            None
        } else {
            super::agents::history(&job.path()).await
        };
        jobs.push((old.join(job.file_name()), history));
    }
    // From here on nothing of these jobs is in the way of new ones.
    let moved = local::private(&here.old()).and_then(|()| fs::rename(&here.jobs, &old));
    if moved.is_err() {
        let _ = tokio::task::spawn_blocking(|| local::remove(&here.jobs)).await;
        return None;
    }
    Some(tokio::spawn(async move {
        let all = async {
            for (job, history) in jobs {
                super::agents::forget(&job, history).await;
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(300), all).await;
        let _ = tokio::task::spawn_blocking(move || local::remove(&old)).await;
    }))
}

/// The same for the program inside a container. The containers of a project
/// share this folder, so each one holds a lock while it works. What is left of
/// those that have ended is removed in the background.
pub(super) fn inside(server: &str) -> io::Result<&'static Here> {
    let base = base();
    let work = base.join("work");
    local::private(&work)?;
    let one = fs::File::create(work.join("lock"))?;
    one.lock()?;
    let mut old = Vec::new();
    for entry in fs::read_dir(&work)?.flatten() {
        let path = entry.path();
        if path.extension().is_some_and(|kind| kind == "running")
            && let Ok(lock) = fs::File::open(&path)
            && lock.try_lock().is_ok()
        {
            old.push((path, lock));
        }
    }
    let name = uuid::Uuid::new_v4().simple().to_string();
    let jobs = work.join(&name);
    let mine = fs::File::create(jobs.with_extension("running"))?;
    mine.lock()?;
    // Until this program ends.
    std::mem::forget(mine);
    drop(one);
    tokio::spawn(async move {
        for (path, lock) in old {
            let jobs = path.with_extension("");
            for job in fs::read_dir(&jobs).into_iter().flatten().flatten() {
                let history = if job.path().join("source").is_symlink() {
                    None
                } else {
                    super::agents::history(&job.path()).await
                };
                super::agents::forget(&job.path(), history).await;
            }
            let removed = tokio::task::spawn_blocking(move || local::remove(&jobs)).await;
            if matches!(removed, Ok(Ok(()))) {
                let _ = fs::remove_file(path);
            }
            drop(lock);
        }
    });
    let _ = ALONE.set(env::temp_dir().join(format!("mergeyard-{name}")));
    super::access::remember();
    Ok(HERE.get_or_init(|| Here {
        base,
        jobs,
        kept: env::var_os("MERGEYARD_KEEP")
            .filter(|path| !path.is_empty())
            .map(PathBuf::from),
        server: server.into(),
        name,
        limits: Limits::default(),
    }))
}

/// Runs one operation of a job. Another way to run a job is another arm here.
pub async fn run(op: Op, line: Line<'_>) -> Result<Reply, String> {
    let here = HERE.get().ok_or("This computer is not ready for jobs")?;
    let only = here.limits.only_containers;
    let way = match &op {
        Op::Check => {
            return check(here).await.map(|reply| Reply {
                sources: true,
                ..reply
            });
        }
        Op::Refs { source } => return super::source::refs(here, source).await,
        Op::Folder { path, ask } => return super::source::folder(here, path, *ask).await,
        Op::Open { choice, .. }
        | Op::Try { choice, .. }
        | Op::SignIn { choice, .. }
        | Op::Import { choice, .. } => match choice {
            Some(choice) => choice.way.as_str(),
            None if only => container::ID,
            None => local::ID,
        },
        Op::Clear { way, .. } => way.as_str(),
        // A container brings its programs along.
        Op::Install { .. } => local::ID,
        _ if only || container::has(op.key()) => container::ID,
        _ => local::ID,
    };
    match way {
        container::ID => container::run(here, op, line).await,
        local::ID if only => Err(
            "The owner of this computer allows jobs only in containers. Choose that in the project's Runtime."
                .into(),
        ),
        local::ID => local::run(here, op, line).await,
        _ => Err("MergeYard on this computer does not know this way to run jobs. Update it there.".into()),
    }
}
async fn check(here: &Here) -> Result<Reply, String> {
    let containers = container::offer(here);
    if here.limits.only_containers {
        let way = containers.await;
        let ready = way.problem.is_empty();
        return Ok(Reply {
            code: if ready { 0 } else { super::REFUSED },
            out: way.problem.clone(),
            place: Some(Place {
                way: way.name.clone(),
                folder: String::new(),
            }),
            // Those on the computer itself have nothing to do with its jobs.
            agents: Some(Vec::new()),
            ways: Some(vec![way]),
            ..Reply::default()
        });
    }
    let (found, containers) = tokio::join!(local::look(&[]), containers);
    // The container has its own agents, so none has to be installed here.
    let ready = |way: &Way| way.agents && way.problem.is_empty();
    let folder = Way {
        lacks_gh: !found.github_cli,
        ..local::way()
    };
    let mut reply = found.reply(ready(&containers));
    reply.place = Some(local::place(here));
    reply.ways = Some(vec![folder, containers]);
    Ok(reply)
}
