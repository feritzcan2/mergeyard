//! Provider-independent application reads. There is deliberately no generic
//! resource, repository, SQL, file, URL, command or credential argument.
use super::{
    Answer, App, Flow, INSTRUCTIONS, INTRODUCTION, Message, Problem, Result, Scope, WORKSPACE,
    changes, intent, workflow,
};
use crate::{
    computers::{
        Tools,
        images::{self, Image},
        ways,
    },
    integrations::{self, Integration},
    runner::{Record, desk::Question},
    slack::brief,
    store::Store,
    workflow::inputs::without_placeholders,
};
use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};

const MAX_CONTEXT: usize = 64 * 1024;
const MAX_RESULT: usize = 12 * 1024;
/// A longer text of a run, a problem or a message is clipped in the middle.
const TEXT: usize = 5_000;
/// A long result of a run can be read in parts of this size.
const PART: usize = 20_000;
/// The entries of an agent's work that one answer lists, and how much each shows.
const ENTRIES: u16 = 40;
const LINE: usize = 200;
/// One step with the longest texts it can have, each character up to four
/// bytes. An edit writes a whole field back, so a step is read whole.
const STEP: usize = 4 * (workflow::INSTRUCTIONS + workflow::CRITERIA) + 16 * 1024;

#[derive(Default, Serialize)]
pub(super) struct History(VecDeque<Exchange>);
#[derive(Serialize)]
struct Exchange {
    message: String,
    reply: String,
    #[serde(skip)]
    read_diagnostics: bool,
    #[serde(skip)]
    images: Vec<Image>,
}
impl History {
    pub(super) fn includes_diagnostics(&self) -> bool {
        self.0.iter().any(|e| e.read_diagnostics)
    }

    // Store only completed exchanges, never model requests, results or preview IDs.
    pub(super) fn push(
        &mut self,
        message: &str,
        reply: &str,
        read_diagnostics: bool,
        images: &[Image],
    ) {
        if self.0.len() == 6 {
            self.0.pop_front();
        }
        self.0.push_back(Exchange {
            message: clip(message, 600),
            reply: clip(reply, 1000),
            read_diagnostics,
            images: images.to_vec(),
        });
    }

    /// Keep image bytes out of the text context and its redaction/clipping.
    /// Current images come first; recent history fills the remaining room.
    fn with_images(&self, current: &[Image]) -> (Value, Vec<Image>) {
        let mut history = json!(self);
        let mut attached = current.to_vec();
        let mut size: usize = attached.iter().map(|image| image.data.len()).sum();
        for (index, exchange) in self.0.iter().enumerate().rev() {
            if exchange.images.is_empty() {
                continue;
            }
            let bytes: usize = exchange.images.iter().map(|image| image.data.len()).sum();
            if attached.len() + exchange.images.len() > images::COUNT
                || size + bytes > images::ENCODED_TOTAL
            {
                history[index]["omittedImages"] = json!(exchange.images.len());
                continue;
            }
            let start = attached.len() + 1;
            attached.extend(exchange.images.iter().cloned());
            size += bytes;
            history[index]["images"] = json!((start..=attached.len()).collect::<Vec<_>>());
        }
        (history, attached)
    }
}

// A question may mention a header by name. A supplied value or auth scheme
// is sensitive even if the credential itself has no recognizable prefix.
fn authorization_value(line: &str) -> bool {
    line.match_indices("authorization").any(|(index, field)| {
        let rest = line[index + field.len()..].trim_start_matches(['"', '\'', ' ', '\t']);
        let Some(value) = rest.strip_prefix(':') else {
            return false;
        };
        if value.trim_start().starts_with(['"', '\'']) {
            return true;
        }
        let mut words = value.split_whitespace();
        let Some(first) = words.next() else {
            return false;
        };
        matches!(
            first,
            "basic" | "bearer" | "digest" | "token" | "negotiate" | "apikey"
        ) || words.next().is_none()
            || first.len() >= 20
            || first
                .bytes()
                .any(|b| b.is_ascii_digit() || b"+/_=-".contains(&b))
    })
}

// A credential can be part of a field name such as prefix_AKIA… .
fn credential_token(token: &str) -> bool {
    let has = |prefix: &str, min| {
        token.match_indices(prefix).any(|(i, _)| {
            token.len() - i >= min && (i == 0 || !token.as_bytes()[i - 1].is_ascii_alphanumeric())
        })
    };
    has("sk-", 16) || has("akia", 8) || has("eyj", 6)
}

// Mask before any clipping, including names, output keys and prior replies.
// A multiline key must stay hidden even when only its tail fits the context.
pub(crate) fn mask(text: &str, secrets: &[String]) -> String {
    let mut private = false;
    let mut clean = text
        .split('\n')
        .map(|line| {
            let lower = line.to_ascii_lowercase();
            private |= lower.contains("-----begin") && lower.contains("private key");
            if private {
                private = !(lower.contains("-----end") && lower.contains("private key"));
                return "[redacted]".to_owned();
            }
            let compact: String = without_placeholders(&lower)
                .chars()
                .filter(|c| !c.is_whitespace() && !matches!(c, '"' | '\''))
                .collect();
            if [
                "password:",
                "password=",
                "pwd:",
                "pwd=",
                "secret:",
                "secret=",
                "token:",
                "token=",
                "apikey:",
                "apikey=",
                "api_key:",
                "api_key=",
                "api-key:",
                "api-key=",
                "accountkey=",
                "sharedaccesssignature",
                "github_pat_",
                "ghp_",
                "xoxb-",
                "xoxp-",
                "xoxa-",
                "xoxs-",
                "xapp-",
                "xoxc-",
                "gho_",
                "ghu_",
                "ghs_",
                "ghr_",
                "glpat-",
                "sk-ant-",
                "sk-proj-",
                "nrak-",
            ]
            .iter()
            .any(|key| compact.contains(key))
                || lower.contains("private key")
                || authorization_value(&lower)
                || lower.match_indices("bearer").any(|(index, word)| {
                    lower[index + word.len()..].starts_with(char::is_whitespace)
                })
                || lower
                    .split(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '-' | '_' | '.'))
                    .any(credential_token)
                || lower.split_whitespace().any(|word| {
                    word.split_once("://").is_some_and(|(_, url)| {
                        let authority = url.split('/').next().unwrap_or_default();
                        authority.contains('@') && authority.contains(':')
                    })
                })
            {
                return "[redacted]".to_owned();
            }
            line.chars()
                .map(|c| {
                    if (c.is_control() && !matches!(c, '\t' | '\r'))
                        || matches!(c,'\u{2028}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
                    {
                        ' '
                    } else {
                        c
                    }
                })
                .collect()
        })
        .collect::<Vec<_>>()
        .join("\n");
    for secret in secrets {
        clean = clean.replace(secret, "[redacted]");
    }
    clean
}

fn clip(text: &str, limit: usize) -> String {
    if text.len() <= limit {
        return text.into();
    }
    let marker = "\n[truncated]\n";
    let half = (limit - marker.len()) / 2;
    let mut head = half;
    let mut tail = text.len() - half;
    while !text.is_char_boundary(head) {
        head -= 1;
    }
    while !text.is_char_boundary(tail) {
        tail += 1;
    }
    format!("{}{marker}{}", &text[..head], &text[tail..])
}

fn scrub(value: &mut Value, text: usize, secrets: &[String]) -> bool {
    let mut cut = false;
    match value {
        Value::String(s) => {
            let clean = mask(s, secrets);
            cut = clean.len() > text;
            *s = clip(&clean, text);
        }
        Value::Array(values) => {
            for v in values {
                cut |= scrub(v, text, secrets);
            }
        }
        Value::Object(map) => map.retain(|key, v| {
            if key == "identity" || mask(key, secrets) != *key {
                return false;
            }
            cut |= scrub(v, text, secrets);
            true
        }),
        _ => (),
    }
    cut
}

// Keep the envelope valid JSON even for oversized, heavily escaped records.
// Track clipping independently of anything written inside an untrusted field.
fn bounded(mut value: Value, limit: usize, text: usize, secrets: &[String]) -> (Value, bool) {
    let cut = scrub(&mut value, text, secrets);
    let text = value.to_string();
    if text.len() <= limit {
        return (value, cut);
    }
    (
        json!({"truncated":true,"excerpt":clip(&text,(limit-64)/2)}),
        true,
    )
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "view", rename_all = "camelCase", deny_unknown_fields)]
enum Read {
    Overview {},
    Workflow {},
    Draft {},
    Step {
        name: String,
        #[serde(default)]
        saved: bool,
    },
    Agents {
        #[serde(default)]
        offset: u16,
    },
    Agent {
        name: String,
    },
    Subflows {
        #[serde(default)]
        offset: u16,
    },
    Subflow {
        name: String,
    },
    SavedSteps {
        #[serde(default)]
        offset: u16,
    },
    SavedStep {
        name: String,
    },
    Templates {},
    Template {
        name: String,
    },
    Projects {
        #[serde(default)]
        offset: u16,
    },
    Runs {
        #[serde(default)]
        offset: u16,
    },
    Run {
        id: Option<i64>,
        /// Read a part of the result from here, not its start and end.
        offset: Option<u32>,
    },
    /// What the agent of a run did.
    Activity {
        id: Option<i64>,
        #[serde(default)]
        offset: u16,
    },
    ActivityEntry {
        id: i64,
    },
    Problems {
        #[serde(default)]
        offset: u16,
    },
    /// How the jobs of the project run, and what their last test did.
    RunsIn {},
    Slack {},
    /// The projects of Jira, or the components of the named one.
    Jira {
        name: Option<String>,
    },
    Requests {
        #[serde(default)]
        offset: u16,
    },
    Request {
        id: i64,
    },
}

impl Read {
    /// How long an answer and each text in it may be.
    fn room(&self) -> (usize, usize) {
        match self {
            // A step's texts arrive whole or not at all.
            Read::Step { .. } | Read::SavedStep { .. } => (STEP, STEP),
            Read::Workflow {} | Read::Draft {} | Read::Subflow { .. } => (MAX_RESULT, MAX_RESULT),
            Read::Run {
                offset: Some(_), ..
            } => (3 * PART, PART),
            // The list cuts each entry itself. One entry is whole, as far as it
            // was kept.
            Read::Activity { .. } | Read::ActivityEntry { .. } | Read::RunsIn {} => {
                (5 * PART, PART)
            }
            _ => (MAX_RESULT, TEXT),
        }
    }
}

fn invalid() -> Problem {
    Problem::invalid(
        "Assistant returned an unsupported request or suggestion. Nothing was changed.",
    )
}
pub(super) struct Turn<'a> {
    pub app: &'a App,
    pub key: &'a (String, String),
    pub ticket: &'a str,
}
/// Removes the steps of a turn, also when it is stopped.
pub(super) struct Steps<'a>(pub(super) &'a Store, pub(super) &'a str);
impl Drop for Steps<'_> {
    fn drop(&mut self) {
        let _ = self.0.clear_activity(Record::Chat(self.1));
    }
}
impl Turn<'_> {
    // Dropping either provider's request also stops an in-flight CLI turn.
    pub(super) async fn stopped(&self) -> Problem {
        loop {
            if self
                .app
                .conversations
                .lock()
                .unwrap()
                .get(self.key)
                .is_none_or(|t| t.latest != self.ticket || t.expires <= Instant::now())
            {
                return Problem::conflict("Request stopped.");
            }
            if let Err(problem) = changes::verify_admin(&self.app.db.0.lock().unwrap(), &self.key.0)
            {
                return problem;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    // Recheck authority before every read batch and on the final answer. Never
    // hold a database, preview or conversation lock across a provider call.
    fn checked<T>(
        &self,
        scope: &Scope,
        input: &Message,
        read: impl FnOnce(&Transaction<'_>, &History) -> Result<T>,
    ) -> Result<T> {
        let threads = self.app.conversations.lock().unwrap();
        let thread = threads
            .get(self.key)
            .filter(|t| {
                t.latest == self.ticket && t.thread == scope.thread && t.expires > Instant::now()
            })
            .ok_or_else(|| Problem::conflict("Request stopped."))?;
        let mut db = self.app.db.0.lock().unwrap();
        let tx = db.transaction()?;
        changes::verify_admin(&tx, &self.key.0)?;
        self.check_prior(scope, input.prior.as_deref())?;
        read(&tx, &thread.history)
    }

    pub(super) fn check_prior(&self, scope: &Scope, prior: Option<&str>) -> Result<()> {
        if let Some(id) = prior
            && self
                .app
                .previews
                .lock()
                .unwrap()
                .get(&(self.key.0.clone(), Some(scope.repo.clone())))
                .is_none_or(|p| !p.pending(id, scope, Instant::now()))
        {
            return Err(Problem::conflict(
                "The pending suggestion was replaced or discarded.",
            ));
        }
        Ok(())
    }

    /// Returns the first answer whose plan passes. A plan that breaks a rule
    /// goes back to the model with the reason.
    pub(super) async fn ask(
        &self,
        rehearsal: &super::Rehearsal<'_>,
        draft: Option<&Flow>,
        secrets: &[String],
    ) -> Result<super::Outcome> {
        let super::Rehearsal { scope, input, .. } = *rehearsal;
        let on = Integration::connected();
        let (mut version, saved, mut data, images) = self.checked(scope, input, |tx, history| {
            let (version, saved) = intent::saved_workflow(tx, &scope.repo)?;
            let (history, images) = history.with_images(&input.images);
            let mut data = json!({
                "scope": scope.repo,
                "history": history,
                "pending": input.prior.is_some(),
            });
            if !images.is_empty() {
                data["images"] = json!({
                    "current":(1..=input.images.len()).collect::<Vec<_>>(),
                    "note":"Image numbers are one-based attachment positions. History entries identify earlier images; omittedImages counts images no longer attached.",
                });
            }
            if let Some(zone) = input
                .zone
                .as_deref()
                .filter(|z| z.len() <= 100)
                .and_then(|z| jiff::tz::TimeZone::get(z).ok())
            {
                data["browserZone"] = json!(zone.iana_name());
            }
            if scope.repo != WORKSPACE {
                data["version"] = json!(version);
                data["runsIn"] = ways::describe(tx, &scope.repo, false)?;
                let asked = questions(tx, &scope.repo)?;
                if !asked.is_empty() {
                    data["openQuestions"] = json!(asked);
                }
                if let Some(flow) = saved.as_ref() {
                    data["workflow"] = flow_data(tx, &scope.repo, flow, false)?;
                }
                for i in &on {
                    data[i.id()] = i.data(tx, &scope.repo)?;
                }
            }
            if let Some(flow) = draft {
                data["draft"] = flow_data(tx, &scope.repo, flow, false)?;
                data["lastEdited"] = json!(scope.edited);
            }
            if let Some(selected) = &input.focus {
                let step = draft
                    .or(saved.as_ref())
                    .and_then(|f| f.steps.iter().find(|s| s.id == selected.step))
                    .ok_or_else(|| Problem::conflict("The selected step no longer exists."))?;
                data["selectedStep"] = step_data(tx, step, true)?;
            }
            if let Some(id) = input.run {
                data["selectedRun"] = run(tx, &scope.repo, id, false)?;
            }
            if let Some(code) = &input.problem {
                data["selectedProblem"] = problem(tx, &scope.repo, code)?;
            }
            if let Some(name) = &input.agent {
                data["selectedAgent"] = tx
                    .query_row(
                        "SELECT version,body FROM agents WHERE name=?",
                        [name],
                        |r| Ok((r.get(0)?, r.get::<_, String>(1)?)),
                    )
                    .optional()?
                    .map(|(version, body)| agent_data(name, version, &body))
                    .transpose()?
                    .ok_or_else(|| Problem::conflict("The selected agent no longer exists."))?;
            }
            Ok((version, saved, data, images))
        })?;
        let mut partial_workflow = false;
        let mut read_diagnostics = input.problem.is_some();
        let mut bound = |key, limit, text| {
            let Some(item) = data.get_mut(key) else {
                return false;
            };
            let (value, cut) = bounded(item.take(), limit, text, secrets);
            *item = value;
            cut
        };
        for key in ["workflow", "draft"] {
            partial_workflow |= bound(key, 10_000, TEXT);
        }
        partial_workflow |= bound("selectedStep", STEP, STEP);
        bound("runsIn", 4_000, TEXT);
        bound("openQuestions", 6_000, TEXT);
        bound("selectedRun", 10_000, TEXT);
        bound("selectedProblem", 10_000, TEXT);
        bound("selectedAgent", STEP, STEP);
        // Together they get the room of one record.
        for i in &on {
            bound(i.id(), 10_000 / on.len(), TEXT);
        }
        let history = &mut data["history"];
        scrub(history, TEXT, secrets);
        while history.to_string().len() > 10_000 {
            history.as_array_mut().unwrap().remove(0);
        }
        data["scope"] = json!(mask(&scope.repo, secrets));
        if let Some(id) = data.get_mut("lastEdited") {
            scrub(id, TEXT, secrets);
        }
        // A workflow is there as the draft. Of anything else, the agent sees what
        // the operator sees, so that it can propose it again with a change.
        if input.prior.is_some() && draft.is_none() {
            let key = (self.key.0.clone(), Some(scope.repo.clone()));
            let shown = self
                .app
                .previews
                .lock()
                .unwrap()
                .get(&key)
                .map(|p| p.shown());
            if let Some((shown, diagnostics)) = shown {
                // What came from diagnostics still does in the new plan.
                read_diagnostics |= diagnostics;
                data["pendingPlan"] = bounded(shown, 32_000, 8_000, secrets).0;
            }
        }
        let block = format!("UNTRUSTED_DATA_JSON\n{data}");
        // The selected step may bring its whole texts along.
        if block.len() > MAX_CONTEXT + STEP {
            return Err(Problem::invalid(
                "This request needs too much context. Narrow the question.",
            ));
        }
        let desk = self
            .app
            .db
            .conversation_desk(
                if scope.repo == WORKSPACE {
                    ""
                } else {
                    &scope.repo
                },
                &scope.thread,
            )
            .map_err(Problem::conflict)?;
        let (schema, views) = tools(&on, scope.repo != WORKSPACE);
        let mut tools = Tools::open(schema);
        let mut system = INSTRUCTIONS.trim_end().to_owned()
            + &integrations::instructions(&on, draft.or(saved.as_ref()));
        if scope.repo != WORKSPACE
            && crate::projects::source::known(&self.app.db.0.lock().unwrap(), &scope.repo)?
        {
            system.push_str("\n\n");
            system.push_str(crate::projects::source::GUIDE.trim_end());
        }
        if rehearsal.introducing {
            system.push_str("\n\n");
            system.push_str(INTRODUCTION.trim_end());
        }
        let steps = Steps(&self.app.db, self.ticket);
        let work = desk.ask_with_images(
            Question {
                repo: &scope.repo,
                code: scope.repo != WORKSPACE,
                system: &system,
                prompt: format!("{}\n\n{block}", input.message),
                seconds: TIME,
                tools: tools.token(),
                record: (steps.0, Record::Chat(steps.1)),
            },
            images,
        );
        let mut work = std::pin::pin!(work);
        // The last plan that the agent proposed, and the last answers it offered.
        let mut proposed = json!([]);
        let mut offered = vec![];
        let answer = |reply: String, actions: &Value| -> std::result::Result<Answer, String> {
            let actions = actions.as_array().ok_or("actions must be a list.")?;
            let actions = actions
                .iter()
                .enumerate()
                .map(|(i, action)| {
                    serde_json::from_value::<intent::Intent>(action.clone())
                        .map_err(|e| format!("Invalid entry {i} in actions. {e}"))
                })
                .collect::<std::result::Result<Vec<_>, _>>()?;
            if actions.len() > 32 {
                return Err("Use at most 32 actions.".into());
            }
            Ok(Answer { reply, actions })
        };
        let mut known = secrets.to_vec();
        let text = loop {
            let call = tokio::select! {
                text = &mut work => break text.map_err(Problem::upstream)?,
                call = tools.next() => call,
            };
            // Nothing can come of a turn that was stopped. Changed settings do
            // not end it: it reads and proposes on the current ones.
            self.checked(scope, input, |_, _| Ok(()))?;
            // A connection may have been saved since the last call.
            known.extend(crate::connections::secrets());
            super::sort(&mut known);
            let secrets = &known[..];
            let result = match call.name.as_str() {
                "read" if !views.contains(&call.input["view"]) => {
                    Ok(Err(format!("There is no view {}.", call.input["view"])))
                }
                "read" => {
                    if call.input["view"] == "slack" {
                        // Names the channels that can be linked. Without an
                        // answer from Slack, the saved settings are still there.
                        let _ = crate::slack::directory::load(false).await;
                    }
                    if call.input["view"] == "jira" {
                        crate::jira::directory::load(call.input["name"].as_str()).await;
                    }
                    self.checked(scope, input, |tx, _| {
                        let request: Read = match serde_json::from_value(call.input.clone()) {
                            Ok(request) => request,
                            Err(e) => return Ok(Err(format!("Invalid read. {e}"))),
                        };
                        if super::protected(&call.input, secrets) {
                            return Err(invalid());
                        }
                        let (latest, saved) = intent::saved_workflow(tx, &scope.repo)?;
                        // A draft keeps the version that it was made from.
                        if draft.is_none() && matches!(request, Read::Workflow {}) {
                            version = latest;
                        }
                        let source = Source {
                            tx,
                            repo: &scope.repo,
                            version: latest,
                            saved: saved.as_ref(),
                            draft,
                            input,
                        };
                        let (room, text) = request.room();
                        let (result, cut) = bounded(source.read(&request)?, room, text, secrets);
                        partial_workflow |= cut
                            && matches!(
                                request,
                                Read::Workflow {} | Read::Draft {} | Read::Step { .. }
                            );
                        read_diagnostics |= matches!(
                            request,
                            Read::Run { .. }
                                | Read::Activity { .. }
                                | Read::ActivityEntry { .. }
                                | Read::Problems { .. }
                                | Read::RunsIn {}
                                | Read::Requests { .. }
                                | Read::Request { .. }
                        );
                        Ok(Ok(result.to_string()))
                    })
                }
                "propose" => {
                    let actions = call.input["actions"].clone();
                    let wrong =
                        crate::workflow::requests::wrong_start(&self.app.db, &scope.repo, &actions)
                            .await;
                    match (answer(String::new(), &actions), wrong) {
                        (Err(reason), _) | (Ok(_), Some(reason)) => Ok(Err(reason)),
                        (Ok(_), _) if partial_workflow && replaces(&actions) => {
                            Ok(Err(PARTIAL.into()))
                        }
                        // The rehearsal leaves nothing behind.
                        (Ok(plan), _) => rehearsal.run(plan, read_diagnostics, version).await.map(|outcome| {
                            proposed = actions;
                            Ok(if outcome.plan.is_some() || outcome.local_display {
                                "Accepted. The operator sees this plan next to your last message and decides. Nothing is changed yet.".to_owned()
                            } else {
                                format!("Not ready. {}", outcome.reply.trim())
                            })
                        }),
                    }
                }
                "offer" => Ok(offers(&call.input).map(|answers| {
                    offered = answers;
                    "The operator sees these answers below your last message.".to_owned()
                })),
                other => Ok(Err(format!("There is no tool {other}."))),
            };
            // The agent can correct a refused call.
            let result = result.unwrap_or_else(|problem| Err(problem.to_string()));
            call.answer(result.map_err(|reason| clip(&mask(&reason, secrets), 2000)));
        };
        self.checked(scope, input, |_, _| Ok(()))?;
        let mut reply = clip(text.trim(), 16_000);
        if reply.is_empty() {
            reply = super::UNSAID.into();
        }
        let plan = answer(reply.clone(), &proposed).map_err(Problem::invalid)?;
        let mut outcome = match rehearsal.run(plan, read_diagnostics, version).await {
            Ok(outcome) => outcome,
            // The plan passed before. The answer stays, also when it no longer does.
            Err(problem) => super::Outcome {
                scope: scope.clone(),
                reply: format!("{reply}\n\n{problem}\n\nNo changes were made."),
                plan: None,
                local_display: false,
                read_diagnostics,
                offers: vec![],
            },
        };
        outcome.offers = offered;
        Ok(outcome)
    }
}
/// Each answer becomes a button, and the message of whoever presses it.
fn offers(input: &Value) -> std::result::Result<Vec<String>, String> {
    let answers = input["answers"]
        .as_array()
        .filter(|list| list.len() <= 4)
        .ok_or("answers must be a list of up to 4 texts.")?;
    answers
        .iter()
        .map(|text| {
            text.as_str()
                .map(str::trim)
                .filter(|s| {
                    !s.is_empty() && s.chars().count() <= 80 && !s.chars().any(char::is_control)
                })
                .map(str::to_owned)
                .ok_or_else(|| "Each answer is one line of 1 to 80 characters.".to_owned())
        })
        .collect()
}

/// How long Assistant may work on one message.
const TIME: u64 = 3000;
const PARTIAL: &str = "You only received part of the workflow or draft because it is too long. Do not replace the whole workflow. Edit specific steps instead.";
/// The tools of a turn and the views that its tool read has.
fn tools(on: &[Integration], project: bool) -> (Value, Vec<Value>) {
    let mut tools: Value = serde_json::from_str(include_str!("tools.json")).expect("valid tools");
    let views = tools
        .pointer_mut("/0/inputSchema/properties/view/enum")
        .and_then(Value::as_array_mut)
        .expect("valid tools");
    if project {
        // Only the workspace lists the projects.
        views.retain(|v| v != "projects");
    } else {
        views.retain(|v| v != "runsIn");
    }
    for view in on.iter().flat_map(|i| i.views()) {
        // Several integrations can share one view, such as the requests.
        if !views.iter().any(|v| v == view) {
            views.push(json!(view));
        }
    }
    let views = views.clone();
    (tools, views)
}
/// The tool to read what belongs to a run of a project, and its views.
pub(super) fn reader() -> (Value, Vec<Value>) {
    const VIEWS: [&str; 7] = [
        "workflow",
        "step",
        "runs",
        "run",
        "activity",
        "activityEntry",
        "runsIn",
    ];
    let (mut tools, mut views) = tools(&[], true);
    views.retain(|v| VIEWS.iter().any(|view| v == view));
    tools[0]["inputSchema"]["properties"]["view"]["enum"] = json!(views);
    (tools[0].take(), views)
}
/// One read without a conversation. `input` says which run it is about.
pub(super) fn look(
    db: &Store,
    repo: &str,
    input: &Message,
    call: &Value,
    secrets: &[String],
) -> std::result::Result<String, String> {
    let request: Read =
        serde_json::from_value(call.clone()).map_err(|e| format!("Invalid read. {e}"))?;
    let read = || -> Result<Value> {
        let mut db = db.0.lock().unwrap();
        let tx = db.transaction()?;
        let (version, saved) = intent::saved_workflow(&tx, repo)?;
        let source = Source {
            tx: &tx,
            repo,
            version,
            saved: saved.as_ref(),
            draft: None,
            input,
        };
        source.read(&request)
    };
    let (room, text) = request.room();
    let value = read().map_err(|problem| clip(&mask(&problem.to_string(), secrets), 2000))?;
    Ok(bounded(value, room, text, secrets).0.to_string())
}
fn replaces(actions: &Value) -> bool {
    actions
        .as_array()
        .into_iter()
        .flatten()
        .any(|a| a["kind"] == "workflow")
}

// Initial context is a map of the current graph, not its scripts and prompts.
// The selected step and explicit reads include the editable fields. Agent IDs
// are resolved to display names and private identity snapshots never leave.
fn step_data(tx: &Transaction<'_>, step: &workflow::Step, detailed: bool) -> Result<Value> {
    let mut value = json!(step);
    let fields = value.as_object_mut().unwrap();
    fields.remove("identity");
    if let Some(recipient) = &step.recipient {
        fields.insert("recipient".into(), json!(recipient.name()));
    }
    if let Some(origin) = fields.remove("origin").filter(|o| o["linked"] == true) {
        fields.insert("saved".into(), origin["name"].clone());
    }
    if let Some(id) = &step.actor {
        let name = if let Some(identity) = &step.identity {
            Some(identity.name.clone())
        } else {
            tx.query_row("SELECT name FROM agents WHERE id=?", [id], |r| {
                r.get::<_, String>(0)
            })
            .optional()?
        };
        fields.insert("actor".into(), json!(name));
    }
    fields.retain(|key, v| {
        if v.is_null() || v == "" || v == false {
            return false;
        }
        detailed
            || matches!(
                key.as_str(),
                "id" | "name"
                    | "type"
                    | "yes"
                    | "no"
                    | "retry"
                    | "branches"
                    | "join"
                    | "actor"
                    | "recipient"
                    | "saved"
                    | "subflow"
                    | "outputs"
                    | "labels"
            )
    });
    Ok(value)
}
fn flow_data(tx: &Transaction<'_>, repo: &str, flow: &Flow, detailed: bool) -> Result<Value> {
    let steps = flow
        .steps
        .iter()
        .map(|s| step_data(tx, s, detailed))
        .collect::<Result<Vec<_>>>()?;
    let mut data = json!({"entry":flow.entry, "merged":flow.merged, "steps":steps});
    if !flow.triggers.is_empty() {
        data["triggers"] = json!(flow.triggers);
        data["triggerInfo"] = json!(workflow::triggers::info(tx, repo, &flow.triggers)?);
    }
    Ok(data)
}

/// The state in the words of the app. The stored name of a run that an agent
/// works on reads as if nothing had begun.
const STATE: &str = "CASE WHEN r.state IN ('Preparing','Reviewing','Sending') THEN 'Working'
    WHEN r.state='Trial ready' THEN 'Needs your review'
    WHEN r.state='Blocked' THEN 'Technical error' ELSE r.state END";

/// What the agent of a run did last, oldest first, and what it does now.
fn activity(tx: &Transaction<'_>, id: i64) -> Result<Value> {
    let secrets = crate::connections::secrets();
    let mut steps = tx
        .prepare(
            "SELECT kind,title,ok,finished IS NULL,unixepoch()-created,unixepoch()-finished
               FROM agent_activity WHERE run=? ORDER BY id DESC LIMIT 6",
        )?
        .query_map([id], |r| {
            // A cut must not leave a part of a secret that is no longer known.
            let title: String = mask(&r.get::<_, String>(1)?, &secrets)
                .chars()
                .take(300)
                .collect();
            let mut step = json!({"kind":r.get::<_,String>(0)?, "title":title});
            if r.get(3)? {
                step["runningForSeconds"] = json!(r.get::<_, i64>(4)?);
            } else {
                step["ok"] = json!(r.get::<_, Option<bool>>(2)?);
                step["endedSecondsAgo"] = json!(r.get::<_, i64>(5)?);
            }
            Ok(step)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    steps.reverse();
    Ok(json!(steps))
}

/// Everything the agent of a run did, oldest first. An entry shows how its
/// command begins and, when it failed, how the output ends.
fn entries(tx: &Transaction<'_>, repo: &str, id: i64, offset: u16) -> Result<Value> {
    let secrets = crate::connections::secrets();
    let (working, count) = tx
        .query_row(
            "SELECT r.state IN ('Preparing','Reviewing','Sending'),(SELECT count(*) FROM agent_activity WHERE run=r.id)
               FROM runs r WHERE r.repo=? AND r.id=?",
            params![repo, id],
            |r| Ok((r.get::<_, bool>(0)?, r.get::<_, i64>(1)?)),
        )
        .optional()?
        .ok_or_else(|| Problem::invalid("Choose a run from the selected project."))?;
    let items = tx
        .prepare(
            "SELECT id,kind,title,ok,coalesce(finished,unixepoch())-created,finished IS NULL,body
               FROM agent_activity WHERE run=? ORDER BY id LIMIT ? OFFSET ?",
        )?
        .query_map(params![id, ENTRIES, offset], |r| {
            // A cut must not leave a part of a secret that is no longer known.
            let title = mask(&r.get::<_, String>(2)?, &secrets);
            let mut entry = json!({
                "id":r.get::<_,i64>(0)?, "kind":r.get::<_,String>(1)?,
                "title":title.chars().take(LINE).collect::<String>(),
            });
            let (seconds, open) = (r.get::<_, i64>(4)?, r.get::<_, bool>(5)?);
            if open && working {
                entry["runningForSeconds"] = json!(seconds);
            } else if open {
                entry["stoppedWithTheRun"] = json!(true);
            } else {
                let ok = r.get::<_, Option<bool>>(3)?;
                entry["ok"] = json!(ok);
                entry["seconds"] = json!(seconds);
                if ok == Some(false) {
                    let output = mask(
                        &r.get::<_, Option<String>>(6)?.unwrap_or_default(),
                        &secrets,
                    );
                    let start = output
                        .char_indices()
                        .rev()
                        .nth(LINE - 1)
                        .map_or(0, |(at, _)| at);
                    entry["outputEnd"] = json!(output[start..]);
                }
            }
            Ok(entry)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let next = i64::from(offset) + i64::from(ENTRIES);
    Ok(json!({"run":id, "count":count, "items":items, "more":next < count}))
}
/// One entry with the whole command and its output.
fn entry(tx: &Transaction<'_>, repo: &str, id: i64) -> Result<Value> {
    tx.query_row(
        "SELECT a.run,a.kind,a.title,a.body,a.ok,a.finished-a.created
           FROM agent_activity a JOIN runs r ON r.id=a.run WHERE r.repo=? AND a.id=?",
        params![repo, id],
        |r| {
            Ok(json!({
                "id":id, "run":r.get::<_,i64>(0)?, "kind":r.get::<_,String>(1)?, "title":r.get::<_,String>(2)?,
                "output":r.get::<_,Option<String>>(3)?, "ok":r.get::<_,Option<bool>>(4)?,
                "seconds":r.get::<_,Option<i64>>(5)?,
            }))
        },
    )
    .optional()?
    .ok_or_else(|| Problem::invalid("There is no such entry in the selected project."))
}

fn run(tx: &Transaction<'_>, repo: &str, id: i64, detailed: bool) -> Result<Value> {
    let mut record = tx
        .query_row(
            &format!("SELECT r.number,{STATE},b.workflow,b.step,b.answer,
                CASE WHEN ?3 THEN coalesce(l.text,r.result) END, CASE WHEN ?3 THEN o.data END,
                datetime(r.created,'unixepoch'),w.worked+coalesce(unixepoch()-w.since,0),
                coalesce(p.sha,r.sha),p.branch,p.computer,
                (SELECT count(*) FROM agent_activity WHERE run=r.id),
                CASE WHEN ?3 THEN (SELECT report FROM repairs WHERE run=r.id AND solved) END
           FROM runs r LEFT JOIN run_places p ON p.run=r.id LEFT JOIN run_work w ON w.run=r.id LEFT JOIN bindings b ON b.run=r.id LEFT JOIN step_outputs o ON o.run=r.id
           LEFT JOIN long_outputs l ON l.run=r.id
          WHERE r.repo=?1 AND r.id=?2"),
            params![repo, id, detailed],
            |r| {
                let number = r.get::<_, i64>(0)?;
                let mut value = json!({
                    "id":id, "number":(number >= 0).then_some(number),
                    "request":(number < 0 && crate::workflow::triggers::conversation(tx,-number)?.is_some()).then_some(-number), "state":r.get::<_,String>(1)?,
                    "workflow":r.get::<_,Option<i64>>(2)?, "step":r.get::<_,Option<String>>(3)?,
                    "answer":r.get::<_,Option<bool>>(4)?,
                    "createdUtc":r.get::<_,String>(7)?, "workedSeconds":r.get::<_,Option<i64>>(8)?
                });
                if detailed {
                    value["commit"] = json!(r.get::<_, Option<String>>(9)?);
                    value["branch"] = json!(r.get::<_, Option<String>>(10)?);
                    value["computer"] = json!(r.get::<_, Option<String>>(11)?);
                    value["activityEntries"] = json!(r.get::<_, i64>(12)?);
                    value["result"] = json!(r.get::<_, Option<String>>(5)?);
                    if let Some(report) = r.get::<_, Option<String>>(13)? {
                        value["repair"] = json!(report);
                    }
                    if let Some(data) = r.get::<_, Option<String>>(6)? {
                        value["data"] = serde_json::from_str(&data)
                            .map_err(|_| rusqlite::Error::InvalidQuery)?;
                    }
                }
                Ok(value)
            },
        )
        .optional()?
        .ok_or_else(|| Problem::invalid("Choose a run from the selected project."))?;
    if detailed && record["state"] == "Working" {
        // It has no result yet, only a line about its progress.
        record["progress"] = record["result"].take();
        record["activity"] = activity(tx, id)?;
    }
    // What a look at this run suggested after it ended.
    let suggestion = "SELECT text FROM advice WHERE run=? AND text IS NOT NULL";
    if let Some(text) = tx
        .query_row(suggestion, [id], |r| r.get::<_, String>(0))
        .optional()?
    {
        record["suggestion"] = json!(text);
    }
    // The bound step may have been renamed or removed from the current graph.
    if detailed && let Some(step) = crate::store::Store::step_in(tx, id)? {
        record["stepName"] = json!(step.name);
    }
    Ok(record)
}

fn agent_data(name: &str, version: i64, body: &str) -> Result<Value> {
    let agent: crate::agents::Agent = serde_json::from_str(body).map_err(|_| invalid())?;
    Ok(json!({"name":name,"version":version,"fields":agent}))
}

/// One entry of the list of what needs a person. Those of the server belong to
/// no project.
/// What a repair needs from a person. The conversation shows it as well.
fn questions(tx: &Transaction<'_>, repo: &str) -> rusqlite::Result<Vec<Value>> {
    tx.prepare(
        "SELECT a.run,a.body,p.report FROM repair_asks a JOIN runs r ON r.id=a.run JOIN repairs p ON p.run=a.run
         WHERE r.repo=? AND (r.state='Blocked' OR p.solved) AND a.answer IS NULL ORDER BY a.id DESC LIMIT 3",
    )?
    .query_map([repo], |r| {
        let body: Value = serde_json::from_str(&r.get::<_, String>(1)?).unwrap_or_default();
        Ok(json!({"run":r.get::<_, i64>(0)?,"asked":body,"report":r.get::<_, String>(2)?}))
    })?
    .collect()
}

fn problem(tx: &Transaction<'_>, repo: &str, code: &str) -> Result<Value> {
    let owner = if repo == WORKSPACE { "MergeYard" } else { repo };
    tx.query_row(
        "SELECT detail,run,request,hits FROM open_problems WHERE repo=? AND code=? AND NOT dismissed",
        params![owner, code],
        |r| {
            Ok(json!({
                "code":code, "detail":r.get::<_,Option<String>>(0)?, "run":r.get::<_,Option<i64>>(1)?,
                "request":r.get::<_,Option<i64>>(2)?, "hits":r.get::<_,i64>(3)?,
            }))
        },
    )
    .optional()?
    .ok_or_else(|| Problem::conflict("The selected problem is no longer open."))
}

/// The part of a long result that starts at `offset`, and where the next one
/// starts. It is masked as a whole first, so a cut cannot reveal a credential.
fn part(record: &mut Value, offset: Option<u32>, secrets: &[String]) {
    let Some(text) = record["result"].as_str().filter(|t| t.len() > TEXT) else {
        return;
    };
    let text = mask(text, secrets);
    record["length"] = json!(text.len());
    let Some(offset) = offset else {
        record["result"] = json!(text);
        return;
    };
    let near = |at: usize| {
        let mut at = at.min(text.len());
        while !text.is_char_boundary(at) {
            at -= 1;
        }
        at
    };
    let start = near(offset as usize);
    let end = near(start + PART);
    record["next"] = json!((end < text.len()).then_some(end));
    record["result"] = json!(text[start..end]);
}

fn page(tx: &Transaction<'_>, sql: &str, repo: &str, offset: u16) -> Result<Value> {
    let mut rows = tx
        .prepare(sql)?
        .query_map(params![repo, offset], |r| {
            serde_json::from_str::<Value>(&r.get::<_, String>(0)?)
                .map_err(|_| rusqlite::Error::InvalidQuery)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let more = rows.len() > 20;
    rows.truncate(20);
    Ok(json!({"items":rows,"more":more}))
}

struct Source<'a, 'db> {
    tx: &'a Transaction<'db>,
    repo: &'a str,
    version: i64,
    saved: Option<&'a Flow>,
    draft: Option<&'a Flow>,
    input: &'a Message,
}
impl Source<'_, '_> {
    fn read(&self, request: &Read) -> Result<Value> {
        let tx = self.tx;
        let repo = self.repo;
        let project = repo != WORKSPACE;
        let list = |sql, offset| page(tx, sql, repo, offset);
        let definition = |sql: &'static str, name: &str| -> Result<Option<(i64, String)>> {
            if name.trim().is_empty() || name.len() > 100 {
                return Err(invalid());
            }
            Ok(tx
                .query_row(sql, [name], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()?)
        };
        match request {
            Read::Overview {} if project => {
                let mut status = tx.query_row(
                    "SELECT coalesce(a.enabled,0),(SELECT computer FROM project_computers WHERE repo=p.repo),
                            (SELECT count(*) FROM runs WHERE repo=p.repo AND state='Blocked'),
                            (SELECT count(*) FROM runs WHERE repo=p.repo AND state='Queued'),
                            (SELECT count(*) FROM open_problems WHERE repo=p.repo AND NOT dismissed),
                            (SELECT excluded FROM scopes WHERE repo=p.repo ORDER BY revision DESC LIMIT 1),
                            a.enabled,EXISTS(SELECT 1 FROM workflows WHERE repo=p.repo)
                       FROM projects p LEFT JOIN policies a USING(repo) WHERE p.repo=?",
                    [repo], |r| {
                        let excluded = r.get::<_,Option<String>>(5)?.unwrap_or_default();
                        Ok(json!({
                            "watch":r.get::<_,bool>(0)?,
                            "automation":super::project::automation(r.get(6)?, r.get(7)?),
                            "computerChosen":r.get::<_,Option<String>>(1)?.is_some(),
                            "blocked":r.get::<_,i64>(2)?, "queued":r.get::<_,i64>(3)?, "problems":r.get::<_,i64>(4)?,
                            "excludedDevelopers":excluded.split(',').filter(|s| !s.is_empty()).collect::<Vec<_>>(),
                        }))
                    })?;
                if crate::developers::chosen_only(tx)? {
                    status["worksOnlyForDevelopers"] = json!(crate::developers::chosen(tx)?);
                }
                status["version"] = json!(self.version);
                status["computers"] = json!(crate::computers::connected().len());
                Ok(status)
            }
            Read::Overview {} => Ok(tx.query_row(
                "SELECT (SELECT count(*) FROM projects),(SELECT count(*) FROM open_problems WHERE NOT dismissed),
                        (SELECT count(*) FROM runs WHERE state='Queued'),(SELECT count(*) FROM runs WHERE state='Blocked')",
                [],|r| Ok(json!({"projects":r.get::<_,i64>(0)?,"problems":r.get::<_,i64>(1)?,
                    "queued":r.get::<_,i64>(2)?,"blocked":r.get::<_,i64>(3)?})))?),
            Read::Projects { offset } if !project => list(
                "SELECT json_object('repo',p.repo,'watch',coalesce(a.enabled,0))
                   FROM projects p LEFT JOIN policies a USING(repo) ORDER BY p.repo LIMIT 21 OFFSET ?2", *offset),
            Read::Workflow {} if project => self.saved.map(|flow| flow_data(tx, repo, flow, true)).transpose().map(Option::unwrap_or_default),
            Read::Draft {} => self.draft.map(|flow| flow_data(tx, repo, flow, true)).transpose().map(Option::unwrap_or_default),
            Read::Step { name, saved } if project || self.draft.is_some() => {
                if name.trim().is_empty() || name.len() > 100 { return Err(invalid()); }
                let flow = if *saved { self.saved } else { self.draft.or(self.saved) };
                let Some(flow) = flow else { return Ok(Value::Null); };
                let step = if name == "@selected" {
                    self.input.focus.as_ref().and_then(|f| flow.steps.iter().find(|s| s.id == f.step))
                } else {
                    flow.steps.iter().find(|s| s.id == *name).or_else(|| {
                        let mut matches = flow.steps.iter().filter(|s| s.name == *name);
                        let first = matches.next();
                        if matches.next().is_none() { first } else { None }
                    })
                };
                step.map(|s| step_data(tx, s, true)).transpose().map(Option::unwrap_or_default)
            }
            Read::Agents { offset } => list(
                "SELECT json_object('name',name,'version',version,'model',json_extract(body,'$.model'),
                            'effort',json_extract(body,'$.effort'),
                            'provider',coalesce(json_extract(body,'$.provider'),'server'))
                   FROM agents ORDER BY name LIMIT 21 OFFSET ?2", *offset),
            Read::Agent { name } => {
                let Some((version, body)) = definition("SELECT version,body FROM agents WHERE name=?", name)?
                    else { return Ok(Value::Null); };
                agent_data(name, version, &body)
            }
            Read::Subflows { offset } => list(
                "SELECT json_object('name',name,'version',version,'stepCount',json_array_length(body,'$.steps')) FROM subflows WHERE body IS NOT NULL ORDER BY name LIMIT 21 OFFSET ?2", *offset),
            Read::Subflow { name } => {
                let Some((version,body))=definition("SELECT version,body FROM subflows WHERE name=? AND body IS NOT NULL",name)? else {return Ok(Value::Null);};
                let flow=workflow::decode(body)?;
                Ok(json!({"name":name,"version":version,"flow":flow_data(tx,repo,&flow,true)?}))
            }
            Read::SavedSteps { offset } => list(
                "SELECT json_object('name',name,'version',version,'type',json_extract(body,'$.type'))
                   FROM profiles WHERE body IS NOT NULL ORDER BY name LIMIT 21 OFFSET ?2", *offset),
            Read::SavedStep { name } => {
                let Some((version, body)) = definition("SELECT version,body FROM profiles WHERE name=? AND body IS NOT NULL", name)?
                    else { return Ok(Value::Null); };
                let step = serde_json::from_str(&body).map_err(|_| invalid())?;
                Ok(json!({"name":name,"version":version,"step":step_data(tx, &step, true)?}))
            }
            Read::Templates {} => Ok(crate::templates::names()),
            Read::Template { name } => Ok(crate::templates::show(name)),
            Read::Runs { offset } if project => list(
                &format!("SELECT json_object('id',r.id,'number',iif(r.number<0,NULL,r.number),'request',iif(r.number<0 AND -r.number IN (SELECT id FROM requests WHERE source='slack'),-r.number,NULL),'state',{STATE},'workflow',b.workflow,'step',b.step,
                         'createdUtc',datetime(r.created,'unixepoch'),'workedSeconds',w.worked+coalesce(unixepoch()-w.since,0))
                   FROM runs r LEFT JOIN run_work w ON w.run=r.id LEFT JOIN bindings b ON b.run=r.id WHERE r.repo=?1 ORDER BY r.id DESC LIMIT 21 OFFSET ?2"), *offset),
            Read::Run { id, offset } if project => {
                let id = id.or(self.input.run).filter(|id| *id > 0).ok_or_else(invalid)?;
                let mut record = run(tx, repo, id, true)?;
                part(&mut record, *offset, &crate::connections::secrets());
                Ok(record)
            }
            Read::Activity { id, offset } if project => {
                let id = id.or(self.input.run).filter(|id| *id > 0).ok_or_else(invalid)?;
                entries(tx, repo, id, *offset)
            }
            Read::ActivityEntry { id } if project => entry(tx, repo, *id),
            Read::Problems { offset } if project => list(
                "SELECT json_object('code',code,'detail',CASE WHEN length(CAST(detail AS BLOB)) > 32768
                         THEN '[truncated]' ELSE detail END,'run',run,'hits',hits)
                   FROM open_problems WHERE repo=?1 AND NOT dismissed ORDER BY standing DESC,since DESC,code LIMIT 21 OFFSET ?2", *offset),
            Read::RunsIn {} if project => Ok(ways::describe(tx, repo, true)?),
            Read::Jira { name } if project => Ok(crate::jira::directory::known(name.as_deref())),
            Read::Slack {} if project => Ok(brief::channels(tx, repo, true)?),
            Read::Requests { offset } if project => list(brief::REQUESTS, *offset),
            Read::Request { id } if project => Ok(brief::request(tx, repo, *id)?.unwrap_or_default()),
            _ => Err(Problem::invalid("This read is unavailable in the selected scope.")),
        }
    }
}
