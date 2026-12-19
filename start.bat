@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Demo site
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Opening download page - install LTS version, then run this file again.
  start https://nodejs.org
  pause
  exit /b
)
if not exist node_modules (
  echo First start: installing, wait 1-2 minutes...
  call npm install
)
start "" http://localhost:3000
echo Site is running. Do not close this window.
node server.js
pause
