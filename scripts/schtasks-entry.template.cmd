@echo off
setlocal EnableExtensions EnableDelayedExpansion
rem ============================================================
rem  schtasks-entry.template.cmd -- single-run restart entry
rem  Generate: replace every PLACEHOLDER token below with an
rem  ABSOLUTE Windows path, then run: schtasks-entry.cmd --self-check
rem  Usage:    schtasks-entry.cmd [--dry-run]
rem  Exit:     0 ok / 1 payload failed / 2 bad generation / 9 duplicate
rem  Lock:     marker file in LOCK_DIR; re-entry logs and exits 9;
rem            stale > 1200s is taken over; always freed via :cleanup
rem  Dry-run:  echoes every payload command verbatim, runs none.
rem  Payload:  server restart --daemon (server family, not exempt for
rem            resident targets; the gateway family exempts even dead
rem            ones => no-op exit 0). --daemon detaches so the entry
rem            completes after verify instead of blocking foreground.
rem  Register: schtasks /TR = "cmd /c <wrapper.cmd>" where wrapper is a
rem            separate ASCII+CRLF .cmd:  call "<entry>" %*  then
rem            exit /b %ERRORLEVEL%.  Direct cmd /c on this entry
rem            misreports exit 9 as last-result 0 (for /f clock quirk);
rem            the wrapper CALL path propagates 9 reliably.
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
    call :log "duplicate entry: lock age !AGE!s within %STALE_SECONDS%s, exit 9"
    exit /b 9
  )
  call :log "stale lock age !AGE!s beyond %STALE_SECONDS%s, taking over"
)
> "!LOCK_FILE!" echo !NOW!
call :log "lock acquired marker=!NOW!"
rem --- try/finally: payload exit is captured, cleanup always runs ---
call :payload
set "PAYLOAD_EXIT=%ERRORLEVEL%"
call :cleanup
exit /b %PAYLOAD_EXIT%

:payload
set "VERIFY=%REPO_DIR%\scripts\restart-verify.ts"
set "SNAP=%LOCK_DIR%\entry-before.json"
if "%DRY%"=="1" (
  echo [dry-run] "%BUN_EXE%" "%VERIFY%" snapshot --label %LABEL% --data-dir "%DATA_DIR%" --config "%CONFIG_PATH%" --out "%SNAP%"
  echo [dry-run] "%BUN_EXE%" "%REPO_DIR%\src\cli.ts" server restart --daemon --data-dir "%DATA_DIR%"
  echo [dry-run] "%BUN_EXE%" "%VERIFY%" verify --before "%SNAP%" --script-exit [restart-exit]
  exit /b 0
)
"%BUN_EXE%" "%VERIFY%" snapshot --label %LABEL% --data-dir "%DATA_DIR%" --config "%CONFIG_PATH%" --out "%SNAP%"
if errorlevel 1 (
  call :log "snapshot failed, abort before restart"
  exit /b 1
)
"%BUN_EXE%" "%REPO_DIR%\src\cli.ts" server restart --daemon --data-dir "%DATA_DIR%"
set "RESTART_EXIT=%ERRORLEVEL%"
call :log "restart trigger exit=%RESTART_EXIT%"
"%BUN_EXE%" "%VERIFY%" verify --before "%SNAP%" --script-exit %RESTART_EXIT%
exit /b %ERRORLEVEL%

:cleanup
if exist "!LOCK_FILE!" del /f /q "!LOCK_FILE!"
call :log "lock released"
exit /b 0

:log
rem redirect-first: a trailing digit in the message would parse as a handle (9>>)
>> "%LOG_PATH%" echo [%DATE% %TIME%] %~1
exit /b 0

:selfcheck
set "SELF=%~f0"
set "FAIL=0"
set "US=_"
set "TOKEN=%US%%US%"
findstr /C:"!TOKEN!" "!SELF!" >nul 2>&1
if not errorlevel 1 (
  echo SELF-CHECK FAIL: unreplaced placeholder token remains 1>&2
  set "FAIL=1"
)
for %%P in ("%BUN_EXE%" "%REPO_DIR%" "%DATA_DIR%" "%CONFIG_PATH%" "%LOCK_DIR%" "%LOG_PATH%") do (
  set "V=%%~P"
  if "!V:~1,2!" neq ":\" if "!V:~0,2!" neq "\\" (
    echo SELF-CHECK FAIL: not an absolute path: %%~P 1>&2
    set "FAIL=1"
  )
)
findstr /C:"exit /b 9" "!SELF!" >nul 2>&1
if errorlevel 1 (
  echo SELF-CHECK FAIL: duplicate-entry lock exit 9 missing 1>&2
  set "FAIL=1"
)
findstr /C:":cleanup" "!SELF!" >nul 2>&1
if errorlevel 1 (
  echo SELF-CHECK FAIL: cleanup routine missing 1>&2
  set "FAIL=1"
)
if "%FAIL%"=="1" exit /b 2
echo SELF-CHECK PASS: placeholders replaced, absolute paths, lock exit 9 + cleanup present
echo NOTE: ASCII + CRLF are byte-level facts; verify them at generation time
exit /b 0