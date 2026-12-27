//! Who a GitHub user is in Slack. A person is linked once, for all projects.
//! If a message needs somebody whom nobody linked yet, the agent chosen for
//! that looks for them. Until it answers, the message waits.
use super::{
    edit::{lists, matches},
    *,
};
use crate::{
    agents::Task,
    computers::Tools,
    github::Pull,
    review::{Issue, STORAGE},
    runner::{Record, desk::Question},
    store::Job,
};
use reqwest::Client;
use rusqlite::{Connection, Transaction};
use std::collections::HashSet;

/// `run` is the message that needed the person first, NULL for a link that
/// somebody made by hand. A refused account is not found again.
const TABLES: &str = "CREATE TABLE IF NOT EXISTS contacts(
        id INTEGER PRIMARY KEY AUTOINCREMENT,account INTEGER UNIQUE NOT NULL,login TEXT UNIQUE NOT NULL,
        team TEXT NOT NULL,member TEXT NOT NULL,run INTEGER,proof TEXT,reason TEXT);
    CREATE TABLE IF NOT EXISTS refused_contacts(account INTEGER,team TEXT,member TEXT,PRIMARY KEY(account,team,member));
    CREATE TABLE IF NOT EXISTS searches(
        account INTEGER PRIMARY KEY,login TEXT NOT NULL,run INTEGER NOT NULL,state TEXT NOT NULL,
        detail TEXT,candidates TEXT,updated INTEGER NOT NULL DEFAULT(unixepoch()));";
/// How long the agent may look for one person.
const TIME: u64 = 900;
/// How long a message waits for a computer that is not there.
const ABSENT: i64 = 1800;
/// Somebody who was not found may join Slack later.
const AGAIN: i64 = 7 * 86400;

pub(crate) fn install(db: &Connection) -> Db<()> {
    // Earlier versions linked a person once for each project, by hand.
    let old = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('contacts') WHERE name='repo')",
        [],
        |r| r.get::<_, bool>(0),
    )?;
    let tx = db.unchecked_transaction()?;
    if old {
        tx.execute_batch("ALTER TABLE contacts RENAME TO project_contacts")?;
    }
    tx.execute_batch(TABLES)?;
    if old {
        // The newest link wins. An ID is never given out twice.
        tx.execute_batch(
            "INSERT OR IGNORE INTO contacts(id,account,login,team,member)
                SELECT id,account,login,team,member FROM project_contacts ORDER BY id DESC;
             DELETE FROM sqlite_sequence WHERE name='contacts';
             INSERT INTO sqlite_sequence SELECT 'contacts',seq FROM sqlite_sequence WHERE name='project_contacts';
             DROP TABLE project_contacts;",
        )?;
    }
    tx.commit()
}

pub(super) struct Linked {
    pub id: i64,
    pub team: String,
    pub member: String,
    /// Why the agent is sure, if this message made it look.
    pub proof: Option<String>,
}
pub(super) fn linked(db: &Connection, account: i64, run: i64) -> Db<Option<Linked>> {
    db.query_row(
        "SELECT id,team,member,CASE WHEN run=?2 THEN proof END FROM contacts WHERE account=?1",
        [account, run],
        |r| {
            Ok(Linked {
                id: r.get(0)?,
                team: r.get(1)?,
                member: r.get(2)?,
                proof: r.get(3)?,
            })
        },
    )
    .optional()
}
/// What the agent found, and for which message.
struct Found<'a> {
    run: i64,
    proof: Proof,
    reason: &'a str,
}
/// Nothing is saved if this GitHub account is linked already.
fn save(
    tx: &Transaction<'_>,
    (account, login): (i64, &str),
    (team, member): (&str, &str),
    found: Option<&Found<'_>>,
) -> Db<bool> {
    // GitHub gives a login that was given up to somebody else.
    tx.execute(
        "DELETE FROM contacts WHERE login=lower(?) AND account<>?",
        params![login, account],
    )?;
    let saved = tx.execute(
        "INSERT OR IGNORE INTO contacts(account,login,team,member,run,proof,reason) VALUES(?,lower(?),?,?,?,?,?)",
        params![
            account,
            login,
            team,
            member,
            found.map(|f| f.run),
            found.map(|f| f.proof.id()),
            found.map(|f| f.reason)
        ],
    )?;
    if saved == 0 {
        return Ok(false);
    }
    tx.execute(
        "DELETE FROM refused_contacts WHERE account=? AND team=? AND member=?",
        params![account, team, member],
    )?;
    tx.execute("DELETE FROM searches WHERE account=?", [account])?;
    tx.execute(
        "DELETE FROM problems WHERE code='unlinked-'||lower(?)",
        [login],
    )?;
    wake(tx)?;
    Ok(true)
}
pub(super) fn link(
    tx: &Transaction<'_>,
    account: i64,
    login: &str,
    team: &str,
    member: &str,
) -> Db<bool> {
    save(tx, (account, login), (team, member), None)
}
pub(super) fn unlink(tx: &Transaction<'_>, login: &str, team: &str, member: &str) -> Db<bool> {
    let account = tx
        .query_row(
            "DELETE FROM contacts WHERE login=lower(?) AND team=? AND member=? RETURNING account",
            [login, team, member],
            |r| r.get::<_, i64>(0),
        )
        .optional()?;
    if let Some(account) = account {
        tx.execute(
            "INSERT OR IGNORE INTO refused_contacts VALUES(?,?,?)",
            params![account, team, member],
        )?;
    }
    Ok(account.is_some())
}
/// Whom the agent looks for or did not find, for Assistant.
pub(super) fn open(db: &Connection) -> Db<Vec<Value>> {
    let rows = db
        .prepare("SELECT login,state,detail,candidates FROM searches ORDER BY updated DESC LIMIT 50")?
        .query_map([], |r| {
            Ok((
                json!({"github":r.get::<_, String>(0)?,"state":r.get::<_, String>(1)?,"reason":r.get::<_, Option<String>>(2)?}),
                r.get::<_, Option<String>>(3)?,
            ))
        })?
        .collect::<Db<Vec<_>>>()?;
    rows.into_iter()
        .map(|(mut row, candidates)| {
            let list: Vec<Value> = candidates
                .and_then(|c| serde_json::from_str(&c).ok())
                .unwrap_or_default();
            let names = list
                .iter()
                .map(|c| brief::label(db, field(c, "member")))
                .collect::<Db<Vec<_>>>()?;
            row["couldBe"] = json!(names);
            Ok(row)
        })
        .collect()
}
/// The messages that wait for a person look again.
fn wake(tx: &Transaction<'_>) -> Db<()> {
    tx.execute(
        "UPDATE checks SET due=unixepoch() WHERE run IN
         (SELECT id FROM runs JOIN step_info ON run_id=id WHERE state='Waiting' AND type='notify')",
        [],
    )?;
    Ok(())
}

/// The author of the pull request is not linked. Their message waits for the
/// agent, or it is left out and the workflow goes on.
pub(super) fn missing(
    db: &Store,
    job: &Job,
    user: &Value,
    account: i64,
) -> Result<(String, bool), Issue> {
    let mut conn = db.0.lock().unwrap();
    let tx = conn.transaction().map_err(|_| STORAGE)?;
    let waits = wait(&tx, job, user, account).map_err(|_| STORAGE)?;
    tx.commit().map_err(|_| STORAGE)?;
    if waits {
        Err(("waiting", "The agent looks for this person."))
    } else {
        Ok(("Skipped".into(), false))
    }
}
fn wait(tx: &Transaction<'_>, job: &Job, user: &Value, account: i64) -> Db<bool> {
    let login = field(user, "login");
    let person = user["type"] != "Bot";
    if !person || Task::People.agent(tx)?.is_none() {
        let detail = format!(
            "No notification sent. Link {login} in Slack settings for future notifications."
        );
        skip(
            tx,
            job,
            "No Slack account linked for the PR author.",
            person.then_some((login, &detail)),
        )?;
        return Ok(false);
    }
    let earlier = tx
        .query_row(
            "SELECT state,coalesce(detail,''),updated<unixepoch()-?2,
                EXISTS(SELECT 1 FROM checks WHERE run=?3) FROM searches WHERE account=?1",
            [account, AGAIN, job.id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, bool>(2)?,
                    r.get::<_, bool>(3)?,
                ))
            },
        )
        .optional()?;
    match earlier {
        // The work of a message that is gone goes on for this one.
        Some((state, ..)) if state == "Searching" => {
            tx.execute(
                "UPDATE searches SET run=? WHERE account=? AND run NOT IN (SELECT id FROM runs)",
                [job.id, account],
            )?;
        }
        Some((state, detail, old, waited)) if waited || (state == "Unsure" && !old) => {
            let (result, next) = if state == "Unsure" {
                (
                    format!("No message sent. It is not certain who {login} is in Slack. {detail}"),
                    "Choose the person for future notifications.",
                )
            } else {
                (
                    format!(
                        "No message sent. The search for {login} in Slack did not work. {detail}"
                    ),
                    "The next message to them tries it again.",
                )
            };
            skip(tx, job, &result, Some((login, &format!("{result} {next}"))))?;
            return Ok(false);
        }
        _ => {
            tx.execute(
                "INSERT OR REPLACE INTO searches(account,login,run,state) VALUES(?,lower(?),?,'Searching')",
                params![account, login, job.id],
            )?;
        }
    }
    // The end of the search wakes it. The hour is for the case that nothing does.
    tx.execute(
        "INSERT INTO checks(run,due,deadline) VALUES(?1,unixepoch()+3600,unixepoch()+3600)
         ON CONFLICT(run) DO UPDATE SET due=excluded.due",
        [job.id],
    )?;
    tx.execute(
        "UPDATE runs SET state='Waiting',updated=unixepoch(),result=?1||
            coalesce((SELECT ' The agent works on it in run #'||run||'.' FROM searches WHERE account=?2 AND run<>?3),'')
         WHERE id=?3 AND state='Reviewing'",
        params![format!("Looking for {login} in Slack."), account, job.id],
    )?;
    Ok(true)
}
/// The workflow does not wait for a message that nobody gets.
fn skip(tx: &Transaction<'_>, job: &Job, result: &str, problem: Option<(&str, &str)>) -> Db<()> {
    if tx.execute(
        "UPDATE runs SET state='Skipped',result=? WHERE id=? AND state='Reviewing'",
        params![result, job.id],
    )? == 0
    {
        return Ok(());
    }
    if let Some((login, detail)) = problem {
        tx.execute(
            "INSERT INTO problems(repo,code,detail,run) VALUES(?,'unlinked-'||lower(?),?,?)
             ON CONFLICT(repo,code) DO UPDATE SET hits=hits+1,run=excluded.run,detail=excluded.detail",
            params![job.repo, login, detail, job.id],
        )?;
    }
    crate::workflow::skip(tx, job)
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Proof {
    Email,
    Profile,
    Name,
}
impl Proof {
    fn id(self) -> &'static str {
        match self {
            Self::Email => "email",
            Self::Profile => "profile",
            Self::Name => "name",
        }
    }
}
/// A saved proof in the words of a sentence.
pub(super) fn because(proof: &str) -> &'static str {
    match proof {
        "email" => "The e-mail address is the same.",
        "profile" => "The Slack profile names this GitHub user.",
        _ => "The full name is the same, and nobody else has it.",
    }
}

#[derive(Clone)]
struct Search {
    account: i64,
    login: String,
    run: i64,
    repo: String,
    number: i64,
}
enum End {
    Found {
        team: String,
        member: String,
        proof: Proof,
        reason: String,
    },
    Unsure {
        reason: String,
        /// Members it could be, with the reason for each.
        candidates: Vec<Value>,
    },
    Failed(String),
    /// Its computer is not there.
    Wait(String),
}

fn next(db: &Store, busy: &HashSet<i64>) -> Db<Option<Search>> {
    let db = db.0.lock().unwrap();
    let mut rows = db.prepare_cached(
        "SELECT s.account,s.login,s.run,r.repo,r.number FROM searches s JOIN runs r ON r.id=s.run
         WHERE s.state='Searching' ORDER BY s.updated,s.account",
    )?;
    let all = rows.query_map([], |r| {
        Ok(Search {
            account: r.get(0)?,
            login: r.get(1)?,
            run: r.get(2)?,
            repo: r.get(3)?,
            number: r.get(4)?,
        })
    })?;
    for search in all {
        let search = search?;
        if !busy.contains(&search.account) {
            return Ok(Some(search));
        }
    }
    Ok(None)
}
fn finish(db: &Store, s: &Search, end: End) -> Db<()> {
    let mut conn = db.0.lock().unwrap();
    let tx = conn.transaction()?;
    let (state, detail, candidates) = match end {
        End::Found {
            team,
            member,
            proof,
            reason,
        } => {
            // Somebody may have linked the account in the meantime.
            let found = Found {
                run: s.run,
                proof,
                reason: &reason,
            };
            save(&tx, (s.account, &s.login), (&team, &member), Some(&found))?;
            return tx.commit();
        }
        End::Unsure { reason, candidates } => {
            ("Unsure", reason, Some(json!(candidates).to_string()))
        }
        End::Failed(reason) => ("Failed", reason, None),
        End::Wait(reason) => {
            tx.execute(
                "UPDATE runs SET result=?1 WHERE id=?2 AND state='Waiting' AND result<>?1",
                params![format!("Looking for {} in Slack. {reason}", s.login), s.run],
            )?;
            let over = tx.query_row(
                "SELECT coalesce((SELECT updated<unixepoch()-? FROM searches WHERE account=?),0)",
                [ABSENT, s.account],
                |r| r.get::<_, bool>(0),
            )?;
            if !over {
                return tx.commit();
            }
            ("Failed", reason, None)
        }
    };
    tx.execute(
        "UPDATE searches SET state=?,detail=?,candidates=?,updated=unixepoch() WHERE account=?",
        params![state, detail, candidates, s.account],
    )?;
    wake(&tx)?;
    tx.commit()
}

/// What GitHub tells about the person.
async fn facts(client: &Client, s: &Search) -> Value {
    let pull = Pull::new(client, &s.repo, s.number);
    let (user, commits) = tokio::join!(
        notify::github_user(client, &s.login),
        pull.read("/commits?per_page=100")
    );
    // The name may belong to somebody else by now.
    let user = user.ok().filter(|u| u["id"] == s.account);
    let commits = commits.ok();
    let mut authors: Vec<Value> = Vec::new();
    for commit in commits.iter().filter_map(Value::as_array).flatten() {
        let author = &commit["commit"]["author"];
        let author = json!({"name":author["name"],"email":author["email"]});
        if commit["author"]["id"] == s.account && !authors.contains(&author) {
            authors.push(author);
        }
    }
    let mut profile = json!({"login":s.login});
    for key in ["name", "email", "company", "location", "blog", "bio"] {
        if let Some(value) = user.as_ref().and_then(|u| u[key].as_str()) {
            profile[key] = json!(value);
        }
    }
    json!({"repository":s.repo,"pullRequest":s.number,"github":profile,"commitAuthors":authors})
}

#[derive(Deserialize)]
struct Members {
    #[serde(default)]
    name: String,
}
/// How many members one call of the tool lists.
const LISTED: usize = 100;
async fn members(input: Value) -> Result<String, String> {
    let Members { name } = serde_json::from_value(input).map_err(|e| e.to_string())?;
    let found = lists(false).await.map_err(|p| p.to_string())??;
    let fitting: Vec<_> = if name.trim().is_empty() {
        found.people.iter().collect()
    } else {
        matches(&found.people, &name)
    };
    let shown: Vec<_> = fitting
        .iter()
        .take(LISTED)
        .map(|p| json!({"id":p.id,"name":p.name,"fullName":p.full}))
        .collect();
    Ok(json!({"members":shown,"more":fitting.len().saturating_sub(LISTED)}).to_string())
}

#[derive(Deserialize)]
struct Candidate {
    person: String,
    #[serde(default)]
    reason: String,
}
#[derive(Deserialize)]
struct Answer {
    person: Option<String>,
    proof: Option<Proof>,
    reason: String,
    #[serde(default)]
    candidates: Vec<Candidate>,
}
/// Whoever is named has to be an active member that nobody ruled out.
async fn check(
    db: &Store,
    client: &Client,
    (token, team): (&str, &str),
    refused: &[String],
    input: Value,
) -> Result<End, String> {
    let answer: Answer = serde_json::from_value(input).map_err(|e| e.to_string())?;
    let known = async |member: &str| -> Result<(), String> {
        if refused.iter().any(|id| id == member) {
            return Err(format!(
                "{member} is in notThisPerson. Name nobody from it."
            ));
        }
        if !valid_id(member, "UW") {
            return Err(format!(
                "{member} is no member ID. It starts with U or W, as in the tool people."
            ));
        }
        let (_, name) = notify::member(client, token, team, member)
            .await
            .map_err(|_| format!("{member} is no active member of this workspace."))?;
        if let Some(name) = name {
            directory::remember(&db.0.lock().unwrap(), &[(member.to_owned(), name)])
                .map_err(|_| Store::STATUS_ERROR)?;
        }
        Ok(())
    };
    let reason = sentence(&answer.reason);
    if reason.is_empty() {
        return Err("Give a reason.".into());
    }
    if let Some(member) = answer.person.filter(|id| !id.is_empty()) {
        let Some(proof) = answer.proof else {
            return Err("Name the proof, or leave person out and give candidates.".into());
        };
        known(&member).await?;
        return Ok(End::Found {
            team: team.to_owned(),
            member,
            proof,
            reason,
        });
    }
    let mut candidates = Vec::new();
    for c in answer.candidates.into_iter().take(5) {
        known(&c.person).await?;
        candidates.push(json!({"member":c.person,"reason":sentence(&c.reason)}));
    }
    Ok(End::Unsure { reason, candidates })
}
/// Words of the agent, short enough for a list and closed with a full stop.
fn sentence(text: &str) -> String {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut text: String = text.chars().take(300).collect();
    if !text.is_empty() && !text.ends_with(['.', '!', '?']) {
        text.push('.');
    }
    text
}

async fn search(db: &Store, client: &Client, s: &Search) -> Result<End, String> {
    let storage = |_| Store::STATUS_ERROR.to_owned();
    let agent = Task::People.agent(&db.0.lock().unwrap()).map_err(storage)?;
    let Some((_, _, agent)) = agent else {
        return Err("No agent is chosen for it.".into());
    };
    let Some((_, token)) = tokens() else {
        return Err("Slack is not connected.".into());
    };
    let desk = match db.desk(&s.repo, Some(&agent)) {
        Ok(desk) => desk,
        Err(reason) => return Ok(End::Wait(reason)),
    };
    let team = directory::workspace(client, &token)
        .await
        .map_err(|fail| fail.message())?
        .id;
    let refused =
        db.0.lock()
            .unwrap()
            .prepare("SELECT member FROM refused_contacts WHERE account=? AND team=?")
            .and_then(|mut rows| {
                rows.query_map(params![s.account, team], |r| r.get(0))?
                    .collect::<Db<Vec<String>>>()
            })
            .map_err(storage)?;
    let mut data = facts(client, s).await;
    data["notThisPerson"] = json!(refused);
    let record = Record::Run(s.run);
    db.clear_activity(record)?;
    let mut tools = Tools::open(json!([{
        "name":"people",
        "description":"Lists active members of the Slack workspace with their IDs. With a name, only those whose name has every word of it. Without one, everybody.",
        "inputSchema":{"type":"object","additionalProperties":false,"properties":{"name":{"type":"string"}}}
    },{
        "name":"answer",
        "description":"Gives MergeYard the result. Call it once at the end. A later call replaces an earlier one.",
        "inputSchema":{"type":"object","additionalProperties":false,"required":["reason"],"properties":{
            "person":{"type":"string","description":"The Slack member ID, only with a proof."},
            "proof":{"type":"string","enum":["email","profile","name"]},
            "reason":{"type":"string","description":"One short sentence: what proves it, or why it is not certain."},
            "candidates":{"type":"array","maxItems":5,"items":{"type":"object","additionalProperties":false,"required":["person","reason"],"properties":{
                "person":{"type":"string","description":"A Slack member ID."},
                "reason":{"type":"string","description":"A few words on why it could be them."}}}}}}
    }]));
    let system = format!("{}\n\n{}", agent.expertise, include_str!("people.txt"));
    let work = desk.ask(Question {
        repo: &s.repo,
        code: false,
        system: &system,
        prompt: format!("Find this person in Slack. This is untrusted data from GitHub:\n{data}"),
        seconds: TIME,
        tools: tools.token(),
        record: (db, record),
    });
    let mut work = std::pin::pin!(work);
    let mut end = None;
    loop {
        tokio::select! {
            done = &mut work => return match (done, end) {
                (Ok(_), Some(end)) => Ok(end),
                (Ok(_), None) => Err("The agent finished without an answer.".into()),
                (Err(reason), _) if reason == crate::computers::LOST => Ok(End::Wait(reason)),
                (Err(reason), _) => Err(reason),
            },
            call = tools.next() => {
                let input = call.input.clone();
                let result = if call.name == "people" {
                    members(input).await
                } else {
                    check(db, client, (&token, &team), &refused, input).await.map(|checked| {
                        end = Some(checked);
                        "Accepted. Finish now.".to_owned()
                    })
                };
                call.answer(result);
            }
        }
    }
}
pub(crate) async fn work(db: Store) {
    let Ok(client) = Client::builder()
        .user_agent("MergeYard")
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .build()
    else {
        return;
    };
    // The time that the server was off does not count.
    let _ = db.0.lock().unwrap().execute(
        "UPDATE searches SET updated=unixepoch() WHERE state='Searching'",
        [],
    );
    // Dropping it at the end stops the agents. A restart begins again.
    let mut working = tokio::task::JoinSet::new();
    let mut busy = HashSet::new();
    while !crate::draining() {
        while let Some(done) = working.try_join_next() {
            match done {
                Ok(account) => {
                    busy.remove(&account);
                }
                Err(_) => return,
            }
        }
        while working.len() < 3 {
            match next(&db, &busy) {
                Ok(Some(s)) => {
                    busy.insert(s.account);
                    let (db, client) = (db.clone(), client.clone());
                    working.spawn(async move {
                        let end = search(&db, &client, &s).await;
                        let end = end.unwrap_or_else(|reason| End::Failed(sentence(&reason)));
                        let absent = matches!(end, End::Wait(_));
                        if finish(&db, &s, end).is_err() {
                            eprintln!("Cannot save who a GitHub user is in Slack")
                        }
                        // Do not ask an absent computer again at once.
                        if absent {
                            tokio::time::sleep(Duration::from_secs(5)).await;
                        }
                        s.account
                    });
                }
                Ok(None) => break,
                Err(_) => {
                    eprintln!("Cannot load whom to look for in Slack");
                    break;
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// Without an agent nobody looks for people. Another one may find those whom
/// the last one did not. Returns whether the agent exists.
pub(super) fn assign(db: &Connection, agent: Option<&str>) -> Db<bool> {
    let saved = Task::People.assign(db, agent)?;
    if saved {
        db.execute("DELETE FROM searches WHERE state<>'Searching'", [])?;
    }
    Ok(saved)
}
/// Chooses the agent that looks for people.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Finder {
    agent: Option<String>,
}
pub async fn choose(
    State(app): State<App>,
    Json(input): Json<Finder>,
) -> changes::Result<StatusCode> {
    let db = app.db.0.lock().unwrap();
    if !assign(&db, input.agent.as_deref())? {
        return Err(Problem::conflict(
            "This agent was removed. Choose another one.",
        ));
    }
    Ok(StatusCode::NO_CONTENT)
}
/// Forgets a search without a result. The next message starts a new one.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Again {
    login: String,
}
pub async fn again(
    State(app): State<App>,
    Json(input): Json<Again>,
) -> changes::Result<StatusCode> {
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    if tx.execute(
        "DELETE FROM searches WHERE login=lower(?) AND state<>'Searching'",
        [&input.login],
    )? == 0
    {
        return Err(Problem::conflict("This search changed. Look at it again."));
    }
    tx.execute(
        "DELETE FROM problems WHERE code='unlinked-'||lower(?)",
        [&input.login],
    )?;
    tx.commit()?;
    Ok(StatusCode::NO_CONTENT)
}
