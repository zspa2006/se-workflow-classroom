@echo off
setlocal
rem 6: RET-001 return app launcher. Starts deploy\ret-001-v1.0\Start-App.cmd (http://127.0.0.1:8799/ by default).
rem The original total acceptance entry Start-Acceptance.cmd targets the campus case and is unchanged.
if not exist "%~dp0deploy\ret-001-v1.0\Start-App.cmd" (
  echo Cannot find deploy\ret-001-v1.0\Start-App.cmd.
  echo Extract the whole repository, then run Start-Return.cmd from the repository root.
  pause
  exit /b 1
)
call "%~dp0deploy\ret-001-v1.0\Start-App.cmd"
exit /b %ERRORLEVEL%
