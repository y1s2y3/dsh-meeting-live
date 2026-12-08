@echo off
setlocal
cd /d "%~dp0"

echo.
echo ============================================================
echo   DSH meeting-live plugin: one-click update
echo   (auto-closes DSH Desktop, then deploys)
echo ============================================================
echo.

rem Use PowerShell for reliable detection/stop. tasklist + findstr can
rem give false positives because the search string contains a space.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$p = Get-Process -Name 'DSH Desktop' -ErrorAction SilentlyContinue; if (-not $p) { Write-Host 'DSH Desktop is not running.'; exit 1 }; Write-Host 'DSH Desktop is running. Closing in 8 seconds...'; Write-Host '  (this chat window will disappear - that is normal)'; Start-Sleep -Seconds 8; Get-Process -Name 'DSH Desktop' -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep -Seconds 5; $left = Get-Process -Name 'DSH Desktop' -ErrorAction SilentlyContinue; if ($left) { Write-Host 'WARN: DSH Desktop still running.'; exit 2 }; Write-Host 'DSH Desktop closed.'; exit 0"
set CLOSED=%ERRORLEVEL%

if %CLOSED%==2 (
  echo.
  echo [FAILED] Could not close DSH Desktop automatically.
  echo Please restart the computer, and run this file before opening DSH.
  echo.
  pause
  exit /b 1
)

echo.
echo Deploying plugin files and importing business terms...
echo.
node tools\apply-update.mjs --force
set RESULT=%ERRORLEVEL%
echo.
echo ------------------------------------------------------------
echo Exit code : %RESULT%
echo Log file  : %~dp0tools\last-update.log
echo ------------------------------------------------------------
echo.

if %RESULT% neq 0 (
  echo [FAILED] Update did not finish.
  echo Send a screenshot of this window, or the content of tools\last-update.log.
  pause
  exit /b 1
)

echo [DONE] Update finished. Please start DSH Desktop again.
echo.
echo After opening DSH, check plugin settings:
echo   - terms list about 100 items
echo   - notes about 18 items
echo   - auto speaker count switch (optional)
echo   - transcript cleanup set to "polished" (optional)
echo.
pause
