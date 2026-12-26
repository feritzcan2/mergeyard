#!/bin/bash
set -euo pipefail
cd "$(mktemp -d /var/tmp/mergeyard.XXXXXXXX)"
export HOME=$PWD
export DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 DOTNET_ROOT=/opt/mergeyard/dotnet
mkdir source
cd source
tar --exclude='*/._*' --no-same-owner --no-same-permissions -xzf - --strip-components=1
if [[ ! -d .git ]]; then
    echo 'Source archive without Git history. GitVersionEnabled=false for this test build.'
    export GitVersionEnabled=false
fi
echo 'Restoring packages'
target=()
if [[ -n ${2:-} ]]; then target+=("$2"); fi
opts=()
if [[ -n ${1:-} ]]; then
  python3 - "$1" "$HOME/feed.config" <<'PYFEED'
import sys, pathlib, xml.etree.ElementTree as ET
source=next(p for p in pathlib.Path('.').iterdir() if p.name.lower()=='nuget.config')
root=ET.parse(source)
private=[node for node in root.findall('packageSources/add') if node.get('value')!='https://api.nuget.org/v3/index.json']
if len(private)!=1 or root.find('packageSourceMapping') is None: raise SystemExit('Expected one mapped private NuGet feed')
private[0].set('value',sys.argv[1])
private[0].set('allowInsecureConnections','true')
root.write(sys.argv[2])
PYFEED
  opts+=(--configfile "$HOME/feed.config")
fi
dotnet restore "${target[@]}" --disable-parallel "${opts[@]}"
echo 'Building'
dotnet build "${target[@]}" --no-restore -m:1 --disable-build-servers
echo 'Testing'
dotnet test "${target[@]}" --no-build --no-restore -m:1 --logger 'console;verbosity=minimal' --logger trx --results-directory "$HOME/results"
python3 - "$HOME/results" <<'PYTEST'
import pathlib, sys, xml.etree.ElementTree as ET
counts=[ET.parse(f).find('.//{*}Counters') for f in pathlib.Path(sys.argv[1]).glob('*.trx')]
passed=sum(int(n.get('passed','0')) for n in counts)
if passed==0 or any(int(n.get('failed','0')) for n in counts): raise SystemExit('No passing test evidence. Check the selected project.')
group=pathlib.Path('/proc/self/cgroup').read_text().strip().split('::')[-1]
peak=pathlib.Path('/sys/fs/cgroup') / group.lstrip('/') / 'memory.peak'
if peak.exists(): print('Peak MiB:', int(peak.read_text())//1048576+1)
print('Verified test results:',passed)
PYTEST
