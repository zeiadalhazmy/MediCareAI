@echo off
setlocal EnableExtensions
title Yaraani (MediCareAI) - Unified Dual-ESP32 Launcher

set "REPO_DIR=%~dp0"
if "%REPO_DIR:~-1%"=="\" set "REPO_DIR=%REPO_DIR:~0,-1%"

REM Defaults match the verified LAN station configuration; override via environment if needed.
if "%YARAANI_SERVER_IP%"=="" set "YARAANI_SERVER_IP=192.168.8.111"
if "%YARAANI_ALLOWED_CIDR%"=="" set "YARAANI_ALLOWED_CIDR=192.168.8.0/24"
if "%YARAANI_SPEECH_DIR%"=="" set "YARAANI_SPEECH_DIR=D:\IoT Project\MediCareAI-Speech"
if "%YARAANI_AI_PROVIDER%"=="" set "YARAANI_AI_PROVIDER=Groq"

echo ===================================================================
echo   Yaraani (MediCareAI) - Unified Speech-First Dual-ESP32 Launcher
echo ===================================================================
echo   [1/6] Verify environment, ports, TLS certificates and GPU status
echo   [2/6] Start or reuse Local Speech Worker (no duplicates)
echo   [3/6] Wait strictly for /health (Faster-Whisper + SILMA ready)
echo   [4/6] Start ASP.NET Core Backend ONLY after Speech Worker is ready
echo   [5/6] Open Yaraani Web UI automatically in browser
echo   [6/6] Wait for ESP32 #1 (Sensor) and ESP32 #2 (Audio) on Wi-Fi
echo ===================================================================
echo.

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%REPO_DIR%\scripts\start_yaraani.ps1" ^
  -Mode lan-demo ^
  -ServerIp "%YARAANI_SERVER_IP%" ^
  -AllowedCidr "%YARAANI_ALLOWED_CIDR%" ^
  -SpeechBaseDir "%YARAANI_SPEECH_DIR%" ^
  -AiProvider "%YARAANI_AI_PROVIDER%" ^
  -StrictSpeechReady ^
  -OpenBrowser ^
  -WaitForDevices

set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
  echo.
  echo [ERROR] Yaraani launcher exited with code %EXIT_CODE%. Review the diagnostic output above.
  pause
)
exit /b %EXIT_CODE%
