//! Predicates over a pinned pull request or a guaranteed earlier decision.
//! No expression evaluation, model, command execution or side effects.
use super::{Flow, Step, StepKind, outputs::OutputType};
use crate::{
    github::Pull,
    review::{Issue, STORAGE},
    store::Store,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Condition {
    mode: Mode,
    rules: Vec<Rule>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Mode {
    All,
    Any,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Field {
    Base,
    Head,
    Author,
    Title,
    Label,
    Path,
    Outcome,
    Output,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Operator {
    Equals,
    StartsWith,
    EndsWith,
    Contains,
    Gt,
    Gte,
    Lt,
    Lte,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Rule {
    field: Field,
    op: Operator,
    value: Value,
    #[serde(default)]
    negate: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    step: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    key: Option<String>,
}

const INCOMPLETE: Issue = (
    "condition",
    "The pull request information for this condition is incomplete. No branch was taken.",
);
const MISSING: Issue = (
    "condition",
    "An earlier decision or output is missing or redacted. Test this condition as part of its workflow.",
);
impl Rule {
    fn valid(&self, flow: &Flow, current: &Step) -> bool {
        let kind = match self.field {
            Field::Outcome | Field::Output => {
                let Some(source) = self.step.as_deref().and_then(|id| flow.find(id)) else {
                    return false;
                };
                if flow.settled_in_conversation(&source.id) {
                    return false;
                }
                if source.id == current.id || flow.bypasses(&source.id, &current.id) {
                    return false;
                }
                if self.field == Field::Outcome {
                    return self.key.is_none()
                        && self.op == Operator::Equals
                        && matches!(self.value.as_str(), Some("yes" | "no"));
                }
                let Some(kind) = self.key.as_ref().and_then(|key| source.schema().get(key)) else {
                    return false;
                };
                *kind
            }
            _ if self.step.is_none() && self.key.is_none() => OutputType::String,
            _ => return false,
        };
        kind.accepts(&self.value)
            && match kind {
                OutputType::String => {
                    matches!(
                        self.op,
                        Operator::Equals
                            | Operator::StartsWith
                            | Operator::EndsWith
                            | Operator::Contains
                    ) && self.value.as_str().is_some_and(|s| {
                        !s.trim().is_empty() && s.len() <= 256 && !s.chars().any(char::is_control)
                    })
                }
                OutputType::Boolean => self.op == Operator::Equals,
                OutputType::Number => matches!(
                    self.op,
                    Operator::Equals | Operator::Gt | Operator::Gte | Operator::Lt | Operator::Lte
                ),
            }
    }

    fn matches(&self, text: &str) -> bool {
        let Some(value) = self.value.as_str() else {
            return false;
        };
        let folded;
        let (text, value) = if matches!(self.field, Field::Author | Field::Label) {
            folded = (text.to_lowercase(), value.to_lowercase());
            (folded.0.as_str(), folded.1.as_str())
        } else {
            (text, value)
        };
        match self.op {
            Operator::Equals => text == value,
            Operator::StartsWith => text.starts_with(value),
            Operator::EndsWith => text.ends_with(value),
            Operator::Contains => text.contains(value),
            _ => false,
        }
    }

    fn matches_output(&self, actual: &Value) -> Result<bool, Issue> {
        match (actual, &self.value) {
            (Value::String(text), Value::String(_)) if !text.contains("[redacted]") => {
                Ok(self.matches(text))
            }
            (Value::Bool(a), Value::Bool(b)) if self.op == Operator::Equals => Ok(a == b),
            (Value::Number(a), Value::Number(b)) => {
                let (a, b) = (a.as_f64().ok_or(MISSING)?, b.as_f64().ok_or(MISSING)?);
                Ok(match self.op {
                    Operator::Equals => a == b,
                    Operator::Gt => a > b,
                    Operator::Gte => a >= b,
                    Operator::Lt => a < b,
                    Operator::Lte => a <= b,
                    _ => return Err(MISSING),
                })
            }
            _ => Err(MISSING),
        }
    }
}

impl Flow {
    // PR text can influence model output. Name the human decision and the
    // path which cannot reach it, including indirect routes in subflows.
    fn optional_approvals(&self) -> Vec<String> {
        let mut warnings = Vec::new();
        for step in &self.steps {
            if !step.condition.as_ref().is_some_and(|c| {
                // What a person answered is no model output.
                c.rules.iter().any(|r| {
                    r.field == Field::Output
                        && r.step
                            .as_deref()
                            .and_then(|id| self.find(id))
                            .is_none_or(|s| s.kind != StepKind::Approval)
                })
            }) {
                continue;
            }
            let yes = self.reachable(step.yes.as_deref(), Some(&step.id));
            let no = self.reachable(
                step.no
                    .as_deref()
                    .into_iter()
                    .chain(step.retry.as_ref().map(|r| r.target.as_str())),
                Some(&step.id),
            );
            for gate in self.steps.iter().filter(|s| s.kind == StepKind::Approval) {
                let id = gate.id.as_str();
                let path = match (yes.contains(id), no.contains(id)) {
                    (true, false) => "No",
                    (false, true) => "Yes",
                    _ => continue,
                };
                warnings.push(format!(
                    "{} · Model output can take the {path} path and skip human approval at “{}”.",
                    step.name, gate.name
                ));
            }
        }
        warnings
    }

    pub(crate) fn new_approval_warnings(&self, before: Option<&Self>) -> Vec<String> {
        let old = before.map(Self::optional_approvals).unwrap_or_default();
        let mut warnings = self.optional_approvals();
        warnings.retain(|w| !old.contains(w));
        warnings
    }
}

impl Condition {
    pub(super) fn has_paths(&self) -> bool {
        self.rules.iter().any(|r| r.field == Field::Path)
    }
    pub(crate) fn sources_mut(&mut self) -> impl Iterator<Item = &mut String> {
        self.rules.iter_mut().filter_map(|r| r.step.as_mut())
    }
    pub(super) fn valid(&self, flow: &Flow, current: &Step) -> bool {
        (1..=16).contains(&self.rules.len()) && self.rules.iter().all(|r| r.valid(flow, current))
    }

    pub(crate) async fn evaluate(
        &self,
        db: &Store,
        id: i64,
        pr: &Value,
        pull: &Pull<'_>,
    ) -> Result<(String, bool), Issue> {
        let paths = if let Some(paths) = pr["paths"].as_array() {
            // A Slack request has no pull request. These are its changes so far.
            paths
                .iter()
                .filter_map(|p| p.as_str().map(str::to_owned))
                .collect()
        } else if self.has_paths() {
            let expected = pr["changed_files"].as_u64().ok_or(INCOMPLETE)?;
            if expected > 3000 {
                return Err((
                    "condition",
                    "GitHub lists at most 3,000 changed files. Split this PR or remove the path condition.",
                ));
            }
            let mut seen = HashSet::new();
            let mut paths = Vec::new();
            for page in 1..=expected.div_ceil(100) {
                let response = pull
                    .read(&format!("/files?per_page=100&page={page}"))
                    .await?;
                for file in response.as_array().ok_or(INCOMPLETE)? {
                    let path = file["filename"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .ok_or(INCOMPLETE)?;
                    if !seen.insert(path.to_owned()) {
                        return Err(INCOMPLETE);
                    }
                    paths.push(path.to_owned());
                    if file["status"] == "renamed" {
                        paths.push(
                            file["previous_filename"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .ok_or(INCOMPLETE)?
                                .to_owned(),
                        );
                    }
                }
            }
            if seen.len() as u64 != expected {
                return Err(INCOMPLETE);
            }
            let current = pull.read("").await?;
            for key in [
                "/head/sha",
                "/head/ref",
                "/head/repo/full_name",
                "/base/sha",
                "/base/ref",
                "/merged",
                "/merge_commit_sha",
                "/draft",
                "/state",
                "/changed_files",
                "/labels",
                "/title",
                "/user/login",
            ] {
                if current.pointer(key) != pr.pointer(key) {
                    return Err((
                        "stale",
                        "The pull request changed while matching file paths.",
                    ));
                }
            }
            paths
        } else {
            Vec::new()
        };
        let earlier = db
            .earlier_results(
                id,
                self.rules.iter().filter_map(|rule| rule.step.as_deref()),
            )
            .map_err(|e| match e {
                rusqlite::Error::QueryReturnedNoRows => MISSING,
                _ => STORAGE,
            })?;
        let mut matched = Vec::new();
        // Validate every input even when a short-circuit would give an answer.
        for (i, r) in self.rules.iter().enumerate() {
            let matches = match r.field {
                Field::Base => r.matches(pr["base"]["ref"].as_str().ok_or(INCOMPLETE)?),
                Field::Head => r.matches(pr["head"]["ref"].as_str().ok_or(INCOMPLETE)?),
                Field::Author => r.matches(pr["user"]["login"].as_str().ok_or(INCOMPLETE)?),
                Field::Title => r.matches(pr["title"].as_str().ok_or(INCOMPLETE)?),
                Field::Label => {
                    let mut found = false;
                    for label in pr["labels"].as_array().ok_or(INCOMPLETE)? {
                        found |= r.matches(label["name"].as_str().ok_or(INCOMPLETE)?);
                    }
                    found
                }
                Field::Path => paths.iter().any(|path| r.matches(path)),
                Field::Outcome | Field::Output => {
                    let result = earlier
                        .get(r.step.as_deref().ok_or(MISSING)?)
                        .ok_or(MISSING)?;
                    if r.field == Field::Outcome {
                        r.matches(if result.answer { "yes" } else { "no" })
                    } else {
                        let value = result
                            .data
                            .get(r.key.as_deref().ok_or(MISSING)?)
                            .ok_or(MISSING)?;
                        r.matches_output(value)?
                    }
                }
            };
            if matches != r.negate {
                matched.push((i + 1).to_string())
            }
        }
        let answer = match self.mode {
            Mode::All => matched.len() == self.rules.len(),
            Mode::Any => !matched.is_empty(),
        };
        let details = if matched.is_empty() {
            "none".to_owned()
        } else {
            matched.join(", ")
        };
        Ok((
            format!(
                "Condition · {:?} of {} rules. Matched: {details}.",
                self.mode,
                self.rules.len()
            ),
            answer,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn warn_only_about_new_model_dependent_routes_around_a_human_check() {
        let mut flow: Flow = serde_json::from_value(json!({"entry":"a","steps":[
            {"id":"a","type":"read","name":"A","outputs":{"score":"number"},"yes":"b"},
            {"id":"b","type":"condition","name":"Risk","condition":{"mode":"all","rules":[
                {"field":"output","step":"a","key":"score","op":"gte","value":7}
            ]},"yes":"c","no":"d"},
            {"id":"c","type":"wait","name":"Wait","delayMinutes":1,"yes":"d"},
            {"id":"d","type":"approval","name":"Owner","instructions":"Continue?"}
        ]}))
        .unwrap();
        assert!(flow.valid());
        assert!(flow.new_approval_warnings(None).is_empty());
        let guarded = flow.clone();
        flow.steps[1].no = None;
        let warnings = flow.new_approval_warnings(Some(&guarded));
        assert_eq!(warnings.len(), 1);
        assert!(warnings[0].contains("No path") && warnings[0].contains("Owner"));
        assert!(flow.new_approval_warnings(Some(&flow)).is_empty());
        let condition = &mut flow.steps[1];
        condition.no = condition.yes.take();
        assert!(flow.new_approval_warnings(Some(&guarded))[0].contains("Yes path"));
    }

    #[test]
    fn output_rules_must_match_a_declared_type_on_every_path() {
        let valid = json!({"field":"output","step":"a","key":"score","op":"gt","value":-1.5});
        let flow = |rule: Value| {
            serde_json::from_value::<Flow>(json!({"entry":"a","steps":[
                {"id":"a","type":"read","name":"A","outputs":{"score":"number","ok":"boolean","label":"string"},"yes":"b"},
                {"id":"b","type":"condition","name":"B","condition":{"mode":"all","rules":[rule]}}
            ]})).unwrap()
        };
        let mut f = flow(valid.clone());
        assert!(f.valid());
        f.merged.push(super::super::Merge {
            branch: "main".into(),
            entry: "b".into(),
        });
        assert!(!f.valid());
        for patch in [
            json!({"step":"missing"}),
            json!({"step":"b"}),
            json!({"key":"other"}),
            json!({"key":null}),
            json!({"op":"contains"}),
            json!({"value":"1"}),
            json!({"key":"ok","value":false}),
            json!({"key":"ok","op":"equals","value":"false"}),
            json!({"key":"label","op":"equals","value":true}),
            json!({"field":"outcome","op":"equals","value":"yes"}),
            json!({"field":"title","step":null,"op":"equals","value":"title"}),
        ] {
            let mut rule = valid.clone();
            rule.as_object_mut()
                .unwrap()
                .extend(patch.as_object().unwrap().clone());
            assert!(!flow(rule.clone()).valid(), "{rule}");
        }
    }
}
