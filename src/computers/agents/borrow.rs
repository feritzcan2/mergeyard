//! A container asks its own computer for an access token, never a refresh token.
//! The transport is the existing private pipe. The server sees only readiness.
use super::{claude, codex, imports, value};
use crate::computers::inside::Up;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fmt,
    sync::{
        Mutex, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    process::Command,
    sync::{mpsc, oneshot},
};

#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(in crate::computers) enum Account {
    Claude {
        token: String,
    },
    Codex {
        token: String,
        account: String,
        plan: Option<String>,
    },
}
impl fmt::Debug for Account {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Account([credential])")
    }
}
impl Account {
    pub(in crate::computers) fn secret(&self) -> &str {
        match self {
            Self::Claude { token } | Self::Codex { token, .. } => token,
        }
    }
    pub(super) fn id(&self) -> Option<&str> {
        match self {
            Self::Codex { account, .. } => Some(account),
            _ => None,
        }
    }
    pub(super) fn login(&self) -> Value {
        match self {
            Self::Codex {
                token,
                account,
                plan,
            } => json!({
                "type":"chatgptAuthTokens", "accessToken":token,
                "chatgptAccountId":account, "chatgptPlanType":plan,
            }),
            _ => Value::Null,
        }
    }
    pub(super) fn refreshed(&self) -> Value {
        match self {
            Self::Codex {
                token,
                account,
                plan,
            } => json!({
                "accessToken":token, "chatgptAccountId":account, "chatgptPlanType":plan,
            }),
            _ => Value::Null,
        }
    }
}

type Answer = Result<Option<Account>, String>;
struct Bridge {
    up: mpsc::UnboundedSender<Up>,
    next: AtomicU64,
    pending: Mutex<HashMap<u64, oneshot::Sender<Answer>>>,
}
static BRIDGE: OnceLock<Bridge> = OnceLock::new();
pub(in crate::computers) fn connect(up: mpsc::UnboundedSender<Up>) {
    let _ = BRIDGE.set(Bridge {
        up,
        next: AtomicU64::new(1),
        pending: Mutex::default(),
    });
}
pub(in crate::computers) fn answer(id: u64, account: Answer) {
    if let Some(bridge) = BRIDGE.get()
        && let Some(sender) = bridge.pending.lock().unwrap().remove(&id)
    {
        let _ = sender.send(account);
    }
}
struct Pending<'a>(&'a Bridge, u64);
impl Drop for Pending<'_> {
    fn drop(&mut self) {
        self.0.pending.lock().unwrap().remove(&self.1);
    }
}
pub(super) async fn request(agent: &str, expected: Option<&str>, refresh: bool) -> Answer {
    let Some(bridge) = BRIDGE.get() else {
        return Ok(None);
    };
    let id = bridge.next.fetch_add(1, Ordering::Relaxed);
    let (sender, receiver) = oneshot::channel();
    bridge.pending.lock().unwrap().insert(id, sender);
    let _pending = Pending(bridge, id);
    let message = Up::Account {
        id,
        agent: agent.into(),
        expected: expected.map(Into::into),
        refresh,
    };
    bridge
        .up
        .send(message)
        .map_err(|_| "The computer is no longer connected.")?;
    // Codex waits about ten seconds for its refresh callback.
    tokio::time::timeout(Duration::from_secs(if refresh { 8 } else { 30 }), receiver)
        .await
        .map_err(|_| "The computer did not answer the request for its agent account.")?
        .map_err(|_| "The computer is no longer connected.")?
}

/// Same program and environment, without the arguments of a job or a check.
pub(super) fn command(run: &Command) -> Command {
    let original = run.as_std();
    let mut copy = Command::new(original.get_program());
    copy.env_clear();
    for (key, value) in original.get_envs() {
        if let Some(value) = value {
            copy.env(key, value);
        }
    }
    if let Some(dir) = original.get_current_dir() {
        copy.current_dir(dir);
    }
    copy
}

/// An explicit account, even expired, never silently becomes somebody else's.
pub(super) fn eligible(agent: &str, run: &Command) -> bool {
    if BRIDGE.get().is_none() {
        return false;
    }
    empty(agent, &imports::values(run))
}
fn empty(agent: &str, values: &[(String, String)]) -> bool {
    let (variable, default, files, keys): (&str, &str, &[&str], &[&str]) = match agent {
        "claude" => (
            "CLAUDE_CONFIG_DIR",
            ".claude",
            &["mergeyard-token", ".credentials.json"],
            &[
                "ANTHROPIC_BASE_URL",
                "CLAUDE_CODE_OAUTH_TOKEN",
                "ANTHROPIC_API_KEY",
                "ANTHROPIC_AUTH_TOKEN",
                "ANTHROPIC_PROFILE",
                "CLAUDE_CODE_USE_BEDROCK",
                "CLAUDE_CODE_USE_VERTEX",
                "CLAUDE_CODE_USE_FOUNDRY",
            ],
        ),
        "codex" => (
            "CODEX_HOME",
            ".codex",
            &["auth.json"],
            &["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"],
        ),
        _ => return false,
    };
    if keys
        .iter()
        .any(|key| value(values, key).is_some_and(|v| !v.is_empty()))
    {
        return false;
    }
    // A project selecting another profile must not inherit the computer's
    // unrelated default account. The process environment is the container's
    // original profile, before project values are overlaid.
    if value(values, variable) != std::env::var(variable).ok().as_deref() {
        return false;
    }
    let directory = imports::folder(values, variable, default);
    !files.iter().any(|file| directory.join(file).exists())
}
pub(super) async fn for_run(agent: &str, run: &Command) -> Answer {
    if !eligible(agent, run) {
        return Ok(None);
    }
    let signed = match agent {
        "claude" => claude::has_sign_in(command(run)).await,
        "codex" => codex::look(command(run)).await.0,
        _ => return Ok(None),
    };
    // None includes custom providers that do not need an OpenAI account.
    if signed != Some(false) {
        return Ok(None);
    }
    request(agent, None, false).await
}

/// Only the computer reads its sign-in. Provider programs retain ownership of
/// refresh and of the system credential store. No server API is involved.
pub(in crate::computers) async fn host(
    agent: &str,
    expected: Option<&str>,
    refresh: bool,
) -> Answer {
    static CODEX: tokio::sync::Mutex<Option<(String, std::time::Instant)>> =
        tokio::sync::Mutex::const_new(None);
    match agent {
        "claude" => claude::lend().await,
        "codex" => {
            let expected = expected.map(str::to_owned);
            // Native refresh may rotate a token before persisting it. Ending a
            // container must stop waiting, not kill that native transaction.
            tokio::spawn(async move {
                let mut last_refresh = CODEX.lock().await;
                codex::lend(expected.as_deref(), refresh, &mut last_refresh).await
            })
            .await
            .map_err(|_| "Cannot read Codex's computer account.")?
        }
        _ => Err("This agent cannot use the computer's account.".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credential_debug_and_wire_types_do_not_confuse_providers() {
        let account = Account::Codex {
            token: "sentinel-secret".into(),
            account: "one".into(),
            plan: None,
        };
        assert!(!format!("{account:?}").contains("sentinel"));
        let wire = serde_json::to_string(&account).unwrap();
        let decoded: Account = serde_json::from_str(&wire).unwrap();
        assert_eq!(decoded.id(), Some("one"));
        assert!(decoded.login().get("refreshToken").is_none());
        assert_eq!(decoded.refreshed()["accessToken"], "sentinel-secret");
    }

    #[test]
    fn an_expired_explicit_account_or_project_profile_prevents_borrowing() {
        let dir = std::env::temp_dir().join(format!("mergeyard-borrow-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join(".codex")).unwrap();
        let values = vec![
            ("HOME".into(), dir.display().to_string()),
            ("USERPROFILE".into(), dir.display().to_string()),
        ];
        // Tests do not change process-wide environment. Match the baseline if
        // the developer selected a profile outside the temporary home.
        if std::env::var_os("CODEX_HOME").is_none() {
            assert!(empty("codex", &values));
            std::fs::write(dir.join(".codex/auth.json"), "expired-or-invalid").unwrap();
            assert!(!empty("codex", &values));
        }
        let mut gateway = values.clone();
        gateway.push((
            "ANTHROPIC_BASE_URL".into(),
            "https://project.invalid".into(),
        ));
        assert!(!empty("claude", &gateway));
        let mut own = values;
        own.push((
            "CLAUDE_CONFIG_DIR".into(),
            dir.join("project-profile").display().to_string(),
        ));
        assert!(!empty("claude", &own));
        own.push(("OPENAI_API_KEY".into(), "project-key".into()));
        assert!(!empty("codex", &own));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
