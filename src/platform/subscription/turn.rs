//! One explicit local request, in a new directory. No tool or approval loop.
//! The program sees its own sign-in and the supplied text, never the checkout.
use super::{Account, Command, FAILED, Profile, Provider, Result, Stdio, TOOL_PATH, UNSAFE, Work};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub(super) const TOOL: &str = "The program requested a tool. Personal requests have no tools.";
const LIMIT: &str = "This subscription reached its usage limit. Check your plan or try later.";
const UNREADABLE: &str = "The selected program could not read this subscription in the isolated session. Check Accounts. No other provider was used.";
const ACCOUNT: &str = "The signed-in account changed. Confirm your account again in Accounts.";
const TURN: &str =
    "The selected program did not finish. Check your sign-in, model and usage limit.";

/// A conversation the program keeps in its own private directory. The caller
/// sees the identifier as soon as there is something to remove.
pub struct Session<'a> {
    pub id: &'a mut Option<String>,
    /// Starts a new session if there is none to continue.
    pub full: &'a str,
}

impl Profile {
    // All file names are separate parameters to the OS profile. Nothing
    // supplied by the user or a model is interpolated as policy or shell code.
    pub(super) fn isolated(&self, home: &Path, work: &Path) -> Result<Command> {
        if !cfg!(target_os = "macos") {
            return Err(UNSAFE);
        }
        let mut cmd = self.launcher(work);
        cmd.env("CFFIXED_USER_HOME", home);
        if self.provider == Provider::Codex {
            cmd.env("HOME", home);
        }
        // HOME in the sandbox policy below is the private turn directory.
        // Claude can use macOS Keychain without gaining filesystem access
        // to the login user's home or other application profiles.
        let exe = self.program.canonicalize().map_err(|_| FAILED)?;
        let keychain = match &self.keychain {
            Some((program, path)) if *program == exe => path.as_path(),
            Some(_) => return Err(UNSAFE),
            None => Path::new("/dev/null"),
        };
        let mut package = exe.clone();
        let mut native = exe.clone();
        if self.provider == Provider::Codex && exe.ends_with("@openai/codex/bin/codex.js") {
            package = exe
                .parent()
                .and_then(Path::parent)
                .ok_or(UNSAFE)?
                .to_owned();
            native = package.join(if cfg!(target_arch = "aarch64") {
                "node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex"
            } else {
                "node_modules/@openai/codex-darwin-x64/vendor/x86_64-apple-darwin/bin/codex"
            });
        }
        let node = env::split_paths(TOOL_PATH)
            .find_map(|dir| dir.join("node").canonicalize().ok())
            .unwrap_or_else(|| exe.clone());
        let security = if self.provider == Provider::Claude {
            Path::new("/usr/bin/security")
        } else {
            &exe
        };
        cmd.arg("/usr/bin/sandbox-exec");
        for (key, path) in [
            ("PROGRAM", &self.program as &Path),
            ("REAL_PROGRAM", &exe),
            ("NODE", &node),
            ("PACKAGE", &package),
            ("CODEX_NATIVE", &native),
            ("SECURITY", security),
            ("LOGIN_KEYCHAIN", keychain),
            ("HOME", home),
            ("CONFIG", &self.dir),
        ] {
            cmd.arg("-D")
                .arg(format!("{key}={}", path.to_str().ok_or(UNSAFE)?));
        }
        cmd.args(["-p", include_str!("personal.sb")])
            .arg(if self.keychain.is_some() {
                &exe
            } else {
                &self.program
            });
        Ok(cmd)
    }

    pub async fn turn(
        mut self,
        expected: &str,
        model: &str,
        system: &str,
        message: &str,
        mut session: Option<Session<'_>>,
    ) -> Result<String> {
        if !self.linked() {
            return Err(ACCOUNT);
        }
        let mut message = message;
        if let Some(session) = &mut session {
            if session
                .id
                .as_ref()
                .is_some_and(|id| self.record(id).is_none())
            {
                *session.id = None;
            }
            if session.id.is_none() {
                message = session.full;
            }
        }
        let resume = session.as_ref().is_some_and(|s| s.id.is_some());
        let mut id = session.map(|s| s.id);
        // Only the official program's configuration directory is shared.
        // Concurrent requests cannot read one another's files or our markers.
        let (home, work) = match &mut id {
            // Claude Code finds a session by its working directory. Use the
            // same empty one each time, without keeping it in between.
            Some(id) if self.provider == Provider::Claude => {
                let id = id.get_or_insert_with(|| uuid::Uuid::new_v4().to_string());
                let home = Work::at(self.root.join(id))?;
                let work = Work::at(home.0.join("session"))?;
                (home, work)
            }
            _ => {
                let home = Work::new(&self.root)?;
                let work = Work::new(&home.0)?;
                (home, work)
            }
        };
        self.keychain = self.claude_keychain(&work.0).await?;
        let verify = |a: Account| {
            if self.confirmed(&a) && a.identity == expected {
                Ok(())
            } else {
                Err(ACCOUNT)
            }
        };
        // Both account checks must see exactly the same HOME, sandbox,
        // configuration and working directory as the actual request.
        let current = || self.account_in(&work.0, Some(&home.0));
        verify(current().await?.ok_or(UNREADABLE)?)?;
        let command = self.isolated(&home.0, &work.0)?;
        let result = match self.provider {
            Provider::Claude => {
                let session = id.as_deref().and_then(Option::as_deref);
                let session = session.map(|id| (id, resume));
                self.claude_turn(command, &home.0, model, system, message, session)
                    .await?
            }
            Provider::Codex => {
                self.codex_turn(command, &work.0, model, system, message, id, verify)
                    .await?
            }
        };
        verify(current().await?.ok_or(UNREADABLE)?)?;
        if result.trim().is_empty() || result.len() > 64 * 1024 {
            return Err(TURN);
        }
        Ok(result)
    }

    async fn claude_turn(
        &self,
        mut cmd: Command,
        home: &Path,
        model: &str,
        system: &str,
        message: &str,
        session: Option<(&str, bool)>,
    ) -> Result<String> {
        // Keep both texts out of process arguments. The prompt file lives
        // apart from the empty working directory and is removed on drop.
        let file = home.join("instructions");
        fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&file)
            .and_then(|mut f| f.write_all(system.as_bytes()))
            .map_err(|_| FAILED)?;
        cmd.args([
            "--safe-mode",
            "--print",
            "--verbose",
            "--output-format",
            "stream-json",
            "--tools",
            "",
            "--disallowedTools",
            "mcp__*",
            "--strict-mcp-config",
            "--permission-mode",
            "dontAsk",
            "--permission-prompts",
            "none",
            "--max-turns",
            "1",
            "--no-chrome",
            "--disable-slash-commands",
            "--system-prompt-snapshot",
            "off",
            "--system-prompt-file",
        ])
        .arg(file);
        match session {
            Some((id, true)) => cmd.args(["--resume", id]),
            Some((id, false)) => cmd.args(["--session-id", id]),
            None => cmd.arg("--no-session-persistence"),
        };
        if model != "default" {
            cmd.args(["--model", model]);
        }
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|_| FAILED)?;
        let mut stdin = child.stdin.take().ok_or(FAILED)?;
        let stdout = child.stdout.take().ok_or(FAILED)?;
        let mut output = Vec::new();
        tokio::try_join!(
            async {
                stdin.write_all(message.as_bytes()).await?;
                stdin.shutdown().await?;
                drop(stdin);
                Ok::<_, std::io::Error>(())
            },
            async { stdout.take(1024 * 1024 + 1).read_to_end(&mut output).await }
        )
        .map_err(|_| TURN)?;
        if output.len() > 1024 * 1024 {
            return Err(TURN);
        }
        let ok = child.wait().await.is_ok_and(|code| code.success());
        let text = claude_result(&output)?;
        if !ok {
            return Err(TURN);
        }
        Ok(text)
    }

    #[allow(clippy::too_many_arguments)]
    async fn codex_turn(
        &self,
        mut cmd: Command,
        work: &Path,
        model: &str,
        system: &str,
        message: &str,
        saved: Option<&mut Option<String>>,
        verify: impl Fn(Account) -> Result<()>,
    ) -> Result<String> {
        cmd.args([
            "-c",
            r#"sandbox_mode="read-only""#,
            "-c",
            r#"approval_policy="never""#,
            "-c",
            "project_doc_max_bytes=0",
        ]);
        let mut server = self.codex(cmd).await?;
        let data = server
            .request("account/read", json!({"refreshToken":false}))
            .await?;
        verify(self.codex_account(&data)?.ok_or(ACCOUNT)?)?;
        let mut params = json!({"cwd":work,"baseInstructions":system,
            "approvalPolicy":"never","sandbox":"read-only","modelProvider":"openai"});
        if model != "default" {
            params["model"] = json!(model);
        }
        let ephemeral = saved.is_none();
        let resumed = saved.as_ref().and_then(|id| id.as_deref());
        let method = if let Some(id) = resumed {
            params["threadId"] = json!(id);
            params["excludeTurns"] = json!(true);
            "thread/resume"
        } else {
            params["ephemeral"] = json!(ephemeral);
            "thread/start"
        };
        let session = server.request(method, params).await?;
        if session["sandbox"]["type"] != "readOnly"
            || session["sandbox"]["networkAccess"] != false
            || session["approvalPolicy"] != "never"
            || session["modelProvider"] != "openai"
            || session["thread"]["ephemeral"] != ephemeral
            || resumed.is_some_and(|id| session["thread"]["id"] != id)
            || session["cwd"].as_str().map(Path::new) != Some(work)
            || session["instructionSources"]
                .as_array()
                .is_some_and(|s| !s.is_empty())
            || (model != "default" && session["model"] != model)
        {
            return Err(UNSAFE);
        }
        let thread = session["thread"]["id"].as_str().ok_or(TURN)?;
        if let Some(saved) = saved {
            if uuid::Uuid::parse_str(thread).is_err() {
                return Err(TURN);
            }
            *saved = Some(thread.to_owned());
        }
        let started = server
            .request(
                "turn/start",
                json!({"threadId":thread,"input":[{"type":"text","text":message}]}),
            )
            .await?;
        let turn = started["turn"]["id"].as_str().ok_or(TURN)?;
        let mut reply = None;
        for _ in 0..4096 {
            let frame = server.receive().await?;
            let data = &frame["params"];
            if data.get("threadId").is_some_and(|s| s != thread)
                || data.get("turnId").is_some_and(|s| s != turn)
            {
                return Err(TURN);
            }
            match frame["method"].as_str() {
                Some("item/completed")
                    if data["item"]["type"] == "agentMessage"
                        && data["item"]["phase"] != "commentary" =>
                {
                    reply = Some(data["item"]["text"].as_str().ok_or(TURN)?.to_owned());
                }
                Some("turn/completed") => {
                    if data["turn"]["id"] != turn
                        || data["turn"]["status"] != "completed"
                        || !data["turn"]["error"].is_null()
                    {
                        return Err(TURN);
                    }
                    return reply.ok_or(TURN);
                }
                Some("error") => return Err(TURN),
                _ => {}
            }
        }
        Err(TURN)
    }
}

// Saved sessions. Claude Code writes projects/<directory>/<id>.jsonl and Codex
// sessions/<year>/<month>/<day>/rollout-<time>-<id>.jsonl.
impl Profile {
    fn records(&self) -> Vec<(String, PathBuf)> {
        let (folder, depth) = match self.provider {
            Provider::Claude => ("projects", 1),
            Provider::Codex => ("sessions", 3),
        };
        let mut folders = vec![self.dir.join(folder)];
        let list = |folders: Vec<PathBuf>| {
            folders
                .into_iter()
                .filter_map(|dir| fs::read_dir(dir).ok())
                .flat_map(|entries| entries.flatten())
                .collect::<Vec<_>>()
        };
        for _ in 0..depth {
            folders = list(folders)
                .into_iter()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                .map(|e| e.path())
                .collect();
        }
        list(folders)
            .into_iter()
            .filter_map(|entry| {
                let path = entry.path();
                let name = path.file_name()?.to_str()?.strip_suffix(".jsonl")?;
                let id = name.get(name.len().checked_sub(36)?..)?;
                uuid::Uuid::parse_str(id).ok()?;
                Some((id.to_owned(), path))
            })
            .collect()
    }
    fn record(&self, id: &str) -> Option<PathBuf> {
        self.records()
            .into_iter()
            .find_map(|(saved, path)| (saved == id).then_some(path))
    }
    pub fn sessions(&self) -> Vec<String> {
        self.records().into_iter().map(|(id, _)| id).collect()
    }
    pub async fn forget(&self, id: &str) -> Result<()> {
        let Some(path) = self.record(id) else {
            return Ok(());
        };
        match self.provider {
            // Each session has a working directory, and so a folder, of its own.
            Provider::Claude => {
                fs::remove_dir_all(path.parent().ok_or(FAILED)?).map_err(|_| FAILED)
            }
            // Codex also lists its sessions in a database.
            Provider::Codex => {
                let home = Work::new(&self.root)?;
                let work = Work::new(&home.0)?;
                let mut server = self.codex(self.isolated(&home.0, &work.0)?).await?;
                server
                    .request("thread/delete", json!({"threadId":id}))
                    .await
                    .map(|_| ())
            }
        }
    }
}

pub(super) fn check_event(frame: &Value) -> Result<()> {
    let params = &frame["params"];
    if matches!(
        frame["method"].as_str(),
        Some("item/started" | "item/completed")
    ) && !matches!(
        params["item"]["type"].as_str(),
        Some("userMessage" | "reasoning" | "agentMessage")
    ) {
        return Err(TOOL);
    }
    for turn in [&params["turn"], &frame["result"]["turn"]] {
        if let Some(items) = turn.get("items") {
            let items = items.as_array().ok_or(TURN)?;
            if items.iter().any(|i| {
                !matches!(
                    i["type"].as_str(),
                    Some("userMessage" | "reasoning" | "agentMessage")
                )
            }) {
                return Err(TOOL);
            }
        }
    }
    if [&params["error"], &params["turn"]["error"], &frame["error"]]
        .iter()
        .any(|e| e["codexErrorInfo"] == "usageLimitExceeded" || e["code"] == 429)
    {
        return Err(LIMIT);
    }
    Ok(())
}

fn claude_result(bytes: &[u8]) -> Result<String> {
    let mut init = false;
    let mut answer = None;
    for line in bytes.split(|&b| b == b'\n').filter(|s| !s.is_empty()) {
        let data: Value = serde_json::from_slice(line).map_err(|_| TURN)?;
        match data["type"].as_str() {
            Some("system") if data["subtype"] == "init" => {
                if data["tools"] != json!([])
                    || data["mcp_servers"] != json!([])
                    || data["apiKeySource"].as_str().is_some_and(|s| s != "none")
                {
                    return Err(TOOL);
                }
                init = true;
            }
            Some("assistant") => {
                if data["error"] == "rate_limit" {
                    return Err(LIMIT);
                }
                let parts = data["message"]["content"].as_array().ok_or(TURN)?;
                if parts.iter().any(|part| {
                    !matches!(
                        part["type"].as_str(),
                        Some("text" | "thinking" | "redacted_thinking")
                    )
                }) {
                    return Err(TOOL);
                }
            }
            Some("rate_limit_event") if data["rate_limit_info"]["status"] == "rejected" => {
                return Err(LIMIT);
            }
            Some("result") => {
                if data["permission_denials"]
                    .as_array()
                    .is_some_and(|a| !a.is_empty())
                    || data["num_turns"] != 1
                {
                    return Err(TOOL);
                }
                if !init
                    || data["is_error"] != false
                    || data["subtype"] != "success"
                    || answer.is_some()
                    || data["stop_reason"]
                        .as_str()
                        .is_some_and(|s| s != "end_turn")
                {
                    return Err(TURN);
                }
                answer = Some(data["result"].as_str().ok_or(TURN)?.to_owned());
            }
            Some("system" | "rate_limit_event") => {}
            _ => return Err(TOOL),
        }
    }
    answer.ok_or(TURN)
}
