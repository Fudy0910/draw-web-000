@echo off
setlocal

cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Attempting to install the LTS version...

  where winget >nul 2>nul
  if errorlevel 1 goto node_missing

  call winget install --id OpenJS.NodeJS.LTS --exact --accept-package-agreements --accept-source-agreements --silent
  if errorlevel 1 goto node_missing

  rem The installer updates PATH for new processes, but this batch file is already running.
  if exist "%ProgramFiles%\nodejs\node.exe" (
    set "PATH=%ProgramFiles%\nodejs;%PATH%"
  )

  where node >nul 2>nul
  if errorlevel 1 goto node_missing
)

where npm >nul 2>nul
if errorlevel 1 (
  echo Error: npm is not available in PATH.
  exit /b 1
)

rem Always reinstall so an incomplete or stale node_modules folder cannot break the build.
echo Installing project dependencies...
if exist "package-lock.json" (
  call npm ci
) else (
  call npm install
)
if errorlevel 1 (
  echo Error: Failed to install project dependencies.
  exit /b 1
)

call npm run build
if errorlevel 1 (
  echo Error: Build failed.
  exit /b 1
)

echo.
echo Build complete. Check the dist folder for the installer.
exit /b 0

:node_missing
echo.
echo Error: Node.js is not installed or is not available in PATH.
echo Install Node.js LTS from https://nodejs.org/, then close and reopen PowerShell.
echo If you use winget, run:
echo   winget install --id OpenJS.NodeJS.LTS --exact
exit /b 1
