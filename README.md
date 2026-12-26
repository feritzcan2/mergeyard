# MergeYard

MergeYard runs user-defined workflows for pull requests and merged commits. The Mac app and Linux service share a React dashboard. Each installation starts empty. Installing an update keeps that installation's data.

## Mac preview

Use an Apple Silicon Mac. Open MergeYard.dmg, copy MergeYard to Applications and launch the copy. The current development signature is for local testing. Public distribution still needs Developer ID signing and notarization.

The app starts a separate engine. Closing the window keeps the engine running. In Health, choose **Stop after active jobs** before updating. Once the engine exits, close the app and open the new copy. Each build keeps its engine and Lima tools under ~/Library/Application Support/MergeYard/runtime. An older build can continue using its files while jobs finish.

## Linux preview

Use a regular systemd user on Linux with glibc 2.35 or later. ARM64 has been tested on Ubuntu 24.04. The x86_64 package is cross-compiled. Linux VM jobs still require independent validation with KVM, QEMU and Lima. Use the dashboard and read-only review for this preview.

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

1. Configure a read-only GitHub token and a model in Connections. Local credential files are readable by the service account. Use a separate Slack app for each installation.
2. Add the repository under Projects and open its Workflow. Describe the trigger, steps and Yes/No destinations in Assistant. Select **Discuss this step** to focus a request. You can refine an unsaved workflow over several messages. Each message goes to your configured model. Names, the selected step and pending suggestions are resolved locally. Keep credentials out of messages.
3. Choose **Review change** to inspect and confirm the full proposal. Shared Agent and saved step changes reach every linked workflow. Running jobs keep their original definitions. A pending suggestion stays available on that device for 30 minutes of inactivity or until the service restarts.
4. Ask Assistant to try a step on a specific PR. Trials never advance the workflow or publish results. Commands run repository code in a VM. Use trusted repositories only. Docker jobs have root-equivalent access inside the VM.
5. Enable monitoring in Projects. The first successful scan records current PR commits without launching jobs. The same applies after monitoring resumes. New commits trigger the saved workflow.
6. Keep publication off during testing. Only one installation should publish to a repository. Publishing requires a separate GitHub write token and explicit permission.

## Build and verification

Use Rust stable, Node and pnpm 10.14.0. Run commands from the repository root.

```sh
export CARGO_TARGET_DIR="$PWD/target"
pnpm install --frozen-lockfile
pnpm check
pnpm test
node --test tests/browser.mjs tests/tabs.mjs
pnpm build
```

On Mac use `MERGEYARD_SIGN_IDENTITY="Apple Development" bash packaging/dmg.sh` with Xcode tools and Lima installed. On Linux run `bash packaging/linux.sh` after the native release build. Artifacts are under target/release. See docs/progress.md for verification scope.
