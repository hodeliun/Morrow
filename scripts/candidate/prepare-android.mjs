import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

function replaceExactlyOnce(source, pattern, replacement, description) {
  const matches = [...source.matchAll(pattern)];
  if (matches.length !== 1) {
    throw new Error(`Expected one stable ${description} in generated Android project; found ${matches.length}.`);
  }
  return source.replace(pattern, replacement);
}

export function prepareAndroidCandidate({ root = ROOT } = {}) {
  const gradlePath = path.join(root, 'src-tauri', 'gen', 'android', 'app', 'build.gradle.kts');
  const stringsPath = path.join(root, 'src-tauri', 'gen', 'android', 'app', 'src', 'main', 'res', 'values', 'strings.xml');
  let gradle = readFileSync(gradlePath, 'utf8').replace(/\r\n/g, '\n');
  let strings = readFileSync(stringsPath, 'utf8').replace(/\r\n/g, '\n');

  gradle = replaceExactlyOnce(
    gradle,
    /^([ \t]*namespace[ \t]*=[ \t]*)"app\.morrow"([ \t]*)$/gm,
    '$1"app.morrow"$2',
    'app.morrow namespace',
  );
  gradle = replaceExactlyOnce(
    gradle,
    /^([ \t]*)compileSdk[ \t]*=[ \t]*37[ \t]*$/gm,
    '$1compileSdk {\n$1    version = release(37) {\n$1        minorApiLevel = 0\n$1    }\n$1}\n$1buildToolsVersion = "37.0.0"',
    'compileSdk 37.0 configuration',
  );

  gradle = replaceExactlyOnce(
    gradle,
    /^(\s*applicationId\s*=\s*)"app\.morrow"(\s*)$/gm,
    '$1"app.morrow.candidate"$2',
    'applicationId',
  );
  strings = replaceExactlyOnce(
    strings,
    /(<string name="app_name">)"Morrow"(<\/string>)/g,
    '$1"Morrow Candidate"$2',
    'app_name',
  );
  strings = replaceExactlyOnce(
    strings,
    /(<string name="main_activity_title">)"Morrow"(<\/string>)/g,
    '$1"Morrow Candidate"$2',
    'main_activity_title',
  );

  writeFileSync(gradlePath, gradle);
  writeFileSync(stringsPath, strings);
  return {
    applicationId: 'app.morrow.candidate',
    appName: 'Morrow Candidate',
    namespace: 'app.morrow',
    compileSdk: '37.0',
    buildTools: '37.0.0',
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.env.GITHUB_ACTIONS !== 'true') {
    process.stderr.write('Prepare the generated Android candidate project only in the isolated GitHub runner.\n');
    process.exitCode = 1;
  } else {
    try {
      const identity = prepareAndroidCandidate();
      process.stdout.write(`Prepared Android candidate identity ${identity.applicationId}.\n`);
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
  }
}
