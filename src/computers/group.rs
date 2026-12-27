//! The processes of a job. An agent gives each command a group or a session of
//! its own, so ending the group of the agent alone would leave them running.
use rustix::process::{Pid, Signal, kill_process, kill_process_group};
use std::{
    collections::BTreeMap,
    fs,
    io::{self, Read},
    path::Path,
    process::{Command, Stdio},
    sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};
use tokio::process::Child;

/// One process. With the time it started, a number that was given to another
/// process in the meantime is not mistaken for it.
#[derive(Clone, Debug, PartialEq)]
struct Process {
    id: u32,
    parent: u32,
    group: u32,
    start: String,
}
/// The groups that run now, each with the commands that could outlive it.
struct Groups {
    /// This program ends, so nothing may start any more.
    closed: bool,
    all: BTreeMap<u32, Vec<Process>>,
}
impl Groups {
    const fn new() -> Self {
        Self {
            closed: false,
            all: BTreeMap::new(),
        }
    }
}
static GROUPS: Mutex<Groups> = Mutex::new(Groups::new());
/// How many groups are being ended.
static ENDING: AtomicUsize = AtomicUsize::new(0);
const LIST_TIME: Duration = Duration::from_secs(2);

/// Ends everything that a program of a job started, also when its future is
/// dropped.
pub(super) struct Group(Option<u32>);
impl Group {
    /// Starts the program of a job as the leader of a new group.
    pub fn start(command: &mut tokio::process::Command) -> io::Result<(Child, Self)> {
        let (child, id) = launch(&GROUPS, command)?;
        Ok((child, Self(Some(id))))
    }
    /// Remembers the commands that run now. Once their agent has ended, nothing
    /// else shows that they belong to it.
    pub async fn note(&self) {
        let Some(id) = self.0 else { return };
        let _ = tokio::task::spawn_blocking(move || {
            let found = list().map(|all| family(&all, id, &[]));
            if let (Some(found), Some(noted)) = (found, GROUPS.lock().unwrap().all.get_mut(&id)) {
                *noted = found;
            }
        })
        .await;
    }
    pub async fn end(mut self) {
        if let Some(id) = self.0.take() {
            ENDING.fetch_add(1, Ordering::AcqRel);
            let _ = tokio::task::spawn_blocking(move || release(id)).await;
        }
    }
}
impl Drop for Group {
    fn drop(&mut self) {
        let Some(id) = self.0.take() else { return };
        ENDING.fetch_add(1, Ordering::AcqRel);
        // Looking for the commands takes a moment, and this can be a thread
        // that other work needs. Nothing goes on in the group until then.
        signal_group(id, Signal::STOP);
        let ending = std::thread::Builder::new().spawn(move || release(id));
        if ending.is_err() {
            release(id);
        }
    }
}
/// The lock is held until the group is known. So the end of this program either
/// finds the group or comes first, and then nothing starts.
fn launch(
    groups: &Mutex<Groups>,
    command: &mut tokio::process::Command,
) -> io::Result<(Child, u32)> {
    let mut groups = groups.lock().unwrap();
    if groups.closed {
        return Err(io::Error::other("MergeYard is stopping on this computer."));
    }
    let child = command.process_group(0).spawn()?;
    let id = child
        .id()
        .ok_or_else(|| io::Error::other("It ended at once."))?;
    groups.all.insert(id, Vec::new());
    Ok((child, id))
}
/// Refuses everything new and returns what still runs.
fn close(groups: &Mutex<Groups>) -> BTreeMap<u32, Vec<Process>> {
    let mut groups = groups.lock().unwrap();
    groups.closed = true;
    groups.all.clone()
}
fn release(id: u32) {
    let noted = GROUPS.lock().unwrap().all.get(&id).cloned();
    end(id, &noted.unwrap_or_default());
    GROUPS.lock().unwrap().all.remove(&id);
    ENDING.fetch_sub(1, Ordering::AcqRel);
}
/// Waits until nothing of a stopped job writes to its folder any more.
pub(super) async fn settled() {
    for _ in 0..500 {
        if ENDING.load(Ordering::Acquire) == 0 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}
/// Jobs would outlive this program. Nothing can start after this.
pub(super) fn stop() {
    let all = close(&GROUPS);
    std::thread::scope(|scope| {
        for (id, noted) in &all {
            scope.spawn(|| end(*id, noted));
        }
    });
}

fn end(root: u32, noted: &[Process]) {
    let mut held: Vec<Process> = Vec::new();
    // A process that is stopped keeps its number and starts nothing. The others
    // can start something while they are looked up, so it looks again.
    if signal_group(root, Signal::STOP) || !noted.is_empty() {
        for _ in 0..5 {
            let Some(all) = list() else {
                eprintln!("Cannot list the processes of a job. Some could still run.");
                break;
            };
            let known: Vec<_> = noted.iter().chain(&held).cloned().collect();
            let mut new = family(&all, root, &known);
            new.retain(|p| !held.iter().any(|h| h.id == p.id));
            if new.is_empty() {
                break;
            }
            for process in &new {
                signal(process.id, Signal::STOP);
            }
            held.extend(new);
        }
    }
    // Whatever the search found, the program itself ends.
    signal_group(root, Signal::KILL);
    for process in held {
        signal(process.id, Signal::KILL);
    }
}
/// What belongs to a group but is not in it: everything that it or a known
/// process started, and the groups that those lead.
fn family(all: &[Process], root: u32, known: &[Process]) -> Vec<Process> {
    let own = std::process::id();
    let same = |p: &Process| known.iter().any(|k| k.id == p.id && k.start == p.start);
    let mut found: BTreeMap<u32, &Process> = all
        .iter()
        .filter(|p| p.group == root || same(p))
        .map(|p| (p.id, p))
        .collect();
    loop {
        let before = found.len();
        for p in all {
            // Only a process that belongs to the job can have made its group.
            if found.contains_key(&p.parent) || found.contains_key(&p.group) {
                found.insert(p.id, p);
            }
        }
        if found.len() == before {
            break;
        }
    }
    found
        .into_values()
        .filter(|p| p.group != root && p.id > 1 && p.id != own)
        .cloned()
        .collect()
}

/// Every process, or None when the system does not tell in time.
fn list() -> Option<Vec<Process>> {
    // A small Linux system can be without `ps`.
    if Path::new("/proc/self/stat").exists() {
        let all = fs::read_dir("/proc").ok()?.flatten();
        return Some(
            all.filter_map(|entry| stat(&fs::read_to_string(entry.path().join("stat")).ok()?))
                .collect(),
        );
    }
    let mut child = Command::new("ps")
        .args(["-A", "-o", "pid=,ppid=,pgid=,lstart="])
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut out = child.stdout.take()?;
    let (sender, text) = mpsc::channel();
    std::thread::spawn(move || {
        let mut text = Vec::new();
        let read = out.read_to_end(&mut text);
        let _ = sender.send(read.map(|_| text));
    });
    let until = Instant::now() + LIST_TIME;
    let text = text.recv_timeout(LIST_TIME).ok().and_then(Result::ok);
    let ended = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) if text.is_some() && Instant::now() < until => {
                std::thread::sleep(Duration::from_millis(2));
            }
            _ => {
                let _ = child.kill();
                // Even its end could take long.
                std::thread::spawn(move || child.wait());
                break false;
            }
        }
    };
    let text = text.filter(|_| ended)?;
    let text = String::from_utf8_lossy(&text);
    Some(text.lines().filter_map(row).collect())
}
/// Reads `ID parent group start`.
fn row(line: &str) -> Option<Process> {
    let mut parts = line.split_whitespace();
    let mut next = || parts.next()?.parse().ok();
    Some(Process {
        id: next()?,
        parent: next()?,
        group: next()?,
        start: parts.collect::<Vec<_>>().join(" "),
    })
}
/// Reads `ID (name) state parent group …`. The name can have any characters.
fn stat(text: &str) -> Option<Process> {
    let (id, rest) = text.split_once(" (")?;
    let (_, rest) = rest.rsplit_once(") ")?;
    let parts: Vec<_> = rest.split_whitespace().collect();
    Some(Process {
        id: id.parse().ok()?,
        parent: parts.get(1)?.parse().ok()?,
        group: parts.get(2)?.parse().ok()?,
        start: (*parts.get(19)?).into(),
    })
}
fn signal(id: u32, signal: Signal) {
    if let Some(id) = i32::try_from(id).ok().and_then(Pid::from_raw) {
        // It can have ended by itself.
        let _ = kill_process(id, signal);
    }
}
/// Whether the group was there.
fn signal_group(id: u32, signal: Signal) -> bool {
    let id = i32::try_from(id).ok().and_then(Pid::from_raw);
    id.is_some_and(|id| kill_process_group(id, signal).is_ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn process(id: u32, parent: u32, group: u32) -> Process {
        Process {
            id,
            parent,
            group,
            start: "now".into(),
        }
    }
    fn ids(found: &[Process]) -> Vec<u32> {
        found.iter().map(|p| p.id).collect()
    }

    #[test]
    fn only_processes_of_the_job_are_found() {
        let all = [
            process(10, 5, 10),
            process(11, 10, 10),
            // A command with its own group, and a member that lost its parent.
            process(20, 11, 20),
            process(21, 1, 20),
            // One that joined the group of a process that is not of the job.
            process(30, 11, 40),
            process(40, 5, 40),
            process(41, 40, 40),
            process(50, 1, 50),
        ];
        assert_eq!(ids(&family(&all, 10, &[])), [20, 21, 30]);
    }

    #[test]
    fn a_number_that_was_given_away_is_not_the_same_process() {
        let noted = [process(20, 11, 20), process(30, 11, 30)];
        let mut other = process(20, 1, 20);
        other.start = "later".into();
        let all = [other, process(30, 1, 30), process(31, 30, 30)];
        assert_eq!(ids(&family(&all, 10, &noted)), [30, 31]);
    }

    #[tokio::test]
    async fn nothing_starts_once_this_program_ends() {
        let groups = Mutex::new(Groups::new());
        let mut run = tokio::process::Command::new("true");
        let (mut child, id) = launch(&groups, &mut run).unwrap();
        child.wait().await.unwrap();
        assert!(close(&groups).contains_key(&id));
        assert!(launch(&groups, &mut run).is_err());
    }

    #[test]
    fn a_process_can_have_any_name() {
        let text = "12 (a) b (c)) S 3 45 45 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 777 0";
        let read = stat(text).unwrap();
        assert_eq!((read.id, read.parent, read.group), (12, 3, 45));
        assert_eq!(read.start, "777");
        let read = row(" 12  3 45 Sun Dec 27 20:00:00 2026").unwrap();
        assert_eq!((read.id, read.parent, read.group), (12, 3, 45));
        assert_eq!(read.start, "Sun Dec 27 20:00:00 2026");
        let own = std::process::id();
        assert!(list().unwrap().iter().any(|p| p.id == own));
    }
}
