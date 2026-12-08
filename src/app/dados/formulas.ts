import { formulaResult, formatValue } from '../../core/database';
import type { DocumentFormulaEvaluationContext, FormulaDependencyEvaluator } from '../../core/database';
import {
  isFormulaOutputValue,
  usesLegacyFormulaSyntax,
  type FormulaOutputValue,
} from '../../core/legacyFormula';
import type {
  FormulaEvaluationContext,
  FormulaRuntimeValue,
  FormulaTableRef,
} from '../../core/legacyFormula';
import { isCalculatedProperty } from '../../core/model';
import type { DatabaseDef, PageMeta, PropDef, PropValue } from '../../core/model';
import {
  formulaBindingAt,
  namedFormulaBindingKey,
  type ResolvableNamedFormulaBinding,
} from '../../core/namedReferenceNetwork';
import {
  createFormulaRelationProjectionContext,
  type FormulaProjectionDatabaseSnapshot,
  type FormulaProjectionSnapshotResult,
} from './formulaRelationProjection';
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
  readonly databasePages: readonly FormulaDatabasePage[];
  /** Cross-database snapshots that this scope read, including unavailable results. */
  readonly databaseSnapshotDependencies: Map<string, string>;
  /** Candidate IDs captured for each title-based table lookup, including empty matches. */
  readonly databaseTitleDependencies: Map<string, string>;
  /** ID-bound controls/results read by formulas and their last observed dependency signature. */
  readonly namedReferenceDependencies: Map<
    string,
    { readonly binding: ResolvableNamedFormulaBinding; readonly signature: string }
  >;
  resolveNamedReference?(
    binding: ResolvableNamedFormulaBinding,
    evaluationContext: DocumentFormulaEvaluationContext,
  ): FormulaRuntimeValue;
  namedReferenceSignature?(binding: ResolvableNamedFormulaBinding): string;
  snapshotFor(databaseId: string): FormulaProjectionDatabaseSnapshot;
  tableProjectionFor(databaseId: string): LegacyTableProjectionScope;
  readonly evaluatingFormulaCells: Set<string>;
}

export interface FormulaEvaluationScopeOptions {
  readonly databasePages?: readonly FormulaDatabasePage[];
  readonly readDatabaseSnapshot?: (databaseId: string) => FormulaProjectionSnapshotResult;
  readonly resolveNamedReference?: (
    binding: ResolvableNamedFormulaBinding,
    evaluationContext: DocumentFormulaEvaluationContext,
  ) => FormulaRuntimeValue;
  readonly namedReferenceSignature?: (binding: ResolvableNamedFormulaBinding) => string;
}

export function formulaDatabaseSnapshotSignature(result: FormulaProjectionSnapshotResult | undefined): string {
  if (!result) return JSON.stringify({ status: 'unavailable', message: 'No snapshot reader is available.' });
  try {
    return JSON.stringify(result);
  } catch {
    return JSON.stringify({ status: result.status, message: 'The database snapshot could not be compared.' });
  }
}

export function formulaDatabaseTitleCandidatesSignature(
  name: string,
  pages: readonly FormulaDatabasePage[],
): string {
  const folded = name.trim().toLocaleLowerCase();
  const candidates = pages
    .filter((page) => page.kind === 'database' && page.title.trim().toLocaleLowerCase() === folded)
    .map((page) => page.id)
    .sort((left, right) => left.localeCompare(right));
  return JSON.stringify(candidates);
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
  options: FormulaEvaluationScopeOptions = {},
): FormulaEvaluationScope {
  const currentSnapshot: FormulaProjectionDatabaseSnapshot = {
    databaseId: snapshot.databaseId,
    schema: snapshot.schema as unknown as DatabaseDef,
    rows: snapshot.rows,
  };
  const databasePages = options.databasePages ?? [];
  const snapshots = new Map<string, FormulaProjectionDatabaseSnapshot>([
    [snapshot.databaseId, currentSnapshot],
  ]);
  const tableScopes = new Map<string, LegacyTableProjectionScope>();
  const databaseSnapshotDependencies = new Map<string, string>();
  const databaseTitleDependencies = new Map<string, string>();
  const namedReferenceDependencies = new Map<
    string,
    { readonly binding: ResolvableNamedFormulaBinding; readonly signature: string }
  >();
  const localScope = createLegacyTableProjectionScope(snapshot, databaseTitle);
  tableScopes.set(snapshot.databaseId, localScope);
  return {
    snapshot,
    databaseTitle,
    tableProjection: localScope,
    databasePages,
    databaseSnapshotDependencies,
    databaseTitleDependencies,
    namedReferenceDependencies,
    resolveNamedReference: options.resolveNamedReference,
    namedReferenceSignature: options.namedReferenceSignature,
    evaluatingFormulaCells: new Set(),
    snapshotFor(databaseId) {
      const cached = snapshots.get(databaseId);
      if (cached) return cached;
      let result: FormulaProjectionSnapshotResult | undefined;
      try {
        result = options.readDatabaseSnapshot?.(databaseId);
      } catch (error) {
        result = {
          status: 'unavailable',
          message: error instanceof Error ? error.message : String(error),
        };
      }
      databaseSnapshotDependencies.set(databaseId, formulaDatabaseSnapshotSignature(result));
      if (!result) throw new Error(`Database “${databaseId}” is unavailable.`);
      if (result.status !== 'ready') throw new Error(result.message);
      if (result.snapshot.databaseId !== databaseId) {
        throw new Error(`Database “${databaseId}” returned a mismatched snapshot.`);
      }
      snapshots.set(databaseId, result.snapshot);
      return result.snapshot;
    },
    tableProjectionFor(databaseId) {
      const existing = tableScopes.get(databaseId);
      if (existing) return existing;
      const relatedSnapshot = this.snapshotFor(databaseId);
      const title = resolveLegacyTableDatabaseTitle(databaseId, databasePages);
      const created = createLegacyTableProjectionScope(relatedSnapshot, title);
      tableScopes.set(databaseId, created);
      return created;
    },
  };
}

export function evaluateCell(
  row: DataApiRow,
  properties: readonly ProviderProperty[],
  property: ProviderProperty,
  scope?: FormulaEvaluationScope,
): EvaluatedCell {
  if (isCalculatedProperty(property as unknown as PropDef)) {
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
      coverPosition: 50,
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
      ? (scope.snapshotFor(scope.snapshot.databaseId).schema as DatabaseDef)
      : { properties: properties as unknown as PropDef[], views: [] };
    const evaluationKey = scope
      ? `${pageMeta.parentId ?? scope.snapshot.databaseId}\u0000${row.id}\u0000${property.id}`
      : undefined;
    if (scope && evaluationKey && scope.evaluatingFormulaCells.has(evaluationKey)) {
      return { kind: 'error', message: `Formula cycle at “${property.name}”.` };
    }
    if (scope && evaluationKey) scope.evaluatingFormulaCells.add(evaluationKey);
    try {
      const result = formulaResult(
        pageMeta,
        property as unknown as PropDef,
        database,
        scope
          ? (formulaPage, formulaProperty, formulaDatabase, evaluateDependency, documentEvaluation) =>
              createLegacyFormulaContext(
                scope,
                formulaPage,
                formulaProperty,
                formulaDatabase,
                evaluateDependency,
                documentEvaluation,
              )
          : undefined,
      );
      const cellValue =
        property.type === 'relation' && property.fillMode === 'calculated'
          ? result.value === null
            ? []
            : Array.isArray(result.value)
              ? result.value
              : [result.value]
          : result.value;
      return formulaResultCell(cellValue, result.error);
    } finally {
      if (scope && evaluationKey) scope.evaluatingFormulaCells.delete(evaluationKey);
    }
  } catch (caught) {
    return { kind: 'error', message: caught instanceof Error ? caught.message : String(caught) };
  }
}

function createLegacyFormulaContext(
  scope: FormulaEvaluationScope,
  page: PageMeta,
  property: PropDef,
  database: DatabaseDef,
  evaluateDependency: FormulaDependencyEvaluator,
  documentEvaluationContext: DocumentFormulaEvaluationContext,
): FormulaEvaluationContext {
  const databaseId = page.parentId ?? scope.snapshot.databaseId;
  const snapshot = scope.snapshotFor(databaseId);
  const source = property.formula ?? '';
  const relational = createFormulaRelationProjectionContext({
    source,
    bindings: property.formulaBindings ?? [],
    currentPage: page,
    currentDatabase: database,
    currentFormulaProperty: property,
    currentSnapshot: snapshot,
    databasePages: scope.databasePages,
    trackDatabaseTitleLookup: (name) => {
      const folded = name.trim().toLocaleLowerCase();
      scope.databaseTitleDependencies.set(
        folded,
        formulaDatabaseTitleCandidatesSignature(name, scope.databasePages),
      );
    },
    snapshotFor: (targetId) => scope.snapshotFor(targetId),
    readFormulaCell: (targetSnapshot, row, targetProperty) =>
      readFormulaProjectionCell(scope, targetSnapshot, row, targetProperty, evaluateDependency),
  });
  const tableScope = scope.tableProjectionFor(databaseId);
  const localTable = createLegacyTableProjectionContext(
    tableScope,
    database.properties,
    source,
    (row, projectedProperty) => {
      const projectedSnapshot = scope.snapshotFor(tableScope.snapshot.databaseId);
      const projectedRow = projectedSnapshot.rows.find((candidate) => candidate.id === row.id);
      const propertyToRead = projectedSnapshot.schema.properties.find(
        (candidate) => candidate.id === projectedProperty.id,
      );
      if (!projectedRow || !propertyToRead) {
        throw new Error(`Calculated column “${projectedProperty.name}” is unavailable for row “${row.id}”.`);
      }
      return readFormulaProjectionCell(
        scope,
        projectedSnapshot,
        projectedRow,
        propertyToRead,
        (pageToRead, propertyToReadFromPage, databaseToRead) =>
          formulaResult(
            pageToRead,
            propertyToReadFromPage,
            databaseToRead,
            (formulaPage, formulaProperty, formulaDatabase, evaluateDependencyForFormula) =>
              createLegacyFormulaContext(
                scope,
                formulaPage,
                formulaProperty,
                formulaDatabase,
                evaluateDependencyForFormula,
                documentEvaluationContext,
              ),
          ),
      );
    },
  );
  const relationalTables = new WeakSet<object>();
  const asRelationalTable = (value: FormulaRuntimeValue | undefined): FormulaRuntimeValue | undefined => {
    if (isFormulaTableRef(value)) relationalTables.add(value);
    return value;
  };
  return {
    resolveIdentifier(name, span, resolveDefault) {
      const binding = formulaBindingAt(source, property.formulaBindings ?? [], span);
      if (
        binding &&
        (binding.kind === 'control' || binding.kind === 'result' || binding.kind === 'ambiguous')
      ) {
        if (binding.kind !== 'ambiguous') {
          const signature = scope.namedReferenceSignature?.(binding);
          if (signature !== undefined) {
            scope.namedReferenceDependencies.set(namedFormulaBindingKey(binding), { binding, signature });
          }
        }
        const named = scope.resolveNamedReference?.(binding, documentEvaluationContext);
        if (named !== undefined) return named;
      }
      const resolved = relational.resolveIdentifier?.(name, span, resolveDefault);
      if (resolved !== undefined) return asRelationalTable(resolved);
      return localTable.resolveIdentifier?.(name, span, resolveDefault);
    },
    resolveProperty(name, span) {
      const resolved = relational.resolveProperty?.(name, span);
      return resolved !== undefined ? resolved : localTable.resolveProperty?.(name, span);
    },
    resolveRelationProperty(name) {
      return relational.resolveRelationProperty?.(name);
    },
    resolveMember(receiver, name, span, receiverExpression) {
      if (isFormulaTableRef(receiver) && !relationalTables.has(receiver)) {
        const local = localTable.resolveMember?.(receiver, name, span, receiverExpression);
        if (local !== undefined) return local;
      }
      const resolved = relational.resolveMember?.(receiver, name, span, receiverExpression);
      return resolved !== undefined
        ? resolved
        : localTable.resolveMember?.(receiver, name, span, receiverExpression);
    },
    invokeMethod(receiver, name, arguments_, evaluate, span) {
      if (isFormulaTableRef(receiver) && !relationalTables.has(receiver)) {
        const local = localTable.invokeMethod?.(receiver, name, arguments_, evaluate, span);
        if (local !== undefined) return local;
      }
      const resolved = relational.invokeMethod?.(receiver, name, arguments_, evaluate, span);
      return resolved !== undefined
        ? resolved
        : localTable.invokeMethod?.(receiver, name, arguments_, evaluate, span);
    },
    resolveRelationResult(value, relation) {
      return relational.resolveRelationResult?.(value, relation);
    },
  };
}

function readFormulaProjectionCell(
  scope: FormulaEvaluationScope,
  snapshot: FormulaProjectionDatabaseSnapshot,
  row: DataApiRow,
  property: PropDef,
  evaluateDependency: FormulaDependencyEvaluator,
): FormulaRuntimeValue {
  if (isCalculatedProperty(property)) {
    const key = `${snapshot.databaseId}\u0000${row.id}\u0000${property.id}`;
    if (scope.evaluatingFormulaCells.has(key)) {
      throw new Error(`Formula cycle at “${property.name}”.`);
    }
    scope.evaluatingFormulaCells.add(key);
    try {
      const page: PageMeta = {
        id: row.id,
        title: row.title,
        parentId: snapshot.databaseId,
        kind: 'page',
        icon: null,
        cover: null,
        coverPosition: 50,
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
      const database = snapshot.schema as DatabaseDef;
      const result = evaluateDependency(page, property, database);
      if (result.error) throw new Error(result.error);
      return result.value;
    } finally {
      scope.evaluatingFormulaCells.delete(key);
    }
  }
  if (property.type === 'createdTime') return row.createdAt ?? null;
  if (property.type === 'updatedTime') return row.updatedAt ?? null;
  if (!Object.hasOwn(row.properties, property.id)) return null;
  const raw = row.properties[property.id];
  if (raw === null || raw === undefined) return null;
  if (property.type === 'select') {
    if (typeof raw !== 'string') throw new Error(`Select column “${property.name}” has an invalid option.`);
    const option = property.options.find((candidate) => candidate.id === raw);
    if (!option) throw new Error(`Select column “${property.name}” has an unknown option.`);
    return option.name;
  }
  if (property.type === 'multiSelect') {
    const ids = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : null;
    if (!ids) throw new Error(`Multi-select column “${property.name}” has an invalid value.`);
    return ids.map((id) => {
      if (typeof id !== 'string')
        throw new Error(`Multi-select column “${property.name}” has an invalid option.`);
      const option = property.options.find((candidate) => candidate.id === id);
      if (!option) throw new Error(`Multi-select column “${property.name}” has an unknown option.`);
      return option.name;
    });
  }
  return toRuntimeValue(raw);
}

function toRuntimeValue(value: unknown): FormulaRuntimeValue {
  if (Array.isArray(value)) return value.map(toRuntimeValue);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new Error('The property value has an unsupported shape.');
}

function isFormulaTableRef(value: FormulaRuntimeValue | undefined): value is FormulaTableRef {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && value.formulaKind === 'table'
  );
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
