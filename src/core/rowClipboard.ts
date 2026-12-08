import { validateDoc, walk } from './doc';
import { rowsOf } from './database';
import { DEFAULT_COVER_POSITION, emptyDoc } from './model';
import { displayTitle, isCalculatedProperty } from './model';
import type { DocNode, PageId, PageMeta, PropDef, PropValue, RelationLimit, WorkspaceState } from './model';
import { normalizeDatabase, normalizePage } from './migrations';
import { inspectInverseRelation, relationTargets, relationTitleResolvesUniquelyToRow } from './relations';
import { isEffectivelyTrashed } from './tree';
import { normalizeExtra } from './vault/frontmatter';
import { readProperty, writeProperty } from './vault/pageFile';
import { fail, ok } from './result';
import type { Result } from './result';

export const ROW_CLIPBOARD_PREFIX = 'morrow-row-clipboard:v1\n';
export const ROW_CLIPBOARD_RELATIONAL_PREFIX = 'morrow-row-clipboard:v2\n';
export const MAX_ROW_CLIPBOARD_CHARS = 1_000_000;
export const MAX_ROW_CLIPBOARD_ROWS = 200;
export const MAX_ROW_CLIPBOARD_RELATION_TARGETS = 500;

export interface RowClipboardEntry {
  page: PageMeta;
  doc: DocNode;
}

interface RowClipboardPayloadBase {
  kind: 'morrow-row-clipboard';
  sourceDatabaseId: PageId;
  sourceProperties: PropDef[];
  rows: RowClipboardEntry[];
}

export interface RowClipboardRelationConfiguration {
  sourceDatabaseId: PageId;
  sourcePropertyId: string;
  targetDatabaseId: PageId | null;
  relationLimit: RelationLimit;
  inversePropertyId: string | null;
  inverseRelationLimit: RelationLimit | null;
}

export interface RowClipboardRelationTarget {
  rowId: PageId;
  title: string;
}

export interface RowClipboardRelationReference {
  sourceDatabaseId: PageId;
  sourceRowId: PageId;
  sourcePropertyId: string;
  targetDatabaseId: PageId;
  targets: RowClipboardRelationTarget[];
}

export interface RowClipboardPayloadV1 extends RowClipboardPayloadBase {
  version: 1;
}

export interface RowClipboardPayloadV2 extends RowClipboardPayloadBase {
  version: 2;
  relationConfigurations: RowClipboardRelationConfiguration[];
  relationReferences: RowClipboardRelationReference[];
}

export type RowClipboardPayload = RowClipboardPayloadV1 | RowClipboardPayloadV2;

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
const NAMED_CONTROL_V2_CLIPBOARD_ERROR =
  'Rows with named controls cannot be represented in the v2 row clipboard format.';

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

function relationCellTitles(value: unknown, propertyName: string): Result<string[]> {
  if (value === undefined || value === null || value === '') return ok([]);
  const raw = typeof value === 'string' ? [value] : Array.isArray(value) ? value : null;
  if (!raw || raw.length > MAX_ROW_CLIPBOARD_RELATION_TARGETS || raw.some((item) => typeof item !== 'string')) {
    return fail(`Relation “${propertyName}” contains values that cannot be represented by stable row identities.`);
  }
  const titles = (raw as string[]).map((item) => item.trim());
  if (
    titles.some((title) => !title) ||
    new Set(titles.map((title) => title.toLowerCase())).size !== titles.length
  ) return fail(`Relation “${propertyName}” contains duplicate or empty targets that cannot be represented safely.`);
  return ok(titles);
}

function relationIdentityTitleKey(title: string): string | null {
  const property: PropDef = {
    id: 'relation-title-check',
    name: 'Relation title check',
    type: 'relation',
    options: [],
  };
  const stored = writeProperty(property, title);
  const decoded = readProperty(property, stored, () => 'relation-title-check-option').value;
  const targets = relationTargets(decoded);
  const inputKey = title.trim().toLowerCase();
  if (targets.length !== 1 || targets[0]!.trim().toLowerCase() !== inputKey) return null;
  return inputKey;
}

function relationConfiguration(
  state: WorkspaceState,
  sourceDatabaseId: PageId,
  property: PropDef,
  protectedIds: ReadonlySet<PageId>,
  targetRequired: boolean,
): Result<RowClipboardRelationConfiguration> {
  const targetDatabaseId = property.relation ?? null;
  if (isCalculatedProperty(property)) {
    return fail(`Calculated relation “${property.name}” cannot be copied as a stable row reference.`);
  }

  if (property.inversePropertyId && !targetDatabaseId) {
    return fail(`Relation “${property.name}” has an inverse link without a target table.`);
  }
  if (targetRequired && !targetDatabaseId) {
    return fail(`Relation “${property.name}” has row values but no configured target table.`);
  }

  if (targetDatabaseId && targetRequired) {
    const target = state.pages[targetDatabaseId];
    if (
      !target || target.kind !== 'database' || !target.database || isEffectivelyTrashed(state.pages, target.id) ||
      target.encrypted || protectedIds.has(target.id)
    ) return fail(`The target table for relation “${property.name}” is unavailable or protected.`);
  }

  let inverseRelationLimit: RelationLimit | null = null;
  if (property.inversePropertyId) {
    const inverse = inspectInverseRelation(state, sourceDatabaseId, property.id);
    if (inverse.status !== 'valid' || !inverse.targetProp || !inverse.targetDb) {
      return fail(`Relation “${property.name}” has an inverse configuration that cannot be verified.`);
    }
    if (isCalculatedProperty(inverse.targetProp)) {
      return fail(`The inverse relation for “${property.name}” is calculated and cannot be copied safely.`);
    }
    if (inverse.targetDb.encrypted || protectedIds.has(inverse.targetDb.id)) {
      return fail(`The inverse relation for “${property.name}” points to a protected table.`);
    }
    inverseRelationLimit = inverse.targetProp.relationLimit ?? 'multiple';
  }

  return ok({
    sourceDatabaseId,
    sourcePropertyId: property.id,
    targetDatabaseId,
    relationLimit: property.relationLimit ?? 'multiple',
    inversePropertyId: property.inversePropertyId ?? null,
    inverseRelationLimit,
  });
}

/** Resolve stored titles only inside their configured table, and only when the row identity is unique. */
function relationTargetRow(
  state: WorkspaceState,
  targetDatabaseId: PageId,
  title: string,
  protectedIds: ReadonlySet<PageId>,
): Result<PageMeta> {
  const matches = rowsOf(state, targetDatabaseId).filter(
    (row) =>
      row.kind !== 'database' && !row.database && displayTitle(row).trim().toLowerCase() === title.toLowerCase(),
  );
  if (matches.length > 1) {
    return fail(`Relation target “${title}” matches multiple live rows in its configured table.`);
  }
  const row = matches[0];
  if (!row || row.encrypted || protectedIds.has(row.id)) {
    return fail(`Relation target “${title}” does not identify one available live row in its configured table.`);
  }
  if (!relationTitleResolvesUniquelyToRow(state, targetDatabaseId, title, row.id)) {
    return fail(`Relation target “${title}” cannot be represented as one stable row reference.`);
  }
  return ok(row);
}

function verifyInverseRelationValue(
  state: WorkspaceState,
  sourceDatabaseId: PageId,
  sourceRow: PageMeta,
  propertyName: string,
  targetRow: PageMeta,
  inverseProperty: PropDef,
  protectedIds: ReadonlySet<PageId>,
): Result<void> {
  if (targetRow.encrypted || protectedIds.has(targetRow.id)) {
    return fail(`The inverse relation target for “${propertyName}” is protected or unavailable.`);
  }
  const titles = relationCellTitles(targetRow.properties[inverseProperty.id], inverseProperty.name);
  if (!titles.ok) return titles;
  if (inverseProperty.relationLimit === 'single' && titles.value.length > 1) {
    return fail(`The inverse relation “${inverseProperty.name}” exceeds its single-row limit.`);
  }
  const relatedSourceIds: PageId[] = [];
  for (const title of titles.value) {
    const matches = rowsOf(state, sourceDatabaseId).filter(
      (row) =>
        row.kind !== 'database' && !row.database && displayTitle(row).trim().toLowerCase() === title.toLowerCase(),
    );
    const relatedSource = matches[0];
    if (
      matches.length !== 1 ||
      !relatedSource ||
      relatedSource.encrypted ||
      protectedIds.has(relatedSource.id) ||
      !relationTitleResolvesUniquelyToRow(state, sourceDatabaseId, title, relatedSource.id)
    ) {
      return fail(`The inverse relation “${inverseProperty.name}” contains a target that is not uniquely available.`);
    }
    relatedSourceIds.push(relatedSource.id);
  }
  if (relatedSourceIds.filter((id) => id === sourceRow.id).length !== 1) {
    return fail(`The inverse relation “${inverseProperty.name}” does not uniquely point back to its source row.`);
  }
  return ok(undefined);
}

export function createRowClipboardPayload(
  state: WorkspaceState,
  databaseId: PageId,
  rowIds: readonly PageId[],
  protectedIds: ReadonlySet<PageId> = new Set<PageId>(),
): Result<RowClipboardPayload> {
  const databasePage = state.pages[databaseId];
  const database = databasePage?.kind === 'database' ? databasePage.database : null;
  if (!database) return fail('Rows cannot be copied from a table that is no longer available.');
  if (rowIds.length === 0) return fail('Select at least one row to copy.');
  if (rowIds.length > MAX_ROW_CLIPBOARD_ROWS)
    return fail(`A row clipboard action can include at most ${MAX_ROW_CLIPBOARD_ROWS} rows.`);
  if (new Set(rowIds).size !== rowIds.length) return fail('A row was selected more than once.');

  const relationProperties = database.properties.filter((property) => property.type === 'relation');
  const namedControlError = relationProperties.length > 0
    ? NAMED_CONTROL_V2_CLIPBOARD_ERROR
    : NAMED_CONTROL_CLIPBOARD_ERROR;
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
      return fail(namedControlError);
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

  if (relationProperties.length === 0) {
    return ok({
      version: 1,
      kind: 'morrow-row-clipboard',
      sourceDatabaseId: databaseId,
      sourceProperties: structuredClone(database.properties),
      rows,
    });
  }

  const relationConfigurations: RowClipboardRelationConfiguration[] = [];
  const relationReferences: RowClipboardRelationReference[] = [];
  for (const property of relationProperties) {
    const titlesByRow = new Map<PageId, string[]>();
    for (const entry of rows) {
      const sourceRow = state.pages[entry.page.id]!;
      const titles = relationCellTitles(sourceRow.properties[property.id], property.name);
      if (!titles.ok) return titles;
      titlesByRow.set(sourceRow.id, titles.value);
    }
    const targetRequired = [...titlesByRow.values()].some((titles) => titles.length > 0);
    const configuration = relationConfiguration(state, databaseId, property, protectedIds, targetRequired);
    if (!configuration.ok) return configuration;
    relationConfigurations.push(configuration.value);
    for (const entry of rows) {
      const sourceRow = state.pages[entry.page.id]!;
      const titles = titlesByRow.get(sourceRow.id) ?? [];
      if (configuration.value.relationLimit === 'single' && titles.length > 1) {
        return fail(`Relation “${property.name}” exceeds its single-row limit and cannot be copied safely.`);
      }
      if (titles.length === 0) continue;
      const targetDatabaseId = configuration.value.targetDatabaseId;
      if (!targetDatabaseId) {
        return fail(`Relation “${property.name}” has row values but no configured target table.`);
      }
      const targetRows: RowClipboardRelationTarget[] = [];
      const inverse = property.inversePropertyId ? inspectInverseRelation(state, databaseId, property.id) : null;
      for (const title of titles) {
        const targetRow = relationTargetRow(state, targetDatabaseId, title, protectedIds);
        if (!targetRow.ok) return fail(`Relation “${property.name}”: ${targetRow.error}`);
        if (inverse?.status === 'valid' && inverse.targetProp) {
          const backlink = verifyInverseRelationValue(
            state,
            databaseId,
            sourceRow,
            property.name,
            targetRow.value,
            inverse.targetProp,
            protectedIds,
          );
          if (!backlink.ok) return backlink;
        }
        targetRows.push({ rowId: targetRow.value.id, title });
      }
      relationReferences.push({
        sourceDatabaseId: databaseId,
        sourceRowId: sourceRow.id,
        sourcePropertyId: property.id,
        targetDatabaseId,
        targets: targetRows,
      });
    }
  }

  return ok({
    version: 2,
    kind: 'morrow-row-clipboard',
    sourceDatabaseId: databaseId,
    sourceProperties: structuredClone(database.properties),
    rows,
    relationConfigurations,
    relationReferences,
  });
}

export function serializeRowClipboard(value: unknown): Result<string> {
  const validated = validateRowClipboardPayload(value);
  if (!validated.ok) return validated;
  const relationProperty = validated.value.sourceProperties.find((property) => property.type === 'relation');
  const clipboardVersion = validated.value.version === 1 ? 'v1' : 'v2';
  if (validated.value.version === 1 && relationProperty)
    return fail(
      `Relation “${relationProperty.name}” cannot be copied in the interoperable v1 row clipboard: this release stores target titles, while v1 requires a relation configuration and stable row ids.`,
    );
  const rows: RowClipboardEntry[] = [];
  for (const entry of validated.value.rows) {
    if (validated.value.version === 1 && entry.page.hideTasks)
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
          return fail(`The historical “${field}” metadata cannot be preserved safely in the ${clipboardVersion} clipboard format.`);
        if (Object.hasOwn(extra, field) && canonical(extra[field]) !== canonical(metadata))
          return fail(`The historical “${field}” metadata conflicts with the page field.`);
        page[field] = metadata;
        delete extra[field];
        continue;
      }
      if (!Object.hasOwn(extra, field)) continue;
      const metadata = extra[field];
      if (!validLegacyPageMetadata(field, metadata))
        return fail(`The historical “${field}” metadata cannot be preserved safely in the ${clipboardVersion} clipboard format.`);
      if (Object.hasOwn(page, field) && canonical(page[field]) !== canonical(metadata))
        return fail(`The historical “${field}” metadata conflicts with the page field.`);
      page[field] = metadata;
      delete extra[field];
    }
    page.extra = extra;
    if (validated.value.version === 1 || !page.hideTasks) delete page.hideTasks;
    const pageKeys = validated.value.version === 1 ? LEGACY_PAGE_KEYS : PAGE_KEYS;
    const orderedPage = Object.fromEntries(
      pageKeys.filter((key) => Object.hasOwn(page, key)).map((key) => [key, page[key]]),
    ) as unknown as PageMeta;
    rows.push({ page: orderedPage, doc: entry.doc });
  }
  const compatiblePayload: RowClipboardPayload = { ...validated.value, rows };
  let text: string;
  try {
    const prefix = compatiblePayload.version === 1 ? ROW_CLIPBOARD_PREFIX : ROW_CLIPBOARD_RELATIONAL_PREFIX;
    text = `${prefix}${JSON.stringify(compatiblePayload)}`;
  } catch {
    return fail('The selected rows cannot be represented safely in the clipboard.');
  }
  if (text.length > MAX_ROW_CLIPBOARD_CHARS)
    return fail('The selected rows are too large for the row clipboard. Copy fewer rows.');
  return ok(text);
}

export function parseRowClipboardText(text: string): Result<RowClipboardPayload> {
  if (text.length > MAX_ROW_CLIPBOARD_CHARS) return fail('The row clipboard is larger than the safe limit.');
  const header = /^morrow-row-clipboard:v([12])\r?\n/.exec(text);
  if (!header) return fail('The clipboard does not contain copied Morrow rows.');
  try {
    const payload: unknown = JSON.parse(text.slice(header[0].length));
    if (!isRecord(payload) || payload.version !== Number(header[1])) {
      return fail('The clipboard header version does not match its row payload.');
    }
    return validateRowClipboardPayload(payload);
  } catch {
    return fail('The copied rows could not be read. Copy them again from Morrow.');
  }
}

export function validateRowClipboardPayload(value: unknown): Result<RowClipboardPayload> {
  if (isRecord(value) && value.version === 2) return validateRowClipboardV2Payload(value);
  return validateRowClipboardV1Payload(value);
}

function validateRowClipboardV1Payload(value: unknown): Result<RowClipboardPayloadV1> {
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

function isRelationLimit(value: unknown): value is RelationLimit {
  return value === 'single' || value === 'multiple';
}

function validateRowClipboardV2Payload(value: Record<string, unknown>): Result<RowClipboardPayloadV2> {
  if (
    !hasOnlyKeys(value, [
      'version', 'kind', 'sourceDatabaseId', 'sourceProperties', 'rows', 'relationConfigurations', 'relationReferences',
    ]) ||
    value.version !== 2 ||
    value.kind !== 'morrow-row-clipboard' ||
    !validId(value.sourceDatabaseId) ||
    !Array.isArray(value.sourceProperties) ||
    !Array.isArray(value.rows) ||
    !Array.isArray(value.relationConfigurations) ||
    !Array.isArray(value.relationReferences) ||
    value.relationReferences.length > MAX_ROW_CLIPBOARD_ROWS * 200
  ) return fail('Clipboard data is not a supported Morrow row payload.');

  const base = validateRowClipboardV1Payload({
    version: 1,
    kind: value.kind,
    sourceDatabaseId: value.sourceDatabaseId,
    sourceProperties: value.sourceProperties,
    rows: value.rows,
  });
  if (!base.ok) {
    return base.error === NAMED_CONTROL_CLIPBOARD_ERROR
      ? fail(NAMED_CONTROL_V2_CLIPBOARD_ERROR)
      : base;
  }

  const relationProperties = base.value.sourceProperties.filter((property) => property.type === 'relation');
  if (relationProperties.length === 0 || value.relationConfigurations.length !== relationProperties.length) {
    return fail('The v2 clipboard must preserve the copied relation configuration.');
  }
  const rawProperties = value.sourceProperties.filter(isRecord);
  if (rawProperties.length !== value.sourceProperties.length) {
    return fail('The copied table schema is not supported by this version of Morrow.');
  }
  const rawPropertyById = new Map(rawProperties.map((property) => [property.id, property]));
  const expectedConfigurations = new Map<
    string,
    Omit<RowClipboardRelationConfiguration, 'inverseRelationLimit'>
  >();
  for (const property of relationProperties) {
    const rawProperty = rawPropertyById.get(property.id);
    if (!rawProperty) return fail('The copied table schema is not supported by this version of Morrow.');
    for (const key of ['relation', 'relationLimit', 'inversePropertyId', 'fillMode', 'defaultRelationRowIds']) {
      if (
        Object.hasOwn(rawProperty, key) &&
        canonical(rawProperty[key]) !== canonical((property as unknown as Record<string, unknown>)[key])
      ) return fail(`The relation configuration for “${property.name}” could not be read exactly.`);
    }
    expectedConfigurations.set(property.id, {
      sourceDatabaseId: value.sourceDatabaseId,
      sourcePropertyId: property.id,
      targetDatabaseId: property.relation ?? null,
      relationLimit: property.relationLimit ?? 'multiple',
      inversePropertyId: property.inversePropertyId ?? null,
    });
  }

  const relationConfigurations: RowClipboardRelationConfiguration[] = [];
  const configurationIds = new Set<string>();
  for (const raw of value.relationConfigurations) {
    if (
      !isRecord(raw) ||
      !hasOnlyKeys(raw, [
        'sourceDatabaseId', 'sourcePropertyId', 'targetDatabaseId', 'relationLimit', 'inversePropertyId',
        'inverseRelationLimit',
      ]) ||
      raw.sourceDatabaseId !== value.sourceDatabaseId ||
      !validId(raw.sourcePropertyId) ||
      (raw.targetDatabaseId !== null && !validId(raw.targetDatabaseId)) ||
      !isRelationLimit(raw.relationLimit) ||
      (raw.inversePropertyId !== null && !validId(raw.inversePropertyId)) ||
      (raw.inverseRelationLimit !== null && !isRelationLimit(raw.inverseRelationLimit)) ||
      configurationIds.has(raw.sourcePropertyId)
    ) return fail('Clipboard data contains an invalid relation configuration.');
    const expected = expectedConfigurations.get(raw.sourcePropertyId);
    if (
      !expected ||
      expected.targetDatabaseId !== raw.targetDatabaseId ||
      expected.relationLimit !== raw.relationLimit ||
      expected.inversePropertyId !== raw.inversePropertyId ||
      (expected.inversePropertyId === null) !== (raw.inverseRelationLimit === null)
    ) return fail('Clipboard data contains a relation configuration that conflicts with its table schema.');
    configurationIds.add(raw.sourcePropertyId);
    relationConfigurations.push(raw as unknown as RowClipboardRelationConfiguration);
  }
  if (configurationIds.size !== expectedConfigurations.size) {
    return fail('Clipboard data is missing a relation configuration.');
  }

  const rowsById = new Map(base.value.rows.map((entry) => [entry.page.id, entry]));
  const configurationsById = new Map(relationConfigurations.map((configuration) => [
    configuration.sourcePropertyId,
    configuration,
  ]));
  const rowIdentityById = new Map<string, { databaseId: string; titleKey: string | null }>();
  const rowIdsByDatabaseTitle = new Map<string, Map<string, Set<string>>>();
  const recordRowIdentity = (
    databaseId: string,
    rowId: string,
    title: string,
    requireCodecRoundTrip: boolean,
  ): boolean => {
    const titleKey = relationIdentityTitleKey(title);
    if (requireCodecRoundTrip && titleKey === null) return false;
    const previous = rowIdentityById.get(rowId);
    if (previous && (previous.databaseId !== databaseId || previous.titleKey !== titleKey)) return false;
    if (!previous) rowIdentityById.set(rowId, { databaseId, titleKey });
    if (titleKey !== null) {
      const titles = rowIdsByDatabaseTitle.get(databaseId) ?? new Map<string, Set<string>>();
      const rowIds = titles.get(titleKey) ?? new Set<string>();
      rowIds.add(rowId);
      titles.set(titleKey, rowIds);
      rowIdsByDatabaseTitle.set(databaseId, titles);
    }
    return true;
  };
  for (const row of base.value.rows) {
    if (!recordRowIdentity(value.sourceDatabaseId as string, row.page.id, displayTitle(row.page), false)) {
      return fail('Clipboard data assigns a selected row an inconsistent table or row identity.');
    }
  }
  const relationReferences: RowClipboardRelationReference[] = [];
  const referenceKeys = new Set<string>();
  for (const raw of value.relationReferences) {
    if (
      !isRecord(raw) ||
      !hasOnlyKeys(raw, [
        'sourceDatabaseId', 'sourceRowId', 'sourcePropertyId', 'targetDatabaseId', 'targets',
      ]) ||
      raw.sourceDatabaseId !== value.sourceDatabaseId ||
      !validId(raw.sourceRowId) ||
      !validId(raw.sourcePropertyId) ||
      !validId(raw.targetDatabaseId) ||
      !Array.isArray(raw.targets) ||
      raw.targets.length < 1 ||
      raw.targets.length > MAX_ROW_CLIPBOARD_RELATION_TARGETS
    ) return fail('Clipboard data contains an invalid relation reference.');
    const row = rowsById.get(raw.sourceRowId);
    const configuration = configurationsById.get(raw.sourcePropertyId);
    const key = `${raw.sourceRowId}\0${raw.sourcePropertyId}`;
    if (
      !row || !configuration || configuration.targetDatabaseId !== raw.targetDatabaseId ||
      configuration.targetDatabaseId === null || referenceKeys.has(key)
    ) return fail('Clipboard data contains a relation reference that conflicts with its source or target identity.');

    const targetRows: RowClipboardRelationTarget[] = [];
    const targetIds = new Set<string>();
    for (const target of raw.targets) {
      if (
        !isRecord(target) ||
        !hasOnlyKeys(target, ['rowId', 'title']) ||
        !validId(target.rowId) ||
        typeof target.title !== 'string' ||
        !target.title.trim() ||
        target.title.length > 1000 ||
        targetIds.has(target.rowId)
      ) return fail('Clipboard data contains an invalid related row identity.');
      targetIds.add(target.rowId);
      if (!recordRowIdentity(raw.targetDatabaseId, target.rowId, target.title, true)) {
        return fail('Clipboard data assigns one row ID to incompatible table or title identities.');
      }
      targetRows.push({ rowId: target.rowId, title: target.title });
    }
    const titles = relationCellTitles(row.page.properties[raw.sourcePropertyId], raw.sourcePropertyId);
    if (!titles.ok) return titles;
    if (
      titles.value.length !== targetRows.length ||
      titles.value.some((title, index) => title !== targetRows[index]?.title)
    ) return fail('Clipboard data contains row references that do not match the copied relation values.');

    referenceKeys.add(key);
    relationReferences.push({
      sourceDatabaseId: raw.sourceDatabaseId,
      sourceRowId: raw.sourceRowId,
      sourcePropertyId: raw.sourcePropertyId,
      targetDatabaseId: raw.targetDatabaseId,
      targets: targetRows,
    });
  }

  for (const reference of relationReferences) {
    const rowIdsByTitle = rowIdsByDatabaseTitle.get(reference.targetDatabaseId);
    for (const target of reference.targets) {
      const titleKey = relationIdentityTitleKey(target.title);
      const matchingRows = titleKey === null ? undefined : rowIdsByTitle?.get(titleKey);
      if (!matchingRows || matchingRows.size !== 1 || !matchingRows.has(target.rowId)) {
        return fail('Clipboard data contains an ambiguous relation title for its configured target table.');
      }
    }
  }

  for (const row of base.value.rows) {
    for (const configuration of relationConfigurations) {
      const titles = relationCellTitles(row.page.properties[configuration.sourcePropertyId], configuration.sourcePropertyId);
      if (!titles.ok) return titles;
      if (configuration.relationLimit === 'single' && titles.value.length > 1) {
        return fail(`Relation “${configuration.sourcePropertyId}” exceeds its single-row limit.`);
      }
      const hasReference = referenceKeys.has(`${row.page.id}\0${configuration.sourcePropertyId}`);
      if ((titles.value.length > 0) !== hasReference) {
        return fail('Clipboard data is missing a stable identity for a copied relation value.');
      }
    }
  }

  return ok({
    version: 2,
    kind: 'morrow-row-clipboard',
    sourceDatabaseId: value.sourceDatabaseId,
    sourceProperties: base.value.sourceProperties,
    rows: base.value.rows,
    relationConfigurations,
    relationReferences,
  });
}
