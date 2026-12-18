@echo off
rem Run the plugin with the Node that WorkBuddy ships (listed in WORKBUDDY_EXTRA_PATHS), else the one on PATH.
setlocal
set "NODE="
if defined WORKBUDDY_EXTRA_PATHS (
  for %%D in ("%WORKBUDDY_EXTRA_PATHS:;=" "%") do (
    if not defined NODE if exist "%%~D\node.exe" set "NODE=%%~D\node.exe"
  )
)
if not defined NODE set "NODE=node"
"%NODE%" %*
