@echo off
setlocal
cd /d "%~dp0"
node scripts/github-sync.mjs %*
set "rc=%errorlevel%"
if not "%rc%"=="0" echo Upload stopped. Check the message above.
pause
exit /b %rc%
