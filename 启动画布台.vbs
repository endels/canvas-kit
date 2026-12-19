' Canvas tray launcher - starts tray.ps1 with no console window.
' Double-click this file to start the canvas service in the system tray.
Dim fso, sh, root, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(WScript.ScriptFullName)
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & root & "\tray.ps1"""
sh.Run cmd, 0, False
