//! What goes on around a job while it runs, in the words of its computer. The
//! server keeps the last look and the page shows it, without knowing what any
//! of it means.
use serde::Serialize;

/// The answer to `Op::Look`, as JSON.
#[derive(Debug, Serialize)]
pub(super) struct Look<'a> {
    pub title: &'a str,
    pub facts: Vec<Fact>,
    pub parts: &'a [Part],
}
#[derive(Debug, Serialize)]
pub(super) struct Fact {
    pub name: &'static str,
    pub value: String,
    /// It says nothing any more once the job has ended.
    pub live: bool,
}
/// Something that the job started next to itself, with its log.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub(super) struct Part {
    pub id: String,
    pub name: String,
    pub about: String,
    pub state: String,
    pub log: String,
}

/// How many parts are kept. The oldest go first.
const PARTS: usize = 20;
/// Starts each container in the output of `SCRIPT`.
const MARK: char = '\u{1}';
/// Lists the containers of the job's own Docker, each with the end of its log.
pub(super) const SCRIPT: &str = r#"docker ps -a --format '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}' | head -n 20 |
while IFS= read -r line; do
  printf '\001%s\n' "$line"
  docker logs --tail 300 "$(printf %s "$line" | cut -f1)" 2>&1 </dev/null | tail -c 20000 | sed 's/\x1b\[[0-9;]*[A-Za-z]//g'
  echo
done"#;

/// What earlier looks at the same job have seen.
#[derive(Default)]
pub(super) struct Seen {
    most: f64,
    pub parts: Vec<Part>,
}
impl Seen {
    /// Reads `CPU|used / limit` as `docker stats` prints it.
    pub fn stats(&mut self, text: &str) -> Vec<Fact> {
        let Some((cpu, memory)) = text.trim().split_once('|') else {
            return Vec::new();
        };
        let fact = |name, value, live| Fact { name, value, live };
        let mut facts = vec![fact("CPU", cpu.trim().into(), true)];
        let mut sizes = memory.split('/').map(bytes);
        if let (Some(Some(used)), Some(Some(limit))) = (sizes.next(), sizes.next()) {
            self.most = self.most.max(used);
            let of = |used| format!("{} of {}", size(used), size(limit));
            facts.push(fact("Memory", of(used), true));
            facts.push(fact("Most memory seen", of(self.most), false));
        }
        facts
    }
    /// Reads the output of `SCRIPT`. A container that is gone keeps its log.
    pub fn containers(&mut self, text: &str) {
        let mut now = Vec::new();
        for block in text.split(MARK).skip(1) {
            let (head, log) = block.split_once('\n').unwrap_or((block, ""));
            let mut fields = head.split('\t').map(str::to_owned);
            let mut next = || fields.next().unwrap_or_default();
            now.push(Part {
                id: next(),
                name: next(),
                about: next(),
                state: next(),
                log: log.trim_end().into(),
            });
        }
        for part in &mut self.parts {
            match now.iter().position(|new| new.id == part.id) {
                Some(at) => *part = now.remove(at),
                None => part.state = "Removed".into(),
            }
        }
        // Docker lists the newest first.
        self.parts.extend(now.into_iter().rev());
        let extra = self.parts.len().saturating_sub(PARTS);
        self.parts.drain(..extra);
    }
}
/// Reads `947.3MiB`.
fn bytes(text: &str) -> Option<f64> {
    let text = text.trim();
    let (number, unit) = text.split_at(text.find(|c: char| c.is_ascii_alphabetic())?);
    let power = match unit {
        "B" => 0,
        "KiB" => 1,
        "MiB" => 2,
        "GiB" => 3,
        "TiB" => 4,
        _ => return None,
    };
    Some(number.parse::<f64>().ok()? * 1024_f64.powi(power))
}
fn size(bytes: f64) -> String {
    let mega = bytes / 1024.0 / 1024.0;
    if mega < 1000.0 {
        format!("{mega:.0} MB")
    } else {
        format!("{:.1} GB", mega / 1024.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_most_memory_and_the_log_of_a_removed_container_stay() {
        let mut seen = Seen::default();
        seen.stats("167.10%|1.5GiB / 3.824GiB\n");
        let facts = seen.stats("0.08%|947.3MiB / 3.824GiB");
        let values: Vec<_> = facts.iter().map(|f| f.value.as_str()).collect();
        assert_eq!(values, ["0.08%", "947 MB of 3.8 GB", "1.5 GB of 3.8 GB"]);
        assert!(seen.stats("--").is_empty());

        seen.containers("\u{1}b\tweb\tnginx\tUp 1 second\n\n\u{1}a\tdb\tmongo:7\tUp 2 seconds\nready\nto go\n\n");
        let names = |seen: &Seen| {
            seen.parts
                .iter()
                .map(|p| p.name.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(names(&seen), ["db", "web"]);
        seen.containers("\u{1}b\tweb\tnginx\tExited (1) 1 second ago\nfailed\n\n");
        assert_eq!(names(&seen), ["db", "web"]);
        assert_eq!(
            (seen.parts[0].state.as_str(), seen.parts[0].log.as_str()),
            ("Removed", "ready\nto go")
        );
        assert_eq!(seen.parts[1].log, "failed");
    }
}
