//! Runs a job in its own folder on this computer, with the rights of the user
//! who connected it. The folder keeps jobs apart. It is not a security boundary.
use super::{Op, Reply};
use crate::edits::{Edit, FileEdit, MAX_FILES, TextEdit, blob_id, safe_path};
use base64::{Engine, engine::general_purpose::STANDARD};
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

const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_LINE: usize = 8 * 1024 * 1024;
const TAIL: usize = 64 * 1024;
/// The exit status of a change or file that cannot be accepted as it is.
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

pub async fn run(op: Op, body: Vec<u8>, line: Line<'_>) -> Result<Reply, String> {
    match op {
        Op::Check => check().await,
        Op::Open {
            key,
            repo,
            commit,
            token,
            collect,
        } => {
            let job = folder(&key)?;
            match open(&job, &repo, &commit, token.as_deref(), &body, collect).await {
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
        Op::Collect { key } => Ok(match collect(&folder(&key)?).await {
            Ok(files) => Reply {
                code: 0,
                out: serde_json::to_string(&files).map_err(|_| "Cannot read the change")?,
            },
            Err(out) => Reply { code: REFUSED, out },
        }),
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
            // The server's own settings and any GitHub access stay out of a job.
            values.retain(|(key, _)| {
                !key.starts_with("MERGEYARD_")
                    && !matches!(
                        key.as_str(),
                        "GH_TOKEN" | "GITHUB_TOKEN" | "CLAUDECODE" | "PWD" | "OLDPWD" | "SHLVL"
                    )
            });
            values
        })
        .await
}
async fn command(program: &str, job: &Path) -> Command {
    let values = environment().await;
    let path = values
        .iter()
        .find(|(key, _)| key == "PATH")
        .map(|(_, value)| value.as_str())
        .unwrap_or("/usr/local/bin:/usr/bin:/bin");
    // The search uses the user's PATH, not the one of this process.
    let program = env::split_paths(path)
        .map(|dir| dir.join(program))
        .find(|file| {
            file.metadata()
                .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        })
        .unwrap_or_else(|| program.into());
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

async fn git(job: &Path, index: Option<&Path>, args: &[&str], input: &[u8]) -> GitResult {
    let mut child = command("git", job)
        .await
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.safecrlf=false",
            "-c",
            "advice.addEmbeddedRepo=false",
        ])
        .args(args)
        .env("GIT_DIR", job.join("base.git"))
        .env("GIT_WORK_TREE", job.join("source"))
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_LITERAL_PATHSPECS", "1")
        .env("LC_ALL", "C")
        .envs(index.map(|path| ("GIT_INDEX_FILE", path)))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "Git is not installed on this computer.")?;
    let mut stdin = child.stdin.take().unwrap();
    let input = input.to_vec();
    let write = tokio::spawn(async move {
        let _ = stdin.write_all(&input).await;
    });
    let done = child
        .wait_with_output()
        .await
        .map_err(|_| "Git stopped unexpectedly.")?;
    let _ = write.await;
    if !done.status.success() {
        return Err(format!(
            "Git failed. {}",
            String::from_utf8_lossy(&done.stderr).trim()
        ));
    }
    Ok(done.stdout)
}
type GitResult = Result<Vec<u8>, String>;
fn text(bytes: Vec<u8>) -> String {
    String::from_utf8_lossy(&bytes).trim().to_owned()
}

/// Answers Git's question for a GitHub sign-in with the token of the job. The
/// empty value sets the sign-ins of this computer aside. Other hosts get nothing.
const SIGN_IN: [&str; 4] = [
    "-c",
    "credential.https://github.com.helper=",
    "-c",
    r#"credential.https://github.com.helper=!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$MERGEYARD_JOB_TOKEN"; }; f"#,
];

/// Git with the user's own settings and GitHub access, but never a question.
async fn user_git(job: &Path, args: &[&str]) -> Result<Reply, String> {
    git_as(job, None, args).await
}
/// The same, but a token replaces the user's own access to GitHub.
async fn git_as(job: &Path, token: Option<&str>, args: &[&str]) -> Result<Reply, String> {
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
        .args(token.map_or(&[][..], |_| &SIGN_IN[..]))
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ASKPASS", "/usr/bin/false")
        .env("SSH_ASKPASS_REQUIRE", "never")
        .env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes")
        .env("GIT_LFS_SKIP_SMUDGE", "1");
    // Other users of this computer can read arguments, but not this.
    if let Some(token) = token {
        run.env("MERGEYARD_JOB_TOKEN", token);
    }
    follow(run, b"", 1800, &mut |_| Ok(())).await
}
/// Gets the commit into the project's one copy on this computer, and from there
/// into a repository of the job. Objects are linked, so this is quick and small.
/// A worktree would share branches, stashes and settings between running jobs.
async fn checkout(
    job: &Path,
    repo: &str,
    commit: &str,
    mut token: Option<&str>,
) -> Result<(), String> {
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
    let branches = [
        "--git-dir",
        cache,
        "fetch",
        "-q",
        "--prune",
        "--no-tags",
        &url,
        "+refs/heads/*:refs/heads/*",
    ];
    let mut fetched = git_as(job, token, &branches).await?;
    // The person's own access may reach what the token does not.
    if fetched.code != 0 && token.take().is_some() {
        fetched = user_git(job, &branches).await?;
    }
    // A merged or replaced commit is no longer on a branch.
    if fetched.code == 0 && user_git(job, &known).await?.code != 0 {
        let args = ["--git-dir", cache, "fetch", "-q", "--no-tags", &url, commit];
        git_as(job, token, &args).await?;
    }
    if user_git(job, &known).await?.code != 0 {
        if fetched.code == 0 {
            return Err(format!("GitHub no longer has commit {commit}."));
        }
        return Err(format!(
            "Git on this computer cannot read {repo}. Give MergeYard access under Integrations → GitHub, run “gh auth login” there with an account that has access, or check its network. {}",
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
        // The agent can fetch. The application delivers the change.
        &["-C", source, "remote", "set-url", "origin", &url],
        &[
            "-C",
            source,
            "remote",
            "set-url",
            "--push",
            "origin",
            "mergeyard-delivers-the-change",
        ],
        &["-C", source, "checkout", "-q", "--detach", commit],
    ] {
        let done = user_git(job, args).await?;
        if done.code != 0 {
            return Err(format!("Cannot prepare the source. {}", done.out.trim()));
        }
    }
    Ok(())
}

/// `changes` are the edits of earlier steps. Without a project the folder is empty.
async fn open(
    job: &Path,
    repo: &str,
    commit: &str,
    token: Option<&str>,
    changes: &[u8],
    collect: bool,
) -> Result<(), String> {
    let failed = |_| "Cannot create the job folder. Check the free disk space.".to_owned();
    if job.exists() {
        return Err("The job folder already exists.".into());
    }
    for name in ["source", "tmp"] {
        private(&job.join(name)).map_err(failed)?;
    }
    if commit.is_empty() {
        return Ok(());
    }
    checkout(job, repo, commit, token).await?;
    let edits: Vec<Edit> = if changes.is_empty() {
        Vec::new()
    } else {
        serde_json::from_slice(changes).map_err(|_| "Invalid change")?
    };
    let bare = job.join("base.git");
    private(&bare).map_err(failed)?;
    git(job, None, &["init", "-q"], b"").await?;
    // Changing an attribute alone does not make a file modified.
    git(job, None, &["config", "core.trustctime", "false"], b"").await?;
    git(job, None, &["config", "core.checkStat", "minimal"], b"").await?;
    for edit in &edits {
        apply(job, edit).await?;
    }
    if collect {
        // Files ignored by .gitignore can still be tracked upstream.
        git(job, None, &["add", "--all", "--force", "--", "."], b"").await?;
    }
    if !edits.is_empty() {
        let source = job.join("source");
        let source = source.to_str().ok_or("Invalid work folder")?;
        for args in [
            &["-C", source, "add", "-A", "-f", "."][..],
            &[
                "-C",
                source,
                "-c",
                "user.name=MergeYard",
                "-c",
                "user.email=agent@mergeyard.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "Changes of earlier steps",
            ],
        ] {
            let done = user_git(job, args).await?;
            if done.code != 0 {
                return Err(format!("Cannot prepare the source. {}", done.out.trim()));
            }
        }
    }
    Ok(())
}

/// Where a saved change goes. No directory on the way may be a link.
fn target(source: &Path, name: &str) -> Result<PathBuf, String> {
    if !safe_path(name) {
        return Err(format!("Invalid path in the saved change: {name}"));
    }
    let mut path = source.to_owned();
    let mut parts = name.split('/').peekable();
    while let Some(part) = parts.next() {
        path.push(part);
        let last = parts.peek().is_none();
        if let Ok(info) = path.symlink_metadata()
            && (info.is_symlink() || info.is_file() != last)
        {
            return Err(format!("A saved change no longer applies: {name}"));
        }
    }
    Ok(path)
}
async fn apply(job: &Path, edit: &Edit) -> Result<(), String> {
    let name = edit.path();
    let path = target(&job.join("source"), name)?;
    let stale = || format!("A saved change no longer applies: {name}");
    match edit {
        Edit::Text(edit) => {
            let old = fs::read_to_string(&path).map_err(|_| stale())?;
            let new = replaced(&old, edit).ok_or_else(stale)?;
            fs::write(&path, new).map_err(|_| stale())
        }
        Edit::File(edit) => {
            let current = if path.exists() {
                // The attributes of the checkout decide the stored line endings.
                let args = [
                    "hash-object",
                    &format!("--path={name}"),
                    "--",
                    path.to_str().ok_or_else(stale)?,
                ];
                Some(text(git(job, None, &args, b"").await?))
            } else {
                None
            };
            if current != edit.base {
                return Err(stale());
            }
            let Some(content) = edit.bytes()? else {
                return fs::remove_file(&path).map_err(|_| stale());
            };
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).map_err(|_| stale())?;
            }
            fs::write(&path, content).map_err(|_| stale())?;
            let mode = if edit.mode == "100755" { 0o755 } else { 0o644 };
            fs::set_permissions(&path, fs::Permissions::from_mode(mode)).map_err(|_| stale())
        }
    }
}
/// One replacement of an earlier version, whatever the line endings are.
fn replaced(old: &str, edit: &TextEdit) -> Option<String> {
    let hash = ring::digest::digest(&ring::digest::SHA256, old.replace("\r\n", "\n").as_bytes());
    let hash: String = hash.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    if hash != edit.source || edit.before.is_empty() {
        return None;
    }
    let (mut before, mut after) = (edit.before.clone(), edit.after.clone());
    if !old.contains(&before) {
        let ending = if old.contains("\r\n") { "\r\n" } else { "\n" };
        let convert = |text: &str| text.replace("\r\n", "\n").replace('\n', ending);
        (before, after) = (convert(&before), convert(&after));
    }
    (old.matches(&before).count() == 1).then(|| old.replacen(&before, &after, 1))
}

/// The changed files, or the reason why they cannot be submitted.
async fn collect(job: &Path) -> Result<Vec<FileEdit>, String> {
    const LARGE: &str = "The change exceeds 8 MB. Remove generated files or ignore them.";
    let source = job.join("source");
    // Look at names and sizes first. Nothing large is read or hashed.
    let mut raw = git(
        job,
        None,
        &["diff-files", "--name-only", "--no-renames", "-z"],
        b"",
    )
    .await?;
    raw.extend(
        git(
            job,
            None,
            &["ls-files", "--others", "--exclude-standard", "-z"],
            b"",
        )
        .await?,
    );
    let touched = String::from_utf8(raw)
        .map_err(|_| "A file name is not valid UTF-8 text.")?
        .split_terminator('\0')
        .map(str::to_owned)
        .collect::<BTreeSet<_>>();
    if touched.len() > 5000 {
        return Err(format!(
            "More than {MAX_FILES} changed files. Remove generated files or ignore them."
        ));
    }
    let mut total = 0;
    for name in &touched {
        if name.ends_with('/') {
            return Err(format!(
                "Nested Git repositories cannot be submitted: {name}"
            ));
        }
        let Ok(info) = source.join(name).symlink_metadata() else {
            continue;
        };
        if info.is_symlink() {
            return Err(format!("Symbolic links cannot be submitted: {name}"));
        }
        if !info.is_file() && !info.is_dir() {
            return Err(format!("Only regular files can be submitted: {name}"));
        }
        total += if info.is_file() { info.len() } else { 0 };
        // Untouched files can appear here when only their timestamp moved.
        if total > 4 * MAX_BYTES as u64 {
            return Err(LARGE.into());
        }
    }
    // Work on a copy so a rejected submission leaves the baseline intact.
    let index = job.join("base.git/submit.index");
    fs::copy(job.join("base.git/index"), &index).map_err(|_| "Cannot read the change")?;
    let base = text(git(job, None, &["write-tree"], b"").await?);
    if !touched.is_empty() {
        let names = touched
            .iter()
            .flat_map(|n| n.bytes().chain([0]))
            .collect::<Vec<_>>();
        let args = [
            "update-index",
            "--add",
            "--remove",
            "--replace",
            "-z",
            "--stdin",
        ];
        git(job, Some(&index), &args, &names).await?;
    }
    let args = [
        "diff-index",
        "--cached",
        "--raw",
        "--no-renames",
        "--no-abbrev",
        "-z",
        &base,
    ];
    let raw = git(job, Some(&index), &args, b"").await?;
    let raw = String::from_utf8(raw).map_err(|_| "A file name is not valid UTF-8 text.")?;
    let fields = raw.split_terminator('\0').collect::<Vec<_>>();
    if fields.len() / 2 > MAX_FILES {
        return Err(format!(
            "{} changed files exceed the limit of {MAX_FILES}. Remove generated files or ignore them.",
            fields.len() / 2
        ));
    }
    let (mut files, mut size, mut shown) = (Vec::new(), 0, 0);
    for row in fields.chunks_exact(2) {
        let meta = row[0]
            .trim_start_matches(':')
            .split(' ')
            .collect::<Vec<_>>();
        let (&[old_mode, new_mode, old, new, _], path) = (meta.as_slice(), row[1]) else {
            return Err("Cannot read the change".into());
        };
        if !safe_path(path) {
            return Err(format!("This file name cannot be submitted: {path:?}"));
        }
        if [old_mode, new_mode].contains(&"160000") {
            return Err(format!("Submodules cannot be changed: {path}"));
        }
        if [old_mode, new_mode].contains(&"120000") {
            return Err(format!("Symbolic links cannot be submitted: {path}"));
        }
        let blob = async |id: &str| git(job, None, &["cat-file", "blob", id], b"").await;
        let content = if new_mode == "000000" {
            None
        } else {
            let data = blob(new).await?;
            size += data.len();
            if size > MAX_BYTES {
                return Err(LARGE.into());
            }
            if blob_id(&data) != new {
                return Err(format!("Could not read a changed file: {path}"));
            }
            Some(STANDARD.encode(data))
        };
        let base = (!old.bytes().all(|b| b == b'0')).then(|| old.to_owned());
        // Previous text is only shown for review.
        let mut before = None;
        if base.is_some() {
            let length = text(git(job, None, &["cat-file", "-s", old], b"").await?)
                .parse::<usize>()
                .unwrap_or(usize::MAX);
            if length <= 512 * 1024 && shown + length <= MAX_BYTES / 2 {
                shown += length;
                before = Some(STANDARD.encode(blob(old).await?));
            }
        }
        files.push(FileEdit {
            actor: None,
            path: path.into(),
            mode: new_mode.into(),
            base,
            content,
            before,
        });
    }
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_token_of_a_job_signs_in_to_github_and_nowhere_else() {
        let ask = |host: &str| {
            let mut git = std::process::Command::new("git")
                // Stands for the sign-in of the person who owns the computer.
                .args(["-c", "credential.helper=!echo password=own; :"])
                .args(SIGN_IN)
                .args(["credential", "fill"])
                .env("MERGEYARD_JOB_TOKEN", "job")
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .env("GIT_TERMINAL_PROMPT", "0")
                .env("GIT_ASKPASS", "/usr/bin/false")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let wanted = format!("protocol=https\nhost={host}\nusername=me\n\n");
            std::io::Write::write_all(&mut git.stdin.take().unwrap(), wanted.as_bytes()).unwrap();
            String::from_utf8(git.wait_with_output().unwrap().stdout).unwrap()
        };
        assert!(ask("github.com").contains("password=job\n"));
        assert!(ask("example.invalid").contains("password=own\n"));
    }
}
