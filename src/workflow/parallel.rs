//! A fork owns disjoint subgraphs. An End inside a branch and an explicit
//! route to its join both complete that branch. Only the last completion
//! schedules the join, in the same transaction as the deciding result.
use super::{Flow, Problem, Step, StepKind, enqueue};
use rusqlite::{Connection, Error, OptionalExtension, Transaction, params};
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
        if !self.steps.iter().any(|s| s.kind == StepKind::Parallel) {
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
            if step.kind != StepKind::Parallel {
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
                || self.find(join).is_none()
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
            .is_none_or(|s| s.kind == StepKind::Parallel)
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
            if step.kind == StepKind::Parallel {
                pending.extend(step.branches.iter().map(String::as_str));
                continue;
            }
            let scope = layout.get(id).copied().flatten();
            if let Some(s) = scope
                && (step.yes.is_none()
                    || (!matches!(step.kind, StepKind::Wait | StepKind::Notify)
                        && step.no.is_none())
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

/// The parallel step whose branch ends with this run, and where it joins.
pub(super) fn enclosing<'a>(
    db: &Connection,
    run: i64,
    flow: &'a Flow,
) -> rusqlite::Result<Option<(i64, &'a Step, &'a str)>> {
    let found = db.query_row(
        "SELECT p.fork,b.step FROM parallel_branches p JOIN bindings b ON b.run=p.fork WHERE p.tip=?",
        [run], |r| Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?))
    ).optional()?;
    let Some((fork, step)) = found else {
        return Ok(None);
    };
    let group = flow.find(&step).ok_or(Error::InvalidQuery)?;
    let join = group.join.as_deref().ok_or(Error::InvalidQuery)?;
    Ok(Some((fork, group, join)))
}

pub(super) fn route(
    tx: &Transaction<'_>,
    run: i64,
    version: i64,
    flow: &Flow,
    target: Option<&str>,
) -> rusqlite::Result<()> {
    if let Some((fork, group, join)) = enclosing(tx, run, flow)?
        && (target.is_none() || target == Some(join))
    {
        return arrive(tx, fork, version, flow, group, join);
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
    // Trial previews, errors and in-flight work never count as decisions. A
    // message that was skipped has no answer, and its branch is over anyway.
    let count: usize = tx.query_row(
        "SELECT count(*) FROM parallel_branches p
         JOIN runs f ON f.id=p.fork JOIN bindings fb ON fb.run=f.id LEFT JOIN automatic fa ON fa.run=f.id LEFT JOIN manual_chains fm ON fm.run=f.id
         JOIN runs t ON t.id=p.tip JOIN bindings tb ON tb.run=t.id LEFT JOIN automatic ta ON ta.run=t.id LEFT JOIN manual_chains tm ON tm.run=t.id
         WHERE f.id=? AND f.state='Waiting' AND fb.workflow=? AND tb.workflow=fb.workflow
          AND t.repo=f.repo AND t.number=f.number AND t.sha=f.sha AND (
              (ta.base=fa.base AND fm.run IS NULL AND tm.run IS NULL)
              OR (ta.run IS NULL AND fa.run IS NULL AND fm.root=tm.root AND fm.device=tm.device AND fm.base=tm.base))
          AND ((t.state='Done' AND tb.answer IS NOT NULL) OR t.state='Skipped')",
        params![fork, version],
        |r| r.get(0),
    )?;
    if count != group.branches.len() {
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
