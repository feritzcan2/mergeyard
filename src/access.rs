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
    pub repo: Option<String>,
    #[serde(skip)]
    pub(crate) profile: String,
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
pub fn issue(set: &Tickets, desktop: bool) -> String {
    let code = uuid::Uuid::new_v4().simple().to_string();
    let mut tickets = set.lock().unwrap();
    tickets.retain(|_, entry| entry.expires > Instant::now());
    tickets.insert(
        code.clone(),
        Ticket {
            expires: Instant::now() + Duration::from_secs(120),
            desktop,
        },
    );
    code
}
use rusqlite::{OptionalExtension, params};
fn digest(secret: &str) -> Vec<u8> {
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
                "This Mac"
            } else {
                "Server administrator"
            };
            tx.execute("INSERT INTO devices(device,name,role,digest,pending,expires) VALUES(?,?,'admin',?,0,unixepoch()+43200)",params![device,name,digest(&token)])?;
            if ticket.desktop {
                // Only an expired, unrevoked native session can renew this
                // profile. Preserve ownership of its personal jobs, never a
                // token, a pending approval or a console administrator's job.
                let profile = if let Some((old, profile, false)) = prior {
                    tx.execute(
                        "UPDATE personal_runs SET device=? WHERE device=?",
                        params![device, old],
                    )?;
                    tx.execute(
                        "UPDATE manual_chains SET device=? WHERE device=?",
                        params![device, old],
                    )?;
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
    db.prepare_cached(
        "SELECT device,name,role,repo,coalesce(desktop.profile,device)
         FROM devices LEFT JOIN desktop USING(device)
         WHERE pending=0 AND digest=? AND revoked IS NULL AND expires>unixepoch()",
    )?
    .query_row([digest(token)], |r| {
        Ok(Access {
            device: r.get(0)?,
            name: r.get(1)?,
            role: r.get(2)?,
            repo: r.get(3)?,
            profile: r.get(4)?,
        })
    })
    .optional()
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
pub fn filter(app: &App, user: Access, snapshot: &mut Value) -> rusqlite::Result<()> {
    if user.admin() {
        snapshot["connections"] = crate::connections::summary();
        let db = app.db.0.lock().unwrap();
        let mut owns = db.prepare("SELECT device=? FROM manual_chains WHERE run=?")?;
        if let Some(runs) = snapshot["runs"].as_array_mut() {
            for run in runs {
                if let Some(root) = run["manualChain"].as_i64() {
                    run["manualOwner"] =
                        json!(owns.query_row(params![user.device, root], |r| r.get::<_, bool>(0))?);
                }
            }
        }
        let (ram, cores) = crate::platform::resources();
        let (pending,active,waiting,slots)=db.query_row("SELECT count(*) FILTER(WHERE state='Queued'),count(*) FILTER(WHERE state IN ('Preparing','Reviewing','Sending','Publishing')),count(*) FILTER(WHERE state='Waiting'),(SELECT count(*) FROM reservations) FROM runs",[],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?,r.get::<_,i64>(3)?)))?;
        let (blocked,uncertain)=db.query_row("SELECT (SELECT count(*) FROM runs WHERE state='Blocked'),(SELECT count(*) FROM runs WHERE state='Uncertain')+(SELECT count(*) FROM effects WHERE state='Uncertain')",[],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?)))?;
        let sync = db
            .prepare("SELECT repo,success FROM github_sync")?
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?
            .collect::<rusqlite::Result<std::collections::BTreeMap<_, _>>>()?;
        snapshot["server"] = json!({"personalModels":crate::subscriptions::Choice::supported(),"runnerIssue":crate::runner::issue(),"draining":crate::draining(),"sync":sync,"free":crate::platform::free_mib(),"blocked":blocked,"uncertain":uncertain,"version":env!("CARGO_PKG_VERSION"),"os":std::env::consts::OS,"arch":std::env::consts::ARCH,"ram":ram,"cores":cores,"capacity":crate::runner::capacity(),"pending":pending,"active":active,"waiting":waiting,"slots":slots});
        snapshot["devices"]=json!(db.prepare("SELECT device,name,role,repo,pending FROM devices WHERE revoked IS NULL AND expires>unixepoch() ORDER BY name")?.query_map([],|r|Ok(json!({"device":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"role":r.get::<_,String>(2)?,"repo":r.get::<_,Option<String>>(3)?,"pending":r.get::<_,bool>(4)?})))?.collect::<rusqlite::Result<Vec<Value>>>()?);
    } else {
        let mut allowed = json!({"cursor":snapshot["cursor"]});
        for field in ["projects", "runs", "problems"] {
            let mut rows = snapshot[field].take();
            if let Some(items) = rows.as_array_mut() {
                items.retain(|row| {
                    user.repo.is_some() && row["repo"].as_str() == user.repo.as_deref()
                });
                items.retain(|row| row["assignment"].is_null());
                if field == "runs" {
                    for row in items.iter_mut() {
                        let fields = row.as_object_mut().unwrap();
                        fields.remove("trialKey");
                        fields.remove("data");
                        fields.remove("provider");
                        fields.remove("personalModel");
                        fields.remove("manualChain");
                        fields.remove("canPublish");
                        if matches!(row["agent"].as_str(), Some("notify" | "approval")) {
                            row["result"] = Value::Null;
                        }
                    }
                }
                if field == "projects" {
                    for row in items {
                        row.as_object_mut().unwrap().remove("draftPaths");
                        row.as_object_mut().unwrap().remove("draftVersion");
                        row.as_object_mut().unwrap().remove("excluded");
                        row.as_object_mut().unwrap().remove("graph");
                    }
                }
            }
            allowed[field] = rows;
        }
        *snapshot = allowed;
    }
    snapshot["me"] = json!(user);
    Ok(())
}
