#!/usr/bin/env bash
# Installs or updates MergeYard for the user who runs it. Needs no root.
set -euo pipefail
umask 022

usage() {
  cat <<'TEXT'
Usage: ./install.sh [--desktop | --server [ADDRESS] [--no-local] | --computer]

  --desktop           Use MergeYard on this computer. Adds it to the
                      applications menu, and jobs run here.
  --server            Run the server on this machine, also without a signed-in
                      user. Jobs run here, with the rights of this user, and
                      on computers that you connect to it.
  --server ADDRESS    The same behind HTTPS, as https://mergeyard.example.com.
  --no-local          Jobs run only on the computers that you connect.
  --computer          Only run jobs for a MergeYard server elsewhere.
  --auto-update       With any of the first two: the server looks for a new
                      release every five minutes and installs it when no job
                      is running. --no-auto-update turns that off.

Without an option it updates what is installed. The first time it is --desktop.
TEXT
}
fail() {
  echo "$*" >&2
  exit 1
}

role=''
address=''
here=''
updates=''
for word; do
  case "$role $word" in
    *' --auto-update') updates=1 ;;
    *' --no-auto-update') updates=0 ;;
    ' --desktop' | ' --server' | ' --computer') role=${word#--} ;;
    'server --local') here=1 ;;
    'server --no-local') here=0 ;;
    'server http'*) address=$word ;;
    *' -h' | *' --help') usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done
if [[ -n $address && ! $address =~ ^https://[a-z0-9.-]+(:[0-9]+)?$ ]]; then
  fail 'Give the address as https://mergeyard.example.com, in small letters and without a path.'
fi

cd "$(dirname "$0")"
[[ $(uname -s) == Linux ]] || fail 'This package is for Linux.'
((EUID != 0)) || fail 'Run it as the regular user who will own MergeYard, without sudo.'
sha256sum --check --quiet SHA256SUMS
build=$(./mergeyard version) ||
  fail 'This program does not run here. It needs glibc 2.35 or later and the package for this processor.'
[[ $build =~ ^[A-Za-z0-9.-]+$ ]] || fail 'Unexpected version.'

# A shell from su or sudo does not know where the user's services are.
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$EUID}
user=$(id -un)
linger() {
  [[ $(loginctl show-user "$user" -p Linger --value 2>/dev/null) == yes ]] ||
    loginctl --no-ask-password enable-linger "$user" 2>/dev/null ||
    fail "MergeYard has to run without a signed-in user. Allow it once and start again:
  sudo loginctl enable-linger $user"
  # The user's service manager starts a moment later.
  for _ in {1..50}; do
    if systemctl --user show-environment >/dev/null 2>&1; then return; fi
    sleep 0.1
  done
}

bin="$HOME/.local/bin"
builds="$HOME/.local/lib/mergeyard"
units="$HOME/.config/systemd/user"
settings="$HOME/.config/mergeyard"
share=${XDG_DATA_HOME:-$HOME/.local/share}
if [[ -z $role && ! -e $units/mergeyard.service ]]; then
  [[ -n ${WAYLAND_DISPLAY:-}${DISPLAY:-} ]] || {
    printf 'No desktop found. Choose what this machine is for.\n\n' >&2
    usage >&2
    exit 2
  }
  role=desktop
fi
if [[ $role == server || $role == computer ]]; then linger; fi
systemctl --user show-environment >/dev/null ||
  fail 'The systemd services of this user are not available. Sign in to this computer directly or over SSH, and start again.'

mkdir -p "$bin" "$builds" "$units"
put() {
  local tmp
  tmp=$(mktemp "$(dirname "$3")/.mergeyard.XXXXXX")
  install -m "$1" "$2" "$tmp"
  mv -fT "$tmp" "$3"
}
# Every build keeps its own folder. What runs now goes on with its own files.
mkdir -p "$builds/$build"
if ! cmp -s mergeyard "$builds/$build/mergeyard"; then
  put 755 mergeyard "$builds/$build/mergeyard"
fi
link=$(mktemp -u "$bin/.mergeyard.XXXXXX")
ln -s "$builds/$build/mergeyard" "$link"
mv -fT "$link" "$bin/mergeyard"
put 755 update.sh "$builds/update.sh"
put 644 mergeyard.service "$units/mergeyard.service"
put 644 mergeyard-connect.service "$units/mergeyard-connect.service"
systemctl --user daemon-reload

# Builds that nothing uses any more.
in_use() {
  local program
  for program in /proc/[0-9]*/exe; do
    if [[ $program -ef $1 ]]; then return; fi
  done
  return 1
}
for old in "$builds"/*/; do
  old=${old%/}
  if [[ $old != "$builds/$build" ]] && ! in_use "$old/mergeyard"; then
    rm -f -- "$old/mergeyard"
    rmdir -- "$old" 2>/dev/null || true
  fi
done

# Changes one setting of the server and keeps the others.
set_value() {
  local file="$settings/server.env" tmp
  mkdir -p "$settings"
  tmp=$(mktemp "$settings/.server.XXXXXX")
  if [[ -e $file ]]; then grep -v "^$1=" "$file" >"$tmp" || true; fi
  if [[ -n $2 ]]; then echo "$1=$2" >>"$tmp"; fi
  mv -fT "$tmp" "$file"
}
active() { systemctl --user is-active --quiet "$1"; }
case "$role" in
  desktop)
    set_value MERGEYARD_LOCAL 1
    set_value MERGEYARD_ORIGIN ''
    ;;
  server)
    if [[ -n $address ]]; then set_value MERGEYARD_ORIGIN "$address"; fi
    # A server that is set up again keeps its choice.
    if [[ -n $here ]] || ! grep -qs '^MERGEYARD_LOCAL=' "$settings/server.env"; then
      set_value MERGEYARD_LOCAL "${here:-1}"
    fi
    ;;
esac
if [[ -n $updates ]]; then set_value MERGEYARD_AUTO_UPDATE "$updates"; fi
if [[ $role == desktop || -e $share/applications/mergeyard.desktop ]]; then
  mkdir -p "$share/applications" "$share/icons/hicolor/scalable/apps"
  menu=$(mktemp)
  while IFS= read -r line; do echo "${line//@HOME@/$HOME}"; done <mergeyard.desktop >"$menu"
  put 644 "$menu" "$share/applications/mergeyard.desktop"
  rm -f "$menu"
  put 644 mergeyard.svg "$share/icons/hicolor/scalable/apps/mergeyard.svg"
  update-desktop-database "$share/applications" 2>/dev/null || true
fi

echo "Installed MergeYard $build."
if [[ :$PATH: != *":$bin:"* ]]; then
  echo "This terminal does not find the program yet. Sign in again, or run:"
  echo "  export PATH=\"$bin:\$PATH\""
fi
if active mergeyard-connect.service; then
  echo 'This computer still works with the earlier version. When it has no jobs, run:'
  echo '  systemctl --user restart mergeyard-connect'
fi
if [[ $role == computer ]]; then
  if ! active mergeyard-connect.service; then
    echo 'Next, sign in with “claude” once. Then choose Computers → Connect computer in MergeYard and run its command here.'
  fi
  exit 0
fi
if [[ -z $role ]] && ! systemctl --user is-enabled --quiet mergeyard.service; then exit 0; fi

if active mergeyard.service; then
  echo 'The server still runs with the earlier version and settings. In MergeYard choose Health → Stop after active jobs, then run:'
  echo '  systemctl --user start mergeyard'
  systemctl --user enable --quiet mergeyard.service
  exit 0
fi
systemctl --user enable --quiet mergeyard.service
systemctl --user restart mergeyard.service
ready=''
for _ in {1..100}; do
  if "$bin/mergeyard" pair >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.1
done
[[ -n $ready ]] || fail 'MergeYard did not start. See: journalctl --user -u mergeyard'
if [[ -e $share/applications/mergeyard.desktop && $role != server ]]; then
  echo 'MergeYard is in the applications menu. “mergeyard open” opens it as well.'
  if [[ $role == desktop && -n ${WAYLAND_DISPLAY:-}${DISPLAY:-} ]]; then
    "$bin/mergeyard" open || true
  fi
else
  "$bin/mergeyard" pair
fi
