use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{collections::BTreeMap, fmt};
/// A way to run jobs, in the answer to `Check`. The first one is the usual one.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Way {
    pub id: String,
    pub name: String,
    /// What it is called where somebody chooses between the ways. Without one
    /// it is the name.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub title: String,
    /// The page puts it forward next to the others.
    #[serde(default)]
    pub recommended: bool,
    #[serde(default)]
    pub about: String,
    /// Why it cannot be used now. Empty when it can.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub problem: String,
    /// What Assistant could do on the computer about that problem, as the plan
    /// that a person approves.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub remedy: String,
    /// It has the agents itself, whatever is installed on the computer.
    #[serde(default)]
    pub agents: bool,
    /// The sign that the page shows for it, such as `docker`. A page that does
    /// not have the sign shows none.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub sign: String,
    /// Assistant may work in it for a job that runs in another way, once a
    /// person approved that.
    #[serde(default)]
    pub outside: bool,
    /// A job for a project on GitHub does not find GitHub CLI there. It can go
    /// without, and `Op::Install` brings it.
    #[serde(
        default,
        rename = "lacksGh",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub lacks_gh: bool,
    /// It can say what goes on around a job, with `Op::Look`.
    #[serde(default)]
    pub looks: bool,
    #[serde(default)]
    pub fields: Vec<Field>,
}
/// Something to choose about a way.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Field {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub about: String,
    pub kind: Kind,
    /// What stands in an empty field.
    #[serde(default)]
    pub example: String,
    /// The switch of this way that has to be on for it. Without one it always
    /// counts.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub when: String,
    /// The label of a button that deletes what this switch keeps, with
    /// `Op::Clear`. Without one there is no button.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub clear: String,
    /// This switch is on until somebody turns it off.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub on: bool,
}
impl Field {
    /// Whether this switch is on with that value. Without one it is as it
    /// starts.
    pub fn is_on(&self, value: Option<&String>) -> bool {
        value.map_or(self.on, |value| value == "on")
    }
}
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Text,
    /// A text of several lines, such as a script.
    Lines,
    /// The value is `on` or `off`. Without one it is as it starts.
    Switch,
}
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Choice {
    pub way: String,
    #[serde(default)]
    pub settings: BTreeMap<String, String>,
}
impl Choice {
    pub(super) fn valid(&self) -> bool {
        let plain = |text: &str, most| text.len() <= most && !text.chars().any(char::is_control);
        // Which setting may have several lines, the computer knows.
        let text = |text: &str| plain(&text.replace(['\n', '\t'], " "), 8000);
        !self.way.is_empty()
            && plain(&self.way, 40)
            && self.settings.len() <= 20
            && self
                .settings
                .iter()
                .all(|(k, v)| !k.is_empty() && plain(k, 40) && !v.trim().is_empty() && text(v))
    }
}
/// More environment of a job. The values are secret.
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(transparent)]
pub struct Values(pub BTreeMap<String, String>);
impl Values {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    /// What can stand in the output of a job. That comes line by line, and what
    /// an agent does comes as JSON.
    pub fn shown(&self) -> Vec<String> {
        let mut all = Vec::new();
        for value in self.0.values() {
            let lines = value.lines().map(str::trim);
            for text in std::iter::once(value.as_str()).chain(lines) {
                let json = json!(text).to_string();
                all.extend([text.to_owned(), json[1..json.len() - 1].to_owned()]);
            }
            // The secret part of a connection string or a feed's credential.
            for part in value.split(';') {
                if let Some((key, secret)) = part.split_once('=')
                    && key.trim().eq_ignore_ascii_case("password")
                {
                    all.push(secret.to_owned());
                }
            }
        }
        all
    }
}
impl fmt::Debug for Values {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_set().entries(self.0.keys()).finish()
    }
}
