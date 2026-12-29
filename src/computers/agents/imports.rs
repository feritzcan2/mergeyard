//! Subscription credentials are checked and saved only where the agent runs.
use super::{claude, codex, home, value};
use crate::computers::{Reply, local, system};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fmt, fs,
    io::{self, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::process::Command;

#[derive(Clone, Deserialize, Serialize)]
#[serde(transparent)]
pub struct Credential(String);
impl fmt::Debug for Credential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[credential]")
    }
}
impl Credential {
    pub fn valid_size(&self) -> bool {
        !self.0.trim().is_empty() && self.0.len() <= 65536
    }
}

const TOKEN: &str = "CLAUDE_CODE_OAUTH_TOKEN";
const FILE: &str = "mergeyard-token";
const SAVE_ERROR: &str = "Cannot save the sign-in. Check the agent's configuration folder permissions and free disk space.";

pub(super) fn values(run: &Command) -> Vec<(String, String)> {
    run.as_std()
        .get_envs()
        .filter_map(|(k, v)| Some((k.to_str()?.into(), v?.to_str()?.into())))
        .collect()
}
pub(super) fn folder(values: &[(String, String)], variable: &str, default: &str) -> PathBuf {
    value(values, variable)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home(values).join(default))
}
pub(super) fn claude_file(run: &Command) -> PathBuf {
    folder(&values(run), "CLAUDE_CONFIG_DIR", ".claude").join(FILE)
}
pub(super) fn forget_token(file: &Path) -> Result<(), String> {
    match fs::remove_file(file) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("The browser sign-in succeeded, but the imported Claude token could not be removed. Check permissions in Claude's configuration folder.".into()),
    }
}

/// Project values win. A project's own configuration folder selects its own
/// token too. Read on every start, including in an already running container.
pub(in crate::computers) fn overlay(
    base: &[(String, String)],
    own: &[(String, String)],
) -> Vec<(String, String)> {
    let mut resolved = base.to_vec();
    resolved.retain(|(key, _)| !own.iter().any(|(k, _)| system::matches_key(k, key)));
    resolved.extend_from_slice(own);
    let file = folder(&resolved, "CLAUDE_CONFIG_DIR", ".claude").join(FILE);
    let mut result = base.to_vec();
    if !own.iter().any(|(key, _)| system::matches_key(key, TOKEN))
        && let Ok(token) = fs::read_to_string(file)
    {
        result.retain(|(key, _)| !system::matches_key(key, TOKEN));
        result.push((TOKEN.into(), token));
    }
    result
}

/// A private staging directory on the same filesystem as the destination.
/// Cancellation drops it after the checking process has been stopped.
struct Stage(PathBuf);
impl Stage {
    fn new(parent: &Path) -> Result<Self, String> {
        system::private(parent).map_err(|_| SAVE_ERROR)?;
        let stage = Self(parent.join(format!(".mergeyard-import-{}", uuid::Uuid::new_v4())));
        system::private(&stage.0).map_err(|_| SAVE_ERROR)?;
        Ok(stage)
    }
    fn write(&self, name: &str, bytes: &[u8]) -> Result<PathBuf, String> {
        let path = self.0.join(name);
        let mut file = system::secret(&path).map_err(|_| SAVE_ERROR)?;
        file.write_all(bytes)
            .and_then(|()| file.sync_all())
            .map_err(|_| SAVE_ERROR)?;
        Ok(path)
    }
}
impl Drop for Stage {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
async fn replace(from: &Path, to: &Path) -> Result<(), String> {
    for attempt in 0..10 {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == io::ErrorKind::PermissionDenied && attempt < 9 => {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(_) => return Err(SAVE_ERROR.into()),
        }
    }
    Err(SAVE_ERROR.into())
}
fn token(text: &str) -> Result<String, String> {
    let token: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    if token.starts_with("sk-ant-api") {
        return Err("This is an API key. Use a subscription token from claude setup-token.".into());
    }
    if token.is_empty() || token.len() > 4096 || !token.bytes().all(|b| b.is_ascii_graphic()) {
        return Err("Paste the subscription token printed by claude setup-token.".into());
    }
    Ok(token)
}
fn auth(text: &str) -> Result<Value, String> {
    let parsed: Value = serde_json::from_str(text)
        .map_err(|_| "Choose a Codex auth.json file containing a ChatGPT sign-in.")?;
    if !parsed["OPENAI_API_KEY"].is_null() {
        return Err(
            "This file contains an API key. Import a ChatGPT subscription sign-in instead.".into(),
        );
    }
    if !["id_token", "access_token", "refresh_token"]
        .iter()
        .all(|key| {
            parsed["tokens"][key]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty())
        })
        || parsed["auth_mode"]
            .as_str()
            .is_some_and(|mode| mode != "chatgpt")
    {
        return Err("The file has no complete ChatGPT sign-in. Export auth.json after signing in with ChatGPT.".into());
    }
    Ok(parsed)
}

pub(in crate::computers) async fn import(
    agent: &str,
    credential: Credential,
) -> Result<Reply, String> {
    if !credential.valid_size() {
        return Err("The credential must contain at most 64 KB.".into());
    }
    let run = local::program(agent)
        .await
        .ok_or("Install the agent on this computer before importing its sign-in.")?;
    match agent {
        "claude" => import_claude(run, &credential.0).await?,
        "codex" => import_codex(run, &credential.0).await?,
        _ => return Err("This computer does not know this agent. Update MergeYard there.".into()),
    }
    Ok(Reply::default())
}
/// Claude's JSON can span several lines. Keep it bounded and never report it.
pub(super) async fn response(run: Command, input: &[u8], seconds: u64) -> Result<(i32, Value), ()> {
    let mut output = String::new();
    let done = local::follow(run, input, seconds, &mut |text| {
        if output.len() + text.len() > 65536 {
            return Err("The sign-in check returned too much output.".into());
        }
        output.push_str(text);
        output.push('\n');
        Ok(())
    })
    .await
    .map_err(|_| ())?;
    Ok((done.code, serde_json::from_str(&output).map_err(|_| ())?))
}

async fn import_claude(mut run: Command, text: &str) -> Result<(), String> {
    let candidate = token(text)?;
    let environment = values(&run);
    for key in [
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY",
    ] {
        if value(&environment, key).is_some_and(|v| !v.is_empty() && v != "0") {
            return Err(format!(
                "{key} takes precedence over a subscription token on this computer. Remove that setting or use its existing sign-in."
            ));
        }
    }
    let target = claude_file(&run);
    let stage = Stage::new(target.parent().ok_or(SAVE_ERROR)?)?;
    let mut status = local::program(claude::PROGRAM)
        .await
        .ok_or("Cannot find Claude Code.")?;
    status
        .env(TOKEN, &candidate)
        .env("DISABLE_AUTOUPDATER", "1")
        .current_dir(&stage.0)
        .args(["auth", "status", "--json"]);
    let (code, status) = response(status, b"", 20)
        .await
        .map_err(|_| "Could not check which Claude sign-in is active.")?;
    if code != 0 || status["authMethod"] != "oauth_token" {
        return Err("Claude did not select the subscription token. Check its other credentials and apiKeyHelper setting, or update Claude Code and try again.".into());
    }
    // A real, minimal request is necessary: auth status accepts arbitrary text.
    // No output from this process may reach a log or an API reply.
    run.env(TOKEN, &candidate)
        .env("DISABLE_AUTOUPDATER", "1")
        .current_dir(&stage.0)
        .args([
            "--print",
            "--output-format",
            "json",
            "--setting-sources",
            "",
            "--strict-mcp-config",
            "--no-session-persistence",
            "--max-turns",
            "1",
        ]);
    let (code, result) = response(run, b"Reply with OK only.", 60)
        .await
        .map_err(|_| "Could not check the Claude token. Check the connection and try again.")?;
    if claude::signed_out(&result) {
        return Err(
            "Claude refused this subscription token. Generate a new one with claude setup-token."
                .into(),
        );
    }
    if code != 0
        || result["type"] != "result"
        || result["subtype"] != "success"
        || result["is_error"] != false
    {
        return Err("Could not check the Claude token. Check the connection, subscription limits and token, then try again. The earlier sign-in was kept.".into());
    }
    let staged = stage.write(FILE, candidate.as_bytes())?;
    replace(&staged, &target).await
}
async fn import_codex(run: Command, text: &str) -> Result<(), String> {
    let original = auth(text)?;
    let target = folder(&values(&run), "CODEX_HOME", ".codex");
    let config = codex::request(run, "config/read", serde_json::json!({})).await
        .map_err(|_| "Could not read Codex's credential storage setting. Update Codex or use browser sign-in.")?;
    if config["config"]["cli_auth_credentials_store"] != "file" {
        return Err("Codex import requires cli_auth_credentials_store = \"file\" in its config.toml. Keyring, auto and ephemeral storage cannot import auth.json. Use browser sign-in or change that setting on the computer.".into());
    }
    let stage = Stage::new(&target)?;
    let staged = stage.write("auth.json", text.as_bytes())?;
    let mut check = local::program(codex::PROGRAM)
        .await
        .ok_or("Cannot find Codex.")?;
    check
        .env("CODEX_HOME", &stage.0)
        .current_dir(&stage.0)
        .args(["-c", "cli_auth_credentials_store=\"file\""]);
    let account = codex::request(check, "account/read", serde_json::json!({"refreshToken":true})).await
        .map_err(|_| "Codex could not refresh this sign-in. Create a fresh ChatGPT sign-in for this computer and import it again. The earlier sign-in was kept.")?;
    let refreshed = fs::read_to_string(&staged).map_err(|_| SAVE_ERROR)?;
    let refreshed = auth(&refreshed)?;
    if account["account"]["type"] != "chatgpt"
        || (refreshed["tokens"]["refresh_token"] == original["tokens"]["refresh_token"]
            && refreshed["last_refresh"] == original["last_refresh"])
    {
        return Err("Codex did not confirm a refreshed ChatGPT sign-in. Update Codex or use browser sign-in. The earlier sign-in was kept.".into());
    }
    // Install the refreshed file, never the original, which may now be spent.
    // Rewrite privately in case Codex replaced the staged file while refreshing.
    let ready = stage.write(
        "checked.json",
        &serde_json::to_vec(&refreshed).map_err(|_| SAVE_ERROR)?,
    )?;
    replace(&ready, &target.join("auth.json")).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn scratch() -> Stage {
        Stage::new(&std::env::temp_dir()).unwrap()
    }
    fn login() -> Value {
        json!({"auth_mode":"chatgpt","OPENAI_API_KEY":null,"tokens":{
            "id_token":"identity", "access_token":"access", "refresh_token":"refresh"
        }})
    }
    #[test]
    fn credentials_are_bounded_and_debug_does_not_expose_them() {
        let secret = Credential("sentinel-credential".into());
        assert!(secret.valid_size());
        let op = crate::computers::Op::Import {
            key: "test".into(),
            agent: "claude".into(),
            credential: secret,
            choice: None,
        };
        assert!(!format!("{op:?}").contains("sentinel-credential"));
        assert!(
            serde_json::to_string(&op)
                .unwrap()
                .contains("sentinel-credential")
        );
        assert!(!Credential(" ".into()).valid_size());
        assert!(!Credential("x".repeat(65537)).valid_size());
        assert_eq!(token(" abc\n def \r\n").unwrap(), "abcdef");
        assert!(
            token("sk-ant-api03-example")
                .unwrap_err()
                .contains("API key")
        );
        assert!(token("a\0b").is_err());
        assert!(token(&"x".repeat(4097)).is_err());
    }
    #[test]
    fn only_a_complete_subscription_login_can_be_imported() {
        assert!(auth(&login().to_string()).is_ok());
        for key in ["id_token", "access_token", "refresh_token"] {
            let mut missing = login();
            missing["tokens"][key] = json!("");
            assert!(auth(&missing.to_string()).is_err());
        }
        for input in ["[]", "null", "not json", "{}"] {
            assert!(auth(input).is_err());
        }
        let mut api = login();
        api["OPENAI_API_KEY"] = json!("sentinel-key");
        let error = auth(&api.to_string()).unwrap_err();
        assert!(error.contains("API key") && !error.contains("sentinel-key"));
        let mut other = login();
        other["auth_mode"] = json!("api_key");
        assert!(auth(&other.to_string()).is_err());
    }
    #[tokio::test]
    async fn private_replace_handles_unicode_paths_and_keeps_the_old_file_until_install() {
        let parent = scratch();
        let dir = parent.0.join("a space ü");
        let staged = Stage::new(&dir).unwrap();
        let target = dir.join("auth.json");
        let source = staged.write("auth.json", b"old").unwrap();
        replace(&source, &target).await.unwrap();
        assert!(crate::platform::private(&target).unwrap());
        let source = staged.write("new.json", b"new").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"old");
        assert!(replace(&staged.0.join("missing"), &target).await.is_err());
        assert_eq!(fs::read(&target).unwrap(), b"old");
        replace(&source, &target).await.unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new");
        assert!(crate::platform::private(&target).unwrap());
        let path = staged.0.clone();
        drop(staged);
        assert!(!path.exists());
        assert_eq!(fs::read(&target).unwrap(), b"new");
    }
    #[test]
    fn token_overlay_follows_configuration_folder_and_leaves_project_values_in_charge() {
        let dir = scratch();
        let personal = dir.0.join(".claude");
        let other = dir.0.join("project ü");
        system::private(&personal).unwrap();
        system::private(&other).unwrap();
        fs::write(personal.join(FILE), "personal-token").unwrap();
        fs::write(other.join(FILE), "project-token").unwrap();
        let base = vec![
            (system::HOME.into(), dir.0.to_string_lossy().into()),
            (TOKEN.into(), "shell-token".into()),
        ];
        assert_eq!(value(&overlay(&base, &[]), TOKEN), Some("personal-token"));
        let own = vec![("CLAUDE_CONFIG_DIR".into(), other.to_string_lossy().into())];
        assert_eq!(value(&overlay(&base, &own), TOKEN), Some("project-token"));
        fs::write(other.join(FILE), "renewed-token").unwrap();
        assert_eq!(value(&overlay(&base, &own), TOKEN), Some("renewed-token"));
        let own = vec![(TOKEN.into(), "explicit-token".into())];
        // The caller joins project values after this overlay.
        assert_eq!(value(&overlay(&base, &own), TOKEN), Some("shell-token"));
        forget_token(&personal.join(FILE)).unwrap();
        assert_eq!(value(&overlay(&base, &[]), TOKEN), Some("shell-token"));
        #[cfg(windows)]
        {
            fs::write(personal.join(FILE), "personal-token").unwrap();
            let own = vec![("claude_code_oauth_token".into(), "explicit-token".into())];
            assert_eq!(value(&overlay(&base, &own), TOKEN), Some("shell-token"));
        }
    }
}
