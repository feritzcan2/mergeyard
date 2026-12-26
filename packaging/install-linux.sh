#!/usr/bin/env bash
# Install as the regular user that will own this instance.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
[[ $(uname -s) == Linux && $EUID -ne 0 ]] || { echo 'Run as a regular Linux user.' >&2; exit 1; }
sha256sum --check SHA256SUMS
systemctl --user show-environment >/dev/null
if [[ $(loginctl show-user "$(id -u)" -p Linger --value) != yes ]]; then
  echo 'Enable persistent user services first with loginctl enable-linger "$USER".' >&2
  exit 1
fi
if [[ ! -r /dev/kvm || ! -w /dev/kvm ]] || ! command -v limactl >/dev/null; then
  echo 'Dashboard only. Command jobs need Lima, QEMU and access to /dev/kvm.' >&2
fi
bin="$HOME/.local/bin"
units="$HOME/.config/systemd/user"
mkdir -p "$bin" "$units"
for path in "$bin/mergeyard" "$units/mergeyard.service"; do
  [[ ! -L "$path" && ( ! -e "$path" || -f "$path" ) ]] || exit 1
done
# Atomic replacement lets the existing engine finish on its current binary.
tmp=$(mktemp "$bin/.mergeyard.XXXXXX")
install -m 700 mergeyard "$tmp"
mv -T "$tmp" "$bin/mergeyard"
tmp=$(mktemp "$units/.mergeyard.XXXXXX")
install -m 600 mergeyard.service "$tmp"
mv -T "$tmp" "$units/mergeyard.service"
systemctl --user daemon-reload
systemctl --user enable mergeyard.service
if systemctl --user is-active --quiet mergeyard.service; then
  echo 'Installed. Existing service left running. Restart after jobs finish.'
else
  systemctl --user start mergeyard.service
  for attempt in {1..100}; do
    if "$bin/mergeyard" pair >/dev/null 2>&1; then
      echo 'Ready. Run ~/.local/bin/mergeyard pair for local admin access.'
      exit 0
    fi
    sleep 0.1
  done
  echo 'Check journalctl --user -u mergeyard.service.' >&2
  exit 1
fi
