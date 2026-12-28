//! Looks at every step that took long once it has ended, and suggests what
//! would make the next runs faster. It changes nothing by itself: a person asks
//! for the change and approves it like any other one.
use super::{Message, context};
use crate::{
    Access, App,
    changes::{self, Problem, verify_admin},
    computers::Tools,
    connections,
    runner::{Record, desk::Question},
    store::Store,
};
use axum::{
    Extension, Json,
    extract::{Path, State},
    http::StatusCode,
};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use std::time::Duration;

/// Seconds of work after which a run counts as long.
const LONG: i64 = 600;
/// How many times as long as the last run that was looked at a run has to take
/// for another look by itself.
const LONGER: i64 = 2;
/// How long the agent may look at one run.
const TIME: u64 = 900;
const TITLE: usize = 160;
/// The run's record shows a text of this length whole.
const TEXT: usize = 4000;

/// A step gets one look by itself, another one if a run takes much longer than
/// the one that was looked at, and one whenever a person asks. A look that a
/// restart ended is made again. The text is NULL without a suggestion.
/// `digest` is of earlier versions. `advice_ways` has how the jobs of the
/// project ran, for a suggestion that is about that.
pub(crate) const TABLES: &str = "CREATE TABLE IF NOT EXISTS advice(run INTEGER PRIMARY KEY REFERENCES runs,step TEXT NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL,text TEXT,at INTEGER NOT NULL DEFAULT(unixepoch()));
     CREATE INDEX IF NOT EXISTS advice_step ON advice(step,digest);
     CREATE TABLE IF NOT EXISTS advice_ways(run INTEGER PRIMARY KEY REFERENCES runs,choice TEXT NOT NULL);
     UPDATE advice SET state='Asked' WHERE state='Looking';";

struct Look {
    run: i64,
    repo: String,
    step: String,
    minutes: i64,
    /// The last run of the step that was looked at, and its minutes.
    earlier: Option<(i64, i64)>,
}
impl Store {
    /// The next run that somebody asked about, or a long one that ended and
    /// whose step had no look yet. `ready` tells whether its project has a
    /// computer to look on.
    fn next_look(&self, ready: impl Fn(&str) -> bool) -> rusqlite::Result<Option<Look>> {
        let found = self.read(|db| {
            db.prepare_cached(
                "SELECT r.id,r.repo,b.step,coalesce(w.worked,0),a.run IS NOT NULL FROM runs r
                   JOIN bindings b ON b.run=r.id LEFT JOIN run_work w ON w.run=r.id LEFT JOIN advice a ON a.run=r.id
                 WHERE a.state='Asked' OR (a.run IS NULL AND w.worked>=? AND w.since IS NULL
                   AND r.state IN ('Done','Trial ready','Blocked') AND r.updated>unixepoch()-86400)
                 ORDER BY a.run IS NULL,r.id",
            )?
            .query_map([LONG], |r| {
                let worked = r.get::<_, i64>(3)?;
                let look = Look {
                    run: r.get(0)?,
                    repo: r.get(1)?,
                    step: r.get(2)?,
                    minutes: worked / 60,
                    earlier: None,
                };
                Ok((look, worked, r.get::<_, bool>(4)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()
        })?;
        for (mut look, worked, asked) in found {
            if !ready(&look.repo) {
                continue;
            }
            let db = self.0.lock().unwrap();
            let last = db
                .query_row(
                    "SELECT a.run,coalesce(w.worked,0),a.state='Asked' FROM advice a JOIN runs r ON r.id=a.run LEFT JOIN run_work w ON w.run=a.run
                     WHERE a.step=? AND a.state IN ('Looked','Asked') AND r.repo=? AND a.run<>?
                     ORDER BY a.state='Asked' DESC,a.at DESC,a.run DESC LIMIT 1",
                    params![look.step, look.repo, look.run],
                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, bool>(2)?)),
                )
                .optional()?;
            // Something new may slow a run that takes at least twice as long.
            let known =
                !asked && last.is_some_and(|(_, before, waits)| waits || worked < LONGER * before);
            look.earlier = last
                .filter(|(.., waits)| !waits)
                .map(|(run, before, _)| (run, before / 60));
            let state = if known { "Skipped" } else { "Looking" };
            db.execute(
                "INSERT INTO advice(run,step,digest,state) VALUES(?,?,'',?)
                 ON CONFLICT(run) DO UPDATE SET state=excluded.state",
                params![look.run, look.step, state],
            )?;
            db.execute("INSERT INTO events(run) VALUES(?)", [look.run])?;
            if !known {
                return Ok(Some(look));
            }
        }
        Ok(None)
    }
    /// Keeps what came of a look. One that failed says nothing about the step,
    /// so an earlier suggestion stays and the next long run gets a look.
    fn end_look(&self, look: &Look, found: Result<Option<Found>, ()>) -> rusqlite::Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        let code = format!("advice-{}", look.step);
        match found {
            Err(()) => {
                tx.execute("UPDATE advice SET state='Failed' WHERE run=?", [look.run])?;
            }
            Ok(found) => {
                let text = found.as_ref().map(|found| &found.text);
                // The project may be deleted by now.
                let kept = tx.execute(
                    "UPDATE advice SET state='Looked',text=?,at=unixepoch() WHERE run=?",
                    params![text, look.run],
                )?;
                tx.execute("DELETE FROM advice_ways WHERE run=?", [look.run])?;
                match found.filter(|_| kept == 1) {
                    Some(found) => {
                        if found.ways {
                            tx.execute(
                                "INSERT INTO advice_ways VALUES(?1,coalesce((SELECT choice FROM project_ways WHERE repo=?2),''))",
                                params![look.run, look.repo],
                            )?;
                        }
                        tx.execute(
                            "INSERT INTO problems(repo,code,detail,run) VALUES(?,?,?,?)
                             ON CONFLICT(repo,code) DO UPDATE SET hits=1,run=excluded.run,detail=excluded.detail",
                            params![look.repo, code, found.text, look.run],
                        )?;
                    }
                    // This look replaces what the earlier one of the run said.
                    None => {
                        tx.execute(
                            "DELETE FROM problems WHERE repo=? AND code=? AND run=?",
                            params![look.repo, code, look.run],
                        )?;
                    }
                }
            }
        }
        tx.execute("INSERT INTO events(run) VALUES(?)", [look.run])?;
        tx.commit()
    }
}

/// Somebody wants a look at this run, whatever was looked at before.
pub async fn ask(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Path(run): Path<i64>,
) -> changes::Result<StatusCode> {
    let repo = {
        let db = app.db.0.lock().unwrap();
        verify_admin(&db, &actor.device)?;
        db.query_row(
            "SELECT r.repo FROM runs r JOIN bindings b ON b.run=r.id JOIN run_work w ON w.run=r.id
             WHERE r.id=? AND w.since IS NULL AND r.state IN ('Done','Trial ready','Blocked')",
            [run],
            |r| r.get::<_, String>(0),
        )
        .optional()?
        .ok_or_else(|| {
            Problem::conflict("There is no finished work of an agent or a script to look at.")
        })?
    };
    app.db.assistant_desk(&repo).map_err(Problem::conflict)?;
    let db = app.db.0.lock().unwrap();
    db.execute(
        "INSERT INTO advice(run,step,digest,state) SELECT run,step,'','Asked' FROM bindings WHERE run=?
         ON CONFLICT(run) DO UPDATE SET state='Asked' WHERE state<>'Looking'",
        [run],
    )?;
    db.execute("INSERT INTO events(run) VALUES(?)", [run])?;
    Ok(StatusCode::NO_CONTENT)
}

/// What Assistant does for the look at this run, while it lasts.
pub async fn activity(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Path(run): Path<i64>,
) -> changes::Result<Json<Value>> {
    let db = app.db.0.lock().unwrap();
    verify_admin(&db, &actor.device)?;
    Ok(Json(json!(super::steps(&db, turn(run))?)))
}
/// The name of its steps among those of the conversations.
fn turn(run: i64) -> String {
    format!("look-{run}")
}

struct Found {
    text: String,
    /// Settings of how the jobs run solve it, so it is done once they change.
    ways: bool,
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

async fn look(db: &Store, look: &Look) -> Result<Option<Found>, String> {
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
            "runsIn":{"type":"boolean","description":"True if settings of the view runsIn are all that has to change. The suggestion is then done once somebody changes them."},
        }},
    }]));
    let mut about =
        json!({"project":look.repo,"run":look.run,"step":look.step,"workedMinutes":look.minutes});
    if let Some((run, minutes)) = look.earlier {
        about["lookedAtBefore"] = json!({"run":run,"workedMinutes":minutes});
    }
    let wrote = db
        .operator_wrote(&look.repo)
        .map_err(|_| Store::STATUS_ERROR)?;
    if let Some(wrote) = wrote {
        about["operatorWrote"] = json!(wrote);
    }
    let turn = turn(look.run);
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
                let ways = call.input["runsIn"] == true;
                found = Some(Found { text, ways });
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
    fn a_step_gets_one_look_by_itself() {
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
        run(&db, 3, 1, 2 * LONG - 1);
        assert!(next(&db).is_none());
        // Also after it changed.
        let changed = FLOW.replace("Run them", "Run them in UTC");
        db.0.lock()
            .unwrap()
            .execute(
                "INSERT INTO workflows(repo,version,body) VALUES('a/b',2,?)",
                [changed],
            )
            .unwrap();
        run(&db, 4, 2, 2 * LONG - 1);
        assert!(next(&db).is_none());
        // A person can have any run looked at.
        let ask = |run: i64| {
            let sql = "INSERT INTO advice(run,step,digest,state) VALUES(?,'a','','Asked') ON CONFLICT(run) DO UPDATE SET state='Asked'";
            db.0.lock().unwrap().execute(sql, [run]).unwrap();
        };
        for id in [1, 2, 4] {
            ask(id);
            let look = next(&db).unwrap();
            assert_eq!(look.run, id);
            db.end_look(&look, Ok(None)).unwrap();
        }
        assert!(next(&db).is_none());
    }

    #[test]
    fn a_run_that_takes_twice_as_long_gets_another_look() {
        let db = project();
        run(&db, 1, 1, LONG);
        let look = next(&db).unwrap();
        assert!(look.earlier.is_none());
        db.end_look(&look, Ok(None)).unwrap();
        run(&db, 2, 1, 2 * LONG);
        let look = next(&db).unwrap();
        assert_eq!((look.run, look.earlier), (2, Some((1, 10))));
        db.end_look(&look, Ok(None)).unwrap();
        // The next one is measured by this run.
        run(&db, 3, 1, 4 * LONG - 1);
        assert!(next(&db).is_none());
        run(&db, 4, 1, 4 * LONG);
        assert_eq!(next(&db).unwrap().run, 4);
    }

    #[test]
    fn a_look_that_failed_or_was_cut_off_does_not_count() {
        let db = project();
        run(&db, 1, 1, LONG);
        let look = next(&db).unwrap();
        db.end_look(&look, Err(())).unwrap();
        run(&db, 2, 1, LONG);
        assert_eq!(next(&db).unwrap().run, 2);
        // MergeYard starts again.
        db.0.lock().unwrap().execute_batch(TABLES).unwrap();
        assert_eq!(next(&db).unwrap().run, 2);
    }

    #[test]
    fn a_suggestion_about_where_jobs_run_is_done_once_that_changes() {
        let db = project();
        let choose = |choice: &str| {
            let sql = "INSERT INTO project_ways(repo,choice) VALUES('a/b',?) ON CONFLICT(repo) DO UPDATE SET choice=excluded.choice";
            db.0.lock().unwrap().execute(sql, [choice]).unwrap();
        };
        run(&db, 1, 1, LONG);
        let look = next(&db).unwrap();
        let found = |ways| {
            let text = "Add python3\n\nWhy".into();
            Ok(Some(Found { text, ways }))
        };
        db.end_look(&look, found(true)).unwrap();
        assert_eq!(open(&db), ["advice-a 1"]);
        choose("one");
        assert!(open(&db).is_empty());
        db.end_look(&look, found(true)).unwrap();
        assert_eq!(open(&db), ["advice-a 1"]);
        db.end_look(&look, found(false)).unwrap();
        choose("two");
        assert_eq!(open(&db), ["advice-a 1"]);
        // Another look at this run that finds nothing settles it as well.
        db.end_look(&look, Ok(None)).unwrap();
        assert!(open(&db).is_empty());
    }

    #[test]
    fn a_suggestion_waits_until_its_step_changes_or_a_person_dismisses_it() {
        let db = project();
        run(&db, 1, 1, LONG);
        let look = next(&db).unwrap();
        let text = "Use UTC\n\nWhy".into();
        db.end_look(&look, Ok(Some(Found { text, ways: false })))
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
