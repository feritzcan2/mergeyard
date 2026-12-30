//! Claude Code. It prints what it does as lines of JSON.
use super::{Account, Ask, Installer, PATIENCE, Progress, Show, Watch, count, home, value};
use crate::computers::{Line, Reply, Turn, local, place::Here};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{process::Command, sync::mpsc};

/// The configuration file of Claude Code for these tools.
fn config(server: &str, token: &str) -> Value {
    json!({"mcpServers":{"mergeyard":{
        "type":"http",
        "url":format!("{server}/computers/tools"),
        "headers":{"Authorization":format!("Bearer {token}"),"Origin":server},
    }}})
}

pub(super) const ID: &str = "claude";
pub(super) const PROGRAM: &str = "claude";
pub(super) const INSTALLER: Installer = Installer {
    site: "https://claude.ai",
    path: "/install",
    shell: "bash",
};
pub(super) const SIGN_IN: &str =
    "Sign in to Claude Code under Computers, or replace its imported subscription token there.";

/// Reads the output of one turn.
#[derive(Default)]
pub(super) struct Decoder {
    /// The folder it works in, as Claude Code reports it first. Empty for the
    /// root folder.
    home: Option<String>,
    used: u64,
}
impl Decoder {
    pub fn line(&mut self, line: &str) -> Vec<Progress> {
        let Ok(event) = serde_json::from_str::<Value>(line) else {
            return Vec::new();
        };
        let parts = || {
            let parts = event["message"]["content"].as_array();
            parts.into_iter().flatten()
        };
        match event["type"].as_str().unwrap_or_default() {
            "system" => {
                let cwd = event["cwd"].as_str().filter(|cwd| !cwd.is_empty());
                if let (None, Some(cwd)) = (&self.home, cwd) {
                    self.home = Some(cwd.trim_end_matches('/').into());
                }
                Vec::new()
            }
            "assistant" => parts()
                .filter_map(|part| match part["type"].as_str()? {
                    "text" => {
                        let text = part["text"].as_str()?.trim();
                        (!text.is_empty()).then(|| Progress::Note { text: text.into() })
                    }
                    "tool_use" => Some(self.started(part)),
                    _ => None,
                })
                .collect(),
            "user" => parts()
                .filter(|part| part["type"] == "tool_result")
                .filter_map(|part| {
                    Some(Progress::Ended {
                        id: part["tool_use_id"].as_str()?.into(),
                        text: text(&part["content"]),
                        ok: part["is_error"] != true,
                    })
                })
                .collect(),
            "stream_event" if event["event"]["type"] == "message_delta" => {
                let usage = &event["event"]["usage"];
                self.used += [
                    "input_tokens",
                    "output_tokens",
                    "cache_creation_input_tokens",
                ]
                .iter()
                .map(|key| count(usage, key))
                .sum::<u64>();
                vec![Progress::Used { tokens: self.used }]
            }
            "result" => vec![
                Progress::Finished {
                    ok: event["is_error"] == false && event["subtype"] == "success",
                    text: event["result"].as_str().unwrap_or_default().trim().into(),
                    signed_out: signed_out(&event),
                },
                // A continued session reports everything since its start.
                Progress::Total {
                    tokens: total(&event),
                },
            ],
            _ => Vec::new(),
        }
    }
    fn started(&self, part: &Value) -> Progress {
        let input = &part["input"];
        let name = part["name"].as_str().unwrap_or("Tool");
        let command = input["command"].as_str().filter(|_| name == "Bash");
        let title = command.map_or_else(
            || {
                let detail = [
                    "file_path",
                    "pattern",
                    "query",
                    "url",
                    "description",
                    "path",
                    "view",
                ]
                .iter()
                .find_map(|key| input[*key].as_str())
                .unwrap_or_default();
                let home = self.home.as_deref().filter(|home| !home.is_empty());
                let detail = home
                    .and_then(|home| detail.strip_prefix(home)?.strip_prefix('/'))
                    .unwrap_or(detail);
                let name = name.strip_prefix("mcp__mergeyard__").unwrap_or(name);
                format!("{name} {detail}").trim().to_owned()
            },
            str::to_owned,
        );
        Progress::Started {
            id: part["id"].as_str().unwrap_or_default().into(),
            command: command.is_some(),
            title,
        }
    }
}
fn text(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|p| p["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}
/// The whole session, including subagents. Text from the prompt cache is left out.
fn total(result: &Value) -> u64 {
    result["modelUsage"]
        .as_object()
        .into_iter()
        .flat_map(|models| models.values())
        .flat_map(|m| {
            ["inputTokens", "outputTokens", "cacheCreationInputTokens"].map(|key| count(m, key))
        })
        .sum()
}
/// Whether Claude Code says that somebody is signed in. An API key, a token or a
/// cloud provider counts as a sign-in. An earlier version does not know the
/// question and refuses `--json`, instead of taking the words as a prompt.
/// Then there is no answer.
pub(super) async fn has_sign_in(mut run: Command) -> Option<bool> {
    run.args(["auth", "status", "--json"])
        .env("DISABLE_AUTOUPDATER", "1")
        .stdin(Stdio::null())
        .kill_on_drop(true);
    let answer = tokio::time::timeout(Duration::from_secs(20), run.output()).await;
    // It ends with an error status when nobody is signed in.
    logged_in(&answer.ok()?.ok()?.stdout)
}
fn logged_in(answer: &[u8]) -> Option<bool> {
    serde_json::from_slice::<Value>(answer).ok()?["loggedIn"].as_bool()
}
/// It prints the address of a page and waits for the code that the page shows.
pub(super) async fn sign_in(
    mut run: Command,
    account: Account,
    input: mpsc::UnboundedReceiver<Vec<u8>>,
    show: Show<'_>,
) -> Result<Reply, String> {
    let account = match account {
        Account::Subscription => "--claudeai",
        Account::Console => "--console",
    };
    run.args(["auth", "login", account])
        .env("DISABLE_AUTOUPDATER", "1")
        // The person can be at another device, so no window opens here.
        .env("BROWSER", "true");
    let mut shown = false;
    let mut line = |line: &str| {
        let url = line.split_whitespace().find(|w| w.starts_with("https://"));
        match url {
            Some(url) if !shown => {
                shown = true;
                show(Ask {
                    url: url.into(),
                    code: None,
                })
            }
            _ => Ok(()),
        }
    };
    local::feed(run, input, PATIENCE, &mut line).await
}
/// Whether the last report says that nobody is signed in.
pub(super) fn signed_out(result: &Value) -> bool {
    (result["is_error"] != false || result["subtype"] != "success")
        && (matches!(result["api_error_status"].as_u64(), Some(401 | 403))
            || result["result"]
                .as_str()
                .is_some_and(|text| text.contains("/login")))
}

pub(super) async fn run(
    here: &Here,
    job: &Path,
    turn: Turn,
    watch: Watch<'_>,
) -> Result<Reply, String> {
    let mut decoder = Decoder::default();
    start(here, job, turn, &mut |line| {
        decoder.line(line).into_iter().try_for_each(&mut *watch)
    })
    .await
}
pub(super) async fn raw(
    here: &Here,
    job: &Path,
    turn: Turn,
    line: Line<'_>,
) -> Result<Reply, String> {
    let mut refused = false;
    let mut watch = |text: &str| {
        // Every other line has no answer.
        if text.contains(r#""result""#)
            && let Ok(event) = serde_json::from_str::<Value>(text)
            && event["type"] == "result"
        {
            refused = signed_out(&event);
        }
        line(text)
    };
    let mut reply = start(here, job, turn, &mut watch).await?;
    if refused {
        reply.advice = SIGN_IN.into();
    }
    Ok(reply)
}
async fn start(here: &Here, job: &Path, turn: Turn, line: Line<'_>) -> Result<Reply, String> {
    let system = job.join("instructions");
    fs::write(&system, &turn.system).map_err(|_| "Cannot write the instructions")?;
    let mut run = local::command(PROGRAM, job).await;
    if let Some(account) = super::borrow::for_run(ID, &run).await? {
        run.env("CLAUDE_CODE_OAUTH_TOKEN", account.secret());
    }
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
        fs::write(&file, config(&here.server, &turn.tools).to_string())
            .map_err(|_| "Cannot write the settings")?;
        run.arg("--mcp-config").arg(file);
    }
    // Tests replace the model with a server on this computer.
    let url = crate::computers::endpoint("");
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
    let input = if turn.images.is_empty() {
        turn.prompt
    } else {
        run.args(["--input-format", "stream-json"]);
        let mut content = vec![json!({"type":"text","text":turn.prompt})];
        content.extend(turn.images.iter().map(|image| {
            json!({"type":"image","source":{
                "type":"base64","media_type":image.media_type,"data":image.data
            }})
        }));
        format!(
            "{}\n",
            json!({"type":"user","message":{"role":"user","content":content}})
        )
    };
    local::follow(run, input.as_bytes(), turn.seconds, line).await
}

/// Where Claude Code keeps the conversations of this job.
pub(super) async fn history(job: &Path) -> Option<PathBuf> {
    let source = crate::computers::system::canonical(&job.join("source")).ok()?;
    let values = local::environment().await;
    let home = match value(&values, "CLAUDE_CONFIG_DIR") {
        Some(dir) => PathBuf::from(dir),
        None => home(&values).join(".claude"),
    };
    let name = source
        .to_string_lossy()
        .replace(|c: char| !c.is_ascii_alphanumeric(), "-");
    Some(home.join("projects").join(name))
}

/// Return only the currently usable access token. The native CLI retains its
/// refresh token; this code never writes to its credential store.
pub(super) async fn lend() -> Result<Option<super::borrow::Account>, String> {
    let Some(mut run) = local::program(PROGRAM).await else {
        return Ok(None);
    };
    let values = super::imports::overlay(&super::imports::values(&run), &[]);
    for (key, value) in &values {
        run.env(key, value);
    }
    let mut status = super::borrow::command(&run);
    status.args(["auth", "status", "--json"]).kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(15), status.output())
        .await
        .map_err(|_| "Claude did not report its computer account in time.")?
        .map_err(|_| "Cannot check Claude's computer account.")?;
    let report: Value = serde_json::from_slice(&output.stdout).unwrap_or_default();
    if report["loggedIn"] != true {
        return Ok(None);
    }
    if !matches!(
        report["authMethod"].as_str(),
        Some("oauth_token" | "claude.ai")
    ) {
        return Ok(None);
    }
    if let Some(token) = value(&values, "CLAUDE_CODE_OAUTH_TOKEN").filter(|v| !v.is_empty()) {
        return Ok(Some(super::borrow::Account::Claude {
            token: token.into(),
        }));
    }
    let folder = super::imports::folder(&values, "CLAUDE_CONFIG_DIR", ".claude");
    let mut credentials = None;
    #[cfg(target_os = "macos")]
    {
        let mut service = "Claude Code-credentials".to_owned();
        if let Some(dir) = value(&values, "CLAUDE_CONFIG_DIR") {
            use unicode_normalization::UnicodeNormalization;
            let normalized: String = dir.nfc().collect();
            let hash = ring::digest::digest(&ring::digest::SHA256, normalized.as_bytes());
            service.push('-');
            for byte in &hash.as_ref()[..4] {
                service.push_str(&format!("{byte:02x}"));
            }
        }
        for account in [Some("claude-code-user"), value(&values, "USER")]
            .into_iter()
            .flatten()
        {
            let mut read = Command::new("/usr/bin/security");
            read.args(["find-generic-password", "-s", &service, "-a", account, "-w"])
                .stdin(Stdio::null())
                .kill_on_drop(true);
            let out = tokio::time::timeout(Duration::from_secs(5), read.output())
                .await
                .map_err(
                    |_| "Claude's Keychain lookup timed out. Use a separate container sign-in.",
                )?
                .map_err(|_| "Cannot open Claude's Keychain credential.")?;
            if out.status.success() {
                credentials = Some(
                    serde_json::from_slice::<Value>(&out.stdout)
                        .map_err(|_| "Cannot read Claude's Keychain credential.")?,
                );
                break;
            }
            // security exits 44 for errSecItemNotFound. A denied or locked
            // item must not silently select an old credential elsewhere.
            if out.status.code() != Some(44) {
                return Err("Keychain refused access to Claude's account. Allow access on the computer or sign in separately in the container.".into());
            }
        }
    }
    if credentials.is_none() {
        credentials = fs::read(folder.join(".credentials.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    }
    let Some(credentials) = credentials else {
        return Err("Cannot read Claude's computer account. Import a setup token or sign in inside the container.".into());
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    access_account(&credentials, now).map(Some)
}
fn access_account(credentials: &Value, now: u64) -> Result<super::borrow::Account, String> {
    let oauth = &credentials["claudeAiOauth"];
    if oauth["expiresAt"]
        .as_u64()
        .is_none_or(|expires| expires <= now + 60_000)
    {
        return Err("Claude's computer access token expired. Use Claude on the computer to refresh it, or import a setup token for containers.".into());
    }
    let token = oauth["accessToken"]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or("Claude's computer account has no access token.")?;
    Ok(super::borrow::Account::Claude {
        token: token.into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn lending_never_returns_an_expired_or_missing_access_token() {
        let credentials = |expires| {
            json!({"claudeAiOauth":{
            "accessToken":"access-only", "refreshToken":"never-export", "expiresAt":expires}})
        };
        assert_eq!(
            access_account(&credentials(70_001), 10_000)
                .unwrap()
                .secret(),
            "access-only"
        );
        assert!(access_account(&credentials(70_000), 10_000).is_err());
        assert!(access_account(&credentials(0), 10_000).is_err());
        assert!(access_account(&json!({"claudeAiOauth":{"expiresAt":70_001}}), 10_000).is_err());
    }

    #[test]
    fn counts_every_model_without_cache_reads() {
        let result = json!({"modelUsage":{
            "a":{"inputTokens":1,"outputTokens":2,"cacheCreationInputTokens":3,"cacheReadInputTokens":900},
            "b":{"inputTokens":10,"outputTokens":20}}});
        assert_eq!(total(&result), 36);
    }

    /// The titles after these events, each a read of a file.
    fn titles(events: &[Value]) -> Vec<String> {
        let mut decoder = Decoder::default();
        events
            .iter()
            .flat_map(|event| decoder.line(&event.to_string()))
            .map(|event| match event {
                Progress::Started { title, .. } => title,
                other => panic!("{other:?}"),
            })
            .collect()
    }
    fn starts(cwd: &str) -> Value {
        json!({"type":"system","subtype":"init","cwd":cwd})
    }
    fn reads(path: &str) -> Value {
        json!({"type":"assistant","message":{"content":[
            {"type":"tool_use","id":path,"name":"Read","input":{"file_path":path}}]}})
    }

    #[test]
    fn paths_are_shortened_by_the_first_folder_only() {
        let seen = titles(&[
            json!({"type":"system","subtype":"hook"}),
            starts(""),
            reads("/etc/hosts"),
            starts("/workspace/"),
            reads("/workspace/a.js"),
            starts("/workspace/packages"),
            reads("/workspace/packages/b.js"),
            reads("/workspace-two/c.js"),
        ]);
        assert_eq!(
            seen,
            [
                "Read /etc/hosts",
                "Read a.js",
                "Read packages/b.js",
                "Read /workspace-two/c.js"
            ]
        );
        assert_eq!(
            titles(&[starts("/"), starts("/etc"), reads("/etc/hosts")]),
            ["Read /etc/hosts"]
        );
    }

    #[test]
    fn a_turn_becomes_common_events() {
        let mut decoder = Decoder::default();
        let mut read = |event: Value| decoder.line(&event.to_string());
        let delta = json!({"type":"stream_event","event":{"type":"message_delta","usage":
            {"input_tokens":5,"output_tokens":2,"cache_creation_input_tokens":1,"cache_read_input_tokens":70}}});
        assert_eq!(read(delta.clone()), [Progress::Used { tokens: 8 }]);
        assert_eq!(read(delta), [Progress::Used { tokens: 16 }]);
        assert_eq!(
            read(json!({"type":"assistant","message":{"content":[
                {"type":"text","text":" "},{"type":"text","text":"Now the tests"},
                {"type":"tool_use","id":"a","name":"Bash","input":{"command":"make","description":"Build"}},
                {"type":"tool_use","id":"b","name":"mcp__mergeyard__read","input":{"view":"runs"}}]}})),
            [
                Progress::Note {
                    text: "Now the tests".into()
                },
                Progress::Started {
                    id: "a".into(),
                    command: true,
                    title: "make".into()
                },
                Progress::Started {
                    id: "b".into(),
                    command: false,
                    title: "read runs".into()
                },
            ]
        );
        assert_eq!(
            read(json!({"type":"user","message":{"content":[
                {"type":"tool_result","tool_use_id":"a","is_error":true,"content":[{"type":"text","text":"no"}]}]}})),
            [Progress::Ended {
                id: "a".into(),
                text: "no".into(),
                ok: false
            }]
        );
        assert_eq!(
            read(
                json!({"type":"result","subtype":"success","is_error":false,"result":"Done\n",
                "modelUsage":{"a":{"inputTokens":9}}})
            ),
            [
                Progress::Finished {
                    ok: true,
                    text: "Done".into(),
                    signed_out: false
                },
                Progress::Total { tokens: 9 },
            ]
        );
        assert!(decoder.line("no JSON").is_empty());
    }

    #[test]
    fn only_a_clear_answer_says_whether_somebody_is_signed_in() {
        let out = br#"{"loggedIn":false,"authMethod":"none"}"#;
        assert_eq!(logged_in(out), Some(false));
        assert_eq!(logged_in(br#"{"loggedIn":true}"#), Some(true));
        for other in [&b"{}"[..], b"", b"error: unknown"] {
            assert_eq!(logged_in(other), None);
        }
    }
    #[test]
    fn only_a_refused_sign_in_asks_for_one() {
        let report = |failed: bool, status: Value, text: &str| {
            let subtype = if failed { "error" } else { "success" };
            signed_out(&json!({"subtype":subtype,"is_error":failed,
                "api_error_status":status,"result":text}))
        };
        assert!(report(true, json!(401), "Invalid key"));
        assert!(report(true, Value::Null, "Please run /login"));
        assert!(!report(true, json!(529), "Overloaded"));
        // A page of the project can have this name.
        assert!(!report(false, Value::Null, "I fixed /login"));
    }
}
