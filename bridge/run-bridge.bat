@echo off
rem Luminary iRacing bridge. Double-click to start; leave the window open while you race.
rem First run asks for the team name, password and which car this rig reports for.
cd /d "%~dp0"
where py >nul 2>nul
if %errorlevel%==0 (
  py -3 luminary_bridge.py %*
) else (
  python luminary_bridge.py %*
)
echo.
echo The bridge has stopped. Press a key to close this window.
pause >nul
