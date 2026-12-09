import { invokeLocalListMethod } from '../../core/legacyFormula';
import type {
  Expr,
  FormulaEvaluationContext,
  FormulaRowList,
  FormulaRowRef,
  FormulaRuntimeValue,
  FormulaSpan,
  FormulaTableRef,
} from '../../core/legacyFormula';
import { formulaBindingsMatchSyntaxRoles } from '../../core/namedReferenceNetwork';
import { displayTitle, isCalculatedProperty } from '../../core/model';
import type { DatabaseDef, FormulaReferenceBinding, PageMeta, PropDef } from '../../core/model';
import type { DataApiRow } from '../plugins/dataApi';

export const MAX_FORMULA_PROJECTION_ROWS = 2000;

export interface FormulaProjectionDatabaseSnapshot {
  readonly databaseId: string;
  readonly schema: DatabaseDef;
  readonly rows: readonly DataApiRow[];
}

export type FormulaProjectionSnapshotResult =
  | { readonly status: 'ready'; readonly snapshot: FormulaProjectionDatabaseSnapshot }
  | { readonly status: 'unavailable'; readonly message: string };

export interface FormulaProjectionDatabasePage {
  readonly id: string;
  readonly title: string;
  readonly kind: string;
}

export interface FormulaRelationProjectionOptions {
  readonly source: string;
  readonly bindings: readonly FormulaReferenceBinding[];
  readonly currentPage: PageMeta;
  readonly currentDatabase: DatabaseDef;
  readonly currentFormulaProperty?: Pick<PropDef, 'type' | 'fillMode'>;
  readonly currentSnapshot: FormulaProjectionDatabaseSnapshot;
  readonly databasePages: readonly FormulaProjectionDatabasePage[];
  /** Records title searches, including searches with no matching database. */
  readonly trackDatabaseTitleLookup?: (name: string) => void;
  readonly snapshotFor: (databaseId: string) => FormulaProjectionDatabaseSnapshot;
  readonly readFormulaCell: (
    snapshot: FormulaProjectionDatabaseSnapshot,
    row: DataApiRow,
    property: PropDef,
  ) => FormulaRuntimeValue;
}

interface FormulaProjectionColumn {
  readonly databaseId: string;
  readonly property: PropDef;
  readonly filtered: boolean;
}

interface FormulaProjectionSnapshotIndex {
  readonly rowsById: ReadonlyMap<string, DataApiRow>;
  readonly rowsByTitle: ReadonlyMap<string, readonly DataApiRow[]>;
}

/**
 * Resolve data-only relation and named-table references for the legacy formula runtime.
 * The caller supplies immutable, protected-scope snapshots; this context has no write hooks.
 */
export function createFormulaRelationProjectionContext(
  options: FormulaRelationProjectionOptions,
): FormulaEvaluationContext {
  const projectedColumns = new WeakMap<FormulaRuntimeValue[], FormulaProjectionColumn>();
  const snapshotIndexes = new Map<string, FormulaProjectionSnapshotIndex>();
  const bindingAt = (span: FormulaSpan): FormulaReferenceBinding | undefined =>
    options.bindings.find(
      (binding) =>
        formulaBindingsMatchSyntaxRoles(options.source, [binding]) &&
        binding.start === span.start &&
        binding.end === span.end &&
        options.source.slice(binding.start, binding.end) === binding.source,
    );

  const snapshotFor = (databaseId: string): FormulaProjectionDatabaseSnapshot => {
    if (databaseId === options.currentSnapshot.databaseId) return options.currentSnapshot;
    const snapshot = options.snapshotFor(databaseId);
    if (snapshot.databaseId !== databaseId) throw new Error(`Database “${databaseId}” is unavailable.`);
    return snapshot;
  };

  const indexFor = (snapshot: FormulaProjectionDatabaseSnapshot): FormulaProjectionSnapshotIndex => {
    const existing = snapshotIndexes.get(snapshot.databaseId);
    if (existing) return existing;
    if (snapshot.rows.length > MAX_FORMULA_PROJECTION_ROWS) {
      throw new Error(`Table scans are limited to ${MAX_FORMULA_PROJECTION_ROWS} rows.`);
    }
    const rowsById = new Map<string, DataApiRow>();
    const rowsByTitle = new Map<string, DataApiRow[]>();
    for (const row of snapshot.rows) {
      rowsById.set(row.id, row);
      const title = row.title.trim().toLocaleLowerCase();
      const rows = rowsByTitle.get(title) ?? [];
      rows.push(row);
      rowsByTitle.set(title, rows);
    }
    const index = { rowsById, rowsByTitle };
    snapshotIndexes.set(snapshot.databaseId, index);
    return index;
  };

  const databaseByName = (name: string): FormulaProjectionDatabasePage[] => {
    options.trackDatabaseTitleLookup?.(name);
    const folded = name.trim().toLocaleLowerCase();
    return options.databasePages.filter(
      (page) => page.kind === 'database' && page.title.trim().toLocaleLowerCase() === folded,
    );
  };

  const bindingTargetError = (binding: FormulaReferenceBinding, expected: 'database' | 'property'): Error => {
    if (binding.kind === 'control' || binding.kind === 'result' || binding.kind === 'ambiguous') {
      return new Error(`Formula binding “${binding.source}” needs the protected controls/results resolver.`);
    }
    return new Error(
      `Bound ${expected === 'database' ? 'table' : 'column'} “${binding.source}” has the wrong target kind.`,
    );
  };

  const resolveTableId = (name: string, span: FormulaSpan): string | null => {
    const binding = bindingAt(span);
    if (binding) {
      if (binding.kind !== 'database') throw bindingTargetError(binding, 'database');
      try {
        snapshotFor(binding.databaseId);
      } catch (error) {
        throw new Error(`Bound table “${binding.source}” is unavailable: ${errorMessage(error)}`, {
          cause: error,
        });
      }
      return binding.databaseId;
    }
    const matches = databaseByName(name);
    if (matches.length > 1) throw new Error(`Table name “${name}” is ambiguous in this workspace.`);
    if (matches.length === 0) return null;
    const databaseId = matches[0]!.id;
    if (databaseId === options.currentSnapshot.databaseId) return null;
    return databaseId;
  };

  const resolveProperty = (
    snapshot: FormulaProjectionDatabaseSnapshot,
    name: string,
    span: FormulaSpan,
  ): PropDef => {
    const binding = bindingAt(span);
    if (binding) {
      if (binding.kind !== 'property') throw bindingTargetError(binding, 'property');
      if (binding.databaseId !== snapshot.databaseId) {
        throw new Error(`Bound column “${binding.source}” belongs to a different table.`);
      }
      const matches = snapshot.schema.properties.filter((candidate) => candidate.id === binding.propertyId);
      if (matches.length === 0) throw new Error(`Bound column “${binding.source}” no longer exists.`);
      if (matches.length > 1)
        throw new Error(`Bound column ID for “${binding.source}” is ambiguous in this table.`);
      return matches[0]!;
    }
    const matches = snapshot.schema.properties.filter(
      (candidate) => candidate.name.trim().toLocaleLowerCase() === name.trim().toLocaleLowerCase(),
    );
    if (matches.length > 1) throw new Error(`Column name “${name}” is ambiguous in this table.`);
    if (matches.length === 0) throw new Error(`There is no column called “${name}” in this table.`);
    return matches[0]!;
  };

  const rowByRef = (
    reference: FormulaRowRef,
  ): { snapshot: FormulaProjectionDatabaseSnapshot; row: DataApiRow } => {
    const snapshot = snapshotFor(reference.databaseId);
    const row = indexFor(snapshot).rowsById.get(reference.id);
    if (!row)
      throw new Error(`Related row “${reference.id}” is unavailable in table “${reference.databaseId}”.`);
    return { snapshot, row };
  };

  const referencesForValue = (
    name: string,
    targetDatabaseId: string | undefined,
    relationLimit: PropDef['relationLimit'],
    raw: unknown,
    stringReferences: 'titles' | 'ids',
  ): FormulaRowRef[] => {
    if (!targetDatabaseId) throw new Error(`Relation “${name}” has no target table.`);
    const targetSnapshot = snapshotFor(targetDatabaseId);
    const index = indexFor(targetSnapshot);
    let references: FormulaRowRef[];
    if (isFormulaRowRef(raw)) {
      references = [raw];
    } else if (isFormulaRowList(raw)) {
      if (raw.databaseId !== targetDatabaseId) {
        throw new Error(`Relation “${name}” points to a row in a different table.`);
      }
      references = [...raw.rows];
    } else if (Array.isArray(raw) && raw.every(isFormulaRowRef)) {
      references = [...raw];
    } else {
      const ids =
        raw === null || raw === undefined || raw === ''
          ? []
          : Array.isArray(raw)
            ? raw
            : typeof raw === 'string'
              ? [raw]
              : null;
      if (!ids || ids.some((id) => typeof id !== 'string' || !id.trim())) {
        throw new Error(`Relation “${name}” has an invalid row reference.`);
      }
      if (ids.length > MAX_FORMULA_PROJECTION_ROWS) {
        throw new Error(
          `Relation “${name}” exceeds the ${MAX_FORMULA_PROJECTION_ROWS}-row projection limit.`,
        );
      }
      references = ids.map((id) => {
        const trimmed = id.trim();
        if (stringReferences === 'titles') {
          const matchingRows = index.rowsByTitle.get(trimmed.toLocaleLowerCase()) ?? [];
          if (matchingRows.length > 1) {
            throw new Error(`Relation “${name}” points to an ambiguous row title: “${id}”.`);
          }
          const titledRow = matchingRows[0];
          if (!titledRow) throw new Error(`Relation “${name}” points to an unavailable row: “${id}”.`);
          return { formulaKind: 'row', id: titledRow.id, databaseId: targetDatabaseId };
        }
        const byId = index.rowsById.get(trimmed);
        if (!byId) {
          throw new Error(`Relation “${name}” points to an unavailable row ID: “${id}”.`);
        }
        return { formulaKind: 'row', id: byId.id, databaseId: targetDatabaseId };
      });
    }
    if (references.length > MAX_FORMULA_PROJECTION_ROWS) {
      throw new Error(`Relation “${name}” exceeds the ${MAX_FORMULA_PROJECTION_ROWS}-row projection limit.`);
    }
    if (relationLimit === 'single' && references.length > 1) {
      throw new Error(`Relation “${name}” allows one related row.`);
    }
    for (const reference of references) {
      if (reference.databaseId !== targetDatabaseId) {
        throw new Error(`Relation “${name}” points to a row in a different table.`);
      }
      if (!index.rowsById.has(reference.id)) {
        throw new Error(`Related row “${reference.id}” is unavailable in table “${targetDatabaseId}”.`);
      }
    }
    return references;
  };

  const rowReferences = (
    snapshot: FormulaProjectionDatabaseSnapshot,
    property: PropDef,
    row: DataApiRow,
  ): FormulaRuntimeValue => {
    const raw = isCalculatedProperty(property)
      ? options.readFormulaCell(snapshot, row, property)
      : row.properties[property.id];
    const references = referencesForValue(
      property.name,
      property.relation,
      property.relationLimit,
      raw,
      isCalculatedProperty(property) ? 'ids' : 'titles',
    );
    const targetDatabaseId = property.relation;
    if (!targetDatabaseId) throw new Error(`Relation “${property.name}” has no target table.`);
    return property.relationLimit === 'single'
      ? (references[0] ?? null)
      : { formulaKind: 'rows', databaseId: targetDatabaseId, rows: references };
  };

  const isCalculatedRelationFormula =
    options.currentFormulaProperty?.type === 'relation' &&
    options.currentFormulaProperty.fillMode === 'calculated';
  const currentRow = (): DataApiRow => ({
    id: options.currentPage.id,
    title: displayTitle(options.currentPage),
    createdAt: options.currentPage.createdAt,
    updatedAt: options.currentPage.updatedAt,
    properties: options.currentPage.properties as DataApiRow['properties'],
  });
  const currentRelationReference = (property: PropDef): FormulaRuntimeValue | undefined =>
    isCalculatedRelationFormula && property.type === 'relation'
      ? rowReferences(options.currentSnapshot, property, currentRow())
      : undefined;

  const readRowProperty = (
    reference: FormulaRowRef,
    name: string,
    span: FormulaSpan,
  ): FormulaRuntimeValue => {
    const { snapshot, row } = rowByRef(reference);
    const foldedName = name.trim().toLocaleLowerCase();
    const hasBinding = bindingAt(span) !== undefined;
    const hasNamedColumn = snapshot.schema.properties.some(
      (property) => property.name.trim().toLocaleLowerCase() === foldedName,
    );
    if (!hasBinding && !hasNamedColumn) {
      if (foldedName === 'title' || foldedName === 'name') return row.title;
      if (foldedName === 'created') return row.createdAt ?? null;
      if (foldedName === 'updated' || foldedName === 'edited') return row.updatedAt ?? null;
    }
    const property = resolveProperty(snapshot, name, span);
    if (property.type === 'relation') return rowReferences(snapshot, property, row);
    return options.readFormulaCell(snapshot, row, property);
  };

  const staticMemberAccess = (
    expression: Expr | undefined,
  ): { readonly object: Expr; readonly name: string; readonly span: FormulaSpan } | null => {
    if (!expression) return null;
    if (expression.kind === 'member') {
      return {
        object: expression.object,
        name: expression.name,
        span: { start: expression.nameStart, end: expression.nameEnd },
      };
    }
    if (
      expression.kind === 'call' &&
      expression.callee.kind === 'identifier' &&
      expression.callee.name.toLocaleLowerCase() === '__index' &&
      expression.args[0] &&
      expression.args[1]?.kind === 'literal' &&
      typeof expression.args[1].value === 'string'
    ) {
      return {
        object: expression.args[0],
        name: expression.args[1].value,
        span: { start: expression.args[1].start, end: expression.args[1].end },
      };
    }
    return null;
  };

  const projectUnboundCurrentRowRelation = (
    receiver: FormulaRuntimeValue,
    expression: Expr | undefined,
    name: string,
    span: FormulaSpan,
  ): FormulaRuntimeValue | undefined => {
    if (
      (typeof receiver !== 'string' &&
        !(Array.isArray(receiver) && receiver.every((item) => typeof item === 'string')))
    ) {
      return undefined;
    }
    const relationAccess = staticMemberAccess(expression);
    if (
      !relationAccess ||
      relationAccess.object.kind !== 'identifier' ||
      relationAccess.object.name.toLocaleLowerCase() !== 'thisrow'
    ) {
      return undefined;
    }
    if (bindingAt(relationAccess.span)) return undefined;
    const relationName = relationAccess.name.trim().toLocaleLowerCase();
    const matches = options.currentSnapshot.schema.properties.filter(
      (property) => property.name.trim().toLocaleLowerCase() === relationName,
    );
    if (matches.length > 1) {
      throw new Error(`Column name “${relationAccess.name}” is ambiguous in this table.`);
    }
    const relation = matches[0];
    if (!relation || relation.type !== 'relation') return undefined;
    const row: DataApiRow = {
      id: options.currentPage.id,
      title: displayTitle(options.currentPage),
      createdAt: options.currentPage.createdAt,
      updatedAt: options.currentPage.updatedAt,
      properties: options.currentPage.properties as DataApiRow['properties'],
    };
    const references = rowReferences(options.currentSnapshot, relation, row);
    if (isFormulaRowRef(references)) return readRowProperty(references, name, span);
    if (isFormulaRowList(references)) {
      return projectRows(references.rows, references.databaseId, name, span, false);
    }
    return references;
  };

  const rowsFor = (receiver: FormulaRuntimeValue): FormulaRowRef[] | null => {
    if (isFormulaRowRef(receiver)) return [receiver];
    if (isFormulaRowList(receiver)) return [...receiver.rows];
    if (Array.isArray(receiver) && receiver.length > 0 && receiver.every(isFormulaRowRef))
      return [...receiver];
    if (isFormulaTableRef(receiver)) {
      const snapshot = snapshotFor(receiver.databaseId);
      if (snapshot.rows.length > MAX_FORMULA_PROJECTION_ROWS) {
        throw new Error(`Table projections are limited to ${MAX_FORMULA_PROJECTION_ROWS} rows.`);
      }
      return snapshot.rows.map((row) => ({
        formulaKind: 'row',
        id: row.id,
        databaseId: receiver.databaseId,
      }));
    }
    return null;
  };

  const sourceDatabaseForExpression = (expression: Expr | undefined): string | null => {
    if (!expression) return null;
    if (expression.kind === 'identifier') {
      if (expression.name.toLocaleLowerCase() === 'thisrow') return options.currentSnapshot.databaseId;
      const binding = bindingAt(expression);
      if (binding) {
        if (binding.kind === 'database') return binding.databaseId;
        if (binding.kind === 'property') {
          const source = snapshotFor(binding.databaseId);
          const property = source.schema.properties.find((candidate) => candidate.id === binding.propertyId);
          return property?.type === 'relation' ? (property.relation ?? null) : null;
        }
        throw bindingTargetError(binding, 'database');
      }
      const matches = databaseByName(expression.name);
      if (matches.length > 1)
        throw new Error(`Table name “${expression.name}” is ambiguous in this workspace.`);
      return matches.length === 1 ? matches[0]!.id : null;
    }
    const access = staticMemberAccess(expression);
    if (access) {
      const source = sourceDatabaseForExpression(access.object);
      if (!source) return null;
      const snapshot = snapshotFor(source);
      const property = resolveProperty(snapshot, access.name, access.span);
      return property.type === 'relation' ? (property.relation ?? null) : null;
    }
    if (
      expression.kind === 'call' &&
      expression.callee.kind === 'identifier' &&
      ['first', 'last', 'unique'].includes(expression.callee.name.toLocaleLowerCase())
    )
      return expression.args[0] ? sourceDatabaseForExpression(expression.args[0]) : null;
    return null;
  };

  const projectRows = (
    rows: readonly FormulaRowRef[],
    databaseId: string,
    name: string,
    span: FormulaSpan,
    filtered: boolean,
  ): FormulaRuntimeValue[] => {
    if (rows.length > MAX_FORMULA_PROJECTION_ROWS) {
      throw new Error(`Relation and table projections are limited to ${MAX_FORMULA_PROJECTION_ROWS} rows.`);
    }
    const snapshot = snapshotFor(databaseId);
    const property = resolveProperty(snapshot, name, span);
    const first = rows[0];
    if (!first) {
      const empty: FormulaRuntimeValue[] = [];
      projectedColumns.set(empty, { databaseId, property, filtered });
      return empty;
    }
    if (first.databaseId !== databaseId) throw new Error('A row projection cannot mix tables.');
    const values = rows.map((reference) => {
      if (reference.databaseId !== snapshot.databaseId) {
        throw new Error('A row projection cannot mix tables.');
      }
      return readRowProperty(reference, property.name, span);
    });
    projectedColumns.set(values, { databaseId: snapshot.databaseId, property, filtered });
    return values;
  };

  const filterRows = (
    receiver: FormulaRuntimeValue,
    condition: Expr,
    evaluate: (expression: Expr, currentValue?: FormulaRuntimeValue) => FormulaRuntimeValue,
  ): FormulaRowList => {
    const rows = rowsFor(receiver);
    if (!rows) throw new Error('Filter() must be called on a table or list of rows.');
    if (rows.length > MAX_FORMULA_PROJECTION_ROWS) {
      throw new Error(`Table filters are limited to ${MAX_FORMULA_PROJECTION_ROWS} rows.`);
    }
    const filtered = rows.filter((row) => {
      const accepted = evaluate(condition, row);
      if (typeof accepted !== 'boolean') throw new Error('Filter() condition must return true or false.');
      return accepted;
    });
    return {
      formulaKind: 'rows',
      databaseId: rows[0]?.databaseId ?? receiverDatabaseId(receiver),
      rows: filtered,
    };
  };

  return {
    resolveRelationResult(value, relation) {
      const references = referencesForValue(
        relation.name,
        relation.targetDatabaseId,
        relation.relationLimit,
        value,
        'ids',
      );
      if (relation.relationLimit === 'single') return references[0]?.id ?? null;
      return references.map((reference) => reference.id);
    },
    resolveIdentifier(name, span, _resolveDefault) {
      const binding = bindingAt(span);
      if (binding?.kind === 'database')
        return { formulaKind: 'table', databaseId: resolveBoundDatabase(binding) };
      if (binding) {
        if (binding.kind !== 'property') throw bindingTargetError(binding, 'property');
        if (binding.databaseId !== options.currentSnapshot.databaseId) {
          throw new Error(`Bound column “${binding.source}” belongs to a different table.`);
        }
        const snapshot = snapshotFor(binding.databaseId);
        const property = snapshot.schema.properties.find((candidate) => candidate.id === binding.propertyId);
        if (!property) throw new Error(`Bound column “${binding.source}” no longer exists.`);
        const relationReference = currentRelationReference(property);
        return relationReference !== undefined
          ? relationReference
          : options.readFormulaCell(snapshot, currentRow(), property);
      }

      const localMatches = options.currentDatabase.properties.filter(
        (property) => property.name.trim().toLocaleLowerCase() === name.trim().toLocaleLowerCase(),
      );
      if (localMatches.length > 1) throw new Error(`Column name “${name}” is ambiguous in this table.`);
      if (localMatches.length === 1) {
        const tableMatches = databaseByName(name);
        if (tableMatches.length > 1) throw new Error(`Table name “${name}” is ambiguous in this workspace.`);
        if (tableMatches.length === 1 && tableMatches[0]!.id !== options.currentSnapshot.databaseId) {
          throw new Error(`“${name}” is ambiguous between a local column and a named table.`);
        }
        const relationReference = currentRelationReference(localMatches[0]!);
        if (relationReference !== undefined) return relationReference;
        return undefined;
      }
      const tableId = resolveTableId(name, span);
      if (tableId) {
        return { formulaKind: 'table', databaseId: tableId };
      }
      return undefined;
    },

    resolveProperty(name, span) {
      const binding = bindingAt(span);
      if (!binding) {
        if (!isCalculatedRelationFormula) return undefined;
        const matches = options.currentSnapshot.schema.properties.filter(
          (property) => property.name.trim().toLocaleLowerCase() === name.trim().toLocaleLowerCase(),
        );
        if (matches.length > 1) throw new Error(`Column name “${name}” is ambiguous in this table.`);
        return matches[0] ? currentRelationReference(matches[0]) : undefined;
      }
      if (binding.kind !== 'property') throw bindingTargetError(binding, 'property');
      if (binding.databaseId !== options.currentSnapshot.databaseId) {
        throw new Error(`Bound column “${binding.source}” belongs to a different table.`);
      }
      const snapshot = snapshotFor(binding.databaseId);
      const property = snapshot.schema.properties.find((candidate) => candidate.id === binding.propertyId);
      if (!property) throw new Error(`Bound column “${binding.source}” no longer exists.`);
      const relationReference = currentRelationReference(property);
      if (relationReference !== undefined) return relationReference;
      if (property.type === 'select' || property.type === 'multiSelect') {
        const row = currentRow();
        return Object.hasOwn(row.properties, property.id)
          ? toRuntimeValue(row.properties[property.id])
          : null;
      }
      return options.readFormulaCell(snapshot, currentRow(), property);
    },

    resolveRelationProperty(name) {
      if (!isCalculatedRelationFormula) return undefined;
      const matches = options.currentSnapshot.schema.properties.filter(
        (property) => property.name.trim().toLocaleLowerCase() === name.trim().toLocaleLowerCase(),
      );
      if (matches.length > 1) throw new Error(`Column name “${name}” is ambiguous in this table.`);
      const property = matches[0];
      if (!property || property.type !== 'relation') return undefined;
      return currentRelationReference(property);
    },

    resolveMember(receiver, name, span, receiverExpression) {
      if (receiver === null) {
        const targetDatabaseId = sourceDatabaseForExpression(receiverExpression);
        if (!targetDatabaseId) return undefined;
        const target = snapshotFor(targetDatabaseId);
        const folded = name.trim().toLocaleLowerCase();
        if (bindingAt(span) || !['title', 'name', 'created', 'updated', 'edited'].includes(folded)) {
          resolveProperty(target, name, span);
        }
        return null;
      }
      const unboundRelationProjection = projectUnboundCurrentRowRelation(
        receiver,
        receiverExpression,
        name,
        span,
      );
      if (unboundRelationProjection !== undefined) return unboundRelationProjection;
      if (isFormulaRowRef(receiver)) {
        const isUnboundCurrentRowField =
          receiver.databaseId === options.currentSnapshot.databaseId &&
          receiver.id === options.currentPage.id &&
          receiverExpression?.kind === 'identifier' &&
          receiverExpression.name.toLocaleLowerCase() === 'thisrow' &&
          !bindingAt(span);
      if (isUnboundCurrentRowField) {
        if (
          options.currentFormulaProperty?.type !== 'relation' ||
          options.currentFormulaProperty.fillMode !== 'calculated'
        ) {
          return undefined;
        }
        const folded = name.trim().toLocaleLowerCase();
        const matches = options.currentSnapshot.schema.properties.filter(
          (candidate) => candidate.name.trim().toLocaleLowerCase() === folded,
        );
        if (matches.length > 1) throw new Error(`Column name “${name}” is ambiguous in this table.`);
        const currentProperty = matches[0];
        if (currentProperty?.type === 'relation') {
          const row: DataApiRow = {
            id: options.currentPage.id,
            title: displayTitle(options.currentPage),
            createdAt: options.currentPage.createdAt,
            updatedAt: options.currentPage.updatedAt,
            properties: options.currentPage.properties as DataApiRow['properties'],
          };
          return rowReferences(options.currentSnapshot, currentProperty, row);
        }
        return undefined;
      }
        return readRowProperty(receiver, name, span);
      }
      if (isFormulaRowList(receiver))
        return projectRows(receiver.rows, receiver.databaseId, name, span, false);
      if (isFormulaTableRef(receiver)) {
        // Current-table projections remain behind the #420 approved-span guard.
        if (receiver.databaseId === options.currentSnapshot.databaseId) return undefined;
        const snapshot = snapshotFor(receiver.databaseId);
        const property = resolveProperty(snapshot, name, span);
        const rows = rowsFor(receiver) ?? [];
        return projectRows(rows, receiver.databaseId, property.name, span, false);
      }
      if (Array.isArray(receiver) && receiver.length > 0 && receiver.every(isFormulaRowRef)) {
        return projectRows(
          receiver,
          receiver[0]?.databaseId ?? options.currentSnapshot.databaseId,
          name,
          span,
          false,
        );
      }
      return undefined;
    },

    invokeMethod(receiver, name, arguments_, evaluate, _span) {
      if (isFormulaTableRef(receiver) && receiver.databaseId === options.currentSnapshot.databaseId) {
        return undefined;
      }
      const method = name.toLocaleLowerCase();
      if (method === 'filter') {
        if (arguments_.length !== 1) throw new Error('Filter() expects one condition.');
        return filterRows(receiver, arguments_[0]!, evaluate);
      }
      const projection = Array.isArray(receiver) ? projectedColumns.get(receiver) : undefined;
      if (projection) {
        if (!['sum', 'average', 'avg', 'min', 'max', 'count'].includes(method)) {
          throw new Error(`${name}() is not available for projected columns.`);
        }
        if (arguments_.length !== 0) throw new Error(`${name}() takes no arguments.`);
        if (projection.filtered && method !== 'sum' && method !== 'count') {
          throw new Error('Filtered table projections only support Sum() and Count().');
        }
        if (method !== 'count' && !['number', 'formula', 'duration'].includes(projection.property.type)) {
          throw new Error(
            `Table projections only support numeric columns; “${projection.property.name}” is ${projection.property.type}.`,
          );
        }
        return invokeLocalListMethod(receiver, name, 0);
      }
      if (isFormulaRowList(receiver)) {
        if (arguments_.length !== 0) throw new Error(`${name}() takes no arguments.`);
        if (method === 'count') return receiver.rows.length;
        if (method === 'first') return receiver.rows[0] ?? null;
        if (method === 'last') return receiver.rows.at(-1) ?? null;
        if (method === 'unique') return uniqueRows(receiver.rows);
        throw new Error(`${name}() needs a projected column, not a list of rows.`);
      }
      if (Array.isArray(receiver) && receiver.length > 0 && receiver.every(isFormulaRowRef)) {
        if (arguments_.length !== 0) throw new Error(`${name}() takes no arguments.`);
        if (method === 'count') return receiver.length;
        if (method === 'first') return receiver[0] ?? null;
        if (method === 'last') return receiver.at(-1) ?? null;
        if (method === 'unique') return uniqueRows(receiver);
        throw new Error(`${name}() needs a projected column, not a list of rows.`);
      }
      return undefined;
    },
  };

  function receiverDatabaseId(receiver: FormulaRuntimeValue): string {
    if (isFormulaRowRef(receiver)) return receiver.databaseId;
    if (isFormulaRowList(receiver)) return receiver.databaseId;
    if (isFormulaTableRef(receiver)) return receiver.databaseId;
    if (Array.isArray(receiver) && receiver.every(isFormulaRowRef)) return receiver[0]?.databaseId ?? '';
    return '';
  }

  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  function resolveBoundDatabase(
    binding: Extract<FormulaReferenceBinding, { readonly kind: 'database' }>,
  ): string {
    try {
      snapshotFor(binding.databaseId);
      return binding.databaseId;
    } catch (error) {
      throw new Error(`Bound table “${binding.source}” is unavailable: ${errorMessage(error)}`, {
        cause: error,
      });
    }
  }
}

function isFormulaRowRef(value: unknown): value is FormulaRowRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'formulaKind' in value &&
    value.formulaKind === 'row'
  );
}

function isFormulaRowList(value: unknown): value is FormulaRowList {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'formulaKind' in value &&
    value.formulaKind === 'rows'
  );
}

function isFormulaTableRef(value: FormulaRuntimeValue): value is FormulaTableRef {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && value.formulaKind === 'table'
  );
}

function uniqueRows(rows: readonly FormulaRowRef[]): FormulaRowRef[] {
  return rows.filter(
    (row, index) =>
      rows.findIndex((candidate) => candidate.id === row.id && candidate.databaseId === row.databaseId) ===
      index,
  );
}

function toRuntimeValue(value: unknown): FormulaRuntimeValue {
  if (Array.isArray(value)) return value.map(toRuntimeValue);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new Error('The property value has an unsupported shape.');
}
