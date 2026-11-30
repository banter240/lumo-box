@echo off
REM lumo-box starter for Windows (single instance, fixed port 3003).
REM Usage: double-click or run from a terminal inside your lumo-box checkout.
REM Login: after the server prints "listening", open http://127.0.0.1:3003/auth
REM in your browser and sign in with your Proton account.

setlocal
cd /d "%~dp0%.."

REM Fixed port: keep it simple, one instance per machine.
set BOX_PORT=3003

where node >nul 2>nul || (
    echo [error] Node.js not found. Install Node 20+ first: https://nodejs.org
    exit /b 1
)

if not exist "node_modules" (
    echo Installing dependencies ^(first run only^)...
    call npm install || exit /b 1
)

if not exist "dist\src\box.js" (
    echo Building ^(first run only^)...
    call npm run build || exit /b 1
)

REM The connector engine needs the native addon. Without it the server still
REM starts (connectors come up blocked) - building it just makes filesystem
REM and shell tools available.
if not exist "build\Release\lumo-tools-core-napi.node" (
    where cargo >nul 2>nul || (
        echo [warn] Native addon missing and Rust not installed - starting WITHOUT connectors.
        echo        Chat/API work; filesystem ^& shell tools stay blocked.
        echo        To enable them later, install Rust ^(https://rustup.rs^) and run: npm run build:addon
        goto :start
    )
    echo Building native addon ^(first run only^)...
    call npm run build:addon || exit /b 1
)

:start
echo Starting lumo-box on http://127.0.0.1:3003 ...

echo Starting lumo-box on http://127.0.0.1:3003 ...
set BOX_HOME=%~dp0%.local
set LUMO_HOME=%~dp0%.local
set BOX_VAULT_KEY_FILE=%~dp0%.local\vault-key
set LUMO_VAULT_KEY_FILE=%~dp0%.local\vault-key

if not exist ".local" mkdir ".local"
if not exist ".local\sessions" mkdir ".local\sessions"
if not exist ".local\vault-key" (
    echo Generating a fresh local vault key ^(random^)...
    powershell -NoProfile -Command "$b=New-Object byte[] 32; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [System.IO.File]::WriteAllBytes('.local\vault-key',$b)" >nul 2>nul
)

node dist\src\box.js server
endlocal
