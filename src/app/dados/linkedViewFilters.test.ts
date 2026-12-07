import { describe, expect, it } from 'vitest';
import type { DataApiRow } from '../plugins/dataApi';
import type { ProviderProperty } from './formulas';
import { moveColumnByStep, projectLinkedView, reorderColumnOrder } from './linkedView';
import {
  countSavedFilterRules,
  evaluateSavedFilterGroups,
  filterOperatorsForType,
  legacyFilterToGroupSet,
  matchesFilterRule,
} from './linkedViewFilters';

const PROPERTIES: readonly ProviderProperty[] = [
  { id: 'notes', name: 'Notes', type: 'text', options: [] },
  { id: 'score', name: 'Score', type: 'number', options: [] },
  { id: 'done', name: 'Done', type: 'checkbox', options: [] },
  {
    id: 'stage',
    name: 'Stage',
    type: 'select',
    options: [
      { id: 'opt-todo', name: 'To do', color: 'gray' },
      { id: 'opt-doing', name: 'Doing', color: 'blue' },
      { id: 'opt-done', name: 'Done', color: 'green' },
    ],
  },
  {
    id: 'tags',
    name: 'Tags',
    type: 'multiSelect',
    options: [
      { id: 'tag-urgent', name: 'Urgent', color: 'red' },
      { id: 'tag-ui', name: 'UI', color: 'purple' },
      { id: 'tag-backend', name: 'Backend', color: 'orange' },
    ],
  },
  { id: 'due', name: 'Due', type: 'date', options: [] },
  { id: 'doubled', name: 'Doubled', type: 'formula', options: [], formula: 'prop("Score") * 2' },
];

const ROWS: readonly DataApiRow[] = [
  {
    id: 'r1',
    title: 'Alpha Task',
    properties: {
      notes: 'Urgent launch item',
      score: 20,
      done: false,
      stage: 'opt-doing',
      tags: ['tag-urgent', 'tag-ui'],
      due: '2026-05-10',
    },
  },
  {
    id: 'r2',
    title: 'Beta Task',
    properties: {
      notes: 'Routine sync',
      score: 0,
      done: true,
      stage: 'opt-done',
      tags: ['tag-backend'],
      due: '2026-06-01',
    },
  },
  {
    id: 'r3',
    title: 'Gamma Task',
    properties: {
      notes: '',
      score: 10,
      done: null,
      stage: null,
      tags: [],
      due: '2026-04-01',
    },
  },
  {
    id: 'r4',
    title: 'Delta Task',
    properties: {
      notes: 'Backlog item',
      score: null,
      stage: 'opt-todo',
    },
  },
];

describe('linkedViewFilters typed AND/OR evaluator and column helpers (#367)', () => {
  it('filters derived lists by their typed items without treating blank-looking lists as empty', () => {
    const properties: readonly ProviderProperty[] = [
      {
        id: 'mixed',
        name: 'Mixed',
        type: 'formula',
        options: [],
        formula: 'List(0, false, null, 1.5)',
      },
      {
        id: 'empty-text',
        name: 'Empty text item',
        type: 'formula',
        options: [],
        formula: 'List("")',
      },
      {
        id: 'nested-empty',
        name: 'Nested empty item',
        type: 'formula',
        options: [],
        formula: 'List([])',
      },
    ];
    const rows: readonly DataApiRow[] = [
      { id: 'mixed-row', title: 'Mixed', properties: {} },
      { id: 'empty-text-row', title: 'Empty text', properties: {} },
      { id: 'nested-empty-row', title: 'Nested empty', properties: {} },
    ];
    const run = (
      inputRows: readonly DataApiRow[],
      propertyId: string,
      op: 'contains' | 'is_empty' | 'is_not_empty',
      value?: string,
    ) =>
      evaluateSavedFilterGroups(
        inputRows,
        {
          filter: null,
          filterGroups: {
            combinator: 'and',
            groups: [
              {
                id: 'list-filter',
                combinator: 'and',
                rules: [{ propertyId, op, value }],
              },
            ],
          },
        },
        properties,
      ).rows.map((row) => row.id);

    expect(run([rows[0]!], 'mixed', 'contains', 'null')).toEqual(['mixed-row']);
    expect(run([rows[1]!], 'empty-text', 'is_empty')).toEqual([]);
    expect(run([rows[2]!], 'nested-empty', 'is_empty')).toEqual([]);
    expect(run([rows[1]!], 'empty-text', 'is_not_empty')).toEqual(['empty-text-row']);
    expect(run([rows[2]!], 'nested-empty', 'is_not_empty')).toEqual(['nested-empty-row']);
  });

  it('exposes typed operators per column type', () => {
    expect(filterOperatorsForType('text')).toEqual([
      'contains',
      'not_contains',
      'eq',
      'neq',
      'is_empty',
      'is_not_empty',
    ]);
    expect(filterOperatorsForType('number')).toEqual([
      'eq',
      'neq',
      'gt',
      'gte',
      'lt',
      'lte',
      'is_empty',
      'is_not_empty',
    ]);
    expect(filterOperatorsForType('checkbox')).toEqual([
      'is_true',
      'is_false',
      'is_empty',
      'is_not_empty',
    ]);
    expect(filterOperatorsForType('select')).toEqual([
      'eq',
      'neq',
      'contains',
      'is_empty',
      'is_not_empty',
    ]);
    expect(filterOperatorsForType('multiSelect')).toEqual([
      'eq',
      'neq',
      'contains',
      'is_empty',
      'is_not_empty',
    ]);
    expect(filterOperatorsForType('date')).toEqual([
      'eq',
      'before',
      'after',
      'is_empty',
      'is_not_empty',
    ]);
  });

  it('reads calculated numbers instead of their stored fallback in the legacy numeric filter', () => {
    const row: DataApiRow = { id: 'calc-row', title: 'Alpha', properties: { total: 123 } };
    const total: ProviderProperty = {
      id: 'total',
      name: 'Total',
      type: 'number',
      fillMode: 'calculated',
      formula: '3 * 2',
      options: [],
    };

    const result = evaluateSavedFilterGroups(
      [row],
      { filter: { propertyId: 'total', op: 'gte', value: 10 } },
      [total],
    );

    expect(result.rows).toEqual([]);
  });

  it('applies chronological operators to calculated date values', () => {
    const row: DataApiRow = { id: 'calc-row', title: 'Alpha', properties: { due: '2027-01-01' } };
    const due: ProviderProperty = {
      id: 'due',
      name: 'Due',
      type: 'date',
      fillMode: 'calculated',
      formula: '"2026-01-01"',
      options: [],
    };

    expect(matchesFilterRule(row, { propertyId: 'due', op: 'before', value: '2026-12-31' }, [due]).matched).toBe(
      true,
    );
  });

  it('matches calculated select option IDs by the displayed option label', () => {
    const row: DataApiRow = { id: 'calc-row', title: 'Alpha', properties: { stage: 'fallback-id' } };
    const stage: ProviderProperty = {
      id: 'stage',
      name: 'Stage',
      type: 'select',
      fillMode: 'calculated',
      formula: '"option-a"',
      options: [{ id: 'option-a', name: 'Alpha', color: 'gray' }],
    };

    expect(matchesFilterRule(row, { propertyId: 'stage', op: 'eq', value: 'Alpha' }, [stage]).matched).toBe(true);
  });

  it('searches calculated numbers by their output instead of the parked row value', () => {
    const properties = [
      {
        id: 'total',
        name: 'Total',
        type: 'number',
        fillMode: 'calculated',
        formula: '3 * 2',
        options: [],
      },
    ] as const satisfies readonly ProviderProperty[];
    const row: DataApiRow = { id: 'calc-row', title: 'Alpha', properties: { total: 123 } };
    const snapshot = {
      version: 1 as const,
      status: 'ready' as const,
      databaseId: 'db-calc',
      revision: 'rev-calc',
      schema: { properties: properties as never, views: [] },
      rows: [row],
      history: { canUndo: false, canRedo: false },
      readonly: false,
      diagnostic: null,
    };
    const config = { title: 'Calculated', columnOrder: ['total'], filter: null };

    const resultSearch = projectLinkedView(snapshot, { ...config, search: '6' }, 'Title');
    const fallbackSearch = projectLinkedView(snapshot, { ...config, search: '123' }, 'Title');

    expect(resultSearch.rows.map((candidate) => candidate.id)).toEqual(['calc-row']);
    expect(fallbackSearch.rows).toEqual([]);
  });

  it('uses contact label parsing for calculated equality just like manual contact values', () => {
    const property: ProviderProperty = { id: 'contact', name: 'Contact', type: 'email', options: [] };
    const rawValue = '[Support](help@example.test)';
    const rule = { propertyId: 'contact', op: 'eq', value: 'Support' } as const;
    const manualRow: DataApiRow = { id: 'manual-contact', title: 'Manual', properties: { contact: rawValue } };
    const calculatedProperty: ProviderProperty = {
      ...property,
      fillMode: 'calculated',
      formula: JSON.stringify(rawValue),
    };
    const calculatedRow: DataApiRow = {
      id: 'calculated-contact',
      title: 'Calculated',
      properties: { contact: 'parked@example.test' },
    };

    expect(matchesFilterRule(manualRow, rule, [property]).matched).toBe(true);
    expect(matchesFilterRule(calculatedRow, rule, [calculatedProperty]).matched).toBe(true);
  });

  it('evaluates text, number, checkbox, select, multiSelect, date, formula, and row-title operators accurately', () => {
    const run = (
      propertyId: string,
      op: Parameters<typeof evaluateSavedFilterGroups>[1]['filterGroups'] extends infer _
        ? NonNullable<Parameters<typeof evaluateSavedFilterGroups>[1]['filterGroups']>['groups'][number]['rules'][number]['op']
        : never,
      value?: string | number | boolean | null,
    ) =>
      evaluateSavedFilterGroups(
        ROWS,
        {
          filter: null,
          filterGroups: {
            combinator: 'and',
            groups: [{ id: 'g1', combinator: 'and', rules: [{ propertyId, op, value }] }],
          },
        },
        PROPERTIES,
      ).rows.map((r) => r.id);

    // Text & row-title
    expect(run('notes', 'contains', 'launch')).toEqual(['r1']);
    expect(run('notes', 'not_contains', 'launch')).toEqual(['r2', 'r3', 'r4']);
    expect(run('notes', 'eq', 'Routine sync')).toEqual(['r2']);
    expect(run('notes', 'neq', 'Routine sync')).toEqual(['r1', 'r3', 'r4']);
    expect(run('notes', 'is_empty')).toEqual(['r3']);
    expect(run('notes', 'is_not_empty')).toEqual(['r1', 'r2', 'r4']);
    expect(run('row-title', 'contains', 'gamma')).toEqual(['r3']);

    // Number (0 is not empty)
    expect(run('score', 'eq', 0)).toEqual(['r2']);
    expect(run('score', 'neq', 20)).toEqual(['r2', 'r3', 'r4']);
    expect(run('score', 'gt', 10)).toEqual(['r1']);
    expect(run('score', 'gte', 10)).toEqual(['r1', 'r3']);
    expect(run('score', 'lt', 10)).toEqual(['r2']);
    expect(run('score', 'lte', 10)).toEqual(['r2', 'r3']);
    expect(run('score', 'is_empty')).toEqual(['r4']);
    expect(run('score', 'is_not_empty')).toEqual(['r1', 'r2', 'r3']);

    // Checkbox (false is not empty; null/missing are empty)
    expect(run('done', 'is_true')).toEqual(['r2']);
    expect(run('done', 'is_false')).toEqual(['r1']);
    expect(run('done', 'is_empty')).toEqual(['r3', 'r4']);
    expect(run('done', 'is_not_empty')).toEqual(['r1', 'r2']);

    // Select & multiSelect (by option name and option id)
    expect(run('stage', 'eq', 'Doing')).toEqual(['r1']);
    expect(run('stage', 'eq', 'opt-done')).toEqual(['r2']);
    expect(run('stage', 'neq', 'Done')).toEqual(['r1', 'r3', 'r4']);
    expect(run('stage', 'contains', 'Do')).toEqual(['r1', 'r2', 'r4']);
    expect(run('stage', 'is_empty')).toEqual(['r3']);
    expect(run('stage', 'is_not_empty')).toEqual(['r1', 'r2', 'r4']);

    expect(run('tags', 'eq', 'Urgent')).toEqual(['r1']);
    expect(run('tags', 'contains', 'end')).toEqual(['r2']);
    expect(run('tags', 'neq', 'UI')).toEqual(['r2', 'r3', 'r4']);
    expect(run('tags', 'is_empty')).toEqual(['r3', 'r4']);
    expect(run('tags', 'is_not_empty')).toEqual(['r1', 'r2']);

    // Date
    expect(run('due', 'eq', '2026-06-01')).toEqual(['r2']);
    expect(run('due', 'before', '2026-05-10')).toEqual(['r3']);
    expect(run('due', 'after', '2026-05-10')).toEqual(['r2']);
    expect(run('due', 'is_empty')).toEqual(['r4']);
    expect(run('due', 'is_not_empty')).toEqual(['r1', 'r2', 'r3']);

    // Formula
    expect(run('doubled', 'gte', 20)).toEqual(['r1', 'r3']);
  });

  it('filters calculated scalar properties by formula output, not stored fallback values', () => {
    const properties = [
      ...PROPERTIES,
      {
        id: 'tripled',
        name: 'Tripled',
        type: 'number',
        fillMode: 'calculated',
        options: [],
        formula: 'prop("Score") * 3',
      },
    ] as const satisfies readonly ProviderProperty[];
    const rows = ROWS.map((row) => ({
      ...row,
      properties: {
        ...row.properties,
        ...(row.id === 'r1' ? { tripled: 1 } : row.id === 'r3' ? { tripled: 0 } : {}),
      },
    }));

    const result = evaluateSavedFilterGroups(
      rows,
      {
        filter: null,
        filterGroups: {
          combinator: 'and',
          groups: [{ id: 'g1', combinator: 'and', rules: [{ propertyId: 'tripled', op: 'gte', value: 30 }] }],
        },
      },
      properties,
    );

    expect(result.rows.map((row) => row.id)).toEqual(['r1', 'r3']);
  });

  it('evaluates nested AND/OR group combinations and preserves legacy filter backward compatibility', () => {
    // (Stage = Doing AND Score >= 20) OR (Done is_true AND Due >= 2026-06-01)
    const orGroups = evaluateSavedFilterGroups(
      ROWS,
      {
        filter: null,
        filterGroups: {
          combinator: 'or',
          groups: [
            {
              id: 'g1',
              combinator: 'and',
              rules: [
                { propertyId: 'stage', op: 'eq', value: 'Doing' },
                { propertyId: 'score', op: 'gte', value: 20 },
              ],
            },
            {
              id: 'g2',
              combinator: 'and',
              rules: [
                { propertyId: 'done', op: 'is_true' },
                { propertyId: 'due', op: 'eq', value: '2026-06-01' },
              ],
            },
          ],
        },
      },
      PROPERTIES,
    );
    expect(orGroups.rows.map((r) => r.id)).toEqual(['r1', 'r2']);
    expect(orGroups.filterUnavailable).toBe(false);
    expect(orGroups.savedRuleCount).toBe(4);

    // (Stage = Doing OR Done is_true) AND (Due before 2026-05-15) -> only r1
    const andOfOrGroups = evaluateSavedFilterGroups(
      ROWS,
      {
        filter: null,
        filterGroups: {
          combinator: 'and',
          groups: [
            {
              id: 'g1',
              combinator: 'or',
              rules: [
                { propertyId: 'stage', op: 'eq', value: 'Doing' },
                { propertyId: 'done', op: 'is_true' },
              ],
            },
            {
              id: 'g2',
              combinator: 'and',
              rules: [{ propertyId: 'due', op: 'before', value: '2026-05-15' }],
            },
          ],
        },
      },
      PROPERTIES,
    );
    expect(andOfOrGroups.rows.map((r) => r.id)).toEqual(['r1']);

    // Empty group in OR does not falsely match all rows
    const withEmptyGroup = evaluateSavedFilterGroups(
      ROWS,
      {
        filter: null,
        filterGroups: {
          combinator: 'or',
          groups: [
            { id: 'g1', combinator: 'and', rules: [{ propertyId: 'done', op: 'is_true' }] },
            { id: 'g-empty', combinator: 'and', rules: [] },
          ],
        },
      },
      PROPERTIES,
    );
    expect(withEmptyGroup.rows.map((r) => r.id)).toEqual(['r2']);

    // Legacy v1 numeric filter compatibility
    const legacy = { propertyId: 'score', op: 'gte' as const, value: 10 };
    expect(legacyFilterToGroupSet(legacy).groups[0]!.rules[0]).toEqual({
      propertyId: 'score',
      op: 'gte',
      value: 10,
    });
    const legacyRes = evaluateSavedFilterGroups(ROWS, { filter: legacy }, PROPERTIES);
    expect(legacyRes.rows.map((r) => r.id)).toEqual(['r1', 'r3']);
    expect(countSavedFilterRules({ filter: legacy })).toBe(1);

    // Unavailable property flags filterUnavailable without crashing
    const broken = evaluateSavedFilterGroups(
      ROWS,
      {
        filter: null,
        filterGroups: {
          combinator: 'and',
          groups: [{ id: 'g-missing', combinator: 'and', rules: [{ propertyId: 'ghost', op: 'eq', value: 'x' }] }],
        },
      },
      PROPERTIES,
    );
    expect(broken.filterUnavailable).toBe(true);
    expect(broken.rows).toHaveLength(4);
  });

  it('projects independent quick filter vs saved filter and reorders/hides columns cleanly', () => {
    const snapshot = {
      version: 1 as const,
      status: 'ready' as const,
      databaseId: 'db-1',
      revision: 'rev-1',
      schema: { properties: PROPERTIES as never, views: [] },
      rows: ROWS,
      history: { canUndo: false, canRedo: false },
      readonly: false,
      diagnostic: null,
    };

    const projection = projectLinkedView(
      snapshot,
      {
        title: 'Focus',
        columnOrder: ['done', 'row-title', 'notes'],
        filter: null,
        filterGroups: {
          combinator: 'or',
          groups: [
            { id: 'g1', combinator: 'and', rules: [{ propertyId: 'score', op: 'gte', value: 10 }] },
            { id: 'g2', combinator: 'and', rules: [{ propertyId: 'done', op: 'is_true' }] },
          ],
        },
        hiddenColumns: ['tags', 'due', 'doubled', 'stage'],
        columnWidths: { notes: 320, 'row-title': 280 },
        columnAlign: { score: 'right', done: 'center' },
        columnWrap: { notes: 'wrap' },
      },
      'Row title',
      { searchOverride: 'Routine' },
    );

    expect(projection.savedFilterCount).toBe(2);
    expect(projection.quickFilterActive).toBe(true);
    expect(projection.activeFilterCount).toBe(3);
    expect(projection.rows.map((r) => r.id)).toEqual(['r2']);
    expect(projection.properties.map((p) => p.columnId)).toEqual(['done', 'row-title', 'notes', 'score']);
    expect(projection.properties.find((p) => p.columnId === 'notes')).toMatchObject({
      width: 320,
      align: 'left',
      wrap: 'wrap',
    });
    expect(projection.properties.find((p) => p.columnId === 'score')).toMatchObject({
      width: 180,
      align: 'right',
      wrap: 'nowrap',
    });

    // Clearing quick search preserves saved filter groups
    const withoutQuick = projectLinkedView(
      snapshot,
      {
        title: 'Focus',
        columnOrder: ['done', 'row-title', 'notes'],
        filter: null,
        filterGroups: {
          combinator: 'or',
          groups: [
            { id: 'g1', combinator: 'and', rules: [{ propertyId: 'score', op: 'gte', value: 10 }] },
            { id: 'g2', combinator: 'and', rules: [{ propertyId: 'done', op: 'is_true' }] },
          ],
        },
      },
      'Row title',
      { searchOverride: '' },
    );
    expect(withoutQuick.rows.map((r) => r.id)).toEqual(['r1', 'r2', 'r3']);

    // Column reordering helpers preserve hidden columns and omit row-title when back at index 0
    const known = ['notes', 'score', 'done'];
    const movedRight = moveColumnByStep(['notes', 'score'], known, ['score'], 'row-title', 1);
    expect(movedRight).toEqual(['notes', 'row-title', 'score', 'done']);
    const movedBackLeft = moveColumnByStep(movedRight!, known, ['score'], 'row-title', -1);
    expect(movedBackLeft).toEqual(['notes', 'score', 'done']);
    const dropped = reorderColumnOrder(['notes', 'score', 'done'], known, [], 'done', 'notes', 'before');
    expect(dropped).toEqual(['done', 'notes', 'score']);
  });
});
