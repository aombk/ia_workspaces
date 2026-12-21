@echo off
setlocal

rem ============================================================================
rem  build_windows.bat — release build of ia_workspaces for Windows.
rem
rem  Output:
rem    build\ia_workspaces-setup.exe    installer — Inno Setup wizard
rem    build\ia_workspaces.exe          portable — only with --portable
rem
rem  Debug builds are what `npm run dev` / `npm start` do. This is the other
rem  thing: an optimised binary, gathered into build\ by tools\collect.mjs.
rem
rem  The installer is the deliverable: a stable path under iraisynn_attinom\, a
rem  Start Menu entry, an uninstall entry. The portable exe is opt-in, because it
rem  is eighty-five seconds of NSIS compressing a third of a gigabyte of Electron
rem  on one thread, for a file nobody was using. The installer is skipped rather
rem  than fatal when Inno Setup is absent.
rem
rem  Usage:
rem    build_windows.bat                 typecheck, test, bundle, installer, collect
rem    build_windows.bat --fast          unpacked tree only — about ten seconds
rem    build_windows.bat --portable      the portable exe as well, alongside
rem    build_windows.bat --clean         wipe out\ first
rem
rem  --fast is the one to use while working: it stops after the unpacked tree,
rem  which is a runnable app at out\electron-pack\win-unpacked\ia_workspaces.exe.
rem  It still typechecks and still runs the tests. See tools\packWindows.mjs for
rem  the measurements.
rem
rem  Nothing signs anything here; see build_macos.sh, where Gatekeeper leaves no
rem  such choice.
rem ============================================================================

cd /d "%~dp0"

echo.
echo === ia_workspaces Windows release build ===
echo.

where npm >nul 2>&1 || (
  echo [x] npm not found on PATH. Nothing can be built without it.
  exit /b 1
)

set "FASTFLAG="
set "PACKFLAGS="
set "ASSUMEYES="
for %%a in (%*) do (
  if /i "%%~a"=="--fast" set "FASTFLAG=--fast"
  if /i "%%~a"=="--yes" set "ASSUMEYES=1"
  if /i "%%~a"=="-y" set "ASSUMEYES=1"
  rem Opt-in: the portable exe is eighty-five of the hundred seconds.
  if /i "%%~a"=="--portable" set "PACKFLAGS=--portable"
  if /i "%%~a"=="--clean" (
    echo [*] cleaning out\
    call node tools\clean.mjs
  )
)


if not exist "node_modules\" (
  echo [*] installing dependencies
  call npm install || goto :fail_deps
)

rem One step, not three. build.mjs typechecks and runs the tests itself, side
rem by side, and refuses to bundle if either fails — so running `npm run
rem typecheck` and `npm test` here first did both of them twice, one after the
rem other, on every build.
echo [*] typecheck, tests, bundle  (%TIME%)
call node build.mjs || goto :fail_build

rem Packaging — the unpacked tree, then the Inno Setup installer (and, with
rem --portable, the portable exe alongside it). All of it lives in one script now, because
rem "run these two and wait for both" is not a thing batch can say without a
rem sentinel file and a polling loop, and because that script is where the
rem timings that justify the arrangement are written down.
rem
rem Inno Setup rather than electron-builder's NSIS for the installer: it is what
rem the rest of the range ships with, so one wizard, one publisher folder, one
rem uninstall entry style across ia glitch, ia pixelCam and this. A machine without
rem ISCC is told what it did not produce, rather than failing the run.
echo [*] packaging  (%TIME%)
call node tools\packWindows.mjs %FASTFLAG% %PACKFLAGS% || goto :fail_build


rem `^(` and `^)`, not `(` and `)`. Everything in a parenthesised block is
rem expanded when the block is *parsed*, so an unescaped `(%TIME%)` becomes
rem `(13:05:02.83)` and its closing bracket ends the `if` two lines early —
rem which quietly promoted the `exit /b 0` below to unconditional and skipped
rem the collect step on every full build. Same trap as the %APP_VERSION% note
rem this file used to carry: batch expands first and reads the brackets after.
if defined FASTFLAG (
  echo.
  echo === done ===  ^(%TIME%^)
  exit /b 0
)

echo.
echo [*] collecting artifacts into build\  (%TIME%)
call node tools\collect.mjs || goto :fail_collect

echo.
echo === done ===  (%TIME%)
dir /b build 2>nul
echo.
exit /b 0

rem ------------------------------------------------------------------ failures
:fail_deps
echo [x] npm install failed
exit /b 1
:fail_build
echo [x] build failed — a typecheck or test failure is printed above
exit /b 1
:fail_collect
echo [x] collecting artifacts failed
exit /b 1
