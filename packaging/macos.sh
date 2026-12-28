#!/bin/bash
set -euo pipefail
export CARGO_TARGET_DIR="$PWD/target"
profile=${1:-debug}
version=$(awk -F '"' '/^version = /{print $2; exit}' Cargo.toml)
export MERGEYARD_BUILD=${MERGEYARD_BUILD:-"$version-$(git rev-parse --short HEAD)-$(date -u +%Y%m%d%H%M%S)"}
[[ $(uname -m) == arm64 ]] || exit 2
flags=()
if [[ $profile == release ]]; then flags+=(--release); elif [[ $profile != debug ]]; then exit 2; fi
cargo build --locked ${flags[@]+"${flags[@]}"}
cargo build --locked --manifest-path macos/Cargo.toml ${flags[@]+"${flags[@]}"}
# Jobs can run in containers, which need this program for Linux.
linux="$CARGO_TARGET_DIR/aarch64-unknown-linux-gnu/$profile/mergeyard"
if [[ $profile == release ]] || PATH="$PWD/target/linux-tools/bin:$PATH" command -v cargo-zigbuild >/dev/null; then
  bash packaging/linux.sh aarch64 "$profile"
else
  linux=''
  echo 'Without cargo-zigbuild this app cannot run jobs in containers. See packaging/linux.sh.' >&2
fi
app="$CARGO_TARGET_DIR/$profile/MergeYard.app"
stage=$(mktemp -d "$CARGO_TARGET_DIR/$profile/app.XXXXXX")
dir="$stage/MergeYard.app/Contents"
mkdir -p "$dir/MacOS" "$dir/Resources"
install -m 755 "$CARGO_TARGET_DIR/$profile/mergeyard-macos" "$dir/MacOS/MergeYard"
install -m 755 "$CARGO_TARGET_DIR/$profile/mergeyard" "$dir/MacOS/mergeyard-engine"
if [[ -n $linux ]]; then install -m 755 "$linux" "$dir/Resources/mergeyard-linux-aarch64"; fi
cmp docs/brand/mergeyard-icon-1024.png macos/icons/icon.png || { echo "Run swift packaging/icon.swift to sync the Mac icon." >&2; exit 1; }
icons=$(mktemp -d "$CARGO_TARGET_DIR/icon.XXXXXX")/MergeYard.iconset
mkdir "$icons"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" macos/icons/icon.png --out "$icons/icon_${size}x${size}.png" >/dev/null
  sips -z "$((size*2))" "$((size*2))" macos/icons/icon.png --out "$icons/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$icons" -o "$dir/Resources/MergeYard.icns"
cat > "$dir/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>MergeYard</string>
<key>CFBundleIconFile</key><string>MergeYard.icns</string>
<key>CFBundleName</key><string>MergeYard</string>
<key>CFBundleIdentifier</key><string>app.mergeyard.desktop</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>$(date -u +%Y%m%d%H%M%S)</string>
<key>CFBundleShortVersionString</key><string>$version</string>
<key>MergeYardBuild</key><string>$MERGEYARD_BUILD</string>
<key>MergeYardRelease</key><$([[ $profile == release ]] && echo true || echo false)/>
<key>LSMinimumSystemVersion</key><string>13.0</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
identity=${MERGEYARD_SIGN_IDENTITY:--}
sign=(codesign --force --options runtime --sign "$identity")
# Apple only accepts signatures with a trusted time.
if [[ $identity == 'Developer ID'* ]]; then sign+=(--timestamp); fi
"${sign[@]}" "$dir/MacOS/mergeyard-engine"
"${sign[@]}" "$stage/MergeYard.app"
codesign --verify --deep --strict "$stage/MergeYard.app"
if [[ -e "$app" ]]; then mv "$app" "$stage/previous.app"; fi
mv "$stage/MergeYard.app" "$app"
