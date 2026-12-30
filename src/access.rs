use crate::Tickets;
use crate::{App, cookie};
use axum::{
    Json,
    extract::{Request, State},
    http::StatusCode,
};
use serde::Serialize;
use serde_json::{Value, json};
use std::time::{Duration, Instant};
#[derive(Clone, Serialize)]
pub struct Access {
    pub device: String,
    pub name: String,
    pub role: String,
    /// What a viewer may see. Empty for an administrator, who sees everything.
    pub repos: Vec<String>,
}
impl Access {
    pub fn admin(&self) -> bool {
        self.role == "admin"
    }
}
// This flag is chosen by the local Unix listener. A console ticket, an
// invitation or an HTTP field can never opt into the desktop's accounts.
pub struct Ticket {
    pub expires: Instant,
    desktop: bool,
}
impl Ticket {
    /// On Linux the desktop's code reaches the browser as an argument, which
    /// other users of the computer can read. The Mac app hands it over itself.
    #[cfg(target_os = "linux")]
    pub fn accepts(&self, peer: std::net::SocketAddr) -> bool {
        !self.desktop || crate::service::same_user(peer)
    }
    #[cfg(not(target_os = "linux"))]
    pub fn accepts(&self, _: std::net::SocketAddr) -> bool {
        true
    }
}
/// The desktop's code is used at once, by the browser that opens with it. A
/// person takes the other one to a computer of their own, and may have to open
/// a way to the server first.
pub fn lifetime(desktop: bool) -> Duration {
    Duration::from_secs(if desktop { 2 * 60 } else { 15 * 60 })
}
pub fn issue(set: &Tickets, desktop: bool) -> String {
    let code = uuid::Uuid::new_v4().simple().to_string();
    let mut tickets = set.lock().unwrap();
    tickets.retain(|_, entry| entry.expires > Instant::now());
    tickets.insert(
        code.clone(),
        Ticket {
            expires: Instant::now() + lifetime(desktop),
            desktop,
        },
    );
    code
}
use rusqlite::{OptionalExtension, params};
pub(crate) fn digest(secret: &str) -> Vec<u8> {
    ring::digest::digest(&ring::digest::SHA256, secret.as_bytes())
        .as_ref()
        .to_vec()
}
pub fn exchange(
    app: &App,
    code: &str,
    owner: Option<Ticket>,
) -> rusqlite::Result<Option<(String, i64)>> {
    let token = uuid::Uuid::new_v4().simple().to_string();
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    let ttl = if let Some(ticket) = owner {
        // Reopening the local shell renews the browser token, never a
        // revoked identity. A fresh session after expiry keeps just the
        // confirmed account profile. Expired workflow approvals stay expired.
        let prior = if ticket.desktop {
            tx.query_row(
                "SELECT device,profile,expires>unixepoch() FROM desktop JOIN devices USING(device)
                WHERE role='admin' AND revoked IS NULL AND pending=0",
                [],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, bool>(2)?,
                    ))
                },
            )
            .optional()?
        } else {
            None
        };
        if let Some((device, _, true)) = &prior {
            tx.execute(
                "UPDATE devices SET digest=?,expires=unixepoch()+43200 WHERE device=?",
                params![digest(&token), device],
            )?;
        } else {
            let device = uuid::Uuid::new_v4().to_string();
            let name = if ticket.desktop {
                if cfg!(target_os = "macos") {
                    "This Mac"
                } else {
                    "This computer"
                }
            } else {
                "Server administrator"
            };
            tx.execute("INSERT INTO devices(device,name,role,digest,pending,expires) VALUES(?,?,'admin',?,0,unixepoch()+43200)",params![device,name,digest(&token)])?;
            if ticket.desktop {
                // Only an expired, unrevoked native session can renew this
                // profile, never a token.
                let profile = if let Some((_, profile, false)) = prior {
                    profile
                } else {
                    uuid::Uuid::new_v4().to_string()
                };
                tx.execute(
                    "INSERT OR REPLACE INTO desktop(id,device,profile) VALUES(1,?,?)",
                    params![device, profile],
                )?;
            }
        }
        43200
    } else {
        if tx.execute("UPDATE devices SET pending=0,digest=?,expires=unixepoch()+2592000 WHERE pending=1 AND role='viewer' AND digest=? AND expires>unixepoch() AND revoked IS NULL",params![digest(&token),digest(code)])?==0{return Ok(None)}
        2592000
    };
    tx.execute("INSERT INTO events(run) VALUES(NULL)", [])?;
    tx.commit()?;
    Ok(Some((token, ttl)))
}
pub fn current(app: &App, token: &str) -> Option<Access> {
    app.db.read(|db| lookup(db, token)).ok().flatten()
}

pub(crate) fn lookup(db: &rusqlite::Connection, token: &str) -> rusqlite::Result<Option<Access>> {
    if token.len() != 32 {
        return Ok(None);
    }
    let found = db
        .prepare_cached(
            "SELECT device,name,role FROM devices
         WHERE pending=0 AND digest=? AND revoked IS NULL AND expires>unixepoch()",
        )?
        .query_row([digest(token)], |r| {
            Ok(Access {
                device: r.get(0)?,
                name: r.get(1)?,
                role: r.get(2)?,
                repos: Vec::new(),
            })
        })
        .optional()?;
    let Some(mut user) = found else {
        return Ok(None);
    };
    if !user.admin() {
        // An invitation names one project, a person can have several.
        user.repos = db
            .prepare_cached(
                "SELECT repo FROM devices WHERE device=?1 AND repo IS NOT NULL
                 UNION SELECT repo FROM person_projects JOIN person_devices USING(person)
                 WHERE device=?1 ORDER BY repo",
            )?
            .query_map([&user.device], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
    }
    Ok(Some(user))
}
pub async fn invite(
    State(app): State<App>,
    Json(data): Json<Value>,
) -> Result<Json<Value>, StatusCode> {
    let name = data["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 64)
        .ok_or(StatusCode::BAD_REQUEST)?;
    let repo = data["repo"].as_str().ok_or(StatusCode::BAD_REQUEST)?;
    let code = uuid::Uuid::new_v4().simple().to_string();
    let count=app.db.0.lock().unwrap().execute("INSERT INTO devices(device,name,repo,role,digest,pending,expires) SELECT ?,?,repo,'viewer',?,1,unixepoch()+86400 FROM projects WHERE repo=?",params![uuid::Uuid::new_v4().to_string(),name,digest(&code),repo]).map_err(|_|StatusCode::INTERNAL_SERVER_ERROR)?;
    if count == 0 {
        return Err(StatusCode::NOT_FOUND);
    }
    Ok(Json(json!({"code":code})))
}
fn disconnect(app: &App, id: Option<&str>, token: &str) -> StatusCode {
    let db = app.db.0.lock().unwrap();
    match db.execute("UPDATE devices SET revoked=unixepoch() WHERE revoked IS NULL AND ((?1 IS NULL AND digest=?2) OR (device=?1 AND digest<>?2))",params![id,digest(token)]){
        Ok(0)=>StatusCode::NOT_FOUND,
        Ok(_)=>{let _=db.execute("INSERT INTO events(run) VALUES(NULL)",[]);StatusCode::NO_CONTENT},
        Err(_)=>StatusCode::INTERNAL_SERVER_ERROR
    }
}
pub fn logout(app: &App, token: &str) -> StatusCode {
    disconnect(app, None, token)
}
pub async fn revoke(State(app): State<App>, req: Request) -> StatusCode {
    let Some(id) = req.uri().path().split('/').nth_back(1) else {
        return StatusCode::BAD_REQUEST;
    };
    disconnect(&app, Some(id), cookie(&app, &req))
}
pub async fn me(State(app): State<App>, req: Request) -> Result<Json<Access>, StatusCode> {
    current(&app, cookie(&app, &req))
        .map(Json)
        .ok_or(StatusCode::UNAUTHORIZED)
}
pub fn filter(user: &Access, snapshot: &mut Value) {
    if !user.admin() {
        // Preserve omissions in an incremental response. runIds is derived from
        // the same repository/assignment predicate as the rows themselves.
        snapshot.as_object_mut().unwrap().retain(|key, _| {
            matches!(
                key.as_str(),
                "cursor"
                    | "reset"
                    | "runIds"
                    | "projects"
                    | "runs"
                    | "problems"
                    | "tasks"
                    | "sections"
            )
        });
        for field in ["projects", "runs", "problems", "tasks"] {
            if let Some(items) = snapshot.get_mut(field).and_then(Value::as_array_mut) {
                items.retain(|row| {
                    row["repo"]
                        .as_str()
                        .is_some_and(|repo| user.repos.iter().any(|r| r == repo))
                });
                items.retain(|row| row["assignment"].is_null());
                if field == "runs" {
                    for row in items.iter_mut() {
                        let fields = row.as_object_mut().unwrap();
                        fields.remove("trialKey");
                        fields.remove("data");
                        fields.remove("canPublish");
                        if matches!(row["stepType"].as_str(), Some("notify" | "approval")) {
                            row["result"] = Value::Null;
                        }
                    }
                }
                if field == "projects" {
                    for row in items {
                        row.as_object_mut().unwrap().remove("excluded");
                        row.as_object_mut().unwrap().remove("graph");
                    }
                }
            }
        }
    }
    snapshot["me"] = json!(user);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_code_that_a_person_carries_works_for_longer() {
        let tickets = Tickets::default();
        for (desktop, minutes) in [(true, 2), (false, 15)] {
            let code = issue(&tickets, desktop);
            assert_eq!(code.len(), 32);
            let left = tickets.lock().unwrap()[&code].expires - Instant::now();
            let whole = Duration::from_secs(minutes * 60);
            assert!(left <= whole && left > whole - Duration::from_secs(5));
        }
    }
}
