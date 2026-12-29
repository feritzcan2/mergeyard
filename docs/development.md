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

`node --test tests/mac-auto-update.mjs` uses those same two debug bundles to make a real DMG and serve it from a local release server. Use distinct build names, for example `MERGEYARD_BUILD=0.1.0-old-20261228000000` and `MERGEYARD_BUILD=0.1.0-next-20261228000100`, when running `packaging/macos.sh`. Keep the first app before building the second. Both bundles must contain the automatic updater from this checkout.

Both Mac update tests use `MERGEYARD_TEST_DIR` for temporary apps, images and homes, defaulting to `/tmp/my-tests`. Choose a short absolute path on a disk with room for several bundles; Unix sockets limit the path length. The tests remove their homes and images afterward. Remove your two fixture bundles when finished.

The debug-only `MERGEYARD_TEST_UPDATE=1` enables updates for these fixtures, shortens polling/startup time, and permits a loopback HTTP manifest package URL. It also keeps the fixture WebView active behind other windows on macOS 14+. Set `MERGEYARD_TEST_SCENARIO=open` to run just the open-window case. The suite covers running work, open and closed windows, a newer window with an older engine, conflicting runtimes, startup crash/hang, loss of the keeper, missing manifests, wrong digests and manual replacement after a read-only app folder. It uses the connected-computer fixture, not a signed-in coding agent.

## Packages

Packages are written to `target/release`, or to `release` in `CARGO_TARGET_DIR`.

`bash packaging/dmg.sh` builds the Mac app as `MergeYard.dmg` on an Apple Silicon Mac, after `pnpm install --frozen-lockfile`. It needs the Xcode tools, Rust stable with the target `aarch64-unknown-linux-gnu`, Zig and `cargo-zigbuild`. Without a certificate it uses an ad hoc signature, which does not establish a publisher identity. Set `MERGEYARD_SIGN_IDENTITY="Apple Development"` to use yours. For an app that opens on every Mac, set it to `"Developer ID Application"` and set `MERGEYARD_NOTARY_PROFILE` to the name under which `xcrun notarytool store-credentials` has saved your Apple sign-in. Apple then checks the app and the image, which takes some minutes.

`bash packaging/linux.sh x86_64` and `bash packaging/linux.sh aarch64` build the Linux archives from the current checkout. On a Mac this needs Zig and `cargo install --locked cargo-zigbuild --root target/linux-tools`. On Linux it needs a C compiler and works for the machine's own processor. Where the program would need a newer glibc than 2.35, as on Debian 13, it also needs Zig and `cargo-zigbuild`.

`powershell -File packaging/windows.ps1 -Linux FILE` builds the Windows package on x64 Windows with Rust for MSVC, after `pnpm install --frozen-lockfile`: `MergeYard-Setup.exe`, the ZIP that updates download and the manifest `MergeYard.windows.json`, in `windows` of the profile's folder. `FILE` is MergeYard for Linux, from the Linux archive of the same commit or from `bash packaging/linux.sh x86_64`, which jobs in containers run. `-Profile debug` builds a test package. The installer is not signed.

`node tests/computer-smoke.mjs PROGRAM` tries a connected computer against a fake server, on every system. With Docker and `MERGEYARD_LINUX_PROGRAM` it also runs a job in a container. On Windows, `node tests/windows-install.mjs FOLDER` installs the package of `FOLDER` for the current user into a temporary place and removes it again. `node tests/windows-update.mjs FOLDER` installs `A-Setup.exe` and serves two newer debug packages as `b` and `c` (their `.zip` and `.json`, built with `-Url http://127.0.0.1:8765/b.zip` and `/c.zip` and distinct `MERGEYARD_BUILD`s) from a local release server. It checks that the app moves to `b` with its data, and that it stays with `b` when `c` ends at once on start.

`tests/container.test.mjs` runs jobs in real containers, with MergeYard for Linux inside. It needs a running Docker, and on a Mac also `bash packaging/linux.sh aarch64 debug` after each change to `src/computers`. Without them it is skipped. `MERGEYARD_LINUX_PROGRAM` names another program for the containers.

`bash tests/linux-smoke.sh` installs the archive on a clean virtual machine from [Lima](https://lima-vm.io) and tries the one-line installer, every role, an update and a restart of the machine.

## Documentation test

`node --test tests/docs.test.mjs` is part of `pnpm test`. It fails when a link between the pages is broken, or when a name in bold is no longer in the app. Write names of buttons, pages and settings in bold exactly as the app shows them. If a bold name is not one of the app, add it to the list in the test.

## Website

`site/` builds the public website from its own pages and the guides in `docs/`. It has its own dependencies.

```sh
cd site
pnpm install --ignore-workspace --frozen-lockfile
SITE_URL=https://yard.termloop.ai pnpm build
```

The result in `site/dist` is static. `npx wrangler deploy` in `site` publishes it to Cloudflare, with a sign-in that may write Workers. Nothing publishes it automatically, so build it from committed guides. A new guide has to be added to a group in `site/build.mjs`.

## Pull requests and releases

`.github/workflows/linux.yml` runs the checks and the tests, and builds the Linux packages for x86_64 and ARM for every pull request. A push to `master` does the same and then publishes both as a release, named after the version in `Cargo.toml` and the number of the run. The release also has `packaging/get-linux.sh` as `install.sh`, which installs the package of that same release. `MERGEYARD_RELEASES` gives it another folder with an archive and its `SHA256SUMS`. A push to `development` starts nothing.

The workflow runs on a self-hosted runner with the label `mergeyard-linux`. The runner needs Rust stable from `rustup` with `rustfmt` and `clippy`, a C compiler, Zig, `cargo-zigbuild`, `gh` and `sqlite3`. The repository is public, so pull requests from outside have to wait for approval before they run there.

`.github/workflows/mac.yml` then adds `MergeYard.dmg` to that release. It runs on an Apple Silicon Mac with the label `mergeyard-mac`, which needs the Xcode tools, Rust stable with the target `aarch64-unknown-linux-gnu`, Zig, `cargo-zigbuild` and `gh`. Its keychain holds a Developer ID Application certificate and a `notarytool` profile named `mergeyard`. While that Mac is off, the release stays without the app, and GitHub waits up to a day for it. **Run workflow** builds the app without a release. GitHub takes this workflow from the default branch.

`.github/workflows/windows.yml` tests every pull request on a Windows runner of GitHub. After the Linux workflow has published a release, it also adds `MergeYard-Setup.exe`, the ZIP for updates and, last, `MergeYard.windows.json`. That runner cannot run Linux containers, so test those with Docker Desktop on Windows.

## How the Mac app updates

Each build of the Mac app keeps its engine under `~/Library/Application Support/MergeYard/runtime`, so an older build can continue with its files while jobs finish. The Linux installer does the same under `~/.local/lib/mergeyard`.

Installed release apps automatically check every five minutes. Turn this off with **MergeYard → Automatically Install Updates**. Development builds and standalone engines do not enable updates. Linux remains opt-in. Whoever can publish an accepted release can execute programs on the Mac. A signed installation accepts only valid Apple signatures from the same Team ID, checked before any downloaded program runs. An ad hoc installation may upgrade to an ad hoc or signed app; after a signed app is installed, updates cannot go back to ad hoc or another team.

The Mac workflow uploads the DMG and its checksum before publishing `MergeYard.mac.json`, which names the exact build, architecture, digest and a release-specific package URL. A release without that manifest is quietly ignored. Linux's `SHA256SUMS` is unchanged.

The engine waits for running work and five quiet minutes, rehearses the new database on a copy, saves the current database, and changes `runtime/current`. The old engine then becomes the keeper, which starts and watches the candidate. Before acceptance, failure restores the earlier engine and database. A keeper failure stops an uncommitted candidate; opening the app recovers the journal. After a power loss, recovery happens when the user next opens the app. No login item or launchd job is installed. Once the new engine accepts work, its data is never rolled back automatically.

Only afterward does it try once to replace the native app with an atomic bundle exchange. A failed replacement leaves the updated engine running and shows manual installation instructions. Opening a manually replaced app at the engine's build or newer clears that notice. The open window stays open, including its drafts; the next launch uses the new window. When a newer window opens while an earlier engine still runs, its title says so and how to change to the new one at once. A matching runtime prepared by that window can be adopted by the updater.

The exchanged older bundle stays beside the app under `.mergeyard-<build>.app` while a process runs from it. At engine startup and update checks, unused bundles with those exact reserved names are removed. A successful app replacement also releases the runtime's full bundle copy once nothing runs from it; the separate runtime engine remains available for recovery.

macOS may deny app replacement or request App Management, Keychain or other permissions when code changes. A successfully started staged window does not prove permission continuity or notarization. The updater never removes quarantine attributes or changes macOS privacy settings. Release packaging supports Developer ID signing and notarization; local ad hoc tests do not establish how a signed release behaves on a clean account.

## How the Windows app updates

The Windows app works like the Mac app. Each build keeps its engine under `%LOCALAPPDATA%\MergeYard\runtime`, and `runtime\current` names the one that runs. Installed release apps check `MergeYard.windows.json` of the latest release every five minutes, unless **Install updates automatically** is off in the app's menu. A development build never updates. The manifest names the build, its digest and the ZIP in its own release. The Windows workflow adds it to the release that the Linux workflow published from `master`, after the installer and the ZIP. Whoever can publish an accepted release can run programs on the computer, because the package is not signed.

The engine waits for running work and five quiet minutes, rehearses the new database on a copy, saves the current one and changes `runtime\current`. The earlier engine stays as the keeper, starts the new one and watches it. When the new engine ends or does not accept work in time, the keeper puts the earlier engine and database back and tries that build no more. A connector that runs for the app restarts with the new engine once it has no job. Once the new engine accepts work, its data is never rolled back.

Then the engine replaces the programs in the installation folder, all of them or none, and tells the app, which starts its successor and ends. A program that Windows keeps open is renamed to `.old` first and removed at the next start. If the replacement fails, the new engine still runs, and the next update or the installer tries again. **Settings → Apps** removes the app, its sign-in entry and its programs, and keeps the data.
