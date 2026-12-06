@echo off
rem A second TradeX on other ports with its own data folder: experiments, new feeds, a half-finished
rem layout change never touch the history (bars.db) or layouts of the instance you use for real.
rem   page: http://localhost:8870/hub.html    data: runtime-data-sandbox\    stop: close this window
rem Happy with what you built? Stop this, then run scripts\dev_restart.cmd to bring the real one up to date.
setlocal
cd /d "%~dp0.."

if not exist ".venv\Scripts\python.exe" (
  echo No .venv here: run start.bat once first.
  exit /b 1
)
set HUB_HTTP_PORT=8870
set HUB_WS_PORT=8865
rem Resolve to a real absolute path: the raw value would keep "..\.." and show up that way in /api/klinedb.
for %%I in ("%~dp0..\..\runtime-data-sandbox") do set "TRADEX_DATA=%%~fI"
if not exist "%TRADEX_DATA%" mkdir "%TRADEX_DATA%"

rem Keep the network off the real instance's feed logs and bar store; same public feeds, separate files.
echo Sandbox on http://localhost:8870/hub.html
echo   data: %TRADEX_DATA%
echo   the real instance stays on 8770 and keeps running, untouched
start "" /b ".venv\Scripts\python.exe" scripts\open_when_ready.py
".venv\Scripts\python.exe" hub\server.py
