@echo off
setlocal EnableExtensions
cd /d "%~dp0"
if errorlevel 1 (
  echo Failed to switch to script directory "%~dp0".
  exit /b 1
)
if not exist "case\verify\cli.mjs" (
  echo Cannot find case\verify\cli.mjs in "%CD%".
  exit /b 1
)
node -e "process.exit(parseInt(process.versions.node, 10) < 22 ? 1 : 0)" >nul 2>&1
if errorlevel 1 (
  echo Node.js 22 or newer is required.
  exit /b 1
)

set "VERIFY_META_FILE=%TEMP%\campus-verify-%RANDOM%-%RANDOM%.env"
if exist "%VERIFY_META_FILE%" del /f /q "%VERIFY_META_FILE%" >nul 2>&1

node "case\verify\cli.mjs" %*
set "NODE_EXIT=%ERRORLEVEL%"

set "REPORT_HTML="
set "EVIDENCE_MD="
set "LOG_PATH="
if exist "%VERIFY_META_FILE%" (
  for /f "usebackq tokens=1* delims==" %%A in ("%VERIFY_META_FILE%") do (
    if "%%A"=="REPORT_HTML" set "REPORT_HTML=%%B"
    if "%%A"=="EVIDENCE_MD" set "EVIDENCE_MD=%%B"
    if "%%A"=="LOG_PATH" set "LOG_PATH=%%B"
  )
  del /f /q "%VERIFY_META_FILE%" >nul 2>&1
)

if defined REPORT_HTML (
  if exist "%REPORT_HTML%" (
    echo Opening report: "%REPORT_HTML%"
    if /i not "%VERIFY_NO_OPEN%"=="1" start "" "%REPORT_HTML%"
  ) else (
    echo Report file not found: "%REPORT_HTML%"
    if defined LOG_PATH echo Log file: "%LOG_PATH%"
  )
) else (
  if defined LOG_PATH (
    echo Report was not generated. Log file: "%LOG_PATH%"
  ) else (
    echo Report was not generated. Check logs under "%CD%\case\records\verification\".
  )
)

exit /b %NODE_EXIT%
