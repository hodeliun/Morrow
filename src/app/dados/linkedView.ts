import type { PolarisDadosViewLayout } from '../../core/polarisDadosView';
import type { DataApiRow } from '../plugins/dataApi';
import type { LinkedViewConfig } from '../plugins/linkedViewApi';
import type { ProviderProperty, ReadySnapshot } from './formulas';

export const ROW_TITLE_COLUMN_KEY = 'row-title';

export type PresentedProperty =
  | {
      readonly kind: 'row-title';
      readonly key: typeof ROW_TITLE_COLUMN_KEY;
      readonly name: string;
    }
  | {
      readonly kind: 'property';
      readonly key: string;
      readonly id: string;
      readonly name: string;
      readonly property: ProviderProperty;
    };

export interface LinkedViewProjection {
  readonly title: string;
  readonly hideTitle: boolean;
  readonly collapsed: boolean;
  readonly layout: PolarisDadosViewLayout;
  readonly search: string;
  readonly activeFilterCount: number;
  readonly totalRows: number;
  readonly properties: readonly PresentedProperty[];
  readonly rows: readonly DataApiRow[];
  readonly filterUnavailable: boolean;
}

export interface ProjectLinkedViewOptions {
  readonly searchOverride?: string;
  readonly collapsedOverride?: boolean;
  readonly layoutOverride?: PolarisDadosViewLayout;
}

function rowMatchesQuickSearch(
  row: DataApiRow,
  properties: readonly ProviderProperty[],
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  if (row.title.toLowerCase().includes(needle)) return true;
  return properties.some((property) => {
    const raw = row.properties[property.id];
    if (raw === null || raw === undefined) return false;
    if (typeof raw === 'string') return raw.toLowerCase().includes(needle);
    if (typeof raw === 'number') return String(raw).toLowerCase().includes(needle);
    if (typeof raw === 'boolean') return (raw ? 'true' : 'false').includes(needle);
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
  const ordered = [
    ...config.columnOrder.flatMap((id) => {
      const property = schemaById.get(id);
      return property ? [property] : [];
    }),
    ...schemaProperties.filter((property) => !config.columnOrder.includes(property.id)),
  ];
  const properties: PresentedProperty[] = [
    { kind: 'row-title', key: ROW_TITLE_COLUMN_KEY, name: rowTitleLabel },
    ...ordered.map((property) => ({
      kind: 'property' as const,
      key: `property:${JSON.stringify(property.id)}`,
      id: property.id,
      name: property.name,
      property,
    })),
  ];

  const hideTitle = config.hideTitle === true;
  const collapsed = options.collapsedOverride ?? config.collapsed === true;
  const layout = options.layoutOverride ?? config.layout ?? 'table';
  const search = options.searchOverride ?? config.search ?? '';
  const activeFilterCount = (config.filter ? 1 : 0) + (search.trim() ? 1 : 0);

  let rows = snapshot.rows;
  let filterUnavailable = false;
  if (config.filter) {
    const filterProperty = schemaById.get(config.filter.propertyId);
    if (!filterProperty || filterProperty.type !== 'number') {
      filterUnavailable = true;
    } else {
      rows = rows.filter((row) => {
        const value = row.properties[filterProperty.id];
        return typeof value === 'number' && Number.isFinite(value) && value >= config.filter!.value;
      });
    }
  }
  if (search.trim()) {
    rows = rows.filter((row) => rowMatchesQuickSearch(row, schemaProperties, search));
  }
  return {
    title: config.title,
    hideTitle,
    collapsed,
    layout,
    search,
    activeFilterCount,
    totalRows: snapshot.rows.length,
    properties,
    rows,
    filterUnavailable,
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
