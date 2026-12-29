//! Tells the issue how its work goes on, as comments of the connected account.
use super::*;
use crate::{
    integrations::Integration,
    store::Store,
    workflow::progress::{self, Event},
};
use rusqlite::{Connection, OptionalExtension, Result, Transaction, params};
use serde_json::json;

/// Finds a comment again whose answer was lost.
const MARKER: &str = "mergeyard";
/// Old news would only confuse.
const LIFETIME: &str = "n.created>unixepoch()-172800";

/// The first run of an issue is queued.
pub(crate) fn started(tx: &Transaction<'_>, request: i64, run: i64, repo: &str) -> Result<()> {
    progress::add(
        tx,
        Integration::Jira,
        request,
        Some(run),
        "started",
        &format!("MergeYard started work on this issue in {repo}."),
    )
}
/// People follow the issue, not the workflow. They hear what became of it and
/// where it waits, not each step.
fn words(event: &Event) -> Option<String> {
    match event.kind.as_str() {
        "skipped" => None,
        "end" | "refused" if event.delivered => None,
        "approval" => Some(format!(
            "“{}” waits for an approval in MergeYard.",
            event.label
        )),
        _ => Some(event.text()),
    }
}

struct Note {
    id: i64,
    body: String,
    marker: String,
    sent: bool,
    tries: i64,
    issue: i64,
}
fn next(db: &Connection, site: &str) -> Result<Option<Note>> {
    progress::drop_answered(db)?;
    db.query_row(
        &format!(
            "SELECT n.id,n.body,n.marker,n.delivery='Sending',n.tries,s.snapshot->>'id'
             FROM request_notes n JOIN request_sources s USING(request)
             WHERE s.kind='jira' AND s.snapshot->>'site'=? AND n.delivery IN ('Pending','Sending')
               AND n.due<=unixepoch() AND {LIFETIME} ORDER BY n.id LIMIT 1"
        ),
        [site],
        |r| {
            Ok(Note {
                id: r.get(0)?,
                body: r.get(1)?,
                marker: r.get(2)?,
                sent: r.get(3)?,
                tries: r.get(4)?,
                issue: r.get(5)?,
            })
        },
    )
    .optional()
}

impl Jira {
    async fn arrived(&self, note: &Note) -> Probe<bool> {
        let request = self
            .request(Method::GET, &format!("/issue/{}/comment", note.issue))
            .query(&[
                ("orderBy", "-created"),
                ("maxResults", "50"),
                ("expand", "properties"),
            ]);
        let found = self
            .read(request, "Jira did not show the comments.")
            .await?;
        Ok(found["comments"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|c| c["properties"].as_array().into_iter().flatten())
            .any(|p| p["key"] == MARKER && p["value"]["note"] == note.marker.as_str()))
    }
    async fn comment(&self, note: &Note) -> Probe<()> {
        let request = self
            .request(Method::POST, &format!("/issue/{}/comment", note.issue))
            .json(&json!({"body":note.body,"properties":[
                {"key":MARKER,"value":{"note":note.marker}},
                // In a service project, customers do not see it.
                {"key":"sd.public.comment","value":{"internal":true}}]}));
        self.read(
            request,
            "Jira refused a comment. Give the connected account the permission to add comments in the project.",
        )
        .await
        .map(|_| ())
    }
}

async fn deliver(db: &Store, note: Note) -> Result<()> {
    let later = |delivery: &str, seconds: i64| {
        db.0.lock().unwrap().execute(
            "UPDATE request_notes SET delivery=?,due=unixepoch()+? WHERE id=?",
            params![delivery, seconds, note.id],
        )
    };
    let wait = 60 * (note.tries + 1).min(30);
    let Ok(jira) = Jira::saved().await else {
        return later(if note.sent { "Sending" } else { "Pending" }, wait).map(|_| ());
    };
    // An earlier attempt may have arrived although its answer was lost.
    if note.sent {
        match jira.arrived(&note).await {
            Ok(true) => return later("Delivered", 0).map(|_| ()),
            Ok(false) => {}
            Err(_) => return later("Sending", wait).map(|_| ()),
        }
    }
    db.0.lock().unwrap().execute(
        "UPDATE request_notes SET delivery='Sending',tries=tries+1,due=unixepoch()+? WHERE id=?",
        params![wait, note.id],
    )?;
    match jira.comment(&note).await {
        Ok(()) => {
            later("Delivered", 0)?;
            refused(db, note.id, None)
        }
        // Somebody can change the permission meanwhile.
        Err(Fail::Rejected(reason)) => {
            later("Pending", 1800)?;
            refused(db, note.id, Some(&reason))
        }
        Err(Fail::Unavailable(_)) => Ok(()),
    }
}
fn refused(db: &Store, note: i64, reason: Option<&str>) -> Result<()> {
    let conn = db.0.lock().unwrap();
    match reason {
        Some(reason) => conn.execute(
            "INSERT INTO problems(repo,code,detail) SELECT repo,'jira-comments',?2 FROM request_notes n
             JOIN requests q ON q.id=n.request WHERE n.id=?1
             ON CONFLICT(repo,code) DO UPDATE SET detail=excluded.detail WHERE detail<>excluded.detail",
            params![note, reason],
        )?,
        None => conn.execute(
            "DELETE FROM problems WHERE code='jira-comments' AND repo=
             (SELECT repo FROM request_notes n JOIN requests q ON q.id=n.request WHERE n.id=?)",
            [note],
        )?,
    };
    Ok(())
}
/// Nothing waits for the permission any more, for example after two days.
fn settle(db: &Connection) -> Result<()> {
    db.execute(
        &format!(
            "DELETE FROM problems WHERE code='jira-comments' AND repo NOT IN
             (SELECT q.repo FROM request_notes n JOIN requests q ON q.id=n.request
              WHERE q.source='jira' AND n.delivery IN ('Pending','Sending') AND n.tries>0 AND {LIFETIME})"
        ),
        [],
    )?;
    Ok(())
}

pub(crate) async fn work(db: Store) {
    while !crate::draining() {
        if progress::record(&db, Integration::Jira, words).is_err() {
            eprintln!("Cannot record the progress of a Jira issue");
        }
        let found = {
            let conn = db.0.lock().unwrap();
            settle(&conn).and_then(|()| match account() {
                // Comments wait until somebody connects Jira again.
                Some(account) => next(&conn, &account.site),
                None => Ok(None),
            })
        };
        match found {
            Ok(Some(note)) => {
                if deliver(&db, note).await.is_err() {
                    eprintln!("Cannot save a comment for Jira");
                }
            }
            Ok(None) => {}
            Err(_) => eprintln!("Cannot load the comments for Jira"),
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}
