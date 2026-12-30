//! Codex. Its app server speaks JSON-RPC over its input and output. A program
//! runs for one turn. The next turn goes on with the saved conversation.
use super::{Ask, Model, PATIENCE, Progress, Show, Watch, count};
use crate::computers::{Reply, Turn, access, local, place::Here};
use serde_json::{Value, json};
use std::{collections::BTreeMap, fs, path::Path, sync::Arc, time::Duration};
use tokio::process::Command;
use tokio::sync::{Notify, mpsc};

pub(super) const ID: &str = "codex";
pub(super) const PROGRAM: &str = "codex";
pub(super) const INSTALLER: super::Installer = super::Installer {
    site: "https://chatgpt.com",
    path: "/codex/install",
    shell: "sh",
};
pub(super) const SIGN_IN: &str = "Run codex login there.";

/// The conversations of a job with their tokens. The first is the agent's own,
/// the others belong to its subagents.
const THREADS: &str = "codex-threads.json";
type Threads = Vec<(String, u64)>;
const UNNAMED: &str = "It did not say which work its message belongs to.";
/// Carries the token of MergeYard's own tools, so that no argument shows it.
const TOOLS: &str = "MERGEYARD_TOOLS_TOKEN";
/// How long the program may take to end after its turn.
const END: Duration = Duration::from_secs(10);
/// Text arrives again as a whole.
const QUIET: [&str; 6] = [
    "item/agentMessage/delta",
    "item/commandExecution/outputDelta",
    "item/fileChange/outputDelta",
    "item/reasoning/summaryTextDelta",
    "item/reasoning/textDelta",
    "turn/diff/updated",
];

const START: u64 = 1;
const OPEN: u64 = 2;
const WORK: u64 = 3;
const ACCOUNT: u64 = 4;
const BORROW: u64 = 5;

fn hello() -> [Value; 2] {
    [
        json!({"id":START,"method":"initialize","params":{
            "clientInfo":{"name":"mergeyard","version":env!("CARGO_PKG_VERSION")},
            "capabilities":{"experimentalApi":false,"requestAttestation":false,"optOutNotificationMethods":QUIET}}}),
        json!({"method":"initialized"}),
    ]
}

/// One turn: what to answer to the program, and what its messages mean.
struct Talk {
    login: Option<Value>,
    /// Opens the conversation, once the program is ready.
    open: Value,
    /// Begins the turn, once the conversation is open.
    work: Value,
    thread: Option<String>,
    source: String,
    turn: Option<String>,
    /// What came for the conversation before its turn had a name.
    early: Vec<(String, Value)>,
    /// The next program does not repeat the tokens of a subagent.
    threads: Threads,
    text: String,
    done: bool,
}
/// What one message of the program leads to.
#[derive(Default)]
struct Step {
    send: Vec<Value>,
    events: Vec<Progress>,
    /// The conversations or their tokens changed.
    save: bool,
}
impl Talk {
    /// The tokens of a conversation, which becomes known with it.
    fn tokens(&mut self, thread: &str) -> &mut u64 {
        let known = self.threads.iter().position(|(id, _)| id == thread);
        let at = known.unwrap_or_else(|| {
            self.threads.push((thread.into(), 0));
            self.threads.len() - 1
        });
        &mut self.threads[at].1
    }
    fn message(&mut self, line: &str) -> Step {
        let mut step = Step::default();
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            // Without this message the other side could wait for ever.
            let started = self.thread.is_some() && !line.trim().is_empty();
            if (started || line.trim_start().starts_with('{')) && !self.done {
                self.finish(
                    false,
                    "It sent a message that nobody can read.",
                    false,
                    &mut step,
                );
            }
            return step;
        };
        if self.done {
            return step;
        }
        let params = &message["params"];
        match (message["method"].as_str(), message.get("id")) {
            // Nobody can answer here, and a request would wait for ever.
            (Some(_), Some(id)) => step.send.push(json!({"id":id,
                "error":{"code":-32601,"message":"Nobody can answer. Decide by yourself."}})),
            (Some(method), None) => self.notice(method, params, &mut step),
            (None, Some(id)) => {
                if let Some(error) = message.get("error") {
                    let text = error["message"].as_str().unwrap_or("It refused the work.");
                    self.finish(false, text, false, &mut step);
                } else if *id == START {
                    step.send
                        .push(self.login.take().unwrap_or_else(|| self.open.take()));
                } else if *id == BORROW {
                    step.send.push(self.open.take());
                } else if *id == OPEN {
                    let thread = message["result"]["thread"]["id"].as_str();
                    let Some(thread) = thread.map(str::to_owned) else {
                        self.finish(false, "It opened no conversation.", false, &mut step);
                        return step;
                    };
                    self.work["params"]["threadId"] = json!(thread);
                    step.send.push(self.work.take());
                    self.tokens(&thread);
                    step.save = true;
                    self.thread = Some(thread);
                } else if *id == WORK {
                    let turn = message["result"]["turn"]["id"].as_str();
                    if turn.is_none_or(str::is_empty) {
                        self.finish(false, "It began no work.", false, &mut step);
                        return step;
                    }
                    self.turn = turn.map(Into::into);
                    for (method, params) in std::mem::take(&mut self.early) {
                        if !self.done {
                            self.notice(&method, &params, &mut step);
                        }
                    }
                }
            }
            _ => {}
        }
        step
    }
    fn finish(&mut self, ok: bool, text: &str, signed_out: bool, step: &mut Step) {
        self.done = true;
        step.events.push(Progress::Finished {
            ok,
            text: text.trim().into(),
            signed_out,
        });
    }
    fn notice(&mut self, method: &str, params: &Value, step: &mut Step) {
        if method == "thread/started" {
            if let Some(thread) = params["thread"]["id"].as_str() {
                self.tokens(thread);
                step.save = true;
            }
            return;
        }
        let own = params["threadId"].as_str() == self.thread.as_deref();
        if own && self.turn.is_none() && matches!(method, "item/completed" | "turn/completed") {
            self.early.push((method.into(), params.clone()));
            return;
        }
        match method {
            "item/started" => step.events.extend(self.started(&params["item"])),
            "item/completed" => {
                let item = &params["item"];
                if item["type"] != "agentMessage" {
                    step.events.extend(ended(item));
                    return;
                }
                let text = item["text"].as_str().unwrap_or_default().trim();
                if !text.is_empty() {
                    step.events.push(Progress::Note { text: text.into() });
                }
                let turn = params["turnId"].as_str();
                if own && turn.is_none_or(str::is_empty) {
                    return self.finish(false, UNNAMED, false, step);
                }
                let own = own && turn == self.turn.as_deref();
                // Neither the answer of a subagent nor a remark on the way is
                // the one of the agent. Older models do not tell them apart.
                if own && !text.is_empty() && item["phase"] != "commentary" {
                    self.text = text.into();
                }
            }
            "thread/tokenUsage/updated" => {
                let total = &params["tokenUsage"]["total"];
                // The input includes what came from the cache.
                let tokens = count(total, "inputTokens")
                    .saturating_sub(count(total, "cachedInputTokens"))
                    + count(total, "outputTokens");
                let thread = params["threadId"].as_str().unwrap_or_default();
                let kept = self.tokens(thread);
                *kept = tokens.max(*kept);
                step.save = true;
                step.events.push(Progress::Total {
                    tokens: self.threads.iter().map(|(_, tokens)| tokens).sum(),
                });
            }
            "turn/completed" if own => {
                let turn = &params["turn"];
                let id = turn["id"].as_str();
                if id.is_none_or(str::is_empty) {
                    return self.finish(false, UNNAMED, false, step);
                }
                if id != self.turn.as_deref() {
                    return;
                }
                if turn["status"] == "completed" {
                    let text = std::mem::take(&mut self.text);
                    return self.finish(true, &text, false, step);
                }
                let error = &turn["error"];
                let text = error["message"].as_str().unwrap_or("It was interrupted.");
                self.finish(false, text, signed_out(error), step);
            }
            _ => {}
        }
    }
    fn started(&self, item: &Value) -> Option<Progress> {
        let word = |key: &str| item[key].as_str().unwrap_or_default();
        let (command, title) = match word("type") {
            "commandExecution" => (true, inner(word("command"))),
            "mcpToolCall" => {
                let detail = ["query", "path", "url", "view"]
                    .iter()
                    .find_map(|key| item["arguments"][*key].as_str())
                    .unwrap_or_default();
                (false, format!("{} {detail}", word("tool")))
            }
            "fileChange" => {
                let files = item["changes"].as_array().into_iter().flatten();
                let files = files
                    .filter_map(|change| change["path"].as_str())
                    .map(|path| {
                        path.strip_prefix(&self.source)
                            .and_then(|path| path.strip_prefix('/'))
                            .unwrap_or(path)
                    })
                    .collect::<Vec<_>>();
                (false, format!("Edit {}", files.join(", ")))
            }
            "webSearch" => (false, format!("Search {}", word("query"))),
            "collabAgentToolCall" => (false, format!("Subagent {}", word("prompt"))),
            _ => return None,
        };
        Some(Progress::Started {
            id: word("id").into(),
            command,
            title: title.trim().into(),
        })
    }
}
fn ended(item: &Value) -> Option<Progress> {
    let text = match item["type"].as_str()? {
        "commandExecution" => item["aggregatedOutput"]
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        "mcpToolCall" => item["error"]["message"].as_str().map_or_else(
            || {
                let parts = item["result"]["content"].as_array().into_iter().flatten();
                let parts = parts.filter_map(|part| part["text"].as_str());
                parts.collect::<Vec<_>>().join("\n")
            },
            str::to_owned,
        ),
        "fileChange" | "webSearch" | "collabAgentToolCall" => String::new(),
        _ => return None,
    };
    let failed = matches!(item["status"].as_str(), Some("failed" | "declined"))
        || item["result"]["isError"] == true;
    Some(Progress::Ended {
        id: item["id"].as_str()?.into(),
        text,
        ok: !failed,
    })
}
/// A command without the shell that Codex starts it with.
fn inner(command: &str) -> String {
    let script = command
        .split_once(" -c '")
        .or_else(|| command.split_once(" -lc '"))
        .filter(|(shell, _)| !shell.contains(' '))
        .and_then(|(_, rest)| rest.strip_suffix('\''));
    script.map_or_else(|| command.into(), |s| s.replace(r"'\''", "'"))
}
fn signed_out(error: &Value) -> bool {
    let info = &error["codexErrorInfo"];
    let status = info.as_object().into_iter().flatten();
    // Without a saved sign-in only the text has the status.
    let told = error["message"].as_str();
    info == "unauthorized"
        || told.is_some_and(|text| text.contains("401 Unauthorized"))
        || status
            .filter_map(|(_, detail)| detail["httpStatusCode"].as_u64())
            .any(|code| matches!(code, 401 | 403))
}
/// The conversations of this job.
fn threads(job: &Path) -> Threads {
    let text = fs::read(job.join(THREADS)).unwrap_or_default();
    serde_json::from_slice(&text).unwrap_or_default()
}
fn keep(job: &Path, threads: &Threads) -> Result<(), String> {
    fs::write(job.join(THREADS), json!(threads).to_string())
        .map_err(|_| "Cannot save the conversation. Check the free disk space.".into())
}
fn bytes(message: &Value) -> Vec<u8> {
    format!("{message}\n").into_bytes()
}

pub(super) async fn run(
    here: &Here,
    job: &Path,
    turn: Turn,
    watch: Watch<'_>,
) -> Result<Reply, String> {
    let mut run = local::command(PROGRAM, job).await;
    let borrowed = super::borrow::for_run(ID, &run).await?;
    // Personal hooks and plugins could wait for a person.
    run.args(["app-server", "--disable", "hooks", "--disable", "plugins"])
        .env("MERGEYARD_JOB", job);
    access::refresh_in_shells(&mut run, job);
    let source = job.join("source");
    let source = crate::computers::system::canonical(&source).unwrap_or(source);
    let mut config = json!({
        // A login shell would put the user's own programs before those of the job.
        "allow_login_shell":false,
        // Otherwise Codex notes the folder of every job in the user's settings.
        "projects":{source.display().to_string():{"trust_level":"trusted"}},
    });
    if !turn.tools.is_empty() {
        run.env(TOOLS, &turn.tools);
        config["mcp_servers.mergeyard"] = json!({
            "url":format!("{}/computers/tools", here.server),
            "http_headers":{"Origin":here.server},
            "bearer_token_env_var":TOOLS,
            "required":true,
            "tool_timeout_sec":600,
        });
    }
    let mut open = json!({
        "cwd":source,
        "approvalPolicy":"never",
        "sandbox":"danger-full-access",
        "developerInstructions":turn.system,
        "config":config,
    });
    let mut work = json!({"input":[{"type":"text","text":turn.prompt,"text_elements":[]}]});
    work["input"].as_array_mut().unwrap().extend(
        turn.images
            .iter()
            .map(|image| json!({"type":"image","url":image.url()})),
    );
    if turn.model != "default" {
        open["model"] = json!(turn.model);
    }
    if let Some(effort) = turn.effort {
        work["effort"] = json!(effort.name());
    }
    let known = threads(job);
    let method = if turn.resume {
        let thread = known.first().map(|(id, _)| id.clone());
        open["threadId"] = json!(thread.ok_or("Codex has no conversation to continue.")?);
        open["excludeTurns"] = json!(true);
        "thread/resume"
    } else {
        "thread/start"
    };
    let mut talk = Talk {
        login: borrowed.as_ref().map(
            |account| json!({"id":BORROW,"method":"account/login/start","params":account.login()}),
        ),
        open: json!({"id":OPEN,"method":method,"params":open}),
        work: json!({"id":WORK,"method":"turn/start","params":work}),
        thread: None,
        source: source.display().to_string(),
        turn: None,
        early: Vec::new(),
        threads: known,
        text: String::new(),
        done: false,
    };
    let (sender, input) = mpsc::unbounded_channel();
    let mut greeting = hello();
    if borrowed.is_some() {
        greeting[0]["params"]["capabilities"]["experimentalApi"] = json!(true);
    }
    for message in greeting {
        let _ = sender.send(bytes(&message));
    }
    // Closing its input ends the program.
    let mut sender = Some(sender);
    let finished = Arc::new(Notify::new());
    let ending = finished.clone();
    let mut refreshes = tokio::task::JoinSet::new();
    let mut line = |line: &str| {
        while refreshes.try_join_next().is_some() {}
        if let Some(account) = &borrowed
            && let Ok(message) = serde_json::from_str::<Value>(line)
            && message["method"] == "account/chatgptAuthTokens/refresh"
            && let Some(id) = message.get("id")
            && let Some(sender) = sender.as_ref().cloned()
        {
            let id = id.clone();
            let expected = account.id().unwrap_or_default().to_owned();
            let previous = message["params"]["previousAccountId"]
                .as_str()
                .map(str::to_owned);
            refreshes.spawn(async move {
                let result = if previous.as_deref().is_some_and(|p| p != expected) {
                    Err("The requested Codex account changed.".into())
                } else { super::borrow::request(ID, Some(&expected), true).await };
                let response = match result {
                    Ok(Some(account)) if account.id() == Some(expected.as_str()) => json!({"id":id,"result":account.refreshed()}),
                    _ => json!({"id":id,"error":{"code":-32000,"message":"Cannot refresh the computer's Codex account. Check its sign-in."}}),
                };
                let _ = sender.send(bytes(&response));
            });
            return Ok(());
        }
        let step = talk.message(line);
        if step.save {
            keep(job, &talk.threads)?;
        }
        if let Some(sender) = &sender {
            for message in &step.send {
                let _ = sender.send(bytes(message));
            }
        }
        step.events.into_iter().try_for_each(&mut *watch)?;
        if talk.done && sender.take().is_some() {
            finished.notify_one();
        }
        Ok(())
    };
    tokio::select! {
        reply = local::feed(run, input, turn.seconds, &mut line) => reply,
        () = async { ending.notified().await; tokio::time::sleep(END).await } => Ok(Reply::default()),
    }
}

/// What `config/read` and `model/list` say together. The user's own choice for
/// Codex comes before the usual one of the program.
fn offered(config: &Value, list: &Value) -> Vec<Model> {
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    let mut models: Vec<_> = list["data"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|model| Model {
            id: text(&model["model"]),
            usual: model["isDefault"] == true,
            effort: text(&model["defaultReasoningEffort"]),
            efforts: model["supportedReasoningEfforts"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|effort| text(&effort["reasoningEffort"]))
                .collect(),
        })
        .filter(|model| !model.id.is_empty())
        .collect();
    let (own, effort) = (
        text(&config["model"]),
        text(&config["model_reasoning_effort"]),
    );
    if !own.is_empty() {
        if !models.iter().any(|model| model.id == own) {
            models.push(Model {
                id: own.clone(),
                usual: true,
                effort: "medium".into(),
                efforts: Vec::new(),
            });
        }
        for model in &mut models {
            model.usual = model.id == own;
        }
    }
    if let Some(model) = models.iter_mut().find(|model| model.usual)
        && !effort.is_empty()
    {
        model.effort = effort;
    }
    models
}
/// A bounded request for credential import. No program output is returned on
/// failure: it could contain either the supplied or a newly refreshed token.
pub(super) async fn request(mut run: Command, method: &str, params: Value) -> Result<Value, ()> {
    run.args(["app-server", "--disable", "hooks", "--disable", "plugins"]);
    let (sender, input) = mpsc::unbounded_channel();
    let request = json!({"id":ACCOUNT,"method":method,"params":params});
    for message in hello().iter().chain([&request]) {
        let _ = sender.send(bytes(message));
    }
    let mut sender = Some(sender);
    let mut result = None;
    let mut line = |text: &str| {
        if let Ok(mut message) = serde_json::from_str::<Value>(text)
            && message["method"].is_null()
            && message["id"] == ACCOUNT
        {
            result = Some(if message.get("error").is_some() {
                Err(())
            } else {
                Ok(message["result"].take())
            });
            sender.take();
        }
        Ok(())
    };
    let done = local::feed(run, input, 60, &mut line)
        .await
        .map_err(|_| ())?;
    if done.code != 0 {
        return Err(());
    }
    result.unwrap_or(Err(()))
}

/// Codex shows a code for its page and hears itself when it was entered.
pub(super) async fn sign_in(mut run: Command, show: Show<'_>) -> Result<Reply, String> {
    run.args(["app-server", "--disable", "hooks", "--disable", "plugins"]);
    let (sender, input) = mpsc::unbounded_channel();
    let start =
        json!({"id":ACCOUNT,"method":"account/login/start","params":{"type":"chatgptDeviceCode"}});
    for message in hello().iter().chain([&start]) {
        let _ = sender.send(bytes(message));
    }
    let mut sender = Some(sender);
    // Why it failed. Empty when it worked.
    let mut end = None;
    let mut line = |line: &str| {
        let message = serde_json::from_str::<Value>(line).unwrap_or_default();
        let why = |error: &Value| {
            let text = error.as_str().filter(|text| !text.is_empty());
            text.unwrap_or("Codex did not sign in.").to_owned()
        };
        if message["method"] == "account/login/completed" {
            let result = &message["params"];
            end = Some(if result["success"] == true {
                String::new()
            } else {
                why(&result["error"])
            });
        } else if message["method"].is_null() && message["id"] == ACCOUNT {
            let result = &message["result"];
            match (
                result["verificationUrl"].as_str(),
                result["userCode"].as_str(),
            ) {
                (Some(url), Some(code)) => show(Ask {
                    url: url.into(),
                    code: Some(code.into()),
                })?,
                _ => end = Some(why(&message["error"]["message"])),
            }
        }
        if end.is_some() {
            // Codex ends with its input.
            sender.take();
        }
        Ok(())
    };
    let reply = local::feed(run, input, PATIENCE, &mut line).await?;
    Ok(match end {
        Some(problem) => Reply {
            code: i32::from(!problem.is_empty()),
            out: problem,
            ..Reply::default()
        },
        // It ended by itself, or the time is over.
        None => Reply {
            code: reply.code.max(1),
            ..reply
        },
    })
}
/// Codex can also work without an account, for example with a model provider of
/// the user's own. It says so itself, and then there is no answer.
fn has_sign_in(account: &Value) -> Option<bool> {
    if account["account"].is_object() {
        return Some(true);
    }
    (account["requiresOpenaiAuth"] == true).then_some(false)
}
/// Whether somebody is signed in, and the models.
pub(super) async fn look(run: Command) -> (Option<bool>, Vec<Model>) {
    look_shared(run, None).await
}
pub(super) async fn look_shared(
    mut run: Command,
    borrowed: Option<&super::borrow::Account>,
) -> (Option<bool>, Vec<Model>) {
    run.args(["app-server", "--disable", "hooks", "--disable", "plugins"]);
    let (sender, input) = mpsc::unbounded_channel();
    let config = json!({"id":OPEN,"method":"config/read","params":{}});
    let list = json!({"id":WORK,"method":"model/list","params":{}});
    let account = json!({"id":ACCOUNT,"method":"account/read","params":{}});
    let requests = [config, list, account];
    let mut greeting = hello();
    if borrowed.is_some() {
        greeting[0]["params"]["capabilities"]["experimentalApi"] = json!(true);
    }
    for message in greeting {
        let _ = sender.send(bytes(&message));
    }
    if borrowed.is_none() {
        for message in &requests {
            let _ = sender.send(bytes(message));
        }
    }
    let mut sender = Some(sender);
    let (mut config, mut list, mut account) = (None, None, None);
    let mut line = |line: &str| {
        let mut answer = serde_json::from_str::<Value>(line).unwrap_or_default();
        if let Some(borrowed) = borrowed
            && answer["method"].is_null()
        {
            if answer.get("error").is_some() {
                sender.take();
                return Ok(());
            }
            if let Some(sender) = &sender {
                if answer["id"] == START {
                    let _ = sender.send(bytes(&json!({"id":BORROW,"method":"account/login/start","params":borrowed.login()})));
                } else if answer["id"] == BORROW {
                    for message in &requests {
                        let _ = sender.send(bytes(message));
                    }
                }
            }
        }
        if answer["method"].is_null() {
            let result = answer["result"].take();
            match answer["id"].as_u64() {
                Some(OPEN) => config = Some(result),
                Some(WORK) => list = Some(result),
                Some(ACCOUNT) => account = Some(result),
                _ => {}
            }
        }
        if config.is_some() && list.is_some() && account.is_some() {
            sender.take();
        }
        Ok(())
    };
    let _ = local::feed(run, input, 20, &mut line).await;
    let config = config.unwrap_or_default();
    (
        has_sign_in(&account.unwrap_or_default()),
        offered(&config["config"], &list.unwrap_or_default()),
    )
}

/// Ask the native provider, including its keyring and normal refresh machinery.
pub(super) async fn lend(
    expected: Option<&str>,
    refresh: bool,
    last_refresh: &mut Option<(String, std::time::Instant)>,
) -> Result<Option<super::borrow::Account>, String> {
    let Some(run) = local::program(PROGRAM).await else {
        return Ok(None);
    };
    let current = request(
        super::borrow::command(&run),
        "getAuthStatus",
        json!({"includeToken":true,"refreshToken":false}),
    )
    .await
    .map_err(|_| "Cannot read Codex's computer account.")?;
    if current["authMethod"] != "chatgpt" {
        return Ok(None);
    }
    let (account, expires) = access_account(&current)?;
    if expected.is_some_and(|id| account.id() != Some(id)) {
        return Err("The computer's Codex account changed. Start a new run to use it.".into());
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    // Callbacks from parallel containers often refer to the same rejected
    // token. Reuse a recent rotation after re-reading the native account.
    let recent = last_refresh.as_ref().is_some_and(|(id, when)| {
        account.id() == Some(id.as_str()) && when.elapsed() < Duration::from_secs(60)
    });
    if (!refresh || recent) && expires > now + 60 {
        return Ok(Some(account));
    }
    let changed = request(
        run,
        "getAuthStatus",
        json!({"includeToken":true,"refreshToken":true}),
    )
    .await
    .map_err(|_| "Cannot refresh Codex's computer account. Sign in there again.")?;
    let next = refreshed_account(&changed, &account, now)?;
    *last_refresh = Some((
        next.id().unwrap_or_default().into(),
        std::time::Instant::now(),
    ));
    Ok(Some(next))
}
fn refreshed_account(
    result: &Value,
    previous: &super::borrow::Account,
    now: u64,
) -> Result<super::borrow::Account, String> {
    let (next, expires) = access_account(result)?;
    if next.id() != previous.id() || expires <= now + 60 {
        return Err("Codex did not return a current token for the same computer account.".into());
    }
    if next.secret() == previous.secret() {
        return Err("Cannot refresh Codex's computer account. Sign in there again.".into());
    }
    Ok(next)
}
fn access_account(result: &Value) -> Result<(super::borrow::Account, u64), String> {
    use base64::Engine;
    let error = "Codex did not return a usable subscription access token.";
    let token = result["authToken"]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or(error)?;
    let payload = token.split('.').nth(1).ok_or(error)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload)
        .map_err(|_| error)?;
    // Metadata only; authentication remains the provider's responsibility.
    let claims: Value = serde_json::from_slice(&bytes).map_err(|_| error)?;
    let auth = &claims["https://api.openai.com/auth"];
    let id = auth["chatgpt_account_id"]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or(error)?;
    let expires = claims["exp"].as_u64().ok_or(error)?;
    Ok((
        super::borrow::Account::Codex {
            token: token.into(),
            account: id.into(),
            plan: auth["chatgpt_plan_type"].as_str().map(Into::into),
        },
        expires,
    ))
}

pub(super) async fn forget(job: &Path) {
    let mut left: Vec<String> = threads(job).into_iter().map(|(id, _)| id).collect();
    // A program that was just stopped can hold its conversation a little longer.
    for pause in [0, 500, 2000] {
        if left.is_empty() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(pause)).await;
        left = delete(job, left).await;
    }
    if !left.is_empty() {
        eprintln!("Cannot remove every Codex conversation of a job.");
    }
}
/// Returns the conversations that are still there.
async fn delete(job: &Path, threads: Vec<String>) -> Vec<String> {
    let mut run = local::plain(PROGRAM, job).await;
    run.args(["app-server", "--disable", "hooks", "--disable", "plugins"]);
    let (sender, input) = mpsc::unbounded_channel();
    for message in hello() {
        let _ = sender.send(bytes(&message));
    }
    let mut open = BTreeMap::new();
    for (id, thread) in (OPEN..).zip(threads) {
        let request = json!({"id":id,"method":"thread/delete","params":{"threadId":&thread}});
        let _ = sender.send(bytes(&request));
        open.insert(id, thread);
    }
    let mut sender = Some(sender);
    let mut left = Vec::new();
    let mut line = |line: &str| {
        let answer = serde_json::from_str::<Value>(line).unwrap_or_default();
        let id = answer["id"].as_u64().filter(|_| answer["method"].is_null());
        if let Some(thread) = id.and_then(|id| open.remove(&id)) {
            // A subagent can be gone with its parent.
            let reason = answer["error"]["message"].as_str();
            if reason.is_some_and(|text| !text.contains("no rollout found")) {
                left.push(thread);
            }
        }
        if open.is_empty() {
            sender.take();
        }
        Ok(())
    };
    let _ = local::feed(run, input, 20, &mut line).await;
    left.extend(open.into_values());
    left
}

#[cfg(test)]
mod tests {
    use super::*;

    fn talk() -> Talk {
        Talk {
            login: None,
            open: json!({"id":OPEN,"method":"thread/start","params":{}}),
            work: json!({"id":WORK,"method":"turn/start","params":{}}),
            thread: None,
            source: "/job/source".into(),
            turn: None,
            early: Vec::new(),
            threads: Vec::new(),
            text: String::new(),
            done: false,
        }
    }
    fn opened() -> Talk {
        let mut talk = talk();
        let step = talk.message(r#"{"id":1,"result":{}}"#);
        assert_eq!(step.send[0]["method"], "thread/start");
        let step = talk.message(r#"{"id":2,"result":{"thread":{"id":"own"}}}"#);
        assert_eq!(step.send[0]["params"]["threadId"], "own");
        assert!(step.save);
        assert_eq!(talk.threads[0].0, "own");
        talk.message(r#"{"id":3,"result":{"turn":{"id":"now"}}}"#);
        talk
    }
    fn say(talk: &mut Talk, method: &str, params: Value) -> Vec<Progress> {
        let message = json!({"method":method,"params":params});
        talk.message(&message.to_string()).events
    }
    fn total(input: u64, cached: u64, output: u64) -> Value {
        json!({"total":{"inputTokens":input,"cachedInputTokens":cached,"outputTokens":output}})
    }

    #[test]
    fn external_login_finishes_before_opening_a_conversation() {
        let mut talk = talk();
        talk.login = Some(json!({"id":BORROW,"method":"account/login/start","params":{}}));
        let ready = talk.message(&json!({"id":START,"result":{}}).to_string());
        assert_eq!(ready.send[0]["method"], "account/login/start");
        assert!(!talk.open.is_null());
        let signed = talk.message(&json!({"id":BORROW,"result":{}}).to_string());
        assert_eq!(signed.send.len(), 1);
        assert!(talk.open.is_null());
    }

    #[test]
    fn access_metadata_requires_subscription_identity_and_expiry() {
        use base64::Engine;
        let result = |claims: Value| {
            json!({"authToken":format!("header.{}.signature",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(claims.to_string()))})
        };
        let claims = json!({"exp":42,"https://api.openai.com/auth":{"chatgpt_account_id":"account","chatgpt_plan_type":"plus"}});
        let (account, expires) = access_account(&result(claims.clone())).unwrap();
        assert_eq!(account.id(), Some("account"));
        assert_eq!(expires, 42);
        assert!(refreshed_account(&result(claims.clone()), &account, 0).is_err());
        let current =
            json!({"exp":1000,"https://api.openai.com/auth":{"chatgpt_account_id":"account"}});
        let (unchanged, _) = access_account(&result(current.clone())).unwrap();
        assert!(refreshed_account(&result(current.clone()), &unchanged, 0).is_err());
        let mut rotated = current;
        rotated["exp"] = json!(2000);
        assert!(refreshed_account(&result(rotated), &unchanged, 0).is_ok());
        let mut missing = claims;
        missing.as_object_mut().unwrap().remove("exp");
        assert!(access_account(&result(missing)).is_err());
        assert!(access_account(&result(json!({"exp":42}))).is_err());
        assert!(access_account(&json!({"authToken":"bad"})).is_err());
    }

    #[test]
    fn a_turn_becomes_common_events() {
        let mut talk = opened();
        let command = |status: &str| {
            json!({"threadId":"own","item":{"type":"commandExecution","id":"c",
                "command":r"/bin/zsh -c 'echo '\''a'\'''","status":status,"aggregatedOutput":"a"}})
        };
        assert_eq!(
            say(&mut talk, "item/started", command("inProgress")),
            [Progress::Started {
                id: "c".into(),
                command: true,
                title: "echo 'a'".into()
            }]
        );
        assert_eq!(
            say(&mut talk, "item/completed", command("failed")),
            [Progress::Ended {
                id: "c".into(),
                text: "a".into(),
                ok: false
            }]
        );
        let edit = json!({"threadId":"own","item":{"type":"fileChange","id":"f",
            "changes":[{"path":"/job/source/a.rs"},{"path":"/etc/b"}]}});
        assert_eq!(
            say(&mut talk, "item/started", edit),
            [Progress::Started {
                id: "f".into(),
                command: false,
                title: "Edit a.rs, /etc/b".into()
            }]
        );
        let words = |thread: &str, text: &str| json!({"threadId":thread,"turnId":"now","item":{"type":"agentMessage","text":text}});
        say(&mut talk, "item/completed", words("own", "Fixed."));
        // A remark is no answer, and neither is an empty message.
        let mut remark = words("own", "Still working.");
        remark["item"]["phase"] = json!("commentary");
        assert_eq!(say(&mut talk, "item/completed", remark).len(), 1);
        say(&mut talk, "item/completed", words("own", " "));
        let other = json!({"threadId":"own","turn":{"id":"before","status":"completed"}});
        assert!(say(&mut talk, "turn/completed", other).is_empty());
        let mut old = words("own", "Old answer.");
        old["turnId"] = json!("before");
        say(&mut talk, "item/completed", old);
        // A subagent neither answers for the agent nor ends its turn.
        say(&mut talk, "item/completed", words("child", "Mine."));
        let ends = |thread: &str| json!({"threadId":thread,"turn":{"id":"now","status":"completed","error":null}});
        assert!(say(&mut talk, "turn/completed", ends("child")).is_empty());
        assert_eq!(
            say(&mut talk, "turn/completed", ends("own")),
            [Progress::Finished {
                ok: true,
                text: "Fixed.".into(),
                signed_out: false
            }]
        );
    }

    #[test]
    fn events_before_the_answer_to_the_start_are_kept() {
        let mut talk = talk();
        talk.message(r#"{"id":1,"result":{}}"#);
        talk.message(r#"{"id":2,"result":{"thread":{"id":"own"}}}"#);
        for turn in ["before", "now"] {
            let item =
                json!({"threadId":"own","turnId":turn,"item":{"type":"agentMessage","text":turn}});
            assert!(say(&mut talk, "item/completed", item).is_empty());
            let end = json!({"threadId":"own","turn":{"id":turn,"status":"completed"}});
            assert!(say(&mut talk, "turn/completed", end).is_empty());
        }
        let step = talk.message(r#"{"id":3,"result":{"turn":{"id":"now"}}}"#);
        assert_eq!(
            step.events.last(),
            Some(&Progress::Finished {
                ok: true,
                text: "now".into(),
                signed_out: false
            })
        );
    }

    #[test]
    fn a_message_without_its_turn_ends_the_work() {
        let item = json!({"type":"agentMessage","text":"Important"});
        for (method, params) in [
            ("item/completed", json!({"threadId":"own","item":item})),
            (
                "turn/completed",
                json!({"threadId":"own","turn":{"status":"completed"}}),
            ),
        ] {
            let events = say(&mut opened(), method, params);
            let last = events.last().unwrap();
            assert!(matches!(last, Progress::Finished { ok: false, .. }));
        }
    }

    #[test]
    fn only_a_needed_account_can_be_missing() {
        let says = |account: Value, needed: bool| {
            has_sign_in(&json!({"account":account,"requiresOpenaiAuth":needed}))
        };
        assert_eq!(says(Value::Null, true), Some(false));
        assert_eq!(says(Value::Null, false), None);
        assert_eq!(says(json!({"type":"chatgpt"}), true), Some(true));
        // An earlier Codex does not know the question.
        assert_eq!(has_sign_in(&Value::Null), None);
    }
    #[test]
    fn the_users_own_model_comes_before_the_usual_one() {
        let model = |id: &str, usual: bool| {
            json!({"model":id,"isDefault":usual,"defaultReasoningEffort":"low",
                "supportedReasoningEfforts":[{"reasoningEffort":"low"},{"reasoningEffort":"high"}]})
        };
        let list = json!({"data":[model("a", true), model("b", false)]});
        let usual = |config: Value| {
            let found = offered(&config, &list);
            let found: Vec<_> = found.into_iter().filter(|m| m.usual).collect();
            assert_eq!(found.len(), 1);
            (found[0].id.clone(), found[0].effort.clone())
        };
        let is = |id: &str, effort: &str| (id.to_owned(), effort.to_owned());
        assert_eq!(usual(json!({"model":null})), is("a", "low"));
        assert_eq!(usual(json!({"model":"b"})), is("b", "low"));
        let own = json!({"model":"mine","model_reasoning_effort":"high"});
        assert_eq!(usual(own), is("mine", "high"));
        assert_eq!(offered(&json!({}), &list)[1].efforts, ["low", "high"]);
    }

    #[test]
    fn tokens_count_once_for_each_conversation_and_never_go_back() {
        let mut talk = opened();
        let mut used = |thread: &str, usage: Value| {
            let params = json!({"threadId":thread,"tokenUsage":usage});
            say(&mut talk, "thread/tokenUsage/updated", params)
        };
        let is = |tokens| [Progress::Total { tokens }];
        assert_eq!(used("own", total(100, 40, 10)), is(70));
        assert_eq!(used("own", total(200, 80, 20)), is(140));
        assert_eq!(used("child", total(10, 0, 5)), is(155));
        // A continued conversation repeats an older report.
        assert_eq!(used("own", total(100, 40, 10)), is(155));
        // The next program knows the agent's own conversation only.
        let threads = std::mem::take(&mut talk.threads);
        let mut next = opened();
        next.threads = threads;
        let params = json!({"threadId":"own","tokenUsage":total(300, 80, 30)});
        assert_eq!(say(&mut next, "thread/tokenUsage/updated", params), is(265));
    }

    #[test]
    fn a_failure_says_whether_the_sign_in_is_missing() {
        let end = |info: Value| {
            let error = json!({"message":"No.","codexErrorInfo":info});
            let params =
                json!({"threadId":"own","turn":{"id":"now","status":"failed","error":error}});
            match say(&mut opened(), "turn/completed", params).remove(0) {
                Progress::Finished { ok, signed_out, .. } => (ok, signed_out),
                other => panic!("{other:?}"),
            }
        };
        assert_eq!(end(json!("unauthorized")), (false, true));
        let status = |code: u32| json!({"httpConnectionFailed":{"httpStatusCode":code}});
        assert_eq!(end(status(401)), (false, true));
        assert_eq!(end(status(503)), (false, false));
        assert_eq!(end(json!("usageLimitExceeded")), (false, false));
        let step = opened().message(r#"{"method":"turn/comp"#);
        assert!(matches!(
            &step.events[0],
            Progress::Finished { ok: false, .. }
        ));
        // It refuses the conversation itself.
        let mut talk = talk();
        talk.message(r#"{"id":1,"result":{}}"#);
        let step = talk.message(r#"{"id":2,"error":{"code":-32600,"message":"no rollout"}}"#);
        assert!(
            matches!(&step.events[0], Progress::Finished { ok: false, text, .. } if text == "no rollout")
        );
    }

    #[test]
    fn a_question_is_answered_at_once() {
        let step =
            opened().message(r#"{"id":7,"method":"item/tool/requestUserInput","params":{}}"#);
        assert_eq!(step.send[0]["id"], 7);
        assert!(step.send[0]["error"].is_object());
    }
}
