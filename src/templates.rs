//! Built-in starting points for agents, steps and workflows. The agents are
//! created with the installation (`agents::supply`). Steps and workflows are
//! not saved or started: a user copies a template and owns the copy.
//! The ideas come from OpenHands (MIT) and Multica. The texts are our own.
use crate::{
    changes::{Problem, Result},
    integrations::Integration,
};
use serde_json::{Map, Value, json};
use std::sync::LazyLock;

// The dashboard bundles the same file.
static CATALOG: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!("templates.json")).unwrap());

fn list(kind: &str) -> &'static [Value] {
    CATALOG[kind].as_array().unwrap()
}
fn find(kind: &str, name: &str) -> Option<&'static Value> {
    list(kind).iter().find(|t| t["name"] == name)
}

pub(crate) struct BuiltIn {
    pub name: &'static str,
    pub expertise: &'static str,
    /// It exists only while this one is connected.
    pub integration: Option<Integration>,
    /// What MergeYard itself asks it to do. See `agents::Task`.
    pub task: Option<&'static str>,
}
pub(crate) fn agents() -> impl Iterator<Item = BuiltIn> {
    list("agents").iter().map(|t| BuiltIn {
        name: t["name"].as_str().unwrap(),
        expertise: t["expertise"].as_str().unwrap(),
        integration: Integration::ALL
            .into_iter()
            .find(|i| t["integration"] == i.id()),
        task: t["task"].as_str(),
    })
}

/// Without its integration nothing can start a workflow template, and a
/// built-in agent has nothing to do.
fn usable(template: &Value) -> bool {
    Integration::ALL
        .iter()
        .all(|i| (template["trigger"] != i.id() && template["integration"] != i.id()) || i.on())
}

/// Names and purposes for the assistant.
pub(crate) fn names() -> Value {
    let short = |kind| -> Vec<Value> {
        list(kind)
            .iter()
            .filter(|t| usable(t))
            .map(|t| json!({"name":t["name"],"about":t["about"],"type":t["type"],"role":t["role"],"trigger":t["trigger"]}))
            .map(|mut t| {
                t.as_object_mut().unwrap().retain(|_, v| !v.is_null());
                t
            })
            .collect()
    };
    json!({"agents":short("agents"),"steps":short("steps"),"workflows":short("workflows")})
}
pub(crate) fn show(name: &str) -> Value {
    ["agents", "steps", "workflows"]
        .iter()
        .find_map(|kind| find(kind, name))
        .filter(|t| usable(t))
        .cloned()
        .unwrap_or_default()
}

/// Replaces "template" with the fields of that template. Given fields win.
pub(crate) fn fill(kind: &str, fields: &mut Map<String, Value>) -> Result<()> {
    let Some(name) = fields.remove("template") else {
        return Ok(());
    };
    let source = name
        .as_str()
        .and_then(|name| find(kind, name))
        .ok_or_else(|| {
            Problem::invalid(format!(
                "There is no template {name} for {kind}. Read the templates for the exact names."
            ))
        })?;
    for key in ["expertise", "type", "instructions", "criteria"] {
        if let Some(value) = source.get(key) {
            fields.entry(key).or_insert_with(|| value.clone());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{agents::Agent, workflow::Flow};
    use std::collections::HashSet;

    fn text(value: &Value) -> &str {
        value.as_str().unwrap()
    }

    fn filled(kind: &str, fields: &mut Map<String, Value>) {
        if let Err(problem) = fill(kind, fields) {
            panic!("{problem}");
        }
    }

    #[test]
    fn templates_have_unique_names_and_fit_the_limits() {
        let mut names = HashSet::new();
        for kind in ["agents", "steps", "workflows"] {
            for t in list(kind) {
                let name = text(&t["name"]);
                assert!(names.insert(name), "{name} is used twice");
                assert!((1..=100).contains(&name.len()));
                for field in ["about", "source"] {
                    assert!(!text(&t[field]).is_empty(), "{name} has no {field}");
                }
                let all = t.to_string().to_lowercase();
                for word in ["sudo", "ubuntu", "virtual machine", "git push", "no tools"] {
                    assert!(!all.contains(word), "{name} mentions {word}");
                }
            }
        }
        for t in list("agents") {
            assert!(text(&t["expertise"]).len() <= 8000);
            let mut fields = Map::from_iter([("template".to_owned(), t["name"].clone())]);
            filled("agents", &mut fields);
            fields.insert("model".into(), json!("m"));
            serde_json::from_value::<Agent>(Value::Object(fields)).unwrap();
        }
        for t in list("steps") {
            assert!(find("agents", text(&t["role"])).is_some());
            assert!(["read", "write"].contains(&text(&t["type"])));
        }
    }

    #[test]
    fn every_workflow_template_is_valid_for_its_trigger() {
        for t in list("workflows") {
            let mut steps = t["steps"].as_array().unwrap().clone();
            for step in &mut steps {
                let step = step.as_object_mut().unwrap();
                if step.contains_key("template") {
                    step.insert("actor".into(), json!("someone"));
                }
                filled("steps", step);
            }
            let first = steps[0]["id"].clone();
            let mut flow = json!({"entry":""});
            match text(&t["trigger"]) {
                "pull" => flow["entry"] = first,
                "merge" => flow["merged"] = json!([{"branch":"main","entry":first}]),
                "issue" => {
                    flow["triggers"] =
                        json!([{"on":"issue","id":"ready","entry":first,"label":"ready-for-dev"}])
                }
                "schedule" => {
                    flow["triggers"] = json!([{"on":"schedule","id":"daily","entry":first,"time":"02:00","zone":"UTC"}])
                }
                "slack" => {
                    flow = json!(Flow::only_requests());
                    flow["steps"][1]["yes"] = first;
                    steps.splice(0..0, flow["steps"].as_array().unwrap().clone());
                }
                other => panic!("unknown trigger {other}"),
            }
            flow["steps"] = json!(steps);
            let flow: Flow = serde_json::from_value(flow).unwrap();
            if let Err(problem) = flow.validate() {
                panic!("{}: {problem}", t["name"]);
            }
            // Reviews on GitHub and pushes to a pull request stay the user's own decision.
            assert!(flow.steps.iter().all(|s| !s.publish && !s.push));
        }
    }

    #[test]
    fn given_fields_win_over_the_template() {
        let mut fields = json!({"template":"Code review","criteria":"Mine"});
        let fields = fields.as_object_mut().unwrap();
        filled("steps", fields);
        assert_eq!(fields["criteria"], "Mine");
        assert_eq!(fields["type"], "read");
        assert!(!fields.contains_key("template"));
        let mut wrong = Map::from_iter([("template".to_owned(), json!("Code reviewer"))]);
        assert!(fill("steps", &mut wrong).is_err());
    }
}
