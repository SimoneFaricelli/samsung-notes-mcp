# ──────────────────────────────────────────────────────────────
# Samsung Notes x Claude — one-click installer
# (install.bat runs this file)
# ──────────────────────────────────────────────────────────────
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$serverJs = Join-Path $here "server.mjs"
$minMajor = 22; $minMinor = 13   # node:sqlite ships unflagged from Node 22.13

function Step($msg)  { Write-Host ""; Write-Host "> $msg" -ForegroundColor Cyan }
function Ok($msg)    { Write-Host "  [OK] $msg" -ForegroundColor Green }
function Fail($msg)  { Write-Host ""; Write-Host "[FAILED] $msg" -ForegroundColor Red }

Write-Host "=============================================" -ForegroundColor Yellow
Write-Host "   Samsung Notes x Claude — setup"             -ForegroundColor Yellow
Write-Host "=============================================" -ForegroundColor Yellow

# ── 1. Samsung Notes app ─────────────────────────────────────
Step "Checking for the Samsung Notes Windows app"
$pkg = Get-ChildItem "$env:LOCALAPPDATA\Packages" -Directory -Filter "SAMSUNGELECTRONICSCoLtd.SamsungNotes_*" -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $pkg) {
    Fail "Samsung Notes is not installed."
    Write-Host "   1) Install 'Samsung Notes' from the Microsoft Store"
    Write-Host "   2) Open it, sign in with your Samsung account, and check your notes appear"
    Write-Host "   3) Run this installer again"
    exit 1
}
$db = Join-Path $pkg.FullName "LocalState\Storage.sqlite"
if (-not (Test-Path $db)) {
    Fail "Samsung Notes is installed but has no note data yet."
    Write-Host "   Open Samsung Notes, sign in and let it sync, then run this again."
    exit 1
}
Ok "Samsung Notes data found"

# ── 2. Node.js (install if missing or too old) ───────────────
function Find-Node {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $cmd) { return $null }
    try { $v = & $cmd.Source --version 2>$null } catch { return $null }
    if ($v -match "^v(\d+)\.(\d+)") {
        $maj = [int]$Matches[1]; $min = [int]$Matches[2]
        if ($maj -gt $minMajor -or ($maj -eq $minMajor -and $min -ge $minMinor)) {
            return @{ Path = $cmd.Source; Version = $v }
        }
    }
    return $null
}

Step "Checking for Node.js $minMajor.$minMinor+"
$node = Find-Node
if (-not $node) {
    Write-Host "  Node.js $minMajor.$minMinor+ not found — installing the LTS version (1-2 minutes)..."
    $winget = "$env:LOCALAPPDATA\Microsoft\WindowsApps\winget.exe"
    if (-not (Test-Path $winget)) { $winget = "winget" }
    & $winget install --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements
    # Pick up the new PATH without opening a new window.
    $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
    $node = Find-Node
    if (-not $node) {
        Write-Host ""
        Write-Host "  Node.js is installed." -ForegroundColor Yellow
        Write-Host "  Close this window and run install.bat once more (so the new PATH is picked up)." -ForegroundColor Yellow
        exit 0
    }
}
$nodeExe = $node.Path
Ok "Node.js $($node.Version) found: $nodeExe"

# ── 3. Packages ──────────────────────────────────────────────
# Installed into node_modules\ next to this script. sharp draws the page
# images, @twango/sdocx redraws handwriting from the pen strokes.
Step "Installing required packages (npm install)"
$npm = Join-Path (Split-Path -Parent $nodeExe) "npm.cmd"
if (-not (Test-Path $npm)) { $npm = "npm.cmd" }
Push-Location $here
try {
    & $npm install --omit=dev --no-audit --no-fund --loglevel=error
    if ($LASTEXITCODE -ne 0) { Fail "npm install failed (see the messages above)."; exit 1 }
} finally { Pop-Location }
Ok "Packages installed"

# ── 4. Self-test ─────────────────────────────────────────────
Step "Test: reading your notes"
$test = & $nodeExe $serverJs --self-test
if ($LASTEXITCODE -ne 0) {
    Fail "Reading notes failed. Make sure Samsung Notes has finished syncing."
    exit 1
}
Ok "Found $test note folders — working!"

# ── 5. Register with Claude Desktop ──────────────────────────
Step "Registering with Claude Desktop"
if (Test-Path "$env:APPDATA\Claude") {
    & $nodeExe (Join-Path $here "scripts\register-desktop.mjs") | Out-Null
    if ($LASTEXITCODE -eq 0) {
        Ok "Registered with Claude Desktop (restart Claude Desktop). Old config backed up to claude_desktop_config.json.bak"
    } else {
        Write-Host "  Claude Desktop registration failed — see README (Manual install)." -ForegroundColor Yellow
    }
} else {
    Write-Host "  Claude Desktop not found — skipping. (https://claude.ai/download)"
}

# ── 6. Register with Claude Code ─────────────────────────────
Step "Registering with Claude Code"
$claudeCmd = Get-Command claude -ErrorAction SilentlyContinue
if ($claudeCmd) {
    # PowerShell passes arguments directly, so spaces in paths are safe
    try { & $claudeCmd.Source mcp remove --scope user samsung-notes *> $null } catch {}
    & $claudeCmd.Source mcp add --scope user samsung-notes -- $nodeExe $serverJs
    if ($LASTEXITCODE -eq 0) {
        Ok "Registered with Claude Code (available from your next session)"
    } else {
        Write-Host "  Claude Code registration failed. Run this yourself:" -ForegroundColor Yellow
        Write-Host "    claude mcp add --scope user samsung-notes -- `"$nodeExe`" `"$serverJs`""
    }
} else {
    Write-Host "  Claude Code not found — skipping."
}

# ── Done ─────────────────────────────────────────────────────
Write-Host ""
Write-Host "=============================================" -ForegroundColor Green
Write-Host "   Setup complete!"                             -ForegroundColor Green
Write-Host "=============================================" -ForegroundColor Green
Write-Host ""
Write-Host "Restart Claude Desktop, then try:"
Write-Host '   "Show my Samsung Notes folders"'
Write-Host '   "Search my Samsung Notes for quadratic equations"'
Write-Host '   "Show me the first page of the <name> note"  (handwriting is visible too)'
Write-Host ""
Write-Host "Note: if you move this folder, run install.bat again to re-register."
if (Test-Path (Join-Path $here ".venv")) {
    Write-Host "The old Python .venv folder is no longer used; you can delete it."
}
