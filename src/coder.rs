//! The model loop of a coding agent. It decides nothing about permissions: the
//! runner executes commands inside the VM and checks every submitted change.
use reqwest::Client;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};

const MAX_TOKENS: u32 = 32_000;
const ATTEMPTS: u32 = 8;
const WARN: Duration = Duration::from_secs(600);

pub struct Call {
    pub line: String,
    pub seconds: u64,
    pub root: bool,
    pub docker: bool,
}
pub struct Reply {
    pub text: String,
    pub ok: bool,
}
/// An outer error ends the job. The agent sees and can react to a Reply.
pub trait Tools: Send {
    fn run(&mut self, call: Call) -> impl Future<Output = Result<Reply, String>> + Send;
    /// The inner error explains why the change was refused.
    fn submit(
        &mut self,
        summary: &str,
        changed: bool,
    ) -> impl Future<Output = Result<Result<(), String>, String>> + Send;
    fn note(&mut self, text: &str);
}
pub struct Session<'a> {
    pub url: &'a str,
    pub key: &'a str,
    pub model: &'a str,
    pub system: &'a str,
    pub context: String,
    pub time: Duration,
    pub tokens: Option<u64>,
}
#[derive(Debug, PartialEq)]
pub struct Outcome {
    pub summary: String,
    pub changed: bool,
    pub tokens: u64,
}

fn tools() -> Value {
    json!([
        {"name":"run_command","description":"Run one shell command line (bash) in the repository on your private Linux machine. Returns the exit status with stdout and stderr. Long output is shortened in the middle, and the full text is kept in the file named there.",
         "input_schema":{"type":"object","additionalProperties":false,"required":["command"],"properties":{
            "command":{"type":"string","description":"The command line or a complete script."},
            "timeout_minutes":{"type":"integer","minimum":1,"maximum":60,"description":"Stop the command after this time. Default 15."},
            "as_root":{"type":"boolean","description":"Run as root, only to install or configure system tools."},
            "docker":{"type":"boolean","description":"Allow access to Docker for this command."}}}},
        {"name":"submit_change","description":"Hand in the finished work, or report that no change is needed or possible. The work ends when this succeeds.",
         "input_schema":{"type":"object","additionalProperties":false,"required":["summary","changed"],"properties":{
            "summary":{"type":"string","description":"What changed and why, and which checks ran with which result. Plain text, at most 4000 characters."},
            "changed":{"type":"boolean","description":"False if no change is needed or the task cannot be done."}}}}
    ])
}

/// One streamed response, rebuilt into the message the API would have returned.
#[derive(Default)]
struct Message {
    buffer: Vec<u8>,
    blocks: BTreeMap<u64, (Value, String)>,
    stop: Option<String>,
    usage: serde_json::Map<String, Value>,
    done: bool,
}
impl Message {
    fn push(&mut self, chunk: &[u8]) -> Result<(), Failure> {
        self.buffer.extend_from_slice(chunk);
        while let Some(end) = self.buffer.iter().position(|b| *b == b'\n') {
            let line = self.buffer.drain(..=end).collect::<Vec<_>>();
            if let Some(data) = line.strip_prefix(b"data:") {
                let event = serde_json::from_slice(data)
                    .map_err(|_| Failure::Retry("The model response was damaged.".into(), None))?;
                self.event(event)?;
            }
        }
        Ok(())
    }
    fn event(&mut self, event: Value) -> Result<(), Failure> {
        let index = event["index"].as_u64().unwrap_or_default();
        match event["type"].as_str().unwrap_or_default() {
            "message_start" => self.measure(&event["message"]["usage"]),
            "content_block_start" => {
                self.blocks
                    .insert(index, (event["content_block"].clone(), String::new()));
            }
            "content_block_delta" => {
                let Some((block, input)) = self.blocks.get_mut(&index) else {
                    return Ok(());
                };
                let delta = &event["delta"];
                let mut append = |field: &str| {
                    let mut text = block[field].as_str().unwrap_or_default().to_owned();
                    text.push_str(delta[field].as_str().unwrap_or_default());
                    block[field] = json!(text);
                };
                match delta["type"].as_str().unwrap_or_default() {
                    "text_delta" => append("text"),
                    "thinking_delta" => append("thinking"),
                    "signature_delta" => append("signature"),
                    "input_json_delta" => {
                        input.push_str(delta["partial_json"].as_str().unwrap_or_default());
                    }
                    // A summary arrives whole, with fields that must be kept.
                    "compaction_delta" => {
                        for (key, value) in delta.as_object().into_iter().flatten() {
                            if key != "type" {
                                block[key] = value.clone();
                            }
                        }
                    }
                    _ => {}
                }
            }
            "content_block_stop" => {
                if let Some((block, input)) = self.blocks.get_mut(&index)
                    && block["type"] == "tool_use"
                    && !input.is_empty()
                {
                    // A cut-off input stays unusable instead of half applied.
                    block["input"] = serde_json::from_str(input).unwrap_or_else(|_| json!({}));
                }
            }
            "message_delta" => {
                if let Some(reason) = event["delta"]["stop_reason"].as_str() {
                    self.stop = Some(reason.to_owned());
                }
                self.measure(&event["usage"]);
            }
            "message_stop" => self.done = true,
            "error" => return Err(failure(&event["error"], 529, None)),
            _ => {}
        }
        Ok(())
    }
    fn measure(&mut self, usage: &Value) {
        for (key, value) in usage.as_object().into_iter().flatten() {
            if !value.is_null() {
                self.usage.insert(key.clone(), value.clone());
            }
        }
    }
    /// Newly processed tokens. Text served from the prompt cache is left out.
    fn tokens(&self) -> u64 {
        let count = |usage: &Value| {
            [
                "input_tokens",
                "cache_creation_input_tokens",
                "output_tokens",
            ]
            .iter()
            .filter_map(|k| usage[*k].as_u64())
            .sum::<u64>()
        };
        match self.usage.get("iterations").and_then(Value::as_array) {
            Some(parts) if !parts.is_empty() => parts.iter().map(count).sum(),
            _ => count(&json!(self.usage)),
        }
    }
    fn content(&self) -> Vec<Value> {
        self.blocks
            .values()
            .map(|(block, _)| block.clone())
            // The API rejects empty text when it is sent back.
            .filter(|b| b["type"] != "text" || b["text"].as_str().is_some_and(|t| !t.is_empty()))
            .collect()
    }
}

#[derive(Debug)]
enum Failure {
    Retry(String, Option<u64>),
    Final(String),
}
fn failure(error: &Value, status: u16, after: Option<u64>) -> Failure {
    let kind = error["type"].as_str().unwrap_or_default();
    let detail = error["message"].as_str().unwrap_or("No details.");
    let detail = detail.chars().take(500).collect::<String>();
    let text = format!("The model request failed ({status} {kind}). {detail}");
    let again = matches!(status, 408 | 409 | 429 | 500..=599);
    if again
        && !matches!(
            kind,
            "invalid_request_error" | "authentication_error" | "permission_error" | "billing_error"
        )
    {
        Failure::Retry(text, after)
    } else {
        Failure::Final(text)
    }
}
async fn request(client: &Client, session: &Session<'_>, body: &Value) -> Result<Message, Failure> {
    let lost = |_| Failure::Retry("The connection to the model was interrupted.".into(), None);
    let mut response = client
        .post(format!("{}/v1/messages", session.url))
        .header("anthropic-version", "2023-06-01")
        .header("anthropic-beta", "compact-2026-01-12")
        .header("x-api-key", session.key)
        .json(body)
        .send()
        .await
        .map_err(lost)?;
    let status = response.status();
    if !status.is_success() {
        let after = response
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse().ok());
        let text = response.text().await.unwrap_or_default();
        let data: Value = serde_json::from_str(&text).unwrap_or_default();
        return Err(failure(&data["error"], status.as_u16(), after));
    }
    let mut message = Message::default();
    while let Some(chunk) = response.chunk().await.map_err(lost)? {
        message.push(&chunk)?;
    }
    if !message.done {
        return Err(Failure::Retry(
            "The model response ended early.".into(),
            None,
        ));
    }
    Ok(message)
}

pub async fn work(session: Session<'_>, tools_host: &mut impl Tools) -> Result<Outcome, String> {
    let client = Client::builder()
        .user_agent("MergeYard")
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(30))
        // The stream sends pings, so silence means a lost connection.
        .read_timeout(Duration::from_secs(300))
        .build()
        .map_err(|_| "Cannot start client")?;
    let end = Instant::now() + session.time;
    let mut messages =
        vec![json!({"role":"user","content":[{"type":"text","text":session.context}]})];
    let (mut used, mut idle, mut warned) = (0_u64, 0, false);
    let out_of_time = "The agent reached its time limit without submitting a change. Raise the limit on this step or make the task smaller.";
    loop {
        let mut body = json!({
            "model":session.model,"max_tokens":MAX_TOKENS,"stream":true,
            "cache_control":{"type":"ephemeral"},
            "system":[{"type":"text","text":session.system,"cache_control":{"type":"ephemeral"}}],
            "tools":tools(),"messages":messages,
            // The API summarizes earlier turns before the context fills up.
            "context_management":{"edits":[{"type":"compact_20260112"}]}
        });
        // Older models only know fixed thinking budgets and run without one.
        if !["-4-5", "-4-1", "-4-0", "-3-", "-4-2025"]
            .iter()
            .any(|v| session.model.contains(v))
        {
            body["thinking"] = json!({"type":"adaptive"});
        }
        let mut attempt = 0;
        let message = loop {
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(out_of_time.into());
            }
            let result = tokio::time::timeout(left, request(&client, &session, &body))
                .await
                .map_err(|_| out_of_time.to_owned())?;
            match result {
                Ok(message) => break message,
                Err(Failure::Final(text)) => return Err(text),
                Err(Failure::Retry(text, after)) => {
                    attempt += 1;
                    if attempt >= ATTEMPTS {
                        return Err(text);
                    }
                    let wait = after.unwrap_or(1 << attempt.min(6)).min(120);
                    tokio::time::sleep(Duration::from_secs(wait).min(left)).await;
                }
            }
        };
        used += message.tokens();
        let stop = message.stop.clone().unwrap_or_default();
        let content = message.content();
        if stop == "refusal" {
            return Err(
                "The model declined this task. Rephrase the task or choose another model.".into(),
            );
        }
        if stop == "model_context_window_exceeded" {
            return Err("The conversation no longer fits the model. Make the task smaller.".into());
        }
        for block in &content {
            if block["type"] == "text"
                && let Some(text) = block["text"].as_str()
            {
                tools_host.note(text);
            }
        }
        // Everything before a summary is ignored by the API. Do not resend it.
        if content
            .iter()
            .any(|b| b["type"] == "compaction" && b["content"].is_string())
        {
            messages.clear();
        }
        let calls = content
            .iter()
            .filter(|b| b["type"] == "tool_use")
            .cloned()
            .collect::<Vec<_>>();
        if !content.is_empty() {
            messages.push(json!({"role":"assistant","content":content}));
        }
        if session.tokens.is_some_and(|max| used >= max) {
            return Err(format!(
                "The agent reached its limit of {} model tokens without submitting a change.",
                session.tokens.unwrap_or_default()
            ));
        }
        if calls.is_empty() {
            if stop == "pause_turn" {
                continue;
            }
            idle += 1;
            if idle > 3 {
                return Err("The agent stopped without submitting a change.".into());
            }
            let text = if stop == "max_tokens" {
                "Your answer was cut off. Continue in smaller steps."
            } else {
                "Nobody reads this conversation. Continue with run_command, or finish with submit_change."
            };
            messages.push(json!({"role":"user","content":text}));
            continue;
        }
        let mut results = Vec::new();
        for call in &calls {
            // Never run a call that may be incomplete.
            let reply = if stop != "tool_use" {
                Reply { text: "This call was cut off and did not run. Use smaller steps, for example several files in separate commands.".into(), ok: false }
            } else {
                match act(call, tools_host, end).await? {
                    Step::Reply(reply) => reply,
                    Step::Finished(summary, changed) => {
                        return Ok(Outcome {
                            summary,
                            changed,
                            tokens: used,
                        });
                    }
                }
            };
            if reply.ok {
                idle = 0;
            }
            results.push(json!({"type":"tool_result","tool_use_id":call["id"],"is_error":!reply.ok,"content":reply.text}));
        }
        let left = end.saturating_duration_since(Instant::now());
        let short = session.tokens.is_some_and(|max| used * 10 >= max * 9);
        if !warned && (left < WARN.min(session.time / 4) || short) {
            warned = true;
            results.push(json!({"type":"text","text":"Your time or token limit is almost reached. Finish now: submit the working part, and say in the summary what is missing."}));
        }
        messages.push(json!({"role":"user","content":results}));
    }
}
enum Step {
    Reply(Reply),
    Finished(String, bool),
}
async fn act(call: &Value, host: &mut impl Tools, end: Instant) -> Result<Step, String> {
    let input = &call["input"];
    let refuse = |text: &str| {
        Ok(Step::Reply(Reply {
            text: text.into(),
            ok: false,
        }))
    };
    match call["name"].as_str().unwrap_or_default() {
        "run_command" => {
            let flag = |name: &str| match &input[name] {
                Value::Null => Some(false),
                value => value.as_bool(),
            };
            let minutes = match &input["timeout_minutes"] {
                Value::Null => Some(15),
                value => value.as_u64().filter(|n| (1..=60).contains(n)),
            };
            let (Some(line), Some(root), Some(docker), Some(minutes)) = (
                input["command"]
                    .as_str()
                    .filter(|c| !c.trim().is_empty() && c.len() <= 1_000_000 && !c.contains('\0')),
                flag("as_root"),
                flag("docker"),
                minutes,
            ) else {
                return refuse(
                    "Invalid input. Give a nonempty command, a timeout of 1 to 60 minutes and true or false for as_root and docker.",
                );
            };
            let left = end.saturating_duration_since(Instant::now()).as_secs();
            let call = Call {
                line: line.into(),
                seconds: (minutes * 60).min(left.max(1)),
                root,
                docker,
            };
            host.run(call).await.map(Step::Reply)
        }
        "submit_change" => {
            let (Some(summary), Some(changed)) = (
                input["summary"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
                input["changed"].as_bool(),
            ) else {
                return refuse(
                    "Invalid input. Give a nonempty summary and true or false for changed.",
                );
            };
            let summary = summary.chars().take(4000).collect::<String>();
            match host.submit(&summary, changed).await? {
                Ok(()) => Ok(Step::Finished(summary, changed)),
                Err(reason) => refuse(&reason),
            }
        }
        _ => refuse("Unknown tool."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct Host {
        lines: Vec<String>,
        notes: Vec<String>,
        refusals: usize,
    }
    impl Tools for Host {
        async fn run(&mut self, call: Call) -> Result<Reply, String> {
            self.lines.push(call.line);
            Ok(Reply {
                text: "exit 0".into(),
                ok: true,
            })
        }
        async fn submit(&mut self, _: &str, _: bool) -> Result<Result<(), String>, String> {
            if self.refusals > 0 {
                self.refusals -= 1;
                return Ok(Err("Symbolic links cannot be submitted: x".into()));
            }
            Ok(Ok(()))
        }
        fn note(&mut self, text: &str) {
            self.notes.push(text.into());
        }
    }
    fn stream(blocks: &[Value], stop: &str) -> String {
        let mut events = vec![
            json!({"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":9000,"output_tokens":1}}}),
        ];
        for (index, block) in blocks.iter().enumerate() {
            let mut start = block.clone();
            let delta = match block["type"].as_str().unwrap() {
                "text" => {
                    start["text"] = json!("");
                    json!({"type":"text_delta","text":block["text"]})
                }
                "tool_use" => {
                    start["input"] = json!({});
                    json!({"type":"input_json_delta","partial_json":block["input"].to_string()})
                }
                "compaction" => {
                    start["content"] = json!(null);
                    json!({"type":"compaction_delta","content":block["content"]})
                }
                _ => {
                    start["signature"] = json!("");
                    json!({"type":"signature_delta","signature":block["signature"]})
                }
            };
            events.push(json!({"type":"content_block_start","index":index,"content_block":start}));
            events.push(json!({"type":"content_block_delta","index":index,"delta":delta}));
            events.push(json!({"type":"content_block_stop","index":index}));
        }
        events.push(json!({"type":"message_delta","delta":{"stop_reason":stop},"usage":{"output_tokens":50}}));
        events.push(json!({"type":"message_stop"}));
        events
            .iter()
            .map(|e| format!("event: x\ndata: {e}\n\n"))
            .collect()
    }
    fn tool(id: &str, name: &str, input: Value) -> Value {
        json!({"type":"tool_use","id":id,"name":name,"input":input})
    }
    // Serves the replies in order and records every request.
    async fn play(
        replies: Vec<(u16, String)>,
        host: &mut Host,
        tokens: Option<u64>,
    ) -> (Result<Outcome, String>, Vec<Value>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let queue = Arc::new(Mutex::new(replies.into_iter()));
        let log = seen.clone();
        let app = axum::Router::new().route(
            "/v1/messages",
            axum::routing::post(move |axum::Json(body): axum::Json<Value>| async move {
                log.lock().unwrap().push(body);
                let (status, text) = queue.lock().unwrap().next().unwrap_or((400, "{}".into()));
                (
                    axum::http::StatusCode::from_u16(status).unwrap(),
                    [("retry-after", "0")],
                    text,
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        let session = Session {
            url: &url,
            key: "k",
            model: "test-model",
            system: "s",
            context: "c".into(),
            time: Duration::from_secs(60),
            tokens,
        };
        let result = work(session, host).await;
        server.abort();
        let requests = seen.lock().unwrap().clone();
        (result, requests)
    }

    #[tokio::test]
    async fn works_until_the_change_is_accepted_and_keeps_history_append_only() {
        let mut host = Host {
            refusals: 1,
            ..Default::default()
        };
        let done = |id| {
            tool(
                id,
                "submit_change",
                json!({"summary":"Fixed","changed":true}),
            )
        };
        let overloaded = json!({"error":{"type":"overloaded_error","message":"busy"}}).to_string();
        let (result, requests) = play(
            vec![
                (529, overloaded),
                (
                    200,
                    stream(
                        &[
                            json!({"type":"thinking","thinking":"","signature":"sig"}),
                            json!({"type":"text","text":"Looking"}),
                            tool("a", "run_command", json!({"command":"ls ö"})),
                            tool("b", "run_command", json!({"command":"pwd"})),
                        ],
                        "tool_use",
                    ),
                ),
                (
                    200,
                    stream(&[json!({"type":"text","text":"Done."})], "end_turn"),
                ),
                (200, stream(&[done("c")], "tool_use")),
                (200, stream(&[done("d")], "tool_use")),
            ],
            &mut host,
            None,
        )
        .await;
        assert_eq!(
            result,
            Ok(Outcome {
                summary: "Fixed".into(),
                changed: true,
                tokens: 600
            })
        );
        assert_eq!(host.lines, ["ls ö", "pwd"]);
        assert_eq!(host.notes, ["Looking", "Done."]);
        assert_eq!(requests.len(), 5);
        for pair in requests[1..].windows(2) {
            let (old, new) = (
                pair[0]["messages"].as_array().unwrap(),
                pair[1]["messages"].as_array().unwrap(),
            );
            assert!(new.starts_with(old), "Earlier turns must never change");
        }
        let turn = &requests[2]["messages"];
        assert_eq!(turn[1]["content"][0]["signature"], "sig");
        assert_eq!(turn[2]["content"].as_array().unwrap().len(), 2);
        let refused = &requests[4]["messages"][6]["content"][0];
        assert_eq!(
            (
                refused["is_error"].as_bool(),
                refused["tool_use_id"].as_str()
            ),
            (Some(true), Some("c"))
        );
    }
    #[tokio::test]
    async fn summary_replaces_history_and_cut_off_calls_never_run() {
        let mut host = Host::default();
        let (result, requests) = play(
            vec![
                (
                    200,
                    stream(
                        &[tool("a", "run_command", json!({"command":"rm -rf build"}))],
                        "max_tokens",
                    ),
                ),
                (
                    200,
                    stream(
                        &[
                            json!({"type":"compaction","content":"So far"}),
                            tool("b", "run_command", json!({"command":"ls"})),
                        ],
                        "tool_use",
                    ),
                ),
                (
                    200,
                    stream(
                        &[tool(
                            "c",
                            "submit_change",
                            json!({"summary":"Not needed","changed":false}),
                        )],
                        "tool_use",
                    ),
                ),
            ],
            &mut host,
            None,
        )
        .await;
        assert!(!result.unwrap().changed);
        assert_eq!(host.lines, ["ls"]);
        let last = requests[2]["messages"].as_array().unwrap();
        assert_eq!(last.len(), 2);
        assert_eq!(last[0]["content"][0]["content"], "So far");
    }
    #[tokio::test]
    async fn stops_on_refusal_limits_silence_and_invalid_requests() {
        let run = || {
            stream(
                &[tool("a", "run_command", json!({"command":"ls"}))],
                "tool_use",
            )
        };
        let talk = || {
            (
                200,
                stream(&[json!({"type":"text","text":"Hm"})], "end_turn"),
            )
        };
        let invalid =
            json!({"error":{"type":"invalid_request_error","message":"unknown model"}}).to_string();
        for (replies, tokens, expected) in [
            (vec![(200, stream(&[], "refusal"))], None, "declined"),
            (
                vec![(200, run()), (200, run())],
                Some(200),
                "200 model tokens",
            ),
            (
                vec![talk(), talk(), talk(), talk()],
                None,
                "without submitting",
            ),
            (vec![(400, invalid)], None, "unknown model"),
        ] {
            let (result, _) = play(replies, &mut Host::default(), tokens).await;
            let error = result.unwrap_err();
            assert!(error.contains(expected), "{error}");
        }
    }
}
