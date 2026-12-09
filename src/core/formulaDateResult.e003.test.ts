import { describe, expect, it } from 'vitest';
import { formatFormulaResultValue, formulaResult } from './database';
import { formulaDateKeyToUtcDate, isValidCivilDate, isValidFormulaDateKey } from './dateTimeDuration';
import type { DatabaseDef, PageMeta, PropDef } from './model';

function property(id: string, name: string, formula: string, extra: Partial<PropDef> = {}): PropDef {
  return { id, name, type: 'formula', options: [], formula, ...extra };
}

function page(databaseId: string, properties: PageMeta['properties'] = {}): PageMeta {
  return {
    id: 'date-row',
    parentId: databaseId,
    title: 'Date row',
    icon: null,
    kind: 'page',
    order: 0,
    createdAt: 1,
    updatedAt: 1,
    trashedAt: null,
    archivedAt: null,
    hideTasks: false,
    favorite: false,
    dailyDate: null,
    lastOpenedAt: null,
    properties,
    extra: {},
    database: null,
    cover: null,
    coverPosition: 50,
    tags: [],
    encrypted: false,
  };
}

function database(properties: PropDef[]): DatabaseDef {
  return { properties, views: [], legacyFormulaDialect: 'polaris-dados-v1' };
}

describe('formula date results (#353)', () => {
  it('accepts year zero while keeping manual-date validation unchanged', () => {
    expect(isValidFormulaDateKey('0000-02-29')).toBe(true);
    expect(formulaDateKeyToUtcDate('0000-02-29')?.getUTCFullYear()).toBe(0);
    expect(isValidFormulaDateKey('0001-01-01')).toBe(true);
    expect(isValidFormulaDateKey('0099-12-31')).toBe(true);
    expect(isValidFormulaDateKey('2023-02-29')).toBe(false);
    expect(isValidFormulaDateKey('2024-02-29T00:00:00Z')).toBe(false);
    expect(isValidCivilDate('0000-02-29')).toBe(false);
  });

  it('keeps valid ISO date results raw for dependents and applies locale/dateStyle in UTC at display time', () => {
    const date = property('date', 'Calendar date', '"0000-02-29"', {
      formulaResultType: 'date',
      format: { locale: 'en-US', dateStyle: 'long' },
    });
    const dependent = property('dependent', 'Raw dependent', 'Concat(prop("Calendar date"), "!")');
    const schema = database([date, dependent]);
    const row = page('dates');

    expect(formulaResult(row, date, schema)).toEqual({ value: '0000-02-29', error: null });
    expect(formulaResult(row, dependent, schema)).toEqual({ value: '0000-02-29!', error: null });
    expect(formatFormulaResultValue(date, '0000-02-29', 'pt-BR')).toBe(
      new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' }).format(
        formulaDateKeyToUtcDate('0000-02-29')!,
      ),
    );

    const medium = { ...date, format: { locale: 'de-DE' } };
    expect(formatFormulaResultValue(medium, '2024-02-29', 'en-US')).toBe(
      new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeZone: 'UTC' }).format(
        formulaDateKeyToUtcDate('2024-02-29')!,
      ),
    );
  });

  it('rejects timestamps, impossible dates, non-date scalar values and lists', () => {
    const invalidResults = [
      ['timestamp', '"2024-02-29T00:00:00Z"'],
      ['impossible date', '"2023-02-29"'],
      ['number', '2024'],
      ['list', 'List("2024-02-29")'],
      ['reference', 'thisRow.Amount'],
    ] as const;

    for (const [name, expression] of invalidResults) {
      const date = property('date', 'Calendar date', expression, { formulaResultType: 'date' });
      const numeric = { id: 'amount', name: 'Amount', type: 'number' as const, options: [] };
      const hasReference = expression === 'thisRow.Amount';
      const result = formulaResult(
        page('dates', hasReference ? { amount: 42 } : {}),
        date,
        database(hasReference ? [numeric, date] : [date]),
      );
      expect(result.value, name).toBeNull();
      expect(result.error, name).toMatch(/valid ISO date \(YYYY-MM-DD\) or null/);
    }

    const nullable = property('date', 'Calendar date', 'If(false, "2024-01-01", null)', {
      formulaResultType: 'date',
    });
    expect(formulaResult(page('dates'), nullable, database([nullable]))).toEqual({ value: null, error: null });
  });

  it('propagates a typed date error to formulas that depend on it', () => {
    const invalidDate = property('date', 'Calendar date', '"2023-02-29"', {
      formulaResultType: 'date',
    });
    const dependent = property('dependent', 'Dependent', 'Concat(prop("Calendar date"), "!")');
    const schema = database([invalidDate, dependent]);
    const row = page('dates');

    expect(formulaResult(row, invalidDate, schema).error).toMatch(/valid ISO date/);
    expect(formulaResult(row, dependent, schema).error).toMatch(/valid ISO date/);
  });
});
