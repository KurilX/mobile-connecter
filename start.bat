@echo off
REM ============================================================
REM  mobile-connecter launcher
REM  NOTE: keep this file ASCII-only. cmd.exe parses .bat using
REM  the OEM codepage (GBK on zh-CN Windows), so UTF-8 non-ASCII
REM  text here gets split into broken commands. All Chinese
REM  messages are printed by Node (bootstrap.mjs) instead.
REM ============================================================
setlocal
cd /d "%~dp0"

node bootstrap.mjs %*
set "RC=%ERRORLEVEL%"

if not "%RC%"=="0" (
    echo.
    echo Exited with code %RC%.
    pause
)
exit /b %RC%
