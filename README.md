<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/mergeyard-logo-dark.svg">
    <img src="docs/brand/mergeyard-logo-light.svg" alt="MergeYard" width="420">
  </picture>
</p>

<h3 align="center">Pull requests come here to die. This one ships them.</h3>

<p align="center">
  AI agents review, fix and test your pull requests, then ask you.<br>
  Self-hosted, on computers you control, with Claude Code and Codex.
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#your-first-project">First project</a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="https://github.com/feritzcan2/mergeyard/releases/latest">Latest release</a>
</p>

![The workflow map in MergeYard while dozens of pull requests move through it: requests from Slack, reviews, fixes, tests and approvals, then the deployments of development and master](docs/images/demo.webp)

## What it does

Every pull request takes its own way through the workflow, and many of them do so at the same time. Take one that adds a $5 discount code to a coffee shop:

1. **Review.** An agent reads the change, starts the shop and orders a $4.60 latte. The total is −$0.44: the shop would pay the customer.
2. **Fix.** Another agent writes a failing test, corrects the cause and pushes to the pull request. The reviewer checks the fix.
3. **Test.** Codex builds and tests what Claude Code wrote.
4. **Decide.** You read the results and approve or decline. The author hears about it on Slack.
5. **Watch the deployment.** After a merge, the workflow waits until the change is live. If the deployment fails, an agent finds the cause and opens a draft pull request with the fix.

Work can also start in Slack: an agent settles the request with the team, and after an approval another one builds it and opens a draft pull request.

The recording shows the real app with simulated pull requests, and the waiting time is cut. The steps, their order and who decides are yours to choose.

## Describe it, don't configure it

> Review every pull request, then build and test it. Fix what you find, check the fix, and tell the author on Slack.

Assistant looks at your code and draws that sentence as a map. Keep talking to change it. Nothing runs until you save it.

![The conversation with Assistant, above it the workflow of six steps that it drew from one sentence](docs/images/describe.png)

## What you can build with

**Five ways to start:** a pull request, a merge, a label on a GitHub issue, a schedule or a request in Slack.

| Step                     | What it does                                                         |
| ------------------------ | -------------------------------------------------------------------- |
| **Review**               | An agent reads, runs and judges the code. It can post a review.      |
| **Write code**           | An agent pushes to the pull request or opens a draft of its own.     |
| **Run command**          | Your script decides: exit status 0 is Yes, 10 is No.                 |
| **Branch**               | Goes on by changed files, labels, earlier results and more.          |
| **Run in parallel**      | Several reviews at once, joined again afterwards.                    |
| **Ask for approval**     | Waits for a person.                                                  |
| **Wait**                 | Continues after some minutes.                                        |
| **Wait for deployment**  | Continues when GitHub reports the deployment as done.                |
| **Send Slack message**   | Tells the author, a person or a channel.                             |
| **Define request**       | Turns a request from Slack into a clear task.                        |

MergeYard does not need to know your language or tools. An agent works with whatever the computer has, and a command can be any script. [More about workflows](docs/workflows.md)

## Where it runs

```mermaid
flowchart LR
  G[GitHub] <--> S
  K[Slack] <--> S
  S["<b>MergeYard server</b><br>keeps the queue, decides the next step"]
  S <--> A["<b>Your computer</b><br>agents and commands in a folder"]
  S <--> B["<b>Another computer</b><br>each job in its own container"]
```

The server coordinates, and computers that you control do the work. They connect to the server by themselves and need no open port. To begin, one machine can be both.

Every agent is an ordinary Claude Code or Codex that uses the sign-in on that computer. Your code goes to the provider of the agent that you choose, as it does when you use that agent yourself.

## Install

> [!WARNING]
> **Agents have full access.** Every agent is an ordinary Claude Code or Codex without permission prompts. It can read the files of the user account it runs in, use its network and run any program, and so can the code of a pull request during a test. Run the jobs in [containers](docs/computers.md#run-jobs-in-containers), or use a separate account or a machine of its own, where that is too much. [What an agent can reach](docs/computers.md#agents-have-full-access)

Every computer that runs jobs needs Git, whatever your projects need to build and test, and at least one agent: [Claude Code](https://claude.com/claude-code), signed in once with `claude`, or [Codex](https://developers.openai.com/codex/cli), signed in once with `codex login`. For projects whose jobs run in containers it only needs Docker.

### Mac

Download [`MergeYard.dmg`](https://github.com/feritzcan2/mergeyard/releases/latest), open it and copy MergeYard to Applications. It needs an Apple Silicon Mac.

Jobs run on this Mac, also while the window is closed. The app [updates itself](docs/development.md#how-the-mac-app-updates). Turn that off with **MergeYard → Automatically Install Updates**.

### Linux

```sh
curl -fsSL https://github.com/feritzcan2/mergeyard/releases/latest/download/mergeyard-linux-x86_64.tar.gz | tar -xz
cd mergeyard-linux-x86_64
./install.sh
```

Run it as a regular user, without `sudo`. It needs an x86_64 processor, systemd and glibc 2.35 or later, as in Ubuntu 22.04, Debian 12 and Fedora 36. For ARM, [build the package](docs/development.md#packages) on such a machine.

MergeYard is then in the applications menu and opens in your browser. So does `mergeyard open`. `./install.sh` also offers to set up Docker for containers, and only that part uses `sudo`. To update, run `./install.sh` from a new archive. It keeps your data and never interrupts work.

### Windows

Download [`MergeYard-Setup.exe`](https://github.com/feritzcan2/mergeyard/releases/latest/download/MergeYard-Setup.exe) and open it. It installs MergeYard for your Windows account, without administrator rights, and needs x64 Windows 10 or 11 with WebView2, which Windows 11 has. Jobs run with [Git for Windows](https://git-scm.com/download/win), whose Bash runs the commands of a workflow.

MergeYard then lives in the notification area and starts when you sign in. Its menu opens the window, turns **Start at sign-in** and **Install updates automatically** on and off, and quits. Jobs run on this computer, in folders or, with [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/), in containers. The app [updates itself](docs/development.md#how-the-windows-app-updates) without interrupting work. Remove it under **Settings → Apps**. Your data stays in `%LOCALAPPDATA%\MergeYard`.

### For a team

| You want to                                   | Do this                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------- |
| run a server that is always on                | `./install.sh --server https://mergeyard.example.com`, see [server](docs/server.md)   |
| let more computers do the work                | `mergeyard connect …` on each of them, see [computers](docs/computers.md)             |
| let a Windows computer do the work            | install the app and run `mergeyard connect …`, see [Windows](docs/computers.md#windows) |

## Your first project

1. The setup wizard asks for a name, a GitHub repository, a computer and the model of the agents.
2. The agent looks at the code and the open pull requests. Then it asks a question or two and draws a workflow with you.
3. Choose **Save workflow** when the map fits. The rest of the app opens, and automation starts with this first workflow. In the project's **Settings → Automation**, turn **Workflow** off if you want to try the workflow before it reacts to every commit.
4. Test the review on an open pull request, which MergeYard then offers. A test publishes nothing.
5. Under **Integrations → GitHub**, connect a [GitHub App or a token](docs/github.md) that may write, so that agents can push and post reviews.
6. The first result of each step waits for you under **Needs attention**.

## Documentation

- [Projects and workflows](docs/workflows.md): agents, steps, automation, approvals and Slack
- [Connect a computer](docs/computers.md): what jobs can reach, and how they use Git and GitHub
- [Connect GitHub](docs/github.md): the GitHub App and several accounts
- [Run a server on Linux](docs/server.md): HTTPS, settings and updates
- [Back up and restore](docs/maintenance.md)
- [Build and test](docs/development.md): the Mac app, the Windows app and the Linux package from source
