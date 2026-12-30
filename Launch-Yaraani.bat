@echo off
setlocal EnableExtensions
chcp 65001 >nul
title Yaraani (MediCareAI) - Unified Dual-ESP32 Launcher

set "REPO_DIR=%~dp0"
if "%REPO_DIR:~-1%"=="\" set "REPO_DIR=%REPO_DIR:~0,-1%"

REM Defaults match the verified LAN Dual-ESP32 station; override via environment if needed.
if "%YARAANI_SERVER_IP%"=="" set "YARAANI_SERVER_IP=192.168.8.111"
if "%YARAANI_ALLOWED_CIDR%"=="" set "YARAANI_ALLOWED_CIDR=192.168.8.0/24"
if "%YARAANI_SPEECH_DIR%"=="" set "YARAANI_SPEECH_DIR=D:\IoT Project\MediCareAI-Speech"
if "%YARAANI_AI_PROVIDER%"=="" set "YARAANI_AI_PROVIDER=Groq"
if "%YARAANI_SENSOR_PORT%"=="" set "YARAANI_SENSOR_PORT=COM5"
if "%YARAANI_AUDIO_PORT%"=="" set "YARAANI_AUDIO_PORT=COM13"

set "EXTRA_FLAGS="
set "IS_CHECK_ONLY=0"
for %%A in (%*) do (
  if /I "%%~A"=="--check-only" (
    set "EXTRA_FLAGS=%EXTRA_FLAGS% -CheckOnly"
    set "IS_CHECK_ONLY=1"
  )
  if /I "%%~A"=="--reflash" set "EXTRA_FLAGS=%EXTRA_FLAGS% -Reflash"
  if /I "%%~A"=="--skip-flash" set "EXTRA_FLAGS=%EXTRA_FLAGS% -SkipFlash"
)

echo ============================================================================
echo   Yaraani (MediCareAI) - Unified Dual-ESP32 Double-Click Launcher
echo ============================================================================
echo   1-4. Check Arduino CLI / ESP32 Core 2.0.17, COM5/COM13, secrets and wiring
echo   5-6. One-time auto build/flash after user confirm; skipped on later runs
echo   7-8. Start/reuse Faster-Whisper + SILMA and wait strictly for /health
echo   9-10. Start ASP.NET Core Backend + MQTT TLS 8883 and open Yaraani UI
echo   11.  Verify wireless ESP32 #1, ESP32 #2, sensors, scale, mic and speaker
echo ============================================================================
echo   Options: Launch-Yaraani.bat [--check-only] [--reflash] [--skip-flash]
echo ============================================================================

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%REPO_DIR%\scripts\yaraani_dual_esp32_orchestrator.ps1" ^
  -ServerIp "%YARAANI_SERVER_IP%" ^
  -AllowedCidr "%YARAANI_ALLOWED_CIDR%" ^
  -SpeechBaseDir "%YARAANI_SPEECH_DIR%" ^
  -AiProvider "%YARAANI_AI_PROVIDER%" ^
  -SensorPort "%YARAANI_SENSOR_PORT%" ^
  -AudioPort "%YARAANI_AUDIO_PORT%" ^
  %EXTRA_FLAGS%

set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
  echo.
  echo [ERROR] Yaraani launcher stopped with code %EXIT_CODE%. Review the message above.
  if "%IS_CHECK_ONLY%"=="0" if not "%YARAANI_NONINTERACTIVE%"=="1" pause
  exit /b %EXIT_CODE%
)

if "%IS_CHECK_ONLY%"=="1" exit /b 0
if "%YARAANI_NONINTERACTIVE%"=="1" exit /b 0

echo.
echo Press any key to close this status window; Speech Worker and Backend stay running...
pause >nul
exit /b 0
