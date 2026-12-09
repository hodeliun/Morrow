import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { FIRST_LAUNCH_23 } from './windows-first-launch-2.3.mjs';
import {
  buildIsolatedChildEnvironment,
  buildIsolatedLaunchPlan,
  backendWasAbsentSwitchArguments,
  cleanupProtectedProfiles,
  runFirstOpenAndReopenUi,
  runProtectedFirstLaunch,
  classifyObservedMorrowDataPath,
  verifyEmptyObservedVaultList,
  validateRunnerProfilePreflight,
  validateLocalMorrowOrigin,
} from './windows-first-launch-2.3-webdriver.mjs';
import { WebDriver } from './webdriver-client.mjs';
import { sha256 } from './windows-run-gate.mjs';

const samplePin = JSON.parse(await readFile('scripts/pilot/fixtures/windows-first-launch-candidate-2.3.sample.json', 'utf8'));
const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
const scratch = process.env.MORROW_TEST_SCRATCH || os.tmpdir();

function runnerEnv(overrides = {}) {
  return {
    GITHUB_REPOSITORY: 'hodeliun/Morrow',
    GITHUB_REF: 'refs/heads/codex/e003-g07-windows-runtime',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_WORKFLOW_REF: FIRST_LAUNCH_23.workflowRef,
    GITHUB_WORKFLOW_SHA: '1'.repeat(40),
    GITHUB_RUN_ID: '9988776655',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_SHA: '1'.repeat(40),
    RUNNER_OS: 'Windows',
    RUNNER_ARCH: 'X64',
    RUNNER_TEMP: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp',
    APPDATA: 'C:\\Users\\runneradmin\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\runneradmin\\AppData\\Local',
    GITHUB_WORKSPACE: 'C:\\Users\\clove\\.codex\\worktrees\\e003-g81-416\\Morrow',
    SystemRoot: 'C:\\Windows',
    MORROW_PWSH_PATH: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    ...overrides,
  };
}

function profilePreflightValue({ env, plan, pin, overrides = {} }) {
  const roaming = env.APPDATA;
  const local = env.LOCALAPPDATA;
  const base = {
    schema: 'morrow.e003.g81.first-launch-profile-preflight.v1',
    runId: env.GITHUB_RUN_ID,
    observedAtUtc: new Date().toISOString(),
    sid: 'S-1-5-21-1111111111-2222222222-3333333333-1001',
    knownFolders: { roaming, local },
    environmentFoldersMatchKnownFolders: true,
    profilePaths: {
      candidateKnownFolder: path.win32.join(roaming, pin.candidate.application.identifier, pin.candidate.application.appDataLabel),
      candidateConfigFallbackFolder: path.win32.join(roaming, pin.candidate.application.appDataLabel),
      stableKnownFolder: path.win32.join(roaming, 'Morrow'),
      stableTauriFallbackKnownFolder: path.win32.join(roaming, 'app.morrow.desktop'),
      candidateIsolatedOverride: plan.candidateDataRoot,
      candidateIsolatedConfigFallback: plan.candidateConfigFallbackRoot,
      stableIsolatedOverride: plan.stableDataRoot,
      stableTauriFallbackIsolatedOverride: plan.stableTauriFallbackRoot,
      candidateRoamingIdentifierRoot: path.win32.join(roaming, pin.candidate.application.identifier),
      candidateIsolatedRoamingIdentifierRoot: path.win32.join(plan.appDataRoot, pin.candidate.application.identifier),
      candidateLocalKnownRoot: path.win32.join(local, pin.candidate.application.identifier),
      candidateLocalIsolatedRoot: path.win32.join(plan.localDataRoot, pin.candidate.application.identifier),
      stableLocalKnownRoot: path.win32.join(local, 'app.morrow.desktop'),
      stableLocalIsolatedRoot: path.win32.join(plan.localDataRoot, 'app.morrow.desktop'),
      webView2UserDataFolder: plan.webViewProfileRoot,
    },
    absentBeforeSpawn: {
      candidateKnownFolder: true,
      candidateConfigFallbackFolder: true,
      stableKnownFolder: true,
      stableTauriFallbackKnownFolder: true,
      candidateIsolatedOverride: true,
      candidateIsolatedConfigFallback: true,
      stableIsolatedOverride: true,
      stableTauriFallbackIsolatedOverride: true,
      candidateRoamingIdentifierRoot: true,
      candidateIsolatedRoamingIdentifierRoot: true,
      candidateLocalKnownRoot: true,
      candidateLocalIsolatedRoot: true,
      stableLocalKnownRoot: true,
      stableLocalIsolatedRoot: true,
      webView2UserDataFolder: true,
    },
    noReparseAncestorsBeforeSpawn: true,
  };
  return {
    ...base,
    ...overrides,
    knownFolders: { ...base.knownFolders, ...overrides.knownFolders },
    profilePaths: { ...base.profilePaths, ...overrides.profilePaths },
    absentBeforeSpawn: { ...base.absentBeforeSpawn, ...overrides.absentBeforeSpawn },
  };
}

function profilePreflightFixture(args) {
  const value = profilePreflightValue(args);
  return validateRunnerProfilePreflight(value, { env: args.env, plan: args.plan, pin: args.pin });
}

function approvedPin() {
  const pin = structuredClone(samplePin);
  pin.state = 'approved';
  pin.fixtureOnly = false;
  pin.launchAdapter.state = 'stage-at-run';
  Object.assign(pin.candidate, {
    commit: 'b'.repeat(40),
    tree: 'c'.repeat(40),
    runId: '69999999999',
    windowsJobId: 14999999999,
    artifactId: '16999999999',
    artifactName: 'morrow-candidate-windows-x64-69999999999',
    artifactDigest: `sha256:${'d'.repeat(64)}`,
    artifactExpiresAtUtc: '2027-01-01T00:00:00Z',
    manifestSha256: 'e'.repeat(64),
    installerSha256: 'f'.repeat(64),
    executableSha256: '1'.repeat(64),
  });
  return pin;
}

async function withSyntheticWebDriver(run, {
  preferences = null,
  currentUrl = 'http://tauri.localhost/index.html',
  dataPath = 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\protected\\profile\\Roaming\\app.morrow.desktop.candidate\\Morrow Candidate',
} = {}) {
  const calls = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const body = rawBody ? JSON.parse(rawBody) : undefined;
    calls.push({ method: request.method, url: request.url, body, remoteAddress: request.socket.remoteAddress });
    const send = (value, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ value }));
    };
    if (request.url === '/status') send({ ready: true, message: 'synthetic loopback server' });
    else if (request.url === '/session' && request.method === 'POST') send({ sessionId: `session-${calls.filter((call) => call.url === '/session').length}` });
    else if (request.url.endsWith('/title')) send('Morrow');
    else if (request.url.endsWith('/url')) send(currentUrl);
    else if (request.url.endsWith('/screenshot')) send(pngBytes.toString('base64'));
    else if (request.url.endsWith('/execute/sync')) send(body?.script?.includes('__MORROW_INFO__') ? dataPath : preferences);
    else if (request.url.endsWith('/elements')) {
      const selector = body?.value;
      const count = selector === '.vault-chooser' || selector === '.vault-chooser h1' ? 1 : selector === '.vault-actions button' ? 2 : 0;
      send(Array.from({ length: count }, (_unused, index) => ({ 'element-6066-11e4-a52e-4f735466cecf': `e-${index}` })));
    } else if (request.url.endsWith('/text')) send('Where should your notes live?');
    else send(null);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    await run(server.address().port, calls);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test('Stage-based launch plan isolates both profiles and leaves vault metadata empty', () => {
  const pin = approvedPin();
  const env = runnerEnv();
  const plan = buildIsolatedLaunchPlan({
    env,
    pin,
    stageRoot: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\stage',
    runRoot: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\protected',
    evidenceRoot: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\protected\\evidence',
  });
  assert.equal(plan.candidateExecutable, 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\stage\\candidate\\morrow.exe');
  assert.equal(plan.edgeDriverExecutable, 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\stage\\drivers\\msedgedriver.exe');
  assert.equal(plan.webViewProfileRoot.endsWith('profile\\webview2-user-data'), true);
  assert.equal(plan.vaultListPath.endsWith('profile\\Roaming\\app.morrow.desktop.candidate\\Morrow Candidate\\vaults.json'), true);
  assert.equal(plan.candidateConfigFallbackVaultListPath.endsWith('profile\\Roaming\\Morrow Candidate\\vaults.json'), true);
  assert.equal(plan.stableDataRoot.endsWith('profile\\Roaming\\Morrow'), true);
  assert.equal(plan.noPreseededVaultMetadata, true);
  const preflight = profilePreflightFixture({ env, plan, pin });
  assert.equal(preflight.sid.startsWith('S-1-5-21-'), true);
  assert.equal(preflight.absentBeforeSpawn, true);
  assert.equal(preflight.isolatedCandidateDataPath, plan.candidateDataRoot);
  assert.deepEqual(preflight.candidateLocalProfilePaths, [
    path.win32.join(env.LOCALAPPDATA, pin.candidate.application.identifier),
    path.win32.join(plan.localDataRoot, pin.candidate.application.identifier),
  ]);
  assert.deepEqual(preflight.stableLocalProfilePaths, [
    path.win32.join(env.LOCALAPPDATA, 'app.morrow.desktop'),
    path.win32.join(plan.localDataRoot, 'app.morrow.desktop'),
  ]);
  assert.deepEqual(preflight.candidateRoamingIdentifierPaths, [
    path.win32.join(env.APPDATA, pin.candidate.application.identifier),
    path.win32.join(plan.appDataRoot, pin.candidate.application.identifier),
  ]);
  assert.equal(classifyObservedMorrowDataPath(plan.candidateDataRoot, preflight).role, 'candidate');
  assert.equal(classifyObservedMorrowDataPath(plan.candidateConfigFallbackRoot, preflight).role, 'candidate');
  assert.equal(classifyObservedMorrowDataPath(plan.stableDataRoot, preflight).role, 'stable');
  assert.equal(classifyObservedMorrowDataPath(plan.stableTauriFallbackRoot, preflight).role, 'stable');
  assert.equal(preflight.stableDataPaths[0], path.win32.join(env.APPDATA, 'Morrow'));
  const child = buildIsolatedChildEnvironment({ env, plan });
  assert.equal(child.APPDATA, plan.appDataRoot);
  assert.equal(child.LOCALAPPDATA, plan.localDataRoot);
  assert.equal(child.WEBVIEW2_USER_DATA_FOLDER, plan.webViewProfileRoot);
  assert.equal('GITHUB_TOKEN' in child, false);
  assert.equal('GH_TOKEN' in child, false);
  assert.equal('MORROW_USER_DATA' in child, false);
  assert.equal('GITHUB_RUN_ID' in child, false);
});

test('profile preflight requires fresh candidate local, stable local, and roaming identifier roots', () => {
  const env = runnerEnv();
  const pin = approvedPin();
  const plan = buildIsolatedLaunchPlan({
    env,
    pin,
    stageRoot: path.win32.join(env.RUNNER_TEMP, 'stage-profile-proof'),
    runRoot: path.win32.join(env.RUNNER_TEMP, 'protected-profile-proof'),
    evidenceRoot: path.win32.join(env.RUNNER_TEMP, 'protected-profile-proof', 'evidence'),
  });
  const requiredProofs = [
    'candidateRoamingIdentifierRoot',
    'candidateIsolatedRoamingIdentifierRoot',
    'candidateLocalKnownRoot',
    'candidateLocalIsolatedRoot',
    'stableLocalKnownRoot',
    'stableLocalIsolatedRoot',
  ];
  for (const name of requiredProofs) {
    assert.throws(() => profilePreflightFixture({ env, plan, pin, overrides: { absentBeforeSpawn: { [name]: false } } }), /not confirmed absent/);
    assert.throws(() => profilePreflightFixture({ env, plan, pin, overrides: { profilePaths: { [name]: path.win32.join(env.RUNNER_TEMP, 'wrong-profile') } } }), /path differs from the checked plan/);
  }
});

test('protected cleanup removes only the preflighted candidate local root', async (t) => {
  const unique = `local-cleanup-${process.pid}-${Date.now()}`;
  const fakeKnownRoaming = path.win32.join(scratch, `${unique}-roaming`);
  const fakeKnownLocal = path.win32.join(scratch, `${unique}-local`);
  const env = runnerEnv({ APPDATA: fakeKnownRoaming, LOCALAPPDATA: fakeKnownLocal });
  const pin = approvedPin();
  const runRoot = path.win32.join(env.RUNNER_TEMP, `protected-${unique}`);
  const plan = buildIsolatedLaunchPlan({
    env,
    pin,
    stageRoot: path.win32.join(env.RUNNER_TEMP, `stage-${unique}`),
    runRoot,
    evidenceRoot: path.win32.join(runRoot, 'evidence'),
  });
  const rawPreflight = profilePreflightValue({ env, plan, pin });
  const validatedPreflight = validateRunnerProfilePreflight(rawPreflight, { env, plan, pin });
  const preflightPath = path.win32.join(runRoot, 'evidence', 'runner-profile-preflight.json');
  const receiptPath = path.win32.join(runRoot, 'receipt.json');
  const candidateLocalRoot = rawPreflight.profilePaths.candidateLocalKnownRoot;
  const stableLocalRoot = rawPreflight.profilePaths.stableLocalKnownRoot;
  t.after(async () => {
    await rm(runRoot, { recursive: true, force: true });
    await rm(fakeKnownRoaming, { recursive: true, force: true });
    await rm(fakeKnownLocal, { recursive: true, force: true });
  });
  await mkdir(path.dirname(preflightPath), { recursive: true });
  await mkdir(candidateLocalRoot, { recursive: true });
  await writeFile(path.win32.join(candidateLocalRoot, 'EBWebView-marker.txt'), 'synthetic local profile', 'utf8');
  await mkdir(stableLocalRoot, { recursive: true });
  await writeFile(path.win32.join(stableLocalRoot, 'keep.txt'), 'stable data must remain', 'utf8');

  const writeProofAndReceipt = async (raw) => {
    const bytes = Buffer.from(`${JSON.stringify(raw, null, 2)}\n`, 'utf8');
    await writeFile(preflightPath, bytes, 'utf8');
    await writeFile(receiptPath, `${JSON.stringify({
      schema: 'morrow.e003.g81.first-launch-webdriver-receipt.v1',
      status: 'partial-empty-first-open-and-empty-reopen',
      runId: env.GITHUB_RUN_ID,
      profilePreflightPath: 'evidence/runner-profile-preflight.json',
      profilePreflightSha256: sha256(bytes),
      profilePreflight: validatedPreflight,
      candidateApplicationIdentifier: pin.candidate.application.identifier,
      candidateAppDataLabel: pin.candidate.application.appDataLabel,
      firstOpen: { dataPath: plan.candidateDataRoot },
      reopen: { dataPath: plan.candidateDataRoot },
    }, null, 2)}\n`, 'utf8');
  };

  const wrongPreflight = {
    ...rawPreflight,
    profilePaths: { ...rawPreflight.profilePaths, candidateLocalKnownRoot: path.win32.join(fakeKnownLocal, 'wrong-candidate') },
  };
  await writeProofAndReceipt(wrongPreflight);
  await assert.rejects(cleanupProtectedProfiles({ env, runRoot, receiptPath }), /unbound or unproven local\/identifier path/);
  assert.equal(await (async () => { try { await readFile(path.win32.join(candidateLocalRoot, 'EBWebView-marker.txt')); return true; } catch { return false; } })(), true);

  await writeProofAndReceipt(rawPreflight);
  const result = await cleanupProtectedProfiles({ env, runRoot, receiptPath });
  assert.ok(result.cleaned.includes('candidate-local-profile-roots'));
  await assert.rejects(readFile(path.win32.join(candidateLocalRoot, 'EBWebView-marker.txt')), { code: 'ENOENT' });
  assert.equal(await readFile(path.win32.join(stableLocalRoot, 'keep.txt'), 'utf8'), 'stable data must remain');
});

test('Node passes backend absence to the real PowerShell switch ABI without string booleans', async (t) => {
  const fixtureRoot = await mkdtemp(path.join(scratch, 'morrow-e003-416-pwsh-abi-'));
  t.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  const fixturePath = path.join(fixtureRoot, 'observe-abi-fixture.ps1');
  await writeFile(fixturePath, "param([switch] $BackendWasAbsentBeforeSpawn)\n[pscustomobject]@{ present = $PSBoundParameters.ContainsKey('BackendWasAbsentBeforeSpawn'); value = [bool]$BackendWasAbsentBeforeSpawn } | ConvertTo-Json -Compress\n", 'utf8');
  const observerSource = await readFile('scripts/pilot/windows-first-launch-2.3-observe.ps1', 'utf8');
  const adapterSource = await readFile('scripts/pilot/windows-first-launch-2.3-webdriver.mjs', 'utf8');
  assert.ok(observerSource.includes('[Parameter()][switch] $BackendWasAbsentBeforeSpawn'));
  assert.ok(adapterSource.includes('...backendWasAbsentSwitchArguments(plan.backendWasAbsentBeforeSpawn ?? false)'));
  assert.equal(adapterSource.includes('String(plan.backendWasAbsentBeforeSpawn ?? false)'), false);
  assert.deepEqual(backendWasAbsentSwitchArguments(false), []);
  assert.deepEqual(backendWasAbsentSwitchArguments(true), ['-BackendWasAbsentBeforeSpawn']);
  assert.throws(() => backendWasAbsentSwitchArguments('false'), /must be a boolean/);

  for (const [flag, expected] of [[false, { present: false, value: false }], [true, { present: true, value: true }]]) {
    const result = spawnSync(process.env.MORROW_PWSH_TEST_PATH || 'pwsh.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-File', fixturePath,
      ...backendWasAbsentSwitchArguments(flag),
    ], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.trim()), expected);
  }
});

test('vault metadata check reads the observed candidate dataPath instead of the planned path', async (t) => {
  const env = runnerEnv();
  const pin = approvedPin();
  const unique = `vault-path-${process.pid}-${Date.now()}`;
  const runRoot = path.win32.join(env.RUNNER_TEMP, `protected-${unique}`);
  const stageRoot = path.win32.join(env.RUNNER_TEMP, `stage-${unique}`);
  const plan = buildIsolatedLaunchPlan({
    env,
    pin,
    stageRoot,
    runRoot,
    evidenceRoot: path.win32.join(runRoot, 'evidence'),
  });
  const profilePreflight = profilePreflightFixture({ env, plan, pin });
  const observedDataPath = profilePreflight.isolatedCandidateConfigFallbackDataPath;
  const observedVaultList = path.win32.join(observedDataPath, 'vaults.json');
  t.after(() => rm(runRoot, { recursive: true, force: true }));
  await mkdir(observedDataPath, { recursive: true });
  await writeFile(observedVaultList, JSON.stringify({ current: 'D:\\FixtureVault', recent: ['D:\\FixtureVault'] }), 'utf8');
  assert.notEqual(observedVaultList.toLowerCase(), plan.vaultListPath.toLowerCase());
  const adapterSource = await readFile('scripts/pilot/windows-first-launch-2.3-webdriver.mjs', 'utf8');
  assert.ok(adapterSource.includes('verifyEmptyObservedVaultList(uiResult.firstOpen.dataPath, profilePreflight)'));
  assert.equal(adapterSource.includes('pathExists(plan.vaultListPath)'), false);
  await assert.rejects(verifyEmptyObservedVaultList(observedDataPath, profilePreflight), /empty candidate vault list at the observed dataPath/);
});

test('W3C empty first-open and reopen adapter uses only localhost and never selects the native folder picker', async (t) => {
  const evidenceRoot = await import('node:fs/promises').then(({ mkdtemp }) => mkdtemp(path.join(scratch, 'morrow-e003-416-webdriver-')));
  t.after(() => rm(evidenceRoot, { recursive: true, force: true }));
  const pin = approvedPin();
  const env = runnerEnv();
  const plan = {
    appDataRoot: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\protected\\profile\\Roaming',
    localDataRoot: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\protected\\profile\\Local',
    candidateDataRoot: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\protected\\profile\\Roaming\\app.morrow.desktop.candidate\\Morrow Candidate',
    candidateConfigFallbackRoot: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\protected\\profile\\Roaming\\Morrow Candidate',
    stableDataRoot: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\protected\\profile\\Roaming\\Morrow',
    stableTauriFallbackRoot: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\protected\\profile\\Roaming\\app.morrow.desktop',
    webViewProfileRoot: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\protected\\profile\\webview2-user-data',
  };
  const profilePreflight = profilePreflightFixture({ env, plan, pin });
  await withSyntheticWebDriver(async (port, calls) => {
    const result = await runFirstOpenAndReopenUi({
      driverFactory: (driverPort) => new WebDriver(driverPort),
      binary: 'D:\\stage\\candidate\\morrow.exe',
      evidenceRoot,
      port,
      wait: async () => {},
      profilePreflight,
    });
    assert.equal(result.firstOpen.screen, 'empty-vault-chooser');
    assert.equal(result.firstOpen.title, 'Morrow');
    assert.equal(result.firstOpen.urlOrigin, 'http://tauri.localhost');
    assert.equal(result.firstOpen.dataPath, profilePreflight.knownCandidateDataPath);
    assert.equal(result.reopen.recentVaults, 0);
    assert.equal(result.fixtureOpened, false);
    assert.equal(result.acceptanceComplete, false);
    assert.equal(result.manualPending.length, 2);
    assert.ok(calls.every((call) => call.remoteAddress === '127.0.0.1'));
    assert.ok(calls.some((call) => call.url === '/session/session-1'));
    assert.equal(calls.some((call) => call.method === 'POST' && call.url.includes('/element/')), false);
    assert.ok(calls.every((call) => !call.url.includes('clipboard')));
    assert.ok(calls.every((call) => !call.url.includes('window') || call.url.endsWith('/url')));
  }, { dataPath: profilePreflight.knownCandidateDataPath });
  assert.deepEqual(await readFile(path.join(evidenceRoot, 'first-open-empty-chooser.png')), pngBytes);
  assert.deepEqual(await readFile(path.join(evidenceRoot, 'reopen-empty-chooser.png')), pngBytes);
});

test('Known Folder and Tauri dataPath discrepancies fail closed', async (t) => {
  const env = runnerEnv();
  const pin = approvedPin();
  const plan = {
    appDataRoot: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\protected\\profile\\Roaming',
    localDataRoot: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\protected\\profile\\Local',
    candidateDataRoot: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\protected\\profile\\Roaming\\app.morrow.desktop.candidate\\Morrow Candidate',
    candidateConfigFallbackRoot: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\protected\\profile\\Roaming\\Morrow Candidate',
    stableDataRoot: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\protected\\profile\\Roaming\\Morrow',
    stableTauriFallbackRoot: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\protected\\profile\\Roaming\\app.morrow.desktop',
    webViewProfileRoot: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\protected\\profile\\webview2-user-data',
  };
  assert.throws(() => profilePreflightFixture({ env, plan, pin, overrides: { knownFolders: { roaming: 'C:\\not-the-known-folder', local: env.LOCALAPPDATA } } }), /disagree|path differs/);
  assert.throws(() => profilePreflightFixture({ env, plan, pin, overrides: { absentBeforeSpawn: { candidateKnownFolder: true, stableKnownFolder: false, candidateIsolatedOverride: true, stableIsolatedOverride: true, webView2UserDataFolder: true } } }), /not confirmed absent/);

  const profilePreflight = profilePreflightFixture({ env, plan, pin });
  assert.equal(classifyObservedMorrowDataPath(env.APPDATA + '\\\\app.morrow.desktop.candidate\\Morrow Candidate', profilePreflight).role, 'candidate');
  const evidenceRoot = await import('node:fs/promises').then(({ mkdtemp }) => mkdtemp(path.join(scratch, 'morrow-e003-416-webdriver-path-mismatch-')));
  t.after(() => rm(evidenceRoot, { recursive: true, force: true }));
  await withSyntheticWebDriver(async (port) => {
    await assert.rejects(runFirstOpenAndReopenUi({
      driverFactory: (driverPort) => new WebDriver(driverPort),
      binary: 'D:\\stage\\candidate\\morrow.exe',
      evidenceRoot,
      port,
      wait: async () => {},
      profilePreflight,
    }), /fresh candidate profile confirmed before spawn/);
  }, { dataPath: 'C:\\Users\\runneradmin\\AppData\\Roaming\\Morrow' });
});

test('Morrow WebDriver origin requires the parsed pinned origin and rejects lookalikes', () => {
  const candidateCommit = 'b'.repeat(40);
  const sourceBytes = JSON.stringify({ app: { windows: [{ useHttpsScheme: true }] } });
  const sourcePin = {
    commit: candidateCommit,
    path: 'src-tauri/tauri.conf.json',
    bytes: sourceBytes,
    sha256: sha256(Buffer.from(sourceBytes, 'utf8')),
  };
  assert.equal(validateLocalMorrowOrigin('http://tauri.localhost/index.html'), 'http://tauri.localhost');
  assert.equal(validateLocalMorrowOrigin('https://tauri.localhost/index.html', { sourcePin, candidateCommit }), 'https://tauri.localhost');
  for (const url of [
    'tauri://localhost/index.html',
    'http://tauri.localhost.evil.test/index.html',
    'http://user@tauri.localhost/index.html',
    'http://tauri.localhost:4444/index.html',
    'http://tauri.localhost:80/index.html',
    'https://tauri.localhost/index.html',
    'http:\\\\tauri.localhost\\index.html',
  ]) assert.throws(() => validateLocalMorrowOrigin(url), /Morrow application URL|exact pinned Morrow origin/);
  assert.throws(() => validateLocalMorrowOrigin('https://tauri.localhost/index.html'), /exact pinned Morrow origin/);
  assert.throws(() => validateLocalMorrowOrigin('https://tauri.localhost/index.html', {
    sourcePin: { ...sourcePin, bytes: JSON.stringify({ app: { windows: [{ useHttpsScheme: 'true' }] } }) }, candidateCommit,
  }), /SHA-256|malformed/);
  assert.throws(() => validateLocalMorrowOrigin('https://tauri.localhost/index.html', { sourcePin, candidateCommit: 'a'.repeat(40) }), /not bound/);
});

test('existing localStorage/preferences fails closed before recording first-open evidence', async (t) => {
  const evidenceRoot = await import('node:fs/promises').then(({ mkdtemp }) => mkdtemp(path.join(scratch, 'morrow-e003-416-webdriver-prefilled-')));
  t.after(() => rm(evidenceRoot, { recursive: true, force: true }));
  await withSyntheticWebDriver(async (port) => {
    await assert.rejects(
      runFirstOpenAndReopenUi({ driverFactory: () => new WebDriver(port), binary: 'D:\\stage\\morrow.exe', evidenceRoot, wait: async () => {} }),
      /contains preferences/,
    );
  }, { preferences: '{}' });
});

test('known sample cannot reach launch or spawn even when a process stub is supplied', async () => {
  let processStarts = 0;
  await assert.rejects(
    runProtectedFirstLaunch({
      env: runnerEnv(),
      pin: samplePin,
      binding: {},
      stageRoot: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\stage',
      runRoot: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\protected',
      evidenceRoot: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\protected\\evidence',
      receiptPath: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp\\protected\\receipt.json',
      spawnImpl: () => { processStarts += 1; throw new Error('no process expected'); },
    }),
    /sample and cannot authorize execution/,
  );
  assert.equal(processStarts, 0);
});
