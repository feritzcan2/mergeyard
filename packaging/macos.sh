#!/bin/bash
set -euo pipefail
export CARGO_TARGET_DIR="$PWD/target"
profile=${1:-debug}
flags=()
if [[ $profile == release ]]; then flags+=(--release); elif [[ $profile != debug ]]; then exit 2; fi
cargo build --locked ${flags[@]+"${flags[@]}"}
cargo build --locked --manifest-path macos/Cargo.toml ${flags[@]+"${flags[@]}"}
app="$CARGO_TARGET_DIR/$profile/MergeYard.app"
dir="$app/Contents"
mkdir -p "$dir/MacOS" "$dir/Resources"
install -m 755 "$CARGO_TARGET_DIR/$profile/mergeyard-macos" "$dir/MacOS/MergeYard"
install -m 755 "$CARGO_TARGET_DIR/$profile/mergeyard" "$dir/MacOS/mergeyard-engine"
cat > "$dir/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>MergeYard</string>
<key>CFBundleName</key><string>MergeYard</string>
<key>CFBundleIdentifier</key><string>app.mergeyard.desktop</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>0.1.0</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
identity=${MERGEYARD_SIGN_IDENTITY:--}
codesign --force --options runtime --sign "$identity" "$dir/MacOS/mergeyard-engine"
lima_root=${LIMA_PREFIX:-/opt/homebrew/opt/lima}
lima="$dir/Resources/lima"
mkdir -p "$lima/bin" "$lima/share/lima"
install -m 755 "$lima_root/bin/limactl" "$lima/bin/limactl"
cp "$lima_root/LICENSE" "$lima_root/NOTICE" "$lima"
cp -R "$lima_root/share/lima/templates" "$lima/share/lima/"
codesign --force --options runtime --entitlements packaging/lima.plist --sign "$identity" "$lima/bin/limactl"
codesign --force --options runtime --sign "$identity" "$app"
codesign --verify --deep --strict "$app"
