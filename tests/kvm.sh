#!/usr/bin/env bash
# Opt-in P07 smoke test for an isolated, memory-limited Linux test host.
# Uses only the debug test executable and a dedicated, pre-created 2 GiB probe.
set -euo pipefail
test "$(uname -s)" = Linux
test -r /dev/kvm && test -w /dev/kvm || { echo "KVM access is required." >&2; exit 2; }
export LIMA_HOME="$PWD/target/lima"
export CARGO_TARGET_DIR="$PWD/target"
if ! test -f "$LIMA_HOME/probe/lima.yaml"; then
  echo "First create a dedicated probe in this checkout:" >&2
  echo 'LIMA_HOME="$PWD/target/lima" limactl create --name=probe --plain --vm-type=qemu --tty=false --cpus=2 --memory=2 --disk=20 template:ubuntu-24.04' >&2
  exit 2
fi
test "$(realpath "$LIMA_HOME/probe")" = "$(pwd -P)/target/lima/probe" || {
  echo "Use a probe directory in this checkout, without symbolic links." >&2
  exit 2
}
exec 9>"$LIMA_HOME/.mergeyard-test.lock"
flock -n 9 || { echo "Another test owns this probe." >&2; exit 2; }
limactl --version
test "$(limactl list --format '{{.Status}}' probe)" = Stopped || {
  echo "The probe must be stopped before this test." >&2
  exit 2
}
if [[ -z "${MERGEYARD_KVM_TEST:-}" ]]; then
  pnpm ui
  cargo build --locked
  MERGEYARD_KVM_TEST=$(
    cargo test --no-run --locked --message-format=json |
      python3 -c 'import json,sys
outputs = [msg["executable"] for msg in map(json.loads, sys.stdin)
           if msg.get("executable") and msg["profile"]["test"] and msg["target"]["name"] == "mergeyard"]
assert len(outputs) == 1
print(outputs[0])'
  )
fi
test -x "$MERGEYARD_KVM_TEST"
test -x "$CARGO_TARGET_DIR/debug/mergeyard"
export MERGEYARD_KVM_TEST
# The final assertion must observe the engine's own shutdown. On failure,
# clean up only the stopped-at-entry fixture, without hiding the failure.
cleanup_probe() {
  if [[ "$(limactl list --format '{{.Status}}' probe)" == Running ]]; then
    limactl stop probe
  fi
}
trap cleanup_probe EXIT
node --test tests/runner.mjs
test "$(limactl list --format '{{.Status}}' probe)" = Stopped
