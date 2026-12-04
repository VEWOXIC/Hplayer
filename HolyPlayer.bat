@echo off
setlocal
cd /d "%~dp0"

if exist "HolyPlayer.exe" (
  start "" "HolyPlayer.exe"
  exit /b 0
)

title HolyPlayer
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [HolyPlayer] HolyPlayer.exe was not found, and Node.js is not installed.
  echo Use the complete HolyPlayer folder, or install Node.js 18+ from https://nodejs.org/.
  echo.
  pause
  exit /b 1
)

echo.
echo [HolyPlayer] Starting local media library in browser mode...
echo Close this window to stop HolyPlayer.
echo.
node server.mjs

set "CODE=%ERRORLEVEL%"
if not "%CODE%"=="0" (
  echo.
  echo [HolyPlayer] Server exited with code %CODE%.
  pause
)
endlocal
