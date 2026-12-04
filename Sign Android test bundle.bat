@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0android\setup-release.ps1"
if errorlevel 1 (
    echo.
    echo Android release signing failed. Read the error above.
    pause
    exit /b 1
)
echo.
echo Signed Android release AAB created and verified.
echo Output: "%~dp0android\app\build\outputs\bundle\release\app-release.aab"
pause
