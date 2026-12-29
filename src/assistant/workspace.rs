//! Workspace queries use local, bounded summaries. The only repository name an
//! action can supply is the name of a project that does not yet exist.
use super::{Problem, Result, connections, intent::View};
use crate::{
    github::{self, Access},
    platform, projects,
};
use rusqlite::{Connection, Transaction};
use serde::Deserialize;

pub(crate) const WORKSPACE: &str = "@workspace";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Route {
    owner: Option<String>,
    project: Option<String>,
}
impl Route {
    pub fn scope(self) -> Result<String> {
        match (self.owner, self.project) {
            (None, None) => Ok(WORKSPACE.into()),
            (Some(owner), Some(name)) => {
                let repo = format!("{owner}/{name}");
                if projects::valid_repo(&repo) {
                    Ok(repo)
                } else {
                    Err(Problem::invalid("Choose a project."))
                }
            }
            (Some(key), None) if crate::computers::source::valid_key(&key) => Ok(key),
            _ => Err(Problem::invalid("Choose a project.")),
        }
    }
}

pub(super) fn versions(db: &Connection) -> Result<String> {
    Ok(db.query_row(
        "SELECT json_array(
            (SELECT json_group_array(repo) FROM (SELECT repo FROM projects ORDER BY repo)),
            (SELECT json_group_array(json_array(id,version)) FROM (SELECT id,version FROM agents ORDER BY id)),
            (SELECT json_group_array(json_array(name,version)) FROM (SELECT name,version FROM profiles ORDER BY name)),
            (SELECT json_group_array(json_array(name,version)) FROM (SELECT name,version FROM subflows ORDER BY name)))",
        [],
        |row| row.get(0),
    )?)
}

fn health(tx: &Transaction<'_>) -> Result<String> {
    let mut health = tx.query_row(
        "SELECT printf('Projects %d · Problems %d'||char(10)||'Queued %d · Blocked %d · Running jobs %d',
                (SELECT count(*) FROM projects),
                (SELECT count(*) FROM open_problems WHERE NOT dismissed),
                (SELECT count(*) FROM runs WHERE state='Queued'),
                (SELECT count(*) FROM runs WHERE state='Blocked'),
                (SELECT count(*) FROM leases))",
        [],
        |row| row.get::<_, String>(0),
    )?;
    if let Some(free) = platform::free_mib() {
        health.push_str(&format!("\nFree disk {free} MiB"));
    }
    Ok(health)
}

pub(super) fn summary(tx: &Transaction<'_>, repo: &str, view: View) -> Result<String> {
    let project = (repo != WORKSPACE).then_some(repo);
    let query = |sql: &str, empty: &str| -> Result<String> {
        let mut rows = tx
            .prepare(sql)?
            .query_map([project], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if rows.is_empty() {
            return Ok(empty.into());
        }
        if rows.len() > 30 {
            rows.truncate(30);
            rows.push("Showing the first 30. Open the full list for more.".to_owned());
        }
        Ok(rows.join("\n"))
    };
    match view {
        View::Runs => query(
            "SELECT printf('#%d · %s · %s',id,repo,state) FROM runs
                WHERE ?1 IS NULL OR repo=?1 ORDER BY id DESC LIMIT 31",
            "No runs yet.",
        ),
        View::Problems => query(
            "SELECT coalesce(repo,'Server')||' · '||code||' · '||substr(coalesce(detail,''),1,180)
                FROM open_problems WHERE (?1 IS NULL OR repo=?1) AND NOT dismissed ORDER BY standing DESC,since DESC,code LIMIT 31",
            "No outstanding problems.",
        ),
        View::Requests => query(
            "SELECT printf('Request #%d · %s · %s',id,repo,state) FROM requests
                WHERE (?1 IS NULL OR repo=?1) AND source='slack' ORDER BY id DESC LIMIT 31",
            "No Slack requests.",
        ),
        View::Members => query(
            "SELECT line FROM (
                SELECT name||' · '||role||coalesce(' · '||repo,'')||CASE pending WHEN 1 THEN ' · Invited' ELSE '' END AS line
                FROM devices WHERE (?1 IS NULL OR repo=?1 OR role='admin')
                AND revoked IS NULL AND expires>unixepoch()
                AND NOT EXISTS(SELECT 1 FROM person_devices p WHERE p.device=devices.device)
                UNION ALL
                SELECT name||' · '||role||coalesce(' · '||(SELECT group_concat(repo,', ') FROM person_projects WHERE person=id),'')
                FROM people WHERE role='admin' OR (role IS NOT NULL
                AND (?1 IS NULL OR EXISTS(SELECT 1 FROM person_projects WHERE person=id AND repo=?1)))
             ) ORDER BY line LIMIT 31",
            "No members in this project.",
        ),
        View::Projects if project.is_none() => query(
            "SELECT p.repo||' · Automation '||CASE WHEN a.enabled THEN 'on'
                WHEN a.repo IS NULL AND NOT EXISTS(SELECT 1 FROM workflows WHERE repo=p.repo) THEN 'starts with the first workflow'
                ELSE 'off' END
                FROM projects p LEFT JOIN policies a USING(repo) WHERE ?1 IS NULL ORDER BY p.repo LIMIT 31",
            "No projects yet. Tell me the owner and repository name to create one.",
        ),
        View::Overview | View::Health => health(tx),
        View::Connections => Ok(connections::summary()
            .as_array()
            .into_iter()
            .flatten()
            .map(|field| {
                let label = field["label"].as_str().unwrap_or("Connection");
                let state = if field["configured"] == true { "Configured" } else { "Not configured" };
                format!("{label} · {state}")
            })
            .collect::<Vec<_>>()
            .join("\n")),
        View::Workflow => Err(Problem::invalid("Choose a project to inspect its workflow.")),
        _ => Err(Problem::invalid("Choose Workspace to ask about the whole installation.")),
    }
}

// Resolve the provider's proposed repository against an exact, complete name.
// A substring of a different owner or repository must not pass this check.
pub(super) fn named_in(message: &str, repo: &str) -> bool {
    if !projects::valid_repo(repo) || repo.split('/').any(|p| p.bytes().all(|c| c == b'.')) {
        return false;
    }
    message
        .split(|c: char| !(c.is_ascii_alphanumeric() || "._-/:@".contains(c)))
        .any(|token| {
            let token = token.trim_end_matches(['.', ':']);
            let slug = [
                "https://github.com/",
                "https://www.github.com/",
                "git@github.com:",
            ]
            .into_iter()
            .find_map(|prefix| token.strip_prefix(prefix))
            .unwrap_or(token)
            .trim_end_matches('/');
            slug == repo || slug.strip_suffix(".git") == Some(repo)
        })
}

// A fresh project can be created before the GitHub connection is available.
// Do the optional read only on a validated, explicitly named destination.
pub(crate) async fn visible(repo: &str) -> bool {
    if !projects::valid_repo(repo) {
        return false;
    }
    let Ok(Some(credential)) = github::credential(repo, Access::Read).await else {
        return false;
    };
    let Ok(client) = reqwest::Client::builder()
        .user_agent("MergeYard")
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(5))
        .build()
    else {
        return false;
    };
    let url = format!(
        "{}/repos/{repo}",
        crate::review::endpoint("https://api.github.com")
    );
    crate::review::read(
        client.get(url).bearer_auth(credential.token()),
        crate::review::GITHUB,
    )
    .await
    .ok()
    .is_some_and(|body| {
        body["full_name"]
            .as_str()
            .is_some_and(|s| s.eq_ignore_ascii_case(repo))
    })
}
