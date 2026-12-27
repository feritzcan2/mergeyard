//! Open pull requests that a scan saw and left alone. Runs lists them with
//! the reason, and an administrator can start the workflow on one of them.
//! They are no runs: a project can be connected with hundreds of them.
use rusqlite::{Connection, Result, Transaction, params};
use serde_json::Value;

pub(crate) const TABLES: &str = "CREATE TABLE IF NOT EXISTS skipped_pulls(
        repo TEXT NOT NULL,number INTEGER NOT NULL,sha TEXT NOT NULL,title TEXT,account INTEGER,author TEXT,
        reason TEXT NOT NULL,PRIMARY KEY(repo,number));";

#[derive(Clone, Copy)]
pub(crate) enum Reason {
    /// It was open before automation started.
    Earlier,
    /// Its developer was off.
    Developer,
    /// The project skips its author.
    Author,
}
impl Reason {
    fn id(self) -> &'static str {
        match self {
            Self::Earlier => "earlier",
            Self::Developer => "developer",
            Self::Author => "author",
        }
    }
}

/// Whether a commit that an earlier scan saw is still to be listed: nothing
/// ever ran for this pull request, and nothing says so.
pub(crate) fn unlisted(db: &Connection, repo: &str, number: u64) -> Result<bool> {
    db.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM skipped_pulls WHERE repo=?1 AND number=?2)
            AND NOT EXISTS(SELECT 1 FROM runs WHERE repo=?1 AND number=?2 AND id IN(SELECT run FROM automatic)
                AND id NOT IN(SELECT run FROM merged))",
        params![repo, number],
        |r| r.get(0),
    )
}
pub(crate) fn record(
    tx: &Transaction<'_>,
    repo: &str,
    pr: &Value,
    sha: &str,
    reason: Reason,
) -> Result<()> {
    tx.execute(
        "INSERT OR REPLACE INTO skipped_pulls(repo,number,sha,title,account,author,reason) VALUES(?,?,?,?,?,?,?)",
        params![
            repo,
            pr["number"].as_i64(),
            sha,
            pr["title"].as_str(),
            pr["user"]["id"].as_i64(),
            pr["user"]["login"].as_str(),
            reason.id()
        ],
    )?;
    Ok(())
}
/// Forgets those that are no longer open.
pub(crate) fn keep_open(tx: &Transaction<'_>, repo: &str, open: &str) -> Result<()> {
    tx.execute(
        "DELETE FROM skipped_pulls WHERE repo=? AND number NOT IN (SELECT value FROM json_each(?))",
        [repo, open],
    )?;
    Ok(())
}
/// The workflow starts on this pull request.
pub(crate) fn started(tx: &Transaction<'_>, repo: &str, number: Option<u64>) -> Result<()> {
    tx.execute(
        "DELETE FROM skipped_pulls WHERE repo=? AND number=?",
        params![repo, number],
    )?;
    Ok(())
}
