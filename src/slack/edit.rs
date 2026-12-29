//! Slack settings that Assistant proposes for one project. The model passes
//! on names as they were said. They are found here, in Slack's own lists.
//! What is missing or ambiguous becomes a question instead of a guess.
use super::{
    brief::{ids, label},
    *,
};
use crate::{
    Access,
    agents::Task,
    changes::{Field, Impact, Result},
};
use rusqlite::{Connection, Transaction};
use serde::Serialize;

/// The administrator's answer is needed before anything can be proposed.
type Asked<T> = std::result::Result<T, String>;

const ACTIVE: &str = "These settings are already in effect.";
const OFFLINE: &str =
    "Slack is not connected yet. Open Slack under Integrations and connect the app first.";
const DEFAULT_TASK: &str = "Clarify the scope and acceptance criteria before defining the request.";

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields, default)]
pub struct People {
    only: Vec<String>,
    add: Vec<String>,
    remove: Vec<String>,
}
impl People {
    fn given(&self) -> bool {
        !(self.only.is_empty() && self.add.is_empty() && self.remove.is_empty())
    }
    /// The IDs after this change.
    fn after(&self, now: &[String]) -> Vec<String> {
        let mut next = if self.only.is_empty() {
            now.to_vec()
        } else {
            self.only.clone()
        };
        next.extend(self.add.iter().cloned());
        let mut kept = Vec::new();
        for id in next {
            if !self.remove.contains(&id) && !kept.contains(&id) {
                kept.push(id);
            }
        }
        kept
    }
}
/// Links a channel or changes a linked one. Omitted settings stay.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Channel {
    #[serde(default)]
    channel: String,
    #[serde(default)]
    ask: People,
    #[serde(default)]
    approve: People,
    instructions: Option<String>,
    accept: Option<bool>,
    reply: Option<bool>,
    code: Option<bool>,
    #[serde(skip_deserializing)]
    name: String,
    #[serde(skip)]
    plan: Option<Plan>,
    #[serde(skip)]
    check: Option<Check>,
}
#[derive(Clone)]
struct Plan {
    team: String,
    join: bool,
}
/// A linked channel as it is saved now.
struct Saved {
    repo: String,
    team: String,
    channel: String,
    ask: Vec<String>,
    approve: Vec<String>,
    prompt: String,
    enabled: bool,
    respond: bool,
    code: bool,
}
impl Saved {
    fn of(db: &Connection, repo: &str) -> Db<Vec<Self>> {
        Self::query(db, "repo=?1 AND ?2=''", [repo, ""])
    }
    fn at(db: &Connection, team: &str, channel: &str) -> Db<Option<Self>> {
        Ok(Self::query(db, "team=?1 AND channel=?2", [team, channel])?.pop())
    }
    fn query(db: &Connection, filter: &str, values: [&str; 2]) -> Db<Vec<Self>> {
        db.prepare(&format!(
            "SELECT repo,team,channel,requesters,approvers,prompt,enabled,
              EXISTS(SELECT 1 FROM responders s WHERE s.team=l.team AND s.channel=l.channel),
              EXISTS(SELECT 1 FROM slack_code c WHERE c.team=l.team AND c.channel=l.channel)
             FROM slack_links l WHERE {filter} ORDER BY channel"
        ))?
        .query_map(values, |r| {
            Ok(Self {
                repo: r.get(0)?,
                team: r.get(1)?,
                channel: r.get(2)?,
                ask: ids(&r.get::<_, String>(3)?),
                approve: ids(&r.get::<_, String>(4)?),
                prompt: r.get(5)?,
                enabled: r.get(6)?,
                respond: r.get(7)?,
                code: r.get(8)?,
            })
        })?
        .collect()
    }
}

#[derive(Clone)]
pub(super) struct Item {
    pub id: String,
    pub name: String,
    pub full: String,
    /// A public channel that the app can still join.
    joins: bool,
}
/// Slack's lists. Without them only what is saved can be named.
pub(super) struct Lists {
    team: String,
    channels: Vec<Item>,
    pub people: Vec<Item>,
    /// Why Slack did not list everybody.
    pub absent: Option<String>,
}
pub(super) async fn lists(refresh: bool) -> Result<Asked<Lists>> {
    let found = directory::load(refresh).await?;
    if let Some(issue) = found["issue"].as_str() {
        return Ok(Err(issue.to_owned()));
    }
    let Some(team) = found["team"]["id"].as_str() else {
        return Ok(Err(OFFLINE.to_owned()));
    };
    let items = |key: &str| {
        found[key]["items"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|item| Item {
                id: field(item, "id").to_owned(),
                name: field(item, "name").to_owned(),
                full: field(item, "full").to_owned(),
                joins: item["private"] == false && item["member"] == false,
            })
            .collect()
    };
    Ok(Ok(Lists {
        team: team.to_owned(),
        channels: items("channels"),
        people: items("people"),
        absent: found["people"]["note"].as_str().map(str::to_owned),
    }))
}
/// Runs with what is saved, then with Slack's lists as last seen, then with
/// fresh ones. `None` asks for the next source.
async fn locate<T>(find: impl Fn(Option<&Lists>) -> Result<Option<Asked<T>>>) -> Result<Asked<T>> {
    if let Some(found) = find(None)? {
        return Ok(found);
    }
    let mut last = Err(OFFLINE.to_owned());
    for refresh in [false, true] {
        let lists = match lists(refresh).await? {
            Ok(lists) => lists,
            Err(text) => return Ok(Err(text)),
        };
        last = find(Some(&lists))?.unwrap_or_else(|| Err(OFFLINE.to_owned()));
        if last.is_ok() {
            break;
        }
    }
    Ok(last)
}

/// Lower case, without the marks that Slack or a keyboard puts around a name.
fn plain(text: &str) -> String {
    let text = text.trim().trim_start_matches(['<', '#', '@']);
    fold(text.split(['|', '>']).next().unwrap_or_default())
        .trim()
        .to_owned()
}
fn fold(text: &str) -> String {
    text.to_lowercase()
        .chars()
        .filter(|c| *c != '\u{307}')
        .map(|c| if c == 'ı' { 'i' } else { c })
        .collect()
}
/// An exact name wins. Otherwise every word must begin a word of the name.
fn matches<'a>(items: &'a [Item], wanted: &str) -> Vec<&'a Item> {
    let wanted = plain(wanted);
    if wanted.is_empty() {
        return Vec::new();
    }
    let exact: Vec<_> = items
        .iter()
        .filter(|i| {
            [&i.id, &i.name, &i.full]
                .iter()
                .any(|name| plain(name) == wanted)
        })
        .collect();
    if !exact.is_empty() {
        return exact;
    }
    items
        .iter()
        .filter(|i| {
            let name = plain(&format!("{} {}", i.name, i.full));
            wanted.split_whitespace().all(|word| {
                name.split(|c: char| !c.is_alphanumeric())
                    .any(|part| part.starts_with(word))
            })
        })
        .collect()
}
/// Everybody who could have this name, also next to an exact match. Whoever
/// asks wants to know if a name is unique.
pub(super) fn alike<'a>(people: &'a [Item], wanted: &str) -> Vec<&'a Item> {
    let exact = plain(wanted);
    let wanted = fold(wanted);
    let words: Vec<_> = wanted
        .split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect();
    people
        .iter()
        .filter(|p| {
            let name = fold(&format!("{} {}", p.name, p.full));
            [&p.id, &p.name, &p.full]
                .iter()
                .any(|name| !exact.is_empty() && plain(name) == exact)
                || !words.is_empty()
                    && words.iter().all(|word| {
                        name.split(|c: char| !c.is_alphanumeric())
                            .any(|part| part.starts_with(word))
                    })
        })
        .collect()
}
fn listed<'a>(items: impl IntoIterator<Item = &'a Item>) -> String {
    let items: Vec<_> = items.into_iter().collect();
    let same = |i: &Item| {
        items
            .iter()
            .filter(|o| plain(&o.name) == plain(&i.name))
            .count()
            > 1
    };
    let mut names: Vec<_> = items
        .iter()
        .take(8)
        .map(|i| match (same(i), i.full.is_empty()) {
            (false, true) => i.name.clone(),
            (false, false) => format!("{} ({})", i.name, i.full),
            (true, true) => format!("{} ({})", i.name, i.id),
            (true, false) => format!("{} ({}, {})", i.name, i.full, i.id),
        })
        .collect();
    if items.len() > 8 {
        names.push("…".into());
    }
    names.join(", ")
}
fn one<'a>(items: &'a [Item], wanted: &str, nobody: impl FnOnce() -> String) -> Asked<&'a Item> {
    match matches(items, wanted).as_slice() {
        [] => Err(nobody()),
        [item] => Ok(item),
        many => Err(format!(
            "“{}” matches more than one name: {}. Which one do you mean?",
            wanted.trim(),
            listed(many.iter().copied())
        )),
    }
}
fn saved_item(db: &Connection, id: &str) -> Db<Item> {
    Ok(Item {
        id: id.to_owned(),
        name: label(db, id)?,
        full: String::new(),
        joins: false,
    })
}
fn saved_channels(db: &Connection, repo: &str) -> Db<Vec<Item>> {
    Saved::of(db, repo)?
        .iter()
        .map(|link| saved_item(db, &link.channel))
        .collect()
}
/// The linked channel that was meant. Naming it is optional for a single one.
fn linked<'a>(items: &'a [Item], wanted: &str, repo: &str) -> Asked<&'a Item> {
    match items {
        [] => Err(format!("No Slack channel is linked to {repo} yet.")),
        [only] if wanted.trim().is_empty() => Ok(only),
        _ if wanted.trim().is_empty() => Err(format!(
            "Which Slack channel do you mean: {}?",
            listed(items)
        )),
        _ => one(items, wanted, || {
            format!(
                "“{}” is not linked to {repo}. Linked channels: {}.",
                wanted.trim(),
                listed(items)
            )
        }),
    }
}

/// Where the change goes, with IDs in place of the names.
struct Place {
    team: String,
    channel: Item,
    saved: Option<Saved>,
    ask: People,
    approve: People,
    names: Vec<(String, String)>,
}
impl Channel {
    fn place(
        &self,
        db: &Connection,
        repo: &str,
        lists: Option<&Lists>,
    ) -> Result<Option<Asked<Place>>> {
        let known = saved_channels(db, repo)?;
        let wanted = self.channel.trim();
        let mut channel = match matches(&known, wanted).as_slice() {
            [item] => Some((*item).clone()),
            [] if wanted.is_empty() && !known.is_empty() => match linked(&known, wanted, repo) {
                Ok(item) => Some(item.clone()),
                Err(text) => return Ok(Some(Err(text))),
            },
            [] if wanted.is_empty() => {
                return Ok(Some(Err(format!(
                    "Which Slack channel should I link to {repo}?"
                ))));
            }
            _ => None,
        };
        if channel.is_none() {
            let Some(lists) = lists else {
                return Ok(None);
            };
            channel = match one(&lists.channels, wanted, || {
                format!(
                    "Slack shows the app no channel “{wanted}”. Check its name. A private channel appears after someone invites the app to it in Slack."
                )
            }) {
                Ok(item) => Some(Item {
                    name: format!("#{}", item.name),
                    ..item.clone()
                }),
                Err(text) => return Ok(Some(Err(text))),
            };
        }
        let mut channel = channel.unwrap();
        let team = match Saved::of(db, repo)?
            .into_iter()
            .find(|s| s.channel == channel.id)
        {
            Some(saved) => saved.team,
            None => match lists {
                Some(lists) => lists.team.clone(),
                None => return Ok(None),
            },
        };
        let saved = Saved::at(db, &team, &channel.id)?;
        if let Some(other) = saved.as_ref().filter(|s| s.repo != repo) {
            return Ok(Some(Err(format!(
                "{} is linked to {}. Remove it there first.",
                channel.name, other.repo
            ))));
        }
        if saved.is_none()
            && (self.ask.only.is_empty() && self.ask.add.is_empty()
                || self.approve.only.is_empty() && self.approve.add.is_empty())
        {
            return Ok(Some(Err(format!(
                "Who can ask for work in {}, and who can approve it?",
                channel.name
            ))));
        }
        // Slack may have renamed the channel, or the app has left it.
        if let Some(fresh) = lists.and_then(|l| l.channels.iter().find(|c| c.id == channel.id)) {
            channel.name = format!("#{}", fresh.name);
            channel.joins = fresh.joins;
        }
        let mut names = vec![(
            channel.id.clone(),
            channel.name.trim_start_matches('#').to_owned(),
        )];
        let mut change =
            |people: &People, now: &[String], verb: &str| -> Result<Option<Asked<People>>> {
                let mut found = People::default();
                if !people.given() {
                    return Ok(Some(Ok(found)));
                }
                let mut current = now
                    .iter()
                    .map(|id| saved_item(db, id))
                    .collect::<Db<Vec<_>>>()?;
                for person in &mut current {
                    if let Some(fresh) =
                        lists.and_then(|l| l.people.iter().find(|p| p.id == person.id))
                    {
                        *person = fresh.clone();
                    }
                }
                for name in &people.remove {
                    match one(&current, name, || {
                        format!(
                            "“{name}” is not among those who can {verb} in {}: {}.",
                            channel.name,
                            listed(&current)
                        )
                    }) {
                        Ok(person) => found.remove.push(person.id.clone()),
                        // Their name may only be in Slack's list.
                        Err(_) if lists.is_none() => return Ok(None),
                        Err(text) => return Ok(Some(Err(text))),
                    }
                }
                for (wanted, target) in [
                    (&people.only, &mut found.only),
                    (&people.add, &mut found.add),
                ] {
                    for name in wanted {
                        let Some(lists) = lists else {
                            return Ok(None);
                        };
                        match one(&lists.people, name, || {
                            format!("Slack lists no person named “{name}”. Check the name.")
                        }) {
                            Ok(person) => {
                                names.push((person.id.clone(), person.name.clone()));
                                target.push(person.id.clone());
                            }
                            Err(text) => return Ok(Some(Err(text))),
                        }
                    }
                }
                if found.after(now).is_empty() {
                    return Ok(Some(Err(format!(
                        "At least one person must be able to {verb} in {}. Who should it be?",
                        channel.name
                    ))));
                }
                Ok(Some(Ok(found)))
            };
        let empty = Vec::new();
        let (now_ask, now_approve) = saved
            .as_ref()
            .map_or((&empty, &empty), |s| (&s.ask, &s.approve));
        let ask = match change(&self.ask, now_ask, "ask")? {
            Some(Ok(ask)) => ask,
            Some(Err(text)) => return Ok(Some(Err(text))),
            None => return Ok(None),
        };
        let approve = match change(&self.approve, now_approve, "approve")? {
            Some(Ok(approve)) => approve,
            Some(Err(text)) => return Ok(Some(Err(text))),
            None => return Ok(None),
        };
        Ok(Some(Ok(Place {
            team,
            channel,
            saved,
            ask,
            approve,
            names,
        })))
    }

    /// Code access belongs to an agent that replies.
    fn question(&self, saved: Option<&Saved>) -> Option<String> {
        let replies = self.reply.unwrap_or(saved.is_some_and(|s| s.respond));
        (!replies && self.code == Some(true)).then(|| {
            format!(
                "The agent reads code only where it replies. Should it also reply in {}?",
                self.name
            )
        })
    }

    async fn resolve(&mut self, app: &App, repo: &str) -> Result<Asked<()>> {
        let place = match locate(|lists| self.place(&app.db.0.lock().unwrap(), repo, lists)).await?
        {
            Ok(place) => place,
            Err(text) => return Ok(Err(text)),
        };
        self.channel = place.channel.id;
        self.name = place.channel.name;
        self.ask = place.ask;
        self.approve = place.approve;
        let db = app.db.0.lock().unwrap();
        if let Some(question) = self.question(place.saved.as_ref()) {
            return Ok(Err(question));
        }
        // The review names people before the change is saved.
        directory::remember(&db, &place.names)?;
        self.plan = Some(Plan {
            team: place.team,
            join: place.channel.joins,
        });
        Ok(Ok(()))
    }

    fn stage(&mut self, tx: &Transaction<'_>, repo: &str, impact: &mut Impact) -> Result<String> {
        let plan = self.plan.as_ref().ok_or_else(unresolved)?;
        let (team, channel, name) = (&plan.team, &self.channel, &self.name);
        let now = Saved::at(tx, team, channel)?;
        if now.as_ref().is_some_and(|s| s.repo != repo) {
            return Err(Problem::conflict(TAKEN));
        }
        let old = |pick: fn(&Saved) -> bool| now.as_ref().is_some_and(pick);
        let respond = self.reply.unwrap_or(old(|s| s.respond));
        let none = Vec::new();
        let (asked, approved) = now
            .as_ref()
            .map_or((&none, &none), |s| (&s.ask, &s.approve));
        let next = Link {
            repo: repo.to_owned(),
            team: team.clone(),
            channel: channel.clone(),
            requesters: self.ask.after(asked).join(","),
            approvers: self.approve.after(approved).join(","),
            prompt: match (&self.instructions, &now) {
                (Some(text), _) => text.trim().to_owned(),
                (None, Some(saved)) => saved.prompt.clone(),
                (None, None) => DEFAULT_TASK.to_owned(),
            },
            enabled: self
                .accept
                .unwrap_or(now.as_ref().is_none_or(|s| s.enabled)),
            respond,
            // An agent that starts to reply also reads the code, unless told not to.
            code: respond && self.code.unwrap_or(!old(|s| s.respond) || old(|s| s.code)),
            join: plan.join,
        };
        next.validate()?;

        let people = |list: &[String]| -> Db<String> {
            let names = list
                .iter()
                .map(|id| label(tx, id))
                .collect::<Db<Vec<_>>>()?;
            Ok(names.join(", "))
        };
        let choice = |on: bool, yes: &str, no: &str| (if on { yes } else { no }).to_owned();
        let accepts = |on| choice(on, "Accepted", "Paused");
        let replies = |on| choice(on, "Replies in Slack", "Does not reply");
        let reads = |on| {
            choice(
                on,
                "Can read this project’s code",
                "Reads only the Slack thread",
            )
        };
        let after = [
            ("Requests", accepts(next.enabled)),
            ("Can ask", people(&ids(&next.requesters))?),
            ("Can approve", people(&ids(&next.approvers))?),
            ("Agent instructions", next.prompt.clone()),
            ("Agent", replies(next.respond)),
            ("Access", reads(next.code)),
        ];
        let before = match &now {
            None => vec![None; after.len()],
            Some(s) => vec![
                Some(accepts(s.enabled)),
                Some(people(&s.ask)?),
                Some(people(&s.approve)?),
                Some(s.prompt.clone()),
                Some(replies(s.respond)),
                Some(reads(s.code)),
            ],
        };
        for ((label, after), before) in after.into_iter().zip(before) {
            if before.as_ref() != Some(&after) {
                impact.fields.push(Field {
                    label: label.into(),
                    before,
                    after: Some(after),
                });
            }
        }
        if impact.fields.is_empty() {
            return Err(Problem::invalid(ACTIVE));
        }

        if next.enabled && next.join {
            impact
                .warnings
                .push(format!("The app joins {name} in Slack."));
        }
        if now.is_none() && next.enabled {
            impact.warnings.push(format!(
                "Mentioning the app in {name} starts a request for {repo}."
            ));
        }
        if next.respond && !old(|s| s.respond) {
            impact.warnings.push(format!(
                "The agent replies in {name}, from the next request on. Everyone in the channel can read its replies. It works on the project's computer and can use everything that a job can reach there. Only people who can ask reach it."
            ));
            impact.note("Lets Slack requests start an agent on the project's computer.");
        }
        if next.code && !old(|s| s.code) {
            impact.note("Lets the channel agent read this project’s code.");
            impact.warnings.push(format!(
                "The agent gets a private copy of the default branch of {repo}. Everyone in {name} can read its replies. Its changes to the copy are thrown away."
            ));
        }
        let added = |list: &str, before: &[String]| -> Vec<String> {
            ids(list)
                .into_iter()
                .filter(|id| !before.contains(id))
                .collect()
        };
        if now.is_some() {
            for (list, before, verb) in [
                (&next.requesters, asked, "start requests"),
                (&next.approvers, approved, "approve requests"),
            ] {
                let new = added(list, before);
                if !new.is_empty() {
                    impact
                        .warnings
                        .push(format!("{} can {verb} in {name}.", people(&new)?));
                }
            }
        }
        if !configure(tx, &next)? {
            return Err(Problem::conflict(TAKEN));
        }
        if crate::workflow::requests::connect(tx, repo)? {
            impact.warnings.push(
                "The workflow gets a Slack trigger with two steps, Define and Approve.".into(),
            );
        }
        self.check = next.check();
        Ok(format!("slack:{channel}"))
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Removal {
    #[serde(default)]
    channel: String,
    #[serde(skip_deserializing)]
    name: String,
    #[serde(skip)]
    team: String,
}
impl Removal {
    async fn resolve(&mut self, app: &App, repo: &str) -> Result<Asked<()>> {
        let found = locate(|lists| {
            let db = app.db.0.lock().unwrap();
            let mut items = saved_channels(&db, repo)?;
            let mut wanted = self.channel.clone();
            // A channel can be saved without a name. Slack knows it.
            if let Some(lists) = lists {
                for item in &mut items {
                    if let Some(fresh) = lists.channels.iter().find(|c| c.id == item.id) {
                        item.name = format!("#{}", fresh.name);
                    }
                }
            } else if items.iter().any(|i| i.name == i.id) && matches(&items, &wanted).is_empty() {
                return Ok(None);
            }
            wanted.truncate(wanted.trim_end().len());
            Ok(Some(linked(&items, &wanted, repo).cloned()))
        })
        .await?;
        let item = match found {
            Ok(item) => item,
            Err(text) => return Ok(Err(text)),
        };
        let db = app.db.0.lock().unwrap();
        self.team = Saved::of(&db, repo)?
            .into_iter()
            .find(|s| s.channel == item.id)
            .ok_or_else(unresolved)?
            .team;
        self.channel = item.id;
        self.name = item.name;
        Ok(Ok(()))
    }
    fn stage(&self, tx: &Transaction<'_>, repo: &str, impact: &mut Impact) -> Result<String> {
        if Saved::at(tx, &self.team, &self.channel)?.is_none_or(|s| s.repo != repo) {
            return Err(Problem::conflict("This channel is no longer linked."));
        }
        forget_channel(tx, &self.team, &self.channel)?;
        impact.alone("Removes a linked Slack channel.");
        impact.warnings.push(format!(
            "Mentions in {} no longer start requests, and open requests there stop. Earlier requests stay in Requests.",
            self.name
        ));
        Ok(format!("slack:{}", self.channel))
    }
}

/// A workflow message names exactly one person or #channel. IDs never come
/// from the model. An ambiguous directory match becomes an operator question.
pub(crate) async fn message_recipient(wanted: &str) -> Result<Asked<notify::Recipient>> {
    let channel = wanted.trim().starts_with('#');
    let candidate = wanted.trim().trim_start_matches(['#', '@']);
    if (candidate.len() >= 9 && valid_id(candidate, "TUWCG"))
        || wanted.contains("<@")
        || wanted.contains("<#")
    {
        return Ok(Err(
            "Name the Slack person or #channel instead of supplying an ID.".into(),
        ));
    }
    locate(|lists| Ok(lists.map(|lists| {
        let items = if channel { &lists.channels } else { &lists.people };
        one(items, wanted, || if channel {
            format!("Slack lists no channel named {wanted}. Check the name; for a private channel, invite the bot first.")
        } else { format!("Slack lists no person named “{wanted}”. Check the name.") })
        .map(|item| notify::Recipient { team: lists.team.clone(), id: item.id.clone(), name: if channel { format!("#{}", item.name) } else { item.name.clone() } })
    }))).await
}

/// Who gets the direct message of a Slack step for one GitHub author.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Recipient {
    github: String,
    #[serde(default)]
    person: String,
    #[serde(default)]
    remove: bool,
    #[serde(skip)]
    team: String,
    #[serde(skip)]
    account: Option<i64>,
}
impl Recipient {
    fn now(&self, db: &Connection) -> Db<Option<(String, String)>> {
        db.query_row(
            "SELECT team,member FROM contacts WHERE login=lower(?)",
            [&self.github],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
    }
    async fn resolve(&mut self, app: &App) -> Result<Asked<()>> {
        self.github = self.github.trim().trim_start_matches('@').to_owned();
        if !notify::valid_login(&self.github) {
            return Ok(Err("Which GitHub username should I link?".into()));
        }
        if self.remove {
            let Some((team, member)) = self.now(&app.db.0.lock().unwrap())? else {
                return Ok(Err(format!("{} has no linked Slack account.", self.github)));
            };
            (self.team, self.person) = (team, member);
            return Ok(Ok(()));
        }
        if self.person.trim().is_empty() {
            return Ok(Err(format!(
                "Which Slack account belongs to {}?",
                self.github
            )));
        }
        let found = locate(|lists| {
            Ok(lists.map(|lists| {
                one(&lists.people, &self.person, || {
                    format!(
                        "Slack lists no person named “{}”. Check the name.",
                        self.person.trim()
                    )
                })
                .map(|person| (lists.team.clone(), person.clone()))
            }))
        })
        .await?;
        let (team, person) = match found {
            Ok(found) => found,
            Err(text) => return Ok(Err(text)),
        };
        self.team = team;
        self.person.clone_from(&person.id);
        self.account = match self.contact().account().await {
            Ok(id) => Some(id),
            Err(StatusCode::CONFLICT) => {
                return Ok(Err(format!(
                    "GitHub or Slack did not confirm that {} and {} are active accounts of people.",
                    self.github, person.name
                )));
            }
            Err(_) => {
                return Ok(Err(format!(
                    "GitHub did not show the account {}. Check the username and the GitHub connection.",
                    self.github
                )));
            }
        };
        directory::remember(&app.db.0.lock().unwrap(), &[(person.id, person.name)])?;
        Ok(Ok(()))
    }
    fn contact(&self) -> notify::Contact {
        notify::Contact::new(&self.github, &self.team, &self.person, self.remove)
    }
    fn stage(&self, tx: &Transaction<'_>, impact: &mut Impact) -> Result<String> {
        let now = self.now(tx)?;
        let old = now
            .as_ref()
            .map(|(_, member)| label(tx, member))
            .transpose()?;
        if !self.remove
            && now
                .as_ref()
                .is_some_and(|(_, member)| *member == self.person)
        {
            return Err(Problem::invalid(ACTIVE));
        }
        if let Some((team, member)) = &now {
            notify::Contact::new(&self.github, team, member, true).save(tx, None)?;
        } else if self.remove {
            return Err(Problem::conflict("This person is no longer linked."));
        }
        if !self.remove {
            let account = Some(self.account.ok_or_else(unresolved)?);
            if !self.contact().save(tx, account)? {
                return Err(Problem::conflict(
                    "This GitHub account is already linked under another username.",
                ));
            }
            impact.warnings.push(format!(
                "In every project, Slack steps send messages about pull requests of {} to this person. Make sure both accounts belong to them.",
                self.github
            ));
        }
        impact.fields.push(Field {
            label: "Slack account".into(),
            before: Some(old.unwrap_or_else(|| "Not linked".into())),
            after: Some(if self.remove {
                "Not linked".into()
            } else {
                label(tx, &self.person)?
            }),
        });
        Ok(format!("github:{}", self.github))
    }
}

/// The agent that looks for the Slack account of an author who is not linked.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Finder {
    /// Its name. Without one nobody looks for people.
    #[serde(default)]
    agent: String,
}
impl Finder {
    fn stage(&mut self, tx: &Transaction<'_>, impact: &mut Impact) -> Result<String> {
        let wanted = self.agent.trim();
        let chosen = if wanted.is_empty() {
            None
        } else {
            let found = tx
                .query_row(
                    "SELECT id,name FROM agents WHERE name=?1 COLLATE NOCASE OR id=?1",
                    [wanted],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                )
                .optional()?;
            Some(found.ok_or_else(|| {
                Problem::invalid(format!(
                    "There is no agent “{wanted}”. Choose one by its name."
                ))
            })?)
        };
        let now = Task::People.agent(tx)?;
        if now.as_ref().map(|(id, ..)| id) == chosen.as_ref().map(|(id, _)| id) {
            return Err(Problem::invalid(ACTIVE));
        }
        people::assign(tx, chosen.as_ref().map(|(id, _)| id.as_str()))?;
        let nobody = || "Nobody".to_owned();
        self.agent = chosen.map_or_else(String::new, |(_, name)| name);
        impact.fields.push(Field {
            label: "Finds people".into(),
            before: Some(now.map_or_else(nobody, |(_, name, _)| name)),
            after: Some(if self.agent.is_empty() {
                nobody()
            } else {
                self.agent.clone()
            }),
        });
        impact.warnings.push(
            if self.agent.is_empty() {
                "In every project, authors without a linked Slack account get no messages."
            } else {
                "In every project, this agent looks for the Slack account of an author who is not linked. It works on the project's computer and uses the access to Slack that it has there."
            }
            .into(),
        );
        Ok("slack:people".into())
    }
}

/// Continues a request that stopped. Nothing is approved here.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Retry {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    resend: bool,
    #[serde(skip)]
    device: String,
}
impl Retry {
    fn resolve(&mut self, app: &App, actor: &Access, repo: &str) -> Result<Asked<()>> {
        self.device.clone_from(&actor.device);
        if self.id != 0 {
            return Ok(Ok(()));
        }
        let stopped = app
            .db
            .0
            .lock()
            .unwrap()
            .prepare("SELECT id FROM requests WHERE repo=? AND source='slack' AND (state IN ('Blocked','Uncertain','Missing')
                OR id IN (SELECT request FROM request_work WHERE state='Blocked')) ORDER BY id DESC LIMIT 10")?
            .query_map([repo], |r| r.get::<_, i64>(0))?
            .collect::<Db<Vec<_>>>()?;
        match stopped.as_slice() {
            [] => Ok(Err(
                "No Slack request of this project is waiting for a retry.".into(),
            )),
            [id] => {
                self.id = *id;
                Ok(Ok(()))
            }
            many => {
                let names: Vec<_> = many.iter().map(|id| format!("#{id}")).collect();
                Ok(Err(format!(
                    "Which request should I retry: {}?",
                    names.join(", ")
                )))
            }
        }
    }
    fn stage(&self, tx: &Transaction<'_>, repo: &str, impact: &mut Impact) -> Result<String> {
        let (state, revision) = tx
            .query_row(
                "SELECT state,revision FROM requests WHERE repo=? AND id=? AND source='slack'",
                params![repo, self.id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
            )
            .optional()?
            .ok_or_else(|| Problem::invalid("Choose a Slack request of the selected project."))?;
        impact.dependencies.push(format!("{state}/{revision}"));
        impact.alone("Continues a Slack request.");
        impact.warnings.push(match (state.as_str(), self.resend) {
            ("Approved" | "Declined" | "Defined", _) => format!(
                "Starts the steps that follow the definition of request #{} with the present workflow.",
                self.id
            ),
            ("Blocked", _) => format!(
                "The agent reads request #{} again and replies in its Slack thread, with the channel’s present settings.",
                self.id
            ),
            (_, true) => format!(
                "Posts the last reply to request #{} again. Check in Slack first that it is not there.",
                self.id
            ),
            _ => format!("Looks again for the reply to request #{} in Slack.", self.id),
        });
        if !replies::retry_in(
            tx,
            self.id,
            revision,
            &self.device,
            self.resend && state != "Blocked",
        )? {
            return Err(Problem::conflict(
                "This request cannot be retried now. Its channel must accept requests, and the agent only continues requests that started after its replies were turned on. Work that followed an approval starts again only if it stopped before a coding step pushed something.",
            ));
        }
        Ok(format!("request:{}", self.id))
    }
}

fn unresolved() -> Problem {
    Problem::conflict("The Slack settings changed. Ask for a new suggestion.")
}

/// The part of the project operations that belongs to Slack.
#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Edit {
    SlackChannel(Box<Channel>),
    RemoveSlackChannel(Removal),
    SlackRecipient(Recipient),
    SlackFinder(Finder),
    RetryRequest(Retry),
}
impl Edit {
    /// Turns names into IDs. A text asks for what is missing instead.
    pub(crate) async fn resolve(
        &mut self,
        app: &App,
        actor: &Access,
        repo: &str,
    ) -> Result<Asked<()>> {
        match self {
            Self::SlackChannel(edit) => edit.resolve(app, repo).await,
            Self::RemoveSlackChannel(edit) => edit.resolve(app, repo).await,
            Self::SlackRecipient(edit) => edit.resolve(app).await,
            Self::SlackFinder(_) => Ok(Ok(())),
            Self::RetryRequest(edit) => edit.resolve(app, actor, repo),
        }
    }
    pub(crate) fn stage(
        &mut self,
        tx: &Transaction<'_>,
        repo: &str,
        impact: &mut Impact,
    ) -> Result<String> {
        match self {
            Self::SlackChannel(edit) => edit.stage(tx, repo, impact),
            Self::RemoveSlackChannel(edit) => edit.stage(tx, repo, impact),
            Self::SlackRecipient(edit) => edit.stage(tx, impact),
            Self::SlackFinder(edit) => edit.stage(tx, impact),
            Self::RetryRequest(edit) => edit.stage(tx, repo, impact),
        }
    }
    /// What Slack must confirm at the moment of approval.
    pub(crate) fn check(&self) -> Option<&Check> {
        match self {
            Self::SlackChannel(edit) => edit.check.as_ref(),
            _ => None,
        }
    }
    pub(crate) fn title(&self) -> String {
        match self {
            Self::SlackChannel(edit) => format!("Slack channel · {}", edit.name),
            Self::RemoveSlackChannel(edit) => format!("Remove Slack channel · {}", edit.name),
            Self::SlackRecipient(edit) => format!("Slack recipient · {}", edit.github),
            Self::SlackFinder(_) => "Who finds people in Slack".into(),
            Self::RetryRequest(edit) => format!("Retry Slack request #{}", edit.id),
        }
    }
    /// A retry follows the settings that make it work.
    pub(crate) fn last(&self) -> bool {
        matches!(self, Self::RetryRequest(_))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn people() -> Vec<Item> {
        [
            ("U1", "ahmet", "Ahmet Yılmaz"),
            ("U2", "Ahmet K", "Ahmet Kaya"),
            ("U3", "İpek", ""),
            ("U4", "ada", "Ada Lovelace"),
        ]
        .map(|(id, name, full)| Item {
            id: id.into(),
            name: name.into(),
            full: full.into(),
            joins: false,
        })
        .into()
    }
    fn found(wanted: &str) -> String {
        matches(&people(), wanted)
            .iter()
            .map(|i| i.id.as_str())
            .collect()
    }

    #[test]
    fn names_are_found_as_people_say_them() {
        assert_eq!(found("Ahmet"), "U1");
        assert_eq!(found("ahmet kaya"), "U2");
        assert_eq!(found("AHMET YILMAZ"), "U1");
        assert_eq!(found("ipek"), "U3");
        assert_eq!(found("@Lovelace"), "U4");
        assert_eq!(found("<@U2>"), "U2");
        assert_eq!(found("a"), "U1U2U4");
        assert_eq!(found("lace"), "");
        assert_eq!(found(" "), "");
        let text = one(&people(), "a", String::new).err().unwrap();
        assert!(text.contains("Ahmet K (Ahmet Kaya)"), "{text}");
    }

    #[test]
    fn a_search_for_a_unique_name_finds_everybody_who_has_it() {
        let people: Vec<_> = [
            ("U1", "Ada Lovelace", ""),
            ("U2", "ada.l", "Ada Lovelace-Byron"),
            ("U3", "Ada Lovelace (Design)", ""),
            ("U4", "Ops | on call", "Ada Lovelace"),
            ("U5", "Ada", "Ada Byron"),
            ("U6", "🦊", ""),
        ]
        .map(|(id, name, full)| Item {
            id: id.into(),
            name: name.into(),
            full: full.into(),
            joins: false,
        })
        .into();
        let found = |wanted| -> String { alike(&people, wanted).iter().map(|p| &*p.id).collect() };
        assert_eq!(found("Ada Lovelace"), "U1U2U3U4");
        assert_eq!(found("ada lovelace-byron"), "U2");
        assert_eq!(found("U5"), "U5");
        assert_eq!(found("🦊"), "U6");
        assert_eq!(found("-"), "");
    }

    #[test]
    fn a_change_of_people_keeps_the_others() {
        let list = |ids: &[&str]| ids.iter().map(|id| (*id).to_owned()).collect::<Vec<_>>();
        let now = list(&["U1", "U2"]);
        let change = |only: &[&str], add: &[&str], remove: &[&str]| {
            People {
                only: list(only),
                add: list(add),
                remove: list(remove),
            }
            .after(&now)
            .join(",")
        };
        assert_eq!(change(&[], &["U3", "U1"], &["U2"]), "U1,U3");
        assert_eq!(change(&["U4"], &[], &[]), "U4");
        assert_eq!(change(&[], &[], &[]), "U1,U2");
    }
}
