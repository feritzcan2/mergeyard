#!/bin/bash
set -euo pipefail
root=$(cd "$1" && pwd)
export CARGO_TARGET_DIR="${2:-$root/target}"
(
  cd "$root"
  cargo build --locked -p termloop-server
  cargo test --locked -p termloop-server slack::tests::whole
  cargo test --locked -p termloop-core -- step_trials workflow_pull_request outside_action
)
node tests/reference.mjs "$CARGO_TARGET_DIR/debug/termloop-server"
