import { formulaResult, formatValue } from '../../core/database';
import { usesLegacyFormulaSyntax } from '../../core/legacyFormula';
import type { DatabaseDef, PageMeta, PropDef, PropValue } from '../../core/model';
import type { DataApiRow, DataApiSnapshot } from '../plugins/dataApi';

export type ReadySnapshot = Extract<DataApiSnapshot, { status: 'ready' }>;
export type ProviderProperty = ReadySnapshot['schema']['properties'][number];

export type EvaluatedCell =
  | { readonly kind: 'missing' }
  | { readonly kind: 'null' }
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'boolean'; readonly value: boolean }
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'list'; readonly value: readonly (string | number | boolean)[] }
  | { readonly kind: 'error'; readonly message: string };

export interface FormulaDatabasePage {
  readonly id: string;
  readonly title: string;
  readonly kind: string;
}

export type FormulaDatabaseTitleResolution =
  | { readonly status: 'resolved'; readonly title: string }
  | { readonly status: 'ambiguous'; readonly title: string; readonly competingDatabaseIds: readonly string[] }
  | { readonly status: 'unavailable' }
  | { readonly status: 'missing' };

export interface FormulaEvaluationScope {
  readonly snapshot: ReadySnapshot;
  readonly databaseTitle: FormulaDatabaseTitleResolution;
}

// Keep this in sync with the current upstream formula function catalog. Calls outside this
// catalog, free identifiers and member access are syntax owned by the published legacy engine.
export { usesLegacyFormulaSyntax };

export function resolveFormulaDatabaseTitle(
  databaseId: string,
  pages: readonly FormulaDatabasePage[],
): FormulaDatabaseTitleResolution {
  const matchingPages = pages.filter((page) => page.id === databaseId && page.kind === 'database');
  if (matchingPages.length !== 1) return { status: 'missing' };

  const title = matchingPages[0]!.title.trim();
  if (!title) return { status: 'missing' };
  const foldedTitle = title.toLocaleLowerCase();
  const sameTitle = pages.filter(
    (page) => page.kind === 'database' && page.title.trim().toLocaleLowerCase() === foldedTitle,
  );
  if (sameTitle.length !== 1) {
    return {
      status: 'ambiguous',
      title,
      competingDatabaseIds: sameTitle.map((page) => page.id).sort(),
    };
  }
  return { status: 'resolved', title };
}

export function createFormulaEvaluationScope(
  snapshot: ReadySnapshot,
  databaseTitle: FormulaDatabaseTitleResolution = { status: 'unavailable' },
): FormulaEvaluationScope {
  return { snapshot, databaseTitle };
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
      properties: row.properties as Record<string, PropValue>,
      extra: {},
      database: null,
    };
    const database: DatabaseDef = scope
      ? (scope.snapshot.schema as unknown as DatabaseDef)
      : { properties: properties as unknown as PropDef[], views: [] };
    const result = formulaResult(pageMeta, property as unknown as PropDef, database);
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
    return {
      kind: 'list',
      value: value.filter(
        (item): item is string | number | boolean =>
          typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean',
      ),
    };
  }
  return { kind: 'error', message: 'Unsupported cell value.' };
}
