import { contactSearchableText, isContactPropType } from '../../core/contacts';
import {
  formatCivilDate,
  formatDuration,
  formatTimestampDisplay,
} from '../../core/dateTimeDuration';
import { isVaultFilePropType, vaultFileLabel } from '../../core/vaultFiles';
import { isRichTextPropType, richCellSearchableText } from '../../core/richCell';
import { isCalculatedProperty } from '../../core/model';
import {
  POLARIS_DADOS_DEFAULT_COLUMN_WIDTH,
  POLARIS_DADOS_DEFAULT_TITLE_WIDTH,
  POLARIS_DADOS_MAX_FROZEN_COLUMNS,
  POLARIS_DADOS_ROW_TITLE_COLUMN,
} from '../../core/polarisDadosView';
import type {
  PolarisDadosColumnAlign,
  PolarisDadosColumnWrap,
  PolarisDadosFrozenCount,
  PolarisDadosRowHeight,
  PolarisDadosViewLayout,
} from '../../core/polarisDadosView';
import type { DataApiRow } from '../plugins/dataApi';
import type { LinkedViewConfig } from '../plugins/linkedViewApi';
import type { FormulaEvaluationScope, ProviderProperty, ReadySnapshot } from './formulas';
import { evaluateCell } from './formulas';
import { evaluateSavedFilterGroups } from './linkedViewFilters';

export const ROW_TITLE_COLUMN_KEY = POLARIS_DADOS_ROW_TITLE_COLUMN;

export type PresentedProperty =
  | {
      readonly kind: 'row-title';
      readonly columnId: typeof ROW_TITLE_COLUMN_KEY;
      readonly key: typeof ROW_TITLE_COLUMN_KEY;
      readonly name: string;
      readonly width: number;
      readonly align: PolarisDadosColumnAlign;
      readonly wrap: PolarisDadosColumnWrap;
      readonly hidden: false;
    }
  | {
      readonly kind: 'property';
      readonly columnId: string;
      readonly key: string;
      readonly id: string;
      readonly name: string;
      readonly property: ProviderProperty;
      readonly width: number;
      readonly align: PolarisDadosColumnAlign;
      readonly wrap: PolarisDadosColumnWrap;
      readonly hidden: boolean;
    };

export interface LinkedViewProjection {
  readonly title: string;
  readonly hideTitle: boolean;
  readonly collapsed: boolean;
  readonly layout: PolarisDadosViewLayout;
  readonly frozenColumns: PolarisDadosFrozenCount;
  readonly rowHeight: PolarisDadosRowHeight;
  readonly search: string;
  readonly savedFilterCount: number;
  readonly quickFilterActive: boolean;
  readonly activeFilterCount: number;
  readonly totalRows: number;
  readonly allProperties: readonly PresentedProperty[];
  readonly properties: readonly PresentedProperty[];
  readonly hiddenColumns: readonly string[];
  readonly rows: readonly DataApiRow[];
  readonly filterUnavailable: boolean;
}

export interface ProjectLinkedViewOptions {
  readonly searchOverride?: string;
  readonly collapsedOverride?: boolean;
  readonly layoutOverride?: PolarisDadosViewLayout;
  readonly formulaScope?: FormulaEvaluationScope;
}

function rowMatchesQuickSearch(
  row: DataApiRow,
  properties: readonly ProviderProperty[],
  query: string,
  formulaScope?: FormulaEvaluationScope,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  if (row.title.toLowerCase().includes(needle)) return true;
  return properties.some((property) => {
    if (isCalculatedProperty(property)) {
      const evaluated = evaluateCell(row, properties, property, formulaScope);
      if (evaluated.kind === 'error' || evaluated.kind === 'missing' || evaluated.kind === 'null') return false;
      if (evaluated.kind === 'number') {
        const display = property.type === 'duration' ? formatDuration(evaluated.value, property.durationUnit) : '';
        return `${evaluated.value} ${display}`.toLowerCase().includes(needle);
      }
      if (evaluated.kind === 'boolean') return String(evaluated.value).includes(needle);
      if (evaluated.kind === 'list') {
        return evaluated.value.some((item) => String(item).toLowerCase().includes(needle));
      }
      if (property.type === 'select') {
        const option = property.options.find((candidate) => candidate.id === evaluated.value);
        return `${evaluated.value} ${option?.name ?? ''}`.toLowerCase().includes(needle);
      }
      if (property.type === 'date') {
        return `${evaluated.value} ${formatCivilDate(evaluated.value, 'en')}`.toLowerCase().includes(needle);
      }
      if (property.type === 'datetime') {
        return `${evaluated.value} ${formatTimestampDisplay(evaluated.value, 'en', property.timezone)}`
          .toLowerCase()
          .includes(needle);
      }
      if (isContactPropType(property.type)) {
        return contactSearchableText(property.type, evaluated.value).toLowerCase().includes(needle);
      }
      if (isVaultFilePropType(property.type)) {
        return `${evaluated.value} ${vaultFileLabel(evaluated.value)}`.toLowerCase().includes(needle);
      }
      if (isRichTextPropType(property.type)) {
        return richCellSearchableText(evaluated.value).toLowerCase().includes(needle);
      }
      return evaluated.value.toLowerCase().includes(needle);
    }
    if (property.type === 'createdTime' && typeof row.createdAt === 'number') {
      return formatTimestampDisplay(row.createdAt, 'en', property.timezone).toLowerCase().includes(needle);
    }
    if (property.type === 'updatedTime' && typeof row.updatedAt === 'number') {
      return formatTimestampDisplay(row.updatedAt, 'en', property.timezone).toLowerCase().includes(needle);
    }
    const raw = row.properties[property.id];
    if (raw === null || raw === undefined) return false;
    if (property.type === 'date' && typeof raw === 'string') {
      return raw.toLowerCase().includes(needle) || formatCivilDate(raw, 'en').toLowerCase().includes(needle);
    }
    if (property.type === 'datetime' && typeof raw === 'string') {
      return (
        raw.toLowerCase().includes(needle) ||
        formatTimestampDisplay(raw, 'en', property.timezone).toLowerCase().includes(needle)
      );
    }
    if (property.type === 'duration' && typeof raw === 'number') {
      return (
        String(raw).toLowerCase().includes(needle) ||
        formatDuration(raw, property.durationUnit).toLowerCase().includes(needle)
      );
    }
    if (isVaultFilePropType(property.type) && typeof raw === 'string') {
      return raw.toLowerCase().includes(needle) || vaultFileLabel(raw).toLowerCase().includes(needle);
    }
    if (isRichTextPropType(property.type) && typeof raw === 'string') {
      return richCellSearchableText(raw).toLowerCase().includes(needle);
    }
    if (typeof raw === 'string') return raw.toLowerCase().includes(needle);
    if (typeof raw === 'number') return String(raw).toLowerCase().includes(needle);
    if (typeof raw === 'boolean') return (raw ? 'true' : 'false').includes(needle);
    if (Array.isArray(raw)) return raw.some((item) => String(item).toLowerCase().includes(needle));
    return false;
  });
}

/** Build a view-local projection while keeping its rows and schema owned by the shared data API. */
export function projectLinkedView(
  snapshot: ReadySnapshot,
  config: LinkedViewConfig,
  rowTitleLabel: string,
  options: ProjectLinkedViewOptions = {},
): LinkedViewProjection {
  const schemaProperties = snapshot.schema.properties;
  const schemaById = new Map(schemaProperties.map((property) => [property.id, property]));
  const hiddenSet = new Set(config.hiddenColumns ?? []);
  const widths = config.columnWidths ?? {};
  const aligns = config.columnAlign ?? {};
  const wraps = config.columnWrap ?? {};

  const makeRowTitleColumn = (): PresentedProperty => ({
    kind: 'row-title',
    columnId: ROW_TITLE_COLUMN_KEY,
    key: ROW_TITLE_COLUMN_KEY,
    name: rowTitleLabel,
    width: widths[ROW_TITLE_COLUMN_KEY] ?? POLARIS_DADOS_DEFAULT_TITLE_WIDTH,
    align: aligns[ROW_TITLE_COLUMN_KEY] ?? 'left',
    wrap: wraps[ROW_TITLE_COLUMN_KEY] ?? 'nowrap',
    hidden: false,
  });

  const makePropertyColumn = (property: ProviderProperty): PresentedProperty => ({
    kind: 'property',
    columnId: property.id,
    key: `property:${JSON.stringify(property.id)}`,
    id: property.id,
    name: property.name,
    property,
    width: widths[property.id] ?? POLARIS_DADOS_DEFAULT_COLUMN_WIDTH,
    align: aligns[property.id] ?? 'left',
    wrap: wraps[property.id] ?? 'nowrap',
    hidden: hiddenSet.has(property.id),
  });

  const titleExplicit = config.columnOrder.includes(ROW_TITLE_COLUMN_KEY);
  const orderedIds: string[] = [];
  if (!titleExplicit) orderedIds.push(ROW_TITLE_COLUMN_KEY);
  for (const id of config.columnOrder) {
    if (id === ROW_TITLE_COLUMN_KEY || schemaById.has(id)) {
      if (!orderedIds.includes(id)) orderedIds.push(id);
    }
  }
  for (const property of schemaProperties) {
    if (!orderedIds.includes(property.id)) orderedIds.push(property.id);
  }

  const allProperties: PresentedProperty[] = orderedIds.map((id) =>
    id === ROW_TITLE_COLUMN_KEY ? makeRowTitleColumn() : makePropertyColumn(schemaById.get(id)!),
  );
  const properties = allProperties.filter((column) => !column.hidden);

  const hideTitle = config.hideTitle === true;
  const collapsed = options.collapsedOverride ?? config.collapsed === true;
  const layout = options.layoutOverride ?? config.layout ?? 'table';
  const rawFrozen = config.frozenColumns ?? 0;
  const frozenColumns = (
    typeof rawFrozen === 'number' &&
    Number.isInteger(rawFrozen) &&
    rawFrozen >= 1 &&
    rawFrozen <= POLARIS_DADOS_MAX_FROZEN_COLUMNS
      ? rawFrozen
      : 0
  ) as PolarisDadosFrozenCount;
  const rowHeight: PolarisDadosRowHeight =
    config.rowHeight === 'compact' || config.rowHeight === 'tall' ? config.rowHeight : 'normal';
  const search = options.searchOverride ?? config.search ?? '';
  const quickFilterActive = search.trim().length > 0;

  const savedResult = evaluateSavedFilterGroups(
    snapshot.rows,
    config,
    schemaProperties,
    options.formulaScope,
  );
  const savedFilterCount = savedResult.savedRuleCount;
  const activeFilterCount = savedFilterCount + (quickFilterActive ? 1 : 0);

  let rows = savedResult.rows;
  if (quickFilterActive) {
    rows = rows.filter((row) => rowMatchesQuickSearch(row, schemaProperties, search, options.formulaScope));
  }
  return {
    title: config.title,
    hideTitle,
    collapsed,
    layout,
    frozenColumns,
    rowHeight,
    search,
    savedFilterCount,
    quickFilterActive,
    activeFilterCount,
    totalRows: snapshot.rows.length,
    allProperties,
    properties,
    hiddenColumns: [...hiddenSet],
    rows,
    filterUnavailable: savedResult.filterUnavailable,
  };
}

/** Reorder selectable column IDs while preserving unsupported references in their existing slots. */
export function mergePrioritizedColumnOrder(
  currentOrder: readonly string[],
  knownIds: readonly string[],
  prioritizedIds: readonly string[],
): string[] {
  const known = new Set(knownIds);
  const prioritized = prioritizedIds.filter((id) => known.has(id));
  const remaining = [...prioritized];
  const result: string[] = [];
  for (const id of currentOrder) {
    if (!known.has(id)) {
      result.push(id);
      continue;
    }
    const next = remaining.shift();
    if (next) result.push(next);
  }
  result.push(...remaining);
  return result;
}

function fullKnownColumnOrder(
  currentOrder: readonly string[],
  knownPropertyIds: readonly string[],
): string[] {
  const knownSet = new Set([ROW_TITLE_COLUMN_KEY, ...knownPropertyIds]);
  const full = [...new Set(currentOrder)];
  if (!full.includes(ROW_TITLE_COLUMN_KEY)) full.unshift(ROW_TITLE_COLUMN_KEY);
  for (const id of knownPropertyIds) {
    if (!full.includes(id)) full.push(id);
  }
  return full.filter((id) => knownSet.has(id) || !knownPropertyIds.includes(id));
}

function compactStoredColumnOrder(fullOrder: readonly string[]): string[] {
  const unique = [...new Set(fullOrder)];
  if (unique[0] === ROW_TITLE_COLUMN_KEY) {
    return unique.slice(1);
  }
  return unique;
}

/** Move a visible column (including row-title) before or after another visible column, preserving hidden/unknown slots. */
export function reorderColumnOrder(
  currentOrder: readonly string[],
  knownPropertyIds: readonly string[],
  hiddenPropertyIds: readonly string[],
  sourceColumnId: string,
  targetColumnId: string,
  position: 'before' | 'after' = 'before',
): string[] | null {
  if (sourceColumnId === targetColumnId) return null;
  const hiddenSet = new Set(hiddenPropertyIds);
  const fullOrder = fullKnownColumnOrder(currentOrder, knownPropertyIds);
  const knownSet = new Set([ROW_TITLE_COLUMN_KEY, ...knownPropertyIds]);
  const visible = fullOrder.filter(
    (id) => knownSet.has(id) && (id === ROW_TITLE_COLUMN_KEY || !hiddenSet.has(id)),
  );
  if (!visible.includes(sourceColumnId) || !visible.includes(targetColumnId)) return null;

  const reordered = visible.filter((id) => id !== sourceColumnId);
  const targetIndex = reordered.indexOf(targetColumnId);
  reordered.splice(targetIndex + (position === 'after' ? 1 : 0), 0, sourceColumnId);
  if (reordered.every((id, index) => id === visible[index])) return null;

  const visibleSet = new Set(visible);
  const slots = fullOrder.flatMap((id, index) => (visibleSet.has(id) ? [index] : []));
  if (slots.length !== reordered.length) return null;
  const next = [...fullOrder];
  slots.forEach((slot, idx) => {
    next[slot] = reordered[idx]!;
  });
  return compactStoredColumnOrder(next);
}

/** Move a visible column one step left (-1) or right (+1) while preserving hidden/unknown slots. */
export function moveColumnByStep(
  currentOrder: readonly string[],
  knownPropertyIds: readonly string[],
  hiddenPropertyIds: readonly string[],
  columnId: string,
  delta: -1 | 1,
): string[] | null {
  const hiddenSet = new Set(hiddenPropertyIds);
  const fullOrder = fullKnownColumnOrder(currentOrder, knownPropertyIds);
  const knownSet = new Set([ROW_TITLE_COLUMN_KEY, ...knownPropertyIds]);
  const visible = fullOrder.filter(
    (id) => knownSet.has(id) && (id === ROW_TITLE_COLUMN_KEY || !hiddenSet.has(id)),
  );
  const index = visible.indexOf(columnId);
  const targetIndex = index + delta;
  if (index < 0 || targetIndex < 0 || targetIndex >= visible.length) return null;
  const targetId = visible[targetIndex]!;
  return reorderColumnOrder(
    currentOrder,
    knownPropertyIds,
    hiddenPropertyIds,
    columnId,
    targetId,
    delta < 0 ? 'before' : 'after',
  );
}
