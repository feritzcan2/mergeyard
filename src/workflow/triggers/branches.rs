//! New commits on a branch of a project with only a Git address. The project's
//! computer asks the Git server, so nothing starts while it is offline. What
//! arrived meanwhile starts together afterwards.
use super::{Trigger, busy, enqueue, replace_stuck, stuck};
use crate::{
    computers::{source::Refs, ways},
    connections::setting,
    projects::source,
    store::Store,
    workflow::{per_project::PerProject, requests},
};
use rusqlite::{Connection, OptionalExtension, Result, params};
use serde_json::json;
use std::time::Duration;

/// The projects to ask now, with the version of their automation.
fn watched(db: &Connection) -> Result<Vec<(String, i64)>> {
    let all = db
        .prepare(
            "SELECT repo,version FROM policies WHERE enabled
             AND repo IN (SELECT repo FROM project_sources)
             AND repo IN (SELECT repo FROM trigger_watch
                WHERE CASE WHEN json_valid(config) THEN json_extract(config,'$.on')='branch' END)
             ORDER BY repo",
        )?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<Vec<(String, i64)>>>()?;
    let mut ready = Vec::new();
    for (repo, policy) in all {
        if ways::computer(db, &repo)?.is_some() && !source::away(db, &repo)? {
            ready.push((repo, policy));
        }
    }
    Ok(ready)
}

fn observe(tx: &Connection, repo: &str, triggers: &[Trigger], refs: &Refs) -> Result<()> {
    for t in triggers {
        let Trigger::Branch { id, branch, .. } = t else {
            continue;
        };
        // A branch that does not exist yet, or not now, has no commits.
        let Some(sha) = refs.branches.get(branch) else {
            continue;
        };
        let before: Option<String> = tx
            .query_row(
                "SELECT baseline FROM trigger_watch WHERE repo=? AND id=?",
                params![repo, id],
                |r| r.get(0),
            )
            .optional()?
            .flatten();
        if before.as_ref() == Some(sha) {
            continue;
        }
        if let Some(before) = &before {
            // The next look starts everything that arrives until then.
            if busy(tx, repo, t)? {
                continue;
            }
            // A start that got stuck leaves its commits to this one.
            let before = &stuck(tx, repo, t, false)?.unwrap_or_else(|| before.clone());
            let short = sha.get(..7).unwrap_or(sha);
            let snapshot = json!({"kind":"branch","triggerId":id,"branch":branch,"before":before,"sha":sha,
                "title":format!("{branch} at {short}")});
            // The same commit can come back after others.
            let now = jiff::Timestamp::now().as_millisecond();
            let occurrence = format!("{id}:{sha}:{now}");
            if enqueue(tx, repo, t, &occurrence, &snapshot)?.is_some() {
                replace_stuck(tx, repo, t)?;
            }
        }
        tx.execute(
            "UPDATE trigger_watch SET baseline=? WHERE repo=? AND id=?",
            params![sha, repo, id],
        )?;
    }
    Ok(())
}

async fn poll(db: &Store, repo: &str, policy: i64) -> Result<()> {
    let current = |conn: &Connection| -> Result<Option<_>> {
        // Another computer or address can have other branches.
        let place = (ways::computer(conn, repo)?, source::of(conn, repo)?);
        let on = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM policies WHERE repo=? AND enabled AND version=?)",
            params![repo, policy],
            |r| r.get::<_, bool>(0),
        )?;
        if on {
            Ok(requests::latest(conn, repo)?.map(|(version, flow)| ((version, place), flow)))
        } else {
            Ok(None)
        }
    };
    let Some((version, flow)) = db.read(current)? else {
        return Ok(());
    };
    let read = source::refs(db, repo).await;
    let mut conn = db.0.lock().unwrap();
    let tx = conn.transaction()?;
    // Never act on a workflow that was replaced during the read.
    if current(&tx)?.is_none_or(|(now, _)| now != version) {
        return Ok(());
    }
    let changed = match read {
        Ok(Some(refs)) => {
            observe(&tx, repo, &flow.triggers, &refs)?;
            tx.execute(
                "DELETE FROM problems WHERE repo=? AND code='branches'",
                [repo],
            )?
        }
        Ok(None) => 0,
        // It went offline during the read, which the project itself shows.
        Err(_) if watched(&tx)?.iter().all(|(r, _)| r != repo) => 0,
        Err(reason) => tx.execute(
            "INSERT INTO problems(repo,code,detail) VALUES(?,'branches',?)
             ON CONFLICT(repo,code) DO UPDATE SET detail=excluded.detail WHERE detail<>excluded.detail",
            params![repo, reason],
        )?,
    };
    if changed != 0 {
        tx.execute("INSERT INTO events(topic) VALUES('projects')", [])?;
    }
    tx.commit()
}

pub(crate) async fn work(db: Store) {
    let fast = cfg!(debug_assertions) && setting("MERGEYARD_FIXTURE_SCAN_SECONDS").is_some();
    let pause = Duration::from_secs(if fast { 1 } else { 60 });
    let mut polls = PerProject::default();
    while !crate::draining() {
        match db.read(watched) {
            Ok(list) => {
                for (repo, policy) in list {
                    let (db, of) = (db.clone(), repo.clone());
                    polls.start(&repo, async move {
                        if poll(&db, &of, policy).await.is_err() {
                            eprintln!("Cannot record new commits");
                        }
                    });
                }
            }
            Err(_) => eprintln!("Cannot load the watched branches"),
        }
        // Whoever stops the server does not wait for the next look.
        tokio::select! {
            _ = tokio::time::sleep(pause) => (),
            _ = crate::supervisor::wait_for_drain() => (),
        }
    }
    polls.finish().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_new_commits_start_work_and_later_ones_wait_for_it() {
        let store = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        let db = store.0.lock().unwrap();
        let t: Trigger =
            serde_json::from_value(json!({"on":"branch","id":"main","entry":"a","branch":"main"}))
                .unwrap();
        db.execute_batch("INSERT INTO projects(repo) VALUES('app-1');")
            .unwrap();
        db.execute(
            "INSERT INTO trigger_watch(repo,id,config) VALUES('app-1','main',?)",
            [json!(t).to_string()],
        )
        .unwrap();
        let look = |sha: Option<&str>| {
            let mut refs = Refs::default();
            if let Some(sha) = sha {
                refs.branches.insert("main".into(), sha.into());
            }
            observe(&db, "app-1", std::slice::from_ref(&t), &refs).unwrap();
            db.prepare("SELECT json_extract(snapshot,'$.before')||'>'||json_extract(snapshot,'$.sha') FROM request_sources ORDER BY request")
                .unwrap()
                .query_map([], |r| r.get::<_, String>(0))
                .unwrap()
                .collect::<Result<Vec<_>>>()
                .unwrap()
        };
        assert!(look(Some("1")).is_empty());
        assert!(look(None).is_empty());
        assert_eq!(look(Some("2")), ["1>2"]);
        assert_eq!(look(Some("3")), ["1>2"]);
        db.execute("UPDATE request_work SET state='Ended'", [])
            .unwrap();
        assert_eq!(look(Some("4")), ["1>2", "2>4"]);
        // Nobody worked on these, so the next start has them too.
        db.execute(
            "UPDATE request_work SET state='Blocked' WHERE request=2",
            [],
        )
        .unwrap();
        assert_eq!(look(Some("5")), ["1>2", "2>4", "2>5"]);
        let state = "SELECT group_concat(state,' ') FROM request_work";
        let states: String = db.query_row(state, [], |r| r.get(0)).unwrap();
        assert_eq!(states, "Ended Ended Pending");
    }
}
