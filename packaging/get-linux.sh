#!/usr/bin/env bash
# Downloads MergeYard for this Linux machine, checks it and runs its installer
# with the same options. A release has this file as install.sh:
#   curl -fsSL https://github.com/feritzcan2/mergeyard/releases/latest/download/install.sh | bash
#   curl -fsSL … | bash -s -- --server https://mergeyard.example.com
set -euo pipefail

fail() {
  echo "$*" >&2
  exit 1
}
# Bash runs a piped script while it still arrives. Nothing happens before the
# last line, so half a script does nothing.
main() {
  local latest=https://github.com/feritzcan2/mergeyard/releases/latest/download
  # The release workflow writes the address of its own release here, so that
  # the package and its checksum belong together.
  local release=$latest
  local from=${MERGEYARD_RELEASES:-$release} tool name
  [[ $(uname -s) == Linux ]] ||
    fail 'This installs MergeYard on Linux. For a Mac or Windows see https://github.com/feritzcan2/mergeyard#install'
  ((EUID != 0)) || fail 'Run it as the regular user who will own MergeYard, without sudo.'
  case "$(uname -m)" in
    x86_64) name=mergeyard-linux-x86_64 ;;
    aarch64 | arm64) name=mergeyard-linux-aarch64 ;;
    *) fail "There is no package for this processor ($(uname -m)). MergeYard needs x86_64 or 64-bit ARM." ;;
  esac
  for tool in curl tar gzip sha256sum flock systemctl; do
    command -v "$tool" >/dev/null || fail "This needs the program $tool. Install it and start again."
  done

  # Not in /tmp, where some systems run no programs.
  folder=$(mktemp -d "$HOME/.mergeyard-install.XXXXXX")
  trap 'rm -rf "$folder"' EXIT
  cd "$folder"
  echo 'Downloading MergeYard.'
  curl -fsSL --fail-early --retry 3 --remote-name-all "${from%/}/SHA256SUMS" "${from%/}/$name.tar.gz" ||
    fail "MergeYard could not be downloaded from $from."
  grep -E "^[0-9a-f]{64} [ *]$name\.tar\.gz\$" SHA256SUMS >expected ||
    fail 'This release has no checksum for the package. Nothing was installed.'
  sha256sum --check --status expected ||
    fail 'The package is not the one that the release names. Nothing was installed. Try again.'
  tar -xzf "$name.tar.gz" --no-same-owner

  export MERGEYARD_INSTALLER="curl -fsSL $latest/install.sh | bash -s --"
  # This script is the input. Questions need the terminal, if there is one.
  if { : </dev/tty; } 2>/dev/null; then
    bash "$name/install.sh" "$@" </dev/tty
  else
    bash "$name/install.sh" "$@" </dev/null
  fi
}
{ main "$@"; }
