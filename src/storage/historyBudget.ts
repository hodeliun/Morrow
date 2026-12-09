export const MAX_SESSION_HISTORY_BYTES = 32 * 1024 * 1024;

export interface HistoryBudgetRegistration {
  id: string;
  bytes: number;
  sequence: number;
  protected: boolean;
  evict: () => void;
}

/** Tracks the memory used by all undo histories owned by one workspace session. */
export class SessionHistoryBudget {
  private readonly entries = new Map<string, HistoryBudgetRegistration>();
  private total = 0;
  private sequence = 0;

  get usedBytes(): number {
    return this.total;
  }

  get entryCount(): number {
    return this.entries.size;
  }

  nextSequence(): number {
    this.sequence += 1;
    return this.sequence;
  }

  register(entry: HistoryBudgetRegistration): boolean {
    if (this.entries.has(entry.id)) return true;
    const bytes = normalizedBytes(entry.bytes);
    if (bytes > MAX_SESSION_HISTORY_BYTES || !this.makeRoom(bytes)) return false;
    this.entries.set(entry.id, { ...entry, bytes });
    this.total += bytes;
    return true;
  }

  update(id: string, change: { bytes?: number; protected?: boolean; sequence?: number }): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    if (change.bytes !== undefined) {
      const bytes = normalizedBytes(change.bytes);
      const increase = bytes - entry.bytes;
      if (increase > 0 && !this.makeRoom(increase, id)) {
        entry.evict();
        return;
      }
      this.total += bytes - entry.bytes;
      entry.bytes = bytes;
    }
    if (change.protected !== undefined) entry.protected = change.protected;
    if (change.sequence !== undefined) entry.sequence = change.sequence;
    if (!entry.protected) this.makeRoom(0);
  }

  remove(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    this.total -= entry.bytes;
  }

  clear(): void {
    this.entries.clear();
    this.total = 0;
  }

  private makeRoom(requiredBytes: number, excludedId?: string): boolean {
    while (this.total + requiredBytes > MAX_SESSION_HISTORY_BYTES) {
      const candidate = [...this.entries.values()]
        .filter((entry) => entry.id !== excludedId && !entry.protected && entry.bytes > 0)
        .sort((left, right) => left.sequence - right.sequence)[0];
      if (!candidate) return false;
      const before = this.total;
      candidate.evict();
      // An eviction callback must unregister the item it removed from its owning stack.
      if (this.total >= before) return false;
    }
    return true;
  }
}

export function encodedHistorySize(value: unknown): number {
  let encoded: string;
  try {
    encoded = JSON.stringify(value) ?? '';
  } catch {
    return MAX_SESSION_HISTORY_BYTES + 1;
  }
  return new TextEncoder().encode(encoded).byteLength;
}

function normalizedBytes(bytes: number): number {
  return Number.isFinite(bytes) && bytes > 0 ? Math.ceil(bytes) : 0;
}
