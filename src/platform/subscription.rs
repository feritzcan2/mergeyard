//! Interactive, local subscription programs. Codex keeps its own sign-in.
//! Claude Code creates one model-only token for this Mac and the project VMs.
//! Each device's profile only records which token its administrator approved.
mod token;
mod turn;
use super::{TOOL_PATH, home};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    env, fs, io,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Stdio,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdout, Command},
};
pub use turn::Session;

#[derive(Debug, Clone, Copy, Hash, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Claude,
    Codex,
}

impl Provider {
    pub fn name(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
        }
    }
    pub fn program(self) -> Option<PathBuf> {
        let local = PathBuf::from(env::var_os("HOME")?).join(".local/bin");
        std::iter::once(local)
            .chain(env::split_paths(TOOL_PATH))
            .map(|dir| dir.join(self.name()))
            .find(|path| {
                path.is_absolute()
                    && path
                        .metadata()
                        .is_ok_and(|info| info.is_file() && info.permissions().mode() & 0o111 != 0)
            })
    }
}
pub type Result<T> = std::result::Result<T, &'static str>;
const FAILED: &str =
    "The sign-in program did not respond as expected. Check its installation and try again.";
const PROFILE: &str = "Cannot open this device's private sign-in folder.";
const UNSAFE: &str =
    "This program could not verify its separate account settings. Sign-in stopped.";
const WRONG: &str = "Use your own subscription in the official program. This connection cannot use API credentials.";

pub struct Account {
    /// A model-only token does not name its account.
    pub email: Option<String>,
    pub plan: Option<String>,
    pub identity: String,
}

pub struct Profile {
    provider: Provider,
    program: PathBuf,
    root: PathBuf,
    dir: PathBuf,
    /// The executable whose signature was checked for this turn.
    verified: Option<PathBuf>,
    token: Option<String>,
}
const TOKEN_ENV: &str = "CLAUDE_CODE_OAUTH_TOKEN";
fn digest(text: &str) -> String {
    let digest = ring::digest::digest(&ring::digest::SHA256, text.as_bytes());
    digest.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}
fn token_account(token: &str) -> Account {
    Account {
        email: None,
        plan: None,
        identity: digest(&json!([Provider::Claude, token]).to_string()),
    }
}

fn private(path: &Path) -> Result<()> {
    fs::DirBuilder::new()
        .mode(0o700)
        .create(path)
        .or_else(|e| {
            if e.kind() == io::ErrorKind::AlreadyExists {
                Ok(())
            } else {
                Err(e)
            }
        })
        .map_err(|_| PROFILE)?;
    let info = path.symlink_metadata().map_err(|_| PROFILE)?;
    if !info.is_dir() || info.permissions().mode() & 0o077 != 0 {
        return Err(PROFILE);
    }
    Ok(())
}

impl Profile {
    pub fn open(provider: Provider, device: &str, program: PathBuf) -> Result<Self> {
        let id = uuid::Uuid::parse_str(device).map_err(|_| PROFILE)?;
        let base = home().canonicalize().map_err(|_| PROFILE)?.join("accounts");
        let parent = base.join(id.to_string());
        let root = parent.join(provider.name());
        let mut nonce = uuid::Uuid::new_v4();
        if root.try_exists().map_err(|_| PROFILE)? {
            private(&base)?;
            private(&parent)?;
            private(&root)?;
            let marker = if root.join("linked").is_file() {
                "linked"
            } else {
                "pending"
            };
            if root.join(marker).is_file() {
                let key = fs::read_to_string(root.join(marker)).map_err(|_| PROFILE)?;
                nonce = uuid::Uuid::parse_str(&key).map_err(|_| PROFILE)?;
                private(&root.join(nonce.to_string()))?;
            }
        }
        let dir = root.join(nonce.to_string());
        Ok(Self {
            provider,
            program,
            root,
            dir,
            verified: None,
            token: (provider == Provider::Claude)
                .then(|| crate::connections::setting(crate::connections::CLAUDE_TOKEN))
                .flatten(),
        })
    }
    pub fn linked(&self) -> bool {
        self.root.join("linked").is_file()
    }
    pub fn pending(&self) -> bool {
        self.root.join("pending").is_file()
    }
    /// A sign-in from before the token was shared with this Mac's requests.
    pub fn legacy(&self) -> bool {
        self.provider == Provider::Claude && self.linked() && !self.root.join("token").is_file()
    }
    /// Another device signed in after this one. Its token took the place.
    pub fn replaced(&self) -> bool {
        self.provider == Provider::Claude
            && self.linked()
            && !self.legacy()
            && !self
                .token
                .as_deref()
                .is_some_and(|t| self.approved(&token_account(t).identity))
    }
    pub fn token(&self) -> Option<&str> {
        self.token.as_deref()
    }
    /// Let this device use the current token.
    pub fn adopt(&self) -> Result<()> {
        let account = token_account(self.token().ok_or(FAILED)?);
        let parent = self.root.parent().ok_or(PROFILE)?;
        private(parent.parent().ok_or(PROFILE)?)?;
        private(parent)?;
        private(&self.root)?;
        private(&self.dir)?;
        self.write("token", "")?;
        self.confirm(&account)?;
        self.write("linked", self.dir.file_name().unwrap().to_str().unwrap())
    }
    pub fn confirmed(&self, account: &Account) -> bool {
        self.approved(&account.identity)
    }
    pub fn approved(&self, identity: &str) -> bool {
        self.linked()
            && (self.provider != Provider::Claude
                || self
                    .token()
                    .is_some_and(|t| token_account(t).identity == identity))
            && fs::read_to_string(self.root.join("confirmed"))
                .ok()
                .as_deref()
                == Some(identity)
    }
    pub fn confirm(&self, account: &Account) -> Result<()> {
        self.write("confirmed", &account.identity)
    }
    fn write(&self, file: &str, text: &str) -> Result<()> {
        use std::io::Write;
        let temp = self.root.join(uuid::Uuid::new_v4().simple().to_string());
        fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&temp)
            .and_then(|mut f| f.write_all(text.as_bytes()))
            .and_then(|_| fs::rename(temp, self.root.join(file)))
            .map_err(|_| PROFILE)
    }
    fn config(&self) -> PathBuf {
        self.dir.clone()
    }
    // Resolve and verify the actual executable before any non-sandboxed
    // Claude operation, including version, status and logout. Never execute
    // the original symlink after checking its target.
    async fn command(&self, work: &Path) -> Result<Command> {
        let mut command = self.launcher(work);
        let program = self.signed_claude(work).await?;
        command.arg(program.as_ref().unwrap_or(&self.program));
        Ok(command)
    }
    fn launcher(&self, work: &Path) -> Command {
        // A closed HTTP request or a killed engine must not leave the browser
        // callback listener, a Node launcher or one of its descendants behind.
        // No part of the user's message or provider output is shell source.
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c")
            .arg(include_str!("owned-cli.sh"))
            .arg(std::process::id().to_string())
            .process_group(0)
            .kill_on_drop(true)
            .env_clear()
            .env("CFFIXED_USER_HOME", &self.root)
            .env("LANG", "en_US.UTF-8")
            .env("PATH", TOOL_PATH)
            .env("TMPDIR", work)
            .current_dir(work)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        match self.provider {
            Provider::Claude => {
                // macOS resolves the login keychain via HOME. A scratch HOME
                // could open a "Reset To Defaults" dialog. Claude scopes both
                // its keychain service and its files by CLAUDE_CONFIG_DIR.
                if let Some(home) = env::var_os("HOME") {
                    cmd.env("HOME", home);
                }
                cmd.env("CLAUDE_CONFIG_DIR", self.config())
                    .env("CLAUDE_CODE_TMPDIR", work)
                    .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
                    .env("DISABLE_AUTOUPDATER", "1")
                    .env("CLAUDE_CODE_SAFE_MODE", "1");
            }
            Provider::Codex => {
                cmd.env("HOME", &self.root).env("CODEX_HOME", self.config());
            }
        }
        cmd
    }
    async fn signed_claude(&self, work: &Path) -> Result<Option<PathBuf>> {
        if self.provider != Provider::Claude || !cfg!(target_os = "macos") {
            return Ok(None);
        }
        let exe = self.program.canonicalize().map_err(|_| FAILED)?;
        // A debug fixture may execute only its own test program, with
        // HOME confined to its temporary app directory and no keychain.
        #[cfg(debug_assertions)]
        if env::var("MERGEYARD_FIXTURE_URL").is_ok_and(|url| url.starts_with("http://127.0.0.1:"))
            && env::var_os("HOME").map(PathBuf::from).as_deref() == Some(home().as_path())
            && exe
                == home()
                    .canonicalize()
                    .map_err(|_| PROFILE)?
                    .join(".local/bin/claude")
        {
            return Ok(None);
        }
        const REQUIREMENT: &str = r#"-R=anchor apple generic and identifier "com.anthropic.claude-code" and certificate leaf[subject.OU] = "Q6L2SF6YDW" and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"#;
        let signed = self
            .launcher(work)
            .args(["/usr/bin/codesign", "--verify", "--strict", REQUIREMENT])
            .arg(&exe)
            .status()
            .await
            .map_err(|_| FAILED)?;
        if !signed.success() {
            return Err(
                "Cannot verify the Anthropic signature. Install the official Claude Code program.",
            );
        }
        Ok(Some(exe))
    }

    pub async fn login(&mut self) -> Result<()> {
        if self.linked() && !self.replaced() {
            return Err("Disconnect the current account first.");
        }
        if self.pending() {
            return Err("A previous sign-in could not be completed. Disconnect it first.");
        }
        // A status request should not create account directories.
        let parent = self.root.parent().ok_or(PROFILE)?;
        private(parent.parent().ok_or(PROFILE)?)?;
        private(parent)?;
        self.discard()?;
        private(&self.root)?;
        private(&self.dir)?;
        let work = Work::new(&self.root)?;
        // Validate the effective account location before opening a browser.
        if self.account_in(&work.0, None, None).await?.is_some() {
            return Err(UNSAFE);
        }
        if self.provider == Provider::Claude {
            let token = self.setup_token(&work).await?;
            self.account_in(&work.0, None, Some(&token))
                .await?
                .ok_or(WRONG)?;
            self.token = Some(token);
            return self.adopt();
        }
        // Persist the isolated directory name before the program can write
        // to the Keychain. An interrupted attempt can now be signed out.
        self.write("pending", self.dir.file_name().unwrap().to_str().unwrap())?;
        let mut login = self.command(&work.0).await?;
        let code = login
            .args(CODEX_CONFIG)
            .arg("login")
            .status()
            .await
            .map_err(|_| FAILED)?;
        if !code.success() {
            return Err("Sign-in was not completed. Try again.");
        }
        self.account().await?;
        fs::rename(self.root.join("pending"), self.root.join("linked")).map_err(|_| PROFILE)
    }
    pub async fn account(&self) -> Result<Account> {
        if self.legacy() || self.replaced() {
            return Err("Disconnect and sign in again.");
        }
        let work = Work::new(&self.root)?;
        self.account_in(&work.0, None, self.token())
            .await?
            .ok_or("The account is signed out. Disconnect and sign in again.")
    }
    async fn account_in(
        &self,
        work: &Path,
        home: Option<&Path>,
        token: Option<&str>,
    ) -> Result<Option<Account>> {
        let command = || async {
            let mut command = match home {
                Some(home) => self.isolated(home, work)?,
                None => self.command(work).await?,
            };
            if let Some(token) = token {
                command.env(TOKEN_ENV, token);
            }
            Result::Ok(command)
        };
        let (_, v) = output(command().await?.arg("--version")).await?;
        let version = String::from_utf8_lossy(&v);
        let release = version
            .trim()
            .strip_prefix("codex-cli ")
            .unwrap_or(version.trim())
            .split_whitespace()
            .next()
            .unwrap_or("");
        let required = match self.provider {
            Provider::Claude => "2.1.",
            Provider::Codex => "0.180.",
        };
        if release
            .strip_prefix(required)
            .and_then(|n| n.parse::<u32>().ok())
            .is_none_or(|build| self.provider == Provider::Claude && build < 358)
        {
            return Err(
                "Unsupported program version. Use Claude Code 2.1.358 or later in 2.1, or Codex 0.180.x.",
            );
        }
        match self.provider {
            Provider::Claude => {
                let (success, bytes) =
                    output(command().await?.args(["--safe-mode", "auth", "status"])).await?;
                let data: Value = serde_json::from_slice(&bytes).map_err(|_| FAILED)?;
                if data["configDirectory"]
                    .as_str()
                    .map(Path::new)
                    .map(Path::canonicalize)
                    .transpose()
                    .map_err(|_| UNSAFE)?
                    .as_deref()
                    != Some(self.config().as_path())
                {
                    return Err(UNSAFE);
                }
                if data["loggedIn"] == false && data["authMethod"] == "none" {
                    return Ok(None);
                }
                if !success
                    || data["loggedIn"] != true
                    || data["authMethod"]
                        != if token.is_some() {
                            "oauth_token"
                        } else {
                            "claude.ai"
                        }
                    || data["apiProvider"] != "firstParty"
                {
                    return Err(WRONG);
                }
                Ok(Some(token_account(token.unwrap_or_default())))
            }
            Provider::Codex => {
                let mut server = self.codex(command().await?).await?;
                let data = server
                    .request("account/read", json!({"refreshToken":false}))
                    .await?;
                self.codex_account(&data)
            }
        }
    }
    fn codex_account(&self, data: &Value) -> Result<Option<Account>> {
        let account = data.get("account").ok_or(FAILED)?;
        if account.is_null() {
            return Ok(None);
        }
        if account["type"] != "chatgpt" {
            return Err(WRONG);
        }
        self.identity(
            account["email"].clone(),
            account["planType"].clone(),
            json!([data["userId"], account["workspaceName"]]),
        )
        .map(Some)
    }
    fn identity(&self, email: Value, plan: Value, account: Value) -> Result<Account> {
        let email = email
            .as_str()
            .filter(|s| {
                s.len() <= 254
                    && s.contains('@')
                    && !s.chars().any(|c| c.is_control() || c.is_whitespace())
            })
            .ok_or(WRONG)?;
        let plan = plan
            .as_str()
            .filter(|s| {
                !s.is_empty()
                    && s.len() <= 50
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b" _-".contains(&b))
                    && !s.eq_ignore_ascii_case("unknown")
            })
            .ok_or(WRONG)?;
        let value = json!([self.provider, self.program, email, plan, account]).to_string();
        Ok(Account {
            email: Some(email.to_owned()),
            plan: Some(plan.to_owned()),
            identity: digest(&value),
        })
    }
    pub async fn disconnect(&self) -> Result<()> {
        if !self.root.exists() {
            return Ok(());
        }
        // The caller removes a token. Only a program's own sign-in needs its
        // logout. Never follow a changed profile to a different Keychain entry.
        if self.root.join("token").is_file() {
            return self.discard();
        }
        if self.linked() || self.pending() {
            let work = Work::new(&self.root)?;
            let account = self.account_in(&work.0, None, None).await;
            if !matches!(account, Ok(None)) {
                if let Err(e) = account
                    && e != WRONG
                {
                    return Err(e);
                }
                let mut cmd = self.command(&work.0).await?;
                match self.provider {
                    Provider::Claude => cmd.args(["--safe-mode", "auth", "logout"]),
                    Provider::Codex => cmd.args(CODEX_CONFIG).arg("logout"),
                };
                if !cmd.status().await.is_ok_and(|s| s.success()) {
                    return Err("Could not sign out in the official program. Try again.");
                }
            }
        }
        self.discard()
    }
    pub fn clean_work(&self) {
        // Only disposable work directories created by this installation.
        if let Ok(entries) = fs::read_dir(&self.root) {
            for entry in entries.flatten() {
                if entry.path() != self.dir
                    && uuid::Uuid::parse_str(&entry.file_name().to_string_lossy()).is_ok()
                    && entry.file_type().is_ok_and(|t| t.is_dir())
                {
                    let _ = fs::remove_dir_all(entry.path());
                }
            }
        }
    }
    pub fn discard(&self) -> Result<()> {
        if self.root.exists() {
            fs::remove_dir_all(&self.root).map_err(|_| PROFILE)?
        }
        Ok(())
    }
}

/// Whether a device still uses the saved token.
pub fn token_used() -> bool {
    profiles().iter().any(|(id, provider)| {
        *provider == Provider::Claude
            && Profile::open(*provider, id, PathBuf::new()).is_ok_and(|profile| {
                profile
                    .token()
                    .is_some_and(|t| profile.approved(&token_account(t).identity))
            })
    })
}

pub fn profiles() -> Vec<(String, Provider)> {
    let base = home().join("accounts");
    if !base.is_dir() || private(&base).is_err() {
        return Vec::new();
    }
    let mut list = Vec::new();
    if let Ok(entries) = fs::read_dir(base) {
        for entry in entries.flatten() {
            if let Some(id) = entry.file_name().to_str()
                && uuid::Uuid::parse_str(id).is_ok()
                && entry.file_type().is_ok_and(|t| t.is_dir())
            {
                for provider in [Provider::Claude, Provider::Codex] {
                    if entry.path().join(provider.name()).is_dir() {
                        list.push((id.to_string(), provider))
                    }
                }
            }
        }
    }
    list
}

struct Work(PathBuf);
impl Work {
    fn new(root: &Path) -> Result<Self> {
        Self::at(root.join(uuid::Uuid::new_v4().to_string()))
    }
    fn at(dir: PathBuf) -> Result<Self> {
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .map_err(|_| PROFILE)?;
        Ok(Self(dir))
    }
}
impl Drop for Work {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

// Never forward a provider's raw error, browser link or device code to the UI.
async fn output(cmd: &mut Command) -> Result<(bool, Vec<u8>)> {
    let mut child = cmd.stdout(Stdio::piped()).spawn().map_err(|_| FAILED)?;
    let mut buf = Vec::new();
    child
        .stdout
        .take()
        .ok_or(FAILED)?
        .take(65_537)
        .read_to_end(&mut buf)
        .await
        .map_err(|_| FAILED)?;
    if buf.len() > 65_536 {
        return Err(FAILED);
    }
    let code = child.wait().await.map_err(|_| FAILED)?;
    Ok((code.success(), buf))
}

const CODEX_CONFIG: [&str; 4] = [
    "-c",
    r#"cli_auth_credentials_store="file""#,
    "-c",
    r#"forced_login_method="chatgpt""#,
];
const OFF: &[&str] = &[
    "hooks",
    "plugins",
    "apps",
    "multi_agent",
    "shell_tool",
    "unified_exec",
    "shell_snapshot",
    "view_image",
    "image_generation",
    "computer_use",
    "goals",
    "memories",
];

impl Profile {
    async fn codex(&self, mut cmd: Command) -> Result<Server> {
        cmd.args(["app-server", "--stdio"])
            .args(CODEX_CONFIG)
            .args(["-c", r#"web_search="disabled""#]);
        for &feature in OFF {
            cmd.args(["--disable", feature]);
        }
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|_| FAILED)?;
        let stdout = BufReader::new(child.stdout.take().ok_or(FAILED)?);
        let mut server = Server {
            child,
            stdout,
            id: 0,
        };
        let init=server.request("initialize",json!({"clientInfo":{"name":"mergeyard","title":"MergeYard","version":env!("CARGO_PKG_VERSION")}})).await?;
        if init["codexHome"].as_str().map(Path::new) != Some(self.config().as_path()) {
            return Err(UNSAFE);
        }
        server
            .send(json!({"method":"initialized","params":{}}))
            .await?;
        let cfg = server
            .request("config/read", json!({"includeLayers":false}))
            .await?;
        let cfg = &cfg["config"];
        if cfg["cli_auth_credentials_store"] != "file"
            || cfg["forced_login_method"] != "chatgpt"
            || cfg["model_provider"]
                .as_str()
                .is_some_and(|s| s != "openai")
            || cfg["mcp_servers"].as_object().is_none_or(|m| !m.is_empty())
            || OFF.iter().any(|key| cfg["features"][key] != false)
        {
            return Err(UNSAFE);
        }
        Ok(server)
    }
}
struct Server {
    child: Child,
    stdout: BufReader<ChildStdout>,
    id: u32,
}
impl Server {
    async fn send(&mut self, data: Value) -> Result<()> {
        let line = data.to_string() + "\n";
        self.child
            .stdin
            .as_mut()
            .ok_or(FAILED)?
            .write_all(line.as_bytes())
            .await
            .map_err(|_| FAILED)
    }
    async fn receive(&mut self) -> Result<Value> {
        let mut line = String::new();
        (&mut self.stdout)
            .take(256 * 1024)
            .read_line(&mut line)
            .await
            .map_err(|_| FAILED)?;
        if !line.ends_with('\n') {
            return Err(FAILED);
        }
        let message: Value = serde_json::from_str(&line).map_err(|_| FAILED)?;
        turn::check_event(&message)?;
        if message.get("method").is_some() && message.get("id").is_some() {
            self.send(json!({"id":message["id"],"error":{"code":-32601,"message":"Refused"}}))
                .await?;
            return Err(turn::TOOL);
        }
        Ok(message)
    }
    async fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        self.id += 1;
        self.send(json!({"id":self.id,"method":method,"params":params}))
            .await?;
        for _ in 0..50 {
            let msg = self.receive().await?;
            if msg["id"] == self.id {
                return msg.get("result").cloned().ok_or(FAILED);
            }
        }
        Err(FAILED)
    }
}
