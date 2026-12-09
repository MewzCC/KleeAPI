[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$ConfigPath)

$ErrorActionPreference = 'Stop'
$c = $null
$stage = 'preflight'
$utf8 = New-Object Text.UTF8Encoding($false)
function Save-Result($value) {
    if ($c -and $c.stateDir) {
        [IO.File]::WriteAllText((Join-Path $c.stateDir 'install-result.json'), ($value | ConvertTo-Json -Depth 6), $utf8)
    }
}
function Hash-Text([string]$value) {
    $hash = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($value)))).Replace('-','').ToLowerInvariant() }
    finally { $hash.Dispose() }
}
function Invoke-Tailscale([string[]]$Arguments) {
    $result = & $c.tailscale @Arguments 2>&1
    if ($LASTEXITCODE -ne 0) { throw 'Tailscale command failed; no credential output was saved.' }
    return ($result -join "`n")
}
function Owned-Task($task, [string]$scriptPath) {
    return $task -and @($task.Actions).Count -eq 1 -and
        $task.Actions[0].Execute -ieq $c.node -and
        $task.Actions[0].Arguments -ceq ('"' + $scriptPath + '" --config "' + $ConfigPath + '"') -and
        $task.Actions[0].WorkingDirectory -ieq $c.root
}

try {
    $admin = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    if (!$admin.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Windows administrator authorization is required.' }
    $ConfigPath = [IO.Path]::GetFullPath($ConfigPath)
    $c = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
    $root = [IO.Path]::GetFullPath($c.root).TrimEnd('\')
    $expectedState = Join-Path $root 'runtime\website-service'
    if ($c.schema -ne 1 -or $c.stateDir -ine $expectedState -or $ConfigPath -ine (Join-Path $expectedState 'config.json') -or $c.port -ne 18998) { throw 'Unexpected local service configuration.' }
    foreach ($path in @($c.node,$c.bridge,$c.worker,$c.watchdog)) {
        if (![IO.Path]::GetFullPath($path).StartsWith($root + '\',[StringComparison]::OrdinalIgnoreCase) -or !(Test-Path -LiteralPath $path -PathType Leaf)) { throw 'Required source/runtime path is invalid.' }
    }
    if ($c.manageApiRelay -eq $true -and ($c.relayPort -ne 18890 -or !$c.apiRelay -or !(Test-Path -LiteralPath $c.apiRelay -PathType Leaf) -or ![IO.Path]::GetFullPath($c.apiRelay).StartsWith($root + '\',[StringComparison]::OrdinalIgnoreCase))) { throw 'Invalid API relay source/port.' }
    $account = New-Object Security.Principal.NTAccount($c.ownerUser)
    $sid = $account.Translate([Security.Principal.SecurityIdentifier])
    if ($sid.Value -ne $c.ownerSid) { throw 'Original Windows account identity changed.' }

    # This directory contains only local paths, service state and bounded logs, never key values.
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true,$false)
    foreach ($identity in @($sid.Value,'S-1-5-18','S-1-5-32-544')) {
        $rule = New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier($identity)),'FullControl','ContainerInherit,ObjectInherit','None','Allow')
        $acl.AddAccessRule($rule)
    }
    $acl.SetOwner($sid)
    Set-Acl -LiteralPath $c.stateDir -AclObject $acl

    $taskPath = '\KleeAPI\'
    $taskName = 'KleeAPI-SiteBridge'
    $watchdogName = 'KleeAPI-SiteBridgeWatchdog'
    $oldMain = Get-ScheduledTask -TaskPath $taskPath -TaskName $taskName -ErrorAction SilentlyContinue
    $oldWatchdog = Get-ScheduledTask -TaskPath $taskPath -TaskName $watchdogName -ErrorAction SilentlyContinue
    $relayName = 'KleeAPI-ApiRelay'
    $relayArgs = '"' + $c.apiRelay + '"'
    $oldRelay = Get-ScheduledTask -TaskPath $taskPath -TaskName $relayName -ErrorAction SilentlyContinue
    if ($c.manageApiRelay -eq $true -and $oldRelay -and (@($oldRelay.Actions).Count -ne 1 -or $oldRelay.Actions[0].Execute -ine $c.node -or $oldRelay.Actions[0].Arguments -cne $relayArgs)) { throw 'Unrelated API relay task found; left unchanged.' }
    $gatewayName = 'KleeAPI-Gateway'
    $managerPath = Join-Path $c.root 'scripts\manager.mjs'
    $gatewayArgs = '"' + $managerPath + '" start --no-browser'
    $oldGateway = Get-ScheduledTask -TaskPath $taskPath -TaskName $gatewayName -ErrorAction SilentlyContinue
    if ($c.manageGatewayAtLogon -eq $true -and $oldGateway -and (@($oldGateway.Actions).Count -ne 1 -or $oldGateway.Actions[0].Execute -ine $c.node -or $oldGateway.Actions[0].Arguments -cne $gatewayArgs)) { throw 'Unrelated gateway task found; left unchanged.' }
    if (($oldMain -and !(Owned-Task $oldMain $c.worker)) -or ($oldWatchdog -and !(Owned-Task $oldWatchdog $c.watchdog))) { throw 'An unrelated scheduled task uses the requested name; left unchanged.' }
    $ownerIds = @(Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -LocalPort $c.port -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
    $legacy = $null
    if ($ownerIds.Count -gt 0 -and !$oldMain) {
        if ($ownerIds.Count -ne 1 -or $ownerIds[0] -ne $c.legacyPid) { throw 'The bridge port belongs to another process; left unchanged.' }
        $legacy = Get-CimInstance Win32_Process -Filter ("ProcessId=" + [int]$c.legacyPid)
        $created = $legacy.CreationDate.ToUniversalTime().ToString('o')
        if (!$legacy -or $created -ne $c.legacyCreatedUtc -or (Hash-Text $legacy.CommandLine) -ne $c.legacyCommandHash) { throw 'The temporary bridge process identity changed; left unchanged.' }
    }

    $stage = 'backup'
    $backup = Join-Path $c.stateDir ('backup-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    New-Item -ItemType Directory -Path $backup -Force | Out-Null
    if ($oldMain) { Export-ScheduledTask -TaskPath $taskPath -TaskName $taskName | Set-Content -LiteralPath (Join-Path $backup 'bridge-task.xml') -Encoding UTF8 }
    if ($oldWatchdog) { Export-ScheduledTask -TaskPath $taskPath -TaskName $watchdogName | Set-Content -LiteralPath (Join-Path $backup 'watchdog-task.xml') -Encoding UTF8 }
    if ($oldGateway) { Export-ScheduledTask -TaskPath $taskPath -TaskName $gatewayName | Set-Content -LiteralPath (Join-Path $backup 'gateway-task.xml') -Encoding UTF8 }
    if ($oldRelay) { Export-ScheduledTask -TaskPath $taskPath -TaskName $relayName | Set-Content -LiteralPath (Join-Path $backup 'api-relay-task.xml') -Encoding UTF8 }
    Invoke-Tailscale @('serve','status','--json') | Set-Content -LiteralPath (Join-Path $backup 'tailscale-serve.json') -Encoding UTF8
    sc.exe qc Tailscale | Set-Content -LiteralPath (Join-Path $backup 'tailscale-service.txt') -Encoding UTF8
    sc.exe qfailure Tailscale | Add-Content -LiteralPath (Join-Path $backup 'tailscale-service.txt') -Encoding UTF8
    sc.exe qfailureflag Tailscale | Add-Content -LiteralPath (Join-Path $backup 'tailscale-service.txt') -Encoding UTF8

    $stage = 'register-tasks'
    $scheduler = New-Object -ComObject Schedule.Service
    $scheduler.Connect()
    try { $folder = $scheduler.GetFolder($taskPath.TrimEnd('\')) } catch { $folder = $scheduler.GetFolder('\').CreateFolder('KleeAPI') }
    if ($oldWatchdog) { Stop-ScheduledTask -InputObject $oldWatchdog }
    $principal = New-ScheduledTaskPrincipal -UserId $c.ownerUser -LogonType S4U -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -Hidden -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
    $startup = New-ScheduledTaskTrigger -AtStartup
    $logon = New-ScheduledTaskTrigger -AtLogOn -User $c.ownerUser
    $mainAction = New-ScheduledTaskAction -Execute $c.node -Argument ('"' + $c.worker + '" --config "' + $ConfigPath + '"') -WorkingDirectory $c.root
    if (!$oldMain -or $oldMain.State -ne 'Running') {
        Register-ScheduledTask -TaskPath $taskPath -TaskName $taskName -Action $mainAction -Trigger @($startup,$logon) -Principal $principal -Settings $settings -Description 'KleeAPI loopback-only public-data bridge; no interactive login or stored password required.' -Force | Out-Null
    }
    $minute = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) -RepetitionInterval (New-TimeSpan -Minutes 1)
    $watchSettings = New-ScheduledTaskSettingsSet -Hidden -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    $watchAction = New-ScheduledTaskAction -Execute $c.node -Argument ('"' + $c.watchdog + '" --config "' + $ConfigPath + '"') -WorkingDirectory $c.root
    Register-ScheduledTask -TaskPath $taskPath -TaskName $watchdogName -Action $watchAction -Trigger @($startup,$logon,$minute) -Principal $principal -Settings $watchSettings -Description 'Minute health checks and least-privilege recovery for the site bridge and its tailnet forward.' -Force | Out-Null
    # The original account may operate its own limited tasks; no SYSTEM worker or saved password.
    $descriptor = 'D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;' + $sid.Value + ')'
    $folder.GetTask($taskName).SetSecurityDescriptor($descriptor,0)
    $folder.GetTask($watchdogName).SetSecurityDescriptor($descriptor,0)
    if ($c.manageApiRelay -eq $true) {
        $relayAction = New-ScheduledTaskAction -Execute $c.node -Argument $relayArgs -WorkingDirectory $c.root
        if (!$oldRelay -or $oldRelay.State -ne 'Running') {
            Register-ScheduledTask -TaskPath $taskPath -TaskName $relayName -Action $relayAction -Trigger @($startup,$logon) -Principal $principal -Settings $settings -Description 'Loopback-only authenticated model API relay; preserve the separate public display bridge.' -Force | Out-Null
        }
        $folder.GetTask($relayName).SetSecurityDescriptor($descriptor,0)
    }
    if ($c.manageGatewayAtLogon -eq $true) {
        $gatewayPrincipal = New-ScheduledTaskPrincipal -UserId $c.ownerUser -LogonType Interactive -RunLevel Limited
        $gatewayAction = New-ScheduledTaskAction -Execute $c.node -Argument $gatewayArgs -WorkingDirectory $c.root
        if (!$oldGateway -or $oldGateway.State -ne 'Running') {
            Register-ScheduledTask -TaskPath $taskPath -TaskName $gatewayName -Action $gatewayAction -Trigger $logon -Principal $gatewayPrincipal -Settings $settings -Description 'Run the existing native KleeAPI manager after the original Windows user logs in; preserve DPAPI identity.' -Force | Out-Null
        }
        $folder.GetTask($gatewayName).SetSecurityDescriptor($descriptor,0)
    }

    $stage = 'tailscale-resilience'
    Set-Service -Name Tailscale -StartupType Automatic
    if ((Get-Service Tailscale).Status -ne 'Running') { Start-Service Tailscale }
    Invoke-Tailscale @('set','--unattended=true') | Out-Null
    $failure = (sc.exe qfailure Tailscale) -join "`n"
    if ($failure -notmatch 'RESTART') {
        sc.exe failure Tailscale reset= 86400 actions= restart/5000/restart/15000/restart/60000 | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not configure Tailscale service recovery.' }
    }
    sc.exe failureflag Tailscale 1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not enable Tailscale non-crash failure recovery.' }
    $serve = Invoke-Tailscale @('serve','status','--json') | ConvertFrom-Json
    $existing = $serve.TCP.PSObject.Properties | Where-Object { $_.Name -eq [string]$c.port } | Select-Object -ExpandProperty Value
    if ($existing -and $existing.TCPForward -ne ('127.0.0.1:' + $c.port)) { throw 'Conflicting Tailscale site port; existing forward preserved.' }
    if (!$existing) { Invoke-Tailscale @('serve','--bg',('--tcp=' + $c.port),('tcp://127.0.0.1:' + $c.port)) | Out-Null }

    $stage = 'start-and-check'
    if ($c.manageApiRelay -eq $true) {
        if ($c.relayLegacyPid) {
            $old = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$c.relayLegacyPid)
            if ($old) {
                if ((Hash-Text $old.CommandLine) -ne $c.relayLegacyCommandHash -or $old.CreationDate.ToUniversalTime().ToString('o') -ne $c.relayLegacyCreatedUtc) { throw 'Temporary API relay process identity changed; left unchanged.' }
                Stop-Process -Id $c.relayLegacyPid
            }
        }
        if ((Get-ScheduledTask -TaskPath $taskPath -TaskName $relayName).State -ne 'Running') { Start-ScheduledTask -TaskPath $taskPath -TaskName $relayName }
    }
    if ($c.manageGatewayAtLogon -eq $true -and (Get-ScheduledTask -TaskPath $taskPath -TaskName $gatewayName).State -ne 'Running') {
        Start-ScheduledTask -TaskPath $taskPath -TaskName $gatewayName
    }
    if ($legacy) {
        $current = Get-CimInstance Win32_Process -Filter ("ProcessId=" + [int]$c.legacyPid)
        if (!$current -or (Hash-Text $current.CommandLine) -ne $c.legacyCommandHash -or $current.CreationDate.ToUniversalTime().ToString('o') -ne $c.legacyCreatedUtc) { throw 'Temporary bridge identity changed before handover.' }
        Stop-Process -Id $c.legacyPid
    }
    if ((Get-ScheduledTask -TaskPath $taskPath -TaskName $taskName).State -ne 'Running') { Start-ScheduledTask -TaskPath $taskPath -TaskName $taskName }
    $ready = $false
    for ($attempt=0; $attempt -lt 30; $attempt++) {
        Start-Sleep -Seconds 1
        try {
            $data = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $c.port + '/site-data.json') -TimeoutSec 2
            if ($data.version -eq 2) { $ready = $true; break }
        } catch {}
    }
    if (!$ready) { throw 'The scheduled bridge did not become ready; inspect its Task Scheduler result.' }
    Start-ScheduledTask -TaskPath $taskPath -TaskName $watchdogName
    Save-Result @{ success=$true; stage='complete'; taskPath=$taskPath; bridgeTask=$taskName; watchdogTask=$watchdogName; logonType='S4U'; runLevel='Limited'; tailscaleUnattendedCommandSucceeded=$true; backup=$backup; checkedAt=(Get-Date).ToUniversalTime().ToString('o') }
    exit 0
} catch {
    Save-Result @{ success=$false; stage=$stage; errorType=$_.Exception.GetType().Name; message=$_.Exception.Message; checkedAt=(Get-Date).ToUniversalTime().ToString('o') }
    exit 1
}
