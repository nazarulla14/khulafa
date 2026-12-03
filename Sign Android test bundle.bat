@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0android\setup-release.ps1"
if errorlevel 1 (
    echo.
    echo Android signing setup failed. Read the error above.
    pause
    exit /b 1
)
echo.
echo Signed Android test bundle created and verified.
pause
./gradlew build -Dorg.gradle.caching.debug=false
org.gradle.caching.debug=false
