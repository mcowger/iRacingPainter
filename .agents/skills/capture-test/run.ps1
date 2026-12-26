# Runs irpaint-capture.exe, found beside this script, on the logged-in desktop. An SSH session cannot see the
# screen, so it goes through an interactive scheduled task. Output and "exit <code>" go to log.txt.
param([Parameter(Mandatory)][string]$Arguments)
$ErrorActionPreference = "Stop"
$name = "irpaint-test"
if ((Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue).State -eq "Running") {
    Write-Output "a run is already in progress; see log.txt"
    exit 1
}
$d = $PSScriptRoot
Set-Content "$d\run.cmd" "@echo off`r`n`"$d\irpaint-capture.exe`" $Arguments < nul > `"$d\log.txt`" 2>&1`r`necho exit %errorlevel% >> `"$d\log.txt`""
$action = New-ScheduledTaskAction -Execute "$d\run.cmd"
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 12)
Register-ScheduledTask -TaskName $name -Action $action -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $name
