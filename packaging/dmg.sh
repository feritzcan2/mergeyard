#!/bin/bash
set -euo pipefail
pnpm ui
bash packaging/macos.sh release
out="$PWD/target/release"
stage=$(mktemp -d "$out/dmg.XXXXXX")
mkdir "$stage/image"
ditto "$out/MergeYard.app" "$stage/image/MergeYard.app"
ln -s /Applications "$stage/image/Applications"
hdiutil create -quiet -format UDZO -volname MergeYard -srcfolder "$stage/image" "$stage/MergeYard.dmg"
if [[ -n ${MERGEYARD_SIGN_IDENTITY:-} ]]; then
  codesign --sign "$MERGEYARD_SIGN_IDENTITY" "$stage/MergeYard.dmg"
  codesign --verify "$stage/MergeYard.dmg"
fi
hdiutil verify "$stage/MergeYard.dmg"
mount=$(mktemp -d /private/tmp/mergeyard-mount.XXXXXX)
hdiutil attach -nobrowse -readonly -mountpoint "$mount" "$stage/MergeYard.dmg"
trap 'hdiutil detach "$mount"' EXIT
codesign --verify --deep --strict "$mount/MergeYard.app"
test -L "$mount/Applications"
# Without it the app cannot run jobs in containers.
test -x "$mount/MergeYard.app/Contents/Resources/mergeyard-linux-aarch64"
hdiutil detach "$mount"
trap - EXIT
rmdir "$mount"
mv "$stage/MergeYard.dmg" "$out/MergeYard.dmg"
shasum -a 256 "$out/MergeYard.dmg"
