use super::{Store, Trigger, decode, enqueue};
use crate::{
    Access, App,
    changes::{self, Problem},
    workflow::{manual, requests},
};
use axum::{
    Extension, Json,
    extract::{Path, State},
    http::StatusCode,
};
use jiff::{Timestamp, tz::TimeZone};
use rusqlite::{Connection, Error, Result, Transaction, params};
use serde_json::json;
use std::time::Duration;

#[derive(Eq, PartialEq, Hash)]
pub(super) struct Timing {
    every: Option<u16>,
    hour: i8,
    minute: i8,
    days: [bool; 7],
    zone: String,
}

pub(super) fn timing(t: &Trigger) -> Option<Timing> {
    let Trigger::Schedule {
        time,
        every,
        days,
        zone,
        ..
    } = t
    else {
        return None;
    };
    let (hour, minute) = match (time.as_deref(), every) {
        (None, Some(5..=1440)) => (0, 0),
        (Some(time), None) => {
            let [a, b, b':', c, d] = *time.as_bytes() else {
                return None;
            };
            if ![a, b, c, d].iter().all(u8::is_ascii_digit) {
                return None;
            }
            let hour = time[..2].parse::<i8>().ok()?;
            let minute = time[3..].parse::<i8>().ok()?;
            if hour >= 24 || minute >= 60 {
                return None;
            }
            (hour, minute)
        }
        _ => return None,
    };
    let mut selected = [days.is_empty(); 7];
    for day in days {
        let i = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
            .iter()
            .position(|d| d == day)?;
        if selected[i] {
            return None;
        }
        selected[i] = true;
    }
    let zone = TimeZone::get(zone).ok()?.iana_name()?.to_owned();
    Some(Timing {
        every: *every,
        hour,
        minute,
        days: selected,
        zone,
    })
}

/// Find the most recent slot and the next one in calendar days. Jiff's
/// compatible resolution moves gaps forward and takes the first folded hour.
pub(super) fn slots(t: &Trigger, now: i64) -> Result<(i64, i64)> {
    let Timing {
        every,
        hour,
        minute,
        days,
        zone,
    } = timing(t).ok_or(Error::InvalidQuery)?;
    let tz = TimeZone::get(&zone).map_err(|_| Error::InvalidQuery)?;
    let today = tz
        .to_datetime(Timestamp::from_second(now).map_err(|_| Error::InvalidQuery)?)
        .date();
    let find = |forward: bool| -> Result<i64> {
        let mut date = today;
        loop {
            if days[(date.weekday().to_monday_one_offset() - 1) as usize] {
                if let Some(minutes) = every {
                    if let Some(slot) = interval_slot(&tz, date, minutes, now, forward)? {
                        return Ok(slot);
                    }
                } else {
                    let utc = tz
                        .to_timestamp(date.at(hour, minute, 0, 0))
                        .map_err(|_| Error::InvalidQuery)?
                        .as_second();
                    if (utc > now) == forward {
                        return Ok(utc);
                    }
                }
            }
            date = if forward {
                date.tomorrow()
            } else {
                date.yesterday()
            }
            .map_err(|_| Error::InvalidQuery)?;
        }
    };
    Ok((find(false)?, find(true)?))
}

/// Arithmetic in local wall time, split only at offset changes, never by slot.
/// Missing local times are skipped; a folded local time runs only on its first
/// occurrence, as daily schedules do. The grid restarts at each local midnight.
fn interval_slot(
    tz: &TimeZone,
    date: jiff::civil::Date,
    minutes: u16,
    now: i64,
    forward: bool,
) -> Result<Option<i64>> {
    let bad = |_| Error::InvalidQuery;
    let midnight = date.at(0, 0, 0, 0);
    let origin = TimeZone::UTC
        .to_timestamp(midnight)
        .map_err(bad)?
        .as_second();
    let start = tz.to_timestamp(midnight).map_err(bad)?;
    let end = tz
        .to_timestamp(date.tomorrow().map_err(bad)?.at(0, 0, 0, 0))
        .map_err(bad)?
        .as_second();
    let mut bounds = vec![start.as_second()];
    bounds.extend(
        tz.following(start)
            .map(|t| t.timestamp().as_second())
            .take_while(|t| *t < end),
    );
    bounds.push(end);
    let step = i64::from(minutes) * 60;
    let mut seen = origin;
    let mut best: Option<i64> = None;
    for segment in bounds.windows(2) {
        let offset = i64::from(
            tz.to_offset(Timestamp::from_second(segment[0]).map_err(bad)?)
                .seconds(),
        );
        let low = (segment[0] + offset).max(seen).max(origin);
        let high = (segment[1] + offset).min(origin + 86400);
        seen = seen.max(high);
        let target = if forward {
            low.max(now + 1 + offset)
        } else {
            (high - 1).min(now + offset)
        };
        let n = if forward {
            (target - origin + step - 1).div_euclid(step)
        } else {
            (target - origin).div_euclid(step)
        };
        let wall = origin + n * step;
        if wall >= low && wall < high {
            let slot = wall - offset;
            best = Some(best.map_or(slot, |old| {
                if forward {
                    old.min(slot)
                } else {
                    old.max(slot)
                }
            }));
        }
    }
    Ok(best)
}

fn tick(tx: &mut Transaction<'_>, now: i64) -> Result<()> {
    let due = tx.prepare(
        "SELECT repo,id,config FROM trigger_watch JOIN policies USING(repo) WHERE enabled AND due<=?",
    )?.query_map([now], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_,String>(1)?, r.get::<_,String>(2)?))
    })?.collect::<Result<Vec<_>>>()?;
    for (repo, id, config) in due {
        let code = format!("schedule-{id}");
        let slot = tx.savepoint()?;
        if start(&slot, now, &repo, &id, &config).is_err() {
            drop(slot);
            tx.execute("INSERT OR IGNORE INTO problems(repo,code,detail) VALUES(?,?,?)",
                params![repo,code,format!("Cannot start schedule {id}. Check the saved time, weekdays and time zone with Assistant.")])?;
        } else {
            slot.commit()?;
            tx.execute(
                "DELETE FROM problems WHERE repo=? AND code=?",
                params![repo, code],
            )?;
        }
    }
    Ok(())
}

fn start(tx: &rusqlite::Connection, now: i64, repo: &str, id: &str, config: &str) -> Result<()> {
    let t = decode(config)?;
    if t.id() != id {
        return Err(Error::InvalidQuery);
    }
    let (last, next) = slots(&t, now)?;
    tx.execute(
        "UPDATE trigger_watch SET due=? WHERE repo=? AND id=?",
        params![next, repo, t.id()],
    )?;
    if !busy(tx, repo, id)? {
        queue(tx, repo, &t, last, &format!("{id}:{last}"))?;
    }
    Ok(())
}

// Started outlives the work. Look at every branch, including a decision
// still waiting for a person and any publication with an uncertain outcome.
fn busy(db: &Connection, repo: &str, id: &str) -> Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM request_sources s JOIN request_work w USING(request)
         WHERE s.repo=? AND trigger_id=? AND kind='schedule' AND (w.state='Pending' OR
         EXISTS(SELECT 1 FROM runs WHERE repo=s.repo AND number=-s.request
            AND state NOT IN ('Done','Cancelled','Skipped','Superseded','Blocked','Interrupted'))))",
        params![repo,id], |r| r.get(0),
    )
}

fn queue(tx: &Connection, repo: &str, t: &Trigger, at: i64, occurrence: &str) -> Result<bool> {
    let Trigger::Schedule {
        zone,
        id,
        every,
        days,
        ..
    } = t
    else {
        return Err(Error::InvalidQuery);
    };
    let local = Timestamp::from_second(at)
        .and_then(|at| at.in_tz(zone))
        .map_err(|_| Error::InvalidQuery)?;
    let mut snapshot = json!({"kind":"schedule","triggerId":id,"due":at,
        "time":local.strftime("%H:%M %Z").to_string(),"title":local.strftime("%a %-d %b %Y").to_string()});
    if let Some(minutes) = every {
        snapshot["every"] = json!(minutes);
        snapshot["days"] = json!(days);
        snapshot["zone"] = json!(zone);
    }
    // A duplicate must leave even a failed start available for retry.
    if enqueue(tx, repo, t, occurrence, &snapshot)?.is_none() {
        return Ok(false);
    }
    let key = params![repo, id];
    tx.execute(
        "DELETE FROM problems WHERE repo=?1 AND code IN (
        SELECT 'trigger-start-'||request FROM request_sources JOIN request_work USING(request)
        WHERE repo=?1 AND trigger_id=?2 AND kind='schedule' AND state='Blocked')",
        key,
    )?;
    tx.execute(
        "UPDATE request_work SET state='Ended' WHERE state='Blocked' AND request IN (
        SELECT request FROM request_sources WHERE repo=? AND trigger_id=? AND kind='schedule')",
        key,
    )?;
    tx.execute(
        "UPDATE runs SET state='Superseded',updated=unixepoch() WHERE repo=?1
        AND state IN ('Blocked','Interrupted') AND number IN (
        SELECT -request FROM request_sources WHERE repo=?1 AND trigger_id=?2 AND kind='schedule')",
        key,
    )?;
    Ok(true)
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RunNow {
    repo: String,
    version: i64,
    key: String,
}

pub(crate) async fn run_now(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Path(id): Path<String>,
    Json(input): Json<RunNow>,
) -> changes::Result<StatusCode> {
    let repo = &input.repo;
    let key =
        uuid::Uuid::parse_str(&input.key).map_err(|_| Problem::invalid("Invalid start key."))?;
    let changed =
        || Problem::conflict("The workflow changed. Check the saved schedule and try again.");
    let ready = |db: &Connection| -> changes::Result<_> {
        changes::verify_admin(db, &actor.device)?;
        let policy = manual::policy(db, repo)?;
        let (_, flow) = requests::latest(db, repo)?
            .filter(|(v, _)| *v == input.version)
            .ok_or_else(changed)?;
        let schedule = flow
            .triggers
            .into_iter()
            .find(|t| matches!(t, Trigger::Schedule { .. }) && t.id() == id)
            .ok_or_else(changed)?;
        if busy(db, repo, &id)? {
            return Err(Problem::conflict(
                "This schedule already has unfinished work. Check Runs before starting it again.",
            ));
        }
        let last = db.query_row("SELECT max(request) FROM request_sources WHERE repo=? AND trigger_id=? AND kind='schedule'",
            params![repo,id],|r|r.get::<_,Option<i64>>(0))?;
        Ok((schedule, policy, last))
    };
    // A scheduled start could get in while we ask GitHub. Never hold the
    // writer across that read. The worker checks for an open PR once more.
    let before = ready(&app.db.0.lock().unwrap())?;
    if let Some(number) = super::open_pull(&app.db, repo, &id)
        .await
        .map_err(Problem::upstream)?
    {
        return Err(Problem::conflict(format!(
            "Pull request #{number} from this schedule is still open."
        )));
    }
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    if ready(&tx)? != before {
        return Err(Problem::conflict(
            "The automation or the last start changed. Check Runs and try again.",
        ));
    }
    if !queue(
        &tx,
        repo,
        &before.0,
        Timestamp::now().as_second(),
        &format!("{id}:now:{key}"),
    )? {
        return Err(Problem::conflict(
            "This start was already accepted. Check Runs.",
        ));
    }
    tx.commit()?;
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn clock(db: Store) {
    while !crate::draining() {
        let run = || -> Result<()> {
            let mut conn = db.0.lock().unwrap();
            let mut tx = conn.transaction()?;
            tick(&mut tx, Timestamp::now().as_second())?;
            tx.commit()
        };
        if run().is_err() {
            eprintln!("Cannot start scheduled work")
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workflow::triggers::sync;
    use rusqlite::Connection;

    fn at(text: &str) -> i64 {
        text.parse::<Timestamp>().unwrap().as_second()
    }
    fn nightly() -> Trigger {
        serde_json::from_value(json!({"on":"schedule","id":"night","entry":"work","time":"02:30","zone":"Europe/Berlin"})).unwrap()
    }

    fn interval(every: u16) -> Trigger {
        serde_json::from_value(json!({"on":"schedule","id":"often","entry":"work","every":every,"zone":"Europe/Berlin"})).unwrap()
    }

    #[test]
    fn intervals_use_the_local_grid_and_reset_at_midnight() {
        for (minutes, now, last, next) in [
            (
                10,
                "2026-04-06T10:17Z",
                "2026-04-06T10:10Z",
                "2026-04-06T10:20Z",
            ),
            (
                120,
                "2026-04-06T11:17Z",
                "2026-04-06T10:00Z",
                "2026-04-06T12:00Z",
            ),
            (
                7,
                "2026-04-06T21:59Z",
                "2026-04-06T21:55Z",
                "2026-04-06T22:00Z",
            ),
            (
                10,
                "2026-03-29T00:59Z",
                "2026-03-29T00:50Z",
                "2026-03-29T01:00Z",
            ),
            (
                120,
                "2026-03-29T01:01Z",
                "2026-03-28T23:00Z",
                "2026-03-29T02:00Z",
            ),
            (
                10,
                "2026-10-25T01:15Z",
                "2026-10-25T00:50Z",
                "2026-10-25T02:00Z",
            ),
            (
                120,
                "2026-10-25T01:15Z",
                "2026-10-25T00:00Z",
                "2026-10-25T03:00Z",
            ),
        ] {
            assert_eq!(
                slots(&interval(minutes), at(now)).unwrap(),
                (at(last), at(next)),
                "{minutes}: {now}"
            );
        }
        let mut t = interval(7);
        if let Trigger::Schedule { days, .. } = &mut t {
            *days = vec!["mon".into()];
        }
        assert_eq!(
            slots(&t, at("2026-04-07T10:00Z")).unwrap(),
            (at("2026-04-06T21:55Z"), at("2026-04-12T22:00Z"))
        );
    }

    #[test]
    fn old_schedule_bytes_and_watch_survive_and_interval_edits_restart_now() {
        let saved = r#"{"on":"schedule","id":"night","entry":"work","time":"02:30","zone":"Europe/Berlin"}"#;
        let t: Trigger = serde_json::from_str(saved).unwrap();
        assert_eq!(serde_json::to_string(&t).unwrap(), saved);
        let store = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        let mut db = store.0.lock().unwrap();
        let mut tx = db.transaction().unwrap();
        tx.execute_batch("INSERT INTO projects VALUES('org/a'); INSERT INTO policies(repo,enabled) VALUES('org/a',1);").unwrap();
        sync(&tx, "org/a", std::slice::from_ref(&t)).unwrap();
        tx.execute("UPDATE trigger_watch SET due=1", []).unwrap();
        sync(&tx, "org/a", &[t]).unwrap();
        assert_eq!(
            tx.query_row("SELECT due FROM trigger_watch", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        sync(&tx, "org/a", &[interval(10)]).unwrap();
        tx.execute("UPDATE trigger_watch SET due=1", []).unwrap();
        tick(&mut tx, at("2026-04-06T10:37Z")).unwrap();
        let source = super::super::source(&tx, 1).unwrap().unwrap();
        assert_eq!(source["due"], at("2026-04-06T10:30Z"));
        assert_eq!(source["every"], 10);
        tick(&mut tx, at("2026-04-06T10:47Z")).unwrap();
        assert_eq!(
            tx.query_row("SELECT count(*) FROM requests", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        sync(&tx, "org/a", &[interval(7)]).unwrap();
        assert!(
            tx.query_row("SELECT due FROM trigger_watch", [], |r| r.get::<_, i64>(0))
                .unwrap()
                > Timestamp::now().as_second()
        );
    }

    #[test]
    fn exactly_one_time_or_whole_interval_and_no_duplicate_timing() {
        for value in [
            json!({}),
            json!({"time":"12:00","every":10}),
            json!({"time":"","every":10}),
            json!({"every":4}),
            json!({"every":1441}),
            json!({"every":7.5}),
        ] {
            let mut t = json!({"on":"schedule","id":"t","entry":"a","zone":"UTC"});
            t.as_object_mut()
                .unwrap()
                .extend(value.as_object().unwrap().clone());
            assert!(
                serde_json::from_value::<Trigger>(t)
                    .ok()
                    .and_then(|t| timing(&t))
                    .is_none()
            );
        }
        for every in [5, 7, 10, 120, 1440] {
            assert!(timing(&interval(every)).is_some());
        }
        let f: crate::workflow::Flow = serde_json::from_value(json!({"entry":"","triggers":[
            {"on":"schedule","id":"a","entry":"gate","every":10,"zone":"UTC"},
            {"on":"schedule","id":"b","entry":"gate","every":10,"zone":"UTC","days":["sun","mon","tue","wed","thu","fri","sat"]}
        ],"steps":[{"id":"gate","name":"Gate","type":"approval","instructions":"Go?"}]})).unwrap();
        assert!(
            f.validate()
                .unwrap_err()
                .to_string()
                .contains("already starts")
        );
    }

    #[test]
    fn moves_the_missing_half_hour_forward_and_takes_the_first_repeated_one() {
        let t = nightly();
        assert_eq!(
            slots(&t, at("2026-03-29T01:15Z")).unwrap().1,
            at("2026-03-29T01:30Z")
        );
        assert_eq!(
            slots(&t, at("2026-10-25T01:15Z")).unwrap(),
            (at("2026-10-25T00:30Z"), at("2026-10-26T01:30Z"))
        );
        let monday=serde_json::from_value(json!({"on":"schedule","id":"weekly","entry":"work","days":["mon"],"time":"02:00","zone":"UTC"})).unwrap();
        assert_eq!(
            slots(&monday, at("2026-04-06T02:00Z")).unwrap().1,
            at("2026-04-13T02:00Z")
        );
    }

    #[test]
    fn next_slot_replaces_failed_starts_and_runs_but_never_live_work() {
        for state in [
            "No run",
            "Blocked",
            "Interrupted",
            "Queued",
            "Preparing",
            "Reviewing",
            "Sending",
            "Waiting",
            "Awaiting approval",
            "Trial ready",
            "Uncertain",
        ] {
            let db = Store::init(Connection::open_in_memory().unwrap()).unwrap();
            let mut conn = db.0.lock().unwrap();
            let mut tx = conn.transaction().unwrap();
            tx.execute_batch("INSERT INTO projects VALUES('org/a'); INSERT INTO policies(repo,enabled) VALUES('org/a',1);").unwrap();
            sync(&tx, "org/a", &[nightly()]).unwrap();
            tx.execute("UPDATE trigger_watch SET due=1", []).unwrap();
            tick(&mut tx, at("2026-04-12T00:30Z")).unwrap();
            if state == "No run" {
                tx.execute_batch("UPDATE request_work SET state='Blocked';
                    INSERT INTO problems(repo,code,detail) VALUES('org/a','trigger-start-1','GitHub unavailable');").unwrap();
            } else {
                tx.execute("UPDATE request_work SET state='Started'", [])
                    .unwrap();
                tx.execute("INSERT INTO runs(repo,number,request,state) VALUES('org/a',-1,'left',?),('org/a',-1,'right','Blocked')", [state]).unwrap();
            }
            tick(&mut tx, at("2026-04-13T00:30Z")).unwrap();
            let replaced = matches!(state, "No run" | "Blocked" | "Interrupted");
            let count = |sql| tx.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
            assert_eq!(
                count("SELECT count(*) FROM request_work WHERE state='Pending'"),
                i64::from(replaced),
                "{state}"
            );
            assert_eq!(count("SELECT count(*) FROM problems"), 0);
            if state == "No run" {
                assert_eq!(
                    count("SELECT count(*) FROM request_work WHERE state='Ended'"),
                    1
                );
            } else {
                assert_eq!(
                    count("SELECT count(*) FROM runs WHERE state='Superseded'"),
                    if replaced { 2 } else { 0 },
                    "{state}"
                );
            }
            assert_eq!(
                count("SELECT due FROM trigger_watch"),
                at("2026-04-14T00:30Z")
            );
        }
    }

    #[test]
    fn one_broken_watch_cannot_starve_other_schedules() {
        let db = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        let mut conn = db.0.lock().unwrap();
        let mut tx = conn.transaction().unwrap();
        tx.execute_batch(
            "INSERT INTO projects VALUES('org/a'),('org/b');
            INSERT INTO policies(repo,enabled) VALUES('org/a',1),('org/b',1);
            INSERT INTO trigger_watch(repo,id,config,due) VALUES('org/a','broken','{',1);",
        )
        .unwrap();
        sync(&tx, "org/b", &[nightly()]).unwrap();
        tx.execute("UPDATE trigger_watch SET due=1", []).unwrap();
        tick(&mut tx, at("2026-04-12T19:00Z")).unwrap();
        let repo = |query| tx.query_row(query, [], |r| r.get::<_, String>(0)).unwrap();
        assert_eq!(repo("SELECT repo FROM requests"), "org/b");
        assert_eq!(
            repo("SELECT repo FROM problems WHERE code='schedule-broken'"),
            "org/a"
        );
    }

    #[test]
    fn after_restart_only_the_latest_slot_runs_and_even_one_waiting_branch_skips_the_next() {
        let db = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        let mut conn = db.0.lock().unwrap();
        let tx = conn.transaction().unwrap();
        tx.execute_batch("INSERT INTO projects VALUES('org/a'); INSERT INTO policies(repo,enabled) VALUES('org/a',1);").unwrap();
        let t = nightly();
        let sync_time = || sync(&tx, "org/a", std::slice::from_ref(&t)).unwrap();
        let due = || {
            tx.query_row("SELECT due FROM trigger_watch", [], |r| r.get::<_, i64>(0))
                .unwrap()
        };
        sync_time();
        assert!(due() > Timestamp::now().as_second());
        tx.execute("UPDATE trigger_watch SET due=1", []).unwrap();
        sync_time();
        assert_eq!(due(), 1);
        tx.commit().unwrap();
        // Open a fresh store with just the committed database.
        let mut copy = Connection::open_in_memory().unwrap();
        rusqlite::backup::Backup::new(&conn, &mut copy)
            .unwrap()
            .step(-1)
            .unwrap();
        drop(conn);
        drop(db);
        let reopened = Store::init(copy).unwrap();
        let mut conn = reopened.0.lock().unwrap();
        let mut tx = conn.transaction().unwrap();
        let count = |tx: &Connection| {
            tx.query_row("SELECT count(*) FROM requests", [], |r| r.get::<_, i64>(0))
                .unwrap()
        };
        tick(&mut tx, at("2026-04-12T19:00Z")).unwrap();
        assert_eq!(count(&tx), 1);
        let source = super::super::source(&tx, 1).unwrap().unwrap();
        assert_eq!(source["due"], at("2026-04-12T00:30Z"));
        tick(&mut tx, at("2026-04-13T00:30Z")).unwrap();
        assert_eq!(count(&tx), 1);
        tx.execute_batch("UPDATE request_work SET state='Started';
          INSERT INTO runs(repo,number,request,state) VALUES('org/a',-1,'left','Awaiting approval'),('org/a',-1,'right','Done');").unwrap();
        tick(&mut tx, at("2026-04-14T01:00Z")).unwrap();
        tx.execute("UPDATE runs SET state='Done'", []).unwrap();
        tick(&mut tx, at("2026-04-14T02:00Z")).unwrap();
        assert_eq!(count(&tx), 1);
        tick(&mut tx, at("2026-04-15T01:00Z")).unwrap();
        assert_eq!(count(&tx), 2);
        // Replacing a schedule retires pending work and starts forward.
        let mut replacement = t.clone();
        if let Trigger::Schedule { time, .. } = &mut replacement {
            *time = Some("08:30".into())
        }
        sync(&tx, "org/a", &[replacement]).unwrap();
        assert_eq!(
            tx.query_row("SELECT state FROM request_work WHERE request=2", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap(),
            "Ended"
        );
        assert!(
            tx.query_row("SELECT due FROM trigger_watch", [], |r| r.get::<_, i64>(0))
                .unwrap()
                > Timestamp::now().as_second()
        );
    }
}
