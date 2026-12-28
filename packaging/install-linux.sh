#!/usr/bin/env bash
# Installs or updates MergeYard for the user who runs it. Only Docker needs root,
# and it is installed only if somebody asks for it.
set -euo pipefail
umask 022

usage() {
  cat <<'TEXT'
Usage: ./install.sh [--desktop | --server [ADDRESS] [--no-local] | --computer]
                    [--docker]

  --desktop           Use MergeYard on this computer. Adds it to the
                      applications menu, and jobs run here.
  --server            Run the server on this machine, also without a signed-in
                      user. Jobs run here, with the rights of this user, and
                      on computers that you connect to it.
  --server ADDRESS    The same behind HTTPS, as https://mergeyard.example.com.
  --no-local          Jobs run only on the computers that you connect.
  --computer          Only run jobs for a MergeYard server elsewhere.
  --docker            Jobs can run in containers here. Installs Docker with sudo
                      if it is missing, and lets this user use it, which is as
                      much as root can do. In a terminal, a new installation
                      asks for it.
  --auto-update       The server looks for a new release every five minutes and
                      installs it when no job is running. --no-auto-update
                      turns that off. On an installed server, either one alone
                      changes only this setting.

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
docker=''
for word; do
  case "$role $word" in
    'computer --auto-update' | 'computer --no-auto-update') usage >&2; exit 2 ;;
    *' --auto-update') [[ -z $updates && $word == --auto-update ]] || { usage >&2; exit 2; }; updates=1 ;;
    *' --no-auto-update') [[ -z $updates && $word == --no-auto-update ]] || { usage >&2; exit 2; }; updates=0 ;;
    *' --docker') docker=1 ;;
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

if [[ $role == computer && -n $updates ]]; then
  fail 'Automatic updates are only for a server so far.'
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
# An automatic update and this installer exclude each other. The keeper exists
# for as long as an update has not ended.
exec 9>>"$builds/install.lock"
if ! flock --wait 60 9 || [[ -L $builds/keeper ]]; then
  fail 'An update is being finished. Try again in a minute.'
fi
fresh=1
if [[ -e $HOME/.local/share/mergeyard/mergeyard.db || -e $settings/server.env ]]; then fresh=''; fi
# Changes one setting of the server and keeps the others.
set_value() {
  local file="$settings/server.env" tmp
  mkdir -p "$settings"
  tmp=$(mktemp "$settings/.server.XXXXXX")
  # grep answers 1 if no other setting is left.
  if [[ -e $file ]]; then grep -v "^$1=" "$file" >"$tmp" || (($? == 1)); fi
  if [[ -n $2 ]]; then echo "$1=$2" >>"$tmp"; fi
  mv -fT "$tmp" "$file"
}

# Docker, for jobs in containers. What it needs from a person comes last.
gid() { getent group docker | cut -d: -f3; }
has_group() { [[ -n $(gid) && " $(id -G "$user") " == *" $(gid) "* ]]; }
docker_works() {
  { docker version || { has_group && sudo -n docker version; }; } >/dev/null 2>&1 &&
    docker buildx version >/dev/null 2>&1
}
set_up_docker() {
  local script
  if ! command -v docker >/dev/null; then
    command -v curl >/dev/null || { echo 'Installing Docker needs curl.' >&2; return 1; }
    script=$(mktemp)
    # Docker's own script knows the package sources of the usual systems.
    if ! curl -fsSL --retry 3 https://get.docker.com -o "$script" ||
      ! sudo sh "$script" </dev/null; then
      rm -f "$script"
      echo 'Docker could not be installed. Install it as https://docs.docker.com/engine/install describes.' >&2
      return 1
    fi
    rm -f "$script"
  fi
  if ! docker buildx version >/dev/null 2>&1; then
    echo 'Docker has no Buildx here. Install its package, such as docker-buildx or docker-buildx-plugin.' >&2
    return 1
  fi
  if ! docker version >/dev/null 2>&1; then
    sudo systemctl enable --now docker || return 1
    if [[ -n $(gid) ]] && ! has_group; then sudo usermod -aG docker "$user" || return 1; fi
  fi
}
# The services of a user keep the groups from when their manager started.
docker_note() {
  local status=$? manager
  manager=$(systemctl show "user@$EUID" -p MainPID --value 2>/dev/null) || true
  if ((status)) || ! has_group ||
    grep -qE "^Groups:.*[[:space:]]$(gid)([[:space:]]|\$)" "/proc/$manager/status" 2>/dev/null; then return; fi
  echo 'MergeYard can use Docker after a restart of this computer.'
  if [[ -z ${WAYLAND_DISPLAY:-}${DISPLAY:-} ]]; then
    echo 'Without a restart, run this when no job is running. It restarts all services of this user:'
    echo "  sudo systemctl restart user@$EUID"
  fi
}
jobs_here() {
  case "$role" in
    desktop | computer) true ;;
    server) [[ $here == 1 || (-z $here && -n $fresh) ]] || { [[ -z $here ]] && grep -qsx MERGEYARD_LOCAL=1 "$settings/server.env"; } ;;
    *) false ;;
  esac
}
if [[ -n $docker ]]; then
  # The lock is not for what this starts.
  set_up_docker 9>&- || fail 'Nothing of MergeYard was changed.'
  trap docker_note EXIT
elif [[ -t 0 && -t 1 ]] && jobs_here && ! docker_works; then
  echo 'Projects can run their jobs in containers here. That needs Docker, and this user has to be allowed to use it.'
  echo 'Whoever may use Docker can do on this computer what root can do.'
  read -rp 'Set up Docker now, with sudo? [y/N] ' answer || answer=''
  if [[ $answer == [yY]* ]]; then
    if set_up_docker 9>&-; then trap docker_note EXIT; else echo 'MergeYard is installed without it. Try again later with ./install.sh --docker.' >&2; fi
  fi
fi

# Only the setting. The installed version stays, which can be newer than this one.
if [[ -z $role && -n $updates && -e $bin/mergeyard && -e $units/mergeyard.service ]]; then
  set_value MERGEYARD_AUTO_UPDATE "$updates"
  if ((updates)); then echo 'Automatic updates are on.'; else echo 'Automatic updates are off.'; fi
  installed=$("$bin/mergeyard" version)
  if [[ $installed != "$build" ]]; then
    echo "MergeYard $installed stays installed. To install $build, run ./install.sh without options."
  fi
  exit 0
fi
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

active() { systemctl --user is-active --quiet "$1"; }
case "$role" in
  desktop)
    set_value MERGEYARD_LOCAL 1
    set_value MERGEYARD_ORIGIN ''
    ;;
  server)
    if [[ -n $address ]]; then set_value MERGEYARD_ORIGIN "$address"; fi
    # Only a new server runs jobs without being asked. The others keep their choice.
    if [[ -z $here && -n $fresh ]]; then here=1; fi
    if [[ -n $here ]]; then set_value MERGEYARD_LOCAL "$here"; fi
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

# What starts from here on must not keep the lock.
exec 9>&-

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
  if timeout 5 "$bin/mergeyard" pair >/dev/null 2>&1; then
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
