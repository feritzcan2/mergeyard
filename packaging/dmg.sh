#!/bin/bash
set -euo pipefail
pnpm ui
bash packaging/macos.sh release
out="$PWD/target/release"
stage=$(mktemp -d "$out/dmg.XXXXXX")
mkdir "$stage/image"
ditto "$out/MergeYard.app" "$stage/image/MergeYard.app"
# Apple checks the file, and the result is attached to what people open.
notarize() {
  local result
  result=$(xcrun notarytool submit "$1" --keychain-profile "$MERGEYARD_NOTARY_PROFILE" --wait --timeout 30m --output-format json)
  if [[ $(jq -r .status <<<"$result") != Accepted ]]; then
    echo "Apple did not accept $1: $result" >&2
    xcrun notarytool log "$(jq -r .id <<<"$result")" --keychain-profile "$MERGEYARD_NOTARY_PROFILE" >&2 || true
    return 1
  fi
  xcrun stapler staple "$2"
}
# The app carries its own result, because it leaves the image.
if [[ -n ${MERGEYARD_NOTARY_PROFILE:-} ]]; then
  ditto -c -k --keepParent "$stage/image/MergeYard.app" "$stage/MergeYard.zip"
  notarize "$stage/MergeYard.zip" "$stage/image/MergeYard.app"
fi
ln -s /Applications "$stage/image/Applications"
hdiutil create -quiet -format UDZO -volname MergeYard -srcfolder "$stage/image" "$stage/MergeYard.dmg"
if [[ -n ${MERGEYARD_SIGN_IDENTITY:-} ]]; then
  codesign --sign "$MERGEYARD_SIGN_IDENTITY" "$stage/MergeYard.dmg"
  codesign --verify "$stage/MergeYard.dmg"
fi
if [[ -n ${MERGEYARD_NOTARY_PROFILE:-} ]]; then notarize "$stage/MergeYard.dmg" "$stage/MergeYard.dmg"; fi
hdiutil verify "$stage/MergeYard.dmg"
mount=$(mktemp -d /private/tmp/mergeyard-mount.XXXXXX)
hdiutil attach -nobrowse -readonly -mountpoint "$mount" "$stage/MergeYard.dmg"
trap 'hdiutil detach "$mount"' EXIT
codesign --verify --deep --strict "$mount/MergeYard.app"
if [[ -n ${MERGEYARD_NOTARY_PROFILE:-} ]]; then
  xcrun stapler validate "$mount/MergeYard.app"
  spctl --assess --type execute --verbose "$mount/MergeYard.app"
fi
test -L "$mount/Applications"
# Without it the app cannot run jobs in containers.
test -x "$mount/MergeYard.app/Contents/Resources/mergeyard-linux-aarch64"
hdiutil detach "$mount"
trap - EXIT
rmdir "$mount"
mv "$stage/MergeYard.dmg" "$out/MergeYard.dmg"
shasum -a 256 "$out/MergeYard.dmg"
