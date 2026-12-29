//! Labeled issues in Jira Cloud start work, and Jira hears how it goes on.
//! The server asks Jira itself, so it needs no address that Jira can reach.
//! The older version of the REST API returns and takes plain text.
pub(crate) mod comments;
pub(crate) mod directory;
pub(crate) mod watch;

use crate::{
    connections::{
        check::{Fail, Probe, reply},
        setting,
    },
    review::endpoint,
};
use reqwest::{Client, Method, RequestBuilder};
use serde_json::Value;
use std::{
    sync::{LazyLock, Mutex},
    time::Duration,
};

pub(crate) const SITE: &str = "MERGEYARD_JIRA_SITE";
pub(crate) const EMAIL: &str = "MERGEYARD_JIRA_EMAIL";
pub(crate) const TOKEN: &str = "MERGEYARD_JIRA_TOKEN";
pub(crate) const OFFLINE: &str = "Jira is not connected. Connect it under Integrations → Jira.";
const SERVICE: &str = "Jira";

/// The credentials that people saved. The site is a plain host name.
#[derive(Clone, PartialEq)]
pub(crate) struct Account {
    pub(crate) site: String,
    email: String,
    token: String,
}
impl Account {
    pub(crate) fn new(site: &str, email: &str, token: &str) -> Option<Self> {
        Some(Self {
            site: host(site)?,
            email: email.into(),
            token: token.into(),
        })
    }
}
pub(crate) fn account() -> Option<Account> {
    Account::new(&setting(SITE)?, &setting(EMAIL)?, &setting(TOKEN)?)
}
/// People paste the address of any page of their Jira. The token goes only to
/// Atlassian.
fn host(text: &str) -> Option<String> {
    let text = text.trim();
    let url = if text.contains("://") {
        reqwest::Url::parse(text)
    } else {
        reqwest::Url::parse(&format!("https://{text}"))
    }
    .ok()?;
    let host = url.host_str()?.to_lowercase();
    let name = host.strip_suffix(".atlassian.net")?;
    (url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && !name.is_empty()
        && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-'))
    .then_some(host)
}

/// An account with the address that accepts its token.
#[derive(Clone)]
pub(crate) struct Jira {
    client: Client,
    pub(crate) account: Account,
    base: String,
    /// The connected account itself. What it wrote is not the reporter's.
    id: String,
    pub(crate) name: String,
}
// Finding the address takes up to three requests, and it does not change.
static OPENED: LazyLock<Mutex<Option<Jira>>> = LazyLock::new(Default::default);

impl Jira {
    /// The saved account.
    pub(crate) async fn saved() -> Probe<Self> {
        let account = account().ok_or_else(|| Fail::Rejected(OFFLINE.into()))?;
        if let Some(known) = OPENED.lock().unwrap().clone()
            && known.account == account
        {
            return Ok(known);
        }
        let jira = Self::open(account).await?;
        *OPENED.lock().unwrap() = Some(jira.clone());
        Ok(jira)
    }
    /// A token with scopes works only at Atlassian's common address, and one
    /// without them only at the address of the site.
    pub(crate) async fn open(account: Account) -> Probe<Self> {
        let client = Client::builder()
            .user_agent("MergeYard")
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(20))
            .build()
            .map_err(|_| Fail::Unavailable("Could not contact Jira.".into()))?;
        let site = endpoint(&format!("https://{}", account.site));
        let mut jira = Self {
            client,
            account,
            base: site.clone(),
            id: String::new(),
            name: String::new(),
        };
        let (mut status, mut me) = jira.me().await?;
        if matches!(status, 401 | 403) {
            let tenant = jira.client.get(format!("{site}/_edge/tenant_info"));
            let (_, _, tenant) = reply(SERVICE, tenant).await?;
            let cloud = tenant["cloudId"].as_str().unwrap_or_default();
            if uuid::Uuid::parse_str(cloud).is_ok() {
                let common = endpoint("https://api.atlassian.com");
                jira.base = format!("{common}/ex/jira/{cloud}");
                (status, me) = jira.me().await?;
            }
        }
        match (status, me["accountId"].as_str()) {
            (200, Some(id)) => {
                jira.id = id.into();
                jira.name = crate::connections::check::name(&me["displayName"])
                    .unwrap_or_else(|| jira.account.email.clone());
                Ok(jira)
            }
            (401 | 403, _) => Err(Fail::Rejected(
                "Jira does not accept this email address and API token. Check both, and whether the account can open this site."
                    .into(),
            )),
            _ => Err(Fail::Rejected(format!(
                "There is no Jira at {}. Check the address.",
                jira.account.site
            ))),
        }
    }
    async fn me(&self) -> Probe<(u16, Value)> {
        self.ask(self.request(Method::GET, "/myself")).await
    }
    fn request(&self, method: Method, path: &str) -> RequestBuilder {
        self.client
            .request(method, format!("{}/rest/api/2{path}", self.base))
            .basic_auth(&self.account.email, Some(&self.account.token))
    }
    async fn ask(&self, request: RequestBuilder) -> Probe<(u16, Value)> {
        let (status, headers, body) = reply(SERVICE, request).await?;
        // Jira goes on without a sign-in that it does not accept, and answers
        // a search with what everybody may see. Mostly that is nothing.
        let denied = headers
            .get("x-seraph-loginreason")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| {
                v.contains("AUTHENTICATED_FAILED") || v.contains("AUTHENTICATION_DENIED")
            });
        Ok((if denied { 401 } else { status }, body))
    }
    /// The answer, or what the refusal means here.
    async fn read(&self, request: RequestBuilder, refused: &str) -> Probe<Value> {
        self.find(request, refused)
            .await?
            .ok_or_else(|| Fail::Rejected(refused.into()))
    }
    /// The same, with None for what Jira does not have or show.
    async fn find(&self, request: RequestBuilder, refused: &str) -> Probe<Option<Value>> {
        match self.ask(request).await? {
            (200..=299, body) => Ok(Some(body)),
            (404, _) => Ok(None),
            (401, _) => {
                // The token may work at the other address by now.
                *OPENED.lock().unwrap() = None;
                Err(Fail::Rejected(
                    "Jira does not accept the saved token any more. Enter a new one under Integrations → Jira."
                        .into(),
                ))
            }
            _ => Err(Fail::Rejected(refused.into())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_token_goes_only_to_a_site_of_atlassian() {
        for good in [
            "acme.atlassian.net",
            " https://ACME.atlassian.net/jira/software/projects/APP/boards/1 ",
            "https://acme.atlassian.net/",
        ] {
            assert_eq!(host(good).as_deref(), Some("acme.atlassian.net"), "{good}");
        }
        for bad in [
            "",
            "acme",
            "jira.example.com",
            "http://acme.atlassian.net",
            "https://acme.atlassian.net:8443",
            "https://acme.atlassian.net@example.com",
            "https://me:secret@acme.atlassian.net",
            "atlassian.net",
            "https://acme.atlassian.net.example.com",
            "https://a.b.atlassian.net",
        ] {
            assert_eq!(host(bad), None, "{bad}");
        }
    }
}
