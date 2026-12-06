@echo off
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  python -m venv .venv
  ".venv\Scripts\python.exe" -m pip install -r requirements.txt
)
rem Open the page only once the server answers on both ports. Opened first, a cold start shows a page that cannot
rem connect, because the WebSocket port comes up a few seconds in (a clock probe can sit on a timeout).
start "" /b ".venv\Scripts\python.exe" scripts\open_when_ready.py
".venv\Scripts\python.exe" hub\server.py
