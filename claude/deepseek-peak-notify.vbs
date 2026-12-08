' Windowless launcher for deepseek-peak-notify.ps1.
'
' powershell.exe is a console-subsystem exe, so Task Scheduler starting it
' allocates a console window, and -WindowStyle Hidden only hides it *after* it
' exists -- a visible flash on every timer tick. wscript is GUI-subsystem, so
' there is no console to flash; window style 0 launches PowerShell with its
' console created already-hidden. //B (batch) suppresses error dialogs.
'
' No -ExecutionPolicy override: this is an unmarked local file, which the
' machine's RemoteSigned policy already permits.
'
' The ps1 path is derived from this file's own location, so the repo can move.
' ponytail: VBScript is a deprecated feature-on-demand on Win11. If it goes,
' replace this with any host that passes CREATE_NO_WINDOW to CreateProcess.

Dim sh, dir
Set sh = CreateObject("WScript.Shell")
dir = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))
sh.Run "powershell.exe -NoProfile -File """ & dir & "deepseek-peak-notify.ps1""", 0, False
