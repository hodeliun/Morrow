import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCandidatePackage, parseArgs } from './package-candidate.mjs';
import { prepareAndroidCandidate } from './prepare-android.mjs';

function commitFixture(root) {
  const run = (args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  run(['init']);
  run(['config', 'user.name', 'Candidate Fixture']);
  run(['config', 'user.email', 'candidate-fixture@example.invalid']);
  run(['config', 'commit.gpgsign', 'false']);
  run(['add', '.']);
  run(['commit', '-m', 'synthetic candidate fixture']);
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: root, encoding: 'utf8' }).trim();
  return { commit, tree };
}

test('parses the workflow installer directories', () => {
  const options = parseArgs([
    '--platform',
    'linux',
    '--arch',
    'x64',
    '--output',
    'candidate-output',
    '--bundle-dirs',
    'appimage;deb',
  ]);
  assert.deepEqual(options.bundleDirs, ['appimage', 'deb']);
  assert.equal(options.platform, 'linux');
  assert.equal(options.arch, 'x64');
  assert.equal(options.output, 'candidate-output');
});

test('packages synthetic Linux installers, guide, demo vault and hashes', () => {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'morrow-candidate-package-'));
  const root = path.join(temporary, 'repo');
  const appImage = path.join(root, 'bundle', 'appimage');
  const deb = path.join(root, 'bundle', 'deb');
  mkdirSync(appImage, { recursive: true });
  mkdirSync(deb, { recursive: true });
  mkdirSync(path.join(root, 'docs', 'candidate', 'DemoVault'), { recursive: true });
  writeFileSync(path.join(appImage, 'Morrow_Candidate.AppImage'), 'synthetic-appimage');
  writeFileSync(path.join(deb, 'morrow-candidate.deb'), 'synthetic-deb');
  writeFileSync(path.join(root, 'docs', 'candidate', 'README.md'), 'synthetic guide');
  writeFileSync(path.join(root, 'docs', 'candidate', 'DemoVault', 'Welcome.md'), '# Synthetic vault');
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '2.3.0' }));
  const revision = commitFixture(root);
  const output = path.join(temporary, 'artifact');

  try {
    const manifest = createCandidatePackage({
      root,
      outputDir: output,
      bundleDirs: ['bundle/appimage', 'bundle/deb'],
      platform: 'linux',
      arch: 'x64',
      source: { ref: 'e003/candidate-installers', ...revision },
    });
    const savedManifest = JSON.parse(readFileSync(path.join(output, 'CANDIDATE-MANIFEST.json'), 'utf8'));
    assert.equal(manifest.application.identifier, 'app.morrow.desktop.candidate');
    assert.equal(savedManifest.source.commit, revision.commit);
    assert.equal(savedManifest.source.tree, revision.tree);
    assert.deepEqual(
      savedManifest.files.map((file) => file.path),
      ['DemoVault/Welcome.md', 'Installers/Morrow_Candidate.AppImage', 'Installers/morrow-candidate.deb', 'README-CANDIDATE.md'],
    );
    const installer = savedManifest.files.find((file) => file.path === 'Installers/Morrow_Candidate.AppImage');
    assert.match(installer.sha256, /^[a-f0-9]{64}$/);
    assert.throws(
      () =>
        createCandidatePackage({
          root,
          outputDir: path.join(temporary, 'bad-artifact'),
          bundleDirs: ['bundle/appimage', 'bundle/deb'],
          platform: 'linux',
          arch: 'x64',
          source: { ref: 'e003/candidate-installers', commit: revision.commit, tree: 'f'.repeat(revision.tree.length) },
        }),
      /does not match commit/,
    );
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('records the Android install ID separately from its Tauri identifier', () => {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'morrow-candidate-android-package-'));
  const root = path.join(temporary, 'repo');
  const bundle = path.join(root, 'bundle');
  mkdirSync(bundle, { recursive: true });
  mkdirSync(path.join(root, 'docs', 'candidate', 'DemoVault'), { recursive: true });
  writeFileSync(path.join(bundle, 'morrow-candidate.apk'), 'synthetic-apk');
  writeFileSync(path.join(root, 'docs', 'candidate', 'README.md'), 'synthetic guide');
  writeFileSync(path.join(root, 'docs', 'candidate', 'DemoVault', 'Welcome.md'), '# Synthetic vault');
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '2.3.0' }));
  const revision = commitFixture(root);
  const output = path.join(temporary, 'artifact');

  try {
    const manifest = createCandidatePackage({
      root,
      outputDir: output,
      bundleDirs: ['bundle'],
      platform: 'android',
      arch: 'universal',
      source: { ref: 'e003/candidate-installers', ...revision },
    });
    assert.equal(manifest.application.identifier, 'app.morrow');
    assert.equal(manifest.application.android_application_id, 'app.morrow.candidate');
    assert.deepEqual(manifest.android_generated_overrides, {
      application_id: 'app.morrow.candidate',
      product_name: 'Morrow Candidate',
      compile_sdk: '37.0',
      build_tools: '37.0.0',
    });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('rejects incomplete package matrix output', () => {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'morrow-candidate-package-'));
  const root = path.join(temporary, 'repo');
  const bundle = path.join(root, 'bundle');
  mkdirSync(bundle, { recursive: true });
  try {
    assert.throws(
      () =>
        createCandidatePackage({
          root,
          outputDir: path.join(temporary, 'artifact'),
          bundleDirs: ['bundle'],
          platform: 'windows',
          arch: 'x64',
        }),
      /Missing candidate installer\(s\): \.exe/,
    );
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('uses unique desktop and Android candidate identities', () => {
  const desktop = JSON.parse(readFileSync(new URL('../../src-tauri/tauri.candidate.conf.json', import.meta.url), 'utf8'));
  const android = JSON.parse(readFileSync(new URL('../../src-tauri/tauri.android.candidate.conf.json', import.meta.url), 'utf8'));
  const stable = JSON.parse(readFileSync(new URL('../../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
  const stableAndroid = JSON.parse(readFileSync(new URL('../../src-tauri/tauri.android.conf.json', import.meta.url), 'utf8'));
  assert.notEqual(desktop.identifier, stable.identifier);
  assert.equal(android.identifier, stableAndroid.identifier);
  assert.equal(android.identifier, 'app.morrow');
  assert.equal(android.productName, 'Morrow Candidate');
  assert.equal(desktop.bundle.windows.nsis.installMode, 'currentUser');
});

test('prepares only the generated Android app ID and display labels', () => {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'morrow-candidate-android-'));
  const app = path.join(temporary, 'src-tauri', 'gen', 'android', 'app');
  const resources = path.join(app, 'src', 'main', 'res', 'values');
  mkdirSync(resources, { recursive: true });
  const gradlePath = path.join(app, 'build.gradle.kts');
  const stringsPath = path.join(resources, 'strings.xml');
  const kotlinPath = path.join(app, 'src', 'main', 'java', 'app', 'morrow', 'MainActivity.kt');
  mkdirSync(path.dirname(kotlinPath), { recursive: true });
  writeFileSync(gradlePath, 'android {\n    compileSdk = 37\n    namespace = "app.morrow"\n    defaultConfig {\n        applicationId = "app.morrow"\n    }\n}\n');
  writeFileSync(
    stringsPath,
    '<resources>\n    <string name="app_name">"Morrow"</string>\n    <string name="main_activity_title">"Morrow"</string>\n</resources>\n',
  );
  writeFileSync(kotlinPath, 'package app.morrow\nclass MainActivity\n');
  try {
    const identity = prepareAndroidCandidate({ root: temporary });
    const gradle = readFileSync(gradlePath, 'utf8');
    const strings = readFileSync(stringsPath, 'utf8');
    const kotlin = readFileSync(kotlinPath, 'utf8');
    assert.equal(identity.applicationId, 'app.morrow.candidate');
    assert.equal(identity.namespace, 'app.morrow');
    assert.equal(identity.compileSdk, '37.0');
    assert.match(gradle, /namespace = "app\.morrow"/);
    assert.match(gradle, /applicationId = "app\.morrow\.candidate"/);
    assert.match(gradle, /version = release\(37\)/);
    assert.match(gradle, /minorApiLevel = 0/);
    assert.match(gradle, /buildToolsVersion = "37\.0\.0"/);
    assert.equal((strings.match(/Morrow Candidate/g) ?? []).length, 2);
    assert.equal(kotlin, 'package app.morrow\nclass MainActivity\n');
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('runs the Android candidate CLI in a synthetic project without mutating stable sources', () => {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'morrow-candidate-android-cli-'));
  const root = path.join(temporary, 'repo');
  const app = path.join(root, 'src-tauri', 'gen', 'android', 'app');
  const resources = path.join(app, 'src', 'main', 'res', 'values');
  const scripts = path.join(root, 'scripts', 'candidate');
  const gradlePath = path.join(app, 'build.gradle.kts');
  const stringsPath = path.join(resources, 'strings.xml');
  const kotlinPath = path.join(app, 'src', 'main', 'java', 'app', 'morrow', 'MainActivity.kt');
  const androidConfigPath = path.join(root, 'src-tauri', 'tauri.android.conf.json');
  const gradleFixture = 'android {\n    compileSdk = 37\n    namespace = "app.morrow"\n    defaultConfig {\n        applicationId = "app.morrow"\n    }\n}\n';
  const stringsFixture = '<resources>\n    <string name="app_name">"Morrow"</string>\n    <string name="main_activity_title">"Morrow"</string>\n</resources>\n';
  const kotlinFixture = 'package app.morrow\nclass MainActivity\n';
  const androidConfigFixture = '{"identifier":"app.morrow"}\n';

  mkdirSync(path.dirname(gradlePath), { recursive: true });
  mkdirSync(resources, { recursive: true });
  mkdirSync(path.dirname(kotlinPath), { recursive: true });
  mkdirSync(scripts, { recursive: true });
  mkdirSync(path.dirname(androidConfigPath), { recursive: true });
  copyFileSync(new URL('./prepare-android.mjs', import.meta.url), path.join(scripts, 'prepare-android.mjs'));
  writeFileSync(gradlePath, gradleFixture);
  writeFileSync(stringsPath, stringsFixture);
  writeFileSync(kotlinPath, kotlinFixture);
  writeFileSync(androidConfigPath, androidConfigFixture);

  const checkoutGradle = new URL('../../src-tauri/gen/android/app/build.gradle.kts', import.meta.url);
  const checkoutStrings = new URL('../../src-tauri/gen/android/app/src/main/res/values/strings.xml', import.meta.url);
  const checkoutAndroidConfig = new URL('../../src-tauri/tauri.android.conf.json', import.meta.url);
  const stableCheckoutBefore = [checkoutGradle, checkoutStrings, checkoutAndroidConfig].map((file) => readFileSync(file));

  try {
    const child = spawnSync(process.execPath, [path.join(scripts, 'prepare-android.mjs')], {
      encoding: 'utf8',
      env: { ...process.env, GITHUB_ACTIONS: 'true' },
    });
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /Prepared Android candidate identity app\.morrow\.candidate/);

    const preparedGradle = readFileSync(gradlePath, 'utf8');
    const preparedStrings = readFileSync(stringsPath, 'utf8');
    assert.match(preparedGradle, /namespace = "app\.morrow"/);
    assert.match(preparedGradle, /applicationId = "app\.morrow\.candidate"/);
    assert.match(preparedStrings, /Morrow Candidate/);
    assert.equal(readFileSync(kotlinPath, 'utf8'), kotlinFixture);
    assert.equal(readFileSync(androidConfigPath, 'utf8'), androidConfigFixture);
    assert.deepEqual(
      [checkoutGradle, checkoutStrings, checkoutAndroidConfig].map((file) => readFileSync(file)),
      stableCheckoutBefore,
    );
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
