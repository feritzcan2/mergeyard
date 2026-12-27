//! Runs a job in its own folder on this computer, with the rights of the user
//! who connected it. The folder keeps jobs apart. It is not a security boundary.
use super::{Line, Op, Place, REFUSED, Reply, TIMEOUT, clone, place::Here};
use std::{
    collections::BTreeSet,
    env, fs, io,
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::Command,
};

const MAX_LINE: usize = 8 * 1024 * 1024;
const TAIL: usize = 64 * 1024;

static GROUPS: Mutex<BTreeSet<u32>> = Mutex::new(BTreeSet::new());

fn folder(here: &Here, key: &str) -> Result<PathBuf, String> {
    if key.is_empty() || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err("Invalid job".into());
    }
    Ok(here.jobs.join(key))
}
pub(super) fn private(path: &Path) -> io::Result<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)
}

/// Jobs run in groups of their own and would outlive this program.
pub(super) fn stop() {
    for group in GROUPS.lock().unwrap().iter() {
        end(*group);
    }
}

pub(super) async fn run(here: &Here, op: Op, line: Line<'_>) -> Result<Reply, String> {
    match op {
        Op::Check => check(here).await,
        Op::Open {
            key,
            repo,
            commit,
            pass,
        } => {
            let job = folder(here, &key)?;
            match open(here, &job, &repo, &commit, pass).await {
                Ok(()) => Ok(Reply::default()),
                Err(reason) => Ok(Reply {
                    code: REFUSED,
                    out: reason,
                    ..Reply::default()
                }),
            }
        }
        Op::Give { key, name, text } => give(&folder(here, &key)?, &name, &text),
        Op::Shell {
            key,
            script,
            seconds,
        } => shell(&folder(here, &key)?, &script, seconds, line).await,
        Op::Claude { key, turn } => claude(here, &folder(here, &key)?, turn, line).await,
        Op::Close { key } => {
            let job = folder(here, &key)?;
            forget(&job).await;
            tokio::task::spawn_blocking(move || remove(&job))
                .await
                .map_err(|_| "Cleanup stopped")??;
            Ok(Reply::default())
        }
    }
}

/// Without a project the folder is empty.
async fn open(
    here: &Here,
    job: &Path,
    repo: &str,
    commit: &str,
    pass: Option<Box<super::Pass>>,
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
    if let Some(pass) = pass {
        super::access::keep(job, repo, *pass, &here.server)
            .await
            .map_err(failed)?;
    }
    clone::checkout(&here.base.join("repos"), job, repo, commit).await
}

/// Next to the source and not in it, where a commit could pick the file up.
fn give(job: &Path, name: &str, text: &str) -> Result<Reply, String> {
    let plain = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.');
    if name.is_empty() || name.starts_with('.') || !name.bytes().all(plain) {
        return Err("Invalid file name".into());
    }
    let folder = job.join("given");
    private(&folder)
        .and_then(|()| fs::write(folder.join(name), text))
        .map_err(|_| "Cannot write a file for the agent. Check the free disk space.")?;
    Ok(Reply {
        out: folder.display().to_string(),
        ..Reply::default()
    })
}

/// Claude Code keeps every conversation. The server has its own record, and the
/// user's list of conversations should not fill up with jobs.
async fn forget(job: &Path) {
    let Ok(source) = job.join("source").canonicalize() else {
        return;
    };
    let values = environment().await;
    let value = |name: &str| values.iter().find(|(k, _)| k == name).map(|(_, v)| v);
    let home = match value("CLAUDE_CONFIG_DIR") {
        Some(dir) => PathBuf::from(dir),
        None => PathBuf::from(value("HOME").map_or("", |v| v)).join(".claude"),
    };
    let name = source
        .to_string_lossy()
        .replace(|c: char| !c.is_ascii_alphanumeric(), "-");
    let _ = fs::remove_dir_all(home.join("projects").join(name));
}

pub(super) fn remove(job: &Path) -> Result<(), String> {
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

type Values = Arc<Vec<(String, String)>>;
static VALUES: tokio::sync::Mutex<Option<Values>> = tokio::sync::Mutex::const_new(None);

/// The environment of the jobs, read for the first one.
async fn environment() -> Values {
    let mut kept = VALUES.lock().await;
    if let Some(values) = &*kept {
        return values.clone();
    }
    let values = Arc::new(terminal().await);
    *kept = Some(values.clone());
    values
}
/// The same with the place of a program that the job needs. It can have been
/// installed after the first job, so a missing one is worth another look.
async fn environment_with(program: &str) -> (Values, Option<PathBuf>) {
    let values = environment().await;
    if let Some(file) = find(&values, program) {
        return (values, Some(file));
    }
    let fresh = Arc::new(terminal().await);
    let Some(file) = find(&fresh, program) else {
        // A shell that did not answer must not replace what works.
        return (values, None);
    };
    *VALUES.lock().await = Some(fresh.clone());
    (fresh, Some(file))
}
/// The user's own environment, as a new terminal has it. A desktop app starts
/// without it and would not find installed tools.
async fn terminal() -> Vec<(String, String)> {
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
        eprintln!(
            "The login shell did not report its environment. Jobs use the one of this program."
        );
        values = env::vars().collect();
    }
    // The server's own settings stay out of a job.
    values.retain(|(key, _)| {
        !key.starts_with("MERGEYARD_")
            && !matches!(key.as_str(), "CLAUDECODE" | "PWD" | "OLDPWD" | "SHLVL")
    });
    values
}
/// The search uses the user's PATH, not the one of this process.
pub(super) async fn installed(program: &str) -> Option<PathBuf> {
    find(&environment().await, program)
}
fn find(values: &[(String, String)], program: &str) -> Option<PathBuf> {
    env::split_paths(search(values))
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
/// A program with the environment of this computer's user.
pub(super) async fn plain(program: &str, job: &Path) -> Command {
    start(program, job).await.0
}
async fn start(program: &str, job: &Path) -> (Command, Values) {
    let (values, file) = environment_with(program).await;
    let mut command = Command::new(file.unwrap_or_else(|| program.into()));
    command
        .env_clear()
        .envs(values.iter().map(|(k, v)| (k, v)))
        .env("TMPDIR", job.join("tmp"))
        .env("CI", "true")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_PAGER", "cat")
        .env("PAGER", "cat")
        .current_dir(job.join("source"));
    // Without any address Git refuses to commit, and a new server has none. The
    // user's own Git settings come first, and so does the job's account.
    if !values.iter().any(|(key, _)| key == "EMAIL") {
        command.env("EMAIL", "mergeyard@localhost");
    }
    (command, values)
}

/// The same with the job's access to GitHub.
pub(super) async fn command(program: &str, job: &Path) -> Command {
    let (mut command, values) = start(program, job).await;
    super::access::apply(&mut command, job, &values, search(&values)).await;
    command
}

/// As a person writes it, without the name of their home folder.
fn short(path: &Path) -> String {
    match env::var_os("HOME").map(|home| path.strip_prefix(home)) {
        Some(Ok(inside)) => Path::new("~").join(inside),
        _ => path.to_owned(),
    }
    .display()
    .to_string()
}
/// Reads the environment again each time, so it sees what was installed in the
/// meantime. The environment of the jobs is not its business.
async fn check(here: &Here) -> Result<Reply, String> {
    let mut missing = Vec::new();
    let mut found = Vec::new();
    let values = terminal().await;
    if find(&values, "bash").is_none() {
        missing.push("bash");
    }
    for program in ["git", "claude"] {
        let Some(file) = find(&values, program) else {
            missing.push(program);
            continue;
        };
        let mut command = Command::new(file);
        command
            .arg("--version")
            .env_clear()
            .envs(values.iter().map(|(k, v)| (k, v)))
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
    let place = Some(Place {
        way: "Local folder".into(),
        folder: short(&here.base.join("work")),
    });
    Ok(if missing.is_empty() {
        Reply {
            code: 0,
            out: found.join(", "),
            place,
            ..Reply::default()
        }
    } else {
        Reply {
            code: REFUSED,
            out: format!("Install {} on this computer.", missing.join(", ")),
            place,
            ..Reply::default()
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
    use rustix::process::{Pid, Signal, kill_process_group};
    let Some(id) = i32::try_from(group).ok().and_then(Pid::from_raw) else {
        return;
    };
    match kill_process_group(id, Signal::KILL) {
        // It ended by itself. macOS says the second while it is not collected.
        Ok(()) | Err(rustix::io::Errno::SRCH | rustix::io::Errno::PERM) => {}
        Err(e) => eprintln!("Cannot stop the processes of a job: {e}"),
    }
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
pub(super) async fn follow(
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
    Ok(Reply {
        code,
        out,
        ..Reply::default()
    })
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

/// Whether a report at the end of a turn says that nobody is signed in. Every
/// other line has no answer.
fn signed_out(line: &str) -> Option<bool> {
    if !line.contains(r#""result""#) {
        return None;
    }
    serde_json::from_str::<serde_json::Value>(line)
        .ok()
        .filter(|event| event["type"] == "result")
        .map(|event| super::signed_out(&event))
}
/// One turn of the installed Claude Code with all of its own tools and the
/// sign-in of this computer's user.
async fn claude(
    here: &Here,
    job: &Path,
    turn: super::Turn,
    line: Line<'_>,
) -> Result<Reply, String> {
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
        let file = job.join("tools.json");
        fs::write(
            &file,
            super::tools::config(&here.server, &turn.tools).to_string(),
        )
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
    let mut refused = false;
    let mut watch = |text: &str| {
        refused = signed_out(text).unwrap_or(refused);
        line(text)
    };
    let mut reply = follow(run, turn.prompt.as_bytes(), turn.seconds, &mut watch).await?;
    if refused {
        reply.advice = "Run claude there and sign in.".into();
    }
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::{give, signed_out};

    #[test]
    fn a_given_text_stays_whole_and_outside_the_source() {
        let job = std::env::temp_dir().join(format!("mergeyard-give-{}", uuid::Uuid::new_v4()));
        let text = "a line\n".repeat(200_000);
        let folder = give(&job, "result-68.txt", &text).unwrap().out;
        assert_eq!(folder, job.join("given").display().to_string());
        let file = job.join("given/result-68.txt");
        assert_eq!(std::fs::read_to_string(file).unwrap(), text);
        for name in ["", ".git", "../source/a", "a/b", "a b"] {
            assert!(give(&job, name, "").is_err(), "{name}");
        }
        std::fs::remove_dir_all(job).unwrap();
    }

    #[test]
    fn only_a_refused_sign_in_asks_for_one() {
        let report = |failed: bool, status: &str, text: &str| {
            let subtype = if failed { "error" } else { "success" };
            signed_out(&format!(
                r#"{{"type":"result","subtype":"{subtype}","is_error":{failed},"api_error_status":{status},"result":"{text}"}}"#
            ))
        };
        assert_eq!(report(true, "401", "Invalid key"), Some(true));
        assert_eq!(report(true, "null", "Please run /login"), Some(true));
        assert_eq!(report(true, "529", "Overloaded"), Some(false));
        // A page of the project can have this name.
        assert_eq!(report(false, "null", "I fixed /login"), Some(false));
        assert_eq!(
            signed_out(r#"{"type":"assistant","result":"/login"}"#),
            None
        );
        assert_eq!(signed_out("no JSON"), None);
    }
}
