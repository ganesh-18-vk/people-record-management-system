@echo off
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
    echo Virtual environment not found. Please set up .venv first.
    pause
    exit /b 1
)
set HOST=127.0.0.1
set PORT=8000
echo Starting People Record Management System...
echo Open http://localhost:%PORT% in your browser.
echo Press Ctrl+C to stop the server.
echo.
start "" "http://localhost:%PORT%"
".venv\Scripts\python.exe" app.py
