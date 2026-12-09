import { applyCommand } from './commands';
import { databaseRowLabel, rowsOf } from './database';
import { findUnknownTypes, walk } from './doc';
import {
  type DatabaseDef,
  type PageId,
  type PageMeta,
  type PropDef,
  type PropValue,
  type WorkspaceState,
} from './model';
import { relationTargets } from './relations';
import { fail, ok } from './result';
import type { Result } from './result';
import { descendantsOf, isDescendantOf, isEffectivelyTrashed } from './tree';
import { joinFrontmatter, splitFrontmatter } from './vault/frontmatter';
import {
  readProperty,
  reservedPropertyName,
  sameValue,
  writeProperty,
} from './vault/pageFile';

export const PRESERVE_ROW_PROPERTY = '@preserve-as-yaml';
export const MAX_ROW_MOVE_PREVIEW_ROWS = 200;

export type RowPropertyMapping = Record<PageId, PageId | typeof PRESERVE_ROW_PROPERTY | ''>;
export type RowMoveValueKind = 'missing' | 'null' | 'zero' | 'false' | 'empty-text' | 'empty-list' | 'value';
export type RowMoveValueStatus = 'compatible' | 'preserved' | 'incompatible' | 'unmapped' | 'derived';

export interface RowMoveValuePreview {
  readonly rowId: PageId;
  readonly rowTitle: string;
  readonly present: boolean;
  readonly value: PropValue | undefined;
  readonly valueKind: RowMoveValueKind;
  readonly valueLabel: string;
  readonly status: RowMoveValueStatus;
  readonly convertedValue?: PropValue;
  readonly issue?: string;
}

export interface RowMovePropertyPreview {
  readonly source: PropDef;
  readonly destination: PropDef | null;
  readonly choice: string;
  readonly conversion:
    | 'same'
    | 'option-ids'
    | 'select-to-multiple'
    | 'multiple-to-select'
    | 'preserve'
    | 'derived'
    | 'unmapped'
    | 'incompatible';
  readonly issue: string | null;
  readonly values: readonly RowMoveValuePreview[];
}

export interface RowMovePreviewRow {
  readonly id: PageId;
  readonly title: string;
  readonly sourceDatabaseId: PageId;
  readonly destinationDatabaseId: PageId;
  readonly properties: Record<string, PropValue>;
  readonly extra: Record<string, unknown>;
}

export interface RowMovePreviewPlan {
  readonly sourceDatabaseId: PageId;
  readonly destinationDatabaseId: PageId;
  readonly rowIds: readonly PageId[];
  readonly mappings: RowPropertyMapping;
  readonly properties: readonly RowMovePropertyPreview[];
  readonly rows: readonly RowMovePreviewRow[];
  readonly issues: readonly string[];
  readonly compatible: boolean;
}

/** The first durable move slice only carries one Markdown leaf without links needing retargeting. */
export function isSimpleRowMovePreview(state: WorkspaceState, plan: RowMovePreviewPlan): boolean {
  if (!plan.compatible || plan.rowIds.length !== 1 || plan.rows.length !== 1) return false;
  const rowId = plan.rowIds[0]!;
  const row = state.pages[rowId];
  if (
    !row ||
    plan.rows[0]?.id !== rowId ||
    row.parentId !== plan.sourceDatabaseId ||
    row.kind === 'database' ||
    row.database ||
    row.kind === 'canvas' ||
    descendantsOf(state.pages, rowId).length > 0
  )
    return false;

  const involvedDatabases = new Set([plan.sourceDatabaseId, plan.destinationDatabaseId]);
  if (
    Object.values(state.pages).some(
      (page) =>
        page.kind === 'database' &&
        page.database?.properties.some(
          (property) => property.type === 'relation' && involvedDatabases.has(property.relation ?? ''),
        ),
    )
  )
    return false;

  for (const [pageId, doc] of Object.entries(state.docs)) {
    if (findUnknownTypes(doc).length > 0) return false;
    let unsupported = false;
    walk(doc, (node) => {
      if (pageId === rowId) {
        if (
          node.type === 'pageLink' ||
          node.type === 'image' ||
          node.type === 'fileAttachment' ||
          node.type === 'polarisDadosView' ||
          node.type === 'canvas' ||
          (node.marks ?? []).some((mark) => mark.type === 'link')
        )
          unsupported = true;
      } else if (
        (node.type === 'pageLink' && node.attrs?.id === rowId) ||
        (node.type === 'canvas' &&
          Array.isArray(node.attrs?.nodes) &&
          node.attrs.nodes.some(
            (item) =>
              typeof item === 'object' &&
              item !== null &&
              'pageId' in item &&
              item.pageId === rowId,
          ))
      ) {
        unsupported = true;
      }
      return !unsupported;
    });
    if (unsupported) return false;
  }
  return true;
}

/** A bounded batch can move Markdown leaves when the vault writer can prove every link retarget. */
export function isRecoverableRowMovePreview(state: WorkspaceState, plan: RowMovePreviewPlan): boolean {
  if (plan.rowIds.length === 1) return isSimpleRowMovePreview(state, plan);
  if (
    !plan.compatible ||
    plan.rowIds.length < 2 ||
    plan.rowIds.length > MAX_ROW_MOVE_PREVIEW_ROWS ||
    plan.rows.length !== plan.rowIds.length ||
    new Set(plan.rowIds).size !== plan.rowIds.length
  )
    return false;

  const moving = new Set(plan.rowIds);
  for (const id of plan.rowIds) {
    const row = state.pages[id];
    if (
      !row ||
      row.parentId !== plan.sourceDatabaseId ||
      row.kind === 'database' ||
      row.database ||
      row.kind === 'canvas' ||
      descendantsOf(state.pages, id).length > 0
    )
      return false;
  }

  for (const [pageId, doc] of Object.entries(state.docs)) {
    if (findUnknownTypes(doc).length > 0) return false;
    let unsupported = false;
    walk(doc, (node) => {
      if (moving.has(pageId)) {
        if (
          node.type === 'image' ||
          node.type === 'fileAttachment' ||
          node.type === 'polarisDadosView' ||
          node.type === 'canvas'
        )
          unsupported = true;
      } else if (
        node.type === 'canvas' &&
        Array.isArray(node.attrs?.nodes) &&
        node.attrs.nodes.some(
          (item) =>
            typeof item === 'object' &&
            item !== null &&
            'pageId' in item &&
            typeof item.pageId === 'string' &&
            moving.has(item.pageId),
        )
      ) {
        unsupported = true;
      }
      return !unsupported;
    });
    if (unsupported) return false;
  }
  return true;
}

function isDerived(property: PropDef): boolean {
  return (
    property.type === 'formula' ||
    property.type === 'createdTime' ||
    property.type === 'updatedTime' ||
    property.fillMode === 'calculated'
  );
}

function hasValue(row: PageMeta, propertyId: string): boolean {
  return Object.hasOwn(row.properties, propertyId);
}

export function rowMoveValueKind(present: boolean, value: PropValue | undefined): RowMoveValueKind {
  if (!present) return 'missing';
  if (value === null) return 'null';
  if (value === 0) return 'zero';
  if (value === false) return 'false';
  if (value === '') return 'empty-text';
  if (Array.isArray(value) && value.length === 0) return 'empty-list';
  return 'value';
}

function valueLabel(present: boolean, value: PropValue | undefined): string {
  if (!present) return 'Missing';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return JSON.stringify(value);
  return JSON.stringify(value);
}

function relationMappingMayMatch(
  source: PropDef,
  target: PropDef,
  sourceId: PageId,
  destinationId: PageId,
): boolean {
  if (source.type !== 'relation' || target.type !== 'relation') return false;
  return (
    source.relation === target.relation || (source.relation === sourceId && target.relation === destinationId)
  );
}

function mappingTypeCompatible(
  source: PropDef,
  target: PropDef,
  sourceId: PageId,
  destinationId: PageId,
): boolean {
  if (isDerived(source) || isDerived(target)) return false;
  if (source.type === 'relation' || target.type === 'relation')
    return relationMappingMayMatch(source, target, sourceId, destinationId);
  return (
    source.type === target.type ||
    (source.type === 'select' && target.type === 'multiSelect') ||
    (source.type === 'multiSelect' && target.type === 'select')
  );
}

function orderedUnique<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}

/** Suggests identity first, then a unique compatible property name. Unmatched stored data is offered as YAML. */
export function suggestRowPropertyMappings(
  state: WorkspaceState,
  sourceDatabaseId: PageId,
  destinationDatabaseId: PageId,
  rowIds: readonly PageId[],
): RowPropertyMapping {
  const source = state.pages[sourceDatabaseId]?.database;
  const destination = state.pages[destinationDatabaseId]?.database;
  if (!source || !destination) return {};
  const rows = rowIds.map((id) => state.pages[id]).filter((row): row is PageMeta => Boolean(row));
  const mapping: RowPropertyMapping = {};
  const used = new Set<PageId>();

  for (const property of source.properties) {
    if (isDerived(property)) {
      mapping[property.id] = '';
      continue;
    }
    const sameId = destination.properties.filter(
      (candidate) =>
        candidate.id === property.id &&
        mappingTypeCompatible(property, candidate, sourceDatabaseId, destinationDatabaseId),
    );
    if (sameId.length === 1 && !used.has(sameId[0]!.id)) {
      mapping[property.id] = sameId[0]!.id;
      used.add(sameId[0]!.id);
      continue;
    }
    const sameName = destination.properties.filter(
      (candidate) =>
        !used.has(candidate.id) &&
        candidate.name.trim().toLocaleLowerCase() === property.name.trim().toLocaleLowerCase() &&
        mappingTypeCompatible(property, candidate, sourceDatabaseId, destinationDatabaseId),
    );
    if (sameName.length === 1) {
      mapping[property.id] = sameName[0]!.id;
      used.add(sameName[0]!.id);
      continue;
    }
    mapping[property.id] = rows.some((row) => hasValue(row, property.id)) ? PRESERVE_ROW_PROPERTY : '';
  }
  return mapping;
}

function duplicateSchemaIds(database: DatabaseDef): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const property of database.properties) {
    if (seen.has(property.id)) duplicates.add(property.id);
    seen.add(property.id);
  }
  return [...duplicates];
}

function duplicateSchemaNames(database: DatabaseDef): string[] {
  const counts = new Map<string, string>();
  const duplicates = new Set<string>();
  for (const property of database.properties) {
    const key = property.name.trim().toLocaleLowerCase();
    if (!key) continue;
    if (counts.has(key)) duplicates.add(property.name.trim());
    else counts.set(key, property.name.trim());
  }
  return [...duplicates];
}

function mappedOptionId(source: PropDef, destination: PropDef, value: string): Result<string> {
  const sourceMatches = source.options.filter((option) => option.id === value);
  if (sourceMatches.length !== 1)
    return fail(`Option “${value}” is missing or ambiguous in “${source.name}”.`);
  const sourceOption = sourceMatches[0]!;
  const sameId = destination.options.filter((option) => option.id === sourceOption.id);
  if (sameId.length === 1) return ok(sameId[0]!.id);
  if (sameId.length > 1) return fail(`Option id “${sourceOption.id}” is ambiguous in “${destination.name}”.`);
  const sameName = destination.options.filter(
    (option) => option.name.trim().toLocaleLowerCase() === sourceOption.name.trim().toLocaleLowerCase(),
  );
  if (sameName.length === 1) return ok(sameName[0]!.id);
  if (sameName.length > 1)
    return fail(`Option “${sourceOption.name}” is ambiguous in “${destination.name}”.`);
  return fail(`Option “${sourceOption.name}” has no match in “${destination.name}”.`);
}

function convertValue(source: PropDef, destination: PropDef, value: PropValue): Result<PropValue> {
  if (source.type === 'select' && destination.type === 'select') {
    if (value === null || value === '') return ok(value);
    if (typeof value !== 'string') return fail(`The value in “${source.name}” is not one option.`);
    return mappedOptionId(source, destination, value);
  }
  if (source.type === 'multiSelect' && destination.type === 'multiSelect') {
    if (value === null || value === '' || (Array.isArray(value) && value.length === 0))
      return ok(structuredClone(value));
    if (typeof value === 'string') return mappedOptionId(source, destination, value);
    if (!Array.isArray(value)) return fail(`The value in “${source.name}” is not a list of options.`);
    const mapped: string[] = [];
    for (const item of value) {
      const option = mappedOptionId(source, destination, item);
      if (!option.ok) return option;
      if (mapped.includes(option.value))
        return fail(`Two options in “${source.name}” map to the same destination option.`);
      mapped.push(option.value);
    }
    return ok(mapped);
  }
  if (source.type === destination.type) return ok(structuredClone(value));
  if (source.type === 'select' && destination.type === 'multiSelect') {
    if (value === null || value === '' || (Array.isArray(value) && value.length === 0))
      return ok(structuredClone(value));
    if (typeof value !== 'string') return fail(`The value in “${source.name}” is not one option.`);
    const option = mappedOptionId(source, destination, value);
    return option.ok ? ok([option.value]) : option;
  }
  if (source.type === 'multiSelect' && destination.type === 'select') {
    if (value === null || value === '' || (Array.isArray(value) && value.length === 0))
      return ok(structuredClone(value));
    if (typeof value === 'string') return mappedOptionId(source, destination, value);
    if (!Array.isArray(value))
      return fail(`The value cannot be converted from ${source.type} to ${destination.type}.`);
    if (value.length > 1)
      return fail(`The destination accepts one option, but this value contains ${value.length}.`);
    if (!value[0]) return ok(null);
    return mappedOptionId(source, destination, value[0]);
  }
  return fail(`The property types ${source.type} and ${destination.type} are incompatible.`);
}

function validateDestinationValue(
  state: WorkspaceState,
  row: PageMeta,
  destinationDatabaseId: PageId,
  property: PropDef,
  value: PropValue,
): string | null {
  const preserveExplicitBlank =
    value === null || value === '' || (Array.isArray(value) && value.length === 0);
  const written = writeProperty(property, value, preserveExplicitBlank);
  if (written === undefined)
    return `The destination property “${property.name}” cannot persist this value in the vault format.`;
  const reopened = readProperty(property, written, () => 'row-move-preview-option', preserveExplicitBlank);
  if (reopened.added.length > 0)
    return `The destination property “${property.name}” would need to create options to store this value.`;
  if (!sameValue(reopened.value, value))
    return `The destination property “${property.name}” would reopen with a different value.`;

  const virtualState: WorkspaceState = {
    ...state,
    pages: { ...state.pages, [row.id]: { ...row, parentId: destinationDatabaseId } },
  };
  const checked = applyCommand(virtualState, {
    type: 'page.setProperties',
    id: row.id,
    values: { [property.id]: value },
    now: row.updatedAt,
  });
  if (!checked.ok) return checked.error;
  const stored = checked.value.state.pages[row.id]?.properties;
  if (!stored || !Object.hasOwn(stored, property.id))
    return `The property writer would drop the explicit blank in “${property.name}”.`;
  if (!sameValue(stored[property.id], value))
    return `The property writer would change the value in “${property.name}”.`;
  return null;
}

function rowLabel(state: WorkspaceState, row: PageMeta): string {
  return databaseRowLabel(state, row);
}

function rowsWithTitle(state: WorkspaceState, databaseId: PageId, title: string): PageMeta[] {
  const needle = title.trim().toLocaleLowerCase();
  return rowsOf(state, databaseId).filter(
    (row) => rowLabel(state, row).trim().toLocaleLowerCase() === needle,
  );
}

function plannedRowLabel(
  state: WorkspaceState,
  row: PageMeta,
  destinationDatabaseId: PageId,
  previewRows: ReadonlyMap<PageId, RowMovePreviewRow>,
): string {
  const planned = previewRows.get(row.id);
  if (!planned) return rowLabel(state, row);
  const moved: PageMeta = {
    ...row,
    parentId: destinationDatabaseId,
    properties: planned.properties,
    extra: planned.extra,
  };
  const virtualState: WorkspaceState = {
    ...state,
    pages: { ...state.pages, [row.id]: moved },
  };
  return databaseRowLabel(virtualState, moved);
}

function relationValueError(
  state: WorkspaceState,
  sourceDatabaseId: PageId,
  destinationDatabaseId: PageId,
  movingIds: ReadonlySet<PageId>,
  source: PropDef,
  destination: PropDef,
  rawValue: PropValue,
  protectedIds: ReadonlySet<PageId>,
  previewRows: ReadonlyMap<PageId, RowMovePreviewRow>,
): string | null {
  if (source.type !== 'relation' || destination.type !== 'relation') return null;
  if (rawValue === null || rawValue === '' || (Array.isArray(rawValue) && rawValue.length === 0)) return null;
  const hasInvalidRelationValue =
    typeof rawValue !== 'string' &&
    (!Array.isArray(rawValue) || rawValue.some((item) => typeof item !== 'string'));
  if (hasInvalidRelationValue) return `The relation value in “${source.name}” is not a list of row titles.`;
  const targets = relationTargets(rawValue);
  const sourceCount = Array.isArray(rawValue) ? rawValue.length : 1;
  if (targets.length !== sourceCount)
    return `The relation value in “${source.name}” contains duplicate or empty targets.`;
  if (destination.relationLimit === 'single' && targets.length > 1)
    return `“${destination.name}” accepts one related row, but “${source.name}” contains ${targets.length}.`;
  if (source.inversePropertyId || destination.inversePropertyId)
    return `The reciprocal relation in “${source.name}” needs a relation-aware transfer and cannot be confirmed by this preview.`;

  const sourceTargetId = source.relation;
  const destinationTargetId = destination.relation;
  if (!sourceTargetId || !destinationTargetId)
    return `Relation “${source.name}” has no target table that can be verified.`;

  const movingSelfLink = sourceTargetId === sourceDatabaseId && destinationTargetId === destinationDatabaseId;
  if (!movingSelfLink && sourceTargetId !== destinationTargetId)
    return `Relation “${source.name}” points to a different table than “${destination.name}”.`;

  const targetDatabaseId = movingSelfLink ? destinationDatabaseId : sourceTargetId;
  const targetDatabase = state.pages[targetDatabaseId];
  if (
    !targetDatabase ||
    targetDatabase.kind !== 'database' ||
    !targetDatabase.database ||
    targetDatabase.trashedAt !== null ||
    targetDatabase.encrypted ||
    protectedIds.has(targetDatabaseId)
  )
    return `The target table for relation “${source.name}” is unavailable or protected.`;
  if (rowsOf(state, targetDatabaseId).some((row) => row.encrypted || protectedIds.has(row.id)))
    return `Relation “${source.name}” cannot be verified because its target table contains protected rows.`;

  for (const title of targets) {
    if (movingSelfLink) {
      const sourceMatches = rowsWithTitle(state, sourceDatabaseId, title);
      const selectedMatches = sourceMatches.filter((row) => movingIds.has(row.id));
      if (sourceMatches.length !== 1 || selectedMatches.length !== 1)
        return `Self-relation “${source.name}” can only follow rows that move together as one unambiguous batch.`;
      const movedLabel = plannedRowLabel(state, selectedMatches[0]!, destinationDatabaseId, previewRows);
      if (movedLabel.trim().toLocaleLowerCase() !== title.trim().toLocaleLowerCase())
        return `Self-relation “${source.name}” would change its target label in the destination table.`;
      if (rowsWithTitle(state, destinationDatabaseId, movedLabel).length > 0)
        return `The destination already has a row named “${title}”, so this self-relation would become ambiguous.`;
      continue;
    }
    const matches = rowsWithTitle(state, targetDatabaseId, title);
    if (matches.length !== 1)
      return `Relation “${source.name}” target “${title}” does not identify one unique live row.`;
    if (sourceTargetId === sourceDatabaseId && movingIds.has(matches[0]!.id))
      return `Relation “${source.name}” would still point to the source table after its target row moves.`;
  }
  return null;
}

function matchingExtraKey(extra: Record<string, unknown>, name: string): string | undefined {
  const needle = name.trim().toLocaleLowerCase();
  return Object.keys(extra).find((key) => key.trim().toLocaleLowerCase() === needle);
}

function yamlExtraRoundTrips(value: PropValue): boolean {
  const key = 'morrow-preview-value';
  const parsed = splitFrontmatter(joinFrontmatter({ [key]: value }, ''));
  return parsed.data !== null && Object.hasOwn(parsed.data, key) && sameValue(parsed.data[key], value);
}

function preserveAsExtra(
  row: PageMeta,
  propertyName: string,
  value: PropValue,
  destinationNames: ReadonlySet<string>,
  nextExtra: Record<string, unknown>,
): string | null {
  const key = propertyName.trim();
  if (!key || reservedPropertyName(key))
    return `“${propertyName}” cannot be preserved safely as a YAML field.`;
  if (destinationNames.has(key.toLocaleLowerCase()))
    return `YAML field “${key}” conflicts with a destination property.`;
  if (matchingExtraKey(row.extra, key) !== undefined || matchingExtraKey(nextExtra, key) !== undefined)
    return `YAML field “${key}” already exists and would be overwritten.`;
  if (!yamlExtraRoundTrips(value)) return `YAML field “${key}” would not preserve this value exactly.`;
  nextExtra[key] = structuredClone(value);
  return null;
}

function incomingRelationIssues(
  state: WorkspaceState,
  sourceDatabaseId: PageId,
  movingRows: ReadonlySet<PageId>,
  protectedIds: ReadonlySet<PageId>,
): string[] {
  const sourceRows = rowsOf(state, sourceDatabaseId);
  const hasProtectedSourceRows = sourceRows.some((row) => row.encrypted || protectedIds.has(row.id));
  const issues: string[] = [];
  for (const page of Object.values(state.pages)) {
    if (movingRows.has(page.id) || isEffectivelyTrashed(state.pages, page.id) || !page.parentId) continue;
    const ownerPage = state.pages[page.parentId];
    const ownerDatabase = ownerPage?.kind === 'database' ? ownerPage.database : null;
    const inbound =
      ownerDatabase?.properties.filter(
        (property) => property.type === 'relation' && property.relation === sourceDatabaseId,
      ) ?? [];
    if (!inbound.length) continue;
    if (
      page.encrypted ||
      ownerPage?.encrypted ||
      protectedIds.has(page.id) ||
      protectedIds.has(page.parentId)
    ) {
      issues.push(
        `Incoming relation values from protected row “${rowLabel(state, page)}” could not be checked.`,
      );
      continue;
    }
    for (const property of inbound) {
      for (const title of relationTargets(page.properties[property.id] ?? null)) {
        if (hasProtectedSourceRows) {
          issues.push(
            `Incoming relation “${property.name}” on “${rowLabel(state, page)}” cannot be verified because the source table contains protected rows.`,
          );
          continue;
        }
        const matches = sourceRows.filter(
          (row) => rowLabel(state, row).trim().toLocaleLowerCase() === title.trim().toLocaleLowerCase(),
        );
        if (matches.some((row) => movingRows.has(row.id))) {
          issues.push(
            `Incoming relation “${property.name}” on “${rowLabel(state, page)}” points to a row that would leave the source table.`,
          );
        }
      }
    }
  }
  return orderedUnique(issues);
}

function hasRelationToDatabase(state: WorkspaceState, databaseId: PageId): boolean {
  return Object.values(state.pages).some(
    (page) =>
      page.kind === 'database' &&
      page.database?.properties.some(
        (property) => property.type === 'relation' && property.relation === databaseId,
      ),
  );
}

/** Builds a read-only, loss-aware proposal. It never returns commands or mutates the workspace. */
export function planRowMovePreview(
  state: WorkspaceState,
  sourceDatabaseId: PageId,
  destinationDatabaseId: PageId,
  rowIds: readonly PageId[],
  mappings: RowPropertyMapping,
  protectedIds: ReadonlySet<PageId> = new Set(),
): Result<RowMovePreviewPlan> {
  if (sourceDatabaseId === destinationDatabaseId) return fail('Choose a different destination table.');
  if (rowIds.length === 0) return fail('Select at least one row to preview.');
  if (rowIds.length > MAX_ROW_MOVE_PREVIEW_ROWS)
    return fail(`A move preview can include at most ${MAX_ROW_MOVE_PREVIEW_ROWS} rows.`);
  if (new Set(rowIds).size !== rowIds.length) return fail('A row was selected more than once.');

  const sourcePage = state.pages[sourceDatabaseId];
  const destinationPage = state.pages[destinationDatabaseId];
  const source = sourcePage?.kind === 'database' ? sourcePage.database : null;
  const destination = destinationPage?.kind === 'database' ? destinationPage.database : null;
  if (
    !sourcePage ||
    !source ||
    sourcePage.trashedAt !== null ||
    isEffectivelyTrashed(state.pages, sourceDatabaseId)
  )
    return fail('The source table is no longer available.');
  if (
    !destinationPage ||
    !destination ||
    destinationPage.trashedAt !== null ||
    isEffectivelyTrashed(state.pages, destinationDatabaseId)
  )
    return fail('The destination table is no longer available.');
  if (sourcePage.encrypted || protectedIds.has(sourceDatabaseId))
    return fail('The source table is protected or read only.');
  if (destinationPage.encrypted || protectedIds.has(destinationDatabaseId))
    return fail('The destination table is protected or read only.');

  const rows: PageMeta[] = [];
  for (const id of rowIds) {
    const row = state.pages[id];
    if (
      !row ||
      row.parentId !== sourceDatabaseId ||
      row.trashedAt !== null ||
      isEffectivelyTrashed(state.pages, id)
    )
      return fail('A selected row is no longer in the source table. Refresh the selection and try again.');
    if (row.encrypted || protectedIds.has(id))
      return fail(`The selected row “${rowLabel(state, row)}” is protected or read only.`);
    if (row.kind === 'database' || row.database) return fail('A nested table cannot be moved as a row.');
    rows.push(row);
  }
  if (rows.some((row) => isDescendantOf(state.pages, destinationDatabaseId, row.id)))
    return fail('The destination table is inside a selected row, so moving it would create a cycle.');

  const issues: string[] = [];
  for (const id of duplicateSchemaIds(source)) issues.push(`The source schema repeats property id “${id}”.`);
  for (const id of duplicateSchemaIds(destination))
    issues.push(`The destination schema repeats property id “${id}”.`);
  for (const name of duplicateSchemaNames(destination))
    issues.push(`The destination schema has ambiguous property name “${name}”.`);

  const movingIds = new Set(rowIds);
  issues.push(...incomingRelationIssues(state, sourceDatabaseId, movingIds, protectedIds));
  const destinationNames = new Set(
    destination.properties.map((property) => property.name.trim().toLocaleLowerCase()),
  );
  const previewRows = new Map<
    PageId,
    {
      id: PageId;
      title: string;
      sourceDatabaseId: PageId;
      destinationDatabaseId: PageId;
      properties: Record<string, PropValue>;
      extra: Record<string, unknown>;
    }
  >();
  for (const row of rows) {
    const nextExtra = structuredClone(row.extra);
    for (const key of Object.keys(row.extra)) {
      if (destinationNames.has(key.trim().toLocaleLowerCase()))
        issues.push(
          `Existing YAML field “${key}” on “${rowLabel(state, row)}” conflicts with the destination schema.`,
        );
    }
    previewRows.set(row.id, {
      id: row.id,
      title: row.title,
      sourceDatabaseId,
      destinationDatabaseId,
      properties: {},
      extra: nextExtra,
    });
  }

  const sourceIds = new Set(source.properties.map((property) => property.id));
  const usedDestinationIds = new Set<PageId>();
  const propertyPreviews: RowMovePropertyPreview[] = [];
  for (const sourceProperty of source.properties) {
    const choice = mappings[sourceProperty.id] ?? '';
    const sourceValues = rows.map((row) => ({
      row,
      present: hasValue(row, sourceProperty.id),
      value: row.properties[sourceProperty.id],
    }));
    const values: RowMoveValuePreview[] = [];
    let propertyIssue: string | null = null;

    if (isDerived(sourceProperty)) {
      for (const item of sourceValues) {
        const present = item.present;
        const raw = item.value;
        const issue = present
          ? `Calculated property “${sourceProperty.name}” has a stored value that cannot be transferred directly.`
          : undefined;
        if (issue) issues.push(`${issue} Row: “${rowLabel(state, item.row)}”.`);
        values.push({
          rowId: item.row.id,
          rowTitle: rowLabel(state, item.row),
          present,
          value: raw,
          valueKind: rowMoveValueKind(present, raw),
          valueLabel: valueLabel(present, raw),
          status: present ? 'incompatible' : 'derived',
          ...(issue ? { issue } : {}),
        });
      }
      propertyPreviews.push({
        source: sourceProperty,
        destination: null,
        choice,
        conversion: 'derived',
        issue: propertyIssue,
        values,
      });
      continue;
    }

    if (choice === PRESERVE_ROW_PROPERTY) {
      propertyIssue =
        sourceProperty.type === 'relation' &&
        sourceValues.some((item) => item.present && relationTargets(item.value ?? null).length > 0)
          ? `Relation “${sourceProperty.name}” must map to a compatible relation so its links stay live.`
          : null;
      for (const item of sourceValues) {
        const present = item.present;
        const raw = item.value;
        let issue = propertyIssue;
        if (present && !issue) {
          const targetRow = previewRows.get(item.row.id)!;
          issue = preserveAsExtra(item.row, sourceProperty.name, raw!, destinationNames, targetRow.extra);
        }
        if (issue) issues.push(`${issue} Row: “${rowLabel(state, item.row)}”.`);
        values.push({
          rowId: item.row.id,
          rowTitle: rowLabel(state, item.row),
          present,
          value: raw,
          valueKind: rowMoveValueKind(present, raw),
          valueLabel: valueLabel(present, raw),
          status: issue ? 'incompatible' : present ? 'preserved' : 'unmapped',
          ...(issue ? { issue } : {}),
        });
      }
      propertyPreviews.push({
        source: sourceProperty,
        destination: null,
        choice,
        conversion: 'preserve',
        issue: propertyIssue,
        values,
      });
      continue;
    }

    if (!choice) {
      const hasStored = sourceValues.some((item) => item.present);
      propertyIssue = hasStored
        ? `Choose a destination for “${sourceProperty.name}” or preserve it as YAML.`
        : null;
      for (const item of sourceValues) {
        const present = item.present;
        const issue = present ? (propertyIssue ?? undefined) : undefined;
        if (issue) issues.push(`${issue} Row: “${rowLabel(state, item.row)}”.`);
        values.push({
          rowId: item.row.id,
          rowTitle: rowLabel(state, item.row),
          present,
          value: item.value,
          valueKind: rowMoveValueKind(present, item.value),
          valueLabel: valueLabel(present, item.value),
          status: issue ? 'incompatible' : 'unmapped',
          ...(issue ? { issue } : {}),
        });
      }
      propertyPreviews.push({
        source: sourceProperty,
        destination: null,
        choice,
        conversion: 'unmapped',
        issue: propertyIssue,
        values,
      });
      continue;
    }

    const matches = destination.properties.filter((property) => property.id === choice);
    const target = matches.length === 1 ? matches[0]! : null;
    if (!target)
      propertyIssue =
        matches.length > 1
          ? `Destination property id “${choice}” is ambiguous.`
          : `Destination property “${choice}” no longer exists.`;
    else if (isDerived(target))
      propertyIssue = `Calculated destination property “${target.name}” cannot receive row values.`;
    else if (!mappingTypeCompatible(sourceProperty, target, sourceDatabaseId, destinationDatabaseId))
      propertyIssue = `“${sourceProperty.name}” (${sourceProperty.type}) cannot map to “${target.name}” (${target.type}).`;
    else if (usedDestinationIds.has(target.id))
      propertyIssue = `More than one source property maps to “${target.name}”.`;
    if (target && !propertyIssue) usedDestinationIds.add(target.id);

    const conversion: RowMovePropertyPreview['conversion'] = propertyIssue
      ? 'incompatible'
      : sourceProperty.type === 'select' && target?.type === 'multiSelect'
        ? 'select-to-multiple'
        : sourceProperty.type === 'multiSelect' && target?.type === 'select'
          ? 'multiple-to-select'
          : sourceProperty.type === 'select' || sourceProperty.type === 'multiSelect'
            ? 'option-ids'
            : 'same';
    for (const item of sourceValues) {
      const present = item.present;
      const raw = item.value;
      let convertedValue: PropValue | undefined;
      let issue = propertyIssue;
      if (present && !issue && target && raw !== undefined) {
        const converted = convertValue(sourceProperty, target, raw);
        if (!converted.ok) issue = converted.error;
        else {
          convertedValue = converted.value;
          if (!issue)
            issue = validateDestinationValue(state, item.row, destinationDatabaseId, target, converted.value);
          if (!issue) previewRows.get(item.row.id)!.properties[target.id] = structuredClone(converted.value);
        }
      } else if (present && raw === undefined)
        issue = 'The stored value is undefined and cannot be represented.';
      if (issue) issues.push(`${issue} Row: “${rowLabel(state, item.row)}”.`);
      values.push({
        rowId: item.row.id,
        rowTitle: rowLabel(state, item.row),
        present,
        value: raw,
        valueKind: rowMoveValueKind(present, raw),
        valueLabel: valueLabel(present, raw),
        status: issue ? 'incompatible' : present ? 'compatible' : 'unmapped',
        ...(convertedValue !== undefined ? { convertedValue } : {}),
        ...(issue ? { issue } : {}),
      });
    }
    propertyPreviews.push({
      source: sourceProperty,
      destination: target,
      choice,
      conversion,
      issue: propertyIssue,
      values,
    });
  }

  for (let index = 0; index < propertyPreviews.length; index += 1) {
    const propertyPreview = propertyPreviews[index]!;
    if (
      propertyPreview.source.type !== 'relation' ||
      propertyPreview.destination?.type !== 'relation' ||
      propertyPreview.issue
    )
      continue;
    const values = propertyPreview.values.map((valuePreview, rowIndex) => {
      if (valuePreview.status === 'incompatible' || !valuePreview.present) return valuePreview;
      const row = rows[rowIndex]!;
      const issue = relationValueError(
        state,
        sourceDatabaseId,
        destinationDatabaseId,
        movingIds,
        propertyPreview.source,
        propertyPreview.destination!,
        row.properties[propertyPreview.source.id] ?? null,
        protectedIds,
        previewRows,
      );
      if (!issue) return valuePreview;
      issues.push(`${issue} Row: “${rowLabel(state, row)}”.`);
      return { ...valuePreview, status: 'incompatible' as const, issue };
    });
    propertyPreviews[index] = { ...propertyPreview, values };
  }

  for (const row of rows) {
    const next = previewRows.get(row.id)!;
    for (const [unknownId, value] of Object.entries(row.properties)) {
      if (sourceIds.has(unknownId)) continue;
      const key = `Morrow field ${unknownId}`;
      const issue =
        !/^[A-Za-z0-9_-]{1,64}$/.test(unknownId) || reservedPropertyName(key)
          ? `Unknown property id “${unknownId}” cannot be preserved safely.`
          : destinationNames.has(key.toLocaleLowerCase()) || matchingExtraKey(next.extra, key) !== undefined
            ? `Unknown property “${unknownId}” conflicts with destination YAML.`
            : null;
      if (issue) issues.push(`${issue} Row: “${rowLabel(state, row)}”.`);
      else next.extra[key] = structuredClone(value);
    }
  }

  if (hasRelationToDatabase(state, destinationDatabaseId)) {
    const allDestinationRows = rowsOf(state, destinationDatabaseId);
    const hasProtectedDestinationRows = allDestinationRows.some(
      (row) => row.encrypted || protectedIds.has(row.id),
    );
    if (hasProtectedDestinationRows) {
      issues.push('Destination relation labels cannot be checked because the table contains protected rows.');
    }
    const destinationRows = allDestinationRows.filter((row) => !row.encrypted && !protectedIds.has(row.id));
    const seen = new Map<string, PageId>();
    for (const row of rows) {
      const label = plannedRowLabel(state, row, destinationDatabaseId, previewRows);
      const key = label.trim().toLocaleLowerCase();
      const existing = destinationRows.find(
        (candidate) => rowLabel(state, candidate).trim().toLocaleLowerCase() === key,
      );
      if (existing) {
        issues.push(
          `Destination label “${label}” already belongs to “${rowLabel(state, existing)}”; relation targets would be ambiguous.`,
        );
      }
      const prior = seen.get(key);
      if (prior) {
        issues.push(
          `Moving rows “${rowLabel(state, state.pages[prior]!)}” and “${label}” would have the same relation label in the destination.`,
        );
      } else seen.set(key, row.id);
    }
  }

  const uniqueIssues = orderedUnique(issues);
  return ok({
    sourceDatabaseId,
    destinationDatabaseId,
    rowIds: [...rowIds],
    mappings: structuredClone(mappings),
    properties: propertyPreviews,
    rows: rowIds.map((id) => previewRows.get(id)!),
    issues: uniqueIssues,
    compatible:
      uniqueIssues.length === 0 &&
      propertyPreviews.every(
        (property) => !property.issue && property.values.every((value) => value.status !== 'incompatible'),
      ),
  });
}

/** Basic read-only validation shared by the preview dialog's destination list. */
export function isRowMovePreviewDatabaseAvailable(
  state: WorkspaceState,
  databaseId: PageId,
  protectedIds: ReadonlySet<PageId> = new Set(),
  movingRowIds: ReadonlySet<PageId> = new Set(),
): boolean {
  const page = state.pages[databaseId];
  return Boolean(
    page &&
    page.kind === 'database' &&
    page.database &&
    page.trashedAt === null &&
    !isEffectivelyTrashed(state.pages, databaseId) &&
    !page.encrypted &&
    !protectedIds.has(databaseId) &&
    ![...movingRowIds].some((rowId) => isDescendantOf(state.pages, databaseId, rowId)),
  );
}
