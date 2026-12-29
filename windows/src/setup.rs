//! MergeYard-Setup.exe: installs MergeYard for the user who runs it, without
//! administrator rights. It carries the same package as an automatic update.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod common;
use common::*;
use std::{
    env, fs, io,
    os::windows::process::CommandExt,
    path::Path,
    process::{Command, Stdio},
};

static PAYLOAD: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/payload.zip"));

fn main() {
    let quiet = env::args().skip(1).any(|a| a == "--quiet" || a == "/S");
    if let Err(e) = install(quiet) {
        let text = format!("MergeYard could not be installed. {e}");
        if quiet {
            eprintln!("{text}");
        } else {
            message(&text, true);
        }
        std::process::exit(1);
    }
}

/// The tar of Windows reads ZIP files.
fn unpack(package: &Path, into: &Path) -> io::Result<()> {
    let tar = env::var_os("SystemRoot")
        .map(|root| Path::new(&root).join(r"System32\tar.exe"))
        .filter(|tar| tar.is_file())
        .unwrap_or_else(|| "tar.exe".into());
    let done = Command::new(tar)
        .arg("-xf")
        .arg(package)
        .arg("-C")
        .arg(into)
        .creation_flags(NO_WINDOW)
        .status()?;
    if done.success() {
        Ok(())
    } else {
        Err(io::Error::other("Cannot unpack the programs."))
    }
}

fn install(quiet: bool) -> io::Result<()> {
    if PAYLOAD.is_empty() {
        return Err(io::Error::other(
            "This installer was built without MergeYard in it.",
        ));
    }
    let stage = env::temp_dir().join(format!("mergeyard-setup-{}", std::process::id()));
    let _ = fs::remove_dir_all(&stage);
    let files = stage.join("files");
    fs::create_dir_all(&files)?;
    let result = (|| {
        let package = stage.join("package.zip");
        fs::write(&package, PAYLOAD)?;
        unpack(&package, &files)?;
        for name in [APP, ENGINE, LINUX] {
            if !files.join(name).is_file() {
                return Err(io::Error::other(format!("The package has no {name}.")));
            }
        }
        let out = Command::new(files.join(ENGINE))
            .arg("version")
            .creation_flags(NO_WINDOW)
            .output()?;
        let build = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        if !out.status.success() || build.is_empty() {
            return Err(io::Error::other(
                "The engine in the package does not start.",
            ));
        }
        let folder = install_dir();
        fs::create_dir_all(&folder)?;
        replace(&folder, &files, &[APP, ENGINE, LINUX])?;
        Ok((folder, build))
    })();
    let _ = fs::remove_dir_all(&stage);
    let (folder, build) = result?;
    let app = folder.join(APP);
    let quoted = format!("\"{}\"", app.display());
    for (name, value) in [
        ("DisplayName", "MergeYard".to_owned()),
        ("DisplayVersion", build),
        ("Publisher", "MergeYard".to_owned()),
        ("DisplayIcon", app.display().to_string()),
        ("InstallLocation", folder.display().to_string()),
        ("UninstallString", format!("{quoted} --uninstall")),
        (
            "QuietUninstallString",
            format!("{quoted} --uninstall --quiet"),
        ),
    ] {
        set_value(UNINSTALL, name, &value)?;
    }
    start_at_sign_in(&app, true)?;
    user_path(&folder, true)?;
    if let Err(e) = make_shortcut(&app) {
        eprintln!("{e}");
    }
    // An app that runs already hands over to the new one.
    if !tell_app("replace") {
        let mut command = Command::new(&app);
        if quiet {
            command.arg("--background");
        }
        // The tray app outlives setup. A caller capturing the installer's
        // output must get EOF as soon as the installer exits.
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
    }
    Ok(())
}
