//! A fork owns disjoint subgraphs. An End inside a branch and an explicit
//! route to its join both complete that branch. Only the last completion
//! schedules the join, in the same transaction as the deciding result.
use super::{Flow, Problem, Step, StepKind, enqueue};
use rusqlite::{Error, OptionalExtension, Transaction, params};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct Scope<'a> {
    fork: &'a str,
    branch: &'a str,
    join: &'a str,
}

type Layout<'a> = HashMap<&'a str, Option<Scope<'a>>>;

impl Flow {
    // Give each step one enclosing branch, or none. Entering a branch from
    // another trigger, a sibling, or a retry outside the fork is ambiguous.
    pub(super) fn parallel_layout(&self) -> Result<Layout<'_>, Problem> {
        let mut layout = Layout::new();
        if !self.steps.iter().any(|s| s.agent == StepKind::Parallel) {
            return Ok(layout);
        }
        let mut pending = self.entries().map(|id| (id, None)).collect::<Vec<_>>();
        while let Some((id, scope)) = pending.pop() {
            let step = self
                .find(id)
                .ok_or_else(|| Problem::invalid("Unknown branch destination."))?;
            if let Some(previous) = layout.insert(id, scope) {
                if previous != scope {
                    return Err(Problem::invalid(format!(
                        "“{}” is reached from different parallel branches. Connect branches only at their join.",
                        step.name
                    )));
                }
                continue;
            }
            if scope.is_some()
                && (step.publish || matches!(step.agent, StepKind::Notify | StepKind::Proposal))
            {
                return Err(Problem::invalid(format!(
                    "Move publication, notifications and draft PRs after the join of “{}”.",
                    step.name
                )));
            }
            if step.agent != StepKind::Parallel {
                for next in step.routes() {
                    if scope.is_none_or(|s| s.join != next) {
                        pending.push((next, scope));
                    }
                }
                continue;
            }
            let Some(join) = step.join.as_deref() else {
                return Err(Problem::invalid(format!(
                    "Choose a join for “{}”.",
                    step.name
                )));
            };
            if step.branches.len() < 2
                || step.branches.iter().collect::<HashSet<_>>().len() != step.branches.len()
                || scope.is_some_and(|s| s.join == join)
                || self
                    .find(join)
                    .is_none_or(|s| s.agent == StepKind::Proposal)
            {
                return Err(Problem::invalid(format!(
                    "Choose at least two distinct branches and a separate join for “{}”.",
                    step.name
                )));
            }
            pending.push((join, scope));
            for branch in &step.branches {
                pending.push((
                    branch.as_str(),
                    Some(Scope {
                        fork: id,
                        branch,
                        join,
                    }),
                ));
            }
        }
        // A branch inherits a common draft. Sibling branches may append
        // edits only to separate files, including inside nested forks.
        let mut writers = HashMap::new();
        // Without a selected file the overlap is only known at the join.
        for step in self
            .steps
            .iter()
            .filter(|s| s.agent == StepKind::Write && !s.path.is_empty())
        {
            let mut cursor = step.id.as_str();
            while let Some(Some(s)) = layout.get(cursor) {
                if writers
                    .insert((s.fork, step.path.to_ascii_lowercase()), s.branch)
                    .is_some_and(|previous| previous != s.branch)
                {
                    return Err(Problem::invalid(format!(
                        "Parallel branches cannot edit the same file. Move “{}” after the join.",
                        step.name
                    )));
                }
                cursor = s.fork;
            }
        }
        Ok(layout)
    }

    // Remove the required source and explore every remaining possibility.
    // A fork can reach its join only if *each* branch can still finish.
    // This also excludes optional results hidden behind a Yes or No route.
    pub(super) fn parallel_bypasses(&self, source: &str, target: &str) -> bool {
        let Ok(layout) = self.parallel_layout() else {
            return true;
        };
        if self
            .find(source)
            .is_none_or(|s| s.agent == StepKind::Parallel)
        {
            return true; // A fork has no business decision or result to select.
        }
        let mut pending = self.entries().collect::<Vec<_>>();
        let mut seen = HashSet::new();
        let mut completed = HashSet::new();
        while let Some(id) = pending.pop() {
            if id == source || !seen.insert(id) {
                continue;
            }
            if id == target {
                return true;
            }
            let Some(step) = self.find(id) else {
                return true;
            };
            if step.agent == StepKind::Parallel {
                pending.extend(step.branches.iter().map(String::as_str));
                continue;
            }
            let scope = layout.get(id).copied().flatten();
            if let Some(s) = scope
                && (step.yes.is_none()
                    || (step.agent != StepKind::Wait && step.no.is_none())
                    || step.ordinary_routes().any(|next| next == s.join))
                && completed.insert(s.branch)
                && self.find(s.fork).is_some_and(|fork| {
                    fork.branches.iter().all(|b| completed.contains(b.as_str()))
                })
            {
                pending.push(s.join);
            }
            pending.extend(
                step.routes()
                    .filter(|next| scope.is_none_or(|s| s.join != *next)),
            );
        }
        false
    }
}

pub(super) fn start(
    tx: &Transaction<'_>,
    id: i64,
    version: i64,
    step: &Step,
    flow: &Flow,
) -> rusqlite::Result<()> {
    tx.execute(
        "UPDATE runs SET state='Waiting',result=? WHERE id=?",
        params![
            format!("Waiting for {} parallel branches.", step.branches.len()),
            id
        ],
    )?;
    for branch in &step.branches {
        enqueue(tx, id, version, flow, branch, true)?;
    }
    Ok(())
}

pub(super) fn route(
    tx: &Transaction<'_>,
    run: i64,
    version: i64,
    flow: &Flow,
    target: Option<&str>,
) -> rusqlite::Result<()> {
    let enclosing = tx.query_row(
        "SELECT p.fork,b.step FROM parallel_branches p JOIN bindings b ON b.run=p.fork WHERE p.tip=?",
        [run], |r| Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?))
    ).optional()?;
    if let Some((fork, step)) = enclosing {
        let group = flow.find(&step).ok_or(Error::InvalidQuery)?;
        let join = group.join.as_deref().ok_or(Error::InvalidQuery)?;
        if target.is_none() || target == Some(join) {
            return arrive(tx, fork, version, flow, group, join);
        }
    }
    if let Some(next) = target {
        enqueue(tx, run, version, flow, next, false)?;
    }
    Ok(())
}

fn arrive(
    tx: &Transaction<'_>,
    fork: i64,
    version: i64,
    flow: &Flow,
    group: &Step,
    join: &str,
) -> rusqlite::Result<()> {
    // Trial previews, errors and in-flight work never count as decisions.
    let count: usize = tx.query_row(
        "SELECT count(*) FROM parallel_branches p
         JOIN runs f ON f.id=p.fork JOIN bindings fb ON fb.run=f.id LEFT JOIN automatic fa ON fa.run=f.id LEFT JOIN manual_chains fm ON fm.run=f.id
         JOIN runs t ON t.id=p.tip JOIN bindings tb ON tb.run=t.id LEFT JOIN automatic ta ON ta.run=t.id LEFT JOIN manual_chains tm ON tm.run=t.id
         WHERE f.id=? AND f.state='Waiting' AND fb.workflow=? AND tb.workflow=fb.workflow
          AND t.repo=f.repo AND t.number=f.number AND t.sha=f.sha AND (
              (ta.base=fa.base AND fm.run IS NULL AND tm.run IS NULL)
              OR (ta.run IS NULL AND fa.run IS NULL AND fm.root=tm.root AND fm.device=tm.device AND fm.base=tm.base))
          AND t.state='Done' AND tb.answer IS NOT NULL",
        params![fork, version],
        |r| r.get(0),
    )?;
    if count != group.branches.len() {
        return Ok(());
    }
    if !merge_drafts(tx, fork)? {
        let message = "Parallel steps changed the same file or produced too large a change. Adjust the workflow.";
        // The tips are final, so retrying cannot change this merge. Retire
        // any enclosing group via stop_parallel, then keep the failing fork
        // and its diagnostic visible in the same transaction.
        tx.execute(
            "UPDATE runs SET state='Superseded',result=?,updated=unixepoch()
             WHERE state='Waiting' AND id=(SELECT fork FROM parallel_branches WHERE tip=?)",
            params![message, fork],
        )?;
        tx.execute(
            "UPDATE runs SET state='Blocked',result=?,updated=unixepoch() WHERE id=?",
            params![message, fork],
        )?;
        tx.execute("INSERT INTO problems(repo,code,detail,run) SELECT repo,'parallel-'||id,?,id FROM runs WHERE id=?",params![message,fork])?;
        return Ok(());
    }
    if tx.execute(
        "UPDATE runs SET state='Done',result=?,updated=unixepoch() WHERE id=? AND state='Waiting'",
        params![format!("All {count} parallel branches completed."), fork],
    )? == 1
    {
        enqueue(tx, fork, version, flow, join, false)?;
    }
    Ok(())
}

// Each tip contains the inherited prefix plus that branch's new changes.
// Merge in declared order, independent of which worker finished first.
fn merge_drafts(tx: &Transaction<'_>, fork: i64) -> rusqlite::Result<bool> {
    let mut stmt = tx.prepare(
        "SELECT coalesce(d.body,'[]') FROM parallel_branches p LEFT JOIN drafts d ON d.run=p.tip WHERE p.fork=? ORDER BY p.root"
    )?;
    let mut rows = stmt.query([fork])?;
    let mut edits = Vec::<crate::edits::Edit>::new();
    let mut prefix = 0;
    if let Some(body) = tx
        .query_row("SELECT body FROM drafts WHERE run=?", [fork], |r| {
            r.get::<_, String>(0)
        })
        .optional()?
    {
        edits = serde_json::from_str(&body).map_err(|_| Error::InvalidQuery)?;
        prefix = edits.len();
    }
    while let Some(row) = rows.next()? {
        let branch: Vec<crate::edits::Edit> =
            serde_json::from_str(&row.get::<_, String>(0)?).map_err(|_| Error::InvalidQuery)?;
        if !branch.starts_with(&edits[..prefix]) {
            return Ok(false);
        }
        if branch[prefix..].iter().any(|change| {
            edits[prefix..]
                .iter()
                .any(|previous| previous.path().eq_ignore_ascii_case(change.path()))
        }) {
            return Ok(false);
        }
        edits.extend(branch.into_iter().skip(prefix));
    }
    if edits.len() > prefix {
        let body = serde_json::to_string(&edits).map_err(|_| Error::InvalidQuery)?;
        if !crate::edits::fits(&body) {
            return Ok(false);
        }
        tx.execute(
            "INSERT OR REPLACE INTO drafts(run,body) VALUES(?,?)",
            params![fork, body],
        )?;
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        edits::{Edit, FileEdit},
        store::{Job, Store},
        workflow,
    };
    use serde_json::json;

    fn graph() -> Flow {
        serde_json::from_value(json!({
            "entry":"","merged":{"branch":"main","entry":"fork"},
            "steps":[
                {"id":"fork","name":"Fork","agent":"parallel","branches":["left","right"],"join":"check"},
                {"id":"left","name":"Left","agent":"write","path":"src/a.rs","instructions":"Edit left"},
                {"id":"right","name":"Right","agent":"write","path":"src/b.rs","instructions":"Edit right"},
                {"id":"check","name":"Check","agent":"command","instructions":"test"}
            ]
        })).unwrap()
    }

    fn edit(path: &str, size: usize) -> Edit {
        Edit::File(FileEdit {
            actor: None,
            path: path.into(),
            mode: "100644".into(),
            base: None,
            content: Some("y".repeat(size)),
            before: None,
        })
    }

    // Simulate already validated draft artifacts. No runner or remote is used.
    fn draft_store() -> Store {
        let db = Store::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        db.0.lock().unwrap().execute_batch("
            INSERT INTO projects(repo,publish) VALUES('org/a',1);
            UPDATE draft_policy SET paths=NULL;
            INSERT INTO policies(repo,enabled) VALUES('org/a',1);
            INSERT INTO runners VALUES('org/a','test','Ready');
            INSERT INTO runs(id,repo,number,request,state,sha) VALUES(1,'org/a',3,'request','Queued','merge');
            INSERT INTO automatic VALUES(1,'merge',1,0);
            INSERT INTO merged VALUES(1,'main');
            INSERT INTO run_scope VALUES(1,9,'author');
        ").unwrap();
        db.save_edits(1, &[edit("src/shared.rs", 5)]).unwrap();
        {
            let mut connection = db.0.lock().unwrap();
            let tx = connection.transaction().unwrap();
            tx.execute(
                "INSERT INTO workflows VALUES('org/a',1,?)",
                [serde_json::to_string(&graph()).unwrap()],
            )
            .unwrap();
            workflow::begin(&tx, 1, "org/a").unwrap();
            tx.commit().unwrap();
        }
        db
    }

    fn finish(db: &Store, id: i64, extra: Edit) {
        let mut edits = db.inherited_edits(id).unwrap();
        assert_eq!(edits.len(), 1);
        assert_eq!(edits[0].path(), "src/shared.rs");
        edits.push(extra);
        db.save_edits(id, &edits).unwrap();
        let mut connection = db.0.lock().unwrap();
        let tx = connection.transaction().unwrap();
        tx.execute("UPDATE runs SET state='Done' WHERE id=?", [id])
            .unwrap();
        workflow::advance(
            &tx,
            &Job {
                id,
                repo: "org/a".to_owned(),
                number: 3,
            },
            true,
        )
        .unwrap();
        tx.commit().unwrap();
    }

    #[test]
    fn merged_fork_carries_one_draft_prefix_and_combines_edits_in_declared_order() {
        let db = draft_store();
        finish(&db, 3, edit("src/b.rs", 9));
        finish(&db, 2, edit("src/a.rs", 4));
        assert_eq!(db.merged_branch(4).unwrap().as_deref(), Some("main"));
        let joined = db.inherited_edits(4).unwrap();
        assert_eq!(
            joined.iter().map(|e| e.path()).collect::<Vec<_>>(),
            ["src/shared.rs", "src/a.rs", "src/b.rs"]
        );
        let runs = db.snapshot(None).unwrap()["runs"].clone();
        assert_eq!(runs[0]["step"], "check");
        assert!(runs.as_array().unwrap().iter().all(|r| r["scope"] == 9
            && r["canPublish"] == 0
            && r["sha"] == "merge"
            && r["merged"] == "main"));
    }

    #[test]
    fn conflicting_or_oversized_parallel_drafts_never_reach_the_check() {
        let mut flow = graph();
        assert!(flow.valid());
        flow.steps[2].path = "src/A.rs".to_owned();
        assert!(!flow.valid());
        for path in ["src/A.rs", "src/b.rs"] {
            let db = draft_store();
            finish(&db, 2, edit("src/a.rs", 13_000_000));
            finish(
                &db,
                3,
                edit(path, if path == "src/b.rs" { 13_000_000 } else { 1 }),
            );
            let snapshot = db.snapshot(None).unwrap();
            assert_eq!(snapshot["runs"].as_array().unwrap().len(), 3);
            assert_eq!(snapshot["runs"][2]["state"], "Blocked");
            assert_eq!(snapshot["problems"][0]["run"], 1);
            assert!(!db.decide(1, "resume", "admin").unwrap());
            assert!(db.cancel(1).unwrap());
            assert_eq!(db.snapshot(None).unwrap()["problems"], json!([]));
        }
    }
}
