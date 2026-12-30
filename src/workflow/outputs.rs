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
                .is_some_and(|s| s.chars().count() <= 1024 && !s.contains('\0')),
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
// their own definitions.
pub(super) fn check_names(steps: &[Step]) -> changes::Result<()> {
    let own = |s: &&Step| !s.has_origin() && s.subflow.is_none();
    for step in steps.iter().filter(own) {
        if let Some(name) = step.outputs.keys().find(|name| credential_name(name)) {
            return Err(changes::Problem::invalid(format!(
                "Output “{name}” in “{}” uses a reserved credential name. Text under this name is always redacted. Rename the field to describe a non-sensitive result.",
                step.name
            )));
        }
    }
    Ok(())
}

impl Step {
    /// What later steps can read by name. An approval that asks for words has
    /// always the same one.
    pub(crate) fn schema(&self) -> &Schema {
        if self.reply.is_some() {
            &super::reply::SCHEMA
        } else {
            &self.outputs
        }
    }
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
            .filter(|s| !s.schema().is_empty())
            .map(|s| (s.id.as_str(), s.schema()))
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
    /// What the agent tells people in a chat, if a later step sends it.
    #[serde(default, deserialize_with = "text")]
    pub message: Option<String>,
}
/// The message is an extra, so one in a wrong form never costs the decision.
fn text<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Ok(match Value::deserialize(d)? {
        Value::String(text) => Some(text),
        _ => None,
    })
}

impl From<(String, bool)> for Decision {
    fn from((report, answer): (String, bool)) -> Self {
        Self {
            report,
            answer,
            data: Data::new(),
            message: None,
        }
    }
}

/// An agent is asked for less. This only keeps one text from filling a message.
const MESSAGE: usize = 1000;
fn message(text: &str, secrets: &[String]) -> Option<String> {
    let text = redact(text.trim().into(), secrets);
    let text = text.trim();
    let short = match text.char_indices().nth(MESSAGE) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.to_owned(),
    };
    (!short.is_empty()).then_some(short)
}
/// The summary of a coding agent, and the message that it put at the end.
pub(crate) fn split_message(text: String, secrets: &[String]) -> (String, Option<String>) {
    let found = text
        .trim_end()
        .strip_suffix("</message>")
        .and_then(|text| text.rsplit_once("<message>"));
    match found {
        Some((summary, said)) => (summary.trim_end().to_owned(), message(said, secrets)),
        None => (text, None),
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
        decision.message = decision.message.and_then(|text| message(&text, secrets));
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
            if text.chars().count() > 1024 {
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
    fn exact_types_unique_names_and_size_limits() {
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
        assert!(Decision::parse(&text(1024), &s, &[]).is_ok());
        assert!(Decision::parse(&text(1025), &s, &[]).is_err());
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
    fn a_message_for_people_is_apart_from_the_report() {
        let secrets = ["hunter2".to_owned()];
        let s = step(json!({}));
        let read = |message: Value| {
            let text = json!({"answer":true,"report":"Long.","message":message}).to_string();
            Decision::parse(&text, &s, &secrets).unwrap().message
        };
        assert_eq!(read(json!(" Two bugs. ")).unwrap(), "Two bugs.");
        assert_eq!(read(json!("Key hunter2")).unwrap(), "Key [redacted]");
        assert_eq!(read(json!("é".repeat(1001))).unwrap().chars().count(), 1001);
        assert_eq!(read(json!(" ")), None);
        assert_eq!(read(Value::Null), None);
        assert_eq!(read(json!({"text":"Done."})), None);

        let split = |text: &str| split_message(text.into(), &secrets);
        assert_eq!(
            split("Fixed `<message>`.\n\n<message>\nIt is fixed.\n</message>\n"),
            ("Fixed `<message>`.".into(), Some("It is fixed.".into()))
        );
        for text in ["Fixed.", "The tag <message> is new.", "Ends in </message>"] {
            assert_eq!(split(text), (text.into(), None));
        }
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
    fn names_follow_the_exact_masking_rule() {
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
            let named = step(json!({name: "string"}));
            assert!(check_names(std::slice::from_ref(&named)).is_err(), "{name}");
            let mut data = Data::from([(name.to_owned(), json!("hidden"))]);
            assert!(validate(&named.outputs, &mut data, &[]));
            assert_eq!(data[name], "[redacted]");
        }
        let safe =
            step(json!({"tokenCount":"number","has_secret":"boolean","passwordPolicy":"string"}));
        assert!(check_names(&[safe]).is_ok());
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
