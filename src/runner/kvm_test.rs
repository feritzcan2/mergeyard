//! Small, opt-in KVM integration fixture. It never creates or resizes a VM.
//! Normal releases and debug servers use Lima's production capacity check.
use super::{Health, Limits, Machine, lima::Lima, schedule};
use crate::platform;

struct Probe;

async fn verify_fixture(expected_status: &str) -> Result<(), String> {
    let output = platform::guest(&["list", "--json", "probe"], vec![]).await?;
    let info: serde_json::Value =
        serde_json::from_str(&output).map_err(|_| "Cannot read the probe configuration")?;
    let config = &info["config"];
    if info["status"] != expected_status
        || info["name"] != "probe"
        || info["arch"] != std::env::consts::ARCH
        || info["vmType"] != "qemu"
        || info["memory"] != 2147483648_u64
        || info["cpus"] != 2
        || config["plain"] != true
        || !(config["mounts"].is_null() || config["mounts"].as_array().is_some_and(Vec::is_empty))
    {
        return Err("Expected a native-arch, plain 2 GiB QEMU probe without mounts".into());
    }
    Ok(())
}

impl Machine for Probe {
    type Tunnel = <Lima as Machine>::Tunnel;
    const LIMITS: Limits = Limits {
        memory: 1152,
        cpu: 1,
    };

    fn capacity() -> usize {
        1
    }

    fn health() -> Health {
        if !platform::virtualized() || platform::resources().0 < 3 {
            return Health::Broken("This test needs KVM and at least 3 GiB of RAM.");
        }
        Health::Ready
    }

    async fn start(name: &str) -> Result<(), String> {
        if name != "probe" {
            return Err("The test accepts only the pre-created probe.".into());
        }
        verify_fixture("Stopped").await?;
        Lima::start(name).await?;
        verify_fixture("Running").await?;
        let (status, evidence) = Lima::run(
            name,
            &[
                "bash",
                "-ec",
                r#"test -z "$(findmnt -nt virtiofs,9p)"
test "$(systemd-detect-virt)" = kvm
uname -ms
systemd-detect-virt"#,
            ],
            vec![],
        )
        .await?;
        eprintln!("Guest with no host mounts: {evidence}");
        if status != 0 {
            return Err("Expected an isolated KVM guest".into());
        }
        Ok(())
    }

    async fn stop(name: &str) -> bool {
        name == "probe" && Lima::stop(name).await
    }
    async fn run(name: &str, args: &[&str], input: Vec<u8>) -> Result<(i32, String), String> {
        if name != "probe" {
            return Err("The test accepts only the pre-created probe.".into());
        }
        Lima::run(name, args, input).await
    }
    async fn stream(
        name: &str,
        args: &[&str],
        input: Vec<u8>,
        line: &mut (dyn FnMut(&str) -> Result<(), String> + Send),
    ) -> Result<(i32, String), String> {
        if name != "probe" {
            return Err("The test accepts only the pre-created probe.".into());
        }
        Lima::stream(name, args, input, line).await
    }
    async fn fetch(name: &str, args: &[&str]) -> Result<(i32, String), String> {
        if name != "probe" {
            return Err("The test accepts only the pre-created probe.".into());
        }
        Lima::fetch(name, args).await
    }
    async fn expose(name: &str, port: u16) -> Result<Self::Tunnel, String> {
        if name != "probe" {
            return Err("The test accepts only the pre-created probe.".into());
        }
        Lima::expose(name, port).await
    }
}

#[tokio::test]
#[ignore = "Starts the dedicated 2 GiB Linux guest used by tests/runner.mjs"]
async fn serve_small_guest() {
    assert_eq!(
        platform::lima_home(),
        std::env::current_dir().unwrap().join("target/lima")
    );
    let home = platform::home();
    assert!(home.starts_with(std::env::temp_dir()));
    assert!(!home.join("mergeyard.db").exists());
    assert!(
        std::env::var("MERGEYARD_FIXTURE_URL")
            .unwrap()
            .starts_with("http://127.0.0.1:")
    );
    let lima = platform::lima_program().expect("limactl executable required");
    eprintln!("KVM test executable: {}", lima.display());
    verify_fixture("Stopped").await.unwrap();
    crate::serve(schedule::<Probe>).await.unwrap();
}
