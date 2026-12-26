//! Predicates over a pinned pull request or a guaranteed earlier decision.
//! No expression evaluation, model, command execution or side effects.
use super::{Flow, Step};
use crate::{
    review::{GITHUB, Issue, STORAGE, read},
    store::Store,
};
use reqwest::RequestBuilder;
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
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Operator {
    Equals,
    StartsWith,
    EndsWith,
    Contains,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Rule {
    field: Field,
    op: Operator,
    value: String,
    #[serde(default)]
    negate: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    step: Option<String>,
}

const INCOMPLETE: Issue = (
    "condition",
    "The pull request information for this condition is incomplete. No branch was taken.",
);
const MISSING: Issue = (
    "condition",
    "An earlier decision is required. Test this condition as part of its workflow.",
);
impl Rule {
    fn matches(&self, text: &str) -> bool {
        let folded;
        let (text, value) = if matches!(self.field, Field::Author | Field::Label) {
            folded = (text.to_lowercase(), self.value.to_lowercase());
            (folded.0.as_str(), folded.1.as_str())
        } else {
            (text, self.value.as_str())
        };
        match self.op {
            Operator::Equals => text == value,
            Operator::StartsWith => text.starts_with(value),
            Operator::EndsWith => text.ends_with(value),
            Operator::Contains => text.contains(value),
        }
    }
}

impl Condition {
    pub(crate) fn sources_mut(&mut self) -> impl Iterator<Item = &mut String> {
        self.rules.iter_mut().filter_map(|r| r.step.as_mut())
    }
    pub(super) fn valid(&self, flow: &Flow, current: &Step) -> bool {
        (1..=16).contains(&self.rules.len())
            && self.rules.iter().all(|r| {
                !r.value.trim().is_empty()
                    && r.value.len() <= 256
                    && !r.value.chars().any(char::is_control)
                    && if r.field == Field::Outcome {
                        r.op == Operator::Equals
                            && matches!(r.value.as_str(), "yes" | "no")
                            && r.step.as_ref().is_some_and(|id| {
                                id != &current.id
                                    && flow.find(id).is_some()
                                    && !flow.bypasses(id, &current.id)
                            })
                    } else {
                        r.step.is_none()
                    }
            })
    }

    pub(crate) async fn evaluate(
        &self,
        db: &Store,
        id: i64,
        pr: &Value,
        gh: impl Fn(&str) -> RequestBuilder,
    ) -> Result<(String, bool), Issue> {
        let paths = if self.rules.iter().any(|r| r.field == Field::Path) {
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
                let response =
                    read(gh(&format!("/files?per_page=100&page={page}")), GITHUB).await?;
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
            let current = read(gh(""), GITHUB).await?;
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
                Field::Outcome => {
                    let yes = db
                        .earlier_answer(id, r.step.as_deref().ok_or(STORAGE)?)
                        .map_err(|_| STORAGE)?
                        .ok_or(MISSING)?;
                    r.matches(if yes { "yes" } else { "no" })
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
