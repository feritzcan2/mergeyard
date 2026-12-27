//! Runs a job in its own folder on this computer, with the rights of the user
//! who connected it. The folder keeps jobs apart. It is not a security boundary.
use super::{Op, Reply};
use std::{
    collections::BTreeSet,
    env, fs,
    future::poll_fn,
    io,
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Mutex, OnceLock},
    task::Poll,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::Command,
    signal::unix::{SignalKind, signal},
    sync::OnceCell,
};

const MAX_LINE: usize = 8 * 1024 * 1024;
const MAX_SCRIPT: u64 = 64 * 1024;
const TAIL: usize = 64 * 1024;
/// The exit status of an operation that this computer cannot do.
pub const REFUSED: i32 = 3;
/// The exit status of a process that used up its time.
pub const TIMEOUT: i32 = 124;

pub type Line<'a> = &'a mut (dyn FnMut(&str) -> Result<(), String> + Send);

static OWNER: OnceLock<String> = OnceLock::new();
static GROUPS: Mutex<BTreeSet<u32>> = Mutex::new(BTreeSet::new());

/// Not under Application Support: many build tools break on a space in a path.
fn base() -> PathBuf {
    env::var_os("MERGEYARD_WORK")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env::var_os("HOME").unwrap_or_default()).join(".mergeyard")
        })
}
fn root() -> PathBuf {
    base()
        .join("work")
        .join(OWNER.get().map_or("work", String::as_str))
}
fn folder(key: &str) -> Result<PathBuf, String> {
    if key.is_empty() || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err("Invalid job".into());
    }
    Ok(root().join(key))
}
fn private(path: &Path) -> io::Result<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)
}

/// Servers and connections of one user must not touch each other's folders.
/// `owner` is a path that its caller has locked. No job runs yet, so this also
/// removes what a stopped program left behind.
pub fn prepare(owner: &Path) -> io::Result<()> {
    let digest = crate::access::digest(&owner.to_string_lossy());
    OWNER.get_or_init(|| digest[..4].iter().map(|b| format!("{b:02x}")).collect());
    let _ = fs::remove_dir_all(root());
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
        // Jobs run in groups of their own and would outlive this program.
        for group in GROUPS.lock().unwrap().iter() {
            end(*group);
        }
        let _ = fs::remove_dir_all(root());
        std::process::exit(143);
    });
    Ok(())
}

pub async fn run(op: Op, line: Line<'_>) -> Result<Reply, String> {
    match op {
        Op::Check => check().await,
        Op::Open {
            key,
            repo,
            commit,
            test,
            pass,
        } => {
            let job = folder(&key)?;
            match open(&job, &repo, &commit, &test, pass).await {
                Ok(()) => Ok(Reply::default()),
                Err(reason) => Ok(Reply {
                    code: REFUSED,
                    out: reason,
                }),
            }
        }
        Op::Shell {
            key,
            script,
            seconds,
        } => shell(&folder(&key)?, &script, seconds, line).await,
        Op::Claude { key, turn } => claude(&folder(&key)?, turn, line).await,
        Op::Script { key } => Ok(script(&folder(&key)?)),
        Op::Close { key } => {
            let job = folder(&key)?;
            forget(&job).await;
            tokio::task::spawn_blocking(move || remove(&job))
                .await
                .map_err(|_| "Cleanup stopped")??;
            Ok(Reply::default())
        }
    }
}

/// Claude Code keeps every conversation. The server has its own record, and the
/// user's list of conversations should not fill up with jobs.
async fn forget(job: &Path) {
    let Ok(source) = job.join("source").canonicalize() else {
        return;
    };
    let value = |name: &str| {
        let name = name.to_owned();
        async move {
            let values = environment().await;
            values.iter().find(|(k, _)| *k == name).map(|(_, v)| v)
        }
    };
    let home = match value("CLAUDE_CONFIG_DIR").await {
        Some(dir) => PathBuf::from(dir),
        None => PathBuf::from(value("HOME").await.map_or("", |v| v)).join(".claude"),
    };
    let name = source
        .to_string_lossy()
        .replace(|c: char| !c.is_ascii_alphanumeric(), "-");
    let _ = fs::remove_dir_all(home.join("projects").join(name));
}

fn remove(job: &Path) -> Result<(), String> {
    for _ in 0..5 {
        match fs::remove_dir_all(job) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            // Tools such as Go make their caches read-only.
            Err(_) => {
                let _ = std::process::Command::new("chmod")
                    .args(["-R", "u+rwX"])
                    .arg(job)
                    .stderr(Stdio::null())
                    .status();
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    Err(format!("Cannot remove the job folder {}.", job.display()))
}

/// The user's own environment, as a new terminal has it. A desktop app starts
/// without it and would not find installed tools.
async fn environment() -> &'static Vec<(String, String)> {
    static VALUES: OnceCell<Vec<(String, String)>> = OnceCell::const_new();
    VALUES
        .get_or_init(|| async {
            const MARK: &str = "__mergeyard_environment__";
            let shell = env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
            let mut command = Command::new(shell);
            command
                .args(["-lic", &format!("printf %s {MARK}; /usr/bin/env -0")])
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .process_group(0)
                .kill_on_drop(true);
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
                values = env::vars().collect();
            }
            // The server's own settings stay out of a job.
            values.retain(|(key, _)| {
                !key.starts_with("MERGEYARD_")
                    && !matches!(key.as_str(), "CLAUDECODE" | "PWD" | "OLDPWD" | "SHLVL")
            });
            values
        })
        .await
}
/// The search uses the user's PATH, not the one of this process.
pub(super) async fn installed(program: &str) -> Option<PathBuf> {
    env::split_paths(search(environment().await))
        .map(|dir| dir.join(program))
        .find(|file| {
            file.metadata()
                .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        })
}
fn search(values: &[(String, String)]) -> &str {
    values
        .iter()
        .find(|(key, _)| key == "PATH")
        .map(|(_, value)| value.as_str())
        .unwrap_or("/usr/local/bin:/usr/bin:/bin")
}
async fn command(program: &str, job: &Path) -> Command {
    let values = environment().await;
    let program = installed(program).await.unwrap_or_else(|| program.into());
    let mut command = Command::new(program);
    command
        .env_clear()
        .envs(values.iter().map(|(k, v)| (k, v)))
        .env("TMPDIR", job.join("tmp"))
        .env("CI", "true")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_PAGER", "cat")
        .env("PAGER", "cat")
        .current_dir(job.join("source"));
    super::access::apply(&mut command, job, values, search(values)).await;
    command
}

async fn check() -> Result<Reply, String> {
    let mut missing = Vec::new();
    let mut found = Vec::new();
    for program in ["git", "claude"] {
        let mut command = command(program, Path::new("/")).await;
        command
            .arg("--version")
            .env_remove("TMPDIR")
            .current_dir("/")
            .stdin(Stdio::null())
            .kill_on_drop(true);
        match tokio::time::timeout(Duration::from_secs(20), command.output()).await {
            Ok(Ok(out)) if out.status.success() => found.push(
                String::from_utf8_lossy(&out.stdout)
                    .lines()
                    .next()
                    .unwrap_or_default()
                    .to_owned(),
            ),
            _ => missing.push(program),
        }
    }
    Ok(if missing.is_empty() {
        Reply {
            code: 0,
            out: found.join(", "),
        }
    } else {
        Reply {
            code: REFUSED,
            out: format!("Install {} on this computer.", missing.join(", ")),
        }
    })
}

/// Ends everything a job started, also when its future is dropped.
struct Group(u32);
impl Group {
    fn new(id: u32) -> Self {
        GROUPS.lock().unwrap().insert(id);
        Self(id)
    }
}
impl Drop for Group {
    fn drop(&mut self) {
        end(self.0);
        GROUPS.lock().unwrap().remove(&self.0);
    }
}
fn end(group: u32) {
    let _ = std::process::Command::new("/bin/kill")
        .args(["-KILL", "--", &format!("-{group}")])
        .stderr(Stdio::null())
        .status();
}
async fn tail(mut pipe: impl AsyncRead + Unpin) -> String {
    let mut kept = Vec::new();
    let mut buffer = [0; 8192];
    while let Ok(len) = pipe.read(&mut buffer).await {
        if len == 0 {
            break;
        }
        kept.extend_from_slice(&buffer[..len]);
        if kept.len() > TAIL {
            kept.drain(..TAIL / 2);
        }
    }
    String::from_utf8_lossy(&kept).into_owned()
}
/// Hands over each output line. Very long lines are skipped.
async fn lines(mut pipe: impl AsyncRead + Unpin, line: Line<'_>) -> Result<(), String> {
    let mut kept = Vec::new();
    let mut skip = false;
    let mut buffer = vec![0; 65536];
    loop {
        let len = pipe.read(&mut buffer).await.unwrap_or_default();
        for part in buffer[..len].split_inclusive(|b| *b == b'\n') {
            if !skip {
                kept.extend_from_slice(part);
            }
            skip |= kept.len() > MAX_LINE;
            if part.ends_with(b"\n") {
                if !skip {
                    line(String::from_utf8_lossy(&kept).trim_end())?;
                }
                kept.clear();
                skip = false;
            }
        }
        if len == 0 {
            if !kept.is_empty() && !skip {
                line(String::from_utf8_lossy(&kept).trim_end())?;
            }
            return Ok(());
        }
    }
}
/// The exit status and the end of stderr.
async fn follow(
    mut command: Command,
    input: &[u8],
    seconds: u64,
    line: Line<'_>,
) -> Result<Reply, String> {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("Cannot start the program: {e}"))?;
    let group = Group::new(child.id().ok_or("The program ended at once")?);
    let mut stdin = child.stdin.take().unwrap();
    let out = child.stdout.take().unwrap();
    let mut err = tokio::spawn(tail(child.stderr.take().unwrap()));
    let work = async {
        let write = async {
            // The program may end without reading everything.
            let _ = stdin.write_all(input).await;
            drop(stdin);
            Ok(())
        };
        let read = lines(out, line);
        tokio::pin!(read);
        let mut finished = false;
        let status = tokio::select! {
            both = async { tokio::try_join!(write, &mut read) } => { both?; finished = true; None }
            status = child.wait() => Some(status),
        };
        if !finished {
            // A service left in the background can hold the output open.
            if let Ok(done) = tokio::time::timeout(Duration::from_secs(2), &mut read).await {
                done?;
            }
        }
        let status = match status {
            Some(status) => status,
            None => child.wait().await,
        };
        Ok::<_, String>(status.ok().and_then(|s| s.code()).unwrap_or(137))
    };
    let code = match tokio::time::timeout(Duration::from_secs(seconds), work).await {
        Ok(code) => code?,
        Err(_) => TIMEOUT,
    };
    drop(group);
    let out = match tokio::time::timeout(Duration::from_secs(2), &mut err).await {
        Ok(text) => text.unwrap_or_default(),
        Err(_) => {
            err.abort();
            String::new()
        }
    };
    Ok(Reply { code, out })
}

async fn shell(job: &Path, script: &str, seconds: u64, line: Line<'_>) -> Result<Reply, String> {
    let file = job.join("step.sh");
    fs::write(&file, script).map_err(|_| "Cannot write the script")?;
    let mut run = command("bash", job).await;
    // One stream keeps errors next to the output they belong to.
    run.args(["-c", r#"exec 2>&1; exec bash -eo pipefail "$0" </dev/null"#])
        .arg(&file);
    follow(run, b"", seconds, line).await
}

/// One turn of the installed Claude Code with all of its own tools and the
/// sign-in of this computer's user.
async fn claude(job: &Path, turn: super::Turn, line: Line<'_>) -> Result<Reply, String> {
    let system = job.join("instructions");
    fs::write(&system, &turn.system).map_err(|_| "Cannot write the instructions")?;
    let mut run = command("claude", job).await;
    run.args([
        "--print",
        "--verbose",
        "--output-format",
        "stream-json",
        "--permission-mode",
        "bypassPermissions",
        // Personal hooks and plugins could wait for a person.
        "--setting-sources",
        "project",
        "--no-chrome",
        "--append-system-prompt-file",
    ])
    .arg(&system)
    .args([
        if turn.resume {
            "--resume"
        } else {
            "--session-id"
        },
        &turn.session,
    ])
    .env("DISABLE_AUTOUPDATER", "1")
    .env("BASH_DEFAULT_TIMEOUT_MS", "900000")
    .env("BASH_MAX_TIMEOUT_MS", "3600000")
    .env("MERGEYARD_JOB", job);
    if !turn.tools.is_empty() {
        let reach = super::REACH.get().ok_or("Cannot reach the server")?;
        let file = job.join("tools.json");
        fs::write(&file, super::tools::config(reach, &turn.tools).to_string())
            .map_err(|_| "Cannot write the settings")?;
        run.arg("--mcp-config").arg(file);
    }
    // Tests replace the model with a server on this computer.
    let url = crate::review::endpoint("");
    if !url.is_empty() {
        run.env("ANTHROPIC_BASE_URL", url)
            .env("ANTHROPIC_AUTH_TOKEN", "fixture");
    }
    if turn.model != "default" {
        run.args(["--model", &turn.model]);
    }
    if let Some(effort) = turn.effort {
        run.args(["--effort", effort.name()]);
    }
    if turn.partial {
        run.arg("--include-partial-messages");
    }
    follow(run, turn.prompt.as_bytes(), turn.seconds, line).await
}

fn script(job: &Path) -> Reply {
    let refused = |out: &str| Reply {
        code: REFUSED,
        out: out.into(),
    };
    let path = job.join("environment/test.sh");
    if path.metadata().is_ok_and(|m| m.len() > MAX_SCRIPT) {
        return refused("test.sh is larger than 64 KiB.");
    }
    match fs::read(&path).map(String::from_utf8) {
        Ok(Ok(text)) => Reply {
            code: 0,
            out: text.trim().to_owned(),
        },
        Ok(Err(_)) => refused("test.sh is not UTF-8 text."),
        Err(_) => Reply::default(),
    }
}

/// Git with the user's own settings and the job's GitHub access. Without that
/// it uses the user's sign-in. It never asks a question.
async fn user_git(job: &Path, args: &[&str]) -> Result<Reply, String> {
    let mut run = command("git", job).await;
    run.current_dir(job)
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "gc.autoDetach=false",
            "-c",
            "maintenance.autoDetach=false",
        ])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ASKPASS", "/usr/bin/false")
        .env("SSH_ASKPASS_REQUIRE", "never")
        .env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes")
        .env("GIT_LFS_SKIP_SMUDGE", "1");
    follow(run, b"", 1800, &mut |_| Ok(())).await
}
/// Gets the commit into the project's one copy on this computer, and from there
/// into a repository of the job. Objects are linked, so this is quick and small.
/// A worktree would share branches, stashes and settings between running jobs.
async fn checkout(job: &Path, repo: &str, commit: &str) -> Result<(), String> {
    if !crate::projects::valid_repo(repo)
        || commit.len() != 40
        || !commit.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err("Invalid source".into());
    }
    let failed = |_| "Cannot create the project's copy. Check the free disk space.".to_owned();
    let name = repo.to_lowercase();
    let cache = base().join("repos").join(format!("{name}.git"));
    private(&cache).map_err(failed)?;
    let lock = fs::File::create(cache.with_extension("lock")).map_err(failed)?;
    // Another connection of this user can use the same copy.
    let _lock = tokio::task::spawn_blocking(move || lock.lock().map(|()| lock))
        .await
        .map_err(|_| "Stopped")?
        .map_err(failed)?;
    let cache = cache.to_str().ok_or("Invalid work folder")?;
    let url = format!("https://github.com/{repo}.git");
    let done = user_git(job, &["init", "-q", "--bare", "--template=", cache]).await?;
    if done.code != 0 {
        return Err(format!("Git failed. {}", done.out.trim()));
    }
    let object = format!("{commit}^{{commit}}");
    let known = ["--git-dir", cache, "cat-file", "-e", &object];
    let fetched = user_git(
        job,
        &[
            "--git-dir",
            cache,
            "fetch",
            "-q",
            "--prune",
            "--no-tags",
            &url,
            "+refs/heads/*:refs/heads/*",
        ],
    )
    .await?;
    // A merged or replaced commit is no longer on a branch.
    if fetched.code == 0 && user_git(job, &known).await?.code != 0 {
        let args = ["--git-dir", cache, "fetch", "-q", "--no-tags", &url, commit];
        user_git(job, &args).await?;
    }
    if user_git(job, &known).await?.code != 0 {
        if fetched.code == 0 {
            return Err(format!("GitHub no longer has commit {commit}."));
        }
        let advice = if super::access::given(job) {
            "Check the GitHub connection of the server and the network of this computer."
        } else {
            "Run “gh auth login” there with an account that has access, or check its network."
        };
        return Err(format!(
            "Git on this computer cannot read {repo}. {advice} {}",
            fetched.out.trim()
        ));
    }
    let source = job.join("source");
    let source = source.to_str().ok_or("Invalid work folder")?;
    for args in [
        &[
            "clone",
            "-q",
            "--local",
            "--no-checkout",
            "--template=",
            cache,
            source,
        ][..],
        &["-C", source, "remote", "set-url", "origin", &url],
        &["-C", source, "checkout", "-q", "--detach", commit],
    ] {
        let done = user_git(job, args).await?;
        if done.code != 0 {
            return Err(format!("Cannot prepare the source. {}", done.out.trim()));
        }
    }
    Ok(())
}

/// Without a project the folder is empty.
async fn open(
    job: &Path,
    repo: &str,
    commit: &str,
    test: &str,
    pass: Option<Box<super::Pass>>,
) -> Result<(), String> {
    let failed = |_| "Cannot create the job folder. Check the free disk space.".to_owned();
    if job.exists() {
        return Err("The job folder already exists.".into());
    }
    for name in ["source", "tmp", "environment"] {
        private(&job.join(name)).map_err(failed)?;
    }
    if commit.is_empty() {
        return Ok(());
    }
    if !test.is_empty() {
        fs::write(job.join("environment/test.sh"), format!("{test}\n")).map_err(failed)?;
    }
    if let Some(pass) = pass {
        super::access::keep(job, repo, *pass)
            .await
            .map_err(failed)?;
    }
    checkout(job, repo, commit).await
}
