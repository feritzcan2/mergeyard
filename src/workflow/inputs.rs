use super::{
    Flow, Step, StepKind,
    outputs::{self, Data, Schema},
};
use crate::store::Store;
use rusqlite::OptionalExtension;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

impl Flow {
    // Removing a required source must cut every route to the consumer,
    // including the second trigger and bounded retry edges.
    pub(crate) fn bypasses(&self, source: &str, target: &str) -> bool {
        // A message may be skipped, and then it leaves nothing to read.
        if self
            .find(source)
            .is_some_and(|s| s.kind == StepKind::Notify)
        {
            return true;
        }
        if self.steps.iter().any(|s| s.kind == StepKind::Parallel) {
            return self.parallel_bypasses(source, target);
        }
        self.reachable(self.entries(), Some(source))
            .contains(target)
    }
    pub(super) fn valid_inputs(&self) -> bool {
        self.steps.iter().all(|s| {
            if s.inputs.is_empty() {
                return true;
            }
            let mut seen = HashSet::new();
            (s.is_agent() || s.addresses_people())
                && !self.settled_in_conversation(&s.id)
                && s.inputs.len() <= 8
                && s.inputs.iter().all(|id| {
                    id != &s.id
                        && seen.insert(id)
                        && self
                            .find(id)
                            .is_some_and(|from| !s.addresses_people() || from.reports())
                        && !self.bypasses(id, &s.id)
                })
        })
    }
    /// Whether a message or a question to people can include the result of
    /// this step. One word too many costs little, so every join counts for the
    /// end of a branch.
    pub(crate) fn told(&self, id: &str) -> bool {
        let chosen = |s: &Step| s.addresses_people() && s.inputs.iter().any(|input| input == id);
        if self.steps.iter().any(chosen) {
            return true;
        }
        let Some(agent) = self.find(id).filter(|s| s.is_agent()) else {
            return false;
        };
        let joins = || self.steps.iter().filter_map(|s| s.join.as_deref());
        let mut pending: Vec<&str> = agent.routes().chain(joins()).collect();
        let mut seen = HashSet::new();
        while let Some(step) = pending.pop().and_then(|id| self.find(id)) {
            if !seen.insert(step.id.as_str()) || step.is_agent() {
                continue;
            }
            if step.quotes_last_agent() {
                return true;
            }
            pending.extend(step.routes());
        }
        false
    }
}
impl Step {
    /// Whether people read its text, as a message or as a question.
    pub(crate) fn addresses_people(&self) -> bool {
        matches!(self.kind, StepKind::Notify | StepKind::Approval)
    }
    /// Without chosen results it includes what the agent before it says.
    pub(crate) fn quotes_last_agent(&self) -> bool {
        self.addresses_people() && self.inputs.is_empty() && !self.only_text
    }
    fn is_agent(&self) -> bool {
        matches!(self.kind, StepKind::Read | StepKind::Write)
    }
    /// Whether the step leaves a text of its own.
    fn reports(&self) -> bool {
        matches!(
            self.kind,
            StepKind::Read | StepKind::Write | StepKind::Command
        ) || self.reply.is_some()
    }
}

/// A line as the search for secrets reads it. `Password=<token>` only shows
/// where a person has to put one.
pub(crate) fn without_placeholders(line: &str) -> String {
    let mut clean = String::new();
    let mut rest = line;
    while let Some(at) = rest.find("=<") {
        let (before, after) = rest.split_at(at);
        clean.push_str(before);
        let word = after[2..].split('>').next().unwrap_or_default();
        let plain = |b: u8| b.is_ascii_lowercase() || matches!(b, b' ' | b'-' | b'_');
        let placeholder = (1..=30).contains(&word.len())
            && word.bytes().all(plain)
            && after[2 + word.len()..]
                .strip_prefix('>')
                .is_some_and(|next| !next.starts_with(|c: char| !" ;,&)\"'`".contains(c)));
        if !placeholder {
            clean.push_str("=<");
        }
        rest = &after[2..];
    }
    clean + rest
}
pub(crate) fn redact(mut text: String, secrets: &[String]) -> String {
    for value in secrets {
        text = text.replace(value, "[redacted]")
    }
    let mut output = String::new();
    for (index, line) in text.split('\n').enumerate() {
        let lower = without_placeholders(line).to_ascii_lowercase();
        let hidden = [
            "authorization:",
            "bearer ",
            "password=",
            "pwd=",
            "secret=",
            "accountkey=",
            "sharedaccesssignature",
            "akia",
            "eyj",
            "token=",
            "api_key=",
            "api-key:",
            "private key",
            "github_pat_",
            "ghp_",
            "xoxb-",
            "sk-ant-",
        ]
        .iter()
        .any(|key| lower.contains(key));
        if index > 0 {
            output.push('\n')
        }
        output.push_str(if hidden { "[redacted]" } else { line });
    }
    output
}

/// The part of a result that stands in for a missing message: how a report
/// begins, or how the output of a command ends.
fn gist(text: &str, end: bool) -> String {
    const MOST: usize = 600;
    let text = text.trim();
    let count = text.chars().count();
    if count <= MOST {
        return text.into();
    }
    if end {
        let tail: String = text.chars().skip(count - MOST).collect();
        format!("…{tail}")
    } else {
        let head: String = text.chars().take(MOST).collect();
        format!("{head}…")
    }
}

/// Where people with access to MergeYard read the whole result. The address
/// of a personal server means nothing to anybody else.
fn page(run: i64) -> Option<String> {
    let origin = std::env::var("MERGEYARD_ORIGIN").ok()?;
    origin
        .starts_with("https://")
        .then(|| format!("{origin}/#/runs/local/{run}"))
}

/// The start and the end of a text that is too long for a prompt.
fn excerpt(text: &str) -> Option<String> {
    if text.len() <= 5000 {
        return None;
    }
    // Keep the command and its final failure summary, even for long restores.
    let marker = "\n[truncated]\n";
    let mut head = 1000;
    let mut tail = text.len() - (4000 - marker.len());
    while !text.is_char_boundary(head) {
        head -= 1;
    }
    while !text.is_char_boundary(tail) {
        tail += 1;
    }
    Some(format!("{}{marker}{}", &text[..head], &text[tail..]))
}
pub(crate) fn bounded(text: String, secrets: &[String]) -> (String, bool) {
    let text = redact(text, secrets);
    match excerpt(&text) {
        Some(short) => (short, true),
        None => (text, false),
    }
}

pub(crate) fn input_error(error: rusqlite::Error) -> crate::review::Issue {
    match error {
        rusqlite::Error::QueryReturnedNoRows => (
            "input",
            "A selected step has no completed result in this workflow run. Check Previous results in the workflow.",
        ),
        _ => crate::review::STORAGE,
    }
}

// The chain alone ties its results together. A coding step's push moves the
// revision along for the steps after it.
// A joined history is a DAG. Deduplicate shared ancestors and use the most
// recent occurrence of a step, even when it ran in a nested fork or retry.
// Without a step it finds every run of the chain, the newest first.
const EARLIER: &str = concat!(include_str!("history.sql"),
          "SELECT c.id,b.step,b.answer,coalesce(l.text,r.result,''),o.data,
            (SELECT s.value FROM json_each(w.body,'$.steps') s
             WHERE json_extract(s.value,'$.id')=b.step)
          FROM chain c JOIN runs r ON r.id=c.id JOIN bindings b ON b.run=c.id
          LEFT JOIN step_outputs o ON o.run=c.id LEFT JOIN long_outputs l ON l.run=c.id
          LEFT JOIN workflows w ON w.repo=r.repo AND w.version=b.workflow
          JOIN runs current ON current.id=?1 JOIN bindings root ON root.run=current.id
          WHERE (?2 IS NULL OR b.step=?2) AND b.workflow=root.workflow AND r.repo=current.repo AND r.number=current.number
            AND r.state='Done' AND b.answer IS NOT NULL ORDER BY c.id DESC");

#[derive(serde::Serialize)]
pub(super) struct Earlier {
    #[serde(skip)]
    run: i64,
    step: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    pub answer: bool,
    /// The workflow's own word for this answer.
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    /// What a command step ran. Its output alone does not say it.
    #[serde(skip_serializing_if = "Option::is_none")]
    script: Option<String>,
    text: String,
    truncated: bool,
    /// Where the whole text is, if the prompt does not have it.
    #[serde(skip_serializing_if = "Option::is_none")]
    file: Option<String>,
    #[serde(skip_serializing_if = "Data::is_empty")]
    pub data: Data,
    #[serde(skip)]
    whole: Option<String>,
}

/// Texts that an agent gets as files, by name. The prompt only points to them.
/// A prompt with everything in it would hide what matters for the step.
#[derive(Default)]
pub(crate) struct Files(pub Vec<(String, String)>);

/// What an agent learns from the steps before it.
#[derive(Default)]
pub(crate) struct Evidence {
    /// The results that the step builds on.
    pub chosen: Vec<Value>,
    /// Which other steps did some work, oldest first, and where their results are.
    pub others: Vec<Value>,
    pub files: Files,
}

fn file(run: i64) -> String {
    format!("result-{run}.txt")
}
fn definition(row: &rusqlite::Row) -> rusqlite::Result<Option<Step>> {
    row.get::<_, Option<String>>(5)?
        .map(|body| serde_json::from_str(&body).map_err(|_| rusqlite::Error::InvalidQuery))
        .transpose()
}
fn label(step: Option<&Step>, answer: bool) -> Option<String> {
    let labels = step?.labels.as_ref()?;
    Some(if answer { &labels.yes } else { &labels.no }.clone())
}

impl Store {
    // All uses of a given source read the same nearest completed attempt.
    // Validate after LIMIT 1: a missing field must never fall back to an older run.
    pub(super) fn earlier_results<'a>(
        &self,
        id: i64,
        sources: impl Iterator<Item = &'a str>,
    ) -> rusqlite::Result<HashMap<&'a str, Earlier>> {
        let mut sources = sources.peekable();
        if sources.peek().is_none() {
            return Ok(HashMap::new());
        }
        let secrets = crate::connections::secrets();
        self.read(|db| Self::earlier_results_in(db, id, sources, &secrets))
    }

    fn earlier_results_in<'a>(
        db: &rusqlite::Connection,
        id: i64,
        sources: impl Iterator<Item = &'a str>,
        secrets: &[String],
    ) -> rusqlite::Result<HashMap<&'a str, Earlier>> {
        let mut results = HashMap::new();
        let mut query = db.prepare(EARLIER)?;
        for source in sources {
            if results.contains_key(source) {
                continue;
            }
            let earlier = query.query_row(rusqlite::params![id, source], |row| {
                let mut data: Data = serde_json::from_str(
                    row.get::<_, Option<String>>(4)?.as_deref().unwrap_or("{}"),
                )
                .map_err(|_| rusqlite::Error::QueryReturnedNoRows)?;
                let step = definition(row)?;
                let none = Schema::new();
                // Somebody who declines gives no other answer.
                let declined = !row.get::<_, bool>(2)?;
                let schema = step
                    .as_ref()
                    .filter(|s| !(declined && s.reply.is_some()))
                    .map_or(&none, |s| s.schema());
                if !outputs::validate(schema, &mut data, secrets) {
                    return Err(rusqlite::Error::QueryReturnedNoRows);
                }
                let (run, answer) = (row.get(0)?, row.get(2)?);
                let text = redact(row.get(3)?, secrets);
                let (text, whole) = match excerpt(&text) {
                    Some(short) => (short, Some(text)),
                    None => (text, None),
                };
                Ok(Earlier {
                    run,
                    step: source.into(),
                    name: step.as_ref().map(|s| s.name.clone()),
                    answer,
                    label: label(step.as_ref(), answer),
                    script: step
                        .filter(|s| s.kind == StepKind::Command)
                        .map(|s| redact(s.instructions, secrets)),
                    text,
                    truncated: whole.is_some(),
                    file: whole.is_some().then(|| file(run)),
                    data,
                    whole,
                })
            })?;
            results.insert(source, earlier);
        }
        Ok(results)
    }

    /// The steps of the chain that did some work and are not in the prompt
    /// already. A condition, a wait or a plain approval has nothing to read.
    fn others_in(
        db: &rusqlite::Connection,
        id: i64,
        known: &[i64],
        secrets: &[String],
        files: &mut Files,
    ) -> rusqlite::Result<Vec<Value>> {
        let mut query = db.prepare(EARLIER)?;
        let mut rows = query.query(rusqlite::params![id, None::<String>])?;
        let mut others = Vec::new();
        while let Some(row) = rows.next()? {
            let run = row.get(0)?;
            let Some(step) = definition(row)?.filter(Step::reports) else {
                continue;
            };
            let text: String = row.get(3)?;
            if known.contains(&run) || text.trim().is_empty() {
                continue;
            }
            let answer = row.get(2)?;
            let mut other = json!({"run":run,"name":step.name,"answer":answer,"file":file(run)});
            if let Some(label) = label(Some(&step), answer) {
                other["label"] = json!(label);
            }
            others.push(other);
            files.0.push((file(run), redact(text, secrets)));
        }
        others.reverse();
        Ok(others)
    }

    /// Whether the agent of this run also writes a message for people.
    pub(crate) fn told(&self, id: i64) -> rusqlite::Result<bool> {
        let found = self.read(|db| {
            db.query_row(
                "SELECT w.body,b.step FROM bindings b JOIN runs r ON r.id=b.run
                 JOIN workflows w ON w.repo=r.repo AND w.version=b.workflow WHERE b.run=?",
                [id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
        })?;
        Ok(match found {
            Some((body, step)) => super::decode(body)?.told(&step),
            None => false,
        })
    }

    /// The text of a message or a question: its own words, and then what the
    /// steps that it includes tell people.
    pub(crate) fn words_in(
        db: &rusqlite::Connection,
        id: i64,
        step: &Step,
    ) -> rusqlite::Result<String> {
        let mut parts = Self::news_in(db, id, step)?;
        parts.insert(0, step.instructions.trim().to_owned());
        parts.retain(|part| !part.is_empty());
        Ok(parts.join("\n\n"))
    }

    /// A trial outside a workflow has no results.
    fn news_in(db: &rusqlite::Connection, id: i64, step: &Step) -> rusqlite::Result<Vec<String>> {
        let chained = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM automatic WHERE run=?)",
            [id],
            |r| r.get::<_, bool>(0),
        )?;
        if !chained {
            return Ok(Vec::new());
        }
        let sources = if step.quotes_last_agent() {
            Self::last_agents_in(db, id, step)?
        } else {
            step.inputs.clone()
        };
        let secrets = crate::connections::secrets();
        let names = sources.iter().map(String::as_str);
        let mut results = Self::earlier_results_in(db, id, names, &secrets)?;
        let mut news = Vec::new();
        for source in &sources {
            let Some(result) = results.remove(source.as_str()) else {
                continue;
            };
            let said = db
                .query_row(
                    "SELECT text FROM step_messages WHERE run=?",
                    [result.run],
                    |r| r.get::<_, String>(0),
                )
                .optional()?;
            let command = result.script.is_some();
            let mut text = match said {
                Some(text) => redact(text, &secrets),
                None => gist(result.whole.as_deref().unwrap_or(&result.text), command),
            };
            if let Some(page) = page(result.run) {
                text += &format!("\nFull report: {page}");
            }
            // The words of one agent speak for themselves.
            if !command && sources.len() == 1 {
                news.push(text.trim().to_owned());
                continue;
            }
            let mut title = result.name.unwrap_or(result.step);
            if let Some(label) = result.label {
                title += &format!(" · {label}");
            }
            news.push(format!("{title}\n{text}").trim_end().to_owned());
        }
        Ok(news)
    }

    /// The agents that worked last on the way to this run. Behind parallel
    /// branches that is one of each branch, the first branch first.
    fn last_agents_in(
        db: &rusqlite::Connection,
        id: i64,
        step: &Step,
    ) -> rusqlite::Result<Vec<String>> {
        // The thread of a request has a posted report already.
        let thread = step.recipient.is_none();
        let mut before = db.prepare(
            "WITH p(run) AS (SELECT parent FROM bindings WHERE run=?1 AND parent IS NOT NULL),
               tips(run) AS (SELECT b.tip FROM p JOIN parallel_branches b ON b.fork=p.run WHERE b.tip<?1)
             SELECT run FROM tips
             UNION SELECT run FROM p WHERE NOT EXISTS(SELECT 1 FROM tips)
             UNION SELECT fork FROM parallel_branches WHERE root=?1",
        )?;
        let mut look = db.prepare(
            "SELECT b.step,s.value->>'type',r.state='Done' AND b.answer IS NOT NULL,
               EXISTS(SELECT 1 FROM request_notes WHERE run=r.id AND kind='review')
             FROM runs r JOIN bindings b ON b.run=r.id JOIN workflows w ON w.repo=r.repo AND w.version=b.workflow
               JOIN json_each(w.body,'$.steps') s ON s.value->>'id'=b.step WHERE r.id=?",
        )?;
        let mut seen = HashSet::new();
        let mut found = std::collections::BTreeMap::new();
        let mut pending = vec![id];
        while let Some(run) = pending.pop() {
            if !seen.insert(run) {
                continue;
            }
            if run != id {
                let at = look
                    .query_row([run], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, bool>(2)?,
                            r.get::<_, bool>(3)?,
                        ))
                    })
                    .optional()?;
                if let Some((name, kind, true, posted)) = at
                    && matches!(kind.as_str(), "read" | "write")
                {
                    if !(thread && posted) {
                        found.insert(run, name);
                    }
                    continue;
                }
            }
            for next in before.query_map([run], |r| r.get(0))? {
                pending.push(next?);
            }
        }
        let mut names: Vec<String> = Vec::new();
        for name in found.into_values() {
            if !names.contains(&name) {
                names.push(name);
            }
        }
        Ok(names)
    }

    pub(crate) fn inputs(&self, id: i64, step: &Step) -> rusqlite::Result<Evidence> {
        let mut sources = step.inputs.clone();
        // A coding agent always learns why the previous step answered No.
        if step.kind == super::StepKind::Write {
            let failed = self.read(|db| {
                db.query_row(
                    "SELECT p.step FROM bindings b JOIN bindings p ON p.run=b.parent
                     WHERE b.run=? AND p.answer=0 AND p.workflow=b.workflow",
                    [id],
                    |r| r.get::<_, String>(0),
                )
                .optional()
            })?;
            sources.extend(failed.filter(|s| !step.inputs.contains(s)));
        }
        let secrets = crate::connections::secrets();
        self.read(|db| {
            let trial = db.query_row(
                "SELECT NOT EXISTS(SELECT 1 FROM automatic WHERE run=?1)",
                [id],
                |r| r.get::<_, bool>(0),
            )?;
            let mut evidence = Evidence::default();
            if trial {
                let missing = |step| json!({"step":step,"unavailable":"standalone trial"});
                evidence.chosen = sources.iter().map(missing).collect();
                return Ok(evidence);
            }
            let names = sources.iter().map(String::as_str);
            let mut results = Self::earlier_results_in(db, id, names, &secrets)?;
            let mut known = Vec::new();
            for source in &sources {
                let Some(result) = results.remove(source.as_str()) else {
                    continue;
                };
                evidence.chosen.push(json!(result));
                known.push(result.run);
                if let Some(whole) = result.whole {
                    evidence.files.0.push((file(result.run), whole));
                }
            }
            evidence.others = Self::others_in(db, id, &known, &secrets, &mut evidence.files)?;
            Ok(evidence)
        })
    }
}
#[cfg(test)]
mod tests {
    #[test]
    fn redact_before_clipping() {
        let (text, cut) = super::bounded(
            format!(
                "Started\nsecret-value\nAuthorization: Bearer abc\n{}\nPassword=bad\nAccountKey=key\nFailed at line 42",
                "界".repeat(3000)
            ),
            &["secret-value".into()],
        );
        assert!(text.starts_with("Started\n[redacted]\n[redacted]"));
        assert!(text.contains("\n[truncated]\n"));
        assert!(text.ends_with("[redacted]\n[redacted]\nFailed at line 42"));
        assert!(
            cut && text.len() <= 5000 && !text.contains("secret-value") && !text.contains("abc")
        );
    }

    #[test]
    fn a_placeholder_is_no_secret() {
        let shown = |text: &str| super::redact(text.into(), &[]) == text;
        assert!(shown("Value: Username=me;Password=<token>;Types=Basic"));
        assert!(shown("api_key=<your key>"));
        for text in [
            "Password=<token>real",
            "Password=<Token1>",
            "Password=<token>;token=real",
            "Password=<token",
            "Password=<>",
        ] {
            assert!(!shown(text), "{text}");
        }
    }

    #[test]
    fn a_message_has_the_words_for_people_or_else_a_part_of_the_result() {
        let db =
            crate::store::Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        db.0.lock().unwrap().execute_batch(r#"
            INSERT INTO projects(repo) VALUES('org/a');
            INSERT INTO workflows(repo,version,body) VALUES('org/a',1,
                '{"entry":"review","steps":[
                  {"id":"review","type":"read","name":"Review","labels":{"yes":"Clean","no":"Bugs"},"yes":"tests","no":"tests"},
                  {"id":"tests","type":"command","name":"Tests","instructions":"npm test","yes":"tell","no":"tell"},
                  {"id":"tell","type":"notify","name":"Tell","instructions":"","inputs":["review"]}]}');
            INSERT INTO runs(id,repo,number,request,state,sha,result) VALUES
                (1,'org/a',3,'a','Done','abc','The long report.'), (2,'org/a',3,'b','Done','abc','all output'),
                (3,'org/a',3,'c','Reviewing','abc',NULL);
            INSERT INTO bindings VALUES(1,1,NULL,'review',0),(2,1,1,'tests',1),(3,1,2,'tell',NULL);
            INSERT INTO automatic VALUES(3,'base',1,0);
        "#).unwrap();
        let sql = |text: &str| db.0.lock().unwrap().execute_batch(text).unwrap();
        assert!(db.told(1).unwrap() && !db.told(2).unwrap());
        let news = |step: &super::Step| {
            crate::store::Store::news_in(&db.0.lock().unwrap(), 3, step).unwrap()
        };
        let mut step = db.step(3).unwrap().unwrap();
        assert_eq!(news(&step), ["The long report."]);
        sql("INSERT INTO step_messages VALUES(1,'Two bugs.')");
        assert_eq!(news(&step), ["Two bugs."]);
        step.inputs.push("tests".into());
        assert_eq!(
            news(&step),
            ["Review · Bugs\nTwo bugs.", "Tests\nall output"]
        );
        // Without a choice it is the last agent, and not the command.
        step.inputs.clear();
        assert_eq!(news(&step), ["Two bugs."]);
        step.only_text = true;
        assert!(news(&step).is_empty());
        step.only_text = false;
        // A trial of the step alone has nothing before it.
        sql("DELETE FROM automatic");
        assert!(news(&step).is_empty());

        let long = format!("start{}end", "é".repeat(700));
        let (head, tail) = (super::gist(&long, false), super::gist(&long, true));
        assert!(head.starts_with("start") && head.ends_with("é…"));
        assert!(tail.starts_with("…é") && tail.ends_with("end"));
    }

    #[test]
    fn an_empty_result_keeps_its_answer_after_a_push_but_another_pull_request_is_no_evidence() {
        let db =
            crate::store::Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        db.0.lock().unwrap().execute_batch("
         INSERT INTO projects(repo) VALUES('org/a');
         INSERT INTO runs(id,repo,number,request,state,sha) VALUES (1,'org/a',3,'first','Done','abc'), (2,'org/a',3,'next','Preparing','abc');
         INSERT INTO bindings VALUES(1,1,NULL,'a',0),(2,1,1,'b',NULL);
         INSERT INTO automatic VALUES(2,'base',1,0);").unwrap();
        let step = serde_json::from_str(r#"{"id":"b","type":"read","name":"read","inputs":["a"]}"#)
            .unwrap();
        let outputs = db.inputs(2, &step).unwrap().chosen;
        assert_eq!(outputs[0]["text"], "");
        assert_eq!(outputs[0]["answer"], false);
        db.0.lock()
            .unwrap()
            .execute("UPDATE runs SET sha='def' WHERE id=2", [])
            .unwrap();
        assert_eq!(db.inputs(2, &step).unwrap().chosen[0]["answer"], false);
        db.0.lock()
            .unwrap()
            .execute("UPDATE runs SET number=4 WHERE id=2", [])
            .unwrap();
        assert_eq!(
            super::input_error(db.inputs(2, &step).err().unwrap()).0,
            "input"
        );
    }

    #[test]
    fn missing_data_in_latest_attempt_does_not_resurrect_a_previous_value() {
        let db =
            crate::store::Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        db.0.lock().unwrap().execute_batch(r#"
            INSERT INTO projects(repo) VALUES('org/a');
            INSERT INTO workflows(repo,version,body) VALUES('org/a',1,
                '{"entry":"a","steps":[{"id":"a","type":"read","name":"Measure","outputs":{"x":"number"}},{"id":"b","type":"read","name":"Use","inputs":["a"]}]}');
            INSERT INTO runs(id,repo,number,request,state,sha) VALUES
                (1,'org/a',3,'earlier','Done','abc'), (2,'org/a',3,'latest','Done','abc'),
                (3,'org/a',3,'next','Preparing','abc');
            INSERT INTO bindings VALUES(1,1,NULL,'a',1),(2,1,1,'a',0),(3,1,2,'b',NULL);
            INSERT INTO automatic VALUES(3,'base',1,0);
            INSERT INTO step_outputs VALUES(1,'{"x":4}');
        "#).unwrap();
        let step = db.step(3).unwrap().unwrap();
        assert_eq!(
            super::input_error(db.inputs(3, &step).err().unwrap()).0,
            "input"
        );
        db.0.lock()
            .unwrap()
            .execute(r#"INSERT INTO step_outputs VALUES(2,'{"x":7}')"#, [])
            .unwrap();
        let result = db.inputs(3, &step).unwrap().chosen;
        assert_eq!(result[0]["data"]["x"], 7);
        assert_eq!(result[0]["answer"], false);
        assert_eq!(db.snapshot(None).unwrap()["runs"][1]["data"]["x"], 7);
        assert!(db.snapshot(Some(&["org/a".into()])).unwrap()["runs"][1]["data"].is_null());
    }

    /// The case of a failed test whose error is in the middle of a long output.
    #[test]
    fn a_fix_can_read_the_whole_output_and_only_sees_where_the_other_results_are() {
        let db =
            crate::store::Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        let sql = |text: &str| db.0.lock().unwrap().execute_batch(text).unwrap();
        sql(r#"
            INSERT INTO projects(repo) VALUES('org/a');
            INSERT INTO workflows(repo,version,body) VALUES('org/a',1,
                '{"entry":"review","steps":[
                  {"id":"review","type":"read","name":"Review","labels":{"yes":"Clean","no":"Bugs"}},
                  {"id":"gate","type":"approval","name":"Go on?","instructions":"Go on?"},
                  {"id":"tests","type":"command","name":"Tests","instructions":"npm test"},
                  {"id":"fix","type":"write","name":"Fix","instructions":"Fix it."}]}');
            INSERT INTO runs(id,repo,number,request,state,sha,result) VALUES
                (1,'org/a',3,'a','Done','abc','Looks fine.'), (2,'org/a',3,'b','Done','abc','Approved.'),
                (3,'org/a',3,'c','Done','abc','first attempt'), (4,'org/a',3,'d','Done','abc','fixed one'),
                (5,'org/a',3,'e','Done','abc','only the end'), (6,'org/a',3,'f','Preparing','abc',NULL);
            INSERT INTO bindings VALUES(1,1,NULL,'review',1),(2,1,1,'gate',1),(3,1,2,'tests',0),
                (4,1,3,'fix',1),(5,1,4,'tests',0),(6,1,5,'fix',NULL);
            INSERT INTO automatic VALUES(6,'base',1,0);
        "#);
        let all = format!(
            "{}not ok 29\n{}",
            "ok\n".repeat(20_000),
            "ok\n".repeat(9_000)
        );
        db.0.lock()
            .unwrap()
            .execute("INSERT INTO long_outputs VALUES(5,?)", [&all])
            .unwrap();
        let step = db.step(6).unwrap().unwrap();
        let found = db.inputs(6, &step).unwrap();
        assert_eq!(found.chosen.len(), 1);
        let failed = &found.chosen[0];
        assert_eq!(failed["name"], "Tests");
        assert_eq!(failed["script"], "npm test");
        assert_eq!(failed["truncated"], true);
        assert_eq!(failed["file"], "result-5.txt");
        let text = failed["text"].as_str().unwrap();
        assert!(text.len() <= 5000 && !text.contains("not ok"));
        // The rest is a list of names. An approval has nothing to read.
        assert_eq!(
            serde_json::json!(found.others),
            serde_json::json!([
                {"run":1,"name":"Review","answer":true,"label":"Clean","file":"result-1.txt"},
                {"run":3,"name":"Tests","answer":false,"file":"result-3.txt"},
                {"run":4,"name":"Fix","answer":true,"file":"result-4.txt"}
            ])
        );
        let file = |name: &str| {
            let mut files = found.files.0.iter();
            files
                .find(|(n, _)| n == name)
                .map(|(_, text)| text.as_str())
        };
        assert_eq!(file("result-5.txt"), Some(all.as_str()));
        assert_eq!(file("result-3.txt"), Some("first attempt"));
        assert_eq!(found.files.0.len(), 4);
    }
}
