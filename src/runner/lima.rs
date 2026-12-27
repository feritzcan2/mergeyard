use super::{Health, Limits, Machine};
use crate::platform;
use std::time::Duration;
pub(super) struct Lima;
impl Machine for Lima {
    type Tunnel = tokio::process::Child;
    const LIMITS: Limits = Limits {
        memory: 6144,
        cpu: 3,
    };
    fn capacity() -> usize {
        let (ram, cpu) = platform::resources();
        crate::capacity::host_slots(ram, cpu)
    }
    fn health() -> Health {
        if !platform::virtualized() {
            return Health::Wait(
                "Command jobs need read and write access to /dev/kvm. Check the service account and restart its user session after group changes.",
            );
        }
        if platform::lima_program().is_none() {
            return Health::Wait(
                "Command jobs need executable limactl in ~/.local/bin or a system bin directory.",
            );
        }
        if platform::free_mib().is_some_and(|v| v < 8192) {
            return Health::Wait("Free at least 8 GiB on the runner host before starting a VM.");
        }
        if Self::capacity() == 0 {
            return Health::Broken(
                "Insufficient host memory. This VM needs 8 GiB plus host reserve.",
            );
        }
        Health::Ready
    }
    async fn start(name: &str) -> Result<(), String> {
        if !platform::virtualized() {
            return Err("Hardware virtualization is unavailable. Check KVM access.".into());
        }
        let exists = platform::lima_home().join(name).join("lima.yaml").is_file();
        if exists {
            platform::guest(&["start", "--tty=false", name], vec![]).await?;
        } else {
            let driver = if cfg!(target_os = "macos") {
                "vz"
            } else {
                "qemu"
            };
            platform::guest(
                &[
                    "start",
                    "--tty=false",
                    "--plain",
                    "--name",
                    name,
                    "--vm-type",
                    driver,
                    "--cpus=4",
                    "--memory=8",
                    "--disk=64",
                    "template:ubuntu-24.04",
                ],
                vec![],
            )
            .await?;
        }
        Ok(())
    }
    async fn stop(vm: &str) -> bool {
        matches!(
            tokio::time::timeout(
                Duration::from_secs(90),
                platform::guest(&["stop", vm], vec![])
            )
            .await,
            Ok(Ok(_))
        )
    }

    async fn run(name: &str, args: &[&str], input: Vec<u8>) -> Result<(i32, String), String> {
        let mut command = vec!["shell", "--workdir", "/", name];
        command.extend_from_slice(args);
        platform::guest_status(&command, input).await
    }
    async fn stream(
        name: &str,
        args: &[&str],
        input: Vec<u8>,
        line: &mut (dyn FnMut(&str) -> Result<(), String> + Send),
    ) -> Result<(i32, String), String> {
        let mut command = vec!["shell", "--workdir", "/", name];
        command.extend_from_slice(args);
        platform::guest_stream(&command, input, line).await
    }
    async fn fetch(name: &str, args: &[&str]) -> Result<(i32, String), String> {
        let mut command = vec!["shell", "--workdir", "/", name];
        command.extend_from_slice(args);
        platform::guest_output(&command, vec![], 32 * 1024 * 1024).await
    }
    async fn expose(name: &str, port: u16) -> Result<Self::Tunnel, String> {
        platform::forward(name, port).await
    }
}
