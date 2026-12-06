import { isValidCivilDate, isValidIsoDateTime, validateDurationValue } from './dateTimeDuration';
import { rowsOf } from './database';
import { applyCommand } from './commands';
import { planRelationBatchUpdate } from './relations';
import { validateNumericConstraint } from './numberFormatting';
import type { IdCellCoord, IdCellRangeSelection } from './cellRange';
import { resolveIdCellRange } from './cellRange';
import type { PageId, PropDef, PropType, PropValue, WorkspaceState } from './model';
import { displayTitle } from './model';
import { isEffectivelyTrashed } from './tree';
import { isVaultFilePropType, validateVaultFilePath } from './vaultFiles';
import { isRichTextPropType, validateRichCellMarkdown } from './richCell';

export const MAX_GRID_FILL_CELLS = 1000;

export type GridFillMode = 'copy' | 'sequence';
export type GridFillColumnType = PropType | 'title' | 'row-title';

export type GridFillErrorCode =
  | 'selection-unavailable'
  | 'target-unavailable'
  | 'target-inside-source'
  | 'one-axis-only'
  | 'misaligned-target'
  | 'limit-exceeded'
  | 'read-only-cell'
  | 'incompatible-cell'
  | 'invalid-source-value'
  | 'invalid-generated-value'
  | 'invalid-relation-target';

export interface GridFillColumn {
  readonly id: string;
  readonly type: GridFillColumnType;
  readonly property?: PropDef;
  readonly editable: boolean;
}

export interface GridFillRow {
  readonly id: PageId;
  readonly title: string;
  readonly properties: Readonly<Record<string, PropValue>>;
}

export interface GridFillCellUpdate {
  readonly rowId: PageId;
  readonly propertyId: string;
  readonly value: PropValue;
}

export interface GridFillPlan {
  readonly sourceRange: IdCellRangeSelection;
  readonly targetCell: IdCellCoord;
  readonly targetRange: IdCellRangeSelection;
  readonly mode: GridFillMode;
  readonly updates: readonly GridFillCellUpdate[];
  readonly affectedCells: number;
  readonly canSequence: boolean;
  readonly detectedStep?: number;
}

export type GridFillResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: GridFillErrorCode };

interface ArithmeticSequence {
  readonly canSequence: boolean;
  readonly step?: number;
}

function cloneValue(value: PropValue): PropValue {
  return Array.isArray(value) ? [...value] : value;
}

function typeAllowsValue(type: GridFillColumnType, value: PropValue): boolean {
  if (value === null) return true;
  switch (type) {
    case 'number':
    case 'duration':
      return typeof value === 'number' && Number.isFinite(value);
    case 'date':
      return typeof value === 'string' && isValidCivilDate(value);
    case 'datetime':
      return typeof value === 'string' && isValidIsoDateTime(value);
    case 'checkbox':
      return typeof value === 'boolean';
    case 'multiSelect':
      return Array.isArray(value) && value.every((item) => typeof item === 'string');
    case 'select':
    case 'text':
    case 'url':
    case 'email':
    case 'phone':
    case 'relation':
      return typeof value === 'string' || (type === 'relation' && Array.isArray(value));
    case 'richText':
      return typeof value === 'string';
    case 'file':
    case 'image':
      return typeof value === 'string';
    case 'createdTime':
    case 'updatedTime':
    case 'formula':
    case 'title':
    case 'row-title':
      return false;
  }
}

function validValueForColumn(value: PropValue, column: GridFillColumn): boolean {
  if (!typeAllowsValue(column.type, value)) return false;
  const property = column.property;
  if (!property || value === null) return true;
  if (column.type === 'number' && typeof value === 'number') {
    return validateNumericConstraint(property, value) === null;
  }
  if (column.type === 'duration' && typeof value === 'number') {
    return validateDurationValue(value, property).ok;
  }
  if (column.type === 'datetime' && typeof value === 'string') {
    return isValidIsoDateTime(value);
  }
  if (isRichTextPropType(column.type) && typeof value === 'string') {
    return validateRichCellMarkdown(value).ok;
  }
  if (isVaultFilePropType(column.type) && typeof value === 'string') {
    const checked = validateVaultFilePath(value);
    return checked.ok && checked.value === value;
  }
  if (['text', 'email', 'phone', 'url'].includes(column.type) && typeof value === 'string') {
    return value.length <= 10_000;
  }
  if (column.type === 'select' && typeof value === 'string') {
    return property.options.some((option) => option.id === value);
  }
  if (column.type === 'multiSelect' && Array.isArray(value)) {
    return value.every((id) => property.options.some((option) => option.id === id));
  }
  if (column.type === 'relation') {
    if (!property.relation) return false;
    const targets = typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
    if (property.relationLimit === 'single' && targets.length > 1) return false;
    return targets.every((target) => typeof target === 'string' && target.trim().length > 0);
  }
  return true;
}

function sequenceFor(type: GridFillColumnType, values: readonly PropValue[]): ArithmeticSequence {
  if (values.length < 2) return { canSequence: false };
  if (type === 'number' && values.every((value) => typeof value === 'number' && Number.isFinite(value))) {
    const numbers = values as readonly number[];
    const first = numbers[0];
    const second = numbers[1];
    if (first === undefined || second === undefined) return { canSequence: false };
    const step = second - first;
    if (!Number.isFinite(step)) return { canSequence: false };
    for (let index = 2; index < numbers.length; index += 1) {
      const previous = numbers[index - 1];
      const current = numbers[index];
      if (previous === undefined || current === undefined) return { canSequence: false };
      const tolerance = Number.EPSILON * 8 * Math.max(1, Math.abs(current), Math.abs(previous), Math.abs(step));
      if (Math.abs(current - previous - step) > tolerance) return { canSequence: false };
    }
    return { canSequence: true, step };
  }
  if (type === 'date' && values.every((value) => typeof value === 'string' && isValidCivilDate(value))) {
    const dates = values as readonly string[];
    const dayIndex = (value: string) => {
      const [year, month, day] = value.split('-').map(Number) as [number, number, number];
      const date = new Date(0);
      date.setUTCFullYear(year, month - 1, day);
      date.setUTCHours(0, 0, 0, 0);
      return date.getTime() / 86_400_000;
    };
    const first = dates[0];
    const second = dates[1];
    if (!first || !second) return { canSequence: false };
    const step = dayIndex(second) - dayIndex(first);
    for (let index = 2; index < dates.length; index += 1) {
      const previous = dates[index - 1];
      const current = dates[index];
      if (!previous || !current || dayIndex(current) - dayIndex(previous) !== step) {
        return { canSequence: false };
      }
    }
    return { canSequence: true, step };
  }
  return { canSequence: false };
}

function dateAtOffset(value: string, offsetDays: number): string | null {
  if (!isValidCivilDate(value) || !Number.isInteger(offsetDays)) return null;
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day + offsetDays);
  date.setUTCHours(0, 0, 0, 0);
  const result = `${String(date.getUTCFullYear()).padStart(4, '0')}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
  return isValidCivilDate(result) ? result : null;
}

function sequencedValue(type: GridFillColumnType, edge: PropValue, step: number, offset: number): PropValue | null {
  if (type === 'number' && typeof edge === 'number') {
    const value = edge + step * offset;
    return Number.isFinite(value) ? value : null;
  }
  if (type === 'date' && typeof edge === 'string') return dateAtOffset(edge, step * offset);
  return null;
}

function columnAt(columns: readonly GridFillColumn[], index: number): GridFillColumn | null {
  return columns[index] ?? null;
}

/** Builds an immutable preview from visible IDs; it never creates rows, columns, or options. */
export function planGridFill(input: {
  readonly rows: readonly GridFillRow[];
  readonly columns: readonly GridFillColumn[];
  readonly sourceRange: IdCellRangeSelection;
  readonly targetCell: IdCellCoord;
  readonly mode: GridFillMode;
  readonly maxCells?: number;
}): GridFillResult<GridFillPlan> {
  const rowIds = input.rows.map((row) => row.id);
  const colIds = input.columns.map((column) => column.id);
  const source = resolveIdCellRange(input.sourceRange, rowIds, colIds);
  const targetRowIndex = rowIds.indexOf(input.targetCell.rowId);
  const targetColIndex = colIds.indexOf(input.targetCell.colId);
  if (!source) return { ok: false, error: 'selection-unavailable' };
  if (targetRowIndex < 0 || targetColIndex < 0) return { ok: false, error: 'target-unavailable' };

  const { rowStart, rowEnd, colStart, colEnd } = source.bounds;
  const extendsUp = targetRowIndex < rowStart;
  const extendsDown = targetRowIndex > rowEnd;
  const extendsLeft = targetColIndex < colStart;
  const extendsRight = targetColIndex > colEnd;
  const isVertical = extendsUp || extendsDown;
  const isHorizontal = extendsLeft || extendsRight;
  if (!isVertical && !isHorizontal) return { ok: false, error: 'target-inside-source' };
  if ((extendsUp && extendsDown) || (extendsLeft && extendsRight) || (isVertical && isHorizontal)) {
    return { ok: false, error: 'one-axis-only' };
  }
  if (
    (isVertical && (targetColIndex < colStart || targetColIndex > colEnd)) ||
    (isHorizontal && (targetRowIndex < rowStart || targetRowIndex > rowEnd))
  ) {
    return { ok: false, error: 'misaligned-target' };
  }

  const targetRowStart = Math.min(rowStart, targetRowIndex);
  const targetRowEnd = Math.max(rowEnd, targetRowIndex);
  const targetColStart = Math.min(colStart, targetColIndex);
  const targetColEnd = Math.max(colEnd, targetColIndex);
  const affectedRowCount = isVertical ? targetRowEnd - targetRowStart + 1 - (rowEnd - rowStart + 1) : rowEnd - rowStart + 1;
  const affectedColCount = isHorizontal ? targetColEnd - targetColStart + 1 - (colEnd - colStart + 1) : colEnd - colStart + 1;
  const affectedCells = affectedRowCount * affectedColCount;
  if (affectedCells <= 0) return { ok: false, error: 'target-inside-source' };
  if (affectedCells > (input.maxCells ?? MAX_GRID_FILL_CELLS)) return { ok: false, error: 'limit-exceeded' };

  const sourceRows = Array.from({ length: rowEnd - rowStart + 1 }, (_, offset) => rowStart + offset);
  const sourceCols = Array.from({ length: colEnd - colStart + 1 }, (_, offset) => colStart + offset);
  const targetRows = isVertical
    ? Array.from({ length: targetRowEnd - targetRowStart + 1 }, (_, offset) => targetRowStart + offset).filter(
        (index) => index < rowStart || index > rowEnd,
      )
    : sourceRows;
  const targetCols = isHorizontal
    ? Array.from({ length: targetColEnd - targetColStart + 1 }, (_, offset) => targetColStart + offset).filter(
        (index) => index < colStart || index > colEnd,
      )
    : sourceCols;

  const allSourceColumns = sourceCols.map((index) => columnAt(input.columns, index));
  if (allSourceColumns.some((column) => !column || !column.editable || column.type === 'title' || column.type === 'row-title')) {
    return { ok: false, error: 'read-only-cell' };
  }
  const allTargetColumns = targetCols.map((index) => columnAt(input.columns, index));
  if (allTargetColumns.some((column) => !column || !column.editable || column.type === 'title' || column.type === 'row-title')) {
    return { ok: false, error: 'read-only-cell' };
  }

  let canSequence = false;
  let detectedStep: number | undefined;
  const updates: GridFillCellUpdate[] = [];
  const addUpdate = (rowIndex: number, sourceColumnIndex: number, targetColumnIndex: number, value: PropValue) => {
    const row = input.rows[rowIndex];
    const sourceColumn = columnAt(input.columns, sourceColumnIndex);
    const targetColumn = columnAt(input.columns, targetColumnIndex);
    if (!row || !sourceColumn || !targetColumn) return 'target-unavailable' as const;
    if (sourceColumn.type !== targetColumn.type) return 'incompatible-cell' as const;
    if (!validValueForColumn(value, targetColumn)) return 'invalid-generated-value' as const;
    if (sourceColumn.type === 'relation' && sourceColumn.property?.relation !== targetColumn.property?.relation) {
      return 'incompatible-cell' as const;
    }
    updates.push({ rowId: row.id, propertyId: targetColumn.id, value: cloneValue(value) });
    return null;
  };

  if (isVertical) {
    for (const colIndex of sourceCols) {
      const column = columnAt(input.columns, colIndex);
      if (!column) return { ok: false, error: 'selection-unavailable' };
      const seedValues = sourceRows.map((rowIndex) => input.rows[rowIndex]!.properties[column.id] ?? null);
      if (seedValues.some((value) => !validValueForColumn(value, column))) {
        return { ok: false, error: 'invalid-source-value' };
      }
      const sequence = sequenceFor(column.type, seedValues);
      if (sequence.canSequence) {
        canSequence = true;
        detectedStep ??= sequence.step;
      }
      for (const rowIndex of targetRows) {
        const distance = rowIndex < rowStart ? rowStart - rowIndex : rowIndex - rowEnd;
        let nextValue: PropValue;
        if (input.mode === 'sequence' && sequence.canSequence && sequence.step !== undefined) {
          const edge = rowIndex < rowStart ? seedValues[0] : seedValues.at(-1);
          const signedDistance = rowIndex < rowStart ? -distance : distance;
          const generated = sequencedValue(column.type, edge ?? null, sequence.step, signedDistance);
          if (generated === null) return { ok: false, error: 'invalid-generated-value' };
          nextValue = generated;
        } else {
          const seedIndex = rowIndex < rowStart
            ? seedValues.length - 1 - ((distance - 1) % seedValues.length)
            : (distance - 1) % seedValues.length;
          nextValue = seedValues[seedIndex] ?? null;
        }
        const error = addUpdate(rowIndex, colIndex, colIndex, nextValue);
        if (error) return { ok: false, error };
      }
    }
  } else {
    for (const rowIndex of sourceRows) {
      const seedColumns = sourceCols.map((index) => columnAt(input.columns, index)!);
      const seedValues = seedColumns.map((column) => input.rows[rowIndex]!.properties[column.id] ?? null);
      if (seedValues.some((value, index) => !validValueForColumn(value, seedColumns[index]!))) {
        return { ok: false, error: 'invalid-source-value' };
      }
      const sequenceType = seedColumns.every((column) => column.type === 'number')
        ? 'number'
        : seedColumns.every((column) => column.type === 'date')
          ? 'date'
          : null;
      const sequence = sequenceType ? sequenceFor(sequenceType, seedValues) : { canSequence: false };
      if (sequence.canSequence) {
        canSequence = true;
        detectedStep ??= sequence.step;
      }
      for (const colIndex of targetCols) {
        const distance = colIndex < colStart ? colStart - colIndex : colIndex - colEnd;
        const seedIndex = colIndex < colStart
          ? seedValues.length - 1 - ((distance - 1) % seedValues.length)
          : (distance - 1) % seedValues.length;
        const sourceColumn = seedColumns[seedIndex];
        const targetColumn = columnAt(input.columns, colIndex);
        if (!sourceColumn || !targetColumn) return { ok: false, error: 'target-unavailable' };
        let nextValue: PropValue;
        if (
          input.mode === 'sequence' &&
          sequence.canSequence &&
          sequence.step !== undefined &&
          Number.isFinite(sequence.step) &&
          sourceColumn.type === targetColumn.type
        ) {
          const edge = colIndex < colStart ? seedValues[0] : seedValues.at(-1);
          const signedDistance = colIndex < colStart ? -distance : distance;
          const generated = sequencedValue(sourceColumn.type, edge ?? null, sequence.step, signedDistance);
          if (generated === null) return { ok: false, error: 'invalid-generated-value' };
          nextValue = generated;
        } else {
          nextValue = seedValues[seedIndex] ?? null;
        }
        const error = addUpdate(rowIndex, sourceCols[seedIndex]!, colIndex, nextValue);
        if (error) return { ok: false, error };
      }
    }
  }

  const targetRange: IdCellRangeSelection = {
    anchor: { rowId: rowIds[targetRowStart]!, colId: colIds[targetColStart]! },
    focus: { rowId: rowIds[targetRowEnd]!, colId: colIds[targetColEnd]! },
  };
  return {
    ok: true,
    value: {
      sourceRange: input.sourceRange,
      targetCell: input.targetCell,
      targetRange,
      mode: input.mode,
      updates,
      affectedCells: updates.length,
      canSequence,
      ...(detectedStep !== undefined ? { detectedStep } : {}),
    },
  };
}

/** Rejects dangling or ambiguous relations before a fill is committed. */
export function validateGridFillRelationTargets(
  state: WorkspaceState,
  databaseId: PageId,
  updates: readonly GridFillCellUpdate[],
  protectedCells: readonly GridFillCellUpdate[] = [],
): GridFillResult<null> {
  const sourceDatabase = state.pages[databaseId];
  if (!sourceDatabase || sourceDatabase.kind !== 'database' || !sourceDatabase.database) {
    return { ok: false, error: 'invalid-relation-target' };
  }
  const singleInverseOwner = new Map<PageId, PageId>();
  for (const update of updates) {
    const property = sourceDatabase.database.properties.find((candidate) => candidate.id === update.propertyId);
    if (property?.type !== 'relation') continue;
    const targetDatabase = property.relation ? state.pages[property.relation] : undefined;
    if (
      !targetDatabase ||
      targetDatabase.kind !== 'database' ||
      !targetDatabase.database ||
      isEffectivelyTrashed(state.pages, targetDatabase.id)
    ) {
      return { ok: false, error: 'invalid-relation-target' };
    }
    const targets = typeof update.value === 'string' ? [update.value] : Array.isArray(update.value) ? update.value : [];
    if (property.relationLimit === 'single' && targets.length > 1) {
      return { ok: false, error: 'invalid-relation-target' };
    }
    const inverseProperty = property.inversePropertyId
      ? targetDatabase.database.properties.find(
          (candidate) => candidate.id === property.inversePropertyId && candidate.inversePropertyId === property.id,
        )
      : undefined;
    for (const target of targets) {
      const needle = target.trim().toLocaleLowerCase();
      if (!needle) return { ok: false, error: 'invalid-relation-target' };
      const matches = rowsOf(state, targetDatabase.id).filter(
        (row) =>
          !isEffectivelyTrashed(state.pages, row.id) &&
          displayTitle(row).trim().toLocaleLowerCase() === needle,
      );
      if (matches.length !== 1) return { ok: false, error: 'invalid-relation-target' };
      const targetRow = matches[0]!;
      if (inverseProperty?.relationLimit === 'single') {
        const previousOwner = singleInverseOwner.get(targetRow.id);
        if (previousOwner && previousOwner !== update.rowId) {
          return { ok: false, error: 'invalid-relation-target' };
        }
        singleInverseOwner.set(targetRow.id, update.rowId);
        const currentOwners = targetRow.properties[inverseProperty.id] === undefined || targetRow.properties[inverseProperty.id] === null
          ? []
          : Array.isArray(targetRow.properties[inverseProperty.id])
            ? targetRow.properties[inverseProperty.id] as string[]
            : [String(targetRow.properties[inverseProperty.id])];
        for (const currentOwnerTitle of currentOwners) {
          const ownerMatches = rowsOf(state, databaseId).filter(
            (row) =>
              !isEffectivelyTrashed(state.pages, row.id) &&
              displayTitle(row).trim().toLocaleLowerCase() === currentOwnerTitle.trim().toLocaleLowerCase(),
          );
          if (ownerMatches.length !== 1 || ownerMatches[0]!.id !== update.rowId) {
            return { ok: false, error: 'invalid-relation-target' };
          }
        }
      }
    }
  }
  const relationUpdates = updates
    .filter((update) => sourceDatabase.database!.properties.some((property) => property.id === update.propertyId && property.type === 'relation'))
    .map((update) => ({ rowId: update.rowId, propId: update.propertyId, value: update.value }));
  if (relationUpdates.length > 0) {
    const relationPlan = planRelationBatchUpdate(state, relationUpdates);
    if (!relationPlan.ok) return { ok: false, error: 'invalid-relation-target' };
    let draft = state;
    for (const command of relationPlan.commands) {
      const applied = applyCommand(draft, command);
      if (!applied.ok) return { ok: false, error: 'invalid-relation-target' };
      draft = applied.value.state;
    }
    const normalize = (value: unknown): string[] => {
      if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
      return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()) : [];
    };
    const sameRelation = (left: unknown, right: unknown) => {
      const a = normalize(left);
      const b = normalize(right);
      return a.length === b.length && a.every((item, index) => item === b[index]);
    };
    for (const update of relationUpdates) {
      const finalValue = draft.pages[update.rowId]?.properties[update.propId];
      if (!sameRelation(finalValue, update.value)) {
        return { ok: false, error: 'invalid-relation-target' };
      }
    }
    for (const cell of protectedCells) {
      const property = sourceDatabase.database.properties.find((candidate) => candidate.id === cell.propertyId);
      if (property?.type !== 'relation') continue;
      const before = state.pages[cell.rowId]?.properties[cell.propertyId];
      const after = draft.pages[cell.rowId]?.properties[cell.propertyId];
      if (!sameRelation(before, after)) return { ok: false, error: 'invalid-relation-target' };
    }
  }
  return { ok: true, value: null };
}
