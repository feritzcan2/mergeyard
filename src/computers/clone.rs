//! The source of a job: the project's one copy on this computer, and from it a
//! repository of the job's own.
use super::{
    Reply, access,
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
    let mut run = if given {
        command("git", job).await
    } else {
        plain("git", job).await
    };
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
    follow(run, b"", 1800, &mut |_| Ok(())).await
}
/// Gets the commit into the project's one copy on this computer, and from there
/// into a repository of the job. Objects are linked, so this is quick and small.
/// A worktree would share branches, stashes and settings between running jobs.
pub(super) async fn checkout(
    copies: &Path,
    job: &Path,
    repo: &str,
    commit: &str,
) -> Result<(), String> {
    if !crate::projects::valid_repo(repo)
        || commit.len() != 40
        || !commit.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err("Invalid source".into());
    }
    let failed = |_| "Cannot create the project's copy. Check the free disk space.".to_owned();
    let name = repo.to_lowercase();
    let cache = copies.join(format!("{name}.git"));
    private(&cache).map_err(failed)?;
    let lock = fs::File::create(cache.with_extension("lock")).map_err(failed)?;
    // Another connection of this user can use the same copy.
    let _lock = tokio::task::spawn_blocking(move || lock.lock().map(|()| lock))
        .await
        .map_err(|_| "Stopped")?
        .map_err(failed)?;
    let cache = cache.to_str().ok_or("Invalid work folder")?;
    let url = format!("https://github.com/{repo}.git");
    let done = user_git(job, &["init", "-q", "--bare", "--template=", cache]).await?;
    if done.code != 0 {
        return Err(format!("Git failed. {}", done.out.trim()));
    }
    let object = format!("{commit}^{{commit}}");
    let known = ["--git-dir", cache, "cat-file", "-e", &object];
    let branches = [
        "--git-dir",
        cache,
        "fetch",
        "-q",
        "--prune",
        "--no-tags",
        &url,
        "+refs/heads/*:refs/heads/*",
    ];
    let mut given = access::given(job);
    let mut fetched = git_as(job, given, &branches).await?;
    // The person's own access may reach what the job's does not.
    if fetched.code != 0 && given {
        given = false;
        fetched = git_as(job, given, &branches).await?;
    }
    // A merged or replaced commit is no longer on a branch.
    if fetched.code == 0 && user_git(job, &known).await?.code != 0 {
        let args = ["--git-dir", cache, "fetch", "-q", "--no-tags", &url, commit];
        git_as(job, given, &args).await?;
    }
    if user_git(job, &known).await?.code != 0 {
        if fetched.code == 0 {
            return Err(format!("GitHub no longer has commit {commit}."));
        }
        return Err(format!(
            "Git on this computer cannot read {repo}. Give MergeYard access under Integrations → GitHub, run “gh auth login” there with an account that has access, or check its network. {}",
            fetched.out.trim()
        ));
    }
    let source = job.join("source");
    let source = source.to_str().ok_or("Invalid work folder")?;
    for args in [
        &[
            "clone",
            "-q",
            "--local",
            "--no-checkout",
            "--template=",
            cache,
            source,
        ][..],
        &["-C", source, "remote", "set-url", "origin", &url],
        &["-C", source, "checkout", "-q", "--detach", commit],
    ] {
        let done = user_git(job, args).await?;
        if done.code != 0 {
            return Err(format!("Cannot prepare the source. {}", done.out.trim()));
        }
    }
    Ok(())
}
