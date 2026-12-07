import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const REQUIRED_EXTENSIONS = {
  windows: ['.exe'],
  macos: ['.dmg'],
  linux: ['.appimage', '.deb'],
  android: ['.apk'],
};

function digest(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function gitOutput(root, args) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    throw new Error(`Could not verify candidate source revision with git ${args.join(' ')}.`);
  }
}

function verifySourceRevision(root, source) {
  if (!source.commit || !source.tree) {
    throw new Error('Candidate source commit and Git tree are required.');
  }
  const head = gitOutput(root, ['rev-parse', 'HEAD']);
  if (source.commit !== head) {
    throw new Error(`Candidate source commit ${source.commit} does not match checked-out HEAD ${head}.`);
  }
  const commitTree = gitOutput(root, ['rev-parse', '--verify', `${source.commit}^{tree}`]);
  const headTree = gitOutput(root, ['rev-parse', '--verify', 'HEAD^{tree}']);
  if (source.tree !== commitTree || source.tree !== headTree) {
    throw new Error(`Candidate source Git tree ${source.tree} does not match commit ${source.commit} tree ${commitTree}.`);
  }
  return { commit: head, tree: headTree };
}

function filesBelow(directory) {
  if (!existsSync(directory)) throw new Error(`Bundle directory does not exist: ${directory}`);
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? filesBelow(file) : entry.isFile() ? [file] : [];
  });
}

export function parseArgs(argv) {
  const options = { bundleDirs: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--bundle-dir') options.bundleDirs.push(argv[++index]);
    else if (argument === '--bundle-dirs') options.bundleDirs.push(...argv[++index].split(';').filter(Boolean));
    else if (argument.startsWith('--')) options[argument.slice(2)] = argv[++index];
    else throw new Error(`Unexpected argument: ${argument}`);
  }
  return options;
}

export function createCandidatePackage({
  root = ROOT,
  outputDir,
  bundleDirs,
  platform,
  arch,
  source = {},
}) {
  const expected = REQUIRED_EXTENSIONS[platform];
  if (!expected) throw new Error(`Unsupported candidate platform: ${platform}`);
  if (!arch) throw new Error('Candidate architecture is required.');
  if (!outputDir) throw new Error('Candidate output directory is required.');
  if (!bundleDirs?.length) throw new Error('At least one bundle directory is required.');

  const output = path.resolve(outputDir);
  if (existsSync(output) && readdirSync(output).length > 0) {
    throw new Error(`Candidate output directory must be empty: ${output}`);
  }

  const candidates = bundleDirs.flatMap((directory) => filesBelow(path.resolve(root, directory)));
  const byExtension = new Map();
  for (const file of candidates) {
    const extension = path.extname(file).toLowerCase();
    if (!expected.includes(extension)) continue;
    if (byExtension.has(extension)) {
      throw new Error(`Expected one ${extension} installer, found more than one.`);
    }
    byExtension.set(extension, file);
  }
  const missing = expected.filter((extension) => !byExtension.has(extension));
  if (missing.length) throw new Error(`Missing candidate installer(s): ${missing.join(', ')}`);
  const verifiedSource = verifySourceRevision(root, source);
  mkdirSync(output, { recursive: true });

  const installersDir = path.join(output, 'Installers');
  mkdirSync(installersDir);
  for (const file of byExtension.values()) copyFileSync(file, path.join(installersDir, path.basename(file)));

  const guide = path.join(root, 'docs', 'candidate', 'README.md');
  const demoVault = path.join(root, 'docs', 'candidate', 'DemoVault');
  if (!existsSync(guide) || !existsSync(demoVault)) throw new Error('Candidate guide or demo vault is missing.');
  copyFileSync(guide, path.join(output, 'README-CANDIDATE.md'));
  cpSync(demoVault, path.join(output, 'DemoVault'), { recursive: true });

  const packageJson = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const android = platform === 'android';
  const identity = android ? 'app.morrow' : 'app.morrow.desktop.candidate';
  const packagedFiles = filesBelow(output)
    .map((file) => ({
      path: path.relative(output, file).split(path.sep).join('/'),
      size_bytes: statSync(file).size,
      sha256: digest(file),
    }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const manifest = {
    schema_version: 1,
    channel: 'candidate',
    application: {
      product_name: 'Morrow Candidate',
      version: packageJson.version,
      identifier: identity,
      android_application_id: android ? 'app.morrow.candidate' : undefined,
      automatic_updates: 'disabled',
    },
    android_generated_overrides: android
      ? {
          application_id: 'app.morrow.candidate',
          product_name: 'Morrow Candidate',
          compile_sdk: '37.0',
          build_tools: '37.0.0',
        }
      : undefined,
    target: { platform, arch },
    source: {
      repository: source.repository ?? 'hodeliun/Morrow',
      ref: source.ref ?? 'local',
      commit: verifiedSource.commit,
      tree: verifiedSource.tree,
      run_id: source.runId ?? null,
      run_attempt: source.runAttempt ?? null,
    },
    files: packagedFiles,
  };
  writeFileSync(path.join(output, 'CANDIDATE-MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const manifest = createCandidatePackage({
      outputDir: options.output,
      bundleDirs: options.bundleDirs,
      platform: options.platform,
      arch: options.arch,
      source: {
        repository: process.env.GITHUB_REPOSITORY,
        ref: process.env.GITHUB_REF_NAME,
        commit: process.env.CANDIDATE_SOURCE_SHA || process.env.GITHUB_SHA,
        tree: process.env.CANDIDATE_SOURCE_TREE,
        runId: process.env.GITHUB_RUN_ID,
        runAttempt: process.env.GITHUB_RUN_ATTEMPT,
      },
    });
    process.stdout.write(`Packaged ${manifest.files.length} candidate files for ${manifest.target.platform}/${manifest.target.arch}.\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
