#Requires -Version 5.1
<#
.SYNOPSIS
    Installs Desktop and Start Menu shortcuts for Studio on Windows.

.DESCRIPTION
    Creates a shortcut on the user's Desktop and in the Start Menu, pointing to
    pythonw.exe running launch.pyw. The name and the icon come from
    studio.config.json when it exists.
#>
[CmdletBinding()]
param(
    [string]$DesktopDir = [Environment]::GetFolderPath('Desktop'),
    [string]$StartMenuDir = (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'),
    [switch]$WhatIfOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$StudioDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$LauncherPath = Join-Path $StudioDir 'launch.pyw'
$ServerPath = Join-Path $StudioDir 'server.py'

$AppName = 'Studio'
$IconName = 'studio.ico'
$ConfigPath = if ($env:STUDIO_CONFIG) { $env:STUDIO_CONFIG } else { Join-Path $StudioDir 'studio.config.json' }
if (Test-Path -LiteralPath $ConfigPath) {
    $config = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($config.PSObject.Properties['appName']) { $AppName = $config.appName -replace '[<>:"/\\|?*]', ' ' }
    if ($config.PSObject.Properties['icon']) { $IconName = $config.icon }
}
$IconPath = Join-Path $StudioDir $IconName

if (-not (Test-Path -LiteralPath $LauncherPath)) {
    throw "Missing launcher file: $LauncherPath"
}
if (-not (Test-Path -LiteralPath $ServerPath)) {
    throw "Missing server file: $ServerPath"
}
if (-not (Test-Path -LiteralPath $IconPath)) {
    throw "Missing icon file: $IconPath"
}

function Find-PythonW {
    $cmd = Get-Command pythonw.exe -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source)) {
        # Skip Microsoft Store alias stubs that live in WindowsApps and fail silently
        if ($cmd.Source -notlike '*\Microsoft\WindowsApps\*') {
            return $cmd.Source
        }
    }

    $pyCmd = Get-Command python.exe -ErrorAction SilentlyContinue
    if ($pyCmd -and $pyCmd.Source -and ($pyCmd.Source -notlike '*\Microsoft\WindowsApps\*')) {
        $sibling = Join-Path (Split-Path -Parent $pyCmd.Source) 'pythonw.exe'
        if (Test-Path -LiteralPath $sibling) {
            return $sibling
        }
    }

    $pyLauncher = Get-Command py.exe -ErrorAction SilentlyContinue
    if ($pyLauncher) {
        try {
            $exe = & $pyLauncher.Source -3 -c "import sys; print(sys.executable)" 2>$null
            if ($exe) {
                $exe = $exe.Trim()
                $sibling = Join-Path (Split-Path -Parent $exe) 'pythonw.exe'
                if (Test-Path -LiteralPath $sibling) {
                    return $sibling
                }
            }
        } catch {
            # Ignore and fall through
        }
    }

    return $null
}

$PythonW = Find-PythonW
if (-not $PythonW) {
    throw "Could not find pythonw.exe (Python 3). Install Python 3 from python.org or WinGet and re-run this script."
}

function New-StudioShortcut {
    param(
        [Parameter(Mandatory = $true)][string]$ShortcutPath,
        [Parameter(Mandatory = $true)][string]$TargetPath,
        [Parameter(Mandatory = $true)][string]$Arguments,
        [Parameter(Mandatory = $true)][string]$WorkingDirectory,
        [Parameter(Mandatory = $true)][string]$IconLocation,
        [Parameter(Mandatory = $true)][string]$Description
    )

    $parent = Split-Path -Parent $ShortcutPath
    if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }

    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($ShortcutPath)
    $shortcut.TargetPath = $TargetPath
    $shortcut.Arguments = $Arguments
    $shortcut.WorkingDirectory = $WorkingDirectory
    $shortcut.IconLocation = $IconLocation
    $shortcut.Description = $Description
    $shortcut.WindowStyle = 7  # Minimized/hidden helper (pythonw has no console)
    $shortcut.Save()
}

$ShortcutName = "$AppName.lnk"
$Targets = @(
    (Join-Path $DesktopDir $ShortcutName),
    (Join-Path $StartMenuDir $ShortcutName)
)

if ($WhatIfOnly) {
    Write-Host "Would create shortcuts using $PythonW -> `"$LauncherPath`" (icon: $IconPath):"
    foreach ($t in $Targets) {
        Write-Host "  $t"
    }
    exit 0
}

foreach ($lnk in $Targets) {
    New-StudioShortcut `
        -ShortcutPath $lnk `
        -TargetPath $PythonW `
        -Arguments "`"$LauncherPath`"" `
        -WorkingDirectory $StudioDir `
        -IconLocation "$IconPath,0" `
        -Description "$AppName - Record and share videos"
    Write-Host "Created shortcut: $lnk"
}

# Helpful readiness summary
$ffmpeg = Get-Command ffmpeg.exe -ErrorAction SilentlyContinue
$wingetFfmpeg = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\ffmpeg.exe'
$hasFfmpeg = ($null -ne $ffmpeg) -or (Test-Path -LiteralPath $wingetFfmpeg)

$chromePaths = @(
    (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
    (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
)
$hasChrome = ($chromePaths | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Measure-Object).Count -gt 0

Write-Host ""
Write-Host "$AppName shortcuts installed."
Write-Host "  Python: $PythonW"
Write-Host "  ffmpeg: $(if ($hasFfmpeg) { 'found' } else { 'NOT found (install with: winget install Gyan.FFmpeg)' })"
Write-Host "  Chrome: $(if ($hasChrome) { 'found' } else { 'not found in standard path (will fall back to Edge/default browser)' })"
