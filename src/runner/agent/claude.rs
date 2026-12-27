//! One conversation with the Claude Code of the job's computer. It has
//! all of its own tools and is signed in there.
use super::{Record, cut};
use crate::{
    agents::Runtime,
    computers::{self, Op, Reply, TIMEOUT, Turn},
    runner::Task,
    store::Store,
};
use serde_json::Value;
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

/// Records what Claude Code reports while it works.
pub(in crate::runner) struct Log<'a> {
    db: &'a Store,
    of: Record<'a>,
    /// The folder it works in, as Claude Code reports it first. Empty for the
    /// root folder.
    home: Option<String>,
    commands: u32,
    calls: HashMap<String, i64>,
    limit: Option<u64>,
    used: u64,
    result: Option<Value>,
}
impl<'a> Log<'a> {
    pub fn new(db: &'a Store, of: Record<'a>) -> Self {
        Self {
            db,
            of,
            home: None,
            commands: 0,
            calls: HashMap::new(),
            limit: None,
            used: 0,
            result: None,
        }
    }
    pub fn line(&mut self, line: &str) -> Result<(), String> {
        let Ok(event) = serde_json::from_str::<Value>(line) else {
            return Ok(());
        };
        let parts = event["message"]["content"].as_array();
        match event["type"].as_str().unwrap_or_default() {
            "system" => {
                let cwd = event["cwd"].as_str().filter(|cwd| !cwd.is_empty());
                if let (None, Some(cwd)) = (&self.home, cwd) {
                    self.home = Some(cwd.trim_end_matches('/').into());
                }
            }
            "assistant" => {
                for part in parts.into_iter().flatten() {
                    match part["type"].as_str().unwrap_or_default() {
                        "text" => {
                            let text = part["text"].as_str().unwrap_or_default().trim();
                            if !text.is_empty() {
                                let row = self.db.log_start(self.of, "note", text)?;
                                self.db.log_end(self.of, row, "", true)?;
                            }
                        }
                        "tool_use" => self.started(part)?,
                        _ => {}
                    }
                }
            }
            "user" => {
                for part in parts.into_iter().flatten() {
                    if part["type"] == "tool_result"
                        && let Some(id) = part["tool_use_id"].as_str()
                        && let Some(row) = self.calls.remove(id)
                    {
                        let ok = part["is_error"] != true;
                        self.db.log_end(self.of, row, &text(&part["content"]), ok)?;
                    }
                }
            }
            "stream_event" if event["event"]["type"] == "message_delta" => {
                self.used += tokens(&event["event"]["usage"], "input_tokens", "output_tokens")
                    + event["event"]["usage"]["cache_creation_input_tokens"]
                        .as_u64()
                        .unwrap_or_default();
                if let Some(max) = self.limit.filter(|max| self.used >= *max) {
                    return Err(format!(
                        "The agent reached its limit of {max} model tokens without finishing."
                    ));
                }
            }
            "result" => self.result = Some(event),
            _ => {}
        }
        Ok(())
    }
    fn started(&mut self, part: &Value) -> Result<(), String> {
        let input = &part["input"];
        let name = part["name"].as_str().unwrap_or("Tool");
        let (kind, title) = if let ("Bash", Some(command)) = (name, input["command"].as_str()) {
            self.commands += 1;
            if let Record::Run(run) = self.of {
                // Everyone can see this line. The command itself is for administrators.
                self.db
                    .progress(run, &format!("Agent · command {}", self.commands))?;
            }
            ("command", command.to_owned())
        } else {
            let detail = [
                "file_path",
                "pattern",
                "query",
                "url",
                "description",
                "path",
                "view",
            ]
            .iter()
            .find_map(|key| input[*key].as_str())
            .unwrap_or_default();
            let home = self.home.as_deref().filter(|home| !home.is_empty());
            let detail = home
                .and_then(|home| detail.strip_prefix(home)?.strip_prefix('/'))
                .unwrap_or(detail);
            let name = name.strip_prefix("mcp__mergeyard__").unwrap_or(name);
            ("tool", format!("{name} {detail}"))
        };
        let row = self.db.log_start(self.of, kind, title.trim())?;
        if let Some(id) = part["id"].as_str() {
            self.calls.insert(id.into(), row);
        }
        Ok(())
    }
}
fn text(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|p| p["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}
fn tokens(usage: &Value, input: &str, output: &str) -> u64 {
    [input, output]
        .iter()
        .filter_map(|key| usage[*key].as_u64())
        .sum()
}
/// The whole session, including subagents. Text from the prompt cache is left out.
fn total(result: &Value) -> u64 {
    result["modelUsage"]
        .as_object()
        .into_iter()
        .flat_map(|models| models.values())
        .map(|m| {
            tokens(m, "inputTokens", "outputTokens")
                + m["cacheCreationInputTokens"].as_u64().unwrap_or_default()
        })
        .sum()
}

/// The closing message, or why there is none.
pub(in crate::runner) fn closing(
    result: Option<&Value>,
    reply: &Reply,
    computer: &str,
) -> Result<String, String> {
    let Some(result) = result else {
        return Err(format!(
            "Claude Code stopped unexpectedly with status {} on {computer}. {}",
            reply.code,
            cut(reply.out.trim(), 600)
        ));
    };
    let summary = result["result"].as_str().unwrap_or_default().trim();
    if result["is_error"] != false || result["subtype"] != "success" {
        // Earlier programs send no advice.
        let advice = if reply.advice.is_empty() && computers::signed_out(result) {
            "Claude Code is not signed in where this job runs."
        } else {
            &reply.advice
        };
        let text = format!(
            "Claude Code could not finish on {computer}. {} {advice}",
            cut(summary, 1000),
        );
        return Err(text.trim_end().into());
    }
    Ok(summary.to_owned())
}

pub(in crate::runner) struct Talk<'a> {
    db: &'a Store,
    task: &'a Task,
    runtime: Runtime,
    system: String,
    /// The most model tokens this conversation may use.
    limit: Option<u64>,
    end: Instant,
    session: String,
    started: bool,
    pub commands: u32,
    pub used: u64,
}
impl<'a> Talk<'a> {
    pub fn new(
        db: &'a Store,
        task: &'a Task,
        runtime: Runtime,
        system: String,
        limit: Option<u64>,
        time: Duration,
    ) -> Self {
        Self {
            db,
            task,
            runtime,
            system,
            limit,
            end: Instant::now() + time,
            session: uuid::Uuid::new_v4().to_string(),
            started: false,
            commands: 0,
            used: 0,
        }
    }
    /// Let the agent work until it finishes. Returns its closing message.
    pub async fn say(&mut self, prompt: &str) -> Result<String, String> {
        const OUT_OF_TIME: &str = "The agent reached its time limit without finishing. Raise the limit on this step or make the task smaller.";
        let id = self.task.job.id;
        let seconds = self.end.saturating_duration_since(Instant::now()).as_secs();
        if seconds == 0 {
            return Err(OUT_OF_TIME.into());
        }
        self.db
            .progress(id, &format!("Claude Code is working on {}", self.task.name))?;
        let mut log = Log {
            commands: self.commands,
            limit: self.limit,
            used: self.used,
            ..Log::new(self.db, Record::Run(id))
        };
        let turn = Turn {
            model: self.runtime.model.clone(),
            effort: self.runtime.effort,
            system: self.system.clone(),
            prompt: prompt.into(),
            session: self.session.clone(),
            resume: self.started,
            seconds,
            partial: self.limit.is_some(),
            tools: String::new(),
        };
        self.started = true;
        let op = Op::Claude {
            key: self.task.key.clone(),
            turn,
        };
        let reply = self.task.call(op, &mut |line| log.line(line)).await?;
        self.commands = log.commands;
        if log.result.is_none() && reply.code == TIMEOUT {
            return Err(OUT_OF_TIME.into());
        }
        if let Some(result) = &log.result {
            // A continued session reports everything since its start.
            self.used = self.used.max(total(result));
        }
        closing(log.result.as_ref(), &reply, &self.task.name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn counts_every_model_without_cache_reads() {
        let result = json!({"modelUsage":{
            "a":{"inputTokens":1,"outputTokens":2,"cacheCreationInputTokens":3,"cacheReadInputTokens":900},
            "b":{"inputTokens":10,"outputTokens":20}}});
        assert_eq!(total(&result), 36);
    }

    /// The titles of the activity after these events, each a read of a file.
    fn titles(events: &[Value]) -> Vec<String> {
        let store = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        store
            .0
            .lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO projects(repo) VALUES('org/a');
                 INSERT INTO runs(id,repo,number,request,state) VALUES(1,'org/a',1,'one','Queued');",
            )
            .unwrap();
        let mut log = Log::new(&store, Record::Run(1));
        for event in events {
            log.line(&event.to_string()).unwrap();
        }
        let db = store.0.lock().unwrap();
        let mut rows = db
            .prepare("SELECT title FROM agent_activity ORDER BY rowid")
            .unwrap();
        rows.query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }
    fn starts(cwd: &str) -> Value {
        json!({"type":"system","subtype":"init","cwd":cwd})
    }
    fn reads(path: &str) -> Value {
        json!({"type":"assistant","message":{"content":[
            {"type":"tool_use","id":path,"name":"Read","input":{"file_path":path}}]}})
    }

    #[test]
    fn paths_are_shortened_by_the_first_folder_only() {
        let seen = titles(&[
            json!({"type":"system","subtype":"hook"}),
            starts(""),
            reads("/etc/hosts"),
            starts("/workspace/"),
            reads("/workspace/a.js"),
            starts("/workspace/packages"),
            reads("/workspace/packages/b.js"),
            reads("/workspace-two/c.js"),
        ]);
        assert_eq!(
            seen,
            [
                "Read /etc/hosts",
                "Read a.js",
                "Read packages/b.js",
                "Read /workspace-two/c.js"
            ]
        );
        assert_eq!(
            titles(&[starts("/"), starts("/etc"), reads("/etc/hosts")]),
            ["Read /etc/hosts"]
        );
    }

    #[test]
    fn a_refused_sign_in_says_what_to_do() {
        let refused = json!({"type":"result","subtype":"success","is_error":true,
            "api_error_status":401,"result":"Invalid key."});
        let mut reply = Reply::default();
        assert_eq!(
            closing(Some(&refused), &reply, "Desk").unwrap_err(),
            "Claude Code could not finish on Desk. Invalid key. Claude Code is not signed in where this job runs."
        );
        reply.advice = "Do this.".into();
        assert_eq!(
            closing(Some(&refused), &reply, "Desk").unwrap_err(),
            "Claude Code could not finish on Desk. Invalid key. Do this."
        );
        let busy = json!({"type":"result","subtype":"success","is_error":true,
            "api_error_status":529,"result":"Overloaded."});
        assert_eq!(
            closing(Some(&busy), &Reply::default(), "Desk").unwrap_err(),
            "Claude Code could not finish on Desk. Overloaded."
        );
        let done = json!({"type":"result","subtype":"success","is_error":false,
            "result":"I fixed /login"});
        assert_eq!(
            closing(Some(&done), &reply, "Desk").unwrap(),
            "I fixed /login"
        );
    }
}
