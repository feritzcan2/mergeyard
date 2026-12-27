#!/usr/bin/env bash
# Brings this installation to the newest release. A server with automatic
# updates runs it: “check” every five minutes, which also fetches the release,
# and “apply” when it has nothing to do.
set -euo pipefail
umask 022

releases=${MERGEYARD_RELEASES:-https://github.com/feritzcan2/mergeyard/releases/latest/download}
data=${MERGEYARD_HOME:-$HOME/.local/share/mergeyard}
program="$HOME/.local/bin/mergeyard"
builds="$HOME/.local/lib/mergeyard"
work="$HOME/.cache/mergeyard-update"
name="mergeyard-linux-$(uname -m)"
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$EUID}
mkdir -p "$work"
cd "$work"

# Prints the version that is ready. Nothing if it did not work here before.
check() {
  local sums
  sums=$(curl -fsSL --max-time 30 "$releases/SHA256SUMS")
  if [[ $sums != "$(cat SHA256SUMS 2>/dev/null)" ]]; then
    rm -rf SHA256SUMS next
    mkdir next
    curl -fsSL --max-time 600 -o "next/$name.tar.gz" "$releases/$name.tar.gz"
    (cd next && sha256sum --check --strict --quiet --ignore-missing <<<"$sums" >&2)
    tar -xzf "next/$name.tar.gz" -C next
    rm "next/$name.tar.gz"
    echo "$sums" >SHA256SUMS
  fi
  local version
  version=$("next/$name/mergeyard" version)
  if [[ $version != "$(cat failed 2>/dev/null)" ]]; then echo "$version"; fi
}

works() {
  sleep 3
  systemctl --user is-active --quiet mergeyard &&
    timeout 10 "$program" pair >/dev/null
}
apply() {
  local next earlier
  next=$("next/$name/mergeyard" version)
  earlier=$("$program" version)
  rm -rf earlier
  mkdir -m 700 earlier
  cp "$program" earlier/mergeyard
  # Whatever happens from here on, the server comes back.
  trap 'systemctl --user start mergeyard' EXIT
  systemctl --user stop mergeyard
  cp -p "$data"/mergeyard.db* earlier/
  # It shows a sign-in code at the end, which does not belong in the log.
  if (cd "next/$name" && ./install.sh >/dev/null) && works; then
    rm -rf earlier
    echo "Updated from $earlier to $next."
    return
  fi
  echo "$next does not work here. Going back to $earlier." >&2
  echo "$next" >failed
  systemctl --user stop mergeyard || true
  systemctl --user reset-failed mergeyard || true
  rm -f "$data"/mergeyard.db*
  cp -p earlier/mergeyard.db* "$data/"
  mkdir -p "$builds/$earlier"
  install -m 755 earlier/mergeyard "$builds/$earlier/mergeyard"
  ln -sfn "$builds/$earlier/mergeyard" "$program"
  rm -rf earlier
}

case "${1:-}" in
  check) check ;;
  apply) apply ;;
  *) echo 'Usage: update.sh check | apply' >&2; exit 2 ;;
esac
