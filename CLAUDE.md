# MergeYard

MergeYard runs workflows for pull requests, merged commits and Slack requests. Companies host it themselves and use it on their private repositories.

The model has four parts:

- **A server coordinates.** It watches GitHub and Slack, keeps the queue and decides which step runs next. It never works on the code itself and hands every job to a computer. On macOS and Windows, a personal server offers its own computer for jobs by default.
- **Computers the customer controls do the work.** Each one opens its own connection to the server and needs no open port.
- **The agent works freely there.** MergeYard puts no limits inside it. How far it can reach depends only on where it runs: a person's account, a dedicated account, a container or a virtual machine.
- **Git and GitHub belong to the agent.** It commits, pushes, opens pull requests and comments by itself. The server does not collect, check or rewrite what the agent made.

## The agent works without restrictions

An agent is a full Claude Code without permission prompts. It has the environment, the tools and the network of wherever it runs. This is a product decision. Do not weaken it.

Do not add any of these to make a job safer:

- permission prompts, tool allowlists or command filters
- limits on files or network inside the agent's process
- a redirected `HOME`, a smaller environment or any other partial sandbox

A partial sandbox does harm without protecting anything:

- It breaks the tools a project needs to build and test. With a redirected `HOME`, for example, `gh`, `aws` and `kubectl` are signed out inside the job and fail in ways that are hard to diagnose.
- It does not stop code that reads a credential and sends it away. A limit on writing still lets a job read everything, and an open network lets it leave.

What `src/computers/local.rs` keeps out of a job for other reasons stays as it is: MergeYard's own settings, and personal Claude Code hooks and plugins.

Safety comes from two other places:

- **Where the agent runs.** A user account, a container, a virtual machine or a pod is the boundary. It surrounds the agent and never sits inside it.
- **The access the agent is given.** The server hands each job a GitHub credential for its one repository: a token of the server's GitHub App that lasts an hour, or the saved token where the App is not installed. A job that must not publish gets a token that can only read. For a project with only a Git address, a sign-in fetches the code and is then removed. Only a job that may publish keeps it, and only if a person allowed that for the project. Beyond that, the repository's own rules apply, such as branch protection and required reviews. MergeYard adds no checks of its own on top.

## A job must be able to run in more than one way

A job runs in a folder on a connected computer, with the rights of the user who connected it, or in a container of its own there. More isolated ways can follow, such as a virtual machine or a pod for each job. Write code so that adding one does not change the server.

- The server reaches a job only through `computers::call` and the operations of `Op` in `src/computers.rs`. `src/computers/place.rs` chooses the way a job runs. `src/computers/local.rs` is a folder on the computer. `src/computers/container.rs` starts a container, and `src/computers/inside.rs` is this program in it.
- Code outside `src/computers/` must not assume where a job runs. It does not read the job's files or start its processes, and it does not rely on sharing a disk, a user account or a network with the job.
- What belongs to a person's computer stays inside that implementation: the login shell's environment, the user's Git and Claude sign-in, and `~/.mergeyard`.
- A new way to run a job implements the same operations. If the server needs something new from a job, add an operation. Do not add a special case for one way of running.
- Isolation changes where the agent runs, not what it may do. An isolated job gets the same unrestricted agent.
- An isolated way runs the same program inside its container or pod, and that program runs the job there in the local way. The outer side only starts it, passes the operations and their output on, stops them when the server does, and removes it. The job inside must still reach the server for a new GitHub token and for its tools. Do not write a second implementation of running processes or of fetching the source.
- A job's source is its own repository (`src/computers/clone.rs`), not a git worktree of a shared one. Jobs must not share a repository's hooks, remote settings or stashes.
- A computer says in its own words how and where it runs jobs, which ways it has and what there is to choose about each (`Place` and `ways` in the reply to `Op::Check`). The server and the page show that, keep what a person chose for a project and send it along with `Op::Open`. They do not know the names of the ways or the meaning of a setting (`src/computers/ways.rs`).
- A job never falls back to another way than the one its project chose. The work waits and says why.
- A container never gets the Docker of the computer. A job that needs Docker has one of its own inside its container.

## A project is on GitHub or has only a Git address

- A project on GitHub is named `owner/repo`. Any other one has a key without a slash and a row in `project_sources` (`src/projects/source.rs`).
- Of a project with only an address, MergeYard knows branches and commits, and nothing that belongs to a service. The server never reads them itself: it asks the project's computer (`Op::Refs`), because only that may reach the Git server.
- Check for such a project before a call to GitHub. Do not guess a service from the address.
- `src/computers/source.rs` fetches with the sign-in that the project chose. It never falls back to another one, and gives it to Git for that one address only.

## Nothing is built for one project

MergeYard is used by different companies on repositories of every kind. The server and the app must not know a project's language, build tool, test framework or the services it uses. This is a product decision.

Do not add any of these unless the user asked for it or the task is a custom integration:

- a step type for one technology outside an integration, such as one that runs the tests of one language or queries one monitoring service
- a connection or credential outside an integration for a service that only some projects use
- a setting or environment variable that names one repository, project file or team
- code that reads the output or file formats of one tool

Even then, check with the user before writing it. Say which part would be specific to one project and ask whether that is intended. Do not decide on your own that a task needs one of these.

What is specific to a project belongs to the project:

- **In its workflow.** A `command` step runs any script and an agent step takes any instructions. Exit status 0 answers Yes and 10 answers No, whatever the script ran.
- **On the computer that runs the job.** The tools a project needs are installed and signed in there. The agent has that environment and its network, so it can ask any service without MergeYard knowing the service.

A general step type is a way to work, not a tool: run an agent, run a command, wait, branch, ask a person, notify. It works without any integration except where it needs a service to reach people.

Before adding a general step type, a connection or a setting outside an integration, check that a project in any language on any stack would use it. If only some would, it is one of the cases above.

### An integration can bring its own steps

An integration connects a service that work comes from or results go to, such as Slack. It can add its own triggers, steps and settings, and its own part of Assistant.

- Everything it adds belongs to it in `src/integrations.rs`. Code elsewhere asks the integration and does not name the service.
- Its triggers and steps can be added only while it is connected. Only then does Assistant know and suggest them.
- When it is disconnected, workflows keep the steps they have. The app says why they cannot work, and Assistant can explain and remove them.
- Add a step only for what a general step cannot do. Another service for messages is a new target of `notify`, not a new step type.
- A service that only an agent or a script uses is not an integration. The job reaches it from its computer.
- Agree on a new integration with the user first. It must not assume one company, repository or team.

## It runs on macOS, Linux and Windows

The server and connected computers run on all three platforms. Many Linux servers have no desktop.

- Keep the engine and the page usable on all three. Keep the Mac menu bar, the Windows notification area and Linux systemd integration in their own platform code. Use explicit platform checks such as `cfg(target_os = "linux")` for Linux-specific code.
- Do not assume a desktop, a local browser, Unix paths, Homebrew or macOS commands. Unix scripts work with both GNU and BSD tools. Workflow commands use Bash on all three platforms. On Windows, use Bash from Git for Windows and test paths with spaces and non-ASCII characters.
- The Windows app installs and runs under the signed-in user's account. Container jobs on Windows use Docker Desktop with Linux containers and the Linux program bundled in the Windows release.
- Linux servers and the Mac and Windows apps update automatically. Each new version must open the previous database and convert it when it starts. Nobody uses MergeYard in production yet, so prefer a clean format: change or remove tables, columns and saved fields when that makes the code simpler, and keep no adapter for the old format. An older version does not have to read what a newer one saved. Ask the user whether this still holds before the first customer installs it. Changing `packaging/mergeyard.service` or `packaging/mergeyard-connect.service` stops Linux automatic updates until somebody runs `install.sh`, so do it only when needed.
- After a change to `packaging/`, `src/update.rs`, `src/service.rs` or `src/platform.rs`, run `bash tests/linux-smoke.sh`.
- See the [development guide](docs/development.md) for Mac and Windows packaging and update tests. The hosted Windows runner cannot run Linux containers. Test that path with Docker Desktop on Windows.
- A push to `master` starts a release. Linux publishes it first. The Mac and Windows workflows then run in parallel and add their packages and update manifests to the same release. Push there only when the user asks.

## Everything is written in English

- Write everything in this repository in English: prompts, agent and step templates, texts of the app, errors, logs, comments, tests, documentation and commit messages. This also holds when the user talks to you in another language.
- What the Assistant saves for a customer is English too: names, expertise, instructions, criteria, labels and messages. It uses another language only when the operator asks for it. `src/assistant/instructions.txt` says so. Keep that rule.
- The Assistant still talks with the operator in the operator's language.
- What stands for a person's own words may be in any language, such as test messages and the replies that the server recognizes.

## Work on the current branch

This is about agents that develop MergeYard in this repository, not about the jobs MergeYard runs.

- Work in the current checkout, on the branch that is checked out. This also holds on `development` and when the checkout has uncommitted changes.
- Do not create or switch to another branch or git worktree unless the user asked for it. This includes subagents.
- If you think a separate branch or worktree is really necessary, stop, say why and ask the user. Create it only after they agree.
- Other sessions may be editing the same checkout. Leave changes you did not make alone: do not stash, revert or commit them.
