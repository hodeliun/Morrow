import { describe, expect, it } from 'vitest';
import type { DataApiRow } from '../plugins/dataApi';
import { createFormulaEvaluationScope, evaluateCell, resolveFormulaDatabaseTitle } from './formulas';
import type { EvaluatedCell, ProviderProperty, ReadySnapshot } from './formulas';

const databaseId = 'inventory-database';
const pages = [
  { id: databaseId, title: 'Inventory', kind: 'database' },
  { id: 'inventory-note', title: 'Inventory', kind: 'note' },
] as const;

function numberProperty(id: string, name: string): ProviderProperty {
  return { id, name, type: 'number', options: [] };
}

function textProperty(id: string, name: string): ProviderProperty {
  return { id, name, type: 'text', options: [] };
}

function checkboxProperty(id: string, name: string): ProviderProperty {
  return { id, name, type: 'checkbox', options: [] };
}

function selectProperty(
  id: string,
  name: string,
  options: ProviderProperty['options'],
): ProviderProperty {
  return { id, name, type: 'select', options };
}

function formula(id: string, name: string, expression: string): ProviderProperty {
  return { id, name, type: 'formula', options: [], formula: expression };
}

function row(id: string, properties: Record<string, unknown>): DataApiRow {
  return { id, title: id, properties: properties as DataApiRow['properties'] };
}

function readySnapshot(
  properties: readonly ProviderProperty[],
  rows: readonly DataApiRow[],
  id = databaseId,
): ReadySnapshot {
  return {
    version: 1,
    status: 'ready',
    databaseId: id,
    revision: 'synthetic-revision',
    schema: { properties, views: [] },
    rows,
    history: { canUndo: false, canRedo: false },
    readonly: false,
    diagnostic: null,
  } as ReadySnapshot;
}

function value(
  snapshot: ReadySnapshot,
  properties: readonly ProviderProperty[],
  formulaId: string,
  scope = createFormulaEvaluationScope(
    snapshot,
    resolveFormulaDatabaseTitle(snapshot.databaseId, pages),
  ),
): EvaluatedCell {
  const target = properties.find((candidate) => candidate.id === formulaId);
  if (!target) throw new Error(`Missing test formula ${formulaId}.`);
  return evaluateCell(snapshot.rows[0] ?? row('empty-owner', {}), properties, target, scope);
}

describe('mounted table projections in legacy formulas (#420)', () => {
  it('aggregates spaced manual number columns and preserves null, missing, zero, and empty results', () => {
    const properties = [
      numberProperty('quantity', 'Order Quantity'),
      formula('sum', 'Sum', 'Inventory.`Order Quantity`.Sum()'),
      formula('average', 'Average', 'Inventory["Order Quantity"].Average()'),
      formula('avg', 'Avg', 'Inventory["Order Quantity"].Avg()'),
      formula('min', 'Min', 'Inventory["Order Quantity"].Min()'),
      formula('max', 'Max', 'Inventory["Order Quantity"].Max()'),
      formula('count', 'Count', 'Inventory["Order Quantity"].Count()'),
    ] satisfies readonly ProviderProperty[];
    const snapshot = readySnapshot(properties, [
      row('two', { quantity: 2 }),
      row('zero', { quantity: 0 }),
      row('three', { quantity: 3 }),
    ]);
    const scope = createFormulaEvaluationScope(snapshot, resolveFormulaDatabaseTitle(databaseId, pages));

    expect(value(snapshot, properties, 'sum', scope)).toEqual({ kind: 'number', value: 5 });
    expect(value(snapshot, properties, 'average', scope)).toEqual({ kind: 'number', value: 5 / 3 });
    expect(value(snapshot, properties, 'avg', scope)).toEqual({ kind: 'number', value: 5 / 3 });
    expect(value(snapshot, properties, 'min', scope)).toEqual({ kind: 'number', value: 0 });
    expect(value(snapshot, properties, 'max', scope)).toEqual({ kind: 'number', value: 3 });
    expect(value(snapshot, properties, 'count', scope)).toEqual({ kind: 'number', value: 3 });

    const empty = readySnapshot(properties, []);
    expect(value(empty, properties, 'sum')).toEqual({ kind: 'number', value: 0 });
    for (const id of ['average', 'avg', 'min', 'max']) expect(value(empty, properties, id)).toEqual({ kind: 'null' });
    expect(value(empty, properties, 'count')).toEqual({ kind: 'number', value: 0 });

    const blank = readySnapshot(properties, [row('zero', { quantity: 0 }), row('null', { quantity: null }), row('missing', {})]);
    expect(value(blank, properties, 'count')).toEqual({ kind: 'number', value: 1 });
    for (const id of ['sum', 'average', 'min', 'max']) {
      expect(value(blank, properties, id)).toMatchObject({
        kind: 'error',
        message: expect.stringContaining('only accepts finite numbers'),
      });
    }
  });

  it('rejects non-number columns and preserves local lists, WithName, and current-row list methods', () => {
    const properties = [
      numberProperty('quantity', 'Quantity'),
      textProperty('memo', 'Memo'),
      checkboxProperty('flag', 'Flag'),
      { id: 'tags', name: 'Tags', type: 'multiSelect', options: [] },
      formula('text-column', 'Text column', 'Inventory.Memo.Sum()'),
      formula('checkbox-column', 'Checkbox column', 'Inventory.Flag.Sum()'),
      formula('local-list', 'Local list', 'List(2, 3).Sum()'),
      formula('current-list', 'Current list', 'thisRow.Tags.Count()'),
      formula('alias', 'Alias', 'WithName(6, total, total + 1)'),
      formula('shadowed-current-value', 'Shadowed CurrentValue', 'WithName(9, CurrentValue, Inventory.Filter(CurrentValue.Flag).Quantity.Sum())'),
    ] satisfies readonly ProviderProperty[];
    const snapshot = readySnapshot(properties, [
      row('r1', { quantity: 2, memo: 'text', flag: true, tags: ['a', 'b'] }),
    ]);
    const scope = createFormulaEvaluationScope(snapshot, resolveFormulaDatabaseTitle(databaseId, pages));

    expect(value(snapshot, properties, 'text-column', scope)).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('manual number columns'),
    });
    expect(value(snapshot, properties, 'checkbox-column', scope)).toMatchObject({ kind: 'error' });
    expect(value(snapshot, properties, 'local-list', scope)).toEqual({ kind: 'number', value: 5 });
    expect(value(snapshot, properties, 'current-list', scope)).toEqual({ kind: 'number', value: 2 });
    expect(value(snapshot, properties, 'alias', scope)).toEqual({ kind: 'number', value: 7 });
    expect(value(snapshot, properties, 'shadowed-current-value', scope)).toMatchObject({ kind: 'error' });
    expect(scope.tableProjection.filteredRows.size).toBe(0);
  });

  it('passes the mounted table context to legacy and native same-row formula dependents', () => {
    const properties = [
      numberProperty('amount', 'Amount'),
      formula('projected', 'Projected total', 'Inventory.Amount.Sum()'),
      formula('legacy-dependent', 'Legacy dependent', 'thisRow.`Projected total` + 1'),
      formula('native-dependent', 'Native dependent', 'prop("Projected total") + 1'),
    ] satisfies readonly ProviderProperty[];
    const snapshot = readySnapshot(properties, [row('r1', { amount: 2 }), row('r2', { amount: 4 })]);
    const scope = createFormulaEvaluationScope(snapshot, resolveFormulaDatabaseTitle(databaseId, pages));

    expect(value(snapshot, properties, 'legacy-dependent', scope)).toEqual({ kind: 'number', value: 7 });
    expect(value(snapshot, properties, 'native-dependent', scope)).toEqual({ kind: 'number', value: 7 });
  });

  it('keeps table-title collisions scoped to an approved projection and diagnoses ambiguous columns/titles', () => {
    const properties = [
      numberProperty('quantity-one', 'Quantity'),
      numberProperty('quantity-two', ' quantity '),
      formula('ambiguous-column', 'Ambiguous column', 'Inventory.Quantity.Sum()'),
      formula('missing-column', 'Missing column', 'Inventory.Unknown.Sum()'),
    ] satisfies readonly ProviderProperty[];
    const snapshot = readySnapshot(properties, [row('owner', { 'quantity-one': 6, 'quantity-two': 7 })]);
    const scope = createFormulaEvaluationScope(snapshot, resolveFormulaDatabaseTitle(databaseId, pages));

    expect(value(snapshot, properties, 'ambiguous-column', scope)).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('ambiguous in the mounted database'),
    });
    expect(value(snapshot, properties, 'missing-column', scope)).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('no column called'),
    });

    const collisionProperties = [
      numberProperty('inventory', 'Inventory'),
      numberProperty('quantity', 'Quantity'),
      formula('ordinary', 'Ordinary', 'Inventory * 2'),
      formula('collision', 'Collision', 'Inventory["Quantity"].Sum()'),
    ] satisfies readonly ProviderProperty[];
    const collisionSnapshot = readySnapshot(collisionProperties, [row('owner', { inventory: 4, quantity: 6 })]);
    const collisionScope = createFormulaEvaluationScope(
      collisionSnapshot,
      resolveFormulaDatabaseTitle(databaseId, pages),
    );
    expect(value(collisionSnapshot, collisionProperties, 'ordinary', collisionScope)).toEqual({
      kind: 'number',
      value: 8,
    });
    expect(value(collisionSnapshot, collisionProperties, 'collision', collisionScope)).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('current-database property has the same name as the table'),
    });

    const duplicateTitle = resolveFormulaDatabaseTitle(databaseId, [
      ...pages,
      { id: 'other-inventory', title: ' inventory ', kind: 'database' },
    ]);
    const ambiguousScope = createFormulaEvaluationScope(snapshot, duplicateTitle);
    expect(value(snapshot, properties, 'ambiguous-column', ambiguousScope)).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('ambiguous in this workspace'),
    });
  });

  it('filters the immutable snapshot by checkbox and exact text/select label, with separate caches', () => {
    const properties = [
      checkboxProperty('included', 'Included'),
      textProperty('status', 'Status'),
      selectProperty('stage', 'Stage', [
        { id: 'paid-id', name: 'Paid', color: 'green' },
        { id: 'pending-id', name: 'Pending', color: 'gray' },
      ]),
      numberProperty('amount', 'Amount'),
      formula('checked', 'Checked', 'Inventory.Filter(CurrentValue.Included).Amount.Sum()'),
      formula('paid', 'Paid', 'Inventory.Filter(CurrentValue.Status = "Paid").Amount.Sum()'),
      formula('lowercase', 'Lowercase', 'Inventory.Filter(CurrentValue.Status = "paid").Amount.Sum()'),
      formula('selected', 'Selected', 'Inventory.Filter(CurrentValue.Stage = "Paid").Amount.Sum()'),
      formula('option-id', 'Option ID', 'Inventory.Filter(CurrentValue.Stage = "paid-id").Amount.Sum()'),
    ] satisfies readonly ProviderProperty[];
    const snapshot = readySnapshot(properties, [
      row('one', { included: true, status: 'Paid', stage: 'paid-id', amount: 2 }),
      row('two', { included: false, status: 'paid', stage: 'pending-id', amount: 7 }),
      row('nulls', { included: false, status: null, stage: null, amount: 11 }),
      row('missing', { included: false, amount: 13 }),
    ]);
    const scope = createFormulaEvaluationScope(snapshot, resolveFormulaDatabaseTitle(databaseId, pages));

    expect(value(snapshot, properties, 'checked', scope)).toEqual({ kind: 'number', value: 2 });
    expect(value(snapshot, properties, 'paid', scope)).toEqual({ kind: 'number', value: 2 });
    expect(value(snapshot, properties, 'lowercase', scope)).toEqual({ kind: 'number', value: 7 });
    expect(value(snapshot, properties, 'selected', scope)).toEqual({ kind: 'number', value: 2 });
    expect(value(snapshot, properties, 'option-id', scope)).toEqual({ kind: 'number', value: 0 });
    expect(scope.tableProjection.filteredRows.size).toBe(5);
    expect(scope.tableProjection.filteredColumns.size).toBe(5);

    const unknownOption = readySnapshot(properties, [
      row('unknown-option', { included: false, status: null, stage: 'removed-id', amount: 1 }),
    ]);
    expect(value(unknownOption, properties, 'selected')).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('unknown select option'),
    });

    const conflictingProperties = [
      checkboxProperty('included', 'Included'),
      textProperty('status', 'Status'),
      selectProperty('stage', 'Stage', [
        { id: 'same-id', name: 'Paid', color: 'green' },
        { id: 'same-id', name: 'Settled', color: 'blue' },
      ]),
      numberProperty('amount', 'Amount'),
      formula('selected', 'Selected', 'Inventory.Filter(CurrentValue.Stage = "Paid").Amount.Sum()'),
    ] satisfies readonly ProviderProperty[];
    const conflicting = readySnapshot(conflictingProperties, [
      row('conflicting-option', { included: false, status: null, stage: 'same-id', amount: 1 }),
    ]);
    expect(value(conflicting, conflictingProperties, 'selected')).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('conflicting labels'),
    });
  });

  it('rejects absent, null, invalid, and ambiguous filter values and checks the row cap before reads', () => {
    const properties = [
      checkboxProperty('included', 'Included'),
      textProperty('status', 'Status'),
      numberProperty('amount', 'Amount'),
      formula('checked', 'Checked', 'Inventory.Filter(CurrentValue.Included).Amount.Sum()'),
      formula('paid', 'Paid', 'Inventory.Filter(CurrentValue.Status = "Paid").Amount.Sum()'),
    ] satisfies readonly ProviderProperty[];
    for (const propertiesValue of [{ amount: 1 }, { included: null, amount: 1 }, { included: 1, amount: 1 }]) {
      const snapshot = readySnapshot(properties, [row('invalid', propertiesValue)]);
      expect(value(snapshot, properties, 'checked')).toMatchObject({ kind: 'error' });
    }
    for (const propertiesValue of [{ status: 2, amount: 1 }]) {
      const snapshot = readySnapshot(properties, [row('invalid', propertiesValue)]);
      expect(value(snapshot, properties, 'paid')).toMatchObject({ kind: 'error' });
    }

    let reads = 0;
    const rows = Array.from({ length: 2001 }, (_, index) => ({
      id: `too-many-${index}`,
      title: `Too many ${index}`,
      get properties() {
        reads++;
        return { included: true, status: 'Paid', amount: 1 } as DataApiRow['properties'];
      },
    })) as DataApiRow[];
    const oversized = readySnapshot(properties, rows);
    expect(value(oversized, properties, 'checked')).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('limited to 2000 rows'),
    });
    expect(value(oversized, properties, 'paid')).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('limited to 2000 rows'),
    });
    expect(reads).toBe(0);
  });

  it('invalidates projections with a new snapshot while retaining raw row values', () => {
    const properties = [
      numberProperty('amount', 'Amount'),
      formula('total', 'Total', 'Inventory.Amount.Sum()'),
    ] satisfies readonly ProviderProperty[];
    const originalRowProperties = { amount: 2 };
    const firstSnapshot = readySnapshot(properties, [row('r1', originalRowProperties), row('r2', { amount: 3 })]);
    const firstScope = createFormulaEvaluationScope(firstSnapshot, resolveFormulaDatabaseTitle(databaseId, pages));
    expect(value(firstSnapshot, properties, 'total', firstScope)).toEqual({ kind: 'number', value: 5 });
    expect(originalRowProperties).toEqual({ amount: 2 });
    expect(Object.hasOwn(originalRowProperties, 'total')).toBe(false);

    const editedSnapshot = readySnapshot(properties, [row('r1', { amount: 2 }), row('r2', { amount: 8 })]);
    const editedScope = createFormulaEvaluationScope(editedSnapshot, resolveFormulaDatabaseTitle(databaseId, pages));
    expect(value(editedSnapshot, properties, 'total', editedScope)).toEqual({ kind: 'number', value: 10 });
    expect(firstScope.tableProjection).not.toBe(editedScope.tableProjection);
  });
});
