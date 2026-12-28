//! The systemd user services of a Linux installation, and how a person at that
//! computer opens MergeYard. `packaging/install-linux.sh` sets the services up.
//! On Windows the app in the notification area keeps the server running.
use crate::platform;
use std::{env, io, path::PathBuf, process::Command, time::Duration};

pub const SERVER: &str = "mergeyard.service";
pub const COMPUTER: &str = "mergeyard-connect.service";

#[cfg(unix)]
pub fn installed(unit: &str) -> bool {
    cfg!(target_os = "linux")
        && env::var_os("HOME").is_some_and(|home| {
            PathBuf::from(home)
                .join(".config/systemd/user")
                .join(unit)
                .is_file()
        })
}
/// The Windows app keeps a connection of this computer in the background. It
/// says in the data folder where it is installed.
#[cfg(windows)]
pub fn installed(unit: &str) -> bool {
    unit == COMPUTER && app().is_some()
}
#[cfg(windows)]
fn app() -> Option<PathBuf> {
    let folder = std::fs::read_to_string(platform::home().join("app")).ok()?;
    Some(PathBuf::from(folder.trim()).join("mergeyard-app.exe")).filter(|app| app.is_file())
}
#[cfg(unix)]
fn systemctl(args: &[&str]) -> bool {
    let mut command = Command::new("systemctl");
    // A shell from `su` or `sudo` does not know where the user's services are.
    if env::var_os("XDG_RUNTIME_DIR").is_none() {
        let user = rustix::process::getuid().as_raw();
        command.env("XDG_RUNTIME_DIR", format!("/run/user/{user}"));
    }
    command
        .arg("--user")
        .args(args)
        .status()
        .is_ok_and(|status| status.success())
}

/// The process that systemd watches for this service.
pub fn main_process(unit: &str) -> Option<u32> {
    let out = Command::new("systemctl")
        .args(["--user", "show", unit, "-p", "MainPID", "--value"])
        .output()
        .ok()?;
    String::from_utf8_lossy(&out.stdout).trim().parse().ok()
}
/// The installed definition of a service.
pub fn unit(unit: &str) -> Option<Vec<u8>> {
    let home = PathBuf::from(env::var_os("HOME")?);
    std::fs::read(home.join(".config/systemd/user").join(unit)).ok()
}
/// Starts it now and with every start of the computer or sign-in of its user.
#[cfg(unix)]
pub fn enable(unit: &str) -> bool {
    systemctl(&["enable", "--now", unit])
}
/// The app starts the connection when this file is there, now if it runs and
/// otherwise once it starts.
#[cfg(windows)]
pub fn enable(unit: &str) -> bool {
    use std::os::windows::process::CommandExt;
    let Some(app) = app().filter(|_| unit == COMPUTER) else {
        return false;
    };
    // A second app only hands this over to the first one and ends.
    std::fs::write(platform::home().join("connect"), "1").is_ok()
        && Command::new(app)
            .arg("--background")
            .creation_flags(0x0000_0008)
            .spawn()
            .is_ok()
}

/// `mergeyard open`: starts the server if needed and opens it in the browser,
/// signed in.
pub fn open() -> io::Result<()> {
    let result = visit();
    // The applications menu has no terminal that could show it.
    #[cfg(unix)]
    if let Err(problem) = &result {
        let _ = Command::new("notify-send")
            .args(["--app-name=MergeYard", "MergeYard did not open"])
            .arg(problem.to_string())
            .status();
    }
    result
}
fn visit() -> io::Result<()> {
    if platform::read_code("desktop.sock").is_err() {
        if platform::read_code("control.sock").is_ok() {
            return Err(io::Error::other(
                "This server has an address of its own. Open that address and sign in with a code from “mergeyard pair”.",
            ));
        }
        #[cfg(windows)]
        let started = crate::update::windows::start().is_ok();
        #[cfg(unix)]
        let started = installed(SERVER) && systemctl(&["start", SERVER]);
        if !started {
            return Err(io::Error::other("The MergeYard service is not running."));
        }
    }
    let address = ticket()?;
    let openers: [&[&str]; 2] = if cfg!(windows) {
        [&["rundll32", "url.dll,FileProtocolHandler"], &[]]
    } else if cfg!(target_os = "macos") {
        [&["/usr/bin/open"], &[]]
    } else {
        [&["xdg-open"], &["gio", "open"]]
    };
    for opener in openers.iter().filter(|opener| !opener.is_empty()) {
        let mut command = Command::new(opener[0]);
        command.args(&opener[1..]).arg(&address);
        if command.status().is_ok_and(|status| status.success()) {
            return Ok(());
        }
    }
    Err(io::Error::other(
        "No browser could be opened. Open the address from “mergeyard pair” yourself.",
    ))
}
/// The address with a code that works once, for two minutes and only for a
/// browser of this user (`Ticket::accepts`), because other users of a computer
/// can read the arguments of a program.
fn ticket() -> io::Result<String> {
    for _ in 0..100 {
        if let Ok(line) = platform::read_code("desktop.sock") {
            let mut words = line.split(' ');
            if let (Some(origin), Some(code)) = (words.next(), words.next()) {
                return Ok(format!("{origin}/#sign-in={code}"));
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err(io::Error::other(if cfg!(windows) {
        "MergeYard did not start. See server.log in its data folder."
    } else {
        "The MergeYard service did not start. See “journalctl --user -u mergeyard”."
    }))
}

/// Whether the other end of a connection on this computer belongs to the user
/// that runs this program.
#[cfg(target_os = "linux")]
pub fn same_user(peer: std::net::SocketAddr) -> bool {
    let user = rustix::process::getuid().as_raw();
    ["/proc/net/tcp", "/proc/net/tcp6"].iter().any(|table| {
        std::fs::read_to_string(table).is_ok_and(|table| owner(&table, peer) == Some(user))
    })
}
/// The user of a socket in the kernel's list. An IPv4 address is also the end
/// of the address that an IPv6 socket has for it.
#[cfg(any(target_os = "linux", test))]
fn owner(table: &str, peer: std::net::SocketAddr) -> Option<u32> {
    let std::net::IpAddr::V4(address) = peer.ip() else {
        return None;
    };
    let address = u32::from_ne_bytes(address.octets());
    let wanted = format!("{address:08X}:{:04X}", peer.port());
    table.lines().skip(1).find_map(|line| {
        let mut fields = line.split_whitespace();
        fields.nth(1)?.ends_with(&wanted).then_some(())?;
        fields.nth(5)?.parse().ok()
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_kernels_list_names_the_user_of_a_socket() {
        let table = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:2120 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 31337 1
   1: 0100007F:2120 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 31338 1
   2: 0100007F:C350 0100007F:2120 01 00000000:00000000 00:00000000 00000000  1001        0 31339 1";
        let wide = "  sl  local_address remote_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode
   0: 0000000000000000FFFF00000100007F:C351 0000000000000000FFFF00000100007F:2120 01 00000000:00000000 00:00000000 00000000  1002        0 31340 1";
        let owner = |table, peer: &str| super::owner(table, peer.parse().unwrap());
        assert_eq!(owner(table, "127.0.0.1:50000"), Some(1001));
        assert_eq!(owner(wide, "127.0.0.1:50001"), Some(1002));
        assert_eq!(owner(table, "127.0.0.1:50001"), None);
        assert_eq!(owner(table, "[::1]:50000"), None);
    }
}
