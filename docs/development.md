# Build and test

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

The browser tests use the installed Chrome. `tests/computers.test.mjs` and `tests/flow.test.mjs` run the installed Claude Code against a local model, without a sign-in. `tests/codex.test.mjs` does the same with the installed Codex. They are skipped where it is missing.

## Add another agent

Each agent has one file in `src/computers/agents/`. It starts the program for one turn, continues its conversation in the next one, turns its output into the events of `Progress`, recognizes a missing sign-in and removes the conversation with the job. Where the program can list its models, it reports them too. Add it to `PROGRAMS`, `run`, `models` and `forget` in `src/computers/agents.rs`, to `Provider` and `fill` in `src/agents.rs`, and to `ui/model.ts` and `ui/ProviderMark.tsx`. The rest of the server does not change.

A computer says in its answer to `Check` which agents it has. The server never sends an agent to a program that did not name it, and still gives an earlier program Claude Code with `Op::Claude`.

## Mac window test

On an Apple Silicon Mac with the Mac shell dependencies already cached, run both versions of the same Assistant scenario after the debug build.

```sh
MERGEYARD_TEST_WEBVIEW=1 node --test tests/identity-browser.mjs
```

This compares Chromium with a temporary ad-hoc signed debug copy of the Mac window. The test copy injects the browser driver and reports its result through a navigation handler. Both windows use isolated test data and local GitHub and model responses.

## Mac upgrade test

Build two distinct debug copies with `pnpm ui && bash packaging/macos.sh debug`. Keep the first bundle in a separate location before building the second one. The test copies both into a new temporary home. It requests a drain and opens the second build after the old engine exits.

```sh
export MERGEYARD_OLD_APP=/path/to/old/MergeYard.app
export MERGEYARD_NEXT_APP=/path/to/new/MergeYard.app
node --test tests/mac-update.mjs
```

## Packages

Packages are written to `target/release`, or to `release` in `CARGO_TARGET_DIR`.

`bash packaging/dmg.sh` builds the Mac app on an Apple Silicon Mac with the Xcode tools. Without a certificate the signature is only good for this Mac. Set `MERGEYARD_SIGN_IDENTITY="Apple Development"` to use yours. Public distribution still needs Developer ID signing and notarization.

`bash packaging/linux.sh x86_64` and `bash packaging/linux.sh aarch64` build the Linux archives from the current checkout. On a Mac this needs Zig and `cargo install --locked cargo-zigbuild --root target/linux-tools`. On Linux it needs a C compiler and works for the machine's own processor. Where the program would need a newer glibc than 2.35, as on Debian 13, it also needs Zig and `cargo-zigbuild`.

`tests/container.test.mjs` runs jobs in real containers, with MergeYard for Linux inside. It needs a running Docker, and on a Mac also `bash packaging/linux.sh aarch64 debug` after each change to `src/computers`. Without them it is skipped. `MERGEYARD_LINUX_PROGRAM` names another program for the containers.

`bash tests/linux-smoke.sh` installs the archive on a clean virtual machine from [Lima](https://lima-vm.io) and tries every role, an update and a restart of the machine.

## Pull requests and releases

`.github/workflows/linux.yml` runs the checks and the tests, and builds the Linux package for every pull request. A push to `master` does the same and then publishes the package as a release, named after the version in `Cargo.toml` and the number of the run. A push to `development` starts nothing.

The workflow runs on a self-hosted runner with the label `mergeyard-linux`. The runner needs Rust stable with `rustfmt` and `clippy`, a C compiler, Zig, `cargo-zigbuild`, `gh` and `sqlite3`. The repository is public, so pull requests from outside have to wait for approval before they run there.

`.github/workflows/mac.yml` then adds `MergeYard.dmg` to that release. It runs on an Apple Silicon Mac with the label `mergeyard-mac`, which needs the Xcode tools, Rust stable with the target `aarch64-unknown-linux-gnu`, Zig, `cargo-zigbuild` and `gh`. While that Mac is off, the release stays without the app, and GitHub waits up to a day for it. **Run workflow** builds the app without a release. GitHub takes this workflow from the default branch.

## How the Mac app updates

Each build of the Mac app keeps its engine under `~/Library/Application Support/MergeYard/runtime`, so an older build can continue with its files while jobs finish. The Linux installer does the same under `~/.local/lib/mergeyard`.
