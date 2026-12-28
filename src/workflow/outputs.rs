//! Named, flat JSON values. Only the declared data accompanies a report;
//! the report itself remains the sole candidate for publication.
use super::{Flow, Step, StepKind, inputs::redact};
use crate::{changes, review::Issue};
use serde::{Deserialize, Deserializer, Serialize, de};
use serde_json::Value;
use std::collections::BTreeMap;

pub(crate) type Schema = BTreeMap<String, OutputType>;
pub(crate) type Data = BTreeMap<String, Value>;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum OutputType {
    String,
    Number,
    Boolean,
}

impl OutputType {
    pub(super) fn accepts(self, v: &Value) -> bool {
        match self {
            Self::String => v
                .as_str()
                .is_some_and(|s| s.len() <= 1024 && !s.contains('\0')),
            // Keep integers distinguishable when compared and round-tripped by the UI.
            Self::Number => v
                .as_f64()
                .is_some_and(|n| n.abs() <= 9_007_199_254_740_991.0),
            Self::Boolean => v.is_boolean(),
        }
    }
}

// An ambiguous duplicate must never choose a branch by "last key wins".
pub(super) fn fields<'de, D, T>(d: D) -> Result<BTreeMap<String, T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    struct Unique<T>(std::marker::PhantomData<T>);
    impl<'de, T: Deserialize<'de>> de::Visitor<'de> for Unique<T> {
        type Value = BTreeMap<String, T>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("an object with unique output names")
        }
        fn visit_map<A: de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut fields = BTreeMap::new();
            while let Some((key, value)) = map.next_entry()? {
                if fields.insert(key, value).is_some() {
                    return Err(de::Error::custom("Duplicate output name"));
                }
            }
            Ok(fields)
        }
    }
    d.deserialize_map(Unique(std::marker::PhantomData))
}

// Keep the write-time restriction in sync with masking of archived results.
fn credential_name(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().replace(['_', '-'], "").as_str(),
        "authorization"
            | "password"
            | "pwd"
            | "token"
            | "apikey"
            | "secret"
            | "accountkey"
            | "privatekey"
            | "sharedaccesssignature"
    )
}

// Check only declarations being written. Links have already been resolved from
// their own definitions. Older versions must still decode, run and redact.
pub(super) fn check_names(
    steps: &[Step],
    previous: impl FnOnce() -> rusqlite::Result<Option<Vec<Step>>>,
) -> changes::Result<()> {
    let mut reserved = Vec::new();
    for step in steps {
        if step.has_origin() || step.subflow.is_some() {
            continue;
        }
        for (name, kind) in &step.outputs {
            if credential_name(name) {
                reserved.push((step, name, kind));
            }
        }
    }
    if reserved.is_empty() {
        return Ok(());
    }
    let previous = previous()?.unwrap_or_default();
    for (step, name, kind) in reserved {
        if !previous
            .iter()
            .any(|old| old.id == step.id && old.outputs.get(name) == Some(kind))
        {
            return Err(changes::Problem::invalid(format!(
                "Output “{name}” in “{}” uses a reserved credential name. Text under this name is always redacted. Rename the field to describe a non-sensitive result.",
                step.name
            )));
        }
    }
    Ok(())
}

impl Step {
    pub(super) fn valid_outputs(&self) -> bool {
        self.outputs.is_empty()
            || self.kind == StepKind::Read
                && self.outputs.len() <= 16
                && self.outputs.keys().all(|key| {
                    (1..=64).contains(&key.len())
                        && key
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
                })
    }
}

impl Flow {
    pub(crate) fn input_schemas(&self, step: &Step) -> BTreeMap<&str, &Schema> {
        step.inputs
            .iter()
            .filter_map(|id| self.find(id))
            .filter(|s| !s.outputs.is_empty())
            .map(|s| (s.id.as_str(), &s.outputs))
            .collect()
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Decision {
    pub answer: bool,
    pub report: String,
    #[serde(default, deserialize_with = "fields")]
    pub data: Data,
}

impl From<(String, bool)> for Decision {
    fn from((report, answer): (String, bool)) -> Self {
        Self {
            report,
            answer,
            data: Data::new(),
        }
    }
}

impl Decision {
    pub(crate) fn parse(text: &str, step: &Step, secrets: &[String]) -> Result<Self, Issue> {
        let invalid = if step.outputs.is_empty() {
            (
                "decision",
                "The agent returned no valid Yes or No decision. Check its instructions and retry.",
            )
        } else {
            (
                "output",
                "The agent must return a decision, a report and exactly the declared data fields with their required types and sizes. No branch was taken.",
            )
        };
        let mut decision: Self =
            serde_json::from_str(crate::review::json_body(text)).map_err(|_| invalid)?;
        if decision.report.trim().is_empty()
            || !validate(&step.outputs, &mut decision.data, secrets)
        {
            return Err(invalid);
        }
        decision.report = redact(decision.report, secrets);
        Ok(decision)
    }
}

/// What an agent sends in place of its result when the computer, and not the
/// change, keeps it from its task.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Technical {
    technical_error: String,
}
/// Why the agent could not do its task, if it says so. Agents like to explain
/// themselves first, so only the end of the message has to be the object.
pub(crate) fn technical(text: &str, secrets: &[String]) -> Option<String> {
    if !text.contains("\"technicalError\"") {
        return None;
    }
    let text = text.trim().trim_end_matches("```").trim_end();
    let found = text
        .match_indices('{')
        .rev()
        .find_map(|(at, _)| serde_json::from_str::<Technical>(&text[at..]).ok())?;
    let reason = found.technical_error.trim();
    (!reason.is_empty()).then(|| redact(reason.into(), secrets))
}

/// How the repair of a technical error ended.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Repair {
    pub solved: bool,
    pub report: String,
    /// What Assistant needs from a person to solve it.
    #[serde(default)]
    pub ask: Option<Ask>,
}
#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Ask {
    pub question: String,
    /// Secrets that the job has to find in its environment.
    #[serde(default)]
    pub values: Vec<Needed>,
    /// Other settings for how the jobs of the project run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings: Option<crate::computers::ways::Suggestion>,
    /// What Assistant would do outside of where the job runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outside: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Needed {
    pub name: String,
    /// What a person enters, such as "Token of the package feed".
    pub label: String,
    /// The whole value, if it is more than the secret: `Password=<token>`.
    #[serde(default)]
    pub form: Option<String>,
}
impl Needed {
    /// The value with the secret in its place.
    pub(crate) fn fill(&self, secret: &str) -> String {
        match self.form.as_deref().and_then(placeholder) {
            Some((before, after)) => format!("{before}{secret}{after}"),
            None => secret.into(),
        }
    }
}
/// What stands before and after the only placeholder.
fn placeholder(form: &str) -> Option<(&str, &str)> {
    let (before, rest) = form.split_once('<')?;
    let (_, after) = rest.split_once('>')?;
    (!after.contains('<')).then_some((before, after))
}
impl Repair {
    pub(crate) fn parse(text: &str, secrets: &[String]) -> Option<Self> {
        let mut repair: Self = serde_json::from_str(crate::review::json_body(text)).ok()?;
        repair.report = redact(repair.report.trim().into(), secrets);
        if let Some(ask) = &mut repair.ask {
            let clean = |text: &str, most| -> String {
                redact(text.trim().into(), secrets)
                    .chars()
                    .take(most)
                    .collect()
            };
            ask.question = clean(&ask.question, 2000);
            ask.outside = ask
                .outside
                .take()
                .map(|plan| clean(&plan, 2000))
                .filter(|plan| !plan.is_empty());
            ask.values
                .retain(|v| crate::computers::ways::variable(&v.name));
            ask.values.truncate(5);
            for value in &mut ask.values {
                value.label = clean(&value.label, 200);
                value.form = value
                    .form
                    .take()
                    .map(|form| clean(&form, 1000))
                    .filter(|form| placeholder(form).is_some());
            }
        }
        (!repair.report.is_empty()).then_some(repair)
    }
}

// Recheck on read as well, including credentials configured since the original run.
pub(super) fn validate(schema: &Schema, data: &mut Data, secrets: &[String]) -> bool {
    if data.is_empty() {
        return schema.is_empty();
    }
    if data.len() != schema.len() || serde_json::to_vec(data).unwrap().len() > 4096 {
        return false;
    }
    for (name, value) in data.iter_mut() {
        let Some(kind) = schema.get(name) else {
            return false;
        };
        if !kind.accepts(value) {
            return false;
        }
        if let Value::String(text) = value {
            if credential_name(name) {
                *text = "[redacted]".into();
            } else {
                *text = redact(std::mem::take(text), secrets);
            }
            if text.len() > 1024 {
                return false;
            }
        }
    }
    serde_json::to_vec(data).unwrap().len() <= 4096
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_repair_asks_for_a_value_in_the_form_that_a_tool_reads() {
        let parse = |form: &str| {
            let text = serde_json::json!({"solved":false,"report":"No sign-in.","ask":{"question":"Which token?",
                "values":[{"name":"FEED","label":"Token","form":form},{"name":"MERGEYARD_X","label":"No"},{"name":"a b","label":"No"}]}});
            super::Repair::parse(&text.to_string(), &[])
                .unwrap()
                .ask
                .unwrap()
        };
        let ask = parse("Username=me;Password=<token>;Types=Basic");
        assert_eq!(ask.values.len(), 1);
        assert_eq!(
            ask.values[0].fill("a<b"),
            "Username=me;Password=a<b;Types=Basic"
        );
        // Without one clear place for it, the secret is the whole value.
        for form in ["Password=real", "", "<user>:<token>"] {
            assert_eq!(parse(form).values[0].fill("abc"), "abc");
        }
    }

    use super::*;
    use serde_json::json;

    fn step(outputs: Value) -> Step {
        serde_json::from_value(json!({"type":"read","name":"Measure","id":"a","outputs":outputs}))
            .unwrap()
    }

    #[test]
    fn exact_types_unique_names_and_byte_limits() {
        let s = step(json!({"x":"number"}));
        for raw in [
            r#"{"answer":false,"report":"ok"}"#,
            r#"{"answer":false,"report":"ok","data":{"x":"4"}}"#,
            r#"{"answer":false,"report":"ok","data":{"x":4,"x":5}}"#,
            r#"{"answer":false,"report":"ok","data":{"x":4,"y":1}}"#,
            r#"{"answer":false,"report":"ok","data":{"x":null}}"#,
            r#"{"answer":false,"report":"ok","data":{"x":[1]}}"#,
            r#"{"answer":false,"report":"ok","data":{"x":{"n":1}}}"#,
            r#"{"answer":false,"report":"ok","data":{"x":9007199254740992}}"#,
            r#"{"answer":false,"report":"ok","data":{"x":1e999}}"#,
        ] {
            assert_eq!(
                Decision::parse(raw, &s, &[]).err().unwrap().0,
                "output",
                "{raw}"
            );
        }
        let s = step(json!({"x":"string"}));
        let text = |n| json!({"answer":true,"report":"ok","data":{"x":"é".repeat(n)}}).to_string();
        assert!(Decision::parse(&text(512), &s, &[]).is_ok());
        assert!(Decision::parse(&text(513), &s, &[]).is_err());
        let schema: Schema = (0..4)
            .map(|i| (i.to_string(), OutputType::String))
            .collect();
        let mut data = schema
            .keys()
            .map(|k| (k.clone(), json!("x".repeat(1024))))
            .collect();
        assert!(!validate(&schema, &mut data, &[]));
    }

    #[test]
    fn a_technical_error_is_neither_a_decision_nor_a_part_of_a_report() {
        let said = |text: &str| technical(text, &["hunter2".into()]);
        let error = r#"{"technicalError":"No {docker} here"}"#;
        assert_eq!(said(error).unwrap(), "No {docker} here");
        let told = format!("I tried it.\n```json\n{error}\n```\n");
        assert_eq!(said(&told).unwrap(), "No {docker} here");
        let secret = r#"{"technicalError":"The key hunter2 is refused"}"#;
        assert_eq!(said(secret).unwrap(), "The key [redacted] is refused");
        for text in [
            r#"{"answer":false,"report":"It handles \"technicalError\" wrongly"}"#,
            r#"{"answer":false,"report":"No","technicalError":"No docker"}"#,
            r#"{"technicalError":" "}"#,
            r#"The API now returns {"technicalError":"x"} and I tested it."#,
        ] {
            assert_eq!(said(text), None, "{text}");
        }
        assert!(Decision::parse(error, &step(json!({})), &[]).is_err());
    }

    #[test]
    fn schema_is_optional_bounded_and_read_only() {
        let mut s = step(json!({}));
        assert!(json!(s).get("outputs").is_none());
        assert!(Decision::parse(r#"{"answer":true,"report":"done"}"#, &s, &[]).is_ok());
        for key in ["", "a.b", "bad key", "a/b", &"x".repeat(65)] {
            assert!(!step(json!({key:"number"})).valid_outputs());
        }
        s.outputs = (0..16)
            .map(|i| (format!("field_{i}"), OutputType::Boolean))
            .collect();
        assert!(s.valid_outputs());
        s.kind = StepKind::Write;
        assert!(!s.valid_outputs());
        s.kind = StepKind::Read;
        s.outputs.insert("extra".into(), OutputType::Boolean);
        assert!(!s.valid_outputs());
    }

    #[test]
    fn new_names_follow_the_exact_masking_rule_and_old_fields_keep_their_types() {
        for name in [
            "authorization",
            "Pass_Word",
            "pwd",
            "To-KeN",
            "API_Key",
            "secret",
            "account-Key",
            "PrivateKey",
            "shared_access_signature",
        ] {
            let old = step(json!({name: "string"}));
            let steps = std::slice::from_ref(&old);
            assert!(check_names(steps, || Ok(None)).is_err(), "{name}");
            assert!(check_names(steps, || Ok(Some(vec![old.clone()]))).is_ok());
            let mut data = Data::from([(name.to_owned(), json!("hidden"))]);
            assert!(validate(&old.outputs, &mut data, &[]));
            assert_eq!(data[name], "[redacted]");
            let changed = step(json!({name: "number"}));
            assert!(check_names(&[changed], || Ok(Some(vec![old]))).is_err());
        }
        let safe =
            step(json!({"tokenCount":"number","has_secret":"boolean","passwordPolicy":"string"}));
        assert!(check_names(&[safe], || panic!("ordinary names need no database lookup")).is_ok());
    }

    #[test]
    fn masked_strings_stay_masked_and_new_secrets_are_redacted_on_read() {
        let s = step(json!({"apiKey":"string","details":"string","number":"number"}));
        let mut d = Decision::parse(
            r#"{"answer":false,"report":"secret-1","data":{"apiKey":"sensitive","details":"secret-1 secret-2","number":0}}"#,
            &s, &["secret-1".into()]
        ).unwrap();
        assert_eq!(d.report, "[redacted]");
        assert_eq!(d.data["apiKey"], "[redacted]");
        assert_eq!(d.data["details"], "[redacted] secret-2");
        assert!(validate(&s.outputs, &mut d.data, &["secret-2".into()]));
        assert_eq!(d.data["details"], "[redacted] [redacted]");
        assert_eq!(d.data["number"], 0);
    }
}
