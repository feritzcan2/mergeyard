// Only read an offline source. No traversal into credentials or working trees.
use ring::digest::{Context, SHA256};
use serde_json::Value;
use std::{
    fs,
    io::{self, BufRead, BufReader, Read},
    path::Path,
};

pub fn folder(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        _ => Err(io::Error::other("Expected a plain source directory")),
    }
}
fn file(path: &Path) -> io::Result<fs::File> {
    let m = fs::symlink_metadata(path)?;
    if !m.is_file() || m.len() > 512 * 1024 * 1024 {
        return Err(io::Error::other("Expected a regular file up to 512 MiB"));
    }
    fs::File::open(path)
}
pub fn snapshot(state: &Path) -> io::Result<Value> {
    serde_json::from_reader(BufReader::new(file(&state.join("state.v1.json"))?))
        .map_err(|_| io::Error::other("Invalid source snapshot"))
}
pub fn history(
    state: &Path,
    project: &str,
    mut visit: impl FnMut(Value) -> io::Result<()>,
) -> io::Result<()> {
    if !folder(&state.join("agent-runs.v1"))? {
        return Ok(());
    }
    let path = state.join("agent-runs.v1").join(format!("{project}.jsonl"));
    let f = match file(&path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        other => other?,
    };
    let mut input = BufReader::new(f);
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = input
            .by_ref()
            .take(16 * 1024 * 1024 + 1)
            .read_until(b'\n', &mut line)?;
        if n == 0 {
            break;
        }
        if n > 16 * 1024 * 1024 {
            return Err(io::Error::other("Oversized history record"));
        }
        visit(
            serde_json::from_slice(&line)
                .map_err(|_| io::Error::other("Invalid history record"))?,
        )?;
    }
    Ok(())
}
pub fn fingerprint(state: &Path) -> io::Result<(String, u64, usize)> {
    let mut files = vec![];
    fn walk(root: &Path, depth: u8, files: &mut Vec<std::path::PathBuf>) -> io::Result<()> {
        if depth > 8 {
            return Err(io::Error::other("Unexpected source directory depth"));
        }
        for path in fs::read_dir(root)? {
            let entry = path?;
            if entry.file_type()?.is_dir() {
                walk(&entry.path(), depth + 1, files)?
            } else if entry.file_type()?.is_file() {
                files.push(entry.path())
            } else {
                return Err(io::Error::other(
                    "Unexpected link or special file in source state",
                ));
            }
        }
        Ok(())
    }
    walk(state, 0, &mut files)?;
    files.sort();
    let mut digest = Context::new(&SHA256);
    let mut bytes = 0;
    let mut buffer = [0; 65536];
    for path in &files {
        let name = path
            .strip_prefix(state)
            .unwrap()
            .as_os_str()
            .as_encoded_bytes();
        digest.update(&(name.len() as u64).to_be_bytes());
        digest.update(name);
        let mut input = file(path)?;
        let size = input.metadata()?.len();
        digest.update(&size.to_be_bytes());
        let mut count = 0;
        loop {
            let n = input.read(&mut buffer)?;
            if n == 0 {
                break;
            }
            digest.update(&buffer[..n]);
            count += n as u64;
        }
        if count != size {
            return Err(io::Error::other("Source changed during read"));
        }
        bytes += count;
    }
    let hash = digest
        .finish()
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    Ok((hash, bytes, files.len()))
}

pub fn offline(root: &Path) -> io::Result<()> {
    for marker in [
        "runtime/runtime.json",
        "runtime/control.sock",
        "state/server.lock",
        "state/control.sock",
    ] {
        match fs::symlink_metadata(root.join(marker)) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            _ => {
                return Err(io::Error::other(
                    "Runtime marker present. Use an isolated offline copy of state.",
                ));
            }
        }
    }
    Ok(())
}
