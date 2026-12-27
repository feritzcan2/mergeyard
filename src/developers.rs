//! The people who open pull requests, once for all projects. Everybody is
//! added with their first pull request. While MergeYard works for chosen
//! developers only, nothing starts by itself for the others. What a person
//! starts by hand and what Slack asked for does not depend on it.
//!
//! Who a developer is in Slack is kept in `contacts` under the same account.
use crate::{App, changes::Problem, published};
use axum::{Json, extract::State, http::StatusCode};
use rusqlite::{Connection, OptionalExtension, Result, Transaction, params};
use serde::Deserialize;
use serde_json::Value;

/// `chosen_developers` has a row while only chosen developers count.
const TABLES: &str = "CREATE TABLE IF NOT EXISTS developers(
        account INTEGER PRIMARY KEY,login TEXT UNIQUE COLLATE NOCASE NOT NULL,bot INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 0,opened INTEGER);
    CREATE TABLE IF NOT EXISTS chosen_developers(id INTEGER PRIMARY KEY CHECK(id=1));";

/// Comes after the tables of `slack::people`. Whoever was linked before this
/// list existed is on it too.
pub(crate) fn install(db: &Connection) -> Result<()> {
    db.execute_batch(TABLES)?;
    db.execute_batch(
        "INSERT OR IGNORE INTO developers(account,login) SELECT account,login FROM contacts;
         INSERT OR IGNORE INTO developers(account,login) SELECT account,login FROM searches;",
    )
}

/// GitHub gives a login that was given up to somebody else.
fn free(tx: &Transaction<'_>, account: i64, login: &str) -> Result<()> {
    tx.execute(
        "DELETE FROM developers WHERE login=? AND account<>?",
        params![login, account],
    )?;
    Ok(())
}
/// Adds somebody who is looked for or linked in Slack.
pub(crate) fn add(tx: &Transaction<'_>, account: i64, login: &str) -> Result<()> {
    free(tx, account, login)?;
    tx.execute(
        "INSERT INTO developers(account,login) VALUES(?,?)
         ON CONFLICT(account) DO UPDATE SET login=excluded.login WHERE login<>excluded.login",
        params![account, login],
    )?;
    Ok(())
}
/// Adds the author of a pull request, or keeps what is new about them.
pub(crate) fn seen(tx: &Transaction<'_>, pr: &Value) -> Result<()> {
    let user = &pr["user"];
    let (Some(account), Some(login)) = (user["id"].as_i64(), user["login"].as_str()) else {
        return Ok(());
    };
    free(tx, account, login)?;
    // Nothing is written when nothing changed: every write updates the pages.
    let changed = tx.execute(
        "INSERT INTO developers(account,login,bot,opened) VALUES(?,?,?,unixepoch(?))
         ON CONFLICT(account) DO UPDATE SET login=excluded.login,bot=excluded.bot,
            opened=nullif(max(coalesce(opened,0),coalesce(excluded.opened,0)),0)
         WHERE login<>excluded.login COLLATE BINARY OR bot<>excluded.bot
            OR coalesce(excluded.opened,0)>coalesce(opened,0)",
        params![
            account,
            login,
            user["type"] == "Bot",
            pr["created_at"].as_str()
        ],
    )?;
    if changed > 0 {
        // The link in Slack belongs to the account and follows a new name.
        tx.execute(
            "UPDATE OR REPLACE contacts SET login=lower(?1) WHERE account=?2 AND login<>lower(?1)",
            params![login, account],
        )?;
    }
    Ok(())
}

pub(crate) fn chosen_only(db: &Connection) -> Result<bool> {
    db.query_row("SELECT EXISTS(SELECT 1 FROM chosen_developers)", [], |r| {
        r.get(0)
    })
}
/// The logins of those who are on.
pub(crate) fn chosen(db: &Connection) -> Result<Vec<String>> {
    db.prepare("SELECT login FROM developers WHERE enabled ORDER BY login")?
        .query_map([], |r| r.get(0))?
        .collect()
}
/// Whether a workflow may start by itself for this pull request. One that a
/// job opened belongs to the developer of the change that it was opened for.
pub(crate) fn may_start(db: &Connection, repo: &str, pr: &Value) -> Result<bool> {
    if !chosen_only(db)? {
        return Ok(true);
    }
    let number = pr["number"].as_i64().unwrap_or_default();
    let on = |field: &str, value: &dyn rusqlite::ToSql| {
        db.query_row(
            &format!("SELECT EXISTS(SELECT 1 FROM developers WHERE {field}=? AND enabled)"),
            [value],
            |r| r.get(0),
        )
    };
    match published::origin(db, repo, number, pr["head"]["ref"].as_str())? {
        Some(published::Origin::Asked) => Ok(true),
        Some(published::Origin::Author(login)) => on("login", &login),
        None => on("account", &pr["user"]["id"].as_i64()),
    }
}
/// Turns one developer on or off. What already runs goes on.
fn switch(tx: &Transaction<'_>, login: &str, enabled: bool) -> Result<bool> {
    let account = tx
        .query_row(
            "UPDATE developers SET enabled=? WHERE login=? RETURNING account",
            params![enabled, login],
            |r| r.get::<_, i64>(0),
        )
        .optional()?;
    let Some(account) = account else {
        return Ok(false);
    };
    if enabled {
        // The next look at GitHub finds these pull requests as new.
        tx.execute(
            "DELETE FROM seen WHERE EXISTS(SELECT 1 FROM skipped_pulls h
                WHERE h.account=? AND h.reason='developer' AND h.repo=seen.repo AND h.number=seen.number AND h.sha=seen.sha)",
            [account],
        )?;
        tx.execute(
            "DELETE FROM skipped_pulls WHERE account=? AND reason='developer'",
            [account],
        )?;
    }
    Ok(true)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Switch {
    login: String,
    enabled: bool,
}
pub async fn set(
    State(app): State<App>,
    Json(input): Json<Switch>,
) -> crate::changes::Result<StatusCode> {
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    if !switch(&tx, &input.login, input.enabled)? {
        return Err(Problem::conflict(
            "This developer is no longer on the list.",
        ));
    }
    tx.commit()?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Choice {
    only: bool,
}
/// Whether everybody counts or only those who are on.
pub async fn choose(
    State(app): State<App>,
    Json(input): Json<Choice>,
) -> crate::changes::Result<StatusCode> {
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    if input.only {
        tx.execute("INSERT OR IGNORE INTO chosen_developers VALUES(1)", [])?;
    } else {
        // What was skipped stays so until a new commit. Otherwise this choice
        // would start everything at once.
        tx.execute("DELETE FROM chosen_developers", [])?;
    }
    tx.commit()?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        skipped::{self, Reason},
        store::Store,
    };
    use serde_json::json;

    fn pull(number: i64, account: i64, login: &str) -> Value {
        json!({"number":number,"created_at":"2026-01-02T03:04:05Z",
            "user":{"id":account,"login":login,"type":"User"},"head":{"ref":"work"}})
    }
    fn store() -> Store {
        let store = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        store
            .0
            .lock()
            .unwrap()
            .execute_batch("INSERT INTO projects(repo) VALUES('org/a')")
            .unwrap();
        store
    }

    #[test]
    fn everybody_counts_until_developers_are_chosen() -> Result<()> {
        let store = store();
        let mut db = store.0.lock().unwrap();
        let tx = db.transaction()?;
        let pr = pull(1, 7, "Dana");
        seen(&tx, &pr)?;
        assert!(may_start(&tx, "org/a", &pr)?);
        tx.execute("INSERT INTO chosen_developers VALUES(1)", [])?;
        assert!(!may_start(&tx, "org/a", &pr)?);
        assert!(!switch(&tx, "nobody", true)?);
        assert!(switch(&tx, "dana", true)?);
        assert!(may_start(&tx, "org/a", &pr)?);
        // A pull request without a readable author never counts as chosen.
        assert!(!may_start(&tx, "org/a", &json!({"number":2}))?);
        Ok(())
    }

    #[test]
    fn turning_somebody_on_makes_only_their_waiting_pull_requests_new() -> Result<()> {
        let store = store();
        let mut db = store.0.lock().unwrap();
        let tx = db.transaction()?;
        for (number, account, login) in [(1, 7, "dana"), (2, 8, "alan")] {
            let pr = pull(number, account, login);
            seen(&tx, &pr)?;
            tx.execute("INSERT INTO seen VALUES('org/a',?,'s')", [number])?;
            skipped::record(&tx, "org/a", &pr, "s", Reason::Developer)?;
        }
        // Somebody else decided about this one.
        let earlier = pull(3, 7, "dana");
        tx.execute("INSERT INTO seen VALUES('org/a',3,'s')", [])?;
        skipped::record(&tx, "org/a", &earlier, "s", Reason::Earlier)?;
        switch(&tx, "dana", true)?;
        let left = |sql: &str| tx.query_row(sql, [], |r| r.get::<_, String>(0));
        assert_eq!(left("SELECT group_concat(number) FROM seen")?, "2,3");
        assert_eq!(
            left("SELECT group_concat(number) FROM skipped_pulls")?,
            "2,3"
        );
        skipped::keep_open(&tx, "org/a", "[1]")?;
        assert_eq!(left("SELECT count(*)||'' FROM skipped_pulls")?, "0");
        Ok(())
    }

    #[test]
    fn an_account_keeps_its_switch_and_its_slack_link_under_a_new_name() -> Result<()> {
        let store = store();
        let mut db = store.0.lock().unwrap();
        let tx = db.transaction()?;
        seen(&tx, &pull(1, 7, "dana"))?;
        switch(&tx, "dana", true)?;
        tx.execute(
            "INSERT INTO contacts(account,login,team,member) VALUES(7,'dana','T','U')",
            [],
        )?;
        seen(&tx, &pull(2, 7, "Dana-K"))?;
        let row = tx.query_row(
            "SELECT d.login||' '||enabled||' '||c.login FROM developers d JOIN contacts c USING(account)",
            [],
            |r| r.get::<_, String>(0),
        )?;
        assert_eq!(row, "Dana-K 1 dana-k");
        // Somebody else took the old name. They were never turned on.
        seen(&tx, &pull(3, 9, "dana"))?;
        assert_eq!(chosen(&tx)?, ["Dana-K"]);
        // Seeing the same again writes nothing.
        let before = tx.total_changes();
        seen(&tx, &pull(3, 9, "dana"))?;
        assert_eq!(tx.total_changes(), before);
        Ok(())
    }

    #[test]
    fn a_fix_belongs_to_the_developer_of_the_change_it_fixes() -> Result<()> {
        let store = store();
        let mut db = store.0.lock().unwrap();
        let tx = db.transaction()?;
        tx.execute_batch(
            "INSERT INTO chosen_developers VALUES(1);
             INSERT INTO runs(id,repo,number,request,state) VALUES(1,'org/a',1,'a','Done'),(2,'org/a',5,'b','Done'),(3,'org/a',-4,'c','Done');
             INSERT INTO run_scope(run,revision,author) VALUES(1,1,'dana'),(2,1,'app[bot]'),(3,1,'U1');
             INSERT INTO published(run,repo,number,branch,target,start,email,remote) VALUES
               (1,'org/a',1,'mergeyard/1-a','main','s','',5),(2,'org/a',5,'mergeyard/5-b','main','s','',6),
               (3,'org/a',-4,'mergeyard/r-c','main','s','',8);",
        )?;
        seen(&tx, &pull(1, 7, "dana"))?;
        let fix = |number| pull(number, 99, "app[bot]");
        // Six fixes five, which fixes one.
        assert!(!may_start(&tx, "org/a", &fix(6))?);
        switch(&tx, "dana", true)?;
        assert!(may_start(&tx, "org/a", &fix(5))?);
        assert!(may_start(&tx, "org/a", &fix(6))?);
        // Somebody asked for this one in Slack.
        assert!(may_start(&tx, "org/a", &fix(8))?);
        assert!(!may_start(&tx, "org/a", &fix(9))?);
        Ok(())
    }
}
