import { describe, expect, it } from 'vitest';
import { encodedHistorySize, MAX_SESSION_HISTORY_BYTES, SessionHistoryBudget } from './historyBudget';

describe('SessionHistoryBudget (#383)', () => {
  it('evicts the oldest ready history entry across contexts to stay within 32 MiB', () => {
    const budget = new SessionHistoryBudget();
    const retained = new Set<string>();
    const add = (id: string, bytes: number) => {
      const registered = budget.register({
        id,
        bytes,
        sequence: budget.nextSequence(),
        protected: false,
        evict: () => {
          retained.delete(id);
          budget.remove(id);
        },
      });
      if (registered) retained.add(id);
      return registered;
    };
    const elevenMiB = 11 * 1024 * 1024;

    expect(add('database-a', elevenMiB)).toBe(true);
    expect(add('linked-view-b', elevenMiB)).toBe(true);
    expect(add('page-c', elevenMiB)).toBe(true);

    expect([...retained]).toEqual(['linked-view-b', 'page-c']);
    expect(budget.entryCount).toBe(2);
    expect(budget.usedBytes).toBe(22 * 1024 * 1024);
    expect(budget.usedBytes).toBeLessThanOrEqual(MAX_SESSION_HISTORY_BYTES);
  });

  it('keeps pending entries safe and refuses additions when only protected history fills the budget', () => {
    const budget = new SessionHistoryBudget();
    const register = (id: string, bytes: number, sequence: number) =>
      budget.register({ id, bytes, sequence, protected: true, evict: () => budget.remove(id) });

    expect(register('pending-a', 20 * 1024 * 1024, budget.nextSequence())).toBe(true);
    expect(register('pending-b', 13 * 1024 * 1024, budget.nextSequence())).toBe(false);
    expect(budget.entryCount).toBe(1);
    expect(budget.usedBytes).toBe(20 * 1024 * 1024);
  });

  it('measures serialized history in UTF-8 bytes', () => {
    expect(encodedHistorySize({ text: 'é🙂' })).toBe(new TextEncoder().encode('{"text":"é🙂"}').byteLength);
  });
});
