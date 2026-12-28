//! Who MergeYard is on GitHub. A project can choose one of the added accounts.
//! For the others, where its own App is installed, it acts as the App, with tokens that last an hour and reach one repository. Elsewhere it
//! uses the default access tokens. An App that is installed but does not work is
//! an error: the work never moves to another identity by itself.
use crate::{
    connections::{check, setting},
    platform,
    review::{GITHUB, Issue, TEMPORARY, endpoint, request_json},
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use reqwest::{Client, Method, RequestBuilder};
use ring::signature::{RSA_PKCS1_SHA256, RsaKeyPair};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub mod accounts;
pub mod app;
pub mod projects;

/// The App and its private key, in an owner-only file like the tokens.
pub(crate) const APP: &str = "MERGEYARD_GITHUB_APP";
const READ: &str = "MERGEYARD_GITHUB_TOKEN";
const WRITE: &str = "MERGEYARD_GITHUB_WRITE_TOKEN";

const UNREADABLE: Issue = (
    "github",
    "The saved GitHub App cannot be read. Remove it under Integrations → GitHub and create it again.",
);
const REJECTED: Issue = (
    "github",
    "GitHub no longer accepts the GitHub App. Check it under Integrations → GitHub.",
);
const SUSPENDED: Issue = (
    "github",
    "The GitHub App is suspended for this repository. Resume its installation on GitHub.",
);
const REFUSED: Issue = (
    "github",
    "GitHub refused the GitHub App access to this repository. Check its installation and permissions on GitHub.",
);

/// GitHub's tokens last an hour. The last ten minutes are not used. The wall
/// clock also runs while a Mac sleeps.
const TOKEN_SECONDS: u64 = 60 * 60;
/// A job keeps its token for a while before it asks for a new one.
const JOB_SECONDS: u64 = 30 * 60;
const INSTALLED_SECONDS: u64 = 10 * 60;
/// Short, so that a new installation is used soon.
const ABSENT_SECONDS: u64 = 30;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Access {
    Read,
    /// Read the code and write to pull requests.
    Review,
    Publish,
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct GitHubApp {
    id: u64,
    slug: String,
    name: String,
    owner: String,
    organization: bool,
    key: String,
}

#[derive(Clone)]
struct Installation {
    id: u64,
    account: String,
    suspended: bool,
    permissions: Value,
}

/// A token and whose it is.
#[derive(Clone, Default)]
pub(crate) struct Credential {
    token: String,
    /// The name of the App that this token belongs to.
    app: Option<String>,
    pub(crate) missing_issues: bool,
}

struct Kept<T> {
    value: T,
    until: u64,
}
#[derive(Default)]
struct Cache {
    app: u64,
    installations: HashMap<String, Kept<Option<Installation>>>,
    /// By installation and by what the token is limited to.
    tokens: HashMap<(u64, String), Kept<String>>,
}
static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Default::default);
/// Every token of the last hour, and every saved one that a job received, also
/// after another one took its place. The job may still have it and print it.
static ISSUED: LazyLock<Mutex<HashMap<String, u64>>> = LazyLock::new(Default::default);
static CLIENT: LazyLock<Option<Client>> = LazyLock::new(|| {
    Client::builder()
        .user_agent("MergeYard")
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .build()
        .ok()
});

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// Reads GitHub's form of a time, such as 2026-01-31T08:30:00Z.
fn seconds(text: &str) -> Option<u64> {
    let part = |from: usize, to: usize| text.get(from..to)?.parse::<u64>().ok();
    let (year, month, day) = (part(0, 4)?, part(5, 7)?, part(8, 10)?);
    if text.len() != 20 || !(1970..10000).contains(&year) || !(1..=12).contains(&month) {
        return None;
    }
    // Counting from March puts the leap day at the end of the year.
    let (y, m) = if month > 2 {
        (year, month - 3)
    } else {
        (year - 1, month + 9)
    };
    let days = y * 365 + y / 4 - y / 100 + y / 400 + (m * 153 + 2) / 5 + day - 1 - 719_468;
    Some(days * 86400 + part(11, 13)? * 3600 + part(14, 16)? * 60 + part(17, 19)?)
}

impl Credential {
    pub(crate) fn token(&self) -> &str {
        &self.token
    }
    pub(crate) fn is_app(&self) -> bool {
        self.app.is_some()
    }
    /// Where GitHub describes the account that this token writes as. An App
    /// has no user of its own, it writes as its bot.
    pub(crate) fn account(&self) -> String {
        match &self.app {
            Some(slug) => format!("/users/{slug}%5Bbot%5D"),
            None => "/user".into(),
        }
    }
}

impl GitHubApp {
    fn page(&self) -> String {
        format!("https://github.com/apps/{}", self.slug)
    }
    fn install_page(&self) -> String {
        self.page() + "/installations/new"
    }
    fn settings_page(&self) -> String {
        if self.organization {
            format!(
                "https://github.com/organizations/{}/settings/apps/{}",
                self.owner, self.slug
            )
        } else {
            format!("https://github.com/settings/apps/{}", self.slug)
        }
    }
    /// The names become part of addresses, and the key has to sign.
    fn valid(&self) -> bool {
        let plain = |s: &str| {
            (1..=100).contains(&s.len())
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        };
        self.id > 0
            && plain(&self.slug)
            && plain(&self.owner)
            && !self.name.is_empty()
            && signer(&self.key).is_some()
    }
    /// Proves to GitHub that this is the App. Valid for less than ten minutes,
    /// and from a minute ago in case this clock runs ahead.
    fn proof(&self) -> Option<String> {
        let claims = json!({"iat":now() - 60,"exp":now() + 540,"iss":self.id.to_string()});
        let text = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(r#"{"alg":"RS256","typ":"JWT"}"#),
            URL_SAFE_NO_PAD.encode(claims.to_string())
        );
        let key = signer(&self.key)?;
        let mut signature = vec![0; key.public().modulus_len()];
        key.sign(
            &RSA_PKCS1_SHA256,
            &ring::rand::SystemRandom::new(),
            text.as_bytes(),
            &mut signature,
        )
        .ok()?;
        Some(format!("{text}.{}", URL_SAFE_NO_PAD.encode(signature)))
    }
    async fn ask(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<(u16, Value), Issue> {
        let request = CLIENT
            .as_ref()
            .ok_or(GITHUB)?
            .request(
                method,
                format!("{}{path}", endpoint("https://api.github.com")),
            )
            .header("accept", "application/vnd.github+json")
            .bearer_auth(self.proof().ok_or(UNREADABLE)?);
        let request = match body {
            Some(body) => request.json(&body),
            None => request,
        };
        let (status, _, body) = check::reply("GitHub", request).await.map_err(|_| GITHUB)?;
        if status == 401 {
            return Err(REJECTED);
        }
        Ok((status, body))
    }
    async fn installation(&self, repo: &str) -> Result<Option<Installation>, Issue> {
        let key = repo.to_ascii_lowercase();
        if let Some(known) = cache(self.id).installations.get(&key)
            && known.until > now()
        {
            return Ok(known.value.clone());
        }
        let (status, body) = self
            .ask(Method::GET, &format!("/repos/{repo}/installation"), None)
            .await?;
        let found = match status {
            200 => Some(Installation::read(&body).ok_or(GITHUB)?),
            // GitHub uses other words when it does not know the App at all.
            404 if body["message"] == "Not Found" => None,
            404 => return Err(REJECTED),
            _ => return Err(GITHUB),
        };
        let until = now()
            + if found.is_some() {
                INSTALLED_SECONDS
            } else {
                ABSENT_SECONDS
            };
        let mut cache = cache(self.id);
        cache.installations.retain(|_, known| known.until > now());
        cache.installations.insert(
            key,
            Kept {
                value: found.clone(),
                until,
            },
        );
        Ok(found)
    }
    async fn installations(&self) -> Result<Vec<Installation>, Issue> {
        let (status, body) = self
            .ask(Method::GET, "/app/installations?per_page=100", None)
            .await?;
        match status {
            200 => {}
            404 => return Err(REJECTED),
            _ => return Err(GITHUB),
        }
        let list = body.as_array().ok_or(GITHUB)?;
        Ok(list.iter().filter_map(Installation::read).collect())
    }
    /// A token for one repository, or for looking at every installed one.
    async fn token(
        &self,
        installation: &Installation,
        repo: Option<&str>,
        access: Access,
        least: u64,
    ) -> Result<String, Issue> {
        if installation.suspended {
            return Err(SUSPENDED);
        }
        let limits = match repo.and_then(|repo| repo.split_once('/')) {
            Some((_, name)) => {
                json!({"repositories":[name],"permissions":installation.permissions(access)})
            }
            None => json!({"permissions":{"metadata":"read"}}),
        };
        // A permission that was granted since then needs another token.
        let key = (installation.id, limits.to_string());
        if let Some(known) = cache(self.id).tokens.get(&key)
            && known.until > now() + least
        {
            return Ok(known.value.clone());
        }
        let path = format!("/app/installations/{}/access_tokens", installation.id);
        let (status, body) = self.ask(Method::POST, &path, Some(limits)).await?;
        let end = body["expires_at"].as_str().and_then(seconds);
        let end = end.unwrap_or(u64::MAX).min(now() + TOKEN_SECONDS);
        let token = body["token"].as_str().filter(|s| {
            status == 201
                && !s.is_empty()
                && s.len() <= 4096
                && s.bytes().all(|c| c.is_ascii_graphic())
        });
        let mut cache = cache(self.id);
        let Some(token) = token else {
            // It was suspended, removed or changed since it was looked up.
            cache.installations.clear();
            return Err(match status {
                403 | 404 | 422 => REFUSED,
                _ => GITHUB,
            });
        };
        let mut issued = ISSUED.lock().unwrap();
        issued.retain(|_, until| *until > now());
        issued.insert(token.to_owned(), end + 600);
        cache.tokens.retain(|_, known| known.until > now());
        cache.tokens.insert(
            key,
            Kept {
                value: token.to_owned(),
                until: end.saturating_sub(600),
            },
        );
        Ok(token.to_owned())
    }
}
impl Installation {
    fn read(body: &Value) -> Option<Self> {
        Some(Self {
            id: body["id"].as_u64().filter(|id| *id > 0)?,
            account: check::name(&body["account"]["login"]).unwrap_or_default(),
            suspended: !body["suspended_at"].is_null(),
            permissions: body["permissions"].clone(),
        })
    }
    /// GitHub refuses a token that asks for more than the owner has granted.
    fn permissions(&self, access: Access) -> Value {
        let names: &[&str] = match access {
            Access::Read => &[
                "metadata",
                "contents",
                "pull_requests",
                "deployments",
                "issues",
            ],
            Access::Review => &["metadata", "contents", "pull_requests", "issues"],
            Access::Publish => &[
                "metadata",
                "contents",
                "pull_requests",
                "workflows",
                "issues",
            ],
        };
        let mut wanted = json!({});
        for name in names {
            if let Some(granted @ ("read" | "write")) = self.permissions[*name].as_str() {
                let read = match access {
                    Access::Read => true,
                    Access::Review => *name != "pull_requests",
                    Access::Publish => *name == "issues",
                };
                wanted[*name] = json!(if read { "read" } else { granted });
            }
        }
        wanted
    }
    fn allows(&self, access: Access) -> bool {
        let writes = |name: &str| self.permissions[name] == "write";
        match access {
            Access::Read => true,
            Access::Review => writes("pull_requests"),
            Access::Publish => writes("contents") && writes("pull_requests"),
        }
    }
}

/// GitHub issues PKCS#1 keys. A converted PKCS#8 key works as well.
fn signer(pem: &str) -> Option<RsaKeyPair> {
    let body = |label: &str| {
        let text: String = pem
            .trim()
            .strip_prefix(&format!("-----BEGIN {label}-----"))?
            .strip_suffix(&format!("-----END {label}-----"))?
            .split_whitespace()
            .collect();
        STANDARD.decode(text).ok()
    };
    if let Some(key) = body("RSA PRIVATE KEY") {
        return RsaKeyPair::from_der(&key).ok();
    }
    RsaKeyPair::from_pkcs8(&body("PRIVATE KEY")?).ok()
}

/// What is known about this App. Another App starts from nothing.
fn cache(app: u64) -> std::sync::MutexGuard<'static, Cache> {
    let mut cache = CACHE.lock().unwrap();
    if cache.app != app {
        *cache = Cache {
            app,
            ..Cache::default()
        };
    }
    cache
}
/// Ask GitHub everything again. A token can end before its hour.
pub(crate) fn forget() {
    *CACHE.lock().unwrap() = Cache::default();
}

pub(crate) fn saved() -> Result<Option<GitHubApp>, Issue> {
    platform::saved_value(APP)
        .map_err(|_| UNREADABLE)?
        .map(|text| serde_json::from_str(&text).map_err(|_| UNREADABLE))
        .transpose()
}
/// Values that must never reach a model, a log or a page.
pub(crate) fn secrets() -> Vec<String> {
    let key = saved().ok().flatten().map(|app| app.key);
    key.into_iter()
        .chain(accounts::secrets())
        .chain(issued())
        .collect()
}
pub(crate) fn issued() -> Vec<String> {
    ISSUED.lock().unwrap().keys().cloned().collect()
}

pub(crate) async fn credential(repo: &str, access: Access) -> Result<Option<Credential>, Issue> {
    Ok(find(repo, access, 0).await?.map(|(found, _)| found))
}
/// For a job, which keeps the token for a while. Where the wanted access was
/// not granted, the job can only read.
pub(crate) async fn lend(
    repo: &str,
    access: Access,
) -> Result<Option<(Credential, Access)>, Issue> {
    let lent = match find(repo, access, JOB_SECONDS).await? {
        Some((found, true)) => Some((found, access)),
        _ => find(repo, Access::Read, JOB_SECONDS)
            .await?
            .map(|(found, _)| (found, Access::Read)),
    };
    if let Some((credential, _)) = &lent
        && !credential.is_app()
    {
        let token = credential.token.clone();
        ISSUED.lock().unwrap().insert(token, u64::MAX);
    }
    Ok(lent)
}
/// The name and address for commits of the account that a token writes as.
pub(crate) async fn identity(credential: &Credential) -> Result<(String, String), Issue> {
    let request = CLIENT
        .as_ref()
        .ok_or(GITHUB)?
        .get(endpoint("https://api.github.com") + &credential.account())
        .bearer_auth(credential.token());
    let found = request_json(request, GITHUB, false).await?;
    let name = found["login"]
        .as_str()
        .filter(|s| !s.is_empty() && !s.contains(|c: char| c.is_control() || "<>".contains(c)))
        .ok_or(GITHUB)?;
    let id = found["id"].as_u64().ok_or(GITHUB)?;
    let email = format!("{id}+{name}@users.noreply.github.com");
    Ok((name.into(), email))
}
/// The credential, and whether it has the wanted access.
async fn find(repo: &str, access: Access, least: u64) -> Result<Option<(Credential, bool)>, Issue> {
    if let Some(account) = accounts::chosen(repo)? {
        let token = match access {
            Access::Read => Some(account.read),
            Access::Review | Access::Publish => account.write,
        };
        return Ok(token.map(|token| {
            (
                Credential {
                    token,
                    ..Default::default()
                },
                true,
            )
        }));
    }
    usual(repo, access, least).await
}
/// The same for a project that chose no account.
async fn usual(
    repo: &str,
    access: Access,
    least: u64,
) -> Result<Option<(Credential, bool)>, Issue> {
    if let Some(app) = saved()?
        && let Some(installation) = app.installation(repo).await?
    {
        let credential = Credential {
            token: app.token(&installation, Some(repo), access, least).await?,
            app: Some(app.slug),
            missing_issues: !matches!(
                installation.permissions["issues"].as_str(),
                Some("read" | "write")
            ),
        };
        return Ok(Some((credential, installation.allows(access))));
    }
    let key = match access {
        Access::Read => READ,
        Access::Review | Access::Publish => WRITE,
    };
    Ok(setting(key).map(|token| {
        (
            Credential {
                token,
                ..Default::default()
            },
            true,
        )
    }))
}
/// Whether a project without its own account works as the App. Unknown while
/// GitHub does not answer.
async fn by_app(repo: &str) -> Option<bool> {
    let installation = match saved() {
        Ok(Some(app)) => app.installation(repo).await,
        Ok(None) => return Some(false),
        Err(issue) => Err(issue),
    };
    match installation {
        Ok(found) => Some(found.is_some()),
        Err(issue) if issue == GITHUB => None,
        // Work stops then. It does not continue with the default tokens.
        Err(_) => Some(true),
    }
}
/// Reading a public repository needs no identity.
pub(crate) async fn authorize(
    request: RequestBuilder,
    repo: &str,
) -> Result<RequestBuilder, Issue> {
    Ok(match credential(repo, Access::Read).await? {
        Some(credential) => request.bearer_auth(credential.token),
        None => request,
    })
}
pub(crate) async fn read(request: RequestBuilder, repo: &str) -> Result<Value, Issue> {
    fetch(request, repo, false).await
}
/// A step that keeps `checking` tries again while GitHub does not answer.
pub(crate) async fn fetch(
    request: RequestBuilder,
    repo: &str,
    checking: bool,
) -> Result<Value, Issue> {
    let request = authorize(request, repo).await.map_err(|issue| {
        if checking && issue == GITHUB {
            TEMPORARY
        } else {
            issue
        }
    })?;
    request_json(request, GITHUB, checking).await
}
/// One pull request and what belongs to it.
pub(crate) struct Pull<'a> {
    client: &'a Client,
    repo: &'a str,
    url: String,
}
impl<'a> Pull<'a> {
    pub(crate) fn new(client: &'a Client, repo: &'a str, number: impl std::fmt::Display) -> Self {
        let url = format!(
            "{}/repos/{repo}/pulls/{number}",
            endpoint("https://api.github.com")
        );
        Self { client, repo, url }
    }
    pub(crate) async fn read(&self, part: &str) -> Result<Value, Issue> {
        self.fetch(part, false).await
    }
    pub(crate) async fn fetch(&self, part: &str, checking: bool) -> Result<Value, Issue> {
        let request = self.client.get(format!("{}{part}", self.url));
        fetch(request, self.repo, checking).await
    }
}
/// For what belongs to no repository, such as looking up a user.
pub(crate) async fn general() -> Option<String> {
    if let Some(token) = setting(READ) {
        return Some(token);
    }
    if let Ok(Some(app)) = saved()
        && let Ok(list) = app.installations().await
        && let Some(installation) = list.iter().find(|i| !i.suspended)
        && let Ok(token) = app.token(installation, None, Access::Read, 0).await
    {
        return Some(token);
    }
    let accounts = accounts::saved().ok()?;
    accounts.into_iter().next().map(|account| account.read)
}
/// The accounts that installed the App, and whether each has suspended it.
pub(crate) async fn accounts() -> Result<Vec<(String, bool)>, Issue> {
    let app = saved()?.ok_or(UNREADABLE)?;
    let list = app.installations().await?;
    Ok(list.into_iter().map(|i| (i.account, i.suspended)).collect())
}
/// Tokens that together list every repository the App is installed on.
pub(crate) async fn listing() -> Result<Vec<String>, Issue> {
    let Some(app) = saved()? else {
        return Ok(Vec::new());
    };
    let mut tokens = Vec::new();
    for installation in app.installations().await? {
        if !installation.suspended {
            tokens.push(app.token(&installation, None, Access::Read, 0).await?);
        }
    }
    Ok(tokens)
}

#[cfg(test)]
mod tests {
    #[test]
    fn issue_access_is_read_only_even_when_publishing() {
        for grant in ["read", "write", "none"] {
            let installation = super::Installation {
                id: 1,
                account: String::new(),
                suspended: false,
                permissions: serde_json::json!({"issues":grant}),
            };
            for access in [
                super::Access::Read,
                super::Access::Review,
                super::Access::Publish,
            ] {
                assert_eq!(
                    installation.permissions(access)["issues"].as_str(),
                    (grant != "none").then_some("read")
                );
            }
        }
    }

    #[test]
    fn reads_the_end_of_a_token() {
        let read = super::seconds;
        assert_eq!(read("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(read("2000-02-29T00:00:01Z"), Some(951_782_401));
        assert_eq!(read("2026-12-27T11:10:36Z"), Some(1_798_369_836));
        assert_eq!(read("2026-12-27"), None);
    }
}
