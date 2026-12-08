import { validateDoc, walk } from './doc';
import { DEFAULT_COVER_POSITION, emptyDoc } from './model';
import type { DocNode, PageId, PageMeta, PropDef, PropValue, WorkspaceState } from './model';
import { normalizeDatabase, normalizePage } from './migrations';
import { normalizeExtra } from './vault/frontmatter';
import { fail, ok } from './result';
import type { Result } from './result';

export const ROW_CLIPBOARD_PREFIX = 'morrow-row-clipboard:v1\n';
export const MAX_ROW_CLIPBOARD_CHARS = 1_000_000;
export const MAX_ROW_CLIPBOARD_ROWS = 200;

export interface RowClipboardEntry {
  page: PageMeta;
  doc: DocNode;
}

export interface RowClipboardPayload {
  version: 1;
  kind: 'morrow-row-clipboard';
  sourceDatabaseId: PageId;
  sourceProperties: PropDef[];
  rows: RowClipboardEntry[];
}

const LEGACY_PAGE_KEYS = [
  'id', 'parentId', 'title', 'icon', 'kind', 'order', 'createdAt', 'updatedAt', 'trashedAt', 'archivedAt',
  'favorite', 'dailyDate', 'lastOpenedAt', 'tags', 'controls', 'properties', 'extra', 'database', 'cover',
  'coverPosition', 'noteStyle', 'calculatedResultBackground', 'encrypted',
] as const;
const PAGE_KEYS = [...LEGACY_PAGE_KEYS, 'hideTasks'] as const;
const LEGACY_PAGE_METADATA_FIELDS = [
  'controls', 'coverPosition', 'noteStyle', 'calculatedResultBackground',
] as const;
const legacyPageMetadataPresence = new WeakMap<object, ReadonlySet<string>>();
const legacyCoverPositionWire = new WeakMap<object, {
  value: number;
  normalized: number;
  cover: string | null;
}>();
const NAMED_CONTROL_CLIPBOARD_ERROR =
  'Rows with named controls cannot be represented in the historical v1 clipboard format.';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function isPropertyValue(value: unknown): value is PropValue {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    (Array.isArray(value) && value.every((item) => typeof item === 'string'))
  );
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
  });
}

function unchangedCoverPositionWire(page: Record<string, unknown>): number | undefined {
  const original = legacyCoverPositionWire.get(page);
  return original && original.cover === page.cover && original.normalized === page.coverPosition
    ? original.value
    : undefined;
}

function boundedPlainJson(value: unknown, depth = 0): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (depth >= 8) return false;
  if (Array.isArray(value)) return value.length <= 1000 && value.every((item) => boundedPlainJson(item, depth + 1));
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  return entries.length <= 200 && entries.every(([key, item]) =>
    key.length <= 200 && key !== '__proto__' && key !== 'constructor' && key !== 'prototype' &&
    boundedPlainJson(item, depth + 1),
  );
}

function hasUnrepresentableNamedControls(
  page: { controls?: unknown; extra?: unknown },
  doc: DocNode,
): boolean {
  const extraControls = isRecord(page.extra) ? page.extra.controls : undefined;
  if (
    (Array.isArray(page.controls) && page.controls.length > 0) ||
    (Array.isArray(extraControls) && extraControls.length > 0)
  ) return true;
  let found = false;
  walk(doc, (node) => {
    if (node.type === 'namedControl') found = true;
  });
  return found;
}

function validLegacyPageMetadata(key: (typeof LEGACY_PAGE_METADATA_FIELDS)[number], value: unknown): boolean {
  if (key === 'controls') return Array.isArray(value) && value.length <= 100 && boundedPlainJson(value);
  if (key === 'coverPosition')
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
  if (key === 'calculatedResultBackground') return value === null || typeof value === 'boolean';
  if (value === null) return true;
  if (!isRecord(value)) return false;
  return (
    Object.keys(value).every((field) => ['font', 'fontSize', 'lineHeight', 'blockSpacing', 'width'].includes(field)) &&
    ['serif', 'sans', 'mono'].includes(String(value.font)) &&
    typeof value.fontSize === 'number' && Number.isFinite(value.fontSize) && value.fontSize >= 12 && value.fontSize <= 32 &&
    typeof value.lineHeight === 'number' && Number.isFinite(value.lineHeight) && value.lineHeight >= 1.2 && value.lineHeight <= 2.4 &&
    typeof value.blockSpacing === 'number' && Number.isFinite(value.blockSpacing) && value.blockSpacing >= 0 && value.blockSpacing <= 40 &&
    ['comfortable', 'wide', 'full'].includes(String(value.width))
  );
}

export function createRowClipboardPayload(
  state: WorkspaceState,
  databaseId: PageId,
  rowIds: readonly PageId[],
): Result<RowClipboardPayload> {
  const databasePage = state.pages[databaseId];
  const database = databasePage?.kind === 'database' ? databasePage.database : null;
  if (!database) return fail('Rows cannot be copied from a table that is no longer available.');
  if (rowIds.length === 0) return fail('Select at least one row to copy.');
  if (rowIds.length > MAX_ROW_CLIPBOARD_ROWS)
    return fail(`A row clipboard action can include at most ${MAX_ROW_CLIPBOARD_ROWS} rows.`);
  if (new Set(rowIds).size !== rowIds.length) return fail('A row was selected more than once.');

  const rows: RowClipboardEntry[] = [];
  for (const id of rowIds) {
    const page = state.pages[id];
    if (!page || page.parentId !== databaseId || page.trashedAt !== null)
      return fail('A selected row is no longer part of this table. Refresh the selection and try again.');
    if (page.encrypted) return fail('Encrypted rows cannot be copied into an unencrypted table.');
    if (page.kind === 'database' || page.database) return fail('A nested table cannot be copied as a row.');
    const validDoc = validateDoc(state.docs[id] ?? emptyDoc());
    if (!validDoc.ok) return fail(`The content of “${page.title || 'Untitled'}” cannot be copied: ${validDoc.error}`);
    if (hasUnrepresentableNamedControls(page, validDoc.value))
      return fail(NAMED_CONTROL_CLIPBOARD_ERROR);
    const rowPage = structuredClone(page);
    delete rowPage.controls;
    const presentMetadata = new Set(
      LEGACY_PAGE_METADATA_FIELDS.filter((field) =>
        field === 'coverPosition'
          ? rowPage.coverPosition !== DEFAULT_COVER_POSITION || Object.hasOwn(rowPage.extra, field)
          : Object.hasOwn(rowPage, field) || Object.hasOwn(rowPage.extra, field),
      ),
    );
    legacyPageMetadataPresence.set(rowPage, presentMetadata);
    rows.push({ page: rowPage, doc: structuredClone(validDoc.value) });
  }

  return ok({
    version: 1,
    kind: 'morrow-row-clipboard',
    sourceDatabaseId: databaseId,
    sourceProperties: structuredClone(database.properties),
    rows,
  });
}

export function serializeRowClipboard(value: unknown): Result<string> {
  const validated = validateRowClipboardPayload(value);
  if (!validated.ok) return validated;
  const relationProperty = validated.value.sourceProperties.find((property) => property.type === 'relation');
  if (relationProperty)
    return fail(
      `Relation “${relationProperty.name}” cannot be copied in the interoperable v1 row clipboard: this release stores target titles, while v1 requires a relation configuration and stable row ids.`,
    );
  const rows: RowClipboardEntry[] = [];
  for (const entry of validated.value.rows) {
    if (entry.page.hideTasks)
      return fail('Rows with hide-tasks enabled cannot be copied in the interoperable v1 clipboard format.');
    const page = structuredClone(entry.page) as unknown as Record<string, unknown>;
    const extra = structuredClone(entry.page.extra);
    const presentMetadata = legacyPageMetadataPresence.get(entry.page) ?? new Set<string>();
    for (const field of LEGACY_PAGE_METADATA_FIELDS) {
      if (!presentMetadata.has(field)) {
        delete page[field];
        continue;
      }
      if (field === 'coverPosition') {
        const original = unchangedCoverPositionWire(entry.page as unknown as Record<string, unknown>);
        const metadata = original ?? (Object.hasOwn(page, field) ? page[field] : extra[field]);
        if (!validLegacyPageMetadata(field, metadata))
          return fail(`The historical “${field}” metadata cannot be preserved safely in the v1 clipboard format.`);
        if (Object.hasOwn(extra, field) && canonical(extra[field]) !== canonical(metadata))
          return fail(`The historical “${field}” metadata conflicts with the page field.`);
        page[field] = metadata;
        delete extra[field];
        continue;
      }
      if (!Object.hasOwn(extra, field)) continue;
      const metadata = extra[field];
      if (!validLegacyPageMetadata(field, metadata))
        return fail(`The historical “${field}” metadata cannot be preserved safely in the v1 clipboard format.`);
      if (Object.hasOwn(page, field) && canonical(page[field]) !== canonical(metadata))
        return fail(`The historical “${field}” metadata conflicts with the page field.`);
      page[field] = metadata;
      delete extra[field];
    }
    page.extra = extra;
    delete page.hideTasks;
    const orderedPage = Object.fromEntries(
      LEGACY_PAGE_KEYS.filter((key) => Object.hasOwn(page, key)).map((key) => [key, page[key]]),
    ) as unknown as PageMeta;
    rows.push({ page: orderedPage, doc: entry.doc });
  }
  const compatiblePayload: RowClipboardPayload = { ...validated.value, rows };
  let text: string;
  try {
    text = `${ROW_CLIPBOARD_PREFIX}${JSON.stringify(compatiblePayload)}`;
  } catch {
    return fail('The selected rows cannot be represented safely in the clipboard.');
  }
  if (text.length > MAX_ROW_CLIPBOARD_CHARS)
    return fail('The selected rows are too large for the row clipboard. Copy fewer rows.');
  return ok(text);
}

export function parseRowClipboardText(text: string): Result<RowClipboardPayload> {
  if (text.length > MAX_ROW_CLIPBOARD_CHARS) return fail('The row clipboard is larger than the safe limit.');
  const header = /^morrow-row-clipboard:v1\r?\n/.exec(text)?.[0];
  if (!header) return fail('The clipboard does not contain copied Morrow rows.');
  try {
    return validateRowClipboardPayload(JSON.parse(text.slice(header.length)));
  } catch {
    return fail('The copied rows could not be read. Copy them again from Morrow.');
  }
}

export function validateRowClipboardPayload(value: unknown): Result<RowClipboardPayload> {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['version', 'kind', 'sourceDatabaseId', 'sourceProperties', 'rows']) ||
    value.version !== 1 ||
    value.kind !== 'morrow-row-clipboard' ||
    !validId(value.sourceDatabaseId) ||
    !Array.isArray(value.sourceProperties) ||
    value.sourceProperties.length > 200 ||
    !Array.isArray(value.rows) ||
    value.rows.length < 1 ||
    value.rows.length > MAX_ROW_CLIPBOARD_ROWS
  ) return fail('Clipboard data is not a supported Morrow row payload.');

  const sourceDatabase = normalizeDatabase({ properties: value.sourceProperties, views: [] });
  const rawSourceProperties = value.sourceProperties.filter(isRecord);
  if (
    !sourceDatabase ||
    sourceDatabase.properties.length !== value.sourceProperties.length ||
    rawSourceProperties.length !== value.sourceProperties.length ||
    new Set(sourceDatabase.properties.map((prop) => prop.id)).size !== value.sourceProperties.length
  ) return fail('The copied table schema is not supported by this version of Morrow.');
  for (const rawProp of rawSourceProperties) {
    const normalized = sourceDatabase.properties.find((prop) => prop.id === rawProp.id);
    if (!normalized) return fail('The copied table schema is not supported by this version of Morrow.');
    if (rawProp.options !== undefined && canonical(rawProp.options) !== canonical(normalized.options))
      return fail(`The options for “${normalized.name}” could not be read exactly.`);
    if (rawProp.relation !== undefined && canonical(rawProp.relation) !== canonical(normalized.relation))
      return fail(`The relation for “${normalized.name}” could not be read exactly.`);
    if (rawProp.defaultValue !== undefined) {
      if (!isPropertyValue(rawProp.defaultValue))
        return fail(`The default for “${normalized.name}” is not a supported property value.`);
      if (canonical(normalized.defaultValue) !== canonical(rawProp.defaultValue))
        return fail(`The default for “${normalized.name}” could not be read exactly.`);
    }
  }

  const ids = new Set<string>();
  const rows: RowClipboardEntry[] = [];
  for (const entry of value.rows) {
    if (!isRecord(entry) || !hasOnlyKeys(entry, ['page', 'doc']) || !isRecord(entry.page))
      return fail('Clipboard data contains an invalid row.');
    if (!hasOnlyKeys(entry.page, PAGE_KEYS)) return fail('Clipboard data contains unsupported row fields.');
    if (
      Object.hasOwn(entry.page, 'archivedAt') &&
      entry.page.archivedAt !== null &&
      (typeof entry.page.archivedAt !== 'number' || !Number.isFinite(entry.page.archivedAt))
    ) return fail('Clipboard data contains an invalid archive timestamp.');
    if (
      !isRecord(entry.page.properties) ||
      Object.entries(entry.page.properties).some(([key, item]) => !validId(key) || !isPropertyValue(item))
    ) return fail('Clipboard data contains an invalid property value. The copied rows were not changed.');
    if (Object.hasOwn(entry.page, 'extra') && !isRecord(entry.page.extra))
      return fail('Clipboard data contains invalid row metadata. The copied rows were not changed.');
    if (Object.hasOwn(entry.page, 'hideTasks') && typeof entry.page.hideTasks !== 'boolean')
      return fail('Clipboard data contains an invalid hide-tasks setting.');
    const pageInput: Record<string, unknown> = { ...entry.page };
    const extra = isRecord(entry.page.extra) ? { ...entry.page.extra } : {};
    const presentMetadata = legacyPageMetadataPresence.get(entry.page) ?? new Set(
      LEGACY_PAGE_METADATA_FIELDS.filter((field) =>
        Object.hasOwn(pageInput, field) || Object.hasOwn(extra, field),
      ),
    );
    let coverPositionWire: number | undefined;
    for (const field of LEGACY_PAGE_METADATA_FIELDS) {
      if (!presentMetadata.has(field)) continue;
      const original = field === 'coverPosition' ? unchangedCoverPositionWire(entry.page) : undefined;
      const metadata = original ??
        (Object.hasOwn(entry.page, field) ? entry.page[field] : extra[field]);
      if (!validLegacyPageMetadata(field, metadata))
        return fail(`Clipboard data contains historical “${field}” metadata this version cannot preserve exactly.`);
      if (Object.hasOwn(extra, field) && canonical(extra[field]) !== canonical(metadata))
        return fail(`Clipboard data contains conflicting “${field}” metadata.`);
      if (field === 'coverPosition') {
        coverPositionWire = metadata as number;
        pageInput.coverPosition = metadata;
        delete extra[field];
      } else {
        extra[field] = metadata;
        delete pageInput[field];
      }
    }
    const normalizedExtra = normalizeExtra(extra);
    if (canonical(normalizedExtra) !== canonical(extra))
      return fail('Clipboard data contains historical row metadata that cannot be preserved exactly.');
    pageInput.extra = normalizedExtra;
    const page = normalizePage(pageInput);
    if (
      !page ||
      page.parentId !== value.sourceDatabaseId ||
      page.encrypted ||
      page.kind === 'database' ||
      page.database !== null ||
      page.trashedAt !== null ||
      ids.has(page.id) ||
      canonical(page.properties) !== canonical(entry.page.properties)
    ) return fail('Clipboard data contains a row that cannot be copied safely.');
    const doc = validateDoc(entry.doc);
    if (!doc.ok) return fail(`Clipboard row content is invalid: ${doc.error}`);
    if (hasUnrepresentableNamedControls(entry.page, doc.value))
      return fail(NAMED_CONTROL_CLIPBOARD_ERROR);
    ids.add(page.id);
    legacyPageMetadataPresence.set(page, presentMetadata);
    if (coverPositionWire !== undefined) {
      legacyCoverPositionWire.set(page, {
        value: coverPositionWire,
        normalized: page.coverPosition,
        cover: page.cover,
      });
    }
    rows.push({ page, doc: doc.value });
  }

  return ok({
    version: 1,
    kind: 'morrow-row-clipboard',
    sourceDatabaseId: value.sourceDatabaseId,
    sourceProperties: sourceDatabase.properties,
    rows,
  });
}
