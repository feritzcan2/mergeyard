import Foundation

// Keep the Tauri icon in sync with the artwork used by the macOS package.
let artwork = URL(fileURLWithPath: "docs/brand/mergeyard-icon-1024.png")
let icon = URL(fileURLWithPath: "macos/icons/icon.png")
try Data(contentsOf: artwork).write(to: icon, options: .atomic)
