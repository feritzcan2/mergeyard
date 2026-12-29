# Builds the Windows package from this checkout: the ZIP that automatic updates
# download, the installer that carries the same ZIP, and the manifest that
# points to the ZIP.
#
#   powershell -File packaging/windows.ps1 [-Profile release|debug] [-Linux FILE] [-Url URL]
#
# -Linux is the program for Linux that runs jobs in containers. Without it the
# package has an empty file in its place, which is only for trying things here.
# -Url is the address of the ZIP in its release.
param(
    [ValidateSet('release', 'debug')][string]$Profile = 'release',
    [string]$Linux = '',
    [string]$Url = ''
)
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)

function Run([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program $($Arguments -join ' ') failed with $LASTEXITCODE." }
}

$version = (Select-String -Path Cargo.toml -Pattern '^version = "([^"]+)"' | Select-Object -First 1).Matches[0].Groups[1].Value
if (-not $env:MERGEYARD_BUILD) {
    $commit = (git rev-parse --short=7 HEAD).Trim()
    $env:MERGEYARD_BUILD = "$version-$commit-$([DateTime]::UtcNow.ToString('yyyyMMddHHmmss'))"
}
$build = $env:MERGEYARD_BUILD
# One program without the runtime of Visual C++, which a fresh Windows lacks.
$env:RUSTFLAGS = '-C target-feature=+crt-static'
# The engine and the desktop have separate Cargo manifests. Both must write
# to the same absolute directory, including when tar runs from the stage.
$target = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { 'target' }
$target = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($target)
$flags = @('--locked', '--target-dir', $target)
if ($Profile -eq 'release') { $flags += '--release' }

Run pnpm @('ui')
Run cargo (@('build') + $flags)
Remove-Item Env:MERGEYARD_PAYLOAD -ErrorAction SilentlyContinue
Run cargo (@('build', '--manifest-path', 'windows/Cargo.toml', '--bin', 'mergeyard-app') + $flags)

$out = Join-Path $target "$Profile\windows"
if (Test-Path $out) { Remove-Item -Recurse -Force $out }
$stage = Join-Path $out 'package'
New-Item -ItemType Directory -Force $stage | Out-Null
Copy-Item (Join-Path $target "$Profile\mergeyard.exe") (Join-Path $stage 'mergeyard.exe')
Copy-Item (Join-Path $target "$Profile\mergeyard-app.exe") (Join-Path $stage 'mergeyard-app.exe')
if ($Linux) {
    Copy-Item $Linux (Join-Path $stage 'mergeyard-linux-x86_64')
} else {
    Write-Warning 'Without -Linux this package cannot run jobs in containers.'
    New-Item -ItemType File (Join-Path $stage 'mergeyard-linux-x86_64') | Out-Null
}
$said = (& (Join-Path $stage 'mergeyard.exe') version).Trim()
if ($said -ne $build) { throw "The engine says $said instead of $build." }

$zip = Join-Path $out 'MergeYard-windows-x86_64.zip'
Push-Location $stage
try { Run "$env:SystemRoot\System32\tar.exe" @('-a', '-cf', $zip, 'mergeyard-app.exe', 'mergeyard.exe', 'mergeyard-linux-x86_64') }
finally { Pop-Location }

$env:MERGEYARD_PAYLOAD = $zip
try { Run cargo (@('build', '--manifest-path', 'windows/Cargo.toml', '--bin', 'mergeyard-setup') + $flags) }
finally { Remove-Item Env:MERGEYARD_PAYLOAD }
Copy-Item (Join-Path $target "$Profile\mergeyard-setup.exe") (Join-Path $out 'MergeYard-Setup.exe')

$digest = (Get-FileHash -Algorithm SHA256 $zip).Hash.ToLowerInvariant()
if (-not $Url) { $Url = 'https://example.invalid/MergeYard-windows-x86_64.zip' }
$manifest = [ordered]@{ build = $build; sha256 = $digest; url = $Url; arch = 'x86_64' } | ConvertTo-Json -Compress
[IO.File]::WriteAllText((Join-Path $out 'MergeYard.windows.json'), "$manifest`n")
foreach ($file in 'MergeYard-Setup.exe', 'MergeYard-windows-x86_64.zip') {
    $hash = (Get-FileHash -Algorithm SHA256 (Join-Path $out $file)).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText((Join-Path $out "$file.sha256"), "$hash  $file`n")
}
Remove-Item -Recurse -Force $stage
Write-Output "$build in $out"
