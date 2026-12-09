import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import {
  assertRunnerTempOutsideWorkspace,
  assertWindowsLocalPath,
  sha256,
} from './windows-run-gate.mjs';

const HEX_40 = /^[0-9a-f]{40}$/;
const HEX_64 = /^[0-9a-f]{64}$/;
const RUN_ID = /^[1-9][0-9]{0,19}$/;
const DRIVER_VERSION = '2.1.0';
const WEBVIEW2_GUID = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
const EDGE_CATALOG_URL = 'https://msedgedriver.microsoft.com/listing.json';
const EDGE_ROOT_URL = 'https://msedgedriver.microsoft.com';
const EDGE_SOURCE_PAGE_URL = 'https://developer.microsoft.com/en-us/microsoft-edge/tools/webdriver';
const CARGO_SOURCE_URL = 'https://crates.io/crates/tauri-driver/2.1.0';
const CARGO_INSTALL_COMMAND = 'cargo install tauri-driver --version 2.1.0 --locked --root <tool-stage>';
const MAX_CATALOG_BYTES = 8 * 1024 * 1024;
const MAX_EDGE_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 512;
const MAX_ZIP_TOTAL_BYTES = 128 * 1024 * 1024;
const RUNTIME_STAGE_SCHEMA = 'morrow.e003.g81.first-launch-runtime-stage.v1';

export class RuntimeStageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RuntimeStageError';
  }
}

function fail(message) {
  throw new RuntimeStageError(message);
}

function exactKeys(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object.`);
  if (JSON.stringify(Object.keys(value).sort()) !== JSON.stringify([...keys].sort())) {
    fail(`${label} has missing or unexpected fields.`);
  }
}

function sha(value, label) {
  if (typeof value !== 'string' || !HEX_64.test(value)) fail(`${label} is not a SHA-256 digest.`);
  return value;
}

function sha40(value, label) {
  if (typeof value !== 'string' || !HEX_40.test(value)) fail(`${label} is not a Git SHA.`);
  return value;
}

function validRelativePath(value, label) {
  if (typeof value !== 'string' || !value || value.trim() !== value || value.includes('\\') || value.includes('\0') ||
      value.startsWith('/') || /^[A-Za-z]:/.test(value) || value.split('/').some((part) => !part || part === '.' || part === '..')) {
    fail(`${label} is not a safe relative POSIX path.`);
  }
  return value;
}

function parseUtc(value, label) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?(?:Z|\+00:00)$/.test(value)) {
    fail(`${label} is not an explicit UTC timestamp.`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) fail(`${label} is invalid.`);
  return parsed;
}

function safeName(entryName, isDirectory = false) {
  let name = entryName;
  if (isDirectory && name.endsWith('/')) name = name.slice(0, -1);
  if (!name || name.includes('\\') || name.includes('\0') || name.startsWith('/') || /^[A-Za-z]:/.test(name) ||
      name.split('/').some((part) => !part || part === '.' || part === '..')) {
    fail('EdgeDriver archive contains an unsafe entry path.');
  }
  return name;
}

function asBytes(value, label) {
  if (!(Buffer.isBuffer(value) || value instanceof Uint8Array)) fail(`${label} must be bytes.`);
  return Buffer.from(value);
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function findEndOfCentralDirectory(bytes) {
  const minimum = Math.max(0, bytes.length - 65_557);
  for (let offset = bytes.length - 22; offset >= minimum; offset -= 1) {
    if (bytes.readUInt32LE(offset) === 0x06054b50) {
      const commentLength = bytes.readUInt16LE(offset + 20);
      if (offset + 22 + commentLength === bytes.length) return offset;
    }
  }
  fail('EdgeDriver ZIP has no unambiguous end-of-central-directory record.');
}

export function extractEdgeDriverZip(archiveValue) {
  const archive = asBytes(archiveValue, 'EdgeDriver archive');
  if (archive.length <= 0 || archive.length > MAX_EDGE_ARCHIVE_BYTES) fail('EdgeDriver ZIP is empty or too large.');
  const endOffset = findEndOfCentralDirectory(archive);
  const diskNumber = archive.readUInt16LE(endOffset + 4);
  const centralDisk = archive.readUInt16LE(endOffset + 6);
  const entriesOnDisk = archive.readUInt16LE(endOffset + 8);
  const entryCount = archive.readUInt16LE(endOffset + 10);
  const centralSize = archive.readUInt32LE(endOffset + 12);
  const centralOffset = archive.readUInt32LE(endOffset + 16);
  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== entryCount || entryCount <= 0 ||
      entryCount > MAX_ZIP_ENTRIES || centralSize === 0xffffffff || centralOffset === 0xffffffff ||
      centralOffset + centralSize !== endOffset) {
    fail('EdgeDriver ZIP uses unsupported multi-disk, ZIP64 or malformed central-directory metadata.');
  }

  const files = [];
  const names = new Set();
  let offset = centralOffset;
  let totalBytes = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > endOffset || archive.readUInt32LE(offset) !== 0x02014b50) {
      fail('EdgeDriver ZIP central directory is truncated or malformed.');
    }
    const madeBy = archive.readUInt16LE(offset + 4);
    const flags = archive.readUInt16LE(offset + 8);
    const method = archive.readUInt16LE(offset + 10);
    const expectedCrc = archive.readUInt32LE(offset + 16);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const uncompressedSize = archive.readUInt32LE(offset + 24);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const diskStart = archive.readUInt16LE(offset + 34);
    const externalAttributes = archive.readUInt32LE(offset + 38);
    const localOffset = archive.readUInt32LE(offset + 42);
    const recordEnd = offset + 46 + nameLength + extraLength + commentLength;
    if (recordEnd > endOffset || diskStart !== 0 || compressedSize === 0xffffffff || uncompressedSize === 0xffffffff ||
        localOffset === 0xffffffff || (flags & 0x0001) !== 0 || (flags & 0x0040) !== 0) {
      fail('EdgeDriver ZIP entry is encrypted, ZIP64 or malformed.');
    }
    const nameBytes = archive.subarray(offset + 46, offset + 46 + nameLength);
    let name;
    try {
      name = new TextDecoder((flags & 0x0800) === 0 ? 'utf-8' : 'utf-8', { fatal: true }).decode(nameBytes);
    } catch {
      fail('EdgeDriver ZIP entry path is not valid UTF-8.');
    }
    const isDirectory = name.endsWith('/');
    const relativeName = safeName(name, isDirectory);
    const normalizedName = relativeName.toLowerCase();
    if (names.has(normalizedName)) fail('EdgeDriver ZIP repeats an entry path case-insensitively.');
    names.add(normalizedName);
    if ((madeBy >>> 8) === 3) {
      const unixMode = externalAttributes >>> 16;
      const fileType = unixMode & 0o170000;
      if (fileType === 0o120000) fail('EdgeDriver ZIP contains a symbolic link.');
    }
    if (isDirectory) {
      if (uncompressedSize !== 0 || compressedSize !== 0) fail('EdgeDriver ZIP contains a non-empty directory entry.');
      if (relativeName !== 'Driver_Notes') fail('EdgeDriver ZIP contains an unexpected directory.');
      offset = recordEnd;
      continue;
    }
    if (uncompressedSize > MAX_ZIP_TOTAL_BYTES || totalBytes + uncompressedSize > MAX_ZIP_TOTAL_BYTES) {
      fail('EdgeDriver ZIP exceeds its uncompressed byte limit.');
    }
    if (localOffset + 30 > centralOffset || archive.readUInt32LE(localOffset) !== 0x04034b50) {
      fail('EdgeDriver ZIP local file record is malformed.');
    }
    const localFlags = archive.readUInt16LE(localOffset + 6);
    const localMethod = archive.readUInt16LE(localOffset + 8);
    const localNameLength = archive.readUInt16LE(localOffset + 26);
    const localExtraLength = archive.readUInt16LE(localOffset + 28);
    const localNameStart = localOffset + 30;
    const dataOffset = localNameStart + localNameLength + localExtraLength;
    const localName = archive.subarray(localNameStart, localNameStart + localNameLength);
    if (localFlags !== flags || localMethod !== method || localNameLength !== nameBytes.length || !localName.equals(nameBytes) ||
        dataOffset + compressedSize > centralOffset) {
      fail('EdgeDriver ZIP local and central records disagree.');
    }
    let contents;
    try {
      const compressed = archive.subarray(dataOffset, dataOffset + compressedSize);
      if (method === 0) contents = Buffer.from(compressed);
      else if (method === 8) contents = inflateRawSync(compressed, { maxOutputLength: MAX_ZIP_TOTAL_BYTES });
      else fail('EdgeDriver ZIP uses an unsupported compression method.');
    } catch (error) {
      if (error instanceof RuntimeStageError) throw error;
      fail('EdgeDriver ZIP entry could not be decompressed safely.');
    }
    if (contents.length !== uncompressedSize || crc32(contents) !== expectedCrc) {
      fail('EdgeDriver ZIP entry size or CRC-32 does not match its central directory.');
    }
    totalBytes += contents.length;
    files.push(Object.freeze({ path: relativeName, bytes: contents }));
    offset = recordEnd;
  }
  if (offset !== endOffset) fail('EdgeDriver ZIP has an unexpected central-directory trailer.');
  const executables = files.filter((entry) => path.posix.extname(entry.path).toLowerCase() === '.exe');
  const driver = files.filter((entry) => entry.path === 'msedgedriver.exe');
  const nestedNotices = new Set(['Driver_Notes/credits.html', 'Driver_Notes/EULA', 'Driver_Notes/LICENSE']);
  if (driver.length !== 1 || executables.length !== 1 ||
      files.some((entry) => entry.path.includes('/') && !nestedNotices.has(entry.path))) {
    fail('EdgeDriver ZIP must contain one root msedgedriver.exe and no other executables or unrecognized nested files.');
  }
  const driverBytes = driver[0].bytes;
  if (driverBytes.length < 128 || driverBytes.toString('ascii', 0, 2) !== 'MZ') fail('EdgeDriver executable is not a PE file.');
  const peOffset = driverBytes.readUInt32LE(0x3c);
  if (peOffset + 6 > driverBytes.length || driverBytes.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0' ||
      driverBytes.readUInt16LE(peOffset + 4) !== 0x8664) {
    fail('EdgeDriver executable is not a PE32+ x64 image.');
  }
  return Object.freeze({
    archiveSha256: sha256(archive),
    archiveSizeBytes: archive.length,
    files: Object.freeze(files.map((entry) => Object.freeze({ path: entry.path, sizeBytes: entry.bytes.length, sha256: sha256(entry.bytes) }))),
    driverBytes,
    driverSha256: sha256(driverBytes),
    driverSizeBytes: driverBytes.length,
  });
}

export function observeWebView2Runtime(readRegistry) {
  if (typeof readRegistry !== 'function') fail('A registry reader is required for the WebView2 observation.');
  const locations = [
    {
      hive: 'LocalMachine',
      path: `SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\${WEBVIEW2_GUID}`,
      registryPath: `HKLM64\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\${WEBVIEW2_GUID}`,
    },
    {
      hive: 'CurrentUser',
      path: `Software\\Microsoft\\EdgeUpdate\\Clients\\${WEBVIEW2_GUID}`,
      registryPath: `HKCU64\\Software\\Microsoft\\EdgeUpdate\\Clients\\${WEBVIEW2_GUID}`,
    },
  ];
  const present = locations.map((location) => ({ ...location, ...readRegistry(location) })).filter((item) => item.present === true);
  if (!present.length) fail('WebView2 Evergreen Runtime pv was not found in the approved 64-bit registry locations.');
  const versions = [];
  for (const entry of present) {
    if (entry.kind !== 'REG_SZ' || typeof entry.value !== 'string' || !/^\d+\.\d+\.\d+\.\d+$/.test(entry.value)) {
      fail('A present WebView2 registry key has a missing, non-string or malformed pv value.');
    }
    const components = entry.value.split('.').map(Number);
    if (components.length !== 4 || components.some((component) => !Number.isSafeInteger(component)) || components.every((component) => component === 0)) {
      fail('A present WebView2 registry pv value is invalid or zero.');
    }
    versions.push(entry.value);
  }
  if (new Set(versions).size !== 1) fail('The machine/user WebView2 pv values disagree; Stage refuses ambiguous runtime selection.');
  return Object.freeze({
    version: versions[0],
    observedAtUtc: new Date().toISOString(),
    sources: Object.freeze(present.map(({ registryPath, value }) => Object.freeze({ registryPath, version: value }))),
  });
}

export function parseEdgeDriverCatalog(catalogBytesValue, runtimeVersion, { now = Date.now() } = {}) {
  const catalogBytes = asBytes(catalogBytesValue, 'Microsoft EdgeDriver catalog');
  if (catalogBytes.length <= 0 || catalogBytes.length > MAX_CATALOG_BYTES) fail('EdgeDriver catalog is empty or exceeds its byte limit.');
  if (typeof runtimeVersion !== 'string' || !/^\d+\.\d+\.\d+\.\d+$/.test(runtimeVersion)) fail('Observed WebView2 version is malformed.');
  let catalog;
  try { catalog = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(catalogBytes)); }
  catch { fail('Official EdgeDriver catalog is not valid UTF-8 JSON.'); }
  exactKeys(catalog, ['generatedAt', 'items'], 'Official EdgeDriver catalog');
  const generatedAtMs = parseUtc(catalog.generatedAt, 'EdgeDriver catalog generatedAt');
  if (generatedAtMs > now + 5 * 60 * 1000) fail('EdgeDriver catalog timestamp is in the future.');
  if (!Array.isArray(catalog.items) || catalog.items.length === 0 || catalog.items.length > 100_000) {
    fail('Official EdgeDriver catalog item count is invalid.');
  }
  const seen = new Set();
  const matching = [];
  const [runtimeMajor, runtimeMinor, runtimeBuild] = runtimeVersion.split('.').slice(0, 3).map(Number);
  for (const item of catalog.items) {
    exactKeys(item, ['name', 'isDirectory', 'contentLength', 'lastModified'], 'EdgeDriver catalog item');
    if (item.isDirectory !== false || !Number.isSafeInteger(item.contentLength) || item.contentLength <= 0 || typeof item.name !== 'string') {
      fail('Official EdgeDriver catalog contains an invalid item.');
    }
    const modifiedAtMs = parseUtc(item.lastModified, 'EdgeDriver item lastModified');
    if (modifiedAtMs > generatedAtMs) fail('An EdgeDriver catalog item postdates catalog generation.');
    if (seen.has(item.name.toLowerCase())) fail('Official EdgeDriver catalog repeats an item name.');
    seen.add(item.name.toLowerCase());
    const match = /^(\d+\.\d+\.\d+\.\d+)\/(edgedriver_(arm64|win32|win64|linux64|mac64|mac64_m1)\.zip)$/.exec(item.name);
    if (match) {
      const versionParts = match[1].split('.').map(Number);
      if (versionParts.some((part) => !Number.isSafeInteger(part))) fail('Official EdgeDriver catalog contains an invalid version.');
      if (match[2] === 'edgedriver_win64.zip' && versionParts[0] === runtimeMajor &&
          versionParts[1] === runtimeMinor && versionParts[2] === runtimeBuild) {
        matching.push({
          version: match[1],
          parts: versionParts,
          contentLength: item.contentLength,
          lastModified: item.lastModified,
        });
      }
    } else if (!/^wpt-mojom\/\d+\.\d+\.\d+\.\d+\/linux64\/mojojs\.zip$/.test(item.name) &&
      !/^LATEST_(?:BETA|CANARY|DEV|EXTENDEDSTABLE|STABLE|RELEASE_\d+(?:_(?:LINUX|MACOS|WINDOWS))?)$/.test(item.name) &&
      !['EMPTY', 'EULA', 'credits.html', 'listing.json'].includes(item.name)) {
      fail('Official EdgeDriver catalog contains an unknown or malformed item name.');
    }
  }
  if (!matching.length) fail('Official EdgeDriver catalog has no x64 driver matching the WebView2 first three version components.');
  matching.sort((left, right) => {
    for (let index = 0; index < 4; index += 1) {
      if (left.parts[index] !== right.parts[index]) return right.parts[index] - left.parts[index];
    }
    return 0;
  });
  const selected = matching[0];
  if (selected.contentLength > MAX_EDGE_ARCHIVE_BYTES) fail('Selected EdgeDriver archive exceeds its byte limit.');
  return Object.freeze({
    version: selected.version,
    runtimeVersion,
    compatibleFirstThreeComponents: `${runtimeMajor}.${runtimeMinor}.${runtimeBuild}`,
    sourcePageUrl: EDGE_SOURCE_PAGE_URL,
    sourceCatalogUrl: EDGE_CATALOG_URL,
    downloadUrl: `${EDGE_ROOT_URL}/${selected.version}/edgedriver_win64.zip`,
    catalogGeneratedAtUtc: catalog.generatedAt,
    catalogSizeBytes: catalogBytes.length,
    catalogItemCount: catalog.items.length,
    catalogSha256: sha256(catalogBytes),
    selectedLastModified: selected.lastModified,
    expectedArchiveBytes: selected.contentLength,
  });
}

function readWebView2RegistryWindows(location) {
  if (process.platform !== 'win32') fail('WebView2 registry observation can run only on the Windows runner.');
  const hive = location.hive === 'LocalMachine' ? 'HKLM' : 'HKCU';
  const result = spawnSync('reg.exe', ['query', `${hive}\\${location.path}`, '/v', 'pv'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
    maxBuffer: 32 * 1024,
  });
  if (result.error) fail('WebView2 registry query failed safely.');
  if (result.status !== 0) {
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    if (/unable to find the specified registry key or value/i.test(output)) return { present: false, value: null, kind: null };
    fail('WebView2 registry query failed or was denied.');
  }
  const match = /^\s*pv\s+REG_SZ\s+([^\r\n]+)\s*$/im.exec(result.stdout ?? '');
  if (!match) return { present: true, value: null, kind: 'MISSING_PV' };
  return { present: true, value: match[1].trim(), kind: 'REG_SZ' };
}

export function observeInstalledWebView2Runtime() {
  return observeWebView2Runtime(readWebView2RegistryWindows);
}

async function fetchOfficialBytes(url, { maxBytes, contentType, fetchImpl = globalThis.fetch }) {
  const target = new URL(url);
  if (target.protocol !== 'https:' || target.host !== 'msedgedriver.microsoft.com' || target.username || target.password || target.hash) {
    fail('An EdgeDriver request URL is outside the fixed official HTTPS origin.');
  }
  const response = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(120_000) });
  if (response.status !== 200 || response.url !== url) fail('Official EdgeDriver request failed or redirected.');
  const responseType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType && responseType !== contentType) fail('Official EdgeDriver response has an unexpected Content-Type.');
  const declaredLength = response.headers.get('content-length');
  if (declaredLength !== null && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > maxBytes)) {
    fail('Official EdgeDriver response declares an invalid or oversized body.');
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0 || bytes.length > maxBytes || (declaredLength !== null && Number(declaredLength) !== bytes.length)) {
    fail('Official EdgeDriver response body length is invalid.');
  }
  return bytes;
}

async function runBoundedProcess(executable, args, { cwd, env, timeoutMs = 900_000, outputLimitBytes = 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(executable, args, { cwd, env, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      reject(new RuntimeStageError('A pinned Stage process could not be started.'));
      return;
    }
    const stdout = [];
    const stderr = [];
    let total = 0;
    let failure = null;
    const append = (target) => (chunk) => {
      total += chunk.length;
      if (total > outputLimitBytes) {
        failure = new RuntimeStageError('A bounded Stage process exceeded its output limit.');
        stopTree();
        return;
      }
      target.push(Buffer.from(chunk));
    };
    const stopTree = () => {
      if (!child.pid) return;
      if (process.platform === 'win32') {
        spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5_000, stdio: 'ignore' });
      } else {
        try { child.kill('SIGKILL'); } catch { }
      }
    };
    child.stdout.on('data', append(stdout));
    child.stderr.on('data', append(stderr));
    const timer = setTimeout(() => {
      failure = new RuntimeStageError('A bounded Stage process exceeded its time limit.');
      stopTree();
    }, timeoutMs);
    child.once('error', () => {
      clearTimeout(timer);
      reject(new RuntimeStageError('A pinned Stage process could not be started.'));
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (failure) {
        reject(failure);
        return;
      }
      resolve({
        exitCode: code,
        signal,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
  });
}

function windowsEnvironmentForStage(stageRoot, cargoBin) {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !path.win32.isAbsolute(systemRoot)) fail('The Windows runner SystemRoot is unavailable.');
  const cargoHome = path.join(stageRoot, 'cargo-home');
  const targetDir = path.join(stageRoot, 'cargo-target');
  const workDir = path.join(stageRoot, 'cargo-work');
  const env = {
    SystemRoot: systemRoot,
    WINDIR: systemRoot,
    PATH: [cargoBin, path.join(systemRoot, 'System32'), systemRoot].join(path.delimiter),
    CARGO_HOME: cargoHome,
    CARGO_TARGET_DIR: targetDir,
    HOME: cargoHome,
    USERPROFILE: cargoHome,
    TEMP: workDir,
    TMP: workDir,
    RUSTUP_HOME: process.env.RUSTUP_HOME ?? '',
    RUSTUP_TOOLCHAIN: process.env.RUSTUP_TOOLCHAIN ?? '',
  };
  for (const key of Object.keys(env)) if (!env[key]) delete env[key];
  return { env, cargoHome, targetDir, workDir };
}

async function prepareTauriDriver(stageRoot, { cargoPath, processRunner = runBoundedProcess }) {
  let cargo = cargoPath;
  if (!cargo) {
    const where = spawnSync('where.exe', ['cargo.exe'], { encoding: 'utf8', windowsHide: true, timeout: 10_000, maxBuffer: 32 * 1024 });
    if (where.status !== 0) fail('Cargo is unavailable on the Windows runner.');
    cargo = where.stdout.split(/\r?\n/).find((line) => line.trim())?.trim();
  }
  const cargoFull = path.win32.resolve(cargo);
  if (path.win32.basename(cargoFull).toLowerCase() !== 'cargo.exe') fail('Cargo path is not a canonical cargo.exe.');
  const toolRoot = path.join(stageRoot, 'tool-stage');
  const cargoBin = path.win32.dirname(cargoFull);
  const scoped = windowsEnvironmentForStage(stageRoot, cargoBin);
  await Promise.all([toolRoot, scoped.cargoHome, scoped.targetDir, scoped.workDir].map((target) => mkdir(target, { recursive: false })));
  const cargoVersion = await processRunner(cargoFull, ['--version'], {
    cwd: scoped.workDir,
    env: scoped.env,
    timeoutMs: 30_000,
    outputLimitBytes: 8192,
  });
  if (cargoVersion.exitCode !== 0 || !/^cargo \d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?: \([^\r\n]+\))?\r?\n?$/.test(cargoVersion.stdout)) {
    fail('Cargo did not return one bounded version line.');
  }
  const install = await processRunner(cargoFull, [
    'install', 'tauri-driver', '--version', DRIVER_VERSION, '--locked', '--root', toolRoot,
  ], {
    cwd: scoped.workDir,
    env: scoped.env,
    timeoutMs: 900_000,
    outputLimitBytes: 4 * 1024 * 1024,
  });
  if (install.exitCode !== 0) fail('Cargo could not build the exact tauri-driver 2.1.0 pin.');
  const listing = await processRunner(cargoFull, ['install', '--list', '--root', toolRoot], {
    cwd: scoped.workDir,
    env: scoped.env,
    timeoutMs: 30_000,
    outputLimitBytes: 32 * 1024,
  });
  if (listing.exitCode !== 0 || !/^tauri-driver v2\.1\.0:\s*$/m.test(listing.stdout + listing.stderr)) {
    fail('Cargo install --list did not identify exactly tauri-driver 2.1.0.');
  }
  const executablePath = path.join(toolRoot, 'bin', 'tauri-driver.exe');
  const executableBytes = await readFile(executablePath);
  if (executableBytes.length < 128 || executableBytes.toString('ascii', 0, 2) !== 'MZ') fail('Staged tauri-driver is not a PE executable.');
  const peOffset = executableBytes.readUInt32LE(0x3c);
  if (peOffset + 6 > executableBytes.length || executableBytes.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0' ||
      executableBytes.readUInt16LE(peOffset + 4) !== 0x8664) fail('Staged tauri-driver is not PE32+ x64.');
  const destination = path.join(stageRoot, 'drivers', 'tauri-driver.exe');
  await copyFile(executablePath, destination, 0);
  return Object.freeze({
    version: DRIVER_VERSION,
    source: 'crates.io',
    sourceUrl: CARGO_SOURCE_URL,
    downloadUrl: 'https://crates.io/api/v1/crates/tauri-driver/2.1.0/download',
    cargoVersion: cargoVersion.stdout.trim(),
    installCommand: CARGO_INSTALL_COMMAND,
    path: 'drivers/tauri-driver.exe',
    sizeBytes: executableBytes.length,
    sha256: sha256(executableBytes),
    serviceStarted: false,
  });
}

async function discoverEdgeDriver(stageRoot, runtime, { fetchImpl = globalThis.fetch, processRunner = runBoundedProcess } = {}) {
  const catalogBytes = await fetchOfficialBytes(EDGE_CATALOG_URL, {
    maxBytes: MAX_CATALOG_BYTES,
    contentType: 'application/json',
    fetchImpl,
  });
  const selection = parseEdgeDriverCatalog(catalogBytes, runtime.version);
  const archiveBytes = await fetchOfficialBytes(selection.downloadUrl, {
    maxBytes: selection.expectedArchiveBytes,
    fetchImpl,
  });
  if (archiveBytes.length !== selection.expectedArchiveBytes) fail('EdgeDriver ZIP length differs from official catalog metadata.');
  const extracted = extractEdgeDriverZip(archiveBytes);
  const driverPath = path.join(stageRoot, 'drivers', 'msedgedriver.exe');
  const archivePath = path.join(stageRoot, 'drivers', 'edgedriver_win64.zip');
  await writeFile(driverPath, extracted.driverBytes, { flag: 'wx', mode: 0o700 });
  await writeFile(archivePath, archiveBytes, { flag: 'wx', mode: 0o600 });
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !path.win32.isAbsolute(systemRoot)) fail('SystemRoot is required for the static EdgeDriver version probe.');
  const powershell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // FileVersionInfo reads a resource from the pinned PE. Do not execute msedgedriver in Stage.
  const readVersion = [
    "$ErrorActionPreference = 'Stop'",
    '$info = [Diagnostics.FileVersionInfo]::GetVersionInfo($env:MORROW_FIRST_LAUNCH_EDGE_PE)',
    "$version = '{0}.{1}.{2}.{3}' -f $info.FileMajorPart, $info.FileMinorPart, $info.FileBuildPart, $info.FilePrivatePart",
    "if ($info.FileDescription -cne 'Microsoft Edge WebDriver' -or $info.FileVersion -cne $version -or $info.ProductVersion -cne $version) { throw 'Unexpected EdgeDriver file identity.' }",
    '[Console]::WriteLine($version)',
  ].join('; ');
  const probe = await processRunner(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', readVersion], {
    cwd: path.join(stageRoot, 'drivers'),
    env: {
      SystemRoot: systemRoot,
      WINDIR: systemRoot,
      PATH: [path.join(systemRoot, 'System32'), systemRoot].join(path.delimiter),
      TEMP: path.join(stageRoot, 'drivers'),
      TMP: path.join(stageRoot, 'drivers'),
      MORROW_FIRST_LAUNCH_EDGE_PE: driverPath,
    },
    timeoutMs: 15_000,
    outputLimitBytes: 8192,
  });
  const versionMatch = /^(\d+\.\d+\.\d+\.\d+)\r?\n?$/.exec(probe.stdout);
  if (probe.exitCode !== 0 || !versionMatch || versionMatch[1] !== selection.version) {
    fail('EdgeDriver PE file version differs from the selected official version.');
  }
  const archivePathCheck = await readFile(archivePath);
  const driverPathCheck = await readFile(driverPath);
  if (sha256(archivePathCheck) !== extracted.archiveSha256 || sha256(driverPathCheck) !== extracted.driverSha256) {
    fail('EdgeDriver bytes changed before Stage receipt creation.');
  }
  return Object.freeze({
    ...selection,
    archivePath: 'drivers/edgedriver_win64.zip',
    archiveSizeBytes: extracted.archiveSizeBytes,
    archiveSha256: extracted.archiveSha256,
    path: 'drivers/msedgedriver.exe',
    executableSizeBytes: extracted.driverSizeBytes,
    executableSha256: extracted.driverSha256,
    versionProbe: `PE FileVersion ${selection.version}`,
    versionProbeExitCode: probe.exitCode,
    serviceStarted: false,
  });
}

function validateApprovedStagePin(pin, { now = Date.now() } = {}) {
  if (!pin || pin.state !== 'approved' || pin.fixtureOnly !== false || !pin.candidate) {
    fail('No reviewed production 2.3 candidate is pinned; runtime Stage cannot start.');
  }
  if (pin.candidate.repository !== 'hodeliun/Morrow' || pin.candidate.ref !== 'e003/candidate-installers' ||
      pin.candidate.application?.version !== '2.3.0' || pin.candidate.application?.identifier !== 'app.morrow.desktop.candidate') {
    fail('Runtime Stage candidate identity is not the reviewed 2.3.0 desktop candidate.');
  }
  if (pin.candidate.commit === 'a5df83921623fc446a130bd2851646c0e9b0b83a' ||
      pin.candidate.runId === '47753445321' || pin.candidate.artifactId === '16031393305') {
    fail('The known a5df839 sample cannot be promoted into runtime Stage.');
  }
  if (!RUN_ID.test(pin.candidate.runId) || pin.candidate.runAttempt !== '1' || !RUN_ID.test(pin.candidate.artifactId) ||
      !HEX_40.test(pin.candidate.commit) || !HEX_40.test(pin.candidate.tree) || !/^sha256:[0-9a-f]{64}$/.test(pin.candidate.artifactDigest)) {
    fail('Runtime Stage candidate run, attempt, tree or artifact pin is incomplete.');
  }
  if (Date.parse(pin.candidate.artifactExpiresAtUtc) <= now) fail('Runtime Stage candidate artifact has expired.');
  if (pin.launchAdapter?.state !== 'stage-at-run' || pin.launchAdapter?.tauriDriverVersion !== DRIVER_VERSION) {
    fail('Runtime Stage requires the 2.1.0 driver adapter state.');
  }
  return pin.candidate;
}

function assertRunner(env) {
  if (env.GITHUB_REPOSITORY !== 'hodeliun/Morrow' || env.GITHUB_REF !== 'refs/heads/codex/e003-g07-windows-runtime' ||
      env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_RUN_ATTEMPT !== '1' || env.RUNNER_OS !== 'Windows' || env.RUNNER_ARCH !== 'X64') {
    fail('Runtime Stage requires the allowed first-attempt Windows x64 runner ref.');
  }
  if (!RUN_ID.test(env.GITHUB_RUN_ID) || !HEX_40.test(env.GITHUB_SHA) || !env.RUNNER_TEMP || !env.GITHUB_WORKSPACE) {
    fail('Runtime Stage runner identity or local roots are incomplete.');
  }
  if (env.GITHUB_WORKFLOW_SHA && env.GITHUB_WORKFLOW_SHA !== env.GITHUB_SHA) fail('Runtime Stage workflow source SHA differs from the runner commit.');
  assertWindowsLocalPath(env.RUNNER_TEMP, 'RUNNER_TEMP');
  assertWindowsLocalPath(env.GITHUB_WORKSPACE, 'GITHUB_WORKSPACE');
  assertRunnerTempOutsideWorkspace(env.RUNNER_TEMP, env.GITHUB_WORKSPACE);
}

async function enumerateRegularFiles(rootPath) {
  const rootInfo = await lstat(rootPath);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) fail('Runtime Stage root is not a plain directory.');
  const files = [];
  const walk = async (current, relative) => {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      const stat = await lstat(absolute);
      if (stat.isSymbolicLink()) fail('Runtime Stage contains a reparse point.');
      if (stat.isDirectory()) await walk(absolute, name);
      else if (stat.isFile()) files.push(name.replaceAll('\\', '/'));
      else fail('Runtime Stage contains a non-regular filesystem entry.');
    }
  };
  await walk(rootPath, '');
  return files.sort();
}

async function shaFiles(rootPath, files) {
  const output = [];
  for (const relative of files) {
    const safe = validRelativePath(relative, 'Runtime Stage file path');
    const filePath = path.resolve(rootPath, ...safe.split('/'));
    const root = await realpath(rootPath);
    const actual = await realpath(filePath);
    const rel = path.relative(root, actual);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) fail('Runtime Stage file escapes its root.');
    const stat = await lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) fail('Runtime Stage contains a link or non-file.');
    const bytes = await readFile(filePath);
    output.push(Object.freeze({ path: safe, sizeBytes: bytes.length, sha256: sha256(bytes) }));
  }
  return output;
}

function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function validateRuntimeStage(stage, { pin, runner, now = Date.now() } = {}) {
  const candidate = validateApprovedStagePin(pin, { now });
  exactKeys(stage, ['schema', 'state', 'purpose', 'runner', 'candidate', 'webView2', 'drivers', 'fixture', 'files', 'noLaunch', 'stagedAtUtc'], 'Runtime Stage manifest');
  if (stage.schema !== RUNTIME_STAGE_SCHEMA || stage.state !== 'staged-not-launched' || stage.purpose !== 'first-windows-launch') {
    fail('Runtime Stage manifest schema or state is invalid.');
  }
  exactKeys(stage.runner, ['repository', 'ref', 'runId', 'runAttempt', 'sourceSha', 'sourceTree', 'workflowRef'], 'Runtime Stage runner identity');
  for (const field of ['repository', 'ref', 'runId', 'runAttempt', 'sourceSha', 'sourceTree', 'workflowRef']) {
    if (stage.runner[field] !== runner[field]) fail(`Runtime Stage runner ${field} differs from this run.`);
  }
  if (stage.runner.repository !== 'hodeliun/Morrow' || stage.runner.ref !== 'refs/heads/codex/e003-g07-windows-runtime' || stage.runner.runAttempt !== '1') {
    fail('Runtime Stage runner is not the approved first-attempt branch.');
  }
  sha40(stage.runner.sourceSha, 'Runtime Stage source SHA');
  sha40(stage.runner.sourceTree, 'Runtime Stage source tree');
  exactKeys(stage.candidate, ['repository', 'ref', 'commit', 'tree', 'runId', 'runAttempt', 'artifactId', 'artifactName', 'artifactDigest', 'artifactSizeBytes', 'artifactExpiresAtUtc', 'manifestSha256', 'installerSha256', 'executableSha256'], 'Runtime Stage candidate binding');
  const expectedCandidate = {
    repository: candidate.repository,
    ref: candidate.ref,
    commit: candidate.commit,
    tree: candidate.tree,
    runId: candidate.runId,
    runAttempt: candidate.runAttempt,
    artifactId: candidate.artifactId,
    artifactName: candidate.artifactName,
    artifactDigest: candidate.artifactDigest,
    artifactSizeBytes: candidate.artifactSizeBytes,
    artifactExpiresAtUtc: candidate.artifactExpiresAtUtc,
    manifestSha256: candidate.manifestSha256,
    installerSha256: candidate.installerSha256,
    executableSha256: candidate.executableSha256,
  };
  if (!sameJson(stage.candidate, expectedCandidate)) fail('Runtime Stage candidate differs from the reviewed candidate pin.');
  exactKeys(stage.webView2, ['version', 'observedAtUtc', 'sources'], 'WebView2 observation');
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(stage.webView2.version) || !Array.isArray(stage.webView2.sources) ||
      stage.webView2.sources.length < 1 || stage.webView2.sources.length > 2) fail('Runtime Stage WebView2 observation is invalid.');
  parseUtc(stage.webView2.observedAtUtc, 'WebView2 observedAtUtc');
  const sourcePaths = new Set();
  for (const source of stage.webView2.sources) {
    exactKeys(source, ['registryPath', 'version'], 'WebView2 registry source');
    if (!['HKLM64\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\' + WEBVIEW2_GUID,
      'HKCU64\\Software\\Microsoft\\EdgeUpdate\\Clients\\' + WEBVIEW2_GUID].includes(source.registryPath) ||
      source.version !== stage.webView2.version || sourcePaths.has(source.registryPath)) fail('WebView2 registry source is not approved or is divergent.');
    sourcePaths.add(source.registryPath);
  }
  exactKeys(stage.drivers, ['tauriDriver', 'edgeDriver'], 'Runtime Stage drivers');
  const tauri = stage.drivers.tauriDriver;
  exactKeys(tauri, ['version', 'source', 'sourceUrl', 'downloadUrl', 'cargoVersion', 'installCommand', 'path', 'sizeBytes', 'sha256', 'serviceStarted'], 'tauri-driver provenance');
  if (tauri.version !== DRIVER_VERSION || tauri.source !== 'crates.io' || tauri.sourceUrl !== CARGO_SOURCE_URL ||
      tauri.downloadUrl !== 'https://crates.io/api/v1/crates/tauri-driver/2.1.0/download' ||
      tauri.installCommand !== CARGO_INSTALL_COMMAND || tauri.path !== 'drivers/tauri-driver.exe' ||
      tauri.serviceStarted !== false || !/^cargo \d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?: \([^\r\n]+\))?$/.test(tauri.cargoVersion)) {
    fail('tauri-driver provenance is invalid or claims service startup.');
  }
  if (!Number.isSafeInteger(tauri.sizeBytes) || tauri.sizeBytes <= 0) fail('tauri-driver file size is invalid.');
  sha(tauri.sha256, 'tauri-driver SHA-256');
  const edge = stage.drivers.edgeDriver;
  exactKeys(edge, ['version', 'runtimeVersion', 'compatibleFirstThreeComponents', 'sourcePageUrl', 'sourceCatalogUrl', 'downloadUrl', 'catalogGeneratedAtUtc', 'catalogSizeBytes', 'catalogItemCount', 'catalogSha256', 'selectedLastModified', 'expectedArchiveBytes', 'archivePath', 'archiveSizeBytes', 'archiveSha256', 'path', 'executableSizeBytes', 'executableSha256', 'versionProbe', 'versionProbeExitCode', 'serviceStarted'], 'EdgeDriver provenance');
  const runtimePrefix = stage.webView2.version.split('.').slice(0, 3).join('.');
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(edge.version) || edge.runtimeVersion !== stage.webView2.version ||
      edge.compatibleFirstThreeComponents !== runtimePrefix || edge.version.split('.').slice(0, 3).join('.') !== runtimePrefix ||
      edge.sourcePageUrl !== EDGE_SOURCE_PAGE_URL || edge.sourceCatalogUrl !== EDGE_CATALOG_URL ||
      edge.downloadUrl !== `${EDGE_ROOT_URL}/${edge.version}/edgedriver_win64.zip` ||
      edge.path !== 'drivers/msedgedriver.exe' || edge.archivePath !== 'drivers/edgedriver_win64.zip' ||
      edge.versionProbe !== `PE FileVersion ${edge.version}` || edge.versionProbeExitCode !== 0 || edge.serviceStarted !== false) {
    fail('EdgeDriver provenance is not the official x64 build paired to WebView2.');
  }
  for (const [field, label] of [['catalogSha256', 'EdgeDriver catalog'], ['archiveSha256', 'EdgeDriver archive'], ['executableSha256', 'EdgeDriver executable']]) {
    sha(edge[field], `${label} SHA-256`);
  }
  for (const field of ['catalogSizeBytes', 'catalogItemCount', 'expectedArchiveBytes', 'archiveSizeBytes', 'executableSizeBytes']) {
    if (!Number.isSafeInteger(edge[field]) || edge[field] <= 0) fail(`EdgeDriver ${field} is invalid.`);
  }
  if (edge.expectedArchiveBytes !== edge.archiveSizeBytes || edge.archiveSizeBytes > MAX_EDGE_ARCHIVE_BYTES) fail('EdgeDriver archive size differs from official catalog.');
  parseUtc(edge.catalogGeneratedAtUtc, 'EdgeDriver catalog generatedAtUtc');
  parseUtc(edge.selectedLastModified, 'EdgeDriver selected lastModified');
  exactKeys(stage.fixture, ['path', 'files', 'treeSha256', 'opened'], 'Synthetic vault fixture');
  if (stage.fixture.path !== 'candidate-artifact/DemoVault' || stage.fixture.opened !== false || !Array.isArray(stage.fixture.files) || !stage.fixture.files.length) {
    fail('Synthetic vault fixture path or no-open state is invalid.');
  }
  sha(stage.fixture.treeSha256, 'Synthetic vault tree SHA-256');
  for (const file of stage.fixture.files) {
    exactKeys(file, ['path', 'sizeBytes', 'sha256'], 'Synthetic vault file');
    if (!file.path.startsWith(`${stage.fixture.path}/`) || !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes <= 0) {
      fail('Synthetic vault inventory contains an invalid path or size.');
    }
    validRelativePath(file.path, 'Synthetic vault file path');
    sha(file.sha256, 'Synthetic vault file SHA-256');
  }
  if (!Array.isArray(stage.files) || stage.files.length < 5 || stage.files.length > 256) fail('Runtime Stage file inventory is invalid.');
  const seenFiles = new Set();
  for (const file of stage.files) {
    exactKeys(file, ['path', 'sizeBytes', 'sha256'], 'Runtime Stage file entry');
    validRelativePath(file.path, 'Runtime Stage file path');
    if (seenFiles.has(file.path) || !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes <= 0) fail('Runtime Stage file inventory repeats a path or has invalid size.');
    seenFiles.add(file.path);
    sha(file.sha256, 'Runtime Stage file SHA-256');
  }
  exactKeys(stage.noLaunch, ['appLaunched', 'driverServiceStarted', 'guiTested'], 'Runtime Stage no-launch flags');
  if (stage.noLaunch.appLaunched !== false || stage.noLaunch.driverServiceStarted !== false || stage.noLaunch.guiTested !== false) {
    fail('Runtime Stage claims that the candidate, driver service or GUI was launched.');
  }
  const stagedAtMs = parseUtc(stage.stagedAtUtc, 'Runtime Stage stagedAtUtc');
  if (stagedAtMs > now + 5 * 60 * 1000) fail('Runtime Stage timestamp is in the future.');
  return true;
}

export async function validateRuntimeStageBundle(stageRoot, stage, options) {
  validateRuntimeStage(stage, options);
  const actualFiles = (await enumerateRegularFiles(stageRoot)).filter((entry) => entry !== 'runtime-stage.json' && entry !== 'binding.json');
  const actualInventory = await shaFiles(stageRoot, actualFiles);
  if (!sameJson(actualInventory, stage.files)) fail('Runtime Stage bytes differ from the sealed inventory.');
  const fixtureFiles = stage.fixture.files.map((entry) => entry.path);
  const fixtureInventory = await shaFiles(stageRoot, fixtureFiles);
  const fixtureCanonical = Buffer.from(JSON.stringify(fixtureInventory.map(({ path: filePath, sizeBytes, sha256: digest }) => ({
    path: filePath.slice(`${stage.fixture.path}/`.length), sizeBytes, sha256: digest,
  })), null, 2) + '\n');
  if (sha256(fixtureCanonical) !== stage.fixture.treeSha256) fail('Synthetic vault fixture tree hash differs from the staged manifest.');
  return Object.freeze({ fileCount: actualInventory.length, fixtureTreeSha256: stage.fixture.treeSha256 });
}

export async function stageWindowsRuntime({
  pin,
  env = process.env,
  artifactRoot,
  executablePath,
  executableRoot,
  stageRoot,
  registryReader = readWebView2RegistryWindows,
  fetchImpl = globalThis.fetch,
  cargoPath,
  processRunner = runBoundedProcess,
  tauriDriverInstaller = prepareTauriDriver,
  now = Date.now(),
}) {
  const candidate = validateApprovedStagePin(pin, { now });
  assertRunner(env);
  const runner = {
    repository: env.GITHUB_REPOSITORY,
    ref: env.GITHUB_REF,
    runId: env.GITHUB_RUN_ID,
    runAttempt: env.GITHUB_RUN_ATTEMPT,
    sourceSha: env.GITHUB_SHA,
    sourceTree: env.GATE_RUNNER_SOURCE_TREE,
    workflowRef: env.GITHUB_WORKFLOW_REF,
  };
  if (!HEX_40.test(runner.sourceTree) || !runner.workflowRef || !stageRoot || !artifactRoot || !executablePath || !executableRoot) {
    fail('Runtime Stage needs exact source tree and candidate artifact paths.');
  }
  const temp = path.win32.resolve(env.RUNNER_TEMP);
  const root = assertWindowsLocalPath(stageRoot, 'Runtime Stage output root');
  const relativeRoot = path.win32.relative(temp, root);
  if (!relativeRoot || relativeRoot === '..' || relativeRoot.startsWith('..\\') || path.win32.isAbsolute(relativeRoot)) {
    fail('Runtime Stage output must be a unique child of RUNNER_TEMP.');
  }
  const artifact = assertWindowsLocalPath(artifactRoot, 'Candidate artifact root');
  const exe = assertWindowsLocalPath(executablePath, 'Candidate executable');
  const exeRoot = assertWindowsLocalPath(executableRoot, 'Candidate extraction root');
  for (const target of [artifact, exe, exeRoot]) {
    const relative = path.win32.relative(temp, target);
    if (!relative || relative === '..' || relative.startsWith('..\\') || path.win32.isAbsolute(relative)) {
      fail('Candidate artifact and executable must be staged under RUNNER_TEMP.');
    }
  }
  await mkdir(root, { recursive: false });
  const runtime = observeWebView2Runtime(registryReader);
  const driverRoot = path.join(root, 'drivers');
  const candidateRoot = path.join(root, 'candidate-artifact');
  await Promise.all([mkdir(driverRoot, { recursive: false }), mkdir(candidateRoot, { recursive: false })]);
  const artFiles = await enumerateRegularFiles(artifact);
  for (const relative of artFiles) {
    const source = path.resolve(artifact, ...relative.split('/'));
    const destination = path.resolve(candidateRoot, ...relative.split('/'));
    const parent = path.dirname(destination);
    await mkdir(parent, { recursive: true });
    await copyFile(source, destination, 0);
  }
  const candidateExe = path.join(root, 'candidate', 'morrow.exe');
  await mkdir(path.dirname(candidateExe), { recursive: false });
  const sourceExeBytes = await readFile(exe);
  if (sha256(sourceExeBytes) !== candidate.executableSha256 || sourceExeBytes.length !== candidate.executableSizeBytes) {
    fail('Candidate executable bytes differ from the reviewed 2.3 pin before Stage copy.');
  }
  await copyFile(exe, candidateExe, 0);

  const archiveBytes = await readFile(path.join(candidateRoot, ...candidate.installerPath.split('/'))).catch(() => null);
  if (!archiveBytes || sha256(archiveBytes) !== candidate.installerSha256) fail('Candidate installer changed before runtime Stage.');
  const edge = await discoverEdgeDriver(root, runtime, { fetchImpl, processRunner });
  const tauri = await tauriDriverInstaller(root, { cargoPath, processRunner });
  for (const childName of ['tool-stage', 'cargo-home', 'cargo-target', 'cargo-work']) {
    const ownedPath = path.join(root, childName);
    let stat;
    try { stat = await lstat(ownedPath); } catch (error) { if (error?.code === 'ENOENT') continue; throw error; }
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('Cargo staging cleanup refused a non-owned path.');
    const walk = async (current) => {
      for (const item of await readdir(current, { withFileTypes: true })) {
        const child = path.join(current, item.name);
        const childStat = await lstat(child);
        if (childStat.isSymbolicLink()) fail('Cargo staging cleanup refused a reparse point.');
        if (childStat.isDirectory()) await walk(child);
        else if (!childStat.isFile()) fail('Cargo staging cleanup refused a special filesystem entry.');
      }
    };
    await walk(ownedPath);
    await rm(ownedPath, { recursive: true, force: false });
  }
  const stageFiles = await shaFiles(root, await enumerateRegularFiles(root));
  const fixtureFiles = stageFiles.filter((entry) => entry.path.startsWith('candidate-artifact/DemoVault/'));
  if (!fixtureFiles.length) fail('Candidate artifact does not contain the synthetic DemoVault fixture.');
  const fixtureCanonical = Buffer.from(JSON.stringify(fixtureFiles.map(({ path: filePath, sizeBytes, sha256: digest }) => ({
    path: filePath.slice('candidate-artifact/DemoVault/'.length), sizeBytes, sha256: digest,
  })), null, 2) + '\n');
  const stage = {
    schema: RUNTIME_STAGE_SCHEMA,
    state: 'staged-not-launched',
    purpose: 'first-windows-launch',
    runner,
    candidate: {
      repository: candidate.repository,
      ref: candidate.ref,
      commit: candidate.commit,
      tree: candidate.tree,
      runId: candidate.runId,
      runAttempt: candidate.runAttempt,
      artifactId: candidate.artifactId,
      artifactName: candidate.artifactName,
      artifactDigest: candidate.artifactDigest,
      artifactSizeBytes: candidate.artifactSizeBytes,
      artifactExpiresAtUtc: candidate.artifactExpiresAtUtc,
      manifestSha256: candidate.manifestSha256,
      installerSha256: candidate.installerSha256,
      executableSha256: candidate.executableSha256,
    },
    webView2: runtime,
    drivers: { tauriDriver: tauri, edgeDriver: edge },
    fixture: {
      path: 'candidate-artifact/DemoVault',
      files: fixtureFiles,
      treeSha256: sha256(fixtureCanonical),
      opened: false,
    },
    files: stageFiles,
    noLaunch: { appLaunched: false, driverServiceStarted: false, guiTested: false },
    stagedAtUtc: new Date(now).toISOString(),
  };
  validateRuntimeStage(stage, { pin, runner, now });
  const bytes = Buffer.from(`${JSON.stringify(stage, null, 2)}\n`, 'utf8');
  await writeFile(path.join(root, 'runtime-stage.json'), bytes, { flag: 'wx', mode: 0o600 });
  await validateRuntimeStageBundle(root, stage, { pin, runner, now });
  return Object.freeze({ stage, stagePath: path.join(root, 'runtime-stage.json'), stageSha256: sha256(bytes), stageRoot: root });
}

export function runtimeStageFilePath(stageRoot, relativePath) {
  const safe = validRelativePath(relativePath, 'Runtime Stage path');
  const root = assertWindowsLocalPath(stageRoot, 'Runtime Stage root');
  const target = path.win32.resolve(root, ...safe.split('/'));
  const relative = path.win32.relative(root, target);
  if (!relative || relative === '..' || relative.startsWith('..\\') || path.win32.isAbsolute(relative)) {
    fail('Runtime Stage path escapes its bound directory.');
  }
  return target;
}

export const RUNTIME_STAGE = Object.freeze({
  schema: RUNTIME_STAGE_SCHEMA,
  tauriDriverVersion: DRIVER_VERSION,
  edgeCatalogUrl: EDGE_CATALOG_URL,
  edgeRootUrl: EDGE_ROOT_URL,
  edgeSourcePageUrl: EDGE_SOURCE_PAGE_URL,
  cargoSourceUrl: CARGO_SOURCE_URL,
  cargoInstallCommand: CARGO_INSTALL_COMMAND,
});
