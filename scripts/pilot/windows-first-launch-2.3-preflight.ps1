param(
  [Parameter(Mandatory)][ValidatePattern('^[1-9][0-9]{0,19}$')][string] $RunId,
  [Parameter(Mandatory)][string] $RunnerTemp,
  [Parameter(Mandatory)][string] $IsolatedAppDataRoot,
  [Parameter(Mandatory)][string] $IsolatedLocalDataRoot,
  [Parameter(Mandatory)][string] $WebView2UserDataFolder,
  [Parameter(Mandatory)][string] $CandidateIdentifier,
  [Parameter(Mandatory)][string] $CandidateDataLabel,
  [Parameter(Mandatory)][string] $StableIdentifier,
  [Parameter(Mandatory)][string] $StableDataLabel
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'windows-process.ps1')

function Assert-PilotNoReparseAncestors {
  param([Parameter(Mandatory)][string] $Path)
  $full = ConvertTo-PilotCanonicalPath -Path $Path -AllowMissing
  $root = [IO.Path]::GetPathRoot($full)
  if ([string]::IsNullOrWhiteSpace($root)) { throw 'A checked profile path has no local drive root.' }
  $current = $root
  $relative = $full.Substring($root.Length)
  foreach ($segment in @($relative.Split([char[]]@('\'), [StringSplitOptions]::RemoveEmptyEntries))) {
    $current = Join-Path $current $segment
    if (-not (Test-Path -LiteralPath $current)) { continue }
    $item = Get-Item -LiteralPath $current -Force -ErrorAction Stop
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw 'A preflight profile path crosses a reparse point.'
    }
  }
}

function Assert-PilotAbsent {
  param([Parameter(Mandatory)][string] $Path)
  Assert-PilotNoReparseAncestors -Path $Path
  if (Test-Path -LiteralPath $Path) { throw 'A candidate, stable, or WebView2 profile already exists on the fresh runner.' }
}

$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if ([string]::IsNullOrWhiteSpace($sid) -or $sid -notmatch '^S-\d-\d+(?:-\d+)+$') {
  throw 'The protected runner SID could not be confirmed.'
}
$roaming = [Environment]::GetFolderPath([Environment+SpecialFolder]::ApplicationData)
$local = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
if ([string]::IsNullOrWhiteSpace($roaming) -or [string]::IsNullOrWhiteSpace($local)) {
  throw 'Windows Known Folder paths could not be confirmed.'
}
$roaming = ConvertTo-PilotCanonicalPath -Path $roaming
$local = ConvertTo-PilotCanonicalPath -Path $local
if (-not [string]::Equals($roaming, (ConvertTo-PilotCanonicalPath -Path $env:APPDATA), [StringComparison]::OrdinalIgnoreCase) -or
    -not [string]::Equals($local, (ConvertTo-PilotCanonicalPath -Path $env:LOCALAPPDATA), [StringComparison]::OrdinalIgnoreCase)) {
  throw 'Runner APPDATA/LOCALAPPDATA differ from the Windows Known Folder API.'
}

$candidateKnown = Join-Path (Join-Path $roaming $CandidateIdentifier) $CandidateDataLabel
$candidateConfigFallback = Join-Path $roaming $CandidateDataLabel
$stableKnown = Join-Path $roaming $StableDataLabel
$stableTauriFallbackKnown = Join-Path $roaming $StableIdentifier
$candidateOverride = Join-Path (Join-Path $IsolatedAppDataRoot $CandidateIdentifier) $CandidateDataLabel
$candidateConfigFallbackOverride = Join-Path $IsolatedAppDataRoot $CandidateDataLabel
$stableOverride = Join-Path $IsolatedAppDataRoot $StableDataLabel
$stableTauriFallbackOverride = Join-Path $IsolatedAppDataRoot $StableIdentifier
$candidateRoamingIdentifierRoot = Join-Path $roaming $CandidateIdentifier
$candidateIsolatedRoamingIdentifierRoot = Join-Path $IsolatedAppDataRoot $CandidateIdentifier
$candidateLocalRoot = Join-Path $local $CandidateIdentifier
$candidateIsolatedLocalRoot = Join-Path $IsolatedLocalDataRoot $CandidateIdentifier
$stableLocalRoot = Join-Path $local $StableIdentifier
$stableIsolatedLocalRoot = Join-Path $IsolatedLocalDataRoot $StableIdentifier
$runnerTempFull = ConvertTo-PilotCanonicalPath -Path $RunnerTemp
$webViewFull = ConvertTo-PilotCanonicalPath -Path $WebView2UserDataFolder -AllowMissing
$webViewRelative = [IO.Path]::GetRelativePath($runnerTempFull, $webViewFull)
if ([IO.Path]::IsPathRooted($webViewRelative) -or $webViewRelative -eq '..' -or $webViewRelative.StartsWith('..\', [StringComparison]::Ordinal)) {
  throw 'The WebView2 user-data override must be a child of this run RUNNER_TEMP.'
}

Assert-PilotAbsent -Path $candidateKnown
Assert-PilotAbsent -Path $candidateConfigFallback
Assert-PilotAbsent -Path $stableKnown
Assert-PilotAbsent -Path $stableTauriFallbackKnown
Assert-PilotAbsent -Path $candidateOverride
Assert-PilotAbsent -Path $candidateConfigFallbackOverride
Assert-PilotAbsent -Path $stableOverride
Assert-PilotAbsent -Path $stableTauriFallbackOverride
Assert-PilotAbsent -Path $candidateRoamingIdentifierRoot
Assert-PilotAbsent -Path $candidateIsolatedRoamingIdentifierRoot
Assert-PilotAbsent -Path $candidateLocalRoot
Assert-PilotAbsent -Path $candidateIsolatedLocalRoot
Assert-PilotAbsent -Path $stableLocalRoot
Assert-PilotAbsent -Path $stableIsolatedLocalRoot
Assert-PilotAbsent -Path $webViewFull

[pscustomobject][ordered]@{
  schema = 'morrow.e003.g81.first-launch-profile-preflight.v1'
  runId = $RunId
  observedAtUtc = [DateTime]::UtcNow.ToString('o', [Globalization.CultureInfo]::InvariantCulture)
  sid = $sid
  knownFolders = [pscustomobject][ordered]@{ roaming = $roaming; local = $local }
  environmentFoldersMatchKnownFolders = $true
  profilePaths = [pscustomobject][ordered]@{
    candidateKnownFolder = ConvertTo-PilotCanonicalPath -Path $candidateKnown -AllowMissing
    candidateConfigFallbackFolder = ConvertTo-PilotCanonicalPath -Path $candidateConfigFallback -AllowMissing
    stableKnownFolder = ConvertTo-PilotCanonicalPath -Path $stableKnown -AllowMissing
    stableTauriFallbackKnownFolder = ConvertTo-PilotCanonicalPath -Path $stableTauriFallbackKnown -AllowMissing
    candidateIsolatedOverride = ConvertTo-PilotCanonicalPath -Path $candidateOverride -AllowMissing
    candidateIsolatedConfigFallback = ConvertTo-PilotCanonicalPath -Path $candidateConfigFallbackOverride -AllowMissing
    stableIsolatedOverride = ConvertTo-PilotCanonicalPath -Path $stableOverride -AllowMissing
    stableTauriFallbackIsolatedOverride = ConvertTo-PilotCanonicalPath -Path $stableTauriFallbackOverride -AllowMissing
    candidateRoamingIdentifierRoot = ConvertTo-PilotCanonicalPath -Path $candidateRoamingIdentifierRoot -AllowMissing
    candidateIsolatedRoamingIdentifierRoot = ConvertTo-PilotCanonicalPath -Path $candidateIsolatedRoamingIdentifierRoot -AllowMissing
    candidateLocalKnownRoot = ConvertTo-PilotCanonicalPath -Path $candidateLocalRoot -AllowMissing
    candidateLocalIsolatedRoot = ConvertTo-PilotCanonicalPath -Path $candidateIsolatedLocalRoot -AllowMissing
    stableLocalKnownRoot = ConvertTo-PilotCanonicalPath -Path $stableLocalRoot -AllowMissing
    stableLocalIsolatedRoot = ConvertTo-PilotCanonicalPath -Path $stableIsolatedLocalRoot -AllowMissing
    webView2UserDataFolder = $webViewFull
  }
  absentBeforeSpawn = [pscustomobject][ordered]@{
    candidateKnownFolder = $true
    candidateConfigFallbackFolder = $true
    stableKnownFolder = $true
    stableTauriFallbackKnownFolder = $true
    candidateIsolatedOverride = $true
    candidateIsolatedConfigFallback = $true
    stableIsolatedOverride = $true
    stableTauriFallbackIsolatedOverride = $true
    candidateRoamingIdentifierRoot = $true
    candidateIsolatedRoamingIdentifierRoot = $true
    candidateLocalKnownRoot = $true
    candidateLocalIsolatedRoot = $true
    stableLocalKnownRoot = $true
    stableLocalIsolatedRoot = $true
    webView2UserDataFolder = $true
  }
  noReparseAncestorsBeforeSpawn = $true
} | ConvertTo-Json -Depth 5 -Compress
