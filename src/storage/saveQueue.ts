import type { Changes } from '../core/commands';
import type { PageId, Snapshot, WorkspaceState } from '../core/model';
import { errorMessage } from '../core/result';
import { WorkspaceWriteError } from './repository';
import type { WriteBatch } from './repository';

export type SaveState = 'saved' | 'pending' | 'saving' | 'error';

export interface SaveStatus {
  state: SaveState;
  lastSavedAt: number | null;
  error: string | null;
  errorCode: string | null;
  failures: number;
}

export interface SaveQueueOptions {
  // versions to store alongside the documents being written
  snapshotsFor?: (docIds: PageId[], state: WorkspaceState) => Snapshot[];
  onSnapshotsWritten?: (snapshots: Snapshot[]) => void;
  delayMs?: number;
  // how long a quiet change, such as when a page was last opened, waits before it is written
  quietDelayMs?: number;
  maxRetryMs?: number;
  now?: () => number;
  // serialize the snapshot and write together when the session has other exclusive writers
  serialize?: (write: () => Promise<void>) => Promise<void>;
}

// batches changed records into serialised writes and keeps failed ones until they land
export class SaveQueue {
  private readonly dirtyPages = new Set<PageId>();
  private readonly dirtyDocs = new Set<PageId>();
  private readonly dirtyFileRetargets = new Set<PageId>();
  private readonly removed = new Set<PageId>();
  private readonly checkPages = new Set<PageId>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;
  private listeners = new Set<() => void>();
  private current: SaveStatus = {
    state: 'saved',
    lastSavedAt: null,
    error: null,
    errorCode: null,
    failures: 0,
  };
  private readonly delayMs: number;
  private readonly maxRetryMs: number;
  private readonly now: () => number;
  private readonly options: SaveQueueOptions;
  private writing = new Set<PageId>();
  // pages whose only change is a quiet one. they are written later, without showing as saving
  private readonly quiet = new Set<PageId>();
  private readonly quietDelayMs: number;
  private retryBlocked = false;
  private disposed = false;
  private rowMoveRecovery: WriteBatch['rowMoveRecovery'] | null = null;
  private reciprocalRowBatchRecovery: WriteBatch['reciprocalRowBatchRecovery'] | null = null;
  private lastFailureBeforeMutation = false;
  private revisionClock = 0;
  private committedRevisionClock = 0;

  constructor(
    private readonly writer: { write(batch: WriteBatch): Promise<void> },
    private readonly getState: () => WorkspaceState,
    options: SaveQueueOptions = {},
  ) {
    // a moment after the last edit rather than at every pause between words
    this.delayMs = options.delayMs ?? 1500;
    this.quietDelayMs = options.quietDelayMs ?? Math.max(this.delayMs, 20_000);
    this.maxRetryMs = options.maxRetryMs ?? 30_000;
    this.now = options.now ?? Date.now;
    this.options = options;
  }

  get status(): SaveStatus {
    return this.current;
  }

  /** Monotonic candidate for each non-quiet queued mutation. */
  get revision(): number {
    return this.revisionClock;
  }

  /** Highest queued-mutation candidate included in a successful write. */
  get committedRevision(): number {
    return this.committedRevisionClock;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // true while the page has changes that are not on disk yet, edits made elsewhere must not replace them
  isDirty(id: PageId): boolean {
    const hasPendingWrite =
      this.dirtyPages.has(id) || this.dirtyDocs.has(id) || this.removed.has(id) || this.writing.has(id);
    if (!hasPendingWrite) return false;
    const quietOnly =
      this.quiet.has(id) &&
      this.dirtyPages.has(id) &&
      !this.dirtyDocs.has(id) &&
      !this.removed.has(id) &&
      !this.writing.has(id) &&
      this.current.state !== 'error';
    return !quietOnly;
  }

  isQuietPending(id: PageId): boolean {
    return this.quiet.has(id) && this.dirtyPages.has(id) && !this.isDirty(id);
  }

  hasPending(): boolean {
    return (
      this.dirtyPages.size + this.dirtyDocs.size + this.dirtyFileRetargets.size + this.removed.size > 0 ||
      this.inFlight !== null
    );
  }

  get failedBeforeMutation(): boolean {
    return this.lastFailureBeforeMutation && this.current.state === 'error';
  }

  /** Drop an isolated staged batch only when its guarded preflight failed before any mutation. */
  discardPreMutationConflict(beforeSaved?: () => void): boolean {
    if (this.current.errorCode !== 'save-conflict') return false;
    return this.discardPreMutationFailure(beforeSaved);
  }

  /** Drop a staged batch only when its writer confirmed that no file mutation started. */
  discardPreMutationFailure(
    beforeSaved?: () => void,
    expectedBatch?: {
      revision: number;
      changes: Changes;
      reciprocalRowBatchPhase: NonNullable<WriteBatch['reciprocalRowBatchRecovery']>['phase'];
    },
  ): boolean {
    const matches = (actual: ReadonlySet<PageId>, expected: ReadonlySet<PageId>) =>
      actual.size === expected.size && [...expected].every((id) => actual.has(id));
    if (
      this.inFlight !== null ||
      this.writing.size > 0 ||
      this.dirtyFileRetargets.size > 0 ||
      !this.failedBeforeMutation ||
      (expectedBatch && (
        this.revisionClock !== expectedBatch.revision ||
        this.rowMoveRecovery !== null ||
        this.reciprocalRowBatchRecovery?.phase !== expectedBatch.reciprocalRowBatchPhase ||
        !matches(this.dirtyPages, expectedBatch.changes.pages) ||
        !matches(this.dirtyDocs, expectedBatch.changes.docs) ||
        !matches(this.removed, expectedBatch.changes.removed)
      ))
    ) return false;
    this.clearTimer();
    this.dirtyPages.clear();
    this.dirtyDocs.clear();
    this.removed.clear();
    this.checkPages.clear();
    this.quiet.clear();
    this.rowMoveRecovery = null;
    this.reciprocalRowBatchRecovery = null;
    this.retryBlocked = false;
    this.lastFailureBeforeMutation = false;
    beforeSaved?.();
    this.setStatus({
      ...this.current,
      state: 'saved',
      error: null,
      errorCode: null,
      failures: 0,
    });
    return true;
  }

  private hasNonQuietPendingChanges(): boolean {
    return (
      this.dirtyDocs.size + this.dirtyFileRetargets.size + this.removed.size > 0 ||
      [...this.dirtyPages].some((id) => !this.quiet.has(id))
    );
  }

  // a quiet change, like a page being opened, is written with the next real save or after a while, and the
  // save status never shows it, opening pages is not editing them
  enqueue(
    changes: Changes,
    quiet = false,
    checkPages: PageId[] = [],
    rowMoveRecovery?: WriteBatch['rowMoveRecovery'],
    reciprocalRowBatchRecovery?: WriteBatch['reciprocalRowBatchRecovery'],
  ): void {
    if (this.disposed) return;
    if (quiet) {
      let added = false;
      for (const id of changes.pages)
        if (!this.isDirty(id) && !this.quiet.has(id)) {
          this.dirtyPages.add(id);
          this.quiet.add(id);
          added = true;
        }
      if (added && this.timer === null && this.inFlight === null && !this.retryBlocked)
        this.schedule(this.current.state === 'error' ? this.retryDelay() : this.quietDelayMs);
      return;
    }
    this.revisionClock += 1;
    this.retryBlocked = false;
    this.lastFailureBeforeMutation = false;
    if (rowMoveRecovery) this.rowMoveRecovery = rowMoveRecovery;
    if (reciprocalRowBatchRecovery) this.reciprocalRowBatchRecovery = reciprocalRowBatchRecovery;
    for (const id of checkPages) this.checkPages.add(id);
    for (const id of [...changes.pages, ...changes.docs, ...changes.removed]) this.quiet.delete(id);
    for (const id of changes.pages) this.dirtyPages.add(id);
    for (const id of changes.docs) this.dirtyDocs.add(id);
    for (const id of changes.removed) {
      this.removed.add(id);
      this.dirtyPages.delete(id);
      this.dirtyDocs.delete(id);
      this.dirtyFileRetargets.delete(id);
    }
    if (!this.hasPending()) return;
    if (this.current.state !== 'error') this.setStatus({ ...this.current, state: 'pending' });
    this.schedule(this.current.state === 'error' ? this.retryDelay() : this.delayMs);
  }

  // File-reference retargets need a save but are not user edits. External changes can be accepted and
  // incorporated before retrying the retarget.
  enqueueFileRetargets(ids: readonly PageId[]): void {
    if (this.disposed || ids.length === 0) return;
    for (const id of ids) this.dirtyFileRetargets.add(id);
    this.retryBlocked = false;
    this.lastFailureBeforeMutation = false;
    if (this.current.state !== 'error') this.setStatus({ ...this.current, state: 'pending' });
    this.schedule(this.current.state === 'error' ? this.retryDelay() : this.delayMs);
  }

  // writes everything outstanding now, resolves true when nothing is left unsaved
  async flush(): Promise<boolean> {
    this.clearTimer();
    while (this.inFlight) await this.inFlight;
    if (this.dirtyPages.size + this.dirtyDocs.size + this.dirtyFileRetargets.size + this.removed.size > 0) {
      this.inFlight = this.writeOnce();
      await this.inFlight;
    }
    return !this.hasPending();
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.listeners.clear();
  }

  private async writeOnce(): Promise<void> {
    const pages = [...this.dirtyPages];
    const docs = [...this.dirtyDocs];
    const fileRetargets = [...this.dirtyFileRetargets];
    const removed = [...this.removed];
    const checkPages = [...this.checkPages];
    const rowMoveRecovery = this.rowMoveRecovery;
    const reciprocalRowBatchRecovery = this.reciprocalRowBatchRecovery;
    this.rowMoveRecovery = null;
    this.reciprocalRowBatchRecovery = null;
    this.dirtyPages.clear();
    this.dirtyDocs.clear();
    this.dirtyFileRetargets.clear();
    this.removed.clear();
    this.checkPages.clear();
    const quietPages = new Set(pages.filter((id) => this.quiet.has(id)));
    const quietOnly =
      pages.length > 0 &&
      docs.length === 0 &&
      fileRetargets.length === 0 &&
      removed.length === 0 &&
      quietPages.size === pages.length;
    this.quiet.clear();
    this.writing = new Set([...pages, ...docs, ...removed]);
    const writtenBatch: { value: WriteBatch | null; revision: number } = {
      value: null,
      // Capture before notifying subscribers; a saving listener can synchronously enqueue a later batch.
      revision: this.revisionClock,
    };
    if (!quietOnly) this.setStatus({ ...this.current, state: 'saving' });

    try {
      const write = async () => {
        // The session may serialize with another direct write. Capture the latest state only after
        // acquiring that slot so a queued batch cannot restore metadata from before that write.
        const state = this.getState();
        const batch: WriteBatch = {
          pages: [],
          docs: [],
          removed: [],
          ...(fileRetargets.length > 0 ? { fileRetargets } : {}),
          quietPageIds: [...quietPages].filter((id) => state.pages[id]),
          ...(checkPages.length > 0 ? { checkPages } : {}),
          ...(rowMoveRecovery ? { rowMoveRecovery } : {}),
          ...(reciprocalRowBatchRecovery ? { reciprocalRowBatchRecovery } : {}),
          state,
        };
        for (const id of pages) {
          const page = state.pages[id];
          if (page) batch.pages.push(page);
        }
        for (const id of docs) {
          const doc = state.docs[id];
          if (doc) batch.docs.push({ id, doc });
        }
        for (const id of removed) if (!state.pages[id]) batch.removed.push(id);
        batch.snapshots = this.options.snapshotsFor?.(
          batch.docs.map((record) => record.id),
          state,
        );
        writtenBatch.value = batch;
        await this.writer.write(batch);
      };
      if (this.options.serialize) await this.options.serialize(write);
      else await write();
      const snapshots = writtenBatch.value?.snapshots;
      if (snapshots?.length) this.options.onSnapshotsWritten?.(snapshots);
      this.committedRevisionClock = Math.max(this.committedRevisionClock, writtenBatch.revision);
      this.writing.clear();
      this.inFlight = null;
      const more =
        this.dirtyPages.size + this.dirtyDocs.size + this.dirtyFileRetargets.size + this.removed.size > 0;
      const moreReal = this.hasNonQuietPendingChanges();
      if (!quietOnly || this.current.state === 'error')
        this.setStatus({
          state: moreReal ? 'pending' : 'saved',
          lastSavedAt: quietOnly ? this.current.lastSavedAt : this.now(),
          error: null,
          errorCode: null,
          failures: 0,
        });
      this.retryBlocked = false;
      this.lastFailureBeforeMutation = false;
      if (more && this.timer === null) this.schedule(moreReal ? this.delayMs : this.quietDelayMs);
    } catch (error) {
      // put the ids back so the next attempt writes the latest version of each record
      for (const id of checkPages) this.checkPages.add(id);
      if (rowMoveRecovery) this.rowMoveRecovery ??= rowMoveRecovery;
      if (reciprocalRowBatchRecovery) this.reciprocalRowBatchRecovery ??= reciprocalRowBatchRecovery;
      for (const id of docs) if (!this.removed.has(id)) this.dirtyDocs.add(id);
      for (const id of fileRetargets) if (!this.removed.has(id)) this.dirtyFileRetargets.add(id);
      for (const id of removed) this.removed.add(id);
      for (const id of pages) {
        if (this.removed.has(id)) {
          this.dirtyPages.delete(id);
          this.quiet.delete(id);
          continue;
        }
        const newerNonQuiet =
          (this.dirtyPages.has(id) && !this.quiet.has(id)) || this.dirtyDocs.has(id);
        this.dirtyPages.add(id);
        if (quietPages.has(id) && !newerNonQuiet) this.quiet.add(id);
        else this.quiet.delete(id);
      }
      this.writing.clear();
      this.inFlight = null;
      const nonRetryable = error instanceof WorkspaceWriteError && !error.retryable;
      this.retryBlocked = nonRetryable;
      this.lastFailureBeforeMutation = error instanceof WorkspaceWriteError && error.beforeMutation;
      this.setStatus({
        ...this.current,
        state: 'error',
        error: errorMessage(error),
        errorCode: error instanceof WorkspaceWriteError ? error.code : 'save-failed',
        failures: this.current.failures + 1,
      });
      if (!nonRetryable) this.schedule(this.retryDelay());
    }
  }

  private retryDelay(): number {
    return Math.min(this.maxRetryMs, 1000 * 2 ** Math.max(0, this.current.failures - 1));
  }

  private schedule(delay: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, delay);
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private setStatus(status: SaveStatus): void {
    this.current = status;
    for (const listener of this.listeners) listener();
  }
}
