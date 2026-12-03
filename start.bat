@echo off
rem Double-click to start Ahaar Chef. Works even when PowerShell scripts are blocked.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1"
pause
