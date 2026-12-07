import { isSimpleRowMovePreview, planRowMovePreview } from '../core/rowMovePreview';
import { fail, ok } from '../core/result';
import type { Result } from '../core/result';
import { loadVault } from '../core/vault/load';
import type { VaultScan } from '../core/vault/load';
import { basename, stripExtension } from '../core/vault/paths';
import { composeFrontmatter, managedFrontmatter, readPageText, renderPageText } from '../core/vault/pageFile';
import { splitFrontmatter } from '../core/vault/frontmatter';
import type { PageId, PageMeta } from '../core/model';

export const SIMPLE_ROW_MOVE_JOURNAL_PATH = '.morrow/row-move-recovery.json';
export const MAX_SIMPLE_ROW_MOVE_JOURNAL_BYTES = 2_000_000;

export interface SimpleRowMoveJournal {
  version: 1;
  id: string;
  rowId: string;
  sourceDatabaseId: string;
  destinationDatabaseId: string;
  sourceDatabasePath: string;
  destinationDatabasePath: string;
  sourceDatabaseText: string;
  destinationDatabaseText: string;
  mappings: Record<string, string>;
  sourcePath: string;
  destinationPath: string;
  beforeText: string;
  afterText: string;
  registryBefore: string | null;
  registryAfter: string;
  guards: Array<{ path: string; text: string | null }>;
}

export type SimpleRowMoveStage = 'ready' | 'renamed' | 'written' | 'complete';

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function isSafePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 500) return false;
  if (value.startsWith('/') || value.includes('\\') || value.includes('\0')) return false;
  const parts = value.split('/');
  return parts.every((part) => part.length > 0 && part !== '.' && part !== '..') &&
    !parts.some((part) => ['.morrow', '.trash'].includes(part.replace(/[. ]+$/g, '').toLowerCase())) &&
    !value.includes(':');
}

function isSafeGuardPath(value: unknown): value is string {
  return value === '.morrow/recent.json' || isSafePath(value);
}

function isPageId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (isRecord(value))
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'undefined';
}

/** Rebuilds the destination note from guarded source bytes, schemas and the recorded validated mapping. */
export function expectedSimpleRowMoveAfterText(journal: SimpleRowMoveJournal): Result<string> {
  if (journal.registryBefore === null)
    return fail('The row move journal has no original workspace identity map.');
  let registry: unknown;
  let recent: unknown;
  try {
    registry = JSON.parse(journal.registryBefore) as unknown;
    const recentText = journal.guards.find((guard) => guard.path === '.morrow/recent.json')?.text ?? null;
    recent = recentText === null ? null : JSON.parse(recentText) as unknown;
  } catch {
    return fail('The row move journal has malformed source metadata.');
  }

  const files = [
    { path: journal.sourceDatabasePath, text: journal.sourceDatabaseText },
    { path: journal.destinationDatabasePath, text: journal.destinationDatabaseText },
    ...journal.guards.flatMap((guard) => {
      if (!guard.text || !guard.path.toLowerCase().endsWith('.md')) return [];
      return readPageText(guard.text).kind === 'database'
        ? [{ path: guard.path, text: guard.text }]
        : [];
    }),
    { path: journal.sourcePath, text: journal.beforeText },
  ].map((file) => ({ ...file, mtime: 1, birthtime: 1 }));
  const scan: VaultScan = { files, folders: [], others: [], registry, recent };
  let optionId = 0;
  const loaded = loadVault(scan, () => `row-move-option-${++optionId}`, 1);
  if (loaded.unreadable.length > 0 || loaded.protectedPages.size > 0)
    return fail('The guarded source files cannot be reconstructed as editable Markdown pages.');
  const pages = Object.fromEntries(loaded.pages.map((page) => [page.id, page])) as Record<PageId, PageMeta>;
  const state = { pages, docs: loaded.docs };
  const sourceDatabase = pages[journal.sourceDatabaseId]?.database;
  if (
    !sourceDatabase ||
    Object.keys(journal.mappings).length !== sourceDatabase.properties.length ||
    sourceDatabase.properties.some((property) => !Object.hasOwn(journal.mappings, property.id))
  )
    return fail('The row move journal mapping does not match the guarded source schema.');
  const planned = planRowMovePreview(
    state,
    journal.sourceDatabaseId,
    journal.destinationDatabaseId,
    [journal.rowId],
    journal.mappings,
  );
  if (!planned.ok || !planned.value.compatible || !isSimpleRowMovePreview(state, planned.value))
    return fail(planned.ok ? planned.value.issues.join('\n') || 'The stored mapping is not a supported simple row move.' : planned.error);
  const sourceRow = pages[journal.rowId];
  const destination = pages[journal.destinationDatabaseId];
  const mappedRow = planned.value.rows[0];
  const pageSource = loaded.sources.get(journal.rowId);
  if (
    !sourceRow ||
    !destination?.database ||
    !mappedRow ||
    !pageSource ||
    typeof pageSource.body !== 'string'
  )
    return fail('The row move journal is missing a required source page or database.');

  const moved: PageMeta = {
    ...sourceRow,
    parentId: journal.destinationDatabaseId,
    properties: mappedRow.properties,
    extra: mappedRow.extra,
  };
  try {
    const managed = managedFrontmatter(
      moved,
      basename(stripExtension(journal.destinationPath)),
      destination.database,
    );
    const expected = renderPageText(
      composeFrontmatter(managed, moved.extra, pageSource, moved),
      pageSource,
      pageSource.body,
    );
    const beforeBody = splitFrontmatter(journal.beforeText).body;
    const afterBody = splitFrontmatter(expected).body;
    if (beforeBody !== afterBody)
      return fail('The row body would change during the move.');
    return ok(expected);
  } catch {
    return fail('The destination row YAML could not be reconstructed losslessly.');
  }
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

/** Confirms that this journal moves exactly the row ID between its recorded database folders. */
export function validateSimpleRowMoveJournalIdentity(
  journal: SimpleRowMoveJournal,
  currentRegistry: string | null,
): Result<'before' | 'after'> {
  const before = registryPages(journal.registryBefore);
  const after = registryPages(journal.registryAfter);
  if (!before || !after || journal.registryBefore === null)
    return fail('The row move journal has no verifiable workspace identity map.');
  if (
    stableJson({ ...before.root, pages: undefined }) !== stableJson({ ...after.root, pages: undefined })
  )
    return fail('The row move journal changes unrelated workspace metadata.');

  const beforeSource = before.pages[journal.sourcePath];
  const beforeDestination = before.pages[journal.destinationPath];
  const afterSource = after.pages[journal.sourcePath];
  const afterDestination = after.pages[journal.destinationPath];
  const sourceDatabaseBefore = before.pages[journal.sourceDatabasePath];
  const destinationDatabaseBefore = before.pages[journal.destinationDatabasePath];
  const sourceDatabaseAfter = after.pages[journal.sourceDatabasePath];
  const destinationDatabaseAfter = after.pages[journal.destinationDatabasePath];
  const pageId = (value: unknown) => isRecord(value) && value.id;
  if (
    pageId(beforeSource) !== journal.rowId ||
    beforeDestination !== undefined ||
    afterSource !== undefined ||
    pageId(afterDestination) !== journal.rowId ||
    pageId(sourceDatabaseBefore) !== journal.sourceDatabaseId ||
    pageId(destinationDatabaseBefore) !== journal.destinationDatabaseId ||
    pageId(sourceDatabaseAfter) !== journal.sourceDatabaseId ||
    pageId(destinationDatabaseAfter) !== journal.destinationDatabaseId
  )
    return fail('The row move journal does not match the registered row and databases.');

  for (const [pages, id] of [
    [before.pages, journal.rowId],
    [after.pages, journal.rowId],
    [before.pages, journal.sourceDatabaseId],
    [after.pages, journal.sourceDatabaseId],
    [before.pages, journal.destinationDatabaseId],
    [after.pages, journal.destinationDatabaseId],
  ] as const) {
    if (Object.values(pages).filter((entry) => pageId(entry) === id).length !== 1)
      return fail('The row move journal has an ambiguous row identity.');
  }

  const beforeRow = beforeSource as Record<string, unknown>;
  const afterRow = afterDestination as Record<string, unknown>;
  const { order: beforeOrder, ...beforeFields } = beforeRow;
  const { order: afterOrder, ...afterFields } = afterRow;
  if (
    typeof beforeOrder !== 'number' || !Number.isFinite(beforeOrder) ||
    typeof afterOrder !== 'number' || !Number.isFinite(afterOrder) ||
    stableJson(beforeFields) !== stableJson(afterFields)
  )
    return fail('The row move journal changes the row identity or metadata beyond its position.');

  const paths = new Set([...Object.keys(before.pages), ...Object.keys(after.pages)]);
  const sourceFolder = journal.sourceDatabasePath.slice(0, -3);
  const destinationFolder = journal.destinationDatabasePath.slice(0, -3);
  for (const wanted of [
    journal.sourcePath,
    journal.destinationPath,
    journal.sourceDatabasePath,
    journal.destinationDatabasePath,
  ]) {
    if ([...paths].some((path) => path.toLocaleLowerCase() === wanted.toLocaleLowerCase() && path !== wanted))
      return fail('The row move journal contains a case-aliased path.');
  }
  paths.delete(journal.sourcePath);
  paths.delete(journal.destinationPath);
  for (const path of paths) {
    const beforeEntry = before.pages[path];
    const afterEntry = after.pages[path];
    const directChild = [sourceFolder, destinationFolder].some((folder) => {
      const prefix = `${folder}/`;
      return path.startsWith(prefix) && !path.slice(prefix.length).includes('/');
    });
    const orderOnlyChange = (() => {
      if (!directChild || !isRecord(beforeEntry) || !isRecord(afterEntry)) return false;
      const { order: beforeOrder, ...beforeFields } = beforeEntry;
      const { order: afterOrder, ...afterFields } = afterEntry;
      return Number.isFinite(beforeOrder) && Number.isFinite(afterOrder) && stableJson(beforeFields) === stableJson(afterFields);
    })();
    if (stableJson(beforeEntry) !== stableJson(afterEntry) && !orderOnlyChange)
      return fail(`The row move journal changes an unrelated page identity at “${path}”.`);
  }

  if (currentRegistry === journal.registryBefore) return ok('before');
  if (currentRegistry === journal.registryAfter) return ok('after');
  return fail('The workspace index matches neither recorded side of the row move.');
}

export function serializeSimpleRowMoveJournal(journal: SimpleRowMoveJournal): Result<string> {
  const text = `${JSON.stringify(journal)}\n`;
  if (byteLength(text) > MAX_SIMPLE_ROW_MOVE_JOURNAL_BYTES)
    return fail('This row is too large for the bounded recovery journal.');
  const validated = parseSimpleRowMoveJournal(text);
  if (!validated.ok) return fail(validated.error);
  return ok(text);
}

export function parseSimpleRowMoveJournal(text: string): Result<SimpleRowMoveJournal> {
  if (byteLength(text) > MAX_SIMPLE_ROW_MOVE_JOURNAL_BYTES)
    return fail('The pending row move journal exceeds its safe size limit and was left untouched.');
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return fail('The pending row move journal is malformed and was left untouched.');
  }
  if (!isRecord(raw) || !hasOnlyKeys(raw, [
    'version', 'id', 'rowId', 'sourceDatabaseId', 'destinationDatabaseId', 'sourceDatabasePath',
    'destinationDatabasePath', 'sourceDatabaseText', 'destinationDatabaseText', 'mappings', 'sourcePath', 'destinationPath', 'beforeText', 'afterText',
    'registryBefore', 'registryAfter', 'guards',
  ]))
    return fail('The pending row move journal has an unsupported format and was left untouched.');

  const valid =
    raw.version === 1 &&
    typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(raw.id) &&
    isPageId(raw.rowId) &&
    isPageId(raw.sourceDatabaseId) &&
    isPageId(raw.destinationDatabaseId) &&
    raw.sourceDatabaseId !== raw.destinationDatabaseId &&
    isSafePath(raw.sourceDatabasePath) &&
    isSafePath(raw.destinationDatabasePath) &&
    raw.sourceDatabasePath.toLocaleLowerCase().endsWith('.md') &&
    raw.destinationDatabasePath.toLocaleLowerCase().endsWith('.md') &&
    typeof raw.sourceDatabaseText === 'string' &&
    typeof raw.destinationDatabaseText === 'string' &&
    isRecord(raw.mappings) &&
    Object.entries(raw.mappings).every(([key, value]) =>
      isPageId(key) &&
      typeof value === 'string' &&
      (value === '' || value === '@preserve-as-yaml' || isPageId(value)),
    ) &&
    isSafePath(raw.sourcePath) &&
    isSafePath(raw.destinationPath) &&
    raw.sourcePath !== raw.destinationPath &&
    raw.sourcePath.toLocaleLowerCase().endsWith('.md') &&
    raw.destinationPath.toLocaleLowerCase().endsWith('.md') &&
    raw.sourcePath.lastIndexOf('/') > 0 &&
    raw.destinationPath.lastIndexOf('/') > 0 &&
    raw.sourcePath.slice(0, raw.sourcePath.lastIndexOf('/')) === raw.sourceDatabasePath.slice(0, -3) &&
    raw.destinationPath.slice(0, raw.destinationPath.lastIndexOf('/')) === raw.destinationDatabasePath.slice(0, -3) &&
    raw.sourcePath.slice(raw.sourcePath.lastIndexOf('/') + 1) ===
      raw.destinationPath.slice(raw.destinationPath.lastIndexOf('/') + 1) &&
    typeof raw.beforeText === 'string' &&
    typeof raw.afterText === 'string' &&
    (raw.registryBefore === null || typeof raw.registryBefore === 'string') &&
    typeof raw.registryAfter === 'string' &&
    raw.registryBefore !== raw.registryAfter &&
    Array.isArray(raw.guards) &&
    raw.guards.every((guard) =>
      isRecord(guard) &&
      hasOnlyKeys(guard, ['path', 'text']) &&
      isSafeGuardPath(guard.path) &&
      (guard.text === null || typeof guard.text === 'string'),
    );
  if (!valid) return fail('The pending row move journal contains invalid fields and was left untouched.');

  const journal = raw as unknown as SimpleRowMoveJournal;
  if (Object.keys(journal.mappings).length > 64)
    return fail('The pending row move journal mapping exceeds its safe limit and was left untouched.');
  const guards = journal.guards;
  const guardPaths = new Set<string>();
  for (const guard of guards) {
    const normalized = guard.path.toLocaleLowerCase();
    if (
      guardPaths.has(normalized) ||
      normalized === journal.sourcePath.toLocaleLowerCase() ||
      normalized === journal.destinationPath.toLocaleLowerCase() ||
      normalized === '.morrow/workspace.json' ||
      normalized === SIMPLE_ROW_MOVE_JOURNAL_PATH ||
      normalized === journal.sourceDatabasePath.toLocaleLowerCase() ||
      normalized === journal.destinationDatabasePath.toLocaleLowerCase()
    )
      return fail('The pending row move journal has conflicting guards and was left untouched.');
    guardPaths.add(normalized);
  }

  return ok(journal);
}

export function classifySimpleRowMoveStage(
  journal: SimpleRowMoveJournal,
  current: {
    sourceExists: boolean;
    destinationExists: boolean;
    source: string | null;
    destination: string | null;
    registry: string | null;
  },
): Result<SimpleRowMoveStage> {
  let fileStage: Exclude<SimpleRowMoveStage, 'complete'>;
  if (
    current.sourceExists &&
    !current.destinationExists &&
    current.source === journal.beforeText
  ) fileStage = 'ready';
  else if (
    !current.sourceExists &&
    current.destinationExists &&
    current.destination === journal.afterText
  ) fileStage = 'written';
  else if (
    !current.sourceExists &&
    current.destinationExists &&
    current.destination === journal.beforeText
  ) fileStage = 'renamed';
  else return fail('A row file changed outside Morrow during the move; no files were overwritten.');

  if (current.registry === journal.registryAfter) {
    if (fileStage !== 'written')
      return fail('The workspace index changed before the moved row was safely written.');
    return ok('complete');
  }
  if (current.registry !== journal.registryBefore)
    return fail('The workspace index changed outside Morrow during the move; no files were overwritten.');
  return ok(fileStage);
}
