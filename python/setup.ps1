$ErrorActionPreference = "Stop"

$VaultRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$VenvDir = Join-Path $env:LOCALAPPDATA "HealthVault\venv"
$VenvPython = Join-Path $VenvDir "Scripts\python.exe"
$Requirements = Join-Path $VaultRoot "requirements.txt"
$InitDb = Join-Path $VaultRoot "scripts\init_db.py"

if (-not (Test-Path $VenvPython)) {
    Write-Host "Creating Python virtual environment at $VenvDir ..."
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $VenvDir) | Out-Null
    python -m venv $VenvDir
    if ($LASTEXITCODE -ne 0) { throw "Failed to create venv" }
}

Write-Host "Installing dependencies from $Requirements ..."
& $VenvPython -m pip install --upgrade pip
if ($LASTEXITCODE -ne 0) { throw "Failed to upgrade pip" }
& $VenvPython -m pip install -r $Requirements
if ($LASTEXITCODE -ne 0) { throw "Failed to install requirements" }

if (Test-Path $InitDb) {
    Write-Host "Initializing SQLite database ..."
    & $VenvPython $InitDb
    if ($LASTEXITCODE -ne 0) { throw "Failed to initialize database" }
}

Write-Host "HealthVault setup complete."
