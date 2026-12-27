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
vm=mergeyard-smoke-$$
trap 'limactl delete --force "$vm" >/dev/null 2>&1 || true' EXIT
limactl start --name="$vm" --tty=false --cpus=2 --memory=2 --disk=10 \
  --mount-none --containerd=none "$template" >/dev/null 2>&1
limactl copy "$archive" "$vm:/tmp/mergeyard.tar.gz"
inside() { limactl shell --workdir / "$vm" bash -euo pipefail; }

inside <<'VM'
step() { echo "· $*"; }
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
! env -u DISPLAY -u WAYLAND_DISPLAY ./install.sh 2>/dev/null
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
releases=~/releases
# The same package as a release of another time, with the given program.
release() {
  rm -rf ~/next "$releases" && mkdir ~/next "$releases" && cp -r . ~/next/"$(basename "$PWD")"
  cat >~/next/"$(basename "$PWD")"/mergeyard
  (cd ~/next/mergeyard-linux-* && sha256sum -- $(ls | grep -v SHA256SUMS) >SHA256SUMS)
  tar -C ~/next -czf "$releases/$(basename "$PWD").tar.gz" "$(basename "$PWD")"
  (cd "$releases" && sha256sum -- *.tar.gz >SHA256SUMS)
}
(cd ~ && exec python3 -m http.server 8999 --bind 127.0.0.1 >/dev/null 2>&1) &
web=$!
later=${now%-*}-20990101000000
LC_ALL=C sed "s/$now/$later/g" mergeyard | release
# Nothing but the setting is there before the update.
echo MERGEYARD_RELEASES=http://127.0.0.1:8999/releases >>~/.config/mergeyard/server.env
./install.sh --auto-update >/dev/null
systemctl --user restart mergeyard
becomes() {
  for _ in {1..60}; do
    if [[ $($my version) == "$1" ]] && systemctl --user is-active --quiet mergeyard &&
      ! systemctl --user is-active --quiet mergeyard-update; then return; fi
    sleep 1
  done
  journalctl --user -u mergeyard -u mergeyard-update -n 40 --no-pager
  return 1
}
becomes "$later"
broken=${now%-*}-20990202000000
printf '#!/bin/sh\n[ "$1" = version ] && echo %s || exit 1\n' "$broken" | release
before=$(sqlite3 $data/mergeyard.db 'SELECT count(*) FROM agents' 2>/dev/null || true)
systemctl --user restart mergeyard
for _ in {1..90}; do [[ -e ~/.cache/mergeyard-update/failed ]] && break; sleep 1; done
grep -qx "$broken" ~/.cache/mergeyard-update/failed
becomes "$later" && $my pair >/dev/null
[[ $(sqlite3 $data/mergeyard.db 'SELECT count(*) FROM agents' 2>/dev/null || true) == "$before" ]]
kill $web
./install.sh --no-auto-update >/dev/null
systemctl --user restart mergeyard

step 'changes to a server with an address'
systemctl --user stop mergeyard
./install.sh --server https://mergeyard.test | grep '^Open https://mergeyard.test$' >/dev/null
[[ ! -S $data/desktop.sock ]]
runs_jobs() { grep -qx "MERGEYARD_LOCAL=$1" ~/.config/mergeyard/server.env; }
sed -i /MERGEYARD_LOCAL/d ~/.config/mergeyard/server.env
./install.sh --server >/dev/null && runs_jobs 1
./install.sh --server --no-local >/dev/null && runs_jobs 0
./install.sh --server >/dev/null && runs_jobs 0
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
! $my connect $origin other org/repo 2>/dev/null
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
