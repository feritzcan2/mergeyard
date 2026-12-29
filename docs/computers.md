# Connect a computer

A server runs jobs itself unless it was installed with `--no-local`. More computers can share the work or take it over.

- [Agents have full access](#agents-have-full-access)
- [What it needs](#what-it-needs)
- [Install and sign in the agent](#install-and-sign-in-the-agent)
- [Connect it](#connect-it)
- [Mac](#mac)
- [Windows](#windows)
- [A Linux computer that only runs jobs](#a-linux-computer-that-only-runs-jobs)
- [Offline, restarted or removed](#offline-restarted-or-removed)
- [Jobs and their folders](#jobs-and-their-folders)
- [Git and GitHub in a job](#git-and-github-in-a-job)
- [Variables of a project](#variables-of-a-project)

To keep jobs apart from the computer, [run them in containers](containers.md).

## Agents have full access

Every agent is an ordinary Claude Code or Codex without permission prompts. It works with your user account, can read your files, use your network and run any program. So can the code of a pull request during a test.

Only connect a computer and projects for which you accept that. [Containers](containers.md), a separate user account or a machine of its own limit the reach.

Only the projects named on the computer can run there, whatever the server asks for. Pull requests from forks never run.

## What it needs

|                                                                   | Jobs in folders         | Jobs in containers      |
| ----------------------------------------------------------------- | ----------------------- | ----------------------- |
| The `mergeyard` program, from the same release as the server      | Yes                     | Yes                     |
| Git                                                               | Yes                     | No                      |
| Claude Code or Codex, [signed in](#install-and-sign-in-the-agent) | Yes                     | No, sign in on the page |
| What the projects need to build and test                          | Yes                     | In the image            |
| GitHub CLI `gh`, for projects on GitHub                           | Optional                | No                      |
| [Docker](containers.md#install-docker)                            | Only if projects use it | Yes                     |

Git needs no sign-in of its own once [GitHub is connected](github.md). Without a connection, or where it cannot read a repository, Git uses its sign-in on that computer. If a program is missing during a job, Assistant [tries to install it](troubleshooting.md#technical-errors).

## Install and sign in the agent

If Claude Code or Codex is missing, choose **Install** in the setup or under **Computers**. MergeYard then runs the official installer of that program on the computer, for the user who connected it. You can also install it there yourself.

If jobs of a project on GitHub run in folders without GitHub CLI, the same places offer to install that too. Agents can go without it, but work with GitHub faster and make fewer mistakes with it. MergeYard downloads the official release, compares it with the published checksums and puts `gh` into `~/.local/bin` of the same user. It never replaces a `gh` that is already there. You do not need `gh auth login`, because [each job brings its own access](#git-and-github-in-a-job).

Run `claude` or `codex login` once on the computer, or choose **Sign in** under **Computers**. You finish it in any browser, so the computer needs none. Every job there uses this sign-in, and MergeYard never reads or copies it.

For Claude Code, choose between a Claude subscription and the Anthropic Console, where your organization pays for what it uses. A personal subscription is meant for one person. If the work serves a team, use an account of your organization and check the provider's current terms.

## Connect it

1. Open **Computers → Connect computer**.
2. Choose the projects and create the command. Its code works once and for 15 minutes.
3. Run the command on the computer:

```sh
mergeyard connect https://mergeyard.example.com CODE owner/repo
```

The computer opens the connection itself and needs no open port. The server must have an HTTPS address, except on the same machine.

| System                                         | Afterwards                                                                      |
| ---------------------------------------------- | ------------------------------------------------------------------------------- |
| Linux                                          | A service keeps the connection, also after a restart                            |
| Windows                                        | The app keeps the connection, also after a restart                              |
| Mac, or the program without the app or service | It works while the window is open. `mergeyard connect` alone continues it later |

`mergeyard allow owner/other` on the computer adds a project. To let the server's administrators find a repository by its folder there, connect with `mergeyard connect --show-folders …`. They then see the names of all folders that the user can open. Without it they enter the address of the repository. With several computers, choose one in the settings of each project.

## Mac

1. Install [the app](install.md#mac) on an Apple Silicon Mac. It runs jobs for its own MergeYard.
2. Install Git and the agent, and [sign in to the agent](#install-and-sign-in-the-agent).
3. To let the Mac work for another server, run the [command from **Computers**](#connect-it) in Terminal. The app does not add `mergeyard` to the PATH, so use its full path instead:

```sh
/Applications/MergeYard.app/Contents/MacOS/mergeyard-engine connect https://mergeyard.example.com CODE owner/repo
```

The Mac works for that server while the Terminal window is open. The same program with `connect` alone continues the connection later.

## Windows

1. Install [`MergeYard-Setup.exe`](https://github.com/feritzcan2/mergeyard/releases/latest/download/MergeYard-Setup.exe) on x64 Windows. It needs no administrator rights. SmartScreen may ask once, because the programs are not signed yet.
2. Install [Git for Windows](https://git-scm.com/download/win) with Git on the PATH. Its Bash runs the commands of a workflow.
3. Install the agent and sign in to it with the same Windows account.

The computer now runs jobs for its own MergeYard. To let it work for another server, run the [command from **Computers**](#connect-it) in PowerShell. To disconnect, turn off **Keep this computer connected to its server** in the app's menu in the notification area.

| What                        | Where                               |
| --------------------------- | ----------------------------------- |
| The programs                | `%LOCALAPPDATA%\Programs\MergeYard` |
| The app's data              | `%LOCALAPPDATA%\MergeYard`          |
| The connection and the jobs | `%USERPROFILE%\.mergeyard`          |

Windows starts no program in a folder whose path is longer than 258 characters. If you set `MERGEYARD_WORK`, keep it below about 200 characters.

## A Linux computer that only runs jobs

```sh
./install.sh --computer
```

Then [connect it](#connect-it). It keeps working after a restart and while nobody is signed in.

```sh
systemctl --user status mergeyard-connect          # show the connection
systemctl --user disable --now mergeyard-connect   # disconnect
```

## Offline, restarted or removed

| What happens                              | What the jobs do                                          |
| ----------------------------------------- | --------------------------------------------------------- |
| The computer goes offline                 | Running ones stop as interrupted, new ones wait           |
| The server restarts                       | Running ones start again from the beginning of their step |
| You choose **Remove** under **Computers** | The computer loses its access at once                     |

## Jobs and their folders

Each job gets a folder of its own that works like an ordinary clone, with the default branch and the tags. It is deleted afterwards. Jobs do not see each other's changes, but in folders they share the computer's ports and Docker. In [containers](containers.md) they do not.

Set how many jobs run at once under **Computers**. In a project's **Workflow**, **Runs on** in the details of an agent step shows the computer, the way and the folder.

Everything is in `~/.mergeyard`. Set `MERGEYARD_WORK` to use another place for the jobs.

## Git and GitHub in a job

Agents commit, push, open pull requests and post reviews themselves. The server does not check or rewrite that. Each job gets a credential for its one repository, and that credential and the repository's own rules, such as branch protection, are the only limits:

| Job                                                                                   | Access to the repository              |
| ------------------------------------------------------------------------------------- | ------------------------------------- |
| Coding step of a workflow run                                                         | Read and write code and pull requests |
| Review step that posts its review, in a workflow run                                  | Read code, write to pull requests     |
| Everything else, such as commands, tests of a step, Assistant and Slack conversations | Read                                  |

A repository that is not on GitHub has [a sign-in of its own](workflows.md#repositories-that-are-not-on-github).

For people who write scripts for jobs:

- The credential is in `GH_TOKEN` and `GITHUB_TOKEN`. Git and `gh` ask for a fresh one when they need it. A program that read the variable itself keeps the token it started with, which lasts an hour with the GitHub App.
- Git uses it only for the job's own repository. For others it keeps the sign-in of the computer's user. `gh` uses it for everything.
- The computer's own Git settings do not change.
- With saved tokens instead of the GitHub App, reading and writing are only as separate as the tokens you saved.

## Variables of a project

A project's **Runtime → Variables** hold secret values for its jobs, for example the password of a package feed. Every job gets them in its environment.

- A value never comes back to the page, and a backup does not contain it.
- MergeYard replaces it with `[redacted]` in results if it has at least 8 characters. It recognizes the whole value or a whole line of it, not other parts.
- The job can read it, and so can the code that it runs.

### Private NuGet feeds

If a `nuget.config` on the default branch names a feed that needs a password, the project's **Runtime** is marked in the menu. Enter a token under **Private packages**, one that can only read packages. MergeYard tries it before it saves it, and the repository needs no change.

- Choose **Not needed** if the computer has access of its own.
- When a feed refuses a saved token, new jobs of the project wait until somebody enters another.
- If the server cannot reach the feed, enter the variable `NuGetPackageSourceCredentials_<name of the feed>` by hand.
- Give the feed a name without dots, hyphens or spaces if scripts restore packages with `sh`. Some shells drop such variables.
