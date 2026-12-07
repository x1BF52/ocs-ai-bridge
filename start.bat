@echo off
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js 18+ is required: https://nodejs.org
  pause
  exit /b 1
)

rem Start in background and open the dashboard. This window closes automatically.
rem For foreground mode with live logs, run: node server.js
node server.js --background --open %*
if errorlevel 1 pause
