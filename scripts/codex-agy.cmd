@echo off
rem Double-click or run from cmd: switch Codex between agy-relay and its previous config.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0codex-agy.ps1" %*
if "%~1"=="" pause
