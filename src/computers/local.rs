//! Runs a job in its own folder on this computer, with the rights of the user
//! who connected it. The folder keeps jobs apart. It is not a security boundary.
use super::system::{self, find, shell_values};
use super::{
    Line, Op, Place, REFUSED, Reply, TIMEOUT, agents, clone, github_cli, group,
    place::Here,
    ways::{Values, Way},
};
use std::{
    env, fs,
    io::{self, Write},
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::mpsc,
};

pub(super) const ID: &str = "folder";
const MAX_LINE: usize = 8 * 1024 * 1024;
const TAIL: usize = 64 * 1024;

fn folder(here: &Here, key: &str) -> Result<PathBuf, String> {
    if key.is_empty() || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err("Invalid job".into());
    }
    Ok(here.jobs.join(key))
}
pub(super) use super::system::private;
pub(super) async fn run(here: &Here, op: Op, line: Line<'_>) -> Result<Reply, String> {
    match op {
        Op::Check => Ok(look(&[]).await.reply(false)),
        // What a job would find here.
        Op::Try { values, .. } => {
            let own: Vec<_> = values.0.into_iter().collect();
            Ok(look(&own).await.reply(false))
        }
        Op::Open {
            key,
            repo,
            commit,
            branch,
            pass,
            source,
            values,
            ..
        } => {
            let job = folder(here, &key)?;
            let opened = async {
                create(&job, &values)?;
                if let Some(kept) = &here.kept {
                    // Taking the index invalidates this folder until a completed Close.
                    match fs::remove_file(kept.join("index.used")) {
                        Ok(()) => {}
                        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                        Err(e) => return Err(e.to_string()),
                    }
                    match fs::rename(kept.join("index"), kept.join("index.used")) {
                        Ok(()) => {}
                        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                        Err(e) => return Err(e.to_string()),
                    }
                    fs::remove_dir(job.join("source")).map_err(|e| e.to_string())?;
                    system::symlink(kept.join("source"), job.join("source"))
                        .map_err(|e| e.to_string())?;
                    agents::forget(&job, agents::history(&job).await).await;
                }
                match source {
                    _ if commit.is_empty() => Ok(()),
                    Some(source) => {
                        let copies = here.base.join("repos");
                        let branch = branch.as_deref();
                        super::source::checkout(&copies, &job, &repo, &source, &commit, branch)
                            .await
                    }
                    None => open(here, &job, &repo, &commit, branch.as_deref(), pass).await,
                }
            };
            match opened.await {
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
        Op::Agent { key, agent, turn } => {
            agents::run(here, &folder(here, &key)?, &agent, turn, line).await
        }
        Op::Claude { key, turn } => agents::raw(here, &folder(here, &key)?, turn, line).await,
        Op::Look { .. } | Op::Clear { .. } => Ok(Reply::default()),
        Op::Refs { .. } | Op::Folder { .. } => Err("This is not the work of a job.".into()),
        // All jobs here share the environment of the user.
        Op::Refresh { .. } => {
            refresh().await;
            Ok(Reply::default())
        }
        Op::Close { key, completed } => {
            let job = folder(here, &key)?;
            group::settled().await;
            agents::forget(&job, agents::history(&job).await).await;
            if completed && let Some(kept) = &here.kept {
                let _ = clone::keep(&job, kept).await;
            }
            tokio::task::spawn_blocking(move || remove(&job))
                .await
                .map_err(|_| "Cleanup stopped")??;
            Ok(Reply::default())
        }
        Op::SignIn {
            key,
            agent,
            account,
            ..
        } => agents::sign_in(key, &agent, account, line).await,
        Op::Import {
            agent, credential, ..
        } => agents::import(&agent, credential).await,
        Op::Install { agent, .. } if agent == github_cli::ID => {
            github_cli::install(agents::INSTALL_TIME).await
        }
        Op::Install { agent, .. } => agents::install(&agent).await,
        Op::Answer { key, text } => agents::answer(&key, &text),
    }
}

/// What a program of the job gets on top of this computer's environment.
const VALUES_FILE: &str = "values.json";
fn create(job: &Path, values: &Values) -> Result<(), String> {
    if job.exists() {
        return Err("The job folder already exists.".into());
    }
    // Every program of the job starts there.
    system::working_folder(&job.join("source"))?;
    let made = ["source", "tmp"]
        .iter()
        .try_for_each(|name| private(&job.join(name)));
    let saved = made.and_then(|()| {
        if values.is_empty() {
            return Ok(());
        }
        system::secret(&job.join(VALUES_FILE))?.write_all(&serde_json::to_vec(values)?)
    });
    saved.map_err(|_| "Cannot create the job folder. Check the free disk space.".into())
}
fn own(job: &Path) -> Vec<(String, String)> {
    let saved = fs::read(job.join(VALUES_FILE)).ok();
    saved
        .and_then(|text| serde_json::from_slice::<Values>(&text).ok())
        .map(|values| values.0.into_iter().collect())
        .unwrap_or_default()
}
/// Later values replace earlier ones.
fn joined(values: &[(String, String)], own: &[(String, String)]) -> Vec<(String, String)> {
    let mut all = values.to_vec();
    all.retain(|(name, _)| {
        !own.iter()
            .any(|(other, _)| system::matches_key(other, name))
    });
    all.extend_from_slice(own);
    all
}

/// The code of a project on GitHub.
async fn open(
    here: &Here,
    job: &Path,
    repo: &str,
    commit: &str,
    branch: Option<&str>,
    pass: Option<Box<super::Pass>>,
) -> Result<(), String> {
    let failed = |_| "Cannot create the job folder. Check the free disk space.".to_owned();
    if let Some(pass) = pass {
        super::access::keep(job, repo, *pass, &here.server)
            .await
            .map_err(failed)?;
    }
    clone::checkout(&here.base.join("repos"), job, repo, commit, branch).await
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

pub(super) fn remove(job: &Path) -> Result<(), String> {
    for _ in 0..5 {
        match fs::remove_dir_all(job) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            // Tools such as Go make their caches read-only.
            Err(_) => {
                system::writable(job);
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    Err(format!("Cannot remove the job folder {}.", job.display()))
}

type Environment = Arc<Vec<(String, String)>>;
static VALUES: tokio::sync::Mutex<Option<Environment>> = tokio::sync::Mutex::const_new(None);

/// The environment of the jobs, read for the first one.
pub(super) async fn environment() -> Environment {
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
async fn environment_with(program: &str) -> (Environment, Option<PathBuf>) {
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
/// A shell that does not answer must not replace what works.
async fn refresh() {
    if let Some(mut fresh) = shell_values().await {
        reach_agents(&mut fresh);
        *VALUES.lock().await = Some(Arc::new(fresh));
    }
}
/// The user's own environment, as a new terminal has it. A desktop app starts
/// without it and would not find installed tools.
async fn terminal() -> Vec<(String, String)> {
    if let Some(mut values) = shell_values().await {
        reach_agents(&mut values);
        return values;
    }
    eprintln!("The login shell did not report its environment. Jobs use the one of this program.");
    let mut values = env::vars().collect();
    keep_out(&mut values);
    reach_agents(&mut values);
    values
}
/// The installers of the agents use folders that are often not on the PATH.
/// These come last, so that nothing else changes.
fn reach_agents(values: &mut Vec<(String, String)>) {
    for folder in system::agent_folders(values) {
        let mut all: Vec<_> = env::split_paths(search(values)).collect();
        if !folder.is_dir() || all.contains(&folder) {
            continue;
        }
        all.push(folder);
        let Some(path) = env::join_paths(all)
            .ok()
            .and_then(|path| path.into_string().ok())
        else {
            continue;
        };
        match values
            .iter_mut()
            .find(|(key, _)| system::matches_key(key, "PATH"))
        {
            Some((_, value)) => *value = path,
            None => values.push(("PATH".into(), path)),
        }
    }
}
/// The server's own settings stay out of a job.
pub(super) fn keep_out(values: &mut Vec<(String, String)>) {
    values.retain(|(key, _)| {
        !key.get(.."MERGEYARD_".len())
            .is_some_and(|prefix| system::matches_key(prefix, "MERGEYARD_"))
            && !["CLAUDECODE", "PWD", "OLDPWD", "SHLVL"]
                .iter()
                .any(|name| system::matches_key(key, name))
    });
}
/// The search uses the user's PATH, not the one of this process.
pub(super) async fn installed(program: &str) -> Option<PathBuf> {
    find(&environment().await, program)
}
pub(super) fn search(values: &[(String, String)]) -> &str {
    values
        .iter()
        .find(|(key, _)| system::matches_key(key, "PATH"))
        .map(|(_, value)| value.as_str())
        .unwrap_or(system::DEFAULT_PATH)
}
/// A program with the environment of this computer's user.
pub(super) async fn plain(program: &str, job: &Path) -> Command {
    let (values, file) = resolve(program, job).await;
    start(file.unwrap_or_else(|| program.into()), job, &values)
}
async fn resolve(program: &str, job: &Path) -> (Environment, Option<PathBuf>) {
    let (mut values, mut file) = environment_with(program).await;
    let own = own(job);
    values = agents::overlay(&values, &own).into();
    if !own.is_empty() {
        values = joined(&values, &own).into();
        file = find(&values, program).or(file);
    }
    (values, file)
}
fn start(file: PathBuf, job: &Path, values: &Environment) -> Command {
    let mut command = Command::new(file);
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
    if !values
        .iter()
        .any(|(key, _)| system::matches_key(key, "EMAIL"))
    {
        command.env("EMAIL", "mergeyard@localhost");
    }
    command
}

/// The same with the job's access to GitHub.
pub(super) async fn command(program: &str, job: &Path) -> Command {
    let (values, file) = resolve(program, job).await;
    let mut command = start(file.unwrap_or_else(|| program.into()), job, &values);
    super::access::apply(&mut command, job, &values, search(&values)).await;
    command
}

/// As a person writes it, without the name of their home folder.
fn short(path: &Path) -> String {
    match env::var_os(system::HOME).map(|home| path.strip_prefix(home)) {
        Some(Ok(inside)) => Path::new("~").join(inside),
        _ => path.to_owned(),
    }
    .display()
    .to_string()
}
/// A program outside of any job, as in a new terminal.
fn outside(file: &Path, values: &[(String, String)]) -> Command {
    let mut command = Command::new(file);
    command
        .env_clear()
        .envs(values.iter().map(|(k, v)| (k, v)))
        .current_dir("/");
    command
}
pub(super) async fn program(name: &str) -> Option<Command> {
    let values = terminal().await;
    find(&values, name).map(|file| outside(&file, &values))
}
/// A program that MergeYard itself uses here, with the environment that the
/// jobs have as well.
pub(super) async fn tool(name: &str) -> Option<(PathBuf, Environment)> {
    let (values, file) = environment_with(name).await;
    file.map(|file| (file, values))
}
pub(super) fn place(here: &Here) -> Place {
    Place {
        way: way().name,
        folder: short(&here.base.join("work")),
    }
}
pub(super) fn way() -> Way {
    Way {
        id: ID.into(),
        name: "Local folder".into(),
        title: "Directly on the computer".into(),
        about: "Jobs run with the account of this computer's user. They have its tools, files and network.".into(),
        outside: true,
        ..Way::default()
    }
}
/// The programs that a job needs.
pub(super) struct Found {
    missing: Vec<&'static str>,
    versions: Vec<String>,
    agents: Vec<agents::Installed>,
    pub github_cli: bool,
}
impl Found {
    /// Jobs of this computer can have their agents elsewhere.
    pub fn reply(self, elsewhere: bool) -> Reply {
        let mut missing = self.missing;
        // One agent is enough. Work for another one says what it waits for.
        if self.agents.is_empty() && !elsewhere {
            missing.push("claude or codex");
        }
        let (code, out) = if missing.is_empty() {
            (0, self.versions.join(", "))
        } else {
            let names = missing.join(", ");
            (REFUSED, format!("Install {names} on this computer."))
        };
        Reply {
            code,
            out,
            agents: Some(self.agents),
            ..Reply::default()
        }
    }
}
/// Reads the environment again each time, so it sees what was installed in the
/// meantime. The environment of the jobs is not its business.
pub(super) async fn look(own: &[(String, String)]) -> Found {
    let mut missing = Vec::new();
    let mut found = Vec::new();
    let mut installed = Vec::new();
    let values = joined(&agents::overlay(&terminal().await, own), own);
    if find(&values, "bash").is_none() {
        missing.push(system::BASH);
    }
    let programs = agents::PROGRAMS.map(|(id, program)| (Some(id), program));
    for (agent, program) in [(None, "git")].into_iter().chain(programs) {
        let Some(file) = find(&values, program) else {
            if agent.is_none() {
                missing.push(program);
            }
            continue;
        };
        let plain = || outside(&file, &values);
        let mut command = plain();
        command
            .arg("--version")
            .stdin(Stdio::null())
            .kill_on_drop(true);
        match tokio::time::timeout(Duration::from_secs(20), command.output()).await {
            Ok(Ok(out)) if out.status.success() => {
                let text = String::from_utf8_lossy(&out.stdout);
                let version = text.lines().next().unwrap_or_default().to_owned();
                found.push(version.clone());
                if let Some(id) = agent {
                    installed.push(agents::look(id, version, plain()).await);
                }
            }
            _ if agent.is_none() => missing.push(program),
            _ => {}
        }
    }
    Found {
        missing,
        versions: found,
        agents: installed,
        github_cli: find(&values, github_cli::PROGRAM).is_some(),
    }
}

pub(super) async fn tail(mut pipe: impl AsyncRead + Unpin) -> String {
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
/// Hands over each output line. Very long lines are skipped, or end the work
/// where every line counts.
async fn lines(
    mut pipe: impl AsyncRead + Unpin,
    strict: bool,
    line: Line<'_>,
) -> Result<(), String> {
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
            if skip && strict {
                return Err("The agent sent a message that is too long to read.".into());
            }
            if part.ends_with(b"\n") {
                if !skip {
                    line(String::from_utf8_lossy(&kept).trim_end_matches(['\r', '\n']))?;
                }
                kept.clear();
                skip = false;
            }
        }
        if len == 0 {
            if !kept.is_empty() && !skip {
                line(String::from_utf8_lossy(&kept).trim_end_matches(['\r', '\n']))?;
            }
            return Ok(());
        }
    }
}
/// The exit status and the end of stderr.
pub(super) async fn follow(
    command: Command,
    input: &[u8],
    seconds: u64,
    line: Line<'_>,
) -> Result<Reply, String> {
    let (sender, queue) = mpsc::unbounded_channel();
    let _ = sender.send(input.to_vec());
    drop(sender);
    run_with(command, queue, seconds, false, line).await
}
/// The same for a program that gets more input while it runs. The input ends
/// when nobody can send any more. A line that is too long is an error.
pub(super) async fn feed(
    command: Command,
    input: mpsc::UnboundedReceiver<Vec<u8>>,
    seconds: u64,
    line: Line<'_>,
) -> Result<Reply, String> {
    run_with(command, input, seconds, true, line).await
}
async fn run_with(
    mut command: Command,
    mut input: mpsc::UnboundedReceiver<Vec<u8>>,
    seconds: u64,
    strict: bool,
    line: Line<'_>,
) -> Result<Reply, String> {
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let (mut child, group) = group::Group::start(&mut command).map_err(|e| {
        let run = command.as_std();
        // A folder that is gone gives the same error as a missing program.
        if e.kind() == std::io::ErrorKind::NotFound
            && run.get_current_dir().is_none_or(Path::exists)
        {
            let program = run.get_program().to_string_lossy();
            format!("Cannot find {program}. Install it on the computer that runs this work.")
        } else {
            format!("Cannot start the program: {e}")
        }
    })?;
    let mut stdin = child.stdin.take().unwrap();
    let out = child.stdout.take().unwrap();
    let mut err = tokio::spawn(tail(child.stderr.take().unwrap()));
    let work = async {
        let group = &group;
        let mut write = Box::pin(async move {
            // A script may end without reading everything.
            let mut read = true;
            while let Some(part) = input.recv().await {
                if stdin.write_all(&part).await.is_err() || stdin.flush().await.is_err() {
                    read = false;
                    break;
                }
            }
            if strict {
                // It can end now, and its commands could outlive it.
                group.note().await;
            }
            drop(stdin);
            if strict && !read {
                // Usually it is about to end and says why.
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
            read
        });
        let read = lines(out, strict, line);
        tokio::pin!(read);
        let mut written = false;
        let status = loop {
            tokio::select! {
                read = &mut write, if !written => {
                    if strict && !read {
                        return Err("The agent does not read its messages any more.".to_owned());
                    }
                    written = true;
                }
                done = &mut read => {
                    done?;
                    // It says nothing more, so it needs no more input.
                    break None;
                }
                status = child.wait() => {
                    // A service left in the background can hold the output open.
                    if let Ok(done) = tokio::time::timeout(Duration::from_secs(2), &mut read).await {
                        done?;
                    }
                    break Some(status);
                }
            }
        };
        if status.is_none() && strict && !written {
            group.note().await;
        }
        drop(write);
        let status = match status {
            Some(status) => status,
            // An agent that says nothing more has nothing left to do.
            None if strict => tokio::time::timeout(Duration::from_secs(5), child.wait())
                .await
                .unwrap_or_else(|late| Err(late.into())),
            None => child.wait().await,
        };
        Ok::<_, String>(status.ok().and_then(|s| s.code()).unwrap_or(137))
    };
    let code = match tokio::time::timeout(Duration::from_secs(seconds), work).await {
        Ok(code) => code?,
        Err(_) => TIMEOUT,
    };
    group.end().await;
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
    let (values, bash) = resolve("bash", job).await;
    let bash = bash.ok_or_else(|| format!("Install {} on this computer.", system::BASH))?;
    let mut run = start(bash, job, &values);
    super::access::apply(&mut run, job, &values, search(&values)).await;
    // One stream keeps errors next to the output they belong to.
    run.args([
        "-c",
        r#"exec 2>&1; exec "$BASH" -eo pipefail "$0" </dev/null"#,
    ])
    .arg(system::shell_path(&file));
    follow(run, b"", seconds, line).await
}

#[cfg(all(test, unix))]
mod tests {
    use super::{
        feed, give,
        system::{self, without_terminal},
    };
    use std::time::Duration;
    use tokio::{process::Command, sync::mpsc};

    fn shell(script: &str) -> Command {
        let mut command = Command::new("/bin/bash");
        command.args(["-c", script]);
        command
    }

    #[tokio::test]
    async fn the_login_shell_has_a_session_of_its_own() {
        let mut run = shell("sleep 20");
        without_terminal(run.kill_on_drop(true));
        let child = run.spawn().unwrap();
        let id = rustix::process::Pid::from_raw(child.id().unwrap() as i32);
        assert_eq!(rustix::process::getsid(id).ok(), id);
    }

    #[tokio::test]
    async fn a_program_can_close_its_output_before_it_ends() {
        let (sender, input) = mpsc::unbounded_channel();
        let run = shell("exec >&-; sleep 0.25; exit 7");
        let reply = feed(run, input, 10, &mut |_| Ok(())).await.unwrap();
        assert_eq!(reply.code, 7);
        drop(sender);
    }

    #[tokio::test]
    async fn a_program_that_reads_nothing_more_ends_the_work() {
        let (sender, input) = mpsc::unbounded_channel();
        sender.send(vec![b'a'; 1 << 20]).unwrap();
        let run = shell("exec <&-; sleep 20");
        let end = feed(run, input, 15, &mut |_| Ok(())).await;
        assert!(end.unwrap_err().contains("does not read"));
    }

    #[tokio::test]
    async fn a_program_that_only_stays_alive_ends_soon() {
        let (sender, input) = mpsc::unbounded_channel();
        sender.send(vec![b'a'; 1 << 20]).unwrap();
        let run = shell("exec <&-; sleep 0.4; exec >&-; sleep 20");
        let reply = feed(run, input, 15, &mut |_| Ok(())).await.unwrap();
        assert_eq!(reply.code, 137);
    }

    #[tokio::test]
    async fn a_message_that_is_too_long_ends_the_work() {
        let (_sender, input) = mpsc::unbounded_channel();
        let run = shell("head -c 9000000 /dev/zero | tr '\\0' a; sleep 20");
        let end = feed(run, input, 15, &mut |_| Ok(())).await;
        assert!(end.unwrap_err().contains("too long"));
    }

    #[tokio::test]
    async fn a_command_in_a_group_of_its_own_ends_with_the_job() {
        let (_sender, input) = mpsc::unbounded_channel();
        // Job control gives the command its own group.
        let run = shell("set -m; sleep 30 & echo $!; wait");
        let mut pid = 0;
        let stopped = feed(run, input, 10, &mut |line| {
            pid = line.parse::<u32>().unwrap();
            Err("Stop".into())
        })
        .await;
        assert!(stopped.is_err());
        let alive = || {
            let ps = std::process::Command::new("ps")
                .args(["-o", "stat=", "-p", &pid.to_string()])
                .output()
                .unwrap();
            let state = String::from_utf8_lossy(&ps.stdout).trim().to_owned();
            !state.is_empty() && !state.starts_with('Z')
        };
        for _ in 0..40 {
            if !alive() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(!alive());
    }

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

    #[tokio::test]
    async fn a_failed_keep_still_removes_the_job_folder() {
        use super::{Here, Op, clone, folder, fs, private, run};
        let root = std::env::temp_dir().join(format!("mergeyard-close-{}", uuid::Uuid::new_v4()));
        let kept = root.join("kept");
        let source = kept.join("source");
        let here = Here {
            base: root.clone(),
            jobs: root.join("jobs"),
            kept: Some(kept.clone()),
            server: String::new(),
            name: "test".into(),
            limits: Default::default(),
        };
        let job = folder(&here, "one").unwrap();
        private(&job).unwrap();
        private(&source).unwrap();
        system::symlink(&source, job.join("source")).unwrap();
        fs::write(source.join("file"), "source").unwrap();
        for args in [&["init", "-q", "--template="][..], &["add", "file"][..]] {
            assert!(
                std::process::Command::new("git")
                    .args(["-c", "core.hooksPath=/dev/null"])
                    .arg("-C")
                    .arg(&source)
                    .args(args)
                    .status()
                    .unwrap()
                    .success()
            );
        }
        // Make writing the index fail without filling the disk.
        private(&kept.join("index.new")).unwrap();
        assert!(clone::keep(&job, &kept).await.is_err());
        let closed = run(
            &here,
            Op::Close {
                key: "one".into(),
                completed: true,
            },
            &mut |_| Ok(()),
        )
        .await;
        assert_eq!(closed.unwrap().code, 0);
        assert!(!job.exists());
        assert!(!kept.join("index").exists());
        assert_eq!(fs::read_to_string(source.join("file")).unwrap(), "source");
        fs::remove_dir_all(root).unwrap();
    }
}
