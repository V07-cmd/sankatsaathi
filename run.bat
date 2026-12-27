@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0"

echo.
echo Fetching latest branches...
git fetch origin --prune >nul 2>&1

:: Collect unique branches (hide HEAD, origin, and exact "parivx")
set "n=0"
set "seen=|"
for /f "delims=" %%B in ('git for-each-ref --format="%%(refname:short)" refs/heads refs/remotes/origin') do (
    set "b=%%B"
    set "b=!b:origin/=!"
    if not "!b!"=="origin" if not "!b!"=="HEAD" if not "!b!"=="parivx" (
        echo !seen! | findstr /c:"|!b!|" >nul || (
            set /a n+=1
            set "branch_!n!=!b!"
            set "seen=!seen!!b!|"
        )
    )
)

echo.
for /l %%i in (1,1,%n%) do call echo   %%i^) %%branch_%%i%%
echo.
set /p "pick=Pick a branch (1-%n%): "
set "selected=!branch_%pick%!"
if not defined selected (echo Invalid choice. & pause & exit /b 1)

:: Stop if there are uncommitted changes
git status --porcelain | findstr . >nul && (
    echo.
    echo You have uncommitted changes. Please commit or stash them first.
    git status -s
    pause
    exit /b 1
)

:: Switch branch (local if present, otherwise track from origin)
git show-ref --verify --quiet "refs/heads/%selected%" && (
    git checkout "%selected%"
) || (
    git checkout --track "origin/%selected%"
)
if errorlevel 1 (pause & exit /b 1)

if not exist "node_modules" call npm install
echo.
echo Running on http://localhost:3000
call npm start
