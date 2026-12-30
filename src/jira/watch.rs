//! Looks for issues with the label of a trigger.
use super::*;
use crate::{
    store::Store,
    workflow::{
        per_project::PerProject,
        requests,
        triggers::{Trigger, observe},
    },
};
use rusqlite::{Connection, OptionalExtension, Result, Transaction, params};
use serde::Deserialize;
use serde_json::json;
use std::{collections::HashMap, time::Instant};

/// What Jira knows about a task, for its page.
pub(crate) fn section(db: &Connection, task: i64) -> Result<Vec<Value>> {
    db.prepare(
        "SELECT DISTINCT s.snapshot->>'key',s.snapshot->>'url' FROM request_sources s
         JOIN requests q ON q.id=s.request WHERE q.task=? AND s.kind='jira'",
    )?
    .query_map([task], |r| {
        Ok(json!({"label":"Issue","text":r.get::<_, String>(0)?,"url":r.get::<_, String>(1)?}))
    })?
    .collect()
}

pub(crate) const TABLES: &str =
    "CREATE TABLE IF NOT EXISTS jira_site(id INTEGER PRIMARY KEY CHECK(id=1),site TEXT NOT NULL);";
/// What a search needs to match an issue and to name it in the queue. The
/// long texts come when the work starts.
const FIELDS: &str =
    "summary,reporter,assignee,labels,components,status,project,issuetype,priority";
const PAGE: &str = "100";
/// The newest comments that an agent gets, and how much of each.
const COMMENTS: usize = 20;
const COMMENT: usize = 4000;

pub(crate) fn valid_project(key: &str) -> bool {
    (2..=50).contains(&key.len())
        && key.starts_with(|c: char| c.is_ascii_uppercase())
        && key
            .bytes()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_')
}
/// Jira's labels have no spaces.
pub(crate) fn valid_label(label: &str) -> bool {
    (1..=255).contains(&label.chars().count())
        && !label.chars().any(|c| c.is_whitespace() || c.is_control())
}
pub(crate) fn valid_component(name: &str) -> bool {
    (1..=255).contains(&name.chars().count())
        && name.trim() == name
        && !name.chars().any(char::is_control)
}

fn quoted(text: &str) -> String {
    format!("\"{}\"", text.replace('\\', "\\\\").replace('"', "\\\""))
}
fn query(project: &str, label: &str, component: Option<&str>) -> String {
    let mut jql = format!(
        "project = {} AND labels = {}",
        quoted(project),
        quoted(label)
    );
    if let Some(name) = component {
        jql.push_str(&format!(" AND component = {}", quoted(name)));
    }
    jql.push_str(" AND statusCategory != Done ORDER BY created ASC");
    jql
}

#[derive(Deserialize)]
struct Issue {
    id: String,
    key: String,
    fields: Fields,
}
#[derive(Deserialize)]
struct Named {
    name: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Person {
    #[serde(default)]
    account_id: String,
    #[serde(default)]
    display_name: String,
    #[serde(default)]
    account_type: String,
}
impl Person {
    /// Who a task can belong to. An app is nobody who decides or answers.
    fn known(&self) -> Option<Value> {
        (!self.account_id.is_empty() && self.account_type != "app")
            .then(|| json!({"id":self.account_id,"name":self.display_name}))
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    status_category: Category,
}
#[derive(Deserialize)]
struct Category {
    key: String,
}
#[derive(Deserialize)]
struct Project {
    id: String,
}
#[derive(Deserialize)]
struct Comment {
    author: Option<Person>,
    #[serde(default)]
    body: String,
    #[serde(default)]
    created: String,
}
#[derive(Deserialize)]
struct Comments {
    comments: Vec<Comment>,
}
#[derive(Deserialize)]
struct Fields {
    #[serde(default)]
    summary: String,
    description: Option<String>,
    reporter: Option<Person>,
    assignee: Option<Person>,
    #[serde(default)]
    labels: Vec<String>,
    #[serde(default)]
    components: Vec<Named>,
    status: Status,
    project: Project,
    issuetype: Option<Named>,
    priority: Option<Named>,
}
impl Issue {
    fn number(&self) -> Option<i64> {
        self.id.parse().ok()
    }
    fn matches(&self, t: &Trigger) -> bool {
        let Trigger::Jira {
            label, component, ..
        } = t
        else {
            return false;
        };
        let same = |a: &str, b: &str| a.to_lowercase() == b.to_lowercase();
        self.fields.status.status_category.key != "done"
            && self.fields.labels.iter().any(|l| same(l, label))
            && component
                .as_ref()
                .is_none_or(|name| self.fields.components.iter().any(|c| same(&c.name, name)))
    }
    fn snapshot(&self, site: &str, t: &Trigger) -> Value {
        let f = &self.fields;
        let name = |n: &Option<Named>| n.as_ref().map(|n| n.name.clone());
        json!({"kind":"jira","triggerId":t.id(),"id":self.number(),"key":self.key,"title":f.summary,
            "body":f.description.as_deref().unwrap_or_default(),
            "author":f.reporter.as_ref().map_or("", |p| &p.display_name),"labels":f.labels,
            "components":f.components.iter().map(|c| &c.name).collect::<Vec<_>>(),
            "type":name(&f.issuetype),"priority":name(&f.priority),
            "url":format!("https://{site}/browse/{}",self.key),"site":site,"project":f.project.id,
            "owner":f.reporter.as_ref().and_then(Person::known),"developer":f.assignee.as_ref().and_then(Person::known)})
    }
}

const UNREADABLE: &str = "Jira sent an answer that MergeYard cannot read. Try again later.";
fn unreadable() -> Fail {
    Fail::Unavailable(UNREADABLE.into())
}

impl Jira {
    /// All open issues that match a trigger.
    async fn search(&self, t: &Trigger) -> Probe<Vec<(i64, Value)>> {
        let Trigger::Jira {
            project,
            label,
            component,
            ..
        } = t
        else {
            return Ok(Vec::new());
        };
        let jql = query(project, label, component.as_deref());
        let refused = format!("Jira refused to search the project {project}.");
        let mut found = Vec::new();
        let mut next: Option<String> = None;
        loop {
            let mut ask = vec![
                ("jql", jql.as_str()),
                ("fields", FIELDS),
                ("maxResults", PAGE),
            ];
            if let Some(token) = &next {
                ask.push(("nextPageToken", token));
            }
            let request = self.request(Method::GET, "/search/jql").query(&ask);
            let mut page = self.read(request, &refused).await?;
            let Value::Array(rows) = page["issues"].take() else {
                return Err(unreadable());
            };
            for row in rows {
                let issue: Issue = serde_json::from_value(row).map_err(|_| unreadable())?;
                if issue.matches(t) {
                    let id = issue.number().ok_or_else(unreadable)?;
                    found.push((id, issue.snapshot(&self.account.site, t)));
                }
            }
            let token = page["nextPageToken"].as_str().map(str::to_owned);
            // The same token again would never end.
            if token.is_none() || token == next || crate::draining() {
                break;
            }
            next = token;
        }
        // Jira finds nothing in a project that it does not show. Without this
        // question, every issue would look new once it is visible again. It
        // comes last, so it also covers what changed during the search.
        self.exists(project, component.as_deref()).await?;
        Ok(found)
    }
    async fn exists(&self, project: &str, component: Option<&str>) -> Probe<()> {
        let list = self.components(project).await?;
        match component {
            Some(name) if !list.iter().any(|c| c.to_lowercase() == name.to_lowercase()) => {
                Err(Fail::Rejected(format!(
                    "The Jira project {project} has no component {name}."
                )))
            }
            _ => Ok(()),
        }
    }
    /// The issue as it stands now, with its texts. None if it does not match
    /// any more.
    async fn issue(&self, id: i64, t: &Trigger) -> Probe<Option<Value>> {
        let request = self
            .request(Method::GET, &format!("/issue/{id}"))
            .query(&[("fields", format!("{FIELDS},description").as_str())]);
        let refused = "Jira refused to show the issue to the connected account.";
        let Some(body) = self.find(request, refused).await? else {
            return Ok(None);
        };
        let issue: Issue = serde_json::from_value(body).map_err(|_| unreadable())?;
        if issue.number() != Some(id) || !issue.matches(t) {
            return Ok(None);
        }
        let mut snapshot = issue.snapshot(&self.account.site, t);
        let request = self
            .request(Method::GET, &format!("/issue/{id}/comment"))
            .query(&[
                ("orderBy", "-created"),
                ("maxResults", COMMENTS.to_string().as_str()),
            ]);
        let list = self
            .read(request, "Jira refused to show the comments of the issue.")
            .await?;
        let list: Comments = serde_json::from_value(list).map_err(|_| unreadable())?;
        snapshot["comments"] = json!(self.talk(&list.comments));
        Ok(Some(snapshot))
    }
    /// The oldest first, without what MergeYard wrote itself.
    fn talk(&self, newest: &[Comment]) -> String {
        let lines: Vec<_> = newest
            .iter()
            .rev()
            .filter(|c| c.author.as_ref().is_none_or(|a| a.account_id != self.id))
            .map(|c| {
                let author = c.author.as_ref().map_or("Somebody", |a| &a.display_name);
                let body: String = c.body.trim().chars().take(COMMENT).collect();
                format!("{author} · {}\n{body}", c.created)
            })
            .collect();
        lines.join("\n\n")
    }
}

/// The issue behind a start, asked again before its work begins.
pub(crate) async fn current(
    snapshot: &Value,
    t: &Trigger,
) -> std::result::Result<Option<Value>, String> {
    let jira = Jira::saved().await.map_err(Fail::message)?;
    let Some(id) = snapshot["id"].as_i64() else {
        return Ok(None);
    };
    // The number belongs to another issue on another site.
    if snapshot["site"] != jira.account.site.as_str() {
        return Ok(None);
    }
    let fresh = jira.issue(id, t).await.map_err(Fail::message)?;
    // An issue keeps its number when it moves to another project.
    Ok(fresh.filter(|now| now["project"] == snapshot["project"]))
}

/// On another site the same numbers mean other issues. The watches begin
/// again there and skip what matches already.
fn settle_site(tx: &Transaction<'_>, site: &str) -> Result<()> {
    let before: Option<String> = tx
        .query_row("SELECT site FROM jira_site", [], |r| r.get(0))
        .optional()?;
    if before.as_deref() == Some(site) {
        return Ok(());
    }
    if let Some(before) = before {
        tx.execute(
            "UPDATE request_sources SET occurrence=?||':'||occurrence WHERE kind='jira' AND instr(occurrence,':')=0",
            [before],
        )?;
        tx.execute(
            "UPDATE request_sources SET occurrence=substr(occurrence,length(?1)+2)
             WHERE kind='jira' AND substr(occurrence,1,length(?1)+1)=?1||':'",
            [site],
        )?;
        tx.execute(
            "UPDATE trigger_watch SET baseline=NULL WHERE config->>'on'='jira'",
            [],
        )?;
    }
    tx.execute(
        "INSERT INTO jira_site VALUES(1,?) ON CONFLICT(id) DO UPDATE SET site=excluded.site",
        [site],
    )?;
    Ok(())
}

type Version = (i64, i64);
fn watched(db: &Connection) -> Result<Vec<(String, Version)>> {
    db.prepare_cached(
        "SELECT p.repo,(SELECT max(version) FROM workflows WHERE repo=p.repo),p.version FROM policies p
         WHERE p.enabled AND EXISTS(SELECT 1 FROM trigger_watch WHERE repo=p.repo AND config->>'on'='jira')",
    )?
    .query_map([], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?))))?
    .collect()
}

async fn poll(db: &Store, repo: &str, version: Version) -> Result<()> {
    let Some((_, flow)) = db.read(|conn| requests::latest(conn, repo))? else {
        return Ok(());
    };
    let triggers: Vec<_> = flow
        .triggers
        .iter()
        .filter(|t| matches!(t, Trigger::Jira { .. }))
        .collect();
    // All of them or none. Their order decides who starts an issue that
    // several match.
    let read = async {
        let jira = Jira::saved().await?;
        let mut found = Vec::new();
        for t in &triggers {
            found.push((*t, jira.search(t).await?));
        }
        Ok((jira.account, found))
    };
    let read: Probe<_> = tokio::time::timeout(Duration::from_secs(300), read)
        .await
        .unwrap_or_else(|_| Err(Fail::Unavailable("Jira took too long to answer.".into())));
    if crate::draining() {
        return Ok(());
    }
    let mut conn = db.0.lock().unwrap();
    let tx = conn.transaction()?;
    // Never act on what was replaced during the search.
    if !watched(&tx)?.contains(&(repo.to_owned(), version)) {
        return Ok(());
    }
    let changed = match read {
        Ok((account, _)) if self::account().as_ref() != Some(&account) => return Ok(()),
        Ok((account, found)) => {
            settle_site(&tx, &account.site)?;
            observe(&tx, repo, &found)?;
            tx.execute("DELETE FROM problems WHERE repo=? AND code='jira'", [repo])?
        }
        Err(fail) => tx.execute(
            "INSERT INTO problems(repo,code,detail) VALUES(?,'jira',?)
             ON CONFLICT(repo,code) DO UPDATE SET detail=excluded.detail WHERE detail<>excluded.detail",
            params![repo, fail.message()],
        )?,
    };
    if changed != 0 {
        tx.execute("INSERT INTO events(topic) VALUES('projects')", [])?;
    }
    tx.commit()
}

/// Asks Jira about every project each minute, and at once after a change of
/// its workflow, its automation or the connection.
pub(crate) async fn work(db: Store) {
    let fast = cfg!(debug_assertions) && setting("MERGEYARD_FIXTURE_SCAN_SECONDS").is_some();
    let pause = Duration::from_secs(if fast { 1 } else { 60 });
    let mut asked = HashMap::<String, (Version, Option<Account>, Instant)>::new();
    let mut polls = PerProject::default();
    while !crate::draining() {
        match db.read(watched) {
            Ok(list) => {
                asked.retain(|repo, _| list.iter().any(|(r, _)| r == repo));
                let account = account();
                for (repo, version) in list {
                    if asked.get(&repo).is_some_and(|(v, a, at)| {
                        *v == version && *a == account && at.elapsed() < pause
                    }) {
                        continue;
                    }
                    let (db, of) = (db.clone(), repo.clone());
                    if polls.start(&repo, async move {
                        if poll(&db, &of, version).await.is_err() {
                            eprintln!("Cannot record issues of Jira");
                        }
                    }) {
                        asked.insert(repo, (version, account.clone(), Instant::now()));
                    }
                }
            }
            Err(_) => eprintln!("Cannot load the watched Jira projects"),
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    polls.finish().await;
}
