@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0"

echo.
echo Fetching all branches from origin...
git fetch origin "+refs/heads/*:refs/remotes/origin/*" --prune
if errorlevel 1 (
    echo [WARN] Fetch failed. Showing locally cached branches.
)

:: Collect unique branches (hide origin, HEAD, and exact "parivx")
set "n=0"
for /f "delims=" %%B in ('git for-each-ref --format="%%(refname:short)" refs/heads refs/remotes/origin') do (
    set "b=%%B"
    set "b=!b:origin/=!"
    if not "!b!"=="origin" if not "!b!"=="HEAD" if not "!b!"=="parivx" (
        set "dup=0"
        for /l %%j in (1,1,!n!) do if "!branch_%%j!"=="!b!" set "dup=1"
        if "!dup!"=="0" (
            set /a n+=1
            set "branch_!n!=!b!"
        )
    )
)

if "%n%"=="0" (
    echo [ERROR] No branches found.
    pause
    exit /b 1
)

echo.
echo Available branches:
for /l %%i in (1,1,%n%) do echo   %%i^) !branch_%%i!
echo.
set /p "pick=Pick a branch (1-%n%): "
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

:: Switch branch (local if present, otherwise track from origin)
git show-ref --verify --quiet "refs/heads/%selected%"
if not errorlevel 1 (
    git checkout "%selected%"
) else (
    git checkout --track "origin/%selected%"
)
if errorlevel 1 (pause & exit /b 1)

if not exist "node_modules" call npm install
echo.
echo Running on http://localhost:3000
call npm start
