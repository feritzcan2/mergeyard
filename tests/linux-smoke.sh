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
./install.sh >/dev/null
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
./install.sh --auto-update >/dev/null
systemctl --user restart mergeyard
runs "$now"
mark a/first
# Every request is an action, after which it would wait for five minutes.
page=http://127.0.0.1:8480
send() {
  curl -s -o /dev/null -w '%{http_code}' -b ~/admin -c ~/admin -H "origin: $page" \
    -H 'content-type: application/json' -d "$2" "$page/api/v1/$1"
}
[[ $(send pair "{\"code\":\"$($my pair | grep -oE '^[0-9a-f]{32}$')\"}") == 200 ]]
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
grep -qx "  sudo systemctl restart user@$EUID" ~/docker.log
docker buildx version >/dev/null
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
if grep 'restart user@' ~/docker.log; then exit 1; fi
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
