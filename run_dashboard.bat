@echo off
title ESP32 Audio Telemetry Dashboard
echo ========================================================
echo   ESP32 Audio & IR Sensor Dashboard
echo ========================================================
echo Location: D:\esp32_audio_dashboard
echo.

cd /d "D:\esp32_audio_dashboard"

set PYTHON_EXEC="C:\Users\ershi\AppData\Local\Programs\Python\Python312\python.exe"
if not exist %PYTHON_EXEC% (
    set PYTHON_EXEC=python
)

echo Starting receiver server...
echo ESP32 IP configured: 10.12.121.138
echo Dashboard URL: http://127.0.0.1:5000
echo.

%PYTHON_EXEC% esp32_audio_receiver.py --esp-ip 10.12.121.138

pause