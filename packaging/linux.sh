#!/usr/bin/env bash
# Builds the Linux package for one processor from this checkout, on Linux or,
# with Zig and cargo-zigbuild, on a Mac.
set -euo pipefail
cd "$(dirname "$0")/.."
arch=${1:-$(uname -m)}
arch=${arch/arm64/aarch64}
case "$arch" in x86_64 | aarch64) ;; *) echo 'Expected x86_64 or aarch64.' >&2; exit 2 ;; esac
profile=${2:-release}
case "$profile" in release | debug) ;; *) echo 'Expected release or debug.' >&2; exit 2 ;; esac
# The oldest glibc that the package promises to run with.
glibc=2.35

version=$(awk -F '"' '/^version = /{print $2; exit}' Cargo.toml)
# The install test gives a name, for a release of another time.
MERGEYARD_BUILD=${MERGEYARD_BUILD:-"$version-$(git rev-parse --short HEAD)-$(date -u +%Y%m%d%H%M%S)"}
export MERGEYARD_BUILD
target="$arch-unknown-linux-gnu"
flags=(--locked)
if [[ $profile == release ]]; then flags+=(--release); fi
pnpm ui
export PATH="$PWD/target/linux-tools/bin:$PATH"
if command -v cargo-zigbuild >/dev/null; then
  cargo zigbuild "${flags[@]}" --target "$target.$glibc"
else
  [[ $(uname -sm) == "Linux $arch" ]] ||
    { echo 'Install Zig and run: cargo install --locked cargo-zigbuild --root target/linux-tools' >&2; exit 1; }
  cargo build "${flags[@]}" --target "$target"
fi
build=${CARGO_TARGET_DIR:-$PWD/target}
binary="$build/$target/$profile/mergeyard"

machine=$(od -An -tx1 -j18 -N1 "$binary" | tr -d ' ')
[[ $arch == x86_64 && $machine == 3e || $arch == aarch64 && $machine == b7 ]] ||
  { echo "The program is not for $arch." >&2; exit 1; }
needs=$(LC_ALL=C grep -aoE 'GLIBC_2\.[0-9]+' "$binary" | sort -uV | tail -1)
((${needs#GLIBC_2.} <= ${glibc#2.})) ||
  { echo "The program needs $needs, but the package promises glibc $glibc." >&2; exit 1; }

out="$build/$profile"
mkdir -p "$out"
stage=$(mktemp -d "$out/linux.XXXXXX")
trap 'rm -rf "$stage"' EXIT
name="mergeyard-linux-$arch"
mkdir "$stage/$name"
install -m 755 "$binary" "$stage/$name/mergeyard"
install -m 755 packaging/install-linux.sh "$stage/$name/install.sh"
install -m 644 packaging/mergeyard.service packaging/mergeyard-connect.service \
  packaging/mergeyard.desktop "$stage/$name/"
install -m 644 docs/brand/mergeyard-icon.svg "$stage/$name/mergeyard.svg"
(cd "$stage/$name" && shasum -a 256 -- * >"$stage/SHA256SUMS" && mv "$stage/SHA256SUMS" .)
extra=()
if [[ $(uname) == Darwin ]]; then extra+=(--no-xattrs); fi
COPYFILE_DISABLE=1 tar ${extra[@]+"${extra[@]}"} -C "$stage" -czf "$out/$name.tar.gz" "$name"
# A server with automatic updates off learns from it that there is a new one.
echo "$MERGEYARD_BUILD" >"$out/$name.build"
echo "$MERGEYARD_BUILD needs $needs"
shasum -a 256 "$out/$name.tar.gz"
