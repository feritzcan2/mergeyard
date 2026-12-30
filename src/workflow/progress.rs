//! What happened to the runs of requests, for the service that they came from.
//! One message for each event is derived from the runs, so a restart neither
//! loses nor repeats one. Each integration delivers its own.
use crate::{integrations::Integration, store::Store};
use rusqlite::{Connection, Result, params};

/// Services limit the length of one text.
const TEXT: usize = 2800;

pub(crate) fn cut(text: &str) -> String {
    let text = text.trim();
    match text.char_indices().nth(TEXT) {
        Some((end, _)) => format!("{}…\nThe rest is in MergeYard.", &text[..end]),
        None => text.to_owned(),
    }
}
/// Queues a message. Nothing for a request that came from another service.
pub(crate) fn add(
    tx: &Connection,
    from: Integration,
    request: i64,
    run: Option<i64>,
    kind: &str,
    body: &str,
) -> Result<()> {
    tx.execute(
        "INSERT OR IGNORE INTO request_notes(request,run,kind,body,marker)
         SELECT ?1,?2,?3,?4,?5 WHERE EXISTS(SELECT 1 FROM requests WHERE id=?1 AND source=?6)",
        params![
            request,
            run,
            kind,
            cut(body),
            format!("mergeyard-{}", uuid::Uuid::new_v4()),
            from.id()
        ],
    )?;
    Ok(())
}

pub(crate) struct Event {
    run: i64,
    repo: String,
    request: i64,
    pub(crate) kind: String,
    pub(crate) label: String,
    result: String,
    pull: Option<i64>,
    branch: Option<String>,
    target: Option<String>,
    /// People already know where the change is.
    pub(crate) delivered: bool,
}
impl Event {
    pub(crate) fn text(&self) -> String {
        let Self { label, repo, .. } = self;
        match self.kind.as_str() {
            "approval" => self.result.clone(),
            "asked" => format!("“{label}” waits for an answer from {}.", self.result),
            "trial" => format!("“{label}” has its first result. An administrator reviews it in MergeYard before the work goes on."),
            "problem" => format!("“{label}” needs attention. An administrator can see the reason in MergeYard."),
            "skipped" => format!("“{label}” was skipped. {}", self.result),
            "pull" => format!(
                "Draft PR #{0} is open for review.\nhttps://github.com/{repo}/pull/{0}",
                self.pull.unwrap_or_default()
            ),
            "branch" => format!(
                "The change is on the branch {} and can be merged into {}.",
                self.branch.as_deref().unwrap_or_default(),
                self.target.as_deref().unwrap_or("its starting branch")
            ),
            "stopped" => "The work on this request was stopped. An administrator can start it again in MergeYard.".into(),
            "end" => format!("The work on this request is complete. Last step: “{label}”."),
            _ => format!("The work on this request ended at “{label}” with the result No. Details are in MergeYard."),
        }
    }
}
/// Everything that happened to the runs of requests and has no message yet.
fn events(db: &Connection, from: Integration) -> Result<Vec<Event>> {
    db.prepare_cached(
        "SELECT * FROM (SELECT r.id,r.repo,-r.number,i.label,CASE WHEN r.state='Awaiting approval' AND i.recipient IS NOT NULL THEN coalesce((SELECT name FROM questions WHERE run=r.id AND NOT replaced),'an administrator in MergeYard') ELSE coalesce(r.result,'') END,p.remote,p.branch,p.target,CASE
           WHEN r.state='Awaiting approval' AND i.type='approval' THEN CASE WHEN i.recipient IS NOT NULL THEN 'asked' ELSE 'approval' END
           WHEN r.state='Trial ready' THEN 'trial'
           WHEN r.state IN ('Blocked','Interrupted') THEN 'problem'
           WHEN r.state='Skipped' THEN 'skipped'
           WHEN r.state='Done' AND p.remote IS NOT NULL AND NOT EXISTS(SELECT 1 FROM request_notes WHERE request=-r.number AND kind='pull') THEN 'pull'
           WHEN r.state='Done' AND p.tip IS NOT NULL AND r.repo IN (SELECT repo FROM project_sources) AND NOT EXISTS(SELECT 1 FROM request_notes WHERE request=-r.number AND kind='branch') THEN 'branch'
           WHEN r.state IN ('Superseded','Cancelled') AND r.id=(SELECT max(id) FROM runs WHERE number=r.number) THEN 'stopped'
           WHEN r.state='Done' AND i.type<>'notify' AND b.answer IS NOT NULL
             AND NOT EXISTS(SELECT 1 FROM bindings WHERE parent=r.id)
             AND NOT EXISTS(SELECT 1 FROM parallel_branches WHERE fork=r.id OR tip=r.id)
             THEN CASE WHEN b.answer THEN 'end' ELSE 'refused' END
           END AS kind,EXISTS(SELECT 1 FROM request_notes WHERE request=-r.number AND kind IN ('pull','branch'))
         FROM runs r JOIN bindings b ON b.run=r.id JOIN step_info i ON i.run_id=r.id
           LEFT JOIN published p ON p.run=r.id
         WHERE r.number<0 AND EXISTS(SELECT 1 FROM requests WHERE id=-r.number AND source=?) AND r.updated>unixepoch()-172800) AS e
         WHERE kind IS NOT NULL AND NOT EXISTS(SELECT 1 FROM request_notes n WHERE n.run=e.id AND n.kind=e.kind)
         ORDER BY id LIMIT 20",
    )?
    .query_map([from.id()], |r| {
        Ok(Event {
            run: r.get(0)?,
            repo: r.get(1)?,
            request: r.get(2)?,
            label: r.get(3)?,
            result: r.get(4)?,
            pull: r.get(5)?,
            branch: r.get(6)?,
            target: r.get(7)?,
            kind: r.get(8)?,
            delivered: r.get(9)?,
        })
    })?
    .collect()
}
/// Queues the messages that are due. An event without words is only noted.
pub(crate) fn record(
    db: &Store,
    from: Integration,
    words: impl Fn(&Event) -> Option<String>,
) -> Result<()> {
    if db.read(|conn| events(conn, from))?.is_empty() {
        return Ok(());
    }
    let mut conn = db.0.lock().unwrap();
    let tx = conn.transaction()?;
    // The state can move on between both reads. Only the second one counts.
    for mut event in events(&tx, from)? {
        if event.kind == "approval"
            && let Some(step) = Store::step_in(&tx, event.run)?
        {
            event.result = super::question(&tx, event.run, &step)?;
        }
        // Two steps can have pushed since the last look. One message is enough.
        if matches!(event.kind.as_str(), "pull" | "branch")
            && tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM request_notes WHERE request=? AND kind=?)",
                params![event.request, event.kind],
                |r| r.get(0),
            )?
        {
            continue;
        }
        let text = words(&event);
        add(
            &tx,
            from,
            event.request,
            Some(event.run),
            &event.kind,
            text.as_deref().unwrap_or_default(),
        )?;
        if text.is_none() {
            tx.execute(
                "UPDATE request_notes SET delivery='Dropped' WHERE run=? AND kind=?",
                params![event.run, event.kind],
            )?;
        }
    }
    tx.commit()
}
/// A decision in the app can overtake its question.
pub(crate) fn drop_answered(db: &Connection) -> Result<()> {
    db.execute(
        "UPDATE request_notes SET delivery='Dropped' WHERE delivery='Pending' AND kind IN ('approval','asked','trial')
           AND NOT EXISTS(SELECT 1 FROM runs WHERE id=run AND state IN ('Awaiting approval','Trial ready'))",
        [],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_step_that_asks_one_person_never_asks_the_channel() {
        let store = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        let db = store.0.lock().unwrap();
        db.execute_batch(
            r#"INSERT INTO projects(repo) VALUES('org/a');
             INSERT INTO workflows VALUES('org/a',1,'{"entry":"a","steps":[
               {"id":"a","name":"Ask the developer","type":"approval","recipient":{"integration":"slack","role":"developer"}},
               {"id":"b","name":"Ask everybody","type":"approval"}]}');
             INSERT INTO requests(id,repo,source,team,channel,thread) VALUES(1,'org/a','slack','T1','C1','1.0');
             INSERT INTO runs(id,repo,number,request,state,result,updated) VALUES
               (1,'org/a',-1,'a','Awaiting approval','Go on?',unixepoch()),(2,'org/a',-1,'b','Awaiting approval','Go on?',unixepoch());
             INSERT INTO bindings(run,workflow,step) VALUES(1,1,'a'),(2,1,'b');"#,
        )
        .unwrap();
        let said = || -> Vec<(String, String)> {
            let found = events(&db, Integration::Slack).unwrap();
            found.iter().map(|e| (e.kind.clone(), e.text())).collect()
        };
        // Nobody has the role, so the thread gets no buttons.
        assert_eq!(said()[0].0, "asked");
        assert!(said()[0].1.contains("an administrator in MergeYard"));
        assert_eq!(said()[1], ("approval".into(), "Go on?".into()));
        db.execute("INSERT INTO questions(run,team,member,name,body,marker) VALUES(1,'T1','U1','Ada','Go on?','m')", [])
            .unwrap();
        assert!(said()[0].1.contains("an answer from Ada"));
    }
}
