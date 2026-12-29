//! Deletes what the jobs of this program left in Docker and no job has used
//! for long. Docker itself keeps all of it for ever.
//!
//! It touches only what carries the name of this program. The computer can be
//! a person's own, with containers and images of other work. The sign-in of
//! the agents and the home folders, with the caches of build tools, stay.
use super::{BUILDS, Docker, Here, Slot};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs, io,
    path::PathBuf,
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const DAY: u64 = 24 * 3600;
const UNUSED: u64 = 30 * DAY;
/// The most that the Docker of a job may leave behind, in bytes.
const MOST: f64 = 20e9;

/// What Docker does not know: when a job last used something, and what the
/// projects chose.
#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(default)]
struct Notes {
    /// When this last looked at everything.
    looked: u64,
    /// Volumes and images by name, with the time of their last use.
    used: BTreeMap<String, u64>,
    /// The projects that turned this off, each with its image.
    off: BTreeMap<String, String>,
}
static NOTES: Mutex<()> = Mutex::new(());
fn file(here: &Here) -> PathBuf {
    here.base.join(format!("containers-{}.json", here.name))
}
fn read(here: &Here) -> Notes {
    let text = fs::read(file(here)).ok();
    text.and_then(|text| serde_json::from_slice(&text).ok())
        .unwrap_or_default()
}
fn change<T>(here: &Here, change: impl FnOnce(&mut Notes) -> T) -> io::Result<T> {
    let _only = NOTES.lock().unwrap();
    let mut notes = read(here);
    let result = change(&mut notes);
    fs::create_dir_all(&here.base)?;
    let next = file(here).with_extension("new");
    fs::write(&next, serde_json::to_vec(&notes)?)?;
    fs::rename(next, file(here))?;
    Ok(result)
}
fn now() -> u64 {
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    now.map_or(0, |now| now.as_secs())
}
fn failed(reason: impl std::fmt::Display) -> String {
    format!("Cannot note what jobs use: {reason}")
}

/// A job uses these from now on.
pub(super) fn used(here: &Here, names: &[&str]) -> Result<(), String> {
    let now = now();
    change(here, |notes| {
        for name in names {
            notes.used.insert((*name).into(), now);
        }
    })
    .map_err(failed)
}
/// What a project chose. `project` is what the names of its volumes start with.
pub(super) fn chosen(here: &Here, project: &str, tidy: bool, image: &str) -> Result<(), String> {
    change(here, |notes| {
        if tidy {
            notes.off.remove(project);
        } else {
            notes.off.insert(project.into(), image.into());
        }
    })
    .map_err(failed)
}

/// Why something can go.
#[derive(Debug, PartialEq)]
enum Reason {
    Unused,
    Large,
}
impl Notes {
    fn volume(&self, name: &str, size: Option<f64>, now: u64) -> Option<Reason> {
        // A project's names go on with a dash, so none is the start of another.
        let of = |project: &String| {
            let rest = name.strip_prefix(project.as_str());
            rest.is_some_and(|rest| rest.starts_with('-'))
        };
        if self.off.keys().any(of) {
            return None;
        }
        let docker = name.contains("-docker-");
        if !docker && !name.contains("-source-") {
            return None;
        }
        if docker && size.is_some_and(|size| size > MOST) {
            return Some(Reason::Large);
        }
        self.unused(name, now)
    }
    fn image(&self, name: &str, now: u64) -> Option<Reason> {
        match self.off.values().any(|image| image == name) {
            true => None,
            false => self.unused(name, now),
        }
    }
    /// Something that no job of this version has used yet counts from the time
    /// when it was first seen.
    fn unused(&self, name: &str, now: u64) -> Option<Reason> {
        let used = self.used.get(name)?;
        (now.saturating_sub(*used) >= UNUSED).then_some(Reason::Unused)
    }
}
/// Reads a size as Docker writes it, such as `14.58GB`.
fn bytes(size: &str) -> Option<f64> {
    let at = size.find(|c: char| c.is_ascii_alphabetic())?;
    let unit = match &size[at..] {
        "B" => 1.0,
        "kB" => 1e3,
        "MB" => 1e6,
        "GB" => 1e9,
        "TB" => 1e12,
        _ => return None,
    };
    size[..at].trim().parse::<f64>().ok().map(|n| n * unit)
}

/// Looks once a day for as long as this program runs.
pub(in crate::computers) async fn daily(here: &Here) {
    loop {
        if now().saturating_sub(read(here).looked) >= DAY
            && let Some(docker) = Docker::find().await
            // Docker may not run now. The next try is in an hour.
            && let Err(reason) = tidy(here, &docker).await
        {
            eprintln!("Cannot clean up after earlier jobs: {reason}");
        }
        // A computer can sleep, so this asks the clock and not a long timer.
        tokio::time::sleep(Duration::from_secs(3600)).await;
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Volume {
    name: String,
    size: String,
}
async fn tidy(here: &Here, docker: &Docker) -> Result<(), String> {
    let owner = format!("label=mergeyard.owner={}", here.name);
    let volumes = ["volume", "ls", "-q", "--filter", &owner];
    let volumes = docker.read(&volumes).await?;
    let volumes: Vec<_> = volumes.lines().collect();
    let format = "{{.Repository}}:{{.Tag}}";
    let images = ["image", "ls", "--filter", &owner, "--format", format];
    let images = docker.read(&images).await?;
    let images: Vec<_> = images.lines().filter(|i| !i.contains('<')).collect();
    // Docker measures everything that it has, also what is not of this program.
    let sizes: BTreeMap<String, f64> = if volumes.iter().any(|name| name.contains("-docker-")) {
        let sizes = ["system", "df", "-v", "--format", "{{json .Volumes}}"];
        let sizes = docker.read_for(&sizes, Duration::from_secs(1800)).await?;
        let sizes: Vec<Volume> = serde_json::from_str(&sizes).map_err(|e| e.to_string())?;
        let size = |v: Volume| Some((v.name, bytes(&v.size)?));
        sizes.into_iter().filter_map(size).collect()
    } else {
        BTreeMap::new()
    };
    let start = now();
    change(here, |notes| {
        notes.looked = start;
        let there = |name: &str| volumes.contains(&name) || images.contains(&name);
        // One that a job has just begun to use is not in the lists yet.
        notes
            .used
            .retain(|name, used| there(name) || start.saturating_sub(*used) < DAY);
        for name in volumes.iter().chain(&images) {
            notes.used.entry((*name).into()).or_insert(start);
        }
    })
    .map_err(failed)?;

    for name in volumes {
        // While this holds it, no job takes it.
        let Some(_held) = Slot::reserve(name.into()) else {
            // It can be a long job.
            used(here, &[name])?;
            continue;
        };
        let reason = read(here).volume(name, sizes.get(name).copied(), now());
        if let Some(reason) = reason {
            // Docker refuses while a container still has it.
            gone(name, reason, docker.read(&["volume", "rm", name]).await);
        }
    }
    for name in images {
        // A job notes its image under the same lock before it starts.
        let _held = BUILDS.lock().await;
        if let Some(reason) = read(here).image(name, now()) {
            gone(name, reason, docker.read(&["image", "rm", name]).await);
        }
    }
    Ok(())
}
fn gone(name: &str, reason: Reason, done: Result<String, String>) {
    let why = match reason {
        Reason::Unused => "No job used it for 30 days.",
        Reason::Large => "It had more than 20 GB.",
    };
    match done {
        Ok(_) => eprintln!("Deleted {name} from Docker. {why}"),
        Err(reason) => eprintln!("Cannot delete {name} from Docker: {reason}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_old_or_large_files_of_jobs_go() {
        let now = 100 * DAY;
        let (old, new) = (now - UNUSED, now - UNUSED + 1);
        let notes = Notes {
            used: [
                ("m-a-docker-1", new),
                ("m-a-docker-2", old),
                ("m-a-source-x-1", old),
                ("m-a-source-y-1", new),
                ("m-a-home", old),
                ("m-sign-in", old),
                ("m-b-docker-1", old),
                ("job:old", old),
                ("job:new", new),
                ("job:b", old),
            ]
            .map(|(name, used)| (name.to_owned(), used))
            .into(),
            off: [("m-b".to_owned(), "job:b".to_owned())].into(),
            ..Notes::default()
        };
        let volume = |name: &str, size| notes.volume(name, Some(size), now);
        assert_eq!(volume("m-a-docker-1", 20e9), None);
        assert_eq!(volume("m-a-docker-1", 20.1e9), Some(Reason::Large));
        assert_eq!(volume("m-a-docker-2", 1.0), Some(Reason::Unused));
        assert_eq!(volume("m-a-source-x-1", 1.0), Some(Reason::Unused));
        for stays in ["m-a-source-y-1", "m-a-home", "m-sign-in", "m-b-docker-1"] {
            assert_eq!(volume(stays, 99e9), None, "{stays}");
        }
        // Nobody knows yet when it was used.
        assert_eq!(notes.volume("m-a-docker-3", None, now), None);
        assert_eq!(notes.image("job:old", now), Some(Reason::Unused));
        for stays in ["job:new", "job:b", "job:unknown"] {
            assert_eq!(notes.image(stays, now), None, "{stays}");
        }
    }

    #[test]
    fn a_size_of_docker_has_a_unit() {
        for (text, size) in [("0B", 0.0), ("4.5kB", 4500.0), ("20.5GB", 20.5e9)] {
            assert_eq!(bytes(text), Some(size));
        }
        for text in ["N/A", "", "12"] {
            assert_eq!(bytes(text), None);
        }
    }
}
