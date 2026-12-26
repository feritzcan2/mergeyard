#!/bin/bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
rev=9a9cacdf09983d7e58d5b47e525a0a26ceea7e84
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export CARGO_TARGET_DIR="${2:-$root/target}"
git -C "$1" archive "$rev" | tar -xf - -C "$root"
cd "$root"
# An unsupported script fixture must fail the evidence run, not skip it.
sed -i.bak 's/let mut house = Self::empty().await?;/let mut house = Self::empty().await.expect("missing agent fixture");/' apps/server/src/app/slack/tests/whole.rs
grep -q 'expect("missing agent fixture")' apps/server/src/app/slack/tests/whole.rs
cargo build --locked -p termloop-server
cargo test --locked -p termloop-server slack::tests::whole | tee slack.log
grep -q '^test result: ok. 5 passed; 0 failed;' slack.log
cargo test --locked -p termloop-core -- step_trials workflow_pull_request outside_action | tee core.log
grep -q '^test result: ok. 110 passed; 0 failed;' core.log
node "$here/reference.mjs" "$CARGO_TARGET_DIR/debug/termloop-server"
printf '%s %s Slack 5, core 110, connection 1\n' "$(date -u +%F)" "$rev"
