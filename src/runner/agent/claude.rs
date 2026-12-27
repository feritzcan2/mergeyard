//! One conversation with the Claude Code installed on the job's computer. It
//! has all of its own tools and the sign-in of that computer's user.
use super::{Record, cut};
use crate::{
    agents::Runtime,
    computers::{Op, Reply, Turn, folder},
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
    of: Record,
    /// The folder it works in.
    key: &'a str,
    commands: u32,
    calls: HashMap<String, i64>,
    limit: Option<u64>,
    used: u64,
    result: Option<Value>,
}
impl<'a> Log<'a> {
    pub fn new(db: &'a Store, of: Record, key: &'a str) -> Self {
        Self {
            db,
            of,
            key,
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
            ]
            .iter()
            .find_map(|key| input[*key].as_str())
            .unwrap_or_default();
            let home = format!("/{}/source/", self.key);
            let detail = detail
                .split_once(&home)
                .map_or(detail, |(_, inside)| inside);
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
        let hint = if matches!(result["api_error_status"].as_u64(), Some(401 | 403))
            || summary.contains("/login")
        {
            format!(" Run claude on {computer} and sign in.")
        } else {
            String::new()
        };
        return Err(format!(
            "Claude Code could not finish. {}{hint}",
            cut(summary, 1000)
        ));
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
            ..Log::new(self.db, Record::Run(id), &self.task.key)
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
        let reply = self
            .task
            .call(op, Vec::new(), &mut |line| log.line(line))
            .await?;
        self.commands = log.commands;
        if log.result.is_none() && reply.code == folder::TIMEOUT {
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
}
