//! One request as its page shows it: what people wrote, what the channel's
//! agent did for each message and what it answered. Administrators only.
use super::*;
use axum::extract::Path;

/// The steps of all answers together that a page shows. The newest stay.
const STEPS: i64 = 500;

pub async fn show(
    State(app): State<App>,
    Path(id): Path<i64>,
) -> std::result::Result<Json<Value>, StatusCode> {
    app.db
        .read(|db| {
            let found = db
                .query_row("SELECT prompt FROM requests WHERE id=? AND id NOT IN (SELECT request FROM request_sources)", [id], |r| {
                    r.get::<_, String>(0)
                })
                .optional()?;
            let Some(instructions) = found else {
                return Ok(None);
            };
            // Every message starts one answer, so its place is the revision.
            let messages = db
                .prepare("SELECT author,body,ts FROM request_messages WHERE request=? ORDER BY id")?
                .query_map([id], |r| {
                    Ok(json!({"author":r.get::<_, String>(0)?,"body":r.get::<_, String>(1)?,"ts":r.get::<_, String>(2)?}))
                })?
                .collect::<Db<Vec<_>>>()?;
            let replies = db
                .prepare("SELECT revision,kind,body,delivery,ts,actor,decision FROM replies WHERE request=? ORDER BY revision")?
                .query_map([id], |r| {
                    Ok(json!({"revision":r.get::<_, i64>(0)?,"kind":r.get::<_, String>(1)?,"body":r.get::<_, String>(2)?,
                        "delivered":r.get::<_, String>(3)? == "Delivered","ts":r.get::<_, Option<String>>(4)?,
                        "actor":r.get::<_, Option<String>>(5)?,"decision":r.get::<_, Option<String>>(6)?}))
                })?
                .collect::<Db<Vec<_>>>()?;
            let steps = db
                .prepare("SELECT * FROM (SELECT id,revision,kind,title,body,ok,created,finished FROM request_steps WHERE request=? ORDER BY id DESC LIMIT ?) ORDER BY id")?
                .query_map([id, STEPS], |r| {
                    Ok(json!({"id":r.get::<_, i64>(0)?,"revision":r.get::<_, i64>(1)?,"kind":r.get::<_, String>(2)?,
                        "title":r.get::<_, String>(3)?,"body":r.get::<_, Option<String>>(4)?,"ok":r.get::<_, Option<bool>>(5)?,
                        "created":r.get::<_, i64>(6)?,"finished":r.get::<_, Option<i64>>(7)?}))
                })?
                .collect::<Db<Vec<_>>>()?;
            Ok(Some(json!({
                "instructions":instructions,"system":replies::system(&instructions),
                "messages":messages,"replies":replies,"steps":steps,
            })))
        })
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .map(Json)
        .ok_or(StatusCode::NOT_FOUND)
}
