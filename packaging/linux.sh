#!/usr/bin/env bash
set -euo pipefail
arch=${1:-$(uname -m)}
case "$arch" in x86_64|aarch64) ;; *) exit 2 ;; esac
out="$PWD/target/release"
mkdir -p "$out"
stage=$(mktemp -d "$out/linux.XXXXXX")
name="mergeyard-linux-$arch"
mkdir "$stage/$name"
install -m 755 "${2:-$out/mergeyard}" "$stage/$name/mergeyard"
case "$arch" in
  x86_64) file "$stage/$name/mergeyard" | grep -Eq 'ELF 64-bit.*x86-64' ;;
  aarch64) file "$stage/$name/mergeyard" | grep -Eq 'ELF 64-bit.*aarch64' ;;
esac
install -m 755 packaging/install-linux.sh "$stage/$name/install.sh"
install -m 644 packaging/mergeyard.service "$stage/$name/"
(cd "$stage/$name"; shasum -a 256 mergeyard mergeyard.service install.sh >SHA256SUMS)
extra=()
if [[ $(uname) == Darwin ]]; then extra+=(--no-xattrs); fi
COPYFILE_DISABLE=1 tar ${extra[@]+"${extra[@]}"} -C "$stage" -czf "$out/$name.tar.gz" "$name"
shasum -a 256 "$out/$name.tar.gz"
