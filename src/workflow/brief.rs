//! What the agent of a step was given when it started: the branch it works
//! on, its prompt and the results of earlier steps. The prompt and the results
//! are rebuilt from the run's own workflow version with the functions the run
//! used, so nothing is stored twice. Only the branch names are kept, because
//! GitHub alone knows them.
use super::{Flow, Step, StepKind, decode, destination, parallel, prompt::Subject};
use crate::{
    App,
    store::{Job, Store},
};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::time::Duration;

/// Where each answer of a run leads, so that a person knows it before they
/// answer. Null is the end of the workflow.
fn next(db: &Connection, run: i64, flow: &Flow, step: &Step) -> rusqlite::Result<Value> {
    let branch = parallel::enclosing(db, run, flow)?;
    let lead = |yes| -> rusqlite::Result<Value> {
        let (to, _) = destination(db, run, step, yes)?;
        let join = branch.map(|(_, _, join)| join);
        let joins = join.is_some() && (to.is_none() || to == join);
        Ok(match to.or(join).and_then(|id| flow.find(id)) {
            Some(s) => json!({"name":s.name,"stepType":s.kind,"joins":joins}),
            None => Value::Null,
        })
    };
    Ok(json!({"yes":lead(true)?,"no":lead(false)?}))
}

impl Store {
    /// A run keeps the branch names of its pull request whenever it reads the
    /// pull request. They are shown and decide nothing.
    pub(crate) fn note_branches(&self, job: &Job, pr: &Value) {
        let (None, Some(head), Some(base)) = (
            job.request(),
            pr["head"]["ref"].as_str(),
            pr["base"]["ref"].as_str(),
        ) else {
            return;
        };
        // A run never fails because of this.
        let _ = self.0.lock().unwrap().execute(
            "INSERT INTO run_branches(run,head,base) VALUES(?,?,?)
             ON CONFLICT(run) DO UPDATE SET head=excluded.head,base=excluded.base",
            params![job.id, head, base],
        );
    }

    pub(crate) fn brief(&self, id: i64) -> rusqlite::Result<Option<(Job, Value)>> {
        let found = self.read(|db| {
            db.query_row(
                "SELECT r.repo,r.number,b.step,w.body,n.head,n.base,s.branch,
                   r.state IN ('Trial ready','Awaiting approval')
                 FROM runs r LEFT JOIN bindings b ON b.run=r.id
                 LEFT JOIN workflows w ON w.repo=r.repo AND w.version=b.workflow
                 LEFT JOIN run_branches n ON n.run=r.id LEFT JOIN starts s ON s.run=r.id
                 WHERE r.id=?",
                [id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, Option<String>>(5)?,
                        r.get::<_, Option<String>>(6)?,
                        r.get::<_, bool>(7)?,
                    ))
                },
            )
            .optional()
        })?;
        let Some((repo, number, step, body, head, base, start, waits)) = found else {
            return Ok(None);
        };
        let job = Job { id, repo, number };
        let mut brief = json!({"branch":head,"target":base,"startedFrom":start});
        let Some(flow) = body.map(decode).transpose()? else {
            return Ok(Some((job, brief)));
        };
        let Some(step) = step.and_then(|id| flow.find(&id)) else {
            return Ok(Some((job, brief)));
        };
        if waits {
            brief["next"] = self.read(|db| next(db, id, &flow, step))?;
        }
        // Only these two kinds are given a prompt.
        if !matches!(step.kind, StepKind::Read | StepKind::Write) {
            return Ok(Some((job, brief)));
        }
        let subject = match job.request() {
            Some(id) => self
                .read(|db| super::triggers::source(db, id))?
                .as_ref()
                .map_or(Subject::Slack, Subject::request),
            None => Subject::Pull,
        };
        let system = step.system_prompt(subject, self.duty(id)?.as_ref(), flow.told(&step.id));
        let secrets = crate::connections::secrets();
        let clean = |text: &str| {
            secrets.iter().fold(text.to_owned(), |text, secret| {
                text.replace(secret, "[redacted]")
            })
        };
        // A run whose selected step had no result stopped before its agent
        // started. Its result says so.
        let evidence = self.inputs(id, step).unwrap_or_default();
        let inputs: Vec<Value> = evidence
            .chosen
            .into_iter()
            .map(|mut input| {
                let step = input["step"].as_str().and_then(|id| flow.find(id));
                input["name"] = json!(step.map(|s| s.name.as_str()));
                input["stepType"] = json!(step.map(|s| &s.kind));
                if let Some(labels) = step.and_then(|s| s.labels.as_ref()) {
                    input["labels"] = json!(labels);
                }
                input
            })
            .collect();
        brief["task"] = json!(clean(&step.instructions));
        brief["criteria"] = json!(clean(&step.criteria));
        brief["system"] = json!(clean(&system));
        brief["inputs"] = json!(inputs);
        brief["others"] = json!(evidence.others);
        Ok(Some((job, brief)))
    }
}

/// The page waits for this, so it gives up soon.
async fn pull_request(job: &Job) -> Option<Value> {
    let client = reqwest::Client::builder()
        .user_agent("MergeYard")
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()?;
    let pull = crate::github::Pull::new(&client, &job.repo, job.number);
    tokio::time::timeout(Duration::from_secs(5), pull.read(""))
        .await
        .ok()?
        .ok()
        .filter(|pr| pr["head"]["ref"].is_string() && pr["base"]["ref"].is_string())
}

// The route gate permits only administrators, as for the activity. An earlier
// result can quote source.
pub async fn brief(State(app): State<App>, Path(id): Path<i64>) -> Result<Json<Value>, StatusCode> {
    let (job, mut brief) = app
        .db
        .brief(id)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)?;
    // A run from before the branches were kept, or one that has not read its
    // pull request yet. Ask GitHub once and keep the answer.
    if job.number > 0
        && brief["branch"].is_null()
        && brief["startedFrom"].is_null()
        && let Some(pr) = pull_request(&job).await
    {
        app.db.note_branches(&job, &pr);
        brief["branch"] = pr["head"]["ref"].clone();
        brief["target"] = pr["base"]["ref"].clone();
    }
    Ok(Json(brief))
}

#[cfg(test)]
mod tests {
    use super::Subject;
    use crate::store::{Job, Store};
    use serde_json::json;

    fn store() -> Store {
        let db = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        db.0.lock().unwrap().execute_batch(r#"
          INSERT INTO projects(repo) VALUES('org/a');
          INSERT INTO workflows(repo,version,body) VALUES('org/a',1,'{"entry":"review","steps":[
            {"id":"review","name":"PR review","type":"read","yes":null,"no":"fix"},
            {"id":"fix","name":"Fix findings","type":"write","instructions":"Fix every finding.","criteria":"The tests pass.","yes":null,"no":null},
            {"id":"tests","name":"Unit tests","type":"command","instructions":"npm test","yes":null,"no":null}]}');
          INSERT INTO runs(id,repo,number,request,state,sha,result) VALUES
            (1,'org/a',3,'first','Done','abc','The filter drops closed runs.'),
            (2,'org/a',3,'second','Preparing','abc',NULL),
            (3,'org/a',3,'third','Queued','abc',NULL),
            (4,'org/a',3,'alone','Done','abc','Looks fine.');
          INSERT INTO bindings VALUES(1,1,NULL,'review',0),(2,1,1,'fix',NULL),(3,1,2,'tests',NULL);
          INSERT INTO automatic VALUES(2,'base',1,0);
        "#).unwrap();
        db
    }

    #[test]
    fn a_coding_step_shows_its_branch_its_prompt_and_why_the_review_said_no() {
        let db = store();
        let job = Job {
            id: 2,
            repo: "org/a".into(),
            number: 3,
        };
        db.note_branches(
            &job,
            &json!({"head":{"ref":"fix/run-filters"},"base":{"ref":"main"}}),
        );
        // What the run read last counts.
        db.note_branches(
            &job,
            &json!({"head":{"ref":"fix/run-filters"},"base":{"ref":"dev"}}),
        );
        let (found, brief) = db.brief(2).unwrap().unwrap();
        assert_eq!((found.repo.as_str(), found.number), ("org/a", 3));
        assert_eq!(brief["branch"], "fix/run-filters");
        assert_eq!(brief["target"], "dev");
        assert_eq!(brief["startedFrom"], json!(null));
        assert_eq!(brief["task"], "Fix every finding.");
        assert_eq!(brief["criteria"], "The tests pass.");
        let step = db.step(2).unwrap().unwrap();
        assert_eq!(
            brief["system"],
            step.system_prompt(Subject::Pull, None, false)
        );
        let duty = crate::published::Duty::Push {
            branch: "fix/run-filters".into(),
        };
        db.note_duty(2, &duty).unwrap();
        let system = &db.brief(2).unwrap().unwrap().1["system"];
        assert_eq!(
            *system,
            step.system_prompt(Subject::Pull, Some(&duty), false)
        );
        assert!(
            system
                .as_str()
                .unwrap()
                .contains("push origin HEAD:fix/run-filters")
        );
        assert_eq!(
            brief["inputs"],
            json!([{"step":"review","name":"PR review","stepType":"read","answer":false,
                "text":"The filter drops closed runs.","truncated":false}])
        );
    }

    #[test]
    fn a_step_without_an_agent_and_a_plain_review_have_no_prompt() {
        let db = store();
        let tests = db.brief(3).unwrap().unwrap().1;
        assert_eq!(
            tests,
            json!({"branch":null,"target":null,"startedFrom":null})
        );
        assert_eq!(db.brief(4).unwrap().unwrap().1, tests);
        assert!(db.brief(99).unwrap().is_none());
    }

    #[test]
    fn a_run_that_waits_for_a_person_says_where_each_answer_leads() {
        let db = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        let sql = |text: &str| db.0.lock().unwrap().execute_batch(text).unwrap();
        sql(r#"
          INSERT INTO projects(repo) VALUES('org/a');
          INSERT INTO workflows(repo,version,body) VALUES('org/a',1,'{"entry":"review","steps":[
            {"id":"review","name":"Review","type":"read","yes":"ask","no":null,"retry":{"target":"fix","limit":1}},
            {"id":"fix","name":"Fix it","type":"write","instructions":"Fix.","yes":"review","no":null},
            {"id":"ask","name":"Merge it?","type":"approval","instructions":"Go on?","yes":"both","no":null},
            {"id":"both","name":"Both","type":"parallel","branches":["docs","tests"],"join":"sum","yes":null,"no":null},
            {"id":"docs","name":"Docs","type":"approval","instructions":"Docs?","yes":null,"no":"sum"},
            {"id":"tests","name":"Tests","type":"command","instructions":"test","yes":null,"no":null},
            {"id":"sum","name":"Sum up","type":"read","yes":null,"no":null}]}');
          INSERT INTO runs(id,repo,number,request,state,sha) VALUES
            (1,'org/a',3,'a','Trial ready','abc'),
            (2,'org/a',3,'b','Done','abc'),
            (3,'org/a',3,'c','Trial ready','abc'),
            (4,'org/a',3,'d','Awaiting approval','abc'),
            (5,'org/a',3,'e','Waiting','abc'),
            (6,'org/a',3,'f','Awaiting approval','abc');
          INSERT INTO bindings VALUES(1,1,NULL,'review',0),(2,1,1,'fix',1),(3,1,2,'review',NULL),
            (4,1,3,'ask',NULL),(5,1,4,'both',NULL),(6,1,5,'docs',NULL);
          INSERT INTO parallel_branches(fork,branch,root,tip) VALUES(5,'docs',6,6);
        "#);
        let next = |id| db.brief(id).unwrap().unwrap().1["next"].clone();
        let ask = json!({"name":"Merge it?","stepType":"approval","joins":false});
        assert_eq!(
            next(1),
            json!({"yes":ask,"no":{"name":"Fix it","stepType":"write","joins":false}})
        );
        // Its one retry is used up, so No ends the workflow.
        assert_eq!(next(3), json!({"yes":ask,"no":null}));
        assert_eq!(
            next(4),
            json!({"yes":{"name":"Both","stepType":"parallel","joins":false},"no":null})
        );
        // Both ways out of a branch lead to its join.
        let join = json!({"name":"Sum up","stepType":"read","joins":true});
        assert_eq!(next(6), json!({"yes":join,"no":join}));
        // Nobody answers a run that is over.
        assert_eq!(next(2), json!(null));
    }

    #[test]
    fn a_slack_request_has_no_pull_request_branches() {
        let db = store();
        let job = Job {
            id: 2,
            repo: "org/a".into(),
            number: -7,
        };
        db.note_branches(&job, &json!({"head":{"ref":"dev"},"base":{"ref":"dev"}}));
        assert_eq!(db.brief(2).unwrap().unwrap().1["branch"], json!(null));
    }
}
