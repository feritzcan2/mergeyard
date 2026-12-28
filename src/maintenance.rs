//! Offline maintenance. Never run Store::init or its recovery jobs on a backup.
use crate::platform;
use rusqlite::{Connection, OpenFlags};
use std::{io, os::unix::fs::OpenOptionsExt, path::Path};

const BACKUP_ID: i32 = i32::from_be_bytes(*b"MYRD");

fn verify(db: &Connection, backup: bool) -> rusqlite::Result<()> {
    db.execute_batch("PRAGMA trusted_schema=OFF;")?;
    let id: i32 = db.query_row("PRAGMA application_id", [], |r| r.get(0))?;
    let version: i32 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if id != (if backup { BACKUP_ID } else { 0 }) || version != 1 {
        return Err(rusqlite::Error::InvalidQuery);
    }
    let integrity: String = db.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
    if integrity != "ok" || db.prepare("PRAGMA foreign_key_check")?.exists([])? {
        return Err(rusqlite::Error::InvalidQuery);
    }
    db.prepare("SELECT p.repo, r.id, w.version, e.seq FROM projects p, runs r, workflows w, events e LIMIT 0")?;
    Ok(())
}

fn read(path: &Path, backup: bool) -> io::Result<Connection> {
    let source = platform::database_path(path, backup)?;
    let db = Connection::open_with_flags(
        source,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(io::Error::other)?;
    verify(&db, backup).map_err(|_| {
        io::Error::other(
            "Expected an intact MergeYard database of the supported version and file type.",
        )
    })?;
    Ok(db)
}

pub fn diagnose() -> io::Result<()> {
    let _lock = platform::prepare()?;
    let db = read(&platform::home().join("mergeyard.db"), false)?;
    let counts = db
        .query_row(
            "SELECT (SELECT count(*) FROM projects), (SELECT count(*) FROM runs),
                (SELECT count(*) FROM problems)",
            [],
            |r| {
                Ok(serde_json::json!({
                    "integrity": "ok",
                    "projects": r.get::<_,i64>(0)?,
                    "runs": r.get::<_,i64>(1)?,
                    "problems": r.get::<_,i64>(2)?,
                    "version": env!("CARGO_PKG_VERSION")
                }))
            },
        )
        .map_err(io::Error::other)?;
    println!("{counts}");
    Ok(())
}

pub fn snapshot(file: &Path, restore: bool) -> io::Result<()> {
    let _lock = platform::prepare()?;
    let live = platform::home().join("mergeyard.db");
    let (from, to) = if restore {
        platform::check_empty_home()?;
        (file, live.as_path())
    } else {
        (live.as_path(), file)
    };
    let source = read(from, restore)?;
    platform::publish_database(to, |tmp| {
        copy(&source, tmp, restore).map_err(io::Error::other)
    })?;
    if restore {
        println!(
            "Restored with automation and Slack disabled. Pair again and check connections and computers. Keep integrations off while the original installation is active to avoid duplicate posts."
        );
    } else {
        println!("Private database backup saved. Connection files are excluded.");
    }
    Ok(())
}

/// An exact copy of the running server's database, in one file.
pub fn duplicate(db: &crate::store::Store, to: &Path) -> io::Result<()> {
    std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(to)?;
    let copied = (|| {
        db.0.lock().unwrap().backup(rusqlite::MAIN_DB, to, None)?;
        let copy = Connection::open(to)?;
        copy.execute_batch("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;")?;
        copy.close().map_err(|(_, e)| e)
    })();
    copied.map_err(io::Error::other)?;
    intact(to)?;
    std::fs::File::open(to)?.sync_all()?;
    std::fs::File::open(to.parent().ok_or(io::ErrorKind::NotFound)?)?.sync_all()
}
/// Whether this is a complete database of a server.
pub fn intact(file: &Path) -> io::Result<()> {
    let open = |flags| Connection::open_with_flags(file, flags).and_then(|db| verify(&db, false));
    open(OpenFlags::SQLITE_OPEN_READ_WRITE).map_err(io::Error::other)
}

fn copy(source: &Connection, tmp: &Path, restore: bool) -> rusqlite::Result<()> {
    source.backup(rusqlite::MAIN_DB, tmp, None)?;
    let mut db = Connection::open(tmp)?;
    // Publish a single file even when the source has committed WAL pages.
    db.execute_batch(
        "PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;",
    )?;
    if restore {
        let tx = db.transaction()?;
        tx.execute_batch(crate::workflow::triggers::TABLES)?;
        tx.execute_batch(include_str!("restore.sql"))?;
        tx.commit()?;
    }
    db.pragma_update(None, "application_id", if restore { 0 } else { BACKUP_ID })?;
    verify(&db, !restore)?;
    db.close().map_err(|(_, e)| e)
}
