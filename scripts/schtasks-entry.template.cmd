@echo off
setlocal EnableExtensions EnableDelayedExpansion
rem ============================================================
rem  schtasks-entry.template.cmd -- single-run restart entry
rem  Generate: replace every __PLACEHOLDER__ below with an
rem  ABSOLUTE Windows path, then run: schtasks-entry.cmd --self-check
rem  Usage:    schtasks-entry.cmd [--dry-run]
rem  Exit:     0 ok / 1 payload failed / 2 bad generation / 9 duplicate
rem  Lock:     marker file in LOCK_DIR; re-entry logs and exits 9;
rem            stale > 1200s is taken over; always freed via :cleanup
rem  Dry-run:  echoes every payload command verbatim, runs none.
rem ============================================================
set "BUN_EXE=__BUN_EXE__"
set "REPO_DIR=__REPO_DIR__"
set "DATA_DIR=__DATA_DIR__"
set "CONFIG_PATH=__CONFIG_PATH__"
set "LOCK_DIR=__LOCK_DIR__"
set "LOG_PATH=__LOG_PATH__"
set "LABEL=schtasks-entry"
set "STALE_SECONDS=1200"
set "DRY=0"
if "%~1"=="--dry-run" set "DRY=1"
if "%~1"=="--self-check" goto :selfcheck
if not "%~1"=="" if "%DRY%"=="0" (
  echo unknown argument: %~1 1>&2
  exit /b 2
)
rem --- clock (epoch seconds, locale-independent) ---
for /f "usebackq delims=" %%i in (`powershell -NoProfile -NonInteractive -Command "[DateTimeOffset]::UtcNow.ToUnixTimeSeconds()"`) do set "NOW=%%i"
if not defined NOW (
  echo cannot read epoch clock via powershell 1>&2
  exit /b 2
)
rem --- single-run lock: acquire or exit 9 ---
if not exist "%LOCK_DIR%" mkdir "%LOCK_DIR%"
set "LOCK_FILE=%LOCK_DIR%\restart-entry.lock"
if exist "!LOCK_FILE!" (
  set /p LOCK_TS=<"!LOCK_FILE!"
  set /a AGE=NOW-LOCK_TS
  if !AGE! LEQ %STALE_SECONDS% (
    call :log "duplicate entry: lock age !AGE!s <= %STALE_SECONDS%s, exit 9"
    exit /b 9
  )
  call :log "stale lock age !AGE!s > %STALE_SECONDS%s, taking over"
)
> "!LOCK_FILE!" echo !NOW!
call :log "lock acquired marker=!NOW!"
rem --- try/finally: payload exit is captured, cleanup always runs ---
call :payload
set "PAYLOAD_EXIT=%ERRORLEVEL%"
call :cleanup
exit /b %PAYLOAD_EXIT%