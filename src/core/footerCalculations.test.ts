import { describe, expect, it } from 'vitest';
import { normalizeDatabase } from './migrations';
import {
  calculateFooterCalculation,
  footerCalculationForView,
  footerCalculationsFor,
  footerCalculationToSummaryOperation,
  legacySummaryCalculationsFor,
  summarizeFooterCalculation,
} from './footerCalculations';
import type { PropDef, PropValue } from './model';

describe('database footer calculations', () => {
  it('counts zero and false as values while keeping missing and blank cells empty', () => {
    const values: PropValue[] = [0, 0, false, false, null, '', 'A', 'A'];

    expect(calculateFooterCalculation(values, 'countAll')).toBe(8);
    expect(calculateFooterCalculation(values, 'countValues')).toBe(6);
    expect(calculateFooterCalculation(values, 'countUnique')).toBe(3);
    expect(calculateFooterCalculation(values, 'countEmpty')).toBe(2);
    expect(calculateFooterCalculation(values, 'countNonEmpty')).toBe(6);
    expect(calculateFooterCalculation(values, 'percentEmpty')).toBe(0.25);
    expect(calculateFooterCalculation(values, 'percentNonEmpty')).toBe(0.75);
  });

  it('calculates numeric summaries from finite numbers, including zero', () => {
    const values: PropValue[] = [0, 10, 20, false, null, 'not a number'];

    expect(calculateFooterCalculation(values, 'sum')).toBe(30);
    expect(calculateFooterCalculation(values, 'average')).toBe(10);
    expect(calculateFooterCalculation(values, 'median')).toBe(10);
    expect(calculateFooterCalculation([0, 10, 20, 30], 'median')).toBe(15);
    expect(calculateFooterCalculation(values, 'min')).toBe(0);
    expect(calculateFooterCalculation(values, 'max')).toBe(20);
    expect(calculateFooterCalculation(values, 'range')).toBe(20);
    expect(calculateFooterCalculation([], 'sum')).toBeNull();
    expect(calculateFooterCalculation([], 'average')).toBeNull();
    expect(calculateFooterCalculation([], 'percentEmpty')).toBeNull();
  });

  it('counts missing checkbox values as unchecked without treating them as stored values', () => {
    const values: PropValue[] = [true, false, null];

    expect(calculateFooterCalculation(values, 'checked')).toBe(1);
    expect(calculateFooterCalculation(values, 'unchecked')).toBe(2);
    expect(calculateFooterCalculation(values, 'percentChecked')).toBe(1 / 3);
    expect(calculateFooterCalculation(values, 'percentUnchecked')).toBe(2 / 3);
    expect(calculateFooterCalculation(values, 'countValues')).toBe(2);
    expect(calculateFooterCalculation(values, 'countEmpty')).toBe(1);
  });

  it('offers only compatible calculations and normalizes persisted choices', () => {
    expect(footerCalculationsFor('text')).toContain('countUnique');
    expect(footerCalculationsFor('text')).toContain('countEmpty');
    expect(footerCalculationsFor('text')).not.toContain('median');
    expect(footerCalculationsFor('number')).toContain('median');
    expect(footerCalculationsFor('checkbox')).toContain('percentChecked');

    const database = normalizeDatabase({
      properties: [],
      views: [
        {
          id: 'v1',
          name: 'Table',
          type: 'table',
          footerCalculations: {
            title: 'countUnique',
            score: 'median',
            invalid: 'not-a-calculation',
            'bad id': 'sum',
          },
        },
      ],
    });

    expect(database?.views[0]?.footerCalculations).toEqual({ title: 'countUnique', score: 'median' });
  });

  it('flattens multi-select unique values and preserves published operation aliases', () => {
    expect(calculateFooterCalculation([['A', 'B'], ['B', 'C']], 'countUnique')).toBe(3);
    expect(footerCalculationForView({ summaries: { amount: 'count', title: 'countNotEmpty' } }, 'amount')).toBe(
      'countAll',
    );
    expect(footerCalculationForView({ summaries: { amount: 'count', title: 'countNotEmpty' } }, 'title')).toBe(
      'countNonEmpty',
    );
    expect(footerCalculationToSummaryOperation('countAll')).toBe('count');
    expect(footerCalculationToSummaryOperation('countNonEmpty')).toBe('countNotEmpty');
    expect(footerCalculationToSummaryOperation('percentNonEmpty')).toBe('percentNotEmpty');
    expect(footerCalculationToSummaryOperation('percentUnchecked')).toBeUndefined();
  });

  it('prefers a legacy summary and falls back to modern calculations when both maps coexist', () => {
    const view = {
      summaries: { amount: 'count' as const },
      footerCalculations: { amount: 'sum' as const, done: 'percentUnchecked' as const },
    };
    expect(footerCalculationForView(view, 'amount')).toBe('countAll');
    expect(footerCalculationForView(view, 'done')).toBe('percentUnchecked');
  });

  it('summarizes dates and timestamps with day ranges and includes durations/calculated values', () => {
    const date: PropDef = { id: 'date', name: 'Date', type: 'date', options: [] };
    const datetime: PropDef = { id: 'datetime', name: 'Meeting', type: 'datetime', options: [] };
    const createdTime: PropDef = { id: 'created', name: 'Created', type: 'createdTime', options: [] };
    const duration: PropDef = { id: 'duration', name: 'Duration', type: 'duration', options: [] };

    expect(summarizeFooterCalculation(['2026-01-01', '2026-01-05'], 'min', date)).toEqual({
      value: '2026-01-01',
      error: null,
    });
    expect(summarizeFooterCalculation(['2026-01-01', '2026-01-05'], 'max', date)).toEqual({
      value: '2026-01-05',
      error: null,
    });
    expect(summarizeFooterCalculation(['2026-01-01', '2026-01-05'], 'range', date)).toEqual({
      value: 4,
      error: null,
    });
    expect(
      summarizeFooterCalculation(['2026-01-01T23:00:00Z', '2026-01-04T01:00:00Z'], 'range', datetime),
    ).toEqual({ value: 2, error: null });
    expect(summarizeFooterCalculation([1_767_225_600_000, 1_767_571_200_000], 'range', createdTime)).toEqual({
      value: 4,
      error: null,
    });
    expect(summarizeFooterCalculation([0, false], 'sum', { ...duration, name: 'Strict duration' }, true)).toEqual({
      value: null,
      error: '“Strict duration” contains a non-numeric value.',
    });
    expect(summarizeFooterCalculation([60, 3600], 'sum', duration)).toEqual({ value: 3660, error: null });
    expect(footerCalculationsFor('duration')).toContain('median');
    expect(footerCalculationsFor('createdTime')).toContain('range');
    expect(footerCalculationsFor('number', undefined, true)).toContain('median');
    expect(footerCalculationsFor('formula', 'number')).toContain('sum');
    expect(legacySummaryCalculationsFor('formula', 'text', true)).toContain('range');
    expect(legacySummaryCalculationsFor('checkbox')).not.toContain('percentUnchecked');
  });
});
