use super::{Flow, Step, StepKind};
use crate::store::Store;
use serde_json::{Value, json};
use std::collections::HashSet;

impl Flow {
    // Removing a required source must cut every route to the consumer,
    // including the second trigger and bounded retry edges.
    pub(crate) fn bypasses(&self, source: &str, target: &str) -> bool {
        let mut pending = vec![self.entry.as_str()];
        if let Some(m) = &self.merged {
            pending.push(&m.entry)
        }
        let mut visited = HashSet::new();
        while let Some(id) = pending.pop() {
            if id == source || !visited.insert(id) {
                continue;
            }
            if id == target {
                return true;
            }
            if let Some(s) = self.find(id) {
                pending.extend(
                    [
                        s.yes.as_deref(),
                        s.no.as_deref(),
                        s.retry.as_ref().map(|r| r.target.as_str()),
                    ]
                    .into_iter()
                    .flatten(),
                );
            }
        }
        false
    }
    pub(super) fn valid_inputs(&self) -> bool {
        self.steps.iter().all(|s| {
            if s.inputs.is_empty() {
                return true;
            }
            let mut seen = HashSet::new();
            matches!(s.agent, StepKind::Read | StepKind::Write)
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

fn bounded(text: String, secrets: &[String]) -> (String, bool) {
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
            "A selected step has no completed result for this revision. Check Previous results in the workflow.",
        ),
        _ => crate::review::STORAGE,
    }
}

impl Store {
    pub fn inputs(&self, id: i64, step: &Step) -> rusqlite::Result<Vec<Value>> {
        if step.inputs.is_empty() {
            return Ok(vec![]);
        }
        let secrets = crate::connections::secrets();
        let db = self.0.lock().unwrap();
        let mut query=db.prepare("WITH RECURSIVE chain(id,depth) AS (
          SELECT parent,1 FROM bindings WHERE run=?1
          UNION ALL SELECT b.parent,c.depth+1 FROM chain c JOIN bindings b ON b.run=c.id
          WHERE b.parent IS NOT NULL AND c.depth<128)
          SELECT b.answer,coalesce(r.result,'') FROM chain c JOIN runs r ON r.id=c.id JOIN bindings b ON b.run=c.id
          JOIN runs current ON current.id=?1 JOIN bindings root ON root.run=current.id
          WHERE b.step=?2 AND b.workflow=root.workflow AND r.repo=current.repo AND r.number=current.number
            AND r.sha=current.sha AND r.state='Done' AND b.answer IS NOT NULL ORDER BY c.depth LIMIT 1")?;
        let trial = db.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM automatic WHERE run=?)",
            [id],
            |r| r.get::<_, bool>(0),
        )?;
        step.inputs
            .iter()
            .map(|source| {
                if trial {
                    return Ok(json!({"step":source,"unavailable":"standalone trial"}));
                }
                let (answer, result) = query.query_row(rusqlite::params![id, source], |row| {
                    Ok((row.get::<_, bool>(0)?, row.get::<_, String>(1)?))
                })?;
                let (text, truncated) = bounded(result, &secrets);
                Ok(json!({"step":source,"answer":answer,"text":text,"truncated":truncated}))
            })
            .collect()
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
    fn empty_result_keeps_answer_but_a_different_revision_is_not_evidence() {
        let db =
            crate::store::Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        db.0.lock().unwrap().execute_batch("
         INSERT INTO projects(repo) VALUES('org/a');
         INSERT INTO runs(id,repo,number,request,state,sha) VALUES (1,'org/a',3,'first','Done','abc'), (2,'org/a',3,'next','Preparing','abc');
         INSERT INTO bindings VALUES(1,1,NULL,'a',0),(2,1,1,'b',NULL);
         INSERT INTO automatic VALUES(2,'base',1,0);").unwrap();
        let step =
            serde_json::from_str(r#"{"id":"b","agent":"read","name":"read","inputs":["a"]}"#)
                .unwrap();
        let outputs = db.inputs(2, &step).unwrap();
        assert_eq!(outputs[0]["text"], "");
        assert_eq!(outputs[0]["answer"], false);
        db.0.lock()
            .unwrap()
            .execute("UPDATE runs SET sha='def' WHERE id=2", [])
            .unwrap();
        assert_eq!(
            super::input_error(db.inputs(2, &step).unwrap_err()).0,
            "input"
        );
    }
}
