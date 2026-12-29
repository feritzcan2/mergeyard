# Install MergeYard

> [!WARNING]
> **Agents have full access.** Every agent is an ordinary Claude Code or Codex without permission prompts. It can read the files of the user account it runs in, use its network and run any program, and so can the code of a pull request during a test. Run the jobs in [containers](containers.md), or use a separate account or a machine of its own, where that is too much. [What an agent can reach](computers.md#agents-have-full-access)

Every computer that runs jobs needs Git, whatever your projects need to build and test, and at least one agent: [Claude Code](https://claude.com/claude-code), signed in once with `claude`, or [Codex](https://developers.openai.com/codex/cli), signed in once with `codex login`. For projects whose jobs run in containers it only needs Docker.

## Mac

Download [`MergeYard.dmg`](https://github.com/feritzcan2/mergeyard/releases/latest), open it and copy MergeYard to Applications. It needs an Apple Silicon Mac.

Jobs run on this Mac, also while the window is closed. The app [updates itself](development.md#how-the-mac-app-updates). Turn that off with **MergeYard → Automatically Install Updates**.

## Linux

```sh
curl -fsSL https://github.com/feritzcan2/mergeyard/releases/latest/download/install.sh | bash
```

Run it as a regular user, without `sudo`. It needs an x86_64 or 64-bit ARM processor, systemd and glibc 2.35 or later, as in Ubuntu 22.04, Debian 12 and Fedora 36.

On a desktop, MergeYard is then in the applications menu and opens in your browser. So does `mergeyard open`. On a machine without one, the installer asks whether it is [a server](server.md) or a [computer that only runs jobs](computers.md#a-linux-computer-that-only-runs-jobs). It also offers to set up Docker for containers. It uses `sudo` only for Docker and for a folder on [another disk](server.md#disk-space), and asks first. To update, run the same line again. It keeps your data and never interrupts work.

Options come after `-s --`:

```sh
curl -fsSL https://github.com/feritzcan2/mergeyard/releases/latest/download/install.sh | bash -s -- --server
```

The line downloads the package for the processor and its checksum from the newest release, compares them and runs `install.sh` from the package. To do that yourself, unpack the archive for [x86_64](https://github.com/feritzcan2/mergeyard/releases/latest/download/mergeyard-linux-x86_64.tar.gz) or [ARM](https://github.com/feritzcan2/mergeyard/releases/latest/download/mergeyard-linux-aarch64.tar.gz) and run `./install.sh` in it. It takes the same options, and `./install.sh --help` lists them. Where these guides say `./install.sh`, the line does the same.

## Windows

Download [`MergeYard-Setup.exe`](https://github.com/feritzcan2/mergeyard/releases/latest/download/MergeYard-Setup.exe) and open it. It installs MergeYard for your Windows account, without administrator rights, and needs x64 Windows 10 or 11 with WebView2, which Windows 11 has. Jobs run with [Git for Windows](https://git-scm.com/download/win), whose Bash runs the commands of a workflow.

MergeYard then lives in the notification area and starts when you sign in. Its menu opens the window, turns **Start at sign-in** and **Install updates automatically** on and off, and quits. Jobs run on this computer, in folders or, with [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/), in containers. The app [updates itself](development.md#how-the-windows-app-updates) without interrupting work. Remove it under **Settings → Apps**. Your data stays in `%LOCALAPPDATA%\MergeYard`.

## For a team

For a server that is always on, or more computers that do the work, see [the table in the README](../README.md#for-a-team).

## Your first project

1. The setup wizard asks for a name, a repository on GitHub or [another Git server](workflows.md#repositories-that-are-not-on-github), a computer and the model of the agents.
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
