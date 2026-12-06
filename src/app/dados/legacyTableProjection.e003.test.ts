import { describe, expect, it } from 'vitest';
import type { DataApiRow } from '../plugins/dataApi';
import { createFormulaEvaluationScope, evaluateCell, resolveFormulaDatabaseTitle } from './formulas';
import type { EvaluatedCell, ProviderProperty, ReadySnapshot } from './formulas';
import type { DatabaseDef, PropDef } from '../../core/model';
import { bindFormulaReferences } from '../../core/formulaBindings';
import type { FormulaBindingDatabase } from '../../core/formulaBindings';
import type { FormulaProjectionSnapshotResult } from './formulaRelationProjection';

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

describe('cross-database formula projections by ID (#421)', () => {
  it('projects blank, single, and ordered multi-relations plus named-table fields and options', () => {
    const rawSourceProperties = [
      {
        id: 'single-project',
        name: 'Project',
        type: 'relation',
        relation: 'projects-db',
        relationLimit: 'single',
        options: [],
      },
      { id: 'multi-projects', name: 'Projects', type: 'relation', relation: 'projects-db', options: [] },
      formula('single-name', 'Project name', 'thisRow.Project.Name'),
      formula('single-calculated', 'Calculated budget', 'thisRow.Project.`Doubled budget`'),
      formula('multi-budgets', 'Budgets', 'thisRow.Projects.Budget'),
      formula('multi-sum', 'Total budget', 'thisRow.Projects.Budget.Sum()'),
      formula('multi-stages', 'Stages', 'thisRow.Projects.Stage'),
      formula('raw-projects', 'Raw relation values', 'prop("Projects")'),
      formula('named-table-filter', 'Done budget', '`Projects`.Filter(CurrentValue.Stage = "Done").Budget.Sum()'),
    ] satisfies readonly ProviderProperty[];
    const targetProperties = [
      numberProperty('budget-id', 'Budget'),
      selectProperty('stage-id', 'Stage', [
        { id: 'done-id', name: 'Done', color: 'green' },
        { id: 'open-id', name: 'Open', color: 'gray' },
      ]),
      formula('doubled-id', 'Doubled budget', 'thisRow.Budget * 2'),
    ] satisfies readonly ProviderProperty[];
    const bindingPages: FormulaBindingDatabase[] = [
      {
        id: 'source-db',
        title: 'Source',
        kind: 'database',
        database: { properties: rawSourceProperties as unknown as PropDef[], views: [] },
      },
      {
        id: 'projects-db',
        title: 'Projects',
        kind: 'database',
        database: { properties: targetProperties as unknown as PropDef[], views: [] },
      },
    ];
    const sourceProperties = rawSourceProperties.map((property) =>
      property.type === 'formula'
        ? {
            ...property,
            formulaBindings: bindFormulaReferences(property.formula ?? '', 'source-db', bindingPages),
          }
        : property,
    ) satisfies readonly ProviderProperty[];
    const source = readySnapshot(sourceProperties, [
      row('source-row', {
        'single-project': 'Project Beta',
        'multi-projects': ['Project Beta', 'Project Alpha'],
      }),
      row('blank-row', { 'single-project': null, 'multi-projects': [] }),
    ], 'source-db');
    const target = readySnapshot(targetProperties, [
      { ...row('project-first', { 'budget-id': 100, 'stage-id': 'open-id' }), title: 'Project Alpha' },
      { ...row('project-second', { 'budget-id': 200, 'stage-id': 'done-id' }), title: 'Project Beta' },
    ], 'projects-db');
    const pages = [
      { id: 'source-db', title: 'Source', kind: 'database' },
      { id: 'projects-db', title: 'Projects', kind: 'database' },
    ] as const;
    const readDatabaseSnapshot = (): FormulaProjectionSnapshotResult => ({
      status: 'ready',
      snapshot: {
        databaseId: target.databaseId,
        schema: target.schema as unknown as DatabaseDef,
        rows: target.rows,
      },
    });
    const scope = createFormulaEvaluationScope(
      source,
      resolveFormulaDatabaseTitle(source.databaseId, pages),
      { databasePages: pages, readDatabaseSnapshot },
    );
    const sourceRow = source.rows[0]!;
    const blankRow = source.rows[1]!;
    const valueFor = (rowValue: DataApiRow, id: string) => {
      const property = sourceProperties.find((candidate) => candidate.id === id)!;
      return evaluateCell(rowValue, sourceProperties, property, scope);
    };

    expect(valueFor(sourceRow, 'single-name')).toEqual({ kind: 'text', value: 'Project Beta' });
    expect(valueFor(sourceRow, 'single-calculated')).toEqual({ kind: 'number', value: 400 });
    expect(valueFor(sourceRow, 'multi-budgets')).toEqual({ kind: 'list', value: [200, 100] });
    expect(valueFor(sourceRow, 'multi-sum')).toEqual({ kind: 'number', value: 300 });
    expect(valueFor(sourceRow, 'multi-stages')).toEqual({ kind: 'list', value: ['Done', 'Open'] });
    expect(valueFor(sourceRow, 'raw-projects')).toEqual({ kind: 'text', value: 'Project Beta, Project Alpha' });
    expect(valueFor(sourceRow, 'named-table-filter')).toEqual({ kind: 'number', value: 200 });
    expect(valueFor(blankRow, 'single-name')).toEqual({ kind: 'null' });
    expect(valueFor(blankRow, 'multi-budgets')).toEqual({ kind: 'list', value: [] });

    const valueInScope = (rowValue: DataApiRow, id: string, evaluationScope: ReturnType<typeof createFormulaEvaluationScope>) => {
      const property = sourceProperties.find((candidate) => candidate.id === id)!;
      return evaluateCell(rowValue, sourceProperties, property, evaluationScope);
    };
    const scopeForTarget = (
      targetSnapshot: ReadySnapshot | null,
      databasePages: readonly { readonly id: string; readonly title: string; readonly kind: string }[],
    ) => createFormulaEvaluationScope(
      source,
      resolveFormulaDatabaseTitle(source.databaseId, databasePages),
      {
        databasePages,
        readDatabaseSnapshot: (requestedId) => {
          if (!targetSnapshot || targetSnapshot.databaseId !== requestedId) {
            return { status: 'unavailable', message: `Table “${requestedId}” is unavailable.` };
          }
          return {
            status: 'ready',
            snapshot: {
              databaseId: targetSnapshot.databaseId,
              schema: targetSnapshot.schema as unknown as DatabaseDef,
              rows: targetSnapshot.rows,
            },
          };
        },
      },
    );

    const homonymSchemaTarget = readySnapshot([
      targetProperties[0]!,
      { ...numberProperty('other-budget-id', ' Budget ') },
      targetProperties[1]!,
      targetProperties[2]!,
    ], target.rows, 'projects-db');
    expect(valueInScope(sourceRow, 'multi-sum', scopeForTarget(homonymSchemaTarget, pages))).toEqual({
      kind: 'number',
      value: 300,
    });

    const renamedTargetProperties = [
      { ...targetProperties[0]!, name: 'Annual Budget' },
      { ...targetProperties[1]!, name: 'Project Stage' },
      {
        ...targetProperties[2]!,
        formula: 'thisRow.`Annual Budget` * 2',
        formulaBindings: bindFormulaReferences(
          'thisRow.`Annual Budget` * 2',
          'projects-db',
          [{
            id: 'projects-db',
            title: 'Initiatives',
            kind: 'database',
            database: {
              properties: [
                { ...targetProperties[0]!, name: 'Annual Budget' } as unknown as PropDef,
                { ...targetProperties[1]!, name: 'Project Stage' } as unknown as PropDef,
                targetProperties[2] as unknown as PropDef,
              ],
              views: [],
            },
          }],
        ),
      },
    ] satisfies readonly ProviderProperty[];
    const renamedTarget = readySnapshot(renamedTargetProperties, [
      { ...row('project-first', { 'budget-id': 100, 'stage-id': 'open-id' }), title: 'Project Alpha' },
      { ...row('project-second', { 'budget-id': 200, 'stage-id': 'done-id' }), title: 'Project Beta' },
    ], 'projects-db');
    const renamedPages = [
      { id: 'source-db', title: 'Source', kind: 'database' },
      { id: 'projects-db', title: 'Initiatives', kind: 'database' },
    ] as const;
    const renamedScope = scopeForTarget(renamedTarget, renamedPages);
    expect(valueInScope(sourceRow, 'multi-sum', renamedScope)).toEqual({ kind: 'number', value: 300 });
    expect(valueInScope(sourceRow, 'single-calculated', renamedScope)).toEqual({ kind: 'number', value: 400 });
    expect(valueInScope(sourceRow, 'named-table-filter', renamedScope)).toEqual({ kind: 'number', value: 200 });

    const removedPropertyTarget = readySnapshot(
      [numberProperty('renamed-budget-id', 'Budget')],
      target.rows,
      'projects-db',
    );
    expect(valueInScope(sourceRow, 'multi-sum', scopeForTarget(removedPropertyTarget, pages))).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('Bound column “Budget” no longer exists'),
    });

    expect(valueInScope(sourceRow, 'named-table-filter', scopeForTarget(null, [
      ...pages,
      { id: 'other-projects-db', title: 'Projects', kind: 'database' },
    ]))).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('is unavailable'),
    });

    const unboundTable = formula('unbound-table', 'Unbound table', 'Projects.Budget.Sum()');
    expect(evaluateCell(sourceRow, sourceProperties, unboundTable, scopeForTarget(target, [
      ...pages,
      { id: 'other-projects-db', title: 'Projects', kind: 'database' },
    ]))).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('ambiguous'),
    });

    const ambiguousTarget = readySnapshot(targetProperties, [
      { ...row('first-duplicate', { 'budget-id': 80, 'stage-id': 'open-id' }), title: 'Project Beta' },
      { ...row('second-duplicate', { 'budget-id': 120, 'stage-id': 'done-id' }), title: 'Project Beta' },
    ], 'projects-db');
    expect(valueInScope(sourceRow, 'multi-sum', scopeForTarget(ambiguousTarget, pages))).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('ambiguous row title'),
    });

    const unavailableRowTarget = readySnapshot(targetProperties, [
      { ...row('project-second', { 'budget-id': 200, 'stage-id': 'done-id' }), title: 'Renamed without binding' },
      { ...row('project-first', { 'budget-id': 100, 'stage-id': 'open-id' }), title: 'Project Alpha' },
    ], 'projects-db');
    expect(valueInScope(sourceRow, 'multi-sum', scopeForTarget(unavailableRowTarget, pages))).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('unavailable row'),
    });

    const cycleTargetProperties = [
      numberProperty('budget-id', 'Budget'),
      formula('cycle-id', 'Cycle', 'thisRow.Cycle'),
    ];
    const cycleBindingPages: FormulaBindingDatabase[] = [
      bindingPages[0]!,
      {
        id: 'projects-db',
        title: 'Projects',
        kind: 'database',
        database: { properties: cycleTargetProperties as unknown as PropDef[], views: [] },
      },
    ];
    const boundCycleProperties = cycleTargetProperties.map((property) =>
      property.id === 'cycle-id'
        ? {
            ...property,
            formulaBindings: bindFormulaReferences(property.formula ?? '', 'projects-db', cycleBindingPages),
          }
        : property,
    ) satisfies readonly ProviderProperty[];
    const cycleTarget = readySnapshot(boundCycleProperties, [
      { ...row('cycle-row', { 'budget-id': 1 }), title: 'Project Beta' },
    ], 'projects-db');
    const crossCycle = formula('cross-cycle', 'Cross cycle', 'thisRow.Project.Cycle');
    const boundCrossCycle = {
      ...crossCycle,
      formulaBindings: bindFormulaReferences(crossCycle.formula ?? '', 'source-db', [
        {
          id: 'source-db',
          title: 'Source',
          kind: 'database',
          database: { properties: rawSourceProperties as unknown as PropDef[], views: [] },
        },
        {
          id: 'projects-db',
          title: 'Projects',
          kind: 'database',
          database: { properties: boundCycleProperties as unknown as PropDef[], views: [] },
        },
      ]),
    };
    expect(evaluateCell(sourceRow, sourceProperties, boundCrossCycle, scopeForTarget(cycleTarget, pages))).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('cycle'),
    });
  });
});
