//! Automatic updates of a server on Linux, a Mac or Windows. The page shows a new release at once.
//! It is installed at the first moment without work.
//!
//! The new program first proves on a copy of the database that it works. Then
//! this one takes no more work, finishes, saves the database, switches the link
//! to the new program and ends. systemd starts the new one. Until that one
//! accepts work, every failure leads back to the earlier program and database.
//! After that nothing is ever taken back, because the new one may have sent
//! something that the earlier database does not know.
//!
//! `update/` in the data folder keeps where this stands. The name of the record
//! is the state, so a step is one rename and needs no free space.
use crate::{maintenance, platform, platform::BUILD, service, store::Store};
use axum::{extract::State, http::StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
#[cfg(target_os = "linux")]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, symlink};
use std::{
    env,
    fs::{self, File},
    io::{self, Write},
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::{io::AsyncWriteExt, process::Command, time::sleep};

#[cfg(target_os = "macos")]
pub mod mac;
#[cfg(windows)]
pub mod windows;

const UNITS: [&str; 2] = [service::SERVER, service::COMPUTER];
const RELEASES: &str = "https://github.com/feritzcan2/mergeyard/releases/latest/download";
const EVERY: Duration = Duration::from_secs(5 * 60);
/// Someone may still read or write on the page this long after an action.
const QUIET: Duration = Duration::from_secs(5 * 60);
/// Long enough to convert a large database. Then it counts as failed.
const START: Duration = Duration::from_secs(15 * 60);
/// Tells systemd to start the service again. The unit names it as well.
#[cfg(target_os = "linux")]
pub const RESTART: u8 = 75;

/// The switch is prepared.
const SWITCHING: &str = "switching";
/// The new program was started and does not accept work yet.
const STARTED: &str = "started";
/// The earlier program and database are being put back.
const RETURNING: &str = "returning";
const FAILED: &str = "failed";
const LAST: &str = "last";
/// The switch could not be made. It is tried again after an hour.
const PUT_OFF: &str = "put-off";
const SAVED: &str = "before.db";

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
struct Release {
    /// Of the archive.
    digest: String,
    build: String,
    /// The digest of the program in it.
    program: String,
    /// The digests of the services' definitions in it.
    units: Vec<Option<String>>,
}
impl Release {
    /// It also changes the services themselves, which only the installer does.
    fn manual(&self) -> bool {
        if cfg!(any(target_os = "macos", windows)) {
            return false;
        }
        self.units != UNITS.map(|unit| service::unit(unit).map(|file| digest(&file)))
    }
}
#[derive(Deserialize, Serialize)]
struct Switch {
    from: String,
    to: String,
    /// The digest of the saved database.
    data: String,
}

static FOUND: Mutex<Option<Release>> = Mutex::new(None);
/// A newer build while automatic updates are off. Nothing of it is here.
#[cfg(target_os = "linux")]
static OFFERED: Mutex<Option<String>> = Mutex::new(None);
static BROKEN: Mutex<Option<String>> = Mutex::new(None);
/// The build that someone wants without the wait after an action.
static ASKED: Mutex<Option<String>> = Mutex::new(None);
/// Whether work may start. One lock decides it, so that nothing slips in
/// between the last look and the end of the server.
struct Gate {
    busy: usize,
    action: Option<Instant>,
    /// An update is about to start. Someone's action on the page ends this.
    held: bool,
    next: Next,
}
enum Next {
    Nothing,
    /// The server ends to install this.
    Update(Release),
    /// Someone stops the server. It must not start again by itself.
    Stop,
}
static GATE: Mutex<Gate> = Mutex::new(Gate {
    busy: 0,
    action: None,
    held: false,
    next: Next::Nothing,
});
fn gate() -> std::sync::MutexGuard<'static, Gate> {
    GATE.lock().unwrap_or_else(|e| e.into_inner())
}

/// Work that an update waits for.
pub struct Busy;
/// Work that belongs to something already admitted.
pub fn busy() -> Busy {
    gate().busy += 1;
    Busy
}
impl Drop for Busy {
    fn drop(&mut self) {
        gate().busy -= 1;
    }
}
/// Asks to start new work. None while an update is about to start.
pub fn enter() -> Option<Busy> {
    let mut gate = gate();
    if gate.held {
        return None;
    }
    gate.busy += 1;
    Some(Busy)
}
/// Someone changes something on the page. The update waits again, unless the
/// server is already ending for it.
pub fn act() -> Option<Busy> {
    let mut gate = gate();
    if matches!(gate.next, Next::Update(_)) {
        return None;
    }
    gate.held = false;
    gate.action = Some(Instant::now());
    gate.busy += 1;
    Some(Busy)
}
/// The five minutes count from the end of an action.
pub fn acted() {
    gate().action = Some(Instant::now());
}
pub fn stop() {
    gate().next = Next::Stop;
}
/// What the page shows.
pub fn status() -> Option<Value> {
    let found = FOUND.lock().unwrap().clone();
    #[cfg(target_os = "macos")]
    if found.is_none() {
        return mac::notice();
    }
    #[cfg(windows)]
    if found.is_none() {
        return windows::notice();
    }
    #[cfg(target_os = "linux")]
    if found.is_none() {
        let build = OFFERED.lock().unwrap().clone()?;
        let command = format!("curl -fsSL {} | bash", address("install.sh"));
        return Some(json!({"build": build, "state": "off", "command": command}));
    }
    let found = found?;
    let state = if BROKEN.lock().unwrap().as_ref() == Some(&found.build) {
        "failed"
    } else if found.manual() {
        "manual"
    } else if asked(&found.build) {
        "asked"
    } else {
        "waiting"
    };
    Some(json!({"build": found.build, "state": state}))
}
fn asked(build: &str) -> bool {
    ASKED.lock().unwrap().as_deref() == Some(build)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Ask {
    build: String,
}
/// Installs the update that the page shows without the wait after an action.
/// It still waits for work that runs.
pub async fn ask(State(app): State<crate::App>, axum::Json(ask): axum::Json<Ask>) -> StatusCode {
    let shown = status().is_some_and(|s| s["build"] == ask.build && s["state"] == "waiting");
    if !shown {
        return StatusCode::CONFLICT;
    }
    if let Ok(paths) = Paths::new() {
        let _ = fs::remove_file(paths.state.join(PUT_OFF));
    }
    *ASKED.lock().unwrap() = Some(ask.build);
    changed(&app.db);
    StatusCode::NO_CONTENT
}
/// The page asks again for what belongs to the server.
pub(crate) fn changed(db: &Store) {
    let _ =
        db.0.lock()
            .unwrap()
            .execute("INSERT INTO events(topic) VALUES('server')", []);
}

// The files.

struct Paths {
    /// The state of the update, in the data folder.
    state: PathBuf,
    database: PathBuf,
    builds: PathBuf,
    /// What the services start.
    link: PathBuf,
}
impl Paths {
    fn new() -> io::Result<Self> {
        let data = platform::home();
        // The Mac and Windows apps keep their programs with the data.
        let (builds, link) = if cfg!(target_os = "linux") {
            let home = PathBuf::from(env::var_os("HOME").ok_or(io::ErrorKind::NotFound)?);
            (
                home.join(".local/lib/mergeyard"),
                home.join(".local/bin/mergeyard"),
            )
        } else {
            (data.join("runtime"), data.join("runtime").join("current"))
        };
        Ok(Self {
            state: data.join("update"),
            database: data.join("mergeyard.db"),
            builds,
            link,
        })
    }
    fn program(&self, build: &str) -> PathBuf {
        self.builds.join(build).join(if cfg!(target_os = "macos") {
            "MacOS/mergeyard-engine"
        } else if cfg!(windows) {
            "mergeyard.exe"
        } else {
            "mergeyard"
        })
    }
    /// The program that watches over the start of a new one.
    fn keeper(&self) -> PathBuf {
        self.builds.join("keeper")
    }
    /// The way back to the program from before the switch, made in advance. It
    /// is next to the link, because a rename does not leave a file system.
    fn way_back(&self) -> PathBuf {
        self.link.with_file_name(".mergeyard.back")
    }
    /// Only a missing file means that there is none.
    fn record(&self, state: &str) -> io::Result<Option<Switch>> {
        match fs::read(self.state.join(state)) {
            Ok(file) => serde_json::from_slice(&file)
                .map(Some)
                .map_err(io::Error::other),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }
    /// The update that has begun and not ended.
    fn pending(&self) -> io::Result<Option<(&'static str, Switch)>> {
        let mut found = None;
        for state in [SWITCHING, STARTED, RETURNING] {
            if let Some(switch) = self.record(state)?
                && found.replace((state, switch)).is_some()
            {
                return Err(io::Error::other("The records of the update disagree."));
            }
        }
        Ok(found)
    }
    /// Installing by hand and updating exclude each other.
    fn lock(&self, wait: bool) -> io::Result<File> {
        let mut options = fs::OpenOptions::new();
        options.create(true).truncate(false).write(true);
        #[cfg(unix)]
        options.mode(0o600);
        let lock = options.open(self.builds.join("install.lock"))?;
        if wait {
            lock.lock()?;
        } else {
            lock.try_lock().map_err(io::Error::other)?;
        }
        Ok(lock)
    }
    /// Earlier programs that nothing runs any more.
    fn prune(&self, keep: &str) {
        #[cfg(target_os = "macos")]
        let Some(running) = mac::running() else {
            return;
        };
        #[cfg(target_os = "linux")]
        let running = fs::read_dir("/proc").into_iter().flatten().flatten();
        #[cfg(target_os = "linux")]
        let running: Vec<_> = running
            .filter_map(|p| fs::read_link(p.path().join("exe")).ok())
            .collect();
        // Windows refuses to remove a program that runs.
        #[cfg(windows)]
        let running: Vec<PathBuf> = Vec::new();
        // Someone installs right now, and that cleans up as well.
        let Ok(_install) = self.lock(false) else {
            return;
        };
        // Someone has installed another version that waits for a restart.
        if !target(&self.link).is_ok_and(|to| to == self.program(BUILD)) {
            return;
        }
        for folder in fs::read_dir(&self.builds).into_iter().flatten().flatten() {
            let name = folder.file_name();
            let program = self.program(&name.to_string_lossy());
            #[cfg(target_os = "macos")]
            let program = fs::canonicalize(&program).unwrap_or(program);
            if name != keep && name != BUILD && program.is_file() && !running.contains(&program) {
                #[cfg(target_os = "macos")]
                {
                    let _ = fs::remove_dir_all(folder.path());
                }
                #[cfg(target_os = "linux")]
                {
                    let _ = fs::remove_file(program);
                    let _ = fs::remove_dir(folder.path());
                }
                #[cfg(windows)]
                if fs::remove_file(program).is_ok() {
                    let _ = fs::remove_dir_all(folder.path());
                }
            }
        }
    }
    fn step(&self, from: &str, to: &str) -> io::Result<()> {
        fs::rename(self.state.join(from), self.state.join(to))?;
        settle(&self.state)
    }
    /// Puts the earlier database and program back. It can be repeated after
    /// every interruption, and it needs no free space.
    fn go_back(&self, switch: &Switch) -> io::Result<()> {
        let saved = self.state.join(SAVED);
        let journals = ["-wal", "-shm"].map(|part| {
            let mut name = self.database.clone().into_os_string();
            name.push(part);
            PathBuf::from(name)
        });
        if saved.try_exists()? {
            if digest_of(&saved)? != switch.data {
                return Err(io::Error::other(format!(
                    "{} is damaged. Nothing was changed.",
                    saved.display()
                )));
            }
            for journal in &journals {
                match fs::remove_file(journal) {
                    Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                    _ => {}
                }
            }
            fs::rename(&saved, &self.database)?;
            settle(self.database.parent().ok_or(io::ErrorKind::NotFound)?)?;
            settle(&self.state)?;
        } else if journals.iter().any(|j| j.exists()) || digest_of(&self.database)? != switch.data {
            // It was not put back by an earlier try, so nobody knows what it is.
            return Err(io::Error::other(
                "The database from before the update is gone. Nothing was changed.",
            ));
        }
        let earlier = self.program(&switch.from);
        if target(&self.way_back()).is_ok_and(|to| to == earlier) && earlier.is_file() {
            fs::rename(self.way_back(), &self.link)?;
        } else if target(&self.link)? != earlier || !earlier.is_file() {
            point(&self.link, &earlier)?;
        }
        settle(self.link.parent().ok_or(io::ErrorKind::NotFound)?)?;
        self.step(RETURNING, FAILED)?;
        self.done();
        Ok(())
    }
    /// The keeper is there for as long as an update has not ended.
    fn done(&self) {
        let _ = fs::remove_file(self.keeper());
        let _ = fs::remove_file(self.way_back());
    }
}
use platform::settle;
/// Only administrators can make symbolic links on Windows, so a link there is
/// a file that names the program.
fn point(link: &Path, program: &Path) -> io::Result<()> {
    if !program.is_file() {
        return Err(io::Error::other(format!("{} is gone", program.display())));
    }
    let next = link.with_extension(uuid::Uuid::new_v4().simple().to_string());
    #[cfg(unix)]
    symlink(program, &next)?;
    #[cfg(windows)]
    write(&next, program.as_os_str().as_encoded_bytes())?;
    fs::rename(&next, link)?;
    settle(link.parent().ok_or(io::ErrorKind::NotFound)?)
}
/// The program that a link names.
fn target(link: &Path) -> io::Result<PathBuf> {
    #[cfg(unix)]
    return fs::read_link(link);
    #[cfg(windows)]
    {
        let named = String::from_utf8(fs::read(link)?).map_err(io::Error::other)?;
        Ok(PathBuf::from(named))
    }
}
/// The program that a link leads to, with every link resolved.
fn resolve(link: &Path) -> io::Result<PathBuf> {
    #[cfg(unix)]
    return fs::canonicalize(link);
    #[cfg(windows)]
    fs::canonicalize(target(link)?)
}
fn hex(data: &[u8]) -> String {
    data.iter().map(|byte| format!("{byte:02x}")).collect()
}
fn digest(data: &[u8]) -> String {
    hex(ring::digest::digest(&ring::digest::SHA256, data).as_ref())
}
fn digest_of(file: &Path) -> io::Result<String> {
    let mut file = File::open(file)?;
    let mut all = ring::digest::Context::new(&ring::digest::SHA256);
    let mut part = vec![0; 1 << 20];
    loop {
        match io::Read::read(&mut file, &mut part)? {
            0 => break,
            n => all.update(&part[..n]),
        }
    }
    Ok(hex(all.finish().as_ref()))
}

/// `mergeyard recover-update`: the service runs it before every start, with
/// the earlier program. It decides which program starts.
pub fn recover() -> io::Result<()> {
    let _server = platform::prepare()?;
    let paths = Paths::new()?;
    let _install = paths.lock(true)?;
    let Some((state, switch)) = paths.pending()? else {
        paths.done();
        return Ok(());
    };
    if state == SWITCHING {
        let link = target(&paths.link)?;
        settle(paths.link.parent().ok_or(io::ErrorKind::NotFound)?)?;
        if link == paths.program(&switch.to) {
            return paths.step(SWITCHING, STARTED);
        }
        if link != paths.program(&switch.from) {
            return Err(io::Error::other(
                "Another program was installed during the update.",
            ));
        }
        // It ended before the link changed. Nothing has happened.
        paths.step(SWITCHING, LAST)?;
        paths.done();
        return Ok(());
    }
    if state == STARTED {
        paths.step(STARTED, RETURNING)?;
    }
    eprintln!(
        "MergeYard {} did not start here. Going back to {}.",
        switch.to, switch.from
    );
    paths.go_back(&switch)
}
/// `mergeyard try-database`: a new program opens a copy of the database.
pub fn rehearse() -> io::Result<()> {
    let _lock = platform::prepare()?;
    drop(Store::open().map_err(io::Error::other)?);
    maintenance::intact(&platform::home().join("mergeyard.db"))?;
    println!("{BUILD}");
    Ok(())
}
/// Before the database is opened: whether this program may start. A new one that
/// hangs has to end, so that the earlier one comes back.
pub fn check_start() -> io::Result<()> {
    let paths = Paths::new()?;
    let Some((state, switch)) = paths.pending()? else {
        #[cfg(any(target_os = "macos", windows))]
        if env::var_os("MERGEYARD_UPDATE_ATTEMPT").is_some() {
            return Err(io::Error::other("This update attempt has already ended."));
        }
        return Ok(());
    };
    let ready = paths.keeper().is_file() && paths.database.try_exists()?;
    if state != STARTED || switch.to != BUILD || !ready {
        #[cfg(any(target_os = "macos", windows))]
        let message = "An update has not ended. Reopen the MergeYard app to recover.";
        #[cfg(target_os = "linux")]
        let message = "An update has not ended. Start MergeYard with its service: systemctl --user start mergeyard";
        return Err(io::Error::other(message));
    }
    #[cfg(target_os = "macos")]
    mac::guard_start()?;
    #[cfg(windows)]
    windows::guard_start()?;
    std::thread::spawn(move || {
        std::thread::sleep(START);
        if !matches!(paths.record(STARTED), Ok(None)) {
            eprintln!("The update did not start in time.");
            std::process::exit(1);
        }
    });
    Ok(())
}
/// The server is ready and accepts work from now on. There is no way back.
pub fn accept() -> io::Result<()> {
    let paths = Paths::new()?;
    let Some((state, switch)) = paths.pending()? else {
        return Ok(());
    };
    if state != STARTED || switch.to != BUILD {
        return Err(io::Error::other("The records of the update have changed."));
    }
    #[cfg(target_os = "macos")]
    mac::parent_alive()?;
    #[cfg(windows)]
    windows::parent_alive()?;
    paths.step(STARTED, LAST)?;
    paths.done();
    println!("Updated from {} to {BUILD}.", switch.from);
    let _ = fs::remove_file(paths.state.join(FAILED));
    paths.prune(&switch.from);
    Ok(())
}

// Looking for a release.

/// The time at the end of a build's name. A program that somebody built later
/// than the release stays.
fn time(build: &str) -> Option<u64> {
    let time = build.rsplit('-').next()?;
    (time.len() == 14).then(|| time.parse().ok())?
}
fn newer(build: &str) -> bool {
    matches!((time(build), time(BUILD)), (Some(next), Some(now)) if next > now)
}
/// Read again each time, so that it can be turned off without a restart.
fn wanted() -> bool {
    #[cfg(target_os = "macos")]
    {
        mac::wanted()
    }
    #[cfg(windows)]
    {
        windows::wanted()
    }
    #[cfg(target_os = "linux")]
    {
        let Some(home) = env::var_os("HOME") else {
            return false;
        };
        let file = PathBuf::from(home).join(".config/mergeyard/server.env");
        fs::read_to_string(file).is_ok_and(|all| {
            all.lines()
                .filter_map(|l| l.trim().strip_prefix("MERGEYARD_AUTO_UPDATE="))
                .next_back()
                == Some("1")
        })
    }
}
/// Whether this process is the installed service, and runs what is installed.
/// Someone can have put another version in place that waits for a restart.
fn ours(paths: &Paths) -> bool {
    let current = env::current_exe().and_then(fs::canonicalize).ok();
    current.is_some()
        && current == resolve(&paths.link).ok()
        && current == fs::canonicalize(paths.program(BUILD)).ok()
        && if cfg!(any(target_os = "macos", windows)) {
            true
        } else {
            service::main_process(service::SERVER) == Some(std::process::id())
        }
}
#[cfg(target_os = "linux")]
fn address(name: &str) -> String {
    let from = env::var("MERGEYARD_RELEASES").unwrap_or_else(|_| RELEASES.into());
    format!("{}/{name}", from.trim_end_matches('/'))
}
#[cfg(target_os = "linux")]
async fn get(client: &reqwest::Client, name: &str) -> Result<Vec<u8>, String> {
    let reply = client
        .get(address(name))
        .timeout(Duration::from_secs(10 * 60))
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| e.to_string())?;
    Ok(reply.bytes().await.map_err(|e| e.to_string())?.to_vec())
}
#[cfg(any(test, target_os = "linux"))]
fn listed(sums: &str, name: &str) -> Option<String> {
    sums.lines().find_map(|line| {
        let (digest, file) = line.split_once(char::is_whitespace)?;
        let known = digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_hexdigit());
        (known && file.trim_start().trim_start_matches('*') == name).then(|| digest.to_lowercase())
    })
}
/// The name of the newest build, without fetching or running its program.
#[cfg(target_os = "linux")]
async fn named(client: &reqwest::Client) -> Option<String> {
    let name = format!("mergeyard-linux-{}.build", env::consts::ARCH);
    let build = String::from_utf8(get(client, &name).await.ok()?).ok()?;
    let build = build.trim();
    named_well(build).then(|| build.to_owned())
}
#[cfg(any(test, target_os = "linux"))]
fn named_well(build: &str) -> bool {
    let plain = |c: char| c.is_ascii_alphanumeric() || c == '.' || c == '-';
    build.starts_with(|c: char| c.is_ascii_digit())
        && build.len() <= 100
        && build.chars().all(plain)
}
async fn look(paths: &Paths, client: &reqwest::Client) -> Result<Option<Release>, String> {
    #[cfg(target_os = "macos")]
    {
        mac::look(paths, client).await
    }
    #[cfg(windows)]
    {
        windows::look(paths, client).await
    }
    #[cfg(target_os = "linux")]
    {
        let name = format!("mergeyard-linux-{}", env::consts::ARCH);
        let archive = format!("{name}.tar.gz");
        let sums =
            String::from_utf8(get(client, "SHA256SUMS").await?).map_err(|e| e.to_string())?;
        let expected = listed(&sums, &archive).ok_or_else(|| {
            format!(
                "The newest release has no package for {}.",
                env::consts::ARCH
            )
        })?;
        let known = paths.state.join("release");
        if let Some(release) = fs::read(&known)
            .ok()
            .and_then(|f| serde_json::from_slice::<Release>(&f).ok())
            && release.digest == expected
            && (!newer(&release.build)
                || digest_of(&paths.program(&release.build)).is_ok_and(|d| d == release.program))
        {
            return Ok(Some(release));
        }
        let data = get(client, &archive).await?;
        if digest(&data) != expected {
            return Err("The package is not the one that the release names.".into());
        }
        let stage = paths.state.join("package");
        let _ = fs::remove_dir_all(&stage);
        fs::create_dir(&stage).map_err(|e| e.to_string())?;
        let release = unpack(paths, &stage.join(&name), &stage, &data, expected).await;
        let _ = fs::remove_dir_all(&stage);
        let release = release.map_err(|e| e.to_string())?;
        let _ = write(&known, &serde_json::to_vec(&release).unwrap_or_default());
        Ok(Some(release))
    }
}
#[cfg(target_os = "linux")]
async fn unpack(
    paths: &Paths,
    package: &Path,
    stage: &Path,
    data: &[u8],
    archive: String,
) -> io::Result<Release> {
    let mut tar = Command::new("tar")
        .args(["-xzf", "-", "--no-same-owner", "-C"])
        .arg(stage)
        .stdin(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let mut input = tar.stdin.take().ok_or(io::ErrorKind::BrokenPipe)?;
    input.write_all(data).await?;
    drop(input);
    if !tar.wait().await?.success() {
        return Err(io::Error::other("The package cannot be unpacked."));
    }
    let program = package.join("mergeyard");
    let build = answer(Command::new(&program).arg("version"), 20).await?;
    if !named_well(&build) {
        return Err(io::Error::other("The package has an unexpected version."));
    }
    let data = fs::read(&program)?;
    if newer(&build) {
        let folder = paths.builds.join(&build);
        fs::create_dir_all(&folder)?;
        let next = folder.join("next");
        let _ = fs::remove_file(&next);
        write(&next, &data)?;
        fs::set_permissions(&next, fs::Permissions::from_mode(0o755))?;
        fs::rename(next, folder.join("mergeyard"))?;
        settle(&folder)?;
    }
    Ok(Release {
        digest: archive,
        build,
        program: digest(&data),
        units: UNITS
            .map(|unit| fs::read(package.join(unit)).ok().map(|file| digest(&file)))
            .to_vec(),
    })
}
fn write(file: &Path, data: &[u8]) -> io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.create(true).truncate(true).write(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut out = options.open(file)?;
    out.write_all(data)?;
    out.sync_all()
}
async fn answer(command: &mut Command, seconds: u64) -> io::Result<String> {
    // No console window opens for it.
    #[cfg(windows)]
    command.creation_flags(windows::NO_WINDOW);
    let run = command.kill_on_drop(true).stdin(Stdio::null()).output();
    let done = tokio::time::timeout(Duration::from_secs(seconds), run)
        .await
        .map_err(|_| io::Error::other("It did not answer in time."))??;
    if !done.status.success() {
        let reason = String::from_utf8_lossy(&done.stderr).trim().to_owned();
        return Err(io::Error::other(reason));
    }
    Ok(String::from_utf8_lossy(&done.stdout).trim().to_owned())
}

// Installing it.

/// Nothing runs, nothing is being answered and nobody has just changed
/// anything, unless someone asked not to wait for that.
fn idle(db: &Store, gate: &Gate, build: &str) -> bool {
    (asked(build) || gate.action.is_none_or(|at| at.elapsed() >= QUIET))
        && gate.busy == 0
        && still(db)
}
/// Whether a job runs or an agent answers, here or on a connected computer.
pub fn working(db: &Store) -> bool {
    gate().busy > 0 || !still(db)
}
fn still(db: &Store) -> bool {
    db.0.lock()
        .unwrap()
        .query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM leases) AND NOT EXISTS(
                SELECT 1 FROM runs WHERE state IN ('Preparing','Reviewing','Sending'))",
            [],
            |r| r.get(0),
        )
        .unwrap_or(false)
}
pub async fn work(db: Store) {
    let paths = match Paths::new() {
        Ok(paths) if ours(&paths) => paths,
        _ => return crate::supervisor::wait_for_drain().await,
    };
    let _ = fs::create_dir_all(&paths.state);
    let _ = settle(&platform::home());
    *BROKEN.lock().unwrap() = paths.record(FAILED).ok().flatten().map(|s| s.to);
    #[cfg(target_os = "macos")]
    mac::install_bundle(&paths, &db).await;
    #[cfg(windows)]
    windows::install_app(&paths, &db).await;
    tokio::select! {
        _ = watch(&db, &paths) => (),
        _ = install(&db, &paths) => (),
        _ = crate::supervisor::wait_for_drain() => (),
    }
}
async fn watch(db: &Store, paths: &Paths) {
    let client = crate::computers::http();
    #[cfg(target_os = "macos")]
    let interval = mac::poll_interval();
    #[cfg(windows)]
    let interval = windows::poll_interval();
    #[cfg(target_os = "linux")]
    let interval = EVERY;
    let mut every = tokio::time::interval(interval);
    every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        every.tick().await;
        #[cfg(target_os = "macos")]
        mac::maintain(paths, db);
        #[cfg(windows)]
        windows::maintain(paths, db);
        #[cfg(target_os = "linux")]
        {
            // Someone may have installed it, and it waits for a restart.
            let offered = if wanted() || !ours(paths) {
                None
            } else {
                // A server without internet access has nothing to say about it.
                named(&client).await.filter(|build| newer(build))
            };
            let before = std::mem::replace(&mut *OFFERED.lock().unwrap(), offered.clone());
            if before != offered {
                changed(db);
            }
        }
        let found = if wanted() {
            match look(paths, &client).await {
                Ok(release) => release.filter(|r| newer(&r.build)),
                // Without an answer, what was found before still counts.
                Err(reason) => {
                    eprintln!("Could not check for an update. {reason}");
                    continue;
                }
            }
        } else {
            None
        };
        let before = std::mem::replace(&mut *FOUND.lock().unwrap(), found.clone());
        if before != found {
            changed(db);
        }
    }
}
async fn install(db: &Store, paths: &Paths) {
    loop {
        // An open page has time to show it.
        sleep(Duration::from_secs(10)).await;
        let Some(release) = FOUND.lock().unwrap().clone() else {
            continue;
        };
        let put_off = fs::metadata(paths.state.join(PUT_OFF))
            .and_then(|m| m.modified())
            .is_ok_and(|at| at.elapsed().is_ok_and(|e| e < Duration::from_secs(3600)));
        if put_off
            || release.manual()
            || BROKEN.lock().unwrap().as_ref() == Some(&release.build)
            || !wanted()
            || !idle(db, &gate(), &release.build)
            || !ours(paths)
        {
            continue;
        }
        match rehearsal(db, paths, &release).await {
            Ok(true) => {}
            Ok(false) => {
                sleep(EVERY).await;
                continue;
            }
            Err(reason) => {
                eprintln!("MergeYard {} does not work here. {reason}", release.build);
                let switch = Switch {
                    from: BUILD.into(),
                    to: release.build.clone(),
                    data: String::new(),
                };
                let _ = write(
                    &paths.state.join(FAILED),
                    &serde_json::to_vec(&switch).unwrap_or_default(),
                );
                *BROKEN.lock().unwrap() = Some(release.build);
                changed(db);
                continue;
            }
        }
        // From here on nothing new starts, for some seconds in which everything
        // that was just about to begin shows up. Then one look decides.
        {
            let mut gate = gate();
            if !idle(db, &gate, &release.build) {
                continue;
            }
            gate.held = true;
        }
        sleep(Duration::from_secs(3)).await;
        let same = FOUND.lock().unwrap().as_ref() == Some(&release) && wanted();
        let mut gate = gate();
        if same
            && gate.held
            && matches!(gate.next, Next::Nothing)
            && idle(db, &gate, &release.build)
        {
            gate.next = Next::Update(release);
            crate::drain_now();
            return;
        }
        gate.held = false;
    }
}
/// Whether the new program can use a copy of this database. False if there is
/// no room to find out.
async fn rehearsal(db: &Store, paths: &Paths, release: &Release) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    mac::verify_runtime(paths, &release.build).map_err(|e| e.to_string())?;
    let program = digest_of(&paths.program(&release.build));
    if !program.is_ok_and(|digest| digest == release.program) {
        // The next look fetches it again.
        let _ = fs::remove_file(paths.state.join("release"));
        return Ok(false);
    }
    let copy = paths.state.join("trial");
    let _ = fs::remove_dir_all(&copy);
    let room = fs::metadata(&paths.database).map_or(0, |m| m.len()) / (1 << 20) * 4 + 64;
    if platform::free_now().is_none_or(|free| free < room) {
        eprintln!("The update waits for {room} MB of free space.");
        return Ok(false);
    }
    let copied = platform::private_folder(&copy)
        .and_then(|()| maintenance::duplicate(db, &copy.join("mergeyard.db")));
    if let Err(e) = copied {
        eprintln!("Could not copy the database for the update. {e}");
        let _ = fs::remove_dir_all(&copy);
        return Ok(false);
    }
    let mut run = Command::new(paths.program(&release.build));
    run.arg("try-database").env("MERGEYARD_HOME", &copy);
    let said = answer(&mut run, START.as_secs()).await;
    let _ = fs::remove_dir_all(&copy);
    match said {
        Ok(build) if build == release.build => Ok(true),
        Ok(_) => Err("It answers with another version.".into()),
        Err(e) => Err(e.to_string()),
    }
}
/// The server has finished its work and still holds its lock. Returns whether
/// it has to be started again.
pub fn finish(db: &Store) -> bool {
    // Whoever stops the server now waits for this decision.
    let gate = gate();
    let Next::Update(release) = &gate.next else {
        return false;
    };
    let done = Paths::new().and_then(|paths| {
        switch(db, &paths, release).inspect_err(|_| {
            let _ = write(&paths.state.join(PUT_OFF), b"");
        })
    });
    if let Err(e) = done {
        eprintln!("Could not install the update. {e}");
    }
    true
}
fn switch(db: &Store, paths: &Paths, release: &Release) -> io::Result<()> {
    let _install = paths.lock(false)?;
    #[cfg(target_os = "macos")]
    mac::verify_runtime(paths, &release.build)?;
    let program = paths.program(&release.build);
    if !wanted()
        || !ours(paths)
        || release.manual()
        || digest_of(&program)? != release.program
        || paths.pending()?.is_some()
    {
        return Err(io::Error::other("Something else was installed meanwhile."));
    }
    let saved = paths.state.join(SAVED);
    match fs::remove_file(&saved) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    maintenance::duplicate(db, &saved)?;
    let record = Switch {
        from: BUILD.into(),
        to: release.build.clone(),
        data: digest_of(&saved)?,
    };
    write(
        &paths.state.join("prepared"),
        &serde_json::to_vec(&record).map_err(io::Error::other)?,
    )?;
    point(&paths.way_back(), &paths.program(BUILD))?;
    point(&paths.keeper(), &paths.program(BUILD))?;
    paths.step("prepared", SWITCHING)?;
    // If this fails, the keeper finds out at the start how far it came.
    point(&paths.link, &program)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_build_names_its_time() {
        assert_eq!(time("0.1.0-c221302-20261227185742"), Some(20261227185742));
        assert_eq!(time("0.1.0"), None);
        assert_eq!(time(""), None);
        assert!(named_well("0.1.0-c221302-20261227185742"));
        for wrong in ["", "Not Found", "0.1.0 x", "<html>"] {
            assert!(!named_well(wrong), "{wrong}");
        }
    }
    #[test]
    fn only_the_exact_package_counts() {
        let sum = "a".repeat(64);
        let sums = format!(
            "{}  other-x.tar.gz\n{sum}  x.tar.gz\nnot a sum  y\n",
            "b".repeat(64)
        );
        assert_eq!(listed(&sums, "x.tar.gz"), Some(sum));
        assert_eq!(listed(&sums, "y"), None);
    }
    #[test]
    fn it_waits_for_work_to_end() {
        let db = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        db.0.lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO projects VALUES('a/b');
                 INSERT INTO runs(repo,number,request,state) VALUES('a/b',1,'one','Queued');",
            )
            .unwrap();
        let run = |sql: &str| db.0.lock().unwrap().execute(sql, []).unwrap();
        assert!(still(&db));
        run("INSERT INTO leases VALUES(1,'local')");
        assert!(!still(&db));
        run("DELETE FROM leases");
        run("UPDATE runs SET state='Sending'");
        assert!(!still(&db));
        run("UPDATE runs SET state='Done'");
        assert!(still(&db));
    }
    #[test]
    fn nothing_starts_before_an_update_but_a_person_comes_first() {
        gate().held = true;
        assert!(enter().is_none());
        drop(act().expect("The update waits again."));
        assert!(!gate().held);
        assert!(gate().action.is_some());
        // Only the update that someone asked for skips the wait.
        let db = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        assert!(!idle(&db, &gate(), "next"));
        *ASKED.lock().unwrap() = Some("next".into());
        assert!(idle(&db, &gate(), "next"));
        assert!(!idle(&db, &gate(), "later"));
        let work = busy();
        assert!(!idle(&db, &gate(), "next"));
        drop(work);
        assert!(enter().is_some());
    }
    #[test]
    fn going_back_can_be_interrupted_anywhere() {
        let home = env::temp_dir().join(format!("mergeyard-update-{}", uuid::Uuid::new_v4()));
        let paths = Paths {
            state: home.join("update"),
            database: home.join("mergeyard.db"),
            builds: home.join("builds"),
            link: home.join("mergeyard"),
        };
        fs::create_dir_all(&paths.state).unwrap();
        for build in ["old", "new"] {
            fs::create_dir_all(paths.program(build).parent().unwrap()).unwrap();
            fs::write(paths.program(build), build).unwrap();
        }
        let named = |name: &str| {
            let db = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
            db.0.lock()
                .unwrap()
                .execute("INSERT INTO projects VALUES(?)", [name])
                .unwrap();
            db
        };
        let project = || {
            rusqlite::Connection::open(&paths.database)
                .unwrap()
                .query_row("SELECT repo FROM projects", [], |r| r.get::<_, String>(0))
                .unwrap()
        };
        // The new program has changed the database, or left it unusable or gone.
        for damage in 0..3 {
            let _ = fs::remove_file(&paths.database);
            match damage {
                0 => maintenance::duplicate(&named("a/new"), &paths.database).unwrap(),
                1 => fs::write(&paths.database, "broken").unwrap(),
                _ => {}
            }
            fs::write(home.join("mergeyard.db-wal"), "of the new program").unwrap();
            let saved = paths.state.join(SAVED);
            maintenance::duplicate(&named("a/old"), &saved).unwrap();
            let switch = Switch {
                from: "old".into(),
                to: "new".into(),
                data: digest_of(&saved).unwrap(),
            };
            fs::write(
                paths.state.join(RETURNING),
                serde_json::to_vec(&switch).unwrap(),
            )
            .unwrap();
            point(&paths.link, &paths.program("new")).unwrap();
            // The first try ends after the database, before the program.
            fs::rename(paths.program("old"), home.join("away")).unwrap();
            assert!(paths.go_back(&switch).is_err());
            assert!(paths.record(RETURNING).unwrap().is_some());
            fs::rename(home.join("away"), paths.program("old")).unwrap();
            paths.go_back(&switch).unwrap();
            assert_eq!(project(), "a/old");
            assert_eq!(fs::read(target(&paths.link).unwrap()).unwrap(), b"old");
            assert!(paths.record(RETURNING).unwrap().is_none());
        }
        // It keeps what someone else has just installed.
        fs::create_dir_all(paths.program(BUILD).parent().unwrap()).unwrap();
        fs::write(paths.program(BUILD), BUILD).unwrap();
        point(&paths.link, &paths.program("new")).unwrap();
        paths.prune("old");
        assert!(paths.program("new").is_file());
        point(&paths.link, &paths.program(BUILD)).unwrap();
        paths.prune("old");
        assert!(!paths.program("new").exists());
        assert!(paths.program("old").is_file() && paths.program(BUILD).is_file());
        // It never takes another database for the saved one.
        let switch = Switch {
            from: "old".into(),
            to: "new".into(),
            data: "of a database that is gone".into(),
        };
        for state in [RETURNING, STARTED] {
            fs::write(
                paths.state.join(state),
                serde_json::to_vec(&switch).unwrap(),
            )
            .unwrap();
        }
        assert!(paths.go_back(&switch).is_err());
        maintenance::duplicate(&named("a/other"), &paths.state.join(SAVED)).unwrap();
        assert!(paths.go_back(&switch).is_err());
        assert_eq!(project(), "a/old");
        assert!(paths.pending().is_err());
        fs::remove_file(paths.state.join(STARTED)).unwrap();
        assert!(paths.pending().unwrap().is_some());
        fs::write(paths.state.join(RETURNING), "unreadable").unwrap();
        assert!(paths.pending().is_err());
        fs::remove_dir_all(home).unwrap();
    }
}
