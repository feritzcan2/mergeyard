//! A job's access to GitHub. The server hands the job a token when it opens
//! the folder. The token of a GitHub App ends after an hour and an agent can
//! work for three, so the job asks the server for a newer one when it needs it.
use crate::github::{self, Access};
use axum::{
    Json,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env, fmt, fs,
    io::{self, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::process::Command;

/// A token is used again for this long. It then still has half an hour left.
const KEEP: u64 = 5 * 60;
const FILE: &str = "github.json";

#[derive(Clone, Deserialize, Serialize)]
pub struct Pass {
    token: String,
    /// Asks the server for a newer token.
    key: String,
    /// Whose commits these are. Empty when the job cannot push.
    name: String,
    email: String,
}
impl Pass {
    pub(crate) fn email(&self) -> &str {
        &self.email
    }
}
impl fmt::Debug for Pass {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Pass")
    }
}

// The server's side.

static OPEN: LazyLock<Mutex<HashMap<String, (String, Access)>>> = LazyLock::new(Default::default);

/// While this exists, the job can get new tokens.
#[derive(Debug)]
pub struct Grant {
    key: String,
    access: Access,
}
impl Grant {
    pub(crate) fn access(&self) -> Access {
        self.access
    }
}
impl Drop for Grant {
    fn drop(&mut self) {
        OPEN.lock().unwrap().remove(&self.key);
    }
}
/// The keys that can still get a token. Nobody may see them.
pub(super) fn keys() -> Vec<String> {
    OPEN.lock().unwrap().keys().cloned().collect()
}
/// None means that the server has no credential for this repository.
pub(crate) async fn grant(repo: &str, wanted: Access) -> Result<Option<(Pass, Grant)>, String> {
    let Some((credential, access)) = github::lend(repo, wanted).await.map_err(|e| e.1)? else {
        return Ok(None);
    };
    let (name, email) = if access == Access::Publish {
        github::identity(&credential).await.map_err(|e| e.1)?
    } else {
        Default::default()
    };
    let key = uuid::Uuid::new_v4().simple().to_string();
    let known = (repo.to_owned(), access);
    OPEN.lock().unwrap().insert(key.clone(), known);
    let pass = Pass {
        token: credential.token().into(),
        key: key.clone(),
        name,
        email,
    };
    Ok(Some((pass, Grant { key, access })))
}
pub async fn serve(headers: HeaderMap) -> Response {
    let known = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok()?.strip_prefix("Bearer "))
        .and_then(|key| OPEN.lock().unwrap().get(key).cloned());
    let Some((repo, access)) = known else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    match github::lend(&repo, access).await {
        Ok(Some((credential, _))) => Json(json!({"token":credential.token()})).into_response(),
        _ => StatusCode::BAD_GATEWAY.into_response(),
    }
}

// The computer's side.

/// What the job's folder keeps, next to the source and never inside it.
#[derive(Deserialize, Serialize)]
struct Kept {
    server: String,
    repo: String,
    fetched: u64,
    pass: Pass,
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}
impl Kept {
    fn read(file: &Path) -> Option<Self> {
        serde_json::from_slice(&fs::read(file).ok()?).ok()
    }
    /// Programs of one job can renew at the same time.
    fn save(&self, file: &Path) -> io::Result<()> {
        let temporary = file.with_extension(uuid::Uuid::new_v4().simple().to_string());
        fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&temporary)?
            .write_all(&serde_json::to_vec(self)?)?;
        fs::rename(temporary, file)
    }
    /// With a new token if this one is not recent. If the server does not
    /// answer, the old one may still work.
    async fn renew(mut self, file: &Path) -> Self {
        if now().saturating_sub(self.fetched) < KEEP {
            return self;
        }
        let reply = super::client::http()
            .post(format!("{}/computers/credential", self.server))
            .header("origin", &self.server)
            .bearer_auth(&self.pass.key)
            .timeout(Duration::from_secs(40))
            .send()
            .await;
        if let Ok(reply) = reply
            && reply.status().is_success()
            && let Ok(body) = reply.json::<Value>().await
            && let Some(token) = body["token"].as_str()
        {
            self.pass.token = token.into();
            self.fetched = now();
            let _ = self.save(file);
        }
        self
    }
}

fn quoted(path: &Path) -> String {
    format!("'{}'", path.to_string_lossy().replace('\'', r"'\''"))
}
/// This program. An update can replace the file while it runs, and Linux then
/// reports a path that does not exist.
static PROGRAM: LazyLock<Option<PathBuf>> = LazyLock::new(|| env::current_exe().ok());
pub(super) fn remember() {
    LazyLock::force(&PROGRAM);
}
fn helper() -> io::Result<String> {
    let program = PROGRAM.as_deref().ok_or(io::ErrorKind::NotFound)?;
    Ok(format!("{} credential", quoted(program)))
}
pub(super) fn given(job: &Path) -> bool {
    job.join(FILE).exists()
}
/// Saves the access in the job's folder, with what keeps it working there.
pub(super) async fn keep(job: &Path, repo: &str, pass: Pass, server: &str) -> io::Result<()> {
    Kept {
        server: server.into(),
        repo: repo.into(),
        fetched: now(),
        pass,
    }
    .save(&job.join(FILE))?;
    let fresh = format!(
        "if fresh=$({} token); then export GH_TOKEN=\"$fresh\" GITHUB_TOKEN=\"$fresh\"; fi\nunset fresh\n",
        helper()?
    );
    let bin = job.join("bin");
    fs::create_dir_all(&bin)?;
    // GitHub's program takes the token from its environment only, and one
    // command can run for longer than a token lasts.
    if let Some(gh) = super::local::installed("gh").await {
        fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o700)
            .open(bin.join("gh"))?
            .write_all(format!("#!/bin/sh\n{fresh}exec {} \"$@\"\n", quoted(&gh)).as_bytes())?;
    }
    // Claude Code runs this before each of its commands.
    fs::write(
        job.join("github.sh"),
        format!("export PATH={}:\"$PATH\"\n{fresh}", quoted(&bin)),
    )
}
/// Gives a program of the job its access. The settings go through the
/// environment, so neither the user's Git settings nor the repository change.
pub(super) async fn apply(
    command: &mut Command,
    job: &Path,
    values: &[(String, String)],
    path: &str,
) {
    let file = job.join(FILE);
    let Some(kept) = Kept::read(&file) else {
        return;
    };
    let Ok(helper) = helper() else { return };
    let Kept { repo, pass, .. } = kept.renew(&file).await;
    let site = "https://github.com";
    // Tests replace GitHub with a server on this computer.
    let host = crate::review::endpoint(site);
    let mut settings = Vec::new();
    // Only for the job's own repository. Everything else on GitHub keeps the
    // sign-in of this computer, so a build can still fetch what it depends on.
    for address in [format!("{host}/{repo}.git"), format!("{host}/{repo}")] {
        let name = format!("credential.{address}.helper");
        // The empty value sets the user's own sign-in aside for this address.
        settings.push((name.clone(), String::new()));
        settings.push((name, format!("!{helper} git")));
    }
    // A user's rule for all of GitHub could turn the address into SSH.
    for rule in ["insteadOf", "pushInsteadOf"] {
        let name = format!("url.{host}/{repo}.{rule}");
        settings.push((name, format!("{site}/{repo}")));
    }
    if !pass.name.is_empty() {
        command
            .env("GIT_AUTHOR_NAME", &pass.name)
            .env("GIT_AUTHOR_EMAIL", &pass.email)
            .env("GIT_COMMITTER_NAME", &pass.name)
            .env("GIT_COMMITTER_EMAIL", &pass.email);
        // The user's key does not belong to this account.
        for name in ["commit.gpgSign", "tag.gpgSign"] {
            settings.push((name.into(), "false".into()));
        }
    }
    let first = values
        .iter()
        .find(|(key, _)| key == "GIT_CONFIG_COUNT")
        .and_then(|(_, count)| count.parse::<usize>().ok())
        .unwrap_or_default();
    for (n, (key, value)) in settings.iter().enumerate() {
        command
            .env(format!("GIT_CONFIG_KEY_{}", first + n), key)
            .env(format!("GIT_CONFIG_VALUE_{}", first + n), value);
    }
    let mut paths = vec![job.join("bin")];
    paths.extend(env::split_paths(path));
    if let Ok(paths) = env::join_paths(paths) {
        command.env("PATH", paths);
    }
    command
        .env("GIT_CONFIG_COUNT", (first + settings.len()).to_string())
        .env("GH_TOKEN", &pass.token)
        .env("GITHUB_TOKEN", &pass.token)
        .env("MERGEYARD_GITHUB", &file)
        .env("CLAUDE_ENV_FILE", job.join("github.sh"));
}

/// Codex starts a new shell for each command and has no script of its own for
/// them. The shells read one themselves, so each command gets a current token.
/// The user's own file comes first, and programs of the command see their
/// usual settings.
pub(super) fn refresh_in_shells(command: &mut Command, job: &Path) {
    let script = job.join("github.sh");
    if !script.exists() {
        return;
    }
    let shells = job.join("shells");
    let before = |name: &str| {
        let set = command.as_std().get_envs().find(|(key, _)| *key == name);
        set.and_then(|(_, value)| value).map(PathBuf::from)
    };
    let restore = |name: &str| match before(name) {
        Some(value) => format!("export {name}={}\n", quoted(&value)),
        None => format!("unset {name}\n"),
    };
    let usual = restore("ZDOTDIR") + &restore("BASH_ENV");
    let ready = fs::create_dir_all(&shells)
        .and_then(|()| {
            let own =
                r#"if [ -r "${ZDOTDIR:-$HOME}/.zshenv" ]; then . "${ZDOTDIR:-$HOME}/.zshenv"; fi"#;
            let text = format!("{}{own}\n. {}\n", usual, quoted(&script));
            fs::write(shells.join(".zshenv"), text)
        })
        .and_then(|()| {
            let own = r#"if [ -n "${BASH_ENV:-}" ] && [ -r "$BASH_ENV" ]; then . "$BASH_ENV"; fi"#;
            let text = format!("{}{own}\n. {}\n", usual, quoted(&script));
            fs::write(shells.join("bash"), text)
        });
    // Without them the first token still works for as long as it lasts.
    if ready.is_ok() {
        command
            .env("ZDOTDIR", &shells)
            .env("BASH_ENV", shells.join("bash"));
    }
}

/// `mergeyard credential`: a program of the job asks for the current token.
/// Git adds `get` to the command, or tells whether the token worked.
pub async fn print(style: Option<&str>) -> io::Result<()> {
    let git = style == Some("git");
    if git && env::args().nth(3).is_none_or(|request| request != "get") {
        return Ok(());
    }
    let file = env::var_os("MERGEYARD_GITHUB")
        .map(PathBuf::from)
        .ok_or_else(|| io::Error::other("Only a job of MergeYard can use this command."))?;
    let kept = Kept::read(&file).ok_or_else(|| io::Error::other("The job has ended."))?;
    let token = kept.renew(&file).await.pass.token;
    if git {
        println!("username=x-access-token\npassword={token}");
    } else {
        println!("{token}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn every_command_gets_a_new_token_and_keeps_the_users_own_file() {
        let job = env::temp_dir().join(format!("mergeyard-shells-{}", uuid::Uuid::new_v4()));
        let own = job.join("own");
        fs::create_dir_all(&own).unwrap();
        fs::write(own.join(".zshenv"), "export MINE=zsh\n").unwrap();
        fs::write(own.join("bash"), "export MINE=bash\n").unwrap();
        let token = job.join("token");
        let script = format!("export GH_TOKEN=$(cat {})\n", quoted(&token));
        fs::write(job.join("github.sh"), script).unwrap();
        for shell in ["bash", "zsh"] {
            let path = Path::new("/bin").join(shell);
            if !path.exists() {
                continue;
            }
            for now in ["first", "second"] {
                fs::write(&token, now).unwrap();
                let mut command = Command::new(&path);
                command
                    .env("ZDOTDIR", &own)
                    .env("BASH_ENV", own.join("bash"))
                    .env("GH_TOKEN", "old");
                refresh_in_shells(&mut command, &job);
                let out = command
                    .args(["-c", "echo $GH_TOKEN $MINE $ZDOTDIR $BASH_ENV"])
                    .output()
                    .await
                    .unwrap();
                let expected = format!(
                    "{now} {shell} {} {}\n",
                    own.display(),
                    own.join("bash").display()
                );
                assert_eq!(String::from_utf8_lossy(&out.stdout), expected);
            }
        }
        fs::remove_dir_all(job).unwrap();
    }
}
