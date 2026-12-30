//! Snapshot and delta share their projections, including direct links to older runs.
use super::updates;
use rusqlite::{Connection, OptionalExtension, Result, params};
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
                    rusqlite::types::ValueRef::Text(s)
                        if matches!(
                            name.as_str(),
                            "data"
                                | "labels"
                                | "source"
                                | "ask"
                                | "owner"
                                | "developer"
                                | "pulls"
                                | "wants"
                        ) =>
                    {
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

/// The projects of a viewer, as the queries take them.
pub(super) fn scope(viewer: Option<&[String]>) -> Option<String> {
    viewer.map(|repos| json!(repos).to_string())
}

// Ordinary work has its own window. Each schedule has a separate allowance of
// recent starts, so a busy schedule cannot evict a PR, issue or Slack request.
pub(crate) const WINDOW: usize = 200;
const WIDEST: usize = 1000;
fn window(
    db: &Connection,
    viewer: Option<&[String]>,
    size: usize,
    before: Option<&updates::Changes>,
) -> Result<Vec<i64>> {
    let excluded = before.map_or_else(|| "[]".to_owned(), |c| json!(c.inserted).to_string());
    let filter = if viewer.is_some() {
        "r.repo IN (SELECT value FROM json_each(?1)) AND NOT EXISTS(SELECT 1 FROM assignments WHERE run=r.id)"
    } else {
        "?1 IS NULL"
    };
    // Each project has an index of its own from the newest run on.
    let (only, index) = match viewer {
        Some(repos) => (repos.iter().map(Some).collect(), "ordinary_repo_runs"),
        None => (vec![None], "ordinary_runs"),
    };
    let own = if viewer.is_some() {
        "r.repo=?1 AND NOT EXISTS(SELECT 1 FROM assignments WHERE run=r.id)"
    } else {
        "?1 IS NULL"
    };
    let mut statement = db.prepare(&format!(
        "SELECT r.id FROM runs r INDEXED BY {index} WHERE r.schedule IS NULL AND {own}
            AND r.id NOT IN (SELECT value FROM json_each(?3)) ORDER BY r.id DESC LIMIT ?2"
    ))?;
    let mut ordinary = Vec::new();
    for repo in only {
        let ids = statement.query_map(params![repo, size, excluded], |r| r.get(0))?;
        ordinary.extend(ids.collect::<Result<Vec<i64>>>()?);
    }
    ordinary.sort_unstable_by(|a, b| b.cmp(a));
    ordinary.truncate(size);
    let viewer = scope(viewer);
    if let Some(before) = before {
        ordinary.extend(
            before
                .removed
                .iter()
                .filter(|id| !before.inserted.contains(id)),
        );
        ordinary.sort_unstable_by(|a, b| b.cmp(a));
        ordinary.dedup();
        ordinary.truncate(size);
    }
    let oldest = if ordinary.len() < size {
        0
    } else {
        *ordinary.last().unwrap()
    };
    let mut ids = ordinary;
    // Attention is independent of the age of a schedule or its presence in a workflow.
    ids.extend(db.prepare(&format!(
        "SELECT r.id FROM runs r INDEXED BY run_state WHERE {filter}
         AND r.id NOT IN (SELECT value FROM json_each(?2))
         AND r.state IN ('Trial ready','Awaiting approval','Queued','Preparing','Reviewing','Sending','Waiting','Uncertain','Blocked','Interrupted','Failed')
         AND ((?1 IS NULL AND r.state IN ('Trial ready','Awaiting approval','Queued','Preparing','Reviewing','Sending')) OR r.schedule IS NOT NULL)"
    ))?.query_map(params![viewer, excluded], |r| r.get::<_, i64>(0))?.collect::<Result<Vec<_>>>()?);
    let projects = db
        .prepare("SELECT repo FROM projects WHERE ?1 IS NULL OR repo IN (SELECT value FROM json_each(?1))")?
        .query_map([&viewer], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>>>()?;
    for repo in projects {
        // One current workflow per project, or its version at the event cursor.
        let body: Option<String> =
            if let Some(version) = before.and_then(|c| c.workflows.get(&repo)) {
                db.query_row(
                    "SELECT body FROM workflows WHERE repo=? AND version=?",
                    params![repo, version],
                    |r| r.get(0),
                )
                .optional()?
            } else {
                db.query_row(
                    "SELECT body FROM workflows WHERE repo=? ORDER BY version DESC LIMIT 1",
                    [&repo],
                    |r| r.get(0),
                )
                .optional()?
            };
        let flow: Value = body
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        let current = flow["triggers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|t| t["on"] == "schedule")
            .filter_map(|t| t["id"].as_str())
            .collect::<std::collections::HashSet<_>>();
        // Jump to the next name through (repo,schedule), never DISTINCT over runs.
        let mut last = String::new();
        while let Some(id) = db
            .query_row(
                "SELECT schedule FROM runs INDEXED BY scheduled_runs
             WHERE repo=?1 AND schedule IS NOT NULL AND schedule>?2 ORDER BY schedule LIMIT 1",
                params![repo, last],
                |r| r.get::<_, String>(0),
            )
            .optional()?
        {
            last.clone_from(&id);
            let newest = db.query_row(
                "SELECT r.id FROM runs r INDEXED BY scheduled_runs WHERE repo=?1 AND schedule=?2
                 AND r.id NOT IN (SELECT value FROM json_each(?3))
                 AND (?4 IS NULL OR NOT EXISTS(SELECT 1 FROM assignments WHERE run=r.id)) ORDER BY r.id DESC LIMIT 1",
                params![repo,id,excluded,viewer], |r| r.get::<_, i64>(0),
            ).optional()?;
            if !newest.is_some_and(|newest| current.contains(id.as_str()) || newest >= oldest) {
                continue;
            }
            // Limit starts before joining their steps through run_subject.
            ids.extend(db.prepare(
                "SELECT r.id FROM (SELECT request FROM request_sources INDEXED BY trigger_requests
                    WHERE repo=?1 AND trigger_id=?2 AND kind='schedule' ORDER BY request DESC LIMIT ?3) s
                 CROSS JOIN runs r INDEXED BY run_subject ON r.repo=?1 AND r.number=-s.request
                 WHERE r.id NOT IN (SELECT value FROM json_each(?5))
                   AND (?4 IS NULL OR NOT EXISTS(SELECT 1 FROM assignments WHERE run=r.id))"
            )?.query_map(params![repo,id,size/10,viewer,excluded], |r| r.get::<_, i64>(0))?.collect::<Result<Vec<_>>>()?);
        }
    }
    ids.sort_unstable_by(|a, b| b.cmp(a));
    ids.dedup();
    Ok(ids)
}

pub(super) fn detail(
    db: &Connection,
    viewer: Option<&[String]>,
    id: i64,
    repo: Option<&str>,
) -> Result<Value> {
    let runs = rows(
        db,
        RUNS,
        params![scope(viewer), json!([id]).to_string(), repo],
    )?;
    Ok(json!({"runs":runs}))
}

/// The tasks with the newest activity, or one of them. `run` is the run that
/// says how a task stands: one that waits for an answer, then one that stopped
/// in the newest start, then one that works, or else the last one. Of a
/// schedule only the newest start and those that left something are listed.
pub(super) fn tasks(
    db: &Connection,
    viewer: Option<&[String]>,
    repo: Option<&str>,
    id: Option<i64>,
    size: usize,
) -> Result<Value> {
    rows(
        db,
        TASKS,
        params![scope(viewer), repo, id, size.clamp(1, WIDEST)],
    )
}
/// The runs of a task, newest first.
pub(super) fn runs_of(db: &Connection, viewer: Option<&[String]>, task: i64) -> Result<Value> {
    let ids = db
        .prepare("SELECT id FROM runs WHERE task=? ORDER BY id DESC LIMIT ?")?
        .query_map(params![task, WIDEST], |r| r.get::<_, i64>(0))?
        .collect::<Result<Vec<_>>>()?;
    rows(
        db,
        RUNS,
        params![scope(viewer), json!(ids).to_string(), Option::<&str>::None],
    )
}

pub(crate) fn dashboard(
    db: &Connection,
    viewer: Option<&[String]>,
    since: Option<i64>,
    size: usize,
) -> Result<Value> {
    let size = size.clamp(WINDOW, WIDEST);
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
            }
        }
        if include("connections") {
            result["connections"] = crate::connections::summary();
            result["sso"] = crate::sso::summary();
            result["githubApp"] = crate::github::app::summary();
            result["githubAccounts"] = crate::github::accounts::summary();
            result["githubAccess"] = crate::github::projects::summary();
            result["connectionChecks"] = crate::connections::check::results();
        }
        // A manual refresh without a database change still refreshes host health.
        // Whether a computer is online is part of the server's state.
        if include("server")
            || include("computers")
            || include("problems")
            || !changes.runs.is_empty()
            || since == Some(cursor)
        {
            result["server"] = server(db)?;
        }
        if include("people") {
            result["people"] = crate::sso::people(db)?;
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
        result["projects"] = rows(db, PROJECTS, [scope(viewer)])?;
        for project in result["projects"].as_array_mut().unwrap() {
            if let Some(graph) = crate::workflow::requests::shown(db, project)? {
                project["graph"] = json!(graph);
            }
            if let Some(body) = project["graph"]
                .as_str()
                .filter(|s| s.contains("\"triggers\""))
            {
                let flow = crate::workflow::decode(body.to_owned())?;
                project["triggerInfo"] = json!(crate::workflow::triggers::info(
                    db,
                    project["repo"].as_str().unwrap_or_default(),
                    &flow.triggers
                )?);
            }
        }
    }
    // Problem cards include step and delivery fields from the run.
    if include("problems") || (!changes.runs.is_empty() && db.query_row(
        "SELECT EXISTS(SELECT 1 FROM problems WHERE run IN (SELECT value FROM json_each(?)))",
        [json!(changes.runs).to_string()],
        |r| r.get::<_,bool>(0),
    )?) {
        result["problems"] = rows(db, PROBLEMS, [scope(viewer)])?;
    }
    let mut changed = changes.runs.clone();
    if since.is_none() || !changed.is_empty() || changes.fields.contains("projects") {
        let ids = window(db, viewer, size, None)?;
        // Start again belongs to the whole issue, including older siblings
        // retained in the ordinary window alongside frequent schedules.
        if viewer.is_none() && since.is_some() {
            let mut related = db.prepare(
                "SELECT r.id FROM runs r JOIN request_sources s ON s.request=-r.number
                 WHERE r.id IN (SELECT value FROM json_each(?3)) AND s.kind IN ('issue','jira')
                 AND (?1 OR r.number IN (SELECT number FROM runs WHERE id IN (SELECT value FROM json_each(?2))))")?;
            for id in related.query_map(
                params![
                    changes.fields.contains("projects"),
                    json!(changed).to_string(),
                    json!(ids).to_string()
                ],
                |r| r.get::<_, i64>(0),
            )? {
                changed.insert(id?);
            }
        }
        if since.is_some() && changed.is_empty() && changes.workflows.is_empty() {
            return Ok(result);
        }
        let selected = if since.is_some() {
            result["runIds"] = json!(ids);
            // Only membership changes can expose unchanged older results:
            // ordinary backfill, a retired schedule's new run, or restoration.
            if !changes.inserted.is_empty()
                || !changes.removed.is_empty()
                || !changes.workflows.is_empty()
            {
                let before = window(db, viewer, size, Some(&changes))?;
                changed.extend(ids.iter().filter(|id| {
                    before
                        .binary_search_by(|old| old.cmp(id).reverse())
                        .is_err()
                }));
            }
            ids.into_iter()
                .filter(|id| changed.contains(id))
                .collect::<Vec<_>>()
        } else {
            ids
        };
        result["runs"] = rows(
            db,
            RUNS,
            params![
                scope(viewer),
                json!(selected).to_string(),
                Option::<&str>::None
            ],
        )?;
    }
    Ok(result)
}

const ADMIN: &[(&str, &str)] = &[
    (
        "defaultAgent",
        "SELECT coalesce(json_extract(body,'$.provider'),'claude') AS provider,json_extract(body,'$.model') AS model,json_extract(body,'$.effort') AS effort FROM default_agent",
    ),
    (
        "assistantAgent",
        "SELECT coalesce(json_extract(body,'$.provider'),'claude') AS provider,json_extract(body,'$.model') AS model,json_extract(body,'$.effort') AS effort FROM assistant_agent",
    ),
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
        "SELECT login,team,member,run,proof,reason FROM contacts ORDER BY login",
    ),
    (
        "developers",
        "SELECT account,login,bot,enabled,opened FROM developers ORDER BY login",
    ),
    (
        "skipped",
        "SELECT repo,number,title,reason,coalesce(d.login,s.author) AS author
         FROM skipped_pulls s LEFT JOIN developers d USING(account) ORDER BY repo,number DESC",
    ),
    ("chosenDevelopers", "SELECT id FROM chosen_developers"),
    (
        "searches",
        "SELECT login,state,run,detail,candidates AS data FROM searches ORDER BY login",
    ),
    ("helpers", "SELECT task,agent FROM helpers"),
    ("slack", "SELECT state,team FROM slack_status"),
    ("names", "SELECT id,name FROM slack_names"),
    (
        "links",
        "SELECT l.*,EXISTS(SELECT 1 FROM responders s WHERE s.team=l.team AND s.channel=l.channel) AS respond,
         EXISTS(SELECT 1 FROM slack_code c WHERE c.team=l.team AND c.channel=l.channel) AS code
         FROM slack_links l ORDER BY repo,l.channel",
    ),
    (
        "requests",
        "SELECT r.id,r.repo,r.channel,r.team,r.thread,r.author,r.state,r.revision,r.task,
            (SELECT body FROM replies WHERE request=r.id AND revision=r.revision) AS reply,
            (SELECT actor FROM replies WHERE request=r.id AND revision=r.revision) AS actor,
            (SELECT body FROM request_messages WHERE request=r.id ORDER BY id LIMIT 1) AS title,
            (SELECT body FROM request_messages WHERE request=r.id ORDER BY id DESC LIMIT 1) AS latest,
            (SELECT state FROM request_work WHERE request=r.id) AS work,
            (SELECT max(remote) FROM published WHERE repo=r.repo AND number=-r.id) AS pull,
            (SELECT sum(took) FROM (SELECT max(coalesce(finished,created))-min(created) AS took FROM request_steps
                WHERE request=r.id AND NOT (r.state='Received' AND revision=r.revision) GROUP BY revision)) AS worked,
            CASE WHEN r.state='Received' THEN (SELECT touched FROM request_activity WHERE request=r.id) END AS workingSince
         FROM requests r WHERE r.source='slack' ORDER BY id DESC LIMIT 100",
    ),
    (
        "computers",
        "SELECT id,name,slots,seen,info,way,folder,agents,ways,(SELECT count(*) FROM leases WHERE computer=id) AS jobs
         FROM computers WHERE pending=0 AND revoked IS NULL ORDER BY name",
    ),
];

const PROJECTS: &str = "SELECT repo,enabled,seeded OR EXISTS(SELECT 1 FROM project_sources s WHERE s.repo=projects.repo) AS seeded,error,
    (SELECT json_object('url',url,'username',username,'lend',json(iif(lend,'true','false'))) FROM project_sources s WHERE s.repo=projects.repo AND ?1 IS NULL) AS source,
    EXISTS(SELECT 1 FROM always_accept a WHERE a.repo=projects.repo) AS alwaysAccept,
    (SELECT json_group_array(a.step) FROM always_approve a WHERE a.repo=projects.repo AND EXISTS(
        SELECT 1 FROM workflows w JOIN json_each(w.body,'$.steps') s WHERE w.repo=a.repo
        AND w.version=(SELECT max(version) FROM workflows WHERE repo=a.repo)
        AND json_extract(s.value,'$.id')=a.step AND json_extract(s.value,'$.type')='approval'
        AND coalesce(json_extract(s.value,'$.instructions'),'')=a.question)) AS alwaysApprove,
    (SELECT name FROM project_names WHERE repo=projects.repo) AS name,
    EXISTS(SELECT 1 FROM introductions WHERE repo=projects.repo)
        AND NOT EXISTS(SELECT 1 FROM workflows WHERE repo=projects.repo) AS introducing,
    (SELECT name FROM default_branches WHERE repo=projects.repo) AS branch,
    coalesce((SELECT max(version) FROM workflows WHERE repo=projects.repo),0) AS workflow,
    (SELECT body FROM workflows WHERE repo=projects.repo ORDER BY version DESC LIMIT 1) AS graph,
    coalesce((SELECT max(revision) FROM scopes WHERE repo=projects.repo),1) AS revision,
    coalesce((SELECT excluded FROM scopes WHERE repo=projects.repo ORDER BY revision DESC LIMIT 1),'') AS excluded,
    (SELECT computer FROM project_computers WHERE repo=projects.repo AND ?1 IS NULL) AS computer,
    (SELECT choice FROM project_ways WHERE repo=projects.repo AND ?1 IS NULL) AS choice,
    (SELECT tried FROM project_ways WHERE repo=projects.repo AND ?1 IS NULL) AS tried,
    (SELECT json_group_array(name) FROM (SELECT name FROM project_values WHERE repo=projects.repo AND ?1 IS NULL ORDER BY name)) AS vars,
    ?1 IS NULL AND NOT EXISTS(SELECT 1 FROM outside_refused WHERE repo=projects.repo) AS outside,
    (SELECT json_object('id',id,'state',state,'report',report) FROM outside_work WHERE repo=projects.repo AND run IS NULL AND ?1 IS NULL ORDER BY id DESC LIMIT 1) AS helped,
    (SELECT json_group_array(json_object('name',name,'url',url,'state',state)) FROM (SELECT * FROM project_feeds WHERE repo=projects.repo AND ?1 IS NULL ORDER BY name)) AS feeds
    FROM projects LEFT JOIN policies USING(repo)
    WHERE ?1 IS NULL OR repo IN (SELECT value FROM json_each(?1)) ORDER BY repo";
const PROBLEMS: &str = "SELECT p.*,(SELECT kind FROM assignments WHERE run=r.id) AS assignment,
    (SELECT json_remove(snapshot,'$.title','$.body','$.author','$.labels','$.comments','$.components','$.defaultTarget','$.owner','$.developer') FROM request_sources WHERE repo=p.repo AND request=coalesce(-r.number,
        CASE WHEN p.code GLOB 'trigger-start-*' THEN CAST(substr(p.code,15) AS INTEGER) END)) AS source,
    r.number,r.title,EXISTS(SELECT 1 FROM resumable_runs WHERE run=r.id) AS resumable,i.label,i.step,i.workflow AS version,
    i.type AS stepType,i.push,
    EXISTS(SELECT 1 FROM automatic WHERE run=r.id) AS automatic
    FROM open_problems p LEFT JOIN runs r ON r.id=p.run LEFT JOIN step_info i ON i.run_id=p.run
    WHERE ?1 IS NULL OR (p.repo IN (SELECT value FROM json_each(?1)) AND (p.run IS NULL OR r.repo=p.repo) AND p.code NOT GLOB 'advice-*'
        AND NOT EXISTS(SELECT 1 FROM assignments WHERE run=p.run))
    ORDER BY p.standing DESC,p.since DESC,p.code";
macro_rules! person {
    ($role:literal) => {
        concat!(
            "CASE WHEN ?1 IS NULL THEN (SELECT json_object('provider',provider,'namespace',namespace,'subject',subject,'name',
                coalesce((SELECT name FROM slack_names WHERE provider='slack' AND id=subject),nullif(label,''),subject))
              FROM identities WHERE id=t.", $role, ") END AS ", $role
        )
    };
}
const TASKS: &str = concat!(
    "WITH shown AS (SELECT t.*,
        max(t.created,coalesce((SELECT max(updated) FROM runs WHERE task=t.id),0),
            coalesce((SELECT max(touched) FROM request_activity a JOIN requests q ON q.id=a.request WHERE q.task=t.id),0)) AS updated,
        (SELECT max(id) FROM requests WHERE task=t.id) AS request,
        (SELECT r.id FROM runs r WHERE r.task=t.id ORDER BY CASE
            WHEN r.state IN ('Trial ready','Awaiting approval') THEN 0
            WHEN r.state IN ('Blocked','Failed','Uncertain','Interrupted') AND r.id>=(
                SELECT max(s.id) FROM runs s LEFT JOIN bindings b ON b.run=s.id
                WHERE s.task=r.task AND b.parent IS NULL AND NOT EXISTS(SELECT 1 FROM parallel_branches WHERE root=s.id)) THEN 1
            WHEN r.state IN ('Queued','Preparing','Reviewing','Sending','Waiting') THEN 2 ELSE 3 END,r.id DESC LIMIT 1) AS run,
        (SELECT json_group_array(number) FROM (SELECT number FROM task_pulls WHERE task=t.id
            UNION SELECT p.remote FROM published p JOIN runs r ON r.id=p.run
                WHERE r.task=t.id AND p.target IS NOT NULL AND p.remote IS NOT NULL ORDER BY 1)) AS pulls
      FROM tasks t WHERE (?1 IS NULL OR t.repo IN (SELECT value FROM json_each(?1)))
        AND (?2 IS NULL OR t.repo=?2) AND (?3 IS NULL OR t.id=?3))
     SELECT t.id,t.repo,t.created,t.updated,t.request,t.run,t.pulls,",
    person!("owner"), ",", person!("developer"), ",
        coalesce(t.title,(SELECT body FROM request_messages WHERE request=t.request AND ?1 IS NULL ORDER BY id LIMIT 1)) AS title,
        r.state,(SELECT answer FROM bindings WHERE run=t.run) AS answer,
        (SELECT label FROM step_info WHERE run_id=t.run) AS label,(SELECT type FROM step_info WHERE run_id=t.run) AS stepType,
        (SELECT labels FROM step_info WHERE run_id=t.run) AS labels,
        q.source AS origin,q.state AS requestState,(SELECT state FROM request_work WHERE request=t.request) AS work,
        (SELECT json_remove(snapshot,'$.title','$.body','$.author','$.labels','$.comments','$.components','$.defaultTarget','$.owner','$.developer')
            FROM request_sources WHERE request=t.request) AS source
     FROM shown t LEFT JOIN runs r ON r.id=t.run LEFT JOIN requests q ON q.id=t.request
     WHERE ?3 IS NOT NULL OR q.source IS NOT 'schedule' OR t.pulls<>'[]' OR r.state NOT IN ('Done','Skipped','Superseded','Cancelled')
        OR NOT EXISTS(SELECT 1 FROM request_sources s JOIN request_sources later USING(repo,trigger_id)
            WHERE s.request=t.request AND later.kind='schedule' AND later.request>s.request)
     ORDER BY t.updated DESC,t.id DESC LIMIT ?4"
);
const RUNS: &str = "SELECT id,repo,number,title,sha,state,result,created,updated,task,
    (SELECT title FROM tasks WHERE id=runs.task) AS taskTitle,
    CASE WHEN ?1 IS NULL AND number<0 THEN EXISTS(SELECT 1 FROM restartable_issues WHERE request=-runs.number) END AS canRestart,
    (SELECT json_remove(snapshot,'$.title','$.body','$.author','$.labels','$.comments','$.components','$.defaultTarget','$.owner','$.developer') FROM request_sources WHERE request=-runs.number) AS source,
    (SELECT data FROM step_outputs WHERE run=id AND ?1 IS NULL) AS data,
    (SELECT report FROM repairs WHERE run=id AND solved) AS repair,
    ?1 IS NULL AND state IN ('Preparing','Reviewing') AND EXISTS(SELECT 1 FROM agent_activity WHERE run=runs.id AND kind='repair' AND finished IS NULL) OR ?1 IS NULL AND EXISTS(SELECT 1 FROM outside_work WHERE run=runs.id AND state='running') AS repairing,
    ?1 IS NULL AND EXISTS(SELECT 1 FROM outside_work WHERE run=runs.id AND state='running') AS outside,
    CASE WHEN ?1 IS NULL THEN (SELECT json_object('changes',a.body->'changes','outside',a.body->'outside','place',a.body->'place',
        'tried',(SELECT report FROM outside_work WHERE ask=a.id ORDER BY id DESC LIMIT 1),'solved',p.solved,'question',a.body->>'question','values',a.body->'values','report',p.report)
        FROM repair_asks a JOIN repairs p ON p.run=a.run WHERE a.run=runs.id AND a.answer IS NULL AND (runs.state='Blocked' OR p.solved) AND NOT EXISTS(SELECT 1 FROM outside_work WHERE run=runs.id AND state='running')) END AS ask,
    (SELECT text FROM advice WHERE run=id AND ?1 IS NULL) AS advice,
    (SELECT state FROM advice WHERE run=id AND ?1 IS NULL) AS looked,
    (SELECT a.run FROM advice s JOIN advice a ON a.step=s.step AND a.state='Looked' JOIN runs o ON o.id=a.run
        WHERE s.run=runs.id AND s.state='Skipped' AND o.repo=runs.repo AND ?1 IS NULL ORDER BY a.at DESC,a.run DESC LIMIT 1) AS lookedAt,
    (SELECT kind FROM assignments WHERE run=id) AS assignment,
    (SELECT question FROM assignments WHERE run=id) AS question,
    (SELECT version FROM assignments WHERE run=id) AS helper_version,
    (SELECT step FROM assignments WHERE run=id) AS helper_step,
    (SELECT branch FROM merged WHERE run=id) AS merged,
    (SELECT label FROM step_info WHERE run_id=id) AS label,
    (SELECT type FROM step_info WHERE run_id=id) AS stepType,
    (SELECT push FROM step_info WHERE run_id=id) AS push,
    (SELECT labels FROM step_info WHERE run_id=id) AS labels,
    (SELECT reply FROM step_info WHERE run_id=id) AS wants,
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
    (SELECT remote FROM published WHERE run=id) AS pull,
    (SELECT branch FROM published WHERE run=id AND tip IS NOT NULL) AS branch,
    (SELECT tip FROM published WHERE run=id) AS pushed,
    EXISTS(SELECT 1 FROM automatic WHERE run=id) AS automatic,
    (SELECT worked FROM run_work WHERE run=id) AS worked,
    (SELECT since FROM run_work WHERE run=id) AS workingSince,
    (SELECT computer FROM run_places WHERE run=id AND ?1 IS NULL) AS place
    FROM runs WHERE id IN (SELECT value FROM json_each(?2))
        AND (?1 IS NULL OR (repo IN (SELECT value FROM json_each(?1)) AND NOT EXISTS(SELECT 1 FROM assignments WHERE run=id)))
        AND (?3 IS NULL OR repo=?3)
    ORDER BY id DESC";

fn server(db: &Connection) -> Result<Value> {
    let (pending, active, waiting, slots) = db.query_row(
        "SELECT count(*) FILTER(WHERE state='Queued'),
                count(*) FILTER(WHERE state IN ('Preparing','Reviewing','Sending')),
                count(*) FILTER(WHERE state='Waiting'), (SELECT count(*) FROM leases)
         FROM runs WHERE state IN ('Queued','Preparing','Reviewing','Sending','Waiting')",
        [],
        |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
            ))
        },
    )?;
    let (blocked, uncertain) = db.query_row(
        "SELECT (SELECT count(*) FROM runs WHERE state='Blocked'),
                (SELECT count(*) FROM runs WHERE state='Uncertain')",
        [],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
    )?;
    let sync = db
        .prepare("SELECT repo,success FROM github_sync")?
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?
        .collect::<rusqlite::Result<std::collections::BTreeMap<_, _>>>()?;
    Ok(json!({
        "draining": crate::draining(),
        "sync": sync,
        "free": crate::platform::free_mib(),
        "blocked": blocked,
        "uncertain": uncertain,
        "version": env!("CARGO_PKG_VERSION"),
        "build": crate::platform::BUILD,
        "update": crate::update::status(),
        "unreachable": crate::reach::problem(),
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "online": crate::computers::connected(),
        "pending": pending,
        "active": active,
        "waiting": waiting,
        "slots": slots,
    }))
}

fn devices(db: &Connection) -> Result<Value> {
    let mut statement = db.prepare(
        "SELECT device,name,role,repo,pending,EXISTS(SELECT 1 FROM person_devices p WHERE p.device=devices.device) FROM devices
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
                "person": r.get::<_,bool>(5)?,
            }))
        })?
        .collect::<Result<Vec<Value>>>()?;
    Ok(Value::Array(devices))
}

#[cfg(test)]
mod task_tests {
    use super::*;
    use crate::store::Store;

    #[test]
    fn a_task_stands_where_its_newest_start_stands() {
        let store = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        let db = store.0.lock().unwrap();
        db.execute_batch(
            "INSERT INTO projects(repo) VALUES('org/a');
             INSERT INTO tasks(id,repo,title) VALUES(1,'org/a','Fix');
             INSERT INTO runs(id,repo,number,request,state,task) VALUES(1,'org/a',1,'a','Blocked',1),(2,'org/a',1,'b','Done',1);",
        )
        .unwrap();
        let run = |state: &str| {
            db.execute("UPDATE runs SET state=? WHERE id=2", [state])
                .unwrap();
            tasks(&db, None, None, None, 10).unwrap()[0]["run"].take()
        };
        assert_eq!(run("Done"), 2);
        // The later step of the same start does not hide what stopped.
        db.execute_batch(
            "INSERT INTO workflows VALUES('org/a',1,'{}'); INSERT INTO bindings VALUES(1,1,NULL,'x',NULL),(2,1,1,'y',NULL);",
        )
        .unwrap();
        assert_eq!(run("Queued"), 1);
        assert_eq!(run("Awaiting approval"), 2);
    }
}
