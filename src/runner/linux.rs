use super::{Budget, Machine};
use std::time::Duration;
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
    pub docker: bool,
    pub budget: Budget,
}
impl Unit<'_> {
    // Cleanup must compare Docker state only after the baseline is complete.
    // A rejected PR or cancelled download has never received Docker access.
    pub async fn prepare_docker<M: Machine>(&mut self) -> Result<(), String> {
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
        writer: bool,
        isolated_trial: bool,
        input: Vec<u8>,
    ) -> Result<(i32, String), String> {
        let name = self.name;
        let id = self.id;
        let unit = format!("mergeyard-{id}");
        M::run(name,
        &[

            "sudo",
            "python3", "-I", "-c",include_str!("../../guest/measure.py"),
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
            "-p",if writer || isolated_trial{"PrivateNetwork=yes"}else{"PrivateNetwork=no"},
            "-p",
            "ProtectHome=yes",
            "-p","ProtectProc=invisible",
            "-p",
            "NoNewPrivileges=yes",
            "-p",
            &format!("MemoryMax={}M",if self.docker {self.budget.memory/2} else {self.budget.memory}),
            "-p","IPAddressDeny=10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 fc00::/7 fe80::/10",
            "-p",if self.docker{"SupplementaryGroups=docker"}else{"PrivateDevices=yes"},
            "-p","ProtectKernelTunables=yes",
            "-p",
            &format!("CPUQuota={}%",M::LIMITS.cpu * if self.docker {50} else {100}),
            "--slice=mergeyardjobs.slice",
            "-p",&format!("CPUWeight={}",self.budget.cpu*100),
            "-p",
            "RuntimeMaxSec=1800",
            "-p","TimeoutStopSec=5",
            "-p",
            "WorkingDirectory=/var/tmp",
            "/bin/bash",
            "-ec",
            include_str!("../../guest/test.sh"),
            "test",
            target,
            if writer {"edit"}else{"run"},
        ],
        input,
    )
.await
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
if [ "$2" = docker ]; then
  for i in {1..75}; do
    set -o pipefail
    remaining=$({ docker ps -aq && docker volume ls -q && docker network ls -q --filter type=custom; } | sort | comm -13 "/run/${unit%.service}.before" -)
    if [ -z "$remaining" ]; then unlink "/run/${unit%.service}.before"; exit 0; fi
    sleep 1
  done
  echo "Remaining Docker resources: ${remaining:0:1024}" >&2
  exit 1
fi"#;
        tokio::time::timeout(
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
                    if self.docker { "docker" } else { "normal" },
                ],
                vec![],
            ),
        )
        .await
        .unwrap_or_else(|_| Err("Cleanup timed out".into()))
    }
}
