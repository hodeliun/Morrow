import type { PageId } from '../core/model';
import { encodedHistorySize } from './historyBudget';
import type { SessionHistoryBudget } from './historyBudget';

export type PilotDataHistoryDirection = 'undo' | 'redo';

export type PilotDataHistoryCellValue =
  | { readonly present: false; readonly value: null }
  | { readonly present: true; readonly value: number | string | boolean | readonly string[] | null };

export interface PilotDataHistoryCellChange {
  readonly rowId: PageId;
  readonly propertyId: string;
  readonly before: PilotDataHistoryCellValue;
  readonly after: PilotDataHistoryCellValue;
}

export interface PilotDataHistoryBatchEntry {
  readonly kind: 'batch';
  readonly changes: readonly PilotDataHistoryCellChange[];
}

export type PilotDataHistoryEntry = PilotDataHistoryCellChange | PilotDataHistoryBatchEntry;

export function isPilotDataHistoryBatch(entry: PilotDataHistoryEntry): entry is PilotDataHistoryBatchEntry {
  return 'kind' in entry && entry.kind === 'batch';
}

export interface PilotDataHistorySnapshot {
  readonly canUndo: boolean;
  readonly canRedo: boolean;
}

interface StoredEntry {
  id: string;
  databaseId: PageId;
  entry: PilotDataHistoryEntry;
  direction: PilotDataHistoryDirection;
  sequence: number;
  commitCandidate: number;
  bytes: number;
  protection: 'ready' | 'pending' | 'conflict';
}

interface DatabaseHistory {
  undo: StoredEntry[];
  redo: StoredEntry[];
}

export const MAX_DATA_HISTORY_STEPS_PER_DATABASE = 10;

/** Short-lived, session-scoped data-cell history. Nothing in this type is persisted to the vault. */
export class PilotDataHistory {
  private readonly databases = new Map<PageId, DatabaseHistory>();
  private readonly entries = new Map<string, StoredEntry>();
  private committedRevision = 0;

  constructor(private readonly budget: SessionHistoryBudget) {}

  snapshot(databaseId: PageId): PilotDataHistorySnapshot {
    const history = this.databases.get(databaseId);
    return {
      canUndo: canStep(history?.undo),
      canRedo: canStep(history?.redo),
    };
  }

  peek(databaseId: PageId, direction: PilotDataHistoryDirection): PilotDataHistoryEntry | null {
    return this.peekRecord(databaseId, direction)?.entry ?? null;
  }

  sequence(databaseId: PageId, direction: PilotDataHistoryDirection): number | null {
    return this.peekRecord(databaseId, direction)?.sequence ?? null;
  }

  record(databaseId: PageId, entry: PilotDataHistoryEntry, commitCandidate = 0): void {
    let history = this.databases.get(databaseId);
    if (!history) {
      history = { undo: [], redo: [] };
      this.databases.set(databaseId, history);
    }
    this.clearStack(history.redo);
    this.databases.set(databaseId, history);
    const frozen = freezeEntry(entry);
    const stored: StoredEntry = {
      id: randomId(),
      databaseId,
      entry: frozen,
      direction: 'undo',
      sequence: this.budget.nextSequence(),
      commitCandidate,
      bytes: encodedHistorySize(frozen),
      protection: commitCandidate > this.committedRevision ? 'pending' : 'ready',
    };
    const registered = this.budget.register(this.budgetRegistration(stored));
    if (!registered) return;
    // Registering may evict the final prior step for this database, which removes its map entry.
    this.databases.set(databaseId, history);
    this.entries.set(stored.id, stored);
    history.undo.push(stored);
    this.trim(history.undo);
  }

  canCommitMove(
    databaseId: PageId,
    direction: PilotDataHistoryDirection,
    entry: PilotDataHistoryEntry,
  ): boolean {
    return this.peekRecord(databaseId, direction)?.entry === entry;
  }

  /** Moves only the exact entry previously peeked after its validated state restoration succeeds. */
  commitMove(
    databaseId: PageId,
    direction: PilotDataHistoryDirection,
    entry: PilotDataHistoryEntry,
    commitCandidate: number,
  ): boolean {
    const history = this.databases.get(databaseId);
    const from = direction === 'undo' ? history?.undo : history?.redo;
    const stored = from?.at(-1);
    if (!history || !from || stored?.entry !== entry) return false;
    from.pop();
    const to = direction === 'undo' ? history.redo : history.undo;
    stored.direction = direction === 'undo' ? 'redo' : 'undo';
    stored.sequence = this.budget.nextSequence();
    stored.commitCandidate = commitCandidate;
    stored.protection = commitCandidate > this.committedRevision ? 'pending' : 'ready';
    to.push(stored);
    this.budget.update(stored.id, {
      sequence: stored.sequence,
      protected: stored.protection !== 'ready',
    });
    this.trim(to);
    return true;
  }

  markConflict(databaseId: PageId, direction: PilotDataHistoryDirection, entry: PilotDataHistoryEntry): void {
    const stored = this.peekRecord(databaseId, direction);
    if (!stored || stored.entry !== entry) return;
    stored.protection = 'conflict';
    this.budget.update(stored.id, { protected: true });
  }

  setCommittedRevision(revision: number): void {
    this.committedRevision = Math.max(this.committedRevision, revision);
    for (const stored of this.entries.values()) {
      if (stored.protection === 'conflict') continue;
      stored.protection = stored.commitCandidate > this.committedRevision ? 'pending' : 'ready';
      this.budget.update(stored.id, { protected: stored.protection !== 'ready' });
    }
  }

  invalidate(databaseId: PageId): void {
    const history = this.databases.get(databaseId);
    if (!history) return;
    this.clearStack(history.undo);
    this.clearStack(history.redo);
    this.databases.delete(databaseId);
  }

  /** Drops only redo cells that overlap a new edit from another editing surface. */
  invalidateCells(
    databaseId: PageId,
    cells: readonly Pick<PilotDataHistoryCellChange, 'rowId' | 'propertyId'>[],
  ): void {
    if (cells.length === 0) return;
    const history = this.databases.get(databaseId);
    if (!history) return;
    const changed = new Set(cells.map(({ rowId, propertyId }) => `${rowId}\0${propertyId}`));
    for (const stored of [...history.redo]) {
      const changes = isPilotDataHistoryBatch(stored.entry) ? stored.entry.changes : [stored.entry];
      if (changes.some(({ rowId, propertyId }) => changed.has(`${rowId}\0${propertyId}`)))
        this.removeEntry(stored);
    }
  }

  clear(): void {
    for (const stored of this.entries.values()) this.budget.remove(stored.id);
    this.entries.clear();
    this.databases.clear();
  }

  private peekRecord(databaseId: PageId, direction: PilotDataHistoryDirection): StoredEntry | null {
    const history = this.databases.get(databaseId);
    const stack = direction === 'undo' ? history?.undo : history?.redo;
    return stack?.at(-1) ?? null;
  }

  private trim(stack: StoredEntry[]): void {
    while (stack.length > MAX_DATA_HISTORY_STEPS_PER_DATABASE) this.removeEntry(stack[0]!);
  }

  private clearStack(stack: StoredEntry[]): void {
    for (const stored of [...stack]) this.removeEntry(stored);
  }

  private removeEntry(stored: StoredEntry): void {
    if (!this.entries.delete(stored.id)) return;
    const history = this.databases.get(stored.databaseId);
    if (history) {
      removeFromStack(history.undo, stored.id);
      removeFromStack(history.redo, stored.id);
      if (!history.undo.length && !history.redo.length) this.databases.delete(stored.databaseId);
    }
    this.budget.remove(stored.id);
  }

  private budgetRegistration(stored: StoredEntry) {
    return {
      id: stored.id,
      bytes: stored.bytes,
      sequence: stored.sequence,
      protected: stored.protection !== 'ready',
      evict: () => this.removeEntry(stored),
    };
  }
}

function randomId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function canStep(stack: StoredEntry[] | undefined): boolean {
  const top = stack?.at(-1);
  return Boolean(top && top.protection !== 'conflict');
}

function freezeCellValue(value: PilotDataHistoryCellValue): PilotDataHistoryCellValue {
  if (value.present && Array.isArray(value.value)) {
    return Object.freeze({ present: true, value: Object.freeze([...value.value]) });
  }
  return Object.freeze({ ...value });
}

function freezeCellChange(change: PilotDataHistoryCellChange): PilotDataHistoryCellChange {
  return Object.freeze({
    rowId: change.rowId,
    propertyId: change.propertyId,
    before: freezeCellValue(change.before),
    after: freezeCellValue(change.after),
  });
}

function freezeEntry(entry: PilotDataHistoryEntry): PilotDataHistoryEntry {
  if (isPilotDataHistoryBatch(entry)) {
    return Object.freeze({
      kind: 'batch' as const,
      changes: Object.freeze(entry.changes.map(freezeCellChange)),
    });
  }
  return freezeCellChange(entry);
}

function removeFromStack(stack: StoredEntry[], id: string): void {
  const index = stack.findIndex((candidate) => candidate.id === id);
  if (index >= 0) stack.splice(index, 1);
}
