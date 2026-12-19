#Requires -Version 7
# Builds Lever's unsigned per-user Windows setup, with the Lever CLI inside, and the standalone CLI
# zip a release attaches. Run on a Windows machine of the architecture it builds, from anywhere in
# the repository, after `bun install --frozen-lockfile`.
#
#   pwsh script/lever/package-windows.ps1 [-Out <folder>] [-Arch x64|arm64]
#
# -Out defaults to dist/windows (gitignored). -Arch defaults to this machine's, and must be it: the
# CLI embeds this machine's native packages and the app's `--version` check runs here.
#
# Environment:
#   LEVER_VERSION          version to stamp (default: packages/lever/package.json's)
#   OPENCODE_RUNE_PROFILE  Cargo profile for the app (default: release-thin; `release` is fat LTO)
#
# Writes to -Out:
#   release/Lever-<version>-windows-<arch>-setup.exe  the setup (docs/lever/release-assets.md)
#   release/lever-cli-<version>-windows-<arch>.zip    lever.exe, LICENSE and NOTICE
#   SHA256SUMS.txt                                    both release files
#   package/                                          package.ps1's output: the setup, and the install
#                                                     folder as .zip and .tar.zst (not released)
#   cli/                                              the CLI build
#
# The setup installs to %LOCALAPPDATA%\Programs\Lever with no administrator prompt, as Lever.exe
# with lever-cli.exe beside it (docs/lever/windows-release.md). The CLI is built headless
# (--skip-web-ui), as on macOS: the desktop app is native and does not need the Rune Web bundle.
param(
    [string] $Out = '',
    [ValidateSet('', 'x64', 'arm64')] [string] $Arch = ''
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

if (-not $IsWindows) { throw 'package-windows.ps1 builds on Windows only' }
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$desktop = Join-Path $root 'packages/desktop'
if (-not $Out) { $Out = Join-Path $root 'dist/windows' }
New-Item -ItemType Directory -Force $Out | Out-Null
$Out = (Resolve-Path $Out).Path

$hostArch = if ([Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq 'Arm64') { 'arm64' } else { 'x64' }
if (-not $Arch) { $Arch = $hostArch }
if ($Arch -ne $hostArch) { throw "package-windows.ps1 builds $Arch on a $Arch machine only (this one is $hostArch)" }
$triple = @{ x64 = 'x86_64-pc-windows-msvc'; arm64 = 'aarch64-pc-windows-msvc' }[$Arch]

$bunVersion = (& bun --version | Out-String).Trim()
if ($bunVersion -notlike '1.4.*') { throw "bun $bunVersion is first on PATH; the CLI build needs bun 1.4.x (package.json packageManager)" }
$bunArch = (& bun -p 'process.arch' | Out-String).Trim()
if ($bunArch -ne $Arch) { throw "bun runs as $bunArch on this $Arch machine; it would install and embed $bunArch native packages" }
Push-Location $desktop
try {
    $rustHost = ((& rustc -vV) | Where-Object { $_ -like 'host: *' }) -replace '^host: ', ''
} finally {
    Pop-Location
}
if ($rustHost -ne $triple) { throw "rustc's host is '$rustHost', expected $triple (rustup set default-host $triple)" }

$version = if ($env:LEVER_VERSION) { $env:LEVER_VERSION } else { (Get-Content -Raw (Join-Path $root 'packages/lever/package.json') | ConvertFrom-Json).version }
$version = $version -replace '^v', ''
if ($version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$') { throw "LEVER_VERSION must look like 1.2.3 or 1.2.3-rc.1, got '$version'" }
$appProfile = if ($env:OPENCODE_RUNE_PROFILE) { $env:OPENCODE_RUNE_PROFILE } else { 'release-thin' }
Write-Host "Packaging Lever $version for Windows $Arch (app profile $appProfile) into $Out"

function With-Env([hashtable] $Vars, [scriptblock] $Body) {
    $saved = @{}
    foreach ($name in $Vars.Keys) {
        $saved[$name] = [Environment]::GetEnvironmentVariable($name)
        [Environment]::SetEnvironmentVariable($name, $Vars[$name])
    }
    try { & $Body } finally {
        foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
    }
}

# 1. The standalone CLI. --skip-install: `bun install` already put this machine's native packages in
# place. x64 is the baseline (no AVX2) build, the one upstream bundles in its Windows app.
$cliTarget = if ($Arch -eq 'x64') { 'windows-x64-baseline' } else { 'windows-arm64' }
$cliOut = Join-Path $Out 'cli'
With-Env @{ OPENCODE_TARGET = $cliTarget; OPENCODE_VERSION = $version; OPENCODE_CHANNEL = 'latest' } {
    Push-Location (Join-Path $root 'packages/cli')
    try {
        & bun run script/build.ts --skip-install --skip-web-ui "--outdir=$cliOut"
        if ($LASTEXITCODE -ne 0) { throw 'the CLI build failed' }
    } finally {
        Pop-Location
    }
}
$cliBin = Join-Path $cliOut "cli-$cliTarget/bin/opencode.exe"
$cliReported = (& $cliBin --version | Out-String).Trim()
if ($cliReported -ne "lever v$version") { throw "the CLI reported '$cliReported', expected 'lever v$version'" }

# 2. The app and its setup. package.ps1 checks `Lever.exe --version` against the crate version, which
# set-crate-version.sh stamps into apps/desktop/Cargo.toml and Cargo.lock; both are put back after.
$manifest = Join-Path $desktop 'apps/desktop/Cargo.toml'
$lock = Join-Path $desktop 'Cargo.lock'
$saved = @{ $manifest = [IO.File]::ReadAllBytes($manifest); $lock = [IO.File]::ReadAllBytes($lock) }
$bash = Join-Path $env:ProgramFiles 'Git\bin\bash.exe'
if (-not (Test-Path -LiteralPath $bash)) { throw "no Git Bash at $bash (set-crate-version.sh is a POSIX script)" }
$package = Join-Path $Out 'package'
try {
    & $bash (Join-Path $desktop 'apps/desktop/scripts/set-crate-version.sh').Replace('\', '/') $desktop.Replace('\', '/') $version
    if ($LASTEXITCODE -ne 0) { throw 'set-crate-version.sh failed' }
    With-Env @{
        OPENCODE_RUNE_VERSION       = $version
        OPENCODE_RUNE_BUILD_CHANNEL = 'stable'
        OPENCODE_RUNE_CLI_BIN       = $cliBin
        OPENCODE_RUNE_BUNDLE_CLI    = '1'
    } {
        Push-Location $desktop
        try {
            & (Join-Path $desktop 'apps/installer/scripts/package.ps1') -Out $package -Arch $Arch -Profile $appProfile
        } finally {
            Pop-Location
        }
    }
} finally {
    foreach ($file in $saved.Keys) { [IO.File]::WriteAllBytes($file, $saved[$file]) }
}

# 3. The release files, and nothing else, in release/ (script/lever/release-files.sh).
$release = Join-Path $Out 'release'
Remove-Item -Recurse -Force $release -ErrorAction SilentlyContinue
New-Item -ItemType Directory $release | Out-Null
$setupName = "Lever-$version-windows-$Arch-setup.exe"
Copy-Item (Join-Path $package $setupName) (Join-Path $release $setupName)

$zipName = "lever-cli-$version-windows-$Arch.zip"
$cliStage = Join-Path $Out 'cli-zip'
Remove-Item -Recurse -Force $cliStage -ErrorAction SilentlyContinue
New-Item -ItemType Directory $cliStage | Out-Null
Copy-Item $cliBin (Join-Path $cliStage 'lever.exe')
Copy-Item (Join-Path $root 'LICENSE') (Join-Path $cliStage 'LICENSE')
Copy-Item (Join-Path $root 'NOTICE') (Join-Path $cliStage 'NOTICE')
Compress-Archive -Path (Join-Path $cliStage 'lever.exe'), (Join-Path $cliStage 'LICENSE'), (Join-Path $cliStage 'NOTICE') -DestinationPath (Join-Path $release $zipName) -CompressionLevel Optimal
Remove-Item -Recurse -Force $cliStage

$sums = foreach ($name in @($setupName, $zipName)) {
    '{0}  {1}' -f (Get-FileHash -Algorithm SHA256 (Join-Path $release $name)).Hash.ToLowerInvariant(), $name
}
Set-Content -LiteralPath (Join-Path $Out 'SHA256SUMS.txt') -Value $sums -Encoding ascii
foreach ($name in @($setupName, $zipName)) {
    '{0}  {1:N0} bytes' -f $name, (Get-Item (Join-Path $release $name)).Length
}
$sums
