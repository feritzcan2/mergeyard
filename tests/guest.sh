#!/bin/bash
set -euo pipefail
export LIMA_HOME="${MERGEYARD_PROBE_DIR:-$PWD/target/lima}"
test "$LIMA_HOME" = "$PWD/target/lima"
test ! -L "$PWD/target" && test ! -L "$LIMA_HOME" && test ! -L "$LIMA_HOME/probe" || {
  echo "Use a probe directory in this checkout, without symbolic links." >&2
  exit 2
}
mkdir -p "$LIMA_HOME"
case "$(uname)" in
  Darwin) driver=vz; test "$(sysctl -n kern.hv_support)" = 1 ;;
  Linux) driver=qemu; if ! test -r /dev/kvm || ! test -w /dev/kvm; then echo "KVM unavailable. Command jobs disabled." >&2; exit 2; fi ;;
  *) exit 2 ;;
esac
name=probe
lock="$LIMA_HOME/.probe-in-use"
mkdir "$lock" || { echo "Probe locked. After a forced exit, verify there is no active test and the VM is stopped before removing $lock." >&2; exit 2; }
started=0
cleanup_probe() {
  local result=0
  if test "$started" = 1 && [[ "$(limactl list --format '{{.Status}}' "$name")" = Running ]]; then
    limactl stop "$name" || result=$?
  fi
  rmdir "$lock"
  return "$result"
}
trap cleanup_probe EXIT
if test -d "$LIMA_HOME/$name"; then
  node --input-type=module -e 'import { verifyProbe } from "./tests/probe.mjs"; verifyProbe()'
  started=1
  limactl start --tty=false "$name"
else
  started=1
  limactl start --name="$name" --plain --vm-type="$driver" --tty=false --cpus=4 --memory=8 --disk=20 template:ubuntu-24.04
fi
limactl shell --workdir / "$name" bash -ec 'test -f /sys/fs/cgroup/cgroup.controllers; test -z "$(findmnt -nt virtiofs,9p)"; uname -ms; cat /etc/os-release | head -2'
