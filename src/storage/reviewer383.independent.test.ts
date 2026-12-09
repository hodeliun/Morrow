import { describe, it, expect } from 'vitest';
import { emptyWorkspace } from '../core/model';
import { SessionHistoryBudget } from './historyBudget';
import { PilotDataHistory } from './pilotDataHistory';
import { SaveQueue } from './saveQueue';

describe('independent reviewer regression probes', () => {
  it('keeps the new data step after budget evicts the only old step in the same database', () => {
    const budget = new SessionHistoryBudget();
    const history = new PilotDataHistory(budget);
    history.record('db', {
      rowId: 'row', propertyId: 'value',
      before: { present: true, value: 'a' },
      after: { present: true, value: 'b'.repeat(17 * 1024 * 1024) },
    }, 1);
    history.setCommittedRevision(1);
    expect(history.snapshot('db').canUndo).toBe(true);
    history.record('db', {
      rowId: 'row', propertyId: 'value',
      before: { present: true, value: 'b'.repeat(17 * 1024 * 1024) },
      after: { present: true, value: 'c' },
    }, 2);
    expect(budget.entryCount).toBe(1);
    expect(history.peek('db', 'undo')).toMatchObject({ after: { value: 'c' } });
  });

  it('never credits a reentrant saving-listener enqueue excluded from the extracted batch', async () => {
    const state = emptyWorkspace();
    const seen: string[][] = [];
    const queue = new SaveQueue({
      async write(batch) { seen.push(batch.removed); },
    }, () => state, { delayMs: 100000, serialize: async (write) => { await write(); } });
    let reentered = false;
    const enqueueRemove = (id: string) => queue.enqueue({
      pages: new Set(), docs: new Set(), removed: new Set([id]),
    });
    queue.subscribe(() => {
      if (reentered || queue.status.state !== 'saving') return;
      reentered = true;
      enqueueRemove('late');
    });
    try {
      enqueueRemove('first');
      expect(await queue.flush()).toBe(false);
      expect(seen).toEqual([['first']]);
      expect(queue.revision).toBe(2);
      expect(queue.committedRevision).toBe(1);
    } finally { queue.dispose(); }
  });

  it('does not commit a reentrant enqueue when the extracted write fails', async () => {
    const state = emptyWorkspace();
    const seen: string[][] = [];
    const queue = new SaveQueue({
      async write(batch) { seen.push(batch.removed); throw new Error('disk failed'); },
    }, () => state, { delayMs: 100000, serialize: async (write) => { await write(); } });
    let reentered = false;
    const enqueueRemove = (id: string) => queue.enqueue({
      pages: new Set(), docs: new Set(), removed: new Set([id]),
    });
    queue.subscribe(() => {
      if (reentered || queue.status.state !== 'saving') return;
      reentered = true;
      enqueueRemove('late');
    });
    try {
      enqueueRemove('first');
      expect(await queue.flush()).toBe(false);
      expect(seen).toEqual([['first']]);
      expect(queue.revision).toBe(2);
      expect(queue.committedRevision).toBe(0);
      expect(queue.hasPending()).toBe(true);
    } finally { queue.dispose(); }
  });
});
