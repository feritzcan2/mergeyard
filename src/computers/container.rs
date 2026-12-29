//! Runs each job in a container of its own on this computer. The same program
//! runs inside and does the work in the usual local way (`inside.rs`). This
//! side starts the container, passes operations and their output on, and
//! removes it.
//!
//! What outlives a container is in volumes: the home folder of a project's
//! jobs, the images of the Docker that a job can have for itself, and the
//! sign-in of the agents.
use super::{
    Event, Line, Op, Order, REFUSED, Reply,
    inside::{Down, PATHS, Up},
    local, look,
    place::Here,
    ways::{Choice, Field, Kind, Way},
};
use crate::access::digest;
use ring::digest::{Context, SHA256};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, VecDeque},
    env, fs,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::{OnceCell, mpsc, oneshot},
    task::JoinSet,
};

mod tidy;
pub(super) use tidy::daily;

pub(super) const ID: &str = "container";
/// For a project that did not name one.
const IMAGE: &str = "ubuntu:24.04";
const RECIPE: &str = include_str!("container/Dockerfile");
const START: &str = include_str!("container/start");
/// The home folder of a job's user, as the recipe creates it.
const HOME: &str = "/home/mergeyard";
const STOPPED: &str = "Docker is not running. Start it there.";
const START_IT: &str = "Docker does not run on this computer. Assistant finds out why, starts it in the way it is usually started here, and waits until it answers. It changes no settings of Docker, and it removes no containers, images or volumes. To undo it, stop Docker again.";
const NO_BUILDX: &str = "Docker there has no Buildx. Install it, for example with the package docker-buildx or docker-buildx-plugin.";
const INSTALL_BUILDX: &str = "Docker has no Buildx on this computer, and no image can be built without it. Assistant installs it for the user that runs MergeYard: from where Docker itself was installed, or from the official releases of Docker after it has compared the checksum. Then it checks that Buildx answers. It changes nothing else and restarts nothing. To undo it, remove Buildx again.";
const NOT_FOUND: &str =
    "Docker is not installed. Install it there, on Linux with ./install.sh --docker.";

/// The `docker` program with the environment of this computer's user.
#[derive(Clone)]
struct Docker {
    program: PathBuf,
    values: Arc<Vec<(String, String)>>,
}
struct System {
    arch: String,
    /// Containers can have a Docker of their own without rights outside.
    sysbox: bool,
}
impl Docker {
    async fn find() -> Option<Self> {
        let (program, values) = local::tool("docker").await?;
        Some(Self { program, values })
    }
    fn command(&self) -> std::process::Command {
        let mut command = std::process::Command::new(&self.program);
        command
            .env_clear()
            .envs(self.values.iter().map(|(k, v)| (k, v)))
            .env("DOCKER_BUILDKIT", "1")
            .current_dir("/")
            .stdin(Stdio::null());
        command
    }
    /// What it prints, or why it failed.
    async fn read(&self, args: &[&str]) -> Result<String, String> {
        self.read_for(args, Duration::from_secs(60)).await
    }
    async fn read_for(&self, args: &[&str], most: Duration) -> Result<String, String> {
        let mut command = Command::from(self.command());
        command.args(args).kill_on_drop(true);
        let done = tokio::time::timeout(most, command.output()).await;
        let out = done
            .map_err(|_| "Docker does not answer.".to_owned())?
            .map_err(|e| format!("Cannot start Docker: {e}"))?;
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
        } else {
            Err(String::from_utf8_lossy(&out.stderr).trim().to_owned())
        }
    }
    async fn system(&self) -> Result<System, String> {
        let format = "{{.OSType}} {{.Architecture}} {{json .Runtimes}}";
        let text = self.read(&["info", "--format", format]).await;
        let text = text.map_err(|reason| {
            if reason.contains("permission denied") {
                "The user that runs MergeYard may not use Docker there. Add it to the group docker and restart that computer."
            } else {
                STOPPED
            }
        })?;
        let mut parts = text.splitn(3, ' ');
        let mut next = || parts.next().unwrap_or_default();
        if next() != "linux" {
            return Err("Docker runs no Linux containers there.".into());
        }
        let arch = match next() {
            "arm64" => "aarch64",
            "amd64" => "x86_64",
            other => other,
        };
        Ok(System {
            arch: arch.into(),
            sysbox: next().contains("\"sysbox-runc\""),
        })
    }
}

/// This program for Linux, which runs in the container.
fn program(arch: &str) -> Result<PathBuf, String> {
    // For those who build MergeYard themselves.
    if let Some(file) = env::var_os("MERGEYARD_LINUX_PROGRAM") {
        return Ok(file.into());
    }
    if cfg!(target_os = "linux") && arch == env::consts::ARCH {
        // It stays readable after an update has replaced the file.
        return Ok("/proc/self/exe".into());
    }
    // In the Mac app it is with the resources, on Windows next to this one.
    let name = if cfg!(windows) {
        format!("mergeyard-linux-{arch}")
    } else {
        format!("../Resources/mergeyard-linux-{arch}")
    };
    env::current_exe()
        .and_then(|exe| exe.canonicalize())
        .ok()
        .and_then(|exe| {
            let folder = exe.parent()?;
            match name.strip_prefix("../") {
                Some(name) => Some(folder.parent()?.join(name)),
                None => Some(folder.join(&name)),
            }
        })
        .filter(|file| file.is_file())
        .ok_or_else(|| format!("This build of MergeYard has no program for containers on {arch}."))
}

/// A Docker inside needs rights that reach out of the container, unless Sysbox
/// is there.
fn docker_allowed(here: &Here, system: &System) -> bool {
    system.sysbox || !here.limits.only_containers || here.limits.docker
}
fn way() -> Way {
    Way {
        id: ID.into(),
        name: "Container".into(),
        title: "Containers".into(),
        recommended: true,
        about: "Each job runs in a container of its own. It has the tools of the image, and does not see the files of this computer.".into(),
        agents: true,
        sign: "docker".into(),
        looks: true,
        ..Way::default()
    }
}
/// Also where Docker is missing, so that the page can say what to do.
pub(super) async fn offer(here: &Here) -> Way {
    let Some(docker) = Docker::find().await else {
        return Way {
            problem: NOT_FOUND.into(),
            ..way()
        };
    };
    let system = docker.system().await;
    let system = system.and_then(|system| program(&system.arch).map(|_| system));
    let field = |id: &str, name: &str, about: &str, kind, example: &str| Field {
        id: id.into(),
        name: name.into(),
        about: about.into(),
        kind,
        example: example.into(),
        when: String::new(),
        clear: String::new(),
        on: false,
    };
    let mut way = way();
    way.fields = vec![
        field(
            "image",
            "Image",
            "Based on Debian or Ubuntu, with the tools of this project. MergeYard adds Git, GitHub CLI, Claude Code and Codex.",
            Kind::Text,
            IMAGE,
        ),
        field(
            "packages",
            "Extra packages",
            "Programs that the image lacks, as names of Debian or Ubuntu packages. They are installed once, and then every job has them.",
            Kind::Text,
            "python3 jq",
        ),
        field(
            SETUP,
            "Setup script",
            "Bash commands for what packages cannot bring, such as one exact version of a tool. They run as root while the image is built, without the project's code and variables, and again once a week. Install for all users, such as in /usr/local, because the home folder is not part of the image. Do not enter secrets.",
            Kind::Lines,
            "curl -fsSL https://example.com/tool.tar.gz | tar -xz -C /usr/local",
        ),
        field(
            "memory",
            "Memory in GB",
            "For each job.",
            Kind::Text,
            "No limit",
        ),
        field("cpus", "CPUs", "For each job.", Kind::Text, "No limit"),
        Field {
            clear: "Delete kept files".into(),
            ..field(
                KEEP,
                "Keep build output between jobs",
                "The next job for the same base branch keeps the build output. Output of one pull request reaches the next. Do not use this for repositories where strangers can open pull requests.",
                Kind::Switch,
                "",
            )
        },
        Field {
            when: KEEP.into(),
            ..field(
                "keep-branches",
                "Base branches",
                "Keep it only for pull requests into these branches, such as main, release/*. A star stands for any text. Empty means every branch.",
                Kind::Text,
                "All branches",
            )
        },
        Field {
            when: KEEP.into(),
            ..field(
                "keep-folders",
                "Folders for each base branch",
                "So many jobs at the same time can go on with build output. Further ones start fresh. Each folder needs its own disk space.",
                Kind::Text,
                "1",
            )
        },
        Field {
            on: true,
            ..field(
                TIDY,
                "Clean up by itself",
                "Once a day, MergeYard deletes what no job of this project has used for 30 days: its image, kept build output, and the files of the Docker that jobs have. Those of Docker also go once they have more than 20 GB. Later jobs download or build again what they need. Sign-ins and the caches of build tools stay.",
                Kind::Switch,
                "",
            )
        },
    ];
    match system {
        Err(reason) => {
            if reason == STOPPED {
                way.remedy = START_IT.into();
            }
            way.problem = reason;
        }
        Ok(system) if !docker_allowed(here, &system) => {}
        Ok(system) => {
            let about = if system.sysbox {
                "Each job gets a Docker of its own in its container. Sysbox keeps it apart from this computer."
            } else if cfg!(target_os = "macos") {
                "Each job gets a Docker of its own in its container. That container is privileged: harmful code in it could take over Docker on this Mac and the folders that Docker can open."
            } else {
                "Each job gets a Docker of its own in its container. That container is privileged: harmful code in it could take over this computer. With Sysbox installed here it is not."
            };
            if !system.sysbox {
                way.about.push_str(
                    " It also has a Docker of its own and is privileged for that, unless you turn that off.",
                );
            }
            way.fields.push(Field {
                on: true,
                ..field("docker", "Jobs can use Docker", about, Kind::Switch, "")
            });
        }
    }
    way
}

#[derive(Debug, Default, PartialEq)]
struct Settings {
    image: String,
    /// In a fixed order, with one space between them.
    packages: String,
    /// What else builds the image. Empty without one.
    setup: String,
    memory: Option<f64>,
    cpus: Option<f64>,
    /// None if nobody chose. Jobs then have it where the computer allows it.
    docker: Option<bool>,
    keep: bool,
    /// Patterns of base branches. None means all of them.
    branches: Vec<String>,
    /// How many sources stay for each base branch.
    folders: usize,
    /// What no job uses any more goes by itself.
    tidy: bool,
}
impl Settings {
    fn read(choice: Option<&Choice>) -> Result<Self, String> {
        let mut found = Self {
            image: IMAGE.into(),
            folders: 1,
            tidy: true,
            ..Self::default()
        };
        let number = |value: &str, what: &str| {
            let number = value.trim().parse::<f64>().ok();
            number
                .filter(|n| (0.1..=4096.0).contains(n))
                .map(Some)
                .ok_or_else(|| format!("Enter {what} as a number, such as 4."))
        };
        for (name, value) in choice.iter().flat_map(|choice| &choice.settings) {
            match name.as_str() {
                "image" => {
                    let image = value.trim();
                    let plain = |b: u8| b.is_ascii_alphanumeric() || b"._-/:@".contains(&b);
                    if !image.bytes().all(plain) || !image.starts_with(char::is_alphanumeric) {
                        return Err(
                            "Enter the name of an image, such as ghcr.io/company/build:1.".into(),
                        );
                    }
                    found.image = image.into();
                }
                "packages" => found.packages = packages(value)?,
                SETUP => found.setup = format!("{}\n", value.trim()),
                "memory" => found.memory = number(value, "the memory in GB")?,
                "cpus" => found.cpus = number(value, "the CPUs")?,
                "docker" => {
                    found.docker = match value.as_str() {
                        "on" => Some(true),
                        "off" => Some(false),
                        _ => return Err("Jobs can use Docker is either on or off.".into()),
                    }
                }
                KEEP => found.keep = value == "on",
                TIDY => found.tidy = value != "off",
                "keep-branches" => found.branches = branches(value)?,
                "keep-folders" => {
                    let most = value.trim().parse().ok();
                    let most = most.filter(|n| (1..=100).contains(n));
                    found.folders = most.ok_or("Enter how many folders stay, from 1 to 100.")?;
                }
                _ => {
                    return Err(
                        "MergeYard on this computer does not know all of these settings. Update it there."
                            .into(),
                    );
                }
            }
        }
        Ok(found)
    }
}

/// What to do when nobody is signed in there.
const SIGN_IN: &str =
    "Check the computer’s agent account, or sign in separately under Runtime of this project.";
/// The script that finishes the image.
const SETUP: &str = "setup";
/// The switch for build output that stays.
const KEEP: &str = "keep";
/// The switch for `tidy.rs`. It is on unless a person turns it off.
const TIDY: &str = "clean-up";
fn branches(value: &str) -> Result<Vec<String>, String> {
    let names = value.split([' ', ',']).filter(|name| !name.is_empty());
    let never = |c: char| c.is_control() || "~^:?[\\".contains(c);
    names
        .map(|name| match name.contains(never) {
            true => Err("Enter base branches, such as main, release/*.".into()),
            false => Ok(name.to_owned()),
        })
        .collect()
}
/// A star in the pattern stands for any text, also for none.
fn matches(pattern: &str, name: &str) -> bool {
    let Some((start, rest)) = pattern.split_once('*') else {
        return pattern == name;
    };
    let Some(name) = name.strip_prefix(start) else {
        return false;
    };
    let mut ends = name.char_indices().map(|(at, _)| at).chain([name.len()]);
    ends.any(|at| matches(rest, &name[at..]))
}

/// They reach a shell, so nothing but names passes, each with its version if
/// it needs one. To apt, a minus at the end means to remove the package.
fn packages(value: &str) -> Result<String, String> {
    let names = value.split([' ', ',']).filter(|name| !name.is_empty());
    let names: BTreeSet<&str> = names.collect();
    for name in &names {
        let plain = |b: u8| b.is_ascii_alphanumeric() || b".+-:=~".contains(&b);
        if !name.starts_with(|c: char| c.is_ascii_alphanumeric())
            || name.ends_with('-')
            || !name.bytes().all(plain)
        {
            return Err(
                "Enter names of packages with spaces between them, such as python3 jq.".into(),
            );
        }
    }
    Ok(names.into_iter().collect::<Vec<_>>().join(" "))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
/// The base image and the agents get newer once in this time.
const WEEK: u64 = 7 * 24 * 3600;
fn week() -> u64 {
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    now.map_or(0, |now| now.as_secs() / WEEK)
}
/// One at a time. Projects share most of their layers. The value says when a
/// newer image was not to be had.
static BUILDS: tokio::sync::Mutex<Option<Instant>> = tokio::sync::Mutex::const_new(None);

/// The project's image with everything that a job needs in it.
async fn image(
    here: &Here,
    docker: &Docker,
    system: &System,
    settings: &Settings,
    line: Line<'_>,
) -> Result<String, String> {
    let Settings {
        image: base,
        packages,
        setup,
        ..
    } = settings;
    let mut failed = BUILDS.lock().await;
    let program = program(&system.arch)?;
    let program = tokio::task::spawn_blocking(move || fs::read(program))
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or("Cannot read the program for containers.")?;
    let mut hash = Context::new(&SHA256);
    for part in [
        base.as_bytes(),
        packages.as_bytes(),
        setup.as_bytes(),
        RECIPE.as_bytes(),
        START.as_bytes(),
        &program,
    ] {
        hash.update(&(part.len() as u64).to_le_bytes());
        hash.update(part);
    }
    let tag = format!(
        "mergeyard-job:{}-{}",
        here.name,
        hex(&hash.finish().as_ref()[..6])
    );
    tidy::used(here, &[&tag])?;
    let label = r#"{{index .Config.Labels "mergeyard.week"}}"#;
    let built = docker
        .read(&["image", "inspect", "--format", label, &tag])
        .await
        .ok();
    let week = week().to_string();
    let lately = failed.is_some_and(|at| at.elapsed() < Duration::from_secs(3600));
    if built.as_ref().is_some_and(|old| *old == week || lately) {
        return Ok(tag);
    }
    let name = format!("image-{}", uuid::Uuid::new_v4().simple());
    let folder = Folder(here.base.join(name));
    let written = local::private(&folder.0)
        .and_then(|()| fs::write(folder.0.join("Dockerfile"), RECIPE))
        .and_then(|()| fs::write(folder.0.join("start"), START))
        .and_then(|()| fs::write(folder.0.join("setup"), setup))
        .and_then(|()| fs::write(folder.0.join("mergeyard"), &program));
    let done = match written {
        Ok(()) => {
            let build = Build {
                docker,
                base,
                packages,
                setup,
                week: &week,
                owner: &here.name,
                tag: &tag,
                folder: &folder.0,
            };
            match build.run(true, line).await {
                // An image can also exist only on this computer. Any other
                // failure is real, and an old base must not hide it.
                Err(_)
                    if docker.read(&["image", "inspect", base]).await.is_ok()
                        && docker
                            .read_for(&["pull", "--quiet", base], Duration::from_secs(1800))
                            .await
                            .is_err() =>
                {
                    line(&format!(
                        "\t{base} cannot be fetched, so the one on this computer is used"
                    ))?;
                    build.run(false, line).await
                }
                done => done,
            }
        }
        Err(_) => Err("Cannot write the image. Check the free disk space.".into()),
    };
    match done {
        Ok(()) => {
            *failed = None;
            forget_images(here, docker, &chosen(base, packages, setup), &tag).await;
            Ok(tag)
        }
        // Last week's image still works.
        Err(reason) if built.is_some() => {
            eprintln!("Cannot renew the image of {base}: {reason}");
            line("Using the earlier image, because the new one failed")?;
            line(&format!("\t{reason}"))?;
            *failed = Some(Instant::now());
            Ok(tag)
        }
        Err(reason) => Err(format!("Cannot build the image from {base}. {reason}")),
    }
}
/// What Docker builds from. It also goes when the build is cancelled.
struct Folder(PathBuf);
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
struct Build<'a> {
    docker: &'a Docker,
    base: &'a str,
    packages: &'a str,
    setup: &'a str,
    week: &'a str,
    owner: &'a str,
    tag: &'a str,
    folder: &'a Path,
}
impl Build<'_> {
    async fn run(&self, pull: bool, line: Line<'_>) -> Result<(), String> {
        let docker = self.docker.command();
        // Docker tells about the build on stderr. A shell puts both together.
        #[cfg(unix)]
        let (mut command, program) = (
            Command::new("/bin/sh"),
            docker.get_program().to_string_lossy().into_owned(),
        );
        #[cfg(windows)]
        let (mut command, program) = {
            let (bash, _) = local::tool("bash")
                .await
                .ok_or_else(|| format!("Install {} on this computer.", super::system::BASH))?;
            let program = super::system::shell_path(Path::new(docker.get_program()));
            (Command::new(bash), program)
        };
        command
            .env_clear()
            .envs(docker.get_envs().filter_map(|(k, v)| Some((k, v?))))
            .args(["-c", r#"exec "$0" "$@" 2>&1"#])
            .arg(program)
            .args(["build", "--progress", "plain", "--tag", self.tag]);
        if pull {
            command.arg("--pull");
        }
        for value in [
            format!("IMAGE={}", self.base),
            format!("PACKAGES={}", self.packages),
            format!("WEEK={}", self.week),
        ] {
            command.args(["--build-arg", &value]);
        }
        for label in [
            format!("mergeyard.owner={}", self.owner),
            format!(
                "mergeyard.base={}",
                chosen(self.base, self.packages, self.setup)
            ),
            format!("mergeyard.week={}", self.week),
        ] {
            command.args(["--label", &label]);
        }
        command.arg(self.folder);
        let mut last = VecDeque::new();
        let mut at = 0;
        let mut watch = |text: &str| {
            if last.len() == 60 {
                last.pop_front();
            }
            last.push_back(text.to_owned());
            // Docker names a step again when it comes back to it.
            if let Some((step, all)) = step(text).filter(|(step, _)| *step > at) {
                at = step;
                line(&format!("Building the image, step {step} of {all}"))?;
            }
            let short: String = text.chars().take(400).collect();
            line(&format!("\t{short}"))
        };
        let reply = local::follow(command, b"", 1800, &mut watch).await?;
        match reply.code {
            0 => Ok(()),
            super::TIMEOUT => Err("It took longer than half an hour.".into()),
            _ => Err(cause(last.make_contiguous())),
        }
    }
}
/// Reads `#7 [3/8] RUN …`.
fn step(line: &str) -> Option<(u32, u32)> {
    let (_, rest) = line.strip_prefix('#')?.split_once(" [")?;
    let (step, all) = rest
        .split_once(']')?
        .0
        .rsplit(' ')
        .next()?
        .split_once('/')?;
    let number = |text: &str| text.parse::<u32>().ok();
    Some((number(step)?, number(all)?))
}
/// The lines that tell a person what went wrong in a build.
fn cause(last: &[String]) -> String {
    // The recipe says some reasons itself. Its own text is also in the output.
    let own = last.iter().find_map(|line| {
        let (before, reason) = line.split_once("MERGEYARD: ")?;
        (before.starts_with('#') && !before.contains("echo")).then_some(reason)
    });
    if let Some(reason) = own {
        return reason.into();
    }
    // Some Linux systems have it in a package of its own.
    if last
        .iter()
        .any(|line| line.contains("buildx component is missing"))
    {
        return NO_BUILDX.into();
    }
    let error = last.iter().rev().find(|line| line.starts_with("ERROR: "));
    match error {
        Some(line) => line.trim_start_matches("ERROR: ").into(),
        None => last[last.len().saturating_sub(5)..].join("\n"),
    }
}
/// What a project chose for its image. Another project can add something else
/// to the same one, and both images stay.
fn chosen(base: &str, packages: &str, setup: &str) -> String {
    let setup = match setup {
        "" => String::new(),
        _ => format!("+{}", hex(&digest(setup)[..6])),
    };
    let parts = [base, packages, &setup];
    let parts: Vec<_> = parts.into_iter().filter(|part| !part.is_empty()).collect();
    parts.join(" ")
}
/// Images of earlier versions of this program or of the recipe.
async fn forget_images(here: &Here, docker: &Docker, base: &str, tag: &str) {
    let owner = format!("label=mergeyard.owner={}", here.name);
    let base = format!("label=mergeyard.base={base}");
    let list = [
        "image",
        "ls",
        "--filter",
        &owner,
        "--filter",
        &base,
        "--format",
        "{{.Repository}}:{{.Tag}}",
    ];
    let old = docker.read(&list).await.unwrap_or_default();
    for old in old.lines().filter(|old| *old != tag && !old.contains('<')) {
        // One that is still in use goes the next time.
        let _ = docker.read(&["image", "rm", old]).await;
    }
    let _ = docker
        .read(&["image", "prune", "-f", "--filter", &owner])
        .await;
}

/// What the names of a project's volumes start with.
fn project(here: &Here, repo: &str) -> String {
    let repo = digest(&repo.to_lowercase());
    format!("mergeyard-{}-{}", here.name, hex(&repo[..6]))
}
/// The same for those that keep a source, one for each base branch.
fn sources(here: &Here, repo: &str) -> String {
    format!("{}-source-", project(here, repo))
}
async fn kept_sources(here: &Here, docker: &Docker, repo: &str) -> Result<Vec<String>, String> {
    let owner = format!("label=mergeyard.owner={}", here.name);
    let list = ["volume", "ls", "-q", "--filter", &owner];
    let volumes = docker.read(&list).await?;
    let prefix = sources(here, repo);
    let names = volumes.lines().filter(|name| name.starts_with(&prefix));
    Ok(names.map(str::to_owned).collect())
}
/// Deletes the kept sources of a project. The second number is of those that a
/// job uses now, which stay.
async fn clear_kept(here: &Here, docker: &Docker, repo: &str) -> Result<(usize, usize), String> {
    let (mut gone, mut used) = (0, 0);
    for name in kept_sources(here, docker, repo).await? {
        let Some(_held) = Slot::reserve(name.clone()) else {
            used += 1;
            continue;
        };
        docker.read(&["volume", "rm", &name]).await?;
        gone += 1;
    }
    Ok((gone, used))
}
fn cleared((gone, used): (usize, usize)) -> String {
    let done = match gone {
        0 if used == 0 => return "There are no kept files.".into(),
        0 => "Nothing was deleted.".into(),
        1 => "Deleted 1 folder.".into(),
        n => format!("Deleted {n} folders."),
    };
    match used {
        0 => done,
        1 => format!("{done} A job uses 1 more now. Try again when it has ended."),
        n => format!("{done} Jobs use {n} more now. Try again when they have ended."),
    }
}

/// The volumes in use now. Two jobs cannot share one.
static SLOTS: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());
const CLOSE_TIME: Duration = Duration::from_secs(90);
struct Slot(String);
impl Slot {
    fn reserve(name: String) -> Option<Self> {
        let free = SLOTS.lock().unwrap().insert(name.clone());
        free.then(|| Self(name))
    }
    /// One of these volumes, or none if jobs are at work in all of them. One
    /// that `exists` comes first, because it holds build output.
    async fn source(names: &[String], exists: impl Fn(&str) -> bool) -> Option<Self> {
        let until = Instant::now() + CLOSE_TIME;
        loop {
            let free = |old: bool| {
                let mut names = names.iter().filter(|name| exists(name) == old);
                names.find_map(|name| Self::reserve(name.clone()))
            };
            if let Some(slot) = free(true) {
                return Some(slot);
            }
            // Close removes the link before cleanup. Give such a folder time to
            // return, but never wait for a job that is still at work.
            let returns = names.iter().any(|name| {
                let used = SLOTS.lock().unwrap().contains(name);
                used && !LINKS.lock().unwrap().values().any(|link| {
                    let source = link.container.source.as_ref();
                    source.is_some_and(|slot| slot.0 == *name)
                })
            });
            if !returns || Instant::now() >= until {
                return free(false);
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
    fn take(name: &str) -> Self {
        let mut used = SLOTS.lock().unwrap();
        let free = (1..)
            .map(|n| format!("{name}-{n}"))
            .find(|name| !used.contains(name))
            .unwrap_or_default();
        used.insert(free.clone());
        Self(free)
    }
}
impl Drop for Slot {
    fn drop(&mut self) {
        SLOTS.lock().unwrap().remove(&self.0);
    }
}

/// The containers that run now, for the end of this program.
static RUNNING: Mutex<BTreeMap<String, Docker>> = Mutex::new(BTreeMap::new());
/// The end of its program is known once `ended` is set.
struct Container {
    name: String,
    docker: Docker,
    slot: Option<Slot>,
    source: Option<Slot>,
    ended: Arc<AtomicBool>,
}
impl Drop for Container {
    fn drop(&mut self) {
        let (name, docker) = (self.name.clone(), self.docker.clone());
        let (slot, ended) = (self.slot.take(), self.ended.clone());
        let source = self.source.take();
        let remove = move || {
            // One that is just being created cannot be removed yet.
            for _ in 0..60 {
                let _ = docker
                    .command()
                    .args(["rm", "-f", "-v", &name])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
                for _ in 0..20 {
                    if ended.load(Ordering::Acquire) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                if ended.load(Ordering::Acquire) {
                    break;
                }
            }
            RUNNING.lock().unwrap().remove(&name);
            drop(slot);
            drop(source);
        };
        let _ = std::thread::Builder::new().spawn(remove);
    }
}

/// What the program in a container is asked now.
struct Calls {
    open: HashMap<u64, mpsc::UnboundedSender<Event>>,
    /// Why nothing can be asked any more.
    end: Option<String>,
}
struct Link {
    down: mpsc::UnboundedSender<Down>,
    calls: Arc<Mutex<Calls>>,
    next: AtomicU64,
    container: Container,
    image: String,
    seen: Mutex<look::Seen>,
    /// This computer's own sign-in, in each form. The server does not know it,
    /// so it cannot take it out of what the job prints.
    hide: Arc<Mutex<Vec<String>>>,
}
static LINKS: LazyLock<Mutex<HashMap<String, Arc<Link>>>> = LazyLock::new(Default::default);
pub(super) fn has(key: &str) -> bool {
    LINKS.lock().unwrap().contains_key(key)
}
/// Every job has ended with its connection.
pub(super) fn clear() {
    LINKS.lock().unwrap().clear();
}
/// This program ends now.
pub(super) fn stop() {
    let running = RUNNING.lock().unwrap().clone();
    let Some(docker) = running.values().next() else {
        return;
    };
    let mut command = docker.command();
    command
        .args(["rm", "-f", "-v"])
        .args(running.keys())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let Ok(mut child) = command.spawn() else {
        return;
    };
    // Without an answer they still end, because their input has ended.
    for _ in 0..200 {
        if !matches!(child.try_wait(), Ok(None)) {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Ends an operation whose caller went away.
struct Call<'a> {
    link: &'a Link,
    id: u64,
}
impl Drop for Call<'_> {
    fn drop(&mut self) {
        let open = self.link.calls.lock().unwrap().open.remove(&self.id);
        if open.is_some() {
            let stop = Order::Stop { call: self.id };
            let _ = self.link.down.send(Down::Order(stop));
        }
    }
}
impl Link {
    fn end(&self) -> String {
        let calls = self.calls.lock().unwrap();
        calls.end.clone().unwrap_or_else(|| super::LOST.into())
    }
    async fn look(&self) -> Result<String, String> {
        let Container {
            name, docker, slot, ..
        } = &self.container;
        let format = "{{.CPUPerc}}|{{.MemUsage}}";
        let stats = ["stats", "--no-stream", "--format", format, name];
        let inner = ["exec", name, "sh", "-c", look::SCRIPT];
        let (stats, inner) = tokio::join!(docker.read(&stats), async {
            match slot {
                Some(_) => docker.read(&inner).await.ok(),
                None => None,
            }
        });
        let mut seen = self.seen.lock().unwrap();
        let mut facts = seen.stats(&stats?);
        facts.push(look::Fact {
            name: "Image",
            value: self.image.clone(),
            live: false,
        });
        if let Some(inner) = inner {
            let hide = self.hide.lock().unwrap().clone();
            seen.containers(&super::source::hidden(inner, &hide));
        }
        let look = look::Look {
            title: "Container",
            facts,
            parts: &seen.parts,
        };
        serde_json::to_string(&look).map_err(|e| e.to_string())
    }
    async fn call(&self, op: Op, line: Line<'_>) -> Result<Reply, String> {
        let clean = |text: String| super::source::hidden(text, &self.hide.lock().unwrap());
        let mut line = |text: &str| line(&clean(text.to_owned()));
        match self.run(op, &mut line).await {
            Ok(reply) => Ok(Reply {
                out: clean(reply.out),
                // The agent speaks of the computer, and this is not it.
                advice: match reply.advice.as_str() {
                    "" => String::new(),
                    _ => SIGN_IN.into(),
                },
                remedy: clean(reply.remedy),
                ..reply
            }),
            Err(reason) => Err(clean(reason)),
        }
    }
    async fn run(&self, op: Op, line: Line<'_>) -> Result<Reply, String> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (events, mut inbox) = mpsc::unbounded_channel();
        {
            let mut calls = self.calls.lock().unwrap();
            if let Some(reason) = &calls.end {
                return Err(reason.clone());
            }
            calls.open.insert(id, events);
        }
        let call = Call { link: self, id };
        let _ = self.down.send(Down::Order(Order::Start {
            call: id,
            op: op.into(),
        }));
        let result = loop {
            match inbox.recv().await {
                Some(Event::Line { text, .. }) => line(&text)?,
                Some(Event::Done { reply, .. }) => break Ok(reply),
                Some(Event::Failed { reason, .. }) => break Err(reason),
                None => break Err(self.end()),
            }
        };
        // It is finished, so there is nothing to stop.
        self.calls.lock().unwrap().open.remove(&id);
        drop(call);
        result
    }
}

/// Containers of an earlier program of this owner, which it could not remove.
async fn sweep(here: &Here, docker: &Docker) {
    static DONE: OnceCell<()> = OnceCell::const_new();
    DONE.get_or_init(|| async {
        let owner = format!("label=mergeyard.owner={}", here.name);
        let old = docker.read(&["ps", "-aq", "--filter", &owner]).await;
        let old = old.unwrap_or_default();
        if !old.is_empty() {
            let mut args = vec!["rm", "-f", "-v"];
            args.extend(old.lines());
            let _ = docker.read(&args).await;
        }
    })
    .await;
}

/// Starts a container and waits until the program in it takes orders.
async fn start(
    here: &Here,
    key: &str,
    repo: &str,
    choice: Option<&Choice>,
    base_branch: Option<&str>,
    opening: bool,
    line: Line<'_>,
) -> Result<Arc<Link>, String> {
    if key.is_empty() || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err("Invalid job".into());
    }
    let settings = Settings::read(choice)?;
    let docker = Docker::find().await.ok_or(NOT_FOUND)?;
    let system = docker.system().await?;
    let allowed = docker_allowed(here, &system);
    if settings.docker == Some(true) && !allowed && !repo.is_empty() {
        return Err("The owner of this computer does not allow Docker inside of containers. Turn it off in the project's Runtime, or install Sysbox there.".into());
    }
    // A sign-in or a question without a project needs none.
    let own_docker = !repo.is_empty() && settings.docker.unwrap_or(allowed);
    sweep(here, &docker).await;
    line("Looking for the image")?;
    let image = image(here, &docker, &system, &settings, line).await?;
    line("Starting the container")?;

    let ours = format!("mergeyard-{}", here.name);
    let project = project(here, repo);
    if !repo.is_empty() {
        tidy::chosen(here, &project, settings.tidy, &image)?;
    }
    if opening && !settings.keep && !repo.is_empty() {
        let _ = clear_kept(here, &docker, repo).await;
    }
    let kept = |base: &&str| {
        let all = settings.branches.is_empty();
        settings.keep
            && !base.is_empty()
            && (all || settings.branches.iter().any(|p| matches(p, base)))
    };
    let source = match base_branch.filter(kept) {
        Some(base) => {
            let name = format!("{}{}", sources(here, repo), hex(&digest(base)[..6]));
            let names: Vec<_> = (1..=settings.folders)
                .map(|n| format!("{name}-{n}"))
                .collect();
            let old = kept_sources(here, &docker, repo).await.unwrap_or_default();
            Slot::source(&names, |name| old.iter().any(|old| old == name)).await
        }
        None => None,
    };
    let container = Container {
        name: format!("{ours}-{key}"),
        docker: docker.clone(),
        slot: own_docker.then(|| Slot::take(&format!("{project}-docker"))),
        ended: Default::default(),
        source,
    };
    let slots = [&container.slot, &container.source];
    let slots: Vec<_> = slots.into_iter().flatten().map(|s| s.0.as_str()).collect();
    tidy::used(here, &slots)?;
    let mut run = Command::from(docker.command());
    let volume = |name: &str, path: &str| {
        let label = format!("volume-label=mergeyard.owner={}", here.name);
        format!("type=volume,src={name},dst={path},{label}")
    };
    run.args(["run", "--interactive", "--init", "--rm", "--pull", "never"])
        // Browsers need more than Docker gives.
        .args(["--shm-size", "1g"])
        .args(["--name", &container.name])
        .args(["--hostname", "mergeyard"])
        .args(["--label", &format!("mergeyard.owner={}", here.name)])
        .args(["--mount", &volume(&format!("{project}-home"), HOME)])
        .args(["--mount", &volume(&format!("{ours}-sign-in"), "/sign-in")]);
    if let Some(source) = &container.source {
        let path = format!("/kept/{}", source.0);
        run.args(["--mount", &volume(&source.0, &path)])
            .args(["--env", &format!("MERGEYARD_KEEP={path}")]);
    } else {
        run.args(["--env", "MERGEYARD_KEEP="]);
    }
    if let Some(memory) = settings.memory {
        run.args(["--memory", &format!("{}m", (memory * 1024.0).round())]);
    }
    if let Some(cpus) = settings.cpus {
        run.args(["--cpus", &cpus.to_string()]);
    }
    if let Some(slot) = &container.slot {
        let rights = if system.sysbox {
            "--runtime=sysbox-runc"
        } else {
            "--privileged"
        };
        run.args([rights, "--env", "MERGEYARD_DOCKER=1"])
            .args(["--mount", &volume(&slot.0, "/var/lib/docker")]);
    } else {
        // The image could set it.
        run.args(["--env", "MERGEYARD_DOCKER="]);
    }
    // Tests replace GitHub and the model with a server on this computer.
    let fixture = crate::review::endpoint("");
    if !fixture.is_empty() {
        run.args(["--env", &format!("MERGEYARD_FIXTURE_URL={fixture}")])
            .args(["--add-host", "host.docker.internal:host-gateway"]);
    }
    run.args([&image, "/usr/local/bin/mergeyard", "job"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Ctrl-C in a terminal goes to this program, which removes it.
    #[cfg(unix)]
    run.process_group(0);
    #[cfg(windows)]
    run.creation_flags(0x0800_0200);
    let mut child = run
        .spawn()
        .map_err(|e| format!("Cannot start Docker: {e}"))?;
    RUNNING
        .lock()
        .unwrap()
        .insert(container.name.clone(), docker);

    let (down, mut orders) = mpsc::unbounded_channel::<Down>();
    let mut stdin = child.stdin.take().unwrap();
    tokio::spawn(async move {
        while let Some(order) = orders.recv().await {
            let Ok(mut text) = serde_json::to_vec(&order) else {
                continue;
            };
            text.push(b'\n');
            if stdin.write_all(&text).await.is_err() || stdin.flush().await.is_err() {
                return;
            }
        }
    });
    let calls = Arc::new(Mutex::new(Calls {
        open: HashMap::new(),
        end: None,
    }));
    let (started, ready) = oneshot::channel();
    let link = Arc::new(Link {
        down: down.clone(),
        calls: calls.clone(),
        next: AtomicU64::new(1),
        container,
        image: settings.image,
        seen: Default::default(),
        hide: Default::default(),
    });
    let hide = link.hide.clone();
    let ended = link.container.ended.clone();
    let server = here.server.clone();
    tokio::spawn(async move {
        // The link goes away before the container does. Only then this ends.
        let down = down.downgrade();
        let reason = read(&mut child, &calls, down, started, server, hide).await;
        let mut calls = calls.lock().unwrap();
        calls.end = Some(reason);
        calls.open.clear();
        ended.store(true, Ordering::Release);
    });
    match tokio::time::timeout(Duration::from_secs(180), ready).await {
        Ok(Ok(())) => Ok(link),
        Ok(Err(_)) => Err(link.end()),
        Err(_) => Err("The container did not start in time.".into()),
    }
}
/// Passes on what the program in the container says, until it ends. Returns
/// why it ended.
async fn read(
    child: &mut tokio::process::Child,
    calls: &Mutex<Calls>,
    down: mpsc::WeakUnboundedSender<Down>,
    started: oneshot::Sender<()>,
    server: String,
    hide: Arc<Mutex<Vec<String>>>,
) -> String {
    let mut out = BufReader::new(child.stdout.take().unwrap());
    let errors = tokio::spawn(local::tail(child.stderr.take().unwrap()));
    let mut started = Some(started);
    let mut asks = JoinSet::new();
    let mut line = Vec::new();
    loop {
        line.clear();
        let most = super::MAX_MESSAGE as u64;
        let read = (&mut out).take(most).read_until(b'\n', &mut line).await;
        if !matches!(read, Ok(1..)) || !line.ends_with(b"\n") {
            break;
        }
        while asks.try_join_next().is_some() {}
        match serde_json::from_slice(&line) {
            Ok(Up::Ready) => {
                if let Some(started) = started.take() {
                    let _ = started.send(());
                }
            }
            Ok(Up::Event(event)) => {
                let (Event::Line { call, .. }
                | Event::Done { call, .. }
                | Event::Failed { call, .. }) = &event;
                if let Some(inbox) = calls.lock().unwrap().open.get(call) {
                    let _ = inbox.send(event);
                }
            }
            Ok(Up::Account {
                id,
                agent,
                expected,
                refresh,
            }) => {
                let (down, hide) = (down.clone(), hide.clone());
                asks.spawn(async move {
                    let account = tokio::time::timeout(
                        Duration::from_secs(25),
                        super::agents::borrow::host(&agent, expected.as_deref(), refresh),
                    )
                    .await
                    .unwrap_or_else(|_| {
                        Err("The computer could not read its agent account in time.".into())
                    });
                    if let Ok(Some(account)) = &account {
                        let mut hide = hide.lock().unwrap();
                        if !hide.iter().any(|token| token == account.secret()) {
                            hide.push(account.secret().to_owned());
                        }
                    }
                    if let Some(down) = down.upgrade() {
                        let _ = down.send(Down::Account { id, account });
                    }
                });
            }
            Ok(Up::Ask {
                id,
                path,
                key,
                body,
            }) => {
                let (server, down) = (server.clone(), down.clone());
                asks.spawn(async move {
                    let (status, body) = ask(&server, &path, &key, body).await;
                    if let Some(down) = down.upgrade() {
                        let _ = down.send(Down::Answer { id, status, body });
                    }
                });
            }
            Err(_) => break,
        }
    }
    drop(out);
    let status = child.wait().await;
    let errors = errors.await.unwrap_or_default();
    let errors = errors.trim();
    match status.ok().and_then(|status| status.code()) {
        Some(137) => "The container of this job was stopped. The job may need more memory than its container has.".into(),
        _ if errors.is_empty() => "The container of this job ended.".into(),
        // The script that starts it says why.
        Some(70) => errors.into(),
        _ => format!("The container of this job ended. {errors}"),
    }
}
/// The server knows the job by its key, wherever the request comes from.
async fn ask(server: &str, path: &str, key: &str, body: String) -> (u16, String) {
    static CLIENT: LazyLock<reqwest::Client> = LazyLock::new(super::http);
    if !PATHS.contains(&path) {
        return (404, String::new());
    }
    let reply = CLIENT
        .post(format!("{server}{path}"))
        .header("origin", server)
        .header("content-type", "application/json")
        .bearer_auth(key)
        .body(body)
        .send()
        .await;
    match reply {
        Ok(reply) => (
            reply.status().as_u16(),
            reply.text().await.unwrap_or_default(),
        ),
        Err(_) => (502, String::new()),
    }
}

/// Ends the container when its one operation has ended.
struct Only(String);
impl Drop for Only {
    fn drop(&mut self) {
        LINKS.lock().unwrap().remove(&self.0);
    }
}
fn keep(key: &str, link: &Arc<Link>) {
    LINKS.lock().unwrap().insert(key.into(), link.clone());
}

pub(super) async fn run(here: &Here, op: Op, line: Line<'_>) -> Result<Reply, String> {
    let key = op.key().to_owned();
    let refused = |reason| Reply {
        code: REFUSED,
        out: reason,
        ..Reply::default()
    };
    let mut op = op;
    if let Op::Open {
        source: Some(source),
        ..
    } = &mut op
    {
        if !source.web() {
            return Ok(refused(super::source::SSH.into()));
        }
        // The container has no sign-in of its own. An owner who allows only
        // containers keeps the one of this computer out of them.
        if source.login.is_none() && !here.limits.only_containers {
            source.login = super::source::saved_login(source).await;
        }
        source.author = super::source::author().await;
    }
    match &op {
        Op::Open {
            repo,
            choice,
            commit,
            base_branch,
            source,
            ..
        } => {
            let link = match start(
                here,
                &key,
                repo,
                choice.as_ref(),
                base_branch.as_deref().filter(|_| !commit.is_empty()),
                true,
                line,
            )
            .await
            {
                Ok(link) => link,
                Err(reason) => return Ok(refused(reason)),
            };
            if let Some(login) = source.as_ref().and_then(|s| s.login.as_ref()) {
                link.hide.lock().unwrap().extend(login.forms());
            }
            keep(&key, &link);
            if !commit.is_empty() {
                line("Getting the code")?;
            }
            link.call(op, line).await
        }
        Op::Try { repo, choice, .. } => {
            let link = match start(here, &key, repo, choice.as_ref(), None, false, line).await {
                Ok(link) => link,
                Err(reason) => {
                    let remedy = if reason.ends_with(NO_BUILDX) {
                        INSTALL_BUILDX.into()
                    } else {
                        String::new()
                    };
                    return Ok(Reply {
                        remedy,
                        ..refused(reason)
                    });
                }
            };
            line("Looking at the tools")?;
            link.call(op, line).await
        }
        Op::SignIn { choice, .. } | Op::Import { choice, .. } => {
            // Only the volume of the sign-in matters here.
            let link = match start(here, &key, "", choice.as_ref(), None, false, line).await {
                Ok(link) => link,
                Err(reason) => return Ok(refused(reason)),
            };
            keep(&key, &link);
            let _only = Only(key);
            link.call(op, line).await
        }
        Op::Clear { repo, field, .. } => {
            if field != KEEP {
                return Err("MergeYard on this computer does not know this setting.".into());
            }
            let docker = Docker::find().await.ok_or(NOT_FOUND)?;
            Ok(Reply {
                out: cleared(clear_kept(here, &docker, repo).await?),
                ..Reply::default()
            })
        }
        Op::Close { .. } => {
            let link = LINKS.lock().unwrap().remove(&key);
            let Some(link) = link else {
                return Ok(Reply::default());
            };
            // The container goes away in any case. The program inside decides
            // whether its source can stay.
            let _ = tokio::time::timeout(CLOSE_TIME, link.call(op, line)).await;
            Ok(Reply::default())
        }
        _ => {
            let link = LINKS.lock().unwrap().get(&key).cloned();
            let link = link.ok_or("This job has no container any more.")?;
            if matches!(op, Op::Look { .. }) {
                return Ok(Reply {
                    out: link.look().await?,
                    ..Reply::default()
                });
            }
            link.call(op, line).await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn choice(settings: &[(&str, &str)]) -> Choice {
        Choice {
            way: ID.into(),
            settings: settings
                .iter()
                .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
                .collect(),
        }
    }

    #[test]
    fn settings_have_a_meaning_or_are_refused() {
        let read = |settings: &[_]| Settings::read(Some(&choice(settings)));
        assert_eq!(read(&[]).unwrap(), Settings::read(None).unwrap());
        let all = [
            ("image", " mcr.example.com/dotnet/sdk:10.0-noble "),
            ("packages", " python3, jq  g++ python3 "),
            ("memory", "8"),
            ("cpus", "1.5"),
            ("setup", " set -x\n\tcurl example.com "),
            ("docker", "on"),
            ("keep", "on"),
            ("keep-branches", " main, release/*  "),
            ("keep-folders", " 3 "),
            ("clean-up", "off"),
        ];
        let expected = Settings {
            image: "mcr.example.com/dotnet/sdk:10.0-noble".into(),
            packages: "g++ jq python3".into(),
            memory: Some(8.0),
            cpus: Some(1.5),
            setup: "set -x\n\tcurl example.com\n".into(),
            docker: Some(true),
            keep: true,
            branches: vec!["main".into(), "release/*".into()],
            folders: 3,
            tidy: false,
        };
        assert!(read(&[]).unwrap().tidy);
        assert_eq!(read(&[]).unwrap().docker, None);
        assert_eq!(read(&[("docker", "off")]).unwrap().docker, Some(false));
        assert_eq!(read(&all).unwrap(), expected);
        for wrong in [
            ("image", "--privileged"),
            ("image", "a b"),
            ("image", "a\nb"),
            ("packages", "jq\nid"),
            ("packages", "jq; id"),
            ("packages", "--reinstall"),
            ("packages", "$(id)"),
            ("packages", "git-"),
            ("memory", "much"),
            ("memory", "0"),
            ("cpus", "NaN"),
            ("keep-branches", "main [x]"),
            ("keep-folders", "0"),
            ("keep-folders", "many"),
            ("network", "host"),
            ("docker", "false"),
        ] {
            assert!(read(&[wrong]).is_err(), "{wrong:?}");
        }
    }

    #[test]
    fn a_failed_build_tells_its_reason() {
        let lines = |text: &str| text.lines().map(str::to_owned).collect::<Vec<_>>();
        let own = "#6 0.1 + command -v apt-get\n#6 0.2 MERGEYARD: Use Debian.\n  15 | >>> echo 'MERGEYARD: Use Debian.' >&2\nERROR: failed to solve: exit code: 1";
        assert_eq!(cause(&lines(own)), "Use Debian.");
        let missing = "#2 ERROR: x\nERROR: failed to solve: nothing/here: not found\n";
        assert_eq!(
            cause(&lines(missing)),
            "failed to solve: nothing/here: not found"
        );
        let buildx = "ERROR: BuildKit is enabled but the buildx component is missing or broken.\n  Install it";
        assert_eq!(cause(&lines(buildx)), NO_BUILDX);
        assert_eq!(cause(&lines("a\nb")), "a\nb");
        assert_eq!(step("#9 [ 3/10] RUN set -eu;"), Some((3, 10)));
        for other in ["#9 0.4 Get:1 [3 kB]", "#1 [internal] load", "#9 DONE 0.1s"] {
            assert_eq!(step(other), None, "{other}");
        }
    }

    #[test]
    fn two_containers_never_share_the_files_of_docker() {
        let [one, two] = [Slot::take("test"), Slot::take("test")];
        assert_ne!(one.0, two.0);
        let first = one.0.clone();
        drop(one);
        assert_eq!(Slot::take("test").0, first);
        drop(two);
    }

    #[tokio::test]
    async fn a_job_takes_a_kept_folder_before_it_makes_another() {
        let names = ["pool-1", "pool-2", "pool-3"].map(str::to_owned);
        let old = |name: &str| name == "pool-2";
        let first = Slot::source(&names, old).await.unwrap();
        assert_eq!(first.0, "pool-2");
        // Its container ends, so the next step waits for it.
        let later = async {
            tokio::time::sleep(Duration::from_millis(150)).await;
            drop(first);
        };
        let (next, ()) = tokio::join!(Slot::source(&names, old), later);
        assert_eq!(next.unwrap().0, "pool-2");
        assert_eq!(Slot::source(&names, |_| false).await.unwrap().0, "pool-1");
    }

    #[test]
    fn a_star_stands_for_any_text_of_a_base_branch() {
        for (pattern, name) in [
            ("main", "main"),
            ("*", "main"),
            ("release/*", "release/1/hot"),
            ("*-lts", "v2-lts"),
            ("r*/*x", "release/ä1x"),
        ] {
            assert!(matches(pattern, name), "{pattern} {name}");
        }
        for (pattern, name) in [
            ("main", "main2"),
            ("release/*", "release"),
            ("*-lts", "v2-lts-1"),
        ] {
            assert!(!matches(pattern, name), "{pattern} {name}");
        }
    }

    #[test]
    fn deleting_kept_files_says_what_became_of_them() {
        assert_eq!(cleared((0, 0)), "There are no kept files.");
        assert_eq!(cleared((2, 0)), "Deleted 2 folders.");
        assert_eq!(
            cleared((0, 1)),
            "Nothing was deleted. A job uses 1 more now. Try again when it has ended."
        );
    }

    #[test]
    fn a_kept_source_is_used_by_only_one_container() {
        let first = Slot::reserve("test-source".into()).unwrap();
        assert!(Slot::reserve("test-source".into()).is_none());
        drop(first);
        assert!(Slot::reserve("test-source".into()).is_some());
    }
}
