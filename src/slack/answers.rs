//! How people answer the question of an approval step in Slack: with a button,
//! or in a small window where the step wants words. A question in a direct
//! message and one in the thread of a request work alike.
use super::*;
use crate::{
    review::read,
    workflow::reply::{MOST, Reply},
};
use rusqlite::Connection;

/// Which question it is. Its name is part of the buttons in Slack.
#[derive(Clone, Copy, PartialEq)]
pub(super) enum Kind {
    /// One person was asked in a direct message.
    Ask,
    /// The approvers of a channel were asked in the thread of a request.
    Step,
}
impl Kind {
    fn id(self) -> &'static str {
        match self {
            Self::Ask => "mergeyard_ask",
            Self::Step => "mergeyard_step",
        }
    }
    fn split(id: &str) -> Option<(Self, &str)> {
        [Self::Ask, Self::Step]
            .into_iter()
            .find_map(|kind| Some((kind, id.strip_prefix(kind.id())?)))
    }
}

/// The buttons under a question.
pub(super) fn buttons(kind: Kind, marker: &str, reply: Option<&Reply>) -> Value {
    let button = |text: &str, answer: String| {
        json!({"type":"button","text":{"type":"plain_text","text":text,"emoji":false},
            "action_id":format!("{}_{answer}", kind.id()),"value":marker})
    };
    let mut buttons = match reply {
        None => vec![button("Approve", "yes".into())],
        Some(Reply::Text {}) => vec![button("Answer", "write".into())],
        Some(Reply::Choice { choices }) => choices
            .iter()
            .enumerate()
            .map(|(n, choice)| button(choice, format!("choice_{n}")))
            .collect(),
    };
    buttons.push(button("Decline", "no".into()));
    json!({"type":"actions","elements":buttons})
}

/// What somebody pressed or sent, and under which message.
pub(super) struct Press {
    pub user: String,
    pub channel: String,
    pub ts: String,
    pub thread: String,
    pub marker: String,
    pub yes: bool,
    choice: Option<usize>,
    text: Option<String>,
}
impl Press {
    /// The words of the answer. A choice is known only by its place.
    pub(super) fn words(&self, db: &Connection, run: i64) -> Db<Option<String>> {
        let Some(n) = self.choice else {
            return Ok(self.text.clone());
        };
        Ok(match Store::step_in(db, run)?.and_then(|s| s.reply) {
            Some(Reply::Choice { choices }) => choices.get(n).cloned(),
            _ => None,
        })
    }
}
fn pressed(payload: &Value) -> Option<(Kind, Press, &str)> {
    let action = &payload["actions"][0];
    let (kind, answer) = Kind::split(field(action, "action_id"))?;
    let message = &payload["message"];
    let press = Press {
        user: field(&payload["user"], "id").into(),
        channel: field(&payload["channel"], "id").into(),
        ts: field(message, "ts").into(),
        thread: field(message, "thread_ts").into(),
        marker: field(action, "value").into(),
        yes: answer != "_no",
        choice: answer.strip_prefix("_choice_").and_then(|n| n.parse().ok()),
        text: None,
    };
    timestamp(&press.ts).then_some((kind, press, answer))
}
/// An answer that can count now. The button that opens the window is none.
pub(super) fn given(payload: &Value) -> Option<(Kind, Press)> {
    match field(payload, "type") {
        "block_actions" => {
            let (kind, press, answer) = pressed(payload)?;
            (answer != "_write").then_some((kind, press))
        }
        "view_submission" => {
            let view = &payload["view"];
            let (kind, _) = Kind::split(field(view, "callback_id"))?;
            // MergeYard wrote this when it opened the window.
            let place: Value = serde_json::from_str(field(view, "private_metadata")).ok()?;
            let press = Press {
                user: field(&payload["user"], "id").into(),
                channel: field(&place, "channel").into(),
                ts: field(&place, "ts").into(),
                thread: field(&place, "thread").into(),
                marker: field(&place, "marker").into(),
                yes: true,
                choice: None,
                text: view["state"]["values"]["answer"]["text"]["value"]
                    .as_str()
                    .map(str::to_owned),
            };
            timestamp(&press.ts).then_some((kind, press))
        }
        _ => None,
    }
}

/// The window for somebody who may answer and pressed the button for it.
pub(super) fn window(db: &Store, team: &str, payload: &Value) -> Db<Option<Value>> {
    if payload["type"] != "block_actions" || payload["team"]["id"] != team {
        return Ok(None);
    }
    let Some((kind, press, "_write")) = pressed(payload) else {
        return Ok(None);
    };
    let conn = db.0.lock().unwrap();
    let run = match kind {
        Kind::Ask => questions::open(&conn, team, &press)?,
        Kind::Step => progress::open(&conn, team, &press)?,
    };
    let Some(run) = run else {
        return Ok(None);
    };
    let question = Store::step_in(&conn, run)?.map_or(String::new(), |s| s.instructions);
    let place =
        json!({"channel":press.channel,"ts":press.ts,"thread":press.thread,"marker":press.marker});
    Ok(Some(json!({"trigger_id":payload["trigger_id"],"view":{
        "type":"modal","callback_id":kind.id(),"private_metadata":place.to_string(),
        "title":{"type":"plain_text","text":"Your answer"},
        "submit":{"type":"plain_text","text":"Send"},
        "close":{"type":"plain_text","text":"Cancel"},
        "blocks":[
            words(&question),
            {"type":"input","block_id":"answer","label":{"type":"plain_text","text":"Answer"},
             "element":{"type":"plain_text_input","action_id":"text","multiline":true,"max_length":MOST}}]}})))
}
pub(super) async fn show(client: reqwest::Client, bot: String, view: Value) {
    let opened = read(
        client
            .post(format!("{}/api/views.open", endpoint("https://slack.com")))
            .bearer_auth(bot)
            .json(&view),
        ("slack", "Slack unavailable"),
    )
    .await;
    if !opened.is_ok_and(|v| v["ok"] == true) {
        eprintln!("Slack did not open the window for an answer");
    }
}

/// How a question ended, in the words that take the place of its buttons.
pub(super) fn verdict(db: &Connection, run: i64) -> Db<String> {
    let found = db
        .query_row(
            "SELECT a.answer,a.device,(SELECT data->>'answer' FROM step_outputs WHERE run=a.run) FROM approvals a WHERE a.run=?",
            [run],
            |r| {
                Ok((
                    r.get::<_, bool>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((yes, device, text)) = found else {
        return Ok("This question is closed.".into());
    };
    let person = match device.strip_prefix("slack:") {
        Some(member) => brief::label(db, member)?,
        None => "an administrator in MergeYard".into(),
    };
    Ok(match (yes, text) {
        (true, Some(text)) => format!("Answered by {person}: {text}"),
        (true, None) => format!("Approved by {person}."),
        (false, _) => format!("Declined by {person}."),
    })
}
/// Shows the status of a question instead of its buttons.
pub(super) async fn settle(
    client: &reqwest::Client,
    bot: &str,
    channel: &str,
    ts: &str,
    status: &str,
    mut blocks: Vec<Value>,
) -> bool {
    blocks.push(json!({"type":"context","elements":[{"type":"plain_text","text":status}]}));
    read(
        client
            .post(format!("{}/api/chat.update", endpoint("https://slack.com")))
            .bearer_auth(bot)
            .json(&json!({"channel":channel,"ts":ts,"text":status,"blocks":blocks})),
        ("slack", "Cannot update Slack buttons"),
    )
    .await
    .is_ok_and(|v| v["ok"] == true)
}
