import {
  invokeLocalListMethod,
  parseFormula,
  type Expr,
  type FormulaEvaluationContext,
  type FormulaRowRef,
  type FormulaRuntimeValue,
  type FormulaSpan,
  type FormulaTableRef,
} from './legacyFormula';

export const MAX_TABLE_PROJECTION_ROWS = 2000;

export interface LegacyTableProjectionProperty {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly fillMode?: string;
  readonly options?: readonly { readonly id: string; readonly name: string }[];
}

export interface LegacyTableProjectionRow {
  readonly id: string;
  readonly properties: Readonly<Record<string, unknown>>;
}

export interface LegacyTableProjectionSnapshot {
  readonly databaseId: string;
  readonly rows: readonly LegacyTableProjectionRow[];
}

export type LegacyTableDatabaseTitleResolution =
  | { readonly status: 'resolved'; readonly title: string }
  | { readonly status: 'ambiguous'; readonly title: string; readonly competingDatabaseIds: readonly string[] }
  | { readonly status: 'unavailable' }
  | { readonly status: 'missing' };

export interface LegacyTableDatabasePage {
  readonly id: string;
  readonly title: string;
  readonly kind: string;
}

interface ProjectedColumn {
  readonly values: FormulaRuntimeValue[];
  readonly aggregates: Map<string, ProjectionAggregateResult>;
  readonly filterIdentity?: string;
}

type ProjectedColumnResult =
  | { readonly status: 'ready'; readonly projection: ProjectedColumn }
  | { readonly status: 'error'; readonly message: string };

type ProjectionAggregateResult =
  | { readonly status: 'value'; readonly value: FormulaRuntimeValue }
  | { readonly status: 'error'; readonly message: string };

interface FilteredRows {
  readonly filterIdentity: string;
  readonly rows: readonly LegacyTableProjectionRow[];
  readonly tableReference: FormulaRuntimeValue[];
  readonly filterCalls: Set<string>;
}

type FilteredRowsResult =
  | { readonly status: 'ready'; readonly filteredRows: FilteredRows }
  | { readonly status: 'error'; readonly message: string };

interface ApprovedTableProjectionSpans {
  readonly roots: ReadonlyMap<string, 'member' | 'string-index' | 'dynamic-index'>;
  readonly columns: ReadonlySet<string>;
  readonly rootByColumn: ReadonlyMap<string, string>;
  readonly filterCalls: ReadonlyMap<string, ApprovedTableFilter>;
  readonly filteredColumns: ReadonlyMap<string, string>;
}

type ApprovedTableFilter =
  | {
      readonly predicateName: string;
      readonly propertyColumnSpan: string;
      readonly operator: 'checked';
    }
  | {
      readonly predicateName: string;
      readonly propertyColumnSpan: string;
      readonly operator: 'equals';
      readonly literal: string;
    };

type ApprovedTableFilterPredicate =
  | { readonly predicateName: string; readonly operator: 'checked' }
  | { readonly predicateName: string; readonly operator: 'equals'; readonly literal: string };

/**
 * Per-snapshot, volatile caches for the bounded projection language. The source snapshot is
 * immutable; callers create a new scope whenever the provider publishes a new snapshot.
 */
export interface LegacyTableProjectionScope {
  readonly snapshot: LegacyTableProjectionSnapshot;
  readonly databaseTitle: LegacyTableDatabaseTitleResolution;
  readonly columns: Map<string, ProjectedColumnResult>;
  readonly filteredRows: Map<string, FilteredRowsResult>;
  readonly filteredColumns: Map<string, ProjectedColumnResult>;
  readonly projectedArrays: WeakMap<FormulaRuntimeValue[], ProjectedColumn>;
  readonly filteredRowArrays: WeakMap<FormulaRuntimeValue[], FilteredRows>;
  readonly approvedProjectionSpans: Map<string, ApprovedTableProjectionSpans>;
  readonly evaluatingCells: Set<string>;
}

export type LegacyCalculatedValueReader = (
  row: LegacyTableProjectionRow,
  property: LegacyTableProjectionProperty,
) => FormulaRuntimeValue;

export function resolveLegacyTableDatabaseTitle(
  databaseId: string,
  pages: readonly LegacyTableDatabasePage[],
): LegacyTableDatabaseTitleResolution {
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

export function createLegacyTableProjectionScope(
  snapshot: LegacyTableProjectionSnapshot,
  databaseTitle: LegacyTableDatabaseTitleResolution,
): LegacyTableProjectionScope {
  return {
    snapshot,
    databaseTitle,
    columns: new Map(),
    filteredRows: new Map(),
    filteredColumns: new Map(),
    projectedArrays: new WeakMap(),
    filteredRowArrays: new WeakMap(),
    approvedProjectionSpans: new Map(),
    evaluatingCells: new Set(),
  };
}

/** Cheap structural gate used before asking the host to materialize a guarded snapshot. */
export function formulaMayProjectLegacyTable(
  source: string,
  databaseTitle: LegacyTableDatabaseTitleResolution,
): boolean {
  if (databaseTitle.status !== 'resolved' && databaseTitle.status !== 'ambiguous') return false;
  const scratchScope = createLegacyTableProjectionScope({ databaseId: '', rows: [] }, databaseTitle);
  const approved = approvedTableProjectionSpans(source, scratchScope);
  if (approved.roots.size === 0) return false;

  let expression: Expr;
  try {
    expression = parseFormula(source);
  } catch {
    return false;
  }
  const wanted = databaseTitle.title.trim().toLocaleLowerCase();
  const visit = (node: Expr): boolean => {
    if (node.kind === 'identifier') {
      return approved.roots.has(spanKey(node)) && node.name.trim().toLocaleLowerCase() === wanted;
    }
    if (node.kind === 'call') {
      return (
        (node.callee.kind !== 'identifier' && visit(node.callee)) ||
        node.args.some(visit)
      );
    }
    if (node.kind === 'member') return visit(node.object);
    if (node.kind === 'list') return node.items.some(visit);
    if (node.kind === 'unary') return visit(node.arg);
    if (node.kind === 'binary') return visit(node.left) || visit(node.right);
    return false;
  };
  return visit(expression);
}

/** Build the only legacy-engine hooks that can see the mounted table snapshot. */
export function createLegacyTableProjectionContext(
  scope: LegacyTableProjectionScope,
  properties: readonly LegacyTableProjectionProperty[],
  source: string,
  readCalculatedValue?: LegacyCalculatedValueReader,
): FormulaEvaluationContext {
  const spans = approvedTableProjectionSpans(source, scope);
  const shadowedProjectionRoots = new Set<string>();

  return {
    resolveIdentifier(name, span, resolveDefault) {
      const rootKey = spanKey(span);
      const rootKind = spans.roots.get(rootKey);
      if (!rootKind) return undefined;

      const localProperty = properties.find(
        (candidate) => candidate.name.trim().toLocaleLowerCase() === name.trim().toLocaleLowerCase(),
      );
      if (localProperty) {
        const value = resolveDefault?.();
        if (formulaDatabaseTitleMatches(name, scope)) {
          if (rootKind === 'member') shadowedProjectionRoots.add(rootKey);
          if (rootKind === 'string-index' && !Array.isArray(value)) {
            throw new Error(
              `Table projection “${name}” is ambiguous because a current-database property has the same name as the table.`,
            );
          }
        }
        return value;
      }
      return resolveTableIdentifier(name, scope) ?? undefined;
    },

    resolveMember(receiver, name, span) {
      if (isTableReference(receiver)) {
        if (receiver.databaseId !== scope.snapshot.databaseId) {
          throw new Error('Only the mounted database can be used for table projections.');
        }
        if (!spans.columns.has(spanKey(span))) {
          throw new Error(
            'Use table column projections directly with Sum, Average, Avg, Min, Max, or Count.',
          );
        }
        const property = resolveProjectedProperty(properties, name);
        if (property.type !== 'number') {
          throw new Error(
            `Table projections only support manual number columns; “${name}” is ${property.type}.`,
          );
        }
        return projectedColumn(scope, property, readCalculatedValue);
      }

      if (Array.isArray(receiver)) {
        const filtered = scope.filteredRowArrays.get(receiver);
        if (filtered) {
          const filterCall = spans.filteredColumns.get(spanKey(span));
          if (!filterCall || !filtered.filterCalls.has(filterCall)) {
            throw new Error('Filtered table rows only support a direct numeric-column Sum() projection.');
          }
          const property = resolveProjectedProperty(properties, name);
          if (property.type !== 'number') {
            throw new Error(
              `Table projections only support manual number columns; “${name}” is ${property.type}.`,
            );
          }
          return projectedFilteredColumn(scope, filtered, property, readCalculatedValue);
        }
      }

      const rootKey = spans.rootByColumn.get(spanKey(span));
      if (rootKey && shadowedProjectionRoots.has(rootKey)) {
        throw new Error(
          `Table projection “${name}” is ambiguous because a current-database property has the same name as the table.`,
        );
      }
      return undefined;
    },

    invokeMethod(receiver, name, arguments_, evaluateArgument, span) {
      if (Array.isArray(receiver)) {
        const projection = scope.projectedArrays.get(receiver);
        if (projection) return aggregateProjection(projection, name, arguments_.length);
      }

      if (isTableReference(receiver)) {
        if (name.toLowerCase() !== 'filter') {
          throw new Error(
            'Tables only support a direct CurrentValue filter followed by a numeric-column Sum() projection.',
          );
        }
        const filter = spans.filterCalls.get(spanKey(span));
        if (!filter || receiver.databaseId !== scope.snapshot.databaseId) {
          throw new Error(
            'Table filters only support a direct CurrentValue checkbox or text-equality projection.',
          );
        }
        if (arguments_.length !== 1) throw new Error('Filter() takes exactly one CurrentValue predicate.');
        return filteredTableRows(
          scope,
          properties,
          filter,
          spanKey(span),
          arguments_[0]!,
          evaluateArgument,
          readCalculatedValue,
        );
      }
      return undefined;
    },
  };
}

function isTableReference(value: FormulaRuntimeValue): value is FormulaTableRef {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && value.formulaKind === 'table';
}

function resolveTableIdentifier(
  name: string,
  scope: LegacyTableProjectionScope,
): FormulaRuntimeValue | null {
  const foldedName = name.trim().toLocaleLowerCase();
  const resolution = scope.databaseTitle;
  if (resolution.status === 'ambiguous' && resolution.title.toLocaleLowerCase() === foldedName) {
    throw new Error(
      `Table name “${name}” is ambiguous in this workspace; the formula can only project the mounted database.`,
    );
  }
  if (resolution.status === 'resolved' && resolution.title.toLocaleLowerCase() === foldedName) {
    return { formulaKind: 'table', databaseId: scope.snapshot.databaseId };
  }
  return null;
}

function formulaDatabaseTitleMatches(name: string, scope: LegacyTableProjectionScope): boolean {
  const resolution = scope.databaseTitle;
  if (resolution.status !== 'resolved' && resolution.status !== 'ambiguous') return false;
  return resolution.title.trim().toLocaleLowerCase() === name.trim().toLocaleLowerCase();
}

function resolveProjectedProperty(
  properties: readonly LegacyTableProjectionProperty[],
  name: string,
): LegacyTableProjectionProperty {
  const matches = properties.filter(
    (candidate) => candidate.name.trim().toLocaleLowerCase() === name.trim().toLocaleLowerCase(),
  );
  if (matches.length > 1) throw new Error(`Column name “${name}” is ambiguous in the mounted database.`);
  if (matches.length === 0) throw new Error(`There is no column called “${name}” in the mounted database.`);
  return matches[0]!;
}

function projectedColumn(
  scope: LegacyTableProjectionScope,
  property: LegacyTableProjectionProperty,
  readCalculatedValue?: LegacyCalculatedValueReader,
): FormulaRuntimeValue[] {
  const cached = scope.columns.get(property.id);
  if (cached?.status === 'error') throw new Error(cached.message);
  if (cached?.status === 'ready') return cached.projection.values;
  if (scope.snapshot.rows.length > MAX_TABLE_PROJECTION_ROWS) {
    const message = `Table projections are limited to ${MAX_TABLE_PROJECTION_ROWS} rows.`;
    scope.columns.set(property.id, { status: 'error', message });
    throw new Error(message);
  }

  const values: FormulaRuntimeValue[] = [];
  try {
    for (const row of scope.snapshot.rows) {
      values.push(readProjectedValue(scope, row, property, readCalculatedValue));
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    scope.columns.set(property.id, { status: 'error', message });
    throw new Error(message, { cause: error });
  }
  const projection: ProjectedColumn = { values, aggregates: new Map() };
  scope.columns.set(property.id, { status: 'ready', projection });
  scope.projectedArrays.set(values, projection);
  return values;
}

function filteredTableRows(
  scope: LegacyTableProjectionScope,
  properties: readonly LegacyTableProjectionProperty[],
  filter: ApprovedTableFilter,
  filterCallKey: string,
  predicate: Expr,
  evaluate: (expression: Expr, currentValue?: FormulaRuntimeValue) => FormulaRuntimeValue,
  readCalculatedValue?: LegacyCalculatedValueReader,
): FormulaRuntimeValue[] {
  const currentValueExpression = filterCurrentValueExpression(predicate, filter);
  if (!currentValueExpression || currentValueExpression.kind !== 'identifier') {
    throw new Error('Filter() needs a direct CurrentValue checkbox or text-equality predicate.');
  }
  const currentValueSentinel: FormulaRowRef = {
    formulaKind: 'row',
    id: 'table-filter-current-value-sentinel',
    databaseId: scope.snapshot.databaseId,
  };
  if (evaluate(currentValueExpression, currentValueSentinel) !== currentValueSentinel) {
    throw new Error('Filter() cannot use an alias that shadows the built-in CurrentValue.');
  }

  const predicateProperty = resolveProjectedProperty(properties, filter.predicateName);
  if (filter.operator === 'checked' && predicateProperty.type !== 'checkbox') {
    throw new Error(
      `Table filters only support manual checkbox columns for direct predicates; “${filter.predicateName}” is ${predicateProperty.type}.`,
    );
  }
  if (
    filter.operator === 'equals' &&
    predicateProperty.type !== 'text' &&
    predicateProperty.type !== 'select'
  ) {
    throw new Error(
      `Table text filters only support manual text or select columns; “${filter.predicateName}” is ${predicateProperty.type}.`,
    );
  }

  const filterIdentity = tableFilterIdentity(predicateProperty, filter);
  const cached = scope.filteredRows.get(filterIdentity);
  if (cached?.status === 'error') throw new Error(cached.message);
  if (cached?.status === 'ready') {
    cached.filteredRows.filterCalls.add(filterCallKey);
    return cached.filteredRows.tableReference;
  }
  if (scope.snapshot.rows.length > MAX_TABLE_PROJECTION_ROWS) {
    const message = `Table filters are limited to ${MAX_TABLE_PROJECTION_ROWS} rows.`;
    scope.filteredRows.set(filterIdentity, { status: 'error', message });
    throw new Error(message);
  }

  const rows: LegacyTableProjectionRow[] = [];
  const optionNamesById =
    filter.operator === 'equals' && predicateProperty.type === 'select'
      ? new Map<string, string | null>()
      : null;
  if (optionNamesById) {
    for (const option of predicateProperty.options ?? []) {
      const existingName = optionNamesById.get(option.id);
      if (existingName === undefined) optionNamesById.set(option.id, option.name);
      else if (existingName !== null && existingName !== option.name) optionNamesById.set(option.id, null);
    }
  }

  try {
    for (const row of scope.snapshot.rows) {
      const rowProperties = row.properties;
      if (filter.operator === 'checked') {
        if (predicateProperty.fillMode !== 'calculated' && !Object.hasOwn(rowProperties, predicateProperty.id)) {
          throw new Error(`Filter predicate “${filter.predicateName}” is missing for row “${row.id}”.`);
        }
        const value = readProjectedValue(scope, row, predicateProperty, readCalculatedValue);
        if (typeof value !== 'boolean') {
          throw new Error(
            `Filter predicate “${filter.predicateName}” must be a non-null boolean for row “${row.id}”.`,
          );
        }
        if (value) rows.push(row);
        continue;
      }

      if (predicateProperty.fillMode !== 'calculated' && !Object.hasOwn(rowProperties, predicateProperty.id))
        continue;
      const value = readProjectedValue(scope, row, predicateProperty, readCalculatedValue);
      if (value === null) continue;
      if (typeof value !== 'string') {
        throw new Error(`Filter predicate “${filter.predicateName}” must contain text for row “${row.id}”.`);
      }
      const comparable = optionNamesById ? optionNamesById.get(value) : value;
      if (optionNamesById) {
        if (comparable === undefined) {
          throw new Error(
            `Filter predicate “${filter.predicateName}” has an unknown select option for row “${row.id}”.`,
          );
        }
        if (comparable === null) {
          throw new Error(
            `Filter predicate “${filter.predicateName}” has conflicting labels for select option ID “${value}” in row “${row.id}”.`,
          );
        }
      }
      if (comparable === filter.literal) rows.push(row);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    scope.filteredRows.set(filterIdentity, { status: 'error', message });
    throw new Error(message, { cause: error });
  }

  const filteredRows: FilteredRows = {
    filterIdentity,
    rows,
    tableReference: new Array<FormulaRuntimeValue>(rows.length).fill(null),
    filterCalls: new Set([filterCallKey]),
  };
  scope.filteredRows.set(filterIdentity, { status: 'ready', filteredRows });
  scope.filteredRowArrays.set(filteredRows.tableReference, filteredRows);
  return filteredRows.tableReference;
}

function filterCurrentValueExpression(predicate: Expr, filter: ApprovedTableFilter): Expr | null {
  if (filter.operator === 'checked') {
    if (
      predicate.kind !== 'member' ||
      predicate.object.kind !== 'identifier' ||
      predicate.object.name.toLowerCase() !== 'currentvalue'
    ) {
      return null;
    }
    return predicate.object;
  }

  if (
    predicate.kind !== 'binary' ||
    predicate.op !== '==' ||
    predicate.left.kind !== 'member' ||
    predicate.left.object.kind !== 'identifier' ||
    predicate.left.object.name.toLowerCase() !== 'currentvalue' ||
    predicate.right.kind !== 'literal' ||
    typeof predicate.right.value !== 'string' ||
    predicate.right.value !== filter.literal
  ) {
    return null;
  }
  return predicate.left.object;
}

function tableFilterIdentity(property: LegacyTableProjectionProperty, filter: ApprovedTableFilter): string {
  return JSON.stringify([
    property.id,
    property.type,
    filter.operator,
    filter.operator === 'equals' ? filter.literal : null,
  ]);
}

function projectedFilteredColumn(
  scope: LegacyTableProjectionScope,
  filteredRows: FilteredRows,
  property: LegacyTableProjectionProperty,
  readCalculatedValue?: LegacyCalculatedValueReader,
): FormulaRuntimeValue[] {
  const cacheKey = `${filteredRows.filterIdentity}\u0000${property.id}`;
  const cached = scope.filteredColumns.get(cacheKey);
  if (cached?.status === 'error') throw new Error(cached.message);
  if (cached?.status === 'ready') return cached.projection.values;
  if (scope.snapshot.rows.length > MAX_TABLE_PROJECTION_ROWS) {
    const message = `Table filters are limited to ${MAX_TABLE_PROJECTION_ROWS} rows.`;
    scope.filteredColumns.set(cacheKey, { status: 'error', message });
    throw new Error(message);
  }

  const values: FormulaRuntimeValue[] = [];
  try {
    for (const row of filteredRows.rows) {
      values.push(readProjectedValue(scope, row, property, readCalculatedValue));
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    scope.filteredColumns.set(cacheKey, { status: 'error', message });
    throw new Error(message, { cause: error });
  }

  const projection: ProjectedColumn = {
    values,
    aggregates: new Map(),
    filterIdentity: filteredRows.filterIdentity,
  };
  scope.filteredColumns.set(cacheKey, { status: 'ready', projection });
  scope.projectedArrays.set(values, projection);
  return values;
}

function readProjectedValue(
  scope: LegacyTableProjectionScope,
  row: LegacyTableProjectionRow,
  property: LegacyTableProjectionProperty,
  readCalculatedValue?: LegacyCalculatedValueReader,
): FormulaRuntimeValue {
  if (property.fillMode !== 'calculated') {
    return Object.hasOwn(row.properties, property.id) ? toRuntimeValue(row.properties[property.id]) : null;
  }
  if (!readCalculatedValue) {
    throw new Error(`Calculated column “${property.name}” cannot be evaluated in this table projection.`);
  }
  const key = `${scope.snapshot.databaseId}\u0000${row.id}\u0000${property.id}`;
  if (scope.evaluatingCells.has(key)) throw new Error(`Formula cycle at “${property.name}”.`);
  scope.evaluatingCells.add(key);
  try {
    return readCalculatedValue(row, property);
  } finally {
    scope.evaluatingCells.delete(key);
  }
}

function aggregateProjection(
  projection: ProjectedColumn,
  name: string,
  argumentCount: number,
): FormulaRuntimeValue {
  const method = name.toLocaleLowerCase();
  if (!['sum', 'average', 'avg', 'min', 'max', 'count'].includes(method)) {
    throw new Error(
      `${name}() is not available for table columns; use Sum, Average, Avg, Min, Max, or Count.`,
    );
  }
  if (projection.filterIdentity && method !== 'sum') {
    throw new Error('Filtered table projections only support Sum().');
  }
  if (argumentCount !== 0) throw new Error(`${name}() takes no arguments.`);
  const cached = projection.aggregates.get(method);
  if (cached?.status === 'error') throw new Error(cached.message);
  if (cached?.status === 'value') return cached.value;
  try {
    const value = invokeLocalListMethod(projection.values, name, 0);
    projection.aggregates.set(method, { status: 'value', value });
    return value;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    projection.aggregates.set(method, { status: 'error', message });
    throw new Error(message, { cause: error });
  }
}

function approvedTableProjectionSpans(
  source: string,
  scope: LegacyTableProjectionScope,
): ApprovedTableProjectionSpans {
  const cached = scope.approvedProjectionSpans.get(source);
  if (cached) return cached;
  const roots = new Map<string, 'member' | 'string-index' | 'dynamic-index'>();
  const columns = new Set<string>();
  const rootByColumn = new Map<string, string>();
  const filterCalls = new Map<string, ApprovedTableFilter>();
  const filteredColumns = new Map<string, string>();
  let expression: Expr | null = null;
  try {
    expression = parseFormula(source);
  } catch {
    // The runtime parser provides the syntax diagnostic for invalid expressions.
  }

  if (expression) {
    const addProjectionSpans = (
      root: Expr,
      column: FormulaSpan,
      kind: 'member' | 'string-index' | 'dynamic-index',
    ) => {
      const columnKey = spanKey(column);
      columns.add(columnKey);
      if (root.kind === 'identifier') {
        const rootKey = spanKey(root);
        roots.set(rootKey, kind);
        rootByColumn.set(columnKey, rootKey);
      }
    };

    const addColumnReceiver = (candidate: Expr, aggregateMethod: string) => {
      if (candidate.kind === 'member') {
        const propertyColumnSpan = { start: candidate.nameStart, end: candidate.nameEnd };
        if (candidate.object.kind === 'identifier') {
          addProjectionSpans(candidate.object, propertyColumnSpan, 'member');
          return;
        }
        const filterCall = candidate.object;
        if (
          filterCall.kind !== 'call' ||
          filterCall.callee.kind !== 'member' ||
          filterCall.callee.name.toLowerCase() !== 'filter' ||
          filterCall.callee.object.kind !== 'identifier'
        ) {
          return;
        }
        const rootKey = spanKey(filterCall.callee.object);
        roots.set(rootKey, 'member');
        if (aggregateMethod.toLowerCase() !== 'sum' || filterCall.args.length !== 1) return;
        const predicate = filterCall.args[0]!;
        const approvedPredicate = approvedTableFilterPredicate(predicate);
        if (!approvedPredicate) return;
        const filterCallKey = spanKey(filterCall.callee);
        filterCalls.set(filterCallKey, { ...approvedPredicate, propertyColumnSpan: spanKey(propertyColumnSpan) });
        filteredColumns.set(spanKey(propertyColumnSpan), filterCallKey);
        columns.add(spanKey(propertyColumnSpan));
        rootByColumn.set(spanKey(propertyColumnSpan), rootKey);
      } else if (
        candidate.kind === 'call' &&
        candidate.callee.kind === 'identifier' &&
        candidate.callee.name.toLowerCase() === '__index' &&
        candidate.args[1]
      ) {
        const key = candidate.args[1];
        if (key.kind === 'literal' && typeof key.value === 'number') return;
        if (key.kind === 'literal' && typeof key.value !== 'string') return;
        if (candidate.args[0]) {
          addProjectionSpans(
            candidate.args[0],
            key,
            key.kind === 'literal' ? 'string-index' : 'dynamic-index',
          );
        }
      }
    };

    const visit = (node: Expr): void => {
      if (node.kind === 'call') {
        if (
          node.callee.kind === 'member' &&
          ['sum', 'average', 'avg', 'min', 'max', 'count'].includes(node.callee.name.toLowerCase())
        ) {
          addColumnReceiver(node.callee.object, node.callee.name);
        }
        if (node.callee.kind === 'member') visit(node.callee.object);
        else if (node.callee.kind !== 'identifier') visit(node.callee);
        for (const argument of node.args) visit(argument);
        return;
      }
      if (node.kind === 'member') {
        visit(node.object);
        return;
      }
      if (node.kind === 'binary') {
        visit(node.left);
        visit(node.right);
        return;
      }
      if (node.kind === 'unary') {
        visit(node.arg);
        return;
      }
      if (node.kind === 'list') for (const item of node.items) visit(item);
    };
    visit(expression);
  }

  const approved = { roots, columns, rootByColumn, filterCalls, filteredColumns };
  scope.approvedProjectionSpans.set(source, approved);
  return approved;
}

function spanKey(span: FormulaSpan): string {
  return `${span.start}:${span.end}`;
}

function approvedTableFilterPredicate(predicate: Expr): ApprovedTableFilterPredicate | null {
  if (
    predicate.kind === 'member' &&
    predicate.object.kind === 'identifier' &&
    predicate.object.name.toLowerCase() === 'currentvalue'
  ) {
    return { predicateName: predicate.name, operator: 'checked' };
  }
  if (
    predicate.kind === 'binary' &&
    predicate.op === '==' &&
    predicate.left.kind === 'member' &&
    predicate.left.object.kind === 'identifier' &&
    predicate.left.object.name.toLowerCase() === 'currentvalue' &&
    predicate.right.kind === 'literal' &&
    typeof predicate.right.value === 'string'
  ) {
    return {
      predicateName: predicate.left.name,
      operator: 'equals',
      literal: predicate.right.value,
    };
  }
  return null;
}

function toRuntimeValue(value: unknown): FormulaRuntimeValue {
  if (Array.isArray(value)) return value.map((item) => toRuntimeValue(item));
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return value;
  throw new Error('The property value has an unsupported shape.');
}
