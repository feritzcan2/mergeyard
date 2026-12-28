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

![The workflow map in MergeYard while dozens of pull requests move through it: requests from Slack, reviews, fixes, tests and approvals, then the deployments of development and master](docs/images/demo.webp)

<table>
  <tr>
    <td width="33%" valign="top">
      <p><a href="docs/workflows.md#design-a-workflow-with-assistant"><img src="docs/images/features/conversation.svg" width="36" alt="More about: Workflows from a conversation"></a></p>
      <p><b>Workflows from a conversation</b><br>
      Say what should happen. Assistant reads your code and draws the map.</p>
    </td>
    <td width="33%" valign="top">
      <p><a href="docs/workflows.md#steps-that-write-code"><img src="docs/images/features/fix.svg" width="36" alt="More about: Reviews that end in a fix"></a></p>
      <p><b>Reviews that end in a fix</b><br>
      One agent finds the problem, another fixes it, and the first one checks again.</p>
    </td>
    <td width="33%" valign="top">
      <p><a href="docs/workflows.md#approvals"><img src="docs/images/features/approval.svg" width="36" alt="More about: People decide"></a></p>
      <p><b>People decide</b><br>
      Put an approval anywhere in the workflow. It waits until a person answers.</p>
    </td>
  </tr>
  <tr>
    <td width="33%" valign="top">
      <p><a href="#what-it-does"><img src="docs/images/features/production.svg" width="36" alt="More about: Follows the change to production"></a></p>
      <p><b>Follows the change to production</b><br>
      It waits for the deployment. If that fails, an agent opens a pull request with the fix.</p>
    </td>
    <td width="33%" valign="top">
      <p><a href="docs/workflows.md#technical-errors"><img src="docs/images/features/repair.svg" width="36" alt="More about: Repairs its own environment"></a></p>
      <p><b>Repairs its own environment</b><br>
      A tool or a service is missing? Assistant installs or starts it, and the job goes on.</p>
    </td>
    <td width="33%" valign="top">
      <p><a href="docs/workflows.md#long-runs"><img src="docs/images/features/faster.svg" width="36" alt="More about: Learns from slow runs"></a></p>
      <p><b>Learns from slow runs</b><br>
      Assistant looks at long runs and suggests how the next ones get faster.</p>
    </td>
  </tr>
  <tr>
    <td width="33%" valign="top">
      <p><a href="docs/workflows.md#requests-in-a-channel"><img src="docs/images/features/slack.svg" width="36" alt="More about: From Slack to a pull request"></a></p>
      <p><b>From Slack to a pull request</b><br>
      Describe a task in a channel and approve it there. An agent builds it.</p>
    </td>
    <td width="33%" valign="top">
      <p><a href="docs/computers.md#run-jobs-in-containers"><img src="docs/images/features/container.svg" width="36" alt="More about: A container for every job"></a></p>
      <p><b>A container for every job</b><br>
      Each job can run in a container of its own, even with its own Docker inside.</p>
    </td>
    <td width="33%" valign="top">
      <p><a href="docs/workflows.md#agents"><img src="docs/images/features/agents.svg" width="36" alt="More about: Claude Code and Codex together"></a></p>
      <p><b>Claude Code and Codex together</b><br>
      Let one write the code and the other test it.</p>
    </td>
  </tr>
</table>

## What it does

Every pull request takes its own way through the workflow, and many of them do so at the same time. Take one that adds a $5 discount code to a coffee shop:

1. **Review.** An agent reads the change, starts the shop and orders a $4.60 latte. The total is −$0.44: the shop would pay the customer.
2. **Fix.** Another agent writes a failing test, corrects the cause and pushes to the pull request. The reviewer checks the fix.
3. **Test.** Codex builds and tests what Claude Code wrote.
4. **Decide.** You read the results and approve or decline. The author hears about it on Slack.
5. **Watch the deployment.** After a merge, the workflow waits until the change is live. If the deployment fails, an agent finds the cause and opens a draft pull request with the fix.

The recording shows the real app with simulated pull requests, and the waiting time is cut. The steps, their order and who decides are yours to choose.

## Describe it, don't configure it

> Review every pull request. Fix what you find and check the fix.

Assistant looks at your code and draws that sentence as a map. Keep talking and the map grows. Five messages make the workflow from the top of this page. Nothing runs until you save it.

![A conversation with Assistant in MergeYard: with each of five messages the workflow map grows, from the review of a pull request to the deployment of master and requests from Slack](docs/images/describe.webp)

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

### For a team

| You want to                                   | Do this                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------- |
| run a server that is always on                | `./install.sh --server https://mergeyard.example.com`, see [server](docs/server.md)   |
| let more computers do the work                | `mergeyard connect …` on each of them, see [computers](docs/computers.md)             |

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
- [Build and test](docs/development.md): the Mac app and the Linux package from source
