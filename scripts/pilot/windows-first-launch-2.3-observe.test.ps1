$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$target = Join-Path $PSScriptRoot 'windows-first-launch-2.3-observe.ps1'
$preflightTarget = Join-Path $PSScriptRoot 'windows-first-launch-2.3-preflight.ps1'
$tokens = $null
$parseErrors = $null
[void][System.Management.Automation.Language.Parser]::ParseFile($target, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count -gt 0) { throw 'First-launch ownership helper does not parse as PowerShell.' }
$tokens = $null
$parseErrors = $null
[void][System.Management.Automation.Language.Parser]::ParseFile($preflightTarget, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count -gt 0) { throw 'Fresh-runner profile preflight does not parse as PowerShell.' }

$source = [IO.File]::ReadAllText($target)
if (-not $source.Contains('[Parameter()][switch] $BackendWasAbsentBeforeSpawn')) { throw 'Observer boolean ABI must use a PowerShell switch.' }
if ($source.Contains('[Parameter()][bool] $BackendWasAbsentBeforeSpawn')) { throw 'Observer must not receive string booleans through a PowerShell bool parameter.' }
if (-not $source.Contains('$knownCandidate = $knownCandidatePath -or $knownCandidateConfigFallbackPath')) { throw 'Observer must accept only the two preflighted candidate Known Folder routes.' }
if (-not $source.Contains('$isolatedCandidate = $isolatedCandidatePath -or $isolatedCandidateConfigFallbackPath')) { throw 'Observer must accept only the two preflighted isolated candidate routes.' }
if (-not $source.Contains('$expectedProfilePaths = @{')) { throw 'Observer must bind local and roaming identifier roots to the current run.' }
foreach ($required in @(
    "ValidateSet('Observe', 'Cleanup')",
    'Get-WindowsPilotOwnershipObservation',
    'BackendWasAbsentBeforeSpawn ([bool]$BackendWasAbsentBeforeSpawn)',
    'CandidateIdentifier',
    'StableIdentifier',
    'IsolatedAppDataRoot',
    'IsolatedLocalDataRoot',
    'Assert-WindowsProcessIdentityMatches',
    'Kill($true)',
    'ownedRunTreeOnly',
    'no broad termination was attempted',
    'Assert-PilotNoOwnedRemnants'
  )) {
  if (-not $source.Contains($required)) { throw "First-launch ownership helper is missing a required guard: $required" }
}
foreach ($forbidden in @('taskkill.exe', 'Stop-Process -Name', 'Get-Clipboard', 'Set-Clipboard', 'Start-Process')) {
  if ($source.Contains($forbidden)) { throw "First-launch ownership helper contains a forbidden broad or external action: $forbidden" }
}
Write-Output 'First-launch ownership helper parser and static guard checks passed.'
$preflightSource = [IO.File]::ReadAllText($preflightTarget)
if (-not $preflightSource.Contains('$stableKnown = Join-Path $roaming $StableDataLabel')) { throw 'Stable desktop primary path must match config_dir/Morrow.' }
if (-not $preflightSource.Contains('$stableTauriFallbackKnown = Join-Path $roaming $StableIdentifier')) { throw 'Stable Tauri fallback must not append the Morrow label.' }
foreach ($required in @(
    'WindowsIdentity]::GetCurrent().User.Value',
    '[Environment]::GetFolderPath',
    'candidateKnownFolder',
    'candidateConfigFallbackFolder',
    'stableKnownFolder',
    'stableTauriFallbackKnownFolder',
    'candidateIsolatedConfigFallback',
    'candidateRoamingIdentifierRoot',
    'candidateIsolatedRoamingIdentifierRoot',
    'candidateLocalKnownRoot',
    'candidateLocalIsolatedRoot',
    'stableLocalKnownRoot',
    'stableLocalIsolatedRoot',
    'WebView2UserDataFolder',
    'Assert-PilotAbsent'
  )) {
  if (-not $preflightSource.Contains($required)) { throw "Fresh-runner profile preflight is missing a required proof: $required" }
}
Write-Output 'Fresh-runner profile preflight parser and static guard checks passed.'
