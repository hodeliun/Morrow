import { isRecoverableRowMovePreview, planRowMovePreview } from '../core/rowMovePreview';
import { isEncryptedText } from '../core/crypto';
import { markdownRetargetSpans, markdownHrefPath, parseWikiLink } from '../core/markdown/parse';
import { retargetMarkdownHref } from '../core/markdown/serialize';
import { displayTitle } from '../core/model';
import type { PageId, PageMeta, WorkspaceState } from '../core/model';
import { fail, ok } from '../core/result';
import type { Result } from '../core/result';
import { loadVault } from '../core/vault/load';
import type { ScannedFile, VaultScan } from '../core/vault/load';
import {
  basename,
  dirname,
  relativePath,
  resolveRelative,
  stripExtension,
} from '../core/vault/paths';
import {
  composeFrontmatter,
  managedFrontmatter,
  readPageText,
  renderPageText,
} from '../core/vault/pageFile';
import type { PageSource } from '../core/vault/pageFile';
import { preserveInlineFormulaSource } from '../core/vault/compatibility';
import { stableJson } from './simpleRowMoveRecovery';

export const MAX_BATCH_ROW_MOVE_ROWS = 200;
export const MAX_BATCH_ROW_MOVE_REFERENCES = 512;
export const MAX_BATCH_ROW_MOVE_INVENTORY_ENTRIES = 12_000;
export const MAX_BATCH_ROW_MOVE_INVENTORY_BYTES = 64 * 1024 * 1024;
export const MAX_BATCH_ROW_MOVE_MUTATION_GUARD_BYTES = 256 * 1024 * 1024;

export function validateBatchRowMoveGuardBudget(
  bytesPerMutation: number,
  mutationCount: number,
): Result<void> {
  if (
    !Number.isSafeInteger(bytesPerMutation) || bytesPerMutation < 0 ||
    !Number.isSafeInteger(mutationCount) || mutationCount < 0 ||
    bytesPerMutation * mutationCount > MAX_BATCH_ROW_MOVE_MUTATION_GUARD_BYTES
  )
    return fail('The Markdown link guards exceed the bounded transfer byte limit; no files were changed.');
  return ok(undefined);
}

export interface BatchRowMoveFile {
  rowId: PageId;
  sourcePath: string;
  destinationPath: string;
  beforeText: string;
  afterText: string;
}

export interface BatchRowMoveReference {
  pageId: PageId;
  path: string;
  beforeText: string;
  afterText: string;
}

export interface BatchRowMoveInventoryEntry {
  path: string;
  sha256: string;
}

export interface BatchRowMoveJournal {
  version: 2;
  id: string;
  sourceDatabaseId: PageId;
  destinationDatabaseId: PageId;
  sourceDatabasePath: string;
  destinationDatabasePath: string;
  sourceDatabaseText: string;
  destinationDatabaseText: string;
  mappings: Record<string, string>;
  rows: BatchRowMoveFile[];
  references: BatchRowMoveReference[];
  /** Bounded fingerprints of every Markdown page that could become or stop being a link referrer. */
  inventory: BatchRowMoveInventoryEntry[];
  registryBefore: string;
  registryAfter: string;
  guards: Array<{ path: string; text: string | null }>;
}

export interface BatchRowMoveCurrent {
  registry: string | null;
  rows: Array<{
    sourceExists: boolean;
    destinationExists: boolean;
    source: string | null;
    destination: string | null;
  }>;
  references: Array<{ text: string | null }>;
}

export type BatchRowMoveStage = 'replay' | 'complete';

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

async function sha256Text(value: string): Promise<string> {
  const api = globalThis.crypto?.subtle;
  if (!api) throw new Error('This runtime cannot verify the Markdown link inventory.');
  const digest = await api.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function validateBatchRowMoveInventoryBounds(
  files: readonly ScannedFile[],
  excludedPaths: ReadonlySet<string>,
): Result<void> {
  const markdown = files.filter((file) => file.path.toLocaleLowerCase().endsWith('.md') && !excludedPaths.has(file.path));
  if (markdown.length > MAX_BATCH_ROW_MOVE_INVENTORY_ENTRIES)
    return fail('The Markdown link inventory exceeds the bounded transfer limit; no files were changed.');
  let inventoryBytes = 0;
  for (const file of markdown) {
    inventoryBytes += byteLength(file.text);
    if (inventoryBytes > MAX_BATCH_ROW_MOVE_INVENTORY_BYTES)
      return fail('The Markdown link inventory exceeds the bounded byte limit; no files were changed.');
  }
  return ok(undefined);
}

export async function createBatchRowMoveInventory(
  files: readonly ScannedFile[],
  excludedPaths: ReadonlySet<string>,
): Promise<Result<BatchRowMoveInventoryEntry[]>> {
  const markdown = files.filter((file) => file.path.toLocaleLowerCase().endsWith('.md') && !excludedPaths.has(file.path));
  const bounds = validateBatchRowMoveInventoryBounds(files, excludedPaths);
  if (!bounds.ok) return fail(bounds.error);
  try {
    const entries: BatchRowMoveInventoryEntry[] = [];
    for (const file of markdown) entries.push({ path: file.path, sha256: await sha256Text(file.text) });
    entries.sort((left, right) => left.path.localeCompare(right.path));
    return ok(entries);
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'The Markdown link inventory could not be verified.');
  }
}

export async function validateBatchRowMoveInventory(
  journal: BatchRowMoveJournal,
  files: readonly ScannedFile[],
  current: BatchRowMoveCurrent,
): Promise<Result<void>> {
  const excludedPaths = new Set([
    ...journal.rows.flatMap((row) => [row.sourcePath, row.destinationPath]),
    journal.sourceDatabasePath,
    journal.destinationDatabasePath,
  ]);
  const actual = files.filter((file) => file.path.toLocaleLowerCase().endsWith('.md') && !excludedPaths.has(file.path));
  const actualByPath = new Map(actual.map((file) => [file.path, file]));
  const expectedPaths = journal.inventory.map((entry) => entry.path);
  const actualPaths = actual.map((file) => file.path).sort((left, right) => left.localeCompare(right));
  if (stableJson(actualPaths) !== stableJson(expectedPaths))
    return fail('The Markdown page inventory changed during the batch transfer; the journal and external files were preserved.');

  const references = new Map(journal.references.map((reference) => [reference.path, reference]));
  for (const entry of journal.inventory) {
    const file = actualByPath.get(entry.path);
    if (!file) return fail('A Markdown page disappeared from the batch transfer inventory; the journal was preserved.');
    const reference = references.get(entry.path);
    if (reference) {
      let beforeDigest: string;
      try {
        beforeDigest = await sha256Text(reference.beforeText);
      } catch (error) {
        return fail(error instanceof Error ? error.message : 'The Markdown link inventory could not be verified.');
      }
      if (beforeDigest !== entry.sha256)
        return fail('A link referrer record no longer matches the authenticated Markdown inventory.');
      if (file.text !== reference.beforeText && file.text !== reference.afterText)
        return fail('A link referrer changed outside Morrow during the batch transfer; its bytes and the journal were preserved.');
      continue;
    }
    let digest: string;
    try {
      digest = await sha256Text(file.text);
    } catch (error) {
      return fail(error instanceof Error ? error.message : 'The Markdown link inventory could not be verified.');
    }
    if (digest !== entry.sha256)
      return fail('A non-referring Markdown page changed during the batch transfer; its bytes and the journal were preserved.');
  }

  for (const [index, row] of journal.rows.entries()) {
    const state = current.rows[index];
    if (!state || state.sourceExists === state.destinationExists)
      return fail('A selected Markdown row is missing or duplicated in the batch transfer inventory.');
    const expectedPath = state.sourceExists ? row.sourcePath : row.destinationPath;
    if (!files.some((file) => file.path === expectedPath))
      return fail('A selected Markdown row is missing from the fresh vault scan; the journal was preserved.');
  }
  return ok(undefined);
}

function encodedJsonByteLength(value: unknown, limit: number): number {
  if (typeof value === 'string') return byteLength(JSON.stringify(value));
  if (Array.isArray(value)) {
    let total = 2;
    for (let index = 0; index < value.length; index += 1) {
      total += (index === 0 ? 0 : 1) + encodedJsonByteLength(value[index], limit - total);
      if (total > limit) return limit + 1;
    }
    return total;
  }
  if (isRecord(value)) {
    let total = 2;
    for (const [key, item] of Object.entries(value)) {
      total += (total === 2 ? 0 : 1) + byteLength(JSON.stringify(key)) + 1 + encodedJsonByteLength(item, limit - total);
      if (total > limit) return limit + 1;
    }
    return total;
  }
  return byteLength(JSON.stringify(value) ?? 'null');
}

export function batchRowMoveJournalByteLength(journal: BatchRowMoveJournal): number {
  return encodedJsonByteLength(journal, 2_000_000) + 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isPageId(value: unknown): value is PageId {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function isSafePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 500) return false;
  if (value.startsWith('/') || value.includes('\\') || value.includes('\0') || value.includes(':')) return false;
  const parts = value.split('/');
  return parts.every((part) => part.length > 0 && part !== '.' && part !== '..') &&
    !parts.some((part) => ['.morrow', '.trash'].includes(part.replace(/[. ]+$/g, '').toLowerCase()));
}

function isSafeGuardPath(value: unknown): value is string {
  return value === '.morrow/recent.json' || isSafePath(value);
}

function pageId(value: unknown): unknown {
  return isRecord(value) ? value.id : undefined;
}

function registryPages(text: string | null): { root: Record<string, unknown>; pages: Record<string, unknown> } | null {
  if (text === null) return null;
  try {
    const root = JSON.parse(text) as unknown;
    if (!isRecord(root) || root.version !== 1 || !isRecord(root.pages)) return null;
    return { root, pages: root.pages };
  } catch {
    return null;
  }
}

function isOrderOnlyChange(before: unknown, after: unknown): boolean {
  if (!isRecord(before) || !isRecord(after)) return false;
  const { order: beforeOrder, ...beforeFields } = before;
  const { order: afterOrder, ...afterFields } = after;
  return Number.isFinite(beforeOrder) && Number.isFinite(afterOrder) && stableJson(beforeFields) === stableJson(afterFields);
}

function exactTargetPath(sourcePath: string, href: string): string | null {
  const parsed = markdownHrefPath(href);
  if (!parsed) return null;
  return parsed.path.startsWith('/')
    ? parsed.path.slice(1)
    : resolveRelative(dirname(sourcePath), parsed.path);
}

function rowForPath(
  rows: ReadonlyMap<string, BatchRowMoveFile>,
  path: string,
): BatchRowMoveFile | undefined {
  const exact = rows.get(path.toLocaleLowerCase());
  if (exact) return exact.sourcePath === path ? exact : undefined;
  if (!/\.[^/]+$/.test(path)) {
    const markdown = rows.get(`${path}.md`.toLocaleLowerCase());
    if (markdown && markdown.sourcePath === `${path}.md`) return markdown;
  }
  return undefined;
}

function rowPathCandidate(
  rows: ReadonlyMap<string, BatchRowMoveFile>,
  path: string,
): BatchRowMoveFile | undefined {
  return rows.get(path.toLocaleLowerCase()) ??
    (!/\.[^/]+$/.test(path) ? rows.get(`${path}.md`.toLocaleLowerCase()) : undefined);
}

function applyEdits(source: string, edits: Array<{ start: number; end: number; text: string }>): string {
  edits.sort((left, right) => right.start - left.start);
  let result = source;
  let nextStart = source.length + 1;
  for (const edit of edits) {
    if (edit.end > nextStart) continue;
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
    nextStart = edit.start;
  }
  return result;
}

function movedRowLinkBody(
  body: string,
  sourcePath: string,
  destinationPath: string,
  rowsBySourcePath: ReadonlyMap<string, BatchRowMoveFile>,
): Result<string> {
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const span of markdownRetargetSpans(body)) {
    if (span.kind !== 'markdown')
      return fail('Rows with image or wiki links are outside the verifiable batch transfer.');
    const targetPath = exactTargetPath(sourcePath, span.raw);
    if (!targetPath) {
      if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(span.raw)) continue;
      return fail('A row link cannot be resolved to one selected Markdown row.');
    }
    const row = rowForPath(rowsBySourcePath, targetPath);
    if (!row)
      return fail('Every relative link in a moved row must identify one selected row by exact path.');
    if (exactTargetPath(destinationPath, span.raw) === row.destinationPath) continue;
    const nextTarget = span.raw.startsWith('/')
      ? `/${row.destinationPath}`
      : relativePath(dirname(destinationPath), row.destinationPath);
    const rewritten = retargetMarkdownHref(span.raw, nextTarget);
    if (rewritten !== span.raw) edits.push({ start: span.start, end: span.end, text: rewritten });
  }
  return ok(applyEdits(body, edits));
}

function referenceLinkBody(
  body: string,
  sourcePath: string,
  rowsBySourcePath: ReadonlyMap<string, BatchRowMoveFile>,
  rowTitles: ReadonlyMap<string, string>,
): Result<string> {
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const span of markdownRetargetSpans(body)) {
    if (span.kind === 'wiki') {
      const bang = span.raw.startsWith('!') ? '!' : '';
      const inner = span.raw.slice(bang.length + 2, -2);
      const rawTarget = (span.target ?? parseWikiLink(inner, bang === '!').target).trim();
      const pathTarget = rawTarget.replace(/\.md$/i, '');
      const normalizedPath = pathTarget.startsWith('/')
        ? pathTarget.slice(1)
        : pathTarget.startsWith('.')
          ? resolveRelative(dirname(sourcePath), pathTarget)
          : pathTarget;
      const target = pathTarget.replace(/^\/+/, '').toLocaleLowerCase();
      const normalized = normalizedPath?.replace(/\.md$/i, '').toLocaleLowerCase() ?? null;
      const possibleMovedRow = [...rowsBySourcePath.values()].some((row) => {
        const sourceKey = stripExtension(row.sourcePath).toLocaleLowerCase();
        const destinationKey = stripExtension(row.destinationPath).toLocaleLowerCase();
        const baseKey = basename(sourceKey).toLocaleLowerCase();
        const title = rowTitles.get(row.rowId)?.trim().toLocaleLowerCase();
        const pathMatch = [sourceKey, destinationKey].some((key) =>
          normalized === key || normalized?.endsWith(`/${key}`),
        );
        const unqualifiedMatch = !target.includes('/') && (target === baseKey || target === title);
        return pathMatch || unqualifiedMatch;
      });
      if (possibleMovedRow)
        return fail('A wiki link could resolve to a moved row, but this batch cannot prove a safe retarget.');
      continue;
    }
    if (span.kind === 'image') {
      const targetPath = exactTargetPath(sourcePath, span.raw);
      const sourceTarget = targetPath ? rowForPath(rowsBySourcePath, targetPath) : undefined;
      const destinationTarget = targetPath && [...rowsBySourcePath.values()].some((row) =>
        stripExtension(row.destinationPath).toLocaleLowerCase() === stripExtension(targetPath).toLocaleLowerCase(),
      );
      if (sourceTarget || destinationTarget)
        return fail('An image link points to a moved row and cannot be retargeted safely.');
      continue;
    }
    const targetPath = exactTargetPath(sourcePath, span.raw);
    if (!targetPath) continue;
    const row = rowForPath(rowsBySourcePath, targetPath);
    if (rowPathCandidate(rowsBySourcePath, targetPath) && !row)
      return fail('A link uses a case-aliased path for a moved row and cannot be retargeted safely.');
    const destinationMatch = [...rowsBySourcePath.values()].find((candidate) =>
      stripExtension(candidate.destinationPath).toLocaleLowerCase() === stripExtension(targetPath).toLocaleLowerCase(),
    );
    if (destinationMatch && !row)
      return fail('A link already points at a destination path that this transfer would newly occupy.');
    if (!row) continue;
    if (row.sourcePath !== targetPath && `${row.sourcePath.slice(0, -3)}` !== targetPath)
      return fail('A link uses a case-aliased path for a moved row and cannot be retargeted safely.');
    const nextTarget = span.raw.startsWith('/')
      ? `/${row.destinationPath}`
      : relativePath(dirname(sourcePath), row.destinationPath);
    const rewritten = retargetMarkdownHref(span.raw, nextTarget);
    if (rewritten !== span.raw) edits.push({ start: span.start, end: span.end, text: rewritten });
  }
  return ok(applyEdits(body, edits));
}

/** Discovers every Markdown page whose exact, supported link path changes with the selected rows. */
export function discoverBatchRowMoveReferences(
  files: readonly Pick<ScannedFile, 'path' | 'text'>[],
  registryText: string,
  rows: readonly BatchRowMoveFile[],
  rowTitles: ReadonlyMap<PageId, string>,
): Result<BatchRowMoveReference[]> {
  const registry = registryPages(registryText);
  if (!registry) return fail('The fresh Markdown link scan has no verifiable page identity map.');
  const rowsBySourcePath = new Map(rows.map((row) => [row.sourcePath.toLocaleLowerCase(), row]));
  const movedSourcePaths = new Set(rows.map((row) => row.sourcePath));
  const references: BatchRowMoveReference[] = [];
  for (const file of files) {
    if (!file.path.toLocaleLowerCase().endsWith('.md') || movedSourcePaths.has(file.path)) continue;
    if (!isSafePath(file.path) || byteLength(file.text) > 4_000_000)
      return fail('A Markdown page is outside the safe scan limit for this row transfer.');
    if (isEncryptedText(file.text))
      return fail(`“${file.path}” is encrypted, so its links cannot be verified for this transfer.`);
    const source = readPageText(file.text);
    if (source.error || source.body === null)
      return fail(`“${file.path}” cannot be read losslessly for link verification.`);
    const retargeted = referenceLinkBody(source.body, file.path, rowsBySourcePath, rowTitles);
    if (!retargeted.ok) return fail(`${file.path}: ${retargeted.error}`);
    if (retargeted.value === source.body) continue;
    const id = pageId(registry.pages[file.path]);
    if (!isPageId(id)) return fail(`“${file.path}” has no stable identity for the link retarget journal.`);
    const bodyOffset = file.text.length - source.body.length;
    references.push({
      pageId: id,
      path: file.path,
      beforeText: file.text,
      afterText: file.text.slice(0, bodyOffset) + retargeted.value,
    });
  }
  return ok(references);
}

/** Reconstructs pre-move Markdown bytes and proves journal reference coverage on a fresh vault scan. */
export function validateBatchRowMoveReferenceCoverage(
  journal: BatchRowMoveJournal,
  files: readonly ScannedFile[],
): Result<void> {
  const expected = expectedBatchRowMoveTexts(journal);
  if (!expected.ok) return fail(expected.error);
  const rowsByPath = new Map(journal.rows.flatMap((row) => [[row.sourcePath, row], [row.destinationPath, row]]));
  const referencesByPath = new Map(journal.references.map((reference) => [reference.path, reference]));
  const originalFiles = files.flatMap((file) => {
    if (rowsByPath.has(file.path)) return [];
    const reference = referencesByPath.get(file.path);
    return [{ ...file, text: reference?.beforeText ?? file.text }];
  });
  const discovered = discoverBatchRowMoveReferences(
    originalFiles,
    journal.registryBefore,
    journal.rows,
    expected.value.rowTitles,
  );
  if (!discovered.ok) return fail(discovered.error);
  const discoveredByPath = new Map(discovered.value.map((reference) => [reference.path, reference]));
  if (
    discoveredByPath.size !== journal.references.length ||
    journal.references.some((reference) => {
      const found = discoveredByPath.get(reference.path);
      if (!found || found.pageId !== reference.pageId || found.beforeText !== reference.beforeText) return true;
      const expectedBody = readPageText(reference.afterText).body;
      return readPageText(found.afterText).body !== expectedBody;
    })
  )
    return fail('The batch journal does not cover every proven Markdown link referrer; files and journal were preserved.');
  return ok(undefined);
}

function renderPageWithBody(
  page: PageMeta,
  source: PageSource,
  filePath: string,
  body: string,
  state: WorkspaceState,
): Result<string> {
  const parent = page.parentId ? state.pages[page.parentId] : undefined;
  const movedSource = { ...source, body: preserveInlineFormulaSource(source.body ?? '', body) };
  try {
    const managed = managedFrontmatter(
      page,
      basename(stripExtension(filePath)),
      parent?.kind === 'database' ? parent.database : null,
    );
    return ok(renderPageText(composeFrontmatter(managed, page.extra, movedSource, page), movedSource, movedSource.body ?? ''));
  } catch {
    return fail('A page could not be reconstructed losslessly for the batch transfer.');
  }
}

/** Rebuilds every moved note and link referrer from guarded pre-move bytes and exact-path link proofs. */
export function expectedBatchRowMoveTexts(
  journal: BatchRowMoveJournal,
): Result<{ rows: string[]; references: string[]; rowTitles: Map<PageId, string> }> {
  let registry: unknown;
  let recent: unknown;
  try {
    registry = JSON.parse(journal.registryBefore) as unknown;
    const recentText = journal.guards.find((guard) => guard.path === '.morrow/recent.json')?.text ?? null;
    recent = recentText === null ? null : JSON.parse(recentText) as unknown;
  } catch {
    return fail('The batch row move journal has malformed source metadata.');
  }

  const files = new Map<string, string>();
  const addFile = (path: string, text: string | null) => {
    if (text !== null) files.set(path, text);
  };
  addFile(journal.sourceDatabasePath, journal.sourceDatabaseText);
  addFile(journal.destinationDatabasePath, journal.destinationDatabaseText);
  for (const guard of journal.guards) {
    if (guard.text && guard.path.toLowerCase().endsWith('.md') && readPageText(guard.text).kind === 'database')
      addFile(guard.path, guard.text);
  }
  for (const row of journal.rows) addFile(row.sourcePath, row.beforeText);
  for (const reference of journal.references) addFile(reference.path, reference.beforeText);

  const scan: VaultScan = {
    files: [...files].map(([path, text]) => ({ path, text, mtime: 1, birthtime: 1 })),
    folders: [],
    others: [],
    registry,
    recent,
  };
  let optionId = 0;
  const loaded = loadVault(scan, () => `batch-row-move-option-${++optionId}`, 1);
  if (loaded.unreadable.length > 0 || loaded.protectedPages.size > 0)
    return fail('The guarded batch files cannot be reconstructed as editable Markdown pages.');
  const pages = Object.fromEntries(loaded.pages.map((page) => [page.id, page])) as Record<PageId, PageMeta>;
  const state: WorkspaceState = { pages, docs: loaded.docs };
  const sourceDatabase = pages[journal.sourceDatabaseId]?.database;
  if (
    !sourceDatabase ||
    Object.keys(journal.mappings).length !== sourceDatabase.properties.length ||
    sourceDatabase.properties.some((property) => !Object.hasOwn(journal.mappings, property.id))
  )
    return fail('The batch row move mapping does not match the guarded source schema.');

  const rowIds = journal.rows.map((row) => row.rowId);
  const planned = planRowMovePreview(
    state,
    journal.sourceDatabaseId,
    journal.destinationDatabaseId,
    rowIds,
    journal.mappings,
  );
  if (!planned.ok || !planned.value.compatible || !isRecoverableRowMovePreview(state, planned.value))
    return fail(
      planned.ok
        ? planned.value.issues.join('\n') || 'The stored mapping is not a supported recoverable row batch.'
        : planned.error,
    );

  const rowsById = new Map(planned.value.rows.map((row) => [row.id, row]));
  const rowsBySourcePath = new Map(journal.rows.map((row) => [row.sourcePath.toLocaleLowerCase(), row]));
  const rowTitles = new Map<PageId, string>();
  for (const row of journal.rows) {
    const page = pages[row.rowId];
    const source = loaded.sources.get(row.rowId);
    if (!page || !source || source.body === null || loaded.texts.get(row.rowId) !== row.beforeText)
      return fail('A selected row is missing its guarded Markdown source.');
    rowTitles.set(row.rowId, displayTitle(page));
  }

  const afterStatePages: Record<PageId, PageMeta> = { ...pages };
  for (const entry of journal.rows) {
    const page = pages[entry.rowId];
    const mapped = rowsById.get(entry.rowId);
    if (!page || !mapped) return fail('The batch journal refers to a missing row identity.');
    afterStatePages[entry.rowId] = {
      ...page,
      parentId: journal.destinationDatabaseId,
      properties: mapped.properties,
      extra: mapped.extra,
    };
  }
  const afterState: WorkspaceState = { pages: afterStatePages, docs: loaded.docs };

  const expectedRows: string[] = [];
  for (const entry of journal.rows) {
    const page = afterStatePages[entry.rowId]!;
    const source = loaded.sources.get(entry.rowId)!;
    const rewritten = movedRowLinkBody(source.body!, entry.sourcePath, entry.destinationPath, rowsBySourcePath);
    if (!rewritten.ok) return rewritten;
    const expected = renderPageWithBody(page, source, entry.destinationPath, rewritten.value, afterState);
    if (!expected.ok) return expected;
    expectedRows.push(expected.value);
  }

  const expectedReferences: string[] = [];
  for (const entry of journal.references) {
    const page = pages[entry.pageId];
    const source = loaded.sources.get(entry.pageId);
    if (!page || !source || source.body === null || loaded.texts.get(entry.pageId) !== entry.beforeText)
      return fail('A link referrer is missing its guarded Markdown source.');
    const rewritten = referenceLinkBody(source.body, entry.path, rowsBySourcePath, rowTitles);
    if (!rewritten.ok) return rewritten;
    const expected = renderPageWithBody(page, source, entry.path, rewritten.value, state);
    if (!expected.ok) return expected;
    expectedReferences.push(expected.value);
  }
  return ok({ rows: expectedRows, references: expectedReferences, rowTitles });
}

/** Confirms that the registry only changes the selected row locations and sibling order. */
export function validateBatchRowMoveJournalIdentity(
  journal: BatchRowMoveJournal,
  currentRegistry: string | null,
): Result<'before' | 'after'> {
  const before = registryPages(journal.registryBefore);
  const after = registryPages(journal.registryAfter);
  if (!before || !after) return fail('The batch row move journal has no verifiable workspace identity map.');
  if (stableJson({ ...before.root, pages: undefined }) !== stableJson({ ...after.root, pages: undefined }))
    return fail('The batch row move journal changes unrelated workspace metadata.');
  if (
    journal.sourceDatabasePath === journal.destinationDatabasePath ||
    pageId(before.pages[journal.sourceDatabasePath]) !== journal.sourceDatabaseId ||
    pageId(after.pages[journal.sourceDatabasePath]) !== journal.sourceDatabaseId ||
    pageId(before.pages[journal.destinationDatabasePath]) !== journal.destinationDatabaseId ||
    pageId(after.pages[journal.destinationDatabasePath]) !== journal.destinationDatabaseId
  )
    return fail('The batch row move journal does not match its registered database paths.');

  const allRowPaths = new Set<string>();
  const movingIds = new Set<PageId>();
  for (const row of journal.rows) {
    const beforeSource = before.pages[row.sourcePath];
    const beforeDestination = before.pages[row.destinationPath];
    const afterSource = after.pages[row.sourcePath];
    const afterDestination = after.pages[row.destinationPath];
    if (
      pageId(beforeSource) !== row.rowId ||
      beforeDestination !== undefined ||
      afterSource !== undefined ||
      pageId(afterDestination) !== row.rowId ||
      movingIds.has(row.rowId)
    )
      return fail('The batch row move journal does not match the registered row identities.');
    movingIds.add(row.rowId);
    for (const [pages, id] of [
      [before.pages, row.rowId],
      [after.pages, row.rowId],
    ] as const) {
      if (Object.values(pages).filter((entry) => pageId(entry) === id).length !== 1)
        return fail('The batch row move journal has an ambiguous row identity.');
    }
    const beforeEntry = beforeSource as Record<string, unknown>;
    const afterEntry = afterDestination as Record<string, unknown>;
    if (!isOrderOnlyChange(beforeEntry, afterEntry))
      return fail('The batch row move journal changes a row identity or metadata beyond its position.');
    allRowPaths.add(row.sourcePath);
    allRowPaths.add(row.destinationPath);
  }

  const destinationFolder = stripExtension(journal.destinationDatabasePath);
  const sourceFolder = stripExtension(journal.sourceDatabasePath);
  const orderedDirectChildren = (pages: Record<string, unknown>, folder: string): PageId[] | null => {
    const prefix = `${folder}/`;
    const entries = Object.entries(pages).filter(([path]) =>
      path.startsWith(prefix) && !path.slice(prefix.length).includes('/'),
    );
    const ordered: Array<{ id: PageId; order: number }> = [];
    for (const [, value] of entries) {
      if (!isRecord(value) || !isPageId(value.id) || typeof value.order !== 'number' || !Number.isFinite(value.order))
        return null;
      ordered.push({ id: value.id, order: value.order });
    }
    ordered.sort((left, right) => left.order - right.order);
    if (ordered.some((entry, index) => index > 0 && entry.order === ordered[index - 1]!.order)) return null;
    return ordered.map((entry) => entry.id);
  };
  const beforeSourceOrder = orderedDirectChildren(before.pages, sourceFolder);
  const afterSourceOrder = orderedDirectChildren(after.pages, sourceFolder);
  const beforeDestinationOrder = orderedDirectChildren(before.pages, destinationFolder);
  const afterDestinationOrder = orderedDirectChildren(after.pages, destinationFolder);
  const selectedOrder = journal.rows.map((row) => row.rowId);
  if (
    !beforeSourceOrder || !afterSourceOrder || !beforeDestinationOrder || !afterDestinationOrder ||
    stableJson(beforeSourceOrder.filter((id) => movingIds.has(id))) !== stableJson(selectedOrder) ||
    stableJson(afterSourceOrder) !== stableJson(beforeSourceOrder.filter((id) => !movingIds.has(id))) ||
    stableJson(afterDestinationOrder) !== stableJson([...beforeDestinationOrder, ...selectedOrder])
  )
    return fail('The batch row move journal does not preserve source order or append after destination rows.');

  for (const [pages, id] of [
    [before.pages, journal.sourceDatabaseId],
    [after.pages, journal.sourceDatabaseId],
    [before.pages, journal.destinationDatabaseId],
    [after.pages, journal.destinationDatabaseId],
  ] as const) {
    if (Object.values(pages).filter((entry) => pageId(entry) === id).length !== 1)
      return fail('The batch row move journal has an ambiguous database identity.');
  }

  const paths = new Set([...Object.keys(before.pages), ...Object.keys(after.pages)]);
  for (const wanted of [
    journal.sourceDatabasePath,
    journal.destinationDatabasePath,
    ...allRowPaths,
  ]) {
    if ([...paths].some((path) => path.toLocaleLowerCase() === wanted.toLocaleLowerCase() && path !== wanted))
      return fail('The batch row move journal contains a case-aliased path.');
  }
  for (const path of allRowPaths) paths.delete(path);
  for (const path of paths) {
    const beforeEntry = before.pages[path];
    const afterEntry = after.pages[path];
    const directChild = [sourceFolder, destinationFolder].some((folder) => {
      const prefix = `${folder}/`;
      return path.startsWith(prefix) && !path.slice(prefix.length).includes('/');
    });
    if (stableJson(beforeEntry) !== stableJson(afterEntry) && !(directChild && isOrderOnlyChange(beforeEntry, afterEntry)))
      return fail(`The batch row move journal changes an unrelated page identity at “${path}”.`);
  }

  if (currentRegistry === journal.registryBefore) return ok('before');
  if (currentRegistry === journal.registryAfter) return ok('after');
  return fail('The workspace index matches neither recorded side of the batch row move.');
}

export function serializeBatchRowMoveJournal(journal: BatchRowMoveJournal): Result<string> {
  if (batchRowMoveJournalByteLength(journal) > 2_000_000)
    return fail('This row batch is too large for the bounded recovery journal.');
  const text = `${JSON.stringify(journal)}\n`;
  if (byteLength(text) > 2_000_000) return fail('This row batch is too large for the bounded recovery journal.');
  const parsed = parseBatchRowMoveJournal(text);
  return parsed.ok ? ok(text) : fail(parsed.error);
}

export function parseBatchRowMoveJournal(text: string): Result<BatchRowMoveJournal> {
  if (byteLength(text) > 2_000_000)
    return fail('The pending batch row move journal exceeds its safe size limit and was left untouched.');
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return fail('The pending batch row move journal is malformed and was left untouched.');
  }
  const sourceDatabasePath = isRecord(raw) && typeof raw.sourceDatabasePath === 'string'
    ? raw.sourceDatabasePath
    : '';
  const destinationDatabasePath = isRecord(raw) && typeof raw.destinationDatabasePath === 'string'
    ? raw.destinationDatabasePath
    : '';
  if (
    !isRecord(raw) ||
    !hasOnlyKeys(raw, [
      'version',
      'id',
      'sourceDatabaseId',
      'destinationDatabaseId',
      'sourceDatabasePath',
      'destinationDatabasePath',
      'sourceDatabaseText',
      'destinationDatabaseText',
      'mappings',
      'rows',
      'references',
      'inventory',
      'registryBefore',
      'registryAfter',
      'guards',
    ])
  )
    return fail('The pending batch row move journal has an unsupported format and was left untouched.');

  const valid =
    raw.version === 2 &&
    typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(raw.id) &&
    isPageId(raw.sourceDatabaseId) &&
    isPageId(raw.destinationDatabaseId) &&
    raw.sourceDatabaseId !== raw.destinationDatabaseId &&
    isSafePath(raw.sourceDatabasePath) &&
    isSafePath(raw.destinationDatabasePath) &&
    sourceDatabasePath.toLocaleLowerCase().endsWith('.md') &&
    destinationDatabasePath.toLocaleLowerCase().endsWith('.md') &&
    typeof raw.sourceDatabaseText === 'string' &&
    typeof raw.destinationDatabaseText === 'string' &&
    isRecord(raw.mappings) &&
    Object.entries(raw.mappings).every(([key, value]) =>
      isPageId(key) && typeof value === 'string' &&
      (value === '' || value === '@preserve-as-yaml' || isPageId(value)),
    ) &&
    Array.isArray(raw.rows) && raw.rows.length >= 2 && raw.rows.length <= MAX_BATCH_ROW_MOVE_ROWS &&
    raw.rows.every((entry) =>
      isRecord(entry) &&
      hasOnlyKeys(entry, ['rowId', 'sourcePath', 'destinationPath', 'beforeText', 'afterText']) &&
      isPageId(entry.rowId) &&
      isSafePath(entry.sourcePath) &&
      isSafePath(entry.destinationPath) &&
      entry.sourcePath.toLocaleLowerCase().endsWith('.md') &&
      entry.destinationPath.toLocaleLowerCase().endsWith('.md') &&
      entry.sourcePath !== entry.destinationPath &&
      entry.sourcePath.slice(0, entry.sourcePath.lastIndexOf('/')) === sourceDatabasePath.slice(0, -3) &&
      entry.destinationPath.slice(0, entry.destinationPath.lastIndexOf('/')) === destinationDatabasePath.slice(0, -3) &&
      entry.sourcePath.slice(entry.sourcePath.lastIndexOf('/') + 1) === entry.destinationPath.slice(entry.destinationPath.lastIndexOf('/') + 1) &&
      typeof entry.beforeText === 'string' && typeof entry.afterText === 'string',
    ) &&
    Array.isArray(raw.references) && raw.references.length <= MAX_BATCH_ROW_MOVE_REFERENCES &&
    raw.references.every((entry) =>
      isRecord(entry) &&
      hasOnlyKeys(entry, ['pageId', 'path', 'beforeText', 'afterText']) &&
      isPageId(entry.pageId) &&
      isSafePath(entry.path) &&
      entry.path.toLocaleLowerCase().endsWith('.md') &&
      typeof entry.beforeText === 'string' && typeof entry.afterText === 'string',
    ) &&
    Array.isArray(raw.inventory) && raw.inventory.length <= MAX_BATCH_ROW_MOVE_INVENTORY_ENTRIES &&
    raw.inventory.every((entry) =>
      isRecord(entry) && hasOnlyKeys(entry, ['path', 'sha256']) && isSafePath(entry.path) &&
      entry.path.toLocaleLowerCase().endsWith('.md') &&
      typeof entry.sha256 === 'string' && /^[a-f0-9]{64}$/.test(entry.sha256),
    ) &&
    typeof raw.registryBefore === 'string' &&
    typeof raw.registryAfter === 'string' &&
    raw.registryBefore !== raw.registryAfter &&
    Array.isArray(raw.guards) && raw.guards.length <= 256 &&
    raw.guards.every((guard) =>
      isRecord(guard) && hasOnlyKeys(guard, ['path', 'text']) && isSafeGuardPath(guard.path) &&
      (guard.text === null || typeof guard.text === 'string'),
    );
  if (!valid) return fail('The pending batch row move journal contains invalid fields and was left untouched.');

  const journal = raw as unknown as BatchRowMoveJournal;
  if (Object.keys(journal.mappings).length > 64)
    return fail('The batch row move journal mapping exceeds its safe limit and was left untouched.');
  const staticPaths = new Set([
    '.morrow/workspace.json',
    '.morrow/row-move-recovery.json',
    journal.sourceDatabasePath.toLocaleLowerCase(),
    journal.destinationDatabasePath.toLocaleLowerCase(),
  ]);
  const seenPaths = new Set<string>();
  let previousInventoryPath = '';
  const seenInventoryPaths = new Set<string>();
  for (const entry of journal.inventory) {
    const key = entry.path.toLocaleLowerCase();
    if (
      seenInventoryPaths.has(key) ||
      entry.path.localeCompare(previousInventoryPath) < 0 ||
      staticPaths.has(key)
    )
      return fail('The batch row move journal has an unordered or conflicting Markdown inventory.');
    if (journal.rows.some((row) => row.sourcePath === entry.path || row.destinationPath === entry.path))
      return fail('The Markdown inventory overlaps a selected row path.');
    seenInventoryPaths.add(key);
    seenPaths.add(key);
    previousInventoryPath = entry.path;
  }
  for (const row of journal.rows) {
    const idKey = `id:${row.rowId}`;
    if (seenPaths.has(idKey)) return fail('The batch row move journal repeats a row identity and was left untouched.');
    seenPaths.add(idKey);
    for (const path of [row.sourcePath, row.destinationPath]) {
      const key = path.toLocaleLowerCase();
      if (seenPaths.has(key) || staticPaths.has(key))
        return fail('The batch row move journal has conflicting row paths and was left untouched.');
      seenPaths.add(key);
    }
  }
  const seenReferencePaths = new Set<string>();
  for (const reference of journal.references) {
    const key = reference.path.toLocaleLowerCase();
    if (
      seenReferencePaths.has(key) ||
      !journal.inventory.some((entry) => entry.path === reference.path) || staticPaths.has(key) ||
      journal.rows.some((row) => row.rowId === reference.pageId) ||
      journal.references.some((other) => other !== reference && other.pageId === reference.pageId)
    )
      return fail('The batch row move journal has conflicting link referrers and was left untouched.');
    seenReferencePaths.add(key);
  }
  for (const guard of journal.guards) {
    const key = guard.path.toLocaleLowerCase();
    if (seenPaths.has(key) || staticPaths.has(key))
      return fail('The batch row move journal has conflicting guards and was left untouched.');
    seenPaths.add(key);
  }
  const identity = validateBatchRowMoveJournalIdentity(journal, journal.registryBefore);
  if (!identity.ok || identity.value !== 'before')
    return fail(identity.ok ? 'The batch row move journal is already on its destination side.' : identity.error);
  return ok(journal);
}

export function classifyBatchRowMoveStage(
  journal: BatchRowMoveJournal,
  current: BatchRowMoveCurrent,
): Result<BatchRowMoveStage> {
  if (current.rows.length !== journal.rows.length || current.references.length !== journal.references.length)
    return fail('The batch row move does not match its journaled file set.');
  const rowsComplete = current.rows.every((state, index) => {
    const row = journal.rows[index]!;
    const ready = state.sourceExists && !state.destinationExists && state.source === row.beforeText && state.destination === null;
    const renamed = !state.sourceExists && state.destinationExists && state.source === null && state.destination === row.beforeText;
    const written = !state.sourceExists && state.destinationExists && state.source === null && state.destination === row.afterText;
    return ready || renamed || written;
  });
  if (!rowsComplete) return fail('A row file changed outside Morrow during the batch transfer; no files were overwritten.');
  const referencesKnown = current.references.every((state, index) => {
    const reference = journal.references[index]!;
    return state.text === reference.beforeText || state.text === reference.afterText;
  });
  if (!referencesKnown)
    return fail('A link referrer changed outside Morrow during the batch transfer; no files were overwritten.');
  const allWritten = current.rows.every((state, index) => {
    const row = journal.rows[index]!;
    return !state.sourceExists && state.destinationExists && state.source === null && state.destination === row.afterText;
  }) && current.references.every((state, index) => state.text === journal.references[index]!.afterText);

  if (current.registry === journal.registryAfter) {
    if (!allWritten) return fail('The workspace index changed before every row and link was safely written.');
    return ok('complete');
  }
  if (current.registry !== journal.registryBefore)
    return fail('The workspace index changed outside Morrow during the batch transfer; no files were overwritten.');
  return ok('replay');
}
