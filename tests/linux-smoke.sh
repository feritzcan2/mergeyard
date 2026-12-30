#!/usr/bin/env bash
# Installs a Linux archive on a clean virtual machine and tries what a person
# does there: use it as a desktop, update it, run it as a server, connect a
# computer and restart the machine. Needs Lima.
#   bash tests/linux-smoke.sh [ARCHIVE] [LIMA TEMPLATE]
set -euo pipefail
cd "$(dirname "$0")/.."
arch=$(uname -m)
archive=${1:-${CARGO_TARGET_DIR:-target}/release/mergeyard-linux-${arch/arm64/aarch64}.tar.gz}
template=${2:-template:ubuntu-22.04}
# The release that it updates to: the same source, built under a later name.
arch=${arch/arm64/aarch64}
MERGEYARD_BUILD=0.1.0-next-20990101000000 bash packaging/linux.sh "$arch" debug >/dev/null 2>&1
vm=mergeyard-smoke-$$
trap 'limactl delete --force "$vm" >/dev/null 2>&1 || true' EXIT
limactl start --name="$vm" --tty=false --cpus=2 --memory=2 --disk=10 \
  --mount-none --containerd=none "$template" >/dev/null 2>&1
limactl copy "$archive" "$vm:/tmp/mergeyard.tar.gz"
limactl copy packaging/get-linux.sh "$vm:/tmp/get.sh"
limactl copy "${CARGO_TARGET_DIR:-target}/debug/mergeyard-linux-$arch.tar.gz" "$vm:/tmp/next.tar.gz"
inside() { limactl shell --workdir / "$vm" bash -euo pipefail; }

inside <<'VM'
step() { echo "· $*"; }
# A plain "!" would not end this script.
refused() {
  if "$@" >/dev/null 2>&1; then
    echo "This had to fail: $*"
    exit 1
  fi
}
cd && tar -xzf /tmp/mergeyard.tar.gz && cd mergeyard-linux-*
my=~/.local/bin/mergeyard
data=~/.local/share/mergeyard
cat >~/browser <<'SH'
#!/bin/sh
echo "$1" >~/opened
SH
chmod +x ~/browser
# Stands in for the browser that a desktop has.
mkdir -p ~/fake && ln -sf ~/browser ~/fake/xdg-open

step 'does not guess the role of a machine without a desktop'
refused env -u DISPLAY -u WAYLAND_DISPLAY ./install.sh 2>/dev/null
[[ ! -e $my ]]

# Runs a command in a terminal and types each answer once its question is there.
talk() {
  local run=$1
  shift
  : >~/asked.log
  while (($#)); do
    for _ in {1..900}; do grep -qF "$1" ~/asked.log && break; sleep 0.2; done
    sleep 0.3
    echo "$2"
    shift 2
  done | script -qefc "$run" ~/asked.log >/dev/null
}

step 'installs with one line, and only what the release names'
fakes=~/one-line
mkdir -p $fakes ~/none
cp /tmp/mergeyard.tar.gz "$fakes/$(basename "$PWD").tar.gz"
(cd $fakes && sha256sum -- *.tar.gz >SHA256SUMS)
systemd-run --user --quiet --unit=one-line --working-directory=$fakes \
  python3 -m http.server 8998 --bind 127.0.0.1
for _ in {1..50}; do curl -fs http://127.0.0.1:8998/ >/dev/null && break; sleep 0.1; done
export MERGEYARD_RELEASES=http://127.0.0.1:8998
size=$(wc -c </tmp/get.sh)
# Any program that it starts would leave a trace.
for tool in uname curl mktemp; do
  printf '#!/bin/sh\necho "$0" >>~/ran\n' >~/none/$tool && chmod +x ~/none/$tool
done
for cut in $(seq 200 97 "$size") $(seq $((size - 40)) $((size - 2))); do
  head -c "$cut" /tmp/get.sh | PATH=~/none:$PATH bash >/dev/null 2>&1 || true
done
[[ ! -e ~/ran ]]
PATH=~/none:$PATH bash </tmp/get.sh >/dev/null 2>&1 || true
[[ -e ~/ran ]]
one_line() { cat /tmp/get.sh | bash -s -- "$@"; }
one_line --help | grep '^Usage: curl .* | bash -s -- ' >/dev/null
sed -i 's/^......../00000000/' $fakes/SHA256SUMS
refused one_line --server
: >$fakes/SHA256SUMS
refused one_line --server
refused sudo --preserve-env=MERGEYARD_RELEASES bash /tmp/get.sh --server
[[ ! -e $my ]]
refused compgen -G "$HOME/.mergeyard-install.*"
(cd $fakes && sha256sum -- *.tar.gz >SHA256SUMS)

step 'a server without a screen says how to reach it and names a larger disk'
# As big as it says only for the file system. A new disk belongs to root.
sudo truncate -s 100G /disk.img
sudo mkfs.ext4 -q -E lazy_itable_init=1,lazy_journal_init=1 /disk.img
sudo mkdir /large && sudo mount -o loop /disk.img /large
env=~/.config/mergeyard/server.env
# Nothing of an earlier installation, and nothing else of this test.
purge() {
  systemctl --user disable --quiet --now mergeyard
  rm -rf ~/.local/lib/mergeyard ~/.local/share/mergeyard ~/.config/mergeyard ~/.mergeyard
  rm -f $my ~/.config/systemd/user/mergeyard*
}
SSH_CONNECTION='198.51.100.2 50000 192.0.2.7 2222' one_line --server >~/said
grep -qxF "     ssh -N -L 8480:127.0.0.1:8480 -p 2222 $USER@192.0.2.7" ~/said
grep -q '^2. Open http://127.0.0.1:8480 ' ~/said
grep -q 'expires in 15 minutes' ~/said
tail -1 ~/said | grep -xE '[0-9a-f]{32}' >/dev/null
grep -q "^  sudo install -d -m 700 .* /large/mergeyard$" ~/said
grep -qx 'MERGEYARD_LOCAL=1' $env
refused grep MERGEYARD_WORK $env
$my idle
[[ ! -e /large/mergeyard ]]
refused compgen -G "$HOME/.mergeyard-install.*"
# With settings of its own it asks for the same port.
echo MERGEYARD_PORT=8490 >>$env
systemctl --user restart mergeyard
for _ in {1..50}; do $my idle 2>/dev/null && break; sleep 0.1; done
env -u SSH_CONNECTION $my pair | grep -F "ssh -N -L 8490:127.0.0.1:8490 $USER@SERVER" >/dev/null

step 'asks in a terminal, once'
purge
talk 'cat /tmp/get.sh | bash' 'Choose 1, 2 or 3' 1 'Put the jobs into /large/mergeyard?' y 'Set up Docker now' n
grep -qx MERGEYARD_LOCAL=1 $env && grep -qx MERGEYARD_WORK=/large/mergeyard $env
[[ $(stat -c '%U %a' /large/mergeyard) == "$USER 700" ]]
talk ./install.sh
refused grep -F '[y/N]' ~/asked.log
grep -q 'already runs with this version and these settings' ~/asked.log
echo MERGEYARD_PORT=8480 >>$env
./install.sh | grep 'still runs with the earlier version or settings' >/dev/null
# Without the disk, its empty folder does not take the jobs.
systemctl --user stop mergeyard
sudo umount /large
systemctl --user start mergeyard
for _ in {1..50}; do $my idle 2>/dev/null && break; sleep 0.1; done
$my idle
refused mkdir /large/mergeyard
sudo mount -o loop /disk.img /large
purge
# Settings that somebody wrote first do not make it an old server.
mkdir -p ~/.config/mergeyard && echo MERGEYARD_WORK=/large/mergeyard >$env
talk ./install.sh 'Choose 1, 2 or 3' 2
grep -qx MERGEYARD_LOCAL=0 $env
purge
mkdir -p ~/.config/mergeyard && echo MERGEYARD_WORK=/large/mergeyard >$env
./install.sh --server >~/said
grep -qx MERGEYARD_LOCAL=1 $env && grep -qx MERGEYARD_WORK=/large/mergeyard $env
refused grep /large ~/said
purge
sudo umount /large && sudo rm /disk.img
systemctl --user stop one-line
rm -r $fakes ~/none ~/ran
unset MERGEYARD_RELEASES

step 'opens on a desktop and signs in only its own user'
PATH=~/fake:$PATH DISPLAY=:9 ./install.sh --desktop
code=$(sed 's/.*#sign-in=//' ~/opened)
pair() {
  "$@" curl -s -o /dev/null -w '%{http_code}' -H 'origin: http://127.0.0.1:8480' \
    -H 'content-type: application/json' -d "{\"code\":\"$code\"}" \
    http://127.0.0.1:8480/api/v1/pair
}
[[ $(pair sudo -u nobody) == 401 && $(pair env) == 200 && $(pair env) == 401 ]]
grep -qx MERGEYARD_LOCAL=1 ~/.config/mergeyard/server.env

step 'an update leaves the running program its files, and removes them later'
pid=$(systemctl --user show mergeyard -p MainPID --value)
first=$(readlink "/proc/$pid/exe")
# The same program under another name, as an older build would be.
builds=~/.local/lib/mergeyard
systemctl --user stop mergeyard
mkdir "$builds/older" && cp "$first" "$builds/older/mergeyard"
ln -sfn "$builds/older/mergeyard" "$my" && systemctl --user start mergeyard
./install.sh >~/said
grep -q 'still runs with the earlier version' ~/said
pid=$(systemctl --user show mergeyard -p MainPID --value)
[[ $(readlink "/proc/$pid/exe") == "$builds/older/mergeyard" && -e $builds/older/mergeyard ]]
systemctl --user restart mergeyard && ./install.sh >/dev/null
[[ ! -e $builds/older ]]

step 'updates itself, and goes back when the new version does not start'
now=$($my version)
name=$(basename "$PWD")
releases=~/releases
record() { python3 - "$data/mergeyard.db" "$@"; }
# Marks the data, so that an empty or an older database cannot pass for it.
mark() {
  record "$1" <<'PY'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1], timeout=20)
# The system can have a SQLite without it, and a trigger uses it.
db.create_function("unixepoch", 0, lambda: 0)
db.execute("INSERT INTO projects VALUES(?)", [sys.argv[2]])
db.commit()
PY
}
marks() {
  record <<'PY'
import sqlite3, sys
db = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True, timeout=20)
assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
print(*(r[0] for r in db.execute("SELECT repo FROM projects ORDER BY repo")))
PY
}
# The same package as a release of another time, with the given program.
release() {
  rm -rf ~/next
  mkdir -p ~/next "$releases"
  cp -r . ~/next/"$name"
  cat >~/next/"$name"/mergeyard
  tar -C ~/next -czf "$releases/$name.tar.gz" "$name"
  (cd "$releases" && sha256sum -- *.tar.gz >SHA256SUMS)
  ~/next/"$name"/mergeyard version >"$releases/$name.build"
}
# A program that works on the copy, and then does this as the server.
fails() {
  release <<PROGRAM
#!/bin/bash
case "\$1" in
  version | try-database) echo $1 ;;
  serve)
    python3 -c 'import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.create_function("unixepoch", 0, lambda: 0)
db.execute("DELETE FROM projects")
db.commit()' $data/mergeyard.db && echo \$\$ >>~/tried
    $2
    exit 1
    ;;
esac
PROGRAM
}
running() { readlink "/proc/$(systemctl --user show mergeyard -p MainPID --value)/exe"; }
runs() {
  for _ in {1..60}; do
    if [[ $(running 2>/dev/null) == "$builds/$1/mergeyard" ]] && timeout 5 $my pair >/dev/null 2>&1; then
      [[ $($my version) == "$1" ]]
      return
    fi
    sleep 1
  done
  sudo journalctl _SYSTEMD_USER_UNIT=mergeyard.service -n 40 --no-pager
  return 1
}
gave_up() {
  for _ in {1..60}; do
    if grep -q "\"to\":\"$1\"" $data/update/failed 2>/dev/null; then return; fi
    sleep 1
  done
  sudo journalctl _SYSTEMD_USER_UNIT=mergeyard.service -n 40 --no-pager
  return 1
}
# Until the new program has damaged the database.
tried() {
  for _ in {1..60}; do
    if [[ -e ~/tried ]]; then return; fi
    sleep 1
  done
  return 1
}
systemd-run --user --quiet --unit=releases --working-directory="$HOME" \
  python3 -m http.server 8999 --bind 127.0.0.1
mkdir ~/later && tar -C ~/later -xzf /tmp/next.tar.gz
later=$(~/later/"$name"/mergeyard version)
release <~/later/"$name"/mergeyard
echo MERGEYARD_RELEASES=http://127.0.0.1:8999/releases >>~/.config/mergeyard/server.env
systemctl --user restart mergeyard
runs "$now"
# Every request is an action, after which it would wait for five minutes.
page=http://127.0.0.1:8480
send() {
  curl -s -o /dev/null -w '%{http_code}' -b ~/admin -c ~/admin -H "origin: $page" \
    -H 'content-type: application/json' -d "$2" "$page/api/v1/$1"
}
[[ $(send pair "{\"code\":\"$($my pair | grep -oE '^[0-9a-f]{32}$')\"}") == 200 ]]

echo '  · only shows it while automatic updates are off'
shown() { curl -s -b ~/admin "$page/api/v1/snapshot" | grep -qF "$1"; }
for _ in {1..30}; do
  if shown '"state":"off"'; then break; fi
  sleep 1
done
shown "$later"
shown '/install.sh | bash'
[[ $(running) == "$builds/$now/mergeyard" && ! -e $builds/$later ]]

./install.sh --auto-update >/dev/null
systemctl --user restart mergeyard
runs "$now"
mark a/first
for _ in {1..30}; do
  sent=$(send update "{\"build\":\"$later\"}")
  if [[ $sent == 204 ]]; then break; fi
  sleep 1
done
[[ $sent == 204 ]]
runs "$later"
[[ $(marks) == a/first ]]

echo '  · a version that cannot use the database never starts'
systemctl --user stop mergeyard
bad=${now%-*}-20990102000000
printf '#!/bin/sh\n[ "$1" = version ] && echo %s || exit 1\n' "$bad" | release
systemctl --user start mergeyard
pid=$(systemctl --user show mergeyard -p MainPID --value)
gave_up "$bad"
runs "$later"
[[ $(systemctl --user show mergeyard -p MainPID --value) == "$pid" ]]

echo '  · a version that ends at the start, while the whole disk is full'
systemctl --user stop mergeyard
refused systemctl --user is-active mergeyard
bad=${now%-*}-20990103000000
fails "$bad" 'fallocate -l $(($(df --output=avail -B1 ~ | tail -1) - 4194304)) ~/fill
    cat /dev/zero >~/fill.rest 2>/dev/null'
systemctl --user start mergeyard
gave_up "$bad"
[[ $(wc -l <~/tried) == 1 ]]
[[ $(df --output=avail -B1 ~ | tail -1) -lt 4194304 ]]
[[ $(marks) == a/first ]]
sleep 20
# Nobody has to start it again once there is space.
rm ~/fill ~/fill.rest
runs "$later"
[[ $(marks) == a/first ]]

echo '  · someone kills the new version while it starts, with the link on a disk of its own'
rm ~/tried
systemctl --user stop mergeyard
sudo mount -t tmpfs -o size=1m,mode=755,uid=$UID tmpfs ~/.local/bin
ln -s "$builds/$later/mergeyard" $my
bad=${now%-*}-20990104000000
fails "$bad" 'exec sleep 600'
systemctl --user restart mergeyard
tried
refused ./install.sh
refused ./install.sh --no-auto-update
systemctl --user kill -s KILL mergeyard
gave_up "$bad"
runs "$later"
[[ $(marks) == a/first ]]
systemctl --user stop mergeyard
sudo umount ~/.local/bin
[[ $($my version) == "$later" ]]
systemctl --user start mergeyard
runs "$later"

echo '  · the power fails while the new version starts'
rm ~/tried
bad=${now%-*}-20990105000000
fails "$bad" 'exec sleep 600'
systemctl --user restart mergeyard
tried
left=$(marks)
[[ -z $left ]]
declare -p now later bad builds name >~/state
# Only the notes of this test. What the server wrote has to be there anyway.
sync ~/state
VM
# At once, without ending any program. The connection from before would hang.
limactl shell --workdir / "$vm" sudo systemd-run --quiet --on-active=1 sh -c 'echo b >/proc/sysrq-trigger'
rm -f "${LIMA_HOME:-$HOME/.lima}/$vm/ssh.sock"
sleep 8
for _ in {1..60}; do
  if limactl shell --workdir / "$vm" true 2>/dev/null; then break; fi
  sleep 1
done
inside <<'VM'
step() { echo "· $*"; }
my=~/.local/bin/mergeyard
data=~/.local/share/mergeyard
source ~/state
refused() {
  if "$@" >/dev/null 2>&1; then
    echo "This had to fail: $*"
    exit 1
  fi
}
cd ~/"$name"
for _ in {1..60}; do timeout 5 $my pair >/dev/null 2>&1 && break; sleep 1; done
timeout 5 $my pair >/dev/null
[[ $(readlink "/proc/$(systemctl --user show mergeyard -p MainPID --value)/exe") == "$builds/$later/mergeyard" ]]
grep -q "\"to\":\"$bad\"" $data/update/failed
[[ $(python3 -c 'import sqlite3, sys
print(*(r[0] for r in sqlite3.connect(sys.argv[1]).execute("SELECT repo FROM projects")))' $data/mergeyard.db) == a/first ]]
# Turning updates off from the first package must not bring that version back.
[[ $(./mergeyard version) != "$later" ]]
cp ~/.config/systemd/user/mergeyard.service ~/unit
./install.sh --no-auto-update >/dev/null
grep -qx MERGEYARD_AUTO_UPDATE=0 ~/.config/mergeyard/server.env
[[ $($my version) == "$later" ]]
cmp ~/unit ~/.config/systemd/user/mergeyard.service
systemctl --user restart mergeyard

step 'changes to a server with an address'
systemctl --user stop mergeyard
./install.sh --server https://mergeyard.test | grep '^Open https://mergeyard.test$' >/dev/null
[[ ! -S $data/desktop.sock ]]
runs_jobs() { grep -qx "MERGEYARD_LOCAL=$1" ~/.config/mergeyard/server.env; }
./install.sh --server --no-local >/dev/null
runs_jobs 0
./install.sh --server >/dev/null
runs_jobs 0
# A server from before this choice existed does not start to run jobs.
sed -i /MERGEYARD_LOCAL/d ~/.config/mergeyard/server.env
./install.sh --server >/dev/null
refused grep MERGEYARD_LOCAL ~/.config/mergeyard/server.env
refused ./install.sh --computer --auto-update
refused ./install.sh --auto-update --computer
systemctl --user stop mergeyard
mv $data ~/away && mv ~/.config/mergeyard/server.env ~/away.env
./install.sh --server https://mergeyard.test >/dev/null
runs_jobs 1
systemctl --user stop mergeyard
rm -r $data && mv ~/away $data && mv ~/away.env ~/.config/mergeyard/server.env
systemctl --user start mergeyard
ask() { curl -s -o /dev/null -w '%{http_code}' "$@" http://127.0.0.1:8480/health; }
[[ $(ask) == 403 ]]
[[ $(ask -H 'host: mergeyard.test' -H 'x-forwarded-proto: https') == 200 ]]

step 'a computer continues as a service'
printf 'MERGEYARD_LOCAL=0\n' >~/.config/mergeyard/server.env
systemctl --user restart mergeyard
for _ in {1..50}; do $my pair >/dev/null 2>&1 && break; sleep 0.1; done
origin=http://127.0.0.1:8480
code=$($my pair | tail -1)
curl -s -c ~/cookies -o /dev/null -H "origin: $origin" -H 'content-type: application/json' \
  -d "{\"code\":\"$code\"}" $origin/api/v1/pair
code=$(curl -s -b ~/cookies -H "origin: $origin" -X POST $origin/api/v1/computers/invite |
  sed 's/.*"code":"\([^"]*\)".*/\1/')
$my connect $origin "$code" org/repo >/dev/null
systemctl --user is-active --quiet mergeyard-connect
refused $my connect $origin other org/repo 2>/dev/null

step 'sets up Docker for jobs in containers'
# Nobody is asked without a terminal.
refused command -v docker
./install.sh --computer | tee ~/quiet.log >/dev/null
refused grep Docker ~/quiet.log
echo n | script -qec './install.sh --computer' ~/asked.log >/dev/null
grep -q 'Set up Docker now' ~/asked.log
refused command -v docker
./install.sh --docker >~/docker.log 2>&1 || { tail -20 ~/docker.log; exit 1; }
grep -q "^  sudo systemctl stop user@$EUID; .* start user@$EUID$" ~/docker.log
docker buildx version >/dev/null
echo '  · restarts the services for it only without a job, and only after a yes'
# Runs a command in a terminal and types each answer once its question is there.
talk() {
  local run=$1
  shift
  : >~/asked.log
  while (($#)); do
    for _ in {1..900}; do grep -qF "$1" ~/asked.log && break; sleep 0.2; done
    sleep 0.3
    echo "$2"
    shift 2
  done | script -qefc "$run" ~/asked.log >/dev/null
}
# Nobody can ask the connected computer whether it has jobs.
talk './install.sh --docker'
grep -q 'A job may be running' ~/asked.log
refused grep -F '[y/N]' ~/asked.log
systemctl --user stop mergeyard-connect
manager() { systemctl show "user@$EUID" -p MainPID --value; }
before=$(manager)
talk './install.sh --docker' 'No job is running. Restart them now' n
[[ $(manager) == "$before" ]]
talk './install.sh --docker' 'No job is running. Restart them now' y
grep -q 'MergeYard can use Docker now' ~/asked.log
[[ $(manager) != "$before" ]]
systemctl --user start mergeyard-connect
systemctl --user is-active --quiet mergeyard mergeyard-connect
systemd-run --user --quiet --wait --pipe docker version >/dev/null
VM

echo '· everything is back after a restart of the machine, without a sign-in'
limactl shell --workdir / "$vm" sudo systemctl reboot >/dev/null 2>&1 || true
sleep 5
for _ in {1..60}; do
  if limactl shell --workdir / "$vm" true 2>/dev/null; then break; fi
  sleep 1
done
inside <<'VM'
# Lima's own sign-in must not be what starts them.
[[ $(loginctl show-user "$(id -un)" -p Linger --value) == yes ]]
systemctl --user is-active --quiet mergeyard mergeyard-connect
# The services may use Docker now, and there is nothing left to say about it.
systemd-run --user --quiet --wait --pipe docker version >/dev/null
cd ~/mergeyard-linux-*
./install.sh --docker >~/docker.log 2>&1
if grep 'stop user@' ~/docker.log; then exit 1; fi
for _ in {1..100}; do
  if journalctl _SYSTEMD_USER_UNIT=mergeyard-connect.service -b --no-pager 2>/dev/null |
    grep -q 'Ready for work' ||
    sudo journalctl _SYSTEMD_USER_UNIT=mergeyard-connect.service -b --no-pager |
      grep -q 'Ready for work'; then
    echo 'All good.'
    exit 0
  fi
  sleep 0.2
done
echo 'The computer did not connect again.' >&2
exit 1
VM
