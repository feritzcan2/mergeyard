<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/mergeyard-logo-dark.svg">
    <img src="docs/brand/mergeyard-logo-light.svg" alt="MergeYard" width="420">
  </picture>
</p>

<h3 align="center">Pull requests come here to die. This one ships them.</h3>

<p align="center">
  <b>Self-hosted AI code review and pull request automation.</b><br>
  AI agents review, fix and test your pull requests, then ask you.<br>
  On computers you control, with Claude Code and Codex.
</p>

<p align="center">
  <a href="https://github.com/feritzcan2/mergeyard/releases/latest"><img src="https://img.shields.io/github/v/release/feritzcan2/mergeyard?label=release" alt="Latest release"></a>
  <a href="https://github.com/feritzcan2/mergeyard/actions/workflows/linux.yml"><img src="https://github.com/feritzcan2/mergeyard/actions/workflows/linux.yml/badge.svg?branch=master" alt="State of the Linux build"></a>
</p>

<p align="center">
  <a href="https://yard.termloop.ai">Website</a> ·
  <a href="#install">Install</a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="https://github.com/feritzcan2/mergeyard/releases/latest">Latest release</a>
</p>

[![The workflow map in MergeYard while dozens of pull requests move through it: requests from Slack, reviews, fixes, tests and approvals, then the deployments of development and master](docs/images/demo.webp)](https://raw.githubusercontent.com/feritzcan2/mergeyard/development/docs/images/demo.webp)

<p align="center"><sub>The real app with simulated pull requests. The waiting time is cut.</sub></p>

<br>

## Every pull request has an owner

MergeYard is like a personal assistant for every developer on your team. It takes care of each pull request from the first commit until the change works in production, and tells its author what they need to know.

**1. Ask for it in Slack.** An agent settles the details in the thread. You approve, and it becomes a draft pull request. Mark the draft as ready, and agents review, fix and test it. You decide what gets merged, and Slack tells you when it is live.

<a href="https://raw.githubusercontent.com/feritzcan2/mergeyard/development/docs/images/slack-to-production.webp"><img src="docs/images/slack-to-production.webp" alt="A Slack thread next to the workflow for Slack requests. Mona asks for a discount code, answers a question, asks for a change and approves. The workflow follows each step: understand the request, ask for approval, build it. Draft pull request 42 moves on to the workflow for pull requests, where agents review, fix and test it. A person approves, it is merged, and Slack messages say that the fix is pushed, the pull request is merged and the change is live" width="100%"></a>

**2. Production breaks? The fix is on its way.** MergeYard checks production after the deployment. If it finds a problem, an agent fixes it, and the author gets the news in Slack. You choose when it writes and what it says.

<a href="https://raw.githubusercontent.com/feritzcan2/mergeyard/development/docs/images/slack-news.webp"><img src="docs/images/slack-news.webp" alt="Slack messages to the author next to the workflow for the pull request: the review found a problem and the fix is pushed, the pull request is merged, the change is live, a problem was found in production, and the fix is ready as pull request 43" width="100%"></a>

<p align="center"><sub>Staged demos with a real Slack workspace and the real app. The waiting time is cut.</sub></p>

<br>

## What you get

<table>
  <tr>
    <td width="33%" valign="top">
      <p><a href="docs/workflows.md"><img src="docs/images/features/production.svg" width="36" alt="More about: Watches production"></a></p>
      <p><b>Watches production</b><br>
      After the merge, an agent checks that the change works live. If it does not, it opens a pull request with the fix and tells the developer.</p>
    </td>
    <td width="33%" valign="top">
      <p><a href="docs/steps.md#steps-that-write-code"><img src="docs/images/features/fix.svg" width="36" alt="More about: Fixes what the review finds"></a></p>
      <p><b>Fixes what the review finds</b><br>
      More than a list of comments: an agent pushes the fix to the pull request, and the reviewer checks it again.</p>
    </td>
    <td width="33%" valign="top">
      <p><a href="docs/steps.md#review-steps"><img src="docs/images/features/try.svg" width="36" alt="More about: Uses your app, not only the diff"></a></p>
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
      <p><a href="docs/slack.md#requests-in-a-channel"><img src="docs/images/features/message.svg" width="36" alt="More about: Turns a message into code"></a></p>
      <p><b>Turns a message into code</b><br>
      Describe a bug or an idea in your team chat. An agent asks what is unclear. You approve, and it becomes a draft pull request.</p>
    </td>
    <td width="33%" valign="top">
      <p><a href="docs/troubleshooting.md#technical-errors"><img src="docs/images/features/repair.svg" width="36" alt="More about: Gets itself unstuck"></a></p>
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

## Where it runs

On computers that you control. A server coordinates, and the computers connect to it by themselves and need no open port. To begin, one machine can be both.

Every agent is an ordinary Claude Code or Codex that uses the sign-in on that computer. Your code goes to the provider of the agent that you choose, as it does when you use that agent yourself.

## Install

| | |
| --- | --- |
| **Mac** | Download [`MergeYard.dmg`](https://github.com/feritzcan2/mergeyard/releases/latest) and copy MergeYard to Applications. For Apple Silicon. |
| **Windows** | Download [`MergeYard-Setup.exe`](https://github.com/feritzcan2/mergeyard/releases/latest/download/MergeYard-Setup.exe) and open it. |
| **Linux** | Run `curl -fsSL https://github.com/feritzcan2/mergeyard/releases/latest/download/install.sh \| bash`. For x86_64 and ARM. |

You need Git and [Claude Code](https://claude.com/claude-code) or [Codex](https://developers.openai.com/codex/cli), signed in. A setup wizard does the rest with you. [Requirements and first steps](docs/install.md)

> [!WARNING]
> **Agents have full access.** They run without permission prompts, with the files and the network of the account they run in. Use [containers](docs/containers.md) or a separate machine where that is too much. [What an agent can reach](docs/computers.md#agents-have-full-access)

### For a team

One server coordinates, and more computers can do the work. They can run different systems.

| You want to | Do this | Guide |
| --- | --- | --- |
| Run a server that is always on | On Linux, the line above. It asks what the machine is for | [Server](docs/server.md) |
| Let a **Mac** do the work | Install the app and run the command from **Computers** in Terminal, with the [full path of the program](docs/computers.md#mac) | [Mac](docs/computers.md#mac) |
| Let a **Windows** computer do the work | Install the app and run the command from **Computers** in PowerShell | [Windows](docs/computers.md#windows) |
| Let a **Linux** computer do the work | Run the line above and choose that it only runs jobs. Then run the command from **Computers** | [Linux](docs/computers.md#a-linux-computer-that-only-runs-jobs) |

## Documentation

- [Install](docs/install.md): requirements, each system, and your first project
- [Projects and workflows](docs/workflows.md): Assistant, automation, approvals and agents
- [Starts and steps](docs/steps.md): schedules, issues, code, reviews and tests
- [Slack](docs/slack.md): messages and requests
- [Jira](docs/jira.md): work from labeled issues
- [Connect a computer](docs/computers.md): what jobs can reach, and how they use Git and GitHub
- [Run jobs in containers](docs/containers.md): keep jobs apart from the computer
- [When something goes wrong](docs/troubleshooting.md)
- [Connect GitHub](docs/github.md): the GitHub App and several accounts
- [Run a server on Linux](docs/server.md): HTTPS, settings and updates
- [Back up and restore](docs/maintenance.md)
- [Build and test](docs/development.md): the Mac app, the Windows app and the Linux package from source

## Contributing

Questions, bug reports and pull requests are welcome. [How to contribute](CONTRIBUTING.md) · [Report a vulnerability](SECURITY.md)

## License

MergeYard is open source under the [Apache License 2.0](LICENSE).
