import { describe, expect, it } from 'vitest';
import { applyCommand } from './commands';
import type { Command } from './commands';
import type { Automation } from './automations';
import { rowsOf } from './database';
import { emptyWorkspace } from './model';
import type { DatabaseDistributeCurrencyActionDef, DatabaseDef, PropDef, WorkspaceState } from './model';
import { currencyNumberToCents, distributeCurrencyCents, planCurrencyDistribution } from './tableActionDistribution';
import { tableActionDefinitionIssue } from './tableActionSchema';

const action: DatabaseDistributeCurrencyActionDef = {
  id: 'split-total',
  name: 'Split total',
  type: 'distributeCurrency',
  totalProp: 'total',
  countProp: 'count',
  amountProp: 'amount',
};

function makeState(input: {
  total?: number;
  count?: number;
  conflictingAutomation?: boolean;
  extraAutomations?: Automation[];
  totalProp?: Partial<PropDef>;
  countProp?: Partial<PropDef>;
  amountProp?: Partial<PropDef>;
} = {}): WorkspaceState {
  const properties: PropDef[] = [
    {
      id: 'total', name: 'Total', type: 'number', options: [], display: 'currency', currency: 'USD', precision: 2,
      ...input.totalProp,
    },
    { id: 'count', name: 'Parts', type: 'number', options: [], ...input.countProp },
    {
      id: 'amount', name: 'Amount', type: 'number', options: [], display: 'currency', currency: 'USD', precision: 2,
      ...input.amountProp,
    },
    ...(input.conflictingAutomation ? [{
      id: 'checked', name: 'Checked', type: 'checkbox' as const, options: [],
      fillMode: 'default' as const, defaultValue: true,
    }] : []),
  ];
  const automations: Automation[] = [
    ...(input.conflictingAutomation ? [{
      id: 'zero-amount-when-checked',
      when: { prop: 'checked', value: true },
      then: { prop: 'amount', value: 0 },
    }] : []),
    ...(input.extraAutomations ?? []),
  ];
  const database: DatabaseDef = {
    properties,
    views: [],
    actions: [action],
    ...(automations.length > 0 ? { automations } : {}),
  };
  const commands: Command[] = [
    { type: 'page.create', id: 'db-main', parentId: null, title: 'Main', kind: 'database', database, now: 1 },
    {
      type: 'page.create', id: 'row-source', parentId: 'db-main', title: 'Source', now: 2,
      properties: { total: input.total ?? 100, count: input.count ?? 3 },
    },
    { type: 'page.create', id: 'row-next', parentId: 'db-main', title: 'Next', now: 3 },
  ];
  let state = emptyWorkspace();
  for (const command of commands) {
    const result = applyCommand(state, command);
    if (!result.ok) throw new Error(result.error);
    state = result.value.state;
  }
  return state;
}

describe('configurable currency distribution (#400)', () => {
  // Matches the v1.3.0-fork.1.2.0 Generate installments fixture: Round(total/count, 2), residual last.
  it('rounds equal shares in cents and assigns the residual cent to the final row', () => {
    expect(distributeCurrencyCents(10_000, 3)).toEqual([3_333, 3_333, 3_334]);
    expect(distributeCurrencyCents(10_001, 2)).toEqual([5_001, 5_000]);
    expect(distributeCurrencyCents(-10_005, 2)).toEqual([-5_003, -5_002]);
    expect(distributeCurrencyCents(3, 5)).toEqual([0, 0, 1, 1, 1]);
    expect(distributeCurrencyCents(-3, 5)).toEqual([0, 0, -1, -1, -1]);
    expect(distributeCurrencyCents(0, 5)).toEqual([0, 0, 0, 0, 0]);
    expect(distributeCurrencyCents(10_000, 0)).toBeNull();
    expect(distributeCurrencyCents(10_000, 101)).toBeNull();
    expect(distributeCurrencyCents(Number.MAX_SAFE_INTEGER, 1)).toEqual([Number.MAX_SAFE_INTEGER]);
    expect(distributeCurrencyCents(Number.MIN_SAFE_INTEGER, 1)).toEqual([Number.MIN_SAFE_INTEGER]);
  });

  it('accepts exact cent values without binary-float arithmetic and rejects fractional cents', () => {
    expect(currencyNumberToCents(100.01)).toBe(10_001);
    expect(currencyNumberToCents(-0.03)).toBe(-3);
    expect(currencyNumberToCents(1.005)).toBeNull();
    expect(currencyNumberToCents(Number.MAX_VALUE)).toBeNull();
  });

  it('plans a synthetic table action without mutating state and creates exact amounts after the source row', () => {
    const state = makeState();
    let id = 0;
    const planned = planCurrencyDistribution(state, 'db-main', 'row-source', action, () => `part-${++id}`, 10);
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;

    expect(planned.value.amountsCents).toEqual([3_333, 3_333, 3_334]);
    expect(planned.value.usedRemainderFallback).toBe(false);
    expect(state.pages['part-1']).toBeUndefined();
    expect(rowsOf(state, 'db-main').map((row) => row.id)).toEqual(['row-source', 'row-next']);

    let applied = state;
    for (const command of planned.value.operation.commands) {
      const result = applyCommand(applied, command);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      applied = result.value.state;
    }
    const newRows = rowsOf(applied, 'db-main').filter((row) => row.id.startsWith('part-'));
    expect(newRows.map((row) => row.title)).toEqual(['Split total 1', 'Split total 2', 'Split total 3']);
    expect(newRows.map((row) => row.properties.amount)).toEqual([33.33, 33.33, 33.34]);
    expect(newRows.reduce((sum, row) => sum + currencyNumberToCents(row.properties.amount as number)!, 0)).toBe(10_000);
    expect(rowsOf(applied, 'db-main').map((row) => row.id)).toEqual([
      'row-source', 'part-1', 'part-2', 'part-3', 'row-next',
    ]);
  });

  it('keeps negative totals exact and uses the existing numeric min, max, and step constraints', () => {
    let negativeId = 0;
    const negative = planCurrencyDistribution(
      makeState({ total: -100.05, count: 2 }), 'db-main', 'row-source', action, () => {
        negativeId++;
        return 'negative-' + negativeId;
      }, 10,
    );
    expect(negative.ok).toBe(true);
    if (negative.ok) expect(negative.value.amountsCents).toEqual([-5_003, -5_002]);

    let tinyId = 0;
    for (const total of [0.03, -0.03]) {
      const tiny = planCurrencyDistribution(
        makeState({ total, count: 5 }),
        'db-main',
        'row-source',
        action,
        () => {
          tinyId++;
          return 'tiny-' + tinyId;
        },
        10,
      );
      expect(tiny.ok).toBe(true);
      if (tiny.ok) {
        expect(tiny.value.amountsCents.reduce((sum, value) => sum + value, 0)).toBe(currencyNumberToCents(total));
        expect(tiny.value.amountsCents.every((value) => total > 0 ? value >= 0 : value <= 0)).toBe(true);
        expect(tiny.value.amountValues.map(currencyNumberToCents)).toEqual(tiny.value.amountsCents);
        expect(tiny.value.usedRemainderFallback).toBe(true);
      }
    }

    const constrainedOutput = { ...action };
    const belowMinimum = planCurrencyDistribution(
      makeState({ total: 100, count: 3, amountProp: { min: 34 } }),
      'db-main', 'row-source', constrainedOutput, () => 'part', 10,
    );
    expect(belowMinimum.ok).toBe(false);
    if (!belowMinimum.ok) expect(belowMinimum.error).toContain('at least 34');

    const invalidStep = planCurrencyDistribution(
      makeState({ total: 100, count: 3, amountProp: { step: 0.05 } }),
      'db-main', 'row-source', action, () => 'part', 10,
    );
    expect(invalidStep.ok).toBe(false);
    if (!invalidStep.ok) expect(invalidStep.error).toContain('steps of 0.05');

    const validState = makeState({ total: 100 });
    const databasePage = validState.pages['db-main']!;
    const overMaximumState: WorkspaceState = {
      ...validState,
      pages: {
        ...validState.pages,
        'db-main': {
          ...databasePage,
          database: {
            ...databasePage.database!,
            properties: databasePage.database!.properties.map((property) =>
              property.id === 'total' ? { ...property, max: 50 } : property,
            ),
          },
        },
      },
    };
    const overMaximum = planCurrencyDistribution(
      overMaximumState, 'db-main', 'row-source', action, () => 'part', 10,
    );
    expect(overMaximum.ok).toBe(false);
    if (!overMaximum.ok) expect(overMaximum.error).toContain('at most 50');
  });

  it('rejects invalid count, fractional-cent input, mismatched currency, and unsupported column schemas before planning rows', () => {
    for (const count of [0, 101, 1.5]) {
      const planned = planCurrencyDistribution(
        makeState({ count }), 'db-main', 'row-source', action, () => 'must-not-be-created', 10,
      );
      expect(planned.ok).toBe(false);
    }
    expect(planCurrencyDistribution(
      makeState({ total: 1.005 }), 'db-main', 'row-source', action, () => 'must-not-be-created', 10,
    ).ok).toBe(false);

    const mismatched = makeState({ amountProp: { currency: 'EUR' } });
    const currencyError = planCurrencyDistribution(
      mismatched, 'db-main', 'row-source', action, () => 'must-not-be-created', 10,
    );
    expect(currencyError.ok).toBe(false);
    if (!currencyError.ok) expect(currencyError.error).toContain('same currency');

    expect(tableActionDefinitionIssue({ ...action, countProp: 'total' }, makeState().pages['db-main']!.database!.properties))
      .toContain('column references');
    expect(tableActionDefinitionIssue(
      action,
      makeState({ countProp: { display: 'percent' } }).pages['db-main']!.database!.properties,
    )).toContain('numeric count column');
  });

  it('refuses a generated row when an official default-triggered automation changes its amount', () => {
    const state = makeState({ conflictingAutomation: true });
    let id = 0;
    const planned = planCurrencyDistribution(
      state, 'db-main', 'row-source', action, () => 'conflict-' + (++id), 10,
    );
    expect(planned.ok).toBe(false);
    if (!planned.ok) expect(planned.error).toContain('automation');
    expect(rowsOf(state, 'db-main').map((row) => row.id)).toEqual(['row-source', 'row-next']);
  });

  it.each([
    ['null', null],
    ['empty string', ''],
  ] as const)('refuses an automation that clears the final amount with %s', (_label, value) => {
    const state = makeState({
      extraAutomations: [{
        id: 'clear-amount',
        when: { prop: 'amount', value: 33.33 },
        then: { prop: 'amount', value },
      }],
    });
    let nextId = 0;
    const planned = planCurrencyDistribution(state, 'db-main', 'row-source', action, () => `cleared-${++nextId}`, 10);
    expect(planned.ok).toBe(false);
    if (!planned.ok) expect(planned.error).toContain('automation');
    expect(rowsOf(state, 'db-main').map((row) => row.id)).toEqual(['row-source', 'row-next']);
  });
});
