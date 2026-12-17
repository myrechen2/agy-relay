<#
.SYNOPSIS
  Switch Codex (CLI, desktop app, IDE extension) between agy-relay and your previous Codex configuration.

.DESCRIPTION
  Menu:  1 = use agy-relay    9 = restore the previous Codex config    0 = quit

  Option 1 runs `agy-relay codex-use`: it backs up %USERPROFILE%\.codex\config.toml to
  %USERPROFILE%\.codex\backup-agy-relay\, points Codex at the relay (model, model_provider, context window,
  [model_providers.agyrelay]) and keeps MCP servers, project trust settings and other providers. It also saves
  the relay key in the user environment variable AGY_RELAY_KEY.

  Option 9 runs `agy-relay codex-restore`: it removes the relay settings and puts back the model and
  provider you had before. Changes made in between (for example newly trusted projects) are kept.

  The relay settings (port, model) come from agy-relay.config.json in the repository root, the same file
  `node dist\cli.js serve` reads when started there.

.EXAMPLE
  .\scripts\codex-agy.ps1
  .\scripts\codex-agy.ps1 use -Model gemini-4-hydrogen-medium
  .\scripts\codex-agy.ps1 restore
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet('', 'use', 'restore', 'status')]
    [string]$Action = '',
    # Model name written to config.toml (default: first alias in agy-relay.config.json).
    [string]$Model,
    # Codex config directory (default: $env:CODEX_HOME, else ~\.codex).
    [string]$CodexHome
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$Dist = Join-Path $RepoRoot 'dist'
$Cli = Join-Path $Dist 'cli.js'
$KeyEnv = 'AGY_RELAY_KEY'

function Write-Ok   { param($m) Write-Host '[OK] ' -ForegroundColor Green -NoNewline; Write-Host $m }
function Write-Warn2 { param($m) Write-Host '[!]  ' -ForegroundColor Yellow -NoNewline; Write-Host $m }
function Fail       { param($m) Write-Host "[X]  $m" -ForegroundColor Red; exit 1 }

if (-not $CodexHome) {
    $CodexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
}
$ConfigPath = Join-Path $CodexHome 'config.toml'

function Get-Status {
    if (-not (Test-Path -LiteralPath $ConfigPath)) { return 'default Codex config (no config.toml)' }
    $text = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8
    if ($null -eq $text) { $text = '' }
    if ($text -match '(?m)^\s*\[\s*model_providers\.\s*"?agyrelay"?\s*\]') {
        $m = [regex]::Match($text, '(?m)^\s*model\s*=\s*"([^"]*)"')
        if ($m.Success) { return "agy-relay (model $($m.Groups[1].Value))" }
        return 'agy-relay'
    }
    return 'default Codex config'
}

function Test-BuildStale {
    if (-not (Test-Path -LiteralPath $Cli)) { return $true }
    if (-not (Test-Path -LiteralPath (Join-Path (Join-Path $Dist 'ops') 'codex-switch.js'))) { return $true }
    $built = (Get-Item -LiteralPath $Cli).LastWriteTime
    $newest = Get-ChildItem -LiteralPath (Join-Path $RepoRoot 'src') -Recurse -File |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    return ($null -ne $newest -and $newest.LastWriteTime -gt $built)
}

function Initialize-Relay {
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        Fail 'Node.js was not found. Install Node.js 22 or newer, then run this script again.'
    }
    if (-not (Test-BuildStale)) { return }
    if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot 'node_modules'))) {
        Fail "agy-relay is not installed yet. Run in ${RepoRoot}:`n       npm ci`n       npm run build"
    }
    Write-Host 'Building agy-relay (npm run build)...'
    Push-Location $RepoRoot
    try {
        & npm run build | Out-Host
        if ($LASTEXITCODE -ne 0) { Fail 'npm run build failed; see the output above.' }
    } finally {
        Pop-Location
    }
}

function Invoke-Relay {
    param([string[]]$CliArgs)
    # Run from the repository root so the relay reads the same agy-relay.config.json as `serve` there.
    Push-Location $RepoRoot
    try {
        & node $Cli @CliArgs --codex-home $CodexHome | Out-Host
        return $LASTEXITCODE
    } finally {
        Pop-Location
    }
}

function Invoke-Use {
    param([bool]$Interactive)
    if (-not (Test-Path -LiteralPath $CodexHome)) {
        Fail "Codex config directory not found: $CodexHome`n       Start Codex once (so it creates the folder), or pass -CodexHome <dir>."
    }
    Initialize-Relay
    $cliArgs = @('codex-use')
    if ($Model) { $cliArgs += @('--model', $Model) }
    $code = Invoke-Relay $cliArgs
    if ($code -ne 0) { Fail "agy-relay codex-use failed (exit code $code); config.toml was not changed." }

    # setx only reaches new terminals; give this window the key too so `codex` works here right away.
    $saved = [Environment]::GetEnvironmentVariable($KeyEnv, 'User')
    if ($saved -and $env:AGY_RELAY_KEY -ne $saved) {
        $env:AGY_RELAY_KEY = $saved
        Write-Ok "$KeyEnv is also set in this PowerShell window."
    }

    if ($Interactive) {
        Write-Host ''
        $ans = Read-Host 'Start the relay now in a new window? [y/N]'
        if ($ans -in @('y', 'Y', 'yes')) {
            $serve = "Set-Location -LiteralPath '$($RepoRoot -replace "'", "''")'; node dist\cli.js serve"
            Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoExit', '-NoProfile', '-Command', $serve)
            Write-Ok 'Started agy-relay in a new window.'
        }
    }
}

function Invoke-Restore {
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        Fail 'Node.js was not found. Install Node.js 22 or newer, then run this script again.'
    }
    Initialize-Relay
    $code = Invoke-Relay @('codex-restore')
    if ($code -ne 0) { Fail "agy-relay codex-restore failed (exit code $code)." }
    Write-Warn2 'Fully quit the ChatGPT/Codex desktop app (tray icon -> Quit) and reopen it if it was running.'
}

switch ($Action) {
    'use' { Invoke-Use -Interactive $false; exit 0 }
    'restore' { Invoke-Restore; exit 0 }
    'status' { Write-Host "Codex currently uses: $(Get-Status)"; exit 0 }
}

Write-Host ''
Write-Host 'agy-relay: Codex config switch' -ForegroundColor White
Write-Host "  Codex config:  $ConfigPath"
Write-Host "  Currently:     $(Get-Status)"
Write-Host ''
Write-Host '  1. Use agy-relay (Gemini through the official agy CLI)'
Write-Host '  9. Restore the previous Codex configuration (remove agy-relay settings)'
Write-Host '  0. Quit'
Write-Host ''
$choice = (Read-Host 'Choose').Trim()
switch ($choice) {
    '1' { Invoke-Use -Interactive $true }
    '9' { Invoke-Restore }
    default { Write-Host 'Nothing changed.' }
}
