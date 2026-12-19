@echo off
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
    echo Virtual environment not found. Please set up .venv first.
    pause
    exit /b 1
)
set HOST=0.0.0.0
set PORT=8000
echo Starting People Record Management System on your local office network...
echo On this PC: http://localhost:%PORT%
echo On other PCs on the same Wi-Fi/LAN, run ipconfig to find this PC's IPv4 address.
echo WARNING: Use only on a trusted private office network.
echo Press Ctrl+C to stop the server.
echo.
start "" "http://localhost:%PORT%"
".venv\Scripts\python.exe" app.py
