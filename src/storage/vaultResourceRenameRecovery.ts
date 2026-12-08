import { fail, ok } from '../core/result';
import type { Result } from '../core/result';
import { markdownHrefPath, markdownRetargetSpans } from '../core/markdown/parse';
import { retargetMarkdownHref } from '../core/markdown/serialize';
import { resolveFile } from '../core/vault/load';
import { basename, dirname, relativePath, resolveRelative } from '../core/vault/paths';
import { readPageText } from '../core/vault/pageFile';
import type { VaultCatalogFileVersion } from './vaultBridge';

export interface VaultResourceInventoryLookup {
  index: Map<string, string>;
  names: Map<string, string[]>;
  caseCollisions: Map<string, string[]>;
}

export function vaultResourceInventoryLookup(paths: Iterable<string>): VaultResourceInventoryLookup {
  const exactPaths = [...new Set(paths)];
  const folded = new Map<string, string[]>();
  const names = new Map<string, string[]>();
  for (const path of exactPaths) {
    const key = path.toLowerCase();
    const foldedMatches = folded.get(key);
    if (foldedMatches) foldedMatches.push(path);
    else folded.set(key, [path]);
    const name = basename(path).toLowerCase();
    const namedMatches = names.get(name);
    if (namedMatches) namedMatches.push(path);
    else names.set(name, [path]);
  }
  const index = new Map<string, string>();
  const caseCollisions = new Map<string, string[]>();
  for (const [key, matches] of folded) {
    // The resolver folds path keys, so only expose a folded key owned by one exact vault path.
    if (matches.length === 1) index.set(key, matches[0]!);
    else caseCollisions.set(key, matches);
  }
  return { index, names, caseCollisions };
}

export function vaultResourceCaseCollisionCouldMatch(
  dir: string,
  href: string,
  lookup: VaultResourceInventoryLookup,
  targetPath: string,
): boolean {
  const parsed = markdownHrefPath(href);
  if (!parsed) return false;
  const relative = resolveRelative(dir, parsed.path);
  const root = parsed.path.replace(/^\/+/, '');
  const exactRelative = relative ? lookup.index.get(relative.toLowerCase()) : undefined;
  const exactRoot = lookup.index.get(root.toLowerCase());
  for (const candidate of [relative, root]) {
    if (candidate && lookup.caseCollisions.get(candidate.toLowerCase())?.includes(targetPath)) return true;
  }
  const basenameHits = parsed.path.includes('/') ? [] : lookup.names.get(parsed.path.toLowerCase()) ?? [];
  return !exactRelative && !exactRoot && basenameHits.length > 1 && basenameHits.includes(targetPath);
}

export const VAULT_RESOURCE_RENAME_JOURNAL_PATH = '.morrow/resource-rename-recovery.json';
export const MAX_VAULT_RESOURCE_RENAME_JOURNAL_BYTES = 256_000;

export interface VaultResourceRenameReference {
  pageId: string;
  sourcePath: string;
  hrefPath: string;
}

export interface VaultResourceRenameJournal {
  version: 1;
  id: string;
  sourcePath: string;
  destinationPath: string;
  identity: string;
  size: number;
  modified: number | null;
  references: VaultResourceRenameReference[];
}

function safeVaultPath(value: unknown, extension: '.md' | null = null): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return false;
  if (value.startsWith('/') || value.includes('\\') || value.includes('\0') || value.includes(':')) return false;
  const parts = value.split('/');
  if (
    parts.some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.morrow' || part.toLowerCase() === '.trash')
  )
    return false;
  return extension === null || value.toLowerCase().endsWith(extension);
}

function validHrefPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 16_384 &&
    !/[\0\r\n]/.test(value) &&
    !/[?#]/.test(value)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function isPageId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

export function serializeVaultResourceRenameJournal(
  journal: VaultResourceRenameJournal,
): Result<string> {
  const text = `${JSON.stringify(journal)}\n`;
  if (byteLength(text) > MAX_VAULT_RESOURCE_RENAME_JOURNAL_BYTES)
    return fail('The resource has too many references for the bounded recovery journal.');
  const parsed = parseVaultResourceRenameJournal(text);
  if (!parsed.ok) return fail(parsed.error);
  return ok(text);
}

export function parseVaultResourceRenameJournal(text: string): Result<VaultResourceRenameJournal> {
  if (byteLength(text) > MAX_VAULT_RESOURCE_RENAME_JOURNAL_BYTES)
    return fail('The pending resource rename journal exceeds its safe size limit.');
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return fail('The pending resource rename journal is malformed.');
  }
  if (
    !isRecord(raw) ||
    !hasOnlyKeys(raw, [
      'version',
      'id',
      'sourcePath',
      'destinationPath',
      'identity',
      'size',
      'modified',
      'references',
    ])
  )
    return fail('The pending resource rename journal has an unsupported format.');

  const valid =
    raw.version === 1 &&
    typeof raw.id === 'string' &&
    /^[A-Za-z0-9_-]{1,80}$/.test(raw.id) &&
    safeVaultPath(raw.sourcePath) &&
    safeVaultPath(raw.destinationPath) &&
    raw.sourcePath !== raw.destinationPath &&
    (raw.sourcePath.includes('/') ? raw.sourcePath.slice(0, raw.sourcePath.lastIndexOf('/')) : '') ===
      (raw.destinationPath.includes('/')
        ? raw.destinationPath.slice(0, raw.destinationPath.lastIndexOf('/'))
        : '') &&
    !raw.sourcePath.toLowerCase().endsWith('.md') &&
    !raw.sourcePath.toLowerCase().endsWith('.canvas') &&
    !raw.destinationPath.toLowerCase().endsWith('.md') &&
    !raw.destinationPath.toLowerCase().endsWith('.canvas') &&
    typeof raw.identity === 'string' &&
    raw.identity.length > 0 &&
    raw.identity.length <= 256 &&
    !/[\0\r\n]/.test(raw.identity) &&
    Number.isSafeInteger(raw.size) &&
    (raw.size as number) >= 0 &&
    (raw.modified === null || (typeof raw.modified === 'number' && Number.isFinite(raw.modified))) &&
    Array.isArray(raw.references) &&
    raw.references.length <= 10_000 &&
    raw.references.every(
      (reference) =>
        isRecord(reference) &&
        hasOnlyKeys(reference, ['pageId', 'sourcePath', 'hrefPath']) &&
        isPageId(reference.pageId) &&
        safeVaultPath(reference.sourcePath, '.md') &&
        validHrefPath(reference.hrefPath),
    );
  if (!valid) return fail('The pending resource rename journal contains invalid fields.');

  const references = raw.references as VaultResourceRenameReference[];
  const keys = new Set<string>();
  for (const reference of references) {
    const key = `${reference.pageId}\0${reference.hrefPath}`;
    if (keys.has(key)) return fail('The pending resource rename journal contains duplicate references.');
    keys.add(key);
  }
  return ok(raw as unknown as VaultResourceRenameJournal);
}

export function retargetVaultResourceRenameNote(
  text: string,
  pageId: string,
  notePath: string,
  journal: VaultResourceRenameJournal,
  references: readonly VaultResourceRenameReference[],
  originalInventory: readonly string[],
): Result<string> {
  const paths = new Set(
    references.filter((reference) => reference.pageId === pageId).map((reference) => reference.hrefPath),
  );
  if (paths.size === 0) return ok(text);
  const lookup = vaultResourceInventoryLookup(originalInventory);
  const sourcePath = journal.sourcePath;
  const sourceLower = sourcePath.toLowerCase();
  if (lookup.caseCollisions.has(sourceLower))
    return fail('The original file path is case-ambiguous; the resource rename journal was preserved.');
  const noteDir = dirname(notePath);
  const body = readPageText(text).body;
  const bodyOffset = text.length - body.length;
  const edits: Array<{ start: number; end: number; value: string }> = [];
  for (const span of markdownRetargetSpans(body)) {
    const wikiEmbed = span.kind === 'wiki' && span.raw.startsWith('!');
    if (span.kind === 'wiki' && !wikiEmbed) continue;
    const originalHref = span.kind === 'wiki' ? span.target : span.raw;
    if (!originalHref) continue;
    const parsed = markdownHrefPath(originalHref);
    if (!parsed) continue;
    if (vaultResourceCaseCollisionCouldMatch(noteDir, originalHref, lookup, sourcePath))
      return fail('A changed link could refer to more than one file; the resource rename journal was preserved.');

    const resolved = resolveFile(noteDir, originalHref, lookup.index, lookup.names, true);
    const recordedPath = paths.has(parsed.path);
    if (recordedPath && resolved?.fileId !== sourcePath)
      return fail('A recorded link no longer resolves to its original file; the resource rename journal was preserved.');
    if (resolved?.fileId !== sourcePath) continue;

    if (span.kind === 'wiki' && (span.targetStart === undefined || span.targetEnd === undefined))
      return fail('A recorded wiki embed could not be retargeted safely; the resource rename journal was preserved.');
    const target = parsed.path.startsWith('/')
      ? `/${journal.destinationPath}`
      : relativePath(noteDir, journal.destinationPath);
    const href = retargetMarkdownHref(originalHref, target);
    if (href === originalHref) continue;
    if (span.kind === 'wiki') {
      edits.push({ start: bodyOffset + span.targetStart!, end: bodyOffset + span.targetEnd!, value: href });
    } else {
      edits.push({ start: bodyOffset + span.start, end: bodyOffset + span.end, value: href });
    }
  }
  edits.sort((left, right) => right.start - left.start);
  let result = text;
  for (const edit of edits) result = result.slice(0, edit.start) + edit.value + result.slice(edit.end);
  return ok(result);
}

export function vaultResourceRenameOriginalInventory(
  journal: VaultResourceRenameJournal,
  currentPaths: readonly string[],
): Result<string[]> {
  const destination = journal.destinationPath.toLowerCase();
  const destinationMatches = currentPaths.filter((path) => path.toLowerCase() === destination);
  if (destinationMatches.length !== 1 || destinationMatches[0] !== journal.destinationPath)
    return fail('The renamed destination has a case-folded path collision; the resource rename journal was preserved.');
  if (currentPaths.includes(journal.sourcePath))
    return fail('The original path reappeared during recovery; the resource rename journal was preserved.');

  const source = journal.sourcePath.toLowerCase();
  if (currentPaths.some((path) => path.toLowerCase() === source))
    return fail('A case-folded source path appeared during recovery; the resource rename journal was preserved.');

  const originalPaths = [...currentPaths.filter((path) => path !== journal.destinationPath), journal.sourcePath];
  const originalLookup = vaultResourceInventoryLookup(originalPaths);
  if (originalLookup.caseCollisions.has(source))
    return fail('The reconstructed source path is case-ambiguous; the resource rename journal was preserved.');
  return ok(originalPaths);
}

export function classifyVaultResourceRename(
  journal: VaultResourceRenameJournal,
  current: { source: VaultCatalogFileVersion | null; destination: VaultCatalogFileVersion | null },
): Result<'ready' | 'renamed'> {
  if (current.source?.identity === journal.identity) {
    if (current.destination?.identity === journal.identity)
      return fail('The resource rename source and destination both identify the same object.');
    return ok('ready');
  }
  if (current.source === null && current.destination?.identity === journal.identity) return ok('renamed');
  return fail('The resource rename paths no longer identify the journaled file unambiguously.');
}
