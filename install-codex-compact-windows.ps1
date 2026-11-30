[CmdletBinding()]
param(
    [switch]$Revert,
    [switch]$DryRun,
    [double]$LimitRatio = 0.9,
    [switch]$NoAutoLimit,
    [switch]$SkipPlugin,
    [string]$Config,
    [switch]$SkipValidation
)

# The automatic LASTEXITCODE is deliberately not reset here: assigning it at
# script scope creates a shadow copy, so a child process exit code would be
# invisible to the check at the end of this file.
$ErrorActionPreference = 'Stop'

# One-click entry point: run the local implementation when this file sits inside
# a checkout, otherwise download it and run it without ever touching the disk.
# The implementation is a thin wrapper around codex_compact_config.py, which is
# shared with the Linux installer.
#
# The downloaded copy must not be written to a temporary .ps1. `irm <url> | iex`
# exists precisely so that nothing is loaded from a file, and a temporary script
# path is governed by the execution policy: the default `Restricted` policy
# answers with "running scripts is disabled on this system" (UnauthorizedAccess),
# which is how this entry used to fail for everyone who was not allowed to run
# script files.
#
# A plain in-memory scriptblock is not an option either. The implementation ends
# with `exit <code>`, and `exit` inside a scriptblock tears down the calling
# host: in an interactive console that closes the window the user is watching.
# So the text is handed to a child PowerShell over stdin (`-Command -`). Stdin is
# not a file, so no execution policy is consulted, and `exit` only ends that
# child; its code comes back through $LASTEXITCODE.
$options = @{
    Revert = [bool]$Revert
    DryRun = [bool]$DryRun
    LimitRatio = $LimitRatio
    NoAutoLimit = [bool]$NoAutoLimit
    SkipPlugin = [bool]$SkipPlugin
    SkipValidation = [bool]$SkipValidation
}
if (-not [string]::IsNullOrWhiteSpace($Config)) { $options['Config'] = $Config }

function ConvertTo-CompactPayload {
    # base64 keeps everything that crosses a process boundary pure ASCII.
    param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$Text)
    return [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($Text))
}

function Get-CompactChildPowerShell {
    # $PSHOME keeps the child on the same edition (pwsh 7 vs Windows PowerShell
    # 5.1) as whoever ran the one-liner.
    $pwsh = Join-Path $PSHOME 'pwsh.exe'
    if (Test-Path -LiteralPath $pwsh -PathType Leaf) { return $pwsh }
    $windowsPowerShell = Join-Path $PSHOME 'powershell.exe'
    if (Test-Path -LiteralPath $windowsPowerShell -PathType Leaf) { return $windowsPowerShell }
    throw "No PowerShell host was found under '$PSHOME' to run the downloaded installer."
}

$implementation = $null
if (-not [string]::IsNullOrWhiteSpace($PSScriptRoot)) {
    $candidate = Join-Path $PSScriptRoot 'scripts\install\windows\install-codex-compact-windows.ps1'
    if (Test-Path -LiteralPath $candidate -PathType Leaf) { $implementation = $candidate }
}

if ($null -ne $implementation) {
    & $implementation @options
}
else {
    $entryUrl = 'https://raw.githubusercontent.com/dieWehmut/Selbstlauf/main/scripts/install/windows/install-codex-compact-windows.ps1'
    $entryText = [string](Invoke-RestMethod -Uri $entryUrl -UseBasicParsing)
    if ([string]::IsNullOrWhiteSpace($entryText)) { throw "Downloaded Selbstlauf entry point from '$entryUrl' was empty." }

    # Payloads are base64 because PowerShell encodes text piped to a native
    # process with the console code page: raw UTF-8 would be mangled before the
    # child reads it.
    $payload = ConvertTo-CompactPayload -Text $entryText
    $optionsPayload = ConvertTo-CompactPayload -Text (ConvertTo-Json -InputObject $options -Compress)

    # Single-quoted lines rather than a here-string: the template is indented, and
    # a here-string terminator has to start in the first column. Neither the base64
    # alphabet nor the placeholders can collide with the -replace patterns.
    $bootstrapLines = @(
        '$__text = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String(''__PAYLOAD__''))'
        '$__json = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String(''__OPTIONS__''))'
        '$__binding = @{}'
        'foreach ($__property in (ConvertFrom-Json -InputObject $__json).PSObject.Properties) { $__binding[$__property.Name] = $__property.Value }'
        '& ([scriptblock]::Create($__text)) @__binding'
    )
    $bootstrap = ($bootstrapLines -join [Environment]::NewLine) -replace '__PAYLOAD__', $payload -replace '__OPTIONS__', $optionsPayload

    $childPowerShell = Get-CompactChildPowerShell
    $bootstrap | & $childPowerShell -NoProfile -Command -
}

# $LASTEXITCODE is global; reading it through the global scope avoids the
# shadow copy a script level assignment would create.
$exit = Get-Variable -Name LASTEXITCODE -Scope Global -ErrorAction SilentlyContinue
if ($null -ne $exit -and [int]$exit.Value -ne 0) {
    if ([string]::IsNullOrWhiteSpace($PSScriptRoot)) {
        # Piped into Invoke-Expression there is no script scope to return from:
        # `exit` would close the console window the one-liner was pasted into.
        # Surface the failure and leave the code for callers that check it.
        $global:LASTEXITCODE = [int]$exit.Value
        Write-Warning "The Selbstlauf compaction installer failed with exit code $($exit.Value)."
    }
    else {
        exit [int]$exit.Value
    }
}
