import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  FIRST_LAUNCH_23,
  SOURCE_PATHS,
  createPreparedBinding,
  verifyProtectedBinding,
  validateArtifactAndBuildMetadata,
  validateBindingArtifactMetadata,
  validateCandidateManifest,
  normalizeArtifactDigest,
  validatePin,
  validatePreparedBinding,
  validateRunnerContext,
} from './windows-first-launch-2.3.mjs';
import { hashSourceFiles, sha256 } from './windows-run-gate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDirectory = path.join(here, 'fixtures');
const samplePin = JSON.parse(
  await readFile(path.join(fixtureDirectory, 'windows-first-launch-candidate-2.3.sample.json'), 'utf8'),
);
const manifestBytes = await readFile(path.join(fixtureDirectory, 'candidate-manifest-2.3.sample.json'));
const now = Date.parse('2026-12-08T12:00:00.000Z');
const sampleArtifact = {
  id: 16031393305,
  name: 'morrow-candidate-windows-x64-47753445321',
  expired: false,
  digest: 'sha256:b32e53bf6f51ad682a71c81d19bdb4700f2749846852fcd67e0b21a6ae220d87',
  size_in_bytes: 26040351,
  expires_at: '2026-12-21T05:14:05Z',
  workflow_run: {
    id: 47753445321,
    head_branch: 'e003/candidate-installers',
    head_sha: 'a5df83921623fc446a130bd2851646c0e9b0b83a',
  },
};
const sampleBuildRun = {
  id: 47753445321,
  run_attempt: 1,
  head_branch: 'e003/candidate-installers',
  head_sha: 'a5df83921623fc446a130bd2851646c0e9b0b83a',
  status: 'completed',
  conclusion: 'success',
};

function runnerEnv(overrides = {}) {
  return {
    GITHUB_REPOSITORY: 'hodeliun/Morrow',
    GITHUB_REF: 'refs/heads/codex/e003-g07-windows-runtime',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_WORKFLOW_REF:
      'hodeliun/Morrow/.github/workflows/pilot-windows-first-launch-2.3.yml@refs/heads/codex/e003-g07-windows-runtime',
    GITHUB_WORKFLOW_SHA: '1234567890abcdef1234567890abcdef12345678',
    GITHUB_RUN_ID: '9988776655',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_SHA: '1234567890abcdef1234567890abcdef12345678',
    RUNNER_OS: 'Windows',
    RUNNER_ARCH: 'X64',
    RUNNER_TEMP: 'D:\\Morrow-E003-TestScratch\\416\\runner-temp',
    GITHUB_WORKSPACE: 'C:\\Users\\clove\\.codex\\worktrees\\e003-g81-416\\Morrow',
    ...overrides,
  };
}

function approvedTestPin() {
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

function approvedCandidateArtifact(pin) {
  return {
    ...sampleArtifact,
    id: Number(pin.candidate.artifactId),
    name: pin.candidate.artifactName,
    digest: pin.candidate.artifactDigest,
    size_in_bytes: pin.candidate.artifactSizeBytes,
    expires_at: pin.candidate.artifactExpiresAtUtc,
    workflow_run: {
      id: Number(pin.candidate.runId),
      head_branch: pin.candidate.ref,
      head_sha: pin.candidate.commit,
    },
  };
}

function approvedCandidateRun(pin, overrides = {}) {
  return {
    id: Number(pin.candidate.runId),
    run_attempt: Number(pin.candidate.runAttempt),
    event: 'push',
    head_branch: pin.candidate.ref,
    head_sha: pin.candidate.commit,
    status: 'completed',
    conclusion: 'cancelled',
    path: FIRST_LAUNCH_23.candidateWorkflowPath,
    workflow_id: FIRST_LAUNCH_23.candidateWorkflowId,
    repository: { full_name: pin.candidate.repository },
    head_repository: { full_name: pin.candidate.repository },
    ...overrides,
  };
}

function approvedWindowsX64Job(pin, overrides = {}) {
  const successfulSteps = [
    'Run actions/checkout@v4',
    'Record checked-out candidate source revision',
    'Build candidate desktop installer',
    'Assemble candidate artifact and manifest',
    'Run actions/upload-artifact@v4',
  ].map((name) => ({ name, status: 'completed', conclusion: 'success' }));
  return {
    id: pin.candidate.windowsJobId,
    run_id: Number(pin.candidate.runId),
    run_attempt: Number(pin.candidate.runAttempt),
    head_sha: pin.candidate.commit,
    name: 'build (windows, x64, windows-latest, x86_64-pc-windows-msvc, --target x86_64-pc-windows-msvc, nsis...)',
    status: 'completed',
    conclusion: 'success',
    runner_name: 'GitHub Actions Windows x64 fixture runner',
    labels: ['windows-latest'],
    steps: successfulSteps,
    ...overrides,
  };
}

function sourceHashes() {
  return SOURCE_PATHS.map((filePath) => ({ path: filePath, sha256: 'a'.repeat(64), sizeBytes: 1 }));
}

function verifiedFiles(pin) {
  return {
    manifestSha256: pin.candidate.manifestSha256,
    installerSha256: pin.candidate.installerSha256,
    executableSha256: pin.candidate.executableSha256,
    executablePinSha256: pin.candidate.executableSha256,
    executableVerified: true,
    fileCount: 5,
  };
}

function runtimeStageSummary() {
  return {
    status: 'staged-not-launched',
    manifestSha256: '9'.repeat(64),
    webView2RuntimeVersion: '134.0.2.25',
    tauriDriverVersion: '2.1.0',
    tauriDriverSha256: '8'.repeat(64),
    edgeDriverVersion: '134.0.2.25',
    edgeDriverArchiveSha256: '7'.repeat(64),
    edgeDriverExecutableSha256: '6'.repeat(64),
  };
}

test('accepts the downloaded 2.3 manifest as a sample fixture', () => {
  validatePin(samplePin, { allowSample: true, now });
  const summary = validateCandidateManifest(manifestBytes, samplePin, { now });
  assert.equal(summary.manifestSha256, '5104c1908198ceefc5d2ee9c9a8f1204d5e8089189e759b23cb4c45c31c2a1fe');
  assert.equal(summary.fileCount, 5);
  assert.equal(summary.installer.sha256, samplePin.candidate.installerSha256);
  assert.equal(summary.application.identifier, 'app.morrow.desktop.candidate');
});

test('refuses the a5df839 sample for any execution pin', () => {
  assert.throws(() => validatePin(samplePin, { allowSample: false, now }), /sample and cannot authorize execution/);
  const promoted = structuredClone(samplePin);
  promoted.state = 'approved';
  promoted.fixtureOnly = false;
  promoted.candidate.windowsJobId = 14999999999;
  promoted.launchAdapter.state = 'stage-at-run';
  assert.throws(() => validatePin(promoted, { allowSample: false, now }), /permanently sample-only/);
});

test('refuses an unset pin before network or workflow staging', () => {
  const pin = {
    ...samplePin, state: 'not-pinned', fixtureOnly: false, candidate: null, launchAdapter: null,
  };
  assert.throws(() => validatePin(pin, { allowSample: false, now }), /No reviewed 2.3 candidate is pinned/);
});

test('rejects a version or identity mismatch in the candidate manifest', () => {
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  manifest.application.version = '2.2.0';
  assert.throws(
    () => validateCandidateManifest(Buffer.from(JSON.stringify(manifest)), samplePin, { now }),
    /manifest bytes do not match the pinned SHA-256/,
  );
  const wrongIdentity = structuredClone(samplePin);
  wrongIdentity.candidate.application.identifier = 'app.morrow.desktop';
  assert.throws(() => validatePin(wrongIdentity, { allowSample: true, now }), /not isolated/);
});

test('binds the artifact and successful build metadata to the candidate pins', () => {
  assert.equal(validateArtifactAndBuildMetadata(sampleArtifact, sampleBuildRun, samplePin, { now }), true);
  assert.equal(validateArtifactAndBuildMetadata({ ...sampleArtifact, digest: samplePin.candidate.artifactDigest.slice('sha256:'.length) }, sampleBuildRun, samplePin, { now }), true);
  assert.throws(
    () => validateArtifactAndBuildMetadata({ ...sampleArtifact, digest: `sha256:${'0'.repeat(64)}` }, sampleBuildRun, samplePin, { now }),
    /artifact digest differs from the pin/,
  );
  assert.throws(
    () => validateArtifactAndBuildMetadata(sampleArtifact, { ...sampleBuildRun, run_attempt: 2 }, samplePin, { now }),
    /build run identity or conclusion differs/,
  );
});

test('accepts only the pinned successful Windows x64 package job for an exact candidate attempt', () => {
  const pin = approvedTestPin();
  const artifact = approvedCandidateArtifact(pin);
  const job = approvedWindowsX64Job(pin);

  for (const run of [
    approvedCandidateRun(pin, { status: 'in_progress', conclusion: null }),
    approvedCandidateRun(pin, { status: 'completed', conclusion: 'cancelled' }),
  ]) {
    assert.equal(validateArtifactAndBuildMetadata(artifact, run, pin, { buildJob: job, now }), true);
  }
  assert.throws(
    () => validateArtifactAndBuildMetadata(artifact, approvedCandidateRun(pin), pin, { now }),
    /Windows x64 job metadata is required/,
  );
});

test('rejects a canceled pinned Windows x64 job even when the workflow metadata matches', () => {
  const pin = approvedTestPin();
  const job = approvedWindowsX64Job(pin, { conclusion: 'cancelled' });
  assert.throws(
    () => validateArtifactAndBuildMetadata(approvedCandidateArtifact(pin), approvedCandidateRun(pin), pin, { buildJob: job, now }),
    /build job did not complete successfully/,
  );
});

test('rejects another matrix architecture or candidate head for the pinned job ID', () => {
  const pin = approvedTestPin();
  const artifact = approvedCandidateArtifact(pin);
  const run = approvedCandidateRun(pin);
  assert.throws(
    () => validateArtifactAndBuildMetadata(artifact, run, pin, {
      buildJob: approvedWindowsX64Job(pin, { name: 'build (windows, arm64, windows-latest, aarch64-pc-windows-msvc...)' }),
      now,
    }),
    /not the Windows x64/,
  );
  assert.throws(
    () => validateArtifactAndBuildMetadata(artifact, run, pin, {
      buildJob: approvedWindowsX64Job(pin, { head_sha: '9'.repeat(40) }),
      now,
    }),
    /run, attempt or head/,
  );
});

test('rejects a later run attempt and missing Windows installer packaging steps', () => {
  const pin = approvedTestPin();
  const artifact = approvedCandidateArtifact(pin);
  const job = approvedWindowsX64Job(pin);
  assert.throws(
    () => validateArtifactAndBuildMetadata(artifact, approvedCandidateRun(pin, { run_attempt: 2 }), pin, { buildJob: job, now }),
    /repository, workflow, ref, head or attempt/,
  );
  assert.throws(
    () => validateArtifactAndBuildMetadata(artifact, approvedCandidateRun(pin), pin, {
      buildJob: approvedWindowsX64Job(pin, { run_attempt: 2 }),
      now,
    }),
    /run, attempt or head/,
  );
  assert.throws(
    () => validateArtifactAndBuildMetadata(artifact, approvedCandidateRun(pin), pin, {
      buildJob: approvedWindowsX64Job(pin, {
        steps: approvedWindowsX64Job(pin).steps.filter((step) => step.name !== 'Run actions/upload-artifact@v4'),
      }),
      now,
    }),
    /Run actions\/upload-artifact@v4/,
  );
});

test('normalizes only the Actions 64-hex output and sha256-prefixed REST digest forms', () => {
  const hex = 'A'.repeat(64);
  assert.equal(normalizeArtifactDigest(hex), `sha256:${'a'.repeat(64)}`);
  assert.equal(normalizeArtifactDigest(`sha256:${hex}`), `sha256:${'a'.repeat(64)}`);
  for (const digest of ['sha512:' + 'a'.repeat(64), 'sha256:' + 'a'.repeat(63), ' a'.repeat(32), 'a'.repeat(64) + ' ']) {
    assert.throws(() => normalizeArtifactDigest(digest), /64-hex SHA-256/);
  }

  const context = validateRunnerContext(runnerEnv());
  const metadata = {
    ...sampleArtifact,
    id: 99880011,
    name: 'morrow-e003-416-binding-9988776655-1-' + context.sourceSha,
    digest: `sha256:${'4'.repeat(64)}`,
    workflow_run: {
      id: Number(context.runId),
      head_sha: context.sourceSha,
      head_branch: 'codex/e003-g07-windows-runtime',
    },
  };
  assert.equal(validateBindingArtifactMetadata(metadata, {
    context,
    artifactId: '99880011',
    artifactDigest: '4'.repeat(64),
    artifactName: metadata.name,
  }), true);
  assert.throws(() => validateBindingArtifactMetadata({ ...metadata, digest: `sha256:${'5'.repeat(64)}` }, {
    context,
    artifactId: '99880011',
    artifactDigest: '4'.repeat(64),
    artifactName: metadata.name,
  }), /digest differs from this run output/);
});

test('accepts only the allowed runner ref, workflow, source and first attempt', () => {
  const context = validateRunnerContext(runnerEnv());
  assert.equal(context.environment, 'morrow-e003-windows-pilot');
  assert.equal(context.runAttempt, '1');
  assert.throws(
    () => validateRunnerContext(runnerEnv({ GITHUB_REF: 'refs/heads/codex/e003-g81-416-windows-2.3-proof' })),
    /Environment-allowed runner branch/,
  );
  assert.throws(() => validateRunnerContext(runnerEnv({ GITHUB_RUN_ATTEMPT: '2' })), /reruns are not authorized/);
  assert.throws(
    () => validateRunnerContext(runnerEnv({ GITHUB_WORKFLOW_REF: 'hodeliun/Morrow/.github/workflows/pilot-windows-runtime.yml@refs/heads/codex/e003-g07-windows-runtime' })),
    /pinned first-launch workflow/,
  );
});

test('prepared binding is specific to this run, attempt, source and two-hour window', () => {
  const pin = approvedTestPin();
  const context = validateRunnerContext(runnerEnv());
  const hashes = sourceHashes();
  const binding = createPreparedBinding({
    pin,
    context,
    runnerTree: '2'.repeat(40),
    sourceHashes: hashes,
    verifiedFiles: verifiedFiles(pin),
    runtimeStage: runtimeStageSummary(),
    now,
    nonce: '3'.repeat(48),
  });
  assert.equal(validatePreparedBinding(binding, { pin, context, sourceHashes: hashes, runnerTree: '2'.repeat(40), now }), true);
  assert.throws(
    () => validatePreparedBinding(binding, { pin, context: { ...context, runId: '9988776654' }, sourceHashes: hashes, now }),
    /runner runId differs/,
  );
  assert.throws(
    () => validatePreparedBinding(binding, { pin, context, sourceHashes: hashes.slice(1), now }),
    /source files changed/,
  );
  assert.throws(
    () => validatePreparedBinding(binding, { pin, context, sourceHashes: hashes, now: now + FIRST_LAUNCH_23.lifetimeMs + 1 }),
    /has expired/,
  );
  assert.throws(
    () => validatePreparedBinding(binding, { pin, context, sourceHashes: hashes, runnerTree: '3'.repeat(40), now }),
    /runner tree differs/,
  );
});

test('protected precheck validates and claims only this run before the per-run approved adapter', async () => {
  const pin = approvedTestPin();
  const sourceSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const sourceTree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
  const env = runnerEnv({ GITHUB_SHA: sourceSha, GITHUB_WORKFLOW_SHA: sourceSha });
  const workspace = process.cwd();
  env.GITHUB_WORKSPACE = workspace;
  const scratch = process.env.MORROW_TEST_SCRATCH || os.tmpdir();
  const runnerTemp = await mkdtemp(path.join(scratch, 'morrow-e003-416-protected-'));
  env.RUNNER_TEMP = runnerTemp;
  try {
    const context = validateRunnerContext(env);
    const hashes = await hashSourceFiles(workspace, SOURCE_PATHS);
    const binding = createPreparedBinding({
      pin,
      context,
      runnerTree: sourceTree,
      sourceHashes: hashes,
      verifiedFiles: verifiedFiles(pin),
      runtimeStage: runtimeStageSummary(),
      now,
      nonce: '3'.repeat(48),
    });
    const bindingBytes = Buffer.from(`${JSON.stringify(binding, null, 2)}\n`, 'utf8');
    const bindingPayloadSha256 = sha256(bindingBytes);
    env.GATE_BINDING_PAYLOAD_SHA256 = bindingPayloadSha256;
    const artifactId = '99880011';
    const artifactDigest = `sha256:${'4'.repeat(64)}`;
    const artifactName = `morrow-e003-416-binding-${context.runId}-1-${context.sourceSha}`;
    const artifactMetadata = {
      id: Number(artifactId),
      name: artifactName,
      digest: artifactDigest,
      expired: false,
      workflow_run: {
        id: Number(context.runId),
        head_sha: context.sourceSha,
        head_branch: 'codex/e003-g07-windows-runtime',
      },
    };
    const receiptPath = path.join(runnerTemp, 'precheck-receipt.json');
    const result = await verifyProtectedBinding({
      env,
      pin,
      bindingBytes,
      artifactMetadata,
      artifactId,
      artifactDigest,
      artifactName,
      runtimeStageRoot: path.join(runnerTemp, 'fixture-stage'),
      runtimeStageValidator: async ({ expectedSummary }) => ({
        stage: { schema: 'synthetic-stage' },
        liveRuntime: { version: expectedSummary.webView2RuntimeVersion },
      }),
      receiptPath,
      workspace,
      now,
    });
    assert.equal(result.receipt.status, 'stage-bound-awaiting-protected-first-launch');
    assert.deepEqual(result.receipt.noLaunch, { appLaunched: false, driverServiceStarted: false, guiTested: false });
    assert.equal(result.receipt.candidateExecutableSha256, pin.candidate.executableSha256);
    assert.equal(result.receipt.runtimeStageVerifiedOnFreshRunner, true);
    assert.equal(result.receipt.runtimeStage.tauriDriverSha256, runtimeStageSummary().tauriDriverSha256);
    await assert.rejects(
      verifyProtectedBinding({
        env,
        pin,
        bindingBytes,
        artifactMetadata,
        artifactId,
        artifactDigest,
        artifactName,
        runtimeStageRoot: path.join(runnerTemp, 'fixture-stage'),
        runtimeStageValidator: async ({ expectedSummary }) => ({
          stage: { schema: 'synthetic-stage' },
          liveRuntime: { version: expectedSummary.webView2RuntimeVersion },
        }),
        receiptPath: path.join(runnerTemp, 'replay-receipt.json'),
        workspace,
        now,
      }),
      /already exists|EEXIST/,
    );
    await assert.rejects(
      verifyProtectedBinding({
        env: runnerEnv({ ...env, GITHUB_RUN_ATTEMPT: '2' }),
        pin,
        bindingBytes,
        artifactMetadata,
        artifactId,
        artifactDigest,
        artifactName,
        runtimeStageRoot: path.join(runnerTemp, 'fixture-stage'),
        runtimeStageValidator: async ({ expectedSummary }) => ({
          stage: { schema: 'synthetic-stage' },
          liveRuntime: { version: expectedSummary.webView2RuntimeVersion },
        }),
        receiptPath: path.join(runnerTemp, 'rerun-receipt.json'),
        workspace,
        now,
      }),
      /reruns are not authorized/,
    );
  } finally {
    await rm(runnerTemp, { recursive: true, force: true });
  }
});
