# Connect a computer

A server runs jobs itself unless it was installed with `--no-local`. More computers can share the work or take it over. Each can be a workstation or a machine that is always on.

## What it needs

- The `mergeyard` program from the same release as the server. Linux or macOS.
- Git. It needs no GitHub sign-in of its own once [GitHub is connected](github.md) in MergeYard, because every job then brings its own access. Where that access cannot read the repository, or without a connection, Git fetches with its own sign-in on that computer, for example from `gh auth login` and `gh auth setup-git`. Without a connection, jobs publish nothing.
- Optionally the GitHub CLI `gh`. Agents use it to open pull requests and to post reviews. Without it they call GitHub's API directly.
- Claude Code, signed in once with `claude`, or Codex, signed in once with `codex login`. Work waits while the program that its agent runs with is missing. Where nobody is signed in, the setup and the **Computers** page say so and offer **Sign in**. It opens the program's own sign-in, which you finish in any browser, so the computer needs none. For Claude Code you choose between a Claude subscription (Pro, Max, Team or Enterprise) and the Anthropic Console, where your organization pays for what it uses. Then you paste the code that the page shows, and for Codex you enter a code there. The sign-in stays on the computer, and every job there uses it. Work that starts without one fails. MergeYard uses this sign-in as it is and never reads or copies it. A personal subscription is meant for one person's own use. If the work serves a team, sign in with an account of your organization, and check the provider's current terms.
- Whatever the projects need to build and test, for example Node, .NET or Docker. If something is missing during a job, Assistant [tries to install it](workflows.md#technical-errors).

## Connect it

Open **Computers → Connect computer**, choose the projects and create the command. Run it on the computer:

```sh
mergeyard connect https://mergeyard.example.com CODE owner/repo
```

The code works once and for 15 minutes. On Linux the command starts a service that also runs after a restart of the computer. On a Mac, or with only the `mergeyard` program, it works in that window, and `mergeyard connect` alone continues the connection later. `mergeyard allow owner/other` adds a project. The computer opens the connection itself, so it needs no open port. The server must have an HTTPS address, except on the same machine.

## Agents have full access

Every agent is an ordinary Claude Code or Codex without permission prompts. It works with your user account, can read your files, use your network and run any program, and so can the code of a pull request during a test. Only connect a computer and projects for which you accept that. A separate user account or a machine of its own limits the reach. MergeYard refuses pull requests from forks. Only the projects named on the computer can run there, whatever the server asks for.

## Jobs and their folders

MergeYard keeps one shared copy of each repository and gives every job its own folder, so several jobs can run side by side without seeing each other's changes. The folder is like an ordinary clone: the commit is checked out on its branch, or on the new branch that a coding step will push, and the default branch and the tags are there. Build tools that read the history, for example to find a version, work as in a clone of your own. If GitHub cannot be reached, a job starts from what the shared copy has. If its branch cannot be created, or the server has an older MergeYard, the commit is checked out without a branch. The folders are deleted afterwards. Choose the number of jobs at once under **Computers**. In a project's **Workflow**, the details of a step with an agent show this under **Runs on**: the computer, how it runs jobs and the folder of the jobs, for example `Mac-mini · Local folder · ~/.mergeyard/work`. The computer reports the last two itself, so a computer with an older MergeYard shows only its name. Everything lives in `~/.mergeyard`. Set `MERGEYARD_WORK` to use another place. Services that tests start still share the computer's ports and Docker.

## Git and GitHub in a job

A coding step commits, pushes a branch and opens a draft pull request, or pushes to the pull request's own branch if the step is set up to fix that pull request. A review step posts its own review. The server does not check or rewrite what an agent made. It gives each job a credential for its one repository, and that credential and the repository's own rules, such as branch protection, are the only limits:

| Job                                                                                                       | Access to the repository              |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Coding step of a workflow run                                                                             | Read and write code and pull requests |
| Review step that posts its review, in a workflow run                                                      | Read code, write to pull requests     |
| Everything else, such as other review steps, commands, tests of a step, Assistant and Slack conversations | Read                                  |

When the installation allows it, all three GitHub App tokens also read issues and their comments. A scheduled or issue review without a draft PR keeps its report in MergeYard and gets read access only.

The credential reaches every process of the job as `GH_TOKEN` and `GITHUB_TOKEN`, and Git uses it for the job's own repository. It does not change the computer's own Git settings and is not written into the repository. For every other repository Git keeps the sign-in of the computer's user, so a build can still fetch what it depends on. `gh` uses the job's credential for everything. Git and `gh` ask the server for a fresh token when they need one, so a push also works at the end of a long job. A program that read the variable itself keeps the token it started with. Commits carry the name of the account that the credential belongs to. With a saved token, the split between reading and publishing is only as strict as the tokens you saved.

Without write access a coding step is a dry run: the agent is told that nothing can be published, and the step answers No. A test of a coding step is always one.

## Offline, restarted or removed

If a computer goes offline, its running jobs stop as interrupted and new ones wait. If the server restarts, the jobs that were running start again from the beginning of their step. **Remove** under **Computers** ends its access at once.

## Several computers

A project with one connected computer uses it automatically. With several, choose one in the project's settings.

## A Linux computer that only runs jobs

```sh
./install.sh --computer
```

Then follow [Connect a computer](computers.md). The command from there starts a service, so the computer keeps working after a restart and while nobody is signed in. `systemctl --user status mergeyard-connect` shows it, and `systemctl --user disable --now mergeyard-connect` disconnects it.
