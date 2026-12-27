//! Explicit personal requests. Shared workflows never carry a device or an
//! account. A queued trial may only use the account its caller selected.
use super::{Duration, Lease, Profile, Provider, sleep, timeout};
use crate::{
    Access, App,
    changes::{self, Problem, verify_admin},
    store::Store,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Choice {
    pub provider: Provider,
    pub model: String,
    identity: String,
}

#[derive(Clone, PartialEq)]
pub struct Binding {
    device: String,
    choice: Choice,
}

fn local() -> bool {
    cfg!(target_os = "macos") && std::env::var_os("MERGEYARD_ORIGIN").is_none()
}
const DENIED: &str = "The selected device no longer has access. Sign in on this Mac.";
const UNAVAILABLE: &str = "This program is unavailable. Check Personal subscriptions on this Mac.";

impl Choice {
    pub(crate) fn for_agent(agent: &crate::agents::Agent, identity: &str) -> Option<Self> {
        Some(Self {
            provider: agent.provider.program()?,
            model: agent.model.clone(),
            identity: identity.to_owned(),
        })
    }

    // All accounts were confirmed by the initiating device before the PR was
    // pinned. Recheck ownership now and the actual sign-in at each CLI turn.
    pub(crate) fn save_chain_step(
        self,
        tx: &Connection,
        id: i64,
        device: String,
    ) -> rusqlite::Result<()> {
        Binding {
            device,
            choice: self,
        }
        .save(tx, id)
    }

    pub(crate) fn supported() -> bool {
        local()
    }

    pub fn bind(self, app: &App, actor: &Access) -> changes::Result<Binding> {
        if !local() || !app.origin.starts_with("http://127.0.0.1:") || !actor.admin() {
            return Err(Problem::forbidden());
        }
        if self.identity.len() != 64
            || !self.identity.bytes().all(|b| b.is_ascii_hexdigit())
            || !Self::valid_model(&self.model)
        {
            return Err(Problem::invalid(
                "Select a connected account and a valid model.",
            ));
        }
        let binding = Binding {
            device: actor.device.clone(),
            choice: self,
        };
        // Check the approval marker without contacting the provider. The
        // actual CLI and account are checked again before each model call.
        let profile = binding.open(&actor.profile).map_err(Problem::upstream)?;
        if !profile.approved(&binding.choice.identity) {
            return Err(Problem::invalid(
                "Confirm this account in Personal subscriptions first.",
            ));
        }
        Ok(binding)
    }
    pub fn valid_model(model: &str) -> bool {
        model.len() <= 80
            && model
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
            && model
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    }
}

impl Binding {
    // Shared definitions may inherit the program and model, never this account.
    pub(crate) fn agent_defaults(&self) -> (&'static str, &str) {
        (self.choice.provider.name(), &self.choice.model)
    }

    fn supports_agent(&self, agent: &crate::agents::Agent) -> bool {
        agent.provider.program() == Some(self.choice.provider) && Choice::valid_model(&agent.model)
    }

    pub(crate) fn matches_agent(&self, agent: &crate::agents::Agent) -> bool {
        self.supports_agent(agent) && self.choice.model == agent.model
    }

    /// A step trial proposed by Assistant can reuse the selected account only
    /// for the same program. Its review screen names the exact Agent model.
    pub(crate) fn for_agent(&self, agent: &crate::agents::Agent) -> Option<Self> {
        if !self.supports_agent(agent) {
            return None;
        }
        let mut request = self.clone();
        request.choice.model.clone_from(&agent.model);
        Some(request)
    }

    fn open(&self, key: &str) -> Result<Profile, &'static str> {
        let provider = self.choice.provider;
        Profile::open(provider, key, provider.program().ok_or(UNAVAILABLE)?)
    }
    fn profile_key(&self, db: &Connection) -> Result<String, &'static str> {
        if !local() {
            return Err(DENIED);
        }
        verify_admin(db, &self.device).map_err(|_| DENIED)?;
        db.query_row(
            "SELECT coalesce((SELECT profile FROM desktop WHERE device=?1),?1)",
            [&self.device],
            |r| r.get(0),
        )
        .map_err(|_| DENIED)
    }

    pub fn read(tx: &Connection, id: i64) -> rusqlite::Result<Option<Self>> {
        tx.query_row(
            "SELECT device,choice FROM personal_runs WHERE run=?",
            [id],
            |row| {
                let text: String = row.get(1)?;
                let choice: Choice =
                    serde_json::from_str(&text).map_err(|_| rusqlite::Error::InvalidQuery)?;
                Ok(Self {
                    device: row.get(0)?,
                    choice,
                })
            },
        )
        .optional()
    }
    pub fn matching(
        tx: &Connection,
        id: Option<i64>,
        wanted: Option<&Self>,
    ) -> rusqlite::Result<Option<i64>> {
        if let Some(id) = id
            && Self::read(tx, id)?.as_ref() != wanted
        {
            return Ok(None);
        }
        Ok(id)
    }

    pub fn save(&self, tx: &Connection, id: i64) -> rusqlite::Result<()> {
        self.profile_key(tx)
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
        let value =
            serde_json::to_string(&self.choice).map_err(|_| rusqlite::Error::InvalidQuery)?;
        tx.execute(
            "INSERT INTO personal_runs(run,device,choice) VALUES(?,?,?)",
            params![id, self.device, value],
        )?;
        Ok(())
    }
    pub(crate) fn for_local_watch(&self, device: &str, identity: &str) -> bool {
        self.device == device
            && self.choice.provider == Provider::Claude
            && self.choice.identity == identity
    }

    pub(crate) fn watch_available(db: &Connection, device: &str, identity: &str) -> bool {
        Self {
            device: device.into(),
            choice: Choice {
                provider: Provider::Claude,
                identity: identity.into(),
                model: "default".into(),
            },
        }
        .available(db, device)
    }

    pub fn owner(&self) -> &str {
        &self.device
    }
    pub fn available(&self, tx: &Connection, device: &str) -> bool {
        self.device == device
            && self
                .profile_key(tx)
                .and_then(|key| self.open(&key))
                .is_ok_and(|profile| profile.approved(&self.choice.identity))
    }

    pub fn describe(&self) -> String {
        format!("{} · {}", self.title(), self.choice.model)
    }

    pub fn title(&self) -> &'static str {
        match self.choice.provider {
            Provider::Claude => "Claude Code",
            Provider::Codex => "ChatGPT via Codex",
        }
    }
    pub fn issue(&self) -> &'static str {
        match self.choice.provider {
            Provider::Claude => "subscription-claude",
            Provider::Codex => "subscription-codex",
        }
    }
    pub async fn ask(
        &self,
        db: &Store,
        system: &str,
        message: &str,
    ) -> Result<String, &'static str> {
        let key = self.profile_key(&db.0.lock().unwrap())?;
        // Only a profile change can delay a reader. Bound the wait and check
        // access again after the change, before opening the CLI.
        let _lease = timeout(Duration::from_secs(15), async {
            loop {
                if let Some(lease) = Lease::read(&key, self.choice.provider) {
                    break lease;
                }
                sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .map_err(|_| "The account is changing. Try again after sign-in or disconnect finishes.")?;
        if self.profile_key(&db.0.lock().unwrap())? != key {
            return Err(DENIED);
        }
        let profile = self.open(&key)?;
        if !Choice::valid_model(&self.choice.model) {
            return Err(UNAVAILABLE);
        }
        let check = || verify_admin(&db.0.lock().unwrap(), &self.device).map_err(|_| DENIED);
        let turn = profile.turn(&self.choice.identity, &self.choice.model, system, message);
        tokio::select! {
            result=timeout(Duration::from_secs(120),turn)=>{
                check()?;
                result.unwrap_or(Err("The selected program timed out. No other provider was used."))
            },
            _=async {while check().is_ok(){sleep(Duration::from_millis(150)).await}}=>Err(DENIED),
        }
    }
}
