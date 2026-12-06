@echo off
rem Restart TradeX in place, without hunting for the PID.
rem Use after editing hub/server.py (page edits never need this: static files are served no-cache).
rem The page you already have open reconnects by itself within a second.
setlocal enabledelayedexpansion
cd /d "%~dp0.."

if not exist ".venv\Scripts\python.exe" (
  echo No .venv here: run start.bat once first.
  exit /b 1
)
if "%HUB_HTTP_PORT%"=="" set HUB_HTTP_PORT=8770

echo Stopping whatever listens on %HUB_HTTP_PORT% ...
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /c:"127.0.0.1:%HUB_HTTP_PORT%" ^| findstr /c:"LISTENING"') do (
  rem Say what is about to be killed, so a port held by something else is visible before it dies.
  for /f "tokens=1 delims=," %%n in ('tasklist /fi "PID eq %%p" /fo csv /nh 2^>nul') do echo   pid %%p  %%~n
  taskkill /PID %%p /F >nul 2>nul
)

rem Wait until the port is really free: the old process has to close bars.db-wal, and the next one must open
rem it afterwards. Poll instead of sleeping a fixed 2 s (which is only a guess once the DB is busy).
rem ping, not timeout: a Git-Bash PATH outranks system32 and its "timeout" rejects /t.
set tries=0
:waitport
netstat -ano | findstr /c:"127.0.0.1:%HUB_HTTP_PORT%" | findstr /c:"LISTENING" >nul
if not errorlevel 1 (
  set /a tries+=1
  if !tries! lss 20 (
    ping -n 2 127.0.0.1 >nul
    goto waitport
  )
  echo   port %HUB_HTTP_PORT% still busy after ~20 s, starting anyway
)

echo Starting hub\server.py ...
".venv\Scripts\python.exe" hub\server.py
