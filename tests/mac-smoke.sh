#!/bin/bash
set -euo pipefail
export MERGEYARD_HOME=$(mktemp -d /private/tmp/mergeyard-mac.XXXXXX)
export HOME=$MERGEYARD_HOME
export MERGEYARD_HOME="$HOME/Library/Application Support/MergeYard"
app="${1:-target/debug/MergeYard.app}/Contents/MacOS"
icon=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIconFile' "$app/../Info.plist")
test -s "$app/../Resources/$icon"
if [[ -e "$app/../Resources/mergeyard-linux-aarch64" ]]; then linux=1; fi
cleanup(){
 if [[ -n ${shell_pid:-} ]]; then kill "$shell_pid" 2>/dev/null || true; fi
 if [[ -n ${server_pid:-} ]]; then kill "$server_pid" 2>/dev/null || true; fi
}
trap cleanup EXIT
"$app/MergeYard" &
shell_pid=$!
for n in {1..100}; do
 if [[ -S "$MERGEYARD_HOME/control.sock" ]]; then break; fi
 sleep 0.1
done
server_pid=$(pgrep -P "$shell_pid" -x mergeyard-engine)
if [[ -n ${linux:-} ]]; then test -x "$MERGEYARD_HOME"/runtime/*/Resources/mergeyard-linux-aarch64; fi
url=$("$app/mergeyard-engine" pair | head -1 | cut -d' ' -f2)
curl -fsS "$url/health"
curl -fsS "$url/favicon.svg" | cmp - docs/brand/favicon.svg
curl -fsS "$url/mergeyard-logo.svg" | cmp - docs/brand/mergeyard-logo-dark.svg
sleep 2
kill "$shell_pid"
wait "$shell_pid" || true
shell_pid=''
curl -fsS "$url/health"
