//! The Mac uses the Linux update journal, with a retained engine in place of
//! systemd. The installed window is only replaced after the engine commits.
use super::*;
use std::os::unix::{fs::DirBuilderExt, process::CommandExt};

const MANIFEST: &str = "MergeYard.mac.json";
const BUNDLE: &str = "MergeYard.app";

#[derive(Deserialize, Serialize)]
struct Desktop {
    path: PathBuf,
    build: String,
    #[serde(default)]
    team: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    build: String,
    sha256: String,
    url: String,
    arch: String,
}
#[derive(Deserialize, Serialize, PartialEq)]
struct Conflict {
    build: String,
    digest: String,
    program: Option<String>,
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
fn plist(app: &Path, key: &str) -> io::Result<String> {
    let result = std::process::Command::new("/usr/bin/plutil")
        .args(["-extract", key, "raw", "-o", "-"])
        .arg(app.join("Contents/Info.plist"))
        .output()?;
    if !result.status.success() {
        return Err(io::Error::other("The app has no release metadata."));
    }
    Ok(String::from_utf8_lossy(&result.stdout).trim().into())
}
fn publisher_requirement(
    installed: Option<&str>,
    candidate: Option<&str>,
) -> io::Result<Option<String>> {
    if installed.is_some() && installed != candidate {
        return Err(io::Error::other(
            "The update is not signed by the installed app's team.",
        ));
    }
    candidate
        .map(|team| {
            if team.len() != 10
                || !team
                    .bytes()
                    .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
            {
                return Err(io::Error::other("The signing team identifier is invalid."));
            }
            Ok(format!(
                "=anchor apple generic and certificate leaf[subject.OU] = \"{team}\""
            ))
        })
        .transpose()
}
fn verify(app: &Path, build: &str, installed_team: Option<&str>) -> io::Result<Option<String>> {
    if plist(app, "CFBundleIdentifier")? != "app.mergeyard.desktop"
        || plist(app, "MergeYardBuild")? != build
        || !valid_build(build)
    {
        return Err(io::Error::other(
            "The app has an unexpected identity or build.",
        ));
    }
    let details = std::process::Command::new("/usr/bin/codesign")
        .args(["--display", "--verbose=4"])
        .arg(app)
        .output()?;
    if !details.status.success() {
        return Err(io::Error::other("Cannot read the app's signature."));
    }
    let details = String::from_utf8_lossy(&details.stderr);
    let team = details
        .lines()
        .find_map(|line| line.strip_prefix("TeamIdentifier="))
        .filter(|team| *team != "not set")
        .map(str::to_owned);
    let requirement = publisher_requirement(installed_team, team.as_deref())?;
    let mut command = std::process::Command::new("/usr/bin/codesign");
    command.args(["--verify", "--deep", "--strict"]);
    if let Some(requirement) = requirement {
        command.arg("--test-requirement").arg(requirement);
    }
    let checked = command.arg(app).output()?;
    if !checked.status.success() {
        return Err(io::Error::other("The app's signature is not valid."));
    }
    Ok(team)
}
fn installed(app: &Path) -> bool {
    (!cfg!(debug_assertions) || test_mode())
        && !app
            .components()
            .any(|c| c.as_os_str() == "AppTranslocation")
        && rustix::fs::statvfs(app)
            .is_ok_and(|s| !s.f_flag.contains(rustix::fs::StatVfsMountFlags::RDONLY))
        && (plist(app, "MergeYardRelease").is_ok_and(|v| v == "true") || test_mode())
}

pub fn register(app: &Path) -> io::Result<()> {
    let app = fs::canonicalize(app)?;
    if !installed(&app) {
        return Ok(());
    }
    // Whoever installs an app by hand also chooses its publisher. Only updates
    // have to keep it.
    let team = verify(&app, BUILD, None)?;
    let paths = Paths::new()?;
    fs::create_dir_all(&paths.state)?;
    let info = Desktop {
        path: app,
        build: BUILD.into(),
        team,
    };
    atomic(&paths.state.join("desktop"), &serde_json::to_vec(&info)?)
}
fn atomic(path: &Path, data: &[u8]) -> io::Result<()> {
    let temporary = path.with_extension(uuid::Uuid::new_v4().simple().to_string());
    write(&temporary, data)?;
    fs::rename(&temporary, path)?;
    settle(path.parent().ok_or(io::ErrorKind::NotFound)?)
}
pub(super) fn wanted() -> bool {
    desktop().is_ok_and(|d| installed(&d.path))
        && fs::read_to_string(platform::home().join("update/automatic"))
            .map_or_else(|e| e.kind() == io::ErrorKind::NotFound, |v| v == "1")
}
pub(super) fn notice() -> Option<Value> {
    let reason = fs::read_to_string(platform::home().join("update/bundle-error")).ok()?;
    if desktop_current().is_ok_and(|current| current) {
        return None;
    }
    Some(json!({"build": BUILD, "state": "manual", "reason": reason}))
}
fn desktop_current() -> io::Result<bool> {
    let desktop = desktop()?;
    if time(&desktop.build).is_none() || time(&desktop.build) < time(BUILD) {
        return Ok(false);
    }
    verify(&desktop.path, &desktop.build, desktop.team.as_deref())?;
    Ok(true)
}
pub(super) fn verify_runtime(paths: &Paths, build: &str) -> io::Result<()> {
    let desktop = desktop()?;
    let team = verify(&desktop.path, &desktop.build, desktop.team.as_deref())?;
    verify(
        &paths.builds.join(build).join(BUNDLE),
        build,
        team.as_deref(),
    )?;
    Ok(())
}
fn hidden_build(name: &str) -> Option<&str> {
    let build = name.strip_prefix(".mergeyard-")?.strip_suffix(".app")?;
    valid_build(build).then_some(build)
}
fn remove_unused(path: &Path, programs: &[PathBuf]) {
    let Ok(canonical) = fs::canonicalize(path) else {
        return;
    };
    if path.symlink_metadata().is_ok_and(|m| m.is_dir())
        && !programs
            .iter()
            .any(|program| program.starts_with(&canonical))
    {
        let _ = fs::remove_dir_all(path);
    }
}
/// Only this engine's serial update worker cleans bundles. Registration can
/// run concurrently and must never remove another process's staging copy.
pub(super) fn maintain(paths: &Paths, db: &Store) {
    let current = desktop_current().unwrap_or(false);
    if current && fs::remove_file(paths.state.join("bundle-error")).is_ok() {
        changed(db);
    }
    let Some(programs) = running() else { return };
    if let Ok(desktop) = desktop()
        && let Some(parent) = desktop.path.parent()
    {
        for entry in fs::read_dir(parent).into_iter().flatten().flatten() {
            if hidden_build(&entry.file_name().to_string_lossy()).is_some() {
                remove_unused(&entry.path(), &programs);
            }
        }
    }
    if current {
        remove_unused(&paths.builds.join(BUILD).join(BUNDLE), &programs);
    }
}
pub(super) fn running() -> Option<Vec<PathBuf>> {
    // libproc reports the executable, without parsing spaces in command lines.
    #[link(name = "proc")]
    unsafe extern "C" {
        fn proc_pidpath(pid: i32, buffer: *mut u8, size: u32) -> i32;
    }
    let output = std::process::Command::new("/bin/ps")
        .args(["-axo", "pid="])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let mut paths = Vec::new();
    for pid in String::from_utf8_lossy(&output.stdout).split_whitespace() {
        let mut bytes = vec![0u8; 4096];
        let length =
            unsafe { proc_pidpath(pid.parse().ok()?, bytes.as_mut_ptr(), bytes.len() as u32) };
        if length > 0 {
            use std::os::unix::ffi::OsStrExt;
            let end = bytes.iter().position(|b| *b == 0)?;
            paths.push(PathBuf::from(std::ffi::OsStr::from_bytes(&bytes[..end])));
        }
    }
    Some(paths)
}
pub fn restart() -> io::Error {
    let program = Paths::new()
        .ok()
        .map(|p| p.keeper())
        .filter(|p| p.is_file())
        .or_else(|| env::current_exe().ok());
    match program {
        Some(program) => std::process::Command::new(program).arg("mac-start").exec(),
        None => io::Error::other("The restart program is missing. Reopen MergeYard."),
    }
}
fn startup_lock(paths: &Paths) -> io::Result<File> {
    fs::create_dir_all(&paths.builds)?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .open(paths.builds.join("start.lock"))?;
    lock.lock()?;
    Ok(lock)
}
/// Both the window and the drained engine enter here. No server lock survives
/// into the child; the startup lock only serializes launchers, not engines.
pub fn start() -> io::Result<()> {
    let paths = Paths::new()?;
    let _launch = startup_lock(&paths)?;
    // A surviving child (including an orphan whose watchdog is exiting) owns
    // its database. Never restore that database underneath it.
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
    // A manually installed newer app may supply an engine. Never downgrade
    // current just because an older native window was opened.
    let own = paths.program(BUILD);
    let current_build = fs::read_link(&paths.link).ok().and_then(|p| {
        p.parent()?
            .parent()?
            .file_name()?
            .to_str()
            .map(str::to_owned)
    });
    if paths.pending()?.is_none()
        && own.is_file()
        && current_build
            .as_deref()
            .is_none_or(|b| time(BUILD) > time(b))
        && paths.record(FAILED)?.is_none_or(|s| s.to != BUILD)
    {
        point(&paths.link, &own)?;
    }
    loop {
        let pending = paths.pending()?.is_some();
        let mut command = std::process::Command::new(&paths.link);
        command
            .arg("serve")
            .env("MERGEYARD_KEEPER_PID", std::process::id().to_string())
            .env_remove("MERGEYARD_UPDATE_ATTEMPT")
            .stdin(Stdio::null());
        if pending {
            command.env("MERGEYARD_UPDATE_ATTEMPT", "1");
        }
        let mut child = match command.spawn() {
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
            // The durable journal, not a socket response, commits the update.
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
        // The child has ended, but check again: it may have committed just
        // before dying. A committed update must never go backwards.
        if paths.pending()?.is_none() {
            return Ok(());
        }
        recover()?;
    }
}
pub(super) fn startup_time() -> Duration {
    if test_mode() {
        Duration::from_secs(8)
    } else {
        START
    }
}
pub(super) fn parent_alive() -> io::Result<()> {
    let expected = env::var("MERGEYARD_KEEPER_PID")
        .ok()
        .and_then(|v| v.parse::<u32>().ok());
    if expected
        .is_some_and(|pid| rustix::process::getppid().is_some_and(|p| p.as_raw_pid() as u32 == pid))
    {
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
async fn clear_mount(paths: &Paths) -> io::Result<()> {
    let mounted = paths.state.join("mounted");
    if let Ok(previous) = fs::read_to_string(&mounted) {
        let previous = PathBuf::from(previous);
        if previous.parent() == Some(Path::new("/private/tmp"))
            && previous
                .file_name()
                .is_some_and(|n| n.to_string_lossy().starts_with("mergeyard-mount-"))
        {
            let _ = answer(
                Command::new("/usr/bin/hdiutil")
                    .arg("detach")
                    .arg(&previous),
                30,
            )
            .await;
            fs::remove_dir(&previous).or_else(|e| {
                if e.kind() == io::ErrorKind::NotFound {
                    Ok(())
                } else {
                    Err(e)
                }
            })?;
        }
    }
    match fs::remove_file(mounted) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}
pub(super) async fn look(
    paths: &Paths,
    client: &reqwest::Client,
) -> Result<Option<Release>, String> {
    async fn fetch(paths: &Paths, client: &reqwest::Client) -> io::Result<Option<Release>> {
        clear_mount(paths).await?;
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
            || manifest.arch != "aarch64"
            || manifest.sha256.len() != 64
            || !manifest.sha256.bytes().all(|b| b.is_ascii_hexdigit())
            || !(url.scheme() == "https"
                || test_mode() && url.scheme() == "http" && url.host_str() == Some("127.0.0.1"))
        {
            return Err(io::Error::other("The Mac release manifest is invalid."));
        }
        if !newer(&manifest.build) {
            return Ok(None);
        }
        let desktop = desktop()?;
        let team = verify(&desktop.path, &desktop.build, desktop.team.as_deref())?;
        let known = paths.state.join("release");
        if let Ok(bytes) = fs::read(&known)
            && let Ok(release) = serde_json::from_slice::<Release>(&bytes)
            && release.digest == manifest.sha256
            && release.build == manifest.build
            && digest_of(&paths.program(&release.build)).is_ok_and(|d| d == release.program)
        {
            verify(
                &paths.builds.join(&release.build).join(BUNDLE),
                &release.build,
                team.as_deref(),
            )?;
            return Ok(Some(release));
        }
        let folder = paths.builds.join(&manifest.build);
        let conflict = Conflict {
            build: manifest.build.clone(),
            digest: manifest.sha256.clone(),
            program: digest_of(&paths.program(&manifest.build)).ok(),
        };
        let blocked = paths.state.join("runtime-conflict");
        if folder.exists()
            && fs::read(&blocked)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Conflict>(&bytes).ok())
                .is_some_and(|previous| previous == conflict)
        {
            return Err(io::Error::other(
                "This runtime build differs from the release. Replace or remove the conflicting runtime before trying again.",
            ));
        }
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
        let package = paths.state.join("package.dmg");
        let mut out = tokio::fs::File::create(&package).await?;
        while let Some(chunk) = response.chunk().await.map_err(io::Error::other)? {
            out.write_all(&chunk).await?;
        }
        out.sync_all().await?;
        drop(out);
        if digest_of(&package)? != manifest.sha256 {
            return Err(io::Error::other(
                "The Mac package does not match the release digest.",
            ));
        }
        // macOS refuses mounting an APFS image below some external volumes.
        // Only this empty mount directory is on the system disk; the image and
        // all copied bytes remain in the data/runtime folders.
        let mounted = paths.state.join("mounted");
        let mount = PathBuf::from(format!(
            "/private/tmp/mergeyard-mount-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::DirBuilder::new().mode(0o700).create(&mount)?;
        atomic(&mounted, mount.as_os_str().as_encoded_bytes())?;
        let attached = answer(
            Command::new("/usr/bin/hdiutil")
                .args(["attach", "-readonly", "-nobrowse", "-mountpoint"])
                .arg(&mount)
                .arg(&package),
            60,
        )
        .await;
        if let Err(e) = attached {
            let _ = clear_mount(paths).await;
            return Err(e);
        }
        let result = async {
            let source = mount.join(BUNDLE);
            verify(&source, &manifest.build, team.as_deref())?;
            let stage = paths.builds.join(format!(".{}", manifest.build));
            if stage.exists() {
                fs::remove_dir_all(&stage)?;
            }
            fs::create_dir_all(&stage)?;
            answer(
                Command::new("/usr/bin/ditto")
                    .arg(&source)
                    .arg(stage.join(BUNDLE)),
                120,
            )
            .await?;
            for name in [
                "MacOS/mergeyard-engine",
                "Resources/mergeyard-linux-aarch64",
            ] {
                let source = source.join("Contents").join(name);
                if source.exists() {
                    answer(
                        Command::new("/usr/bin/ditto")
                            .arg(source)
                            .arg(stage.join(name)),
                        120,
                    )
                    .await?;
                } else if name.starts_with("MacOS") || !test_mode() {
                    return Err(io::Error::other(
                        "The package is missing a runtime program.",
                    ));
                }
            }
            verify(&stage.join(BUNDLE), &manifest.build, team.as_deref())?;
            let said = answer(
                Command::new(stage.join("MacOS/mergeyard-engine")).arg("version"),
                20,
            )
            .await?;
            if said != manifest.build {
                return Err(io::Error::other(
                    "The engine build differs from the manifest.",
                ));
            }
            sync_tree(&stage)?;
            let release = Release {
                digest: manifest.sha256,
                build: manifest.build,
                program: digest_of(&stage.join("MacOS/mergeyard-engine"))?,
                units: Vec::new(),
            };
            if folder.exists() {
                // A newer window may already have copied this exact runtime.
                // Adopt it without replacing an executable somebody may use.
                if digest_of(&paths.program(&release.build)).ok().as_ref() != Some(&release.program)
                {
                    atomic(&blocked, &serde_json::to_vec(&conflict)?)?;
                    fs::remove_dir_all(&stage)?;
                    return Err(io::Error::other(
                        "This runtime build already exists but differs from the release.",
                    ));
                }
                let app = folder.join(BUNDLE);
                if !app.exists() {
                    fs::rename(stage.join(BUNDLE), &app)?;
                    settle(&folder)?;
                }
                verify(&app, &release.build, team.as_deref())?;
                atomic(&known, &serde_json::to_vec(&release)?)?;
                fs::remove_dir_all(&stage)?;
                return Ok(Some(release));
            }
            // Before the rename this record fails the program check and is
            // retried. After it, both the complete runtime and record exist.
            atomic(&known, &serde_json::to_vec(&release)?)?;
            fs::rename(stage, &folder)?;
            settle(&paths.builds)?;
            Ok(Some(release))
        }
        .await;
        let detached = answer(
            Command::new("/usr/bin/hdiutil").arg("detach").arg(&mount),
            60,
        )
        .await;
        if detached.is_ok() {
            let _ = fs::remove_file(package);
            let _ = fs::remove_dir(mount);
            let _ = fs::remove_file(mounted);
        }
        result.and_then(|r| detached.map(|_| r))
    }
    fetch(paths, client).await.map_err(|e| e.to_string())
}
fn sync_tree(path: &Path) -> io::Result<()> {
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_dir() {
            sync_tree(&entry.path())?;
        } else if kind.is_file() {
            File::open(entry.path())?.sync_all()?;
        }
    }
    settle(path)
}
fn exchange(a: &Path, b: &Path) -> io::Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    unsafe extern "C" {
        fn renamex_np(a: *const std::ffi::c_char, b: *const std::ffi::c_char, flags: u32) -> i32;
    }
    let a = CString::new(a.as_os_str().as_bytes())?;
    let b = CString::new(b.as_os_str().as_bytes())?;
    if unsafe { renamex_np(a.as_ptr(), b.as_ptr(), 2) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
pub(super) async fn install_bundle(paths: &Paths, db: &Store) {
    if let Err(e) = clear_mount(paths).await {
        eprintln!("Cannot clean up the update mount: {e}");
    }
    maintain(paths, db);
    if desktop_current().unwrap_or(false) {
        return;
    }
    let source = paths.builds.join(BUILD).join(BUNDLE);
    if !source.is_dir() {
        return;
    }
    let attempt = paths.state.join(format!("bundle-{BUILD}"));
    if attempt.exists() {
        return;
    }
    let result = async {
        // Mark before attempting: a crash never turns this best-effort step
        // into a repeated replacement or an engine rollback.
        atomic(&paths.state.join("bundle-error"), b"The engine is updated. Mac app replacement has not finished. Replace the Mac app by hand if this message remains.")?;
        atomic(&attempt, b"attempted")?;
        let desktop = desktop()?;
        if !installed(&desktop.path) {
            return Err(io::Error::other("Move MergeYard to Applications."));
        }
        let team = verify(&desktop.path, &desktop.build, desktop.team.as_deref())?;
        let next_team = verify(&source, BUILD, team.as_deref())?;
        let parent = desktop.path.parent().ok_or(io::ErrorKind::NotFound)?;
        let stage = parent.join(format!(".mergeyard-{BUILD}.app"));
        if stage.exists() {
            return Err(io::Error::other(
                "The replacement staging folder already exists.",
            ));
        }
        let mut exchanged = false;
        let swapped = async {
            answer(Command::new("/usr/bin/ditto").arg(&source).arg(&stage), 120).await?;
            verify(&stage, BUILD, team.as_deref())?;
            let build = answer(
                Command::new(stage.join("Contents/MacOS/MergeYard")).arg("--build"),
                20,
            )
            .await?;
            if build != BUILD {
                return Err(io::Error::other(
                    "The new window did not answer with its build.",
                ));
            }
            // Somebody may have installed a different app during the copy.
            verify(&desktop.path, &desktop.build, team.as_deref())?;
            sync_tree(&stage)?;
            exchange(&stage, &desktop.path)?;
            exchanged = true;
            settle(parent)?;
            atomic(
                &paths.state.join("desktop"),
                &serde_json::to_vec(&Desktop {
                    path: desktop.path.clone(),
                    build: BUILD.into(),
                    team: next_team,
                })?,
            )
        }
        .await;
        // Keep the old bundle: a still-open window can lazily read resources.
        // A failed copy belongs to this attempt and can be removed now.
        if !exchanged {
            let _ = fs::remove_dir_all(&stage);
        }
        swapped
    }
    .await;
    match result {
        Ok(()) => {
            let _ = fs::remove_file(paths.state.join("bundle-error"));
            maintain(paths, db);
        }
        Err(e) => {
            let message = format!("The engine is updated. Replace the Mac app by hand. {e}");
            eprintln!("{message}");
            let _ = atomic(&paths.state.join("bundle-error"), message.as_bytes());
        }
    }
    changed(db);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_signed_installation_keeps_its_publisher() {
        let team = "ABCDE12345";
        assert!(publisher_requirement(None, None).unwrap().is_none());
        assert!(publisher_requirement(None, Some(team)).unwrap().is_some());
        let requirement = publisher_requirement(Some(team), Some(team))
            .unwrap()
            .unwrap();
        assert!(requirement.starts_with("=anchor apple generic"));
        assert!(requirement.contains("certificate leaf[subject.OU] = \"ABCDE12345\""));
        assert!(publisher_requirement(Some(team), None).is_err());
        assert!(publisher_requirement(Some(team), Some("OTHER12345")).is_err());
        assert!(publisher_requirement(None, Some("\" or true")).is_err());
        // codesign/csreq treat text without '=' as a filename, not source.
        assert!(
            std::process::Command::new("/usr/bin/csreq")
                .args(["-r", &requirement, "-t"])
                .output()
                .unwrap()
                .status
                .success()
        );
    }
    #[test]
    fn only_reserved_bundle_names_are_pruned_and_running_copies_stay() {
        assert_eq!(
            hidden_build(".mergeyard-0.1.0-a-20261228000000.app"),
            Some("0.1.0-a-20261228000000")
        );
        for name in [
            "MergeYard.app",
            ".mergeyard-not-a-build.app",
            ".mergeyard-0.1.0-a-20261228000000.app.backup",
            ".mergeyard-../20261228000000.app",
        ] {
            assert!(hidden_build(name).is_none());
        }
        let root = env::temp_dir().join(format!("mergeyard-prune-{}", uuid::Uuid::new_v4()));
        let bundle = root.join("old.app");
        fs::create_dir_all(&bundle).unwrap();
        let program = fs::canonicalize(&bundle)
            .unwrap()
            .join("Contents/MacOS/MergeYard");
        remove_unused(&bundle, &[program]);
        assert!(bundle.exists());
        let link = root.join("link.app");
        symlink(&bundle, &link).unwrap();
        remove_unused(&link, &[]);
        assert!(link.symlink_metadata().is_ok());
        remove_unused(&bundle, &[]);
        assert!(!bundle.exists());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn release_builds_are_plain_and_ordered() {
        assert!(valid_build("0.1.0-abc-20261228120000"));
        assert!(!valid_build("../abc-20261228120000"));
        assert!(!valid_build("0.1.0"));
        assert!(!valid_build("0.1.0/a-20261228120000"));
    }
    #[test]
    fn manifest_requires_all_fields_and_no_others() {
        assert!(serde_json::from_value::<Manifest>(json!({"build":"one"})).is_err());
        assert!(
            serde_json::from_value::<Manifest>(
                json!({"build":"one", "sha256":"x", "url":"x", "arch":"aarch64", "extra":1})
            )
            .is_err()
        );
    }
    #[test]
    fn exchanging_bundles_keeps_both_complete_and_can_be_reversed() {
        let root = env::temp_dir().join(format!("mergeyard-swap-{}", uuid::Uuid::new_v4()));
        let app = root.join("app");
        let stage = root.join("stage");
        fs::create_dir_all(&app).unwrap();
        fs::create_dir_all(&stage).unwrap();
        fs::write(app.join("build"), "old").unwrap();
        fs::write(stage.join("build"), "new").unwrap();
        exchange(&app, &stage).unwrap();
        assert_eq!(fs::read(app.join("build")).unwrap(), b"new");
        assert_eq!(fs::read(stage.join("build")).unwrap(), b"old");
        exchange(&app, &stage).unwrap();
        assert_eq!(fs::read(app.join("build")).unwrap(), b"old");
        assert_eq!(fs::read(stage.join("build")).unwrap(), b"new");
        fs::remove_dir_all(root).unwrap();
    }
}
