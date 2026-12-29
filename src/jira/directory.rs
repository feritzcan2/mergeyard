//! What Assistant can choose from: projects by name and their components.
use super::*;
use serde_json::json;
use std::{collections::HashMap, time::Instant};

const KEPT: Duration = Duration::from_secs(120);
/// Assistant sees one page. Sites with more projects need the key itself.
const MOST: usize = 100;
type Known = HashMap<Option<String>, (Instant, Value)>;
static KNOWN: LazyLock<Mutex<(Option<Account>, Known)>> = LazyLock::new(Default::default);

async fn projects(jira: &Jira) -> Probe<Value> {
    let request = jira.request(Method::GET, "/project/search").query(&[
        ("maxResults", MOST.to_string().as_str()),
        ("orderBy", "key"),
    ]);
    let found = jira
        .read(
            request,
            "Jira did not list the projects of the connected account.",
        )
        .await?;
    let list: Vec<_> = found["values"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|p| json!({"key":p["key"],"name":p["name"]}))
        .collect();
    Ok(json!({"site":jira.account.site,"projects":list,"more":found["isLast"] == false}))
}
impl Jira {
    pub(super) async fn components(&self, project: &str) -> Probe<Vec<String>> {
        let request = self.request(Method::GET, &format!("/project/{project}/components"));
        let refused = format!(
            "Jira shows no project {project} to the connected account. Check its key and give the account access to it in Jira."
        );
        let found = self.read(request, &refused).await?;
        Ok(found
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|c| c["name"].as_str().map(str::to_owned))
            .collect())
    }
}
async fn components(jira: &Jira, key: &str) -> Probe<Value> {
    let mut list = jira.components(key).await?;
    list.truncate(200);
    Ok(json!({"site":jira.account.site,"project":key,"components":list}))
}

/// Asks Jira before a read, because the read itself holds the database.
pub(crate) async fn load(key: Option<&str>) {
    let Some(account) = account() else {
        return;
    };
    let key = key.map(str::to_uppercase);
    {
        let mut known = KNOWN.lock().unwrap();
        if known.0.as_ref() != Some(&account) {
            *known = (Some(account.clone()), HashMap::new());
        }
        if known.1.get(&key).is_some_and(|(at, _)| at.elapsed() < KEPT) {
            return;
        }
    }
    let found = match (Jira::saved().await, &key) {
        (Ok(jira), None) => projects(&jira).await,
        (Ok(jira), Some(key)) if watch::valid_project(key) => components(&jira, key).await,
        (Ok(_), Some(_)) => Err(Fail::Rejected(
            "Use the key of a project, such as APP.".into(),
        )),
        (Err(fail), _) => Err(fail),
    };
    let mut known = KNOWN.lock().unwrap();
    if known.0.as_ref() == Some(&account) {
        match found {
            Ok(value) => known.1.insert(key, (Instant::now(), value)),
            // The next read asks again.
            Err(fail) => known.1.insert(
                key,
                (
                    Instant::now()
                        .checked_sub(KEPT)
                        .unwrap_or_else(Instant::now),
                    json!({"problem":fail.message()}),
                ),
            ),
        };
    }
}
pub(crate) fn known(key: Option<&str>) -> Value {
    let known = KNOWN.lock().unwrap();
    known
        .1
        .get(&key.map(str::to_uppercase))
        .map_or_else(|| json!({"problem":OFFLINE}), |(_, value)| value.clone())
}
