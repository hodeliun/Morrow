import { describe, expect, it } from 'vitest';
import { SessionHistoryBudget } from './historyBudget';
import { PilotDataHistory } from './pilotDataHistory';

describe('PilotDataHistory context limits (#383)', () => {
  it('keeps ten operations per database independently and exposes their shared sequence', () => {
    const budget = new SessionHistoryBudget();
    const history = new PilotDataHistory(budget);
    const change = (rowId: string, value: number) => ({
      rowId,
      propertyId: 'score',
      before: { present: true as const, value: value - 1 },
      after: { present: true as const, value },
    });

    for (let value = 1; value <= 12; value++) history.record('database-a', change('row-a', value));
    const latestA = history.sequence('database-a', 'undo');
    history.record('database-b', change('row-b', 1));
    const sequenceB = history.sequence('database-b', 'undo');
    history.record('database-a', change('row-a', 13));

    expect(history.snapshot('database-a').canUndo).toBe(true);
    expect(history.snapshot('database-b').canUndo).toBe(true);
    expect(history.sequence('database-a', 'undo')).toBeGreaterThan(latestA ?? 0);
    expect(history.sequence('database-a', 'undo')).toBeGreaterThan(sequenceB ?? 0);
    expect(budget.entryCount).toBe(11);

    for (let i = 0; i < 10; i++) {
      const entry = history.peek('database-a', 'undo');
      expect(entry).not.toBeNull();
      expect(history.commitMove('database-a', 'undo', entry!, 0)).toBe(true);
    }
    expect(history.snapshot('database-a')).toEqual({ canUndo: false, canRedo: true });
    expect(history.peek('database-a', 'undo')).toBeNull();

    history.invalidate('database-a');
    expect(history.snapshot('database-a').canUndo).toBe(false);
    expect(history.snapshot('database-b').canUndo).toBe(true);
    expect(budget.entryCount).toBe(1);
  });
});
