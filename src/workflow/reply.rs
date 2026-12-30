//! What an approval step wants to hear besides Yes or No: some words, or one
//! of a few choices. Giving it means Yes. Later steps read it as the output
//! `answer`, and a condition can compare it.
use super::outputs::{OutputType, Schema};
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;

pub(crate) const OUTPUT: &str = "answer";
/// The longest answer in characters.
pub(crate) const MOST: usize = 1000;

#[derive(Clone, Deserialize, Serialize, Debug, PartialEq)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum Reply {
    Text {},
    Choice { choices: Vec<String> },
}
impl Reply {
    pub(super) fn valid(&self) -> bool {
        match self {
            Self::Text {} => true,
            // Slack shows at most 75 characters on a button.
            Self::Choice { choices } => {
                (2..=10).contains(&choices.len())
                    && choices.iter().enumerate().all(|(n, c)| {
                        c.trim() == c
                            && (1..=75).contains(&c.chars().count())
                            && !c.chars().any(char::is_control)
                            && !choices[..n].contains(c)
                    })
            }
        }
    }
    /// The answer as it is saved, or nothing if it is none.
    pub(super) fn accept(&self, text: &str) -> Option<String> {
        let text = text.trim();
        match self {
            Self::Text {} => {
                (!text.is_empty() && text.chars().count() <= MOST && !text.contains('\0'))
                    .then(|| text.to_owned())
            }
            Self::Choice { choices } => choices.iter().find(|c| *c == text).cloned(),
        }
    }
}

/// The outputs of a step that asks for more than Yes or No.
pub(super) static SCHEMA: LazyLock<Schema> =
    LazyLock::new(|| Schema::from([(OUTPUT.into(), OutputType::String)]));

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_choice_that_was_offered_counts() {
        let choices = |list: &[&str]| Reply::Choice {
            choices: list.iter().map(|s| s.to_string()).collect(),
        };
        let region = choices(&["EU", "US"]);
        assert!(region.valid());
        assert_eq!(region.accept(" EU "), Some("EU".into()));
        assert_eq!(region.accept("Asia"), None);
        for bad in [&["EU"][..], &["EU", "EU"], &["EU", " US"], &["EU", ""]] {
            assert!(!choices(bad).valid(), "{bad:?}");
        }
        let words = Reply::Text {};
        assert_eq!(words.accept("  "), None);
        assert_eq!(words.accept(&"ü".repeat(MOST)).unwrap().len(), 2 * MOST);
        assert_eq!(words.accept(&"ü".repeat(MOST + 1)), None);
    }
}
