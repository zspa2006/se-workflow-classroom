@echo off
setlocal
cd /d "%~dp0"
if not exist "case\app\server.mjs" (
  echo Extract the whole ZIP before starting the campus case app.
  pause
  exit /b 1
)
node -e "process.exit(parseInt(process.versions.node, 10) < 22 ? 1 : 0)" >nul 2>&1
if errorlevel 1 (
  echo Node.js 22 or newer is required.
  pause
  exit /b 1
)
node case\app\server.mjs
pause
