//! Installs GitHub CLI for this computer's user, from its official release. A
//! job gives it the access to GitHub, so nobody has to sign in to it.
use super::{Reply, client, endpoint, local, system};
use ring::digest::{SHA256, digest};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{process::Command, time::timeout};

pub(super) const ID: &str = "gh";
pub(super) const PROGRAM: &str = "gh";

/// One that is already there stays as it is.
pub(super) async fn install(seconds: u64) -> Result<Reply, String> {
    if local::program(PROGRAM).await.is_none() {
        timeout(Duration::from_secs(seconds), fetch())
            .await
            .map_err(|_| "The installation took too long. Try again.")??;
    }
    // This also lets the next jobs find it.
    if local::tool(PROGRAM).await.is_none() {
        return Err(
            "GitHub CLI was installed, but was not found on this computer afterwards.".into(),
        );
    }
    Ok(Reply::default())
}

async fn fetch() -> Result<(), String> {
    let system = match env::consts::OS {
        "macos" => "macOS",
        other => other,
    };
    let arch = match env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        other => other,
    };
    let kind = if system == "linux" { "tar.gz" } else { "zip" };
    let releases = endpoint("https://github.com") + "/cli/cli/releases";
    let client = client::http();
    // It leads to the page of the newest release, which has the version.
    let page = get(&client, &format!("{releases}/latest")).await?;
    let version = page
        .url()
        .path_segments()
        .and_then(|mut parts| parts.next_back())
        .and_then(|tag| tag.strip_prefix('v'))
        .filter(|v| {
            v.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
        })
        .ok_or("GitHub did not say which version of GitHub CLI is the newest.")?
        .to_owned();
    let folder = format!("{releases}/download/v{version}");
    let name = format!("gh_{version}_{system}_{arch}");
    let archive = format!("{name}.{kind}");
    let sums = get(&client, &format!("{folder}/gh_{version}_checksums.txt")).await?;
    let sums = sums.text().await.map_err(failed)?;
    let expected = sums
        .lines()
        .filter_map(|line| line.split_once(char::is_whitespace))
        .find(|(_, file)| file.trim_start() == archive)
        .map(|(sum, _)| sum.to_lowercase())
        .ok_or_else(|| format!("GitHub CLI {version} has no package for {system} {arch}."))?;
    let data = get(&client, &format!("{folder}/{archive}")).await?;
    let data = data.bytes().await.map_err(failed)?;
    let sum = digest(&SHA256, &data);
    let sum: String = sum.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    if sum != expected {
        return Err(format!(
            "The download of GitHub CLI {version} does not match its published checksum. Nothing was installed. Try again."
        ));
    }
    let values = local::environment().await;
    let folder = system::agent_folders(&values)
        .into_iter()
        .next()
        .ok_or("The user of this computer has no home folder.")?;
    place(&folder, &name, &data)
        .await
        .map_err(|e| format!("Cannot install GitHub CLI in {}: {e}", folder.display()))
}
fn failed(e: reqwest::Error) -> String {
    format!("Cannot download GitHub CLI: {}", client::reason(&e))
}
async fn get(client: &reqwest::Client, url: &str) -> Result<reqwest::Response, String> {
    let reply = client.get(url).send().await;
    reply.and_then(|r| r.error_for_status()).map_err(failed)
}

/// Goes away with everything in it, also when the installation is cancelled.
struct Stage(PathBuf);
impl Drop for Stage {
    fn drop(&mut self) {
        let _ = local::remove(&self.0);
    }
}
/// Puts the program there once it is complete and starts.
async fn place(folder: &Path, name: &str, data: &[u8]) -> io::Result<()> {
    fs::create_dir_all(folder)?;
    // On the same disk, so that the last step is a single one.
    let stage = Stage(folder.join(format!(".gh-{}", uuid::Uuid::new_v4())));
    fs::create_dir(&stage.0)?;
    let archive = stage.0.join("archive");
    fs::write(&archive, data)?;
    let mut tar = Command::new(system::tar());
    tar.args(["--no-same-owner", "-xf"])
        .arg(&archive)
        .arg("-C")
        .arg(&stage.0);
    run(tar, "The package cannot be unpacked").await?;
    let file = format!("{PROGRAM}{}", env::consts::EXE_SUFFIX);
    // The package for Windows has no folder around it.
    let program = [stage.0.join(name), stage.0.clone()]
        .map(|root| root.join("bin").join(&file))
        .into_iter()
        .find(|program| program.is_file())
        .ok_or_else(|| io::Error::other("The package has no such program."))?;
    let mut version = Command::new(&program);
    version.arg("--version");
    run(version, "The program does not start").await?;
    // Unlike a move, this never replaces a file.
    fs::hard_link(&program, folder.join(&file)).map_err(|e| match e.kind() {
        io::ErrorKind::AlreadyExists => io::Error::other(format!(
            "{file} is already there, but cannot be used. Remove it first."
        )),
        _ => e,
    })
}
async fn run(mut command: Command, problem: &str) -> io::Result<()> {
    let out = command
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output()
        .await?;
    if out.status.success() {
        return Ok(());
    }
    let said = String::from_utf8_lossy(&out.stderr);
    Err(io::Error::other(format!("{problem}. {}", said.trim())))
}
