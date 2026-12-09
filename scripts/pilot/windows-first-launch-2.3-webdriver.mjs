import { spawn, spawnSync } from 'node:child_process';
import { mkdir, lstat, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  FIRST_LAUNCH_23,
  SOURCE_PATHS,
  validatePin,
  validatePreparedBinding,
  validateRunnerContext,
  validateRuntimeStageSummary,
} from './windows-first-launch-2.3.mjs';
import { WebDriver } from './webdriver-client.mjs';
import { hashSourceFiles, sha256 } from './windows-run-gate.mjs';
import {
  observeInstalledWebView2Runtime,
  runtimeStageFilePath,
  validateRuntimeStage,
  validateRuntimeStageBundle,
} from './windows-first-launch-stage-2.3.mjs';

const RUN_ID = /^[1-9][0-9]{0,19}$/;
const HEX_40 = /^[0-9a-f]{40}$/;
const HEX_64 = /^[0-9a-f]{64}$/;
const WEBDRIVER_PORT = 4444;
const NATIVE_PORT = 4445;
const OBSERVER_PATH = 'scripts/pilot/windows-first-launch-2.3-observe.ps1';
const PROFILE_PREFLIGHT_PATH = 'scripts/pilot/windows-first-launch-2.3-preflight.ps1';
const STABLE_APPLICATION_IDENTIFIER = 'app.morrow.desktop';
const STABLE_DATA_LABEL = 'Morrow';

export class FirstLaunchWebDriverError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FirstLaunchWebDriverError';
  }
}

function fail(message) {
  throw new FirstLaunchWebDriverError(message);
}

function safeSha(value, label) {
  if (typeof value !== 'string' || !HEX_64.test(value)) fail(`${label} is not a lowercase SHA-256 digest.`);
  return value;
}

function assertUnderRunnerTemp(env, value, label) {
  const temp = path.win32.resolve(env.RUNNER_TEMP ?? '');
  const candidate = path.win32.resolve(value ?? '');
  if (!path.win32.isAbsolute(candidate) || !path.win32.isAbsolute(temp)) fail(`${label} must be an absolute local Windows path.`);
  const relative = path.win32.relative(temp, candidate);
  if (!relative || relative === '..' || relative.startsWith('..\\') || path.win32.isAbsolute(relative)) {
    fail(`${label} must be a distinct child of this run's RUNNER_TEMP.`);
  }
  return candidate;
}

function runnerIdentity(context, sourceTree) {
  return {
    repository: context.repository,
    ref: context.ref,
    runId: context.runId,
    runAttempt: context.runAttempt,
    sourceSha: context.sourceSha,
    sourceTree,
    workflowRef: context.workflowRef,
  };
}

function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

async function pathExists(value) {
  try {
    await lstat(value);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function normalizedWinPath(value, label) {
  if (typeof value !== 'string' || !path.win32.isAbsolute(value) || value.startsWith('\\\\')) fail(`${label} must be an absolute local Windows path.`);
  const result = path.win32.normalize(value);
  if (/^[A-Za-z]:\\(?:.*\\)?(?:\.\.?)(?:\\|$)/.test(result)) fail(`${label} contains a relative path segment.`);
  return result;
}

function sameWinPath(left, right) {
  return normalizedWinPath(left, 'Compared path').toLowerCase() === normalizedWinPath(right, 'Compared path').toLowerCase();
}

export function validateRunnerProfilePreflight(value, { env, plan, pin }) {
  if (!value || value.schema !== 'morrow.e003.g81.first-launch-profile-preflight.v1' || value.runId !== env.GITHUB_RUN_ID) {
    fail('Fresh runner profile preflight is missing or bound to another run.');
  }
  if (typeof value.sid !== 'string' || !/^S-\d-\d+(?:-\d+)+$/.test(value.sid)) fail('Fresh runner SID proof is malformed.');
  if (value.environmentFoldersMatchKnownFolders !== true || value.noReparseAncestorsBeforeSpawn !== true) {
    fail('Windows Known Folder or path-integrity preflight did not pass.');
  }
  const roaming = normalizedWinPath(value.knownFolders?.roaming, 'Known roaming folder');
  const local = normalizedWinPath(value.knownFolders?.local, 'Known local folder');
  if (!sameWinPath(roaming, env.APPDATA) || !sameWinPath(local, env.LOCALAPPDATA)) {
    fail('Runner environment paths disagree with Windows Known Folders.');
  }
  const candidateKnown = path.win32.join(roaming, pin.candidate.application.identifier, pin.candidate.application.appDataLabel);
  const candidateConfigFallback = path.win32.join(roaming, pin.candidate.application.appDataLabel);
  const candidateRoamingIdentifierRoot = path.win32.join(roaming, pin.candidate.application.identifier);
  const candidateIsolatedRoamingIdentifierRoot = path.win32.join(plan.appDataRoot, pin.candidate.application.identifier);
  const candidateLocalKnownRoot = path.win32.join(local, pin.candidate.application.identifier);
  const candidateLocalIsolatedRoot = path.win32.join(plan.localDataRoot, pin.candidate.application.identifier);
  const stableLocalKnownRoot = path.win32.join(local, STABLE_APPLICATION_IDENTIFIER);
  const stableLocalIsolatedRoot = path.win32.join(plan.localDataRoot, STABLE_APPLICATION_IDENTIFIER);
  const stableKnown = path.win32.join(roaming, STABLE_DATA_LABEL);
  const candidateOverride = plan.candidateDataRoot;
  const candidateConfigFallbackOverride = plan.candidateConfigFallbackRoot;
  const stableOverride = plan.stableDataRoot;
  const stableTauriFallbackOverride = plan.stableTauriFallbackRoot;
  const expectedPaths = {
    candidateKnownFolder: candidateKnown,
    candidateConfigFallbackFolder: candidateConfigFallback,
    stableKnownFolder: stableKnown,
    stableTauriFallbackKnownFolder: path.win32.join(roaming, STABLE_APPLICATION_IDENTIFIER),
    candidateIsolatedOverride: candidateOverride,
    candidateIsolatedConfigFallback: candidateConfigFallbackOverride,
    stableIsolatedOverride: stableOverride,
    stableTauriFallbackIsolatedOverride: stableTauriFallbackOverride,
    candidateRoamingIdentifierRoot,
    candidateIsolatedRoamingIdentifierRoot,
    candidateLocalKnownRoot,
    candidateLocalIsolatedRoot,
    stableLocalKnownRoot,
    stableLocalIsolatedRoot,
    webView2UserDataFolder: plan.webViewProfileRoot,
  };
  for (const [name, expected] of Object.entries(expectedPaths)) {
    if (!sameWinPath(value.profilePaths?.[name], expected)) fail(`Fresh runner profile path differs from the checked plan: ${name}.`);
    if (value.absentBeforeSpawn?.[name] !== true) fail(`Fresh runner profile was not confirmed absent before spawn: ${name}.`);
  }
  const observedAt = Date.parse(value.observedAtUtc);
  if (!Number.isFinite(observedAt) || observedAt > Date.now() + 5 * 60 * 1000) fail('Fresh runner profile preflight timestamp is malformed.');
  return Object.freeze({
    schema: value.schema,
    runId: value.runId,
    observedAtUtc: new Date(observedAt).toISOString(),
    sid: value.sid,
    knownFolders: Object.freeze({ roaming, local }),
    candidateDataPaths: Object.freeze([candidateKnown, candidateConfigFallback, candidateOverride, candidateConfigFallbackOverride].map((entry) => normalizedWinPath(entry, 'Candidate data path'))),
    stableDataPaths: Object.freeze([stableKnown, expectedPaths.stableTauriFallbackKnownFolder, stableOverride, stableTauriFallbackOverride].map((entry) => normalizedWinPath(entry, 'Stable data path'))),
    knownCandidateDataPath: normalizedWinPath(candidateKnown, 'Known Folder candidate data path'),
    knownCandidateConfigFallbackDataPath: normalizedWinPath(candidateConfigFallback, 'Known Folder candidate config fallback data path'),
    isolatedCandidateDataPath: normalizedWinPath(candidateOverride, 'Isolated candidate data path'),
    isolatedCandidateConfigFallbackDataPath: normalizedWinPath(candidateConfigFallbackOverride, 'Isolated candidate config fallback data path'),
    candidateLocalProfilePaths: Object.freeze([candidateLocalKnownRoot, candidateLocalIsolatedRoot].map((entry) => normalizedWinPath(entry, 'Candidate local profile path'))),
    stableLocalProfilePaths: Object.freeze([stableLocalKnownRoot, stableLocalIsolatedRoot].map((entry) => normalizedWinPath(entry, 'Stable local profile path'))),
    candidateRoamingIdentifierPaths: Object.freeze([candidateRoamingIdentifierRoot, candidateIsolatedRoamingIdentifierRoot].map((entry) => normalizedWinPath(entry, 'Candidate roaming identifier path'))),
    webView2UserDataFolder: normalizedWinPath(plan.webViewProfileRoot, 'WebView2 user-data folder'),
    absentBeforeSpawn: true,
  });
}

export function classifyObservedMorrowDataPath(value, profilePreflight) {
  const observed = normalizedWinPath(value, 'Morrow __MORROW_INFO__.dataPath');
  if (profilePreflight.candidateDataPaths.some((candidate) => sameWinPath(observed, candidate))) {
    return Object.freeze({ path: observed, role: 'candidate' });
  }
  if (profilePreflight.stableDataPaths.some((stable) => sameWinPath(observed, stable))) {
    return Object.freeze({ path: observed, role: 'stable' });
  }
  return Object.freeze({ path: observed, role: 'unexpected' });
}

function validateObservedCandidateDataPath(value, profilePreflight) {
  const classified = classifyObservedMorrowDataPath(value, profilePreflight);
  if (classified.role !== 'candidate') {
    fail('Morrow __MORROW_INFO__.dataPath did not resolve to the fresh candidate profile confirmed before spawn.');
  }
  return classified.path;
}

function runWindowsProfilePreflight({ env, plan, pin }) {
  const powershell = env.MORROW_PWSH_PATH;
  if (typeof powershell !== 'string' || !path.win32.isAbsolute(powershell)) fail('Pinned PowerShell executable is required for Known Folder preflight.');
  const processEnv = Object.freeze({
    SystemRoot: env.SystemRoot ?? env.WINDIR,
    WINDIR: env.WINDIR ?? env.SystemRoot,
    PATH: [path.win32.join(env.SystemRoot ?? env.WINDIR, 'System32'), env.SystemRoot ?? env.WINDIR].join(';'),
    TEMP: env.TEMP ?? env.RUNNER_TEMP,
    TMP: env.TMP ?? env.RUNNER_TEMP,
    APPDATA: env.APPDATA,
    LOCALAPPDATA: env.LOCALAPPDATA,
  });
  const args = [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-File', plan.profilePreflightScript,
    '-RunId', env.GITHUB_RUN_ID,
    '-RunnerTemp', env.RUNNER_TEMP,
    '-IsolatedAppDataRoot', plan.appDataRoot,
    '-IsolatedLocalDataRoot', plan.localDataRoot,
    '-WebView2UserDataFolder', plan.webViewProfileRoot,
    '-CandidateIdentifier', pin.candidate.application.identifier,
    '-CandidateDataLabel', pin.candidate.application.appDataLabel,
    '-StableIdentifier', STABLE_APPLICATION_IDENTIFIER,
    '-StableDataLabel', STABLE_DATA_LABEL,
  ];
  const result = spawnSync(powershell, args, {
    cwd: env.GITHUB_WORKSPACE,
    env: processEnv,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 256 * 1024,
  });
  if (result.error || result.status !== 0) fail(`Windows Known Folder preflight failed closed: ${result.stderr?.trim() || result.error?.message || result.status}`);
  let parsed;
  try { parsed = JSON.parse(result.stdout.trim()); } catch { fail('Windows Known Folder preflight returned invalid JSON.'); }
  return parsed;
}

export function buildIsolatedLaunchPlan({ env, pin, stageRoot, runRoot, evidenceRoot }) {
  validatePin(pin, { allowSample: false });
  const context = validateRunnerContext(env);
  if (env.GITHUB_RUN_ATTEMPT !== '1' || !RUN_ID.test(env.GITHUB_RUN_ID)) fail("Protected WebDriver requires this run's first attempt.");
  const run = assertUnderRunnerTemp(env, runRoot, 'Protected run root');
  const stage = assertUnderRunnerTemp(env, stageRoot, 'Runtime Stage root');
  const evidence = assertUnderRunnerTemp(env, evidenceRoot, 'Evidence root');
  const stageRelative = path.win32.relative(run, stage);
  if (!stageRelative || (stageRelative !== '..' && !stageRelative.startsWith('..\\') && !path.win32.isAbsolute(stageRelative))) {
    fail('The staged candidate and driver bundle must not be inside the mutable protected run root.');
  }

  const candidateExecutable = runtimeStageFilePath(stage, 'candidate/morrow.exe');
  const tauriDriverExecutable = runtimeStageFilePath(stage, 'drivers/tauri-driver.exe');
  const edgeDriverExecutable = runtimeStageFilePath(stage, 'drivers/msedgedriver.exe');
  const fixtureRoot = runtimeStageFilePath(stage, 'candidate-artifact/DemoVault');
  const profileRoot = path.win32.join(run, 'profile');
  const appDataRoot = path.win32.join(profileRoot, 'Roaming');
  const localDataRoot = path.win32.join(profileRoot, 'Local');
  const appIdentityRoot = path.win32.join(appDataRoot, pin.candidate.application.identifier);
  const candidateDataRoot = path.win32.join(appIdentityRoot, pin.candidate.application.appDataLabel);
  const candidateConfigFallbackRoot = path.win32.join(appDataRoot, pin.candidate.application.appDataLabel);
  const stableDataRoot = path.win32.join(appDataRoot, STABLE_DATA_LABEL);
  const stableTauriFallbackRoot = path.win32.join(appDataRoot, STABLE_APPLICATION_IDENTIFIER);
  const vaultListPath = path.win32.join(candidateDataRoot, 'vaults.json');
  const candidateConfigFallbackVaultListPath = path.win32.join(candidateConfigFallbackRoot, 'vaults.json');
  const webViewProfileRoot = path.win32.join(profileRoot, 'webview2-user-data');
  const workingTemp = path.win32.join(run, 'temp');
  const observerPath = path.resolve(env.GITHUB_WORKSPACE, OBSERVER_PATH);
  const profilePreflightScript = path.resolve(env.GITHUB_WORKSPACE, PROFILE_PREFLIGHT_PATH);
  const expectedEmptyPaths = [profileRoot, appDataRoot, localDataRoot, candidateDataRoot, candidateConfigFallbackRoot, stableDataRoot, stableTauriFallbackRoot, vaultListPath, candidateConfigFallbackVaultListPath, webViewProfileRoot];
  return Object.freeze({
    context,
    runRoot: run,
    stageRoot: stage,
    evidenceRoot: evidence,
    candidateExecutable,
    candidateIdentifier: pin.candidate.application.identifier,
    candidateAppDataLabel: pin.candidate.application.appDataLabel,
    tauriDriverExecutable,
    edgeDriverExecutable,
    fixtureRoot,
    profileRoot,
    appDataRoot,
    localDataRoot,
    candidateDataRoot,
    candidateConfigFallbackRoot,
    stableDataRoot,
    stableTauriFallbackRoot,
    vaultListPath,
    candidateConfigFallbackVaultListPath,
    webViewProfileRoot,
    workingTemp,
    observerPath,
    profilePreflightScript,
    expectedEmptyPaths: Object.freeze(expectedEmptyPaths),
    noPreseededVaultMetadata: true,
  });
}

export function buildIsolatedChildEnvironment({ env, plan, systemRoot = env.SystemRoot ?? env.WINDIR }) {
  if (typeof systemRoot !== 'string' || !path.win32.isAbsolute(systemRoot)) fail('Windows SystemRoot is required for the isolated driver child.');
  const system32 = path.win32.join(systemRoot, 'System32');
  return Object.freeze({
    SystemRoot: systemRoot,
    WINDIR: systemRoot,
    PATH: [path.win32.dirname(plan.tauriDriverExecutable), system32, systemRoot].join(';'),
    TEMP: plan.workingTemp,
    TMP: plan.workingTemp,
    APPDATA: plan.appDataRoot,
    LOCALAPPDATA: plan.localDataRoot,
    WEBVIEW2_USER_DATA_FOLDER: plan.webViewProfileRoot,
    MSEDGEDRIVER_TELEMETRY_OPTOUT: '1',
  });
}

function buildObserverEnvironment({ env, plan, systemRoot = env.SystemRoot ?? env.WINDIR }) {
  if (typeof systemRoot !== 'string' || !path.win32.isAbsolute(systemRoot)) fail('Windows SystemRoot is required for the profile observer.');
  return Object.freeze({
    SystemRoot: systemRoot,
    WINDIR: systemRoot,
    PATH: [path.win32.join(systemRoot, 'System32'), systemRoot].join(';'),
    TEMP: plan.workingTemp,
    TMP: plan.workingTemp,
    APPDATA: env.APPDATA,
    LOCALAPPDATA: env.LOCALAPPDATA,
    GITHUB_RUN_ID: env.GITHUB_RUN_ID,
  });
}

async function waitFor(label, observe, accept, { timeoutMs = 15_000, pollMs = 250, wait = sleep } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() <= deadline) {
    try {
      last = await observe();
      if (accept(last)) return last;
    } catch (error) {
      last = error;
    }
    await wait(pollMs);
  }
  fail(`${label} did not reach its expected WebDriver state.`);
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function useHttpsFromCandidateSource(sourcePin, candidateCommit) {
  if (sourcePin === null) return false;
  if (!sourcePin || typeof sourcePin !== 'object' || Array.isArray(sourcePin)) fail('Tauri scheme source pin is malformed.');
  const keys = Object.keys(sourcePin).sort();
  if (JSON.stringify(keys) !== JSON.stringify(['bytes', 'commit', 'path', 'sha256'])) fail('Tauri scheme source pin has missing or unexpected fields.');
  if (!HEX_40.test(candidateCommit ?? '') || sourcePin.commit !== candidateCommit ||
      !['src-tauri/tauri.conf.json', 'src-tauri/tauri.candidate.conf.json'].includes(sourcePin.path) ||
      !HEX_64.test(sourcePin.sha256 ?? '') || typeof sourcePin.bytes !== 'string') {
    fail('Tauri scheme source pin is not bound to the candidate commit and source configuration.');
  }
  const bytes = Buffer.from(sourcePin.bytes, 'utf8');
  if (sha256(bytes) !== sourcePin.sha256) fail('Pinned Tauri configuration bytes differ from their SHA-256.');
  let configuration;
  try { configuration = JSON.parse(bytes.toString('utf8')); } catch { fail('Pinned Tauri configuration is invalid JSON.'); }
  const windows = configuration?.app?.windows;
  if (windows !== undefined && !Array.isArray(windows)) fail('Pinned Tauri window configuration is malformed.');
  const explicit = (windows ?? [])
    .filter((window) => window && Object.prototype.hasOwnProperty.call(window, 'useHttpsScheme'))
    .map((window) => window.useHttpsScheme);
  if (explicit.some((value) => typeof value !== 'boolean') || new Set(explicit).size > 1) {
    fail('Pinned Tauri useHttpsScheme setting is malformed or inconsistent.');
  }
  return explicit[0] ?? false;
}

export function validateLocalMorrowOrigin(rawUrl, { sourcePin = null, candidateCommit } = {}) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() !== rawUrl || rawUrl.includes('\\')) {
    fail('The WebDriver URL is not a canonical Morrow application URL.');
  }
  const useHttpsScheme = useHttpsFromCandidateSource(sourcePin, candidateCommit);
  let parsed;
  try { parsed = new URL(rawUrl); } catch { fail('The WebDriver URL is malformed.'); }
  const expectedOrigin = useHttpsScheme ? 'https://tauri.localhost' : 'http://tauri.localhost';
  const schemeEnd = rawUrl.indexOf('://');
  const authority = schemeEnd < 0 ? '' : rawUrl.slice(schemeEnd + 3).split(/[/?#]/, 1)[0];
  if (parsed.origin !== expectedOrigin || parsed.port !== '' || parsed.username !== '' || parsed.password !== '' ||
      authority.includes('@') || authority.toLowerCase() !== 'tauri.localhost') {
    fail('The WebDriver session did not load the exact pinned Morrow origin.');
  }
  return expectedOrigin;
}

export function backendWasAbsentSwitchArguments(value) {
  if (value === true) return Object.freeze(['-BackendWasAbsentBeforeSpawn']);
  if (value === false || value === undefined) return Object.freeze([]);
  fail('Backend pre-spawn absence must be a boolean before PowerShell argument construction.');
}

export async function verifyEmptyObservedVaultList(dataPath, profilePreflight) {
  const observedDataPath = validateObservedCandidateDataPath(dataPath, profilePreflight);
  const vaultListPath = path.win32.join(observedDataPath, 'vaults.json');
  if (!(await pathExists(vaultListPath))) return Object.freeze({ exists: false, sha256: null });
  const bytes = await readFile(vaultListPath);
  let parsed;
  try { parsed = JSON.parse(bytes.toString('utf8')); } catch { fail('Candidate vault-list file at the observed dataPath is unreadable.'); }
  if (parsed?.current !== null || !Array.isArray(parsed?.recent) || parsed.recent.length !== 0) {
    fail('The protected runner no longer has an empty candidate vault list at the observed dataPath.');
  }
  return Object.freeze({ exists: true, sha256: sha256(bytes) });
}

async function verifyEmptyChooser(driver, screenshotPath, { wait = sleep, phase, sourcePin = null, candidateCommit, profilePreflight }) {
  await waitFor(`${phase} Morrow title`, () => driver.title(), (title) => title === 'Morrow', { wait });
  await waitFor(`${phase} empty vault chooser`, async () => {
    const chooser = await driver.elements('.vault-chooser');
    const actions = await driver.elements('.vault-actions button');
    const recent = await driver.elements('.vault-recent');
    const welcome = await driver.elements('.welcome-footer');
    const title = await driver.text('.vault-chooser h1');
    return { chooser, actions, recent, welcome, title };
  }, (state) => state.chooser.length === 1 && state.actions.length === 2 && state.recent.length === 0 &&
    state.welcome.length === 0 && state.title === 'Where should your notes live?', { wait });
  const recent = await driver.execute("return localStorage.getItem('morrow.preferences')");
  if (recent !== null) fail(`${phase} WebView profile contains preferences; a genuine empty first opening cannot be claimed.`);
  const pageUrl = await driver.currentUrl();
  const origin = validateLocalMorrowOrigin(pageUrl, { sourcePin, candidateCommit });
  const dataPath = validateObservedCandidateDataPath(
    await driver.execute('return window.__MORROW_INFO__?.dataPath ?? null'),
    profilePreflight,
  );
  const screenshot = await driver.screenshot(screenshotPath);
  return Object.freeze({
    title: 'Morrow',
    screen: 'empty-vault-chooser',
    recentVaults: 0,
    onboardingDialog: false,
    preferencesWereAbsent: true,
    urlOrigin: origin,
    dataPath,
    screenshot: { path: path.basename(screenshotPath), ...screenshot },
  });
}

export async function runFirstOpenAndReopenUi({
  driverFactory,
  binary,
  evidenceRoot,
  port = WEBDRIVER_PORT,
  wait = sleep,
  sourcePin = null,
  candidateCommit,
  profilePreflight,
}) {
  if (typeof driverFactory !== 'function') fail('A WebDriver factory is required.');
  if (typeof binary !== 'string' || !path.win32.isAbsolute(binary)) fail('Candidate executable must be an absolute staged Windows path.');
  const first = driverFactory(port);
  let firstOpen;
  try {
    await first.createSession(binary);
    firstOpen = await verifyEmptyChooser(first, path.join(evidenceRoot, 'first-open-empty-chooser.png'), {
      wait, phase: 'First open', sourcePin, candidateCommit, profilePreflight,
    });
  } finally {
    await first.closeSession();
  }

  const second = driverFactory(port);
  let reopen;
  try {
    await second.createSession(binary);
    reopen = await verifyEmptyChooser(second, path.join(evidenceRoot, 'reopen-empty-chooser.png'), {
      wait, phase: 'Reopen', sourcePin, candidateCommit, profilePreflight,
    });
  } finally {
    await second.closeSession();
  }
  if (!sameWinPath(firstOpen.dataPath, reopen.dataPath)) fail('Morrow dataPath changed between empty first-open and reopen.');
  return Object.freeze({
    firstOpen,
    reopen,
    acceptanceComplete: false,
    fixtureOpened: false,
    manualPending: Object.freeze([
      'select the copied DemoVault through the native folder picker and verify its source/views, then close and reopen it',
      'capture #245 two-pane PDF/style/focus-return evidence in a separate manual step',
    ]),
  });
}

function callPowerShell({ env, plan, mode, driverProcessId, observationPath, driverStartedAtUtc, phase }) {
  const powershell = env.MORROW_PWSH_PATH;
  if (typeof powershell !== 'string' || !path.win32.isAbsolute(powershell) || path.win32.basename(powershell).toLowerCase() !== 'pwsh.exe') {
    fail('Protected process observation requires the absolute runner pwsh.exe path.');
  }
  const args = [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-File', plan.observerPath,
    '-Mode', mode,
    '-DriverProcessId', String(driverProcessId),
    '-ExpectedParentProcessId', String(process.pid),
    '-ExpectedDriverPath', plan.tauriDriverExecutable,
    '-ExpectedDriverSha256', plan.runtimeStage.drivers.tauriDriver.sha256,
    '-ExpectedNativeDriverPath', plan.edgeDriverExecutable,
    '-ExpectedCandidateExecutablePath', plan.candidateExecutable,
    '-CandidateIdentifier', plan.candidateIdentifier,
    '-StableIdentifier', STABLE_APPLICATION_IDENTIFIER,
    '-IsolatedAppDataRoot', plan.appDataRoot,
    '-IsolatedLocalDataRoot', plan.localDataRoot,
    '-BackendDataPath', plan.candidateDataRoot,
    '-BackendKnownFolderRoot', plan.backendKnownFolderRoot ?? '',
    ...backendWasAbsentSwitchArguments(plan.backendWasAbsentBeforeSpawn ?? false),
    '-WebViewDataPath', plan.webViewProfileRoot,
    '-VaultPath', plan.fixtureRoot,
    '-EvidencePath', plan.evidenceRoot,
    '-RunnerTemp', env.RUNNER_TEMP,
    '-ObservationPath', observationPath,
    '-PreflightPath', plan.profilePreflightPath,
    '-ExpectedPreflightSha256', plan.profilePreflightSha256,
    '-DriverStartedAtUtc', driverStartedAtUtc,
    '-Phase', phase,
  ];
  const result = spawnSync(powershell, args, {
    cwd: env.GITHUB_WORKSPACE,
    env: buildObserverEnvironment({ env, plan }),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 256 * 1024,
  });
  if (result.error || result.status !== 0) fail(`Protected process ${mode} proof failed closed.`);
  let value;
  try { value = JSON.parse(result.stdout); } catch { fail(`Protected process ${mode} proof returned no JSON receipt.`); }
  return value;
}

async function observeDriverWithRetry({ env, plan, active, observationPath, driverStartedAtUtc, phase, driverLauncher }) {
  let lastError;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      return !driverLauncher
        ? callPowerShell({ env, plan, mode: 'Observe', driverProcessId: active.pid, observationPath, driverStartedAtUtc, phase })
        : await driverLauncher.observe({ plan, process: active, driverStartedAtUtc, phase });
    } catch (error) {
      lastError = error;
      await sleep(500);
    }
  }
  throw lastError ?? new FirstLaunchWebDriverError('The protected process tree could not be observed.');
}

function startDriver({ driverExecutable, edgeExecutable, stageRoot, childEnvironment, spawnImpl = spawn }) {
  const args = ['--port', String(WEBDRIVER_PORT), '--native-port', String(NATIVE_PORT), '--native-host', '127.0.0.1', '--native-driver', edgeExecutable];
  const child = spawnImpl(driverExecutable, args, {
    cwd: stageRoot,
    env: childEnvironment,
    windowsHide: true,
    shell: false,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0) fail('The staged tauri-driver process did not return an owned PID.');
  return { child, pid: child.pid, args };
}

function waitForChildExit(child, timeoutMs = 10_000) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new FirstLaunchWebDriverError('tauri-driver did not exit after verified process-tree cleanup.'));
    }, timeoutMs);
    const onExit = () => { cleanup(); resolve(); };
    const onError = () => { cleanup(); reject(new FirstLaunchWebDriverError('tauri-driver child process ended with an error.')); };
    const cleanup = () => {
      clearTimeout(timer);
      child.off('exit', onExit);
      child.off('error', onError);
    };
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

async function assertFilesAbsent(paths, label) {
  for (const filePath of paths) if (await pathExists(filePath)) fail(`${label} already exists; this run cannot claim an empty first-open profile.`);
}

async function validateStageForLaunch({ env, pin, binding, stageRoot, workspace, now }) {
  validateRuntimeStageSummary(binding.runtimeStage);
  const sourceHashes = await hashSourceFiles(workspace, SOURCE_PATHS);
  const runnerTree = spawnSync('git', ['rev-parse', `${env.GITHUB_SHA}^{tree}`], {
    cwd: workspace,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });
  if (runnerTree.error || runnerTree.status !== 0 || !HEX_40.test(runnerTree.stdout.trim())) fail('Protected runner source tree could not be verified.');
  const context = validateRunnerContext(env);
  validatePreparedBinding(binding, {
    pin,
    context,
    sourceHashes,
    runnerTree: runnerTree.stdout.trim(),
    runtimeStage: binding.runtimeStage,
    now,
  });
  const manifestPath = runtimeStageFilePath(stageRoot, 'runtime-stage.json');
  const manifestBytes = await readFile(manifestPath);
  if (sha256(manifestBytes) !== binding.runtimeStage.manifestSha256) fail('Pre-approval runtime Stage manifest hash changed before launch.');
  const stage = JSON.parse(manifestBytes.toString('utf8'));
  const runner = runnerIdentity(context, runnerTree.stdout.trim());
  validateRuntimeStage(stage, { pin, runner, now });
  await validateRuntimeStageBundle(stageRoot, stage, { pin, runner, now });
  if (!sameJson(stage.candidate, {
    repository: pin.candidate.repository,
    ref: pin.candidate.ref,
    commit: pin.candidate.commit,
    tree: pin.candidate.tree,
    runId: pin.candidate.runId,
    runAttempt: pin.candidate.runAttempt,
    artifactId: pin.candidate.artifactId,
    artifactName: pin.candidate.artifactName,
    artifactDigest: pin.candidate.artifactDigest,
    artifactSizeBytes: pin.candidate.artifactSizeBytes,
    artifactExpiresAtUtc: pin.candidate.artifactExpiresAtUtc,
    manifestSha256: pin.candidate.manifestSha256,
    installerSha256: pin.candidate.installerSha256,
    executableSha256: pin.candidate.executableSha256,
  })) fail('Runtime Stage candidate differs from the immutable binding.');
  return { context, runnerTree: runnerTree.stdout.trim(), stage, manifestPath };
}

export async function runProtectedFirstLaunch({
  env = process.env,
  pin,
  binding,
  stageRoot,
  runRoot,
  evidenceRoot,
  receiptPath,
  workspace = env.GITHUB_WORKSPACE,
  now = Date.now(),
  driverLauncher,
  driverFactory = (port) => new WebDriver(port),
  spawnImpl = spawn,
  runtimeObserver,
  profilePreflightObserver = runWindowsProfilePreflight,
}) {
  validatePin(pin, { allowSample: false, now });
  if (pin.state !== 'approved' || pin.fixtureOnly !== false) fail('The sample fixture cannot enter protected first-launch execution.');
  const basePlan = buildIsolatedLaunchPlan({ env, pin, stageRoot, runRoot, evidenceRoot });
  const validated = await validateStageForLaunch({ env, pin, binding, stageRoot: basePlan.stageRoot, workspace, now });
  const live = (runtimeObserver ?? observeInstalledWebView2Runtime)();
  if (live.version !== binding.runtimeStage.webView2RuntimeVersion) fail('Fresh runner WebView2 differs from the approved Stage.');
  const rawProfilePreflight = profilePreflightObserver({ env, plan: basePlan, pin });
  const profilePreflight = validateRunnerProfilePreflight(rawProfilePreflight, { env, plan: basePlan, pin });
  const profilePreflightPath = path.join(basePlan.evidenceRoot, 'runner-profile-preflight.json');
  const profilePreflightBytes = Buffer.from(`${JSON.stringify(rawProfilePreflight, null, 2)}\n`, 'utf8');
  const profilePreflightSha256 = sha256(profilePreflightBytes);
  const plan = Object.freeze({
    ...basePlan,
    runtimeStage: validated.stage,
    profilePreflight,
    profilePreflightPath,
    profilePreflightSha256,
  });
  await assertFilesAbsent(plan.expectedEmptyPaths, 'Candidate profile path');
  await mkdir(plan.evidenceRoot, { recursive: false });
  await writeFile(profilePreflightPath, profilePreflightBytes, { flag: 'wx', mode: 0o600 });
  await mkdir(plan.profileRoot, { recursive: false });
  await mkdir(plan.appDataRoot, { recursive: false });
  await mkdir(plan.localDataRoot, { recursive: false });
  await mkdir(plan.workingTemp, { recursive: false });
  const childEnvironment = buildIsolatedChildEnvironment({ env, plan });
  const phases = [];
  const observedDataPaths = [];
  let processTreeCleanupConfirmed = true;
  let phaseCounter = 0;
  let uiResult;
  try {
    uiResult = await runFirstOpenAndReopenUi({
    binary: plan.candidateExecutable,
    evidenceRoot: plan.evidenceRoot,
    wait: sleep,
    candidateCommit: pin.candidate.commit,
    profilePreflight,
    driverFactory: () => {
      let active;
      let startedAtUtc;
      const port = WEBDRIVER_PORT;
      return {
        async createSession(binary) {
          if (binary !== plan.candidateExecutable) fail('WebDriver capability did not use the staged candidate path.');
          active = startDriver({
            driverExecutable: plan.tauriDriverExecutable,
            edgeExecutable: plan.edgeDriverExecutable,
            stageRoot: plan.stageRoot,
            childEnvironment,
            spawnImpl,
          });
          startedAtUtc = new Date().toISOString();
          this.client = driverFactory(port);
          this.process = active;
          const phase = ++phaseCounter === 1 ? 'first-open' : 'reopen';
          this.phase = phase;
          this.observationPath = path.join(plan.evidenceRoot, `process-observation-${phase}.json`);
          await waitFor('tauri-driver localhost service', () => this.client.status(), (status) => Boolean(status), { timeoutMs: 20_000 });
          await this.client.createSession(binary);
          const rawDataPath = await waitFor(
            'Morrow __MORROW_INFO__.dataPath',
            () => this.client.execute('return window.__MORROW_INFO__?.dataPath ?? null'),
            (value) => typeof value === 'string' && value.length > 0,
          );
          const profile = classifyObservedMorrowDataPath(rawDataPath, profilePreflight);
          observedDataPaths.push(profile.path);
          this.activeBackendDataPath = profile.path;
          if (profile.role !== 'candidate') {
            fail('Morrow initialized data outside the fresh candidate profile; the session is being stopped.');
          }
          if (sha256(await readFile(plan.profilePreflightPath)) !== plan.profilePreflightSha256) {
            fail('Profile preflight hash changed before process observation.');
          }
          const observationPlan = Object.freeze({
            ...plan,
            candidateDataRoot: profile.path,
            vaultListPath: path.win32.join(profile.path, 'vaults.json'),
            backendKnownFolderRoot: [profilePreflight.knownCandidateDataPath, profilePreflight.knownCandidateConfigFallbackDataPath]
              .some((knownPath) => sameWinPath(profile.path, knownPath))
              ? profilePreflight.knownFolders.roaming
              : null,
            backendWasAbsentBeforeSpawn: [profilePreflight.knownCandidateDataPath, profilePreflight.knownCandidateConfigFallbackDataPath]
              .some((knownPath) => sameWinPath(profile.path, knownPath)),
          });
          this.observationPlan = observationPlan;
          const observation = await observeDriverWithRetry({
            env,
            plan: observationPlan,
            active,
            observationPath: this.observationPath,
            driverStartedAtUtc: startedAtUtc,
            phase,
            driverLauncher,
          });
          phases.push(observation);
        },
        async title() { return this.client.title(); },
        async elements(selector) { return this.client.elements(selector); },
        async text(selector) { return this.client.text(selector); },
        async execute(script, args) { return this.client.execute(script, args); },
        async currentUrl() { return this.client.currentUrl(); },
        async screenshot(file) { return this.client.screenshot(file); },
        async closeSession() {
          if (!this.client && !active) return;
          let closeError;
          if (this.client) {
            try { await this.client.closeSession(); } catch (error) { closeError = error; }
          }
          try {
            if (!active) {
              // No process was created by this session factory.
            } else if (!driverLauncher) {
              callPowerShell({ env, plan: this.observationPlan ?? plan, mode: 'Cleanup', driverProcessId: active.pid, observationPath: this.observationPath, driverStartedAtUtc: startedAtUtc, phase: this.phase });
            } else {
              await driverLauncher.cleanup({ plan: this.observationPlan ?? plan, process: active, observation: phases.at(-1), driverStartedAtUtc: startedAtUtc, phase: this.phase });
            }
            await waitForChildExit(active.child);
          } catch (error) {
            processTreeCleanupConfirmed = false;
            if (!closeError) closeError = error;
          }
          if (closeError) throw closeError;
        },
      };
    },
    });
  } catch (error) {
    if (processTreeCleanupConfirmed) {
      await cleanupFailedProfiles({ plan, profilePreflight, observedDataPaths });
    }
    if (observedDataPaths.some((observed) => classifyObservedMorrowDataPath(observed, profilePreflight).role === 'unexpected')) {
      fail(`${error instanceof Error ? error.message : 'The Morrow profile was unexpected.'} The unrecognized dataPath was retained because it was outside every preflighted cleanup root.`);
    }
    throw error;
  }

  const candidateVaultList = await verifyEmptyObservedVaultList(uiResult.firstOpen.dataPath, profilePreflight);

  const screenshotEntries = [];
  for (const imageName of ['first-open-empty-chooser.png', 'reopen-empty-chooser.png']) {
    const imagePath = path.join(plan.evidenceRoot, imageName);
    const bytes = await readFile(imagePath);
    screenshotEntries.push({ path: imageName, sizeBytes: bytes.length, sha256: sha256(bytes) });
  }
  const receipt = {
    schema: 'morrow.e003.g81.first-launch-webdriver-receipt.v1',
    status: 'partial-empty-first-open-and-empty-reopen',
    runId: validated.context.runId,
    runAttempt: validated.context.runAttempt,
    sourceSha: validated.context.sourceSha,
    candidateCommit: pin.candidate.commit,
    candidateTree: pin.candidate.tree,
    candidateApplicationIdentifier: pin.candidate.application.identifier,
    candidateAppDataLabel: pin.candidate.application.appDataLabel,
    candidateArtifactId: pin.candidate.artifactId,
    candidateArtifactDigest: pin.candidate.artifactDigest,
    candidateExecutableSha256: pin.candidate.executableSha256,
    runtimeStageManifestSha256: binding.runtimeStage.manifestSha256,
    webView2RuntimeVersion: binding.runtimeStage.webView2RuntimeVersion,
    tauriDriverSha256: binding.runtimeStage.tauriDriverSha256,
    edgeDriverVersion: binding.runtimeStage.edgeDriverVersion,
    edgeDriverArchiveSha256: binding.runtimeStage.edgeDriverArchiveSha256,
    edgeDriverExecutableSha256: binding.runtimeStage.edgeDriverExecutableSha256,
    profilePreflightSha256,
    profilePreflightPath: 'evidence/runner-profile-preflight.json',
    profilePreflight,
    noPreseededVaultMetadata: true,
    candidateVaultList,
    emptyCandidateVaultList: true,
    fixture: { staged: true, opened: false, path: 'candidate-artifact/DemoVault', treeSha256: validated.stage.fixture.treeSha256 },
    firstOpen: uiResult.firstOpen,
    reopen: uiResult.reopen,
    processObservations: phases,
    screenshots: screenshotEntries,
    appLaunched: true,
    driverServiceStarted: true,
    guiTested: true,
    acceptanceComplete: false,
    manualPending: uiResult.manualPending,
    cleanup: { processTreeStoppedPerOwnedRun: true, appDataAndWebViewProfilesRetainedUntilArtifactUpload: true, candidateLocalProfilesRetainedUntilArtifactUpload: true },
    finalizedAtUtc: new Date(now).toISOString(),
  };
  safeSha(receipt.runtimeStageManifestSha256, 'Runtime Stage manifest SHA-256');
  if (!receiptPath) fail('Protected first-launch receipt path is missing.');
  assertUnderRunnerTemp(env, receiptPath, 'First-launch receipt');
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  return Object.freeze({ receipt, receiptPath, launchPlan: plan });
}

async function assertPlainTree(root, label) {
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) fail(`${label} is not a plain owned directory.`);
  const walk = async (current) => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      const stat = await lstat(target);
      if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) fail(`${label} cleanup refused a reparse or special entry.`);
      if (stat.isDirectory()) await walk(target);
    }
  };
  await walk(root);
}

async function assertNoReparseAncestors(target, label) {
  const full = normalizedWinPath(target, label);
  const root = path.win32.parse(full).root;
  let current = root;
  const relative = path.win32.relative(root, full);
  for (const segment of relative.split(path.win32.sep).filter(Boolean)) {
    current = path.win32.join(current, segment);
    if (!(await pathExists(current))) continue;
    const stat = await lstat(current);
    if (stat.isSymbolicLink()) fail(`${label} cleanup refused a reparse ancestor.`);
  }
}

async function cleanupFailedProfiles({ plan, profilePreflight, observedDataPaths }) {
  const cleanupTargets = new Set(profilePreflight.candidateDataPaths);
  for (const observed of observedDataPaths) {
    const classified = classifyObservedMorrowDataPath(observed, profilePreflight);
    if (classified.role === 'stable') cleanupTargets.add(classified.path);
  }
  for (const target of cleanupTargets) {
    if (!(await pathExists(target))) continue;
    await assertPlainTree(target, 'Fresh runner Morrow profile');
    await rm(target, { recursive: true, force: false });
  }
  for (const target of profilePreflight.candidateLocalProfilePaths) {
    if (!(await pathExists(target))) continue;
    await assertNoReparseAncestors(target, 'Fresh candidate local profile');
    await assertPlainTree(target, 'Fresh candidate local profile');
    await rm(target, { recursive: true, force: false });
  }
  for (const target of [plan.profileRoot, plan.workingTemp]) {
    if (!(await pathExists(target))) continue;
    await assertPlainTree(target, 'Protected run profile');
    await rm(target, { recursive: true, force: false });
  }
}

export async function cleanupProtectedProfiles({ env = process.env, runRoot, receiptPath }) {
  const root = assertUnderRunnerTemp(env, runRoot, 'Protected run root');
  if (typeof receiptPath !== 'string') fail('Protected cleanup requires the uploaded first-launch receipt.');
  const receipt = await readJson(receiptPath, 'Protected first-launch receipt');
  if (receipt.schema !== 'morrow.e003.g81.first-launch-webdriver-receipt.v1' ||
      receipt.status !== 'partial-empty-first-open-and-empty-reopen' ||
      String(receipt.runId) !== env.GITHUB_RUN_ID || receipt.profilePreflightPath !== 'evidence/runner-profile-preflight.json' ||
      !receipt.profilePreflight || receipt.profilePreflight.absentBeforeSpawn !== true ||
      receipt.candidateApplicationIdentifier !== FIRST_LAUNCH_23.candidateIdentifier ||
      receipt.candidateAppDataLabel !== 'Morrow Candidate') {
    fail('Protected cleanup receipt is not bound to this run and fresh profile preflight.');
  }
  safeSha(receipt.profilePreflightSha256, 'Profile preflight SHA-256');
  const preflightPath = path.win32.join(root, 'evidence', 'runner-profile-preflight.json');
  const preflightBytes = await readFile(preflightPath);
  if (sha256(preflightBytes) !== receipt.profilePreflightSha256) fail('Profile preflight bytes changed before cleanup.');
  const preflight = JSON.parse(preflightBytes.toString('utf8'));
  if (preflight.schema !== 'morrow.e003.g81.first-launch-profile-preflight.v1' ||
      preflight.runId !== env.GITHUB_RUN_ID || preflight.sid !== receipt.profilePreflight.sid ||
      !preflight.environmentFoldersMatchKnownFolders || !preflight.noReparseAncestorsBeforeSpawn ||
      !sameJson(preflight.knownFolders, receipt.profilePreflight.knownFolders)) {
    fail('Cleanup cannot reconfirm the fresh runner profile identity.');
  }
  const expectedCandidateLocalKnownRoot = path.win32.join(preflight.knownFolders.local, receipt.candidateApplicationIdentifier);
  const expectedCandidateLocalIsolatedRoot = path.win32.join(root, 'profile', 'Local', receipt.candidateApplicationIdentifier);
  const expectedStableLocalKnownRoot = path.win32.join(preflight.knownFolders.local, STABLE_APPLICATION_IDENTIFIER);
  const expectedStableLocalIsolatedRoot = path.win32.join(root, 'profile', 'Local', STABLE_APPLICATION_IDENTIFIER);
  const expectedCandidateRoamingIdentifierRoot = path.win32.join(preflight.knownFolders.roaming, receipt.candidateApplicationIdentifier);
  const expectedCandidateIsolatedRoamingIdentifierRoot = path.win32.join(root, 'profile', 'Roaming', receipt.candidateApplicationIdentifier);
  const expectedProofPaths = {
    candidateLocalKnownRoot: expectedCandidateLocalKnownRoot,
    candidateLocalIsolatedRoot: expectedCandidateLocalIsolatedRoot,
    stableLocalKnownRoot: expectedStableLocalKnownRoot,
    stableLocalIsolatedRoot: expectedStableLocalIsolatedRoot,
    candidateRoamingIdentifierRoot: expectedCandidateRoamingIdentifierRoot,
    candidateIsolatedRoamingIdentifierRoot: expectedCandidateIsolatedRoamingIdentifierRoot,
  };
  for (const [name, expected] of Object.entries(expectedProofPaths)) {
    if (!sameWinPath(preflight.profilePaths?.[name], expected) || preflight.absentBeforeSpawn?.[name] !== true) {
      fail(`Cleanup refuses an unbound or unproven local/identifier path: ${name}.`);
    }
  }
  const expectedCandidateLocalPaths = [expectedCandidateLocalKnownRoot, expectedCandidateLocalIsolatedRoot].map((entry) => normalizedWinPath(entry, 'Candidate local profile path'));
  const expectedStableLocalPaths = [expectedStableLocalKnownRoot, expectedStableLocalIsolatedRoot].map((entry) => normalizedWinPath(entry, 'Stable local profile path'));
  const expectedCandidateRoamingPaths = [expectedCandidateRoamingIdentifierRoot, expectedCandidateIsolatedRoamingIdentifierRoot].map((entry) => normalizedWinPath(entry, 'Candidate roaming identifier path'));
  const samePathList = (actual, expected) => Array.isArray(actual) && actual.length === expected.length &&
    expected.every((entry, index) => sameWinPath(actual[index], entry));
  if (!samePathList(receipt.profilePreflight.candidateLocalProfilePaths, expectedCandidateLocalPaths) ||
      !samePathList(receipt.profilePreflight.stableLocalProfilePaths, expectedStableLocalPaths) ||
      !samePathList(receipt.profilePreflight.candidateRoamingIdentifierPaths, expectedCandidateRoamingPaths)) {
    fail('Cleanup receipt does not carry the exact preflighted local and roaming identity paths.');
  }
  const firstPath = normalizedWinPath(receipt.firstOpen?.dataPath, 'First-open dataPath');
  const reopenPath = normalizedWinPath(receipt.reopen?.dataPath, 'Reopen dataPath');
  const candidatePaths = [
    preflight.profilePaths?.candidateKnownFolder,
    preflight.profilePaths?.candidateConfigFallbackFolder,
    preflight.profilePaths?.candidateIsolatedOverride,
    preflight.profilePaths?.candidateIsolatedConfigFallback,
  ].map((entry) => normalizedWinPath(entry, 'Candidate dataPath'));
  const stablePaths = [
    preflight.profilePaths?.stableKnownFolder,
    preflight.profilePaths?.stableTauriFallbackKnownFolder,
    preflight.profilePaths?.stableIsolatedOverride,
    preflight.profilePaths?.stableTauriFallbackIsolatedOverride,
  ]
    .map((entry) => normalizedWinPath(entry, 'Stable dataPath'));
  if (!sameWinPath(firstPath, reopenPath) ||
      !candidatePaths.some((entry) => sameWinPath(firstPath, entry)) ||
      stablePaths.some((entry) => sameWinPath(firstPath, entry))) {
    fail('Cleanup refused a dataPath outside the two preflighted fresh candidate profiles.');
  }
  await assertNoReparseAncestors(firstPath, 'Fresh candidate dataPath');
  const runRelative = path.win32.relative(root, firstPath);
  const dataPathUnderRun = runRelative && runRelative !== '..' && !runRelative.startsWith('..\\') && !path.win32.isAbsolute(runRelative);
  if (!dataPathUnderRun && await pathExists(firstPath)) {
    await assertPlainTree(firstPath, 'Fresh candidate dataPath');
    await rm(firstPath, { recursive: true, force: false });
  }
  for (const target of [expectedCandidateLocalKnownRoot, expectedCandidateLocalIsolatedRoot]) {
    if (!(await pathExists(target))) continue;
    await assertNoReparseAncestors(target, 'Fresh candidate local profile');
    await assertPlainTree(target, 'Fresh candidate local profile');
    await rm(target, { recursive: true, force: false });
  }
  for (const name of ['profile', 'temp']) {
    const target = path.win32.join(root, name);
    if (!(await pathExists(target))) continue;
    await assertPlainTree(target, `Protected ${name}`);
    await rm(target, { recursive: true, force: false });
  }
  return Object.freeze({ cleaned: ['candidate-data-path', 'candidate-local-profile-roots', 'profile', 'temp'], evidencePreserved: true, stagePreserved: true });
}

async function readJson(filePath, label) {
  try { return JSON.parse(await readFile(filePath, 'utf8')); }
  catch { fail(`${label} is not valid JSON.`); }
}

async function runCli() {
  const command = process.argv[2];
  const args = {};
  for (let index = 0; index < process.argv.slice(3).length; index += 2) {
    const name = process.argv[index + 3];
    const value = process.argv[index + 4];
    if (!name?.startsWith('--') || value === undefined) fail('CLI arguments must use --name value pairs.');
    args[name.slice(2).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase())] = value;
  }
  if (command === 'cleanup-profiles') {
    const result = await cleanupProtectedProfiles({ env: process.env, runRoot: args.runRoot, receiptPath: args.receipt });
    console.log(`profile-cleanup=${result.cleaned.join(',')}`);
    console.log(`evidence-preserved=${result.evidencePreserved}`);
    return;
  }
  if (command !== 'run') fail('Expected the protected run or cleanup-profiles command.');
  const pin = await readJson(args.pin, 'Candidate pin');
  const binding = await readJson(args.binding, 'Immutable candidate/runtime binding');
  const result = await runProtectedFirstLaunch({
    env: process.env,
    pin,
    binding,
    stageRoot: args.stageRoot,
    runRoot: args.runRoot,
    evidenceRoot: args.evidenceRoot,
    receiptPath: args.receipt,
  });
  console.log(`first-launch-status=${result.receipt.status}`);
  console.log(`acceptance-complete=${result.receipt.acceptanceComplete}`);
  console.log(`candidate-executable-sha256=${result.receipt.candidateExecutableSha256}`);
  console.log(`runtime-stage-manifest-sha256=${result.receipt.runtimeStageManifestSha256}`);
}

const invokedAsScript = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedAsScript) {
  runCli().catch((error) => {
    console.error(`protected first-launch adapter failed closed: ${error instanceof Error ? error.message : 'unknown error'}`);
    process.exitCode = 1;
  });
}
