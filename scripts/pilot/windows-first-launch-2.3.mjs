import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  observeInstalledWebView2Runtime,
  stageWindowsRuntime,
  validateRuntimeStage,
  validateRuntimeStageBundle,
} from './windows-first-launch-stage-2.3.mjs';
import {
  assertRunnerTempOutsideWorkspace,
  assertWindowsLocalPath,
  claimFileOnce,
  hashSourceFiles,
  parseTrustedBindingPayload,
  sha256,
} from './windows-run-gate.mjs';

const HEX_40 = /^[0-9a-f]{40}$/;
const HEX_64 = /^[0-9a-f]{64}$/;
const RUN_ID = /^[1-9][0-9]{0,19}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const VERSION_4 = /^\d+\.\d+\.\d+\.\d+$/;
const WORKFLOW_PATH = '.github/workflows/pilot-windows-first-launch-2.3.yml';
const CANDIDATE_WORKFLOW_ID = 443682962;
const CANDIDATE_WORKFLOW_PATH = '.github/workflows/candidate.yml';
const WINDOWS_X64_JOB_PREFIX =
  'build (windows, x64, windows-latest, x86_64-pc-windows-msvc, --target x86_64-pc-windows-msvc, ';
const REQUIRED_WINDOWS_X64_STEPS = Object.freeze([
  'Run actions/checkout@v4',
  'Record checked-out candidate source revision',
  'Build candidate desktop installer',
  'Assemble candidate artifact and manifest',
  'Run actions/upload-artifact@v4',
]);

export const FIRST_LAUNCH_23 = Object.freeze({
  repository: 'hodeliun/Morrow',
  runnerBranch: 'codex/e003-g07-windows-runtime',
  runnerRef: 'refs/heads/codex/e003-g07-windows-runtime',
  workflowPath: WORKFLOW_PATH,
  workflowRef:
    'hodeliun/Morrow/.github/workflows/pilot-windows-first-launch-2.3.yml@refs/heads/codex/e003-g07-windows-runtime',
  environment: 'morrow-e003-windows-pilot',
  purpose: 'first-windows-launch',
  bindingSchema: 'morrow.e003.g81.first-launch-binding.v1',
  receiptSchema: 'morrow.e003.g81.first-launch-receipt.v1',
  lifetimeMs: 2 * 60 * 60 * 1000,
  candidateBranch: 'e003/candidate-installers',
  candidateVersion: '2.3.0',
  candidateIdentifier: 'app.morrow.desktop.candidate',
  candidateWorkflowId: CANDIDATE_WORKFLOW_ID,
  candidateWorkflowPath: CANDIDATE_WORKFLOW_PATH,
  sample: Object.freeze({
    runId: '47753445321',
    artifactId: '16031393305',
    artifactDigest:
      'sha256:b32e53bf6f51ad682a71c81d19bdb4700f2749846852fcd67e0b21a6ae220d87',
    commit: 'a5df83921623fc446a130bd2851646c0e9b0b83a',
  }),
});

export const SOURCE_PATHS = Object.freeze([
  '.github/workflows/pilot-windows-runtime.yml',
  WORKFLOW_PATH,
  'scripts/pilot/windows-run-gate.mjs',
  'scripts/pilot/windows-run-gate.test.mjs',
  'scripts/pilot/windows-run-gate.independent.test.mjs',
  'scripts/pilot/windows-first-launch-2.3.mjs',
  'scripts/pilot/windows-first-launch-2.3.test.mjs',
  'scripts/pilot/windows-first-launch-stage-2.3.mjs',
  'scripts/pilot/windows-first-launch-stage-2.3.test.mjs',
  'scripts/pilot/windows-first-launch-2.3-webdriver.mjs',
  'scripts/pilot/windows-first-launch-2.3-webdriver.test.mjs',
  'scripts/pilot/windows-first-launch-2.3-observe.ps1',
  'scripts/pilot/windows-first-launch-2.3-observe.test.ps1',
  'scripts/pilot/windows-first-launch-2.3-preflight.ps1',
  'scripts/pilot/webdriver-client.mjs',
  'scripts/pilot/webdriver-client.test.mjs',
  'scripts/pilot/webdriver-client.independent.test.mjs',
  'scripts/pilot/windows-process.ps1',
  'scripts/pilot/windows-process.test.ps1',
  'scripts/pilot/windows-process.independent.test.ps1',
  'scripts/pilot/fixtures/windows-first-launch-candidate-2.3.pin.json',
  'scripts/pilot/fixtures/windows-first-launch-candidate-2.3.sample.json',
  'scripts/pilot/fixtures/candidate-manifest-2.3.sample.json',
]);

export class FirstLaunch23Error extends Error {
  constructor(message) {
    super(message);
    this.name = 'FirstLaunch23Error';
  }
}

function fail(message) {
  throw new FirstLaunch23Error(message);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value, keys, label) {
  if (!isPlainObject(value)) fail(`${label} must be an object.`);
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    fail(`${label} has missing or unexpected fields.`);
  }
}

function requiredString(value, label) {
  if (typeof value !== 'string' || !value || value.trim() !== value) fail(`${label} is invalid.`);
  return value;
}

function positiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) fail(`${label} is invalid.`);
  return value;
}

function validRelativeFile(value, label) {
  const text = requiredString(value, label);
  if (
    text.startsWith('/') ||
    text.includes('\\') ||
    text.includes('\0') ||
    text.split('/').some((part) => !part || part === '.' || part === '..') ||
    /^[A-Za-z]:/.test(text)
  ) {
    fail(`${label} must be a safe relative POSIX path.`);
  }
  return text;
}

function assertSha(value, label) {
  if (typeof value !== 'string' || !HEX_64.test(value)) fail(`${label} must be a lowercase SHA-256 hex digest.`);
  return value;
}

export function normalizeArtifactDigest(value, label = 'Actions artifact digest') {
  if (typeof value !== 'string') fail(`${label} must be a 64-hex SHA-256 or sha256-prefixed SHA-256 digest.`);
  const match = /^(?:sha256:)?([0-9a-fA-F]{64})$/.exec(value);
  if (!match) fail(`${label} must be a 64-hex SHA-256 or sha256-prefixed SHA-256 digest.`);
  return `sha256:${match[1].toLowerCase()}`;
}

function assertSha40(value, label) {
  if (typeof value !== 'string' || !HEX_40.test(value)) fail(`${label} must be a lowercase Git SHA.`);
  return value;
}

function assertUnderLocalRoot(rootValue, candidateValue, label) {
  const root = assertWindowsLocalPath(rootValue, `${label} root`);
  const candidate = assertWindowsLocalPath(candidateValue, label);
  const relative = path.win32.relative(root, candidate);
  if (relative === '' || relative === '..' || relative.startsWith('..\\') || path.win32.isAbsolute(relative)) {
    fail(`${label} must be a distinct path under RUNNER_TEMP.`);
  }
  return candidate;
}

function parseJsonBytes(bytes, label) {
  try {
    return JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    fail(`${label} is not valid UTF-8 JSON.`);
  }
}

const CANDIDATE_KEYS = [
  'repository',
  'ref',
  'commit',
  'tree',
  'runId',
  'runAttempt',
  'artifactId',
  'artifactName',
  'artifactDigest',
  'artifactSizeBytes',
  'artifactExpiresAtUtc',
  'manifestPath',
  'manifestSha256',
  'installerPath',
  'installerSizeBytes',
  'installerSha256',
  'executablePath',
  'executableSizeBytes',
  'executableSha256',
  'executableHashEvidence',
  'application',
];
const APPROVED_CANDIDATE_KEYS = [...CANDIDATE_KEYS, 'windowsJobId'];

export function validatePin(pin, { allowSample = false, now = Date.now() } = {}) {
  exactKeys(
    pin,
    ['schemaVersion', 'state', 'fixtureOnly', 'candidate', 'runnerBaseline', 'requiredEnvironment', 'launchAdapter'],
    'First-launch pin',
  );
  if (pin.schemaVersion !== 1) fail('First-launch pin schema version is unsupported.');
  if (pin.state === 'sample-only') {
    if (!allowSample || pin.fixtureOnly !== true) {
      fail('The a5df839 / run 47753445321 pin is a sample and cannot authorize execution.');
    }
  } else if (pin.state === 'approved') {
    if (pin.fixtureOnly !== false) fail('A fixture-only pin cannot authorize execution.');
  } else {
    fail('No reviewed 2.3 candidate is pinned; the sample must not be promoted.');
  }

  exactKeys(
    pin.candidate,
    pin.state === 'approved' ? APPROVED_CANDIDATE_KEYS : CANDIDATE_KEYS,
    'Candidate pin',
  );
  const candidate = pin.candidate;
  if (candidate.repository !== FIRST_LAUNCH_23.repository) fail('Candidate repository is incorrect.');
  if (candidate.ref !== FIRST_LAUNCH_23.candidateBranch) fail('Candidate ref is incorrect.');
  assertSha40(candidate.commit, 'Candidate commit');
  assertSha40(candidate.tree, 'Candidate tree');
  if (!RUN_ID.test(candidate.runId)) fail('Candidate build run ID is malformed.');
  if (candidate.runAttempt !== '1') fail('Candidate build attempt must be 1.');
  if (pin.state === 'approved') positiveInteger(candidate.windowsJobId, 'Pinned Windows x64 build job ID');
  if (!RUN_ID.test(candidate.artifactId)) fail('Candidate artifact ID is malformed.');
  requiredString(candidate.artifactName, 'Candidate artifact name');
  if (!DIGEST.test(candidate.artifactDigest)) fail('Candidate artifact digest is malformed.');
  positiveInteger(candidate.artifactSizeBytes, 'Candidate artifact size');
  const artifactExpiry = Date.parse(candidate.artifactExpiresAtUtc);
  if (!Number.isFinite(artifactExpiry)) fail('Candidate artifact expiry is malformed.');
  if (artifactExpiry <= now) fail('Candidate artifact has expired; pin a fresh reviewed build.');
  validRelativeFile(candidate.manifestPath, 'Candidate manifest path');
  assertSha(candidate.manifestSha256, 'Candidate manifest SHA-256');
  validRelativeFile(candidate.installerPath, 'Candidate installer path');
  positiveInteger(candidate.installerSizeBytes, 'Candidate installer size');
  assertSha(candidate.installerSha256, 'Candidate installer SHA-256');
  validRelativeFile(candidate.executablePath, 'Candidate executable path');
  positiveInteger(candidate.executableSizeBytes, 'Candidate executable size');
  assertSha(candidate.executableSha256, 'Candidate executable SHA-256');
  requiredString(candidate.executableHashEvidence, 'Candidate executable hash evidence');

  exactKeys(
    candidate.application,
    ['version', 'productName', 'identifier', 'automaticUpdates', 'appDataLabel', 'keyringService'],
    'Candidate application identity',
  );
  if (candidate.application.version !== FIRST_LAUNCH_23.candidateVersion)
    fail('Candidate application version is not 2.3.0.');
  if (candidate.application.productName !== 'Morrow Candidate') fail('Candidate product name is incorrect.');
  if (candidate.application.identifier !== FIRST_LAUNCH_23.candidateIdentifier)
    fail('Candidate application identifier is not isolated.');
  if (candidate.application.automaticUpdates !== 'disabled') fail('Candidate automatic updates must be disabled.');
  if (candidate.application.appDataLabel !== 'Morrow Candidate') fail('Candidate app-data label is incorrect.');
  if (candidate.application.keyringService !== 'Morrow Candidate') fail('Candidate keyring service is not isolated.');

  exactKeys(pin.runnerBaseline, ['ref', 'sha'], 'Historical runner baseline');
  if (pin.runnerBaseline.ref !== FIRST_LAUNCH_23.runnerBranch) fail('Historical runner ref is incorrect.');
  assertSha40(pin.runnerBaseline.sha, 'Historical runner baseline SHA');
  if (pin.requiredEnvironment !== FIRST_LAUNCH_23.environment) fail('Protected Environment is incorrect.');
  exactKeys(
    pin.launchAdapter,
    [
      'state',
      'tauriDriverVersion',
      'tauriDriverSha256',
      'webView2RuntimeVersion',
      'edgeDriverVersion',
      'edgeDriverArchiveSha256',
      'edgeDriverExecutableSha256',
    ],
    'Launch adapter status',
  );
  const allowedAdapterState = pin.state === 'approved' ? 'stage-at-run' : 'missing-owner-webdriver-stage';
  if (pin.launchAdapter.state !== allowedAdapterState)
    fail(`Launch adapter state must be ${allowedAdapterState} for this pin state.`);
  if (pin.launchAdapter.tauriDriverVersion !== '2.1.0') fail('Tauri driver source version must remain pinned at 2.1.0.');
  for (const field of [
    'tauriDriverSha256',
    'webView2RuntimeVersion',
    'edgeDriverVersion',
    'edgeDriverArchiveSha256',
    'edgeDriverExecutableSha256',
  ]) {
    if (pin.launchAdapter[field] !== null) fail(`Launch adapter field ${field} must be staged per run, not prefilled.`);
  }

  if (
    candidate.runId === FIRST_LAUNCH_23.sample.runId &&
    candidate.artifactId === FIRST_LAUNCH_23.sample.artifactId &&
    candidate.artifactDigest === FIRST_LAUNCH_23.sample.artifactDigest &&
    candidate.commit === FIRST_LAUNCH_23.sample.commit
  ) {
    if (pin.state !== 'sample-only' || pin.fixtureOnly !== true)
      fail('The known a5df839 candidate artifact is permanently sample-only.');
  }
  if (
    pin.state === 'sample-only' &&
    (candidate.runId !== FIRST_LAUNCH_23.sample.runId ||
      candidate.artifactId !== FIRST_LAUNCH_23.sample.artifactId ||
      candidate.artifactDigest !== FIRST_LAUNCH_23.sample.artifactDigest ||
      candidate.commit !== FIRST_LAUNCH_23.sample.commit)
  ) {
    fail('Sample fixture identity does not match the known a5df839 artifact.');
  }
  return pin;
}

export function validateCandidateManifest(manifestBytes, pin, { now = Date.now() } = {}) {
  validatePin(pin, { allowSample: true, now });
  if (!(Buffer.isBuffer(manifestBytes) || manifestBytes instanceof Uint8Array)) {
    fail('Candidate manifest must be supplied as raw bytes.');
  }
  const candidate = pin.candidate;
  const manifestSha256 = sha256(manifestBytes);
  if (manifestSha256 !== candidate.manifestSha256) fail('Candidate manifest bytes do not match the pinned SHA-256.');
  const manifest = parseJsonBytes(manifestBytes, 'Candidate manifest');
  exactKeys(manifest, ['schema_version', 'channel', 'application', 'target', 'source', 'files'], 'Candidate manifest');
  if (manifest.schema_version !== 1 || manifest.channel !== 'candidate')
    fail('Candidate manifest schema or channel is unsupported.');
  exactKeys(
    manifest.application,
    ['product_name', 'version', 'identifier', 'automatic_updates'],
    'Candidate manifest application',
  );
  if (manifest.application.product_name !== candidate.application.productName)
    fail('Candidate manifest product name differs from the pin.');
  if (manifest.application.version !== candidate.application.version)
    fail('Candidate manifest version differs from the pin.');
  if (manifest.application.identifier !== candidate.application.identifier)
    fail('Candidate manifest identifier differs from the pin.');
  if (manifest.application.automatic_updates !== candidate.application.automaticUpdates)
    fail('Candidate manifest update policy differs from the pin.');
  exactKeys(manifest.target, ['platform', 'arch'], 'Candidate manifest target');
  if (manifest.target.platform !== 'windows' || manifest.target.arch !== 'x64')
    fail('Candidate manifest target is not Windows x64.');
  exactKeys(manifest.source, ['repository', 'ref', 'commit', 'tree', 'run_id', 'run_attempt'], 'Candidate manifest source');
  if (
    manifest.source.repository !== candidate.repository ||
    manifest.source.ref !== candidate.ref ||
    manifest.source.commit !== candidate.commit ||
    manifest.source.tree !== candidate.tree ||
    manifest.source.run_id !== candidate.runId ||
    manifest.source.run_attempt !== candidate.runAttempt
  ) {
    fail('Candidate manifest source does not match the explicit pin.');
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0 || manifest.files.length > 100)
    fail('Candidate manifest file inventory is invalid.');
  const seen = new Set();
  let installerEntry = null;
  for (const entry of manifest.files) {
    exactKeys(entry, ['path', 'size_bytes', 'sha256'], 'Candidate manifest file entry');
    const filePath = validRelativeFile(entry.path, 'Candidate manifest file path');
    if (seen.has(filePath)) fail('Candidate manifest contains duplicate file paths.');
    seen.add(filePath);
    positiveInteger(entry.size_bytes, 'Candidate manifest file size');
    assertSha(entry.sha256, 'Candidate manifest file SHA-256');
    if (filePath === candidate.installerPath) installerEntry = entry;
  }
  if (!installerEntry) fail('Candidate installer is absent from the manifest.');
  if (installerEntry.size_bytes !== candidate.installerSizeBytes) fail('Candidate installer size differs from the pin.');
  if (installerEntry.sha256 !== candidate.installerSha256) fail('Candidate installer SHA-256 differs from the pin.');
  return Object.freeze({
    manifestSha256,
    fileCount: manifest.files.length,
    installer: Object.freeze({
      path: candidate.installerPath,
      sizeBytes: installerEntry.size_bytes,
      sha256: installerEntry.sha256,
    }),
    source: Object.freeze({
      commit: manifest.source.commit,
      tree: manifest.source.tree,
      runId: manifest.source.run_id,
      runAttempt: manifest.source.run_attempt,
    }),
    application: Object.freeze({
      version: manifest.application.version,
      identifier: manifest.application.identifier,
      automaticUpdates: manifest.application.automatic_updates,
    }),
    files: Object.freeze(
      manifest.files.map((entry) =>
        Object.freeze({ path: entry.path, sizeBytes: entry.size_bytes, sha256: entry.sha256 }),
      ),
    ),
  });
}

function validateCandidateBuildRun(buildRun, candidate) {
  const inProgress = buildRun?.status === 'in_progress' && buildRun?.conclusion === null;
  const completed =
    buildRun?.status === 'completed' &&
    ['success', 'failure', 'cancelled'].includes(buildRun?.conclusion);
  if (
    String(buildRun?.id) !== candidate.runId ||
    String(buildRun?.run_attempt) !== candidate.runAttempt ||
    buildRun?.head_branch !== candidate.ref ||
    buildRun?.head_sha !== candidate.commit ||
    buildRun?.event !== 'push' ||
    buildRun?.workflow_id !== CANDIDATE_WORKFLOW_ID ||
    buildRun?.path !== CANDIDATE_WORKFLOW_PATH ||
    buildRun?.repository?.full_name !== candidate.repository ||
    buildRun?.head_repository?.full_name !== candidate.repository ||
    (!inProgress && !completed)
  ) {
    fail('Candidate attempt API metadata differs from the pinned repository, workflow, ref, head or attempt.');
  }
}

function validateCandidateWindowsX64Job(buildJob, candidate) {
  if (
    String(buildJob?.id) !== String(candidate.windowsJobId) ||
    String(buildJob?.run_id) !== candidate.runId ||
    String(buildJob?.run_attempt) !== candidate.runAttempt ||
    buildJob?.head_sha !== candidate.commit
  ) {
    fail('Pinned Windows x64 job API metadata differs from the candidate run, attempt or head.');
  }
  if (typeof buildJob?.name !== 'string' || !buildJob.name.startsWith(WINDOWS_X64_JOB_PREFIX)) {
    fail('Pinned build job is not the Windows x64 x86_64-pc-windows-msvc matrix job.');
  }
  if (
    buildJob?.status !== 'completed' ||
    buildJob?.conclusion !== 'success' ||
    !Array.isArray(buildJob?.labels) ||
    !buildJob.labels.includes('windows-latest') ||
    typeof buildJob?.runner_name !== 'string' ||
    !buildJob.runner_name.trim()
  ) {
    fail('Pinned Windows x64 build job did not complete successfully on its Windows runner.');
  }
  if (!Array.isArray(buildJob.steps)) fail('Pinned Windows x64 build job has no trusted step metadata.');
  for (const name of REQUIRED_WINDOWS_X64_STEPS) {
    const matching = buildJob.steps.filter((step) => step?.name === name);
    if (
      matching.length !== 1 ||
      matching[0]?.status !== 'completed' ||
      matching[0]?.conclusion !== 'success'
    ) {
      fail(`Pinned Windows x64 job step did not complete successfully: ${name}.`);
    }
  }
}

export function validateArtifactAndBuildMetadata(artifact, buildRun, pin, { buildJob, now = Date.now() } = {}) {
  validatePin(pin, { allowSample: true, now });
  const candidate = pin.candidate;
  if (String(artifact?.id) !== candidate.artifactId) fail('GitHub Actions artifact ID differs from the pin.');
  if (artifact?.name !== candidate.artifactName) fail('GitHub Actions artifact name differs from the pin.');
  if (artifact?.expired !== false) fail('GitHub Actions artifact is expired or its expiry state is unknown.');
  if (normalizeArtifactDigest(artifact?.digest, 'GitHub Actions artifact digest') !== candidate.artifactDigest) {
    fail('GitHub Actions artifact digest differs from the pin.');
  }
  if (artifact?.size_in_bytes !== candidate.artifactSizeBytes) fail('GitHub Actions artifact size differs from the pin.');
  if (Date.parse(artifact?.expires_at) !== Date.parse(candidate.artifactExpiresAtUtc))
    fail('GitHub Actions artifact expiry differs from the pin.');
  if (
    String(artifact?.workflow_run?.id) !== candidate.runId ||
    artifact?.workflow_run?.head_branch !== candidate.ref ||
    artifact?.workflow_run?.head_sha !== candidate.commit
  ) {
    fail('GitHub Actions artifact provenance differs from the pin.');
  }
  if (pin.state === 'approved') {
    validateCandidateBuildRun(buildRun, candidate);
    if (!buildJob) fail('Pinned Windows x64 job metadata is required before candidate staging.');
    validateCandidateWindowsX64Job(buildJob, candidate);
  } else if (
    String(buildRun?.id) !== candidate.runId ||
    String(buildRun?.run_attempt) !== candidate.runAttempt ||
    buildRun?.head_branch !== candidate.ref ||
    buildRun?.head_sha !== candidate.commit ||
    buildRun?.status !== 'completed' ||
    buildRun?.conclusion !== 'success'
  ) {
    fail('Candidate build run identity or conclusion differs from the pin.');
  }
  return true;
}

async function assertRegularFileWithin(rootPath, relativePath, label) {
  const rootAbsolute = path.resolve(rootPath);
  const rootStat = await lstat(rootAbsolute);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) fail(`${label} root is not a real directory.`);
  const root = await realpath(rootAbsolute);
  const segments = validRelativeFile(relativePath, label).split('/');
  let current = rootAbsolute;
  let finalStat;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    finalStat = await lstat(current);
    if (finalStat.isSymbolicLink()) fail(`${label} path crosses a symbolic link or reparse point.`);
    if (index < segments.length - 1 && !finalStat.isDirectory())
      fail(`${label} parent path is not a regular directory.`);
  }
  const absolute = current;
  const relative = path.relative(root, absolute);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    fail(`${label} escapes its artifact directory.`);
  if (!finalStat?.isFile() || finalStat.isSymbolicLink()) fail(`${label} is not a regular file.`);
  const realFile = await realpath(absolute);
  const resolvedRelative = path.relative(root, realFile);
  if (resolvedRelative === '..' || resolvedRelative.startsWith(`..${path.sep}`) || path.isAbsolute(resolvedRelative))
    fail(`${label} resolves outside its artifact directory.`);
  return absolute;
}

async function enumerateFilesWithoutLinks(rootPath) {
  const rootStat = await lstat(rootPath);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) fail('Candidate artifact root is not a real directory.');
  const files = [];
  const walk = async (current, prefix) => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const stat = await lstat(absolute);
      if (stat.isSymbolicLink()) fail('Candidate artifact contains a symbolic link or reparse point.');
      if (stat.isDirectory()) await walk(absolute, relative);
      else if (stat.isFile()) files.push(relative.replaceAll('\\', '/'));
      else fail('Candidate artifact contains an unsupported filesystem entry.');
    }
  };
  await walk(rootPath, '');
  return files.sort();
}

export async function verifyCandidateFiles({ artifactRoot, executablePath, executableRoot, pin, now = Date.now() }) {
  validatePin(pin, { allowSample: true, now });
  const candidate = pin.candidate;
  const manifestPath = await assertRegularFileWithin(artifactRoot, candidate.manifestPath, 'Candidate manifest');
  const manifestBytes = await readFile(manifestPath);
  const manifestSummary = validateCandidateManifest(manifestBytes, pin, { now });
  const expectedInventory = [...manifestSummary.files.map((entry) => entry.path), candidate.manifestPath].sort();
  const actualInventory = await enumerateFilesWithoutLinks(artifactRoot);
  if (!sameJson(actualInventory, expectedInventory)) fail('Candidate artifact inventory differs from its manifest.');
  let installerSha256 = null;
  for (const entry of manifestSummary.files) {
    const filePath = await assertRegularFileWithin(artifactRoot, entry.path, `Candidate artifact file ${entry.path}`);
    const bytes = await readFile(filePath);
    if (bytes.byteLength !== entry.sizeBytes) fail(`Candidate artifact file size differs from the manifest: ${entry.path}`);
    const actualSha256 = sha256(bytes);
    if (actualSha256 !== entry.sha256) fail(`Candidate artifact file SHA-256 differs from the manifest: ${entry.path}`);
    if (entry.path === candidate.installerPath) installerSha256 = actualSha256;
  }
  if (installerSha256 !== candidate.installerSha256) fail('Candidate installer bytes differ from the pinned SHA-256.');
  let executableSha256 = null;
  if (executablePath) {
    let executableFile = path.resolve(executablePath);
    if (executableRoot) {
      const relative = path.relative(path.resolve(executableRoot), executableFile).replaceAll('\\', '/');
      executableFile = await assertRegularFileWithin(executableRoot, relative, 'Extracted Morrow executable');
    } else {
      const stat = await lstat(executableFile);
      if (!stat.isFile() || stat.isSymbolicLink()) fail('Extracted Morrow executable is not a regular file.');
      const actual = await realpath(executableFile);
      if (actual !== executableFile) fail('Extracted Morrow executable resolves through a link or reparse point.');
    }
    if (path.basename(executableFile).toLowerCase() !== path.basename(candidate.executablePath).toLowerCase())
      fail('Extracted executable filename differs from the candidate pin.');
    const executableBytes = await readFile(executableFile);
    if (executableBytes.byteLength !== candidate.executableSizeBytes)
      fail('Extracted Morrow executable size differs from the pin.');
    executableSha256 = sha256(executableBytes);
    if (executableSha256 !== candidate.executableSha256)
      fail('Extracted Morrow executable bytes differ from the pinned SHA-256.');
  }
  return Object.freeze({
    manifestSha256: manifestSummary.manifestSha256,
    installerSha256,
    executableSha256,
    executablePinSha256: candidate.executableSha256,
    executableVerified: executableSha256 !== null,
    fileCount: manifestSummary.fileCount,
  });
}

export function validateRunnerContext(env, { requireWindows = true } = {}) {
  if (env.GITHUB_REPOSITORY !== FIRST_LAUNCH_23.repository) fail('Workflow repository is incorrect.');
  if (env.GITHUB_REF !== FIRST_LAUNCH_23.runnerRef) fail('Workflow ref is not the Environment-allowed runner branch.');
  if (env.GITHUB_EVENT_NAME !== 'push') fail('First-launch workflow accepts only the reviewed push ref.');
  if (env.GITHUB_WORKFLOW_REF !== FIRST_LAUNCH_23.workflowRef) fail('Workflow source ref differs from the pinned first-launch workflow.');
  const runId = requiredString(env.GITHUB_RUN_ID, 'Workflow run ID');
  if (!RUN_ID.test(runId)) fail('Workflow run ID is malformed.');
  if (env.GITHUB_RUN_ATTEMPT !== '1') fail('Workflow reruns are not authorized; create a new run and binding.');
  const sourceSha = assertSha40(env.GITHUB_SHA, 'Runner source SHA');
  if (env.GITHUB_WORKFLOW_SHA && env.GITHUB_WORKFLOW_SHA !== sourceSha)
    fail('Workflow file SHA differs from the triggering source SHA.');
  if (requireWindows && (env.RUNNER_OS !== 'Windows' || env.RUNNER_ARCH !== 'X64'))
    fail('First-launch execution requires a fresh Windows x64 runner.');
  if (requireWindows && (!env.RUNNER_TEMP || !env.GITHUB_WORKSPACE))
    fail('Windows runner temp and workspace paths are required.');
  if (env.RUNNER_TEMP && env.GITHUB_WORKSPACE) {
    assertWindowsLocalPath(env.RUNNER_TEMP, 'RUNNER_TEMP');
    assertWindowsLocalPath(env.GITHUB_WORKSPACE, 'GITHUB_WORKSPACE');
    assertRunnerTempOutsideWorkspace(env.RUNNER_TEMP, env.GITHUB_WORKSPACE);
  }
  return Object.freeze({
    repository: env.GITHUB_REPOSITORY,
    ref: env.GITHUB_REF,
    event: env.GITHUB_EVENT_NAME,
    runId,
    runAttempt: '1',
    sourceSha,
    workflowRef: env.GITHUB_WORKFLOW_REF,
    environment: FIRST_LAUNCH_23.environment,
  });
}

function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function summarizeRuntimeStage(stageResult) {
  const stage = stageResult?.stage;
  const summary = {
    status: 'staged-not-launched',
    manifestSha256: stageResult?.stageSha256,
    webView2RuntimeVersion: stage?.webView2?.version,
    tauriDriverVersion: stage?.drivers?.tauriDriver?.version,
    tauriDriverSha256: stage?.drivers?.tauriDriver?.sha256,
    edgeDriverVersion: stage?.drivers?.edgeDriver?.version,
    edgeDriverArchiveSha256: stage?.drivers?.edgeDriver?.archiveSha256,
    edgeDriverExecutableSha256: stage?.drivers?.edgeDriver?.executableSha256,
  };
  validateRuntimeStageSummary(summary);
  return Object.freeze(summary);
}

export function validateRuntimeStageSummary(summary) {
  exactKeys(
    summary,
    [
      'status',
      'manifestSha256',
      'webView2RuntimeVersion',
      'tauriDriverVersion',
      'tauriDriverSha256',
      'edgeDriverVersion',
      'edgeDriverArchiveSha256',
      'edgeDriverExecutableSha256',
    ],
    'Run-bound runtime Stage summary',
  );
  if (summary.status !== 'staged-not-launched' || summary.tauriDriverVersion !== '2.1.0') {
    fail('Runtime Stage summary must identify the unlaunched Tauri driver 2.1.0 stage.');
  }
  assertSha(summary.manifestSha256, 'Runtime Stage manifest SHA-256');
  assertSha(summary.tauriDriverSha256, 'Tauri driver SHA-256');
  assertSha(summary.edgeDriverArchiveSha256, 'EdgeDriver archive SHA-256');
  assertSha(summary.edgeDriverExecutableSha256, 'EdgeDriver executable SHA-256');
  if (!VERSION_4.test(summary.webView2RuntimeVersion) || !VERSION_4.test(summary.edgeDriverVersion)) {
    fail('Runtime Stage WebView2 or EdgeDriver version is malformed.');
  }
  if (summary.edgeDriverVersion.split('.').slice(0, 3).join('.') !== summary.webView2RuntimeVersion.split('.').slice(0, 3).join('.')) {
    fail('Runtime Stage EdgeDriver version does not match the observed WebView2 build.');
  }
  return true;
}

export function createPreparedBinding({ pin, context, runnerTree, sourceHashes, verifiedFiles, runtimeStage, now = Date.now(), nonce }) {
  validatePin(pin, { allowSample: false, now });
  if (context.repository !== FIRST_LAUNCH_23.repository || context.ref !== FIRST_LAUNCH_23.runnerRef)
    fail('Prepared binding context does not use the authorized runner ref.');
  if (context.environment !== FIRST_LAUNCH_23.environment || context.runAttempt !== '1')
    fail('Prepared binding context is not fresh and Environment-bound.');
  if (!RUN_ID.test(context.runId)) fail('Prepared binding run ID is malformed.');
  assertSha40(context.sourceSha, 'Runner source SHA');
  assertSha40(runnerTree, 'Runner source tree');
  if (
    !Array.isArray(sourceHashes) ||
    sourceHashes.length !== SOURCE_PATHS.length ||
    !sameJson(sourceHashes.map((entry) => entry.path), SOURCE_PATHS)
  )
    fail('Runner source hash inventory is incomplete.');
  for (const entry of sourceHashes) {
    if (!SOURCE_PATHS.includes(entry.path)) fail('Runner source hash inventory contains an unexpected path.');
    assertSha(entry.sha256, `Runner source hash for ${entry.path}`);
    positiveInteger(entry.sizeBytes, `Runner source size for ${entry.path}`);
  }
  for (const field of ['manifestSha256', 'installerSha256', 'executableSha256'])
    assertSha(verifiedFiles?.[field], `Verified ${field}`);
  if (verifiedFiles.manifestSha256 !== pin.candidate.manifestSha256)
    fail('Verified candidate manifest differs from the approved pin.');
  if (verifiedFiles.installerSha256 !== pin.candidate.installerSha256)
    fail('Verified candidate installer differs from the approved pin.');
  if (verifiedFiles.executableSha256 !== pin.candidate.executableSha256)
    fail('Verified candidate executable differs from the approved pin.');
  validateRuntimeStageSummary(runtimeStage);
  const createdAtMs = now instanceof Date ? now.getTime() : now;
  if (!Number.isSafeInteger(createdAtMs) || createdAtMs < 0) fail('Binding creation time is invalid.');
  const nonceValue = nonce ?? randomBytes(24).toString('hex');
  if (typeof nonceValue !== 'string' || !/^[0-9a-f]{48}$/.test(nonceValue)) fail('Binding nonce is malformed.');
  return Object.freeze({
    schema: FIRST_LAUNCH_23.bindingSchema,
    purpose: FIRST_LAUNCH_23.purpose,
    environment: FIRST_LAUNCH_23.environment,
    runner: Object.freeze({
      repository: context.repository,
      ref: context.ref,
      event: context.event,
      runId: context.runId,
      runAttempt: context.runAttempt,
      sourceSha: context.sourceSha,
      sourceTree: runnerTree,
      workflowRef: context.workflowRef,
      sourceHashes,
    }),
    candidate: pin.candidate,
    verifiedFiles,
    runtimeStage: Object.freeze({ ...runtimeStage }),
    noLaunch: Object.freeze({ appLaunched: false, driverServiceStarted: false, guiTested: false }),
    nonce: nonceValue,
    createdAtUtc: new Date(createdAtMs).toISOString(),
    expiresAtUtc: new Date(createdAtMs + FIRST_LAUNCH_23.lifetimeMs).toISOString(),
  });
}

export function validatePreparedBinding(binding, { pin, context, sourceHashes, runnerTree, runtimeStage, now = Date.now() }) {
  exactKeys(
    binding,
    [
      'schema',
      'purpose',
      'environment',
      'runner',
      'candidate',
      'verifiedFiles',
      'runtimeStage',
      'noLaunch',
      'nonce',
      'createdAtUtc',
      'expiresAtUtc',
    ],
    'Immutable first-launch binding',
  );
  if (binding.schema !== FIRST_LAUNCH_23.bindingSchema || binding.purpose !== FIRST_LAUNCH_23.purpose)
    fail('Binding schema or purpose is not first-windows-launch.');
  if (binding.environment !== FIRST_LAUNCH_23.environment) fail('Binding Environment differs from the protected Environment.');
  validatePin(pin, { allowSample: false, now });
  exactKeys(
    binding.runner,
    ['repository', 'ref', 'event', 'runId', 'runAttempt', 'sourceSha', 'sourceTree', 'workflowRef', 'sourceHashes'],
    'Binding runner identity',
  );
  for (const field of ['repository', 'ref', 'event', 'runId', 'runAttempt', 'sourceSha', 'workflowRef']) {
    if (binding.runner[field] !== context[field]) fail(`Binding runner ${field} differs from this run.`);
  }
  assertSha40(binding.runner.sourceTree, 'Binding runner tree');
  if (runnerTree && binding.runner.sourceTree !== assertSha40(runnerTree, 'Current runner tree'))
    fail('Binding runner tree differs from this checked-out commit.');
  if (!sameJson(binding.candidate, pin.candidate)) fail('Binding candidate differs from the reviewed pin.');
  if (!sameJson(binding.runner.sourceHashes, sourceHashes)) fail('Runner source files changed after preparation.');
  exactKeys(
    binding.verifiedFiles,
    ['manifestSha256', 'installerSha256', 'executableSha256', 'executablePinSha256', 'executableVerified', 'fileCount'],
    'Verified candidate file hashes',
  );
  for (const field of ['manifestSha256', 'installerSha256', 'executableSha256', 'executablePinSha256'])
    assertSha(binding.verifiedFiles[field], `Binding ${field}`);
  if (
    binding.verifiedFiles.manifestSha256 !== pin.candidate.manifestSha256 ||
    binding.verifiedFiles.installerSha256 !== pin.candidate.installerSha256 ||
    binding.verifiedFiles.executableSha256 !== pin.candidate.executableSha256 ||
    binding.verifiedFiles.executablePinSha256 !== pin.candidate.executableSha256 ||
    binding.verifiedFiles.executableVerified !== true
  ) {
    fail('Binding candidate hashes do not prove the pinned 2.3 executable.');
  }
  positiveInteger(binding.verifiedFiles.fileCount, 'Binding candidate file count');
  validateRuntimeStageSummary(binding.runtimeStage);
  if (runtimeStage && !sameJson(binding.runtimeStage, runtimeStage)) {
    fail('Run-bound Runtime Stage differs from the Stage included in the binding.');
  }
  exactKeys(binding.noLaunch, ['appLaunched', 'driverServiceStarted', 'guiTested'], 'No-launch flags');
  if (binding.noLaunch?.appLaunched !== false || binding.noLaunch?.driverServiceStarted !== false || binding.noLaunch?.guiTested !== false)
    fail('Preparation binding claims an application, service or GUI launch.');
  if (!/^[0-9a-f]{48}$/.test(binding.nonce)) fail('Binding nonce is malformed.');
  const createdAt = Date.parse(binding.createdAtUtc);
  const expiresAt = Date.parse(binding.expiresAtUtc);
  if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt)) fail('Binding timestamps are malformed.');
  if (expiresAt - createdAt !== FIRST_LAUNCH_23.lifetimeMs) fail('Binding lifetime must be exactly two hours.');
  if (now >= expiresAt) fail('First-launch binding has expired; prepare a new run.');
  if (createdAt > now + 5 * 60 * 1000) fail('Binding creation time is incompatible with the runner clock.');
  return true;
}

export function validateBindingArtifactMetadata(metadata, { context, artifactId, artifactDigest, artifactName }) {
  if (String(metadata?.id) !== String(artifactId)) fail('Immutable binding artifact ID differs from this run output.');
  if (normalizeArtifactDigest(metadata?.digest, 'Immutable binding artifact REST digest') !==
      normalizeArtifactDigest(artifactDigest, 'Immutable binding artifact upload digest')) {
    fail('Immutable binding artifact digest differs from this run output.');
  }
  if (metadata?.name !== artifactName) fail('Immutable binding artifact name differs from this run output.');
  if (metadata?.expired !== false) fail('Immutable binding artifact is expired or its expiry state is unknown.');
  if (
    String(metadata?.workflow_run?.id) !== context.runId ||
    metadata?.workflow_run?.head_sha !== context.sourceSha ||
    metadata?.workflow_run?.head_branch !== FIRST_LAUNCH_23.runnerBranch
  ) {
    fail('Immutable binding artifact belongs to another run, source or branch.');
  }
  return true;
}

export async function prepareBindingFromFiles({
  env,
  pin,
  artifactRoot,
  executablePath,
  executableRoot,
  artifactMetadata,
  buildRunMetadata,
  buildJobMetadata,
  stageRoot,
  bindingPath,
  workspace = env.GITHUB_WORKSPACE,
  now = Date.now(),
}) {
  validatePin(pin, { allowSample: false, now });
  const context = validateRunnerContext(env);
  validateArtifactAndBuildMetadata(artifactMetadata, buildRunMetadata, pin, { buildJob: buildJobMetadata, now });
  assertUnderLocalRoot(env.RUNNER_TEMP, artifactRoot, 'Candidate artifact directory');
  assertUnderLocalRoot(env.RUNNER_TEMP, executableRoot, 'Candidate extraction directory');
  const verifiedFiles = await verifyCandidateFiles({ artifactRoot, executablePath, executableRoot, pin, now });
  const sourceHashes = await hashSourceFiles(workspace, SOURCE_PATHS);
  const runnerTree = execFileSync('git', ['rev-parse', `${context.sourceSha}^{tree}`], {
    cwd: workspace,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (!stageRoot) fail('Preparation requires the no-launch Runtime Stage root before binding approval.');
  const staged = await stageWindowsRuntime({
    pin,
    env: { ...env, GATE_RUNNER_SOURCE_TREE: runnerTree },
    artifactRoot,
    executablePath,
    executableRoot,
    stageRoot,
    now,
  });
  const runtimeStage = summarizeRuntimeStage(staged);
  const binding = createPreparedBinding({ pin, context, runnerTree, sourceHashes, verifiedFiles, runtimeStage, now });
  const runnerTemp = assertWindowsLocalPath(env.RUNNER_TEMP, 'RUNNER_TEMP');
  const target = path.resolve(bindingPath);
  const tempRelative = path.win32.relative(runnerTemp, target);
  if (tempRelative === '..' || tempRelative.startsWith('..\\') || path.win32.isAbsolute(tempRelative))
    fail('Binding output must be stored under RUNNER_TEMP.');
  await mkdir(path.dirname(target), { recursive: true });
  const bytes = Buffer.from(`${JSON.stringify(binding, null, 2)}\n`, 'utf8');
  await writeFile(target, bytes, { flag: 'wx', mode: 0o600 });
  const bindingPayloadSha256 = sha256(bytes);
  await writeOutputs(env.GITHUB_OUTPUT, {
    runner_source_sha: context.sourceSha,
    runner_source_tree: runnerTree,
    candidate_manifest_sha256: verifiedFiles.manifestSha256,
    candidate_installer_sha256: verifiedFiles.installerSha256,
    candidate_executable_sha256: verifiedFiles.executableSha256,
    candidate_artifact_digest: pin.candidate.artifactDigest,
    binding_payload_sha256: bindingPayloadSha256,
    runtime_stage_manifest_sha256: runtimeStage.manifestSha256,
    runtime_stage_state: runtimeStage.status,
    webview2_runtime_version: runtimeStage.webView2RuntimeVersion,
    tauri_driver_sha256: runtimeStage.tauriDriverSha256,
    edgedriver_version: runtimeStage.edgeDriverVersion,
    edgedriver_archive_sha256: runtimeStage.edgeDriverArchiveSha256,
    edgedriver_executable_sha256: runtimeStage.edgeDriverExecutableSha256,
    candidate_binding_prepared: 'true',
  });
  return Object.freeze({ binding, bindingPayloadSha256, bindingPath: target, runtimeStage: staged.stage, runtimeStageRoot: staged.stageRoot });
}

function stageRunnerIdentity(context, runnerTree) {
  return {
    repository: context.repository,
    ref: context.ref,
    runId: context.runId,
    runAttempt: context.runAttempt,
    sourceSha: context.sourceSha,
    sourceTree: runnerTree,
    workflowRef: context.workflowRef,
  };
}

export async function validateProtectedRuntimeStage({
  env,
  pin,
  context,
  runnerTree,
  runtimeStageRoot,
  expectedSummary,
  runtimeObserver = observeInstalledWebView2Runtime,
  now = Date.now(),
}) {
  validateRuntimeStageSummary(expectedSummary);
  assertUnderLocalRoot(env.RUNNER_TEMP, runtimeStageRoot, 'Protected runtime Stage directory');
  const manifestPath = path.resolve(runtimeStageRoot, 'runtime-stage.json');
  const manifestRelative = path.win32.relative(assertWindowsLocalPath(env.RUNNER_TEMP, 'RUNNER_TEMP'), assertWindowsLocalPath(manifestPath, 'Runtime Stage manifest'));
  if (!manifestRelative || manifestRelative === '..' || manifestRelative.startsWith('..\\') || path.win32.isAbsolute(manifestRelative)) {
    fail('Runtime Stage manifest must remain under RUNNER_TEMP.');
  }
  const manifestBytes = await readFile(manifestPath);
  const manifestSha256 = sha256(manifestBytes);
  if (manifestSha256 !== expectedSummary.manifestSha256) fail('Runtime Stage manifest SHA-256 differs from the approved pre-approval binding.');
  const stage = parseJsonBytes(manifestBytes, 'Runtime Stage manifest');
  const runner = stageRunnerIdentity(context, runnerTree);
  validateRuntimeStage(stage, { pin, runner, now });
  await validateRuntimeStageBundle(runtimeStageRoot, stage, { pin, runner, now });
  const summary = summarizeRuntimeStage({ stage, stageSha256: manifestSha256 });
  if (!sameJson(summary, expectedSummary)) fail('Protected runner Runtime Stage hashes differ from the pre-approval binding.');
  const liveRuntime = runtimeObserver();
  if (liveRuntime.version !== summary.webView2RuntimeVersion) {
    fail('Fresh protected runner WebView2 runtime differs from the pre-approval Stage; no app launch is allowed.');
  }
  return Object.freeze({ stage, summary, liveRuntime });
}

export async function verifyProtectedBinding({
  env,
  pin,
  bindingBytes,
  artifactMetadata,
  artifactId,
  artifactDigest,
  artifactName,
  runtimeStageRoot,
  runtimeStageValidator = validateProtectedRuntimeStage,
  runtimeObserver,
  receiptPath,
  workspace = env.GITHUB_WORKSPACE,
  now = Date.now(),
}) {
  validatePin(pin, { allowSample: false, now });
  const context = validateRunnerContext(env);
  const bindingPayloadSha256 = requiredString(env.GATE_BINDING_PAYLOAD_SHA256, 'Trusted binding payload SHA-256');
  const binding = parseTrustedBindingPayload(bindingBytes, bindingPayloadSha256);
  const sourceHashes = await hashSourceFiles(workspace, SOURCE_PATHS);
  const runnerTree = execFileSync('git', ['rev-parse', `${context.sourceSha}^{tree}`], {
    cwd: workspace,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  validatePreparedBinding(binding, { pin, context, sourceHashes, runnerTree, now });
  const validatedStage = await runtimeStageValidator({
    env,
    pin,
    context,
    runnerTree,
    runtimeStageRoot,
    expectedSummary: binding.runtimeStage,
    runtimeObserver: runtimeObserver ?? observeInstalledWebView2Runtime,
    now,
  });
  validateBindingArtifactMetadata(artifactMetadata, { context, artifactId, artifactDigest, artifactName });
  const runnerTemp = assertWindowsLocalPath(env.RUNNER_TEMP, 'RUNNER_TEMP');
  const claimRoot = path.win32.join(runnerTemp, `morrow-e003-g81-claim-${context.runId}-1`);
  assertUnderLocalRoot(runnerTemp, claimRoot, 'First-launch claim directory');
  await mkdir(claimRoot, { recursive: false });
  const claimFile = path.win32.join(claimRoot, 'first-launch-consumer.json');
  const claimSha256 = await claimFileOnce(claimFile, {
    schema: 'morrow.e003.g81.single-consumer-claim.v1',
    runId: context.runId,
    runAttempt: context.runAttempt,
    sourceSha: context.sourceSha,
    bindingPayloadSha256,
    bindingNonce: binding.nonce,
    claimedAtUtc: new Date(now).toISOString(),
  });
  const receipt = {
    schema: FIRST_LAUNCH_23.receiptSchema,
    status: 'stage-bound-awaiting-protected-first-launch',
    purpose: FIRST_LAUNCH_23.purpose,
    environment: FIRST_LAUNCH_23.environment,
    runId: context.runId,
    runAttempt: context.runAttempt,
    sourceSha: context.sourceSha,
    candidateCommit: binding.candidate.commit,
    candidateArtifactId: binding.candidate.artifactId,
    candidateArtifactDigest: binding.candidate.artifactDigest,
    candidateManifestSha256: binding.verifiedFiles.manifestSha256,
    candidateInstallerSha256: binding.verifiedFiles.installerSha256,
    candidateExecutableSha256: binding.verifiedFiles.executableSha256,
    bindingPayloadSha256,
    bindingArtifactId: String(artifactId),
    bindingArtifactDigest: artifactDigest,
    claimSha256,
    runtimeStage: binding.runtimeStage,
    runtimeStageVerifiedOnFreshRunner: true,
    freshRunnerWebView2Version: validatedStage.liveRuntime?.version ?? binding.runtimeStage.webView2RuntimeVersion,
    noLaunch: { appLaunched: false, driverServiceStarted: false, guiTested: false },
    missing: [
      'protected first-open/re-open WebDriver session and exact process-tree cleanup proof',
      'native folder selection and copied DemoVault acceptance remain a separate interactive step',
      '#245 two-pane PDF/style/focus-return evidence remains a separate manual step',
    ],
    finalizedAtUtc: new Date(now).toISOString(),
  };
  assertUnderLocalRoot(runnerTemp, receiptPath, 'Protected first-launch receipt');
  await mkdir(path.dirname(receiptPath), { recursive: true });
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  await writeOutputs(env.GITHUB_OUTPUT, {
    protected_precheck: 'passed',
    first_launch_ready: 'false',
    app_launched: 'false',
    driver_service_started: 'false',
    gui_tested: 'false',
    runtime_stage_state: 'verified-on-fresh-runner',
    runtime_stage_manifest_sha256: binding.runtimeStage.manifestSha256,
    webview2_runtime_version: binding.runtimeStage.webView2RuntimeVersion,
    tauri_driver_sha256: binding.runtimeStage.tauriDriverSha256,
    edgedriver_version: binding.runtimeStage.edgeDriverVersion,
    edgedriver_archive_sha256: binding.runtimeStage.edgeDriverArchiveSha256,
    edgedriver_executable_sha256: binding.runtimeStage.edgeDriverExecutableSha256,
  });
  return Object.freeze({ receipt, receiptPath, claimSha256, stage: validatedStage.stage, runtimeStage: binding.runtimeStage });
}

async function writeOutputs(outputPath, entries) {
  if (!outputPath) return;
  for (const [key, value] of Object.entries(entries)) {
    const text = String(value);
    if (/[\r\n]/.test(text)) fail(`Workflow output ${key} contains a newline.`);
    await writeFile(outputPath, `${key}=${text}\n`, { flag: 'a', mode: 0o600 });
  }
}

function parseArgs(args) {
  const result = {};
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token.startsWith('--') || index + 1 >= args.length) fail('CLI arguments must use --name value pairs.');
    const key = token.slice(2).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
    result[key] = args[index + 1];
    index += 1;
  }
  return result;
}

async function readJsonFile(filePath, label) {
  return parseJsonBytes(await readFile(filePath), label);
}

async function runCli() {
  const command = process.argv[2];
  const args = parseArgs(process.argv.slice(3));
  if (command === 'validate-pin') {
    const pin = await readJsonFile(args.pin, 'Candidate pin');
    validatePin(pin, { allowSample: args.mode === 'sample' });
    console.log(`candidate pin valid for ${args.mode === 'sample' ? 'offline sample validation' : 'execution'}`);
    return;
  }
  if (command === 'validate-sample') {
    const pin = await readJsonFile(args.pin, 'Candidate sample pin');
    validatePin(pin, { allowSample: true });
    if (pin.state !== 'sample-only') fail('validate-sample accepts only a sample pin.');
    const artifactRoot = path.resolve(args.artifactRoot);
    const verified = await verifyCandidateFiles({ artifactRoot, pin });
    console.log(
      JSON.stringify(
        {
          state: 'sample-only',
          candidateCommit: pin.candidate.commit,
          candidateRunId: pin.candidate.runId,
          artifactId: pin.candidate.artifactId,
          artifactDigest: pin.candidate.artifactDigest,
          ...verified,
          executableHashSource: pin.candidate.executableHashEvidence,
          executableVerified: verified.executableVerified,
          noLaunch: true,
          executionAuthorized: false,
        },
        null,
        2,
      ),
    );
    return;
  }
  if (command === 'prepare') {
    const pin = await readJsonFile(args.pin, 'Candidate pin');
    const artifactMetadata = await readJsonFile(args.artifactMetadata, 'Actions artifact metadata');
    const buildRunMetadata = await readJsonFile(args.buildRunMetadata, 'Candidate build run metadata');
    const buildJobMetadata = await readJsonFile(args.buildJobMetadata, 'Pinned Windows x64 build job metadata');
    const result = await prepareBindingFromFiles({
      env: process.env,
      pin,
      artifactRoot: args.artifactRoot,
      executablePath: args.executable,
      executableRoot: args.executableRoot,
      artifactMetadata,
      buildRunMetadata,
      buildJobMetadata,
      stageRoot: args.stageRoot,
      bindingPath: args.binding,
    });
    console.log(`Candidate, runtime Stage and driver hashes bound for run ${process.env.GITHUB_RUN_ID}; no app launch performed.`);
    console.log(`binding-payload-sha256=${result.bindingPayloadSha256}`);
    console.log(`runtime-stage-manifest-sha256=${result.binding.runtimeStage.manifestSha256}`);
    console.log(`tauri-driver-sha256=${result.binding.runtimeStage.tauriDriverSha256}`);
    console.log(`webview2-runtime-version=${result.binding.runtimeStage.webView2RuntimeVersion}`);
    console.log(`edgedriver-version=${result.binding.runtimeStage.edgeDriverVersion}`);
    console.log(`edgedriver-archive-sha256=${result.binding.runtimeStage.edgeDriverArchiveSha256}`);
    console.log(`edgedriver-executable-sha256=${result.binding.runtimeStage.edgeDriverExecutableSha256}`);
    return;
  }
  if (command === 'protected-precheck') {
    const pin = await readJsonFile(args.pin, 'Candidate pin');
    const artifactMetadata = await readJsonFile(args.artifactMetadata, 'Binding artifact metadata');
    const bindingBytes = await readFile(args.binding);
    const result = await verifyProtectedBinding({
      env: process.env,
      pin,
      bindingBytes,
      artifactMetadata,
      artifactId: process.env.GATE_BINDING_ARTIFACT_ID,
      artifactDigest: process.env.GATE_BINDING_ARTIFACT_DIGEST,
      artifactName: process.env.GATE_BINDING_ARTIFACT_NAME,
      runtimeStageRoot: args.stageRoot,
      receiptPath: args.receipt,
    });
    console.log(`Protected binding and exact runtime Stage verified; no launch performed: ${result.receipt.status}`);
    return;
  }
  fail('Expected validate-pin, validate-sample, prepare or protected-precheck.');
}

const invokedAsScript =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedAsScript) {
  runCli().catch((error) => {
    console.error(`first-launch 2.3 preflight failed closed: ${error instanceof Error ? error.message : 'unknown error'}`);
    process.exitCode = 1;
  });
}
