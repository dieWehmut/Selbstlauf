# Guards on the release workflow itself.
#
# Written after v0.8.4 failed its `package` job for a reason that had nothing to do with the
# artefact: the in-place upgrade check called the GitHub API WITHOUT a token, hit the anonymous
# rate limit (60 requests per hour per IP, shared by the runners) and aborted. Every installer had
# already been verified by then, so a release was failed by its own last step.
#
# Two properties are therefore pinned here: any api.github.com call is authenticated, and a step
# whose only job is an optional extra check does not fail the release when it cannot run.
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$script:RepositoryRoot = Split-Path -Parent $PSScriptRoot
$script:Failures = 0

function Assert-True {
    param([bool]$Condition, [string]$Message)
    if ($Condition) {
        Write-Host "  ok   $Message"
    } else {
        Write-Host "  FAIL $Message"
        $script:Failures += 1
    }
}

Write-Host 'release workflow'

$workflowDirectory = Join-Path $script:RepositoryRoot '.github\workflows'
$workflows = Get-ChildItem -LiteralPath $workflowDirectory -Filter '*.yml' -ErrorAction SilentlyContinue
Assert-True ($workflows.Count -gt 0) 'at least one workflow exists'

$allCallsAuthenticated = $true
$rateLimitGuarded = $true
$foundApiCall = $false

foreach ($workflow in $workflows) {
    $text = Get-Content -LiteralPath $workflow.FullName -Raw
    $lines = $text -split "`r?`n"

    for ($index = 0; $index -lt $lines.Count; $index++) {
        $line = $lines[$index]
        if ($line -notmatch 'api\.github\.com') { continue }
        # A comment mentioning the API is not a call.
        if ($line.TrimStart().StartsWith('#')) { continue }
        if ($line -notmatch 'Invoke-RestMethod|Invoke-WebRequest|curl|gh api') { continue }
        $foundApiCall = $true

        # The token must be supplied by the STEP that makes the call, found by walking back to the
        # step's own `- name:` and reading forward from there. An earlier version of this check
        # looked at a fixed 30-line window and passed even after the token was deleted, because the
        # script body still mentioned `$env:GH_TOKEN` further down — a mention is not a declaration.
        $stepStart = $index
        while ($stepStart -gt 0 -and $lines[$stepStart] -notmatch '^\s*-\s+name:') { $stepStart-- }
        $stepText = ($lines[$stepStart..$index] -join "`n")
        $declaresToken = $stepText -match '(?m)^\s+GH_TOKEN:\s*\S+'
        if (-not $declaresToken) {
            Write-Host "    $($workflow.Name):$($index + 1) is in a step that does not declare GH_TOKEN"
            $allCallsAuthenticated = $false
        }
    }

    # An API call that can abort the step should be inside a try/catch: the artefacts are already
    # verified by then, so a 403 must not fail the release.
    if ($text -match 'api\.github\.com' -and $text -notmatch 'catch\s*\{') {
        Write-Host "    $($workflow.Name) calls the API with no try/catch"
        $rateLimitGuarded = $false
    }
}

Assert-True $foundApiCall 'the workflow check actually found an api.github.com call to inspect'
Assert-True $allCallsAuthenticated 'every api.github.com call is authenticated (the anonymous limit is 60/hour)'
Assert-True $rateLimitGuarded 'an api.github.com failure is caught rather than failing the release'

# A step that exists only to add confidence must not be able to fail the build on its own
# inability to run: both of its skip paths must exit 0.
$pythonMatrix = Get-Content -LiteralPath (Join-Path $workflowDirectory 'ci-python-matrix.yml') -Raw
$compactWindowsPath = 'scripts/install/windows/install-codex-compact-windows.ps1'
$compactWindowsPathCount = ([regex]::Matches($pythonMatrix, [regex]::Escape($compactWindowsPath))).Count
Assert-True ($compactWindowsPathCount -eq 2) 'the compact Windows installer is in both CI matrix path filters'

$release = Get-Content -LiteralPath (Join-Path $workflowDirectory 'release-desktop.yml') -Raw
Assert-True ($release -match 'skipping the in-place upgrade check') 'the upgrade check still reports when it is skipped'
$skipExits = ([regex]::Matches($release, 'skipping the in-place upgrade check[\s\S]{0,400}?exit 0')).Count
Assert-True ($skipExits -ge 2) "both skip paths exit 0 (found $skipExits)"

# The upgrade baseline must be the previous *version*, derived from the package manifest.
# It used to be excluded via github.ref_name, which on workflow_dispatch is the branch name
# ('main') and therefore excludes nothing: the already published installer for the same
# version stayed in the candidate list and the "upgrade" reinstalled the same version, so a
# dispatch of a released version silently proved nothing. See the v0.9.5 dispatch that
# downloaded v0.9.5 as its "previous" release.
$upgradeStep = [regex]::Match($release, '(?ms)^      - name: Verify the x64 installer upgrades an existing install in place\r?\n(?<Body>.*?)(?=^      - name:)').Groups['Body'].Value
Assert-True ($upgradeStep.Length -gt 0) 'the in-place upgrade step was found in the release workflow'
Assert-True ($upgradeStep -notmatch 'github\.ref_name') 'the upgrade baseline is not taken from github.ref_name (it is the branch name on a manual dispatch)'
Assert-True ($upgradeStep -match 'apps/desktop/package\.json') 'the version being built is read from the desktop package manifest'
Assert-True ($upgradeStep -match '\$currentTag\s*=\s*"v\$version"') 'the current release tag is constructed from the package version'
Assert-True ($upgradeStep -match '\$_\.tag_name\s+-ne\s+\$currentTag') 'releases carrying the version being built are excluded from the upgrade candidates'
Assert-True ($upgradeStep -match 'refusing to run the in-place upgrade check against') 'a same-version upgrade base fails loudly instead of passing silently'
Assert-True ($upgradeStep -match 'could not parse the package version') 'an unparseable version skips the check with a report rather than guessing'
Assert-True ($upgradeStep -match 'no previous release with an x64 installer was found') 'a missing previous release skips the check with a report'
Assert-True ($upgradeStep -match '\$assetName') 'the upgrade base asset is pinned to the previous release tag'

# The Windows jobs must be bounded so a stuck process cannot consume the default six-hour
# runner limit. Both jobs run npm installs and desktop builds, so keep the same reviewed budget.
function Get-WorkflowJobBody {
    param([string]$Workflow, [string]$JobName)
    $pattern = '(?ms)^  ' + [regex]::Escape($JobName) + ':\s*\r?\n(?<Body>.*?)(?=^  [A-Za-z0-9_-]+:\s*(?:\r?\n|$)|\z)'
    $match = [regex]::Match($Workflow, $pattern)
    if (-not $match.Success) { return '' }
    return $match.Groups['Body'].Value
}

foreach ($jobName in 'test', 'package') {
    $job = Get-WorkflowJobBody -Workflow $release -JobName $jobName
    Assert-True ($job -match '(?m)^    runs-on: windows-latest\s*$') "the $jobName job runs on Windows"
    Assert-True ($job -match '(?m)^    timeout-minutes: 20\s*$') "the $jobName job has a 20-minute timeout"
}

$linuxScriptTests = Get-WorkflowJobBody -Workflow $release -JobName 'linux-script-tests'
Assert-True ($linuxScriptTests -match '(?m)^    runs-on: ubuntu-latest\s*$') 'the linux-script-tests job runs on Ubuntu'
Assert-True ($linuxScriptTests -match '(?m)^    timeout-minutes: 5\s*$') 'the linux-script-tests job has a 5-minute timeout'

Assert-True ($release -match '(?m)^permissions:\r?\n  contents: read\s*$') 'the workflow defaults to read-only contents'

# `contents: write` used to cover the whole package job, which runs npm lifecycle scripts and
# executes a downloaded installer. Publishing is now its own job so that a write token is never
# present while third-party build and install code runs.
$package = Get-WorkflowJobBody -Workflow $release -JobName 'package'
$publish = Get-WorkflowJobBody -Workflow $release -JobName 'publish'

Assert-True ($package.Length -gt 0) 'the package job exists'
Assert-True ($publish.Length -gt 0) 'the release has a separate publish job'
Assert-True ($package -match '(?m)^    permissions:\r?\n      contents: read\s*$') 'the package job is explicitly read-only'
# Anchored at a YAML key so the explanatory comment in the publish job's header (which
# mentions `contents: write` in prose) cannot make this pass or fail by accident.
Assert-True ($package -notmatch '(?m)^\s+contents:\s*write\s*$') 'the package job cannot write release contents'
Assert-True ($package -notmatch 'softprops/action-gh-release') 'the package job does not publish the release'
Assert-True ($publish -match '(?m)^    permissions:\r?\n      contents: write\s*$') 'the publish job alone can publish release contents'
Assert-True ($publish -match '(?m)^    needs:\s*package\s*$') 'the publish job runs only after the package job succeeded'
Assert-True ($publish -match "(?m)^    if: startsWith\(github\.ref, 'refs/tags/v'\)\s*$") 'the publish job runs only for tag pushes, never for a manual dispatch of a branch'
Assert-True ($publish -match '(?m)^    runs-on: ubuntu-latest\s*$') 'the publish job runs on Ubuntu'
Assert-True ($publish -match '(?m)^    timeout-minutes: 10\s*$') 'the publish job has a 10-minute timeout'
Assert-True ($publish -match 'softprops/action-gh-release@v2') 'the publish job contains the tag publishing step'
Assert-True ($publish -match '(?s)actions/download-artifact@v4.*?name: selbstlauf-desktop-installers') 'the publish job downloads the verified installers by artifact name'
Assert-True ($package -match '(?s)actions/upload-artifact@v4.*?name: selbstlauf-desktop-installers') 'the package job uploads the installers under the name the publish job downloads'

$installerVerifier = Get-Content -LiteralPath (Join-Path $script:RepositoryRoot 'scripts/desktop/verify-installer.ps1') -Raw
Assert-True ($installerVerifier.Contains("Join-Path `$probeDirectory 'claude-code'")) 'the installer discovery probe uses Claude Code package identity'
Assert-True ($installerVerifier.Contains("Join-Path `$probePackage 'cli.js'")) 'the installer discovery probe executes a Claude Code entry point'
Assert-True ($installerVerifier -notmatch '\$probeMarker') 'the installer discovery probe does not rely on an ignored marker argument'

Assert-True ($release -match '(?ms)^      - name: Upload installers\r?\n        uses: actions/upload-artifact@v4\r?\n        with:\r?\n(?:          [^\r\n]+\r?\n)*?          retention-days: 3\s*$') 'the installer artifact is retained for three days'

# Keep the desktop tests serial and make leaks visible. Forced exit would hide a lifecycle leak
# instead of validating that the real shutdown path releases the process.
$desktopPackagePath = Join-Path $script:RepositoryRoot 'apps/desktop/package.json'
$desktopPackage = Get-Content -LiteralPath $desktopPackagePath -Raw | ConvertFrom-Json
$desktopTestCommand = [string]$desktopPackage.scripts.test
Assert-True ($desktopTestCommand -match 'node --test --test-concurrency=1') 'desktop Node tests remain serial'
Assert-True ($desktopTestCommand -notmatch '--test-force-exit') 'desktop Node tests do not force exit past lifecycle cleanup'

Write-Host ''
if ($script:Failures -gt 0) {
    Write-Host "$($script:Failures) release workflow check(s) failed."
    exit 1
}
Write-Host 'All release workflow checks passed.'