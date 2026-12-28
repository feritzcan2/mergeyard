# MergeYard

MergeYard runs workflows on a schedule or in response to pull requests, merges, labeled GitHub issues and Slack requests. A step can be a review or a fix by Claude Code or Codex, a command such as your tests, or a question to a person. You host it yourself, and the work runs on computers that you control.

![A workflow in MergeYard: an agent reviews each pull request, the tests run, and a person decides about the merge](docs/images/workflow.png)

> [!WARNING]
> **Agents have full access.** Every agent is an ordinary Claude Code or Codex without permission prompts. It can read the files of the user account it runs in, use its network and run any program, and so can the code of a pull request during a test. Run the jobs in [containers](docs/computers.md#run-jobs-in-containers), or use a separate account or a machine of its own, where that is too much. [What an agent can reach](docs/computers.md#agents-have-full-access)

## Choose an installation

| You want to                         | Install                                                                                |
| ----------------------------------- | -------------------------------------------------------------------------------------- |
| use it on your Mac                  | the [Mac app](#mac)                                                                    |
| use it on your Linux computer       | `./install.sh` from the [Linux archive](#linux)                                        |
| run a server for a team             | `./install.sh --server https://mergeyard.example.com`, see [server](docs/server.md)    |
| let a computer do the server's work | the same program there, then `mergeyard connect …`, see [computers](docs/computers.md) |

Every computer that runs jobs needs Git and at least one agent: [Claude Code](https://claude.com/claude-code), signed in once with `claude`, or [Codex](https://developers.openai.com/codex/cli), signed in once with `codex login`. It also needs whatever your projects need to build and test. For projects whose jobs run in [containers](docs/computers.md#run-jobs-in-containers) it only needs Docker.

### Mac

Download `MergeYard.dmg` from the [latest release](https://github.com/feritzcan2/mergeyard/releases/latest), open it and copy MergeYard to Applications. It needs an Apple Silicon Mac. A release gets the app some minutes after the Linux package.

The app is not notarized by Apple yet, so macOS refuses to open it the first time. Allow it under **System Settings → Privacy & Security → Open Anyway**.

Jobs run on this Mac. To run them in containers, install Docker, for example Docker Desktop. Closing the window keeps MergeYard running.

You can also build the app yourself, with Git, the Xcode tools, Rust stable with the target `aarch64-unknown-linux-gnu`, Zig, `cargo-zigbuild`, Node and pnpm 10.14.0.

```sh
git clone https://github.com/feritzcan2/mergeyard.git
cd mergeyard
pnpm install --frozen-lockfile
bash packaging/dmg.sh
```

The app is in `target/release/MergeYard.dmg`.

To update, choose **Stop after active jobs** in **Health**. Once it has stopped, close the app and open the new copy. Your data stays.

### Linux

MergeYard needs systemd and glibc 2.35 or later, as in Ubuntu 22.04, Debian 12 and Fedora 36. Install it as a regular user, without `sudo`.

```sh
curl -fsSL https://github.com/feritzcan2/mergeyard/releases/latest/download/mergeyard-linux-x86_64.tar.gz | tar -xz
cd mergeyard-linux-x86_64
./install.sh
```

The download is for x86_64 processors. For ARM, [build the package](docs/development.md#packages) on such a machine.

MergeYard is then in the applications menu. It opens in your browser and signs you in, and so does `mergeyard open`. Jobs run on this computer, and the service starts when you sign in to it. A machine without a desktop needs `--server` or `--computer`. Each [release](https://github.com/feritzcan2/mergeyard/releases) lists the SHA-256 digest of its archive in `SHA256SUMS`.

To run jobs in containers, the computer that runs them needs Docker. `./install.sh` offers to set it up on a new installation, and `./install.sh --docker` does it later. Only this part uses `sudo`. [More about Docker on Linux](docs/computers.md#docker-on-linux)

To update, run `./install.sh` from the new archive. It keeps your data, never interrupts work, and says what to do if MergeYard is still running. [More about updates](docs/server.md#update)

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
- [Build and test](docs/development.md)
