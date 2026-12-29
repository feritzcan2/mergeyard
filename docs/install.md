# Install MergeYard

> [!WARNING]
> **Agents have full access.** Every agent is an ordinary Claude Code or Codex without permission prompts. It can read the files of the user account it runs in, use its network and run any program, and so can the code of a pull request during a test. Run the jobs in [containers](computers.md#run-jobs-in-containers), or use a separate account or a machine of its own, where that is too much. [What an agent can reach](computers.md#agents-have-full-access)

Every computer that runs jobs needs Git, whatever your projects need to build and test, and at least one agent: [Claude Code](https://claude.com/claude-code), signed in once with `claude`, or [Codex](https://developers.openai.com/codex/cli), signed in once with `codex login`. For projects whose jobs run in containers it only needs Docker.

## Mac

Download [`MergeYard.dmg`](https://github.com/feritzcan2/mergeyard/releases/latest), open it and copy MergeYard to Applications. It needs an Apple Silicon Mac.

Jobs run on this Mac, also while the window is closed. The app [updates itself](development.md#how-the-mac-app-updates). Turn that off with **MergeYard → Automatically Install Updates**.

## Linux

```sh
curl -fsSL https://github.com/feritzcan2/mergeyard/releases/latest/download/mergeyard-linux-x86_64.tar.gz | tar -xz
cd mergeyard-linux-x86_64
./install.sh
```

Run it as a regular user, without `sudo`. It needs an x86_64 processor, systemd and glibc 2.35 or later, as in Ubuntu 22.04, Debian 12 and Fedora 36. For ARM, [build the package](development.md#packages) on such a machine.

MergeYard is then in the applications menu and opens in your browser. So does `mergeyard open`. `./install.sh` also offers to set up Docker for containers, and only that part uses `sudo`. To update, run `./install.sh` from a new archive. It keeps your data and never interrupts work.

## Windows

Download [`MergeYard-Setup.exe`](https://github.com/feritzcan2/mergeyard/releases/latest/download/MergeYard-Setup.exe) and open it. It installs MergeYard for your Windows account, without administrator rights, and needs x64 Windows 10 or 11 with WebView2, which Windows 11 has. Jobs run with [Git for Windows](https://git-scm.com/download/win), whose Bash runs the commands of a workflow.

MergeYard then lives in the notification area and starts when you sign in. Its menu opens the window, turns **Start at sign-in** and **Install updates automatically** on and off, and quits. Jobs run on this computer, in folders or, with [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/), in containers. The app [updates itself](development.md#how-the-windows-app-updates) without interrupting work. Remove it under **Settings → Apps**. Your data stays in `%LOCALAPPDATA%\MergeYard`.

## For a team

| You want to                                   | Do this                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------- |
| run a server that is always on                | `./install.sh --server https://mergeyard.example.com`, see [server](server.md)   |
| let more computers do the work                | `mergeyard connect …` on each of them, see [computers](computers.md)             |
| let a Windows computer do the work            | install the app and run `mergeyard connect …`, see [Windows](computers.md#windows) |

## Your first project

1. The setup wizard asks for a name, a GitHub repository, a computer and the model of the agents.
2. The agent looks at the code and the open pull requests. Then it asks a question or two and draws a workflow with you.
3. Choose **Save workflow** when the map fits. The rest of the app opens, and automation starts with this first workflow. In the project's **Settings → Automation**, turn **Workflow** off if you want to try the workflow before it reacts to every commit.
4. Test the review on an open pull request, which MergeYard then offers. A test publishes nothing.
5. Under **Integrations → GitHub**, connect a [GitHub App or a token](github.md) that may write, so that agents can push and post reviews.
6. The first result of each step waits for you under **Needs attention**.

## Good to know

- **Pull requests from forks do not run.** MergeYard refuses them.
- **Testing a step publishes nothing.** A test on an open pull request leaves GitHub alone and sends no Slack message. It still runs the code on your computer.
- **First results wait for you.** The first result of every new step needs your answer before the workflow goes on. You can turn that off for each project. What an agent already posted or pushed is not held back.

[More about tests](workflows.md#try-a-step-or-run-the-whole-workflow) and [first results](workflows.md#first-results)
