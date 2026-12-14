@echo off
rem Double-click to start the Universal Website QA Agent and open it in your browser.
rem If it is already running, this only opens the page. To stop the tool, close the "QA Agent" window.
setlocal
cd /d "%~dp0"
title Start QA Agent

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org and double-click this file again.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo First start: installing what the tool needs. This happens only once and takes a few minutes...
  call npm install
  if errorlevel 1 (
    echo The installation did not finish. Check the internet connection and try again.
    pause
    exit /b 1
  )
)

if not exist ".env" (
  if exist ".env.example" copy ".env.example" ".env" >nul
  echo A settings file .env was made. Put your AI key in it ^(GEMINI_API_KEY or OPENAI_API_KEY^) for the AI checks.
)

rem The port: QA_PORT if set, else PORT from .env, else 3100.
set "PORT=3100"
for /f "tokens=1,* delims==" %%a in ('findstr /b /c:"PORT=" ".env" 2^>nul') do set "PORT=%%b"
if defined QA_PORT set "PORT=%QA_PORT%"
set "ADDRESS=http://127.0.0.1:%PORT%/"

call :running
if not errorlevel 1 (
  echo The QA Agent is already running. Opening %ADDRESS%
  goto open
)

echo Starting the QA Agent on %ADDRESS% ...
start "QA Agent - close this window to stop it" /min cmd /k "npm start"

set /a waited=0
:wait
timeout /t 1 /nobreak >nul
call :running
if not errorlevel 1 goto open
set /a waited+=1
if %waited% lss 45 goto wait
echo The QA Agent did not start within 45 seconds. Open the "QA Agent" window on the taskbar to see why.
pause
exit /b 1

:open
if not defined QA_NO_BROWSER start "" "%ADDRESS%"
exit /b 0

rem Errorlevel 0 when the QA Agent answers on the port.
:running
curl.exe -s -f -m 2 -o nul "%ADDRESS%api/health" 2>nul
exit /b %errorlevel%
