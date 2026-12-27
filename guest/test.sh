#!/bin/bash
set -euo pipefail
cd "$(mktemp -d /var/tmp/mergeyard.XXXXXXXX)"
export HOME=$PWD
export DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 DOTNET_ROOT=/opt/mergeyard/dotnet
IFS= read -r relay
IFS= read -r script
IFS= read -r size
head -c "$size" > "$HOME/changes.json"
mkdir source
cd source
tar --exclude='*/._*' --no-same-owner --no-same-permissions -xzf - --strip-components=1
if [[ "$(cat "$HOME/changes.json")" != '[]' ]]; then
    python3 - "$HOME/changes.json" <<'PYEDIT'
import base64, hashlib, json, pathlib, stat, sys
for change in json.loads(pathlib.Path(sys.argv[1]).read_text("utf8")):
    parts = change["path"].split("/")
    path = pathlib.Path.cwd()
    for part in parts:
        if part in ("", ".", "..") or part.lower() == ".git":
            raise SystemExit("Invalid draft path")
        path = path / part
        if path.is_symlink():
            raise SystemExit("Refusing to edit a symbolic link")
    if "source" not in change:
        # A complete file. The engine pinned the same commit for both jobs.
        if path.is_file() != (change["base"] is not None) or path.is_dir():
            raise SystemExit("Archive source differs from the proposed file")
        if change["content"] is None:
            path.unlink()
            continue
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(base64.b64decode(change["content"], validate=True))
        path.chmod(0o755 if change["mode"] == "100755" else 0o644)
        continue
    info = path.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 160000:
        raise SystemExit("Expected a single regular source file")
    source = path.read_bytes().decode("utf8")
    if hashlib.sha256(source.replace("\r\n","\n").encode()).hexdigest() != change["source"]:
        raise SystemExit("Archive source differs from the proposed file")
    before = change["before"]
    after = change["after"]
    if source.count(before) == 0:
        # Only tolerate a uniform line ending conversion in the tarball.
        ending = "\r\n" if "\r\n" in source else "\n"
        if ending == "\r\n" and "\n" in source.replace(ending, ""):
            raise SystemExit("Ambiguous line endings")
        before, after = [text.replace("\r\n","\n").replace("\n",ending) for text in (before,after)]
    if not before or source.count(before) != 1:
        raise SystemExit("Draft does not match the pinned source")
    path.write_bytes(source.replace(before, after, 1).encode("utf8"))
PYEDIT
fi
if [[ ! -d .git ]]; then
    echo 'Source archive without Git history. GitVersionEnabled=false for this test build.'
    export GitVersionEnabled=false
fi
if [[ "$script" != '""' ]]; then
    # The administrator supplied this script in the immutable workflow. It runs
    # under the same disposable guest user as the build, without a package relay.
    printf '%s' "$script" | python3 -c 'import json,sys; print(json.load(sys.stdin))' > "$HOME/step.sh"
    status=0
    bash -eo pipefail "$HOME/step.sh" </dev/null || status=$?
    case "$status" in
      0) printf '\nCommand decision: yes\n' ;;
      10) printf '\nCommand decision: no\n'; exit 10 ;;
      *) echo "Command failed with status $status" >&2; exit "$status" ;;
    esac
    exit 0
fi
echo 'Restoring packages'
target=()
if [[ -n ${1:-} ]]; then target+=("$1"); fi
opts=()
if [[ -n "$relay" ]]; then
  RELAY="$relay" python3 - "$HOME/feed.config" <<'PYFEED'
import os, sys, pathlib, xml.etree.ElementTree as ET
source=next(p for p in pathlib.Path('.').iterdir() if p.name.lower()=='nuget.config')
root=ET.parse(source)
private=[node for node in root.findall('packageSources/add') if node.get('value')!='https://api.nuget.org/v3/index.json']
if len(private)!=1 or root.find('packageSourceMapping') is None: raise SystemExit('Expected one mapped private NuGet feed')
private[0].set('value',os.environ['RELAY'])
private[0].set('allowInsecureConnections','true')
root.write(sys.argv[1])
PYFEED
  opts+=(--configfile "$HOME/feed.config")
fi
dotnet restore "${target[@]}" --disable-parallel "${opts[@]}" || exit 2
echo 'Building'
if ! dotnet build "${target[@]}" --no-restore -m:1 --disable-build-servers 2>&1 | tee "$HOME/build.log"; then
  # Only concrete compiler diagnostics are a code decision.
  if grep -Eq 'error (CS|FS|BC)[0-9]+:' "$HOME/build.log"; then
    echo "Failed build: compiler diagnostics"
    exit 10
  fi
  exit 1
fi
echo 'Testing'
test_status=0
dotnet test "${target[@]}" --no-build --no-restore -m:1 --logger 'console;verbosity=minimal' --logger trx --results-directory "$HOME/results" || test_status=$?
python3 - "$HOME/results" "$test_status" <<'PYTEST'
import pathlib, sys, xml.etree.ElementTree as ET
counts=[ET.parse(f).find('.//{*}Counters') for f in pathlib.Path(sys.argv[1]).glob('*.trx')]
passed=sum(int(n.get('passed','0')) for n in counts)
failed=sum(int(n.get('failed','0')) for n in counts)
if passed+failed==0 or int(sys.argv[2])!=0 and failed==0: raise SystemExit('Test execution incomplete. Check the selected project.')
group=pathlib.Path('/proc/self/cgroup').read_text().strip().split('::')[-1]
peak=pathlib.Path('/sys/fs/cgroup') / group.lstrip('/') / 'memory.peak'
if peak.exists(): print('Peak MiB:', (int(peak.read_text())+1048575)//1048576)
print('Failed test results:' if failed else 'Verified test results:',failed or passed)
if failed: sys.exit(10)
PYTEST
