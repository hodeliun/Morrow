import { applyCommand } from '../core/commands';
import type { Command } from '../core/commands';
import { isDocEmpty } from '../core/doc';
import { snapshotDue } from '../core/history';
import { emptyWorkspace } from '../core/model';
import type { DocNode, FileId, FileMeta, PageId, Snapshot, WorkspaceState } from '../core/model';
import { fail, ok } from '../core/result';
import type { Result } from '../core/result';
import { openRepository } from './repository';
import type { ExternalPatch, FilePlace, StoredFile, WorkspaceRepository, WriteBatch } from './repository';
import { SaveQueue } from './saveQueue';
import type { SaveQueueOptions, SaveStatus } from './saveQueue';

// the single place where commands run, state lives and changes are queued for disk
export class WorkspaceSession {
  private state: WorkspaceState;
  private closed = false;
  private readonly listeners = new Set<() => void>();
  private readonly closeListeners = new Set<() => void>();
  private readonly lastSnapshot = new Map<PageId, number>();
  // what each page held when it was last kept as a version, or when it was opened. a page saved with
  // nothing really different, such as only its edit time, gets no new version
  private readonly lastKept = new Map<PageId, string>();
  private readonly externalListeners = new Set<(patch: ExternalPatch, accepted: PageId[]) => void>();
  // runs before edits made elsewhere are applied, the app saves open editors here
  beforeExternal: () => void = () => {};
  readonly queue: SaveQueue;
  // one write to the vault at a time. a version kept for the assistant while the queue was still saving
  // could otherwise read a page's history before the other write added to it
  private writing: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly repository: WorkspaceRepository,
    initial: WorkspaceState,
    readonly unreadable: Set<PageId>,
    readonly protectedReasons: Map<PageId, string>,
    readonly problems: readonly string[],
    readonly firstRun: boolean,
    options: SaveQueueOptions,
  ) {
    this.state = initial;
    this.queue = new SaveQueue(
      { write: (batch) => this.exclusive(() => repository.write(batch)) },
      () => this.state,
      {
        ...options,
        snapshotsFor: (ids, state) => {
          const now = Date.now();
          return ids
            .filter((id) => {
              const doc = state.docs[id];
              // an empty page has nothing worth going back to, an encrypted one never keeps a plain copy
              return (
                doc &&
                !isDocEmpty(doc) &&
                !state.pages[id]?.encrypted &&
                snapshotDue(this.lastSnapshot.get(id), now) &&
                this.keptKey(id, state) !== (this.lastKept.get(id) ?? this.keptKey(id, initial))
              );
            })
            .map((id) => this.snapshotOf(id, state, now));
        },
        onSnapshotsWritten: (snapshots) => {
          for (const snapshot of snapshots) this.noteKept(snapshot);
        },
      },
    );
    repository.onExternalChange?.((patch) => this.applyExternal(patch));
  }

  get location(): string | null {
    return this.repository.location ?? null;
  }

  get supportsEncryption(): boolean {
    return this.repository.unlockPage !== undefined;
  }

  async unlockPage(id: PageId, password: string): Promise<Result<WorkspaceState>> {
    if (this.protectedReasons.has(id)) return fail(this.protectionMessage(id));
    if (!this.repository.unlockPage) return fail('Encrypted pages need a vault folder.');
    const opened = await this.repository.unlockPage(id, password, this.state);
    if (!opened.ok) return opened;
    this.unreadable.delete(id);
    this.state = {
      pages: { ...this.state.pages, [id]: opened.value.page },
      docs: { ...this.state.docs, [id]: opened.value.doc },
    };
    for (const listener of this.listeners) listener();
    return ok(this.state);
  }

  // saves the page, then forgets its key and its content until it is unlocked again
  async lockPage(id: PageId): Promise<void> {
    if (this.protectedReasons.has(id)) return;
    await this.queue.flush();
    this.repository.lockPage?.(id);
    this.unreadable.add(id);
    const docs = { ...this.state.docs };
    delete docs[id];
    this.state = { pages: this.state.pages, docs };
    for (const listener of this.listeners) listener();
  }

  async protectPage(id: PageId, password: string): Promise<Result<WorkspaceState>> {
    if (!this.repository.protectPage) return fail('Encrypted pages need a vault folder.');
    if (this.unreadable.has(id)) return fail(this.protectionMessage(id));
    await this.queue.flush();
    await this.repository.protectPage(id, password);
    const result = this.execute({ type: 'page.setEncrypted', id, encrypted: true, now: Date.now() });
    if (result.ok) await this.queue.flush();
    return result;
  }

  async unprotectPage(id: PageId): Promise<Result<WorkspaceState>> {
    const result = this.execute({ type: 'page.setEncrypted', id, encrypted: false, now: Date.now() });
    if (!result.ok) return result;
    await this.queue.flush();
    this.repository.unprotectPage?.(id);
    return result;
  }

  readMeta(name: string): Promise<string | null> {
    return this.repository.readMeta?.(name) ?? Promise.resolve(null);
  }

  async writeMeta(name: string, text: string): Promise<void> {
    await this.repository.writeMeta?.(name, text);
  }

  activity(): Record<string, number> {
    return this.repository.activity?.() ?? {};
  }

  pathOf(id: PageId): string | null {
    return this.repository.pathOf?.(id) ?? null;
  }

  fileUrl(id: FileId): string | null {
    return this.repository.fileUrl?.(id) ?? null;
  }

  // whether stored files can be changed in place, as a pdf is when highlighted
  get canReplaceFiles(): boolean {
    return typeof this.repository.replaceFile === 'function';
  }

  async replaceFile(id: FileId, data: ArrayBuffer): Promise<Result<void>> {
    if (!this.repository.replaceFile) return fail('Files kept here cannot be changed.');
    try {
      await this.repository.replaceFile(id, data);
      return ok(undefined);
    } catch (error) {
      return fail(`The file could not be saved: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // a file's id as it is now, the folders of pages can be renamed with the files inside them
  currentFileId(id: FileId): FileId {
    return this.repository.currentFileId?.(id) ?? id;
  }

  onExternal(listener: (patch: ExternalPatch, accepted: PageId[]) => void): () => void {
    this.externalListeners.add(listener);
    return () => this.externalListeners.delete(listener);
  }

  // takes in pages changed by another app, a page with unsaved changes here keeps them
  // and the other version is kept in its history when this one is saved
  applyExternal(patch: ExternalPatch): PageId[] {
    this.beforeExternal();
    const pages = { ...this.state.pages };
    const docs = { ...this.state.docs };
    const accepted: PageId[] = [];
    const acceptedSet = new Set<PageId>();
    const patchPageIds = new Set(patch.pages.map((page) => page.id));
    const pendingPages = patch.pages.filter((page) => !this.queue.isDirty(page.id));
    while (pendingPages.length > 0) {
      let acceptedInPass = false;
      for (let index = 0; index < pendingPages.length;) {
        const page = pendingPages[index]!;
        const dependencies = patch.requiresAccepted?.[page.id] ?? [];
        if (
          dependencies.some((dependency) => !patchPageIds.has(dependency) || !acceptedSet.has(dependency))
        ) {
          index += 1;
          continue;
        }
        const currentPage = this.state.pages[page.id];
        pages[page.id] =
          currentPage && this.queue.isQuietPending(page.id)
            ? { ...page, lastOpenedAt: currentPage.lastOpenedAt }
            : page;
        if (patch.docs[page.id]) docs[page.id] = patch.docs[page.id]!;
        accepted.push(page.id);
        acceptedSet.add(page.id);
        pendingPages.splice(index, 1);
        acceptedInPass = true;
      }
      if (!acceptedInPass) break;
    }
    for (const id of patch.removed) {
      if (this.queue.isDirty(id)) continue;
      delete pages[id];
      delete docs[id];
      accepted.push(id);
      acceptedSet.add(id);
    }
    for (const id of patch.unreadable) if (acceptedSet.has(id)) this.unreadable.add(id);
    for (const id of patch.readable) {
      if (!acceptedSet.has(id)) continue;
      this.unreadable.delete(id);
      this.protectedReasons.delete(id);
    }
    for (const id of patch.clearProtected ?? []) {
      if (acceptedSet.has(id)) this.protectedReasons.delete(id);
    }
    for (const [id, reason] of Object.entries(patch.protectedPages ?? {})) {
      if (acceptedSet.has(id)) this.protectedReasons.set(id, reason);
    }
    for (const id of patch.removed) if (acceptedSet.has(id)) this.protectedReasons.delete(id);
    if (accepted.length > 0) {
      this.state = { pages, docs };
      for (const listener of this.listeners) listener();
    }
    for (const listener of this.externalListeners) listener(patch, accepted);
    return accepted;
  }

  static async open(
    repository?: WorkspaceRepository,
    options: SaveQueueOptions = {},
  ): Promise<Result<WorkspaceSession>> {
    const repo = repository ?? (await openRepository());
    const loaded = await repo.load();
    if (!loaded.ok) return loaded;
    const state = emptyWorkspace();
    const pages = Object.fromEntries(loaded.value.pages.map((page) => [page.id, page]));
    const session = new WorkspaceSession(
      repo,
      { ...state, pages, docs: loaded.value.docs },
      new Set(loaded.value.unreadable),
      new Map(Object.entries(loaded.value.protectedPages ?? {})),
      loaded.value.problems,
      loaded.value.firstRun,
      options,
    );
    repo.attachState?.(session.getState);
    return ok(session);
  }

  getState = (): WorkspaceState => this.state;

  get isClosed(): boolean {
    return this.closed;
  }

  onClose(listener: () => void): () => void {
    if (this.closed) {
      listener();
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get saveStatus(): SaveStatus {
    return this.queue.status;
  }

  execute(command: Command): Result<WorkspaceState> {
    const result = applyCommand(this.state, command);
    if (!result.ok) return result;
    const { state, changes } = result.value;
    if (state === this.state) return ok(state);
    const refusal = this.validateChanges(changes, state);
    if (refusal) return fail(refusal);
    this.state = state;
    this.queue.enqueue(changes, command.type === 'page.markOpened');
    for (const listener of this.listeners) listener();
    return ok(state);
  }

  // runs several commands as one unit, nothing is applied if any of them fails
  executeAll(commands: Command[]): Result<WorkspaceState> {
    let draft = this.state;
    const all = { pages: new Set<PageId>(), docs: new Set<PageId>(), removed: new Set<PageId>() };
    for (const command of commands) {
      const result = applyCommand(draft, command);
      if (!result.ok) return result;
      draft = result.value.state;
      for (const id of result.value.changes.pages) all.pages.add(id);
      for (const id of result.value.changes.docs) all.docs.add(id);
      for (const id of result.value.changes.removed) all.removed.add(id);
    }
    const refusal = this.validateChanges(all, draft);
    if (refusal) return fail(refusal);
    this.state = draft;
    this.queue.enqueue(all);
    for (const listener of this.listeners) listener();
    return ok(draft);
  }

  flush(): Promise<boolean> {
    return this.queue.flush();
  }

  markInitialized(): Promise<void> {
    return this.repository.markInitialized();
  }

  // files are written straight away, a page only references them once they are safely stored
  async addFiles(files: StoredFile[], place?: FilePlace): Promise<Result<FileMeta[]>> {
    try {
      return ok(await this.repository.putFiles(files, place));
    } catch (error) {
      return fail(`The file could not be saved: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  getFile(id: FileId): Promise<StoredFile | null> {
    return this.repository.getFile(id);
  }

  listFiles(): Promise<FileMeta[]> {
    return this.repository.listFiles();
  }

  deleteFiles(ids: FileId[]): Promise<void> {
    if (ids.length > 0 && this.unreadable.size > 0) {
      const id = this.unreadable.values().next().value as PageId;
      return Promise.reject(
        new Error(
          `Files could not be deleted because a protected page may reference them: ${this.protectionMessage(id)}`,
        ),
      );
    }
    return this.repository.deleteFiles(ids);
  }

  listSnapshots(pageId: PageId): Promise<Snapshot[]> {
    return this.repository.listSnapshots(pageId);
  }

  allSnapshots(): Promise<Snapshot[]> {
    return this.repository.allSnapshots();
  }

  changeSnapshot(pageId: PageId, id: string, change: { name: string } | null): Promise<void> {
    if (this.unreadable.has(pageId)) return Promise.reject(new Error(this.protectionMessage(pageId)));
    return this.repository.changeSnapshot(pageId, id, change);
  }

  // earlier versions brought over from another storage, written as they are
  async importSnapshots(snapshots: Snapshot[]): Promise<void> {
    if (snapshots.length === 0) return;
    const protectedSnapshot = snapshots.find((snapshot) => this.unreadable.has(snapshot.pageId));
    if (protectedSnapshot) throw new Error(this.protectionMessage(protectedSnapshot.pageId));
    await this.queue.flush();
    await this.exclusive(() =>
      this.repository.write({ pages: [], docs: [], removed: [], snapshots, state: this.state }),
    );
  }

  // the current content is kept as a version first, so restoring can always be undone
  async restoreSnapshot(snapshot: Snapshot): Promise<Result<WorkspaceState>> {
    if (!this.state.pages[snapshot.pageId]) return fail('That page no longer exists.');
    if (this.unreadable.has(snapshot.pageId)) return fail(this.protectionMessage(snapshot.pageId));
    await this.queue.flush();
    try {
      const current = this.snapshotOf(snapshot.pageId, this.state, Date.now());
      await this.exclusive(() =>
        this.repository.write({ pages: [], docs: [], removed: [], snapshots: [current] }),
      );
      this.noteKept(current);
    } catch (error) {
      return fail(`The current version could not be kept, so nothing was restored: ${String(error)}`);
    }
    const restored = this.execute({
      type: 'page.setDoc',
      id: snapshot.pageId,
      doc: snapshot.doc,
      now: Date.now(),
    });
    // a version kept before properties were part of history leaves them as they are
    if (!restored.ok || (!snapshot.properties && !snapshot.extra)) return restored;
    return this.execute({
      type: 'page.setFields',
      id: snapshot.pageId,
      ...(snapshot.properties ? { properties: snapshot.properties } : {}),
      ...(snapshot.extra ? { extra: snapshot.extra } : {}),
      now: Date.now(),
    });
  }

  // the page as it is now is kept in its history, before the assistant changes it for you
  async keepVersion(pageId: PageId): Promise<void> {
    if (this.unreadable.has(pageId)) return;
    const doc = this.state.docs[pageId];
    if (!doc || isDocEmpty(doc) || this.state.pages[pageId]?.encrypted) return;
    await this.queue.flush();
    // the page as it is was already kept, a second copy of it would only push older versions out
    if (this.lastKept.get(pageId) === this.keptKey(pageId, this.state)) return;
    const current = this.snapshotOf(pageId, this.state, Date.now());
    await this.exclusive(() =>
      this.repository.write({ pages: [], docs: [], removed: [], snapshots: [current] }),
    );
    this.noteKept(current);
  }

  private validateChanges(
    changes: { pages: Set<PageId>; docs: Set<PageId>; removed: Set<PageId> },
    state: WorkspaceState,
  ): string | null {
    const touched = new Set<PageId>([...changes.pages, ...changes.docs, ...changes.removed]);
    for (const id of touched) if (this.unreadable.has(id)) return this.protectionMessage(id);
    const batch: WriteBatch = {
      pages: [...changes.pages].flatMap((id) => (state.pages[id] ? [state.pages[id]!] : [])),
      docs: [...changes.docs].flatMap((id) => (state.docs[id] ? [{ id, doc: state.docs[id]! }] : [])),
      removed: [...changes.removed].filter((id) => !state.pages[id]),
      state,
    };
    return this.repository.validateWrite?.(batch) ?? null;
  }

  private protectionMessage(id: PageId): string {
    const reason = this.protectedReasons.get(id);
    return reason
      ? `This page is protected because Morrow cannot safely represent its content: ${reason}`
      : 'This page could not be read and is protected from changes.';
  }

  private exclusive<T>(write: () => Promise<T>): Promise<T> {
    const next = this.writing.then(write, write);
    this.writing = next.catch(() => {});
    return next;
  }

  // a version is a copy, nothing done to the page afterwards can reach into it
  private snapshotOf(pageId: PageId, state: WorkspaceState, now: number): Snapshot {
    const page = state.pages[pageId];
    return structuredClone({
      id: crypto.randomUUID(),
      pageId,
      title: page?.title ?? '',
      doc: state.docs[pageId] as DocNode,
      createdAt: now,
      properties: page?.properties ?? {},
      extra: page?.extra ?? {},
    });
  }

  // everything a version holds, as one string to compare
  private keptKey(pageId: PageId, state: WorkspaceState): string {
    const page = state.pages[pageId];
    return JSON.stringify([
      page?.title ?? '',
      state.docs[pageId] ?? null,
      page?.properties ?? {},
      page?.extra ?? {},
    ]);
  }

  private noteKept(snapshot: Snapshot): void {
    this.lastSnapshot.set(snapshot.pageId, snapshot.createdAt);
    this.lastKept.set(
      snapshot.pageId,
      JSON.stringify([snapshot.title, snapshot.doc, snapshot.properties ?? {}, snapshot.extra ?? {}]),
    );
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const listener of [...this.closeListeners]) {
      try {
        listener();
      } catch {
        // closing listeners must not block session teardown
      }
    }
    this.closeListeners.clear();
    await this.queue.flush();
    this.queue.dispose();
    this.repository.close();
  }
}
