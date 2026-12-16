@echo off
rem Starts the Velorafy cartoon render worker (leave this window open while you want videos rendered).
cd /d "%~dp0"
:loop
node worker\worker.mjs
echo worker stopped, restarting in 30 s...
timeout /t 30 >nul
goto loop
