$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$script:RepositoryRoot = Split-Path -Parent $PSScriptRoot
$script:Readmes = @(
    (Join-Path $script:RepositoryRoot 'README.md'),
    (Join-Path $script:RepositoryRoot 'docs\README.zh-TW.md'),
    (Join-Path $script:RepositoryRoot 'docs\README.en.md')
)
$script:WindowsScripts = @(
    'install-claude-windows.ps1', 'uninstall-claude-windows.ps1',
    'install-codex-windows.ps1', 'uninstall-codex-windows.ps1',
    'install-opencode-windows.ps1', 'uninstall-opencode-windows.ps1'
)
$script:LinuxScripts = @(
    'install-claude-root.sh', 'reset-claude.sh',
    'install-codex-root.sh', 'reset-codex.sh',
    'install-opencode-root.sh', 'reset-opencode.sh'
)
$script:Packages = @('@anthropic-ai/claude-code', '@openai/codex', '@opencode/cli')
$script:LegacyPackages = @('opencode-ai')
$script:Arguments = @(
    '--dangerously-skip-permissions',
    '--dangerously-bypass-approvals-and-sandbox',
    '--auto'
)
$script:OrganizedScriptPaths = @(
    'scripts\install\windows\install-claude-windows.ps1',
    'scripts\install\windows\install-codex-windows.ps1',
    'scripts\install\windows\install-opencode-windows.ps1',
    'scripts\uninstall\windows\uninstall-claude-windows.ps1',
    'scripts\uninstall\windows\uninstall-codex-windows.ps1',
    'scripts\uninstall\windows\uninstall-opencode-windows.ps1',
    'scripts\install\linux\install-claude-root.sh',
    'scripts\install\linux\install-codex-root.sh',
    'scripts\install\linux\install-opencode-root.sh',
    'scripts\uninstall\linux\reset-claude.sh',
    'scripts\uninstall\linux\reset-codex.sh',
    'scripts\uninstall\linux\reset-opencode.sh',
    'scripts\continuation\start-watchdog.ps1',
    'scripts\continuation\stop-watchdog.ps1',
    'scripts\continuation\install-watchdog.ps1',
    'scripts\continuation\uninstall-watchdog.ps1',
    'scripts\continuation\startup-task.ps1'
)

function Assert-Documentation {
    param([bool]$Condition, [string]$Message)

    if (-not $Condition) {
        throw $Message
    }
}

function Read-Utf8 {
    param([string]$Path)

    Assert-Documentation (Test-Path -LiteralPath $Path -PathType Leaf) "Missing documentation file: $Path"
    return [System.IO.File]::ReadAllText($Path, (New-Object System.Text.UTF8Encoding($false)))
}

function Remove-FencedCode {
    param([string]$Text)

    $visibleLines = New-Object System.Collections.Generic.List[string]
    $fenceCharacter = $null
    $fenceLength = 0
    foreach ($line in [regex]::Split($Text, '\r?\n')) {
        $fence = [regex]::Match($line, '^\s*(`{3,}|~{3,})')
        if ($fence.Success) {
            $marker = $fence.Groups[1].Value
            if ($null -eq $fenceCharacter) {
                $fenceCharacter = $marker.Substring(0, 1)
                $fenceLength = $marker.Length
            }
            elseif ($marker.Substring(0, 1) -eq $fenceCharacter -and $marker.Length -ge $fenceLength) {
                $fenceCharacter = $null
                $fenceLength = 0
            }
            continue
        }
        if ($null -eq $fenceCharacter) {
            [void]$visibleLines.Add($line)
        }
    }
    return ($visibleLines -join "`n")
}

function Assert-LinksResolve {
    param([string]$Path, [string]$Text)

    $visibleText = Remove-FencedCode $Text
    $pattern = '(?m)\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)'
    foreach ($match in [regex]::Matches($visibleText, $pattern)) {
        $target = [string]$match.Groups[1].Value
        if ($target -match '^(?i:[a-z][a-z0-9+.-]*:|//|#)') {
            continue
        }
        $targetPath = $target.Split('#')[0]
        if ([string]::IsNullOrWhiteSpace($targetPath)) {
            continue
        }
        $resolved = Join-Path (Split-Path -Parent $Path) $targetPath
        Assert-Documentation (Test-Path -LiteralPath $resolved) "Broken relative link in $Path`: $target"
    }
}

foreach ($relativePath in $script:WindowsScripts + $script:LinuxScripts + $script:OrganizedScriptPaths) {
    Assert-Documentation (Test-Path -LiteralPath (Join-Path $script:RepositoryRoot $relativePath) -PathType Leaf) "Missing organized or compatibility script: $relativePath"
}

foreach ($readmePath in $script:Readmes) {
    $readme = Read-Utf8 $readmePath
    Assert-Documentation (([regex]::Matches($readme, '(?m)^```')).Count % 2 -eq 0) "Unbalanced Markdown fences in $readmePath"
    Assert-Documentation ($readme -match '(?i)Node\.js' -and $readme -match '(?i)npm') "Node.js/npm prerequisites missing in $readmePath"
    Assert-Documentation ($readme -match '(?i)PowerShell 5\.1') "PowerShell 5.1 prerequisite missing in $readmePath"
    Assert-Documentation ($readme -match '(?i)MIT License') "MIT license mention missing in $readmePath"
    Assert-Documentation ($readme -match '\[!WARNING\]') "Security warning missing in $readmePath"
    Assert-Documentation ($readme -match '(?i)Windows' -and $readme -match '(?i)Linux') "Platform sections missing in $readmePath"

    foreach ($name in $script:WindowsScripts + $script:LinuxScripts + $script:Packages + $script:Arguments) {
        Assert-Documentation ($readme.Contains($name)) "'$name' is missing in $readmePath"
    }
    foreach ($name in $script:LegacyPackages) {
        Assert-Documentation ($readme.Contains($name)) "Legacy package compatibility for '$name' is missing in $readmePath"
    }
    Assert-Documentation ($readme -notmatch '(?i)npm\s+(?:i|install)\s+(?:-g|--global)\s+opencode-ai') "The obsolete OpenCode install command is present in $readmePath"
    foreach ($name in @('approval_policy', 'sandbox_mode', 'danger-full-access')) {
        Assert-Documentation ($readme.Contains($name)) "Codex Full Access setting '$name' is missing in $readmePath"
    }
    Assert-Documentation ($readme -match '(?i)persistent|persist|持久|持續') "Persistent Codex configuration is not documented in $readmePath"
    Assert-Documentation ($readme -match '(?i)skips?\s+npm|npm.*skip|跳過.*npm|略過.*npm') "The repeat-install npm fast path is not documented in $readmePath"
    Assert-Documentation ($readme.Contains('install-watchdog.ps1') -and $readme.Contains('uninstall-watchdog.ps1')) "Watchdog install/uninstall scripts are missing in $readmePath"
    Assert-Documentation ($readme -match '(?i)-Startup|启动|啟動') "Watchdog startup-task control is missing in $readmePath"
    Assert-Documentation ($readme -match '(?i)install-manifest\.json|ownership manifest|所有權 manifest|所有权 manifest') "Watchdog ownership boundary is missing in $readmePath"
    Assert-Documentation ($readme.Contains('wslDistribution')) "WSL distribution separation is missing in $readmePath"
    Assert-Documentation ($readme.Contains('minSdkVersion')) "Android minSdkVersion is missing in $readmePath"
    Assert-Documentation ($readme.Contains('--skip-plugin') -and $readme.Contains('codex-context-handoff')) "The networked optional compaction plugin and skip switch are missing in $readmePath"
    Assert-Documentation ($readme -match '(?i)SmartScreen|unsigned|not signed') "The unsigned installer warning is missing in $readmePath"
    Assert-Documentation ($readme.Contains('/api/watchdog/start') -and $readme.Contains('/api/watchdog/stop') -and $readme.Contains('/api/uninstall')) "WebUI lifecycle routes are missing in $readmePath"
    $agentBadgeTarget = if ($readmePath -eq (Join-Path $script:RepositoryRoot 'README.md')) {
        'docs/implementation/agent-install-matrix.md'
    }
    else {
        'implementation/agent-install-matrix.md'
    }
    $agentBadge = '[![Agents](https://img.shields.io/badge/Agents-24-2E8B57?style=flat-square)](' + $agentBadgeTarget + ')'
    Assert-Documentation ($readme.Contains($agentBadge)) "The linked Agents=24 badge is missing or targets the wrong file in $readmePath"
    Assert-LinksResolve -Path $readmePath -Text $readme
}

$documentationPaths = @(Get-ChildItem -LiteralPath (Join-Path $script:RepositoryRoot 'docs') -Filter '*.md' -File -Recurse | Sort-Object FullName)
foreach ($documentPath in $documentationPaths) {
    Assert-LinksResolve -Path $documentPath.FullName -Text (Read-Utf8 $documentPath.FullName)
}

$compactDocumentation = Read-Utf8 (Join-Path $script:RepositoryRoot 'docs\codex-compact.md')
Assert-Documentation ($compactDocumentation -match '(?m)^`revert`.*`codex-handoff\.json`.*`notify`.*`true`') 'The compact revert boundary and popup recovery are not documented on one line.'
Assert-Documentation ($compactDocumentation.Contains('--skip-plugin') -and $compactDocumentation.Contains('codex-context-handoff')) 'The compact documentation does not disclose the networked optional plugin and its skip switch.'

$agentInstallMatrix = Read-Utf8 (Join-Path $script:RepositoryRoot 'docs\implementation\agent-install-matrix.md')
Assert-Documentation ($agentInstallMatrix.Contains('npm i -g @opencode/cli@latest')) 'The agent install matrix does not use the current OpenCode package.'
Assert-Documentation ($agentInstallMatrix.Contains('opencode-ai')) 'The agent install matrix does not document legacy OpenCode package compatibility.'
Assert-Documentation ($agentInstallMatrix -notmatch '(?i)npm\s+(?:i|install)\s+(?:-g|--global)\s+opencode-ai') 'The agent install matrix retains the obsolete OpenCode install command.'
Assert-Documentation ($agentInstallMatrix.Contains('npm i -g openclaw@latest --allow-scripts=openclaw')) 'The agent install matrix does not use the current OpenClaw install command.'

$agentRouterAudit = Read-Utf8 (Join-Path $script:RepositoryRoot 'docs\implementation\agentrouter-agents.md')
Assert-Documentation ($agentRouterAudit.Contains('npm `@opencode/cli`') -and $agentRouterAudit.Contains('legacy `opencode-ai`')) 'The AgentRouter audit does not document current and legacy OpenCode packages.'

$license = Join-Path $script:RepositoryRoot 'LICENSE'
Assert-Documentation (Test-Path -LiteralPath $license -PathType Leaf) 'LICENSE is missing.'
$licenseText = [System.IO.File]::ReadAllText($license, (New-Object System.Text.UTF8Encoding($false)))
Assert-Documentation ($licenseText.Contains('MIT License')) 'LICENSE does not contain MIT License.'
Assert-Documentation ($licenseText.Contains('Copyright (c) 2026 dieWehmut')) 'LICENSE copyright line is incorrect.'

Write-Output 'All documentation tests passed.'
