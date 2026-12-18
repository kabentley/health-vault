$ErrorActionPreference = "Stop"

$VaultRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$VenvPython = Join-Path $env:LOCALAPPDATA "HealthVault\venv\Scripts\python.exe"
$RunSync = Join-Path $VaultRoot "scripts\run_sync.py"

if (-not (Test-Path $VenvPython)) {
    Write-Host "Virtual environment not found. Running setup.ps1 first..."
    & powershell -ExecutionPolicy Bypass -File (Join-Path $VaultRoot "setup.ps1")
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

& $VenvPython $RunSync
exit $LASTEXITCODE
