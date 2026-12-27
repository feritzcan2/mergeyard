//! A separate, model-only token for Claude Code in a project VM. The official
//! program creates it after one browser sign-in. The account that is connected
//! on this Mac is neither read nor changed.
use super::{FAILED, PROFILE, Profile, Provider, Result, Stdio, Work, private};
use tokio::io::AsyncReadExt;

const PREFIX: &str = "sk-ant-oat";
const REFUSED: &str =
    "Sign-in was not completed. Use a Claude account with a subscription and try again.";

// The program prints the token between terminal control sequences.
fn find(output: &str) -> Option<&str> {
    let start = output.find(PREFIX)?;
    let rest = &output[start..];
    let end = rest.find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '-' | '_')))?;
    (end >= 40).then_some(&rest[..end])
}

impl Profile {
    pub async fn coding_token(mut self) -> Result<String> {
        if self.provider != Provider::Claude {
            return Err(FAILED);
        }
        let parent = self.root.parent().ok_or(PROFILE)?;
        private(parent.parent().ok_or(PROFILE)?)?;
        private(parent)?;
        private(&self.root)?;
        let work = Work::new(&self.root)?;
        // An empty configuration of its own. It is deleted with this value.
        let config = Work::new(&self.root)?;
        self.dir.clone_from(&config.0);
        let exe = self.signed_claude(&work.0).await?;
        // The program needs a terminal, wide enough to keep the token on one line.
        let mut child = self
            .launcher(&work.0)
            .env("TERM", "xterm-256color")
            .args([
                "/usr/bin/script",
                "-q",
                "/dev/null",
                "/bin/sh",
                "-c",
                "stty cols 500 rows 50; exec \"$0\" setup-token",
            ])
            .arg(exe.as_ref().unwrap_or(&self.program))
            // An open, silent input keeps the terminal alive.
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|_| FAILED)?;
        let mut out = child.stdout.take().ok_or(FAILED)?;
        let mut seen = Vec::new();
        let mut buffer = [0; 4096];
        loop {
            let len = out.read(&mut buffer).await.map_err(|_| FAILED)?;
            if len == 0 {
                return Err(REFUSED);
            }
            seen.extend_from_slice(&buffer[..len]);
            if let Some(token) = find(&String::from_utf8_lossy(&seen)) {
                return Ok(token.to_owned());
            }
            // The animation repeats while the browser is open.
            if seen.len() > 1024 * 1024 {
                seen.drain(..512 * 1024);
            }
        }
    }
}

#[cfg(test)]
#[test]
fn reads_only_a_complete_token() {
    let token = format!("{PREFIX}01-{}", "aB_9-".repeat(18));
    let shown = format!("\u{1b}[1mYour token:\r\n\u{1b}[33m{token}\u{1b}[39m\r\nStore it");
    assert_eq!(find(&shown), Some(token.as_str()));
    // The rest may still arrive.
    assert_eq!(find(&format!("x {token}")), None);
    assert_eq!(find("Use sk-ant-oat01-<token> later"), None);
}
