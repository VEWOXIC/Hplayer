@echo off
setlocal
cd /d "%~dp0"

if exist "HPlayer.exe" (
  start "" "HPlayer.exe"
  exit /b 0
)

title HPlayer
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [HPlayer] HPlayer.exe was not found, and Node.js is not installed.
  echo Use the complete HPlayer folder, or install Node.js 18+ from https://nodejs.org/.
  echo.
  pause
  exit /b 1
)

echo.
echo [HPlayer] Starting local media library in browser mode...
echo Close this window to stop HPlayer.
echo.
node server.mjs

set "CODE=%ERRORLEVEL%"
if not "%CODE%"=="0" (
  echo.
  echo [HPlayer] Server exited with code %CODE%.
  pause
)
endlocal
