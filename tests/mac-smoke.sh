#!/bin/bash
set -euo pipefail
export MERGEON_HOME=$(mktemp -d /private/tmp/mergeon-mac.XXXXXX)
export HOME=$MERGEON_HOME
export MERGEON_HOME="$HOME/Library/Application Support/Mergeon"
app=target/debug/Mergeon.app/Contents/MacOS
cleanup(){
 if [[ -n ${shell_pid:-} ]]; then kill "$shell_pid" 2>/dev/null || true; fi
 if [[ -n ${server_pid:-} ]]; then kill "$server_pid" 2>/dev/null || true; fi
}
trap cleanup EXIT
"$app/Mergeon" &
shell_pid=$!
for n in {1..100}; do
 if [[ -S "$MERGEON_HOME/control.sock" ]]; then break; fi
 sleep 0.1
done
server_pid=$(pgrep -P "$shell_pid" -x mergeon-engine)
url=$("$app/mergeon-engine" pair | head -1 | cut -d' ' -f2)
curl -fsS "$url/health"
sleep 2
kill "$shell_pid"
wait "$shell_pid" || true
shell_pid=''
curl -fsS "$url/health"
