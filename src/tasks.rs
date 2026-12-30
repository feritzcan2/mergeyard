//! What people follow as one piece of work. Everything that enters a workflow
//! is a task: a pull request, an issue, a request in Slack or one start of a
//! schedule. Its runs and requests carry its ID, and each run still knows on
//! which pull request and commit it works. A step tried on its own and a
//! question to an agent are no tasks.
//!
//! The owner asked for the work. The developer takes care of the code, also
//! when an agent writes it. Both are people, and either can be missing.
use crate::{App, changes::Problem};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use rusqlite::{Connection, OptionalExtension, Result, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// An identity is an account in one service, by the ID that never changes.
/// `namespace` is the Slack workspace or the Jira site, and empty for GitHub.
/// `task_pulls` has every pull request that a workflow ran for. An issue or a
/// Slack thread has its request, which names the task.
pub(crate) const TABLES: &str = "CREATE TABLE IF NOT EXISTS identities(
        id INTEGER PRIMARY KEY,provider TEXT NOT NULL,namespace TEXT NOT NULL,subject TEXT NOT NULL,label TEXT NOT NULL,
        UNIQUE(provider,namespace,subject));
    CREATE TABLE IF NOT EXISTS tasks(
        id INTEGER PRIMARY KEY AUTOINCREMENT,repo TEXT NOT NULL REFERENCES projects,title TEXT,
        owner INTEGER REFERENCES identities,developer INTEGER REFERENCES identities,
        created INTEGER NOT NULL DEFAULT(unixepoch()));
    CREATE TABLE IF NOT EXISTS task_pulls(
        repo TEXT NOT NULL,number INTEGER NOT NULL,task INTEGER NOT NULL REFERENCES tasks,PRIMARY KEY(repo,number));
    CREATE INDEX IF NOT EXISTS pulls_of_task ON task_pulls(task);";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Identity {
    provider: String,
    namespace: String,
    subject: String,
    #[serde(skip)]
    label: String,
}
/// Somebody who has a role in a task.
pub(crate) struct Person {
    pub provider: String,
    /// The Slack workspace or the Jira site.
    pub namespace: String,
    pub subject: String,
    pub name: String,
}
impl Identity {
    /// A user as GitHub sends it. A bot is nobody who decides or answers.
    fn github(user: &Value) -> Option<Self> {
        if user["type"] == "Bot" {
            return None;
        }
        Some(Self {
            provider: "github".into(),
            namespace: String::new(),
            subject: user["id"].as_i64()?.to_string(),
            label: user["login"].as_str()?.into(),
        })
    }
    /// Slack's name for a member is kept in `slack_names`.
    pub(crate) fn slack(team: &str, member: &str) -> Self {
        Self {
            provider: "slack".into(),
            namespace: team.into(),
            subject: member.into(),
            label: String::new(),
        }
    }
    fn id(&self, tx: &Connection) -> Result<Option<i64>> {
        tx.query_row(
            "SELECT id FROM identities WHERE provider=? AND namespace=? AND subject=?",
            params![self.provider, self.namespace, self.subject],
            |r| r.get(0),
        )
        .optional()
    }
    fn save(&self, tx: &Connection) -> Result<i64> {
        tx.execute(
            "INSERT INTO identities(provider,namespace,subject,label) VALUES(?,?,?,?)
             ON CONFLICT DO UPDATE SET label=excluded.label WHERE label<>excluded.label",
            params![self.provider, self.namespace, self.subject, self.label],
        )?;
        self.id(tx)?.ok_or(rusqlite::Error::QueryReturnedNoRows)
    }
}

pub(crate) fn add(
    tx: &Connection,
    repo: &str,
    title: Option<&str>,
    owner: Option<&Identity>,
    developer: Option<&Identity>,
) -> Result<i64> {
    let owner = owner.map(|p| p.save(tx)).transpose()?;
    let developer = developer.map(|p| p.save(tx)).transpose()?;
    tx.execute(
        "INSERT INTO tasks(repo,title,owner,developer) VALUES(?,?,?,?)",
        params![repo, title, owner, developer],
    )?;
    Ok(tx.last_insert_rowid())
}

/// The task of what a trigger found. An issue keeps its task when it starts
/// again. Each start of a schedule or for new commits is a task of its own.
pub(crate) fn found(tx: &Connection, repo: &str, kind: &str, source: &Value) -> Result<i64> {
    if matches!(kind, "issue" | "jira") {
        let earlier = tx
            .query_row(
                "SELECT q.task FROM request_sources s JOIN requests q ON q.id=s.request
                 WHERE s.repo=? AND s.kind=? AND s.snapshot->>'id'=? AND s.snapshot->>'site' IS ?
                   AND q.task IS NOT NULL ORDER BY s.request DESC LIMIT 1",
                params![repo, kind, source["id"].as_i64(), source["site"].as_str()],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(task) = earlier {
            return Ok(task);
        }
    }
    let person = |role: &str| {
        Some(Identity {
            provider: if kind == "jira" { "jira" } else { "github" }.into(),
            namespace: source["site"].as_str().unwrap_or_default().into(),
            subject: source[role]["id"].as_str()?.into(),
            label: source[role]["name"].as_str()?.into(),
        })
    };
    add(
        tx,
        repo,
        source["title"].as_str(),
        person("owner").as_ref(),
        person("developer").as_ref(),
    )
}

/// The task of a pull request. One that a job opened belongs to the task that
/// the job worked on, however its title reads.
pub(crate) fn pull(tx: &Connection, repo: &str, pr: &Value) -> Result<i64> {
    let number = pr["number"].as_i64();
    let title = pr["title"].as_str();
    let known = tx
        .query_row(
            "SELECT task FROM task_pulls WHERE repo=? AND number=?",
            params![repo, number],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(task) = known {
        // What a job opened for it came later and does not rename it.
        tx.execute(
            "UPDATE tasks SET title=?2 WHERE id=?1 AND title IS NOT ?2
               AND ?3=(SELECT min(number) FROM task_pulls WHERE task=?1)
               AND NOT EXISTS(SELECT 1 FROM requests WHERE task=?1)",
            params![task, title, number],
        )?;
        return Ok(task);
    }
    // The branch of a fork can have any name.
    let own = pr["head"]["repo"]["full_name"]
        .as_str()
        .is_some_and(|name| name.eq_ignore_ascii_case(repo));
    let branch = pr["head"]["ref"].as_str().filter(|_| own);
    let opened = tx
        .query_row(
            "SELECT r.task FROM published p JOIN runs r ON r.id=p.run
             WHERE p.repo=?1 AND p.target IS NOT NULL AND (p.remote=?2 OR p.branch=?3) AND r.task IS NOT NULL
             ORDER BY p.run DESC LIMIT 1",
            params![repo, number, branch],
            |r| r.get(0),
        )
        .optional()?;
    let task = match opened {
        Some(task) => task,
        None => {
            let author = Identity::github(&pr["user"]);
            add(tx, repo, title, author.as_ref(), author.as_ref())?
        }
    };
    tx.execute(
        "INSERT INTO task_pulls(repo,number,task) VALUES(?,?,?)",
        params![repo, number, task],
    )?;
    Ok(task)
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Role {
    Owner,
    Developer,
}
impl Role {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Owner => "Owner",
            Self::Developer => "Developer",
        }
    }
    /// How a sentence names it, and its column.
    pub(crate) fn word(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Developer => "developer",
        }
    }
}
/// Who has this role in the task that a run works on.
pub(crate) fn person(db: &Connection, run: i64, role: Role) -> Result<Option<Person>> {
    db.query_row(
        &format!(
            "SELECT i.provider,i.namespace,i.subject,
                CASE i.provider WHEN 'slack' THEN coalesce((SELECT name FROM slack_names WHERE id=i.subject),i.subject) ELSE i.label END
             FROM runs r JOIN tasks t ON t.id=r.task JOIN identities i ON i.id=t.{} WHERE r.id=?",
            role.word()
        ),
        [run],
        |r| {
            Ok(Person {
                provider: r.get(0)?,
                namespace: r.get(1)?,
                subject: r.get(2)?,
                name: r.get(3)?,
            })
        },
    )
    .optional()
}
/// Whether somebody chose another developer than the author of the pull
/// request that a run works on, or nobody. A bot never had the role.
pub(crate) fn reassigned(db: &Connection, run: i64, author: &Value) -> Result<bool> {
    let Some(author) = Identity::github(author) else {
        return Ok(false);
    };
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM runs r JOIN tasks t ON t.id=r.task LEFT JOIN identities i ON i.id=t.developer
           WHERE r.id=? AND (i.id IS NULL OR i.provider<>'github' OR i.subject<>?))",
        params![run, author.subject],
        |r| r.get(0),
    )
}
/// What GitHub knows about a task, for its page.
pub(crate) fn github(db: &Connection, task: i64) -> Result<Vec<Value>> {
    let mut facts = db
        .prepare(
            "SELECT DISTINCT s.snapshot->>'number',s.snapshot->>'url' FROM request_sources s
             JOIN requests q ON q.id=s.request WHERE q.task=? AND s.kind='issue'",
        )?
        .query_map([task], |r| {
            Ok(json!({"label":"Issue","text":format!("#{}", r.get::<_, i64>(0)?),"url":r.get::<_, String>(1)?}))
        })?
        .collect::<Result<Vec<_>>>()?;
    let pulls = db
        .prepare(
            "SELECT repo,number FROM task_pulls WHERE task=?1
             UNION SELECT p.repo,p.remote FROM published p JOIN runs r ON r.id=p.run
               WHERE r.task=?1 AND p.target IS NOT NULL AND p.remote IS NOT NULL ORDER BY 2",
        )?
        .query_map([task], |r| {
            let (repo, number): (String, i64) = (r.get(0)?, r.get(1)?);
            Ok(json!({"label":"Pull request","text":format!("#{number}"),
                "url":format!("https://github.com/{repo}/pull/{number}")}))
        })?
        .collect::<Result<Vec<_>>>()?;
    facts.extend(pulls);
    Ok(facts)
}
/// Every change of a role goes through here.
fn assign(tx: &Transaction<'_>, task: i64, role: Role, person: Option<i64>) -> Result<bool> {
    let sql = format!("UPDATE tasks SET {}=? WHERE id=?", role.word());
    if tx.execute(&sql, params![person, task])? == 0 {
        return Ok(false);
    }
    // An open question goes to whoever has the role now.
    crate::integrations::people_changed(tx)?;
    Ok(true)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Change {
    role: Role,
    /// Null leaves the role empty.
    #[serde(deserialize_with = "Option::deserialize")]
    person: Option<Identity>,
}
/// Somebody whom MergeYard has met: in a task, as a developer or in Slack.
fn met(tx: &Transaction<'_>, person: &Identity) -> Result<Option<i64>> {
    if let Some(id) = person.id(tx)? {
        return Ok(Some(id));
    }
    let known = match person.provider.as_str() {
        "github" => tx
            .query_row(
                "SELECT account,login FROM developers WHERE CAST(account AS TEXT)=? AND NOT bot",
                [&person.subject],
                |r| Ok(json!({"id":r.get::<_, i64>(0)?,"login":r.get::<_, String>(1)?})),
            )
            .optional()?
            .and_then(|user| Identity::github(&user)),
        "slack" => tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM slack_names WHERE id=?1 AND id GLOB '[UW]*')
                    AND EXISTS(SELECT 1 FROM slack_status WHERE team=?2)",
                [&person.subject, &person.namespace],
                |r| r.get::<_, bool>(0),
            )?
            .then(|| Identity::slack(&person.namespace, &person.subject)),
        _ => None,
    };
    known.map(|p| p.save(tx)).transpose()
}
/// Changes who a task belongs to. What was already sent stays where it is.
pub async fn change(
    State(app): State<App>,
    Path(id): Path<i64>,
    Json(input): Json<Change>,
) -> crate::changes::Result<StatusCode> {
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    let person = match &input.person {
        Some(person) => Some(met(&tx, person)?.ok_or_else(|| {
            Problem::conflict("MergeYard does not know this person any more. Choose another one.")
        })?),
        None => None,
    };
    if !assign(&tx, id, input.role, person)? {
        return Err(Problem::conflict("This task was deleted."));
    }
    tx.commit()?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;

    fn store() -> Store {
        let store = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        let db = store.0.lock().unwrap();
        db.execute_batch("INSERT INTO projects(repo) VALUES('org/a')")
            .unwrap();
        drop(db);
        store
    }
    fn pr(number: i64, title: &str) -> Value {
        json!({"number":number,"title":title,"user":{"id":7,"login":"dana","type":"User"},
            "head":{"ref":"work","repo":{"full_name":"org/a"}}})
    }
    fn row(db: &Connection, task: i64) -> (Option<String>, Option<String>, Option<String>) {
        db.query_row(
            "SELECT title,(SELECT label FROM identities WHERE id=owner),(SELECT label FROM identities WHERE id=developer)
             FROM tasks WHERE id=?",
            [task],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap()
    }
    fn some(text: &str) -> Option<String> {
        Some(text.into())
    }

    #[test]
    fn a_pull_request_belongs_to_its_author_and_stays_one_task() {
        let store = store();
        let db = store.0.lock().unwrap();
        let task = pull(&db, "org/a", &pr(1, "Fix")).unwrap();
        assert_eq!(row(&db, task), (some("Fix"), some("dana"), some("dana")));
        assert_eq!(pull(&db, "org/a", &pr(1, "Fix it")).unwrap(), task);
        assert_eq!(row(&db, task).0, some("Fix it"));
        let mut bot = pr(2, "Update");
        bot["user"]["type"] = json!("Bot");
        let task = pull(&db, "org/a", &bot).unwrap();
        assert_eq!(row(&db, task), (some("Update"), None, None));
    }

    #[test]
    fn what_a_job_opened_belongs_to_the_task_of_the_job() {
        let store = store();
        let db = store.0.lock().unwrap();
        let task = pull(&db, "org/a", &pr(1, "Fix")).unwrap();
        db.execute_batch(&format!(
            "INSERT INTO runs(id,repo,number,request,state,task) VALUES(1,'org/a',1,'a','Done',{task});
             INSERT INTO published(run,repo,number,branch,target,start,email,remote)
               VALUES(1,'org/a',1,'mergeyard/1-a','main','s','',5);"
        ))
        .unwrap();
        assert_eq!(pull(&db, "org/a", &pr(5, "Follow-up")).unwrap(), task);
        assert_eq!(pull(&db, "org/a", &pr(5, "Renamed")).unwrap(), task);
        assert_eq!(row(&db, task).0, some("Fix"));
        // Nobody told the server yet which number the pull request has.
        let mut early = pr(6, "Early");
        early["head"]["ref"] = json!("mergeyard/1-a");
        assert_eq!(pull(&db, "org/a", &early).unwrap(), task);
        // Somebody else can give the branch of a fork the same name.
        early["number"] = json!(7);
        early["head"]["repo"]["full_name"] = json!("eve/a");
        assert_ne!(pull(&db, "org/a", &early).unwrap(), task);
    }

    #[test]
    fn an_issue_keeps_its_task_and_each_schedule_start_gets_one() {
        let store = store();
        let db = store.0.lock().unwrap();
        let issue = json!({"id":10,"site":"acme","title":"Export",
            "owner":{"id":"ada","name":"Ada"},"developer":null});
        let task = found(&db, "org/a", "jira", &issue).unwrap();
        assert_eq!(row(&db, task), (some("Export"), some("Ada"), None));
        db.execute_batch(&format!(
            "INSERT INTO requests(id,repo,source,task) VALUES(1,'org/a','jira',{task});
             INSERT INTO request_sources(request,repo,trigger_id,kind,occurrence,snapshot)
               VALUES(1,'org/a','t','jira','retired:1','{issue}');"
        ))
        .unwrap();
        assert_eq!(found(&db, "org/a", "jira", &issue).unwrap(), task);
        // The same number on another site is another issue.
        let mut other = issue.clone();
        other["site"] = json!("other");
        assert_ne!(found(&db, "org/a", "jira", &other).unwrap(), task);
        let night = json!({"title":"Nightly"});
        let first = found(&db, "org/a", "schedule", &night).unwrap();
        assert_ne!(found(&db, "org/a", "schedule", &night).unwrap(), first);
    }
}
