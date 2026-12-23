@echo off
cd /d "%~dp0"
if not exist "dist-server\electron\main.js" (
  echo Building HealthVault first...
  call npm.cmd run build
) else if not exist "dist\index.html" (
  echo Building HealthVault first...
  call npm.cmd run build
)
start "" "node_modules\electron\dist\electron.exe" .
