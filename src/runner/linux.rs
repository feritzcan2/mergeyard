use super::{Budget, Machine};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::time::Duration;
/// The local network and other private addresses. Names still resolve.
const LAN: &str =
    "IPAddressDeny=10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 fc00::/7 fe80::/10";
/// Root in a job installs software. It never changes the kernel or its rules.
const ROOT: &str =
    "CapabilityBoundingSet=~CAP_NET_ADMIN CAP_SYS_MODULE CAP_SYS_BOOT CAP_SYS_RAWIO CAP_BPF";
async fn checked<M: Machine>(name: &str, args: &[&str], input: Vec<u8>) -> Result<String, String> {
    let (code, out) = M::run(name, args, input).await?;
    if code == 0 { Ok(out) } else { Err(out) }
}
pub(super) async fn start<M: Machine>(name: &str) -> Result<(), String> {
    M::start(name).await?;
    // Give each job its weighted share and lend idle CPU within the VM budget.
    checked::<M>(
        name,
        &[
            "sudo",
            "bash",
            "-ec",
            r#"set -eu
printf '[Slice]\nCPUQuota=%s%%\n' "$1" > /run/systemd/system/mergeyardjobs.slice
systemctl daemon-reload
systemctl start mergeyardjobs.slice
# No job runs yet. Remove what a coding job left behind when its VM stopped.
if [ -e /var/lib/mergeyard-jobs/docker ]; then
  docker ps -aq | xargs -r docker rm -fv >/dev/null
  docker volume ls -q | xargs -r docker volume rm -f >/dev/null
  docker network ls -q --filter type=custom | xargs -r docker network rm >/dev/null
  dpkg --configure -a >/dev/null 2>&1 || true
fi
rm -rf /var/lib/mergeyard-jobs
rm -f /etc/sudoers.d/mergeyard-*
for user in $(getent passwd | sed -n 's/^\(myjob[0-9]*\):.*/\1/p'); do userdel "$user"; done
"#,
            "slice",
            &(M::LIMITS.cpu * 100).to_string(),
        ],
        vec![],
    )
    .await?;
    Ok(())
}

pub(super) async fn setup<M: Machine>(name: &str) -> Result<String, String> {
    checked::<M>(
        name,
        &["sudo", "bash", "-s"],
        include_bytes!("../../guest/setup.sh").to_vec(),
    )
    .await
}
pub(super) async fn disk<M: Machine>(name: &str) -> Result<(), String> {
    let disk = checked::<M>(name, &["df", "-Pk", "/var/tmp"], vec![]).await?;
    let free = disk
        .lines()
        .nth(1)
        .and_then(|row| row.split_whitespace().nth(3))
        .and_then(|v| v.parse::<u64>().ok())
        .ok_or("Cannot measure runner workspace disk space.")?;
    if free < 2 * 1024 * 1024 {
        return Err(
            "Runner workspace has less than 2 GiB free. Check disk use or rebuild the runner before retrying.".into(),
        );
    }
    Ok(())
}
pub(super) struct Unit<'a> {
    pub name: &'a str,
    pub id: i64,
    /// The Docker state before this job is recorded for its cleanup.
    pub docker: bool,
    /// The build or script itself may use Docker.
    pub docker_access: bool,
    pub budget: Budget,
    pub workspace: bool,
}
pub(super) struct Command<'a> {
    pub line: &'a str,
    pub seconds: u64,
    pub root: bool,
    pub docker: bool,
}
pub(super) struct Turn<'a> {
    pub token: &'a str,
    pub model: &'a str,
    pub system: &'a str,
    pub prompt: &'a str,
    /// Another API address, only for tests.
    pub server: &'a str,
    pub seconds: u64,
    pub resume: bool,
    pub partial: bool,
}
impl Unit<'_> {
    // Cleanup must compare Docker state only after the baseline is complete.
    // A rejected PR or cancelled download has never received Docker access.
    pub async fn prepare_docker<M: Machine>(&mut self) -> Result<(), String> {
        if self.docker {
            return Ok(());
        }
        checked::<M>(
            self.name,
            &["sudo", "/usr/local/sbin/mergeyard-network"],
            vec![],
        )
        .await?;
        checked::<M>(self.name, &["sudo", "bash", "-ec", r#"set -euo pipefail
{ docker ps -aq && docker volume ls -q && docker network ls -q --filter type=custom; } | sort > "/run/$1.before""#, "snapshot", &format!("mergeyard-{}", self.id)], vec![]).await?;
        self.docker = true;
        Ok(())
    }

    pub async fn execute<M: Machine>(
        &self,
        target: &str,
        input: Vec<u8>,
    ) -> Result<(i32, String), String> {
        let name = self.name;
        let id = self.id;
        let unit = format!("mergeyard-{id}");
        M::run(
            name,
            &[
                "sudo",
                "python3",
                "-I",
                "-c",
                include_str!("../../guest/measure.py"),
                "--expand-environment=no",
                "--quiet",
                "--pipe",
                "--wait",
                // Keep failed units until cleanup reads the systemd result.
                "--unit",
                &unit,
                "-p",
                "DynamicUser=yes",
                "-p",
                "PrivateTmp=yes",
                "-p",
                "ProtectHome=yes",
                "-p",
                "ProtectProc=invisible",
                "-p",
                "NoNewPrivileges=yes",
                "-p",
                &format!(
                    "MemoryMax={}M",
                    if self.docker_access {
                        self.budget.memory / 2
                    } else {
                        self.budget.memory
                    }
                ),
                "-p",
                LAN,
                "-p",
                if self.docker_access {
                    "SupplementaryGroups=docker"
                } else {
                    "PrivateDevices=yes"
                },
                "-p",
                "ProtectKernelTunables=yes",
                "-p",
                &format!(
                    "CPUQuota={}%",
                    M::LIMITS.cpu * if self.docker_access { 50 } else { 100 }
                ),
                "--slice=mergeyardjobs.slice",
                "-p",
                &format!("CPUWeight={}", self.budget.cpu * 100),
                "-p",
                "RuntimeMaxSec=1800",
                "-p",
                "TimeoutStopSec=5",
                "-p",
                "WorkingDirectory=/var/tmp",
                "/bin/bash",
                "-ec",
                include_str!("../../guest/test.sh"),
                "test",
                target,
            ],
            input,
        )
        .await
    }
    /// A finished build keeps its unit until cleanup reads it. Let go of it
    /// when the same job runs something else.
    pub async fn forget<M: Machine>(&self) -> Result<(), String> {
        let unit = format!("mergeyard-{}.service", self.id);
        let script =
            r#"systemctl stop "$1" 2>/dev/null; systemctl reset-failed "$1" 2>/dev/null; exit 0"#;
        checked::<M>(
            self.name,
            &["sudo", "bash", "-c", script, "forget", &unit],
            vec![],
        )
        .await?;
        Ok(())
    }
    /// Whether the last build ended because its memory was used up.
    pub async fn out_of_memory<M: Machine>(&self) -> Result<bool, String> {
        let unit = format!("mergeyard-{}.service", self.id);
        let args = [
            "systemctl",
            "show",
            &unit,
            "--property",
            "Result",
            "--value",
        ];
        Ok(checked::<M>(self.name, &args, vec![]).await?.trim() == "oom-kill")
    }
    /// Run a project's setup as root. The caller holds the machine
    /// exclusively. An error carries the end of the output.
    pub async fn install<M: Machine>(&self, setup: &str) -> Result<(), String> {
        if setup.is_empty() {
            return Ok(());
        }
        self.block_lan::<M>().await?;
        let unit = format!("mergeyard-{}", self.id);
        let script = r#"export HOME=/root DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
dir=$(mktemp -d); trap 'rm -rf "$dir"' EXIT
cat >"$dir/setup.sh"; cd "$dir"; status=0
# An earlier run may have been stopped in the middle of a package.
dpkg --configure -a >/dev/null 2>&1 || true
timeout -k 10 1800 bash -eo pipefail setup.sh </dev/null >log 2>&1 || status=$?
tail -c 12000 log; exit "$status""#;
        let args = [
            "sudo",
            "systemd-run",
            "--quiet",
            "--collect",
            "--pipe",
            "--wait",
            "--unit",
            &unit,
            "--slice=mergeyardjobs.slice",
            "-p",
            "RuntimeMaxSec=1860",
            "-p",
            "TimeoutStopSec=5",
            "-p",
            LAN,
            "-p",
            ROOT,
            "--expand-environment=no",
            "/bin/bash",
            "-c",
            script,
        ];
        checked::<M>(self.name, &args, setup.into()).await?;
        Ok(())
    }
    pub async fn put_environment<M: Machine>(
        &self,
        environment: &super::environment::Environment,
    ) -> Result<(), String> {
        let id = self.id.to_string();
        let script = include_str!("../../guest/environment.py");
        let input = serde_json::to_vec(environment).map_err(|_| "Cannot send the environment")?;
        checked::<M>(
            self.name,
            &["sudo", "python3", "-I", "-c", script, "put", &id],
            input,
        )
        .await?;
        Ok(())
    }
    /// The inner error explains what is wrong with the agent's files.
    pub async fn get_environment<M: Machine>(
        &self,
    ) -> Result<Result<super::environment::Environment, String>, String> {
        let id = self.id.to_string();
        let script = include_str!("../../guest/environment.py");
        let args = ["sudo", "python3", "-I", "-c", script, "get", &id];
        let (code, out) = M::fetch(self.name, &args).await?;
        match code {
            0 => serde_json::from_str(&out)
                .map(Ok)
                .map_err(|_| "Cannot read the environment from the runner.".into()),
            3 => Ok(Err(out.trim().to_owned())),
            _ => Err("Cannot read the environment from the runner.".into()),
        }
    }
    async fn block_lan<M: Machine>(&self) -> Result<(), String> {
        checked::<M>(
            self.name,
            &["sudo", "bash", "-s"],
            include_bytes!("../../guest/network.sh").to_vec(),
        )
        .await?;
        Ok(())
    }
    fn guest<'a>(&self, action: &'a str, id: &'a str) -> [&'a str; 7] {
        let script = include_str!("../../guest/workspace.py");
        ["sudo", "python3", "-I", "-c", script, action, id]
    }
    /// Unpack a separate copy of the repository for this job.
    pub async fn open_workspace<M: Machine>(
        &mut self,
        changes: Vec<u8>,
        archive: Vec<u8>,
    ) -> Result<(), String> {
        let mut input = format!("{}\n", changes.len()).into_bytes();
        input.extend(changes);
        input.extend(archive);
        self.workspace = true;
        let id = self.id.to_string();
        checked::<M>(self.name, &self.guest("open", &id), input).await?;
        Ok(())
    }
    /// Root and Docker share the machine, so the caller holds it exclusively.
    pub async fn prepare_shared<M: Machine>(&mut self) -> Result<(), String> {
        checked::<M>(
            self.name,
            &[
                "sudo",
                "bash",
                "-ec",
                "touch /var/lib/mergeyard-jobs/docker",
            ],
            vec![],
        )
        .await?;
        self.block_lan::<M>().await?;
        self.prepare_docker::<M>().await
    }
    /// None means the unit was stopped from outside, usually for its memory.
    pub async fn command<M: Machine>(
        &self,
        command: &Command<'_>,
    ) -> Result<Option<(i32, String)>, String> {
        let unit = format!("mergeyard-{}", self.id);
        let home = format!("/var/lib/mergeyard-jobs/{}", self.id);
        let seconds = command.seconds.to_string();
        let user = format!("User=myjob{}", self.id);
        // Containers need their own half of the machine.
        let memory = format!(
            "MemoryMax={}M",
            if command.docker {
                self.budget.memory / 2
            } else {
                self.budget.memory
            }
        );
        let quota = format!(
            "CPUQuota={}%",
            M::LIMITS.cpu * if command.docker { 50 } else { 100 }
        );
        let weight = format!("CPUWeight={}", self.budget.cpu * 100);
        let runtime = format!("RuntimeMaxSec={}", command.seconds + 30);
        let directory = format!("WorkingDirectory={home}/source");
        let writable = format!("ReadWritePaths={home}");
        let temporary = format!("BindPaths={home}/tmp:/tmp {home}/tmp:/var/tmp");
        let mut properties = vec![
            memory.as_str(),
            &quota,
            &weight,
            &runtime,
            &directory,
            "TimeoutStopSec=5",
            LAN,
        ];
        if command.root {
            properties.push(ROOT);
        } else {
            properties.extend([
                user.as_str(),
                &writable,
                &temporary,
                "ProtectSystem=strict",
                "ProtectHome=yes",
                "ProtectProc=invisible",
                "NoNewPrivileges=yes",
                "ProtectKernelTunables=yes",
                if command.docker {
                    "SupplementaryGroups=docker"
                } else {
                    "PrivateDevices=yes"
                },
            ]);
        }
        let mut args = vec![
            "sudo",
            "python3",
            "-I",
            "-c",
            include_str!("../../guest/measure.py"),
            "--expand-environment=no",
            "--quiet",
            "--collect",
            "--pipe",
            "--wait",
            "--unit",
            &unit,
            "--slice=mergeyardjobs.slice",
        ];
        for property in properties {
            args.extend(["-p", property]);
        }
        args.extend([
            "/bin/bash",
            "-c",
            concat!(
                include_str!("../../guest/env.sh"),
                include_str!("../../guest/agent.sh")
            ),
            "agent",
            &home,
            &seconds,
        ]);
        let (code, out) = M::run(self.name, &args, command.line.into()).await?;
        if command.root || command.docker {
            let id = self.id.to_string();
            checked::<M>(self.name, &self.guest("own", &id), vec![]).await?;
        }
        let result = out.split_once('\n').and_then(|(first, rest)| {
            Some((
                first.strip_prefix("status=")?.parse().ok()?,
                rest.to_owned(),
            ))
        });
        Ok(result.filter(|_| code == 0))
    }
    /// The official program, verified, and root access for this job's user.
    /// The caller holds the machine exclusively.
    pub async fn prepare_claude<M: Machine>(&self, version: &str) -> Result<(), String> {
        let id = self.id.to_string();
        let script = include_str!("../../guest/claude-setup.sh");
        checked::<M>(
            self.name,
            &["sudo", "bash", "-c", script, "setup", version, &id],
            vec![],
        )
        .await
        .map(drop)
        .map_err(|e| {
            let tail = e.trim().chars().rev().take(400).collect::<Vec<_>>();
            let tail = tail.into_iter().rev().collect::<String>();
            format!("Cannot install Claude Code on the runner. {tail}")
        })
    }
    /// One turn of Claude Code with its own tools. The unit keeps it off the
    /// local network. Inside the VM it may use sudo and Docker.
    pub async fn claude<M: Machine>(
        &self,
        turn: &Turn<'_>,
        line: &mut (dyn FnMut(&str) -> Result<(), String> + Send),
    ) -> Result<(i32, String), String> {
        let unit = format!("mergeyard-{}", self.id);
        let home = format!("/var/lib/mergeyard-jobs/{}", self.id);
        let seconds = turn.seconds.to_string();
        // Containers run in their own slice next to it.
        let memory = format!("MemoryMax={}M", self.budget.memory * 2 / 3);
        let quota = format!("CPUQuota={}%", M::LIMITS.cpu * 100);
        let properties = [
            memory,
            quota,
            format!("User=myjob{}", self.id),
            format!("WorkingDirectory={home}/source"),
            format!("BindPaths={home}/tmp:/tmp {home}/tmp:/var/tmp"),
            format!("RuntimeMaxSec={}", turn.seconds + 30),
            "SupplementaryGroups=docker".into(),
            "TimeoutStopSec=5".into(),
            LAN.into(),
            ROOT.into(),
        ];
        let mut args = vec![
            "sudo",
            "python3",
            "-I",
            "-c",
            include_str!("../../guest/measure.py"),
            "--expand-environment=no",
            "--quiet",
            "--collect",
            "--pipe",
            "--wait",
            "--unit",
            &unit,
            "--slice=mergeyardjobs.slice",
        ];
        for property in &properties {
            args.extend(["-p", property]);
        }
        args.extend([
            "/bin/bash",
            "-c",
            concat!(
                include_str!("../../guest/env.sh"),
                include_str!("../../guest/claude.sh")
            ),
            "claude",
            &home,
            &seconds,
            turn.model,
            if turn.resume { "resume" } else { "" },
            if turn.partial { "partial" } else { "" },
        ]);
        let input = format!(
            "{}\n{}\n{}\n{}\n",
            turn.token,
            STANDARD.encode(turn.system),
            STANDARD.encode(turn.prompt),
            turn.server
        );
        let done = M::stream(self.name, &args, input.into_bytes(), line).await?;
        let id = self.id.to_string();
        checked::<M>(self.name, &self.guest("own", &id), vec![]).await?;
        Ok(done)
    }
    /// The changed files, or the reason why they cannot be submitted.
    pub async fn collect<M: Machine>(&self) -> Result<Result<String, String>, String> {
        let id = self.id.to_string();
        let (code, out) = M::fetch(self.name, &self.guest("collect", &id)).await?;
        match code {
            0 => Ok(Ok(out)),
            3 => Ok(Err(out
                .lines()
                .find_map(|l| l.strip_prefix("workspace: "))
                .unwrap_or("The change could not be read.")
                .to_owned())),
            _ => Err(format!(
                "Could not read the changes from the runner.\n{}",
                out.chars().take(600).collect::<String>()
            )),
        }
    }
    pub async fn cleanup<M: Machine>(&self) -> Result<String, String> {
        let script = r#"set -eu
unit="$1"
systemctl show "$unit" --property Result --value 2>/dev/null || true
systemctl stop "$unit" 2>/dev/null || true
case "$(systemctl show "$unit" --property ActiveState --value)" in inactive|failed) ;; *) exit 1 ;; esac
systemctl reset-failed "$unit" 2>/dev/null || true
if [[ -f "/run/$unit.peak" ]]; then
    printf "working-set=%s\n" "$(cat "/run/$unit.peak")"
    unlink "/run/$unit.peak"
fi
if [ "$2" = agent-docker ]; then
  # An agent can leave services running. They end with its job.
  before="/run/${unit%.service}.before"
  docker ps -aq | sort | comm -13 "$before" - | xargs -r docker rm -fv >/dev/null || true
  docker volume ls -q | sort | comm -13 "$before" - | xargs -r docker volume rm -f >/dev/null || true
  docker network ls -q --filter type=custom | sort | comm -13 "$before" - | xargs -r docker network rm >/dev/null || true
fi
if [[ "$2" = *docker ]]; then
  for i in {1..75}; do
    set -o pipefail
    remaining=$({ docker ps -aq && docker volume ls -q && docker network ls -q --filter type=custom; } | sort | comm -13 "/run/${unit%.service}.before" -)
    if [ -z "$remaining" ]; then unlink "/run/${unit%.service}.before"; exit 0; fi
    sleep 1
  done
  echo "Remaining Docker resources: ${remaining:0:1024}" >&2
  exit 1
fi"#;
        let status = tokio::time::timeout(
            Duration::from_secs(95),
            checked::<M>(
                self.name,
                &[
                    "sudo",
                    "bash",
                    "-ec",
                    script,
                    "cleanup",
                    &format!("mergeyard-{}.service", self.id),
                    match (self.docker, self.workspace) {
                        (true, true) => "agent-docker",
                        (true, false) => "docker",
                        _ => "normal",
                    },
                ],
                vec![],
            ),
        )
        .await
        .unwrap_or_else(|_| Err("Cleanup timed out".into()))?;
        if self.workspace {
            let id = self.id.to_string();
            tokio::time::timeout(
                Duration::from_secs(300),
                checked::<M>(self.name, &self.guest("close", &id), vec![]),
            )
            .await
            .unwrap_or_else(|_| Err("Cleanup timed out".into()))?;
        }
        Ok(status)
    }
}
