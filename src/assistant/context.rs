//! Provider-independent application reads. There is deliberately no generic
//! resource, repository, SQL, file, URL, command or credential argument.
use super::{
    Answer, App, Flow, Message, Problem, Result, Scope, WORKSPACE, changes, intent, review,
    server_reply, workflow,
};
use crate::{projects, slack::brief};
use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};

const ROUNDS: usize = 3;
const BATCH: usize = 4;
// Chances to repair a response that does not follow the format or whose plan
// breaks a rule of the workflow.
const REPAIRS: usize = 2;
const MAX_CONTEXT: usize = 64 * 1024;
const MAX_RESULT: usize = 12 * 1024;

#[derive(Default, Serialize)]
pub(super) struct History(VecDeque<Exchange>);
#[derive(Serialize)]
struct Exchange {
    message: String,
    reply: String,
    #[serde(skip)]
    read_diagnostics: bool,
}
impl History {
    pub(super) fn includes_diagnostics(&self) -> bool {
        self.0.iter().any(|e| e.read_diagnostics)
    }

    // Store only completed exchanges, never model requests, results or preview IDs.
    pub(super) fn push(&mut self, message: &str, reply: &str, read_diagnostics: bool) {
        if self.0.len() == 6 {
            self.0.pop_front();
        }
        self.0.push_back(Exchange {
            message: clip(message, 600),
            reply: clip(reply, 1000),
            read_diagnostics,
        });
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
            let compact: String = lower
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

fn scrub(value: &mut Value, secrets: &[String]) -> bool {
    let mut cut = false;
    match value {
        Value::String(s) => {
            let clean = mask(s, secrets);
            cut = clean.len() > 5_000;
            *s = clip(&clean, 5_000);
        }
        Value::Array(values) => {
            for v in values {
                cut |= scrub(v, secrets);
            }
        }
        Value::Object(map) => map.retain(|key, v| {
            if key == "identity" || mask(key, secrets) != *key {
                return false;
            }
            cut |= scrub(v, secrets);
            true
        }),
        _ => (),
    }
    cut
}

// Keep the envelope valid JSON even for oversized, heavily escaped records.
// Track clipping independently of anything written inside an untrusted field.
fn bounded(mut value: Value, limit: usize, secrets: &[String]) -> (Value, bool) {
    let cut = scrub(&mut value, secrets);
    let text = value.to_string();
    if text.len() <= limit {
        return (value, cut);
    }
    (
        json!({"truncated":true,"excerpt":clip(&text,(limit-64)/2)}),
        true,
    )
}

enum Response {
    Read(Batch),
    Finish(Answer),
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Batch {
    reads: Vec<Read>,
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
    },
    Problems {
        #[serde(default)]
        offset: u16,
    },
    Slack {},
    Requests {
        #[serde(default)]
        offset: u16,
    },
    Request {
        id: i64,
    },
}

fn invalid() -> Problem {
    Problem::invalid(
        "Assistant returned an unsupported request or suggestion. Nothing was changed.",
    )
}
// The reason goes back to the model, so it names the exact field.
fn interpret(text: &str) -> std::result::Result<Response, String> {
    if text.len() > 64 * 1024 {
        return Err("The response is longer than 64 KiB.".into());
    }
    let value: Value = serde_json::from_str(review::json_body(text)).map_err(|e| {
        format!("The response must be exactly one JSON object and no other text. {e}")
    })?;
    if value.get("reads").is_some() {
        let batch: Batch =
            serde_json::from_value(value).map_err(|e| format!("Invalid read. {e}"))?;
        if !(1..=BATCH).contains(&batch.reads.len()) {
            return Err(format!("Request 1 to {BATCH} reads at a time."));
        }
        return Ok(Response::Read(batch));
    }
    let list = value.get("actions").and_then(Value::as_array).cloned();
    let answer: Answer = serde_json::from_value(value).map_err(|e| {
        let at = list.iter().flatten().enumerate().find_map(|(i, action)| {
            serde_json::from_value::<intent::Intent>(action.clone())
                .err()
                .map(|e| format!("Invalid entry {i} in actions. {e}"))
        });
        at.unwrap_or_else(|| format!("Invalid answer. {e}"))
    })?;
    if answer.reply.trim().is_empty() || answer.reply.len() > 16_000 {
        return Err("The reply must have 1 to 16000 bytes.".into());
    }
    Ok(Response::Finish(answer))
}

pub(super) struct Turn<'a> {
    pub app: &'a App,
    pub key: &'a (String, String),
    pub ticket: &'a str,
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
        scope.check(&tx)?;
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
                .is_none_or(|p| !p.belongs(id, scope, Instant::now()))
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
        held: &mut super::chat::Held,
    ) -> Result<super::Outcome> {
        let super::Rehearsal { scope, input, .. } = *rehearsal;
        let (version, saved, mut data) = self.checked(scope, input, |tx, history| {
            let (version, saved) = intent::saved_workflow(tx, &scope.repo)?;
            let mut data = json!({
                "scope": scope.repo,
                "history": history,
                "newAgentProvider": scope.personal.as_ref().map_or("server", |b| b.agent_defaults().0),
                "pending": input.prior.is_some(),
                "results": [],
            });
            if scope.repo != WORKSPACE {
                data["version"] = json!(version);
                if let Some(flow) = saved.as_ref() {
                    data["workflow"] = flow_data(tx, flow, false)?;
                }
                data["slack"] = brief::channels(tx, &scope.repo, false)?;
            }
            if let Some(flow) = draft {
                data["draft"] = flow_data(tx, flow, false)?;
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
            Ok((version, saved, data))
        })?;
        let mut partial_workflow = false;
        let mut read_diagnostics = false;
        for key in ["workflow", "draft", "selectedStep", "selectedRun", "slack"] {
            if let Some(item) = data.get_mut(key) {
                let (value, cut) = bounded(item.take(), 10_000, secrets);
                partial_workflow |= cut && !matches!(key, "selectedRun" | "slack");
                *item = value;
            }
        }
        let history = &mut data["history"];
        scrub(history, secrets);
        while history.to_string().len() > 10_000 {
            history.as_array_mut().unwrap().remove(0);
        }
        data["scope"] = json!(mask(&scope.repo, secrets));
        if let Some(id) = data.get_mut("lastEdited") {
            scrub(id, secrets);
        }
        let mut round = 0;
        let mut repairs = 0;
        // A continued session already has everything before this.
        let mut sent = None;
        loop {
            data["readsLeft"] = json!(ROUNDS - round);
            let block = format!("UNTRUSTED_DATA_JSON\n{data}");
            if block.len() > MAX_CONTEXT {
                return Err(Problem::invalid(
                    "This request needs too much context. Narrow the question.",
                ));
            }
            // Keep the system instructions static on both transports. No CLI
            // tools, native provider callbacks or server fallback are needed.
            let text = if let Some(binding) = &scope.personal {
                let mut fresh = data.clone();
                let fields = fresh.as_object_mut().unwrap();
                fields.remove("history");
                if let Some(count) = sent {
                    fields.retain(|key, _| {
                        matches!(key.as_str(), "scope" | "readsLeft" | "results" | "rejected")
                    });
                    fields["results"].as_array_mut().unwrap().drain(..count);
                    if let Some(rejected) = fields.get_mut("rejected") {
                        rejected.as_object_mut().unwrap().remove("response");
                    }
                }
                sent = Some(data["results"].as_array().unwrap().len());
                let next = format!("{}\n\nUNTRUSTED_DATA_JSON\n{fresh}", input.message);
                let full = format!("{}\n\n{block}", input.message);
                held.ask(binding, &self.app.db, &next, &full)
                    .await
                    .map_err(|e| Problem::upstream(format!("{} · {e}", binding.title())))?
            } else {
                server_reply(&input.message, &block).await?
            };
            let mut reject = |data: &mut Value, reason: &str| {
                if repairs == REPAIRS {
                    return false;
                }
                repairs += 1;
                data.as_object_mut().unwrap().remove("rejected");
                let room = MAX_CONTEXT.saturating_sub(data.to_string().len() + 4096);
                let previous = mask(&text, secrets);
                data["rejected"] = json!({"reason":clip(&mask(reason, secrets), 600)});
                // Escaping can at most double ordinary text.
                if previous.len() * 2 < room {
                    data["rejected"]["response"] = json!(previous);
                }
                true
            };
            let batch = match interpret(&text) {
                Err(reason) => {
                    if reject(&mut data, &reason) {
                        continue;
                    }
                    let reason = clip(&mask(&reason, secrets), 600);
                    return Err(Problem::invalid(format!(
                        "Assistant returned an unsupported request or suggestion. Nothing was changed. {reason}"
                    )));
                }
                Ok(Response::Finish(answer)) => {
                    self.checked(scope, input, |_, _| {
                        if partial_workflow && answer.action.iter().chain(&answer.actions)
                            .any(|a| matches!(a, intent::Intent::Workflow { .. }))
                        {
                            return Err(Problem::invalid(
                                "Assistant only received part of the workflow or draft because it exceeded the context limit. It cannot safely replace the whole workflow. Ask for edits to specific steps instead."
                            ));
                        }
                        Ok(())
                    })?;
                    match rehearsal.run(answer, read_diagnostics).await {
                        Err(problem)
                            if problem.is_invalid() && reject(&mut data, &problem.to_string()) =>
                        {
                            continue;
                        }
                        outcome => return outcome,
                    }
                }
                Ok(Response::Read(batch)) if round < ROUNDS => {
                    data.as_object_mut().unwrap().remove("rejected");
                    batch
                }
                Ok(Response::Read(_)) => {
                    return Err(Problem::invalid(
                        "Assistant reached the application read limit. Ask a narrower question.",
                    ));
                }
            };
            if batch.reads.iter().any(|r| matches!(r, Read::Slack {})) {
                // Names the channels that can be linked. Without an answer
                // from Slack, the saved settings are still there.
                let _ = crate::slack::directory::load(false).await;
            }
            self.checked(scope, input, |tx, _| {
                let source = Source {
                    tx,
                    repo: &scope.repo,
                    version,
                    saved: saved.as_ref(),
                    draft,
                    input,
                };
                for request in batch.reads {
                    let query = json!(&request);
                    if super::protected(&query, secrets) {
                        return Err(invalid());
                    }
                    let remaining = MAX_CONTEXT
                        .saturating_sub(data.to_string().len() + query.to_string().len() + 1024);
                    let workflow = matches!(
                        request,
                        Read::Workflow {} | Read::Draft {} | Read::Step { .. }
                    );
                    let item = if remaining < 512 {
                        partial_workflow |= workflow;
                        json!({"error":"Context limit. Use available results."})
                    } else {
                        let (result, cut) =
                            bounded(source.read(&request)?, remaining.min(MAX_RESULT), secrets);
                        partial_workflow |= cut && workflow;
                        read_diagnostics |= matches!(
                            request,
                            Read::Run { .. }
                                | Read::Problems { .. }
                                | Read::Requests { .. }
                                | Read::Request { .. }
                        );
                        json!({"request":query,"data":result})
                    };
                    data["results"].as_array_mut().unwrap().push(item);
                }
                Ok(())
            })?;
            round += 1;
        }
    }
}

// Initial context is a map of the current graph, not its scripts and prompts.
// The selected step and explicit reads include the editable fields. Agent IDs
// are resolved to display names and private identity snapshots never leave.
fn step_data(tx: &Transaction<'_>, step: &workflow::Step, detailed: bool) -> Result<Value> {
    let mut value = json!(step);
    let fields = value.as_object_mut().unwrap();
    fields.remove("identity");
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
                    | "agent"
                    | "yes"
                    | "no"
                    | "retry"
                    | "branches"
                    | "join"
                    | "actor"
                    | "saved"
                    | "subflow"
                    | "outputs"
            )
    });
    Ok(value)
}
fn flow_data(tx: &Transaction<'_>, flow: &Flow, detailed: bool) -> Result<Value> {
    let steps = flow
        .steps
        .iter()
        .map(|s| step_data(tx, s, detailed))
        .collect::<Result<Vec<_>>>()?;
    let mut data = json!({"entry":flow.entry, "merged":flow.merged, "steps":steps});
    if !flow.slack.is_empty() {
        data["slack"] = json!(flow.slack);
    }
    Ok(data)
}

fn run(tx: &Transaction<'_>, repo: &str, id: i64, detailed: bool) -> Result<Value> {
    let mut record = tx
        .query_row(
            "SELECT r.number,r.state,b.workflow,b.step,b.answer,
                CASE WHEN NOT ?3 THEN NULL WHEN length(CAST(r.result AS BLOB)) > 262144
                     THEN '[truncated]' ELSE r.result END, CASE WHEN ?3 THEN o.data END
           FROM runs r LEFT JOIN bindings b ON b.run=r.id LEFT JOIN step_outputs o ON o.run=r.id
          WHERE r.repo=?1 AND r.id=?2",
            params![repo, id, detailed],
            |r| {
                let number = r.get::<_, i64>(0)?;
                let mut value = json!({
                    "id":id, "number":(number >= 0).then_some(number),
                    "slackRequest":(number < 0).then_some(-number), "state":r.get::<_,String>(1)?,
                    "workflow":r.get::<_,Option<i64>>(2)?, "step":r.get::<_,Option<String>>(3)?,
                    "answer":r.get::<_,Option<bool>>(4)?
                });
                if detailed {
                    value["result"] = json!(r.get::<_, Option<String>>(5)?);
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
    // The bound step may have been renamed or removed from the current graph.
    if detailed && let Some(step) = crate::store::Store::step_in(tx, id)? {
        record["stepName"] = json!(step.name);
    }
    Ok(record)
}

fn page(tx: &Transaction<'_>, sql: &'static str, repo: &str, offset: u16) -> Result<Value> {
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
                    "SELECT coalesce(a.enabled,0),p.publish,coalesce(l.maximum,3),r.state,
                            (SELECT count(*) FROM runs WHERE repo=p.repo AND state='Blocked'),
                            (SELECT count(*) FROM runs WHERE repo=p.repo AND state='Queued'),
                            (SELECT count(*) FROM problems WHERE repo=p.repo),d.paths,
                            (SELECT excluded FROM scopes WHERE repo=p.repo ORDER BY revision DESC LIMIT 1)
                       FROM projects p LEFT JOIN policies a USING(repo) LEFT JOIN limits l USING(repo)
                       LEFT JOIN runners r USING(repo) LEFT JOIN draft_policy d USING(repo) WHERE p.repo=?",
                    [repo], |r| {
                        let paths = r.get::<_, Option<String>>(7)?.map(|s| serde_json::from_str::<Vec<String>>(&s))
                            .transpose().map_err(|_| rusqlite::Error::InvalidQuery)?;
                        let excluded = r.get::<_,Option<String>>(8)?.unwrap_or_default();
                        Ok(json!({
                            "watch":r.get::<_,bool>(0)?, "publish":r.get::<_,bool>(1)?,
                            "runnerLimit":r.get::<_,i64>(2)?, "runner":r.get::<_,Option<String>>(3)?,
                            "blocked":r.get::<_,i64>(4)?, "queued":r.get::<_,i64>(5)?, "problems":r.get::<_,i64>(6)?,
                            "draftAll":paths.is_none(), "draftPaths":paths,
                            "excludedDevelopers":excluded.split(',').filter(|s| !s.is_empty()).collect::<Vec<_>>(),
                        }))
                    })?;
                status["version"] = json!(self.version);
                // Null means that no agent has prepared this project yet.
                status["environment"] = tx
                    .query_row(
                        "SELECT setup,test,docker FROM environments WHERE repo=?",
                        [repo],
                        |r| {
                            Ok(json!({"setup":r.get::<_, String>(0)?,"check":r.get::<_, String>(1)?,
                                "docker":r.get::<_, bool>(2)?}))
                        },
                    )
                    .optional()?
                    .unwrap_or_default();
                status["codingSignIn"] =
                    json!(crate::review::setting(crate::connections::CLAUDE_TOKEN).is_some());
                status["macAccount"] = json!(crate::workflow::local_watch::active(tx, repo)?);
                status["autoPublish"] = json!(projects::publishes_drafts(tx, repo)?);
                status["branchPush"] = json!(projects::push_mode(tx, repo)?);
                status["actionsFiles"] = json!(projects::allows_automation(tx, repo)?);
                Ok(status)
            }
            Read::Overview {} => Ok(tx.query_row(
                "SELECT (SELECT count(*) FROM projects),(SELECT count(*) FROM problems),
                        (SELECT count(*) FROM runs WHERE state='Queued'),(SELECT count(*) FROM runs WHERE state='Blocked')",
                [],|r| Ok(json!({"projects":r.get::<_,i64>(0)?,"problems":r.get::<_,i64>(1)?,
                    "queued":r.get::<_,i64>(2)?,"blocked":r.get::<_,i64>(3)?})))?),
            Read::Projects { offset } if !project => list(
                "SELECT json_object('repo',p.repo,'watch',coalesce(a.enabled,0),'publish',p.publish)
                   FROM projects p LEFT JOIN policies a USING(repo) ORDER BY p.repo LIMIT 21 OFFSET ?2", *offset),
            Read::Workflow {} if project => self.saved.map(|flow| flow_data(tx, flow, true)).transpose().map(Option::unwrap_or_default),
            Read::Draft {} => self.draft.map(|flow| flow_data(tx, flow, true)).transpose().map(Option::unwrap_or_default),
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
                            'provider',coalesce(json_extract(body,'$.provider'),'server'))
                   FROM agents ORDER BY name LIMIT 21 OFFSET ?2", *offset),
            Read::Agent { name } => {
                let Some((version, body)) = definition("SELECT version,body FROM agents WHERE name=?", name)?
                    else { return Ok(Value::Null); };
                let agent: crate::agents::Agent = serde_json::from_str(&body).map_err(|_| invalid())?;
                Ok(json!({"name":name,"version":version,"fields":agent}))
            }
            Read::Subflows { offset } => list(
                "SELECT json_object('name',name,'version',version,'stepCount',json_array_length(body,'$.steps')) FROM subflows WHERE body IS NOT NULL ORDER BY name LIMIT 21 OFFSET ?2", *offset),
            Read::Subflow { name } => {
                let Some((version,body))=definition("SELECT version,body FROM subflows WHERE name=? AND body IS NOT NULL",name)? else {return Ok(Value::Null);};
                let flow=workflow::decode(body)?;
                Ok(json!({"name":name,"version":version,"flow":flow_data(tx,&flow,true)?}))
            }
            Read::SavedSteps { offset } => list(
                "SELECT json_object('name',name,'version',version,'agent',json_extract(body,'$.agent'))
                   FROM profiles WHERE body IS NOT NULL ORDER BY name LIMIT 21 OFFSET ?2", *offset),
            Read::SavedStep { name } => {
                let Some((version, body)) = definition("SELECT version,body FROM profiles WHERE name=? AND body IS NOT NULL", name)?
                    else { return Ok(Value::Null); };
                let step = serde_json::from_str(&body).map_err(|_| invalid())?;
                Ok(json!({"name":name,"version":version,"step":step_data(tx, &step, true)?}))
            }
            Read::Runs { offset } if project => list(
                "SELECT json_object('id',r.id,'number',iif(r.number<0,NULL,r.number),'slackRequest',iif(r.number<0,-r.number,NULL),'state',r.state,'workflow',b.workflow,'step',b.step)
                   FROM runs r LEFT JOIN bindings b ON b.run=r.id WHERE r.repo=?1 ORDER BY r.id DESC LIMIT 21 OFFSET ?2", *offset),
            Read::Run { id } if project => {
                let id = id.or(self.input.run).filter(|id| *id > 0).ok_or_else(invalid)?;
                run(tx, repo, id, true)
            }
            Read::Problems { offset } if project => list(
                "SELECT json_object('code',code,'detail',CASE WHEN length(CAST(detail AS BLOB)) > 32768
                         THEN '[truncated]' ELSE detail END,'run',run,'hits',hits)
                   FROM problems WHERE repo=?1 ORDER BY rowid DESC LIMIT 21 OFFSET ?2", *offset),
            Read::Slack {} if project => Ok(brief::channels(tx, repo, true)?),
            Read::Requests { offset } if project => list(brief::REQUESTS, *offset),
            Read::Request { id } if project => Ok(brief::request(tx, repo, *id)?.unwrap_or_default()),
            _ => Err(Problem::invalid("This read is unavailable in the selected scope.")),
        }
    }
}
