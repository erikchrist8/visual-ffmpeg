<#
  Lets other devices on your home network reach Visual FFmpeg, and starts it when you sign in.
    .\setup.ps1            set both up and start it now
    .\setup.ps1 -Remove    undo both
  Windows asks for administrator permission, which firewall rules need.
#>
param([switch]$Remove, [string]$User = "$env:USERDOMAIN\$env:USERNAME")
$ErrorActionPreference = 'Stop'
$name = 'Visual FFmpeg'

$me = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    $arguments = "-NoProfile -NoExit -ExecutionPolicy Bypass -File `"$PSCommandPath`" -User `"$User`""
    if ($Remove) { $arguments += ' -Remove' }
    Start-Process powershell.exe -Verb RunAs -ArgumentList $arguments
    return
}

# Clear earlier versions first, so running this again applies a changed port.
Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue | ForEach-Object {
    $_ | Stop-ScheduledTask
    $_ | Unregister-ScheduledTask -Confirm:$false
}
# Stopping the task can leave the server itself running.
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -like '*server.js --log server.log*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue | Remove-NetFirewallRule
if ($Remove) {
    Write-Host 'Removed the firewall rule and automatic start.'
    return
}

$node = (Get-Command node.exe).Source
$port = 8090
$configFile = Join-Path $PSScriptRoot 'config.json'
if (Test-Path $configFile) {
    $configured = (Get-Content $configFile -Raw | ConvertFrom-Json).port
    if ($configured) { $port = $configured }
}

# Only this port, only on networks marked Private, only from devices on the same network.
New-NetFirewallRule -DisplayName $name -Direction Inbound -Action Allow -Protocol TCP -LocalPort $port `
    -Program $node -Profile Private -RemoteAddress LocalSubnet | Out-Null

# Runs without a window, as you, so it can use the graphics card and your folders.
$action = New-ScheduledTaskAction -Execute 'conhost.exe' -WorkingDirectory $PSScriptRoot `
    -Argument "--headless `"$node`" server.js --log server.log"
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $name -Action $action -Settings $settings -Principal $principal `
    -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $User) | Out-Null
Start-ScheduledTask -TaskName $name

Write-Host "Visual FFmpeg is running and will start when $User signs in."
Write-Host "Open http://localhost:$port here. The page shows the address for your other devices."
if (Get-NetConnectionProfile | Where-Object NetworkCategory -eq 'Public') {
    Write-Warning 'A connected network is marked Public. Other devices on it are blocked until you mark it Private in Windows Settings.'
}
