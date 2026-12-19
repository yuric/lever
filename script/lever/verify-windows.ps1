#Requires -Version 7
# Checks a Lever Windows release on this machine: the setup installs silently, for this user, with
# no administrator; the installed app and its bundled CLI report the version; Apps & features, the
# Start menu, the URL scheme and the notification identity are Lever's and nobody else's; the
# uninstaller removes it all; and the CLI zip holds lever.exe, LICENSE and NOTICE.
#
#   pwsh script/lever/verify-windows.ps1 -Release <folder> -Diag <folder> [-Version <v>] [-Arch x64|arm64]
#
# -Release holds Lever-<v>-windows-<arch>-setup.exe and lever-cli-<v>-windows-<arch>.zip
# (script/lever/package-windows.ps1). -Diag gets the setup and uninstall logs, the registry entries
# the setup wrote, the app's first-run logs and a screenshot, and summary.txt.
#
# It installs into the real per-user locations (%LOCALAPPDATA%\Programs\Lever, HKCU) and removes
# what it installed, so run it on a throwaway machine such as a GitHub runner. It stops if Lever is
# installed already. The installed app is started once, with its folders in a scratch root
# (RUNE_DIRS_ROOT), to see that it opens a window and starts its server from the bundled CLI.
param(
    [Parameter(Mandatory)] [string] $Release,
    [Parameter(Mandatory)] [string] $Diag,
    [string] $Version = $env:LEVER_VERSION,
    [ValidateSet('', 'x64', 'arm64')] [string] $Arch = ''
)
$ErrorActionPreference = 'Stop'

if (-not $IsWindows) { throw 'verify-windows.ps1 runs on Windows only' }
$hostArch = if ([Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq 'Arm64') { 'arm64' } else { 'x64' }
if (-not $Arch) { $Arch = $hostArch }
if ($Arch -ne $hostArch) { throw "a $Arch build is checked on a $Arch machine (this one is $hostArch)" }
$Version = "$Version" -replace '^v', ''
if (-not $Version) { throw 'Pass -Version or set LEVER_VERSION' }
$Release = (Resolve-Path $Release).Path
New-Item -ItemType Directory -Force $Diag | Out-Null
$Diag = (Resolve-Path $Diag).Path
# RUNNER_TEMP has no 8.3 short names in it (a runner's %TEMP% is C:\Users\RUNNER~1\...), so the
# paths the setup registers compare as written.
$scratch = Join-Path $(if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }) "lever-verify-$PID"
New-Item -ItemType Directory -Force $scratch | Out-Null

$setup = Join-Path $Release "Lever-$Version-windows-$Arch-setup.exe"
$cliZip = Join-Path $Release "lever-cli-$Version-windows-$Arch.zip"
$machine = @{ x64 = 0x8664; arm64 = 0xAA64 }[$Arch]
$appId = 'com.ycstudios.lever'
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$classes = 'HKCU:\Software\Classes'
$programs = Join-Path $env:LOCALAPPDATA 'Programs'
$defaultRoot = Join-Path $programs 'Lever'
$startMenu = [Environment]::GetFolderPath('Programs')
$desktopDir = [Environment]::GetFolderPath('Desktop')
$foreign = 'opencode|anomaly'

$summary = [Collections.Generic.List[string]]::new()
function Note([string] $Line) {
    Write-Host $Line
    $summary.Add($Line)
    Set-Content -LiteralPath (Join-Path $Diag 'summary.txt') -Value $summary -Encoding utf8
}
function Pass([string] $Line) { Note "ok    $Line" }
function Fail([string] $Line) { Note "FAIL  $Line"; throw $Line }
function Expect([bool] $Condition, [string] $Line) { if ($Condition) { Pass $Line } else { Fail $Line } }

# The PE image's machine (IMAGE_FILE_HEADER.Machine): 0x8664 x64, 0xAA64 Arm64.
function Get-Machine([string] $Path) {
    $stream = [IO.File]::OpenRead($Path)
    try {
        $reader = [IO.BinaryReader]::new($stream)
        $stream.Position = 0x3C
        $stream.Position = $reader.ReadInt32()
        if ($reader.ReadUInt32() -ne 0x4550) { throw "$Path is not a PE image" }
        return [int]$reader.ReadUInt16()
    } finally {
        $stream.Dispose()
    }
}
function Expect-Machine([string] $Path) {
    $found = Get-Machine $Path
    Expect ($found -eq $machine) ('{0} is {1} code (machine 0x{2:X4})' -f (Split-Path -Leaf $Path), $Arch, $found)
}

# Starts a program with each argument quoted as needed and waits for it alone (not for what it
# starts). With -Output, what it prints goes to that file.
function Invoke-Program([string] $File, [string[]] $Arguments, [int] $TimeoutSeconds = 600, [string] $Output = '') {
    $info = [Diagnostics.ProcessStartInfo]::new($File)
    foreach ($argument in $Arguments) { $info.ArgumentList.Add($argument) }
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = [bool]$Output
    $info.RedirectStandardError = [bool]$Output
    $process = [Diagnostics.Process]::Start($info)
    if ($Output) {
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
    }
    if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
        $process.Kill()
        Fail "$File $($Arguments -join ' ') did not finish in $TimeoutSeconds s"
    }
    if ($Output) {
        # A detached child that kept the pipes open must not hold this up.
        $text = @($stdout, $stderr | ForEach-Object { if ($_.Wait(5000)) { $_.Result } })
        Add-Content -LiteralPath $Output -Value "> $File $($Arguments -join ' ') (exit $($process.ExitCode))", $text
    }
    return $process.ExitCode
}
function Get-Reported([string] $Exe) { return (& $Exe --version | Out-String).Trim() }

# The names in a folder or under a registry key, kept an array (`,`) however many there are.
function Get-Names([string] $Path) {
    if (Test-Path -LiteralPath $Path) { return , @(Get-ChildItem -LiteralPath $Path -Name -Force) }
    return , @()
}
# What an install could add: Apps & features entries, URL schemes and other classes, notification
# identities, toast activators, install folders, shortcuts, and settings folders.
function Get-Snapshot {
    [ordered]@{
        'HKCU Uninstall'          = Get-Names $uninstallKey
        'HKCU Classes'            = Get-Names $classes
        'HKCU AppUserModelId'     = Get-Names "$classes\AppUserModelId"
        'HKCU CLSID'              = Get-Names "$classes\CLSID"
        'HKCU Software'           = Get-Names 'HKCU:\Software'
        '%LOCALAPPDATA%\Programs' = Get-Names $programs
        'Start menu'              = Get-Names $startMenu
        'Desktop'                 = Get-Names $desktopDir
        '%APPDATA%'               = Get-Names $env:APPDATA
        '%LOCALAPPDATA%'          = Get-Names $env:LOCALAPPDATA
    }
}
# What $After has that $Before had not, place by place (registry names compare case-insensitively).
function Get-Added($Before, $After) {
    $added = [ordered]@{}
    foreach ($place in $After.Keys) {
        $seen = [Collections.Generic.HashSet[string]]::new([string[]] $Before[$place], [StringComparer]::OrdinalIgnoreCase)
        $new = @($After[$place] | Where-Object { -not $seen.Contains($_) })
        if ($new.Count) { $added[$place] = $new }
    }
    return $added
}
# Where the setup writes (the registry, the install folder, the shortcuts), nothing may be named
# after OpenCode. In %APPDATA% and %LOCALAPPDATA% the app's first runs make folders of their own;
# they are listed, and one named after OpenCode is reported.
$installPlaces = @('HKCU Uninstall', 'HKCU Classes', 'HKCU AppUserModelId', 'HKCU CLSID', '%LOCALAPPDATA%\Programs', 'Start menu', 'Desktop')
function Check-Added($Added, [string] $When) {
    foreach ($place in $Added.Keys) {
        Note "      added to ${place} ${When}: $($Added[$place] -join ', ')"
        $named = @($Added[$place] | Where-Object { $_ -match $foreign })
        if (-not $named.Count) { continue }
        if ($place -in $installPlaces) { Fail "$When added OpenCode-named $place entries: $($named -join ', ')" }
        Note "WARN  $When added OpenCode-named $place entries: $($named -join ', ')"
    }
}
function Export-Key([string] $Key, [string] $Name) {
    $file = Join-Path $Diag "$Name.reg"
    & reg.exe export $Key $file /y | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail "reg export $Key failed" }
    return (Get-Content -LiteralPath $file -Raw)
}
function Wait-Until([scriptblock] $Condition, [int] $Seconds) {
    $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
    while ([DateTime]::UtcNow -lt $deadline) {
        if (& $Condition) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return [bool](& $Condition)
}
function Get-ProcessesUnder([string] $Folder) {
    $prefix = $Folder.TrimEnd('\') + '\'
    @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) })
}

# Checks one install at $Root: its files, what the app and the CLI report, and its registration.
function Check-Install([string] $Root, [string] $Label) {
    foreach ($file in 'Lever.exe', 'Lever.dll', 'lever-cli.exe', 'lever-cli.version', 'install.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'notification-icon.png', 'i18n') {
        Expect (Test-Path -LiteralPath (Join-Path $Root $file)) "$Label has $file"
    }
    $other = @(Get-ChildItem -LiteralPath $Root -Name -Force | Where-Object { $_ -match $foreign })
    Expect ($other.Count -eq 0) "$Label has no OpenCode-named file ($((Get-ChildItem -LiteralPath $Root -Name -Force) -join ', '))"
    foreach ($file in 'Lever.exe', 'Lever.dll', 'lever-cli.exe') { Expect-Machine (Join-Path $Root $file) }
    $app = Get-Reported (Join-Path $Root 'Lever.exe')
    Expect ($app -eq "lever $Version (stable)") "$Label Lever.exe --version: $app"
    $cli = Get-Reported (Join-Path $Root 'lever-cli.exe')
    Expect ($cli -eq "lever v$Version") "$Label lever-cli.exe --version: $cli"
    $cliVersion = (Get-Content -LiteralPath (Join-Path $Root 'lever-cli.version') -Raw).Trim()
    Expect ($cliVersion -eq $Version) "$Label lever-cli.version: $cliVersion"
    $receipt = Get-Content -LiteralPath (Join-Path $Root 'install.json') -Raw
    Copy-Item -LiteralPath (Join-Path $Root 'install.json') (Join-Path $Diag "install-$Label.json")
    Expect ($receipt -notmatch $foreign) "$Label install.json names no OpenCode product"

    $entry = Get-ItemProperty -LiteralPath "$uninstallKey\$appId"
    Expect ($entry.DisplayName -eq 'Lever') "Apps & features DisplayName: $($entry.DisplayName)"
    Expect ($entry.Publisher -eq 'Lever') "Apps & features Publisher: $($entry.Publisher)"
    Expect ($entry.DisplayVersion -eq $Version) "Apps & features DisplayVersion: $($entry.DisplayVersion)"
    Expect ([IO.Path]::GetFullPath($entry.InstallLocation).TrimEnd('\') -eq $Root.TrimEnd('\')) "Apps & features InstallLocation: $($entry.InstallLocation)"
    $exe = Join-Path $Root 'Lever.exe'
    Expect ($entry.UninstallString -eq "`"$exe`" --uninstall") "Apps & features UninstallString: $($entry.UninstallString)"
    Expect ($entry.QuietUninstallString -eq "`"$exe`" --uninstall --quiet") "Apps & features QuietUninstallString: $($entry.QuietUninstallString)"
    Note "      Apps & features URLInfoAbout: $($entry.URLInfoAbout); DisplayIcon: $($entry.DisplayIcon)"
    $text = Export-Key "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\$appId" "uninstall-entry-$Label"
    Expect ($text -notmatch $foreign) "the uninstall entry names no OpenCode product"

    $link = Join-Path $startMenu 'Lever.lnk'
    Expect (Test-Path -LiteralPath $link) "Start menu shortcut $link"
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
    Expect ($shortcut.TargetPath -eq $exe) "the shortcut starts $($shortcut.TargetPath)"
    Expect (-not (Test-Path -LiteralPath (Join-Path $desktopDir 'Lever.lnk'))) 'no desktop shortcut (it is opt-in)'

    $command = (Get-ItemProperty -LiteralPath "$classes\lever\shell\open\command").'(default)'
    Expect ($command -eq "`"$exe`" `"%1`"") "lever:// opens $command"
    $text = Export-Key 'HKCU\Software\Classes\lever' "scheme-$Label"
    Expect ($text -notmatch $foreign) 'the lever scheme names no OpenCode product'

    $aumid = Get-ItemProperty -LiteralPath "$classes\AppUserModelId\$appId"
    Note "      AppUserModelId\$appId DisplayName: $($aumid.DisplayName); CustomActivator: $($aumid.CustomActivator)"
    Expect ($aumid.DisplayName -eq 'Lever') "the notification identity is named $($aumid.DisplayName)"
    $text = Export-Key "HKCU\Software\Classes\AppUserModelId\$appId" "aumid-$Label"
    Expect ($text -notmatch $foreign) 'the notification identity names no OpenCode product'
    $server = (Get-ItemProperty -LiteralPath "$classes\CLSID\$($aumid.CustomActivator)\LocalServer32").'(default)'
    Expect ($server -eq "`"$exe`" --toast-activated") "toast activator $($aumid.CustomActivator) starts $server"
    $text = Export-Key "HKCU\Software\Classes\CLSID\$($aumid.CustomActivator)" "toast-activator-$Label"
    Expect ($text -notmatch $foreign) 'the toast activator names no OpenCode product'
    return $aumid.CustomActivator
}

# Runs the QuietUninstallString Apps & features has and waits for the install to go. The app's
# `--uninstall` is rune-update's (`win_install::cli`, ahead of the app's own in `run_native`): it
# takes `--root`, `--quiet` and `--purge`, and a helper copied to %TEMP% unregisters and deletes.
function Invoke-Uninstall([string] $Root, [string] $Label, [string] $Activator) {
    $quiet = (Get-ItemProperty -LiteralPath "$uninstallKey\$appId").QuietUninstallString
    if ($quiet -notmatch '^"([^"]+)" (.+)$') { Fail "unexpected QuietUninstallString: $quiet" }
    $exe = $Matches[1]
    $log = Join-Path $Diag "uninstall-$Label.log"
    $code = Invoke-Program $exe @($Matches[2] -split ' ') 180 $log
    if ($code -ne 0) {
        # --quiet prints nothing: the same without it says why.
        $null = Invoke-Program $exe @('--uninstall') 180 $log
        Note "      $(Get-Content -LiteralPath $log -Raw)"
    }
    Expect ($code -eq 0) "$Label uninstall ($quiet) exited $code"
    $gone = Wait-Until { -not (Test-Path -LiteralPath $Root) } 120
    Expect $gone "$Label uninstall removed $Root"
    Expect (-not (Test-Path -LiteralPath "$uninstallKey\$appId")) "$Label uninstall removed the Apps & features entry"
    Expect (-not (Test-Path -LiteralPath (Join-Path $startMenu 'Lever.lnk'))) "$Label uninstall removed the Start menu shortcut"
    Expect (-not (Test-Path -LiteralPath "$classes\lever")) "$Label uninstall removed the lever scheme"
    Expect (-not (Test-Path -LiteralPath "$classes\AppUserModelId\$appId")) "$Label uninstall removed the notification identity"
    Expect (-not (Test-Path -LiteralPath "$classes\CLSID\$Activator")) "$Label uninstall removed the toast activator"
    $name = Split-Path -Leaf $Root
    $left = @(Get-ChildItem -LiteralPath (Split-Path -Parent $Root) -Name -Force | Where-Object { $_ -like ".$name.*" })
    Expect ($left.Count -eq 0) "$Label uninstall left no staging folders beside the install ($($left -join ', '))"
}

# Starts the installed app with its folders in a scratch root and a scratch home for its CLI, and
# sees it open a window and start `lever-cli serve --service` from its bundled CLI. Leaves a
# screenshot and the app's logs in -Diag. Reported, not required: a runner may have no GPU.
function Check-Launch([string] $Root) {
    $home_ = Join-Path $scratch 'home'
    $dirs = Join-Path $scratch 'rune'
    New-Item -ItemType Directory -Force $home_, $dirs | Out-Null
    $vars = @{
        RUNE_DIRS_ROOT  = $dirs
        USERPROFILE     = $home_
        HOME            = $home_
        LEVER_HOME      = Join-Path $home_ '.lever'
        XDG_CONFIG_HOME = Join-Path $home_ '.config'
        XDG_DATA_HOME   = Join-Path $home_ '.local\share'
        XDG_STATE_HOME  = Join-Path $home_ '.local\state'
        XDG_CACHE_HOME  = Join-Path $home_ '.cache'
    }
    $saved = @{}
    foreach ($name in $vars.Keys) { $saved[$name] = [Environment]::GetEnvironmentVariable($name); [Environment]::SetEnvironmentVariable($name, $vars[$name]) }
    $app = $null
    $servers = @()
    try {
        $app = Start-Process -FilePath (Join-Path $Root 'Lever.exe') -WorkingDirectory $home_ -PassThru `
            -RedirectStandardOutput (Join-Path $Diag 'app-stdout.log') -RedirectStandardError (Join-Path $Diag 'app-stderr.log')
        $null = $app.Handle
        $window = Wait-Until { $app.Refresh(); $app.HasExited -or $app.MainWindowHandle -ne [IntPtr]::Zero } 90
        if ($app.HasExited) {
            Note "WARN  Lever.exe exited with $($app.ExitCode) before it opened a window (app-stderr.log)"
            return
        }
        if ($window) {
            Note "ok    Lever.exe (pid $($app.Id)) opened a window titled '$($app.MainWindowTitle)'"
            if ($app.MainWindowTitle -notmatch 'Lever') { Note "WARN  the window title does not say Lever: '$($app.MainWindowTitle)'" }
        } else {
            Note 'WARN  Lever.exe opened no window in 90 s'
        }
        $found = Wait-Until {
            $script:servers = @(Get-ProcessesUnder $dirs | Where-Object { $_.Name -eq 'lever-cli.exe' -and $_.CommandLine -match 'serve --service' })
            $script:servers.Count -gt 0
        } 120
        $servers = $script:servers
        if ($found) {
            $staged = $servers[0].ExecutablePath
            $same = (Get-FileHash $staged).Hash -eq (Get-FileHash (Join-Path $Root 'lever-cli.exe')).Hash
            Note "ok    the app started its server: pid $($servers[0].ProcessId), $staged$(if ($same) { ', the bundled lever-cli.exe' } else { ' (not the bundled lever-cli.exe!)' })"
        } else {
            Note 'WARN  the app started no lever-cli serve --service in 120 s'
        }
        Start-Sleep -Seconds 5
        # The window's own pixels (PrintWindow with PW_RENDERFULLCONTENT), even under another window:
        # a fresh runner can show Windows' first-run privacy screen on top of everything.
        try {
            $app.Refresh()
            if ($app.MainWindowHandle -eq [IntPtr]::Zero) { throw 'no window' }
            Add-Type -AssemblyName System.Drawing
            Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class LeverWindowShot {
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
}
'@
            $rect = [LeverWindowShot+Rect]::new()
            $null = [LeverWindowShot]::GetWindowRect($app.MainWindowHandle, [ref] $rect)
            $bitmap = [Drawing.Bitmap]::new($rect.Right - $rect.Left, $rect.Bottom - $rect.Top)
            $graphics = [Drawing.Graphics]::FromImage($bitmap)
            $dc = $graphics.GetHdc()
            $printed = [LeverWindowShot]::PrintWindow($app.MainWindowHandle, $dc, 2)
            $graphics.ReleaseHdc($dc)
            $bitmap.Save((Join-Path $Diag 'app.png'), [Drawing.Imaging.ImageFormat]::Png)
            $graphics.Dispose(); $bitmap.Dispose()
            Note "      app.png: the window, $($rect.Right - $rect.Left)x$($rect.Bottom - $rect.Top)$(if (-not $printed) { ' (PrintWindow failed)' })"
        } catch {
            Note "      no screenshot: $($_.Exception.Message)"
        }
    } finally {
        # The app first, so it does not start its server again, then the server, which outlives
        # the app by design, then anything else still running from the scratch root.
        if ($app -and -not $app.HasExited) {
            $null = $app.CloseMainWindow()
            if (-not $app.WaitForExit(15000)) { $app.Kill($true) }
        }
        foreach ($server in @($servers | Select-Object -First 1)) {
            $null = Invoke-Program $server.ExecutablePath @('service', 'stop') 60 (Join-Path $Diag 'service-stop.log')
        }
        foreach ($left in Get-ProcessesUnder $dirs) { Stop-Process -Id $left.ProcessId -Force -ErrorAction SilentlyContinue }
        foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
        $logs = Join-Path $Diag 'app-logs'
        Get-ChildItem -LiteralPath $dirs -Recurse -File -Include '*.log', '*.jsonl', '*.txt' -ErrorAction SilentlyContinue |
            Where-Object { $_.Length -lt 4MB } |
            ForEach-Object {
                $relative = [IO.Path]::GetRelativePath($dirs, $_.FullName)
                $dest = Join-Path $logs $relative
                New-Item -ItemType Directory -Force (Split-Path -Parent $dest) | Out-Null
                Copy-Item -LiteralPath $_.FullName $dest
            }
        Note "      the app's scratch root held: $((Get-ChildItem -LiteralPath $dirs -Name -ErrorAction SilentlyContinue) -join ', ')"
    }
}

Note "Lever $Version, Windows $Arch ($([Environment]::OSVersion.VersionString)), as $([Environment]::UserName)"
Expect (Test-Path -LiteralPath $setup) "the setup is $setup ($('{0:N0}' -f (Get-Item $setup).Length) bytes)"
Expect (Test-Path -LiteralPath $cliZip) "the CLI zip is $cliZip ($('{0:N0}' -f (Get-Item $cliZip).Length) bytes)"
Expect-Machine $setup
Expect (-not (Test-Path -LiteralPath "$uninstallKey\$appId") -and -not (Test-Path -LiteralPath $defaultRoot)) 'Lever is not installed yet'
$setupInfo = (Get-Item $setup).VersionInfo
Note "      the setup's version resource: $($setupInfo.ProductName) $($setupInfo.ProductVersion), $($setupInfo.CompanyName), $($setupInfo.FileDescription), $($setupInfo.OriginalFilename)"
Expect ($setupInfo.CompanyName -eq 'Lever' -and $setupInfo.ProductName -match '^Lever') "the setup's version resource names Lever"

# 1. The default install: no folder given, as a person double-clicking the setup gets.
$before = Get-Snapshot
$code = Invoke-Program $setup @('--silent', '--log', (Join-Path $Diag 'setup-default.log'))
Expect ($code -eq 0) "the setup (--silent) exited $code"
Expect (Test-Path -LiteralPath $defaultRoot) "the setup installed to $defaultRoot"
$activator = Check-Install $defaultRoot 'default'
$afterInstall = Get-Snapshot
Check-Added (Get-Added $before $afterInstall) 'the setup'
$exeVersion = (Get-Item (Join-Path $defaultRoot 'Lever.exe')).VersionInfo
Note "      Lever.exe's version resource: $($exeVersion.ProductName) $($exeVersion.ProductVersion), $($exeVersion.CompanyName), $($exeVersion.FileDescription), $($exeVersion.OriginalFilename)"
Expect ($exeVersion.CompanyName -eq 'Lever' -and $exeVersion.OriginalFilename -eq 'Lever.exe') "Lever.exe's version resource names Lever"
$settled = Wait-Until { (Get-ProcessesUnder $defaultRoot).Count -eq 0 } 120
Expect $settled 'the setup''s first start (Lever.exe --warm-gpu) has exited'

# 2. The app's first start, from the install.
Check-Launch $defaultRoot
Check-Added (Get-Added $afterInstall (Get-Snapshot)) 'the first start'

# 3. The uninstaller, as Apps & features runs it.
Invoke-Uninstall $defaultRoot 'default' $activator
# Nothing the install added stays: no entry at all in Apps & features, Programs, the Start menu or
# on the desktop, and no Lever- or OpenCode-named class (Windows adds classes of its own).
$stayedAll = Get-Added $before (Get-Snapshot)
foreach ($place in $installPlaces) {
    $stayed = @($stayedAll.Contains($place) ? $stayedAll[$place] : @())
    if ($place -like 'HKCU *' -and $place -ne 'HKCU Uninstall') { $stayed = @($stayed | Where-Object { $_ -match "lever|$foreign" }) }
    Expect ($stayed.Count -eq 0) "after the uninstall, $place has nothing of the install's$(if ($stayed.Count) { " (still: $($stayed -join ', '))" })"
}

# 4. An install into a folder of the user's choosing (--dir), with a space in its name.
$dirRoot = Join-Path $scratch 'Lever Test'
$code = Invoke-Program $setup @('--silent', '--dir', $dirRoot, '--log', (Join-Path $Diag 'setup-dir.log'))
Expect ($code -eq 0) "the setup (--silent --dir) exited $code"
Expect (-not (Test-Path -LiteralPath $defaultRoot)) "--dir left $defaultRoot alone"
$activator = Check-Install $dirRoot 'dir'
$null = Wait-Until { (Get-ProcessesUnder $dirRoot).Count -eq 0 } 120
Invoke-Uninstall $dirRoot 'dir' $activator

# 5. The CLI zip: exactly lever.exe, LICENSE and NOTICE, and the CLI reports the version.
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::OpenRead($cliZip)
try { $entries = @($zip.Entries | ForEach-Object FullName | Sort-Object) } finally { $zip.Dispose() }
$want = @('lever.exe', 'LICENSE', 'NOTICE')
Expect ($entries.Count -eq $want.Count -and -not (Compare-Object $entries $want -CaseSensitive)) "the CLI zip holds $($entries -join ', ')"
$unzipped = Join-Path $scratch 'cli'
Expand-Archive -LiteralPath $cliZip -DestinationPath $unzipped -Force
Expect-Machine (Join-Path $unzipped 'lever.exe')
$cli = Get-Reported (Join-Path $unzipped 'lever.exe')
Expect ($cli -eq "lever v$Version") "the CLI zip's lever.exe --version: $cli"

Remove-Item -Recurse -Force $scratch -ErrorAction SilentlyContinue
Note "Lever $Version for Windows $Arch verified"
