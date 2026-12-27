# MergeYard

MergeYard runs user-defined workflows for pull requests and merged commits. The Mac app and Linux service share a React dashboard. Each installation starts empty. Installing an update keeps that installation's data.

## Mac preview

Use an Apple Silicon Mac. Open MergeYard.dmg, copy MergeYard to Applications and launch the copy. The current development signature is for local testing. Public distribution still needs Developer ID signing and notarization.

The app starts a separate engine. Closing the window keeps the engine running. In Health, choose **Stop after active jobs** before updating. Once the engine exits, close the app and open the new copy. Each build keeps its engine and Lima tools under ~/Library/Application Support/MergeYard/runtime. An older build can continue using its files while jobs finish.

### Personal accounts on this Mac

The local Mac preview offers **Claude subscription** through the installed Claude Code program and **ChatGPT subscription** through Codex. In **Accounts**, choose **Sign in**, finish the official program's sign-in in your browser. For ChatGPT, check the account and plan before choosing **Use this account**. Use **Disconnect** to switch accounts. The pilot checks Claude Code 2.1.358 or a later patch in 2.1 and Codex 0.180.x. It uses a private configuration directory for each account and keeps these directories out of database backups.

Choose **Use** in Assistant, **Run trial**, a read-only step trial or a manual PR task to select Server API, Claude Code or ChatGPT via Codex. Personal requests use the account shown in the field below your selection. Leave the model at **default** to use the program’s own default. The selection stays in this tab. Changing accounts requires a new confirmation. After a new sign-in, a Slack channel that used the earlier one stops replying until you choose **Use current sign-in** on the **Slack** page, and automation with your account must be started again. A request never switches providers or reuses another device’s account when a program is busy, disconnected or over quota.

In the local Mac app, a workflow of pull requests or Slack requests with Claude Code reviews can also run by itself. Open **Projects → Automation**, choose **Run workflow**, or **Workflow + publication** if the workflow should push or open draft PRs, check the account and models, then choose **Start with Claude Code**. Set a daily workflow limit if needed. It counts starts per project per UTC day while the setting is active. Each step may make several model calls. Skipped commits do not build a backlog. Only the Mac that enabled monitoring can accept a first result, answer an approval in the app or resume the workflow. In a request's Slack thread, the channel's approvers can answer. Applying a change to the workflow or its agents stops the automation and its unfinished runs. The review of the change says so. Then start the new version in the same place. Reviews by server agents or Codex, merge triggers, published reviews, Slack messages, timers and external checks are excluded from this local mode.

A Claude agent with write access can also write code. It uses the same Claude sign-in as Assistant and reviews. MergeYard runs `claude setup-token` and stores the resulting token in an owner-only file. It is valid for one year and only allows using the model, so MergeYard cannot show the account's name. A Mac has one Claude sign-in. Signing in on another device replaces it. An earlier separate sign-in for reviews ends when the updated app starts. For each coding step, Claude Code runs inside the project VM with all its own tools, root access and Docker, and without permission prompts. MergeYard downloads the pinned Linux version into the VM and verifies its checksum. The job has the VM to itself. The token is present in the VM while the job runs, so code that runs there could read it. Use trusted repositories, and revoke the token in your Claude account settings if in doubt. The GitHub token never enters the VM, and MergeYard checks, tests and pushes the change itself.

MergeYard's VM comes with Git, Docker and .NET. Claude Code finds out what else a project needs. Ask Assistant to prepare the environment, or choose **Prepare environment** in the project's settings under **Tools and tests**. It works on the default branch, installs the missing tools, runs the build and the tests, and writes two scripts. The setup script runs as root. The test script runs without root in a fresh copy of the code. MergeYard keeps them only after both worked, and runs the setup again on every new VM. A command step with the script `@check` runs the saved test script.

If a command step later stops with an error in a prepared project, Claude Code corrects the setup in the same job and the step's script runs again. It cannot change the script that judges the code. If the code is the cause, the step stays blocked and says so. A coding step can extend the setup too. The setup never leaves the project's VM, but a pull request can influence what gets installed there. Use this for trusted repositories only.

Open **Workflow → Try workflow** to choose an existing open pull request. Selecting it or refreshing the list does not start a run. The first successful scan when monitoring starts or resumes records existing commits without processing them.

Multiple requests can use the same confirmed account concurrently. Chats and personal trials run independently of automated reviews. **Disconnect** waits for active requests to finish and blocks new ones. A personal trial cannot publish, advance a workflow or approve its first automatic result. A standalone step trial runs without the outputs of prior steps.

The app gives Assistant the current message and its fixed instructions. An explicit read-only PR trial sends filenames and patches. The installed program runs separately under macOS file and process restrictions with its own profile, no tools or MCP, and outbound HTTPS and DNS. The profile does not restrict HTTPS to individual domains. Treat the program as trusted software. Its own service traffic and retention settings still apply. The test suite uses isolated simulated accounts. Interactive sign-in and service responses with real subscriptions are separate release checks.

A lost or incompatible program may prevent sign-out. Reinstall a compatible version to disconnect. **Remove local profile** deletes the local directory only. Check the provider for a remaining session. Signing out of MergeYard or revoking the device also asks the official program to disconnect its private profile. If cleanup fails twice, fix the program and restart the engine to retry. The personal account controls are unavailable on a team server.

## Linux preview

Use a regular systemd user on Linux with glibc 2.35 or later. Ubuntu 24.04 was tested on ARM64 and in an emulated x86_64 guest. On ARM64 with KVM, a 4-vCPU, 8 GiB guest ran .NET, Testcontainers and three concurrent jobs. Ubuntu on ARM64 needed ipxe-qemu in addition to QEMU and its UEFI firmware. x86_64 KVM is still unverified. Use the dashboard and read-only review on systems without a verified runner.

Verify the archive against a separately supplied SHA-256 digest. The checksums inside the archive only detect corruption. On the server, run these commands from the directory containing the archive.

```sh
arch=$(uname -m)
tar -xzf "mergeyard-linux-$arch.tar.gz"
loginctl enable-linger "$USER"
cd "mergeyard-linux-$arch"
./install.sh
~/.local/bin/mergeyard pair
```

On the client run `ssh -N -L 8480:127.0.0.1:8480 user@server`. Open http://127.0.0.1:8480 and enter the one-time admin code. Keep the port local. Pairing grants administrator access. Use Members for project viewers.

The installer updates the binary without restarting an active service. Stop after active jobs from Health, wait for the service to become inactive, then run `systemctl --user start mergeyard.service`. Check `journalctl --user -u mergeyard.service` for startup errors. State lives under ~/.local/share/mergeyard.

## First project

Without a project, MergeYard opens the setup wizard. **Projects → Add project** opens it again for each further one. It has three steps:

- **Project**: enter a name and choose a GitHub repository. GitHub can be connected here to choose from your own repositories, with a GitHub App or a read-only token. Without either, enter a public repository.
- **Agent account**: at least one is required, either a Claude or ChatGPT subscription on this Mac or an Anthropic API key.
- **Virtual machine**: the project is created together with its VM. Setup continues on the server if you leave the page.

Then set up the rest:

1. Configure a model in Connections. If the wizard has not connected GitHub, do it under **Integrations → GitHub**. See [GitHub App](#github-app). **Save and check** asks the service before replacing a saved value. Local credential files are readable by the service account. Set up Slack under **Integrations → Slack**. It creates the Slack app with its permissions, then links channels and people by name. Once Slack is connected, the page has two tabs, **Requests** and **Configuration**. Use a separate Slack app for each installation.

   A linked channel adds a path to the project's **Workflow** map. **Define** is the channel agent, which settles the request with the people in the thread. **Approve** asks the channel's approvers under the definition. Every step type of the other paths can follow or go between them. Add them by asking Assistant, for example "after the approval an agent writes the code, runs the tests and opens a draft PR". Without automation, a request ends with its approval.

   This work belongs to the request and not to a pull request. It starts at the current commit of the default branch, or of the branch that the coding step names, and keeps that commit until the end. If the branch moves on in the meantime, conflicts appear in the draft PR. All limits of the other paths apply: automation, the daily limit, the review of first results, draft access and publication. The thread shows when the work starts, waits, stops or opens a PR. If the work could not start or was stopped, choose **Start work** under **Slack → Requests**. MergeYard's own draft PRs do not start the pull request path.

2. Open the project's Workflow. Describe the trigger, steps and Yes/No destinations in Assistant. Select **Discuss this step** to focus a request. You can refine an unsaved workflow over several messages. Each message goes to your configured model. Names, the selected step and pending suggestions are resolved locally. Keep credentials out of messages.
3. Choose **Review change** to inspect and confirm the full proposal. Shared Agent and saved step changes reach every linked workflow. Running jobs keep their original definitions. A pending suggestion stays available on that device for 30 minutes of inactivity or until the service restarts.

   The conversation itself is saved for each device and scope, up to the last 100 exchanges, until 30 days pass without a new one. **New chat** deletes it. With a Claude or ChatGPT subscription, Assistant also continues the same session of the program, which the program stores in its private configuration directory. A new session starts from up to six recent exchanges after a stopped or failed request, a change of account or model, or about 256 KB of conversation.

4. Ask Assistant to try a step on a specific PR. Trials never advance the workflow or publish results. Commands run repository code in a VM. Use trusted repositories only. Docker jobs have root-equivalent access inside the VM.
5. Enable monitoring in Projects. The first successful scan records current PR commits without launching jobs. The same applies after monitoring resumes. New commits trigger the saved workflow.
6. Keep publication off during testing. Only one installation should publish to a repository. Publishing requires the GitHub App or a separate GitHub write token, and explicit permission.

### GitHub App

Private organizations should connect GitHub with an app instead of personal access tokens. It does not depend on one person's account, and its owner chooses the repositories on GitHub. Under **Integrations → GitHub**, enter the organization and choose **Create GitHub App**. An owner of the organization confirms it on GitHub and installs it on the repositories. Every installation of MergeYard creates its own app. The app can only be installed in the account that owns it.

The app asks for write access to Contents and Pull requests, and read access to Deployments and Metadata. It has no webhook. For each repository MergeYard requests separate tokens for reading and for publishing. They last an hour, reach only that repository and never enter a VM. Commits, draft PRs and reviews appear under the app's name. To let agents change files in `.github/workflows`, give the app write access to Workflows on GitHub and accept the new permission in its installation.

Where the app is not installed, MergeYard uses the saved tokens. If the app is installed but suspended or rejected, work on that repository stops. It does not continue with a token. The private key is stored in an owner-only file and is not part of backups. **Remove GitHub App** deletes the key from this installation. Delete the app itself on GitHub.

## Offline maintenance

Use the engine from the same release as the installation. On Mac the binary is `/Applications/MergeYard.app/Contents/MacOS/mergeyard-engine`. On Linux it is `~/.local/bin/mergeyard`. Use the service's data directory. If the installation sets `MERGEYARD_HOME`, set it to the same value in the terminal. First use **Stop after active jobs** in Health and wait for the service to exit. Maintenance takes the same exclusive lock as the service.

```sh
engine="$HOME/.local/bin/mergeyard"
backup="$HOME/mergeyard-$(date -u +%Y%m%dT%H%M%SZ).backup"
"$engine" diagnose
"$engine" backup "$backup"
if command -v shasum >/dev/null; then shasum -a 256 "$backup"; else sha256sum "$backup"; fi
```

Record the digest independently and verify it before restoring a trusted backup. Keep the backup private. It contains project settings, prompts, draft code, run output and Slack history in plain text. It also contains Assistant conversations, which a restore removes. The database copy includes committed changes in the write-ahead log. It excludes connection files, environment settings, VM disks and runtime binaries. Choose a new file outside the installation directory. Existing files are never overwritten.

To verify recovery in a different, empty directory, keep the same shell and use a separate path. After an interrupted restore, inspect any partial staging files and retry in a fresh directory. Opening a database after a crash may create SQLite shared-memory files beside it.

```sh
recovery="$(mktemp -d "$HOME/mergeyard-recovery.XXXXXX")" &&
  MERGEYARD_HOME="$recovery" "$engine" restore "$backup" &&
  MERGEYARD_HOME="$recovery" "$engine" diagnose
```

Use `MERGEYARD_HOME="$recovery"` when starting the restored engine and pairing. A restored instance needs fresh pairing, runner setup and connection settings. Monitoring, publication and Slack channels start disabled. Re-enabling monitoring starts a fresh scan. Review changes made during the outage separately. Incomplete runs are stopped. Review uncertain effects against GitHub or Slack before resuming automation. Ensure the original installation has stopped publishing for those projects. Keep the original data directory until recovery is verified.

## Build and verification

Use Rust stable, Node and pnpm 10.14.0. Run commands from the repository root.

```sh
export CARGO_TARGET_DIR="$PWD/target"
pnpm install --frozen-lockfile
pnpm exec playwright-core install chromium-headless-shell
pnpm check
pnpm test
node --test tests/browser.mjs tests/assistant-browser.mjs tests/identity-browser.mjs tests/tabs.mjs
pnpm build
```

### Optional Mac window test

On an Apple Silicon Mac with the Mac shell dependencies already cached, run both versions of the same Assistant scenario after the debug build.

```sh
MERGEYARD_TEST_WEBVIEW=1 node --test tests/identity-browser.mjs
```

This compares Chromium with a temporary ad-hoc signed debug copy of the Mac window. The test copy injects the browser driver and reports its result through a navigation handler. Both windows use isolated test data and local GitHub and model responses.

After the same debug build, test the personal account interface with fake programs in an isolated home. The last command checks whether installed programs recognize empty, temporary profiles as signed out. None of these commands signs in to a real account.

```sh
MERGEYARD_TEST_WEBVIEW=1 node --test tests/subscriptions-browser.mjs
MERGEYARD_TEST_WEBVIEW=1 node --test tests/personal-window.mjs
node --test tests/installed-accounts.mjs
```

### Optional runner tests

Use a dedicated checkout with at least 12 GiB of host RAM, Lima, and either Apple Silicon with VZ or Linux with KVM. The tests use only the stopped, unmounted `probe` in this checkout's `target/lima`. Run these commands in order after the debug build. The guest downloads Ubuntu, .NET and Docker images. The private package endpoint and GitHub are loopback test servers.

```sh
bash tests/guest.sh
MERGEYARD_TEST_DOCKER=1 MERGEYARD_TEST_TRUST=1 node --test tests/runner.mjs
node --test tests/slots.mjs
node --test tests/environment.mjs
node --test tests/coder.mjs
node --test tests/fixer.mjs
node --test tests/slack-coder.mjs
MERGEYARD_WORKFLOW=proposal node --test tests/runner.mjs
```

The optional Nucleus measurement uses a local checkout, Python 3, and a populated host NuGet package directory. The test archives the selected ApiKey test project's source dependencies at HEAD and runs four batches of three jobs with limits of 1, 3, 3 and 1. It checks the test count, actual cgroup overlap, package requests, cancellation and clean shutdown. The sample excludes other projects, assets and untracked files. Use the measurement only for this workload.

```sh
MERGEYARD_SAMPLE_REPO=/path/to/Nucleus MERGEYARD_LOAD=1 node --test tests/runner.mjs
```

### Mac upgrade exercise

Build two distinct debug copies with `pnpm ui && bash packaging/macos.sh debug`. Keep the first bundle in a separate location before building the second one. The test copies both into a new temporary home. It requests a drain and opens the second build after the old engine exits.

```sh
export MERGEYARD_OLD_APP=/path/to/old/MergeYard.app
export MERGEYARD_NEXT_APP=/path/to/new/MergeYard.app
node --test tests/mac-update.mjs
MERGEYARD_TEST_VMS=1 node --test tests/mac-update.mjs
```

The second command requires an idle Apple Silicon Mac with capacity for one 8 GiB guest and at least 20 GiB of free disk space. It downloads guest software and prepares two separate VMs. It checks executable names for other active Lima or QEMU instances before starting. If cleanup cannot be verified, the failure names the temporary directory to inspect.

### Packaging

On Mac use `MERGEYARD_SIGN_IDENTITY="Apple Development" bash packaging/dmg.sh` with Xcode tools and Lima installed. On Linux run `bash packaging/linux.sh` after the native release build. Artifacts are under target/release.
