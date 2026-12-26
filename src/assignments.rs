// Standalone read jobs have no workflow binding, command, or publication intent.
use crate::{
    Access, App,
    api::Manual,
    changes::{self, Problem},
    store::Store,
    subscriptions::Binding,
    workflow::Step,
};
use axum::{Extension, Json, extract::State};
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Assignment {
    pub(crate) repo: String,
    pub(crate) number: u32,
    pub(crate) key: String,
    pub(crate) question: String,
    pub(crate) version: Option<i64>,
    pub(crate) step: Option<String>,
}
impl Store {
    fn assign(&self, a: &Assignment, personal: Option<&Binding>) -> changes::Result<Option<i64>> {
        let mut conn = self.0.lock().unwrap();
        let tx = conn.transaction()?;
        let out = Self::assign_in(&tx, a, personal)?;
        if out.is_some() {
            tx.commit()?;
        }
        Ok(out)
    }
    pub(crate) fn assign_in(
        tx: &rusqlite::Transaction<'_>,
        a: &Assignment,
        personal: Option<&Binding>,
    ) -> changes::Result<Option<i64>> {
        let (kind, title, context) = match (&a.step, a.version) {
            (Some(id), Some(version)) if a.number == 0 => {
                let step=tx.query_row("SELECT j.value FROM workflows w,json_each(w.body,'$.steps') j WHERE w.repo=? AND w.version=? AND json_extract(j.value,'$.id')=?",params![a.repo,version,id],|r|r.get::<_,String>(0)).optional()?;
                let Some(step) = step else { return Ok(None) };
                let step: Step =
                    serde_json::from_str(&step).map_err(|_| rusqlite::Error::InvalidQuery)?;
                // This helper sends the full materialized Agent definition.
                // A personal Agent's instructions stay with its chosen source.
                if step.personal_agent().is_some() {
                    step.check_provider(personal)?;
                }
                (
                    "Step helper",
                    format!("Help with {}", step.name),
                    Some(serde_json::to_string(&step).unwrap()),
                )
            }
            (None, None) if a.number > 0 => ("Manual", "Manual PR task".into(), None),
            _ => return Ok(None),
        };
        if tx.execute("INSERT OR IGNORE INTO runs(repo,number,request,state,title) SELECT repo,?,?,'Queued',? FROM projects WHERE repo=?",params![a.number,a.key,title,a.repo])?==0{
     let old=tx.query_row("SELECT id FROM runs JOIN assignments ON id=run WHERE request=? AND repo=? AND number=? AND question=? AND version IS ? AND step IS ?",params![a.key,a.repo,a.number,a.question,a.version,a.step],|r|r.get(0)).optional()?;
     return Ok(Binding::matching(tx,old,personal)?);
   }
        let id = tx.last_insert_rowid();
        tx.execute(
            "INSERT INTO assignments VALUES(?,?,?,?,?,?)",
            params![id, kind, a.question, a.version, a.step, context],
        )?;
        if let Some(b) = personal {
            b.save(tx, id)?;
        }
        Ok(Some(id))
    }
    pub fn assignment(&self, id: i64) -> rusqlite::Result<Option<(String, Option<String>)>> {
        self.0
            .lock()
            .unwrap()
            .query_row(
                "SELECT question,context FROM assignments WHERE run=?",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
    }
}
pub async fn create(
    State(app): State<App>,
    Extension(actor): Extension<Access>,
    Json(input): Json<Manual<Assignment>>,
) -> changes::Result<Json<Value>> {
    let (data, personal) = input.bind(&app, &actor)?;
    if !data.valid() {
        return Err(Problem::invalid(
            "Check the question, project and pull request number.",
        ));
    }
    let id = app.db.assign(&data, personal.as_ref())?.ok_or_else(|| {
        Problem::conflict("Check the saved step or start a new task with the intended account.")
    })?;
    Ok(Json(json!({"id":id})))
}

impl Assignment {
    pub(crate) fn valid(&self) -> bool {
        crate::projects::valid_repo(&self.repo)
            && (8..=128).contains(&self.key.len())
            && !self.question.trim().is_empty()
            && self.question.len() <= 4000
    }
}
