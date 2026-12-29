@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0"

echo.
echo Fetching all branches from origin...
git fetch origin "+refs/heads/*:refs/remotes/origin/*" --prune
if errorlevel 1 (
    echo [WARN] Fetch failed. Showing locally cached branches.
)

setlocal EnableDelayedExpansion
:: Collect unique branches (hide origin, HEAD, and exact "parivx")
set "n=0"
for /f "eol= delims=" %%B in ('git for-each-ref --format="%%(refname:short)" refs/heads refs/remotes/origin') do (
    set "b=%%B"
    if "!b:~0,7!"=="origin/" set "b=!b:~7!"
    if not "!b!"=="origin" if not "!b!"=="HEAD" if not "!b!"=="parivx" (
        set "dup=0"
        for /l %%j in (1,1,!n!) do if "!branch_%%j!"=="!b!" set "dup=1"
        if "!dup!"=="0" (
            set /a n+=1
            set "branch_!n!=!b!"
        )
    )
)

if "!n!"=="0" (
    echo [ERROR] No branches found.
    pause
    exit /b 1
)

echo.
echo Available branches:
for /l %%i in (1,1,!n!) do echo   %%i^) !branch_%%i!
echo.
set "pick="
set /p "pick=Pick a branch (1-!n!): "
if not defined pick (echo Invalid choice. & pause & exit /b 1)
echo(!pick!| findstr /r "^[0-9][0-9]*$" >nul
if errorlevel 1 (echo Invalid choice. & pause & exit /b 1)
if !pick! LSS 1 (echo Invalid choice. & pause & exit /b 1)
if !pick! GTR !n! (echo Invalid choice. & pause & exit /b 1)
set "selected=!branch_%pick%!"
if not defined selected (echo Invalid choice. & pause & exit /b 1)

:: Stop if there are uncommitted changes
for /f "delims=" %%s in ('git status --porcelain') do (
    echo.
    echo You have uncommitted changes. Please commit or stash them first.
    git status -s
    pause
    exit /b 1
)

:: Save lockfile size/timestamp marker before switching
set "prev_lock=none"
if exist "package-lock.json" for %%F in ("package-lock.json") do set "prev_lock=%%~zF_%%~tF"

:: Switch branch (local if present, otherwise track from origin) and fast-forward if tracking
git show-ref --verify --quiet "refs/heads/!selected!"
if not errorlevel 1 (
    git checkout "!selected!"
    if not errorlevel 1 (
        git rev-parse --abbrev-ref --symbolic-full-name "@{u}" >nul 2>&1
        if not errorlevel 1 git merge --ff-only "@{u}"
    )
) else (
    git checkout --track "origin/!selected!"
)
if errorlevel 1 (pause & exit /b 1)

where npm >nul 2>&1
if errorlevel 1 (
    echo [ERROR] npm not found. Please install Node.js ^(https://nodejs.org^) first.
    pause
    exit /b 1
)

set "cur_lock=none"
if exist "package-lock.json" for %%F in ("package-lock.json") do set "cur_lock=%%~zF_%%~tF"
if not exist "node_modules" (
    call npm install
    if errorlevel 1 (echo [ERROR] npm install failed. & pause & exit /b 1)
) else if not "!prev_lock!"=="!cur_lock!" (
    call npm install
    if errorlevel 1 (echo [ERROR] npm install failed. & pause & exit /b 1)
)

set "app_port=3000"
if defined PORT set "app_port=!PORT!"
echo.
echo Running on http://localhost:!app_port!
call npm start
