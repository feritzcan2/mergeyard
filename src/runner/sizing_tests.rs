use super::*;

// Queue at the store boundary. Real cgroups are exercised by tests/slots.mjs.
fn queue() -> Store {
    let store = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
    let db = store.0.lock().unwrap();
    db.execute_batch(
        "INSERT INTO projects VALUES('a/b',0);
        INSERT INTO runners VALUES('a/b','probe','Stopped');
        INSERT INTO limits VALUES('a/b',3,500);",
    )
    .unwrap();
    for (version, name, script) in [
        (1, "Small", "build-a"),
        (2, "Renamed", "build-a"),
        (3, "Changed", "build-b"),
    ] {
        let flow = serde_json::json!({"entry":"s","steps":[
            {"id":"s","agent":"command","name":name,"instructions":script,"yes":"b"},
            {"id":"b","agent":"command","name":"Large","instructions":"build-a"}
        ]});
        db.execute(
            "INSERT INTO workflows VALUES('a/b',?,?)",
            params![version, flow.to_string()],
        )
        .unwrap();
    }
    drop(db);
    store
}

fn push(store: &Store, version: u32, step: &str, auto: bool) -> i64 {
    let db = store.0.lock().unwrap();
    db.execute(
        "INSERT INTO runs(repo,number,request,state) VALUES('a/b',1,hex(randomblob(16)),'Queued')",
        [],
    )
    .unwrap();
    let id = db.last_insert_rowid();
    db.execute("INSERT INTO commands VALUES(?,0)", [id])
        .unwrap();
    db.execute(
        "INSERT INTO bindings(run,workflow,step) VALUES(?,?,?)",
        params![id, version, step],
    )
    .unwrap();
    if auto {
        db.execute("INSERT INTO automatic VALUES(?,'base',1,0)", [id])
            .unwrap();
    }
    id
}
fn reserve(store: &Store) -> Option<Task> {
    store.reserve("probe", Active::LIMITS, 1).unwrap()
}

#[test]
fn first_measurement_is_per_step_and_heavy_jobs_cannot_be_bypassed() {
    let store = queue();
    push(&store, 1, "s", true);
    let warm = reserve(&store).unwrap();
    assert_eq!(warm.budget.memory, 6144); // no inherited project estimate
    store.release(&warm, Some(850)).unwrap();
    push(&store, 2, "s", true);
    let small = reserve(&store).unwrap();
    assert_eq!(small.budget.memory, 2048);
    let heavy_id = push(&store, 1, "b", true);
    push(&store, 2, "s", true);
    assert!(reserve(&store).is_none());
    let cursor = store.cursor().unwrap();
    assert!(reserve(&store).is_none());
    assert_eq!(cursor, store.cursor().unwrap());
    assert!(
        store.snapshot(None).unwrap()["runs"][1]["result"]
            .as_str()
            .unwrap()
            .contains("measure")
    );
    store.release(&small, None).unwrap();
    let heavy = reserve(&store).unwrap();
    assert_eq!(heavy.job.id, heavy_id);
    assert_eq!(heavy.budget.memory, 6144);
    assert!(reserve(&store).is_none());
    store.release(&heavy, Some(2500)).unwrap();
    let small = reserve(&store).unwrap();
    push(&store, 2, "b", true);
    let heavy = reserve(&store).unwrap();
    assert_eq!((small.budget.memory, heavy.budget.memory), (2048, 3750));
    assert_eq!(small.budget.cpu + heavy.budget.cpu, 3);
    push(&store, 2, "s", true);
    assert!(reserve(&store).is_none());
    store.release(&small, None).unwrap();
    assert_eq!(reserve(&store).unwrap().budget.memory, 2048);
}

#[test]
fn rewritten_scripts_need_separate_measurements() {
    let store = queue();
    for (version, automatic, expected) in [
        (1, false, 6144),
        (1, true, 2048),
        (2, true, 2048),
        (3, true, 6144),
        (1, false, 2048),
    ] {
        push(&store, version, "s", automatic);
        let task = reserve(&store).unwrap();
        assert_eq!(task.budget.memory, expected);
        store.release(&task, Some(500)).unwrap();
    }
}

#[test]
fn an_earlier_offline_result_runs_again_once_after_the_update() {
    let store = queue();
    let id = push(&store, 1, "s", true);
    let path = std::env::temp_dir().join(format!("mergeyard-{}.db", uuid::Uuid::new_v4()));
    store
        .0
        .lock()
        .unwrap()
        .execute_batch(&format!(
            "UPDATE runs SET state='Trial ready',result='offline';
             DELETE FROM runner_metrics WHERE name='online-commands';
             VACUUM INTO '{}';",
            path.display()
        ))
        .unwrap();
    let state = |held: bool| -> String {
        let store = Store::init(rusqlite::Connection::open(&path).unwrap()).unwrap();
        let db = store.0.lock().unwrap();
        let state = db
            .query_row("SELECT state FROM runs WHERE id=?", [id], |r| r.get(0))
            .unwrap();
        if held {
            db.execute("UPDATE runs SET state='Trial ready' WHERE id=?", [id])
                .unwrap();
        }
        state
    };
    assert_eq!(state(true), "Queued");
    assert_eq!(state(false), "Trial ready");
    std::fs::remove_file(&path).unwrap();
}

#[test]
fn a_single_peak_ages_out_after_five_successful_measurements() {
    let store = queue();
    for n in 0..=6 {
        push(&store, 1, "s", true);
        let task = reserve(&store).unwrap();
        assert_eq!(task.budget.memory, if n < 6 { 6144 } else { 2048 });
        store
            .release(&task, Some(if n == 0 { 6144 } else { 750 }))
            .unwrap();
    }
    let db = store.0.lock().unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM runner_samples", [], |r| r
            .get::<_, u32>(0))
            .unwrap(),
        5
    );
}

#[test]
fn an_older_waiting_project_gets_the_next_host_slot() {
    let store = queue();
    push(&store, 1, "s", true);
    let warm = reserve(&store).unwrap();
    store.release(&warm, Some(500)).unwrap();
    push(&store, 1, "s", true);
    let first = reserve(&store).unwrap();
    store
        .0
        .lock()
        .unwrap()
        .execute_batch(
            "INSERT INTO projects VALUES('b/c',0);
        INSERT INTO runners VALUES('b/c','other','Stopped');
        INSERT INTO runs(repo,number,request,state) VALUES('b/c',1,'other-key','Queued');
        INSERT INTO commands VALUES(last_insert_rowid(),0);",
        )
        .unwrap();
    push(&store, 1, "s", true);
    assert!(reserve(&store).is_none());
    assert_eq!(
        store.snapshot(None).unwrap()["runs"][0]["result"],
        "Waiting for host capacity"
    );
    // A larger host still accepts a second independent job on this VM.
    let second = store.reserve("probe", Active::LIMITS, 2).unwrap().unwrap();
    store.release(&first, None).unwrap();
    store.release(&second, None).unwrap();
    store.stopped("probe", true).unwrap();
    assert_eq!(store.machines(false).unwrap()[0], "other");
    assert_eq!(
        store
            .reserve("other", Active::LIMITS, 1)
            .unwrap()
            .unwrap()
            .job
            .repo,
        "b/c"
    );
}

#[test]
fn cancelled_and_failed_attempts_do_not_lower_the_estimate() {
    let store = queue();
    push(&store, 1, "s", true);
    store
        .release(&reserve(&store).unwrap(), Some(2200))
        .unwrap();
    for n in 0..6 {
        push(&store, 1, "s", true);
        let task = reserve(&store).unwrap();
        assert_eq!(task.budget.memory, 3300);
        if n % 2 == 0 {
            assert!(store.cancel(task.job.id).unwrap());
            // Cancellation can race with the guest writing its measurement.
            store.release(&task, Some(100)).unwrap();
        } else {
            store.release(&task, None).unwrap();
            store
                .finish(&task.job, Err(("runner", "Failed to start")))
                .unwrap();
        }
    }
    let db = store.0.lock().unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM runner_samples", [], |r| r
            .get::<_, u32>(0))
            .unwrap(),
        1
    );
}

#[test]
fn draft_prompts_and_policy_changes_do_not_reset_the_vm_estimate() {
    let store = queue();
    for (version, task, path, estimate) in [
        (4, "Fix", "src/Code.cs", 2048),
        (5, "Update", "src/Code.cs", 3000),
        (6, "Update", "src/Other.cs", 2048),
    ] {
        let flow = serde_json::json!({"entry":"s","steps":[{"id":"s","agent":"write","path":path,"name":"Draft","instructions":task}]});
        {
            let db = store.0.lock().unwrap();
            db.execute(
                "INSERT INTO workflows VALUES('a/b',?,?)",
                params![version, flow.to_string()],
            )
            .unwrap();
            db.execute("UPDATE projects SET publish=1-publish", [])
                .unwrap();
            db.execute(
                "INSERT OR REPLACE INTO draft_policy(repo,version,paths) VALUES('a/b',?,?)",
                params![version, format!("src/,tests{version}/")],
            )
            .unwrap();
        }
        push(&store, version, "s", true);
        let t = reserve(&store).unwrap();
        assert_eq!(t.budget.memory, estimate);
        store.release(&t, Some(2000)).unwrap();
    }
}
