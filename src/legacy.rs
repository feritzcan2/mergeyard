use crate::platform::legacy as source;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{self, Error},
    path::Path,
};

fn items<'a>(v: &'a Value, k: &str) -> io::Result<&'a [Value]> {
    match v.get(k) {
        None => Ok(&[]),
        Some(Value::Array(rows)) => Ok(rows),
        _ => Err(Error::other("Expected a list in the source snapshot")),
    }
}
fn key(v: &Value, k: &str) -> io::Result<String> {
    v[k].as_str()
        .filter(|s| !s.is_empty() && s.len() <= 200 && !s.chars().any(char::is_control))
        .map(str::to_owned)
        .ok_or(Error::other("Missing or invalid source identity"))
}

pub fn inspect(root: &Path) -> io::Result<Value> {
    let state = root.join("state");
    if !source::folder(root)? || !source::folder(&state)? {
        return Err(Error::other(
            "Expected offline data root with state/state.v1.json",
        ));
    }
    source::offline(root)?;
    let (digest, bytes, files) = source::fingerprint(&state)?;
    let v = source::snapshot(&state)?;
    if v["schema_version"] != 68
        || !v["revision"].is_u64()
        || !v["projects"].is_array()
        || !v["sessions"].is_array()
    {
        return Err(Error::other(
            "Expected a schema 68 snapshot, upgrade earlier versions on a copy",
        ));
    }
    let mut projects = BTreeMap::new();
    let mut quiesced = true;
    let mut pulls: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    let mut publications = BTreeMap::new();
    for row in items(&v, "pull_request_verdict_publications")? {
        if publications.insert(key(row, "taskId")?, row).is_some() {
            return Err(Error::other("Duplicate publication"));
        }
    }
    let watched = items(&v, "playbook_pull_request_watches")?
        .iter()
        .map(|w| key(w, "taskId"))
        .collect::<io::Result<BTreeSet<_>>>()?;
    let mut open = BTreeSet::new();
    let mut tasks = BTreeMap::new();
    let mut refs: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for task in items(&v, "tasks")? {
        if task["status"] == "open" && task["archived_at_epoch_ms"].is_null() {
            open.insert(key(task, "id")?);
        }
        if tasks
            .insert(key(task, "id")?, key(task, "project_id")?)
            .is_some()
        {
            return Err(Error::other("Duplicate source task"));
        }
    }
    for link in items(&v, "issue_links")? {
        if link["provider"] != "pullRequest" {
            continue;
        }
        let Some(project) = tasks.get(&key(link, "taskId")?) else {
            return Err(Error::other("Orphan PR link"));
        };
        if let Some((repo, number)) = link["externalRef"].as_str().and_then(|r| r.split_once('#'))
            && crate::projects::valid_repo(repo)
            && number.parse::<u32>().is_ok_and(|n| n > 0)
        {
            let task = key(link, "taskId")?;
            let published = publications.remove(&task);
            let mut commits = BTreeSet::new();
            if let Some(record) = published {
                for status in items(record, "statuses")? {
                    if let Some(sha) = commit(&status["commitOid"]) {
                        commits.insert(sha);
                    }
                }
            }
            pulls.entry(project.clone()).or_default().push(json!({
                "task":task,"repo":repo,"number":number.parse::<u32>().unwrap(),
                "openTask":open.contains(&task)&&link["pullRequestClosedUnmerged"]!=true,
                "head":commit(&link["headOid"]),"published":published.is_some(),"publishedCommits":commits,
                "comment":published.and_then(|r|r["commentId"].as_u64()),"watched":watched.contains(&task)
            }));
            refs.entry(project.clone())
                .or_default()
                .insert(repo.to_ascii_lowercase());
        } else {
            return Err(Error::other("Invalid source pull request reference"));
        }
    }
    for p in items(&v, "projects")? {
        let id = key(p, "id")?;
        if !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
            || projects.contains_key(&id)
        {
            return Err(Error::other("Unsafe or duplicate source project ID"));
        }
        let mut history = BTreeSet::new();
        source::history(&state, &id, |row| {
            match row["line"].as_str() {
                Some("run") => {
                    let run = &row["run"];
                    let record = &run["record"];
                    if record["projectId"] != id {
                        return Err(Error::other("Run belongs to another project"));
                    }
                    let kind = key(run, "kind")?;
                    let rid = key(
                        if kind == "setup" {
                            &record["agentRun"]
                        } else {
                            record
                        },
                        "id",
                    )?;
                    history.insert((kind, rid));
                }
                Some("checksDeleted") => history.retain(|(kind, _)| kind != "check"),
                Some("note" | "activity") => {}
                _ => return Err(Error::other("Unknown history record")),
            }
            Ok(())
        })?;
        let sources=items(&v,"task_source_configurations")?.iter().filter(|s|s["projectId"]==id&&s["provider"]=="githubPullRequests").map(|s|json!({"enabled":s["enabled"],"branches":s["trackedBranches"],"selectedOnly":s["onlyEnabledDevelopers"]==true,"publication":s["publishVerdicts"]==true})).collect::<Vec<_>>();
        let requests = items(&v, "requests")?
            .iter()
            .filter(|r| r["projectId"] == id)
            .collect::<Vec<_>>();
        let mut active = 0;
        let mut uncertain = 0;
        for (collection, field, finished) in [
            (
                "agent_work",
                "state",
                "pushedAndOpened nothingToSubmit failed cancelled",
            ),
            ("playbook_action_runs", "state", "done failed"),
            ("playbook_fixer_runs", "outcome", "pushed nothingPushed"),
            (
                "playbook_evaluations",
                "outcome",
                "passed waiting blocked failed interrupted rewound",
            ),
            ("step_helps", "state", "succeeded failed interrupted"),
            (
                "environment_setups",
                "state",
                "succeeded failed cancelled interrupted",
            ),
            (
                "sessions",
                "lifecycle_state",
                "ended exited stopped closed failed archived",
            ),
            (
                "requests",
                "state",
                "waitingForPerson waitingForApproval approved cancelled failed",
            ),
        ] {
            for row in items(&v, collection)? {
                let project = if collection == "sessions" {
                    "project_id"
                } else {
                    "projectId"
                };
                if row[project] != id {
                    continue;
                }
                let state = row[field].as_str().unwrap_or("");
                if collection == "playbook_action_runs" && matches!(state, "running" | "unclear") {
                    uncertain += 1
                } else if !finished.split_ascii_whitespace().any(|s| s == state) {
                    active += 1
                }
            }
        }
        quiesced &= active == 0 && uncertain == 0;
        let records = pulls.remove(&id).unwrap_or_default();
        let hints = refs.get(&id);
        projects.insert(id.clone(),json!({
          "active":active,"uncertain":uncertain,"needsRepository":hints.is_none_or(|h|h.len()!=1),
          "openPrTasks":records.iter().filter(|r|r["openTask"]==true).count(),
          "unresolvedPublications":records.iter().filter(|r|r["published"]==true&&r["publishedCommits"].as_array().is_none_or(Vec::is_empty)).count(),
          "pullRequests":records,"repositoryHints":hints,"sources":sources,"tasks":tasks.values().filter(|p|**p==id).count(),"pastRuns":history.len(),"requests":requests.len(),"requiresNewApproval":requests.iter().filter(|r|r["state"]=="waitingForApproval").count()}));
    }
    if tasks.values().any(|id| !projects.contains_key(id)) {
        return Err(Error::other("Orphan task"));
    }
    let counts = v
        .as_object()
        .unwrap()
        .iter()
        .filter_map(|(name, data)| data.as_array().map(|rows| (name, rows.len())))
        .collect::<BTreeMap<_, _>>();
    for field in [
        "agent_work",
        "playbook_action_runs",
        "playbook_fixer_runs",
        "playbook_evaluations",
        "step_helps",
        "environment_setups",
        "sessions",
        "requests",
        "project_developers",
        "task_source_configurations",
    ] {
        for row in items(&v, field)? {
            if !projects.contains_key(&key(
                row,
                if field == "sessions" {
                    "project_id"
                } else {
                    "projectId"
                },
            )?) {
                return Err(Error::other("Record has no matching project"));
            }
        }
    }
    source::offline(root)?;
    if source::fingerprint(&state)?.0 != digest {
        return Err(Error::other("Source changed during inspection"));
    }
    Ok(
        json!({"quiesced":quiesced,"unmatchedPublications":publications.len(),"schema":68,"revision":v["revision"],"sha256":digest,"bytes":bytes,"files":files,"counts":counts,"projects":projects,
    "accountsDirectory":source::folder(&root.join("agent-accounts"))?,"logsDirectory":source::folder(&root.join("logs"))?,
    "agents":items(&v["team_agents"],"agents")?.len(),"mode":"inspection only","reconnect":["GitHub","Slack","model provider","private packages","New Relic"]}),
    )
}

fn commit(v: &Value) -> Option<&str> {
    v.as_str()
        .filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
}
