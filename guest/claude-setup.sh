#!/bin/bash
# Prepare the official Claude Code program for one job. Runs as root, outside
# the job. Arguments: version, job id. An earlier job may have had root access,
# so the program is verified before every use.
set -euo pipefail
case "$(uname -m)" in
  aarch64) arch=arm64;digest=8e28298e689f84b8fbe66f09ecf9acade601a50383a2bf4631bb33dd1c21c401;;
  x86_64) arch=x64;digest=b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5;;
  *) echo "Unsupported machine" >&2; exit 2;;
esac
file=/opt/mergeyard/claude
if ! echo "$digest  $file" | sha256sum -c --status 2>/dev/null; then
  mkdir -p /opt/mergeyard
  tmp=$(mktemp /opt/mergeyard/claude.XXXXXX)
  trap 'rm -f "$tmp"' EXIT
  curl -fsSL --retry 2 -o "$tmp" "https://downloads.claude.ai/claude-code-releases/$1/linux-$arch/claude"
  echo "$digest  $tmp" | sha256sum -c --status
  chmod 755 "$tmp"
  mv -f "$tmp" "$file"
fi
# The job holds the whole machine, so it may install system packages itself.
echo "myjob$2 ALL=(ALL) NOPASSWD:ALL" >"/etc/sudoers.d/mergeyard-$2"
chmod 440 "/etc/sudoers.d/mergeyard-$2"
