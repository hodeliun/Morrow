[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidateSet('Observe', 'Cleanup')][string] $Mode,
  [Parameter(Mandatory)][ValidateRange(1, 2147483647)][int] $DriverProcessId,
  [Parameter(Mandatory)][ValidateRange(1, 2147483647)][int] $ExpectedParentProcessId,
  [Parameter(Mandatory)][string] $ExpectedDriverPath,
  [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string] $ExpectedDriverSha256,
  [Parameter(Mandatory)][string] $ExpectedNativeDriverPath,
  [Parameter(Mandatory)][string] $ExpectedCandidateExecutablePath,
  [Parameter(Mandatory)][ValidatePattern('^[a-z0-9]+(?:[.-][a-z0-9]+)*$')][string] $CandidateIdentifier,
  [Parameter(Mandatory)][ValidatePattern('^[a-z0-9]+(?:[.-][a-z0-9]+)*$')][string] $StableIdentifier,
  [Parameter(Mandatory)][string] $IsolatedAppDataRoot,
  [Parameter(Mandatory)][string] $IsolatedLocalDataRoot,
  [Parameter(Mandatory)][string] $BackendDataPath,
  [Parameter()][string] $BackendKnownFolderRoot,
  [Parameter()][switch] $BackendWasAbsentBeforeSpawn,
  [Parameter(Mandatory)][string] $WebViewDataPath,
  [Parameter(Mandatory)][string] $VaultPath,
  [Parameter(Mandatory)][string] $EvidencePath,
  [Parameter(Mandatory)][string] $RunnerTemp,
  [Parameter(Mandatory)][string] $ObservationPath,
  [Parameter(Mandatory)][string] $PreflightPath,
  [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string] $ExpectedPreflightSha256,
  [Parameter(Mandatory)][string] $DriverStartedAtUtc,
  [Parameter(Mandatory)][ValidateSet('first-open', 'reopen')][string] $Phase
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'windows-process.ps1')

function Get-PilotDescendants {
  param([Parameter(Mandatory)][int] $RootProcessId)
  $all = @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop)
  $byParent = @{}
  foreach ($item in $all) {
    $parent = [int]$item.ParentProcessId
    if (-not $byParent.ContainsKey($parent)) { $byParent[$parent] = [System.Collections.Generic.List[object]]::new() }
    $byParent[$parent].Add($item)
  }
  $found = [System.Collections.Generic.List[object]]::new()
  $depth = @{}
  $queue = [System.Collections.Generic.Queue[object]]::new()
  $queue.Enqueue([pscustomobject]@{ ProcessId = $RootProcessId; Depth = 0 })
  while ($queue.Count -gt 0) {
    $parent = $queue.Dequeue()
    if (-not $byParent.ContainsKey([int]$parent.ProcessId)) { continue }
    foreach ($child in $byParent[[int]$parent.ProcessId]) {
      $processId = [int]$child.ProcessId
      if ($processId -eq $RootProcessId -or $depth.ContainsKey($processId)) { throw 'A process ownership cycle or repeated descendant was observed.' }
      $depth[$processId] = [int]$parent.Depth + 1
      $found.Add([pscustomobject]@{ Process = $child; Depth = [int]$parent.Depth + 1 })
      $queue.Enqueue([pscustomobject]@{ ProcessId = $processId; Depth = [int]$parent.Depth + 1 })
    }
  }
  return ,@($found | Sort-Object -Property Depth, @{ Expression = { [int]$_.Process.ProcessId } })
}

function Get-PilotProcessSnapshot {
  param([Parameter(Mandatory)][psobject] $Process)
  return Get-WindowsProcessOwnershipIdentity -ProcessId ([int]$Process.ProcessId) -ParseWebViewUserDataDirectory
}

function Test-PilotSamePath {
  param([string] $Left, [string] $Right)
  return [string]::Equals(
    (ConvertTo-PilotCanonicalPath -Path $Left),
    (ConvertTo-PilotCanonicalPath -Path $Right),
    [StringComparison]::OrdinalIgnoreCase
  )
}

function Get-PilotValidatedProfilePreflight {
  $proofPath = ConvertTo-PilotCanonicalPath -Path $PreflightPath
  $proof = Get-PilotTemporaryPathProof -Path $proofPath -RunnerTemp $RunnerTemp
  if (-not [string]::Equals($proof.path, (ConvertTo-PilotCanonicalPath -Path $EvidencePath), [StringComparison]::OrdinalIgnoreCase) -and
      -not [string]::Equals([IO.Path]::GetDirectoryName($proof.path), (ConvertTo-PilotCanonicalPath -Path $EvidencePath), [StringComparison]::OrdinalIgnoreCase)) {
    throw 'The Known Folder preflight receipt is outside this run evidence folder.'
  }
  if ((Get-FileHash -LiteralPath $proofPath -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant() -cne $ExpectedPreflightSha256) {
    throw 'The Known Folder preflight receipt changed after its validation.'
  }
  $preflight = Get-Content -LiteralPath $proofPath -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $knownRoaming = ConvertTo-PilotCanonicalPath -Path ([Environment]::GetFolderPath([Environment+SpecialFolder]::ApplicationData))
  $knownLocal = ConvertTo-PilotCanonicalPath -Path ([Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData))
  $isolatedRoaming = ConvertTo-PilotCanonicalPath -Path $IsolatedAppDataRoot -AllowMissing
  $isolatedLocal = ConvertTo-PilotCanonicalPath -Path $IsolatedLocalDataRoot -AllowMissing
  if ($preflight.schema -cne 'morrow.e003.g81.first-launch-profile-preflight.v1' -or
      [string]$preflight.runId -cne [string]$env:GITHUB_RUN_ID -or
      [string]$preflight.sid -cne $sid -or
      [string]$preflight.knownFolders.roaming -cne $knownRoaming -or
      [string]$preflight.knownFolders.local -cne $knownLocal -or
      -not [bool]$preflight.environmentFoldersMatchKnownFolders -or
      -not [bool]$preflight.noReparseAncestorsBeforeSpawn) {
    throw 'Fresh runner SID or Known Folder identity differs from pre-spawn preflight.'
  }
  foreach ($name in @('candidateKnownFolder', 'candidateConfigFallbackFolder', 'stableKnownFolder', 'stableTauriFallbackKnownFolder', 'candidateIsolatedOverride', 'candidateIsolatedConfigFallback', 'stableIsolatedOverride', 'stableTauriFallbackIsolatedOverride', 'webView2UserDataFolder')) {
    if (-not [bool]$preflight.absentBeforeSpawn.$name) { throw "The preflight did not prove $name absent before spawn." }
  }
  foreach ($name in @('candidateRoamingIdentifierRoot', 'candidateIsolatedRoamingIdentifierRoot', 'candidateLocalKnownRoot', 'candidateLocalIsolatedRoot', 'stableLocalKnownRoot', 'stableLocalIsolatedRoot')) {
    if (-not [bool]$preflight.absentBeforeSpawn.$name) { throw "The preflight did not prove $name absent before spawn." }
  }
  $expectedProfilePaths = @{
    candidateRoamingIdentifierRoot = Join-Path $knownRoaming $CandidateIdentifier
    candidateIsolatedRoamingIdentifierRoot = Join-Path $isolatedRoaming $CandidateIdentifier
    candidateLocalKnownRoot = Join-Path $knownLocal $CandidateIdentifier
    candidateLocalIsolatedRoot = Join-Path $isolatedLocal $CandidateIdentifier
    stableLocalKnownRoot = Join-Path $knownLocal $StableIdentifier
    stableLocalIsolatedRoot = Join-Path $isolatedLocal $StableIdentifier
  }
  foreach ($entry in $expectedProfilePaths.GetEnumerator()) {
    $observedPath = [string]$preflight.profilePaths.PSObject.Properties[$entry.Key].Value
    if (-not (Test-PilotSamePath $observedPath ([string]$entry.Value))) {
      throw "The preflight profile path differs from the run-bound local or identifier root: $($entry.Key)."
    }
  }
  $knownCandidatePath = Test-PilotSamePath $BackendDataPath ([string]$preflight.profilePaths.candidateKnownFolder)
  $knownCandidateConfigFallbackPath = Test-PilotSamePath $BackendDataPath ([string]$preflight.profilePaths.candidateConfigFallbackFolder)
  $isolatedCandidatePath = Test-PilotSamePath $BackendDataPath ([string]$preflight.profilePaths.candidateIsolatedOverride)
  $isolatedCandidateConfigFallbackPath = Test-PilotSamePath $BackendDataPath ([string]$preflight.profilePaths.candidateIsolatedConfigFallback)
  $knownCandidate = $knownCandidatePath -or $knownCandidateConfigFallbackPath
  $isolatedCandidate = $isolatedCandidatePath -or $isolatedCandidateConfigFallbackPath
  if ((-not $knownCandidate -and -not $isolatedCandidate) -or
      -not (Test-PilotSamePath $WebViewDataPath ([string]$preflight.profilePaths.webView2UserDataFolder))) {
    throw 'Observed app-data or WebView2 path differs from the fresh candidate preflight.'
  }
  if ($knownCandidate) {
    if (-not $BackendWasAbsentBeforeSpawn -or -not (Test-PilotSamePath $BackendKnownFolderRoot ([string]$preflight.knownFolders.roaming))) {
      throw 'Known Folder backend path lacks its pre-spawn absence proof or exact root.'
    }
  } elseif (-not [string]::IsNullOrWhiteSpace($BackendKnownFolderRoot) -or $BackendWasAbsentBeforeSpawn) {
    throw 'The RUNNER_TEMP backend path has an unexpected Known Folder proof.'
  }
  return $preflight
}

function Get-PilotExpectedObservation {
  $profilePreflight = Get-PilotValidatedProfilePreflight
  $driverPath = ConvertTo-PilotCanonicalPath -Path $ExpectedDriverPath
  $nativePath = ConvertTo-PilotCanonicalPath -Path $ExpectedNativeDriverPath
  $candidatePath = ConvertTo-PilotCanonicalPath -Path $ExpectedCandidateExecutablePath
  $driver = Get-WindowsProcessOwnershipIdentity -ProcessId $DriverProcessId
  if (-not (Test-PilotSamePath $driver.executablePath $driverPath) -or
      $driver.executableSha256 -cne $ExpectedDriverSha256.ToLowerInvariant() -or
      $driver.parentProcessId -ne $ExpectedParentProcessId) {
    throw 'The tauri-driver process does not match the staged image and direct owner process.'
  }

  $descendants = Get-PilotDescendants -RootProcessId $DriverProcessId
  $native = @($descendants | Where-Object { [IO.Path]::GetFileName([string]$_.Process.ExecutablePath) -ieq 'msedgedriver.exe' })
  $backend = @($descendants | Where-Object { [IO.Path]::GetFileName([string]$_.Process.ExecutablePath) -ieq 'morrow.exe' })
  if ($native.Count -ne 1 -or $backend.Count -ne 1) { throw 'The process tree does not contain exactly one staged EdgeDriver and one candidate executable.' }
  if (-not (Test-PilotSamePath ([string]$native[0].Process.ExecutablePath) $nativePath) -or
      -not (Test-PilotSamePath ([string]$backend[0].Process.ExecutablePath) $candidatePath)) {
    throw 'The WebDriver process tree includes an executable outside the staged driver and candidate paths.'
  }
  $webview = @($descendants | Where-Object {
      [IO.Path]::GetFileName([string]$_.Process.ExecutablePath) -ieq 'msedgewebview2.exe' -and
      [int]$_.Process.ParentProcessId -eq [int]$backend[0].Process.ProcessId
    })
  if ($webview.Count -ne 1) { throw 'The candidate has no unique direct WebView2 browser process.' }
  $observation = Get-WindowsPilotOwnershipObservation `
    -DriverProcessId $DriverProcessId `
    -NativeDriverProcessId ([int]$native[0].Process.ProcessId) `
    -RustBackendProcessId ([int]$backend[0].Process.ProcessId) `
    -WebViewProcessId ([int]$webview[0].Process.ProcessId) `
    -ExpectedDriverParentProcessId $ExpectedParentProcessId `
    -DriverPort 4444 `
    -BackendDataPath $BackendDataPath `
    -BackendKnownFolderRoot $BackendKnownFolderRoot `
    -BackendWasAbsentBeforeSpawn ([bool]$BackendWasAbsentBeforeSpawn) `
    -WebViewDataPath $WebViewDataPath `
    -VaultPath $VaultPath `
    -EvidencePath $EvidencePath `
    -RunnerTemp $RunnerTemp

  $started = [DateTime]::Parse($DriverStartedAtUtc, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
  $driverCreated = [DateTime]::Parse($driver.creationTimeUtc, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
  if ($driverCreated -lt $started.AddSeconds(-5)) { throw 'The driver process predates this protected run.' }
  $descendantSnapshots = @($descendants | ForEach-Object { Get-PilotProcessSnapshot -Process $_.Process })
  return [pscustomobject][ordered]@{
    schema = 'morrow.e003.g81.first-launch-process-observation.v1'
    phase = $Phase
    driverStartedAtUtc = $DriverStartedAtUtc
    profilePreflightSha256 = $ExpectedPreflightSha256
    runnerSid = [string]$profilePreflight.sid
    tauriDataPath = $BackendDataPath
    webView2UserDataFolder = $WebViewDataPath
    observation = $observation
    descendantProcesses = $descendantSnapshots
  }
}

function Assert-PilotKnownProcessTree {
  param([Parameter(Mandatory)][psobject] $Snapshot)
  $driverPath = ConvertTo-PilotCanonicalPath -Path $ExpectedDriverPath
  $nativePath = ConvertTo-PilotCanonicalPath -Path $ExpectedNativeDriverPath
  $candidatePath = ConvertTo-PilotCanonicalPath -Path $ExpectedCandidateExecutablePath
  $webviewPath = ConvertTo-PilotCanonicalPath -Path ([string]$Snapshot.observation.webview.executablePath)
  $started = [DateTime]::Parse($DriverStartedAtUtc, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
  $ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $seen = @{}
  foreach ($process in @($Snapshot.descendantProcesses)) {
    if (-not $process -or [int]$process.processId -le 0 -or $seen.ContainsKey([int]$process.processId)) {
      throw 'The protected process snapshot has a missing or repeated descendant.'
    }
    $seen[[int]$process.processId] = $true
    if ([string]$process.ownerSid -cne $ownerSid) { throw 'A descendant has a different process owner.' }
    $created = [DateTime]::Parse([string]$process.creationTimeUtc, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
    if ($created -lt $started.AddSeconds(-5)) { throw 'A descendant predates this protected driver instance.' }
    $name = [IO.Path]::GetFileName([string]$process.executablePath)
    if ($name -ieq 'msedgedriver.exe') {
      if (-not (Test-PilotSamePath ([string]$process.executablePath) $nativePath)) { throw 'Cleanup found a non-staged EdgeDriver descendant.' }
    } elseif ($name -ieq 'morrow.exe') {
      if (-not (Test-PilotSamePath ([string]$process.executablePath) $candidatePath)) { throw 'Cleanup found a non-staged Morrow descendant.' }
    } elseif ($name -ieq 'msedgewebview2.exe') {
      if (-not (Test-PilotSamePath ([string]$process.executablePath) $webviewPath)) { throw 'Cleanup found a WebView2 image outside the observed runtime.' }
      if ($process.commandLineUserDataDir -and -not (Test-PilotSamePath ([string]$process.commandLineUserDataDir) $WebViewDataPath)) {
        throw 'Cleanup found a WebView2 process attached to a different profile.'
      }
    } else {
      throw 'Cleanup found an unexpected process under tauri-driver; no broad termination was attempted.'
    }
  }
  return $true
}

function Assert-PilotFallbackProcessTree {
  param(
    [Parameter(Mandatory)][psobject] $Driver,
    [Parameter(Mandatory)][object[]] $Descendants
  )
  $nativePath = ConvertTo-PilotCanonicalPath -Path $ExpectedNativeDriverPath
  $candidatePath = ConvertTo-PilotCanonicalPath -Path $ExpectedCandidateExecutablePath
  $rootCreated = [DateTime]::Parse([string]$Driver.creationTimeUtc, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
  $ownerSid = [string]$Driver.ownerSid
  $nativeCount = 0; $candidateCount = 0; $webviewCount = 0
  foreach ($row in $Descendants) {
    $identity = Get-PilotProcessSnapshot -Process $row.Process
    if ([string]$identity.ownerSid -cne $ownerSid) { throw 'Fallback cleanup found a descendant with another process owner.' }
    $created = [DateTime]::Parse([string]$identity.creationTimeUtc, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
    if ($created -lt $rootCreated.AddSeconds(-5)) { throw 'Fallback cleanup found a descendant older than this tauri-driver instance.' }
    $name = [IO.Path]::GetFileName([string]$identity.executablePath)
    if ($name -ieq 'msedgedriver.exe') {
      $nativeCount += 1
      if (-not (Test-PilotSamePath ([string]$identity.executablePath) $nativePath)) { throw 'Fallback cleanup found a non-staged EdgeDriver image.' }
    } elseif ($name -ieq 'morrow.exe') {
      $candidateCount += 1
      if (-not (Test-PilotSamePath ([string]$identity.executablePath) $candidatePath)) { throw 'Fallback cleanup found a non-staged Morrow image.' }
    } elseif ($name -ieq 'msedgewebview2.exe') {
      $webviewCount += 1
      if ([string]$identity.executablePath -notmatch '(?i)\\Microsoft\\EdgeWebView\\Application\\[^\\]+\\msedgewebview2\.exe$') {
        throw 'Fallback cleanup found a WebView2 image outside the installed Edge WebView runtime.'
      }
      # Cleanup may run before an observation could confirm the requested UDF. Stop only this
      # exact same-owner, newly-created staged process tree; profile acceptance remains failed.
    } else {
      throw 'Fallback cleanup found an unknown child process; no broad termination was attempted.'
    }
  }
  if ($nativeCount -gt 1 -or $candidateCount -gt 1 -or $webviewCount -gt 16) {
    throw 'Fallback cleanup found an ambiguous driver, candidate or WebView2 process set.'
  }
  return $true
}

function Stop-PilotDriverTree {
  $saved = $null
  if ([IO.File]::Exists($ObservationPath)) {
    try { $saved = Get-Content -LiteralPath $ObservationPath -Raw | ConvertFrom-Json -ErrorAction Stop } catch { throw 'Saved process observation is invalid; cleanup refused.' }
    if ($saved.schema -cne 'morrow.e003.g81.first-launch-process-observation.v1' -or
        [int]$saved.observation.driver.processId -ne $DriverProcessId -or
        [string]$saved.observation.driver.executableSha256 -cne $ExpectedDriverSha256.ToLowerInvariant()) {
      throw 'Saved process observation does not bind this exact tauri-driver instance.'
    }
    [void](Assert-PilotKnownProcessTree -Snapshot $saved)
  }

  $rootRows = @(Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $DriverProcessId" -ErrorAction Stop)
  if ($rootRows.Count -eq 0) {
    if ($saved) {
      foreach ($identity in @($saved.observation.driver, $saved.observation.nativeDriver, $saved.observation.rustBackend, $saved.observation.webview) + @($saved.descendantProcesses)) {
        $left = @(Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $([int]$identity.processId)" -ErrorAction Stop)
        if ($left.Count -gt 0) { throw 'tauri-driver exited while a previously observed descendant remains; cleanup cannot safely re-parent it.' }
      }
    }
    Assert-PilotNoOwnedRemnants
    return [pscustomobject]@{ stopped = $true; ownedRunTreeOnly = $true; processAlreadyExited = $true }
  }

  $current = Get-WindowsProcessOwnershipIdentity -ProcessId $DriverProcessId
  if (-not (Test-PilotSamePath $current.executablePath $ExpectedDriverPath) -or
      $current.executableSha256 -cne $ExpectedDriverSha256.ToLowerInvariant() -or
      $current.parentProcessId -ne $ExpectedParentProcessId) {
    throw 'The tauri-driver PID no longer matches its pinned executable and parent; cleanup refused.'
  }
  if ($saved) { [void](Assert-WindowsProcessIdentityMatches -Expected $saved.observation.driver -Actual $current) }
  $currentDescendants = Get-PilotDescendants -RootProcessId $DriverProcessId
  if ($saved) {
    foreach ($row in $currentDescendants) {
      $identity = @($saved.descendantProcesses | Where-Object { [int]$_.processId -eq [int]$row.Process.ProcessId })
      if ($identity.Count -ne 1) { throw 'A new descendant appeared after the owned observation; cleanup refused.' }
      $actual = Get-PilotProcessSnapshot -Process $row.Process
      [void](Assert-WindowsProcessIdentityMatches -Expected $identity[0] -Actual $actual)
    }
  } else {
    [void](Assert-PilotFallbackProcessTree -Driver $current -Descendants $currentDescendants)
  }
  $process = [Diagnostics.Process]::GetProcessById($DriverProcessId)
  try {
    $handle = $process.Handle
    if (-not ('MorrowG81FirstLaunchProcessHandle' -as [type])) {
      Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MorrowG81FirstLaunchProcessHandle
{
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetProcessTimes(IntPtr processHandle, out long creationTime, out long exitTime, out long kernelTime, out long userTime);
}
'@
    }
    [long]$creation = 0; [long]$exit = 0; [long]$kernel = 0; [long]$user = 0
    if (-not [MorrowG81FirstLaunchProcessHandle]::GetProcessTimes($handle, [ref]$creation, [ref]$exit, [ref]$kernel, [ref]$user)) {
      throw 'The tauri-driver process handle creation time could not be read.'
    }
    $handleTime = [DateTime]::FromFileTimeUtc($creation)
    $expectedTime = [DateTime]::Parse([string]$current.creationTimeUtc, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
    if ([Math]::Abs(($handleTime - $expectedTime).Ticks) -gt 20) { throw 'Cleanup handle refers to a reused tauri-driver PID.' }
    $handlePath = ConvertTo-PilotCanonicalPath -Path ([string]$process.MainModule.FileName)
    if (-not (Test-PilotSamePath $handlePath $ExpectedDriverPath) -or
        (Get-FileHash -LiteralPath $handlePath -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant() -cne $ExpectedDriverSha256.ToLowerInvariant()) {
      throw 'Cleanup handle executable differs from the pinned tauri-driver image.'
    }
    $lastRead = Get-WindowsProcessOwnershipIdentity -ProcessId $DriverProcessId
    [void](Assert-WindowsProcessIdentityMatches -Expected $current -Actual $lastRead)
    $process.Kill($true)
    if (-not $process.WaitForExit(10000)) { throw 'The verified tauri-driver process tree did not stop within ten seconds.' }
  } finally {
    $process.Dispose()
  }
  foreach ($row in $currentDescendants) {
    $left = @(Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $([int]$row.Process.ProcessId)" -ErrorAction Stop)
    if ($left.Count -gt 0) { throw 'A verified descendant remained after process-tree cleanup.' }
  }
  $rootLeft = @(Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $DriverProcessId" -ErrorAction Stop)
  if ($rootLeft.Count -gt 0) { throw 'The verified tauri-driver PID remained after cleanup.' }
  Assert-PilotNoOwnedRemnants
  return [pscustomobject]@{ stopped = $true; ownedRunTreeOnly = $true; processAlreadyExited = $false }
}

function Assert-PilotNoOwnedRemnants {
  $driver = ConvertTo-PilotCanonicalPath -Path $ExpectedDriverPath
  $native = ConvertTo-PilotCanonicalPath -Path $ExpectedNativeDriverPath
  $candidate = ConvertTo-PilotCanonicalPath -Path $ExpectedCandidateExecutablePath
  foreach ($item in @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop)) {
    $image = [string]$item.ExecutablePath
    if ([string]::IsNullOrWhiteSpace($image)) { continue }
    $name = [IO.Path]::GetFileName($image)
    if ($name -iin @('tauri-driver.exe', 'msedgedriver.exe', 'morrow.exe')) {
      $canonical = ConvertTo-PilotCanonicalPath -Path $image
      if ([string]::Equals($canonical, $driver, [StringComparison]::OrdinalIgnoreCase) -or
          [string]::Equals($canonical, $native, [StringComparison]::OrdinalIgnoreCase) -or
          [string]::Equals($canonical, $candidate, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'A staged driver or candidate process remained after cleanup.'
      }
    } elseif ($name -ieq 'msedgewebview2.exe') {
      $identity = Get-WindowsProcessOwnershipIdentity -ProcessId ([int]$item.ProcessId) -ParseWebViewUserDataDirectory
      if ($identity.commandLineUserDataDir -and
          [string]::Equals(
            (ConvertTo-PilotCanonicalPath -Path ([string]$identity.commandLineUserDataDir)),
            (ConvertTo-PilotCanonicalPath -Path $WebViewDataPath),
            [StringComparison]::OrdinalIgnoreCase
          )) {
        throw 'A WebView2 process remained attached to this run profile after cleanup.'
      }
    }
  }
}

if (-not [string]::Equals([IO.Path]::GetFileName($ExpectedDriverPath), 'tauri-driver.exe', [StringComparison]::OrdinalIgnoreCase) -or
    -not [string]::Equals([IO.Path]::GetFileName($ExpectedNativeDriverPath), 'msedgedriver.exe', [StringComparison]::OrdinalIgnoreCase) -or
    -not [string]::Equals([IO.Path]::GetFileName($ExpectedCandidateExecutablePath), 'morrow.exe', [StringComparison]::OrdinalIgnoreCase)) {
  throw 'The protected Stage executable names are not the exact expected Windows images.'
}
$evidenceProof = Get-PilotTemporaryPathProof -Path $EvidencePath -RunnerTemp $RunnerTemp
$observationFull = ConvertTo-PilotCanonicalPath -Path $ObservationPath -AllowMissing
$observationParent = [IO.Path]::GetDirectoryName($observationFull)
if (-not [string]::Equals($observationParent, $evidenceProof.path, [StringComparison]::OrdinalIgnoreCase)) {
  throw 'The process observation artifact must be a direct child of this run evidence folder.'
}

if ($Mode -eq 'Observe') {
  $result = Get-PilotExpectedObservation
  [IO.File]::WriteAllText($ObservationPath, ($result | ConvertTo-Json -Depth 10 -Compress), [Text.UTF8Encoding]::new($false))
  $result | ConvertTo-Json -Depth 10 -Compress
} else {
  $result = Stop-PilotDriverTree
  $result | ConvertTo-Json -Depth 4 -Compress
}
