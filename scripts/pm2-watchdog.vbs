Option Explicit

Dim shell, files, pm2Home, pm2Module, nodePath, cliPath, daemonPath, logPath
Dim daemonPid, checkOnly, result
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
pm2Home = shell.Environment("Process")("PM2_HOME")
If pm2Home = "" Then pm2Home = shell.ExpandEnvironmentStrings("%USERPROFILE%\.pm2")
pm2Module = shell.ExpandEnvironmentStrings("%APPDATA%\npm\node_modules\pm2")
nodePath = shell.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe")
cliPath = files.BuildPath(pm2Module, "bin\pm2")
daemonPath = files.BuildPath(pm2Module, "lib\Daemon.js")
logPath = files.BuildPath(pm2Home, "watchdog.log")
checkOnly = False
If WScript.Arguments.Count = 1 Then checkOnly = WScript.Arguments(0) = "--check"

daemonPid = FindPm2Daemon()
If daemonPid <> 0 Then
    If checkOnly Then
        WScript.Echo "PM2 running (PID " & daemonPid & ")."
    Else
        CheckServiceHealth
    End If
    WScript.Quit 0
End If
If checkOnly Then
    WScript.Echo "PM2 daemon not found."
    WScript.Quit 1
End If

If Not files.FileExists(nodePath) Or Not files.FileExists(cliPath) Then
    Fail "Node.js or the PM2 CLI was not found."
End If
If Not files.FileExists(files.BuildPath(pm2Home, "dump.pm2")) And _
   Not files.FileExists(files.BuildPath(pm2Home, "dump.pm2.bak")) Then
    Fail "No saved PM2 process list was found."
End If

WriteLog "PM2 daemon absent. Restoring the saved process list."
shell.Environment("Process")("PM2_HOME") = pm2Home
result = shell.Run(Quoted(nodePath) & " " & Quoted(cliPath) & " resurrect", 0, True)
If result <> 0 Then Fail "PM2 resurrect exited with code " & result & "."
daemonPid = FindPm2Daemon()
If daemonPid = 0 Then Fail "PM2 daemon was not found after resurrect."
WriteLog "PM2 daemon restored (PID " & daemonPid & ")."
WScript.Quit 0

Sub CheckServiceHealth()
    Dim healthScript, healthResult
    healthScript = files.BuildPath(files.GetParentFolderName(WScript.ScriptFullName), "pm2-watchdog-health.mjs")
    If Not files.FileExists(nodePath) Or Not files.FileExists(healthScript) Then
        Fail "Node.js or the service health probe was not found."
    End If
    healthResult = shell.Run(Quoted(nodePath) & " " & Quoted(healthScript) & " " & Quoted(pm2Module) & " " & Quoted(pm2Home), 0, True)
    If healthResult <> 0 Then Fail "Service health probe exited with code " & healthResult & "."
End Sub

Function FindPm2Daemon()
    Dim wmi, process, command, found, boundary
    Set wmi = GetObject("winmgmts:\\.\root\cimv2")
    FindPm2Daemon = 0
    ' A stale PM2 PID file may refer to a completely different process.
    For Each process In wmi.ExecQuery("SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name = 'node.exe'")
        If Not IsNull(process.CommandLine) Then
            command = Trim(process.CommandLine)
            If Right(command, 1) = """" Then command = Left(command, Len(command) - 1)
            found = InStrRev(command, daemonPath, -1, vbTextCompare)
            If found > 1 And found + Len(daemonPath) - 1 = Len(command) Then
                boundary = Mid(command, found - 1, 1)
                If boundary = " " Or boundary = """" Then
                    FindPm2Daemon = process.ProcessId
                    Exit Function
                End If
            End If
        End If
    Next
End Function

Sub WriteLog(message)
    Dim logFile
    If Not files.FolderExists(pm2Home) Then Exit Sub
    If files.FileExists(logPath) Then
        If files.GetFile(logPath).Size >= 1048576 Then
            If files.FileExists(logPath & ".previous") Then files.DeleteFile logPath & ".previous"
            files.MoveFile logPath, logPath & ".previous"
        End If
    End If
    Set logFile = files.OpenTextFile(logPath, 8, True)
    logFile.WriteLine Now & " " & message
    logFile.Close
End Sub

Sub Fail(message)
    WriteLog "PM2 watchdog failed: " & message
    WScript.Quit 1
End Sub

Function Quoted(value)
    Quoted = """" & value & """"
End Function
