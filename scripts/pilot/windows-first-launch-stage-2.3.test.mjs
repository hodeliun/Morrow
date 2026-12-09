import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  RUNTIME_STAGE,
  RuntimeStageError,
  extractEdgeDriverZip,
  observeWebView2Runtime,
  parseEdgeDriverCatalog,
  stageWindowsRuntime,
  validateRuntimeStage,
  validateRuntimeStageBundle,
} from './windows-first-launch-stage-2.3.mjs';
import { validateProtectedRuntimeStage } from './windows-first-launch-2.3.mjs';
import { sha256 } from './windows-run-gate.mjs';

const now = Date.parse('2026-12-08T12:00:00.000Z');
const runtimeVersion = '134.0.2.25';
const registryPaths = {
  LocalMachine: `HKLM64\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}`,
  CurrentUser: `HKCU64\\Software\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}`,
};
const scratch = process.env.MORROW_TEST_SCRATCH || os.tmpdir();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function fakePe64(marker = 'fake-executable') {
  const bytes = Buffer.alloc(256);
  bytes.write('MZ', 0, 'ascii');
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.write('PE\0\0', 0x80, 'ascii');
  bytes.writeUInt16LE(0x8664, 0x84);
  bytes.write(marker, 0x90, 'ascii');
  return bytes;
}

function zipStored(files) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  for (const [name, value] of files) {
    const nameBytes = Buffer.from(name, 'utf8');
    const contents = Buffer.from(value);
    const crc = crc32(contents);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(contents.length, 18);
    local.writeUInt32LE(contents.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, contents);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(contents.length, 20);
    central.writeUInt32LE(contents.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(0x81a40000, 38);
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, nameBytes);
    localOffset += local.length + nameBytes.length + contents.length;
  }
  const central = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localParts, central, end]);
}

function makeApprovedPin({ installerBytes, executableBytes } = {}) {
  const installer = installerBytes ?? Buffer.from('synthetic-installer-bytes');
  const executable = executableBytes ?? fakePe64('morrow candidate synthetic');
  return {
    state: 'approved',
    fixtureOnly: false,
    candidate: {
      repository: 'hodeliun/Morrow',
      ref: 'e003/candidate-installers',
      commit: 'b'.repeat(40),
      tree: 'c'.repeat(40),
      runId: '69999999999',
      runAttempt: '1',
      windowsJobId: 14999999999,
      artifactId: '16999999999',
      artifactName: 'morrow-candidate-windows-x64-69999999999',
      artifactDigest: `sha256:${'d'.repeat(64)}`,
      artifactSizeBytes: 12_345,
      artifactExpiresAtUtc: '2027-01-01T00:00:00Z',
      manifestPath: 'CANDIDATE-MANIFEST.json',
      manifestSha256: 'e'.repeat(64),
      installerPath: 'Installers/Morrow Candidate_2.3.0_x64-setup.exe',
      installerSizeBytes: installer.length,
      installerSha256: sha256(installer),
      executablePath: 'morrow.exe',
      executableSizeBytes: executable.length,
      executableSha256: sha256(executable),
      executableHashEvidence: 'synthetic fixture bytes',
      application: {
        version: '2.3.0',
        productName: 'Morrow Candidate',
        identifier: 'app.morrow.desktop.candidate',
        automaticUpdates: 'disabled',
        appDataLabel: 'Morrow Candidate',
        keyringService: 'Morrow Candidate',
      },
    },
    runnerBaseline: { ref: 'codex/e003-g07-windows-runtime', sha: 'e935d98244ea7d80868f65db6969d9decfac7b20' },
    requiredEnvironment: 'morrow-e003-windows-pilot',
    launchAdapter: {
      state: 'stage-at-run',
      tauriDriverVersion: '2.1.0',
      tauriDriverSha256: null,
      webView2RuntimeVersion: null,
      edgeDriverVersion: null,
      edgeDriverArchiveSha256: null,
      edgeDriverExecutableSha256: null,
    },
  };
}

function runnerContext() {
  return {
    repository: 'hodeliun/Morrow',
    ref: 'refs/heads/codex/e003-g07-windows-runtime',
    runId: '9988776655',
    runAttempt: '1',
    sourceSha: '1'.repeat(40),
    sourceTree: '2'.repeat(40),
    workflowRef: 'hodeliun/Morrow/.github/workflows/pilot-windows-first-launch-2.3.yml@refs/heads/codex/e003-g07-windows-runtime',
  };
}

function buildCatalog(archiveLength) {
  return Buffer.from(JSON.stringify({
    generatedAt: '2026-12-08T11:00:00.0000000+00:00',
    items: [
      { name: '134.0.2.20/edgedriver_win64.zip', isDirectory: false, contentLength: archiveLength, lastModified: '2026-12-08T10:30:00.0000000Z' },
      { name: '134.0.2.25/edgedriver_win64.zip', isDirectory: false, contentLength: archiveLength, lastModified: '2026-12-08T10:45:00.0000000+00:00' },
      { name: '134.0.2.26/edgedriver_win32.zip', isDirectory: false, contentLength: archiveLength, lastModified: '2026-12-08T10:45:00.0000000Z' },
      { name: 'listing.json', isDirectory: false, contentLength: 1, lastModified: '2026-12-08T10:00:00.0000000Z' },
    ],
  }));
}

function fakeWebView2Reader() {
  return ({ hive, registryPath }) => ({
    present: true,
    value: runtimeVersion,
    kind: 'REG_SZ',
    registryPath: registryPaths[hive],
  });
}

test('observes identical WebView2 versions only from the two approved Registry64 locations', () => {
  const observation = observeWebView2Runtime(fakeWebView2Reader());
  assert.equal(observation.version, runtimeVersion);
  assert.equal(observation.sources.length, 2);
  assert.ok(observation.sources.every((source) => source.registryPath in Object.fromEntries(Object.values(registryPaths).map((key) => [key, true]))));
  assert.throws(
    () => observeWebView2Runtime((location) => ({ ...fakeWebView2Reader()(location), value: location.hive === 'LocalMachine' ? runtimeVersion : '135.0.2.25' })),
    /disagree/,
  );
  assert.throws(() => observeWebView2Runtime(() => ({ present: false })), /not found/);
});

test('pairs the highest official x64 EdgeDriver with the first three WebView2 components', () => {
  const archive = zipStored([['msedgedriver.exe', fakePe64('edge driver synthetic')]]);
  const selection = parseEdgeDriverCatalog(buildCatalog(archive.length), runtimeVersion, { now });
  assert.equal(selection.version, '134.0.2.25');
  assert.equal(selection.compatibleFirstThreeComponents, '134.0.2');
  assert.equal(selection.downloadUrl, 'https://msedgedriver.microsoft.com/134.0.2.25/edgedriver_win64.zip');
  assert.throws(() => parseEdgeDriverCatalog(buildCatalog(archive.length), '134.0.3.25', { now }), /no x64 driver matching/);
});

test('extracts fake PE bytes in memory and rejects traversal, symlink and extra executable entries', () => {
  const executable = fakePe64('fake edge x64');
  const archive = zipStored([['LICENSE', Buffer.from('synthetic license')], ['msedgedriver.exe', executable]]);
  const result = extractEdgeDriverZip(archive);
  assert.equal(result.driverSha256, sha256(executable));
  assert.equal(result.files.length, 2);
  const officialLayout = extractEdgeDriverZip(zipStored([
    ['Driver_Notes/', Buffer.alloc(0)],
    ['Driver_Notes/credits.html', Buffer.from('synthetic credits')],
    ['Driver_Notes/EULA', Buffer.from('synthetic EULA')],
    ['Driver_Notes/LICENSE', Buffer.from('synthetic license')],
    ['msedgedriver.exe', executable],
  ]));
  assert.equal(officialLayout.driverSha256, sha256(executable));
  assert.equal(officialLayout.files.length, 4);
  assert.throws(() => extractEdgeDriverZip(zipStored([['../msedgedriver.exe', executable]])), /unsafe entry path/);
  assert.throws(() => extractEdgeDriverZip(zipStored([['msedgedriver.exe', executable], ['extra.exe', executable]])), /no other executables/);
  assert.throws(() => extractEdgeDriverZip(zipStored([['msedgedriver.exe', executable], ['Driver_Notes/unexpected.txt', Buffer.from('x')]])), /unrecognized nested files/);
  assert.throws(() => extractEdgeDriverZip(zipStored([['msedgedriver.exe', Buffer.from('not a PE')]])), /not a PE/);
});

test('refuses the empty production pin before registry, network or Cargo staging', async () => {
  let calls = 0;
  const pin = {
    ...makeApprovedPin(), state: 'not-pinned', fixtureOnly: false, candidate: null, launchAdapter: null,
  };
  await assert.rejects(
    stageWindowsRuntime({
      pin,
      env: {},
      artifactRoot: 'D:\\stage\\artifact',
      executablePath: 'D:\\stage\\morrow.exe',
      executableRoot: 'D:\\stage\\extract',
      stageRoot: 'D:\\stage\\out',
      registryReader: () => { calls += 1; return { present: false }; },
      fetchImpl: async () => { calls += 1; throw new Error('network was not expected'); },
      tauriDriverInstaller: async () => { calls += 1; throw new Error('cargo was not expected'); },
    }),
    /No reviewed production 2.3 candidate is pinned/,
  );
  assert.equal(calls, 0);
});

test('Stage uses only injected registry, catalog, archive, Cargo and version probe fixtures', async (t) => {
  const root = await mkdtemp(path.join(scratch, 'morrow-e003-416-stage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const temp = path.join(root, 'runner-temp');
  const workspace = path.join(root, 'workspace');
  const artifactRoot = path.join(temp, 'candidate-artifact');
  const executableRoot = path.join(temp, 'candidate-extract');
  const stageRoot = path.join(temp, 'runtime-stage');
  await mkdir(temp);
  await mkdir(workspace);
  await mkdir(artifactRoot);
  await mkdir(executableRoot);
  const installer = Buffer.from('synthetic installer bytes');
  const executable = fakePe64('synthetic morrow exe');
  const pin = makeApprovedPin({ installerBytes: installer, executableBytes: executable });
  const appFiles = [
    ['CANDIDATE-MANIFEST.json', Buffer.from('synthetic manifest fixture')],
    [pin.candidate.installerPath, installer],
    ['DemoVault/Project.md', Buffer.from('# Sample project\n')],
    ['DemoVault/Tasks.md', Buffer.from('# Tasks\n')],
    ['DemoVault/Welcome.md', Buffer.from('# Welcome\n')],
    ['README-CANDIDATE.md', Buffer.from('candidate fixture')],
  ];
  for (const [relative, bytes] of appFiles) {
    const target = path.join(artifactRoot, ...relative.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }
  await writeFile(path.join(executableRoot, 'morrow.exe'), executable);
  const zip = zipStored([['msedgedriver.exe', fakePe64('synthetic edge driver')] ]);
  const catalog = buildCatalog(zip.length);
  const requestUrls = [];
  const fetchImpl = async (url, options) => {
    requestUrls.push(url);
    assert.equal(options.redirect, 'manual');
    const bytes = url === RUNTIME_STAGE.edgeCatalogUrl ? catalog : zip;
    return {
      status: 200,
      url,
      headers: { get: (name) => name === 'content-type' ? 'application/json' : String(bytes.length) },
      arrayBuffer: async () => bytes,
    };
  };
  const cargoPath = path.win32.join(root, 'fake', 'cargo.exe');
  let cargoToolRoot;
  const processRunner = async (executablePath, args, options) => {
    assert.ok(!executablePath.endsWith('msedgedriver.exe'));
    if (executablePath.endsWith('powershell.exe')) {
      assert.deepEqual(args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command']);
      assert.match(args[4], /FileVersionInfo/);
      assert.equal(options.env.MORROW_FIRST_LAUNCH_EDGE_PE, path.join(stageRoot, 'drivers', 'msedgedriver.exe'));
      return { exitCode: 0, stdout: '134.0.2.25\n', stderr: '' };
    }
    assert.equal(executablePath, cargoPath);
    if (args[0] === '--version') return { exitCode: 0, stdout: 'cargo 1.92.0\n', stderr: '' };
    const toolRoot = path.join(path.dirname(options.cwd), 'tool-stage');
    assert.equal(path.dirname(path.dirname(toolRoot)), temp);
    assert.match(path.basename(path.dirname(toolRoot)), /^morrow-g81-cargo-/);
    assert.notEqual(path.dirname(toolRoot), stageRoot);
    if (args[1] === '--list') {
      assert.deepEqual(args, ['install', '--list', '--root', toolRoot]);
      return { exitCode: 0, stdout: 'tauri-driver v2.1.0:\n', stderr: '' };
    }
    assert.deepEqual(args, ['install', 'tauri-driver', '--version', '2.1.0', '--locked', '--root', toolRoot]);
    cargoToolRoot = toolRoot;
    await mkdir(path.join(toolRoot, 'bin'));
    await writeFile(path.join(toolRoot, 'bin', 'tauri-driver.exe'), fakePe64('synthetic tauri driver'));
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const env = {
    GITHUB_REPOSITORY: 'hodeliun/Morrow',
    GITHUB_REF: 'refs/heads/codex/e003-g07-windows-runtime',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_RUN_ID: '9988776655',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_SHA: runnerContext().sourceSha,
    GITHUB_WORKFLOW_REF: runnerContext().workflowRef,
    RUNNER_OS: 'Windows',
    RUNNER_ARCH: 'X64',
    RUNNER_TEMP: temp,
    GITHUB_WORKSPACE: workspace,
    GATE_RUNNER_SOURCE_TREE: runnerContext().sourceTree,
  };
  const runtime = await stageWindowsRuntime({
    pin,
    env,
    artifactRoot,
    executablePath: path.join(executableRoot, 'morrow.exe'),
    executableRoot,
    stageRoot,
    registryReader: fakeWebView2Reader(),
    fetchImpl,
    processRunner,
    cargoPath,
    now,
  });
  assert.equal(runtime.stage.state, 'staged-not-launched');
  assert.deepEqual(runtime.stage.noLaunch, { appLaunched: false, driverServiceStarted: false, guiTested: false });
  assert.equal(runtime.stage.webView2.version, runtimeVersion);
  assert.equal(runtime.stage.drivers.tauriDriver.sha256, sha256(fakePe64('synthetic tauri driver')));
  assert.deepEqual(await readFile(path.join(cargoToolRoot, 'bin', 'tauri-driver.exe')), fakePe64('synthetic tauri driver'));
  assert.ok(runtime.stage.files.every((entry) => !entry.path.includes('cargo-') && !entry.path.includes('tool-stage')));
  assert.equal(runtime.stage.drivers.edgeDriver.executableSha256, sha256(fakePe64('synthetic edge driver')));
  assert.equal(runtime.stage.fixture.opened, false);
  assert.equal(requestUrls.length, 2);
  assert.deepEqual(await validateRuntimeStageBundle(stageRoot, runtime.stage, { pin, runner: runnerContext(), now }), {
    fileCount: runtime.stage.files.length,
    fixtureTreeSha256: runtime.stage.fixture.treeSha256,
  });
  const context = {
    repository: env.GITHUB_REPOSITORY,
    ref: env.GITHUB_REF,
    runId: env.GITHUB_RUN_ID,
    runAttempt: env.GITHUB_RUN_ATTEMPT,
    sourceSha: env.GITHUB_SHA,
    workflowRef: env.GITHUB_WORKFLOW_REF,
  };
  const summary = {
    status: 'staged-not-launched',
    manifestSha256: runtime.stageSha256,
    webView2RuntimeVersion: runtime.stage.webView2.version,
    tauriDriverVersion: runtime.stage.drivers.tauriDriver.version,
    tauriDriverSha256: runtime.stage.drivers.tauriDriver.sha256,
    edgeDriverVersion: runtime.stage.drivers.edgeDriver.version,
    edgeDriverArchiveSha256: runtime.stage.drivers.edgeDriver.archiveSha256,
    edgeDriverExecutableSha256: runtime.stage.drivers.edgeDriver.executableSha256,
  };
  const validated = await validateProtectedRuntimeStage({
    env,
    pin,
    context,
    runnerTree: env.GATE_RUNNER_SOURCE_TREE,
    runtimeStageRoot: stageRoot,
    expectedSummary: summary,
    runtimeObserver: () => ({ version: runtimeVersion }),
    now,
  });
  assert.equal(validated.stage.runner.runId, env.GITHUB_RUN_ID);
  await assert.rejects(
    validateProtectedRuntimeStage({
      env,
      pin,
      context,
      runnerTree: env.GATE_RUNNER_SOURCE_TREE,
      runtimeStageRoot: stageRoot,
      expectedSummary: summary,
      runtimeObserver: () => ({ version: '135.0.2.25' }),
      now,
    }),
    /differs from the pre-approval Stage/,
  );
});

test('Stage manifest rejects a mismatched driver hash or a false service-start claim', () => {
  const pin = makeApprovedPin();
  const stage = minimalStage(pin);
  assert.equal(validateRuntimeStage(stage, { pin, runner: stage.runner, now }), true);
  const mismatch = structuredClone(stage);
  mismatch.drivers.edgeDriver.runtimeVersion = '135.0.2.25';
  assert.throws(() => validateRuntimeStage(mismatch, { pin, runner: stage.runner, now }), /not the official x64 build paired/);
  const started = structuredClone(stage);
  started.drivers.tauriDriver.serviceStarted = true;
  assert.throws(() => validateRuntimeStage(started, { pin, runner: stage.runner, now }), /claims service startup/);
});

function minimalStage(pin) {
  const runner = runnerContext();
  const runtime = {
    version: runtimeVersion,
    observedAtUtc: '2026-12-08T11:00:00.000Z',
    sources: [{ registryPath: registryPaths.LocalMachine, version: runtimeVersion }],
  };
  const edgeVersion = '134.0.2.25';
  const fixtureFiles = [
    { path: 'candidate-artifact/DemoVault/Welcome.md', sizeBytes: 12, sha256: 'a'.repeat(64) },
  ];
  const files = [
    { path: 'candidate-artifact/CANDIDATE-MANIFEST.json', sizeBytes: 12, sha256: 'a'.repeat(64) },
    { path: 'candidate-artifact/Installers/candidate.exe', sizeBytes: 12, sha256: 'b'.repeat(64) },
    ...fixtureFiles,
    { path: 'candidate/morrow.exe', sizeBytes: 256, sha256: pin.candidate.executableSha256 },
    { path: 'drivers/tauri-driver.exe', sizeBytes: 256, sha256: 'c'.repeat(64) },
    { path: 'drivers/edgedriver_win64.zip', sizeBytes: 256, sha256: 'd'.repeat(64) },
    { path: 'drivers/msedgedriver.exe', sizeBytes: 256, sha256: 'e'.repeat(64) },
  ].sort((left, right) => left.path.localeCompare(right.path));
  const edgeArchiveSha = 'd'.repeat(64);
  return {
    schema: RUNTIME_STAGE.schema,
    state: 'staged-not-launched',
    purpose: 'first-windows-launch',
    runner,
    candidate: {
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
    },
    webView2: runtime,
    drivers: {
      tauriDriver: {
        version: '2.1.0',
        source: 'crates.io',
        sourceUrl: RUNTIME_STAGE.cargoSourceUrl,
        downloadUrl: 'https://crates.io/api/v1/crates/tauri-driver/2.1.0/download',
        cargoVersion: 'cargo 1.92.0',
        installCommand: RUNTIME_STAGE.cargoInstallCommand,
        path: 'drivers/tauri-driver.exe',
        sizeBytes: 256,
        sha256: 'c'.repeat(64),
        serviceStarted: false,
      },
      edgeDriver: {
        version: edgeVersion,
        runtimeVersion,
        compatibleFirstThreeComponents: '134.0.2',
        sourcePageUrl: RUNTIME_STAGE.edgeSourcePageUrl,
        sourceCatalogUrl: RUNTIME_STAGE.edgeCatalogUrl,
        downloadUrl: `${RUNTIME_STAGE.edgeRootUrl}/${edgeVersion}/edgedriver_win64.zip`,
        catalogGeneratedAtUtc: '2026-12-08T11:00:00.0000000Z',
        catalogSizeBytes: 256,
        catalogItemCount: 4,
        catalogSha256: 'f'.repeat(64),
        selectedLastModified: '2026-12-08T10:45:00.0000000Z',
        expectedArchiveBytes: 256,
        archivePath: 'drivers/edgedriver_win64.zip',
        archiveSizeBytes: 256,
        archiveSha256: edgeArchiveSha,
        path: 'drivers/msedgedriver.exe',
        executableSizeBytes: 256,
        executableSha256: 'e'.repeat(64),
        versionProbe: `PE FileVersion ${edgeVersion}`,
        versionProbeExitCode: 0,
        serviceStarted: false,
      },
    },
    fixture: {
      path: 'candidate-artifact/DemoVault',
      files: fixtureFiles,
      treeSha256: 'a'.repeat(64),
      opened: false,
    },
    files,
    noLaunch: { appLaunched: false, driverServiceStarted: false, guiTested: false },
    stagedAtUtc: '2026-12-08T11:00:00.000Z',
  };
}

test('RuntimeStageError remains an ordinary validation error for callers', () => {
  assert.ok(new RuntimeStageError('fixture') instanceof Error);
});
