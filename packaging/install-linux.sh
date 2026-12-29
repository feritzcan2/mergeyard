#!/usr/bin/env bash
# Installs or updates MergeYard for the user who runs it. Only Docker needs root,
# and it is installed only if somebody asks for it.
set -euo pipefail
umask 022

# How to run this again. The one-line installer keeps no copy of it.
again=${MERGEYARD_INSTALLER:-./install.sh}
usage() {
  echo "Usage: $again [OPTIONS]"
  cat <<'TEXT'

  install.sh [--desktop | --server [ADDRESS] [--no-local] | --computer]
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

Without an option it updates what is installed. The first time it is --desktop,
and without a desktop it asks what the machine is for.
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
  manager_ready || true
}
manager_ready() {
  for _ in {1..100}; do
    if systemctl --user show-environment >/dev/null 2>&1; then return; fi
    sleep 0.1
  done
  return 1
}

bin="$HOME/.local/bin"
builds="$HOME/.local/lib/mergeyard"
units="$HOME/.config/systemd/user"
settings="$HOME/.config/mergeyard"
share=${XDG_DATA_HOME:-$HOME/.local/share}
terminal() { [[ -t 0 && -t 1 ]]; }
screen() { [[ -n ${WAYLAND_DISPLAY:-}${DISPLAY:-} ]]; }
if [[ -z $role && ! -e $units/mergeyard.service ]]; then
  if screen; then
    role=desktop
  elif terminal; then
    echo 'What is this machine for?'
    echo '  1  A server that also runs the jobs'
    echo '  2  A server for jobs on other computers that you connect'
    echo '  3  Only running jobs for a MergeYard server elsewhere'
    read -rp 'Choose 1, 2 or 3: ' answer || answer=''
    case "$answer" in
      1) role=server here=1 ;;
      2) role=server here=0 ;;
      3) role=computer ;;
      *) fail 'Nothing was installed.' ;;
    esac
  else
    printf 'No desktop found. Choose what this machine is for.\n\n' >&2
    usage >&2
    exit 2
  fi
fi
if [[ $role == computer && -n $updates ]]; then
  fail 'Automatic updates are only for a server so far.'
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
# One setting of the server or, in computer.env, of a connected computer.
value() { sed -n "s/^$1=//p" "$settings/$2" 2>/dev/null | tail -n 1 || true; }
# Changes one setting and keeps the others. A file without a change stays as
# old as it is, because its time tells whether the server knows it.
set_value() {
  local file="$settings/${3:-server.env}" tmp
  mkdir -p "$settings"
  tmp=$(mktemp "$settings/.server.XXXXXX")
  # grep answers 1 if no other setting is left.
  if [[ -e $file ]]; then grep -v "^$1=" "$file" >"$tmp" || (($? == 1)); fi
  if [[ -n $2 ]]; then echo "$1=$2" >>"$tmp"; fi
  if [[ $(value "$1" "${3:-server.env}") == "$2" ]]; then rm -f "$tmp"; else mv -fT "$tmp" "$file"; fi
}
# A server that has never started. Settings that somebody wrote before the
# installation do not make it an old one.
data=$(value MERGEYARD_HOME server.env)
data=${data:-$HOME/.local/share/mergeyard}
fresh=1
if [[ -e $data/mergeyard.db ]]; then fresh=0; fi
jobs_here() {
  local set
  set=$(value MERGEYARD_LOCAL server.env)
  case "$role" in
    desktop | computer) true ;;
    # Only a new server runs jobs without being asked. The others keep their choice.
    server) [[ ${here:-${set:-$fresh}} == 1 ]] ;;
    *) false ;;
  esac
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
active() { systemctl --user is-active --quiet "$1"; }
# The services of a user keep the groups from when their manager started.
docker_waits() {
  local manager
  has_group || return 1
  manager=$(systemctl show "user@$EUID" -p MainPID --value 2>/dev/null) || true
  ! grep -qE "^Groups:.*[[:space:]]$(gid)([[:space:]]|\$)" "/proc/$manager/status" 2>/dev/null
}
# The server knows of all its jobs, here and elsewhere. A connected computer has
# a folder for each of its own.
no_job_runs() {
  local work job
  if active mergeyard.service && ! timeout 5 "$bin/mergeyard" idle 2>/dev/null; then return 1; fi
  if active mergeyard-connect.service; then
    work=$(value MERGEYARD_WORK computer.env)
    for job in "${work:-$HOME/.mergeyard}"/work/*/*; do
      if [[ -e $job && $job != *.old/* ]]; then return 1; fi
    done
  fi
}
# Whether a restart of the user's services takes nothing else with it: neither a
# desktop nor the terminal that this runs in.
may_restart() {
  terminal && ! screen && ! active graphical-session.target &&
    ! grep -q "user@$EUID.service" /proc/self/cgroup
}
use_docker() {
  local answer='' unit were=()
  docker_waits || return 0
  if may_restart; then
    if no_job_runs; then
      echo 'MergeYard can use Docker once all services of this user have restarted, also those'
      echo "that do not belong to MergeYard. The command is: sudo systemctl restart user@$EUID"
      read -rp 'No job is running. Restart them now? [y/N] ' answer || answer=''
    else
      echo 'A job may be running, so nothing is restarted now.'
    fi
  fi
  if [[ $answer == [yY]* ]] && sudo -v; then
    for unit in mergeyard.service mergeyard-connect.service; do
      if active "$unit"; then were+=("$unit"); fi
    done
    # A stopping server takes no new job, and finishes one that has just begun.
    systemctl --user stop --no-block mergeyard.service 2>/dev/null || true
    for _ in {1..100}; do
      if ! stopping && ! active mergeyard.service && no_job_runs; then
        sudo systemctl restart "user@$EUID" || echo 'The services were not restarted.' >&2
        manager_ready || fail "The services of this user did not come back. See: systemctl status user@$EUID"
        break
      fi
      sleep 0.2
    done
    if stopping; then
      echo 'A job has just begun. The server finishes it and then stops.'
    elif ((${#were[@]})); then
      systemctl --user start "${were[@]}"
    fi
    if ! docker_waits; then
      echo 'MergeYard can use Docker now.'
      return
    fi
  fi
  echo 'MergeYard can use Docker after a restart of this computer.'
  if ! screen; then
    echo 'Without a restart, run this when no job is running. It restarts all services of this user:'
    echo "  sudo systemctl restart user@$EUID"
  fi
}
stopping() { [[ $(systemctl --user show mergeyard.service -p ActiveState --value) == deactivating ]]; }
if [[ -n $docker ]]; then
  # The lock is not for what this starts.
  set_up_docker 9>&- || fail 'Nothing of MergeYard was changed.'
elif terminal && jobs_here && ! docker_works; then
  echo 'Projects can run their jobs in containers here. That needs Docker, and this user has to be allowed to use it.'
  echo 'Whoever may use Docker can do on this computer what root can do.'
  read -rp 'Set up Docker now, with sudo? [y/N] ' answer || answer=''
  if [[ $answer == [yY]* ]]; then
    if set_up_docker 9>&-; then docker=1; else echo "MergeYard is installed without it. Try again later with: $again --docker" >&2; fi
  fi
fi

# A larger disk for the jobs, if the home folder has little space. Only disks of
# this machine count, and none that are for something else or can go away.
gib=$((1 << 30))
larger_disk() {
  local target source kind options free most best=''
  most=$((2 * home_free > 50 * gib ? 2 * home_free : 50 * gib))
  while read -r target source kind options free; do
    [[ $kind =~ ^(ext[34]|xfs|btrfs)$ && ,$options, == *,rw,* && $free =~ ^[0-9]+$ ]] || continue
    # Many build tools break on a space in a path.
    [[ $target =~ ^/[A-Za-z0-9._/-]+$ ]] || continue
    case "$target/" in
      "$HOME"/* | /boot/* | /efi/* | /etc/* | /media/* | /mnt/ | /run/* | /snap/* | /tmp/* | /usr/* | /var/*) continue ;;
    esac
    # Whoever may create the folder of the mount could also fill it while the
    # disk is missing.
    [[ ! -w $(dirname "$target") ]] || continue
    if [[ -e $target/mergeyard && ! (-O $target/mergeyard && -w $target/mergeyard) ]]; then continue; fi
    ((free >= most)) || continue
    [[ $(lsblk -snro HOTPLUG,RM "$source" 2>/dev/null || echo 1) != *1* ]] || continue
    [[ ! $(lsblk -snro TRAN,KNAME "$source") =~ iscsi|nbd|rbd ]] || continue
    most=$((free + 1)) best=$target
  done < <(findmnt -rnvb -o TARGET,SOURCE,FSTYPE,OPTIONS,AVAIL)
  [[ -n $best ]] && echo "$best $((most - 1))"
}
disk_hint=''
offer_disk() {
  local file=server.env unit=mergeyard home_free disk free place answer make
  if [[ $role == computer ]]; then file=computer.env unit=mergeyard-connect; fi
  if ! jobs_here || ((!fresh)) || [[ -e $units/mergeyard.service || -e $HOME/.mergeyard ||
    -n $(value MERGEYARD_WORK "$file") ]]; then return; fi
  home_free=$(df --output=avail -B1 "$HOME" | tail -n 1)
  if ((home_free >= 50 * gib)) || ! read -r disk free < <(larger_disk); then return; fi
  place=$disk/mergeyard
  make=(install -d -m 700 -o "$user" -g "$(id -gn)" "$place")
  if [[ ! -w $disk ]]; then make=(sudo "${make[@]}"); fi
  answer="Jobs keep their files in ~/.mergeyard. Its disk has $((home_free / gib)) GB free, and $disk has $((free / gib)) GB."
  if ! terminal; then
    disk_hint="$answer
To put them there, run this before the first job:
  ${make[*]}
  echo MERGEYARD_WORK=$place >>~/.config/mergeyard/$file
  systemctl --user try-restart $unit"
    return
  fi
  echo "$answer"
  read -rp "Put the jobs into $place? [y/N] " answer || answer=''
  if [[ $answer != [yY]* ]]; then return; fi
  if [[ ! -d $place ]] && ! "${make[@]}"; then
    echo 'The folder could not be created. The jobs stay in ~/.mergeyard.' >&2
    return
  fi
  set_value MERGEYARD_WORK "$place" "$file"
  echo "Jobs go to $place. While that disk is missing they fail, and do not use the system disk instead."
  echo 'Docker keeps its images on the system disk. To move them as well:'
  echo '  https://github.com/feritzcan2/mergeyard/blob/master/docs/server.md#disk-space'
}
offer_disk

# Only the setting. The installed version stays, which can be newer than this one.
if [[ -z $role && -n $updates && -e $bin/mergeyard && -e $units/mergeyard.service ]]; then
  set_value MERGEYARD_AUTO_UPDATE "$updates"
  if ((updates)); then echo 'Automatic updates are on.'; else echo 'Automatic updates are off.'; fi
  installed=$("$bin/mergeyard" version)
  if [[ $installed != "$build" ]]; then
    echo "MergeYard $installed stays installed. To install $build, run $again without options."
  fi
  if [[ -n $docker ]]; then use_docker 9>&-; fi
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

case "$role" in
  desktop)
    set_value MERGEYARD_LOCAL 1
    set_value MERGEYARD_ORIGIN ''
    ;;
  server)
    if [[ -n $address ]]; then set_value MERGEYARD_ORIGIN "$address"; fi
    if [[ -z $here ]] && jobs_here; then here=1; fi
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
if [[ -n $docker ]]; then use_docker; fi
if [[ -n $disk_hint ]]; then echo "$disk_hint"; fi
# Whether a service already runs the program that is installed now.
current() {
  [[ /proc/$(systemctl --user show "$1" -p MainPID --value)/exe -ef $builds/$build/mergeyard ]]
}
if active mergeyard-connect.service && ! current mergeyard-connect.service; then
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
  systemctl --user enable --quiet mergeyard.service
  # The server makes this socket when it starts.
  if current mergeyard.service && [[ ! $settings/server.env -nt $data/control.sock ]]; then
    echo 'The server already runs with this version and these settings. “mergeyard pair” creates a code to sign in.'
    exit 0
  fi
  echo 'The server still runs with the earlier version or settings. In MergeYard choose Health → Stop after active jobs, then run:'
  echo '  systemctl --user start mergeyard'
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
  echo
  "$bin/mergeyard" pair
fi
