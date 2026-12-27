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
            matches!(s.kind, StepKind::Read | StepKind::Write)
                && s.inputs.len() <= 8
                && s.inputs.iter().all(|id| {
                    id != &s.id
                        && seen.insert(id)
                        && self.find(id).is_some()
                        && !self.bypasses(id, &s.id)
                })
        })
    }
}

pub(crate) fn redact(mut text: String, secrets: &[String]) -> String {
    for value in secrets {
        text = text.replace(value, "[redacted]")
    }
    let mut output = String::new();
    for (index, line) in text.split('\n').enumerate() {
        let lower = line.to_ascii_lowercase();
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

pub(crate) fn bounded(text: String, secrets: &[String]) -> (String, bool) {
    let mut output = redact(text, secrets);
    let cut = output.len() > 5000;
    if cut {
        // Keep the command and its final failure summary, even for long restores.
        let marker = "\n[truncated]\n";
        let mut head = 1000;
        let mut tail = output.len() - (4000 - marker.len());
        while !output.is_char_boundary(head) {
            head -= 1;
        }
        while !output.is_char_boundary(tail) {
            tail += 1;
        }
        output.replace_range(head..tail, marker);
    }
    (output, cut)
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
const EARLIER: &str = concat!(include_str!("history.sql"),
          "SELECT b.answer,coalesce(r.result,''),o.data,
            (SELECT json_extract(s.value,'$.outputs') FROM json_each(w.body,'$.steps') s
             WHERE json_extract(s.value,'$.id')=b.step)
          FROM chain c JOIN runs r ON r.id=c.id JOIN bindings b ON b.run=c.id
          LEFT JOIN step_outputs o ON o.run=c.id
          LEFT JOIN workflows w ON w.repo=r.repo AND w.version=b.workflow
          JOIN runs current ON current.id=?1 JOIN bindings root ON root.run=current.id
          WHERE b.step=?2 AND b.workflow=root.workflow AND r.repo=current.repo AND r.number=current.number
            AND r.state='Done' AND b.answer IS NOT NULL ORDER BY c.id DESC LIMIT 1");

#[derive(serde::Serialize)]
pub(super) struct Earlier<'a> {
    step: &'a str,
    pub answer: bool,
    text: String,
    truncated: bool,
    #[serde(skip_serializing_if = "Data::is_empty")]
    pub data: Data,
}

impl Store {
    // All uses of a given source read the same nearest completed attempt.
    // Validate after LIMIT 1: a missing field must never fall back to an older run.
    pub(super) fn earlier_results<'a>(
        &self,
        id: i64,
        sources: impl Iterator<Item = &'a str>,
    ) -> rusqlite::Result<HashMap<&'a str, Earlier<'a>>> {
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
    ) -> rusqlite::Result<HashMap<&'a str, Earlier<'a>>> {
        let mut results = HashMap::new();
        let mut query = db.prepare(EARLIER)?;
        for source in sources {
            if results.contains_key(source) {
                continue;
            }
            let earlier = query.query_row(rusqlite::params![id, source], |row| {
                let (text, truncated) = bounded(row.get(1)?, secrets);
                let mut data: Data = serde_json::from_str(
                    row.get::<_, Option<String>>(2)?.as_deref().unwrap_or("{}"),
                )
                .map_err(|_| rusqlite::Error::QueryReturnedNoRows)?;
                let schema: Schema = serde_json::from_str(
                    row.get::<_, Option<String>>(3)?.as_deref().unwrap_or("{}"),
                )
                .map_err(|_| rusqlite::Error::InvalidQuery)?;
                if !outputs::validate(&schema, &mut data, secrets) {
                    return Err(rusqlite::Error::QueryReturnedNoRows);
                }
                Ok(Earlier {
                    step: source,
                    answer: row.get(0)?,
                    text,
                    truncated,
                    data,
                })
            })?;
            results.insert(source, earlier);
        }
        Ok(results)
    }

    pub fn inputs(&self, id: i64, step: &Step) -> rusqlite::Result<Vec<Value>> {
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
        if sources.is_empty() {
            return Ok(vec![]);
        }
        let secrets = crate::connections::secrets();
        let results = self.read(|db| {
            let trial = db.query_row(
                "SELECT NOT EXISTS(SELECT 1 FROM automatic WHERE run=?1)
                 AND NOT EXISTS(SELECT 1 FROM manual_chains WHERE run=?1)",
                [id],
                |r| r.get::<_, bool>(0),
            )?;
            if trial {
                return Ok(None);
            }
            Self::earlier_results_in(db, id, sources.iter().map(String::as_str), &secrets).map(Some)
        })?;
        Ok(sources
            .iter()
            .map(|source| match &results {
                Some(data) => json!(data[source.as_str()]),
                None => json!({"step":source,"unavailable":"standalone trial"}),
            })
            .collect())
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
        let outputs = db.inputs(2, &step).unwrap();
        assert_eq!(outputs[0]["text"], "");
        assert_eq!(outputs[0]["answer"], false);
        db.0.lock()
            .unwrap()
            .execute("UPDATE runs SET sha='def' WHERE id=2", [])
            .unwrap();
        assert_eq!(db.inputs(2, &step).unwrap()[0]["answer"], false);
        db.0.lock()
            .unwrap()
            .execute("UPDATE runs SET number=4 WHERE id=2", [])
            .unwrap();
        assert_eq!(
            super::input_error(db.inputs(2, &step).unwrap_err()).0,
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
            super::input_error(db.inputs(3, &step).unwrap_err()).0,
            "input"
        );
        db.0.lock()
            .unwrap()
            .execute(r#"INSERT INTO step_outputs VALUES(2,'{"x":7}')"#, [])
            .unwrap();
        let result = db.inputs(3, &step).unwrap();
        assert_eq!(result[0]["data"]["x"], 7);
        assert_eq!(result[0]["answer"], false);
        assert_eq!(db.snapshot(None).unwrap()["runs"][1]["data"]["x"], 7);
        assert!(db.snapshot(Some("org/a")).unwrap()["runs"][1]["data"].is_null());
    }
}
