#!/bin/bash
set -euo pipefail
export LIMA_HOME="${MERGEYARD_PROBE_DIR:-$PWD/target/lima}"
mkdir -p "$LIMA_HOME"
case "$(uname)" in
  Darwin) driver=vz; test "$(sysctl -n kern.hv_support)" = 1 ;;
  Linux) driver=qemu; if ! test -r /dev/kvm || ! test -w /dev/kvm; then echo "KVM unavailable. Command jobs disabled." >&2; exit 2; fi ;;
  *) exit 2 ;;
esac
name=probe
trap 'limactl stop "$name" >/dev/null 2>&1 || true' EXIT
if test -f "$LIMA_HOME/$name/lima.yaml"; then
  limactl start --tty=false "$name"
else
  limactl start --name="$name" --plain --vm-type="$driver" --tty=false --cpus=2 --memory=2 --disk=20 template:ubuntu-24.04
fi
limactl shell --workdir / "$name" bash -ec 'test -f /sys/fs/cgroup/cgroup.controllers; test -z "$(findmnt -nt virtiofs,9p)"; uname -ms; cat /etc/os-release | head -2'
