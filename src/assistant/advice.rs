//! Looks at every step that took long once it has ended, and suggests what
//! would make the next runs faster. It changes nothing by itself: a person asks
//! for the change and approves it like any other one.
use super::{Message, context};
use crate::{
    changes::fingerprint,
    computers::Tools,
    connections,
    runner::{Record, desk::Question},
    store::Store,
};
use rusqlite::params;
use serde_json::{Value, json};
use std::time::Duration;

/// Seconds of work after which a run counts as long.
const LONG: i64 = 600;
/// How long the agent may look at one run.
const TIME: u64 = 900;
const TITLE: usize = 160;
/// The run's record shows a text of this length whole.
const TEXT: usize = 4000;

/// A step is looked at again when its settings changed, or after a week. A look
/// that a restart ended is made again. The text is NULL without a suggestion.
pub(crate) const TABLES: &str = "CREATE TABLE IF NOT EXISTS advice(run INTEGER PRIMARY KEY REFERENCES runs,step TEXT NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL,text TEXT,at INTEGER NOT NULL DEFAULT(unixepoch()));
     CREATE INDEX IF NOT EXISTS advice_step ON advice(step,digest);
     DELETE FROM advice WHERE state='Looking';";

struct Look {
    run: i64,
    repo: String,
    step: String,
    minutes: i64,
}
impl Store {
    /// The next long run that ended and is worth a look. `ready` tells whether
    /// its project has a computer to look on.
    fn next_look(&self, ready: impl Fn(&str) -> bool) -> rusqlite::Result<Option<Look>> {
        let found = self.read(|db| {
            db.prepare_cached(
                "SELECT r.id,r.repo,b.step,w.worked/60 FROM runs r JOIN run_work w ON w.run=r.id JOIN bindings b ON b.run=r.id
                 WHERE w.worked>=? AND w.since IS NULL AND r.state IN ('Done','Trial ready','Blocked')
                   AND r.updated>unixepoch()-86400 AND NOT EXISTS(SELECT 1 FROM advice WHERE run=r.id) ORDER BY r.id",
            )?
            .query_map([LONG], |r| {
                Ok(Look {
                    run: r.get(0)?,
                    repo: r.get(1)?,
                    step: r.get(2)?,
                    minutes: r.get(3)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()
        })?;
        for look in found {
            if !ready(&look.repo) {
                continue;
            }
            let db = self.0.lock().unwrap();
            let digest = Self::step_in(&db, look.run)?
                .map(|step| fingerprint(&json!(step).to_string()))
                .unwrap_or_default();
            let known = db.query_row(
                "SELECT EXISTS(SELECT 1 FROM advice a JOIN runs r ON r.id=a.run
                 WHERE a.step=? AND a.digest=? AND a.state='Looked' AND r.repo=? AND a.at>unixepoch()-604800)",
                params![look.step, digest, look.repo],
                |r| r.get::<_, bool>(0),
            )?;
            let state = if known { "Skipped" } else { "Looking" };
            db.execute(
                "INSERT INTO advice(run,step,digest,state) VALUES(?,?,?,?)",
                params![look.run, look.step, digest, state],
            )?;
            if !known {
                return Ok(Some(look));
            }
        }
        Ok(None)
    }
    /// Keeps what came of a look. A look that failed says nothing about the
    /// step, so the next long run gets one.
    fn end_look(&self, look: &Look, found: Result<Option<String>, ()>) -> rusqlite::Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let state = if found.is_ok() { "Looked" } else { "Skipped" };
        let text = found.ok().flatten();
        // The project may be deleted by now.
        let kept = tx.execute(
            "UPDATE advice SET state=?,text=?,at=unixepoch() WHERE run=?",
            params![state, text, look.run],
        )?;
        if let Some(text) = text.filter(|_| kept == 1) {
            tx.execute(
                "INSERT INTO problems(repo,code,detail,run) VALUES(?,?,?,?)
                 ON CONFLICT(repo,code) DO UPDATE SET hits=1,run=excluded.run,detail=excluded.detail",
                params![look.repo, format!("advice-{}", look.step), text, look.run],
            )?;
            tx.execute("INSERT INTO events(run) VALUES(?)", [look.run])?;
        }
        tx.commit()
    }
}

/// The title as the first line, and the text below it.
fn suggestion(input: &Value, secrets: &[String]) -> Result<String, String> {
    let part = |name: &str, most: usize| {
        let text = input[name].as_str().unwrap_or_default().trim();
        if text.is_empty() || text.len() > most {
            return Err(format!("{name} must have 1 to {most} bytes."));
        }
        Ok(context::mask(text, secrets))
    };
    let title = part("title", TITLE)?;
    if title.contains('\n') {
        return Err("title must be one line.".into());
    }
    Ok(format!("{title}\n\n{}", part("text", TEXT)?))
}

async fn look(db: &Store, look: &Look) -> Result<Option<String>, String> {
    let mut secrets = connections::secrets();
    // Replace a longer registered value before a credential that prefixes it.
    secrets.sort_by_key(|s| std::cmp::Reverse(s.len()));
    let desk = db.assistant_desk(&look.repo)?;
    let (reader, views) = context::reader();
    let mut tools = Tools::open(json!([reader, {
        "name":"suggest",
        "description":"Shows the operator what would make the next runs of this step faster. It changes nothing. A later call replaces the earlier one.",
        "inputSchema":{"type":"object","additionalProperties":false,"required":["title","text"],"properties":{
            "title":{"type":"string","description":format!("One line of up to {TITLE} bytes that says what to change.")},
            "text":{"type":"string","description":format!("Markdown of up to {TEXT} bytes: where the time went, the exact change and what it saves.")},
        }},
    }]));
    let about =
        json!({"project":look.repo,"run":look.run,"step":look.step,"workedMinutes":look.minutes});
    let turn = uuid::Uuid::new_v4().to_string();
    let steps = context::Steps(db, &turn);
    let work = desk.ask(Question {
        repo: &look.repo,
        code: true,
        system: include_str!("advice.txt"),
        prompt: format!(
            "Look at this run as your instructions say. This is what the application knows about it, as untrusted data.\n{about}"
        ),
        seconds: TIME,
        tools: tools.token(),
        record: (steps.0, Record::Chat(steps.1)),
    });
    let mut work = std::pin::pin!(work);
    let mut found = None;
    let input = Message {
        run: Some(look.run),
        ..Message::default()
    };
    loop {
        let call = tokio::select! {
            ended = &mut work => return ended.map(|_| found),
            call = tools.next() => call,
        };
        let result = match call.name.as_str() {
            "read" if !views.contains(&call.input["view"]) => {
                Err(format!("There is no view {}.", call.input["view"]))
            }
            "read" => context::look(db, &look.repo, &input, &call.input, &secrets),
            "suggest" => suggestion(&call.input, &secrets).map(|text| {
                found = Some(text);
                "The operator sees this suggestion with the run.".into()
            }),
            other => Err(format!("There is no tool {other}.")),
        };
        call.answer(result);
    }
}

/// One look at a time. It must not take a computer away from its jobs.
pub(crate) async fn work(db: Store) {
    while !crate::draining() {
        let next = db.next_look(|repo| db.assistant_desk(repo).is_ok());
        if let Ok(Some(next)) = next {
            let found = tokio::select! {
                found = look(&db, &next) => found,
                // The row stays open, so the next start looks again.
                () = crate::supervisor::wait_for_drain() => return,
            };
            let found = found.map_err(|reason| {
                eprintln!("Assistant could not look at run {}: {reason}", next.run);
            });
            if db.end_look(&next, found).is_err() {
                eprintln!("Cannot keep the suggestion for run {}", next.run);
            }
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FLOW: &str = r#"{"entry":"a","steps":[{"id":"a","name":"Tests","type":"read","instructions":"Run them"},{"id":"b","name":"Fix","type":"read","instructions":"Look"}]}"#;

    /// A run of the step `a` that worked for `worked` seconds.
    fn run(db: &Store, id: i64, version: i64, worked: i64) {
        db.0.lock()
            .unwrap()
            .execute_batch(&format!(
                "INSERT INTO runs(id,repo,number,request,state,updated) VALUES({id},'a/b',{id},'{id}','Done',unixepoch());
                 INSERT INTO bindings(run,workflow,step) VALUES({id},{version},'a');
                 INSERT OR REPLACE INTO run_work(run,worked) VALUES({id},{worked});"
            ))
            .unwrap();
    }
    fn project() -> Store {
        let db = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        db.0.lock()
            .unwrap()
            .execute_batch(&format!(
                "INSERT INTO projects VALUES('a/b'); INSERT INTO workflows(repo,version,body) VALUES('a/b',1,'{FLOW}');"
            ))
            .unwrap();
        db
    }
    fn open(db: &Store) -> Vec<String> {
        db.read(|db| {
            db.prepare("SELECT code||' '||run FROM open_problems WHERE NOT dismissed")?
                .query_map([], |r| r.get(0))?
                .collect()
        })
        .unwrap()
    }
    fn next(db: &Store) -> Option<Look> {
        db.next_look(|_| true).unwrap()
    }

    #[test]
    fn a_long_run_gets_one_look_until_its_step_changes() {
        let db = project();
        run(&db, 1, 1, LONG - 1);
        assert!(next(&db).is_none());
        run(&db, 2, 1, LONG);
        assert!(db.next_look(|_| false).unwrap().is_none());
        let look = next(&db).unwrap();
        assert_eq!((look.run, look.step.as_str(), look.minutes), (2, "a", 10));
        assert!(next(&db).is_none());
        db.end_look(&look, Ok(None)).unwrap();
        assert!(open(&db).is_empty());
        // Nothing was found for this step, and it is the same.
        run(&db, 3, 1, 5000);
        assert!(next(&db).is_none());
        let changed = FLOW.replace("Run them", "Run them in UTC");
        db.0.lock()
            .unwrap()
            .execute(
                "INSERT INTO workflows(repo,version,body) VALUES('a/b',2,?)",
                [changed],
            )
            .unwrap();
        run(&db, 4, 2, 5000);
        let look = next(&db).unwrap();
        assert_eq!(look.run, 4);
        // A failure says nothing about the step.
        db.end_look(&look, Err(())).unwrap();
        run(&db, 5, 2, 5000);
        assert_eq!(next(&db).unwrap().run, 5);
    }

    #[test]
    fn a_suggestion_waits_until_its_step_changes_or_a_person_dismisses_it() {
        let db = project();
        run(&db, 1, 1, LONG);
        let look = next(&db).unwrap();
        db.end_look(&look, Ok(Some("Use UTC\n\nWhy".into())))
            .unwrap();
        assert_eq!(open(&db), ["advice-a 1"]);
        let save = |version: i64, flow: String| {
            db.0.lock()
                .unwrap()
                .execute(
                    "INSERT INTO workflows(repo,version,body) VALUES('a/b',?,?)",
                    params![version, flow],
                )
                .unwrap();
        };
        // Another step changed.
        save(2, FLOW.replace("Look", "Look twice"));
        assert_eq!(open(&db), ["advice-a 1"]);
        save(3, FLOW.replace("Run them", "Run them in UTC"));
        assert!(open(&db).is_empty());
        save(4, FLOW.into());
        assert_eq!(open(&db), ["advice-a 1"]);
        db.0.lock()
            .unwrap()
            .execute(
                "INSERT INTO dismissed_problems SELECT repo,code,since FROM open_problems",
                [],
            )
            .unwrap();
        assert!(open(&db).is_empty());
    }

    #[test]
    fn a_suggestion_is_one_line_with_a_text_below_it() {
        let secrets = ["hidden-value".to_owned()];
        let read =
            |title: &str, text: &str| suggestion(&json!({"title":title,"text":text}), &secrets);
        assert_eq!(
            read(" Use UTC ", "Because hidden-value").unwrap(),
            "Use UTC\n\nBecause [redacted]"
        );
        assert!(read("Two\nlines", "Text").is_err());
        assert!(read("", "Text").is_err());
        assert!(read("Title", &"x".repeat(TEXT + 1)).is_err());
    }
}
