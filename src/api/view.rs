//! Snapshot and delta share their projections, including direct links to older runs.
use super::updates;
use rusqlite::{Connection, Result, params};
use serde_json::{Value, json};

fn rows(db: &Connection, sql: &str, args: impl rusqlite::Params) -> Result<Value> {
    let mut stmt = db.prepare(sql)?;
    let names = stmt
        .column_names()
        .into_iter()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let values = stmt
        .query_map(args, |row| {
            let mut value = json!({});
            for (n, name) in names.iter().enumerate() {
                value[name] = match row.get_ref(n)? {
                    rusqlite::types::ValueRef::Text(s) if name == "data" => {
                        serde_json::from_slice(s).unwrap_or(Value::Null)
                    }
                    rusqlite::types::ValueRef::Text(s) => json!(String::from_utf8_lossy(s)),
                    rusqlite::types::ValueRef::Integer(i) => json!(i),
                    _ => Value::Null,
                }
            }
            Ok(value)
        })?
        .collect::<Result<Vec<_>>>()?;
    Ok(Value::Array(values))
}

// List membership needs only indexed IDs, never the large row projections.
// Pending administrative reviews stay pinned even outside the newest 200.
const WINDOW: usize = 200;
fn window(db: &Connection, viewer: Option<&str>) -> Result<Vec<i64>> {
    if let Some(repo) = viewer {
        return db
            .prepare(
                "SELECT id FROM runs WHERE repo=?1
                AND NOT EXISTS(SELECT 1 FROM assignments WHERE run=id)
             ORDER BY id DESC LIMIT ?2",
            )?
            .query_map(params![repo, WINDOW], |r| r.get(0))?
            .collect();
    }
    let mut ids = db
        .prepare("SELECT id FROM runs ORDER BY id DESC LIMIT ?")?
        .query_map([WINDOW], |r| r.get(0))?
        .collect::<Result<Vec<i64>>>()?;
    if ids.len() == WINDOW {
        let mut pinned = db.prepare(
            "SELECT id FROM runs WHERE id<? AND state IN ('Trial ready','Awaiting approval') ORDER BY id DESC",
        )?;
        for id in pinned.query_map([ids[WINDOW - 1]], |r| r.get::<_, i64>(0))? {
            ids.push(id?);
        }
    }
    Ok(ids)
}

pub(super) fn detail(
    db: &Connection,
    viewer: Option<&str>,
    id: i64,
    repo: Option<&str>,
) -> Result<Value> {
    let runs = rows(db, RUNS, params![viewer, json!([id]).to_string(), repo])?;
    Ok(json!({"runs":runs}))
}

pub(crate) fn dashboard(
    db: &Connection,
    viewer: Option<&str>,
    since: Option<i64>,
) -> Result<Value> {
    let cursor = db.query_row("SELECT coalesce(max(seq),0) FROM events", [], |r| {
        r.get::<_, i64>(0)
    })?;
    let changes = match since {
        None => updates::Changes::default(),
        Some(start) => match updates::since(db, start, cursor, viewer)? {
            Some(delta) => delta,
            None => return Ok(json!({"cursor":cursor,"reset":true})),
        },
    };
    let mut result = json!({"cursor":cursor});
    let include = |key: &str| since.is_none() || changes.fields.contains(key);
    if viewer.is_none() {
        for &(name, sql) in ADMIN {
            if include(name) {
                result[name] = rows(db, sql, [])?;
                if name == "links" {
                    lapsed(db, &mut result[name])?;
                }
            }
        }
        if include("connections") {
            result["connections"] = crate::connections::summary();
            result["githubApp"] = crate::github::app::summary();
            result["connectionChecks"] = crate::connections::check::results();
        }
        // A manual refresh without a database change still refreshes host health.
        if include("server")
            || include("problems")
            || !changes.runs.is_empty()
            || since == Some(cursor)
        {
            result["server"] = server(db)?;
        }
        // Expiration can remove a device without any database write.
        if include("devices")
            || db.query_row(
                "SELECT EXISTS(SELECT 1 FROM devices WHERE revoked IS NULL
             AND expires BETWEEN (SELECT created FROM events WHERE seq=?) AND unixepoch())",
                [since],
                |r| r.get::<_, bool>(0),
            )?
        {
            result["devices"] = devices(db)?;
        }
    }
    // Linking a channel gives the workflow its first steps.
    if include("projects") || include("links") {
        result["projects"] = rows(db, PROJECTS, [viewer])?;
        let trusted = crate::review::setting("MERGEYARD_TRUSTED_DOCKER_REPO");
        for project in result["projects"].as_array_mut().unwrap() {
            project["docker"] = json!(trusted.as_deref() == project["repo"].as_str());
            if let Some(graph) = crate::workflow::requests::shown(db, project)? {
                project["graph"] = json!(graph);
            }
        }
    }
    // Problem cards include step, setup and delivery fields from the run.
    if include("problems") || (!changes.runs.is_empty() && db.query_row(
        "SELECT EXISTS(SELECT 1 FROM problems WHERE run IN (SELECT value FROM json_each(?)))",
        [json!(changes.runs).to_string()],
        |r| r.get::<_,bool>(0),
    )?) {
        result["problems"] = rows(db, PROBLEMS, [viewer])?;
    }
    if since.is_none() || !changes.runs.is_empty() {
        let ids = window(db, viewer)?;
        let selected = if since.is_some() {
            result["runIds"] = json!(ids);
            // Removing a row (or turning it into an assignment) may bring an
            // unchanged older row into the window. Include that boundary too.
            let end = WINDOW.min(ids.len());
            let start = WINDOW.saturating_sub(changes.removed).min(end);
            ids.into_iter()
                .enumerate()
                .filter_map(|(i, id)| {
                    (changes.runs.contains(&id) || (start..end).contains(&i)).then_some(id)
                })
                .collect()
        } else {
            ids
        };
        result["runs"] = rows(
            db,
            RUNS,
            params![viewer, json!(selected).to_string(), Option::<&str>::None],
        )?;
    }
    Ok(result)
}

const ADMIN: &[(&str, &str)] = &[
    (
        "agents",
        "SELECT id,name,version,body,EXISTS(SELECT 1 FROM library_previous WHERE kind='agent' AND key=agents.id AND version=agents.version) AS canUndo FROM agents ORDER BY name",
    ),
    (
        "profiles",
        "SELECT name,version,body,EXISTS(SELECT 1 FROM library_previous WHERE kind='savedStep' AND key=profiles.name AND version=profiles.version) AS canUndo FROM profiles WHERE body IS NOT NULL ORDER BY name",
    ),
    (
        "contacts",
        "SELECT repo,login,team,member FROM contacts ORDER BY repo,login",
    ),
    ("slack", "SELECT state,team FROM slack_status"),
    ("names", "SELECT id,name FROM slack_names"),
    (
        "links",
        "SELECT l.*,EXISTS(SELECT 1 FROM responders s WHERE s.team=l.team AND s.channel=l.channel) AS respond,
         EXISTS(SELECT 1 FROM slack_code c WHERE c.team=l.team AND c.channel=l.channel) AS code,
            json_extract(a.choice,'$.provider') AS provider,json_extract(a.choice,'$.model') AS model,a.device AS owner
         FROM slack_links l LEFT JOIN slack_agents a ON a.team=l.team AND a.channel=l.channel ORDER BY repo,l.channel",
    ),
    (
        "requests",
        "SELECT r.id,r.repo,r.channel,r.team,r.thread,r.author,r.state,r.revision,
            (SELECT body FROM replies WHERE request=r.id AND revision=r.revision) AS reply,
            (SELECT actor FROM replies WHERE request=r.id AND revision=r.revision) AS actor,
            (SELECT body FROM request_messages WHERE request=r.id ORDER BY id LIMIT 1) AS title,
            (SELECT body FROM request_messages WHERE request=r.id ORDER BY id DESC LIMIT 1) AS latest,
            (SELECT state FROM request_work WHERE request=r.id) AS work,
            (SELECT max(remote) FROM proposals WHERE repo=r.repo AND number=-r.id) AS pull
         FROM requests r ORDER BY id DESC LIMIT 100",
    ),
    (
        "retired",
        "SELECT repo,vm,created FROM retired ORDER BY created DESC",
    ),
];

const PROJECTS: &str = "SELECT repo,publish,enabled,seeded,error,
    (SELECT name FROM project_names WHERE repo=projects.repo) AS name,
    EXISTS(SELECT 1 FROM local_watches WHERE repo=projects.repo) AS localWatch,
    (SELECT daily FROM local_watches WHERE repo=projects.repo) AS daily,
    (SELECT paths FROM draft_policy WHERE repo=projects.repo) AS draftPaths,
    coalesce((SELECT version FROM draft_policy WHERE repo=projects.repo),0) AS draftVersion,
    coalesce((SELECT auto_publish FROM code_policy WHERE repo=projects.repo),0) AS autoPublish,
    coalesce((SELECT automation FROM code_policy WHERE repo=projects.repo),0) AS automation,
    coalesce((SELECT mode FROM push_policy WHERE repo=projects.repo),0) AS branchPush,
    coalesce((SELECT max(version) FROM workflows WHERE repo=projects.repo),0) AS workflow,
    (SELECT body FROM workflows WHERE repo=projects.repo ORDER BY version DESC LIMIT 1) AS graph,
    coalesce((SELECT max(revision) FROM scopes WHERE repo=projects.repo),1) AS revision,
    coalesce((SELECT excluded FROM scopes WHERE repo=projects.repo ORDER BY revision DESC LIMIT 1),'') AS excluded,
    (SELECT json_object('setup',setup,'test',test,'docker',docker,'run',run,'updated',updated)
      FROM environments WHERE repo=projects.repo AND ?1 IS NULL) AS environment,
    runners.state AS runner, coalesce(maximum,3) AS slots,peak
    FROM projects LEFT JOIN limits USING(repo) LEFT JOIN policies USING(repo) LEFT JOIN runners USING(repo)
    WHERE ?1 IS NULL OR repo=?1 ORDER BY repo";
const PROBLEMS: &str = "SELECT p.*,(SELECT kind FROM assignments WHERE run=r.id) AS assignment,
    r.number,i.label,i.step,i.workflow AS version,
    coalesce(i.agent,(SELECT 'prepare' FROM preparations WHERE run=r.id)) AS agent,i.push,(SELECT setup FROM commands WHERE run=r.id) AS setup,
    EXISTS(SELECT 1 FROM automatic WHERE run=r.id) AS automatic,
    (SELECT state FROM effects WHERE run=r.id) AS delivery
    FROM problems p LEFT JOIN runs r ON r.id=p.run LEFT JOIN step_info i ON i.run_id=p.run
    WHERE ?1 IS NULL OR (p.repo=?1 AND (p.run IS NULL OR r.repo=?1)
        AND NOT EXISTS(SELECT 1 FROM assignments WHERE run=p.run))
    ORDER BY p.run DESC";
const RUNS: &str = "SELECT id,repo,number,title,sha,state,result,created,updated,
    (SELECT data FROM step_outputs WHERE run=id AND ?1 IS NULL) AS data,
    (SELECT root FROM manual_chains WHERE run=id AND ?1 IS NULL) AS manualChain,
    (SELECT json_extract(choice,'$.provider') FROM personal_runs WHERE run=id AND ?1 IS NULL) AS provider,
    (SELECT json_extract(choice,'$.model') FROM personal_runs WHERE run=id AND ?1 IS NULL) AS personalModel,
    (SELECT kind FROM assignments WHERE run=id) AS assignment,
    (SELECT question FROM assignments WHERE run=id) AS question,
    (SELECT version FROM assignments WHERE run=id) AS helper_version,
    (SELECT step FROM assignments WHERE run=id) AS helper_step,
    (SELECT branch FROM merged WHERE run=id) AS merged,
    (SELECT label FROM step_info WHERE run_id=id) AS label,
    coalesce((SELECT agent FROM step_info WHERE run_id=id),(SELECT 'prepare' FROM preparations WHERE run=id)) AS agent,
    (SELECT push FROM step_info WHERE run_id=id) AS push,
    (SELECT revision FROM run_scope WHERE run=id) AS scope,
    (SELECT workflow FROM bindings WHERE run=id) AS version,
    coalesce((SELECT parent FROM bindings WHERE run=id),
    (SELECT fork FROM parallel_branches WHERE root=id)) AS parent,
    (SELECT branch FROM parallel_branches WHERE root=id) AS branchRoot,
    (SELECT parent FROM bindings WHERE run=id AND EXISTS(SELECT 1 FROM parallel_branches WHERE fork=parent)) AS joinedFork,
    (SELECT step FROM bindings WHERE run=id) AS step,
    (SELECT answer FROM bindings WHERE run=id) AS answer,
    (SELECT answer FROM first_trials WHERE run=id AND accepted IS NULL) AS trialAnswer,
    (SELECT digest FROM first_trials WHERE run=id AND accepted IS NULL) AS trialKey,
    (SELECT publish FROM automatic WHERE run=id) AS canPublish,
    (SELECT memory FROM reservations WHERE run=id) AS memory,
    (SELECT cpu FROM reservations WHERE run=id) AS cpu,
    (SELECT setup FROM commands WHERE run=id) AS setup,
    (SELECT state FROM effects WHERE run=id) AS delivery,
    EXISTS(SELECT 1 FROM automatic WHERE run=id) AS automatic
    FROM runs WHERE id IN (SELECT value FROM json_each(?2))
        AND (?1 IS NULL OR (repo=?1 AND NOT EXISTS(SELECT 1 FROM assignments WHERE run=id)))
        AND (?3 IS NULL OR repo=?3)
    ORDER BY id DESC";

fn lapsed(db: &Connection, links: &mut Value) -> Result<()> {
    for link in links.as_array_mut().into_iter().flatten() {
        let key = |name| link[name].as_str().unwrap_or_default();
        let lent = crate::subscriptions::Binding::lent(db, key("team"), key("channel"))?;
        link["lapsed"] = json!(lent.is_some_and(|account| !account.valid(db)));
    }
    Ok(())
}

fn server(db: &Connection) -> Result<Value> {
    let (ram, cores) = crate::platform::resources();
    let (pending, active, waiting, slots) = db.query_row(
        "SELECT count(*) FILTER(WHERE state='Queued'),
                count(*) FILTER(WHERE state IN ('Preparing','Reviewing','Sending','Publishing')),
                count(*) FILTER(WHERE state='Waiting'), (SELECT count(*) FROM reservations)
         FROM runs WHERE state IN ('Queued','Preparing','Reviewing','Sending','Publishing','Waiting')",
        [],
        |r| Ok((r.get::<_,i64>(0)?, r.get::<_,i64>(1)?, r.get::<_,i64>(2)?, r.get::<_,i64>(3)?)),
    )?;
    let (blocked, uncertain) = db.query_row(
        "SELECT (SELECT count(*) FROM runs WHERE state='Blocked'),
                (SELECT count(*) FROM runs WHERE state='Uncertain')
                + (SELECT count(*) FROM effects WHERE state='Uncertain')",
        [],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
    )?;
    let sync = db
        .prepare("SELECT repo,success FROM github_sync")?
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?
        .collect::<rusqlite::Result<std::collections::BTreeMap<_, _>>>()?;
    Ok(json!({
        "personalModels": crate::subscriptions::Choice::supported(),
        "runnerIssue": crate::runner::issue(),
        "draining": crate::draining(),
        "sync": sync,
        "free": crate::platform::free_mib(),
        "blocked": blocked,
        "uncertain": uncertain,
        "version": env!("CARGO_PKG_VERSION"),
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "ram": ram,
        "cores": cores,
        "capacity": crate::runner::capacity(),
        "pending": pending,
        "active": active,
        "waiting": waiting,
        "slots": slots,
    }))
}

fn devices(db: &Connection) -> Result<Value> {
    let mut statement = db.prepare(
        "SELECT device,name,role,repo,pending FROM devices
         WHERE revoked IS NULL AND expires>unixepoch() ORDER BY name",
    )?;
    let devices = statement
        .query_map([], |r| {
            Ok(json!({
                "device": r.get::<_,String>(0)?,
                "name": r.get::<_,String>(1)?,
                "role": r.get::<_,String>(2)?,
                "repo": r.get::<_,Option<String>>(3)?,
                "pending": r.get::<_,bool>(4)?,
            }))
        })?
        .collect::<Result<Vec<Value>>>()?;
    Ok(Value::Array(devices))
}
