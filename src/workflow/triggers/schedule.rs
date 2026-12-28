use super::{Store, Trigger, decode, enqueue};
use jiff::{Timestamp, tz::TimeZone};
use rusqlite::{Error, Result, Transaction, params};
use serde_json::json;
use std::time::Duration;

#[derive(Eq, PartialEq, Hash)]
pub(super) struct Timing {
    hour: i8,
    minute: i8,
    days: [bool; 7],
    zone: String,
}

pub(super) fn timing(t: &Trigger) -> Option<Timing> {
    let Trigger::Schedule {
        time, days, zone, ..
    } = t
    else {
        return None;
    };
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
                let utc = tz
                    .to_timestamp(date.at(hour, minute, 0, 0))
                    .map_err(|_| Error::InvalidQuery)?
                    .as_second();
                if (utc > now) == forward {
                    return Ok(utc);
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

fn tick(tx: &Transaction<'_>, now: i64) -> Result<()> {
    let due = tx.prepare(
        "SELECT repo,config FROM trigger_watch JOIN policies USING(repo) WHERE enabled AND due<=?",
    )?.query_map([now], |r| {
        Ok((r.get::<_, String>(0)?, decode(&r.get::<_, String>(1)?)?))
    })?.collect::<Result<Vec<_>>>()?;
    for (repo, t) in due {
        let (last, next) = slots(&t, now)?;
        tx.execute(
            "UPDATE trigger_watch SET due=? WHERE repo=? AND id=?",
            params![next, repo, t.id()],
        )?;
        // Started outlives the work. Look at all its branches, including a
        // human decision that a later step in another branch has passed.
        let busy: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM request_sources s JOIN request_work w USING(request)
             WHERE s.repo=? AND trigger_id=? AND kind='schedule' AND (w.state IN ('Pending','Blocked') OR
             EXISTS(SELECT 1 FROM runs WHERE repo=s.repo AND number=-s.request
                 AND state NOT IN ('Done','Cancelled','Skipped','Superseded'))))",
            params![repo, t.id()], |r| r.get(0),
        )?;
        if busy {
            continue;
        }
        let at = Timestamp::from_second(last).map_err(|_| Error::InvalidQuery)?;
        let snapshot = json!({"kind":"schedule","triggerId":t.id(),"due":last,"title":format!("{} · {at}",t.id())});
        enqueue(tx, &repo, &t, &format!("{}:{last}", t.id()), &snapshot)?;
    }
    Ok(())
}

pub(crate) async fn clock(db: Store) {
    while !crate::draining() {
        let run = || -> Result<()> {
            let mut conn = db.0.lock().unwrap();
            let tx = conn.transaction()?;
            tick(&tx, Timestamp::now().as_second())?;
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
        let tx = conn.transaction().unwrap();
        let count = || {
            tx.query_row("SELECT count(*) FROM requests", [], |r| r.get::<_, i64>(0))
                .unwrap()
        };
        tick(&tx, at("2026-04-12T19:00Z")).unwrap();
        assert_eq!(count(), 1);
        let source = super::super::source(&tx, 1).unwrap().unwrap();
        assert_eq!(source["due"], at("2026-04-12T00:30Z"));
        tick(&tx, at("2026-04-13T00:30Z")).unwrap();
        assert_eq!(count(), 1);
        tx.execute_batch("UPDATE request_work SET state='Started';
          INSERT INTO runs(repo,number,request,state) VALUES('org/a',-1,'left','Awaiting approval'),('org/a',-1,'right','Done');").unwrap();
        tick(&tx, at("2026-04-14T01:00Z")).unwrap();
        tx.execute("UPDATE runs SET state='Done'", []).unwrap();
        tick(&tx, at("2026-04-14T02:00Z")).unwrap();
        assert_eq!(count(), 1);
        tick(&tx, at("2026-04-15T01:00Z")).unwrap();
        assert_eq!(count(), 2);
        // Replacing a schedule retires pending work and starts forward.
        let mut replacement = t.clone();
        if let Trigger::Schedule { time, .. } = &mut replacement {
            *time = "08:30".into()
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
