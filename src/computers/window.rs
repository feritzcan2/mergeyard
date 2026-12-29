//! The window of the operating system to choose a folder. It opens on the screen
//! of this computer, so it helps only a person who sits there.
use super::local;
use std::path::PathBuf;
use tokio::process::Command;

const TITLE: &str = "Choose the folder of your repository";
/// A person may look around for a while.
pub(super) const SECONDS: u64 = 900;

/// Stands in for the window in tests, with the folder that a person chooses.
fn fixture() -> Option<String> {
    std::env::var("MERGEYARD_FIXTURE_WINDOW")
        .ok()
        .filter(|_| cfg!(debug_assertions))
}

#[cfg(target_os = "macos")]
async fn window() -> Option<Command> {
    // This program is in the background, and so its window would be as well.
    let script = format!(
        "ObjC.import('AppKit');
         const app = $.NSApplication.sharedApplication;
         app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
         const panel = $.NSOpenPanel.openPanel;
         panel.canChooseDirectories = true;
         panel.canChooseFiles = false;
         panel.message = '{TITLE}';
         panel.prompt = 'Choose';
         panel.level = $.NSFloatingWindowLevel;
         app.activateIgnoringOtherApps(true);
         panel.runModal == $.NSModalResponseOK ? panel.URL.path.js : ''"
    );
    let mut run = Command::new("/usr/bin/osascript");
    run.args(["-l", "JavaScript", "-e", &script]);
    Some(run)
}
#[cfg(windows)]
async fn window() -> Option<Command> {
    let script = format!(
        "[Console]::OutputEncoding=[Text.Encoding]::UTF8
         Add-Type -AssemblyName System.Windows.Forms
         $top=New-Object Windows.Forms.Form -Property @{{TopMost=$true}}
         $ask=New-Object Windows.Forms.FolderBrowserDialog -Property @{{Description='{TITLE}';ShowNewFolderButton=$false}}
         if($ask.ShowDialog($top) -eq 'OK'){{[Console]::Out.WriteLine($ask.SelectedPath)}}"
    );
    let mut run = Command::new("powershell");
    run.args(["-NoProfile", "-STA", "-Command", &script]);
    Some(run)
}
#[cfg(not(any(target_os = "macos", windows)))]
async fn window() -> Option<Command> {
    let screen = ["DISPLAY", "WAYLAND_DISPLAY"];
    if !screen
        .iter()
        .any(|name| std::env::var_os(name).is_some_and(|value| !value.is_empty()))
    {
        return None;
    }
    if let Some((program, _)) = local::tool("zenity").await {
        let mut run = Command::new(program);
        run.args(["--file-selection", "--directory", "--title", TITLE]);
        return Some(run);
    }
    let (program, _) = local::tool("kdialog").await?;
    let mut run = Command::new(program);
    run.args(["--title", TITLE, "--getexistingdirectory"]);
    Some(run)
}

pub(super) async fn available() -> bool {
    fixture().is_some() || window().await.is_some()
}
/// The folder that the person chose. None if they closed the window.
pub(super) async fn choose() -> Result<Option<PathBuf>, String> {
    let mut chosen = String::new();
    if let Some(path) = fixture() {
        chosen = path;
    } else {
        let run = window()
            .await
            .ok_or("This computer has no window to choose a folder.")?;
        let done = local::follow(run, b"", SECONDS, &mut |line| {
            chosen = line.into();
            Ok(())
        })
        .await?;
        // The programs on Linux end with 1 when the window is closed.
        if done.code != 0 && !(cfg!(target_os = "linux") && done.code == 1) {
            return Err(format!("The window did not open. {}", done.out.trim()));
        }
    }
    Ok((!chosen.is_empty()).then(|| chosen.into()))
}
