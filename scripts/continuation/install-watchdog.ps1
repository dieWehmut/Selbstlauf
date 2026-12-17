[CmdletBinding()]
param(
    [int]$Port = 48920,
    [switch]$DryRun,
    [switch]$NoBuild,
    [switch]$Startup
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$LASTEXITCODE = 0
if ([string]::IsNullOrWhiteSpace($PSScriptRoot)) {
    throw 'cannot determine the watchdog script directory'
}
$scriptRoot = [System.IO.Path]::GetFullPath($PSScriptRoot)
$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $scriptRoot '..\..'))
$startScript = [System.IO.Path]::GetFullPath((Join-Path $scriptRoot 'start-watchdog.ps1'))
if (-not (Test-Path -LiteralPath $startScript -PathType Leaf)) {
    throw "watchdog start script not found: $startScript"
}
$stateRoot = Join-Path $env:LOCALAPPDATA 'ai-cli-bypass\continuation'
$pidFile = Join-Path $stateRoot 'watchdog.pid.json'
$manifestPath = Join-Path $stateRoot 'install-manifest.json'
$taskName = 'Selbstlauf Continuation Watchdog'
# schtasks.exe denies "/SC ONLOGON" to a non-elevated account, so the per-user
# logon task goes through the sibling helper, which uses the ScheduledTasks
# cmdlets. WATCHDOG_SCHTASKS_PATH still overrides both for tests.
$startupHelper = [System.IO.Path]::GetFullPath((Join-Path $scriptRoot 'startup-task.ps1'))
if (-not [string]::IsNullOrWhiteSpace($env:WATCHDOG_SCHTASKS_PATH)) {
    $taskTool = @($env:WATCHDOG_SCHTASKS_PATH)
}
elseif (Test-Path -LiteralPath $startupHelper -PathType Leaf) {
    $taskTool = @('powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $startupHelper)
}
else {
    $taskTool = @('schtasks.exe')
}

function Test-LegacyNativeArgumentEscaping {
    param([string]$ToolPath)

    # Windows PowerShell 5.1 (and PowerShell 6.0-7.2, which have no
    # $PSNativeCommandArgumentPassing) do not escape embedded double quotes
    # when composing a native command line. PowerShell 7.3+ does in Standard
    # mode, and in the default Windows mode for tools like schtasks.exe;
    # Windows mode only keeps legacy passing for the shell/batch hosts.
    if ($PSVersionTable.PSVersion.Major -lt 6) { return $true }
    if ($PSVersionTable.PSEdition -eq 'Desktop') { return $true }
    if ($PSVersionTable.PSVersion -lt [version]'7.3') { return $true }
    $argumentPassing = Get-Variable -Name 'PSNativeCommandArgumentPassing' -ErrorAction SilentlyContinue
    if ($null -eq $argumentPassing) { return $false }
    $mode = [string]$argumentPassing.Value
    if ($mode -ieq 'Legacy') { return $true }
    if ($mode -ieq 'Standard') { return $false }
    if ($mode -ieq 'Windows') {
        if ($ToolPath -match '(?i)\.(?:bat|cmd|js|vbs|wsf)$') { return $true }
        return [bool]($ToolPath -match '(?i)(?:^|[\\/])(?:cmd|cscript|find|sqlcmd|wscript)\.exe$')
    }
    return $false
}

function Invoke-TaskTool {
    param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Arguments)

    # The task tool writes "task not found" to stderr, and with the script-wide
    # $ErrorActionPreference = 'Stop' that native output would become a
    # terminating error before $LASTEXITCODE could be inspected.
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $toolPath = [string]$taskTool[0]
        $toolArguments = @($taskTool | Select-Object -Skip 1) + @($Arguments)
        $isNativeTool = $toolPath -notmatch '\.(?:cmd|bat|ps1)$'
        $legacyEscaping = $isNativeTool -and (Test-LegacyNativeArgumentEscaping -ToolPath $toolPath)
        $nativeArguments = @()
        for ($index = 0; $index -lt $toolArguments.Count; $index++) {
            $value = [string]$toolArguments[$index]
            if ($legacyEscaping -and $index -gt 0 -and ([string]$toolArguments[$index - 1] -ieq '/TR')) {
                # Only legacy native argument passing needs manual quote
                # escaping; PowerShell 7.3+ already escapes quotes itself and
                # would otherwise put a literal \" in the task action.
                $value = $value.Replace('"', '\"')
            }
            $nativeArguments += $value
        }
        $null = & $toolPath @nativeArguments 2>&1
        return $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $previous
    }
}

$startParameters = @{
    Port = $Port
    DryRun = [bool]$DryRun
    NoBuild = [bool]$NoBuild
}
& $startScript @startParameters
if ($LASTEXITCODE -ne 0) { throw "watchdog start failed with exit code $LASTEXITCODE" }

$record = Get-Content -LiteralPath $pidFile -Raw | ConvertFrom-Json
$origin = "http://127.0.0.1:$($record.port)"
Invoke-RestMethod -Method Post -Uri "$origin/api/install" -Headers @{ Origin = $origin } | Out-Null
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    throw "watchdog install manifest was not created: $manifestPath"
}

if ($Startup) {
    $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    $ownsExistingTask = $null -ne $manifest.startupTask -and
        [bool]$manifest.startupTask.owned -and
        [string]$manifest.startupTask.name -eq $taskName

    $taskExists = (Invoke-TaskTool /Query /TN $taskName) -eq 0
    if ($taskExists -and -not $ownsExistingTask) {
        throw "refusing to replace unowned scheduled task '$taskName'"
    }

    $portText = $Port.ToString([System.Globalization.CultureInfo]::InvariantCulture)
    $taskAction = 'powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "' + $startScript + '" -Port ' + $portText + ' -NoBuild'
    if ($DryRun) { $taskAction += ' -DryRun' }
    $createExitCode = Invoke-TaskTool /Create /TN $taskName /SC ONLOGON /RL LIMITED /TR $taskAction /F
    if ($createExitCode -ne 0) { throw "scheduled task registration failed with exit code $createExitCode" }

    try {
        $manifest.startupTask = [ordered]@{ name = $taskName; owned = $true }
        $manifest.updatedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $temporaryManifest = "$manifestPath.tmp"
        $manifestJson = $manifest | ConvertTo-Json -Depth 8
        [System.IO.File]::WriteAllText($temporaryManifest, $manifestJson, (New-Object System.Text.UTF8Encoding($false)))
        Move-Item -LiteralPath $temporaryManifest -Destination $manifestPath -Force
    }
    catch {
        if (-not $ownsExistingTask) { $null = Invoke-TaskTool /Delete /TN $taskName /F }
        throw
    }
}

Write-Output "watchdog installed; state: $stateRoot; startup: $([bool]$Startup)"
