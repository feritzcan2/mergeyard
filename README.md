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
  <a href="https://github.com/feritzcan2/mergeyard/releases/latest"><img src="https://img.shields.io/github/v/release/feritzcan2/mergeyard?label=release" alt="Latest release"></a>
  <a href="https://github.com/feritzcan2/mergeyard/actions/workflows/linux.yml"><img src="https://github.com/feritzcan2/mergeyard/actions/workflows/linux.yml/badge.svg?branch=master" alt="State of the Linux build"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#your-first-project">First project</a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="https://github.com/feritzcan2/mergeyard/releases/latest">Latest release</a>
</p>

[![The workflow map in MergeYard while dozens of pull requests move through it: requests from Slack, reviews, fixes, tests and approvals, then the deployments of development and master](docs/images/demo.webp)](https://raw.githubusercontent.com/feritzcan2/mergeyard/development/docs/images/demo.webp)

<p align="center"><sub>The real app with simulated pull requests. The waiting time is cut.</sub></p>

<br>

## Every pull request has an owner

MergeYard is like a personal assistant for every developer on your team. It takes care of each pull request from the first commit until the change works in production, and tells its author what they need to know. For example:

<p align="center"><img src="docs/images/messages.svg" alt="Messages that the author of a pull request can get. The review finds a bug: I found a problem and I am fixing it. The fix is checked and tested: Your pull request is ready to merge. The change is live: Your change is live and works. The deployment fails: The deployment failed. A pull request with the fix is ready." width="840"></p>

Nobody has to ask what happened to a pull request. You choose when it writes and what it says.

<br>

## From a message to production

**1. Ask for it in Slack.** An agent settles the details in the thread. You approve, and it becomes a draft pull request. Mark the draft as ready, and agents review, fix and test it. You decide what gets merged, and Slack tells you when it is live.

<a href="https://raw.githubusercontent.com/feritzcan2/mergeyard/development/docs/images/slack-to-production.webp"><img src="docs/images/slack-to-production.webp" alt="A Slack thread next to the workflow for Slack requests. Mona asks for a discount code, answers a question, asks for a change and approves. The workflow follows each step: understand the request, ask for approval, build it. Draft pull request 42 moves on to the workflow for pull requests, where agents review, fix and test it. A person approves, it is merged, and Slack messages say that the fix is pushed, the pull request is merged and the change is live" width="100%"></a>

**2. Production breaks? The fix is on its way.** MergeYard checks production after the deployment. If it finds a problem, an agent fixes it, and the author gets the news in Slack.

<a href="https://raw.githubusercontent.com/feritzcan2/mergeyard/development/docs/images/slack-news.webp"><img src="docs/images/slack-news.webp" alt="Slack messages to the author next to the workflow for the pull request: the review found a problem and the fix is pushed, the pull request is merged, the change is live, a problem was found in production, and the fix is ready as pull request 43" width="100%"></a>

<p align="center"><sub>Staged demos with a real Slack workspace and the real app. The waiting time is cut.</sub></p>

<br>

## See all the work at once

Dozens of jobs can go on side by side. **Runs** shows which step each pull request is at. What needs your answer stands at the top.

<a href="https://raw.githubusercontent.com/feritzcan2/mergeyard/development/docs/images/runs.webp"><img src="docs/images/runs.webp" alt="The Runs page of MergeYard while dozens of jobs go on: each line shows a pull request or Slack request, its current step, its state and how long the agents worked on it. Pull requests that wait for an approval stand at the top" width="100%"></a>

<p align="center"><sub>The real app with simulated work. The waiting time is cut.</sub></p>

<br>

## What you get

<table>
  <tr>
    <td width="33%" valign="top">
      <p><a href="#what-you-can-build-with"><img src="docs/images/features/production.svg" width="36" alt="More about: Watches production"></a></p>
      <p><b>Watches production</b><br>
      After the merge, an agent checks that the change works live. If it does not, it opens a pull request with the fix and tells the developer.</p>
    </td>
    <td width="33%" valign="top">
      <p><a href="docs/workflows.md#steps-that-write-code"><img src="docs/images/features/fix.svg" width="36" alt="More about: Fixes what the review finds"></a></p>
      <p><b>Fixes what the review finds</b><br>
      More than a list of comments: an agent pushes the fix to the pull request, and the reviewer checks it again.</p>
    </td>
    <td width="33%" valign="top">
      <p><a href="docs/workflows.md#review-steps"><img src="docs/images/features/try.svg" width="36" alt="More about: Uses your app, not only the diff"></a></p>
      <p><b>Uses your app, not only the diff</b><br>
      An agent can start the app and try the change like a user. That shows problems that a diff hides.</p>
    </td>
  </tr>
  <tr>
    <td width="33%" valign="top">
      <p><a href="docs/workflows.md#approvals"><img src="docs/images/features/approval.svg" width="36" alt="More about: Leaves the decision to you"></a></p>
      <p><b>Leaves the decision to you</b><br>
      The pull request is reviewed, fixed and tested when you are asked. You only say yes or no.</p>
    </td>
    <td width="33%" valign="top">
      <p><a href="docs/workflows.md#requests-in-a-channel"><img src="docs/images/features/message.svg" width="36" alt="More about: Turns a message into code"></a></p>
      <p><b>Turns a message into code</b><br>
      Describe a bug or an idea in your team chat. An agent asks what is unclear. You approve, and it becomes a draft pull request.</p>
    </td>
    <td width="33%" valign="top">
      <p><a href="docs/workflows.md#technical-errors"><img src="docs/images/features/repair.svg" width="36" alt="More about: Gets itself unstuck"></a></p>
      <p><b>Gets itself unstuck</b><br>
      A tool is missing or a service is down? Assistant installs or starts it, and the job goes on.</p>
    </td>
  </tr>
</table>

<br>

## Describe it, don't configure it

> Review every pull request. Fix what you find and check the fix.

Assistant looks at your code and draws that sentence as a map. Keep talking and the map grows. Five messages make the workflow from the top of this page. The steps, their order and who decides are yours to choose. Nothing runs until you save it.

[![A conversation with Assistant in MergeYard: with each of five messages the workflow map grows, from the review of a pull request to the deployment of master and requests from Slack](docs/images/describe.webp)](https://raw.githubusercontent.com/feritzcan2/mergeyard/development/docs/images/describe.webp)

This recording is staged too: the answers are prepared and the waiting time is cut.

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

## Good to know

- **Pull requests from forks do not run.** MergeYard refuses them.
- **Testing a step publishes nothing.** A test on an open pull request leaves GitHub alone and sends no Slack message. It still runs the code on your computer.
- **First results wait for you.** The first result of every new step needs your answer before the workflow goes on. You can turn that off for each project. What an agent already posted or pushed is not held back.

[More about tests](docs/workflows.md#try-a-step-or-run-the-whole-workflow) and [first results](docs/workflows.md#first-results)

## Documentation

- [Projects and workflows](docs/workflows.md): agents, steps, automation, approvals and Slack
- [Connect a computer](docs/computers.md): what jobs can reach, and how they use Git and GitHub
- [Connect GitHub](docs/github.md): the GitHub App and several accounts
- [Run a server on Linux](docs/server.md): HTTPS, settings and updates
- [Back up and restore](docs/maintenance.md)
- [Build and test](docs/development.md): the Mac app, the Windows app and the Linux package from source
