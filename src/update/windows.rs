//! Windows uses the update journal of Linux. The app in the notification area
//! takes the place of systemd: it starts a keeper, which watches over the start
//! of a new program and goes back to the earlier one if that does not work. The
//! installed app is replaced only after the new engine has accepted work.
use super::*;
use crate::computers::system;
use std::os::windows::process::CommandExt;

const MANIFEST: &str = "MergeYard.windows.json";
/// What the app and the release package call their programs.
const APP: &str = "mergeyard-app.exe";
const ENGINE: &str = "mergeyard.exe";
/// Runs jobs in containers. Development builds can be without it.
const LINUX: &str = "mergeyard-linux-x86_64";
/// The flags of a program without a console window of its own.
pub const NO_WINDOW: u32 = 0x0800_0000;
const NEW_GROUP: u32 = 0x0000_0200;
const BREAKAWAY: u32 = 0x0100_0000;

/// The installed app, which `windows-register` records.
#[derive(Deserialize, Serialize)]
struct Desktop {
    /// The folder of the installation.
    path: PathBuf,
    build: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    build: String,
    sha256: String,
    url: String,
    arch: String,
}
fn valid_build(build: &str) -> bool {
    time(build).is_some()
        && build.starts_with(|c: char| c.is_ascii_digit())
        && build
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
}
fn desktop() -> io::Result<Desktop> {
    serde_json::from_slice(&fs::read(platform::home().join("update/desktop"))?)
        .map_err(io::Error::other)
}
fn test_mode() -> bool {
    cfg!(debug_assertions) && env::var("MERGEYARD_TEST_UPDATE").as_deref() == Ok("1")
}
pub(super) fn poll_interval() -> Duration {
    if test_mode() {
        Duration::from_secs(2)
    } else {
        EVERY
    }
}
pub(super) fn startup_time() -> Duration {
    if test_mode() {
        Duration::from_secs(8)
    } else {
        START
    }
}
/// A release build of the app, or a test of updates.
fn eligible() -> bool {
    !cfg!(debug_assertions) || test_mode()
}
fn atomic(path: &Path, data: &[u8]) -> io::Result<()> {
    let temporary = path.with_extension(uuid::Uuid::new_v4().simple().to_string());
    write(&temporary, data)?;
    fs::rename(&temporary, path)
}

/// `mergeyard windows-register FOLDER`: the app says where it is installed.
pub fn register(folder: &Path) -> io::Result<()> {
    private_home()?;
    // The connector's handover finds the app here, also in development.
    let folder = std::path::absolute(folder)?;
    write(
        &platform::home().join("app"),
        folder.to_string_lossy().as_bytes(),
    )?;
    if !eligible() {
        return Ok(());
    }
    if !folder.join(APP).is_file() {
        return Err(io::Error::other("The folder has no MergeYard app."));
    }
    let paths = Paths::new()?;
    fs::create_dir_all(&paths.state)?;
    let info = Desktop {
        path: folder,
        build: BUILD.into(),
    };
    atomic(&paths.state.join("desktop"), &serde_json::to_vec(&info)?)
}
/// The first program to run makes the data folder, so that only this user can
/// open it.
fn private_home() -> io::Result<()> {
    match platform::private_folder(&platform::home()) {
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(()),
        other => other,
    }
}
pub(super) fn wanted() -> bool {
    eligible()
        && desktop().is_ok_and(|d| d.path.join(APP).is_file())
        && fs::read_to_string(platform::home().join("update/automatic"))
            .map_or_else(|e| e.kind() == io::ErrorKind::NotFound, |v| v.trim() == "1")
}
pub(super) fn notice() -> Option<Value> {
    let reason = fs::read_to_string(platform::home().join("update/app-error")).ok()?;
    if desktop().is_ok_and(|d| d.build == BUILD) {
        return None;
    }
    Some(json!({"build": BUILD, "state": "manual", "reason": reason}))
}
pub(super) fn maintain(paths: &Paths, db: &Store) {
    if desktop().is_ok_and(|d| d.build == BUILD)
        && fs::remove_file(paths.state.join("app-error")).is_ok()
    {
        changed(db);
    }
}

// Starting the server.

fn startup_lock(paths: &Paths) -> io::Result<File> {
    fs::create_dir_all(&paths.builds)?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(paths.builds.join("start.lock"))?;
    lock.lock()?;
    Ok(lock)
}
/// What the server writes. The app has no console that could show it.
fn log() -> io::Result<(File, File)> {
    let path = platform::home().join("server.log");
    if fs::metadata(&path).is_ok_and(|m| m.len() > 10 << 20) {
        let _ = fs::rename(&path, path.with_extension("log.1"));
    }
    let file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?;
    Ok((file.try_clone()?, file))
}
/// Starts a program that lives on without this one and without a window. It
/// leaves a job object, such as that of a terminal, where that is allowed.
fn detached(command: &mut std::process::Command) -> io::Result<std::process::Child> {
    command.stdin(Stdio::null());
    command
        .creation_flags(NO_WINDOW | NEW_GROUP | BREAKAWAY)
        .spawn()
        .or_else(|_| command.creation_flags(NO_WINDOW | NEW_GROUP).spawn())
}
/// `mergeyard windows-start`: the app and a server that ends for an update
/// enter here. It returns once the server runs, or once an update has been
/// accepted or taken back.
pub fn start() -> io::Result<()> {
    private_home()?;
    let paths = Paths::new()?;
    let _launch = startup_lock(&paths)?;
    // A server that still runs owns its database. Never restore that database
    // underneath it.
    let deadline = Instant::now() + startup_time() + Duration::from_secs(5);
    loop {
        match platform::prepare() {
            Ok(lock) => {
                drop(lock);
                break;
            }
            Err(_) if paths.pending()?.is_none() => return Ok(()),
            Err(e) if Instant::now() >= deadline => return Err(e),
            Err(_) => std::thread::sleep(Duration::from_millis(100)),
        }
    }
    recover()?;
    // A newer app that was installed by hand brings its engine. Never go back
    // to an older one because an older app was opened.
    let own = paths.program(BUILD);
    let current_build = target(&paths.link)
        .ok()
        .and_then(|p| p.parent()?.file_name()?.to_str().map(str::to_owned));
    if paths.pending()?.is_none()
        && own.is_file()
        && current_build
            .as_deref()
            .is_none_or(|b| time(BUILD) > time(b) || !paths.program(b).is_file())
        && paths.record(FAILED)?.is_none_or(|s| s.to != BUILD)
    {
        point(&paths.link, &own)?;
    }
    loop {
        let pending = paths.pending()?.is_some();
        let program = target(&paths.link)?;
        let (out, err) = log()?;
        let mut command = std::process::Command::new(&program);
        command
            .arg("serve")
            .current_dir(program.parent().ok_or(io::ErrorKind::NotFound)?)
            .env("MERGEYARD_KEEPER_PID", std::process::id().to_string())
            .env_remove("MERGEYARD_UPDATE_ATTEMPT")
            .stdout(out)
            .stderr(err);
        if pending {
            command.env("MERGEYARD_UPDATE_ATTEMPT", "1");
        }
        let mut child = match detached(&mut command) {
            Ok(child) => child,
            Err(_) if pending => {
                recover()?;
                continue;
            }
            Err(e) => return Err(e),
        };
        if !pending {
            return Ok(());
        }
        let started = Instant::now();
        loop {
            // The durable journal, not an answer of the server, commits it.
            if paths.pending()?.is_none() {
                return Ok(());
            }
            if child.try_wait()?.is_some() {
                break;
            }
            if started.elapsed() >= startup_time() {
                child.kill()?;
                child.wait()?;
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        // It may have accepted the update just before it ended. An accepted
        // update never goes backwards.
        if paths.pending()?.is_none() {
            return Ok(());
        }
        // Its lock goes with the process, which Windows can end a little later.
        let _ = platform::prepare().map(drop);
        recover()?;
    }
}
/// The server has ended for an update. The keeper, which is the earlier
/// program, starts the new one.
pub fn restart() -> io::Result<()> {
    let program = Paths::new()
        .ok()
        .and_then(|p| target(&p.keeper()).ok())
        .filter(|p| p.is_file())
        .map_or_else(env::current_exe, Ok)?;
    let (out, err) = log()?;
    detached(
        std::process::Command::new(program)
            .arg("windows-start")
            .stdout(out)
            .stderr(err),
    )
    .map(drop)
}
pub(super) fn parent_alive() -> io::Result<()> {
    let expected = env::var("MERGEYARD_KEEPER_PID")
        .ok()
        .and_then(|v| v.parse::<u32>().ok());
    if expected.is_some_and(|pid| system::parent() == Some(pid) && system::alive(pid)) {
        Ok(())
    } else {
        Err(io::Error::other(
            "The update keeper ended. Reopen MergeYard to recover.",
        ))
    }
}
pub(super) fn guard_start() -> io::Result<()> {
    parent_alive()?;
    std::thread::spawn(|| {
        let start = Instant::now();
        loop {
            let committed = Paths::new()
                .and_then(|p| p.pending())
                .is_ok_and(|p| p.is_none());
            if committed {
                return;
            }
            if parent_alive().is_err() || start.elapsed() >= startup_time() {
                std::process::exit(1);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    });
    #[cfg(debug_assertions)]
    if test_mode() {
        let fault =
            fs::read_to_string(platform::home().join("update/test-start")).unwrap_or_default();
        match fault.trim() {
            "crash" => std::process::exit(1),
            "hang" => loop {
                std::thread::sleep(Duration::from_secs(1));
            },
            _ => {}
        }
    }
    Ok(())
}

// Finding a release.

pub(super) async fn look(
    paths: &Paths,
    client: &reqwest::Client,
) -> Result<Option<Release>, String> {
    async fn fetch(paths: &Paths, client: &reqwest::Client) -> io::Result<Option<Release>> {
        let base = env::var("MERGEYARD_RELEASES").unwrap_or_else(|_| RELEASES.into());
        let response = client
            .get(format!("{}/{MANIFEST}", base.trim_end_matches('/')))
            .timeout(Duration::from_secs(30))
            .send()
            .await
            .map_err(io::Error::other)?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let manifest: Manifest = response
            .error_for_status()
            .map_err(io::Error::other)?
            .json()
            .await
            .map_err(io::Error::other)?;
        let url = reqwest::Url::parse(&manifest.url).map_err(io::Error::other)?;
        if !valid_build(&manifest.build)
            || manifest.arch != env::consts::ARCH
            || manifest.sha256.len() != 64
            || !manifest.sha256.bytes().all(|b| b.is_ascii_hexdigit())
            || !(url.scheme() == "https"
                || test_mode() && url.scheme() == "http" && url.host_str() == Some("127.0.0.1"))
        {
            return Err(io::Error::other("The Windows release manifest is invalid."));
        }
        if !newer(&manifest.build) {
            return Ok(None);
        }
        let known = paths.state.join("release");
        if let Ok(bytes) = fs::read(&known)
            && let Ok(release) = serde_json::from_slice::<Release>(&bytes)
            && release.digest == manifest.sha256.to_lowercase()
            && release.build == manifest.build
            && digest_of(&paths.program(&release.build)).is_ok_and(|d| d == release.program)
        {
            return Ok(Some(release));
        }
        let folder = paths.builds.join(&manifest.build);
        let response = client
            .get(url)
            .timeout(Duration::from_secs(600))
            .send()
            .await
            .map_err(io::Error::other)?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let mut response = response.error_for_status().map_err(io::Error::other)?;
        let package = paths.state.join("package.zip");
        let mut out = tokio::fs::File::create(&package).await?;
        while let Some(chunk) = response.chunk().await.map_err(io::Error::other)? {
            out.write_all(&chunk).await?;
        }
        out.sync_all().await?;
        drop(out);
        let digest = digest_of(&package)?;
        if digest != manifest.sha256.to_lowercase() {
            let _ = fs::remove_file(&package);
            return Err(io::Error::other(
                "The Windows package does not match the release digest.",
            ));
        }
        let stage = paths.builds.join(format!(".{}", manifest.build));
        if stage.exists() {
            fs::remove_dir_all(&stage)?;
        }
        fs::create_dir_all(&stage)?;
        let result = async {
            unpack(&package, &stage).await?;
            for name in [APP, ENGINE] {
                if !stage.join(name).is_file() {
                    return Err(io::Error::other(
                        "The package is missing a program.",
                    ));
                }
            }
            if !stage.join(LINUX).is_file() && !test_mode() {
                return Err(io::Error::other(
                    "The package is missing the program for containers.",
                ));
            }
            let said = answer(Command::new(stage.join(ENGINE)).arg("version"), 20).await?;
            if said != manifest.build {
                return Err(io::Error::other(
                    "The engine build differs from the manifest.",
                ));
            }
            let release = Release {
                digest,
                build: manifest.build.clone(),
                program: digest_of(&stage.join(ENGINE))?,
                units: Vec::new(),
            };
            if folder.exists() {
                // A newer app may already have copied this exact engine. Keep
                // it, because somebody may run it.
                if digest_of(&paths.program(&release.build)).ok().as_ref() != Some(&release.program)
                {
                    return Err(io::Error::other(
                        "This build is already here but differs from the release. Remove it to try again.",
                    ));
                }
                if !folder.join(APP).exists() {
                    fs::rename(stage.join(APP), folder.join(APP))?;
                }
                atomic(&known, &serde_json::to_vec(&release)?)?;
                return Ok(Some(release));
            }
            // Before the rename this record fails the program check and is
            // tried again. After it, both the folder and the record exist.
            atomic(&known, &serde_json::to_vec(&release)?)?;
            fs::rename(&stage, &folder)?;
            Ok(Some(release))
        }
        .await;
        let _ = fs::remove_file(&package);
        if stage.exists() {
            let _ = fs::remove_dir_all(&stage);
        }
        result
    }
    fetch(paths, client).await.map_err(|e| e.to_string())
}
/// The tar of Windows reads ZIP files.
async fn unpack(package: &Path, into: &Path) -> io::Result<()> {
    let tar = env::var_os("SystemRoot")
        .map(|root| PathBuf::from(root).join("System32/tar.exe"))
        .filter(|tar| tar.is_file())
        .unwrap_or_else(|| "tar.exe".into());
    answer(
        Command::new(tar)
            .arg("-xf")
            .arg(package)
            .arg("-C")
            .arg(into),
        120,
    )
    .await
    .map(drop)
}

// Replacing the app.

/// Puts the new files in place of the installed ones. Windows renames a
/// program that runs, but does not overwrite it. Either all files change or
/// none.
fn replace(folder: &Path, from: &Path, names: &[&str]) -> io::Result<()> {
    let mut done: Vec<&str> = Vec::new();
    let result = (|| {
        for name in names {
            let next = folder.join(format!("{name}.new"));
            let old = folder.join(format!("{name}.old"));
            let _ = fs::remove_file(&next);
            fs::copy(from.join(name), &next)?;
            fs::OpenOptions::new().write(true).open(&next)?.sync_all()?;
            // An earlier one that still runs keeps its name.
            if old.exists() && fs::remove_file(&old).is_err() {
                fs::rename(
                    &old,
                    folder.join(format!("{name}.{}.old", uuid::Uuid::new_v4().simple())),
                )?;
            }
            if folder.join(name).exists() {
                fs::rename(folder.join(name), &old)?;
            }
            done.push(name);
            fs::rename(&next, folder.join(name))?;
        }
        Ok(())
    })();
    if result.is_err() {
        for name in done {
            let old = folder.join(format!("{name}.old"));
            if old.exists() {
                let _ = fs::rename(old, folder.join(name));
            }
        }
    }
    result
}
pub(super) async fn install_app(paths: &Paths, db: &Store) {
    maintain(paths, db);
    let Ok(desktop) = desktop() else { return };
    if desktop.build == BUILD || time(&desktop.build) >= time(BUILD) {
        return;
    }
    let source = paths.builds.join(BUILD);
    if !source.join(APP).is_file() {
        return;
    }
    let attempt = paths.state.join(format!("app-{BUILD}"));
    if attempt.exists() {
        return;
    }
    let result = (|| {
        // Marked before it begins: a crash never turns this into a repeated
        // replacement or a return to the earlier engine.
        atomic(&paths.state.join("app-error"), b"The engine is updated. The app has not been replaced yet. Install MergeYard again if this message remains.")?;
        atomic(&attempt, b"attempted")?;
        let names: Vec<&str> = [APP, ENGINE, LINUX]
            .into_iter()
            .filter(|name| source.join(name).is_file())
            .collect();
        replace(&desktop.path, &source, &names)?;
        atomic(
            &paths.state.join("desktop"),
            &serde_json::to_vec(&Desktop {
                path: desktop.path.clone(),
                build: BUILD.into(),
            })?,
        )
    })();
    match result {
        Ok(()) => {
            let _ = fs::remove_file(paths.state.join("app-error"));
            println!("The app in {} is now {BUILD}.", desktop.path.display());
        }
        Err(e) => {
            let message =
                format!("The engine is updated. Install MergeYard again to update the app. {e}");
            eprintln!("{message}");
            let _ = atomic(&paths.state.join("app-error"), message.as_bytes());
        }
    }
    changed(db);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_requires_all_fields_and_no_others() {
        assert!(serde_json::from_value::<Manifest>(json!({"build":"one"})).is_err());
        assert!(
            serde_json::from_value::<Manifest>(
                json!({"build":"one", "sha256":"x", "url":"x", "arch":"x86_64", "extra":1})
            )
            .is_err()
        );
    }
    #[test]
    fn release_builds_are_plain_and_ordered() {
        assert!(valid_build("0.1.0-abc-20261228120000"));
        assert!(!valid_build("../abc-20261228120000"));
        assert!(!valid_build("0.1.0"));
    }
    #[test]
    fn a_running_program_is_replaced_and_a_failed_replacement_changes_nothing() {
        let root = env::temp_dir().join(format!("mergeyard-replace-{}", uuid::Uuid::new_v4()));
        let (folder, next) = (root.join("installed"), root.join("next"));
        fs::create_dir_all(&folder).unwrap();
        fs::create_dir_all(&next).unwrap();
        // A copy of a real program, so that it can run.
        let program = env::var_os("ComSpec").map(PathBuf::from).unwrap();
        fs::copy(&program, folder.join("a.exe")).unwrap();
        fs::write(folder.join("b.txt"), "old").unwrap();
        fs::write(next.join("a.exe"), "new").unwrap();
        fs::write(next.join("b.txt"), "new").unwrap();
        let mut running = std::process::Command::new(folder.join("a.exe"))
            .args(["/c", "ping", "-n", "30", "127.0.0.1"])
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        // The second file is missing, so nothing changes.
        assert!(replace(&folder, &next, &["a.exe", "c.txt"]).is_err());
        assert_eq!(
            digest_of(&folder.join("a.exe")).unwrap(),
            digest_of(&program).unwrap()
        );
        replace(&folder, &next, &["a.exe", "b.txt"]).unwrap();
        assert_eq!(fs::read(folder.join("a.exe")).unwrap(), b"new");
        assert_eq!(fs::read(folder.join("b.txt")).unwrap(), b"new");
        // Once more, while the first earlier program still runs.
        replace(&folder, &next, &["a.exe"]).unwrap();
        running.kill().unwrap();
        running.wait().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
}
