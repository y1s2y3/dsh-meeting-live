@echo off
setlocal
cd /d "%~dp0"

echo.
echo ============================================================
echo   DSH meeting-live plugin: apply update
echo   (deploy + import business terms)
echo ============================================================
echo.

tasklist 2>nul | findstr /I "DSH Desktop" >nul
if not errorlevel 1 (
  echo [STOP] DSH Desktop is still running.
  echo.
  echo Please FULLY QUIT DSH Desktop first:
  echo   1. Close the window
  echo   2. Right-click the tray icon and choose Quit
  echo   3. Or: Task Manager -^> end every "DSH Desktop" process
  echo.
  echo Then double-click this file again.
  echo.
  pause
  exit /b 1
)

node tools\apply-update.mjs
set RESULT=%ERRORLEVEL%
echo.
echo ------------------------------------------------------------
echo Exit code : %RESULT%
echo Log file  : %~dp0tools\last-update.log
echo ------------------------------------------------------------
echo.

if %RESULT% neq 0 (
  echo [FAILED] Update did not finish. Please send a screenshot of this window.
  pause
  exit /b 1
)

echo [DONE] Start DSH Desktop again.
echo In plugin settings: terms list should be about 100 items,
echo notes about 18 items, and set transcript cleanup to "polished".
echo.
pause
