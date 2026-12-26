//! Named, flat JSON values. Only the declared data accompanies a report;
//! the report itself remains the sole candidate for publication.
use super::{Flow, Step, StepKind, inputs::redact};
use crate::review::Issue;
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

impl Step {
    pub(super) fn valid_outputs(&self) -> bool {
        self.outputs.is_empty()
            || self.agent == StepKind::Read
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
            // A structured key and its value no longer appear on the same line.
            // Apply the same secret indicators as for the plain-text report.
            let label = name.to_ascii_lowercase().replace(['_', '-'], "");
            if matches!(
                label.as_str(),
                "authorization"
                    | "password"
                    | "pwd"
                    | "token"
                    | "apikey"
                    | "secret"
                    | "accountkey"
                    | "privatekey"
                    | "sharedaccesssignature"
            ) {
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
    use super::*;
    use serde_json::json;

    fn step(outputs: Value) -> Step {
        serde_json::from_value(json!({"agent":"read","name":"Measure","id":"a","outputs":outputs}))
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
        s.agent = StepKind::Write;
        assert!(!s.valid_outputs());
        s.agent = StepKind::Read;
        s.outputs.insert("extra".into(), OutputType::Boolean);
        assert!(!s.valid_outputs());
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
