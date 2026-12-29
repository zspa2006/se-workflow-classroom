@echo off
setlocal
cd /d "%~dp0" || exit /b 1
node -e "process.exit(parseInt(process.versions.node,10) >= 24 ? 0 : 1)" >nul 2>&1
if errorlevel 1 (
  echo Node.js 24 or later is required.
  pause
  exit /b 1
)
if not exist "deploy\ret-001-v1.0\node_modules\esbuild" (
  pushd "deploy\ret-001-v1.0"
  call npm ci --no-audit --no-fund
  if errorlevel 1 (
    pause
    exit /b 1
  )
  popd
)
node scripts/start-ret-v11.mjs --open
if errorlevel 1 pause
