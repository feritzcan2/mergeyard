# MergeYard

MergeYard runs user-defined workflows for pull requests and merged commits. The Mac app and Linux service share a React dashboard. Each installation starts empty. Installing an update keeps that installation's data.

## Mac preview

Use an Apple Silicon Mac. Open MergeYard.dmg, copy MergeYard to Applications and launch the copy. The current development signature is for local testing. Public distribution still needs Developer ID signing and notarization.

The app starts a separate engine. Closing the window keeps the engine running. In Health, choose **Stop after active jobs** before updating. Once the engine exits, close the app and open the new copy. Each build keeps its engine under ~/Library/Application Support/MergeYard/runtime. An older build can continue using its files while jobs finish.

The Mac app also runs jobs on this Mac. It uses the Claude Code of your user account, and Git with the GitHub access that MergeYard gives each job. On a server, connect a computer instead.

## Linux preview

The same program serves a person's own computer, a server without a screen and a computer that only runs jobs. The page opens in the browser. It needs systemd and glibc 2.35 or later, as in Ubuntu 22.04, Debian 12 and Fedora 36. Install it as a regular user, without `sudo`.

Verify the archive against a separately supplied SHA-256 digest. The checksums inside the archive only detect corruption.

```sh
arch=$(uname -m)
tar -xzf "mergeyard-linux-$arch.tar.gz"
cd "mergeyard-linux-$arch"
```

### On your own computer

```sh
./install.sh
```

MergeYard is then in the applications menu. Opening it starts the service if needed and signs you in. `mergeyard open` does the same. Jobs run on this computer with the rights of your user account, as with the Mac app. The service starts when you sign in to the computer.

### On a server

```sh
./install.sh --server https://mergeyard.example.com
```

The service then also runs while nobody is signed in to the machine. If the installer may not allow that itself, it shows the one command that needs `sudo`. At the end it shows a one-time code for the first sign-in. `mergeyard pair` creates another one. It grants administrator access. Use Members for project viewers.

MergeYard listens only on `127.0.0.1:8480`. A proxy on the same machine provides HTTPS. This is all that [Caddy](https://caddyserver.com) needs:

```
mergeyard.example.com {
	reverse_proxy 127.0.0.1:8480
}
```

With nginx, use this in the `server` block that has your certificate:

```
client_max_body_size 64m;
location / {
    proxy_pass http://127.0.0.1:8480;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $http_connection;
    proxy_buffering off;
    proxy_read_timeout 1h;
}
```

Another proxy has to do the same: keep the host name with its port, set `X-Forwarded-Proto` to `https`, pass on WebSocket connections and not collect responses. Only the address from the installation works then, also on the server itself. A certificate of your company's own authority works if the system of each connected computer trusts it.

Jobs run on [computers that you connect](#connect-a-computer). Add `--local` if they may also run on the server, with all rights of the user who installed it.

To try a server without a domain, leave out the address. Run `ssh -N -L 8480:127.0.0.1:8480 user@server` on your computer and open http://127.0.0.1:8480. Other computers cannot be connected this way.

The settings are in `~/.config/mergeyard/server.env`: `MERGEYARD_ORIGIN` is the address, `MERGEYARD_LOCAL=1` lets jobs run on this machine, and `MERGEYARD_PORT` replaces port 8480. They apply after a restart of the service. The data is in `~/.local/share/mergeyard`.

### On a computer that only runs jobs

```sh
./install.sh --computer
```

Then follow [Connect a computer](#connect-a-computer). The command from there starts a service, so the computer keeps working after a restart and while nobody is signed in. `systemctl --user status mergeyard-connect` shows it, and `systemctl --user disable --now mergeyard-connect` disconnects it.

### Update

Install the same version on the server and on every connected computer. Choose **Stop after active jobs** in Health first. Then run `./install.sh` from the new archive on each machine, without options. It keeps the role and the settings, and starts the server if it has stopped. Restart a connected computer with `systemctl --user restart mergeyard-connect`.

The installer never interrupts work. If the server or a connected computer is still running, it continues with its own files, and the installer says how to change to the new version. `systemctl --user stop mergeyard` also waits for active jobs. When the server's machine shuts down, they stop at once and later start again from the beginning of their step.

If something does not start, see `journalctl --user -u mergeyard` or `-u mergeyard-connect`.

## Connect a computer

MergeYard does not run agents or tests on the server. A computer that you connect does. It can be a workstation or a machine that is always on.

It needs:

- The `mergeyard` program from the same release as the server. Linux or macOS.
- Git. It needs no GitHub sign-in of its own once [GitHub is connected](#github-app) in MergeYard, because every job then brings its own access. Where that access cannot read the repository, or without a connection, Git fetches with its own sign-in on that computer, for example from `gh auth login` and `gh auth setup-git`. Without a connection, jobs publish nothing.
- Optionally the GitHub CLI `gh`. Agents use it to open pull requests and to post reviews. Without it they call GitHub's API directly.
- Claude Code, signed in once with `claude`. MergeYard uses this sign-in as it is and never reads or copies it. A personal subscription is meant for one person's own use. If the work serves a team, sign in with an API key of your organization, and check Anthropic's current terms.
- Whatever the projects need to build and test, for example Node, .NET or Docker.

Open **Computers → Connect a computer**, choose the projects and create the command. Run it on the computer:

```sh
mergeyard connect https://mergeyard.example.com CODE owner/repo
```

The code works once and for 15 minutes. On Linux the command starts a service that also runs after a restart of the computer. On a Mac, or with only the `mergeyard` program, it works in that window, and `mergeyard connect` alone continues the connection later. `mergeyard allow owner/other` adds a project. The computer opens the connection itself, so it needs no open port. The server must have an HTTPS address, except on the same machine.

**Agents have full access.** Every agent is an ordinary Claude Code without permission prompts. It works with your user account, can read your files, use your network and run any program, and so can the code of a pull request during a test. Only connect a computer and projects for which you accept that. A separate user account or a machine of its own limits the reach. MergeYard refuses pull requests from forks. Only the projects named on the computer can run there, whatever the server asks for.

MergeYard keeps one shared copy of each repository and gives every job its own folder, so several jobs can run side by side without seeing each other's changes. The folders are deleted afterwards. Choose the number of jobs at once under **Computers**. In a project's **Workflow**, the details of a step with an agent show this under **Runs on**: the computer, how it runs jobs and the folder of the jobs, for example `Mac-mini · Local folder · ~/.mergeyard/work`. The computer reports the last two itself, so a computer with an older MergeYard shows only its name. Everything lives in `~/.mergeyard`. Set `MERGEYARD_WORK` to use another place. Services that tests start still share the computer's ports and Docker.

**Agents use Git and GitHub themselves.** A coding step commits, pushes a branch and opens a draft pull request, or pushes to the pull request's own branch if the step is set up to fix that pull request. A review step posts its own review. The server does not check or rewrite what an agent made. It gives each job a credential for its one repository, and that credential and the repository's own rules, such as branch protection, are the only limits:

| Job                                                                                                       | Access to the repository              |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Coding step of a workflow run                                                                             | Read and write code and pull requests |
| Review step that posts its review, in a workflow run                                                      | Read code, write to pull requests     |
| Everything else, such as other review steps, commands, tests of a step, Assistant and Slack conversations | Read                                  |

The credential reaches every process of the job as `GH_TOKEN` and `GITHUB_TOKEN`, and Git uses it for the job's own repository. It does not change the computer's own Git settings and is not written into the repository. For every other repository Git keeps the sign-in of the computer's user, so a build can still fetch what it depends on. `gh` uses the job's credential for everything. Git and `gh` ask the server for a fresh token when they need one, so a push also works at the end of a long job. A program that read the variable itself keeps the token it started with. Commits carry the name of the account that the credential belongs to. With a saved token, the split between reading and publishing is only as strict as the tokens you saved.

Without write access a coding step is a dry run: the agent is told that nothing can be published, and the step answers No. A test of a coding step is always one.

If a computer goes offline, its running jobs stop as interrupted and new ones wait. If the server restarts, the jobs that were running start again from the beginning of their step. **Remove** under **Computers** ends its access at once.

A project with one connected computer uses it automatically. With several, choose one in the project's settings.

### Tests

An agent finds out by itself how a project is built and tested, from the project's own documentation and build files. A test step is optional. Add one after the coding step if an exact command should decide how the workflow goes on, for example `npm ci && { npm test || exit 10; }`. It runs on the commit that the agent pushed.

An agent's prompt holds the results that its step builds on: those chosen in the workflow and, for a coding step, the result of the step that answered No before it. A long text, such as the output of a failed test, is shortened there. All of it is in a file in the job's folder, next to the checkout and not in it. The other steps that ran before are only named, each with its file. MergeYard keeps up to 4 MB of a script's output for this. Of longer outputs it keeps the latest 200.

## First project

Without a project, MergeYard opens the setup wizard. **Add project…** opens it again for each further one. It is in the list of projects at the top of the menu. It has three steps:

- **Project**: enter a name and choose a GitHub repository. GitHub can be connected here to choose from your own repositories, with a GitHub App or a read-only token. Without either, enter a public repository.
- **Computer**: connect the computer that runs the project's work, or do it later.
- **Agent**: choose the model and reasoning of the default agent. Every project shares it, so later projects do not ask again. Agents, Assistant and Slack use it. Change it under **Agents → Change default**, or give a single agent its own model and reasoning there. A change applies to the next conversation.

The last page leads to the workflow of the project with **Create workflow**. Start there from a template or describe what you want to Assistant.

MergeYard comes with six shared agents: Code reviewer, QA tester, Security reviewer, Software engineer, Documentation writer and Delivery lead. They follow the default agent. Edit or remove them under **Agents** like your own. A removed one does not come back by itself, but **New agent** then offers it as a template.

In the menu, the frame at the top holds the project you chose and the pages that show only this project: **Runs**, **Needs attention**, **Workflow** and **Settings**. MergeYard opens with the project you chose last. The list there also says how much needs attention in each project, and which ones run only what you start (**Manual**). **All projects** shows the runs and problems of every project together. **Workflow** and **Settings** then open for the project you chose last. Everything under **Server** is shared by all projects.

Then set up the rest:

1. Connect GitHub under **Server → GitHub** if the wizard has not done it. See [GitHub App](#github-app). **Save and check** asks the service before replacing a saved value. Local credential files are readable by the service account. Set up Slack under **Server → Slack**. It creates the Slack app with its permissions, then links channels by name. The requests that start there are listed under **Runs**, where **From Slack** shows only them. Use a separate Slack app for each installation.

   A Slack step of a pull request sends a direct message to the author. Nobody has to enter who that is. The first message to somebody waits while the agent **People finder** looks for them in Slack. It comes with the connection to Slack and is an ordinary agent, so you can change its model and instructions under **Agents**, or choose another one under **Slack → Notification recipients**. It runs on the project's computer and uses the access to Slack that Claude Code has there. Without such access it still has the list of members and their names. It links a person only with proof: the same e-mail address, a Slack profile that names the GitHub user, or a full name that nobody else has. The link counts for every project. If the agent is not certain, no message is sent, the workflow goes on, and **Problems** offers the people it could be. The same person is searched again after a week, or when you choose **Look again** under **Notification recipients**. Unlink a wrong person under **Notification recipients**, and the agent does not choose them again.

   The channel's agent is a Claude Code on the project's computer. With **Give the agent this project’s code** it also gets a copy of the default branch. Everyone who can ask in the channel can then make it work with that computer's rights. **Runs** lists every request. Open it to read the thread and each step that the agent took for an answer.

   A linked channel adds a path to the project's **Workflow** map. **Define** is the channel agent, which settles the request with the people in the thread. **Approve** asks the channel's approvers under the definition. Every step type of the other paths can follow or go between them. Add them by asking Assistant, for example "after the approval an agent writes the code, runs the tests and opens a draft PR". Without automation, a request ends with its approval.

   This work belongs to the request and not to a pull request. It starts at the current commit of the default branch, or of the branch that the coding step names, and keeps that commit until the end. The coding step opens a draft PR to that branch, and later steps work on the commit it pushed. If the branch moves on in the meantime, conflicts appear in the draft PR. Automation, publication and the review of first results apply as on the other paths. The thread shows when the work starts, waits, stops or opens a PR. If the work could not start or was stopped, choose **Start work** under **Slack → Requests**. If it could not start, you can also mention the app in the thread. The agent then answers again, and the work follows from that answer. MergeYard's own draft PRs do not start the pull request path.

2. Open the project's Workflow. Describe the trigger, steps and Yes/No destinations in Assistant. Select **Discuss this step** to focus a request. You can refine an unsaved workflow over several messages. Assistant is a Claude Code on the project's computer that can also read MergeYard and propose changes. Names, the selected step and pending suggestions are resolved locally. Keep credentials out of messages. Assistant learns about Slack only while both of its tokens are saved, and can plan Slack steps only then. If you disconnect Slack later, the steps stay in the workflow and Assistant can still change or remove them.
   A coding step opens a draft PR to the pull request's branch, or pushes to that branch itself if you ask for it. Later coding steps of the same run continue on the same branch and PR. MergeYard reads the result from GitHub, and the next steps run on the pushed commit. The run page links to it. If an agent forgot to push or to open the PR, it is reminded once. Coding steps cannot run in parallel branches.

   A draft PR from a job does not start the pull request path, and a commit that a job pushed does not start the workflow again. MergeYard recognizes the commit by the job's branch and the committer's email. A pull request receives at most three fixes on its own branch. If a person pushes a newer commit during a job, that commit wins and the workflow starts again there.

3. Choose **Review change** to inspect and confirm the full proposal. Shared Agent and saved step changes reach every linked workflow. Running jobs keep their original definitions. A pending suggestion stays available on that device for 30 minutes of inactivity or until the service restarts.

   The conversation itself is saved for each device and scope, up to the last 100 exchanges, until 30 days pass without a new one. **New chat** deletes it. Each message starts a new Claude Code with up to six recent exchanges of the conversation. While it works, the chat shows its commands, tool calls and notes. They are deleted when the turn ends.

4. To test one step, select it in the workflow and choose **Test this step**, or ask Assistant. You choose an open PR. This test never publishes on GitHub, sends no Slack message and never advances the workflow. A coding step in it is a dry run. To run the whole workflow, choose **Run workflow** on the workflow page and an open PR. This is a real run, the same as automation starts for a new commit: agents push, open draft PRs and post reviews, and Slack messages are sent. It needs automation to be on, and only one run at a time works on a PR. Commands run repository code on the connected computer. Use trusted repositories only.
5. Automation is on by default. It starts when the first workflow of a project is saved. The first successful scan records current PR commits without launching jobs. The same applies after automation resumes. New commits trigger the saved workflow. To save a workflow without starting it, choose **Manual** under **New commits** in the Settings of the project before, or ask Assistant to keep the project manual. You stop and start automation in the same place.
6. Once automation is on, every coding step can write to the repository, and reviews appear on GitHub as soon as the agent posts them. To test single steps first, keep the project manual, because the test of a step never writes to GitHub. Writing requires the GitHub App or a separate GitHub write token. Only one installation should run automation for a repository. The first result of a step with new settings still waits for you before the workflow goes on. It does not hold back what the agent already published. A report in a Slack thread is held. **Always accept first results** on the run page turns this review off for the whole project when you accept the result, so later messages and reports are sent without it. Results that already wait still need your answer. To turn the review on again, set **First results** to **Wait for review** in Settings.

   An approval step has **Always approve this step** above its answers. If it is checked when you approve, the step is approved in every later run without asking anyone, also in Slack, and whatever follows Yes starts by itself. The step asks again when its question changes, or after **Ask again** in Settings.

   **Needs attention** lists what waits for your answer, followed by work that stopped or needs a setting. The number beside it and the tab title count both. **Runs** shows what waits for your answer above everything else. Before you answer, the run page says which step follows each answer. **Notify me** also shows a browser notification when something new waits while the page is open in the background. The Mac app shows the count on its Dock icon instead. Neither reports anything while MergeYard's page or app is closed. If a workflow step need not report people without a Slack account, choose **Don't show again for this step** on that notice. **Show again** on the same page brings such notices back.

   Earlier versions had a separate switch for publication. An update turns automation off in every project that ran with publication off, so that nothing starts to write by itself. Start automation there again when the agents may write. An update never starts automation: a project that already has a workflow keeps its setting.

### GitHub App

Private organizations should connect GitHub with an app instead of personal access tokens. It does not depend on one person's account, and its owner chooses the repositories on GitHub. Under **Server → GitHub**, choose **GitHub App**, enter the organization and choose **Create GitHub App**. Once an account is connected, this choice is under **Add account**. An owner of the organization confirms it on GitHub and installs it on the repositories. Every installation of MergeYard creates its own app. The app can only be installed in the account that owns it.

The app asks for write access to Contents and Pull requests, and read access to Deployments and Metadata. It has no webhook. For each repository MergeYard requests separate tokens for reading, reviewing and writing code. They last an hour and reach only that repository. A job on a connected computer receives the one for its step. The app's private key never leaves the server. Commits, draft PRs and reviews appear under the app's name. To let agents change files in `.github/workflows`, give the app write access to Workflows on GitHub and accept the new permission in its installation.

Where the app is not installed, MergeYard uses the default tokens. The saved read token then goes to the connected computers, so give it no more access than reading needs. If the app is installed but suspended or rejected, work on that repository stops. It does not continue with a token. The private key is stored in an owner-only file and is not part of backups. **Remove GitHub App** deletes the key from this installation. Delete the app itself on GitHub.

### Several GitHub accounts

**Server → GitHub** shows who MergeYard can be on GitHub, and below each account the projects that work as it. One account is the default. Choose **Add account** for another one and enter a read-only token, and a publication token if agents may write as this account. The same user can be added more than once under different names, for example with one fine-grained token for each organization.

A project says when its account cannot do everything there. Choose another account under **Move to…** next to the project, or in the settings of the project. If an account cannot reach a repository or may not write to it and another saved one can, the page offers that one. GitHub tells what the user of a token may do, but for fine-grained tokens not what the token itself may do. The page then says that write access is not confirmed. A new project uses the account that lists its repository.

A project that chose an account uses only its tokens, also where the GitHub App is installed. If they stop working, work on that project stops. It does not continue with the app or the default tokens. Without a publication token, its agents can only read. The tokens are stored in an owner-only file and are not part of backups. After a restore on another computer, add the accounts and choose their projects again before you start automation.

The page loads the pictures of the accounts from `avatars.githubusercontent.com`. Without access to it, it shows the first letter of the name.

## Offline maintenance

Use the engine from the same release as the installation. On Mac the binary is `/Applications/MergeYard.app/Contents/MacOS/mergeyard-engine`. On Linux it is `~/.local/bin/mergeyard`. Use the service's data directory. If the installation sets `MERGEYARD_HOME`, set it to the same value in the terminal. First use **Stop after active jobs** in Health and wait for the service to exit. Maintenance takes the same exclusive lock as the service.

```sh
engine="$HOME/.local/bin/mergeyard"
backup="$HOME/mergeyard-$(date -u +%Y%m%dT%H%M%SZ).backup"
"$engine" diagnose
"$engine" backup "$backup"
if command -v shasum >/dev/null; then shasum -a 256 "$backup"; else sha256sum "$backup"; fi
```

Record the digest independently and verify it before restoring a trusted backup. Keep the backup private. It contains project settings, prompts, run output and Slack history in plain text. It also contains Assistant conversations, which a restore removes. The database copy includes committed changes in the write-ahead log. It excludes connection files, environment settings, the folders on connected computers and runtime binaries. Choose a new file outside the installation directory. Existing files are never overwritten.

To verify recovery in a different, empty directory, keep the same shell and use a separate path. After an interrupted restore, inspect any partial staging files and retry in a fresh directory. Opening a database after a crash may create SQLite shared-memory files beside it.

```sh
recovery="$(mktemp -d "$HOME/mergeyard-recovery.XXXXXX")" &&
  MERGEYARD_HOME="$recovery" "$engine" restore "$backup" &&
  MERGEYARD_HOME="$recovery" "$engine" diagnose
```

Use `MERGEYARD_HOME="$recovery"` when starting the restored engine and pairing. A restored instance needs fresh pairing, connected computers and connection settings. Automation and Slack channels start disabled. Starting automation again starts a fresh scan. Review changes made during the outage separately. Incomplete runs are stopped. Review uncertain effects against GitHub or Slack before resuming automation. Ensure the original installation has stopped publishing for those projects. Keep the original data directory until recovery is verified.

## Build and verification

Use Rust stable, Node and pnpm 10.14.0. Run commands from the repository root.

```sh
export CARGO_TARGET_DIR="$PWD/target"
pnpm install --frozen-lockfile
pnpm exec playwright-core install chromium-headless-shell
pnpm check
pnpm test
node --test tests/browser.mjs tests/*-browser.mjs tests/tabs.mjs
pnpm build
```

The browser tests use the installed Chrome. `tests/computers.test.mjs` and `tests/flow.test.mjs` run the installed Claude Code against a local model, without a sign-in. They are skipped where it is missing.

### Optional Mac window test

On an Apple Silicon Mac with the Mac shell dependencies already cached, run both versions of the same Assistant scenario after the debug build.

```sh
MERGEYARD_TEST_WEBVIEW=1 node --test tests/identity-browser.mjs
```

This compares Chromium with a temporary ad-hoc signed debug copy of the Mac window. The test copy injects the browser driver and reports its result through a navigation handler. Both windows use isolated test data and local GitHub and model responses.

### Mac upgrade exercise

Build two distinct debug copies with `pnpm ui && bash packaging/macos.sh debug`. Keep the first bundle in a separate location before building the second one. The test copies both into a new temporary home. It requests a drain and opens the second build after the old engine exits.

```sh
export MERGEYARD_OLD_APP=/path/to/old/MergeYard.app
export MERGEYARD_NEXT_APP=/path/to/new/MergeYard.app
node --test tests/mac-update.mjs
```

### Packaging

On Mac use `MERGEYARD_SIGN_IDENTITY="Apple Development" bash packaging/dmg.sh` with Xcode tools installed. Artifacts are under target/release.

`bash packaging/linux.sh x86_64` and `bash packaging/linux.sh aarch64` build the Linux archives from the current checkout. On a Mac this needs Zig and `cargo install --locked cargo-zigbuild --root target/linux-tools`. On Linux it works for the machine's own processor, and the system must not be newer than the oldest one that the archive should support.

`bash tests/linux-smoke.sh` installs the archive on a clean virtual machine from [Lima](https://lima-vm.io) and tries every role, an update and a restart of the machine.
