# Connect a computer

A server runs jobs itself unless it was installed with `--no-local`. More computers can share the work or take it over. Each can be a workstation or a machine that is always on.

## What it needs

- The `mergeyard` program from the same release as the server. Linux, macOS or [Windows](#windows).
- Git. It needs no GitHub sign-in of its own once [GitHub is connected](github.md) in MergeYard, because every job then brings its own access. Where that access cannot read the repository, or without a connection, Git fetches with its own sign-in on that computer, for example from `gh auth login` and `gh auth setup-git`. Without a connection, jobs publish nothing.
- Optionally the GitHub CLI `gh`. Agents use it to open pull requests and to post reviews. Without it they call GitHub's API directly.
- For [containers](#run-jobs-in-containers), Docker with Buildx. Some Linux systems have Buildx in a package of its own, such as `docker-buildx`. On Linux, [`./install.sh --docker`](#docker-on-linux) sets it up, also without a desktop. Then nothing else of this list has to be installed.
- Claude Code, signed in once with `claude`, or Codex, signed in once with `codex login`. Work waits while the program that its agent runs with is missing. Where nobody is signed in, the setup and the **Computers** page say so and offer **Sign in**. The setup also says when the chosen agent is signed in. **Sign in** opens the program's own sign-in, which you finish in any browser, so the computer needs none. For Claude Code you choose between a Claude subscription (Pro, Max, Team or Enterprise) and the Anthropic Console, where your organization pays for what it uses. Then you paste the code that the page shows, and for Codex you enter a code there. The sign-in stays on the computer, and every job there uses it. Work that starts without one fails. MergeYard uses this sign-in as it is and never reads or copies it. A personal subscription is meant for one person's own use. If the work serves a team, sign in with an account of your organization, and check the provider's current terms.
- Whatever the projects need to build and test, for example Node, .NET or Docker. If something is missing during a job, Assistant [tries to install it](workflows.md#technical-errors).

## Windows

On x64 Windows, [`MergeYard-Setup.exe`](https://github.com/feritzcan2/mergeyard/releases/latest/download/MergeYard-Setup.exe) installs the app for the Windows account that runs it, without administrator rights. It puts `mergeyard.exe` on the PATH, starts at sign-in and lives in the notification area. The computer runs jobs itself, as a Mac does. Install Git for Windows with Git on the PATH: command steps run with its Bash. Install and sign in to the coding agent in the same Windows account.

To let the computer work for another server, run the command from **Computers** in PowerShell:

```powershell
mergeyard connect https://mergeyard.example.com CODE owner/repo
```

The app keeps this connection, also after a restart of Windows, until you turn off **Keep this computer connected to its server** in its menu. Without the app, the command works in that window, Ctrl+C disconnects, and `mergeyard connect` alone continues the connection later. The connection is saved under `%USERPROFILE%\.mergeyard`, the app's data under `%LOCALAPPDATA%\MergeYard`, which only your account can open. Jobs run in local folders with your account's access. Windows starts no program in a folder whose path is longer than 258 characters, so a `MERGEYARD_WORK` of more than about 200 characters refuses every job.

For [containers](#run-jobs-in-containers), install [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/) with Linux containers. The package brings MergeYard for Linux, which runs inside of each container. The executables are not signed yet, so SmartScreen may ask once whether to run the installer.

## Connect it

While only one computer is connected, the menu does not list **Computers**. **Open Computers** in a project's **Runtime** leads there. Open **Computers → Connect computer**, choose the projects and create the command. Run it on the computer:

```sh
mergeyard connect https://mergeyard.example.com CODE owner/repo
```

The code works once and for 15 minutes. On Linux the command starts a service that also runs after a restart of the computer. On Windows the app keeps it. On a Mac, or with only the `mergeyard` program, it works in that window, and `mergeyard connect` alone continues the connection later. `mergeyard allow owner/other` adds a project. The computer opens the connection itself, so it needs no open port. The server must have an HTTPS address, except on the same machine.

## Agents have full access

Every agent is an ordinary Claude Code or Codex without permission prompts. It works with your user account, can read your files, use your network and run any program, and so can the code of a pull request during a test. Only connect a computer and projects for which you accept that. [Containers](#run-jobs-in-containers), a separate user account or a machine of its own limit the reach. MergeYard refuses pull requests from forks. Only the projects named on the computer can run there, whatever the server asks for.

## Jobs and their folders

MergeYard keeps one shared copy of each repository and gives every job its own folder, so several jobs can run side by side without seeing each other's changes. The folder is like an ordinary clone: the commit is checked out on its branch, or on the new branch that a coding step will push, and the default branch and the tags are there. Build tools that read the history, for example to find a version, work as in a clone of your own. If GitHub cannot be reached, a job starts from what the shared copy has. If its branch cannot be created, or the server has an older MergeYard, the commit is checked out without a branch. The folders are deleted afterwards. Choose the number of jobs at once under **Computers**. In a project's **Workflow**, the details of a step with an agent show this under **Runs on**: the computer, how it runs jobs and the folder of the jobs, for example `Mac-mini · Local folder · ~/.mergeyard/work`. The computer reports the last two itself, so a computer with an older MergeYard shows only its name. Everything lives in `~/.mergeyard`. Set `MERGEYARD_WORK` to use another place. Services that tests start still share the computer's ports and Docker. In [containers](#run-jobs-in-containers) they do not.

## Run jobs in containers

By default a job runs in a folder, with the account of the computer's user. A project can run each of its jobs in a container of its own instead. Everything is set on the page. In the project's **Runtime → Computer** choose **Containers**, which MergeYard recommends, instead of **Directly on the computer**:

- **Image**: based on Debian 12, Ubuntu 22.04 or a later version, with the tools of the project, for example the SDK of its language. Without one it is a plain Ubuntu. MergeYard adds Git, `gh`, Claude Code, Codex and Docker to it, and renews them once a week. An image from a private registry needs a `docker login` on the computer.
- **Extra packages**: programs that the image lacks, as names of Debian or Ubuntu packages with spaces between them, for example `python3 jq`. `name=version` asks for one version. MergeYard installs them into the project's image once, so every job has them right away. A program that no package brings needs an image of its own.
- **Memory** and **CPUs**: the most that one job can use.
- **Jobs can use Docker**: for projects whose jobs start containers themselves, for example databases for their tests. Each job then has a Docker of its own inside its container. Two jobs can use the same port at the same time, and what one of them leaves behind goes away with its container. No job gets the Docker of the computer.

**Keep build output between jobs** is off by default. When turned on, a job that ends properly with Yes or No keeps its source folder and ignored build output for the next job of the same base branch. Each job still gets a new container and its own Git repository. **Folders for each base branch** says how many of these folders stay, one if it is empty. So many jobs can use them at the same time, and further ones start fresh. Each folder needs its own disk space, and a job prefers one that already holds build output. A technical error or cancellation discards the output, and repositories with submodules start fresh. Output of one pull request reaches the next, so do not use this for repositories where strangers can open pull requests. **Base branches** limits it to pull requests into certain branches, such as `main, release/*`. Jobs of other branches then always start fresh. **Delete kept files** removes what the project keeps on this computer. Files that a job uses at that moment stay. After you turn the setting off, the next job removes them as well.

**Save and test** builds the image, starts a container and says what is missing. The first time takes a few minutes. Later jobs start in seconds. The page shows each step with its time and its output while it runs. The same test runs again by itself after a sign-in, and its first line says why it started. A run shows what its container needed under **Activity**, and **Runs on** in its details names the computer and the way. Under **Container** it shows the CPU and memory that the job uses, and the containers that the job started in its own Docker, each with the end of its log. It looks every few seconds, so a container that lives shorter can be missing. The last look stays after the job. Only administrators see it. Containers work on Linux, and on a Mac with the MergeYard app. If Docker is missing, does not run or may not be used, the page says so under **Containers** and the work waits. A job never falls back to a folder.

Assistant knows these settings, the steps and output of their last test, and the names of the project's variables, but never their values. **Set up with Assistant** on the page has it choose the image and the other settings, and **Set up yourself** shows the fields. You can change between the two at any time. Ask it as well when a program or a service is missing in the jobs. It looks at what the project needs and suggests settings. **Test and use** approves them: MergeYard tests them while jobs go on with the earlier ones, and uses them from the moment that the test passes. If it fails, nothing changes, and **Let Assistant solve it** has the cause found. Assistant works in the project's container itself. If settings that you saved by hand keep the container from starting, correct them on the page. A secret value, such as the password of a package feed, you always enter yourself. Assistant tells you its name and form.

The sign-in of the agents in containers is separate from the one of the computer. The test says when it is missing and offers **Sign in**. All containers on that computer share it.

In the project's **Workflow**, the Docker sign marks every step that runs in a container.

The agent in the container is the same as elsewhere, without permission prompts and with an open network. The container is the boundary: a job does not see the computer's files, its Git sign-in or its Docker. With **Jobs can use Docker** that boundary is weaker, because the container has to be privileged. Harmful code in it could take over a Linux computer, or on a Mac the machine of Docker Desktop and the folders that are shared with it. On Linux, install [Sysbox](https://github.com/nestybox/sysbox) and MergeYard uses it by itself. The containers are then not privileged.

What stays between the jobs of a project is in Docker volumes: the home folder with the shared copy of the repository and the caches of build tools, and the images that jobs have pulled. `docker volume ls --filter label=mergeyard.owner` lists them. If you remove one while no job runs, the next job fills it again. The volume that ends in `sign-in` holds the sign-in of the agents.

### Docker on Linux

A server without a desktop needs only Docker Engine, not Docker Desktop. On a new computer `./install.sh` asks in the terminal whether to set it up. Otherwise add the option, also later on an installed computer:

```sh
./install.sh --computer --docker
```

It uses `sudo` to install Docker with [Docker's own script](https://docs.docker.com/engine/install/ubuntu/#install-using-the-convenience-script), starts it and adds the user of MergeYard to the group `docker`. A Docker that is already there stays as it is. Whoever is in that group can do on the computer what root can do, so use a computer for jobs only. The group counts after a restart of the computer. The installer says so and names a command that does without one. If the script does not know your Linux, install Docker and Buildx from its packages and run the command again.

### Settings that do not work

When the test of the settings fails, **Let Assistant solve it** opens the conversation next to the error. Assistant reads the steps of the test and suggests other settings, and **Test and use** saves them once they pass. This also works when the project's container does not open at all, for example because of a wrong image name. The conversation then runs in the standard container, without the project's settings and variables. Jobs never do that: they wait until the settings are right.

### Allow only containers

The owner of a computer can rule out folders. Under **Computers → Connect computer** choose **Only containers**, or add the option to the command:

```sh
mergeyard connect --only-containers https://mergeyard.example.com CODE owner/repo
```

The server cannot change that later. Privileged containers are refused as well, unless you also allow them, with `--allow-docker`.

## Variables of a project

A project's **Runtime → Variables** hold secret values that each of its jobs gets in its environment, in a folder as well as in a container. Use them for what a build needs, for example the password of a private package feed. A value never comes back to the page, and MergeYard replaces it with `[redacted]` in results. It recognizes a whole value, a whole line of one, or what follows `Password=` in it, from 8 characters on, but no other part of it. The job itself can read it, and so can the code that it runs. The server keeps the values in its data folder, in files that only its user can read. A backup does not contain them.

### Private NuGet feeds

MergeYard reads every `nuget.config` on the default branch of a project and asks its feeds without a password. When one refuses, **Runtime** of that project is marked in the menu and asks for a token under **Private packages**. A project without such a feed does not show that section. MergeYard tries the token before it saves it. Each job then gets it in the variable `NuGetPackageSourceCredentials_<name of the feed>`, which NuGet reads by itself, so the repository needs no change. Like every variable, the job and the code that it runs can read it, so use a token that can only read packages.

- Without a token the jobs run as before. Choose **Not needed** when the computer has access of its own.
- MergeYard tries saved tokens about every 10 minutes. When a feed refuses one, new jobs of the project wait until somebody enters another.
- The server must be able to reach the feed over HTTPS. For one that it cannot reach, or that no file names, enter the variable by hand.
- Some shells drop variables whose names have a dot, a hyphen or a space, for example `sh` on Debian and Ubuntu. Give such a feed a plain name if scripts restore its packages with `sh`.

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
