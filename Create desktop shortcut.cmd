@echo off
rem Double-click once to put a "QA Agent" shortcut on your desktop. It runs "Start QA Agent.cmd" from this folder.
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$s = (New-Object -ComObject WScript.Shell).CreateShortcut([IO.Path]::Combine([Environment]::GetFolderPath('Desktop'), 'QA Agent.lnk'));" ^
  "$s.TargetPath = (Resolve-Path 'Start QA Agent.cmd').Path; $s.WorkingDirectory = (Get-Location).Path;" ^
  "$s.IconLocation = 'shell32.dll,22'; $s.WindowStyle = 7; $s.Description = 'Start the Universal Website QA Agent'; $s.Save()"
if errorlevel 1 (
  echo The shortcut could not be made. You can right-click "Start QA Agent.cmd" and choose Send to, Desktop instead.
) else (
  echo A "QA Agent" shortcut is now on your desktop. Double-click it to start the tool.
)
pause
