import { describe, expect, it } from 'vitest';
import { arrangeGroups, formulaResult, groupRows, matchesFilter, moveGroup, NO_VALUE_GROUP, sortRows, valueOf } from './database';
import { newPageMeta } from './model';
import type { DatabaseDef, ViewDef } from './model';

const database: DatabaseDef = {
  properties: [
    {
      id: 'status',
      name: 'Status',
      type: 'select',
      options: [
        { id: 'todo', name: 'To do', color: 'gray' },
        { id: 'doing', name: 'Doing', color: 'blue' },
        { id: 'done', name: 'Done', color: 'green' },
      ],
    },
  ],
  views: [],
};
const row = (id: string, status: string | null) =>
  newPageMeta({ id, parentId: 'db', properties: status ? { status } : {} });
const view: ViewDef = {
  id: 'v',
  name: 'Table',
  type: 'table',
  filters: [],
  sorts: [],
  groupBy: 'status',
  dateProp: null,
  hidden: [],
};

describe('grouping a view', () => {
  const groups = groupRows([row('a', 'todo'), row('b', 'done'), row('c', null)], 'status', database);

  it('puts the groups in the view order, leaving out hidden and empty ones', () => {
    const arranged = arrangeGroups(groups, {
      ...view,
      groupOrder: ['done', 'todo'],
      hiddenGroups: [NO_VALUE_GROUP],
      hideEmptyGroups: true,
    });
    expect(arranged.map((group) => group.key)).toEqual(['done', 'todo']);
  });

  it('moves a group a place up', () => {
    expect(moveGroup(groups, view, 'done', -1)).toEqual([NO_VALUE_GROUP, 'todo', 'done', 'doing']);
  });
});

describe('calculated select reads in native views', () => {
  const expression: DatabaseDef['properties'][number] = {
    id: 'expression',
    name: 'Choice Expression',
    type: 'text',
    options: [],
  };
  const choice: DatabaseDef['properties'][number] = {
    id: 'choice',
    name: 'Choice',
    type: 'select',
    fillMode: 'calculated',
    formula: 'thisRow.`Choice Expression`',
    options: [
      { id: 'option-a', name: 'Alpha', color: 'green' },
      { id: 'option-b', name: 'Beta', color: 'red' },
    ],
  };
  const active: DatabaseDef['properties'][number] = {
    id: 'active',
    name: 'Active',
    type: 'checkbox',
    fillMode: 'calculated',
    formula: 'true',
    options: [],
  };
  const nullChoice: DatabaseDef['properties'][number] = {
    ...choice,
    id: 'null-choice',
    name: 'Null Choice',
    formula: 'null',
  };
  const database: DatabaseDef = { properties: [expression, choice, active, nullChoice], views: [] };
  const alpha = newPageMeta({
    id: 'alpha', parentId: 'db', order: 0,
    properties: { expression: 'option-a', choice: 'option-b', active: false, 'null-choice': 'option-b' },
  });
  const beta = newPageMeta({
    id: 'beta', parentId: 'db', order: 1,
    properties: { expression: 'Beta', choice: 'option-a', active: false },
  });

  it('normalizes IDs and labels to the canonical option ID for sorting and native filters', () => {
    expect(formulaResult(beta, choice, database)).toEqual({ value: 'option-b', error: null });
    expect(valueOf(beta, choice.id, database)).toBe('option-b');
    expect(sortRows([alpha, beta], [{ prop: choice.id, dir: 'asc' }], database).map((row) => row.id)).toEqual([
      'alpha',
      'beta',
    ]);
    expect(matchesFilter(beta, { id: 'choice-is-option-b', prop: choice.id, op: 'is', value: 'option-b' }, database)).toBe(true);
  });

  it('groups select and checkbox rows by calculated values instead of parked values', () => {
    expect(groupRows([alpha], choice.id, database).find((group) => group.key === 'option-a')?.rows).toEqual([
      alpha,
    ]);
    expect(groupRows([alpha], active.id, database).find((group) => group.key === 'true')?.rows).toEqual([alpha]);
  });

  it('keeps null a valid calculated select value in the read model', () => {
    expect(formulaResult(alpha, nullChoice, database)).toEqual({ value: null, error: null });
    expect(valueOf(alpha, nullChoice.id, database)).toBeNull();
  });
});

describe('a dashboard', () => {
  it('works out its numbers and counts rows by month', async () => {
    const { widgetNumber, rowsByMonth } = await import('./database');
    const rows = [
      newPageMeta({ id: 'a', parentId: 'db', properties: { hours: 2, due: '2026-11-03' } }),
      newPageMeta({ id: 'b', parentId: 'db', properties: { hours: 4, due: '2026-10-20' } }),
    ];
    expect(widgetNumber({ id: 'w', kind: 'count', prop: null }, rows)).toBe(2);
    expect(widgetNumber({ id: 'w', kind: 'sum', prop: 'hours' }, rows)).toBe(6);
    expect(widgetNumber({ id: 'w', kind: 'average', prop: 'hours' }, rows)).toBe(3);
    const months = rowsByMonth(rows, 'due', new Date(2026, 10, 18));
    expect(months).toHaveLength(12);
    expect(months.slice(-2)).toEqual([
      { month: '2026-10', count: 1 },
      { month: '2026-11', count: 1 },
    ]);
  });

  it('uses calculated numbers and dates when the dashboard receives its database schema', async () => {
    const { rowsByMonth, widgetNumber } = await import('./database');
    const database: DatabaseDef = {
      properties: [
        { id: 'amount', name: 'Amount', type: 'number', fillMode: 'calculated', formula: '3', options: [] },
        { id: 'due', name: 'Due', type: 'date', fillMode: 'calculated', formula: '"2026-11-03"', options: [] },
      ],
      views: [],
    };
    const row = newPageMeta({
      id: 'calculated',
      parentId: 'db',
      properties: { amount: 999, due: '2026-10-20' },
    });

    expect(widgetNumber({ id: 'sum', kind: 'sum', prop: 'amount' }, [row], database)).toBe(3);
    const months = rowsByMonth([row], 'due', new Date(2026, 10, 18), database);
    expect(months.slice(-2)).toEqual([
      { month: '2026-10', count: 0 },
      { month: '2026-11', count: 1 },
    ]);
  });
});
