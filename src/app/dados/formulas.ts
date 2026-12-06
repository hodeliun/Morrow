import { formulaResult, formatValue } from '../../core/database';
import {
  isFormulaOutputValue,
  usesLegacyFormulaSyntax,
  type FormulaOutputValue,
} from '../../core/legacyFormula';
import type { DatabaseDef, PageMeta, PropDef, PropValue } from '../../core/model';
import {
  createLegacyTableProjectionContext,
  createLegacyTableProjectionScope,
  resolveLegacyTableDatabaseTitle,
  type LegacyTableDatabasePage,
  type LegacyTableDatabaseTitleResolution,
  type LegacyTableProjectionScope,
} from '../../core/legacyTableProjection';
import type { DataApiRow, DataApiSnapshot } from '../plugins/dataApi';

export type ReadySnapshot = Extract<DataApiSnapshot, { status: 'ready' }>;
export type ProviderProperty = ReadySnapshot['schema']['properties'][number];

export type EvaluatedCell =
  | { readonly kind: 'missing' }
  | { readonly kind: 'null' }
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'boolean'; readonly value: boolean }
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'list'; readonly value: readonly FormulaOutputValue[] }
  | { readonly kind: 'error'; readonly message: string };

export type FormulaDatabasePage = LegacyTableDatabasePage;

export type FormulaDatabaseTitleResolution = LegacyTableDatabaseTitleResolution;

export interface FormulaEvaluationScope {
  readonly snapshot: ReadySnapshot;
  readonly databaseTitle: FormulaDatabaseTitleResolution;
  readonly tableProjection: LegacyTableProjectionScope;
}

// Keep this in sync with the current upstream formula function catalog. Calls outside this
// catalog, free identifiers and member access are syntax owned by the published legacy engine.
export { usesLegacyFormulaSyntax };

export function resolveFormulaDatabaseTitle(
  databaseId: string,
  pages: readonly FormulaDatabasePage[],
): FormulaDatabaseTitleResolution {
  return resolveLegacyTableDatabaseTitle(databaseId, pages);
}

export function createFormulaEvaluationScope(
  snapshot: ReadySnapshot,
  databaseTitle: FormulaDatabaseTitleResolution = { status: 'unavailable' },
): FormulaEvaluationScope {
  return {
    snapshot,
    databaseTitle,
    tableProjection: createLegacyTableProjectionScope(snapshot, databaseTitle),
  };
}

export function evaluateCell(
  row: DataApiRow,
  properties: readonly ProviderProperty[],
  property: ProviderProperty,
  scope?: FormulaEvaluationScope,
): EvaluatedCell {
  if (property.type === 'formula') {
    return evaluateFormulaProperty(row, properties, property, scope);
  }

  if (property.type === 'createdTime') {
    return typeof row.createdAt === 'number' && Number.isFinite(row.createdAt)
      ? { kind: 'number', value: row.createdAt }
      : { kind: 'null' };
  }
  if (property.type === 'updatedTime') {
    return typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt)
      ? { kind: 'number', value: row.updatedAt }
      : { kind: 'null' };
  }

  if (!Object.hasOwn(row.properties, property.id)) return { kind: 'missing' };
  const raw = row.properties[property.id];
  if (raw === null || raw === undefined) return { kind: 'null' };
  if (property.type === 'select') {
    const formatted = formatValue(property as unknown as PropDef, raw as PropValue);
    return { kind: 'text', value: formatted };
  }
  if (property.type === 'multiSelect' || property.type === 'relation') {
    const list = Array.isArray(raw) ? raw : [raw];
    if (property.type === 'multiSelect') {
      const names = list.map((id) => {
        const opt = property.options.find((candidate) => candidate.id === id);
        return opt ? opt.name : String(id);
      });
      return { kind: 'list', value: names };
    }
    return { kind: 'list', value: list.map((item) => String(item)) };
  }
  return toEvaluatedScalar(raw);
}

function evaluateFormulaProperty(
  row: DataApiRow,
  properties: readonly ProviderProperty[],
  property: ProviderProperty,
  scope: FormulaEvaluationScope | undefined,
): EvaluatedCell {
  if (typeof property.formula !== 'string' || !property.formula.trim()) {
    return { kind: 'error', message: `Formula “${property.name}” has no expression.` };
  }

  try {
    const pageMeta: PageMeta = {
      id: row.id,
      title: row.title,
      parentId: scope?.snapshot.databaseId ?? null,
      kind: 'page',
      icon: null,
      cover: null,
      tags: [],
      createdAt: row.createdAt ?? 0,
      updatedAt: row.updatedAt ?? 0,
      order: 0,
      favorite: false,
      archivedAt: null,
      trashedAt: null,
      hideTasks: false,
      dailyDate: null,
      lastOpenedAt: null,
      encrypted: false,
      get properties() {
        return row.properties as Record<string, PropValue>;
      },
      extra: {},
      database: null,
    };
    const database: DatabaseDef = scope
      ? (scope.snapshot.schema as unknown as DatabaseDef)
      : { properties: properties as unknown as PropDef[], views: [] };
    const result = formulaResult(
      pageMeta,
      property as unknown as PropDef,
      database,
      scope
        ? (formulaPage, formulaProperty, formulaDatabase) => {
            if (formulaPage.parentId !== scope.snapshot.databaseId) return undefined;
            return createLegacyTableProjectionContext(
              scope.tableProjection,
              formulaDatabase.properties,
              formulaProperty.formula ?? '',
            );
          }
        : undefined,
    );
    return formulaResultCell(result.value, result.error);
  } catch (caught) {
    return { kind: 'error', message: caught instanceof Error ? caught.message : String(caught) };
  }
}

function formulaResultCell(rawValue: unknown, error: string | null): EvaluatedCell {
  if (error) return { kind: 'error', message: error };
  return toEvaluatedScalar(rawValue);
}

function toEvaluatedScalar(value: unknown): EvaluatedCell {
  if (value === null || value === undefined) return { kind: 'null' };
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { kind: 'number', value } : { kind: 'error', message: 'Invalid number.' };
  }
  if (typeof value === 'boolean') return { kind: 'boolean', value };
  if (typeof value === 'string') return { kind: 'text', value };
  if (Array.isArray(value)) {
    return isFormulaOutputValue(value)
      ? { kind: 'list', value }
      : { kind: 'error', message: 'Formula lists can contain only finite scalar values.' };
  }
  return { kind: 'error', message: 'Unsupported cell value.' };
}
