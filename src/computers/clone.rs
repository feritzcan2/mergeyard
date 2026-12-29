//! The source of a job: the project's one copy on this computer, and from it a
//! repository of the job's own.
use super::{
    Line, Reply, access,
    local::{command, follow, plain, private},
};
use std::{fs, path::Path};

/// Git with the user's own settings and the job's GitHub access. It never asks
/// a question.
async fn user_git(job: &Path, args: &[&str]) -> Result<Reply, String> {
    git_as(job, true, args).await
}
/// Without the job's access Git uses the sign-in of this computer.
async fn git_as(job: &Path, given: bool, args: &[&str]) -> Result<Reply, String> {
    read_as(job, given, args, 1800, &mut |_| Ok(())).await
}
/// The same with a time limit of its own and each line that Git prints.
async fn read_as(
    job: &Path,
    given: bool,
    args: &[&str],
    seconds: u64,
    line: Line<'_>,
) -> Result<Reply, String> {
    let mut run = if given {
        command("git", job).await
    } else {
        plain("git", job).await
    };
    #[cfg(windows)]
    run.args(["-c", "core.longpaths=true"]);
    run.current_dir(job)
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "gc.autoDetach=false",
            "-c",
            "maintenance.autoDetach=false",
        ])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ASKPASS", "/usr/bin/false")
        .env("SSH_ASKPASS_REQUIRE", "never")
        .env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes")
        .env("GIT_LFS_SKIP_SMUDGE", "1");
    follow(run, b"", seconds, line).await
}
/// The default branch on GitHub, as the full name of its ref. Other jobs of the
/// project wait meanwhile and this one can do without it, so it gets little time.
async fn default_branch(job: &Path, given: bool, url: &str) -> Option<String> {
    let mut found = None;
    let args = ["ls-remote", "--symref", url, "HEAD"];
    let done = read_as(job, given, &args, 30, &mut |line| {
        let name = line
            .strip_prefix("ref: ")
            .and_then(|l| l.strip_suffix("\tHEAD"));
        if let Some(name) = name.filter(|n| n.starts_with("refs/heads/")) {
            found = Some(name.to_owned());
        }
        Ok(())
    })
    .await;
    found.filter(|_| done.is_ok_and(|d| d.code == 0))
}
/// Gets the commit into the project's one copy on this computer, and from there
/// into a repository of the job. Objects are linked, so this is quick and small.
/// A worktree would share branches, stashes and settings between running jobs.
///
/// The job gets what an ordinary clone has: the tags, the default branch and
/// the commit on its branch. Build tools read them, for example to find a
/// version, and can fail or take minutes without them. The work itself needs
/// only the commit, so it goes on where one of them is not to be had.
pub(super) async fn checkout(
    copies: &Path,
    job: &Path,
    repo: &str,
    commit: &str,
    branch: Option<&str>,
) -> Result<(), String> {
    if !crate::computers::valid_repo(repo) {
        return Err("Invalid source".into());
    }
    let url = format!("https://github.com/{repo}.git");
    let from = Place {
        name: &repo.to_lowercase(),
        url: &url,
        given: access::given(job),
        github: Some(repo),
    };
    fetch(copies, job, from, commit, branch).await
}
/// The same from any address. Git has no other access than the one it was given.
pub(super) async fn from_address(
    copies: &Path,
    job: &Path,
    key: &str,
    url: &str,
    commit: &str,
    branch: Option<&str>,
) -> Result<(), String> {
    if !super::source::valid_key(key) {
        return Err("Invalid source".into());
    }
    let from = Place {
        name: key,
        url,
        given: true,
        github: None,
    };
    fetch(copies, job, from, commit, branch).await
}
struct Place<'a> {
    /// Of the copy on this computer.
    name: &'a str,
    url: &'a str,
    given: bool,
    github: Option<&'a str>,
}
async fn fetch(
    copies: &Path,
    job: &Path,
    from: Place<'_>,
    commit: &str,
    branch: Option<&str>,
) -> Result<(), String> {
    let Place {
        name,
        url,
        mut given,
        github,
    } = from;
    if commit.len() != 40 || !commit.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid source".into());
    }
    let failed = |_| "Cannot create the project's copy. Check the free disk space.".to_owned();
    let cache = copies.join(format!("{name}.git"));
    private(&cache).map_err(failed)?;
    let lock = fs::File::create(cache.with_extension("lock")).map_err(failed)?;
    // Another connection of this user can use the same copy.
    let _lock = tokio::task::spawn_blocking(move || lock.lock().map(|()| lock))
        .await
        .map_err(|_| "Stopped")?
        .map_err(failed)?;
    let cache = cache.to_str().ok_or("Invalid work folder")?;
    let done = user_git(job, &["init", "-q", "--bare", "--template=", cache]).await?;
    if done.code != 0 {
        return Err(format!("Git failed. {}", done.out.trim()));
    }
    let object = format!("{commit}^{{commit}}");
    let known = ["--git-dir", cache, "cat-file", "-e", &object];
    // Naming the tags also follows the ones that moved or were deleted.
    let refs = [
        "--git-dir",
        cache,
        "fetch",
        "-q",
        "--prune",
        "--no-tags",
        url,
        "+refs/heads/*:refs/heads/*",
        "+refs/tags/*:refs/tags/*",
    ];
    let mut fetched = git_as(job, given, &refs).await?;
    // The person's own access may reach what the job's does not.
    if fetched.code != 0 && given && github.is_some() {
        given = false;
        fetched = git_as(job, given, &refs).await?;
    }
    // The last known code is not for somebody who may not read it any more.
    if fetched.code != 0 && github.is_none() {
        return Err(super::source::unreachable(
            url,
            super::source::signed_in(job),
            &fetched.out,
        ));
    }
    // A merged or replaced commit is no longer on a branch.
    if fetched.code == 0 && user_git(job, &known).await?.code != 0 {
        let args = ["--git-dir", cache, "fetch", "-q", "--no-tags", url, commit];
        git_as(job, given, &args).await?;
    }
    if user_git(job, &known).await?.code != 0 {
        if fetched.code == 0 {
            let place = github.map_or("The repository", |_| "GitHub");
            return Err(format!("{place} no longer has commit {commit}."));
        }
        let repo = github.unwrap_or(url);
        return Err(format!(
            "Git on this computer cannot read {repo}. Give MergeYard access under Integrations → GitHub, run “gh auth login” there with an account that has access, or check its network. {}",
            fetched.out.trim()
        ));
    }
    // A clone takes over the branch that HEAD names. Without an answer the last
    // known one stays, and also where the branch is newer than the fetch.
    if fetched.code == 0
        && let Some(name) = default_branch(job, given, url).await
    {
        let here = ["--git-dir", cache, "show-ref", "--verify", "-q", &name];
        if user_git(job, &here).await?.code == 0 {
            let args = ["--git-dir", cache, "symbolic-ref", "HEAD", &name];
            user_git(job, &args).await?;
        }
    }
    prepare(job, cache, url, commit, branch).await
}

/// The old index tells Git which paths to remove, even if they are now ignored.
async fn prepare(
    job: &Path,
    cache: &str,
    url: &str,
    commit: &str,
    branch: Option<&str>,
) -> Result<(), String> {
    let source = job.join("source");
    let target = fs::read_link(&source).unwrap_or(source);
    let index = target.with_file_name("index.used");
    if index.is_file()
        && target.symlink_metadata().is_ok_and(|m| m.is_dir())
        && files(job, cache, url, commit, branch, Some(&index))
            .await
            .is_ok()
    {
        return Ok(());
    }
    erase(job, &target).await?;
    private(&target).map_err(|e| e.to_string())?;
    files(job, cache, url, commit, branch, None).await
}

#[cfg(windows)]
async fn erase(_: &Path, path: &Path) -> Result<(), String> {
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || super::local::remove(&path))
        .await
        .map_err(|_| "Cleanup stopped")?
}
/// A kept volume can contain files owned by the job's Docker.
#[cfg(unix)]
async fn erase(job: &Path, path: &Path) -> Result<(), String> {
    let kept = job.join("source").is_symlink();
    let mut run = plain(if kept { "sudo" } else { "rm" }, job).await;
    run.current_dir(job);
    if kept {
        run.args(["-n", "rm"]);
    }
    run.args(["-rf", "--"]).arg(path);
    let done = follow(run, b"", 120, &mut |_| Ok(())).await?;
    if done.code == 0 {
        Ok(())
    } else {
        Err("Cannot empty the source folder.".into())
    }
}

async fn files(
    job: &Path,
    cache: &str,
    url: &str,
    commit: &str,
    branch: Option<&str>,
    index: Option<&Path>,
) -> Result<(), String> {
    let source = job.join("source");
    // Both directories must be on the source volume for the rename below.
    let fresh = fs::read_link(&source)
        .unwrap_or(source.clone())
        .with_file_name("checkout");
    erase(job, &fresh).await?;
    let fresh_text = fresh.to_str().ok_or("Invalid work folder")?;
    for args in [
        &[
            "clone",
            "-q",
            // Kept sources and the shared repository are different volumes.
            if source.is_symlink() {
                "--no-hardlinks"
            } else {
                "--local"
            },
            "--no-checkout",
            "--template=",
            cache,
            fresh_text,
        ][..],
        &["-C", fresh_text, "remote", "set-url", "origin", url],
    ] {
        let done = user_git(job, args).await?;
        if done.code != 0 {
            return Err(format!("Cannot prepare the source. {}", done.out.trim()));
        }
    }
    erase(job, &source.join(".git")).await?;
    fs::rename(fresh.join(".git"), source.join(".git")).map_err(|e| e.to_string())?;
    if let Some(index) = index {
        fs::copy(index, source.join(".git/index")).map_err(|e| e.to_string())?;
    }
    let source = source.to_str().ok_or("Invalid work folder")?;
    if index.is_some() {
        let _ = user_git(
            job,
            &["-C", source, "update-index", "-q", "--really-refresh"],
        )
        .await?;
        // A job may also have set skip-worktree. Those paths must be checked out.
        let mut run = plain("bash", job).await;
        run.current_dir(source).args([
            "-o",
            "pipefail",
            "-c",
            "git ls-files -z | git update-index --no-skip-worktree -z --stdin",
        ]);
        if follow(run, b"", 120, &mut |_| Ok(())).await?.code != 0 {
            return Err("Cannot read the kept index.".into());
        }
    }
    checkout_commit(job, source, commit, branch).await?;
    if index.is_some() && user_git(job, &["-C", source, "clean", "-qffd"]).await?.code != 0 {
        return Err("Cannot clean the kept source.".into());
    }
    Ok(())
}

async fn checkout_commit(
    job: &Path,
    source: &str,
    commit: &str,
    branch: Option<&str>,
) -> Result<(), String> {
    // At the commit of the job, also if the branch has moved on since.
    if let Some(branch) = branch {
        let args = ["-C", source, "checkout", "-qf", "-B", branch, commit];
        if user_git(job, &args).await?.code == 0 {
            return Ok(());
        }
        // Its name can be in the way of another branch once it is deleted on
        // GitHub. The work does not depend on it.
    }
    let args = ["-C", source, "checkout", "-qf", "--detach", commit];
    let done = user_git(job, &args).await?;
    if done.code != 0 {
        return Err(format!("Cannot prepare the source. {}", done.out.trim()));
    }
    Ok(())
}

/// Only a completed job may publish an index for the next job to use.
pub(super) async fn keep(job: &Path, kept: &Path) -> Result<(), String> {
    let source = job.join("source");
    let source = source.to_str().ok_or("Invalid work folder")?;
    let mut submodule = false;
    let tracked = read_as(
        job,
        true,
        &["-C", source, "ls-files", "-s"],
        120,
        &mut |line| {
            submodule |= line.starts_with("160000 ");
            Ok(())
        },
    )
    .await?;
    if tracked.code != 0 || submodule {
        return Ok(());
    }
    fs::copy(job.join("source/.git/index"), kept.join("index.new"))
        .and_then(|_| fs::rename(kept.join("index.new"), kept.join("index")))
        .map_err(|e| e.to_string())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{
        os::unix::fs::symlink,
        path::PathBuf,
        process::Command,
        time::{Duration, SystemTime},
    };

    struct Folder(PathBuf);
    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn git(folder: &Path, args: &[&str]) -> String {
        let done = Command::new("git")
            .args([
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "core.hooksPath=/dev/null",
                "-C",
            ])
            .arg(folder)
            .args(args)
            .output()
            .unwrap();
        assert!(
            done.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&done.stderr)
        );
        String::from_utf8(done.stdout).unwrap().trim().into()
    }

    #[tokio::test]
    async fn a_kept_source_moves_to_the_commit_without_touching_unchanged_files() {
        let root =
            Folder(std::env::temp_dir().join(format!("mergeyard-kept-{}", uuid::Uuid::new_v4())));
        let repo = root.0.join("repo");
        let job = root.0.join("job");
        let source = job.join("source");
        let outside = root.0.join("outside");
        for path in [&repo, &source, &outside] {
            private(path).unwrap();
        }
        git(&repo, &["init", "-q", "-b", "main"]);
        for (name, body) in [
            ("same", "same"),
            ("changed", "before"),
            ("dirty", "original"),
            ("skip", "original"),
            ("obsolete", "old"),
            (".gitignore", "output\n"),
        ] {
            fs::write(repo.join(name), body).unwrap();
        }
        private(&repo.join("linked")).unwrap();
        fs::write(repo.join("linked/file"), "before").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-qm", "First"]);
        git(&repo, &["tag", "v1"]);
        let first = git(&repo, &["rev-parse", "HEAD"]);
        let cache = repo.to_str().unwrap();
        let url = "https://github.com/org/repo.git";
        prepare(&job, cache, url, &first, Some("feature"))
            .await
            .unwrap();

        fs::write(source.join("committed"), "agent commit").unwrap();
        git(&source, &["add", "committed"]);
        git(&source, &["commit", "-qm", "Agent"]);
        fs::write(source.join("staged"), "agent staged").unwrap();
        git(&source, &["add", "staged"]);
        fs::write(source.join("agent-file"), "untracked").unwrap();
        fs::write(source.join("output"), "build output").unwrap();
        fs::write(source.join("dirty"), "dirty").unwrap();
        git(
            &source,
            &["update-index", "--assume-unchanged", "same", "dirty"],
        );
        git(&source, &["update-index", "--skip-worktree", "skip"]);
        fs::write(source.join("skip"), "dirty").unwrap();
        private(&source.join("nested")).unwrap();
        git(&source.join("nested"), &["init", "-q"]);
        fs::remove_dir_all(source.join("linked")).unwrap();
        fs::write(outside.join("file"), "leave alone").unwrap();
        symlink(&outside, source.join("linked")).unwrap();
        private(&source.join(".git/hooks")).unwrap();
        fs::write(
            source.join(".git/hooks/post-checkout"),
            "#!/bin/sh\nexit 99\n",
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(
            source.join(".git/hooks/post-checkout"),
            fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        let old = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000_000);
        for name in ["same", "changed"] {
            fs::File::open(source.join(name))
                .unwrap()
                .set_modified(old)
                .unwrap();
        }
        keep(&job, &job).await.unwrap();
        fs::rename(job.join("index"), job.join("index.used")).unwrap();

        fs::write(repo.join("changed"), "after").unwrap();
        fs::write(repo.join("linked/file"), "after").unwrap();
        fs::remove_file(repo.join("obsolete")).unwrap();
        fs::write(repo.join(".gitignore"), "output\nobsolete\n").unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-qm", "Second"]);
        let second = git(&repo, &["rev-parse", "HEAD"]);
        prepare(&job, cache, url, &second, Some("feature"))
            .await
            .unwrap();
        assert_eq!(
            fs::metadata(source.join("same"))
                .unwrap()
                .modified()
                .unwrap(),
            old
        );
        assert!(
            fs::metadata(source.join("changed"))
                .unwrap()
                .modified()
                .unwrap()
                > old
        );
        assert_eq!(fs::read_to_string(source.join("changed")).unwrap(), "after");
        assert_eq!(
            fs::read_to_string(source.join("output")).unwrap(),
            "build output"
        );
        assert_eq!(
            fs::read_to_string(source.join("dirty")).unwrap(),
            "original"
        );
        assert_eq!(fs::read_to_string(source.join("skip")).unwrap(), "original");
        assert_eq!(
            fs::read_to_string(outside.join("file")).unwrap(),
            "leave alone"
        );
        for name in [
            "obsolete",
            "committed",
            "staged",
            "agent-file",
            "nested",
            ".git/hooks/post-checkout",
        ] {
            assert!(!source.join(name).exists(), "{name} survived");
        }
        assert_eq!(git(&source, &["rev-parse", "HEAD"]), second);
        assert_eq!(git(&source, &["branch", "--show-current"]), "feature");
        assert_eq!(git(&source, &["remote", "get-url", "origin"]), url);
        assert_eq!(git(&source, &["tag"]), "v1");
        assert_eq!(git(&source, &["status", "--porcelain"]), "");

        // A broken index discards the output and falls back to a fresh checkout.
        fs::write(job.join("index.used"), "broken index").unwrap();
        prepare(&job, cache, url, &second, Some("feature"))
            .await
            .unwrap();
        assert!(!source.join("output").exists());
        assert_eq!(git(&source, &["rev-parse", "HEAD"]), second);
        git(
            &source,
            &[
                "update-index",
                "--add",
                "--cacheinfo",
                &format!("160000,{second},module"),
            ],
        );
        keep(&job, &job).await.unwrap();
        assert!(
            !job.join("index").exists(),
            "Submodules must not leave a mark"
        );
    }
}
