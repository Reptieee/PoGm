@echo off
title PoGm
cd /d "%~dp0"
set "NODE=runtime\win32-x64\node.exe"
if not exist "%NODE%" set "NODE=node"
"%NODE%" app\server\server.js %*
if errorlevel 1 pause
