import { openDB } from 'idb';
import type { DBSchema, IDBPDatabase } from 'idb';
import { snapshotsToPrune } from '../core/history';
import { readWorkspace } from '../core/migrations';
import type { LoadedWorkspace } from '../core/migrations';
import { SCHEMA_VERSION } from '../core/model';
import type { DocNode, FileId, FileMeta, PageId, PageMeta, Snapshot, WorkspaceState } from '../core/model';
import type { NoteStyle } from '../core/noteStyle';
import type {
  ExplicitMorrowNoteStyleSnapshot,
  MorrowNoteStyleRestoreContext,
} from '../core/vault/frontmatter';
import { errorMessage, fail, ok } from '../core/result';
import type { AttachmentLayout } from '../core/vault/paths';
import type { VaultCatalogFileVersion } from './vaultBridge';
import type { Result } from '../core/result';
import type { ReciprocalRowBatchPhase } from './reciprocalRowBatchRecovery';

export interface WriteBatch {
  pages: PageMeta[];
  docs: Array<{ id: PageId; doc: DocNode }>;
  removed: PageId[];
  /** Pages whose file references must be rewritten after a resource was renamed. */
  fileRetargets?: PageId[];
  /** Pages whose only queued change is navigation metadata such as lastOpenedAt. */
  quietPageIds?: PageId[];
  /** Pages that must remain unchanged on disk while applying related row edits. */
  checkPages?: PageId[];
  /** One isolated note-style write; it can not share a batch with other workspace mutations. */
  noteStylePages?: PageId[];
  /** One isolated conditional inverse for the most recent style batch. */
  noteStyleRestore?: NoteStyleRestore;
  /** A cross-database row move that requires a durable replay journal. */
  rowMoveRecovery?: {
    /** Legacy #439 one-row intent. Kept readable by existing storage and journal v1. */
    rowId?: PageId;
    /** #440 bounded batch intent. Rows are ordered as they should appear in the destination. */
    rowIds?: PageId[];
    sourceDatabaseId: PageId;
    destinationDatabaseId: PageId;
    mappings: Record<string, string>;
  };
  /** One reciprocal row duplication, undo, or restore batch with its own file recovery journal. */
  reciprocalRowBatchRecovery?: { phase: ReciprocalRowBatchPhase };
  snapshots?: Snapshot[];
  // the whole workspace at the time of the write, file based storage lays out pages from it
  state?: WorkspaceState;
}

export interface InheritedNoteStyleRestore {
  readonly kind: 'restore-inherited';
  readonly pageId: PageId;
  readonly appliedStyle: NoteStyle;
  readonly context: MorrowNoteStyleRestoreContext;
}

export interface ExplicitNoteStyleRestore {
  readonly kind: 'restore-explicit';
  readonly pageId: PageId;
  readonly appliedStyle: NoteStyle;
  readonly context: ExplicitMorrowNoteStyleSnapshot;
}

export type NoteStyleRestore = InheritedNoteStyleRestore | ExplicitNoteStyleRestore;

export type NoteStyleRestoreContext =
  | { readonly kind: 'inherited'; readonly context: MorrowNoteStyleRestoreContext }
  | { readonly kind: 'explicit'; readonly context: ExplicitMorrowNoteStyleSnapshot };

export interface NoteStyleWriteReceipt {
  readonly op: 'check' | 'write';
  readonly restoreContext: NoteStyleRestoreContext | null;
}

/** A storage failure with retry semantics the save queue can preserve across its timer. */
export class WorkspaceWriteError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly beforeMutation = false,
  ) {
    super(message);
    this.name = 'WorkspaceWriteError';
  }
}

// pages changed by another app while morrow was open
export interface ExternalPatch {
  pages: PageMeta[];
  docs: Record<PageId, DocNode>;
  removed: PageId[];
  unreadable: PageId[];
  readable: PageId[];
  protectedPages?: Record<PageId, string>;
  /** Clears stale protection messages without making a still-unreadable page readable. */
  clearProtected?: PageId[];
  /** A page is applied only if every listed page was accepted from this patch first. */
  requiresAccepted?: Record<PageId, PageId[]>;
}

export interface StoredFile {
  meta: FileMeta;
  data: ArrayBuffer;
}

export interface FilePlace {
  pageId: PageId | null;
  layout: AttachmentLayout;
}

export interface WorkspaceRepository {
  load(): Promise<Result<LoadedWorkspace & { firstRun: boolean }>>;
  // an optional synchronous preflight lets file storage reject indirect path changes before state commits
  validateWrite?(batch: WriteBatch): string | null;
  /** Rejects deterministic batch row-transfer conflicts before the session stages its optimistic state. */
  preflightRowMoveBatch?(input: {
    state: WorkspaceState;
    rowIds: readonly PageId[];
    sourceDatabaseId: PageId;
    destinationDatabaseId: PageId;
  }): Promise<string | null>;
  // resolves only after the transaction commits, rejects on any failure
  write(batch: WriteBatch): Promise<void>;
  /** Performs an isolated style write and may capture a private source receipt for conditional undo. */
  writeNoteStyle?(
    batch: WriteBatch,
    options: { readonly captureRestoreContext: boolean },
  ): Promise<NoteStyleWriteReceipt>;
  /** Read-only check used by a batch preview to exclude sources the writer cannot safely restore. */
  canWriteNoteStyleSource?(pageId: PageId, style: NoteStyle): boolean;
  markInitialized(): Promise<void>;
  // stores files and returns their metadata, the ids may differ from the ones passed in. storage that
  // keeps files beside notes puts them where the layout says for the page they were added to
  putFiles(files: StoredFile[], place?: FilePlace): Promise<FileMeta[]>;
  // where a file is now, for one whose folder was renamed along with a page since it was read
  currentFileId?(id: FileId): FileId;
  /** Renames one catalog-listed regular file and returns pages whose saved references need retargeting. */
  renameVaultFile?(
    path: string,
    name: string,
    generation: number,
    expected: VaultCatalogFileVersion,
    state: WorkspaceState,
  ): Promise<Result<{ path: string; affectedPages: PageId[] }>>;
  // writes new contents over a stored file, such as a pdf with highlights added. absent where storage can't
  replaceFile?(id: FileId, data: ArrayBuffer): Promise<void>;
  // a url the page can load the file from directly, null when it has to be read into memory
  fileUrl?(id: FileId): string | null;
  // called with changes made outside morrow, returns the pages it accepted
  onExternalChange?(listener: (patch: ExternalPatch) => PageId[]): () => void;
  // a name for the storage location, shown in settings
  readonly location?: string;
  /** Set only by storage that can journal and replay a row move before scanning the vault. */
  readonly supportsRowMoveRecovery?: boolean;
  /** Set only by storage with atomic or journaled reciprocal row batches. */
  readonly supportsReciprocalRowBatchRecovery?: boolean;
  /** Checks durable journal interlocks before staging this operation. */
  preflightRowRecovery?(starting: 'reciprocal-batch' | 'sequenced-duplicate' | 'row-move'): Promise<string | null>;
  // gives storage the live workspace, to read outside edits against unsaved changes
  attachState?(getState: () => WorkspaceState): void;
  // where a page's file lives, relative to the storage location
  pathOf?(id: PageId): string | null;
  /** previews file paths for a state without writing it, when this storage has a file layout */
  previewPagePaths?(state: WorkspaceState): ReadonlyMap<PageId, string | null>;
  // small files of morrow's own beside the pages, such as flashcard progress
  readMeta?(name: string): Promise<string | null>;
  writeMeta?(name: string, text: string, expect?: string | null): Promise<void>;
  // how many saves happened on each day, keyed yyyy-mm-dd
  activity?(): Record<string, number>;
  // password protected pages, only storage that writes files supports them
  unlockPage?(
    id: PageId,
    password: string,
    state: WorkspaceState,
  ): Promise<Result<{ page: PageMeta; doc: DocNode }>>;
  lockPage?(id: PageId): void;
  protectPage?(id: PageId, password: string): Promise<void>;
  unprotectPage?(id: PageId): void;
  getFile(id: FileId): Promise<StoredFile | null>;
  listFiles(): Promise<FileMeta[]>;
  listVaultFiles?(): Promise<FileMeta[]>;
  hasVaultFile?(id: FileId): Promise<boolean>;
  /** Metadata-only regular-file probe. Implementations must not read file contents. */
  listRegularVaultFiles?(ids: readonly FileId[]): Promise<readonly FileId[]>;
  onFilesChange?(listener: () => void): () => void;
  deleteFiles(ids: FileId[]): Promise<void>;
  listSnapshots(pageId: PageId): Promise<Snapshot[]>;
  allSnapshots(): Promise<Snapshot[]>;
  // names a version in page history, or with null for the change deletes it
  changeSnapshot(pageId: PageId, id: string, change: { name: string } | null): Promise<void>;
  close(): void;
}

interface MorrowDB extends DBSchema {
  pages: { key: string; value: PageMeta };
  docs: { key: string; value: { id: PageId; doc: DocNode } };
  meta: { key: string; value: unknown };
  files: { key: string; value: FileMeta & { data: ArrayBuffer } };
  history: { key: string; value: Snapshot; indexes: { pageId: string } };
}

const DB_VERSION = 2;

export async function openRepository(name = 'morrow'): Promise<WorkspaceRepository> {
  const db = await openDB<MorrowDB>(name, DB_VERSION, {
    upgrade(database, oldVersion, _newVersion, transaction) {
      if (oldVersion < 1) {
        database.createObjectStore('pages', { keyPath: 'id' });
        database.createObjectStore('docs', { keyPath: 'id' });
        database.createObjectStore('meta');
        void transaction.objectStore('meta').put(SCHEMA_VERSION, 'schemaVersion');
      }
      // version 2 only adds stores, existing pages are untouched
      if (oldVersion < 2) {
        database.createObjectStore('files', { keyPath: 'id' });
        database.createObjectStore('history', { keyPath: 'id' }).createIndex('pageId', 'pageId');
      }
    },
    blocking() {
      // a newer version of the app wants to upgrade, let it
      db.close();
    },
  });
  return new IndexedDbRepository(db);
}

class IndexedDbRepository implements WorkspaceRepository {
  readonly supportsReciprocalRowBatchRecovery = true;
  constructor(private readonly db: IDBPDatabase<MorrowDB>) {}

  async load(): Promise<Result<LoadedWorkspace & { firstRun: boolean }>> {
    try {
      const tx = this.db.transaction(['pages', 'docs', 'meta'], 'readonly');
      const [pages, docRecords, version, initialized] = await Promise.all([
        tx.objectStore('pages').getAll(),
        tx.objectStore('docs').getAll(),
        tx.objectStore('meta').get('schemaVersion'),
        tx.objectStore('meta').get('initialized'),
        tx.done,
      ]);
      const docs: Record<string, unknown> = {};
      for (const record of docRecords) docs[record.id] = record.doc;
      const storedVersion = typeof version === 'number' ? version : 1;
      const loaded = readWorkspace(storedVersion, { pages, docs });
      if (!loaded.ok) return loaded;
      if (storedVersion < SCHEMA_VERSION) await this.rewrite(loaded.value);
      return ok({ ...loaded.value, firstRun: initialized !== true && pages.length === 0 });
    } catch (error) {
      return fail(`Could not open your workspace: ${errorMessage(error)}`);
    }
  }

  async write(batch: WriteBatch): Promise<void> {
    const tx = this.db.transaction(['pages', 'docs', 'history'], 'readwrite');
    const pages = tx.objectStore('pages');
    const docs = tx.objectStore('docs');
    const history = tx.objectStore('history');
    const byPage = history.index('pageId');
    const requests: Array<Promise<unknown>> = [];
    for (const page of batch.pages) requests.push(pages.put(page));
    for (const record of batch.docs) requests.push(docs.put(record));
    for (const snapshot of batch.snapshots ?? []) requests.push(history.put(snapshot));
    for (const id of batch.removed) {
      requests.push(pages.delete(id), docs.delete(id));
      requests.push(
        byPage.getAllKeys(id).then((keys) => Promise.all(keys.map((key) => history.delete(key)))),
      );
    }
    for (const pageId of new Set((batch.snapshots ?? []).map((snapshot) => snapshot.pageId))) {
      requests.push(
        byPage
          .getAll(pageId)
          .then((all) => Promise.all(snapshotsToPrune(all).map((key) => history.delete(key)))),
      );
    }
    await Promise.all([...requests, tx.done]);
  }

  async markInitialized(): Promise<void> {
    await this.db.put('meta', true, 'initialized');
  }

  async putFiles(files: StoredFile[]): Promise<FileMeta[]> {
    const tx = this.db.transaction('files', 'readwrite');
    await Promise.all([...files.map((file) => tx.store.put({ ...file.meta, data: file.data })), tx.done]);
    return files.map((file) => file.meta);
  }

  async getFile(id: FileId): Promise<StoredFile | null> {
    const record = await this.db.get('files', id);
    if (!record) return null;
    const { data, ...meta } = record;
    return { meta, data };
  }

  async listFiles(): Promise<FileMeta[]> {
    const metas: FileMeta[] = [];
    let cursor = await this.db.transaction('files').store.openCursor();
    while (cursor) {
      const { id, name, type, size, createdAt } = cursor.value;
      metas.push({ id, name, type, size, createdAt });
      cursor = await cursor.continue();
    }
    return metas;
  }

  async listRegularVaultFiles(ids: readonly FileId[]): Promise<readonly FileId[]> {
    const tx = this.db.transaction('files', 'readonly');
    const found = await Promise.all(ids.map(async (id) => (await tx.store.getKey(id)) === id ? id : null));
    await tx.done;
    return found.filter((id): id is FileId => id !== null);
  }

  async readMeta(name: string): Promise<string | null> {
    const tx = this.db.transaction('meta', 'readonly');
    const value = await tx.store.get(name);
    await tx.done;
    return typeof value === 'string' ? value : null;
  }

  async writeMeta(name: string, text: string, expect?: string | null): Promise<void> {
    const tx = this.db.transaction('meta', 'readwrite');
    const store = tx.store;
    const current = await store.get(name);
    const currentText = current === undefined ? null : typeof current === 'string' ? current : null;
    if (expect !== undefined && currentText !== expect) {
      tx.abort();
      try {
        await tx.done;
      } catch {
        // The aborted transaction is the compare-and-swap failure result.
      }
      throw new Error('The recovery metadata changed before it could be updated.');
    }
    await store.put(text, name);
    await tx.done;
  }

  async deleteFiles(ids: FileId[]): Promise<void> {
    const tx = this.db.transaction('files', 'readwrite');
    await Promise.all([...ids.map((id) => tx.store.delete(id)), tx.done]);
  }

  async listSnapshots(pageId: PageId): Promise<Snapshot[]> {
    const all = await this.db.getAllFromIndex('history', 'pageId', pageId);
    return all.sort((a, b) => b.createdAt - a.createdAt);
  }

  async allSnapshots(): Promise<Snapshot[]> {
    return this.db.getAll('history');
  }

  async changeSnapshot(_pageId: PageId, id: string, change: { name: string } | null): Promise<void> {
    if (!change) return this.db.delete('history', id);
    const snapshot = await this.db.get('history', id);
    if (!snapshot) return;
    const { name: _old, ...rest } = snapshot;
    await this.db.put('history', change.name.trim() ? { ...rest, name: change.name.trim() } : rest);
  }

  close(): void {
    this.db.close();
  }

  // writes migrated records back and records the new version in one transaction
  private async rewrite(loaded: LoadedWorkspace): Promise<void> {
    const tx = this.db.transaction(['pages', 'docs', 'meta'], 'readwrite');
    await Promise.all([
      ...loaded.pages.map((page) => tx.objectStore('pages').put(page)),
      ...Object.entries(loaded.docs).map(([id, doc]) => tx.objectStore('docs').put({ id, doc })),
      tx.objectStore('meta').put(SCHEMA_VERSION, 'schemaVersion'),
      tx.done,
    ]);
  }
}
