<#
.Synopsis
  Reports Windows services (Azure DevOps agents, Docker) to a MyAppsUptime Push monitor.
.Description
  Sends status=up when every service is Running, status=down with the stopped or missing services otherwise.
  If the machine is off or the task stops, no push arrives and the monitor goes DOWN after its interval.

  -Install copies this script to C:\ProgramData\MyAppsUptime and runs it every minute and at startup as SYSTEM.
  -Uninstall removes the task and the copied script.
.Example
  .\Watch-WindowsServices.ps1 -PushUrl "https://uptime.example.com/api/public/push/<token>" -Install
.Example
  .\Watch-WindowsServices.ps1 -PushUrl "https://uptime.example.com/api/public/push/<token>" -Services 'vstsagent.*','com.docker.service'
#>
[CmdletBinding(PositionalBinding = $false)]
param(
    [string]$PushUrl,
    # service names, wildcards allowed; each name must match at least one service
    [string[]]$Services = @('vstsagent.*', 'docker'),
    [switch]$Install,
    [switch]$Uninstall,
    [string]$TaskName = 'MyAppsUptime service watch'
)
$ErrorActionPreference = 'Stop'
$InstallDir = Join-Path $env:ProgramData 'MyAppsUptime'
$InstalledScript = Join-Path $InstallDir 'Watch-WindowsServices.ps1'

function Test-Admin {
    $id = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not $id.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Run this in PowerShell as Administrator.'
    }
}

if ($Uninstall) {
    Test-Admin
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Remove-Item $InstalledScript -Force -ErrorAction SilentlyContinue
    Write-Host "Removed task '$TaskName'." -ForegroundColor Green
    return
}

# the URL often arrives with line breaks when copied from the wrapped box on the monitor page
$PushUrl = (($PushUrl -replace '\s', '') -split '\?', 2)[0]
if ($PushUrl -notmatch '^https?://[^\s''"]+/api/public/push/[A-Za-z0-9_-]+$') {
    throw "PushUrl must be the push URL of the monitor in quotes, like `"https://<host>/api/public/push/<token>`". Got: '$PushUrl'"
}

if ($Install) {
    Test-Admin
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    Copy-Item -Path $PSCommandPath -Destination $InstalledScript -Force
    # the push URL is in the task arguments: only admins and SYSTEM may read the folder and the task
    icacls $InstallDir /inheritance:r /grant:r 'SYSTEM:(OI)(CI)F' 'Administrators:(OI)(CI)F' | Out-Null
    $list = ($Services | ForEach-Object { "'" + ($_ -replace "'", "''") + "'" }) -join ','
    $arg = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command `"& '$InstalledScript' -PushUrl '$PushUrl' -Services $list`""
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg
    $every = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
    $boot = New-ScheduledTaskTrigger -AtStartup
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -MultipleInstances IgnoreNew -StartWhenAvailable
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $every, $boot -Settings $settings -Principal $principal -Force | Out-Null
    Write-Host "Installed task '$TaskName' (every minute, as SYSTEM). Watching: $($Services -join ', ')" -ForegroundColor Green
}

$bad = [System.Collections.ArrayList]::new()
$running = 0
foreach ($name in $Services) {
    $found = @(Get-Service -Name $name -ErrorAction SilentlyContinue)
    if (-not $found) { [void]$bad.Add("$name (not found)"); continue }
    foreach ($s in $found) {
        if ($s.Status -eq 'Running') { $running++ } else { [void]$bad.Add("$($s.Name) ($($s.Status))") }
    }
}

$status = if ($bad.Count) { 'down' } else { 'up' }
$msg = if ($bad.Count) { "$env:COMPUTERNAME not running: $($bad -join ', ')" } else { "$env:COMPUTERNAME all $running services running" }
if ($msg.Length -gt 300) { $msg = $msg.Substring(0, 297) + '...' }

[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$uri = "$PushUrl`?status=$status&msg=$([Uri]::EscapeDataString($msg))"
Invoke-RestMethod -Uri $uri -Method Get -TimeoutSec 20 -UseBasicParsing | Out-Null
Write-Host "$status - $msg" -ForegroundColor $(if ($status -eq 'up') { 'Green' } else { 'Red' })
