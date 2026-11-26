Set shell = CreateObject("WScript.Shell")

command = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File ""C:\claude\book_dashboard\start-dashboard.ps1"""

shell.Run command, 0, False
