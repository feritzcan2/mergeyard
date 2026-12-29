//! A project's repository on any Git server, by its address. Only Git is needed
//! for it. Without a saved sign-in, Git uses the one of the computer's user.
use super::{
    Reply, access,
    local::{self, command, follow, private},
    place::Here,
    window,
};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fmt, fs,
    io::{self, Write},
    path::{Path, PathBuf},
};
use tokio::process::Command;

#[derive(Clone, Deserialize, Serialize, PartialEq)]
pub struct Login {
    pub username: String,
    /// A password or an access token.
    pub secret: String,
}
impl fmt::Debug for Login {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Login")
    }
}
impl Login {
    pub fn valid(&self) -> bool {
        // Git reads one value in each line.
        let plain = |text: &str| {
            !text.is_empty() && text.len() <= 4000 && !text.contains(|c: char| c.is_control())
        };
        plain(&self.username) && plain(&self.secret)
    }
    /// How the secret can stand in what a program prints.
    pub fn forms(&self) -> Vec<String> {
        use base64::{Engine as _, engine::general_purpose::STANDARD};
        let json = serde_json::to_string(&self.secret).unwrap_or_default();
        let address: String = self
            .secret
            .bytes()
            .map(|b| match b {
                b if b.is_ascii_alphanumeric() || b"-._~".contains(&b) => char::from(b).to_string(),
                b => format!("%{b:02X}"),
            })
            .collect();
        let mut forms = vec![
            STANDARD.encode(format!("{}:{}", self.username, self.secret)),
            json[1..json.len().max(2) - 1].to_owned(),
            address,
            self.secret.clone(),
        ];
        forms.sort_by_key(|form| std::cmp::Reverse(form.len()));
        forms.dedup();
        forms
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Source {
    /// Without any sign-in in it.
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login: Option<Login>,
    /// The sign-in stays in the job, so that its agent can push. Otherwise it
    /// only gets the code and is gone before the agent starts.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub lend: bool,
    /// Whose commits an agent makes, name and address. Only a computer fills
    /// it, for a container that does not see its settings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<(String, String)>,
}

const ADDRESS: &str = "Enter the address that you give to “git clone”, such as https://gitlab.example.com/group/project.git.";
const CLEAR: &str = "This address starts with http://, so a password would cross the network unprotected. Use the https:// address.";

impl Source {
    /// Reads an address as a person enters it or Git has it saved. A sign-in in
    /// it is taken out.
    pub fn parse(text: &str) -> Result<Self, String> {
        let text = text.trim();
        let odd = |c: char| c.is_control() || c.is_whitespace() || "=\\\"'`<>".contains(c);
        if text.is_empty() || text.len() > 1000 || text.contains(odd) {
            return Err(ADDRESS.into());
        }
        let plain = |url: &str| Self {
            url: url.into(),
            login: None,
            lend: false,
            author: None,
        };
        if !text.contains("://") {
            // The short form of SSH, user@host:path. A Windows path has no user.
            let (place, path) = text.split_once(':').ok_or(ADDRESS)?;
            let (user, host) = place.split_once('@').ok_or(ADDRESS)?;
            return if name(user) && name(host) && !path.trim_matches('/').is_empty() {
                Ok(plain(text))
            } else {
                Err(ADDRESS.into())
            };
        }
        let mut url = Url::parse(text).map_err(|_| ADDRESS)?;
        let host = url.host_str().unwrap_or_default().to_owned();
        if host.is_empty()
            || url.query().is_some()
            || url.fragment().is_some()
            || url.path().trim_matches('/').is_empty()
        {
            return Err(ADDRESS.into());
        }
        if url.scheme() == "ssh" {
            let user = url.username();
            if !name(&host) || url.password().is_some() || !user.is_empty() && !name(user) {
                return Err(ADDRESS.into());
            }
            return Ok(plain(url.as_str().trim_end_matches('/')));
        }
        let read = |text: &str| decoded(text).ok_or_else(|| ADDRESS.to_owned());
        let login = match url.password() {
            Some(secret) => Some(Login {
                username: read(url.username())?,
                secret: read(secret)?,
            }),
            None => None,
        };
        if login.as_ref().is_some_and(|login| !login.valid()) {
            return Err(ADDRESS.into());
        }
        let _ = url.set_password(None);
        let _ = url.set_username("");
        match url.scheme() {
            "https" => {}
            "http" if fixture(&url) => {}
            "http" => return Err(CLEAR.into()),
            _ => return Err(ADDRESS.into()),
        }
        Ok(Self {
            login,
            ..plain(url.as_str().trim_end_matches('/'))
        })
    }
    /// What arrives from elsewhere must be what `parse` makes.
    pub fn check(&self) -> Result<(), String> {
        let same = Self::parse(&self.url)?;
        if same.url != self.url || same.login.is_some() {
            return Err(ADDRESS.into());
        }
        match &self.login {
            Some(_) if !self.web() => Err(
                "An SSH address works with the keys of the computer, not with a password.".into(),
            ),
            Some(login) if !login.valid() => {
                Err("Enter a user name and a password or access token.".into())
            }
            _ => Ok(()),
        }
    }
    /// Whether it needs a user name and a password, unlike SSH.
    pub fn web(&self) -> bool {
        self.url.starts_with("https://") || self.url.starts_with("http://")
    }
}
/// Without the sign-in, whose forms these are.
pub(super) fn hidden(text: String, forms: &[String]) -> String {
    // An event keeps its shape, whatever word the sign-in is.
    if text.starts_with('{')
        && let Ok(mut event) = serde_json::from_str::<serde_json::Value>(&text)
    {
        fn walk(value: &mut serde_json::Value, forms: &[String]) {
            use serde_json::Value;
            match value {
                Value::String(text) => *text = replaced(std::mem::take(text), forms),
                Value::Array(all) => all.iter_mut().for_each(|v| walk(v, forms)),
                Value::Object(all) => all
                    .iter_mut()
                    .filter(|(key, _)| !["event", "type", "id"].contains(&key.as_str()))
                    .for_each(|(_, v)| walk(v, forms)),
                _ => {}
            }
        }
        walk(&mut event, forms);
        return event.to_string();
    }
    replaced(text, forms)
}
fn replaced(mut text: String, forms: &[String]) -> String {
    for form in forms.iter().filter(|form| form.len() >= 4) {
        if text.contains(form.as_str()) {
            text = text.replace(form.as_str(), "[redacted]");
        }
    }
    text
}
/// The text behind the %XX of an address.
fn decoded(text: &str) -> Option<String> {
    let mut out = Vec::new();
    let mut rest = text.as_bytes();
    while let Some((&byte, after)) = rest.split_first() {
        rest = after;
        if byte == b'%' {
            let digits = std::str::from_utf8(rest.get(..2)?).ok()?;
            out.push(u8::from_str_radix(digits, 16).ok()?);
            rest = &rest[2..];
        } else {
            out.push(byte);
        }
    }
    String::from_utf8(out).ok()
}
/// Nothing that a program could take for an option.
fn name(text: &str) -> bool {
    text.starts_with(|c: char| c.is_ascii_alphanumeric())
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}
/// Tests have a Git server on this computer.
fn fixture(url: &Url) -> bool {
    let base = super::endpoint("");
    !base.is_empty() && url.as_str().starts_with(&format!("{base}/"))
}
/// The name of a project in folders, if it is not one on GitHub.
pub fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 60
        && key
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

const ADDRESS_FILE: &str = "address";
const LOGIN_FILE: &str = "login";

/// Next to the source, never inside it. Git reads the sign-in from there. In a
/// container it is not in the job's folder, which other containers of the
/// project share.
fn keep(job: &Path, source: &Source) -> io::Result<()> {
    let Some(login) = &source.login else {
        return Ok(());
    };
    let place = super::place::own(job);
    private(&place)?;
    super::system::secret(&place.join(LOGIN_FILE))?.write_all(
        format!("username={}\npassword={}\n", login.username, login.secret).as_bytes(),
    )?;
    fs::write(place.join(ADDRESS_FILE), &source.url)
}
fn forget(job: &Path) -> Result<(), String> {
    match fs::remove_file(super::place::own(job).join(LOGIN_FILE)) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => {
            Err("Cannot remove the sign-in from the job folder.".into())
        }
        _ => Ok(()),
    }
}
/// Gets the code. The sign-in stays only if the project lends it to its agents.
pub(super) async fn checkout(
    copies: &Path,
    job: &Path,
    key: &str,
    source: &Source,
    commit: &str,
    branch: Option<&str>,
) -> Result<(), String> {
    source.check()?;
    keep(job, source).map_err(|_| "Cannot create the job folder. Check the free disk space.")?;
    let done = super::clone::from_address(copies, job, key, &source.url, commit, branch).await;
    if !source.lend || done.is_err() {
        forget(job)?;
    }
    done?;
    sign(job, source).await
}
/// Git refuses a commit without an author.
async fn sign(job: &Path, source: &Source) -> Result<(), String> {
    let folder = job.join("source");
    let git = async |args: &[&str]| {
        let mut run = command("git", job).await;
        run.arg("-C").arg(&folder).arg("config").args(args);
        follow(run, b"", 30, &mut |_| Ok(())).await
    };
    let author = match &source.author {
        Some(author) => author.clone(),
        None if git(&["user.email"]).await?.code == 0 => return Ok(()),
        None => ("MergeYard".into(), "mergeyard@localhost".into()),
    };
    for (name, value) in [("user.name", &author.0), ("user.email", &author.1)] {
        let done = git(&["--local", name, value]).await?;
        if done.code != 0 {
            return Err(done.out);
        }
    }
    Ok(())
}
/// Whose commits Git makes on this computer.
pub(super) async fn author() -> Option<(String, String)> {
    let mut found = Vec::new();
    for name in ["user.name", "user.email"] {
        let (git, values) = local::tool("git").await?;
        let mut run = Command::new(git);
        run.env_clear()
            .envs(values.iter().map(|(k, v)| (k, v)))
            .args(["config", "--global", name])
            .current_dir(std::env::temp_dir());
        let mut text = String::new();
        let done = follow(run, b"", 30, &mut |line| {
            text = line.trim().into();
            Ok(())
        })
        .await;
        if text.is_empty() || !done.is_ok_and(|done| done.code == 0) {
            return None;
        }
        found.push(text);
    }
    Some((found.remove(0), found.remove(0)))
}
/// Gives Git the saved sign-in, for the project's own address only.
pub(super) fn apply(command: &mut Command, job: &Path, values: &[(String, String)]) {
    let place = super::place::own(job);
    let file = place.join(LOGIN_FILE);
    let Ok(url) = fs::read_to_string(place.join(ADDRESS_FILE)) else {
        return;
    };
    if !file.exists() {
        return;
    }
    // Some servers send Git from one form of the address to the other.
    let short = url.strip_suffix(".git").unwrap_or(&url);
    // Git also uses these settings for addresses below this one, which can be
    // other repositories. Only the large files of this one are there as well.
    let path = Url::parse(short)
        .ok()
        .and_then(|url| decoded(url.path().trim_start_matches('/')))
        .unwrap_or_default();
    let path = path.replace('\'', r"'\''");
    let helper = format!(
        r#"!f() {{ test "$1" = get || return 0; p=; while IFS= read -r l && test -n "$l"; do case "$l" in path=*) p="${{l#path=}}";; esac; done; case "$p" in '{path}'|'{path}.git'|'{path}.git/info/lfs'|'{path}.git/info/lfs/'*|'{path}/info/lfs'|'{path}/info/lfs/'*) cat {};; esac; }}; f"#,
        access::quoted(&file)
    );
    let mut settings = Vec::new();
    for address in [format!("{short}.git"), short.to_owned()] {
        settings.push((format!("credential.{address}.useHttpPath"), "true".into()));
        let name = format!("credential.{address}.helper");
        settings.push((name.clone(), String::new()));
        settings.push((name, helper.clone()));
    }
    // A rule of the user could turn the address into SSH.
    for rule in ["insteadOf", "pushInsteadOf"] {
        settings.push((format!("url.{url}.{rule}"), url.clone()));
    }
    access::configure(command, values, &settings);
}

/// The sign-in that this computer's user has saved for the address. A container
/// does not see it.
pub(super) async fn saved_login(source: &Source) -> Option<Login> {
    let url = Url::parse(&source.url).ok()?;
    let (git, values) = local::tool("git").await?;
    let mut run = Command::new(git);
    run.env_clear()
        .envs(values.iter().map(|(k, v)| (k, v)))
        .args(["credential", "fill"])
        .current_dir(std::env::temp_dir());
    quiet(&mut run);
    let ask = format!("url={url}\n\n");
    let (mut username, mut secret) = (String::new(), String::new());
    let done = follow(run, ask.as_bytes(), 30, &mut |line| {
        if let Some(value) = line.strip_prefix("username=") {
            username = value.into();
        } else if let Some(value) = line.strip_prefix("password=") {
            secret = value.into();
        }
        Ok(())
    })
    .await;
    let login = Login { username, secret };
    (done.is_ok_and(|done| done.code == 0) && login.valid()).then_some(login)
}
/// Nobody is there to answer a question.
fn quiet(run: &mut Command) {
    run.env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("GIT_ASKPASS", "/usr/bin/false")
        .env("SSH_ASKPASS_REQUIRE", "never")
        .env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes");
}

/// The branches of a repository with their commits.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct Refs {
    /// None if the server does not name one, as in an empty repository.
    pub default: Option<String>,
    pub branches: BTreeMap<String, String>,
}
/// Anything else could be a command where a script names a commit.
fn commit(text: &str) -> bool {
    text.len() == 40 && text.bytes().all(|b| b.is_ascii_hexdigit())
}
impl Refs {
    /// What a computer sent, without what cannot be a branch with its commit.
    pub fn checked(mut self) -> Self {
        self.branches.retain(|_, tip| commit(tip));
        self
    }
    fn read(&mut self, line: &str) {
        let Some((left, right)) = line.split_once('\t') else {
            return;
        };
        if let Some(name) = left.strip_prefix("ref: refs/heads/") {
            if right == "HEAD" {
                self.default = Some(name.into());
            }
        } else if let Some(name) = right.strip_prefix("refs/heads/")
            && commit(left)
        {
            self.branches.insert(name.into(), left.into());
        }
    }
}
/// Asks the Git server. No job is needed, but the same access is used.
pub(super) async fn refs(here: &Here, source: &Source) -> Result<Reply, String> {
    source.check()?;
    let job = here.jobs.join(uuid::Uuid::new_v4().simple().to_string());
    let failed = |_| "Cannot create a folder. Check the free disk space.";
    // The server can stop asking at any time.
    let _gone = Gone(job.clone());
    private(&job.join("source")).map_err(failed)?;
    private(&job.join("tmp")).map_err(failed)?;
    ask(here, &job, source).await
}
struct Gone(PathBuf);
impl Drop for Gone {
    fn drop(&mut self) {
        // The sign-in first, whatever else is still in use.
        let _ = forget(&self.0);
        let job = std::mem::take(&mut self.0);
        std::thread::spawn(move || {
            // Git can still write for a moment after it was stopped.
            for _ in 0..5 {
                if local::remove(&job).is_ok() {
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
            eprintln!("Cannot remove {}", job.display());
        });
    }
}
async fn ask(here: &Here, job: &Path, source: &Source) -> Result<Reply, String> {
    keep(job, source).map_err(|_| "Cannot create a folder. Check the free disk space.")?;
    let mut run = if here.limits.only_containers {
        if !source.web() {
            return Err(SSH.into());
        }
        // The owner keeps this computer's own sign-in and settings out of the
        // work. Rules there could also turn the address into SSH.
        let (git, values) = local::tool("git").await.ok_or("Git is not installed.")?;
        let values: Vec<_> = values
            .iter()
            .filter(|(key, _)| !key.to_ascii_uppercase().starts_with("GIT_"))
            .cloned()
            .collect();
        let mut run = Command::new(git);
        run.env_clear()
            .envs(values.iter().map(|(k, v)| (k, v)))
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_ALLOW_PROTOCOL", "https:http")
            .env("HOME", job.join("tmp"))
            .env(super::system::HOME, job.join("tmp"))
            .current_dir(job.join("source"));
        apply(&mut run, job, &values);
        run
    } else {
        command("git", job).await
    };
    quiet(&mut run);
    run.args([
        "ls-remote",
        "--symref",
        "--",
        &source.url,
        "HEAD",
        "refs/heads/*",
    ]);
    let mut found = Refs::default();
    let done = follow(run, b"", 60, &mut |line| {
        found.read(line);
        Ok(())
    })
    .await?;
    if done.code != 0 {
        return Ok(Reply {
            code: super::REFUSED,
            out: unreachable(&source.url, source.login.is_some(), &done.out),
            ..Reply::default()
        });
    }
    Ok(Reply {
        refs: Some(found.into()),
        ..Reply::default()
    })
}
pub(super) const SSH: &str = "A container cannot use the SSH keys of this computer. Use the https:// address of this repository.";
pub(super) fn signed_in(job: &Path) -> bool {
    super::place::own(job).join(LOGIN_FILE).exists()
}
pub(super) fn unreachable(url: &str, given: bool, said: &str) -> String {
    let what = if said.contains("certificate") {
        "because it does not trust the certificate of that server. If it is one of your company, add the company's root certificate to the settings of Git there. A container needs it in its image."
    } else if given {
        "with the sign-in that it was given. Check the user name, the password or access token, and what it may read."
    } else {
        "yet. Sign in to it once with Git there, or save a user name and a password or access token for this project. Also check its network."
    };
    format!(
        "Git on this computer cannot read {url} {what} {}",
        said.trim()
    )
}

/// A folder on this computer, to choose a repository that is already there.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Folder {
    pub path: String,
    /// The way to it from the top, with itself at the end.
    pub way: Vec<Step>,
    pub folders: Vec<Entry>,
    /// Whether it is a repository.
    pub git: bool,
    /// Where it comes from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// Why it cannot be a project.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub problem: String,
    /// Whether this computer has a window to choose a folder.
    #[serde(default)]
    pub window: bool,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Step {
    pub name: String,
    pub path: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub git: bool,
}
const MOST: usize = 1000;

/// Without a path it is the home folder.
pub(super) async fn folder(here: &Here, path: &str, ask: bool) -> Result<Reply, String> {
    if here.limits.only_containers {
        return Err(
            "The owner of this computer does not show its files. Enter the address of the repository instead."
                .into(),
        );
    }
    let home = || PathBuf::from(std::env::var_os(super::system::HOME).unwrap_or_default());
    let path = match path.trim() {
        _ if ask => match window::choose().await? {
            // People also choose a folder inside of their repository.
            Some(path) => match path.ancestors().find(|path| is_git(path)) {
                Some(top) => top.to_path_buf(),
                None => path,
            },
            None => return Ok(Reply::default()),
        },
        "" | "~" => home(),
        path => match path.strip_prefix("~/") {
            Some(inside) => home().join(inside),
            None => PathBuf::from(path),
        },
    };
    if !path.is_absolute() {
        return Err("Enter the whole path of the folder.".into());
    }
    let looked = path.clone();
    let mut found = tokio::task::spawn_blocking(move || list(&looked))
        .await
        .map_err(|_| "Stopped")?
        .map_err(|_| format!("Cannot open {}.", path.display()))?;
    found.window = window::available().await;
    if found.git {
        match origin(&path).await {
            None => {
                found.problem = "This repository has no address to get the code from. Add a remote named origin to it first.".into();
            }
            Some(address) => match Source::parse(&address) {
                Ok(source) => {
                    // The password itself stays here.
                    if source.login.is_some() {
                        found.problem = "The address of this repository has a password in it, which is not passed on. Enter the user name and password for this project.".into();
                    }
                    found.url = Some(source.url);
                }
                Err(_) if address.starts_with("http://") => found.problem = CLEAR.into(),
                Err(_) => {
                    found.problem = "The origin of this repository is not on a Git server that MergeYard can use. It needs an https:// or SSH address.".into();
                }
            },
        }
    }
    Ok(Reply {
        folder: Some(found.into()),
        ..Reply::default()
    })
}
fn is_git(path: &Path) -> bool {
    path.join(".git").exists()
}
fn list(path: &Path) -> io::Result<Folder> {
    let mut folders = Vec::new();
    for entry in fs::read_dir(path)?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let at = entry.path();
        if !name.starts_with('.') && at.is_dir() {
            folders.push(Entry {
                git: is_git(&at),
                path: at.display().to_string(),
                name,
            });
        }
    }
    folders.sort_by_key(|entry| entry.name.to_lowercase());
    folders.truncate(MOST);
    let mut way: Vec<_> = path
        .ancestors()
        .map(|at| Step {
            name: at
                .file_name()
                .map_or_else(|| at.display().to_string(), |n| n.to_string_lossy().into()),
            path: at.display().to_string(),
        })
        .collect();
    way.reverse();
    Ok(Folder {
        path: path.display().to_string(),
        way,
        folders,
        git: is_git(path),
        ..Folder::default()
    })
}
async fn origin(path: &Path) -> Option<String> {
    let (git, values) = local::tool("git").await?;
    let mut run = Command::new(git);
    run.env_clear()
        .envs(values.iter().map(|(k, v)| (k, v)))
        .arg("-C")
        .arg(path)
        .args(["remote", "get-url", "origin"]);
    let mut found = None;
    let done = follow(run, b"", 20, &mut |line| {
        found.get_or_insert_with(|| line.to_owned());
        Ok(())
    })
    .await;
    found.filter(|_| done.is_ok_and(|done| done.code == 0))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ONE: &str = "1111111111111111111111111111111111111111";
    const TWO: &str = "2222222222222222222222222222222222222222";

    #[test]
    fn a_printed_secret_is_known_in_each_form() {
        let login = Login {
            username: "ana".into(),
            secret: "p\"ss wörd".into(),
        };
        let forms = login.forms();
        for form in ["p\"ss wörd", "p\\\"ss wörd", "p%22ss%20w%C3%B6rd"] {
            assert!(forms.iter().any(|f| f == form), "{form}");
        }
        assert_eq!(forms.len(), 4);
    }
    #[test]
    fn a_sign_in_disappears_from_an_event_but_not_its_shape() {
        let login = Login {
            username: "ana".into(),
            secret: "text".into(),
        };
        let event = r#"{"event":"text","text":"the text is \"text\""}"#;
        let clean: serde_json::Value =
            serde_json::from_str(&hidden(event.into(), &login.forms())).unwrap();
        assert_eq!(clean["event"], "text");
        assert_eq!(clean["text"], "the [redacted] is \"[redacted]\"");
        assert_eq!(hidden("a text".into(), &login.forms()), "a [redacted]");
    }
    #[test]
    fn a_certificate_that_is_unknown_is_not_a_wrong_password() {
        let said = "server certificate verification failed. CAfile: none";
        let reason = unreachable("https://git.example.com/a", true, said);
        assert!(reason.contains("root certificate") && !reason.contains("password"));
    }
    #[test]
    fn an_address_loses_its_sign_in() {
        let read = |text: &str| Source::parse(text).unwrap();
        let found = read(" https://ana:p%40ss@git.example.com:8443/a/b/c.git/ ");
        assert_eq!(found.url, "https://git.example.com:8443/a/b/c.git");
        let login = found.login.unwrap();
        assert_eq!((&*login.username, &*login.secret), ("ana", "p@ss"));
        let azure = read("https://org@dev.azure.com/org/My%20Project/_git/repo");
        assert_eq!(
            azure.url,
            "https://dev.azure.com/org/My%20Project/_git/repo"
        );
        assert_eq!(azure.login, None);
        for same in [
            "git@gitlab.example.com:group/sub/project.git",
            "ssh://git@gitlab.example.com:2222/group/project.git",
        ] {
            assert_eq!(read(same).url, same);
            assert!(read(same).check().is_ok());
        }
    }
    #[test]
    fn other_addresses_are_refused() {
        for text in [
            "",
            "http://git.example.com/a/b",
            "file:///etc",
            "/srv/repo.git",
            "C:\\work\\repo",
            "https://git.example.com",
            "https://git.example.com/a?b",
            "https://git.example.com/a#b",
            "https://git.example.com/a=b",
            "https://a:b%0Ahost%3Dc@git.example.com/a",
            "-oProxyCommand=x@host:path",
            "git@-oProxyCommand:path",
            "ssh://-oProxyCommand/path",
            "ext::sh -c id",
        ] {
            assert!(Source::parse(text).is_err(), "{text}");
        }
        let mut source = Source::parse("https://git.example.com/a/b").unwrap();
        source.url = "https://x:y@git.example.com/a/b".into();
        assert!(source.check().is_err());
    }
    #[test]
    fn branches_come_with_their_commits() {
        let mut refs = Refs::default();
        for line in [
            "ref: refs/heads/main\tHEAD",
            "1111\tHEAD",
            "1111\trefs/heads/short",
            &format!("{ONE}\trefs/heads/main"),
            &format!("{TWO}\trefs/heads/feature/a"),
        ] {
            refs.read(line);
        }
        assert_eq!(refs.default.as_deref(), Some("main"));
        assert_eq!(refs.branches.len(), 2);
        assert_eq!(refs.branches["feature/a"], TWO);
    }
}
