//! SQLite keeps each deferred read transaction on one WAL snapshot. Only the
//! checkout and return of a connection need the pool mutex.
use super::{Result, Store};
use rusqlite::{Connection, OpenFlags};
use std::sync::{Arc, Condvar, Mutex};

const READERS: usize = 4;

pub(super) struct Pool {
    idle: Mutex<Vec<Connection>>,
    ready: Condvar,
    // Drop the readers first so the last connection can checkpoint the WAL.
    _writer: Arc<Mutex<Connection>>,
}

struct Reader<'a> {
    pool: &'a Pool,
    db: Option<Connection>,
}

impl Pool {
    fn checkout(&self) -> Reader<'_> {
        let mut idle = self
            .ready
            .wait_while(self.idle.lock().unwrap(), |v| v.is_empty())
            .unwrap();
        Reader {
            pool: self,
            db: idle.pop(),
        }
    }
}

impl Drop for Reader<'_> {
    fn drop(&mut self) {
        self.pool.idle.lock().unwrap().push(self.db.take().unwrap());
        self.pool.ready.notify_one();
    }
}

impl Store {
    // Called after migrations and crash recovery have completed on the writer.
    pub(super) fn with_readers(db: Connection) -> Result<Self> {
        let Some(path) = db.path().filter(|path| !path.is_empty()) else {
            // A private in-memory database is visible only to its own handle.
            return Ok(Self(Arc::new(Mutex::new(db)), None));
        };
        let mut idle = Vec::with_capacity(READERS);
        for _ in 0..READERS {
            let reader = Connection::open_with_flags(
                path,
                OpenFlags::SQLITE_OPEN_READ_ONLY
                    | OpenFlags::SQLITE_OPEN_NO_MUTEX
                    | OpenFlags::SQLITE_OPEN_NOFOLLOW,
            )?;
            reader.execute_batch("PRAGMA query_only=ON; PRAGMA foreign_keys=ON;")?;
            idle.push(reader);
        }
        let writer = Arc::new(Mutex::new(db));
        let pool = Pool {
            idle: Mutex::new(idle),
            ready: Condvar::new(),
            _writer: writer.clone(),
        };
        Ok(Self(writer, Some(Arc::new(pool))))
    }

    /// Keep the callback short. Pass its connection to any additional queries
    /// instead of checking out another reader or doing I/O under the snapshot.
    pub(crate) fn read<T>(&self, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        if let Some(pool) = &self.1 {
            let mut reader = pool.checkout();
            return snapshot(reader.db.as_mut().unwrap(), f);
        }

        let mut db = self.0.lock().unwrap();
        db.pragma_update(None, "query_only", true)?;
        let result = snapshot(&mut db, f);
        db.pragma_update(None, "query_only", false)?;
        result
    }
}

fn snapshot<T>(db: &mut Connection, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
    let tx = db.transaction()?;
    let result = f(&tx)?;
    tx.rollback()?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::PathBuf, sync::mpsc, thread, time::Duration};

    const TIMEOUT: Duration = Duration::from_secs(5);

    struct Database(PathBuf);

    impl Database {
        fn new() -> Self {
            let folder = std::env::temp_dir().join(format!("mergeyard-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&folder).unwrap();
            Self(folder)
        }

        fn open(&self) -> Store {
            Store::init(Connection::open(self.0.join("mergeyard.db")).unwrap()).unwrap()
        }
    }

    impl Drop for Database {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn reads_see_only_commits_while_the_writer_is_busy() {
        let file = Database::new();
        let store = file.open();
        store.0.lock().unwrap().execute_batch(
            "INSERT INTO projects(repo) VALUES('org/a');
             INSERT INTO runs(id,repo,number,request,state) VALUES(1,'org/a',1,'test','Reviewing');",
        ).unwrap();
        let cursor = store.cursor().unwrap();
        thread::scope(|scope| {
            let mut writer = store.0.lock().unwrap();
            let tx = writer.transaction().unwrap();
            tx.execute("UPDATE runs SET state='Done' WHERE id=1", [])
                .unwrap();

            let (send, receive) = mpsc::channel();
            let other = store.clone();
            scope.spawn(move || {
                assert!(other.active(1));
                assert!(other.step(1).unwrap().is_none());
                assert!(other.assignment(1).unwrap().is_none());
                assert!(other.merged_branch(1).unwrap().is_none());
                send.send(other.cursor().unwrap()).unwrap();
            });
            let before = receive.recv_timeout(TIMEOUT);
            tx.commit().unwrap();
            drop(writer);
            assert_eq!(before.unwrap(), cursor);
        });
        assert!(!store.active(1));
        assert!(store.cursor().unwrap() > cursor);
        drop(store);
        assert!(!file.0.join("mergeyard.db-wal").exists());
        assert!(!file.0.join("mergeyard.db-shm").exists());
        assert!(file.open().cursor().unwrap() > cursor);
    }

    #[test]
    fn independent_snapshots_leave_the_writer_free_and_release_their_slots() {
        let file = Database::new();
        let store = file.open();
        let before = store.cursor().unwrap();
        let cursor = |db: &Connection| {
            db.query_row("SELECT coalesce(max(seq),0) FROM events", [], |r| {
                r.get::<_, i64>(0)
            })
        };
        thread::scope(|scope| {
            let (started, ready) = mpsc::channel();
            let mut readers = Vec::new();
            for _ in 0..READERS {
                let (resume, wait) = mpsc::channel();
                let started = started.clone();
                let other = store.clone();
                let reader = scope.spawn(move || {
                    other
                        .read(|db| {
                            assert!(db.is_readonly(rusqlite::MAIN_DB)?);
                            started.send(cursor(db)?).unwrap();
                            wait.recv_timeout(TIMEOUT).unwrap();
                            cursor(db)
                        })
                        .unwrap()
                });
                readers.push((resume, reader));
            }
            for _ in 0..READERS {
                assert_eq!(ready.recv_timeout(TIMEOUT).unwrap(), before);
            }
            assert!(store.1.as_ref().unwrap().idle.lock().unwrap().is_empty());
            store
                .0
                .lock()
                .unwrap()
                .execute("INSERT INTO events(run) VALUES(NULL)", [])
                .unwrap();

            // The next reader must see the new commit when a slot is returned.
            let (send, receive) = mpsc::channel();
            let other = store.clone();
            scope.spawn(move || send.send(other.cursor().unwrap()).unwrap());
            for (index, (resume, reader)) in readers.into_iter().enumerate() {
                resume.send(()).unwrap();
                assert_eq!(reader.join().unwrap(), before);
                if index == 0 {
                    assert!(receive.recv_timeout(TIMEOUT).unwrap() > before);
                }
            }
        });
        assert_eq!(
            store.1.as_ref().unwrap().idle.lock().unwrap().len(),
            READERS
        );
    }

    #[test]
    fn failed_read_only_queries_leave_both_kinds_of_store_usable() {
        let file = Database::new();
        for store in [
            file.open(),
            Store::init(Connection::open_in_memory().unwrap()).unwrap(),
        ] {
            let before = store.cursor().unwrap();
            let sql = "INSERT INTO events(run) VALUES(NULL)";
            for _ in 0..=READERS {
                let err = store.read(|db| db.execute(sql, [])).unwrap_err();
                assert_eq!(err.sqlite_error_code(), Some(rusqlite::ErrorCode::ReadOnly));
            }
            assert_eq!(store.cursor().unwrap(), before);
            store.0.lock().unwrap().execute(sql, []).unwrap();
            assert!(store.cursor().unwrap() > before);
        }
    }
}
