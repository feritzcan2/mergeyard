//! Resolve user-facing names locally. No repository field in this vocabulary.
use crate::{
    agents,
    changes::{Change, Problem, Result},
    workflow::{Flow, Step},
};
use rusqlite::{OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    Create,
    Update,
    Remove,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum View {
    Overview,
    Agents,
    SavedSteps,
    Workflow,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Intent {
    Project {
        operation: super::project::Operation,
    },
    AddStep {
        after: String,
        branch: Branch,
        step: Box<Step>,
    },
    RemoveStep {
        name: String,
        keep: Branch,
    },
    Trigger {
        entry: String,
        branch: Option<String>,
    },
    Inspect {
        view: View,
    },
    Workflow {
        flow: Flow,
    },
    Step {
        name: String,
        fields: Map<String, Value>,
    },
    Agent {
        mode: Mode,
        name: String,
        rename: Option<String>,
        fields: Option<Map<String, Value>>,
    },
    SavedStep {
        mode: Mode,
        name: String,
        fields: Option<Map<String, Value>>,
    },
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Branch {
    Yes,
    No,
}
impl Branch {
    fn link(self, step: &mut Step) -> &mut Option<String> {
        match self {
            Self::Yes => &mut step.yes,
            Self::No => &mut step.no,
        }
    }
}
pub(super) fn index(flow: &Flow, name: &str) -> Result<usize> {
    let mut found = flow
        .steps
        .iter()
        .enumerate()
        .filter(|(_, s)| s.id == name || s.name == name);
    let Some((i, _)) = found.next() else {
        return Err(Problem::invalid(
            "Step not found. Use an exact name or step ID.",
        ));
    };
    if found.next().is_some() {
        return Err(Problem::invalid(
            "More than one step matches. Use its unique ID.",
        ));
    }
    Ok(i)
}
fn invalid() -> Problem {
    Problem::invalid("Check the suggested fields, step type and exact name. Nothing was changed.")
}

pub(super) fn workflow(tx: &Transaction<'_>, repo: &str) -> Result<(i64, Option<Flow>)> {
    let item = tx
        .query_row(
            "SELECT version,body FROM workflows WHERE repo=? ORDER BY version DESC LIMIT 1",
            [repo],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?;
    match item {
        None => Ok((0, None)),
        Some((version, body)) => {
            let mut f: Flow = serde_json::from_str(&body).map_err(|_| invalid())?;
            for s in &mut f.steps {
                s.identity = None;
            }
            Ok((version, Some(f)))
        }
    }
}

fn describe(tx: &Transaction<'_>, repo: &str, view: View) -> Result<String> {
    let rows=match view{
        View::Agents|View::SavedSteps=>{
            let sql=if matches!(view,View::Agents){"SELECT name,version,json_extract(body,'$.model') FROM agents ORDER BY name"}
            else{"SELECT name,version,json_extract(body,'$.agent') FROM profiles WHERE body IS NOT NULL ORDER BY name"};
            tx.prepare(sql)?.query_map([],|r|Ok(format!("{} · v{} · {}",r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?
        }
        View::Workflow=>{
            let (version,flow)=workflow(tx,repo)?;
            let Some(flow)=flow else{return Ok("No workflow has been saved for this project.".into())};
            let mut lines=vec![format!("{repo} · Workflow v{version}")];
            for s in &flow.steps {
                let route=|id:&Option<String>|id.as_ref().and_then(|id|flow.steps.iter().find(|step|step.id==*id)).map(|step|step.name.as_str()).unwrap_or("End");
                lines.push(format!("{} · {:?}\n  Yes → {} · No → {}",s.name,s.agent,route(&s.yes),route(&s.no)));
            }
            lines
        }
        View::Overview=>return Ok(tx.query_row("SELECT coalesce(a.enabled,0),p.publish,coalesce(l.maximum,3),(SELECT count(*) FROM runs WHERE repo=p.repo AND state='Blocked'),coalesce(r.state,'Not set up')
            FROM projects p LEFT JOIN policies a USING(repo) LEFT JOIN limits l USING(repo) LEFT JOIN runners r USING(repo) WHERE p.repo=?",[repo],
            |r|{let on=|flag:bool|if flag{"on"}else{"off"};Ok(format!("{repo}\nMonitoring {} · Publishing {}\nRunner {} · Limit {}\nBlocked runs {}",on(r.get(0)?),on(r.get(1)?),r.get::<_,String>(4)?,r.get::<_,i64>(2)?,r.get::<_,i64>(3)?))})?)
    };
    Ok(if rows.is_empty() {
        "No definitions yet.".to_owned()
    } else {
        rows.join("\n")
    })
}

fn merge(
    mode: &Mode,
    old: Option<&str>,
    fields: Option<Map<String, Value>>,
) -> Result<Option<Value>> {
    if (*mode == Mode::Create) != old.is_none() {
        return Err(Problem::conflict(
            "That name is already in use or the selected definition was not found.",
        ));
    }
    if *mode == Mode::Remove {
        if fields.is_some() {
            return Err(invalid());
        }
        return Ok(None);
    }
    let mut body: Value = old
        .map(serde_json::from_str)
        .transpose()
        .map_err(|_| invalid())?
        .unwrap_or_else(|| json!({}));
    let patch = fields.filter(|f| !f.is_empty()).ok_or_else(invalid)?;
    body.as_object_mut().ok_or_else(invalid)?.extend(patch);
    Ok(Some(body))
}

fn resolve_actor(tx: &Transaction<'_>, step: &mut Step) -> Result<()> {
    if step.identity.is_some() {
        return Err(invalid());
    }
    if let Some(name) = &step.actor {
        step.actor = Some(
            tx.query_row(
                "SELECT id FROM agents WHERE name=?1 OR id=?1 ORDER BY id=?1 DESC LIMIT 1",
                [name],
                |r| r.get(0),
            )
            .optional()?
            .ok_or_else(|| Problem::invalid("Choose an existing shared agent by name."))?,
        );
    }
    Ok(())
}

impl Intent {
    pub fn resolve(
        self,
        tx: &Transaction<'_>,
        repo: &str,
        reply: &mut String,
    ) -> Result<Option<Change>> {
        let change = match self {
            Self::Project { mut operation } => {
                if let super::project::Operation::Automation { watch, publish } = &mut operation {
                    let (enabled,live)=tx.query_row("SELECT coalesce(a.enabled,0),p.publish FROM projects p LEFT JOIN policies a USING(repo) WHERE p.repo=?",[repo],|r|Ok((r.get::<_,bool>(0)?,r.get::<_,bool>(1)?)))?;
                    let next = watch.unwrap_or(enabled);
                    *watch = Some(next);
                    *publish = Some(publish.unwrap_or(next && live));
                }
                Change::Project {
                    operation,
                    audit: Default::default(),
                }
            }
            Self::Inspect { view } => {
                *reply = describe(tx, repo, view)?;
                return Ok(None);
            }
            Self::Workflow { mut flow } => {
                let (version, _) = workflow(tx, repo)?;
                for s in &mut flow.steps {
                    resolve_actor(tx, s)?;
                }
                Change::Workflow {
                    version,
                    flow,
                    replacement: true,
                }
            }
            Self::AddStep {
                after,
                branch,
                mut step,
            } => {
                let (version, old) = workflow(tx, repo)?;
                let mut flow = old.ok_or_else(invalid)?;
                let i = index(&flow, &after)?;
                if step.no.is_some() || step.yes.is_some() || step.retry.is_some() {
                    return Err(invalid());
                }
                resolve_actor(tx, &mut step)?;
                // Preserve the displaced route. The model never needs to know
                // the id or the body of the previous destination.
                step.yes = branch.link(&mut flow.steps[i]).replace(step.id.clone());
                flow.steps.insert(i + 1, *step);
                Change::Workflow {
                    version,
                    flow,
                    replacement: false,
                }
            }
            Self::RemoveStep { name, keep } => {
                let (version, old) = workflow(tx, repo)?;
                let mut flow = old.ok_or_else(invalid)?;
                let i = index(&flow, &name)?;
                let mut drop = flow.steps.remove(i);
                let next = keep.link(&mut drop).take();
                for s in &mut flow.steps {
                    for edge in [&mut s.yes, &mut s.no] {
                        if edge.as_ref() == Some(&drop.id) {
                            *edge = next.clone();
                        }
                    }
                }
                if flow.entry == drop.id {
                    flow.entry = next.clone().ok_or_else(invalid)?
                }
                if let Some(m) = &mut flow.merged
                    && m.entry == drop.id
                {
                    m.entry = next.ok_or_else(invalid)?
                }
                Change::Workflow {
                    version,
                    flow,
                    replacement: false,
                }
            }
            Self::Trigger { entry, branch } => {
                let (version, old) = workflow(tx, repo)?;
                let mut flow = old.ok_or_else(invalid)?;
                let id = if entry.is_empty() {
                    String::new()
                } else {
                    flow.steps[index(&flow, &entry)?].id.clone()
                };
                if let Some(branch) = branch {
                    flow.merged =
                        (!id.is_empty()).then_some(crate::workflow::Merge { branch, entry: id });
                } else {
                    flow.entry = id;
                }
                Change::Workflow {
                    version,
                    flow,
                    replacement: false,
                }
            }
            Self::Step { name, mut fields } => {
                let (version, old) = workflow(tx, repo)?;
                let mut flow = old.ok_or_else(invalid)?;
                let i = index(&flow, &name)?;
                if fields.is_empty()
                    || ["id", "identity", "origin"]
                        .iter()
                        .any(|key| fields.contains_key(*key))
                {
                    return Err(invalid());
                }
                for edge in ["yes", "no"] {
                    if let Some(Value::String(target)) = fields.get_mut(edge) {
                        *target = flow.steps[index(&flow, target)?].id.clone();
                    }
                }
                let step = &mut flow.steps[i];
                let mut data = json!(step);
                data.as_object_mut().unwrap().extend(fields);
                *step = serde_json::from_value(data).map_err(|_| invalid())?;
                resolve_actor(tx, step)?;
                Change::Workflow {
                    version,
                    flow,
                    replacement: false,
                }
            }
            Self::Agent {
                mode,
                name,
                rename,
                fields,
            } => {
                let old = tx
                    .query_row(
                        "SELECT id,version,body FROM agents WHERE name=?",
                        [&name],
                        |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, i64>(1)?,
                                r.get::<_, String>(2)?,
                            ))
                        },
                    )
                    .optional()?;
                if mode != Mode::Update && rename.is_some() {
                    return Err(invalid());
                }
                let mut body = merge(&mode, old.as_ref().map(|r| r.2.as_str()), fields)?;
                if mode == Mode::Create
                    && let Some(data) = body.as_mut()
                {
                    if data.get("draftPaths").is_none() {
                        data["draftPaths"] = json!([]);
                    }
                    if data.get("model").is_none() {
                        data["model"] = json!(crate::review::setting("MERGEYARD_MODEL"));
                    }
                }
                let edit = json!({"id":old.as_ref().map(|r|&r.0),"name":rename.unwrap_or(name),"version":old.as_ref().map_or(0,|r|r.1),"remove":mode==Mode::Remove,"agent":body});
                Change::Agent(serde_json::from_value::<agents::Edit>(edit).map_err(|_| invalid())?)
            }
            Self::SavedStep { mode, name, fields } => {
                let old = tx
                    .query_row(
                        "SELECT version,body FROM profiles WHERE name=? AND body IS NOT NULL",
                        [&name],
                        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
                    )
                    .optional()?;
                if fields.as_ref().is_some_and(|f| {
                    f.keys().any(|k| {
                        !matches!(
                            k.as_str(),
                            "agent"
                                | "actor"
                                | "instructions"
                                | "criteria"
                                | "exclusive"
                                | "project"
                                | "path"
                        )
                    })
                }) {
                    return Err(invalid());
                }
                let body = merge(&mode, old.as_ref().map(|r| r.1.as_str()), fields)?;
                let step = body
                    .map(|mut data| -> Result<Step> {
                        data["id"] = json!("profile");
                        data["name"] = json!(name);
                        let mut step = serde_json::from_value(data).map_err(|_| invalid())?;
                        resolve_actor(tx, &mut step)?;
                        Ok(step)
                    })
                    .transpose()?;
                Change::SavedStep(Box::new(crate::workflow::ProfileEdit {
                    name,
                    version: old.map_or(0, |r| r.0),
                    step,
                }))
            }
        };
        Ok(Some(change))
    }
}
