import { applyCommand, databaseHasSequenceDefaults } from '../core/commands';
import { planRelationBatchUpdate } from '../core/relations';
import {
  observeRowOperation,
  planDuplicateRows,
  planDuplicateRowsWithSequenceValues,
} from '../core/rowOperations';
import type { RowOperationPlan } from '../core/rowOperations';
import {
  isValidCivilDate,
  isValidIsoDateTime,
  validateDurationValue,
} from '../core/dateTimeDuration';
import { isVaultFilePropType, validateVaultFilePath } from '../core/vaultFiles';
import { isRichTextPropType, MAX_RICH_CELL_LENGTH, validateRichCellMarkdown } from '../core/richCell';
import { validateNumericConstraint } from '../core/numberFormatting';
import type { Changes, Command } from '../core/commands';
import { isDocEmpty, isRecord } from '../core/doc';
import { snapshotDue } from '../core/history';
import { isRecoverableRowMovePreview, planRowMovePreview } from '../core/rowMovePreview';
import type { RowPropertyMapping } from '../core/rowMovePreview';
import { emptyWorkspace } from '../core/model';
import type {
  DatabaseDef,
  DocNode,
  FileId,
  FileMeta,
  PageId,
  PageMeta,
  PropType,
  PropValue,
  Snapshot,
  WorkspaceState,
} from '../core/model';
import {
  isValidNoteStyleInput,
  matchesAppliedNoteStyleValues,
  mergeNoteStyleExtra,
  noteStyleValue,
  projectNoteStyle,
  restoreNoteStyleExtra,
} from '../core/noteStyle';
import type { NoteStyle, StoredNoteStyle } from '../core/noteStyle';
import { decodeExplicitMorrowNoteStyleSnapshot } from '../core/vault/frontmatter';
import { normalizeExtra } from '../core/vault/frontmatter';
import { managedFrontmatter, sameValue } from '../core/vault/pageFile';
import { fail, ok } from '../core/result';
import type { Result } from '../core/result';
import { dirname } from '../core/vault/paths';
import { childrenOf, descendantsOf, isEffectivelyTrashed } from '../core/tree';
import { isPilotDataHistoryBatch, PilotDataHistory } from './pilotDataHistory';
import type {
  PilotDataHistoryCellChange,
  PilotDataHistoryCellValue,
  PilotDataHistoryDirection,
  PilotDataHistoryEntry,
  PilotDataHistorySnapshot,
} from './pilotDataHistory';
import { openRepository, WorkspaceWriteError } from './repository';
import type {
  ExternalPatch,
  FilePlace,
  NoteStyleRestore,
  NoteStyleRestoreContext,
  NoteStyleWriteReceipt,
  StoredFile,
  WorkspaceRepository,
  WriteBatch,
} from './repository';
import { SaveQueue } from './saveQueue';
import type { SaveQueueOptions, SaveStatus } from './saveQueue';
import { SessionHistoryBudget } from './historyBudget';
import type { VaultCatalogFileVersion } from './vaultBridge';
import {
  duplicateSourceFingerprint,
  parseRowDuplicateRecoveryJournal,
  ROW_DUPLICATE_RECOVERY_META,
  serializeRowDuplicateRecoveryJournal,
} from './rowDuplicateRecovery';
import type { RowDuplicateRecoveryJournal } from './rowDuplicateRecovery';
import { MAX_RECIPROCAL_ROW_BATCH_GUARDS } from './reciprocalRowBatchRecovery';

const PILOT_DATA_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const PILOT_DATA_REVISION_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:r\d+$/i;
const MUTATION_FENCE_MESSAGE = 'The workspace is preparing to close; changes are disabled.';
const MAX_CACHED_SEQUENCED_DUPLICATES = 32;

export interface NoteStyleSnapshot {
  pageId: PageId;
  revision: string;
  style: NoteStyle | null;
}

export type NoteStyleFailureCode =
  | 'session-closed'
  | 'page-not-found'
  | 'unsupported'
  | 'inaccessible'
  | 'read-only'
  | 'trashed'
  | 'stale-revision'
  | 'invalid-style'
  | 'save-conflict'
  | 'save-failed';

export type NoteStyleResult =
  | { ok: true; value: NoteStyleSnapshot }
  | { ok: false; code: NoteStyleFailureCode; message: string };
type NoteStyleFailure = Extract<NoteStyleResult, { ok: false }>;

export interface NoteStyleHostAuthorization {
  isCurrent(): boolean;
  onWriteStarted(): void;
}

export type NoteStyleCaptureResult =
  | {
      ok: true;
      value: NoteStyleSnapshot;
      op: NoteStyleWriteReceipt['op'];
      restoreContext: NoteStyleRestoreContext | null;
    }
  | { ok: false; code: NoteStyleFailureCode; message: string };

export interface TemplateBatchInput {
  pageId: PageId;
  expectedRevision: string;
  style?: NoteStyle;
  templateFields?: {
    pageExtra?: Readonly<Record<string, unknown>>;
    noteStyleExtra?: Readonly<Record<string, unknown>>;
  };
  commands: Command[];
}

interface CachedSequencedDuplicate {
  plan: RowOperationPlan;
  journalText: string;
}

export type DefaultRelationBatchResult =
  | { ok: true; value: WorkspaceState; staged: true }
  | { ok: false; error: string; staged: boolean };

function sequenceHighWaterKey(databaseId: PageId, propertyId: string): string {
  return `${databaseId}\0${propertyId}`;
}

function defaultRelationCheckPages(state: WorkspaceState, command: Command): PageId[] {
  if (command.type !== 'page.create' || !command.parentId) return [];
  const database = state.pages[command.parentId]?.database;
  if (!database) return [];
  const pages = new Set<PageId>();
  if (
    database.properties.some(
      (property) =>
        property.fillMode === 'default' &&
        (Object.hasOwn(property, 'defaultValue') || Object.hasOwn(property, 'defaultRelationRowIds') ||
          Boolean(property.defaultFormula) || Boolean(property.defaultSequence)),
    )
  ) pages.add(command.parentId);
  for (const property of database.properties) {
    if (
      property.type !== 'relation' || property.fillMode !== 'default' ||
      property.defaultRelationRowIds === undefined || Object.hasOwn(command.properties ?? {}, property.id)
    ) continue;
    if (property.relation) pages.add(property.relation);
    for (const rowId of property.defaultRelationRowIds) pages.add(rowId);
  }
  return [...pages];
}

function appliesDefaultRelationRows(state: WorkspaceState, command: Command): command is Extract<Command, { type: 'page.create' }> {
  if (command.type !== 'page.create' || !command.parentId) return false;
  const database = state.pages[command.parentId]?.database;
  return Boolean(database?.properties.some(
    (property) =>
      property.type === 'relation' && property.fillMode === 'default' &&
      (property.defaultRelationRowIds?.length ?? 0) > 0 && !Object.hasOwn(command.properties ?? {}, property.id),
  ));
}

function duplicateSequenceSnapshot(database: DatabaseDef): string {
  return JSON.stringify(database.properties
    .filter((property) =>
      property.type === 'number' && property.fillMode === 'default' && property.defaultSequence,
    )
    .map((property) => ({
      id: property.id,
      sequence: property.defaultSequence,
      next: property.sequenceNext,
      min: property.min,
      max: property.max,
      step: property.step,
    })));
}

function duplicateSequenceDefinitions(database: DatabaseDef): string {
  return JSON.stringify(database.properties
    .filter((property) =>
      property.type === 'number' && property.fillMode === 'default' && property.defaultSequence,
    )
    .map((property) => ({
      id: property.id,
      sequence: property.defaultSequence,
      min: property.min,
      max: property.max,
      step: property.step,
    })));
}

function duplicateDatabaseSchemaSnapshot(database: DatabaseDef): string {
  return JSON.stringify(database.properties.map((property) => {
    const schema: Record<string, unknown> = { ...property };
    delete schema.sequenceNext;
    return schema;
  }));
}

function duplicatePageMatches(actual: PageMeta, expected: PageMeta): boolean {
  return JSON.stringify({
    parentId: actual.parentId,
    title: actual.title,
    icon: actual.icon,
    kind: actual.kind,
    tags: actual.tags,
    hideTasks: actual.hideTasks,
    properties: actual.properties,
    extra: actual.extra,
    cover: actual.cover,
    coverPosition: actual.coverPosition,
    calculatedResultBackground: actual.calculatedResultBackground,
  }) === JSON.stringify({
    parentId: expected.parentId,
    title: expected.title,
    icon: expected.icon,
    kind: expected.kind,
    tags: expected.tags,
    hideTasks: expected.hideTasks,
    properties: expected.properties,
    extra: expected.extra,
    cover: expected.cover,
    coverPosition: expected.coverPosition,
    calculatedResultBackground: expected.calculatedResultBackground,
  });
}

function duplicatePageContentMatches(actual: PageMeta, expected: PageMeta): boolean {
  return JSON.stringify({
    title: actual.title,
    icon: actual.icon,
    kind: actual.kind,
    tags: actual.tags,
    hideTasks: actual.hideTasks,
    properties: actual.properties,
    extra: actual.extra,
    cover: actual.cover,
    coverPosition: actual.coverPosition,
    calculatedResultBackground: actual.calculatedResultBackground,
  }) === JSON.stringify({
    title: expected.title,
    icon: expected.icon,
    kind: expected.kind,
    tags: expected.tags,
    hideTasks: expected.hideTasks,
    properties: expected.properties,
    extra: expected.extra,
    cover: expected.cover,
    coverPosition: expected.coverPosition,
    calculatedResultBackground: expected.calculatedResultBackground,
  });
}

function duplicateMovedPageContentMatches(
  actual: PageMeta,
  expected: PageMeta,
  database: DatabaseDef,
): boolean {
  const metadataMatches = JSON.stringify({
    title: actual.title,
    icon: actual.icon,
    kind: actual.kind,
    tags: actual.tags,
    hideTasks: actual.hideTasks,
    cover: actual.cover,
    coverPosition: actual.coverPosition,
    calculatedResultBackground: actual.calculatedResultBackground,
  }) === JSON.stringify({
    title: expected.title,
    icon: expected.icon,
    kind: expected.kind,
    tags: expected.tags,
    hideTasks: expected.hideTasks,
    cover: expected.cover,
    coverPosition: expected.coverPosition,
    calculatedResultBackground: expected.calculatedResultBackground,
  });
  if (!metadataMatches) return false;

  const expectedManaged = managedFrontmatter(expected, '', database);
  const actualManaged = managedFrontmatter(actual, '', database);
  const storedPropertyNames = new Set<string>();
  for (const property of database.properties) {
    const expectedKey = [...expectedManaged.keys()].find((key) => key.toLocaleLowerCase() === property.name.toLocaleLowerCase());
    if (expectedKey === undefined) continue;
    storedPropertyNames.add(property.name.toLocaleLowerCase());
    const actualKey = [...actualManaged.keys()].find((key) => key.toLocaleLowerCase() === property.name.toLocaleLowerCase());
    const extraKey = Object.keys(actual.extra).find((key) => key.toLocaleLowerCase() === property.name.toLocaleLowerCase());
    const actualValue = actualKey !== undefined
      ? actualManaged.get(actualKey)
      : extraKey !== undefined ? actual.extra[extraKey] : undefined;
    if (!sameValue(actualValue, expectedManaged.get(expectedKey))) return false;
  }

  const unownedExtra = Object.fromEntries(Object.entries(actual.extra).filter(([key]) =>
    !storedPropertyNames.has(key.toLocaleLowerCase()),
  ));
  return sameValue(unownedExtra, expected.extra);
}

function valuesMapFromJournal(
  journal: RowDuplicateRecoveryJournal,
  rowIds: readonly PageId[] = journal.rowIds,
): Map<PageId, Record<string, number>> {
  return new Map(rowIds.map((id) => [id, { ...(journal.sequenceValuesByRowId[id] ?? {}) }]));
}

function duplicateJournalSequenceProblem(
  database: DatabaseDef,
  journal: RowDuplicateRecoveryJournal,
  rowIds: readonly PageId[],
): string | null {
  const sequences = database.properties.filter((property) =>
    property.type === 'number' && property.fillMode === 'default' && property.defaultSequence,
  );
  const seenByProperty = new Map(sequences.map((property) => [property.id, new Set<number>()]));
  for (const rowId of rowIds) {
    const values = journal.sequenceValuesByRowId[rowId];
    if (!values || Object.keys(values).length !== sequences.length || Object.keys(values).some((id) =>
      !sequences.some((property) => property.id === id),
    )) return 'A partial duplicate row has an incomplete sequence receipt.';
    for (const property of sequences) {
      const value = values[property.id];
      if (typeof value !== 'number' || validateNumericConstraint(property, value))
        return `A partial duplicate row has an invalid number for ${property.name}.`;
      const increment = property.defaultSequence!.increment;
      const next = value + increment;
      if (!Number.isFinite(next) || next <= value)
        return `A partial duplicate row has an unsafe sequence receipt for ${property.name}.`;
      const seen = seenByProperty.get(property.id)!;
      if (seen.has(value)) return `A partial duplicate batch repeats a reserved number for ${property.name}.`;
      seen.add(value);
    }
  }
  return null;
}

function duplicateSequenceReceiptHighWater(
  database: DatabaseDef,
  journal: RowDuplicateRecoveryJournal,
): Result<DatabaseDef> {
  const problem = duplicateJournalSequenceProblem(database, journal, journal.rowIds);
  if (problem) return fail(problem);
  let changed = false;
  const properties = database.properties.map((property) => {
    const sequence = property.type === 'number' && property.fillMode === 'default'
      ? property.defaultSequence
      : undefined;
    if (!sequence) return property;
    const receiptHighWater = Math.max(
      sequence.start,
      ...journal.rowIds.map((id) => journal.sequenceValuesByRowId[id]![property.id]! + sequence.increment),
    );
    const highWater = Math.max(property.sequenceNext ?? sequence.start, receiptHighWater);
    if (property.sequenceNext === highWater) return property;
    changed = true;
    return { ...property, sequenceNext: highWater };
  });
  return ok(changed ? { ...database, properties } : database);
}

function rowOperationAfterMatches(state: WorkspaceState, plan: RowOperationPlan): boolean {
  return plan.rowIds.every((id) => {
    const row = state.pages[id];
    return row?.parentId === plan.databaseId && !isEffectivelyTrashed(state.pages, id);
  }) && plan.records.every((record) =>
    JSON.stringify(state.pages[record.id] ?? null) === JSON.stringify(record.after) &&
    JSON.stringify(state.docs[record.id] ?? null) === JSON.stringify(record.afterDoc),
  );
}

function rowOperationResultState(plan: RowOperationPlan): WorkspaceState {
  const pages = { ...plan.baseState.pages };
  const docs = { ...plan.baseState.docs };
  for (const record of plan.records) {
    if (record.after) pages[record.id] = record.after;
    else delete pages[record.id];
    if (record.afterDoc) docs[record.id] = record.afterDoc;
    else delete docs[record.id];
  }
  return { pages, docs };
}

function allocateDuplicateSequenceValues(
  database: DatabaseDef,
  occupiedRows: readonly PageMeta[],
  rowIds: readonly PageId[],
  existingValuesByRowId?: ReadonlyMap<PageId, Readonly<Record<string, number>>>,
  allReservedValuesByRowId?: ReadonlyMap<PageId, Readonly<Record<string, number>>>,
): Result<{ properties: DatabaseDef['properties']; valuesByRowId: Map<PageId, Record<string, number>> }> {
  const valuesByRowId = new Map(rowIds.map((id) => [id, {} as Record<string, number>]));
  let error: string | null = null;
  const properties = database.properties.map((property) => {
    const sequence = property.defaultSequence;
    if (property.type !== 'number' || property.fillMode !== 'default' || !sequence) return property;

    const occupied = new Set<number>();
    for (const row of occupiedRows) {
      const value = row.properties[property.id];
      if (typeof value === 'number' && Number.isFinite(value)) occupied.add(value);
    }

    let candidate = Math.max(property.sequenceNext ?? sequence.start, sequence.start);
    if (existingValuesByRowId) {
      const receipts = rowIds.map((rowId) => existingValuesByRowId.get(rowId)?.[property.id]);
      if (receipts.some((value) => typeof value !== 'number' || !Number.isFinite(value) || validateNumericConstraint(property, value))) {
        error = `The saved sequence receipt for ${property.name} is invalid.`;
        return property;
      }
      const reservedValues = [...(allReservedValuesByRowId ?? existingValuesByRowId).values()]
        .map((values) => values[property.id])
        .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
      const reservationHighWater = Math.max(
        sequence.start,
        ...reservedValues.map((value) => value + sequence.increment),
      );
      if (receipts.every((value) => !occupied.has(value!))) {
        for (const [index, rowId] of rowIds.entries()) {
          const receipt = receipts[index]!;
          valuesByRowId.get(rowId)![property.id] = receipt;
          occupied.add(receipt);
        }
        candidate = Math.max(candidate, reservationHighWater);
        return { ...property, sequenceNext: Math.max(property.sequenceNext ?? sequence.start, candidate) };
      }
      // If another row acquired a receipt number, abandon the whole remaining sequence slice.
      // Start beyond every journaled number so a fresh row never inherits a different clone's receipt.
      candidate = Math.max(candidate, reservationHighWater);
    }
    for (const rowId of rowIds) {
      let found = false;
      for (let attempt = 0; attempt <= occupied.size; attempt++) {
        if (!Number.isFinite(candidate)) break;
        if (!occupied.has(candidate)) {
          found = true;
          break;
        }
        const next = candidate + sequence.increment;
        if (!Number.isFinite(next) || next <= candidate) break;
        candidate = next;
      }
      if (!found) {
        error = `The sequence for ${property.name} has exceeded the supported numeric range.`;
        return property;
      }
      const validation = validateNumericConstraint(property, candidate);
      if (validation) {
        error = validation.message;
        return property;
      }
      const next = candidate + sequence.increment;
      if (!Number.isFinite(next) || next <= candidate) {
        error = `The sequence for ${property.name} has exceeded the supported numeric range.`;
        return property;
      }
      valuesByRowId.get(rowId)![property.id] = candidate;
      occupied.add(candidate);
      candidate = next;
    }
    return { ...property, sequenceNext: Math.max(property.sequenceNext ?? sequence.start, candidate) };
  });
  if (!databaseHasSequenceDefaults(database)) return fail('That database has no active numeric sequence default.');
  if (error) return fail(error);
  return ok({ properties, valuesByRowId });
}

function randomSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const hex = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-8${hex().slice(1)}-${hex()}${hex()}${hex()}`;
}

// the single place where commands run, state lives and changes are queued for disk
export class WorkspaceSession {
  private state: WorkspaceState;
  private closed = false;
  private mutationFenced = false;
  private scopedMutationFences = 0;
  private readonly listeners = new Set<() => void>();
  private readonly pilotDataEditListeners = new Set<(
    databaseId: PageId,
    changes: readonly Pick<PilotDataHistoryCellChange, 'rowId' | 'propertyId'>[],
  ) => void>();
  private readonly closeListeners = new Set<() => void>();
  private readonly mutationFenceListeners = new Set<() => void>();
  private readonly pendingDefaultRowCreations = new Set<PageId>();
  private pendingReciprocalRowBatchRecovery: WriteBatch['reciprocalRowBatchRecovery'] | null = null;
  private readonly inFlightDefaultRowCreations = new Set<PageId>();
  private readonly pilotDataSessionId = randomSessionId();
  private readonly noteStyleSessionId = randomSessionId();
  private noteStyleRevisionClock = 0;
  private readonly noteStyleRevisions = new Map<PageId, number>();
  private pilotDataRevisionClock = 0;
  private readonly pilotDataRevisions = new Map<PageId, { fingerprint: string; revision: number }>();
  readonly historyBudget = new SessionHistoryBudget();
  private readonly pilotDataHistory = new PilotDataHistory(this.historyBudget);
  private historyQueueUnsubscribe: () => void = () => {};
  private readonly sequenceHighWater = new Map<string, number>();
  private readonly activeSequenceReservations = new Set<PageId>();
  private readonly sequencedDuplicatePlans = new Map<string, CachedSequencedDuplicate>();
  private sequenceCreationTail: Promise<void> = Promise.resolve();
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
    this.rememberSequenceHighWater(initial);
    this.queue = new SaveQueue(
      { write: (batch) => repository.write(batch) },
      () => this.state,
      {
        ...options,
        serialize: (write) => this.exclusive(write),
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
    this.historyQueueUnsubscribe = this.queue.subscribe(() => {
      this.pilotDataHistory.setCommittedRevision(this.queue.committedRevision);
    });
    repository.onExternalChange?.((patch) => this.applyExternal(patch));
    this.refreshPilotDataRevisions(initial);
  }

  get location(): string | null {
    return this.repository.location ?? null;
  }

  get supportsEncryption(): boolean {
    return this.repository.unlockPage !== undefined;
  }

  get supportsSimpleRowMoveRecovery(): boolean {
    return this.repository.supportsRowMoveRecovery === true;
  }

  get supportsReciprocalRowBatchRecovery(): boolean {
    return this.repository.supportsReciprocalRowBatchRecovery === true;
  }

  async unlockPage(id: PageId, password: string): Promise<Result<WorkspaceState>> {
    if (this.isMutationFenced) return fail(MUTATION_FENCE_MESSAGE);
    if (this.protectedReasons.has(id)) return fail(this.protectionMessage(id));
    if (!this.repository.unlockPage) return fail('Encrypted pages need a vault folder.');
    const opened = await this.repository.unlockPage(id, password, this.state);
    if (!opened.ok) return opened;
    this.unreadable.delete(id);
    this.state = {
      pages: { ...this.state.pages, [id]: opened.value.page },
      docs: { ...this.state.docs, [id]: opened.value.doc },
    };
    this.bumpNoteStyleRevisions([id]);
    for (const listener of this.listeners) listener();
    return ok(this.state);
  }

  // saves the page, then forgets its key and its content until it is unlocked again
  async lockPage(id: PageId): Promise<void> {
    if (this.isMutationFenced || this.protectedReasons.has(id)) return;
    if (!(await this.queue.flush())) return;
    this.repository.lockPage?.(id);
    this.unreadable.add(id);
    const docs = { ...this.state.docs };
    delete docs[id];
    this.state = { pages: this.state.pages, docs };
    this.bumpNoteStyleRevisions([id]);
    for (const listener of this.listeners) listener();
  }

  async protectPage(id: PageId, password: string): Promise<Result<WorkspaceState>> {
    if (this.isMutationFenced) return fail(MUTATION_FENCE_MESSAGE);
    if (!this.repository.protectPage) return fail('Encrypted pages need a vault folder.');
    if (this.unreadable.has(id)) return fail(this.protectionMessage(id));
    if (!(await this.queue.flush()))
      return fail(this.queue.status.error ?? 'Pending workspace changes could not be saved before protecting the page.');
    await this.repository.protectPage(id, password);
    const result = this.execute({ type: 'page.setEncrypted', id, encrypted: true, now: Date.now() });
    if (result.ok) await this.queue.flush();
    return result;
  }

  async unprotectPage(id: PageId): Promise<Result<WorkspaceState>> {
    if (this.isMutationFenced) return fail(MUTATION_FENCE_MESSAGE);
    const result = this.execute({ type: 'page.setEncrypted', id, encrypted: false, now: Date.now() });
    if (!result.ok) return result;
    await this.queue.flush();
    this.repository.unprotectPage?.(id);
    return result;
  }

  readMeta(name: string): Promise<string | null> {
    return this.repository.readMeta?.(name) ?? Promise.resolve(null);
  }

  /** Reads a physical Markdown page's style and returns a session-local compare-and-save revision. */
  readNoteStyle(pageId: PageId): NoteStyleResult {
    const targetError = this.noteStyleTargetError(pageId);
    if (targetError) return targetError;
    const page = ownPage(this.state.pages, pageId)!;
    return {
      ok: true,
      value: {
        pageId,
        revision: this.noteStyleRevision(pageId),
        style: projectNoteStyle(noteStyleValue(page.extra)),
      },
    };
  }

  /** True for an ordinary page or physical journal/template Markdown source. */
  hasWritableNoteStyleSource(pageId: PageId): boolean {
    if (this.closed) return false;
    const page = ownPage(this.state.pages, pageId);
    if (
      !page ||
      (page.kind !== 'page' && page.kind !== 'journal' && page.kind !== 'templates') ||
      page.encrypted ||
      isEffectivelyTrashed(this.state.pages, pageId) ||
      this.unreadable.has(pageId) ||
      this.protectedReasons.has(pageId)
    )
      return false;
    const parent = page.parentId ? this.state.pages[page.parentId] : undefined;
    if (
      parent?.kind === 'database' ||
      (parent && (this.unreadable.has(parent.id) || this.protectedReasons.has(parent.id)))
    )
      return false;
    return this.pathOf(pageId)?.toLowerCase().endsWith('.md') === true;
  }

  /** Requires the repository's previewed one-file writer and a restorable YAML source. */
  canWriteNoteStyleSource(pageId: PageId, style: NoteStyle): boolean {
    return (
      this.hasWritableNoteStyleSource(pageId) &&
      this.repository.canWriteNoteStyleSource?.(pageId, style) === true
    );
  }

  /** A session-local revision shared by note content and page metadata. */
  readPageRevision(pageId: PageId): string | null {
    if (this.closed || !ownPage(this.state.pages, pageId)) return null;
    return this.noteStyleRevision(pageId);
  }

  /** Applies the complete preplanned template mutation under one target revision check. */
  applyTemplateBatch(input: TemplateBatchInput): Result<WorkspaceState> {
    const { pageId, expectedRevision } = input;
    if (this.closed) return fail('The workspace session is closed.');
    if (this.isMutationFenced) return fail(MUTATION_FENCE_MESSAGE);
    if (!ownPage(this.state.pages, pageId)) return fail('That page no longer exists.');
    if (expectedRevision !== this.noteStyleRevision(pageId))
      return fail('The target page changed while this template was being prepared. Review it and try again.');
    if (input.style !== undefined) {
      const targetError = this.noteStyleTargetError(pageId);
      if (targetError && !targetError.ok) return fail(targetError.message);
      if (!isValidNoteStyleInput(input.style)) return fail('Invalid note style.');
      if (input.templateFields === undefined) return fail('Template style fields were not preplanned.');
    } else if (input.templateFields !== undefined) {
      return fail('Template style fields require an explicit template style.');
    }
    if (input.commands.some((command) => !isTemplatePageCommand(command, pageId)))
      return fail('A template batch can only change fields on its target page.');

    const commands: Command[] = [
      ...(input.style
        ? [{ type: 'page.setNoteStyle' as const, id: pageId, style: input.style, now: Date.now() }]
        : []),
      ...input.commands,
    ];
    return this.executeBatch(commands, undefined, undefined, {
      expectedPageRevision: { pageId, revision: expectedRevision },
      templateStylePageId: input.style ? pageId : undefined,
      templateFields: input.templateFields,
      checkPages: [pageId],
    });
  }

  /** Writes one style after a page revision check and a guarded source write. */
  async setNoteStyle(input: {
    pageId: PageId;
    style: NoteStyle;
    expectedRevision: string;
  }): Promise<NoteStyleResult> {
    const targetError = this.noteStyleTargetError(input.pageId);
    if (targetError) return targetError;
    if (this.isMutationFenced) return noteStyleFailure('read-only', MUTATION_FENCE_MESSAGE);
    if (!isValidNoteStyleInput(input.style))
      return noteStyleFailure('invalid-style', 'Invalid note style.');
    return this.writeNoteStyleMutation(input.pageId, input.expectedRevision, {
      type: 'page.setNoteStyle',
      id: input.pageId,
      style: input.style,
      now: Date.now(),
    });
  }

  /** @internal Batch path; returns the source receipt only after the one-file write is acknowledged. */
  setNoteStyleWithRestoreContext(input: {
    pageId: PageId;
    style: NoteStyle;
    expectedRevision: string;
    hostAuthorization?: NoteStyleHostAuthorization;
  }): Promise<NoteStyleCaptureResult> {
    return this.setNoteStyleBatchTarget(input, true);
  }

  /** Restores only Morrow-owned style fields, leaving formula settings and future fields intact. */
  async restoreNoteStyle(input: {
    pageId: PageId;
    style: StoredNoteStyle | null;
    expectedRevision: string;
  }): Promise<NoteStyleResult> {
    const targetError = this.noteStyleTargetError(input.pageId);
    if (targetError) return targetError;
    if (this.isMutationFenced) return noteStyleFailure('read-only', MUTATION_FENCE_MESSAGE);
    if (input.style !== null && !isValidNoteStyleInput(input.style))
      return noteStyleFailure('invalid-style', 'Invalid note style.');
    const style = input.style === null
      ? null
      : {
          font: input.style.font,
          fontSize: input.style.fontSize,
          lineHeight: input.style.lineHeight,
          blockSpacing: input.style.blockSpacing,
          width: input.style.width,
        };
    return this.writeNoteStyleMutation(input.pageId, input.expectedRevision, {
      type: 'page.restoreNoteStyle',
      id: input.pageId,
      style,
      now: Date.now(),
    });
  }

  /** @internal Conditional inverse of a confirmed inherited-style write. */
  restoreInheritedNoteStyle(input: {
    pageId: PageId;
    expectedRevision: string;
    appliedStyle: NoteStyle;
    context: Extract<NoteStyleRestoreContext, { kind: 'inherited' }>['context'];
    hostAuthorization?: NoteStyleHostAuthorization;
  }): Promise<NoteStyleResult> {
    return this.restoreNoteStyleBatchTarget(
      {
        kind: 'restore-inherited',
        pageId: input.pageId,
        appliedStyle: input.appliedStyle,
        context: input.context,
      },
      input.expectedRevision,
      input.hostAuthorization,
    );
  }

  /** @internal Conditional inverse of a confirmed explicit-style write. */
  restoreExplicitNoteStyle(input: {
    pageId: PageId;
    expectedRevision: string;
    appliedStyle: NoteStyle;
    context: Extract<NoteStyleRestoreContext, { kind: 'explicit' }>['context'];
    hostAuthorization?: NoteStyleHostAuthorization;
  }): Promise<NoteStyleResult> {
    return this.restoreNoteStyleBatchTarget(
      {
        kind: 'restore-explicit',
        pageId: input.pageId,
        appliedStyle: input.appliedStyle,
        context: input.context,
      },
      input.expectedRevision,
      input.hostAuthorization,
    );
  }

  private async restoreNoteStyleBatchTarget(
    restore: NoteStyleRestore,
    expectedRevision: string,
    hostAuthorization?: NoteStyleHostAuthorization,
  ): Promise<NoteStyleResult> {
    const { pageId, appliedStyle } = restore;
    const hostIsCurrent = () => {
      try {
        return hostAuthorization?.isCurrent() !== false;
      } catch {
        return false;
      }
    };
    const hostFailure = () => noteStyleFailure('read-only', 'The style undo is no longer authorized.');
    if (!hostIsCurrent()) return hostFailure();
    if (!isValidNoteStyleInput(appliedStyle)) return noteStyleFailure('invalid-style', 'Invalid note style.');

    const checkCurrent = (requireSaved: boolean): NoteStyleResult | null => {
      if (!hostIsCurrent()) return hostFailure();
      if (this.isMutationFenced) return noteStyleFailure('read-only', MUTATION_FENCE_MESSAGE);
      const targetError = this.noteStyleTargetError(pageId);
      if (targetError) return targetError;
      if (expectedRevision !== this.noteStyleRevision(pageId))
        return noteStyleFailure('stale-revision', 'The note changed after this style batch was applied.');
      const page = ownPage(this.state.pages, pageId);
      if (!page || !matchesAppliedNoteStyleValues(noteStyleValue(page.extra), appliedStyle))
        return noteStyleFailure('stale-revision', 'The applied note style has changed.');
      if (!this.canWriteNoteStyleSource(pageId, appliedStyle))
        return noteStyleFailure('inaccessible', 'The note no longer has a safely writable Markdown style source.');
      if (requireSaved && this.queue.status.state !== 'saved')
        return noteStyleFailure('read-only', 'Pending workspace changes must be saved before undoing this style.');
      return null;
    };

    const initialError = checkCurrent(false);
    if (initialError) return initialError;
    if (!(await this.queue.flush()))
      return noteStyleFailure('save-failed', this.queue.status.error ?? 'Pending changes could not be saved.');
    const afterFlushError = checkCurrent(true);
    if (afterFlushError) return afterFlushError;

    let acknowledged = false;
    try {
      return await this.exclusive(async (): Promise<NoteStyleResult> => {
        const beforeDispatchError = checkCurrent(true);
        if (beforeDispatchError) return beforeDispatchError;
        const before = ownPage(this.state.pages, pageId);
        if (!before) return noteStyleFailure('page-not-found', 'That page no longer exists.');
        const restoredExtra = restore.kind === 'restore-inherited'
          ? restoreNoteStyleExtra(before.extra, null)
          : applyExplicitStyleRestore(before.extra, restore.context);
        if (!restoredExtra)
          return noteStyleFailure('unsupported', 'The original note style can no longer be restored safely.');
        const styledPage: PageMeta = {
          ...before,
          extra: restoredExtra,
          updatedAt: Date.now(),
        };
        const candidate: WorkspaceState = {
          ...this.state,
          pages: { ...this.state.pages, [pageId]: styledPage },
        };
        const changes = { pages: new Set([pageId]), docs: new Set<PageId>(), removed: new Set<PageId>() };
        const refusal = this.validateChanges(changes, candidate);
        if (refusal) return noteStyleFailure('read-only', refusal);
        const batch: WriteBatch = {
          pages: [styledPage],
          docs: [],
          removed: [],
          noteStylePages: [pageId],
          noteStyleRestore: restore,
          state: candidate,
        };

        try {
          await this.repository.markInitialized();
        } catch (error) {
          return noteStyleFailure('save-failed', error instanceof Error ? error.message : 'The vault could not be initialized.');
        }
        const afterInitializationError = checkCurrent(true);
        if (afterInitializationError) return afterInitializationError;
        try {
          hostAuthorization?.onWriteStarted();
        } catch {
          return hostFailure();
        }
        try {
          await this.repository.write(batch);
          acknowledged = true;
        } catch (error) {
          if (error instanceof WorkspaceWriteError && error.code === 'save-conflict')
            return noteStyleFailure('save-conflict', error.message);
          if (error instanceof WorkspaceWriteError && error.code === 'unsafe-note-style')
            return noteStyleFailure('stale-revision', error.message);
          return noteStyleFailure(
            'save-failed',
            error instanceof Error ? error.message : 'The note style could not be restored on disk.',
          );
        }

        try {
          const latest = ownPage(this.state.pages, pageId);
          if (
            latest &&
            matchesAppliedNoteStyleValues(noteStyleValue(latest.extra), appliedStyle)
          ) {
            const latestExtra = restore.kind === 'restore-inherited'
              ? restoreNoteStyleExtra(latest.extra, null)
              : applyExplicitStyleRestore(latest.extra, restore.context);
            if (latestExtra) {
              this.state = {
                ...this.state,
                pages: {
                  ...this.state.pages,
                  [pageId]: { ...latest, extra: latestExtra, updatedAt: Math.max(latest.updatedAt, styledPage.updatedAt) },
                },
              };
            }
          }
          this.bumpNoteStyleRevisions([pageId]);
          this.refreshPilotDataRevisions(this.state);
          this.notifyStyleListenersSafely();
        } catch {
          // Keep the confirmed disk restore even if an observer or derived view fails afterward.
        }
        const current = ownPage(this.state.pages, pageId);
        return {
          ok: true,
          value: {
            pageId,
            revision: this.noteStyleRevision(pageId),
            style: current ? projectNoteStyle(noteStyleValue(current.extra)) : null,
          },
        };
      });
    } catch (error) {
      if (acknowledged) {
        try {
          this.bumpNoteStyleRevisions([pageId]);
          this.notifyStyleListenersSafely();
        } catch {
          // The repository has confirmed the inverse; observer failures do not undo that ACK.
        }
        const current = ownPage(this.state.pages, pageId);
        return {
          ok: true,
          value: {
            pageId,
            revision: this.noteStyleRevision(pageId),
            style: current ? projectNoteStyle(noteStyleValue(current.extra)) : null,
          },
        };
      }
      if (error instanceof WorkspaceWriteError && error.code === 'save-conflict')
        return noteStyleFailure('save-conflict', error.message);
      return noteStyleFailure(
        'save-failed',
        error instanceof Error ? error.message : 'The note style could not be restored on disk.',
      );
    }
  }

  private async setNoteStyleBatchTarget(
    input: {
      pageId: PageId;
      style: NoteStyle;
      expectedRevision: string;
      hostAuthorization?: NoteStyleHostAuthorization;
    },
    captureRestoreContext: boolean,
  ): Promise<NoteStyleCaptureResult> {
    const styleFailure = (code: NoteStyleFailureCode, message: string): NoteStyleFailure =>
      noteStyleFailure(code, message);
    const hostIsCurrent = () => {
      try {
        return input.hostAuthorization?.isCurrent() !== false;
      } catch {
        return false;
      }
    };
    const hostFailure = (): NoteStyleFailure => styleFailure('read-only', 'The style operation is no longer authorized.');
    const initialError = this.noteStyleTargetError(input.pageId);
    if (initialError) return initialError;
    if (this.isMutationFenced) return styleFailure('read-only', MUTATION_FENCE_MESSAGE);
    if (!isValidNoteStyleInput(input.style)) return styleFailure('invalid-style', 'Invalid note style.');
    if (!hostIsCurrent()) return hostFailure();
    if (input.expectedRevision !== this.noteStyleRevision(input.pageId))
      return styleFailure('stale-revision', 'This note changed while its style batch was being prepared.');
    const style: NoteStyle = {
      font: input.style.font,
      fontSize: input.style.fontSize,
      lineHeight: input.style.lineHeight,
      blockSpacing: input.style.blockSpacing,
      width: input.style.width,
      ...(input.style.formulaResultBackground !== undefined
        ? { formulaResultBackground: input.style.formulaResultBackground }
        : {}),
    };

    const checkCurrent = (requireSaved: boolean): NoteStyleFailure | null => {
      if (!hostIsCurrent()) return hostFailure();
      if (this.isMutationFenced) return styleFailure('read-only', MUTATION_FENCE_MESSAGE);
      const targetError = this.noteStyleTargetError(input.pageId);
      if (targetError) return targetError;
      if (input.expectedRevision !== this.noteStyleRevision(input.pageId))
        return styleFailure(
          'stale-revision',
          'This note changed while its style editor was open. Reopen it to review the latest version.',
        );
      if (!this.canWriteNoteStyleSource(input.pageId, style))
        return styleFailure('inaccessible', 'The note has no safely writable Markdown style source.');
      if (requireSaved && this.queue.status.state !== 'saved')
        return styleFailure('read-only', 'Pending workspace changes must be saved before styling this note.');
      return null;
    };

    if (!(await this.queue.flush()))
      return styleFailure('save-failed', this.queue.status.error ?? 'Pending changes could not be saved.');
    const afterFlushError = checkCurrent(true);
    if (afterFlushError) return afterFlushError;

    const acknowledgedReceipt: { value: NoteStyleWriteReceipt | null } = { value: null };
    let acknowledgedPage: PageMeta | null = null;
    try {
      return await this.exclusive(async (): Promise<NoteStyleCaptureResult> => {
        const beforeDispatchError = checkCurrent(true);
        if (beforeDispatchError) return beforeDispatchError;

        const before = ownPage(this.state.pages, input.pageId);
        if (!before) return styleFailure('page-not-found', 'That page no longer exists.');
        const applied = applyCommand(this.state, {
          type: 'page.setNoteStyle',
          id: input.pageId,
          style,
          now: Date.now(),
        });
        if (!applied.ok) return styleFailure('unsupported', applied.error);
        const { state: candidate, changes } = applied.value;
        if (!changes.pages.has(input.pageId)) {
          const unchanged = ownPage(this.state.pages, input.pageId);
          return {
            ok: true,
            value: {
              pageId: input.pageId,
              revision: this.noteStyleRevision(input.pageId),
              style: projectNoteStyle(unchanged?.extra ? noteStyleValue(unchanged.extra) : undefined),
            },
            op: 'check',
            restoreContext: null,
          };
        }
        const refusal = this.validateChanges(changes, candidate);
        if (refusal) return styleFailure('read-only', refusal);
        const styledPage = ownPage(candidate.pages, input.pageId);
        if (!styledPage) return styleFailure('page-not-found', 'That page no longer exists.');
        const batch: WriteBatch = {
          pages: [styledPage],
          docs: [],
          removed: [],
          noteStylePages: [input.pageId],
          state: candidate,
        };

        try {
          await this.repository.markInitialized();
        } catch (error) {
          return styleFailure('save-failed', error instanceof Error ? error.message : 'The vault could not be initialized.');
        }
        const afterInitializationError = checkCurrent(true);
        if (afterInitializationError) return afterInitializationError;
        if (!this.repository.writeNoteStyle)
          return styleFailure('inaccessible', 'This vault does not provide the isolated note-style writer.');

        const immediatelyBeforeDispatchError = checkCurrent(true);
        if (immediatelyBeforeDispatchError) return immediatelyBeforeDispatchError;
        try {
          input.hostAuthorization?.onWriteStarted();
        } catch {
          return hostFailure();
        }
        try {
          acknowledgedReceipt.value = await this.repository.writeNoteStyle(batch, { captureRestoreContext });
        } catch (error) {
          if (error instanceof WorkspaceWriteError && error.code === 'save-conflict')
            return styleFailure('save-conflict', error.message);
          if (error instanceof WorkspaceWriteError && error.code === 'unsafe-note-style')
            return styleFailure('unsupported', error.message);
          return styleFailure(
            'save-failed',
            error instanceof Error ? error.message : 'The note style could not be confirmed on disk.',
          );
        }

        // The repository has ACKed the source write. From this point observer or view updates can
        // not turn it into a refusal or erase the receipt.
        try {
          const latest = ownPage(this.state.pages, input.pageId);
          const previousStyle = noteStyleValue(before.extra);
          const expectedStyle = noteStyleValue(styledPage.extra);
          const latestStyle = latest?.kind === 'page' || latest?.kind === 'journal' || latest?.kind === 'templates'
            ? noteStyleValue(latest.extra)
            : undefined;
          if (
            latest &&
            (sameStyleValue(latestStyle, previousStyle) || sameStyleValue(latestStyle, expectedStyle))
          ) {
            const extra = mergeNoteStyleExtra(latest.extra, style);
            if (extra) {
              const updated = {
                ...latest,
                extra,
                updatedAt: Math.max(latest.updatedAt, styledPage.updatedAt),
              };
              this.state = {
                ...this.state,
                pages: { ...this.state.pages, [input.pageId]: updated },
              };
              acknowledgedPage = updated;
            }
          }
          this.bumpNoteStyleRevisions([input.pageId]);
          this.refreshPilotDataRevisions(this.state);
          this.notifyStyleListenersSafely();
        } catch {
          // Preserve the ACK even if a subscriber or derived view throws after the write.
        }
        const current = acknowledgedPage ?? ownPage(this.state.pages, input.pageId);
        return {
          ok: true,
          value: {
            pageId: input.pageId,
            revision: this.noteStyleRevision(input.pageId),
            style: current ? projectNoteStyle(noteStyleValue(current.extra)) : style,
          },
          op: acknowledgedReceipt.value.op,
          restoreContext: acknowledgedReceipt.value.restoreContext,
        };
      });
    } catch (error) {
      if (acknowledgedReceipt.value) {
        try {
          this.bumpNoteStyleRevisions([input.pageId]);
          this.notifyStyleListenersSafely();
        } catch {
          // A post-ACK observer can not remove the persisted batch receipt.
        }
        const current = acknowledgedPage ?? ownPage(this.state.pages, input.pageId);
        return {
          ok: true,
          value: {
            pageId: input.pageId,
            revision: this.noteStyleRevision(input.pageId),
            style: current ? projectNoteStyle(noteStyleValue(current.extra)) : style,
          },
          op: acknowledgedReceipt.value.op,
          restoreContext: acknowledgedReceipt.value.restoreContext,
        };
      }
      if (error instanceof WorkspaceWriteError && error.code === 'save-conflict')
        return styleFailure('save-conflict', error.message);
      return styleFailure(
        'save-failed',
        error instanceof Error ? error.message : 'The note style could not be confirmed on disk.',
      );
    }
  }

  private async writeNoteStyleMutation(
    pageId: PageId,
    expectedRevision: string,
    command: Extract<Command, { type: 'page.setNoteStyle' | 'page.restoreNoteStyle' }>,
  ): Promise<NoteStyleResult> {
    const targetError = this.noteStyleTargetError(pageId);
    if (targetError) return targetError;
    if (this.isMutationFenced) return noteStyleFailure('read-only', MUTATION_FENCE_MESSAGE);
    if (expectedRevision !== this.noteStyleRevision(pageId))
      return noteStyleFailure('stale-revision', 'This note changed while its style editor was open. Reopen it to review the latest version.');

    if (!(await this.queue.flush())) {
      return noteStyleFailure('save-failed', this.queue.status.error ?? 'Pending changes could not be saved.');
    }

    try {
      return await this.exclusive(async () => {
        const latestTargetError = this.noteStyleTargetError(pageId);
        if (latestTargetError) return latestTargetError;
        if (this.isMutationFenced) return noteStyleFailure('read-only', MUTATION_FENCE_MESSAGE);
        if (expectedRevision !== this.noteStyleRevision(pageId))
          return noteStyleFailure(
            'stale-revision',
            'This note changed while its style editor was open. Reopen it to review the latest version.',
          );

        const current = ownPage(this.state.pages, pageId);
        if (!current) return noteStyleFailure('page-not-found', 'That page no longer exists.');
        const beforeStyle = noteStyleValue(current.extra);
        const applied = applyCommand(this.state, { ...command, now: Date.now() });
        if (!applied.ok) return noteStyleFailure('unsupported', applied.error);
        const { state: candidate, changes } = applied.value;
        const refusal = this.validateChanges(changes, candidate);
        if (refusal) return noteStyleFailure('read-only', refusal);
        const page = ownPage(candidate.pages, pageId);
        if (!page) return noteStyleFailure('page-not-found', 'That page no longer exists.');

        const batch: WriteBatch = {
          pages: changes.pages.has(pageId) ? [page] : [],
          docs: [],
          removed: [],
          checkPages: [pageId],
          state: candidate,
        };
        await this.repository.markInitialized();
        await this.repository.write(batch);

        if (changes.pages.has(pageId)) {
          const latest = ownPage(this.state.pages, pageId);
          if (!latest || latest.kind !== 'page')
            return noteStyleFailure('page-not-found', 'That page no longer exists.');
          const latestStyle = noteStyleValue(latest.extra);
          const nextStyle = noteStyleValue(page.extra);
          if (!sameStyleValue(latestStyle, beforeStyle) && !sameStyleValue(latestStyle, nextStyle)) {
            return noteStyleFailure(
              'save-conflict',
              'The note style changed while it was being saved; reopen the editor to review the latest version.',
            );
          }
          const extra = command.type === 'page.setNoteStyle'
            ? mergeNoteStyleExtra(latest.extra, command.style)
            : restoreNoteStyleExtra(latest.extra, command.style);
          if (!extra)
            return noteStyleFailure('unsupported', 'This note style uses an unsupported format and was left unchanged.');
          this.state = {
            ...this.state,
            pages: {
              ...this.state.pages,
              [pageId]: { ...latest, extra, updatedAt: Math.max(latest.updatedAt, page.updatedAt) },
            },
          };
          this.bumpNoteStyleRevisions([pageId]);
          this.refreshPilotDataRevisions(this.state);
          for (const listener of this.listeners) listener();
        }

        const saved = ownPage(this.state.pages, pageId);
        if (!saved || saved.kind !== 'page')
          return noteStyleFailure('page-not-found', 'That page no longer exists.');
        return {
          ok: true,
          value: {
            pageId,
            revision: this.noteStyleRevision(pageId),
            style: projectNoteStyle(noteStyleValue(saved.extra)),
          },
        };
      });
    } catch (error) {
      if (error instanceof WorkspaceWriteError && error.code === 'save-conflict')
        return noteStyleFailure('save-conflict', error.message);
      if (error instanceof WorkspaceWriteError && error.code === 'unsafe-frontmatter')
        return noteStyleFailure('save-failed', error.message);
      return noteStyleFailure(
        'save-failed',
        error instanceof Error ? error.message : 'The note style could not be confirmed on disk.',
      );
    }
  }

  async writeMeta(name: string, text: string, expect?: string | null): Promise<void> {
    if (this.isMutationFenced) throw new Error(MUTATION_FENCE_MESSAGE);
    await this.repository.writeMeta?.(name, text, expect);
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
    if (this.isMutationFenced) return fail(MUTATION_FENCE_MESSAGE);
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
      for (const databaseId of pilotDataDatabasesForPages(this.state, accepted)) {
        this.pilotDataHistory.invalidate(databaseId);
      }
      this.state = { pages, docs };
      this.bumpNoteStyleRevisions(accepted);
      for (const databaseId of pilotDataDatabasesForPages(this.state, accepted)) {
        this.pilotDataHistory.invalidate(databaseId);
      }
      this.refreshPilotDataRevisions(this.state);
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
    const recoveredDuplicates = await session.recoverRowDuplicateAfterOpen();
    if (!recoveredDuplicates.ok) {
      session.queue.dispose();
      repo.close();
      return fail(recoveredDuplicates.error);
    }
    return ok(session);
  }

  getState = (): WorkspaceState => this.state;

  get isClosed(): boolean {
    return this.closed;
  }

  get isMutationFenced(): boolean {
    return this.mutationFenced || this.scopedMutationFences > 0;
  }

  get pendingDefaultRowCreationIds(): readonly PageId[] {
    return [...new Set([...this.pendingDefaultRowCreations, ...this.inFlightDefaultRowCreations])];
  }

  get hasDefaultRowCreationInFlight(): boolean {
    return this.inFlightDefaultRowCreations.size > 0;
  }

  markDefaultRowCreationPending(id: PageId): void {
    this.pendingDefaultRowCreations.add(id);
  }

  clearDefaultRowCreationPending(id: PageId): void {
    this.pendingDefaultRowCreations.delete(id);
  }

  clearAllDefaultRowCreationsPending(): void {
    this.pendingDefaultRowCreations.clear();
  }

  beginDefaultRowCreation(id: PageId): void {
    this.inFlightDefaultRowCreations.add(id);
  }

  finishDefaultRowCreation(id: PageId): void {
    this.inFlightDefaultRowCreations.delete(id);
  }

  setMutationFenced(fenced: boolean): void {
    if (this.mutationFenced === fenced) return;
    const wasFenced = this.isMutationFenced;
    this.mutationFenced = fenced;
    if (wasFenced === this.isMutationFenced) return;
    this.notifyMutationFenceListeners();
  }

  /** Holds the mutation fence for one async lifecycle operation without releasing other owners' fences. */
  acquireMutationFence(): () => void {
    const wasFenced = this.isMutationFenced;
    this.scopedMutationFences += 1;
    if (!wasFenced) this.notifyMutationFenceListeners();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const wasHeld = this.isMutationFenced;
      this.scopedMutationFences = Math.max(0, this.scopedMutationFences - 1);
      if (wasHeld !== this.isMutationFenced) this.notifyMutationFenceListeners();
    };
  }

  private notifyMutationFenceListeners(): void {
    for (const listener of [...this.mutationFenceListeners]) {
      try {
        listener();
      } catch {
        // fence listeners must not block lifecycle updates
      }
    }
  }

  subscribeMutationFence(listener: () => void): () => void {
    this.mutationFenceListeners.add(listener);
    return () => this.mutationFenceListeners.delete(listener);
  }

  onClose(listener: () => void): () => void {
    if (this.closed) {
      listener();
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  /** Reports new data edits so app-level redo can discard only overlapping cell changes. */
  subscribePilotDataEdits(
    listener: (
      databaseId: PageId,
      changes: readonly Pick<PilotDataHistoryCellChange, 'rowId' | 'propertyId'>[],
    ) => void,
  ): () => void {
    this.pilotDataEditListeners.add(listener);
    return () => this.pilotDataEditListeners.delete(listener);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get saveStatus(): SaveStatus {
    return this.queue.status;
  }

  pilotDataRevision(databaseId: PageId): string {
    let entry = this.pilotDataRevisions.get(databaseId);
    if (!entry) {
      this.pilotDataRevisionClock += 1;
      entry = {
        fingerprint: pilotDataFingerprint(this.state, databaseId, this.unreadable, this.protectedReasons),
        revision: this.pilotDataRevisionClock,
      };
      this.pilotDataRevisions.set(databaseId, entry);
    }
    return `${this.pilotDataSessionId}:r${entry.revision}`;
  }

  pilotDataHistorySnapshot(databaseId: PageId): PilotDataHistorySnapshot {
    return this.pilotDataHistory.snapshot(databaseId);
  }

  pilotDataHistorySequence(databaseId: PageId, direction: PilotDataHistoryDirection): number | null {
    return this.pilotDataHistory.sequence(databaseId, direction);
  }

  invalidatePilotDataHistoryCells(
    databaseId: PageId,
    cells: readonly Pick<PilotDataHistoryCellChange, 'rowId' | 'propertyId'>[],
  ): void {
    this.pilotDataHistory.invalidateCells(databaseId, cells);
  }

  private recordPilotDataHistory(databaseId: PageId, entry: PilotDataHistoryEntry): void {
    // Pilot-data callbacks run immediately before their SaveQueue enqueue.
    this.pilotDataHistory.record(databaseId, entry, this.queue.revision + 1);
    const changes = isPilotDataHistoryBatch(entry) ? entry.changes : [entry];
    const coordinates = changes.map(({ rowId, propertyId }) => ({ rowId, propertyId }));
    for (const listener of [...this.pilotDataEditListeners]) {
      try {
        listener(databaseId, coordinates);
      } catch {
        // A history observer must not interrupt the already validated data edit.
      }
    }
  }

  patchPilotDataCell(input: {
    databaseId: PageId;
    rowId: PageId;
    propertyId: string;
    value: unknown;
    expectedRevision: string;
  }): { ok: true; revision: string } | { ok: false; code: string; message: string } {
    if (this.closed) return { ok: false, code: 'session-closed', message: 'The workspace session is closed.' };
    if (this.isMutationFenced) return { ok: false, code: 'read-only', message: MUTATION_FENCE_MESSAGE };
    const captured = ownDataFields(input, ['databaseId', 'rowId', 'propertyId', 'value', 'expectedRevision']);
    const raw = captured?.values;
    if (!captured?.valid || !raw || !isPilotDataId(raw.databaseId)) {
      return { ok: false, code: 'invalid-value', message: 'Cell update requires a valid database identifier.' };
    }
    const databaseId = raw.databaseId;
    const rowId = raw.rowId;
    const propertyId = raw.propertyId;
    const candidateValue = raw.value;
    const expectedRevision = raw.expectedRevision;
    if (!isPilotDataId(rowId) || !isPilotDataId(propertyId) || !isPilotDataRevision(expectedRevision)) {
      return { ok: false, code: 'invalid-value', message: 'Cell update contains an invalid identifier or revision.' };
    }
    const database = ownPage(this.state.pages, databaseId);
    if (!database || database.kind !== 'database') {
      return { ok: false, code: 'not-opted-in', message: 'That database is not available.' };
    }
    if (
      !database.database ||
      database.encrypted ||
      this.unreadable.has(database.id) ||
      this.protectedReasons.has(database.id) ||
      isEffectivelyTrashed(this.state.pages, database.id)
    ) {
      return { ok: false, code: 'unsupported', message: 'That database is unavailable or protected.' };
    }
    if (hasLiveCanvasRow(this.state.pages, database.id)) {
      return { ok: false, code: 'unsupported', message: 'Canvas rows are not supported by Polaris Dados.' };
    }
    const revision = this.pilotDataRevision(database.id);
    if (expectedRevision !== revision) {
      return { ok: false, code: 'stale-revision', message: 'The database changed after this snapshot was read.' };
    }
    if (this.queue.status.errorCode === 'save-conflict') {
      return {
        ok: false,
        code: 'save-conflict',
        message:
          this.queue.status.error ??
          'A prior save conflicted with external changes; reopen the vault before editing again.',
      };
    }
    const row = ownPage(this.state.pages, rowId);
    if (
      !row ||
      row.parentId !== database.id ||
      isEffectivelyTrashed(this.state.pages, row.id) ||
      row.encrypted ||
      this.unreadable.has(row.id) ||
      this.protectedReasons.has(row.id)
    ) {
      return { ok: false, code: 'row-not-found', message: 'That database row is unavailable or read only.' };
    }
    const matchingProperties = database.database.properties.filter((candidate) => candidate.id === propertyId);
    if (matchingProperties.length === 0) {
      return { ok: false, code: 'property-not-found', message: 'That database property no longer exists.' };
    }
    if (matchingProperties.length !== 1) {
      return { ok: false, code: 'unsupported', message: 'That database property identifier is ambiguous.' };
    }
    const property = matchingProperties[0]!;
    if (!isPilotDataEditableType(property.type)) {
      return {
        ok: false,
        code: 'read-only',
        message: 'Only manual editable properties can be edited through this contract.',
      };
    }
    const validationError = validatePilotDataCellCandidate(property, candidateValue);
    if (validationError) {
      return { ok: false, code: 'invalid-value', message: validationError };
    }
    const value: PropValue =
      property.type === 'multiSelect' && Array.isArray(candidateValue)
        ? candidateValue.length > 0
          ? [...candidateValue]
          : null
        : property.type === 'relation' && Array.isArray(candidateValue)
          ? candidateValue.length > 0
            ? candidateValue.map((item) => String(item).trim())
            : null
          : property.type === 'datetime' && typeof candidateValue === 'string'
            ? new Date(Date.parse(candidateValue)).toISOString()
            : (candidateValue as PropValue);
    const before = pilotDataCellValue(row.properties, property.id);
    if (!before) {
      return { ok: false, code: 'unsupported', message: 'That cell is not a representable value.' };
    }
    if (!isPilotDataHistoryCellValueForType(before, property.type)) {
      return { ok: false, code: 'unsupported', message: 'That cell value does not match its property type.' };
    }
    if ((!before.present && value === null) || (before.present && samePilotDataRawValue(before.value, value))) {
      return { ok: true, revision };
    }

    if (property.type === 'relation') {
      const plan = planRelationBatchUpdate(
        this.state,
        [{ rowId: row.id, propId: property.id, value }],
        { protectedIds: this.protectedPilotIds(), now: Date.now() },
      );
      if (!plan.ok) return { ok: false, code: 'read-only', message: plan.reason };
      if (plan.commands.length === 0) return { ok: true, revision };

      const beforeByCell = new Map<string, PilotDataHistoryCellValue>();
      const otherDatabaseIds = new Set<PageId>();
      for (const cell of plan.touchedCells) {
        const cellRow = ownPage(this.state.pages, cell.rowId);
        if (!cellRow) continue;
        if (cellRow.parentId && cellRow.parentId !== database.id) {
          otherDatabaseIds.add(cellRow.parentId);
        }
        const snap = pilotDataCellValue(cellRow.properties, cell.propertyId);
        if (snap) beforeByCell.set(`${cell.rowId}\0${cell.propertyId}`, snap);
      }

      let stagedRevision = revision;
      const result = this.executePilotDataCommands(plan.commands, database.id, () => {
        for (const otherDbId of otherDatabaseIds) {
          this.pilotDataHistory.invalidate(otherDbId);
        }
        stagedRevision = this.pilotDataRevision(database.id);
        const changes: PilotDataHistoryCellChange[] = [];
        for (const cell of plan.touchedCells) {
          const cellBefore = beforeByCell.get(`${cell.rowId}\0${cell.propertyId}`);
          if (!cellBefore) continue;
          const updatedRow = ownPage(this.state.pages, cell.rowId);
          const after =
            (updatedRow ? pilotDataCellValue(updatedRow.properties, cell.propertyId) : null) ?? {
              present: false as const,
              value: null,
            };
          if (!samePilotDataCellValue(cellBefore, after)) {
            changes.push({
              rowId: cell.rowId,
              propertyId: cell.propertyId,
              before: cellBefore,
              after,
            });
          }
        }
        if (changes.length === 1) {
          this.recordPilotDataHistory(database.id, changes[0]!);
        } else if (changes.length > 1) {
          this.recordPilotDataHistory(database.id, { kind: 'batch', changes });
        }
      });
      if (!result.ok) return { ok: false, code: 'read-only', message: result.error };
      return { ok: true, revision: stagedRevision };
    }

    let stagedRevision = revision;
    const result = this.executePilotDataCommand(
      {
        type: 'page.setProperties',
        id: row.id,
        values: { [property.id]: value },
        now: Date.now(),
      },
      database.id,
      () => {
        stagedRevision = this.pilotDataRevision(database.id);
        const updatedRow = ownPage(this.state.pages, row.id);
        const after =
          (updatedRow ? pilotDataCellValue(updatedRow.properties, property.id) : null) ?? {
            present: false as const,
            value: null,
          };
        if (!samePilotDataCellValue(before, after)) {
          this.recordPilotDataHistory(database.id, {
            rowId: row.id,
            propertyId: property.id,
            before,
            after,
          });
        }
      },
    );
    if (!result.ok) return { ok: false, code: 'read-only', message: result.error };
    return { ok: true, revision: stagedRevision };
  }

  pilotDataHistoryChange(input: { databaseId: PageId; direction: unknown; expectedRevision: unknown }):
    | { ok: true; status: 'staged' | 'no-op'; revision: string }
    | {
        ok: false;
        code:
          | 'session-closed'
          | 'invalid-value'
          | 'unsupported'
          | 'not-opted-in'
          | 'stale-revision'
          | 'row-not-found'
          | 'property-not-found'
          | 'read-only'
          | 'save-conflict';
        message: string;
      } {
    if (this.closed) return { ok: false, code: 'session-closed', message: 'The workspace session is closed.' };
    if (this.isMutationFenced) return { ok: false, code: 'read-only', message: MUTATION_FENCE_MESSAGE };
    const capturedInput = ownDataFields(input, ['databaseId', 'direction', 'expectedRevision']);
    const rawInput = capturedInput?.values;
    const databaseId = rawInput?.databaseId;
    const directionValue = rawInput?.direction;
    const expectedRevision = rawInput?.expectedRevision;
    if (!capturedInput?.valid || !isPilotDataId(databaseId)) {
      return { ok: false, code: 'invalid-value', message: 'History requires a valid database identifier.' };
    }
    if (directionValue !== 'undo' && directionValue !== 'redo') {
      return { ok: false, code: 'invalid-value', message: 'History direction must be undo or redo.' };
    }
    const direction = directionValue as PilotDataHistoryDirection;
    if (!isPilotDataRevision(expectedRevision)) {
      return { ok: false, code: 'invalid-value', message: 'History requires a snapshot revision.' };
    }
    const database = ownPage(this.state.pages, databaseId);
    if (!database || database.kind !== 'database') {
      return { ok: false, code: 'not-opted-in', message: 'That database is not available.' };
    }
    if (
      !database.database ||
      database.encrypted ||
      this.unreadable.has(database.id) ||
      this.protectedReasons.has(database.id) ||
      isEffectivelyTrashed(this.state.pages, database.id)
    ) {
      return { ok: false, code: 'unsupported', message: 'That database is unavailable or unsupported.' };
    }
    if (hasLiveCanvasRow(this.state.pages, database.id)) {
      return { ok: false, code: 'unsupported', message: 'Canvas rows are not supported by Polaris Dados history.' };
    }
    const revision = this.pilotDataRevision(database.id);
    if (expectedRevision !== revision) {
      return { ok: false, code: 'stale-revision', message: 'The database changed after this snapshot was read.' };
    }
    if (this.queue.status.errorCode === 'save-conflict') {
      return {
        ok: false,
        code: 'save-conflict',
        message:
          this.queue.status.error ??
          'A prior save conflicted with external changes; reopen the vault before undoing.',
      };
    }
    const entry = this.pilotDataHistory.peek(database.id, direction);
    if (!entry) return { ok: true, status: 'no-op', revision };
    const changes: readonly PilotDataHistoryCellChange[] = isPilotDataHistoryBatch(entry)
      ? entry.changes
      : [entry];
    if (changes.length === 0) return { ok: true, status: 'no-op', revision };

    const updatedPages = { ...this.state.pages };
    const touchedRowIds = new Set<PageId>();
    const touchedDatabaseIds = new Set<PageId>([database.id]);
    const now = Date.now();
    for (const change of changes) {
      const row = ownPage(updatedPages, change.rowId);
      const rowDb = row?.parentId ? ownPage(this.state.pages, row.parentId) : undefined;
      if (
        !row ||
        !rowDb ||
        rowDb.kind !== 'database' ||
        !rowDb.database ||
        isEffectivelyTrashed(this.state.pages, rowDb.id) ||
        rowDb.encrypted ||
        this.unreadable.has(rowDb.id) ||
        this.protectedReasons.has(rowDb.id) ||
        isEffectivelyTrashed(this.state.pages, row.id) ||
        row.encrypted ||
        this.unreadable.has(row.id) ||
        this.protectedReasons.has(row.id)
      ) {
        this.pilotDataHistory.markConflict(database.id, direction, entry);
        return { ok: false, code: 'row-not-found', message: 'That history row is no longer available.' };
      }
      const properties = rowDb.database.properties.filter((candidate) => candidate.id === change.propertyId);
      if (properties.length === 0) {
        this.pilotDataHistory.markConflict(database.id, direction, entry);
        return { ok: false, code: 'property-not-found', message: 'That history property no longer exists.' };
      }
      const property = properties[0]!;
      if (properties.length !== 1 || !isPilotDataEditableType(property.type)) {
        this.pilotDataHistory.markConflict(database.id, direction, entry);
        return {
          ok: false,
          code: 'unsupported',
          message: 'That history property is no longer an editable Polaris Dados property.',
        };
      }
      if (rowDb.id !== database.id && property.type !== 'relation') {
        this.pilotDataHistory.markConflict(database.id, direction, entry);
        return { ok: false, code: 'row-not-found', message: 'That history row is no longer available.' };
      }
      const expectedBefore = direction === 'undo' ? change.after : change.before;
      const target = direction === 'undo' ? change.before : change.after;
      if (
        !isValidPilotDataCellValue(expectedBefore) ||
        !isValidPilotDataCellValue(target) ||
        !isPilotDataHistoryCellValueForType(expectedBefore, property.type) ||
        !isPilotDataHistoryCellValueForType(target, property.type)
      ) {
        this.pilotDataHistory.markConflict(database.id, direction, entry);
        return { ok: false, code: 'unsupported', message: 'That history cell is not a representable value.' };
      }
      const current = pilotDataCellValue(row.properties, property.id);
      if (!current || !samePilotDataCellValue(current, expectedBefore)) {
        this.pilotDataHistory.markConflict(database.id, direction, entry);
        return { ok: false, code: 'stale-revision', message: 'That cell changed after this edit was recorded.' };
      }

      const nextProperties = { ...row.properties };
      if (target.present) {
        const nextVal: PropValue = Array.isArray(target.value)
          ? [...target.value]
          : (target.value as string | number | boolean | null);
        setOwnPropertyValue(nextProperties, property.id, nextVal);
      } else delete nextProperties[property.id];

      updatedPages[row.id] = { ...row, properties: nextProperties, updatedAt: now };
      touchedRowIds.add(row.id);
      touchedDatabaseIds.add(rowDb.id);
    }

    const nextState: WorkspaceState = {
      ...this.state,
      pages: updatedPages,
    };
    const stateChanges = { pages: touchedRowIds, docs: new Set<PageId>(), removed: new Set<PageId>() };
    const refusal = this.validateChanges(stateChanges, nextState);
    if (refusal) {
      this.pilotDataHistory.markConflict(database.id, direction, entry);
      return { ok: false, code: 'read-only', message: refusal };
    }

    const previousState = this.state;
    const previousDatabaseRevision = this.pilotDataRevisions.get(database.id);
    const previousRevisionClock = this.pilotDataRevisionClock;
    this.state = nextState;
    this.refreshPilotDataRevisions(this.state);
    const stagedRevision = this.pilotDataRevision(database.id);
    if (!this.pilotDataHistory.commitMove(database.id, direction, entry, this.queue.revision + 1)) {
      this.state = previousState;
      if (previousDatabaseRevision) this.pilotDataRevisions.set(database.id, previousDatabaseRevision);
      else this.pilotDataRevisions.delete(database.id);
      this.pilotDataRevisionClock = previousRevisionClock;
      this.pilotDataHistory.markConflict(database.id, direction, entry);
      return { ok: false, code: 'stale-revision', message: 'That history step changed before it could be applied.' };
    }
    for (const touchedDbId of touchedDatabaseIds) {
      if (touchedDbId !== database.id) this.pilotDataHistory.invalidate(touchedDbId);
    }
    this.bumpNoteStyleRevisions(touchedRowIds);
    this.queue.enqueue(stateChanges, false, [...touchedDatabaseIds]);
    for (const listener of this.listeners) listener();
    return { ok: true, status: 'staged', revision: stagedRevision };
  }

  clearPilotDataCells(input: {
    databaseId: PageId;
    cells: unknown;
    expectedRevision: string;
  }): { ok: true; clearedCount: number; revision: string } | { ok: false; code: string; message: string } {
    if (this.closed) return { ok: false, code: 'session-closed', message: 'The workspace session is closed.' };
    if (this.isMutationFenced) return { ok: false, code: 'read-only', message: MUTATION_FENCE_MESSAGE };
    const captured = ownDataFields(input, ['databaseId', 'cells', 'expectedRevision']);
    const raw = captured?.values;
    if (!captured?.valid || !raw || !isPilotDataId(raw.databaseId)) {
      return { ok: false, code: 'invalid-value', message: 'Cell clear requires a valid database identifier.' };
    }
    const databaseId = raw.databaseId;
    const expectedRevision = raw.expectedRevision;
    if (!isPilotDataRevision(expectedRevision) || !Array.isArray(raw.cells) || raw.cells.length === 0 || raw.cells.length > 1000) {
      return { ok: false, code: 'invalid-value', message: 'Cell clear requires between 1 and 1,000 valid cells.' };
    }
    const requestedCells: Array<{ rowId: PageId; propertyId: string }> = [];
    const seenKeys = new Set<string>();
    for (const item of raw.cells) {
      const cellFields = ownDataFields(item, ['rowId', 'propertyId']);
      const cellValues = cellFields?.values;
      if (
        !cellFields?.valid ||
        !cellValues ||
        !isPilotDataId(cellValues.rowId) ||
        !isPilotDataId(cellValues.propertyId)
      ) {
        return { ok: false, code: 'invalid-value', message: 'Cell clear contains an invalid cell coordinate.' };
      }
      const key = `${cellValues.rowId}\0${cellValues.propertyId}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      requestedCells.push({ rowId: cellValues.rowId, propertyId: cellValues.propertyId });
    }
    const database = ownPage(this.state.pages, databaseId);
    if (!database || database.kind !== 'database') {
      return { ok: false, code: 'not-opted-in', message: 'That database is not available.' };
    }
    if (
      !database.database ||
      database.encrypted ||
      this.unreadable.has(database.id) ||
      this.protectedReasons.has(database.id) ||
      isEffectivelyTrashed(this.state.pages, database.id)
    ) {
      return { ok: false, code: 'unsupported', message: 'That database is unavailable or protected.' };
    }
    if (hasLiveCanvasRow(this.state.pages, database.id)) {
      return { ok: false, code: 'unsupported', message: 'Canvas rows are not supported by Polaris Dados.' };
    }
    const revision = this.pilotDataRevision(database.id);
    if (expectedRevision !== revision) {
      return { ok: false, code: 'stale-revision', message: 'The database changed after this snapshot was read.' };
    }
    if (this.queue.status.errorCode === 'save-conflict') {
      return {
        ok: false,
        code: 'save-conflict',
        message:
          this.queue.status.error ??
          'A prior save conflicted with external changes; reopen the vault before editing again.',
      };
    }

    const pendingClears: Array<{ rowId: PageId; propertyId: string; before: PilotDataHistoryCellValue }> = [];
    for (const cell of requestedCells) {
      const row = ownPage(this.state.pages, cell.rowId);
      if (
        !row ||
        row.parentId !== database.id ||
        isEffectivelyTrashed(this.state.pages, row.id) ||
        row.encrypted ||
        this.unreadable.has(row.id) ||
        this.protectedReasons.has(row.id)
      ) {
        return { ok: false, code: 'row-not-found', message: 'That database row is unavailable or read only.' };
      }
      const matchingProperties = database.database.properties.filter((candidate) => candidate.id === cell.propertyId);
      if (matchingProperties.length === 0) {
        return { ok: false, code: 'property-not-found', message: 'That database property no longer exists.' };
      }
      if (matchingProperties.length !== 1) {
        return { ok: false, code: 'unsupported', message: 'That database property identifier is ambiguous.' };
      }
      const property = matchingProperties[0]!;
      if (!isPilotDataEditableType(property.type)) {
        continue;
      }
      const before = pilotDataCellValue(row.properties, property.id);
      if (!before) {
        return { ok: false, code: 'unsupported', message: 'That cell is not a representable value.' };
      }
      if (!isPilotDataHistoryCellValueForType(before, property.type)) {
        return { ok: false, code: 'unsupported', message: 'That cell value does not match its property type.' };
      }
      if (!before.present || before.value === null) {
        continue;
      }
      pendingClears.push({ rowId: row.id, propertyId: property.id, before });
    }

    if (pendingClears.length === 0) {
      return { ok: true, clearedCount: 0, revision };
    }

    const now = Date.now();
    const plan = planRelationBatchUpdate(
      this.state,
      pendingClears.map((item) => ({ rowId: item.rowId, propId: item.propertyId, value: null })),
      { protectedIds: this.protectedPilotIds(), now },
    );
    if (!plan.ok) return { ok: false, code: 'read-only', message: plan.reason };
    if (plan.commands.length === 0) return { ok: true, clearedCount: 0, revision };

    const beforeByCell = new Map<string, PilotDataHistoryCellValue>();
    const otherDatabaseIds = new Set<PageId>();
    for (const cell of plan.touchedCells) {
      const cellRow = ownPage(this.state.pages, cell.rowId);
      if (!cellRow) continue;
      if (cellRow.parentId && cellRow.parentId !== database.id) {
        otherDatabaseIds.add(cellRow.parentId);
      }
      const snap = pilotDataCellValue(cellRow.properties, cell.propertyId);
      if (snap) beforeByCell.set(`${cell.rowId}\0${cell.propertyId}`, snap);
    }

    let stagedRevision = revision;
    const result = this.executePilotDataCommands(plan.commands, database.id, () => {
      for (const otherDbId of otherDatabaseIds) {
        this.pilotDataHistory.invalidate(otherDbId);
      }
      stagedRevision = this.pilotDataRevision(database.id);
      const changes: PilotDataHistoryCellChange[] = [];
      for (const cell of plan.touchedCells) {
        const cellBefore = beforeByCell.get(`${cell.rowId}\0${cell.propertyId}`);
        if (!cellBefore) continue;
        const updatedRow = ownPage(this.state.pages, cell.rowId);
        const after =
          (updatedRow ? pilotDataCellValue(updatedRow.properties, cell.propertyId) : null) ?? {
            present: false as const,
            value: null,
          };
        if (!samePilotDataCellValue(cellBefore, after)) {
          changes.push({
            rowId: cell.rowId,
            propertyId: cell.propertyId,
            before: cellBefore,
            after,
          });
        }
      }
      if (changes.length === 1) {
        this.recordPilotDataHistory(database.id, changes[0]!);
      } else if (changes.length > 1) {
        this.recordPilotDataHistory(database.id, { kind: 'batch', changes });
      }
    });
    if (!result.ok) return { ok: false, code: 'read-only', message: result.error };
    return { ok: true, clearedCount: pendingClears.length, revision: stagedRevision };
  }

  /** Applies a validated grid fill or paste as one protected transaction and contextual history entry. */
  applyPilotDataCells(input: {
    databaseId: PageId;
    cells: unknown;
    expectedRevision: string;
  }):
    | { ok: true; updatedCount: number; revision: string }
    | { ok: false; code: string; message: string } {
    if (this.closed) return { ok: false, code: 'session-closed', message: 'The workspace session is closed.' };
    if (this.isMutationFenced) return { ok: false, code: 'read-only', message: MUTATION_FENCE_MESSAGE };
    const captured = ownDataFields(input, ['databaseId', 'cells', 'expectedRevision']);
    const raw = captured?.values;
    if (!captured?.valid || !raw || !isPilotDataId(raw.databaseId)) {
      return { ok: false, code: 'invalid-value', message: 'Grid operation requires a valid database identifier.' };
    }
    const databaseId = raw.databaseId;
    const expectedRevision = raw.expectedRevision;
    if (
      !isPilotDataRevision(expectedRevision) ||
      !Array.isArray(raw.cells) ||
      raw.cells.length === 0 ||
      raw.cells.length > 1000
    ) {
      return { ok: false, code: 'invalid-value', message: 'Grid operation requires between 1 and 1,000 valid cells.' };
    }
    const requested: Array<{ rowId: PageId; propertyId: string; value: unknown }> = [];
    const seen = new Set<string>();
    for (const item of raw.cells) {
      const fields = ownDataFields(item, ['rowId', 'propertyId', 'value']);
      const cell = fields?.values;
      if (
        !fields?.valid ||
        !cell ||
        !isPilotDataId(cell.rowId) ||
        !isPilotDataId(cell.propertyId) ||
        !isPilotDataCellCandidateShape(cell.value)
      ) {
        return { ok: false, code: 'invalid-value', message: 'Grid operation contains an invalid coordinate or value.' };
      }
      const key = `${cell.rowId}\0${cell.propertyId}`;
      if (seen.has(key)) return { ok: false, code: 'invalid-value', message: 'Grid operation contains a duplicate destination cell.' };
      seen.add(key);
      requested.push({ rowId: cell.rowId, propertyId: cell.propertyId, value: cell.value });
    }

    const database = ownPage(this.state.pages, databaseId);
    if (!database || database.kind !== 'database') {
      return { ok: false, code: 'not-opted-in', message: 'That database is not available.' };
    }
    if (
      !database.database ||
      database.encrypted ||
      this.unreadable.has(database.id) ||
      this.protectedReasons.has(database.id) ||
      isEffectivelyTrashed(this.state.pages, database.id) ||
      hasLiveCanvasRow(this.state.pages, database.id)
    ) {
      return { ok: false, code: 'unsupported', message: 'That database is unavailable or protected.' };
    }
    const revision = this.pilotDataRevision(database.id);
    if (expectedRevision !== revision) {
      return { ok: false, code: 'stale-revision', message: 'The database changed after the grid operation preview.' };
    }
    if (this.queue.status.errorCode === 'save-conflict') {
      return {
        ok: false,
        code: 'save-conflict',
        message: this.queue.status.error ?? 'A prior save conflicted with external changes; reopen the vault before editing again.',
      };
    }

    const pending: Array<{
      rowId: PageId;
      propertyId: string;
      property: NonNullable<PageMeta['database']>['properties'][number];
      value: PropValue;
      before: PilotDataHistoryCellValue;
    }> = [];
    for (const cell of requested) {
      const row = ownPage(this.state.pages, cell.rowId);
      if (
        !row ||
        row.parentId !== database.id ||
        isEffectivelyTrashed(this.state.pages, row.id) ||
        row.encrypted ||
        this.unreadable.has(row.id) ||
        this.protectedReasons.has(row.id)
      ) {
        return { ok: false, code: 'row-not-found', message: 'A destination row is unavailable or read only.' };
      }
      const matches = database.database.properties.filter((candidate) => candidate.id === cell.propertyId);
      if (matches.length !== 1) {
        return {
          ok: false,
          code: matches.length === 0 ? 'property-not-found' : 'unsupported',
          message: matches.length === 0 ? 'A destination property no longer exists.' : 'A destination property identifier is ambiguous.',
        };
      }
      const property = matches[0]!;
      if (!isPilotDataEditableType(property.type) || property.fillMode === 'calculated') {
        return { ok: false, code: 'read-only', message: 'Only manual editable properties can receive a grid fill or paste.' };
      }
      // Grid updates may clear an occupied number cell; patchCell keeps its stricter legacy contract.
      const candidateValue = property.type === 'relation' && typeof cell.value === 'string' ? [cell.value] : cell.value;
      const invalid = property.type === 'number' && candidateValue === null
        ? null
        : validatePilotDataCellCandidate(property, candidateValue);
      if (invalid) return { ok: false, code: 'invalid-value', message: invalid };
      const value: PropValue =
        property.type === 'multiSelect' && Array.isArray(candidateValue)
          ? candidateValue.length > 0
            ? [...candidateValue]
            : null
          : property.type === 'relation' && Array.isArray(candidateValue)
            ? candidateValue.length > 0
              ? candidateValue.map((item) => String(item).trim())
              : null
            : property.type === 'datetime' && typeof candidateValue === 'string'
              ? new Date(Date.parse(candidateValue)).toISOString()
              : (candidateValue as PropValue);
      const before = pilotDataCellValue(row.properties, property.id);
      if (!before || !isPilotDataHistoryCellValueForType(before, property.type)) {
        return { ok: false, code: 'unsupported', message: 'A destination cell cannot be represented safely.' };
      }
      if (samePilotDataRawValue(before.value, value) || (!before.present && value === null)) continue;
      pending.push({ rowId: row.id, propertyId: property.id, property, value, before });
    }
    if (pending.length === 0) return { ok: true, updatedCount: 0, revision };

    const now = Date.now();
    const relationUpdates = pending
      .filter((cell) => cell.property.type === 'relation')
      .map((cell) => ({ rowId: cell.rowId, propId: cell.propertyId, value: cell.value }));
    const relationPlan = planRelationBatchUpdate(this.state, relationUpdates, {
      protectedIds: this.protectedPilotIds(),
      now,
    });
    if (!relationPlan.ok) return { ok: false, code: 'read-only', message: relationPlan.reason };

    const valuesByRow = new Map<PageId, Record<string, PropValue>>();
    for (const cell of pending) {
      if (cell.property.type === 'relation') continue;
      const values = valuesByRow.get(cell.rowId) ?? {};
      values[cell.propertyId] = cell.value;
      valuesByRow.set(cell.rowId, values);
    }
    const commands: Command[] = [
      ...[...valuesByRow].map(([rowId, values]): Command => ({ type: 'page.setProperties', id: rowId, values, now })),
      ...relationPlan.commands,
    ];
    if (commands.length === 0) return { ok: true, updatedCount: 0, revision };

    const touchedByKey = new Map<string, { rowId: PageId; propertyId: string }>();
    for (const cell of pending) touchedByKey.set(`${cell.rowId}\0${cell.propertyId}`, cell);
    const otherDatabaseIds = new Set<PageId>();
    for (const cell of relationPlan.touchedCells) {
      const row = ownPage(this.state.pages, cell.rowId);
      if (row?.parentId && row.parentId !== database.id) otherDatabaseIds.add(row.parentId);
      touchedByKey.set(`${cell.rowId}\0${cell.propertyId}`, cell);
    }
    const beforeByCell = new Map<string, PilotDataHistoryCellValue>();
    for (const cell of touchedByKey.values()) {
      const row = ownPage(this.state.pages, cell.rowId);
      const before = row ? pilotDataCellValue(row.properties, cell.propertyId) : null;
      if (before) beforeByCell.set(`${cell.rowId}\0${cell.propertyId}`, before);
    }

    let stagedRevision = revision;
    const result = this.executePilotDataCommands(commands, database.id, () => {
      for (const otherDatabaseId of otherDatabaseIds) this.pilotDataHistory.invalidate(otherDatabaseId);
      stagedRevision = this.pilotDataRevision(database.id);
      const changes: PilotDataHistoryCellChange[] = [];
      for (const cell of touchedByKey.values()) {
        const key = `${cell.rowId}\0${cell.propertyId}`;
        const before = beforeByCell.get(key);
        const row = ownPage(this.state.pages, cell.rowId);
        const after = (row ? pilotDataCellValue(row.properties, cell.propertyId) : null) ?? {
          present: false as const,
          value: null,
        };
        if (before && !samePilotDataCellValue(before, after)) {
          changes.push({ rowId: cell.rowId, propertyId: cell.propertyId, before, after });
        }
      }
      if (changes.length === 1) this.recordPilotDataHistory(database.id, changes[0]!);
      else if (changes.length > 1) this.recordPilotDataHistory(database.id, { kind: 'batch', changes });
    });
    if (!result.ok) return { ok: false, code: 'read-only', message: result.error };
    return { ok: true, updatedCount: pending.length, revision: stagedRevision };
  }

  /** Persist a sequence reservation before row defaults and formulas are evaluated. */
  async createSequencedDatabaseRow(
    command: Extract<Command, { type: 'page.create' }>,
    afterCreate?: (before: WorkspaceState, after: WorkspaceState) => void,
    resolveIndex?: (state: WorkspaceState) => number | null,
    onStaged?: (rowId: PageId) => void,
    validateBeforeStage?: () => Promise<string | null>,
  ): Promise<Result<PageId>> {
    const previous = this.sequenceCreationTail;
    let release!: () => void;
    this.sequenceCreationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      if (this.closed) return fail('The workspace session is closed.');
      if (this.isMutationFenced) return fail(MUTATION_FENCE_MESSAGE);
      if (command.parentId === null) return fail('A sequence default requires a database parent.');

      const databaseId = command.parentId;
      this.activeSequenceReservations.add(databaseId);
      let relationBatchFenced = false;
      try {
        if (!(await this.queue.flush())) {
          return fail(
            this.queue.status.error ??
              'The previous save could not be recovered. The row was not created; retry after the save recovers.',
          );
        }
        if (this.state.pages[command.id]?.parentId === databaseId) return ok(command.id);

        const initialGuardError = await validateBeforeStage?.();
        if (initialGuardError) return fail(initialGuardError);
        if (this.closed || this.isMutationFenced) return fail(MUTATION_FENCE_MESSAGE);

        const parent = this.state.pages[databaseId];
        const database = parent?.kind === 'database' ? parent.database : null;
        if (!parent || !database || !databaseHasSequenceDefaults(database)) {
          return fail('That database has no active numeric sequence default.');
        }
        if (
          parent.encrypted ||
          this.unreadable.has(parent.id) ||
          this.protectedReasons.has(parent.id) ||
          isEffectivelyTrashed(this.state.pages, parent.id)
        ) {
          return fail(this.protectionMessage(parent.id));
        }

        const properties = { ...(command.properties ?? {}) };
        const commandAtCurrentPosition = (current: WorkspaceState): Result<Extract<Command, { type: 'page.create' }>> => {
          if (!resolveIndex) return ok(command);
          const index = resolveIndex(current);
          if (index === null || !Number.isInteger(index) || index < 0)
            return fail('The row used for insertion is no longer in this table.');
          return ok({ ...command, index });
        };
        const initialCommand = commandAtCurrentPosition(this.state);
        if (!initialCommand.ok) return fail(initialCommand.error);
        const occupiedRows = childrenOf(this.state.pages, databaseId, true);
        const nextProperties = database.properties.map((property) => {
          const sequence = property.defaultSequence;
          if (property.type !== 'number' || property.fillMode !== 'default' || !sequence) return property;
          const explicit = Object.hasOwn(properties, property.id);

          const occupied = new Set<number>();
          for (const row of occupiedRows) {
            const value = row.properties[property.id];
            if (typeof value === 'number' && Number.isFinite(value)) occupied.add(value);
          }

          let candidate = Math.max(property.sequenceNext ?? sequence.start, sequence.start);
          let found = false;
          for (let attempt = 0; attempt <= occupied.size; attempt++) {
            if (!Number.isFinite(candidate)) break;
            if (!occupied.has(candidate)) {
              found = true;
              break;
            }
            const next = candidate + sequence.increment;
            if (!Number.isFinite(next) || next <= candidate) break;
            candidate = next;
          }
          if (!found) {
            // Explicit values remain independent of an exhausted automatic sequence.
            if (explicit) return property;
            throw new Error(`The sequence for ${property.name} has exceeded the supported numeric range.`);
          }

          // An explicit value is validated by the ordinary command preflight. Only advance the
          // high-water mark when it exactly takes the currently available candidate; unrelated
          // explicit values (including null) must not inherit that candidate's range failure.
          if (explicit && properties[property.id] !== candidate) return property;
          const validation = validateNumericConstraint(property, candidate);
          if (validation && !explicit) throw new Error(validation.message);

          if (!explicit) properties[property.id] = candidate;
          const next = candidate + sequence.increment;
          if (!Number.isFinite(next) || next <= candidate) {
            if (explicit) return property;
            throw new Error(`The sequence for ${property.name} has exceeded the supported numeric range.`);
          }
          const highWater = Math.max(property.sequenceNext ?? sequence.start, next);
          return highWater === property.sequenceNext ? property : { ...property, sequenceNext: highWater };
        });

        const databaseWithReservation = { ...database, properties: nextProperties };
        const preflightPages = {
          ...this.state.pages,
          [databaseId]: { ...parent, database: databaseWithReservation },
        };
        const preflightState = { ...this.state, pages: preflightPages };
        const relationDefaultRefusal = this.validateDefaultRelationTargets(
          { ...initialCommand.value, properties },
          preflightState,
        );
        if (relationDefaultRefusal) return fail(relationDefaultRefusal);
        const preflight = applyCommand(
          { ...this.state, pages: preflightPages },
          { ...initialCommand.value, properties },
        );
        if (!preflight.ok) return fail(preflight.error);

        const counterChanged = nextProperties.some((property, index) => property !== database.properties[index]);
        const reservedSequenceSnapshot = JSON.stringify(nextProperties
          .filter((property) =>
            property.type === 'number' && property.fillMode === 'default' && property.defaultSequence,
          )
          .map((property) => ({
            id: property.id,
            sequence: property.defaultSequence,
            next: property.sequenceNext,
            min: property.min,
            max: property.max,
            step: property.step,
          })));
        if (counterChanged) {
          const reserved = this.executeCommand(
            { type: 'database.set', id: databaseId, database: databaseWithReservation, now: Date.now() },
            undefined,
            undefined,
            { checkPages: [databaseId], allowSequenceSchemaWrite: true },
          );
          if (!reserved.ok) return fail(reserved.error);
          if (!(await this.queue.flush())) {
            return fail(
              this.queue.status.error ??
                'The sequence reservation could not be saved. No row was created; retry after the save recovers.',
            );
          }
          const postReservationGuardError = await validateBeforeStage?.();
          if (postReservationGuardError) {
            return fail(postReservationGuardError);
          }
          if (this.closed || this.isMutationFenced) return fail(MUTATION_FENCE_MESSAGE);
        }

        const currentDatabase = this.state.pages[databaseId]?.database;
        if (
          !currentDatabase ||
          (counterChanged && JSON.stringify(currentDatabase.properties
            .filter((property) =>
              property.type === 'number' && property.fillMode === 'default' && property.defaultSequence,
            )
            .map((property) => ({
              id: property.id,
              sequence: property.defaultSequence,
              next: property.sequenceNext,
              min: property.min,
              max: property.max,
              step: property.step,
            }))) !== reservedSequenceSnapshot)
        ) {
          return fail('The database sequence changed while the row was being reserved. Reopen the database and retry.');
        }

        const finalCommand = commandAtCurrentPosition(this.state);
        if (!finalCommand.ok) return fail(finalCommand.error);
        const finalRelationDefaultRefusal = this.validateDefaultRelationTargets(
          { ...finalCommand.value, properties },
          this.state,
        );
        if (finalRelationDefaultRefusal) return fail(finalRelationDefaultRefusal);
        const finalPreflight = applyCommand(this.state, { ...finalCommand.value, properties });
        if (!finalPreflight.ok) return fail(finalPreflight.error);

        const durableRelationDefault = appliesDefaultRelationRows(
          this.state,
          { ...finalCommand.value, properties },
        );
        if (durableRelationDefault) {
          this.setMutationFenced(true);
          relationBatchFenced = true;
        }
        const before = this.state;
        const created = this.executeCommand(
          { ...finalCommand.value, properties },
          undefined,
          undefined,
          { allowSequenceCreate: true, allowWhenFenced: durableRelationDefault },
        );
        if (!created.ok) return fail(created.error);
        afterCreate?.(before, created.value);
        // Keep action Undo tied to this post-automation baseline before the first row write yields.
        try {
          onStaged?.(command.id);
        } catch {
          // A failed observer must not undo or interrupt the staged row creation.
        }
        if (!(await this.queue.flush())) {
          const saveError = this.queue.status.error ??
            'The sequence was reserved, but the row could not be saved. Retry the same row id to finish saving it.';
          if (durableRelationDefault && this.queue.failedBeforeMutation && this.queue.discardPreMutationConflict()) {
            this.restoreUnwrittenBatch(before, this.state);
            this.pendingDefaultRowCreations.delete(command.id);
            return fail(saveError);
          }
          return fail(saveError);
        }
        return ok(command.id);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      } finally {
        if (relationBatchFenced) this.setMutationFenced(false);
        this.activeSequenceReservations.delete(databaseId);
      }
    } finally {
      release();
    }
  }

  /** Persists one reservation for every copied row before staging a sequenced duplicate batch. */
  async duplicateSequencedDatabaseRows(input: {
    plan: RowOperationPlan;
    sourceRowIds: readonly PageId[];
    copySuffix: string;
    protectedIds: ReadonlySet<PageId>;
    validateBeforeStage?: () => Promise<string | null>;
    onStaged?: (plan: RowOperationPlan) => void;
  }): Promise<Result<RowOperationPlan>> {
    const { plan, sourceRowIds, copySuffix } = input;
    const databaseId = plan.databaseId;
    const previous = this.sequenceCreationTail;
    let release!: () => void;
    this.sequenceCreationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      if (this.closed) return fail('The workspace session is closed.');
      if (this.isMutationFenced) return fail(MUTATION_FENCE_MESSAGE);
      if (plan.kind !== 'duplicate' || sourceRowIds.length !== plan.rowIds.length)
        return fail('The duplicate row plan is invalid. Refresh the selection and try again.');

      this.activeSequenceReservations.add(databaseId);
      try {
        if (!(await this.queue.flush())) {
          return fail(
            this.queue.status.error ??
              'The previous save could not be recovered. The rows were not duplicated; retry after the save recovers.',
          );
        }

        const initialGuardError = await input.validateBeforeStage?.();
        if (initialGuardError) return fail(initialGuardError);
        if (this.closed || this.isMutationFenced) return fail(MUTATION_FENCE_MESSAGE);
        const recoveryRefusal = await this.repository.preflightRowRecovery?.('sequenced-duplicate');
        if (recoveryRefusal) return fail(recoveryRefusal);
        if (this.closed || this.isMutationFenced) return fail(MUTATION_FENCE_MESSAGE);

        const replayKey = JSON.stringify([databaseId, sourceRowIds, plan.rowIds]);
        const replay = this.sequencedDuplicatePlans.get(replayKey);
        if (replay) {
          if (!rowOperationAfterMatches(this.state, replay.plan))
            return fail('These duplicated rows changed after the interrupted operation. Refresh the table before retrying.');
          const journalText = await this.readMeta(ROW_DUPLICATE_RECOVERY_META);
          if (journalText && journalText !== replay.journalText)
            return fail('A different row duplication is awaiting recovery. Reopen the workspace before retrying.');
          if (journalText) {
            try {
              await this.writeMeta(ROW_DUPLICATE_RECOVERY_META, '', journalText);
            } catch (error) {
              return fail(`The duplicate rows are saved, but their recovery record could not be cleared: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          return ok(replay.plan);
        }

        if (!this.repository.readMeta || !this.repository.writeMeta)
          return fail('This storage cannot keep a durable recovery record for a sequenced duplicate batch.');
        const previousJournal = await this.readMeta(ROW_DUPLICATE_RECOVERY_META);
        if (previousJournal)
          return fail('An earlier row duplication is awaiting recovery. Reopen the workspace before starting another.');

        const internalProtectedIds = () => new Set([
          ...input.protectedIds,
          ...this.unreadable,
          ...this.protectedReasons.keys(),
        ]);
        const sourceTime = plan.commands.find((command) => command.type === 'page.create')?.now ?? Date.now();
        const replan = (state: WorkspaceState): Result<RowOperationPlan> => {
          let idIndex = 0;
          const rebuilt = planDuplicateRows(
            state,
            databaseId,
            sourceRowIds,
            () => plan.rowIds[idIndex++] ?? '',
            sourceTime,
            copySuffix,
            internalProtectedIds(),
          );
          if (rebuilt.ok && idIndex !== plan.rowIds.length)
            return fail('The duplicate row ids no longer match the selection. Refresh the table and try again.');
          return rebuilt;
        };

        const parent = this.state.pages[databaseId];
        const database = parent?.kind === 'database' ? parent.database : null;
        if (!parent || !database || !databaseHasSequenceDefaults(database))
          return fail('That database has no active numeric sequence default.');
        if (
          parent.encrypted ||
          this.unreadable.has(parent.id) ||
          this.protectedReasons.has(parent.id) ||
          isEffectivelyTrashed(this.state.pages, parent.id)
        ) return fail(this.protectionMessage(parent.id));

        const initialPlan = replan(this.state);
        if (!initialPlan.ok) return fail(initialPlan.error);
        const allocated = allocateDuplicateSequenceValues(
          database,
          childrenOf(this.state.pages, databaseId, true),
          initialPlan.value.rowIds,
        );
        if (!allocated.ok) return fail(allocated.error);
        const databaseWithReservation = { ...database, properties: allocated.value.properties };
        const reservedSnapshot = duplicateSequenceSnapshot(databaseWithReservation);
        const preflightPlan = planDuplicateRowsWithSequenceValues(
          this.state,
          initialPlan.value,
          allocated.value.valuesByRowId,
        );
        if (!preflightPlan.ok) return fail(preflightPlan.error);

        const reserved = this.executeCommand(
          { type: 'database.set', id: databaseId, database: databaseWithReservation, now: Date.now() },
          undefined,
          undefined,
          { checkPages: [databaseId], allowSequenceSchemaWrite: true },
        );
        if (!reserved.ok) return fail(reserved.error);
        if (!(await this.queue.flush())) {
          return fail(
            this.queue.status.error ??
              'The sequence reservation could not be saved. No rows were duplicated; retry after the save recovers.',
          );
        }

        const postReservationGuardError = await input.validateBeforeStage?.();
        if (postReservationGuardError) return fail(postReservationGuardError);
        if (this.closed || this.isMutationFenced) return fail(MUTATION_FENCE_MESSAGE);

        const currentDatabase = this.state.pages[databaseId]?.database;
        if (!currentDatabase || duplicateSequenceSnapshot(currentDatabase) !== reservedSnapshot)
          return fail('The database sequence changed while the rows were being duplicated. Reopen the database and retry.');
        const reservedSchemaSnapshot = duplicateDatabaseSchemaSnapshot(currentDatabase);

        const finalPlan = replan(this.state);
        if (!finalPlan.ok) return fail(finalPlan.error);
        const activeSequencePropertyIds = new Set(currentDatabase.properties
          .filter((property) =>
            property.type === 'number' && property.fillMode === 'default' && property.defaultSequence,
          )
          .map((property) => property.id));
        const occupiedRows = childrenOf(this.state.pages, databaseId, true);
        for (const values of allocated.value.valuesByRowId.values()) {
          for (const propertyId of activeSequencePropertyIds) {
            const value = values[propertyId];
            if (typeof value === 'number' && occupiedRows.some((row) => row.properties[propertyId] === value))
              return fail('A reserved sequence number was used while the rows were being duplicated. Retry the operation.');
          }
        }
        const plannedWithNumbers = planDuplicateRowsWithSequenceValues(
          this.state,
          finalPlan.value,
          allocated.value.valuesByRowId,
        );
        if (!plannedWithNumbers.ok) return fail(plannedWithNumbers.error);
        const predictedState = rowOperationResultState(plannedWithNumbers.value);
        const predictedPaths = this.repository.previewPagePaths?.(predictedState);
        const orderByRowId: Record<PageId, number> = {};
        for (const id of plannedWithNumbers.value.rowIds) {
          const order = plannedWithNumbers.value.records.find((record) => record.id === id)?.after?.order;
          if (!Number.isInteger(order) || order! < 0)
            return fail('The duplicate row order could not be recorded for safe recovery. No rows were duplicated.');
          orderByRowId[id] = order!;
        }

        const sourceFingerprints: Record<PageId, string> = {};
        const sourcePaths: Record<PageId, string | null> = {};
        for (const id of sourceRowIds) {
          const fingerprint = duplicateSourceFingerprint(this.state, id);
          if (fingerprint === null) return fail('A selected row is no longer available for duplication.');
          sourceFingerprints[id] = fingerprint;
          sourcePaths[id] = this.pathOf(id);
        }
        const sourcePathValues = Object.values(sourcePaths).filter((path): path is string => path !== null);
        const expectedFolder = sourcePathValues.length > 0 ? dirname(sourcePathValues[0]!) : null;
        if (sourcePathValues.some((path) => dirname(path) !== expectedFolder))
          return fail('The selected rows no longer share a safe storage folder. Refresh the selection and try again.');
        const journal: RowDuplicateRecoveryJournal = {
          version: 1,
          databaseId,
          sourceRowIds: [...sourceRowIds],
          rowIds: [...plan.rowIds],
          copySuffix,
          now: sourceTime,
          sourceFingerprints,
          sourcePaths,
          targetPathsByRowId: Object.fromEntries(
            plan.rowIds.map((id) => [id, predictedPaths?.get(id) ?? null]),
          ),
          orderByRowId,
          expectedFolder,
          databaseSchemaSnapshot: duplicateDatabaseSchemaSnapshot(currentDatabase),
          sequenceDefinitions: duplicateSequenceDefinitions(currentDatabase),
          sequenceValuesByRowId: Object.fromEntries(
            [...allocated.value.valuesByRowId].map(([id, values]) => [id, { ...values }]),
          ),
        };
        const serializedJournal = serializeRowDuplicateRecoveryJournal(journal);
        if (serializedJournal === null)
          return fail('The selected rows are too large for safe durable batch recovery. No rows were duplicated.');
        try {
          await this.writeMeta(ROW_DUPLICATE_RECOVERY_META, serializedJournal, previousJournal);
        } catch (error) {
          return fail(`The duplicate recovery record could not be saved, so no rows were duplicated: ${error instanceof Error ? error.message : String(error)}`);
        }

        const abortBeforeCopies = async (reason: string): Promise<Result<RowOperationPlan>> => {
          try {
            await this.writeMeta(ROW_DUPLICATE_RECOVERY_META, '', serializedJournal);
            return fail(`${reason} The reserved numbers remain consumed; no duplicate files were started.`);
          } catch (error) {
            return fail(`${reason} The reserved numbers remain consumed and the recovery record was preserved because it could not be safely cleared: ${error instanceof Error ? error.message : String(error)}`);
          }
        };
        let postJournalProblem: string | null = null;
        try {
          postJournalProblem = await input.validateBeforeStage?.() ?? null;
        } catch (error) {
          postJournalProblem = error instanceof Error ? error.message : String(error);
        }
        if (postJournalProblem) return await abortBeforeCopies(postJournalProblem);
        if (this.closed || this.isMutationFenced)
          return await abortBeforeCopies(MUTATION_FENCE_MESSAGE);

        const postJournalParent = this.state.pages[databaseId];
        const postJournalDatabase = postJournalParent?.kind === 'database' ? postJournalParent.database : null;
        if (!postJournalParent || !postJournalDatabase || !databaseHasSequenceDefaults(postJournalDatabase))
          return await abortBeforeCopies('The table changed after the duplicate recovery record was saved.');
        if (
          postJournalParent.encrypted || this.unreadable.has(databaseId) || this.protectedReasons.has(databaseId) ||
          isEffectivelyTrashed(this.state.pages, databaseId)
        ) return await abortBeforeCopies(`${this.protectionMessage(databaseId)} The duplicate was not started.`);
        if (
          duplicateDatabaseSchemaSnapshot(postJournalDatabase) !== reservedSchemaSnapshot ||
          duplicateSequenceSnapshot(postJournalDatabase) !== reservedSnapshot
        ) return await abortBeforeCopies('The table schema or sequence changed after the duplicate recovery record was saved.');
        for (const id of sourceRowIds) {
          if (
            duplicateSourceFingerprint(this.state, id) !== sourceFingerprints[id] ||
            this.pathOf(id) !== sourcePaths[id]
          ) return await abortBeforeCopies('A selected row changed or moved after the duplicate recovery record was saved.');
        }
        const postJournalPlan = replan(this.state);
        if (!postJournalPlan.ok) return await abortBeforeCopies(postJournalPlan.error);
        const postJournalNumberedPlan = planDuplicateRowsWithSequenceValues(
          this.state,
          postJournalPlan.value,
          allocated.value.valuesByRowId,
        );
        if (!postJournalNumberedPlan.ok) return await abortBeforeCopies(postJournalNumberedPlan.error);
        const postJournalPredictedPaths = this.repository.previewPagePaths?.(
          rowOperationResultState(postJournalNumberedPlan.value),
        );
        const postJournalOrders = new Map(postJournalNumberedPlan.value.records.map((record) => [record.id, record.after?.order]));
        if (plan.rowIds.some((id) =>
          (postJournalPredictedPaths?.get(id) ?? null) !== journal.targetPathsByRowId[id] ||
          postJournalOrders.get(id) !== journal.orderByRowId[id],
        )) return await abortBeforeCopies('A duplicate destination or row order changed after the recovery record was saved.');
        const postJournalOccupied = childrenOf(this.state.pages, databaseId, true);
        for (const values of allocated.value.valuesByRowId.values()) {
          for (const property of postJournalDatabase.properties.filter((candidate) =>
            candidate.type === 'number' && candidate.fillMode === 'default' && candidate.defaultSequence,
          )) {
            const value = values[property.id];
            if (typeof value === 'number' && postJournalOccupied.some((row) => row.properties[property.id] === value))
              return await abortBeforeCopies('A reserved sequence number was used after the duplicate recovery record was saved.');
          }
        }

        const planToStage = postJournalNumberedPlan.value;
        const staged = this.executeBatch(planToStage.commands, undefined, undefined, {
          checkPages: [databaseId, ...sourceRowIds],
          allowSequenceCreate: true,
        });
        if (!staged.ok) return fail(staged.error);
        const observed = observeRowOperation(planToStage, staged.value);
        if (this.sequencedDuplicatePlans.size >= MAX_CACHED_SEQUENCED_DUPLICATES) {
          const oldestKey = this.sequencedDuplicatePlans.keys().next().value;
          if (oldestKey !== undefined) this.sequencedDuplicatePlans.delete(oldestKey);
        }
        this.sequencedDuplicatePlans.set(replayKey, { plan: observed, journalText: serializedJournal });
        try {
          input.onStaged?.(observed);
        } catch {
          // A failed observer must not undo or interrupt the staged duplicate batch.
        }
        if (!(await this.queue.flush())) {
          const saveError = this.queue.status.error ?? 'The duplicated rows could not all be saved.';
          return fail(`${saveError} The numbers were reserved; retry this same operation to finish saving the rows.`);
        }
        try {
          await this.writeMeta(ROW_DUPLICATE_RECOVERY_META, '', serializedJournal);
        } catch (error) {
          return fail(`The duplicate rows are saved, but their recovery record could not be cleared: ${error instanceof Error ? error.message : String(error)}`);
        }
        return ok(observed);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      } finally {
        this.activeSequenceReservations.delete(databaseId);
      }
    } finally {
      release();
    }
  }

  private async recoverRowDuplicateAfterOpen(expectedJournalText?: string): Promise<Result<void>> {
    if (!this.repository.readMeta || !this.repository.writeMeta) return ok(undefined);
    let journalText: string | null;
    try {
      journalText = await this.readMeta(ROW_DUPLICATE_RECOVERY_META);
    } catch (error) {
      return fail(`The pending row duplication recovery record could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (expectedJournalText !== undefined && journalText !== expectedJournalText)
      return fail('A concurrent duplicate recovery changed or cleared its journal. Close and reopen the workspace to load the complete recovery state.');
    if (!journalText) return ok(undefined);
    const journal = parseRowDuplicateRecoveryJournal(journalText);
    if (!journal)
      return fail('The pending row duplication recovery record is invalid. Its files were preserved.');

    const state = this.state;
    const presentIds = journal.rowIds.filter((id) => Boolean(state.pages[id]));
    for (const id of presentIds) {
      if (state.pages[id]?.parentId !== journal.databaseId)
        return fail('A row id from the pending duplicate batch now belongs elsewhere. Its files and recovery record were preserved.');
    }
    const parent = state.pages[journal.databaseId];
    const database = parent?.kind === 'database' ? parent.database : null;
    if (!parent || !database || !databaseHasSequenceDefaults(database))
      return fail('The table for the pending duplicate batch is unavailable. Its partial rows and recovery record were preserved.');
    if (
      parent.encrypted || this.unreadable.has(parent.id) || this.protectedReasons.has(parent.id) ||
      isEffectivelyTrashed(state.pages, parent.id)
    ) return fail(`${this.protectionMessage(parent.id)} The partial duplicate batch and its recovery record were preserved.`);
    if (duplicateSequenceDefinitions(database) !== journal.sequenceDefinitions)
      return fail('The sequence definition changed while a duplicate batch was pending. Its files and recovery record were preserved.');
    if (
      journal.databaseSchemaSnapshot !== undefined &&
      duplicateDatabaseSchemaSnapshot(database) !== journal.databaseSchemaSnapshot
    ) return fail('The table schema changed while a duplicate batch was pending. Its files and recovery record were preserved.');

    const sourceProblem = (): string | null => {
      for (const id of journal.sourceRowIds) {
        if (duplicateSourceFingerprint(this.state, id) !== journal.sourceFingerprints[id])
          return 'A source row changed while the duplicate batch was pending.';
        if (this.pathOf(id) !== journal.sourcePaths[id])
          return 'A source row moved while the duplicate batch was pending.';
      }
      return null;
    };
    const changedSource = sourceProblem();
    if (changedSource)
      return fail(`${changedSource} The partial rows and recovery record were preserved; no copy was overwritten.`);

    const receiptFloor = duplicateSequenceReceiptHighWater(database, journal);
    if (!receiptFloor.ok)
      return fail(`${receiptFloor.error} Its files and recovery record were preserved.`);
    if (duplicateSequenceSnapshot(receiptFloor.value) !== duplicateSequenceSnapshot(database)) {
      const reservation = this.executeCommand(
        { type: 'database.set', id: journal.databaseId, database: receiptFloor.value, now: Date.now() },
        undefined,
        undefined,
        { checkPages: [journal.databaseId], allowSequenceSchemaWrite: true },
      );
      if (!reservation.ok)
        return fail(`The saved duplicate sequence floor could not be restored: ${reservation.error} Its recovery record was preserved.`);
      if (!(await this.queue.flush()))
        return fail(`${this.queue.status.error ?? 'The saved duplicate sequence floor could not be persisted.'} Its recovery record was preserved.`);
      // This optimistic check catches changed journals; it is not a process-wide recovery lock.
      let currentJournalText: string | null;
      try {
        currentJournalText = await this.readMeta(ROW_DUPLICATE_RECOVERY_META);
      } catch (error) {
        return fail(`The duplicate recovery journal could not be rechecked after saving the sequence floor: ${error instanceof Error ? error.message : String(error)} Close and reopen the workspace before retrying.`);
      }
      if (currentJournalText !== journalText)
        return fail('A concurrent duplicate recovery changed or cleared its journal while the sequence floor was saved. Close and reopen the workspace to load the complete recovery state.');
      // Re-enter against the durably updated state so all recovery branches share the receipt floor.
      return await this.recoverRowDuplicateAfterOpen(journalText);
    }

    if (journal.expectedFolder !== null) {
      for (const id of presentIds) {
        const row = state.pages[id]!;
        if (row.trashedAt !== null) continue;
        const path = this.pathOf(id);
        if (
          !path || dirname(path) !== journal.expectedFolder || !path.toLocaleLowerCase().endsWith('.md') ||
          (journal.targetPathsByRowId[id] !== null && path !== journal.targetPathsByRowId[id])
        )
          return fail('A partial duplicate row moved outside its expected folder. Its files and recovery record were preserved.');
      }
    }

    const pages = { ...state.pages };
    const docs = { ...state.docs };
    for (const id of journal.rowIds) {
      delete pages[id];
      delete docs[id];
    }
    const planningState: WorkspaceState = { pages, docs };
    const protectedIds = new Set([...this.unreadable, ...this.protectedReasons.keys()]);
    let idIndex = 0;
    const completePlan = planDuplicateRows(
      planningState,
      journal.databaseId,
      journal.sourceRowIds,
      () => journal.rowIds[idIndex++] ?? '',
      journal.now,
      journal.copySuffix,
      protectedIds,
    );
    if (!completePlan.ok || idIndex !== journal.rowIds.length)
      return fail(`The pending duplicate batch is no longer safe to replay: ${completePlan.ok ? 'its ids changed' : completePlan.error} The journal was preserved.`);
    const expectedAssignments = valuesMapFromJournal(journal);
    const expectedPlan = planDuplicateRowsWithSequenceValues(planningState, completePlan.value, expectedAssignments);
    if (!expectedPlan.ok)
      return fail(`The pending duplicate rows failed preflight: ${expectedPlan.error} The journal was preserved.`);
    const replayPaths = this.repository.previewPagePaths?.(rowOperationResultState(expectedPlan.value));
    if (replayPaths && journal.rowIds.some((id) =>
      journal.targetPathsByRowId[id] !== null && replayPaths.get(id) !== journal.targetPathsByRowId[id],
    )) return fail('A destination path for the pending duplicate batch changed or became occupied. Its files and recovery record were preserved.');
    const duplicateIds = new Set(journal.rowIds);
    for (const id of journal.rowIds.filter((candidate) => !state.pages[candidate])) {
      const expectedRecord = expectedPlan.value.records.find((record) => record.id === id);
      const expectedPage = expectedRecord?.after;
      if (!expectedPage) continue;
      const expectedPath = journal.targetPathsByRowId[id];
      const orphan = Object.values(state.pages).find((page) =>
        !duplicateIds.has(page.id) && (
          duplicatePageContentMatches(page, expectedPage) || duplicateMovedPageContentMatches(page, expectedPage, database)
        ) &&
        JSON.stringify(state.docs[page.id] ?? { type: 'doc' }) === JSON.stringify(expectedRecord.afterDoc ?? { type: 'doc' }) &&
        expectedPath !== null && this.pathOf(page.id) !== expectedPath,
      );
      if (orphan)
        return fail('A pending duplicate row was moved or assigned a different id. Its file and recovery record were preserved.');
    }
    for (const id of presentIds) {
      const actual = state.pages[id]!;
      if (
        actual.encrypted || this.unreadable.has(id) || this.protectedReasons.has(id)
      ) return fail(`${this.protectionMessage(id)} The partial duplicate row and recovery record were preserved.`);
      const expected = expectedPlan.value.records.find((record) => record.id === id)?.after;
      if (
        !expected || !duplicatePageMatches(actual, expected) ||
        JSON.stringify(state.docs[id] ?? { type: 'doc' }) !== JSON.stringify(expectedPlan.value.records.find((record) => record.id === id)?.afterDoc ?? { type: 'doc' })
      ) return fail('A partial duplicate row was edited after the interruption. Its files and recovery record were preserved.');
    }

    if (presentIds.some((id) => state.pages[id]?.trashedAt !== null)) {
      const restoreCandidates = presentIds.filter((id) => state.pages[id]?.trashedAt === null);
      const trashCommands: Command[] = restoreCandidates.map((id) => ({ type: 'page.trash', id, now: Date.now() }));
      if (trashCommands.length > 0) {
        const staged = this.executeBatch(trashCommands, undefined, undefined, { checkPages: [journal.databaseId, ...journal.sourceRowIds] });
        if (!staged.ok) return fail(`The canceled duplicate batch could not be safely compensated: ${staged.error} Its journal was preserved.`);
        if (!(await this.queue.flush()))
          return fail(`${this.queue.status.error ?? 'The canceled duplicate batch could not be saved to the trash.'} Its journal was preserved for retry.`);
      }
      try {
        await this.writeMeta(ROW_DUPLICATE_RECOVERY_META, '', journalText);
        return ok(undefined);
      } catch (error) {
        return fail(`The partial duplicate rows were compensated, but their recovery record could not be cleared: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const missingIndices = journal.rowIds
      .map((id, index) => (state.pages[id] ? -1 : index))
      .filter((index) => index >= 0);
    const missingIds = missingIndices.map((index) => journal.rowIds[index]!);
    const missingSources = missingIndices.map((index) => journal.sourceRowIds[index]!);
    if (missingIds.length === 0) {
      try {
        await this.repository.markInitialized();
        await this.writeMeta(ROW_DUPLICATE_RECOVERY_META, '', journalText);
        return ok(undefined);
      } catch (error) {
        return fail(`All duplicated rows are present, but their recovery record could not be cleared: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const currentDatabase = state.pages[journal.databaseId]!.database!;
    const allocated = allocateDuplicateSequenceValues(
      currentDatabase,
      childrenOf(state.pages, journal.databaseId, true),
      missingIds,
      valuesMapFromJournal(journal, missingIds),
      valuesMapFromJournal(journal),
    );
    if (!allocated.ok) return fail(`The remaining duplicate rows could not reserve new numbers: ${allocated.error} The journal was preserved.`);

    const databaseWithReservation = { ...currentDatabase, properties: allocated.value.properties };
    const reservedSnapshot = duplicateSequenceSnapshot(databaseWithReservation);
    if (duplicateSequenceSnapshot(databaseWithReservation) !== duplicateSequenceSnapshot(currentDatabase)) {
      const reservation = this.executeCommand(
        { type: 'database.set', id: journal.databaseId, database: databaseWithReservation, now: Date.now() },
        undefined,
        undefined,
        { checkPages: [journal.databaseId], allowSequenceSchemaWrite: true },
      );
      if (!reservation.ok) return fail(`The remaining duplicate sequence could not be reserved: ${reservation.error} The journal was preserved.`);
      if (!(await this.queue.flush()))
        return fail(`${this.queue.status.error ?? 'The remaining duplicate sequence reservation could not be saved.'} The journal was preserved.`);
    }

    const afterReservationSourceProblem = sourceProblem();
    if (afterReservationSourceProblem)
      return fail(`${afterReservationSourceProblem} The reserved numbers remain consumed; the partial rows and journal were preserved.`);
    const reservedDatabase = this.state.pages[journal.databaseId]?.database;
    if (!reservedDatabase || duplicateSequenceSnapshot(reservedDatabase) !== reservedSnapshot)
      return fail('The sequence changed during duplicate recovery. The reserved numbers remain consumed and the journal was preserved.');

    const journalWithNewNumbers: RowDuplicateRecoveryJournal = {
      ...journal,
      sequenceValuesByRowId: {
        ...journal.sequenceValuesByRowId,
        ...Object.fromEntries([...allocated.value.valuesByRowId].map(([id, values]) => [id, { ...values }])),
      },
    };
    const updatedJournalText = serializeRowDuplicateRecoveryJournal(journalWithNewNumbers);
    if (updatedJournalText === null)
      return fail('The recovery record could not hold the additional sequence receipts. The reserved numbers and journal were preserved.');
    try {
      await this.writeMeta(ROW_DUPLICATE_RECOVERY_META, updatedJournalText, journalText);
    } catch (error) {
      return fail(`The remaining numbers were reserved but their recovery record could not be updated: ${error instanceof Error ? error.message : String(error)} The journal was preserved.`);
    }

    const missingPlan = planDuplicateRows(
      this.state,
      journal.databaseId,
      missingSources,
      (() => {
        let next = 0;
        return () => missingIds[next++] ?? '';
      })(),
      journal.now,
      journal.copySuffix,
      protectedIds,
    );
    if (!missingPlan.ok)
      return fail(`The remaining duplicate rows failed relation or permission checks: ${missingPlan.error} The updated journal was preserved.`);
    const siblings = childrenOf(this.state.pages, journal.databaseId);
    const anchorIndex = siblings.findIndex((row) => row.id === journal.sourceRowIds.at(-1));
    if (anchorIndex < 0)
      return fail('The selected insertion anchor moved while recovering the duplicate batch. The updated journal was preserved.');
    const indexByRowId = new Map(missingIndices.map((sourceIndex, missingIndex) => [
      missingIds[missingIndex]!,
      anchorIndex + 1 + sourceIndex,
    ]));
    const finalPlan = planDuplicateRowsWithSequenceValues(
      this.state,
      missingPlan.value,
      allocated.value.valuesByRowId,
      indexByRowId,
    );
    if (!finalPlan.ok)
      return fail(`The remaining duplicate rows failed final preflight: ${finalPlan.error} The updated journal was preserved.`);
    const duplicateRows = this.executeBatch(finalPlan.value.commands, undefined, undefined, {
      checkPages: [journal.databaseId, ...journal.sourceRowIds],
      allowSequenceCreate: true,
    });
    if (!duplicateRows.ok)
      return fail(`The remaining duplicate rows could not be staged: ${duplicateRows.error} The updated journal was preserved.`);
    if (!(await this.queue.flush()))
      return fail(`${this.queue.status.error ?? 'The remaining duplicate rows could not be saved.'} Their journal remains for another safe retry.`);
    try {
      await this.writeMeta(ROW_DUPLICATE_RECOVERY_META, '', updatedJournalText);
      return ok(undefined);
    } catch (error) {
      return fail(`The duplicate rows are recovered, but their journal could not be cleared: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  execute(command: Command, options: { preservePilotDataHistory?: boolean } = {}): Result<WorkspaceState> {
    return this.executeCommand(command, undefined, undefined, options);
  }

  private executePilotDataCommand(
    command: Command,
    databaseId: PageId,
    beforeQueue?: () => void,
  ): Result<WorkspaceState> {
    return this.executeCommand(command, databaseId, beforeQueue);
  }

  private executePilotDataCommands(
    commands: Command[],
    databaseId: PageId,
    beforeQueue?: () => void,
  ): Result<WorkspaceState> {
    return this.executeBatch(commands, databaseId, beforeQueue);
  }

  private preserveSequenceHighWater(command: Command, state: WorkspaceState): Command {
    if (command.type !== 'database.set') return command;
    const current = state.pages[command.id]?.database;
    let changed = false;
    const properties = command.database.properties.map((property) => {
      if (property.type !== 'number') return property;
      const previous = current?.properties.find((candidate) => candidate.id === property.id);
      const values = [
        property.sequenceNext,
        previous?.type === 'number' ? previous.sequenceNext : undefined,
        this.sequenceHighWater.get(sequenceHighWaterKey(command.id, property.id)),
      ].filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
      if (values.length === 0) return property;
      const floor = Math.max(...values);
      if (property.sequenceNext !== undefined && property.sequenceNext >= floor) return property;
      changed = true;
      return { ...property, sequenceNext: floor };
    });
    return changed ? { ...command, database: { ...command.database, properties } } : command;
  }

  private rememberSequenceHighWater(state: WorkspaceState): void {
    for (const page of Object.values(state.pages)) {
      if (page.kind !== 'database' || !page.database) continue;
      for (const property of page.database.properties) {
        if (property.type !== 'number' || property.sequenceNext === undefined || !Number.isFinite(property.sequenceNext))
          continue;
        const key = sequenceHighWaterKey(page.id, property.id);
        const previous = this.sequenceHighWater.get(key);
        if (previous === undefined || property.sequenceNext > previous) {
          this.sequenceHighWater.set(key, property.sequenceNext);
        }
      }
    }
  }

  private executeCommand(
    command: Command,
    pilotDataDatabaseId?: PageId,
    beforeQueue?: () => void,
    options: {
      checkPages?: PageId[];
      allowSequenceCreate?: boolean;
      allowSequenceSchemaWrite?: boolean;
      allowWhenFenced?: boolean;
      preservePilotDataHistory?: boolean;
    } = {},
  ): Result<WorkspaceState> {
    if (this.closed) return fail('The workspace session is closed.');
    if (this.isMutationFenced && !options.allowWhenFenced) return fail(MUTATION_FENCE_MESSAGE);
    if (command.type === 'page.setNoteStyle' || command.type === 'page.restoreNoteStyle')
      return fail('Note styles must be changed through the typed note-style operation.');
    if (
      command.type === 'database.set' &&
      this.activeSequenceReservations.has(command.id) &&
      !options.allowSequenceSchemaWrite
    ) {
      return fail('A sequence reservation is in progress for this database. Retry the schema change after it finishes.');
    }
    if (
      command.type === 'page.create' &&
      command.parentId &&
      databaseHasSequenceDefaults(this.state.pages[command.parentId]?.database) &&
      !options.allowSequenceCreate
    ) {
      return fail('This database uses sequential defaults. Create the row through the database row creation flow.');
    }
    const relationDefaultRefusal = this.validateDefaultRelationTargets(command, this.state);
    if (relationDefaultRefusal) return fail(relationDefaultRefusal);
    const prepared = this.preserveSequenceHighWater(command, this.state);
    const defaultCheckPages = defaultRelationCheckPages(this.state, prepared);
    const result = applyCommand(this.state, prepared);
    if (!result.ok) return result;
    const { state, changes } = result.value;
    if (state === this.state) return ok(state);
    const refusal = this.validateChanges(changes, state);
    if (refusal) return fail(refusal);
    if (!pilotDataDatabaseId && !options.preservePilotDataHistory) {
      const touched = [...changes.pages, ...changes.docs, ...changes.removed];
      for (const databaseId of pilotDataDatabasesForPages(this.state, touched)) {
        this.pilotDataHistory.invalidate(databaseId);
      }
      for (const databaseId of pilotDataDatabasesForPages(state, touched)) {
        this.pilotDataHistory.invalidate(databaseId);
      }
    }
    this.state = state;
    if (appliesDefaultRelationRows(this.state, prepared)) this.pendingDefaultRowCreations.add(prepared.id);
    this.bumpNoteStyleRevisions([
      ...(command.type === 'page.markOpened' ? [] : changes.pages),
      ...changes.docs,
      ...changes.removed,
    ]);
    this.rememberSequenceHighWater(state);
    this.refreshPilotDataRevisions(this.state);
    beforeQueue?.();
    this.queue.enqueue(
      changes,
      command.type === 'page.markOpened',
      [
        ...new Set([
          ...(pilotDataDatabaseId ? [pilotDataDatabaseId] : []),
          ...defaultCheckPages,
          ...(options.checkPages ?? []),
        ]),
      ],
    );
    for (const listener of this.listeners) listener();
    return ok(state);
  }

  // runs several commands as one unit, nothing is applied if any of them fails
  executeAll(commands: Command[], options: { preservePilotDataHistory?: boolean } = {}): Result<WorkspaceState> {
    return this.executeBatch(commands, undefined, undefined, options);
  }

  /** Applies a relation-default create or its toast undo as one isolated, durable save batch. */
  async applyDefaultRelationBatch(
    rowId: PageId,
    commands: Command[],
    expectedState: WorkspaceState = this.state,
    checkPages: PageId[] = [],
    onStaged?: (rowId: PageId) => void,
    validateBeforeStage?: () => Promise<string | null>,
  ): Promise<DefaultRelationBatchResult> {
    if (this.closed) return { ok: false, error: 'The workspace session is closed.', staged: false };
    if (this.isMutationFenced) return { ok: false, error: MUTATION_FENCE_MESSAGE, staged: false };
    if (this.pendingDefaultRowCreationIds.length > 0) {
      return {
        ok: false,
        error: 'A relation-default row is still saving. Retry it before starting another relation change.',
        staged: false,
      };
    }

    this.beginDefaultRowCreation(rowId);
    this.setMutationFenced(true);
    let baseline: WorkspaceState | undefined;
    let staged = false;
    try {
      if (!(await this.queue.flush())) {
        return {
          ok: false,
          error: this.queue.status.error ?? 'Pending changes could not be saved before the relation change.',
          staged: false,
        };
      }
      if (this.state !== expectedState) {
        return {
          ok: false,
          error: 'The workspace changed while saves finished. Review the relation change and retry.',
          staged: false,
        };
      }
      const guardError = await validateBeforeStage?.();
      if (guardError) return { ok: false, error: guardError, staged: false };
      if (this.closed || !this.isMutationFenced) {
        return { ok: false, error: 'The workspace changed while the relation change was being checked.', staged: false };
      }
      if (this.state !== expectedState) {
        return {
          ok: false,
          error: 'The workspace changed while the relation change was being checked. Review the relation change and retry.',
          staged: false,
        };
      }
      baseline = this.state;
      this.pendingDefaultRowCreations.add(rowId);
      const result = this.executeBatch(commands, undefined, undefined, {
        allowWhenFenced: true,
        checkPages,
      });
      if (!result.ok) {
        this.pendingDefaultRowCreations.delete(rowId);
        return { ok: false, error: result.error, staged: false };
      }
      staged = this.state !== baseline;
      if (!staged) {
        this.pendingDefaultRowCreations.delete(rowId);
        return { ok: true, value: result.value, staged: true };
      }
      try {
        onStaged?.(rowId);
      } catch {
        // A failed observer must not undo or interrupt the staged relation batch.
      }
      if (await this.queue.flush()) {
        this.pendingDefaultRowCreations.delete(rowId);
        return { ok: true, value: this.state, staged: true };
      }

      const error = this.queue.status.error ?? 'The relation change is waiting for a durable save.';
      if (
        baseline && this.queue.failedBeforeMutation && this.queue.discardPreMutationConflict()
      ) {
        this.restoreUnwrittenBatch(baseline, this.state);
        this.pendingDefaultRowCreations.delete(rowId);
        staged = false;
      }
      return { ok: false, error, staged };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        staged,
      };
    } finally {
      this.finishDefaultRowCreation(rowId);
      this.setMutationFenced(false);
    }
  }

  private restoreUnwrittenBatch(baseline: WorkspaceState, stagedState: WorkspaceState): void {
    const affected = new Set<PageId>();
    for (const id of new Set([...Object.keys(baseline.pages), ...Object.keys(stagedState.pages)])) {
      if (baseline.pages[id] !== stagedState.pages[id] || baseline.docs[id] !== stagedState.docs[id]) affected.add(id);
    }
    this.state = baseline;
    this.bumpNoteStyleRevisions([...affected]);
    this.rememberSequenceHighWater(baseline);
    this.refreshPilotDataRevisions(baseline);
    for (const listener of this.listeners) listener();
  }

  private reciprocalBatchChanges(baseline: WorkspaceState, staged: WorkspaceState): Changes {
    const ids = new Set([...Object.keys(baseline.pages), ...Object.keys(staged.pages)]);
    const removed = new Set([...ids].filter((id) => baseline.pages[id] && !staged.pages[id]));
    const pages = new Set(
      [...ids].filter((id) => staged.pages[id] && baseline.pages[id] !== staged.pages[id]),
    );
    const docs = new Set(
      [...ids].filter((id) => staged.pages[id] && !removed.has(id) && baseline.docs[id] !== staged.docs[id]),
    );
    return { pages, docs, removed };
  }

  private canRestoreUnwrittenReciprocalBatch(
    baseline: WorkspaceState,
    staged: WorkspaceState,
    current: WorkspaceState,
  ): boolean {
    if (current === staged) return true;
    const ids = new Set([...Object.keys(baseline.pages), ...Object.keys(staged.pages)]);
    for (const id of ids) {
      if (baseline.pages[id] === staged.pages[id] && baseline.docs[id] === staged.docs[id]) continue;
      const stillStaged = current.pages[id] === staged.pages[id] && current.docs[id] === staged.docs[id];
      const alreadyRestored = current.pages[id] === baseline.pages[id] && current.docs[id] === baseline.docs[id];
      if (!stillStaged && !alreadyRestored) return false;
    }
    return true;
  }

  /** Removes only reciprocal batch state that is still identical to its staged value. */
  private restoreUnwrittenReciprocalBatch(
    baseline: WorkspaceState,
    staged: WorkspaceState,
    current: WorkspaceState,
  ): void {
    if (!this.canRestoreUnwrittenReciprocalBatch(baseline, staged, current)) return;
    if (current === staged) {
      this.restoreUnwrittenBatch(baseline, staged);
      return;
    }
    const pages = { ...current.pages };
    const docs = { ...current.docs };
    const affected: PageId[] = [];
    const ids = new Set([...Object.keys(baseline.pages), ...Object.keys(staged.pages)]);
    for (const id of ids) {
      if (baseline.pages[id] === staged.pages[id] && baseline.docs[id] === staged.docs[id]) continue;
      if (current.pages[id] !== staged.pages[id] || current.docs[id] !== staged.docs[id]) continue;
      if (baseline.pages[id] === undefined) delete pages[id];
      else pages[id] = baseline.pages[id]!;
      if (baseline.docs[id] === undefined) delete docs[id];
      else docs[id] = baseline.docs[id]!;
      affected.push(id);
    }
    if (affected.length === 0) return;
    this.state = { pages, docs };
    this.bumpNoteStyleRevisions(affected);
    this.rememberSequenceHighWater(this.state);
    this.refreshPilotDataRevisions(this.state);
    for (const listener of this.listeners) listener();
  }

  /** Moves one previewed row through the normal save queue, fenced until its durable journal completes. */
  async moveSimpleDatabaseRow(input: {
    expectedState: WorkspaceState;
    rowId: PageId;
    sourceDatabaseId: PageId;
    destinationDatabaseId: PageId;
    mappings: Record<string, string>;
    properties: Record<string, PropValue>;
    extra: Record<string, unknown>;
    isCurrent?: () => boolean;
  }): Promise<Result<WorkspaceState>> {
    if (this.closed) return fail('The workspace session is closed.');
    if (this.isMutationFenced) return fail(MUTATION_FENCE_MESSAGE);
    if (!this.supportsSimpleRowMoveRecovery)
      return fail('This storage cannot safely recover a row move after the vault is reopened.');
    if (input.sourceDatabaseId === input.destinationDatabaseId)
      return fail('Choose a different destination table.');
    if (this.state !== input.expectedState)
      return fail('The workspace changed after this preview. Reopen it and review the row move.');

    this.setMutationFenced(true);
    let staged = false;
    try {
      if (!(await this.queue.flush())) {
        this.setMutationFenced(false);
        return fail(this.queue.status.error ?? 'Pending changes could not be saved before the row move.');
      }
      if (input.isCurrent && !input.isCurrent()) {
        this.setMutationFenced(false);
        return fail('The workspace changed while pending saves finished. Reopen the preview.');
      }
      if (this.state !== input.expectedState) {
        this.setMutationFenced(false);
        return fail('The workspace changed while pending saves finished. Reopen the preview.');
      }
      if (this.queue.status.errorCode === 'save-conflict') {
        this.setMutationFenced(false);
        return fail(this.queue.status.error ?? 'The vault changed outside Morrow. Reopen it before moving rows.');
      }
      const source = ownPage(this.state.pages, input.sourceDatabaseId);
      const destination = ownPage(this.state.pages, input.destinationDatabaseId);
      const row = ownPage(this.state.pages, input.rowId);
      const blocked = (id: PageId) =>
        this.unreadable.has(id) || this.protectedReasons.has(id) || this.state.pages[id]?.encrypted === true;
      if (
        !source || source.kind !== 'database' || !source.database ||
        !destination || destination.kind !== 'database' || !destination.database ||
        !row || row.parentId !== source.id || row.trashedAt !== null || row.kind === 'database' || row.database ||
        isEffectivelyTrashed(this.state.pages, row.id) || isEffectivelyTrashed(this.state.pages, source.id) ||
        isEffectivelyTrashed(this.state.pages, destination.id) || blocked(source.id) || blocked(destination.id) ||
        blocked(row.id) || descendantsOf(this.state.pages, row.id).length > 0 ||
        !this.pathOf(row.id)?.toLocaleLowerCase().endsWith('.md')
      ) {
        this.setMutationFenced(false);
        return fail('This row is no longer eligible for the simple, recoverable move.');
      }
      if (this.unreadable.size > 0 || this.protectedReasons.size > 0) {
        this.setMutationFenced(false);
        return fail('A protected page prevents checking all references to this row.');
      }

      const commands: Command[] = [
        {
          type: 'page.move',
          id: input.rowId,
          parentId: input.destinationDatabaseId,
          index: childrenOf(this.state.pages, input.destinationDatabaseId).length,
        },
        {
          type: 'page.setFields',
          id: input.rowId,
          properties: input.properties,
          extra: input.extra,
          now: Date.now(),
        },
      ];
      const stagedResult = this.executeBatch(
        commands,
        undefined,
        undefined,
        {
          rowMoveRecovery: {
            rowId: input.rowId,
            sourceDatabaseId: input.sourceDatabaseId,
            destinationDatabaseId: input.destinationDatabaseId,
            mappings: input.mappings,
          },
          checkPages: [
            input.rowId,
            ...Object.values(this.state.pages)
              .filter((page) => page.kind === 'database')
              .map((page) => page.id),
          ],
          allowWhenFenced: true,
        },
      );
      if (!stagedResult.ok) {
        this.setMutationFenced(false);
        return stagedResult;
      }
      staged = true;
      if (!(await this.queue.flush()))
        return fail(
          this.queue.status.error ??
            'The row move needs vault recovery. Reopen the vault before making more changes.',
        );
      this.setMutationFenced(false);
      return ok(this.state);
    } catch (error) {
      if (!staged) this.setMutationFenced(false);
      return fail(error instanceof Error ? error.message : String(error));
    }
  }

  /** Moves a previewed batch in source order through the durable row-move journal. */
  async moveSimpleDatabaseRows(input: {
    expectedState: WorkspaceState;
    rowIds: readonly PageId[];
    sourceDatabaseId: PageId;
    destinationDatabaseId: PageId;
    mappings: RowPropertyMapping;
    isCurrent?: () => boolean;
  }): Promise<Result<WorkspaceState>> {
    if (input.rowIds.length < 2) return fail('A batch transfer needs at least two selected rows.');
    if (this.closed) return fail('The workspace session is closed.');
    if (this.isMutationFenced) return fail(MUTATION_FENCE_MESSAGE);
    if (!this.supportsSimpleRowMoveRecovery)
      return fail('This storage cannot safely recover a row move after the vault is reopened.');
    if (input.sourceDatabaseId === input.destinationDatabaseId)
      return fail('Choose a different destination table.');
    if (this.state !== input.expectedState)
      return fail('The workspace changed after this preview. Reopen it and review the row move.');

    this.setMutationFenced(true);
    let staged = false;
    try {
      if (!(await this.queue.flush())) {
        this.setMutationFenced(false);
        return fail(this.queue.status.error ?? 'Pending changes could not be saved before the row move.');
      }
      if (input.isCurrent && !input.isCurrent()) {
        this.setMutationFenced(false);
        return fail('The workspace changed while pending saves finished. Reopen the preview.');
      }
      if (this.state !== input.expectedState) {
        this.setMutationFenced(false);
        return fail('The workspace changed while pending saves finished. Reopen the preview.');
      }
      if (this.queue.status.errorCode === 'save-conflict') {
        this.setMutationFenced(false);
        return fail(this.queue.status.error ?? 'The vault changed outside Morrow. Reopen it before moving rows.');
      }

      const source = ownPage(this.state.pages, input.sourceDatabaseId);
      const destination = ownPage(this.state.pages, input.destinationDatabaseId);
      if (!source || source.kind !== 'database' || !source.database || !destination || destination.kind !== 'database' || !destination.database) {
        this.setMutationFenced(false);
        return fail('The source or destination table is no longer available.');
      }
      if (this.unreadable.size > 0 || this.protectedReasons.size > 0) {
        this.setMutationFenced(false);
        return fail('A protected page prevents checking all references to this row batch.');
      }

      const selectedIds = new Set(input.rowIds);
      if (selectedIds.size !== input.rowIds.length) {
        this.setMutationFenced(false);
        return fail('A row was selected more than once.');
      }
      const rowIds = childrenOf(this.state.pages, source.id)
        .filter((page) => selectedIds.has(page.id))
        .map((page) => page.id);
      if (rowIds.length !== selectedIds.size || rowIds.length !== input.rowIds.length) {
        this.setMutationFenced(false);
        return fail('A selected row is no longer in the source table. Refresh the selection and try again.');
      }
      if (rowIds.some((id) => !this.pathOf(id)?.toLocaleLowerCase().endsWith('.md'))) {
        this.setMutationFenced(false);
        return fail('Only Markdown rows can use this recoverable batch transfer.');
      }

      const protectedIds = new Set<PageId>(this.unreadable);
      for (const id of this.protectedReasons.keys()) protectedIds.add(id);
      const planned = planRowMovePreview(
        this.state,
        source.id,
        destination.id,
        rowIds,
        input.mappings,
        protectedIds,
      );
      if (!planned.ok) {
        this.setMutationFenced(false);
        return planned;
      }
      if (!planned.value.compatible || !isRecoverableRowMovePreview(this.state, planned.value)) {
        this.setMutationFenced(false);
        return fail(planned.value.issues.join('\n') || 'This preview is outside the supported recoverable batch case.');
      }
      const preflightError = await this.repository.preflightRowMoveBatch?.({
        state: this.state,
        rowIds,
        sourceDatabaseId: source.id,
        destinationDatabaseId: destination.id,
      });
      if (this.closed || !this.mutationFenced) {
        this.setMutationFenced(false);
        return fail('The batch transfer lost its session fence during verification. No rows were staged.');
      }
      if (input.isCurrent && !input.isCurrent()) {
        this.setMutationFenced(false);
        return fail('The batch transfer lost its editing permission during verification. No rows were staged.');
      }
      if (this.state !== input.expectedState) {
        this.setMutationFenced(false);
        return fail('The workspace changed while the batch transfer was being verified. Review the selection and try again.');
      }
      if (preflightError) {
        this.setMutationFenced(false);
        return fail(preflightError);
      }

      const commands: Command[] = [];
      let index = childrenOf(this.state.pages, destination.id).length;
      for (const row of planned.value.rows) {
        commands.push(
          {
            type: 'page.move',
            id: row.id,
            parentId: destination.id,
            index: index++,
          },
          {
            type: 'page.setFields',
            id: row.id,
            properties: row.properties,
            extra: row.extra,
            now: Date.now(),
          },
        );
      }

      const stagedResult = this.executeBatch(
        commands,
        undefined,
        undefined,
        {
          rowMoveRecovery: {
            rowIds,
            sourceDatabaseId: source.id,
            destinationDatabaseId: destination.id,
            mappings: input.mappings,
          },
          checkPages: [
            ...rowIds,
            ...Object.values(this.state.pages)
              .filter((page) => page.kind === 'database')
              .map((page) => page.id),
          ],
          allowWhenFenced: true,
        },
      );
      if (!stagedResult.ok) {
        this.setMutationFenced(false);
        return stagedResult;
      }
      staged = true;
      if (!(await this.queue.flush())) {
        const saveError = this.queue.status.error ??
          'The row batch needs vault recovery. Reopen the vault before making more changes.';
        if (this.queue.failedBeforeMutation)
          this.queue.discardPreMutationConflict(() => this.restoreUnwrittenBatch(input.expectedState, this.state));
        this.setMutationFenced(false);
        return fail(
          saveError,
        );
      }
      this.setMutationFenced(false);
      return ok(this.state);
    } catch (error) {
      if (!staged) this.setMutationFenced(false);
      return fail(error instanceof Error ? error.message : String(error));
    }
  }

  /** Applies a reciprocal row operation behind a save fence and a replayable file batch. */
  async applyReciprocalRowBatch(input: {
    expectedState: WorkspaceState;
    commands: Command[];
    checkPages: PageId[];
    phase: 'duplicate' | 'undo' | 'restore';
    isCurrent?: () => boolean;
    validateBeforeStage?: () => string | null;
  }): Promise<Result<WorkspaceState>> {
    if (this.closed) return fail('The workspace session is closed.');
    if (this.isMutationFenced) return fail(MUTATION_FENCE_MESSAGE);
    if (!this.supportsReciprocalRowBatchRecovery)
      return fail('This storage cannot safely recover reciprocal row changes after reopening.');
    if (this.state !== input.expectedState)
      return fail('The workspace changed after the reciprocal row operation was prepared. Retry it.');
    const checkPages = [...new Set(input.checkPages)];
    if (checkPages.length > MAX_RECIPROCAL_ROW_BATCH_GUARDS)
      return fail('The reciprocal row operation exceeds the safe recovery guard limit. No rows were changed.');

    const stageProblem = (): string | null => {
      if (this.closed || !this.mutationFenced || this.state !== input.expectedState)
        return 'The workspace changed while reciprocal row recovery was checked. Retry the row operation.';
      if (input.isCurrent && !input.isCurrent())
        return 'The workspace changed while reciprocal row recovery was checked. Retry the row operation.';
      for (const id of checkPages) {
        if (this.unreadable.has(id) || this.protectedReasons.has(id))
          return this.protectionMessage(id);
      }
      return input.validateBeforeStage?.() ?? null;
    };

    this.setMutationFenced(true);
    let staged = false;
    try {
      if (!(await this.queue.flush())) {
        this.setMutationFenced(false);
        return fail(this.queue.status.error ?? 'Pending changes could not be saved before the row operation.');
      }
      const initialProblem = stageProblem();
      if (initialProblem) {
        this.setMutationFenced(false);
        return fail(initialProblem);
      }
      if (this.queue.status.errorCode === 'save-conflict') {
        this.setMutationFenced(false);
        return fail(this.queue.status.error ?? 'The vault changed outside Morrow. Reopen it before retrying.');
      }
      const recoveryRefusal = await this.repository.preflightRowRecovery?.('reciprocal-batch');
      const checkedProblem = stageProblem();
      if (checkedProblem) {
        this.setMutationFenced(false);
        return fail(checkedProblem);
      }
      if (recoveryRefusal) {
        this.setMutationFenced(false);
        return fail(recoveryRefusal);
      }

      const queueRevisionBeforeStage = this.queue.revision;
      this.pendingReciprocalRowBatchRecovery = { phase: input.phase };
      const result = this.executeBatch(input.commands, undefined, undefined, {
        checkPages,
        allowWhenFenced: true,
      });
      this.pendingReciprocalRowBatchRecovery = null;
      if (!result.ok) {
        this.setMutationFenced(false);
        return result;
      }
      staged = true;
      if (!(await this.queue.flush())) {
        const error = this.queue.status.error ??
          'The reciprocal row batch needs vault recovery. Reopen the vault before making more changes.';
        if (this.queue.failedBeforeMutation) {
          const expectedQueueChanges = this.reciprocalBatchChanges(input.expectedState, result.value);
          const currentState = this.state;
          if (!this.canRestoreUnwrittenReciprocalBatch(input.expectedState, result.value, currentState))
            return fail(error);
          const discarded = this.queue.discardPreMutationFailure(() =>
            this.restoreUnwrittenReciprocalBatch(input.expectedState, result.value, currentState),
            {
              revision: queueRevisionBeforeStage + 1,
              changes: expectedQueueChanges,
              reciprocalRowBatchPhase: input.phase,
            },
          );
          if (discarded) {
            this.setMutationFenced(false);
            return fail(error);
          }
        }
        return fail(error);
      }
      this.setMutationFenced(false);
      return ok(this.state);
    } catch (error) {
      this.pendingReciprocalRowBatchRecovery = null;
      if (!staged) this.setMutationFenced(false);
      return fail(error instanceof Error ? error.message : String(error));
    }
  }

  private executeBatch(
    commands: Command[],
    pilotDataDatabaseId?: PageId,
    beforeQueue?: () => void,
    options: {
      expectedPageRevision?: { pageId: PageId; revision: string };
      templateStylePageId?: PageId;
      templateFields?: TemplateBatchInput['templateFields'];
      checkPages?: PageId[];
      rowMoveRecovery?: NonNullable<WriteBatch['rowMoveRecovery']>;
      allowSequenceCreate?: boolean;
      allowWhenFenced?: boolean;
      preservePilotDataHistory?: boolean;
    } = {},
  ): Result<WorkspaceState> {
    if (this.closed) return fail('The workspace session is closed.');
    if (this.isMutationFenced && !options.allowWhenFenced) return fail(MUTATION_FENCE_MESSAGE);
    if (commands.some((command) => command.type === 'page.restoreNoteStyle'))
      return fail('Note styles must be changed through the typed note-style operation.');
    const styleCommands = commands.filter((command) => command.type === 'page.setNoteStyle');
    if (
      styleCommands.some((command) => command.id !== options.templateStylePageId) ||
      (styleCommands.length > 0 && options.templateStylePageId === undefined)
    )
      return fail('Note styles must be changed through the typed note-style operation.');
    if (options.templateFields && (styleCommands.length !== 1 || !options.templateStylePageId))
      return fail('Template style fields require one typed note-style change.');
    if (
      options.expectedPageRevision &&
      options.expectedPageRevision.revision !== this.noteStyleRevision(options.expectedPageRevision.pageId)
    )
      return fail('The target page changed while this template was being prepared. Review it and try again.');
    let draft = this.state;
    const defaultCheckPages = new Set<PageId>();
    const defaultCreatedRows = new Set<PageId>();
    const all = { pages: new Set<PageId>(), docs: new Set<PageId>(), removed: new Set<PageId>() };
    for (const command of commands) {
      if (command.type === 'database.set' && this.activeSequenceReservations.has(command.id)) {
        return fail('A sequence reservation is in progress for this database. Retry the schema change after it finishes.');
      }
      if (
        command.type === 'page.create' &&
        command.parentId &&
        databaseHasSequenceDefaults(draft.pages[command.parentId]?.database) &&
        !options.allowSequenceCreate
      ) {
        return fail('This database uses sequential defaults. Create the row through the database row creation flow.');
      }
      const relationDefaultRefusal = this.validateDefaultRelationTargets(command, draft);
      if (relationDefaultRefusal) return fail(relationDefaultRefusal);
      const prepared = this.preserveSequenceHighWater(command, draft);
      for (const id of defaultRelationCheckPages(draft, prepared)) defaultCheckPages.add(id);
      const result = applyCommand(draft, prepared);
      if (!result.ok) return result;
      if (appliesDefaultRelationRows(draft, prepared)) defaultCreatedRows.add(prepared.id);
      draft = result.value.state;
      for (const id of result.value.changes.pages) all.pages.add(id);
      for (const id of result.value.changes.docs) all.docs.add(id);
      for (const id of result.value.changes.removed) all.removed.add(id);
      if (command.type === 'page.setNoteStyle' && options.templateFields) {
        const styledPage = ownPage(draft.pages, command.id);
        if (!styledPage) return fail('That page no longer exists.');
        const merged = mergeNoteStyleTemplateFields(styledPage.extra, options.templateFields);
        if (!merged.ok) return fail(merged.error);
        const fieldsApplied = applyCommand(draft, {
          type: 'page.setFields',
          id: command.id,
          extra: merged.value,
          now: command.now,
        });
        if (!fieldsApplied.ok) return fieldsApplied;
        draft = fieldsApplied.value.state;
        for (const id of fieldsApplied.value.changes.pages) all.pages.add(id);
        for (const id of fieldsApplied.value.changes.docs) all.docs.add(id);
        for (const id of fieldsApplied.value.changes.removed) all.removed.add(id);
      }
    }
    if (draft === this.state) return ok(draft);
    const refusal = this.validateChanges(all, draft);
    if (refusal) return fail(refusal);
    if (!pilotDataDatabaseId && !options.preservePilotDataHistory) {
      const touched = [...all.pages, ...all.docs, ...all.removed];
      for (const databaseId of pilotDataDatabasesForPages(this.state, touched)) {
        this.pilotDataHistory.invalidate(databaseId);
      }
      for (const databaseId of pilotDataDatabasesForPages(draft, touched)) {
        this.pilotDataHistory.invalidate(databaseId);
      }
    }
    this.state = draft;
    for (const id of defaultCreatedRows) this.pendingDefaultRowCreations.add(id);
    this.bumpNoteStyleRevisions([...all.pages, ...all.docs, ...all.removed]);
    this.rememberSequenceHighWater(draft);
    this.refreshPilotDataRevisions(this.state);
    beforeQueue?.();
    this.queue.enqueue(
      all,
      false,
      [
        ...new Set([
          ...(pilotDataDatabaseId ? [pilotDataDatabaseId] : []),
          ...defaultCheckPages,
          ...(options.checkPages ?? []),
        ]),
      ],
      options.rowMoveRecovery,
      this.pendingReciprocalRowBatchRecovery ?? undefined,
    );
    for (const listener of this.listeners) listener();
    return ok(draft);
  }

  flush(): Promise<boolean> {
    return this.queue.flush().then((saved) => {
      if (saved && this.inFlightDefaultRowCreations.size === 0) this.pendingDefaultRowCreations.clear();
      return saved;
    });
  }

  markInitialized(): Promise<void> {
    if (this.isMutationFenced) return Promise.reject(new Error(MUTATION_FENCE_MESSAGE));
    return this.repository.markInitialized();
  }

  // files are written straight away, a page only references them once they are safely stored
  async addFiles(files: StoredFile[], place?: FilePlace): Promise<Result<FileMeta[]>> {
    if (this.isMutationFenced) return fail(MUTATION_FENCE_MESSAGE);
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

  listVaultFiles(): Promise<FileMeta[]> {
    return this.repository.listVaultFiles ? this.repository.listVaultFiles() : this.repository.listFiles();
  }

  async listRegularVaultFiles(ids: readonly FileId[]): Promise<ReadonlySet<FileId>> {
    const checked = ids.filter((id) => {
      const path = validateVaultFilePath(id);
      return path.ok && path.value === id;
    });
    if (!this.repository.listRegularVaultFiles || checked.length === 0) return new Set();
    try {
      const found = await this.repository.listRegularVaultFiles(checked);
      const expected = new Set(checked);
      return new Set(found.filter((id) => expected.has(id)));
    } catch {
      return new Set();
    }
  }

  async renameVaultFile(
    path: string,
    name: string,
    generation: number,
    expected: VaultCatalogFileVersion,
  ): Promise<Result<string>> {
    if (this.closed || this.mutationFenced) return fail('vault-file-rename-session-closed');
    if (!this.repository.renameVaultFile) return fail('vault-file-rename-unavailable');
    if (!(await this.queue.flush())) return fail('vault-file-rename-unsaved');
    const renamed = await this.repository.renameVaultFile(path, name, generation, expected, this.state);
    if (!renamed.ok) return fail(renamed.error);
    if (renamed.value.affectedPages.length > 0) {
      this.queue.enqueueFileRetargets(renamed.value.affectedPages);
      if (!(await this.queue.flush())) return fail('vault-file-rename-refs-pending');
    }
    return ok(renamed.value.path);
  }

  async hasVaultFile(id: FileId): Promise<boolean> {
    const checked = validateVaultFilePath(id);
    if (!checked.ok) return false;
    if (this.repository.hasVaultFile) return this.repository.hasVaultFile(checked.value);
    return Boolean(await this.repository.getFile(checked.value));
  }

  onFilesChange(listener: () => void): () => void {
    return this.repository.onFilesChange ? this.repository.onFilesChange(listener) : () => {};
  }

  deleteFiles(ids: FileId[]): Promise<void> {
    if (this.isMutationFenced) return Promise.reject(new Error(MUTATION_FENCE_MESSAGE));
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
    if (this.isMutationFenced) return Promise.reject(new Error(MUTATION_FENCE_MESSAGE));
    if (this.unreadable.has(pageId)) return Promise.reject(new Error(this.protectionMessage(pageId)));
    return this.repository.changeSnapshot(pageId, id, change);
  }

  // earlier versions brought over from another storage, written as they are
  async importSnapshots(snapshots: Snapshot[]): Promise<void> {
    if (snapshots.length === 0) return;
    if (this.isMutationFenced) throw new Error(MUTATION_FENCE_MESSAGE);
    const protectedSnapshot = snapshots.find((snapshot) => this.unreadable.has(snapshot.pageId));
    if (protectedSnapshot) throw new Error(this.protectionMessage(protectedSnapshot.pageId));
    await this.queue.flush();
    await this.exclusive(() =>
      this.repository.write({ pages: [], docs: [], removed: [], snapshots, state: this.state }),
    );
  }

  // the current content is kept as a version first, so restoring can always be undone
  async restoreSnapshot(snapshot: Snapshot): Promise<Result<WorkspaceState>> {
    if (this.isMutationFenced) return fail(MUTATION_FENCE_MESSAGE);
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
    if (this.isMutationFenced) throw new Error(MUTATION_FENCE_MESSAGE);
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

  private noteStyleTargetError(pageId: PageId): NoteStyleFailure | null {
    if (this.closed) return noteStyleFailure('session-closed', 'The workspace session is closed.');
    const page = ownPage(this.state.pages, pageId);
    if (!page) return noteStyleFailure('page-not-found', 'That page no longer exists.');
    if (page.kind !== 'page' && page.kind !== 'journal' && page.kind !== 'templates')
      return noteStyleFailure('unsupported', 'Note styles can only be saved on physical Markdown pages.');
    if (isEffectivelyTrashed(this.state.pages, pageId))
      return noteStyleFailure('trashed', 'A page in the trash cannot be styled.');
    const parent = page.parentId ? this.state.pages[page.parentId] : undefined;
    if (
      parent?.kind === 'database' ||
      this.unreadable.has(pageId) ||
      this.protectedReasons.has(pageId) ||
      (parent && (this.unreadable.has(parent.id) || this.protectedReasons.has(parent.id)))
    )
      return noteStyleFailure('read-only', this.protectionMessage(pageId));
    if (!this.hasWritableNoteStyleSource(pageId))
      return noteStyleFailure('inaccessible', 'The page does not have a physical Markdown source.');
    return null;
  }

  private noteStyleRevision(pageId: PageId): string {
    let revision = this.noteStyleRevisions.get(pageId);
    if (revision === undefined) {
      revision = ++this.noteStyleRevisionClock;
      this.noteStyleRevisions.set(pageId, revision);
    }
    return `${this.noteStyleSessionId}:${pageId}:r${revision}`;
  }

  private bumpNoteStyleRevisions(ids: Iterable<PageId>): void {
    for (const id of new Set(ids)) this.noteStyleRevisions.set(id, ++this.noteStyleRevisionClock);
  }

  private notifyStyleListenersSafely(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // A view observer can not revoke an acknowledged one-file style write.
      }
    }
  }

  private refreshPilotDataRevisions(state: WorkspaceState): void {
    const databaseIds = new Set<PageId>(this.pilotDataRevisions.keys());
    for (const page of Object.values(state.pages)) {
      if (page.kind === 'database') databaseIds.add(page.id);
    }
    for (const databaseId of databaseIds) {
      const fingerprint = pilotDataFingerprint(state, databaseId, this.unreadable, this.protectedReasons);
      const previous = this.pilotDataRevisions.get(databaseId);
      if (!previous || previous.fingerprint !== fingerprint) {
        this.pilotDataRevisionClock += 1;
        this.pilotDataRevisions.set(databaseId, { fingerprint, revision: this.pilotDataRevisionClock });
      }
    }
  }

  private protectedPilotIds(): Set<PageId> {
    const ids = new Set<PageId>(this.unreadable);
    for (const id of this.protectedReasons.keys()) ids.add(id);
    return ids;
  }

  private validateDefaultRelationTargets(command: Command, state: WorkspaceState): string | null {
    if (command.type !== 'page.create' || !command.parentId) return null;
    const database = state.pages[command.parentId]?.database;
    if (!database) return null;
    const protectedIds = this.protectedPilotIds();
    for (const property of database.properties) {
      if (
        property.type !== 'relation' || property.fillMode !== 'default' ||
        property.defaultRelationRowIds === undefined || Object.hasOwn(command.properties ?? {}, property.id)
      ) continue;
      if (property.relation) {
        const targetDatabase = state.pages[property.relation];
        if (
          !targetDatabase || targetDatabase.kind !== 'database' || !targetDatabase.database ||
          isEffectivelyTrashed(state.pages, targetDatabase.id)
        ) {
          return `Default for ${property.name}: the target table is missing or unavailable.`;
        }
        if (targetDatabase.encrypted || protectedIds.has(targetDatabase.id)) {
          return `Default for ${property.name}: the target table is protected or unreadable.`;
        }
      }
      for (const id of property.defaultRelationRowIds) {
        const target = state.pages[id];
        if (!target || isEffectivelyTrashed(state.pages, id)) {
          return `Default for ${property.name}: selected row ${id} is missing or trashed.`;
        }
        if (target.encrypted || protectedIds.has(id)) {
          return `Default for ${property.name}: selected row ${id} is protected or unreadable.`;
        }
        if (property.relation && target.parentId !== property.relation) {
          return `Default for ${property.name}: selected row ${id} is no longer in the target table.`;
        }
      }
    }
    return null;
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

  async close(): Promise<boolean> {
    if (this.closed) return true;
    if (this.inFlightDefaultRowCreations.size > 0) return false;
    if (this.pendingDefaultRowCreations.size > 0) {
      const wasFenced = this.isMutationFenced;
      this.setMutationFenced(true);
      const saved = await this.queue.flush();
      if (!saved || this.inFlightDefaultRowCreations.size > 0) {
        this.setMutationFenced(wasFenced);
        return false;
      }
      this.pendingDefaultRowCreations.clear();
      this.setMutationFenced(wasFenced);
    }
    this.closed = true;
    for (const listener of [...this.closeListeners]) {
      try {
        listener();
      } catch {
        // closing listeners must not block session teardown
      }
    }
    this.closeListeners.clear();
    this.mutationFenceListeners.clear();
    await this.queue.flush();
    await this.writing;
    await this.queue.flush();
    this.historyQueueUnsubscribe();
    this.pilotDataHistory.clear();
    this.historyBudget.clear();
    this.queue.dispose();
    this.repository.close();
    return true;
  }
}

function ownPage(pages: Record<PageId, PageMeta>, id: PageId): PageMeta | undefined {
  return Object.hasOwn(pages, id) ? pages[id] : undefined;
}

function applyExplicitStyleRestore(
  extra: Readonly<Record<string, unknown>>,
  snapshot: Extract<NoteStyleRestoreContext, { kind: 'explicit' }>['context'],
): Record<string, unknown> | null {
  const patch = decodeExplicitMorrowNoteStyleSnapshot(snapshot);
  const styleKey = Object.keys(extra).find((key) => key.toLowerCase() === 'morrownoteStyle'.toLowerCase());
  if (!patch || !styleKey || !isRecord(extra[styleKey])) return null;
  const style: Record<string, unknown> = { ...(extra[styleKey] as Record<string, unknown>) };
  for (const field of patch.remove) delete style[field];
  for (const [field, value] of Object.entries(patch.set)) style[field] = value;
  const next = { ...extra };
  if (Object.keys(style).length === 0) delete next[styleKey];
  else setOwnPropertyValue(next, styleKey, style);
  return next;
}

function noteStyleFailure(code: NoteStyleFailureCode, message: string): NoteStyleFailure {
  return { ok: false, code, message };
}

function sameStyleValue(a: unknown, b: unknown): boolean {
  return sameValue(a, b);
}

function mergeNoteStyleTemplateFields(
  extra: Readonly<Record<string, unknown>>,
  fields?: {
    pageExtra?: Readonly<Record<string, unknown>>;
    noteStyleExtra?: Readonly<Record<string, unknown>>;
  },
): Result<Record<string, unknown>> {
  if (!fields) return ok({ ...extra });
  if (
    !isRecord(fields) ||
    (fields.pageExtra !== undefined && !isRecord(fields.pageExtra)) ||
    (fields.noteStyleExtra !== undefined && !isRecord(fields.noteStyleExtra))
  )
    return fail('Template fields use an unsupported format.');

  const merged: Record<string, unknown> = { ...extra };
  for (const [key, value] of Object.entries(fields.pageExtra ?? {})) {
    if (Object.hasOwn(merged, key)) {
      if (!sameStyleValue(merged[key], value))
        return fail(`The template field “${key}” conflicts with a value already on this note.`);
      continue;
    }
    setOwnPropertyValue(merged, key, value);
  }

  const styleKey =
    Object.keys(merged).find((key) => key.toLowerCase() === 'morrownoteStyle'.toLowerCase()) ??
    'morrowNoteStyle';
  const currentStyle = merged[styleKey];
  if (currentStyle !== undefined && !isRecord(currentStyle))
    return fail('This note style uses an unsupported format and was left unchanged.');
  const style: Record<string, unknown> = isRecord(currentStyle) ? { ...currentStyle } : {};
  const ownedStyleFields = new Set(['font', 'fontSize', 'lineHeight', 'blockSpacing', 'width']);
  for (const [key, value] of Object.entries(fields.noteStyleExtra ?? {})) {
    if (ownedStyleFields.has(key)) return fail('Template style extras cannot replace fields owned by Morrow.');
    if (Object.hasOwn(style, key)) {
      if (!sameStyleValue(style[key], value))
        return fail(`The template style field “${key}” conflicts with a value already on this note.`);
      continue;
    }
    setOwnPropertyValue(style, key, value);
  }
  if (Object.keys(fields.noteStyleExtra ?? {}).length > 0) setOwnPropertyValue(merged, styleKey, style);

  const normalized = normalizeExtra(merged);
  if (!sameStyleValue(normalized, merged))
    return fail('The template fields exceed the metadata limit or cannot be preserved exactly.');
  return ok(normalized);
}

function isTemplatePageCommand(command: Command, pageId: PageId): boolean {
  switch (command.type) {
    case 'page.setDoc':
    case 'page.setIcon':
    case 'page.setTags':
    case 'page.setCover':
    case 'page.setFields':
      return command.id === pageId;
    default:
      return false;
  }
}

function setOwnPropertyValue<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, {
    value,
    configurable: true,
    enumerable: true,
    writable: true,
  });
}

function ownDataFields(
  input: unknown,
  fields: readonly string[],
): { values: Record<string, unknown>; valid: boolean } | null {
  if (input === null || typeof input !== 'object') return null;
  try {
    if (Array.isArray(input)) return null;
    const values: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    let valid = true;
    for (const field of fields) {
      const descriptor = Object.getOwnPropertyDescriptor(input, field);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
        valid = false;
        continue;
      }
      values[field] = descriptor.value;
    }
    return { values, valid };
  } catch {
    return null;
  }
}

function isPilotDataId(value: unknown): value is string {
  return typeof value === 'string' && PILOT_DATA_ID_PATTERN.test(value);
}

function isPilotDataCellCandidateShape(value: unknown): boolean {
  return (
    value === null ||
    (typeof value === 'string' && value.length <= 10_000) ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    (Array.isArray(value) &&
      value.length <= 200 &&
      value.every((item) => typeof item === 'string' && item.length <= 500))
  );
}

function isPilotDataRevision(value: unknown): value is string {
  return typeof value === 'string' && PILOT_DATA_REVISION_PATTERN.test(value);
}

function hasLiveCanvasRow(pages: Record<PageId, PageMeta>, databaseId: PageId): boolean {
  return Object.values(pages).some(
    (page) => page.parentId === databaseId && page.kind === 'canvas' && !isEffectivelyTrashed(pages, page.id),
  );
}

function isPilotDataEditableType(type: PropType): boolean {
  return (
    type === 'number' ||
    type === 'text' ||
    type === 'email' ||
    type === 'phone' ||
    type === 'url' ||
    type === 'checkbox' ||
    type === 'select' ||
    type === 'multiSelect' ||
    type === 'date' ||
    type === 'datetime' ||
    type === 'duration' ||
    type === 'relation' ||
    isVaultFilePropType(type) ||
    isRichTextPropType(type)
  );
}

function validatePilotDataCellCandidate(
  property: NonNullable<PageMeta['database']>['properties'][number],
  candidateValue: unknown,
): string | null {
  switch (property.type) {
    case 'number': {
      if (typeof candidateValue !== 'number' || !Number.isFinite(candidateValue)) {
        return 'Number cells require a finite number.';
      }
      return validateNumericConstraint(property, candidateValue)?.message ?? null;
    }
    case 'date':
      if (candidateValue === null) return null;
      return typeof candidateValue === 'string' && isValidCivilDate(candidateValue)
        ? null
        : 'Date cells require a valid YYYY-MM-DD calendar date or null.';
    case 'datetime':
      if (candidateValue === null) return null;
      return typeof candidateValue === 'string' && isValidIsoDateTime(candidateValue)
        ? null
        : 'Date/time cells require a valid ISO timestamp with timezone or null.';
    case 'duration': {
      if (candidateValue === null) return null;
      if (typeof candidateValue !== 'number') {
        return 'Duration cells require a finite non-negative number of seconds or null.';
      }
      const check = validateDurationValue(candidateValue, property);
      return check.ok ? null : check.message;
    }
    case 'text':
    case 'email':
    case 'phone':
    case 'url':
      return candidateValue === null || (typeof candidateValue === 'string' && candidateValue.length <= 10_000)
        ? null
        : 'Text or contact cells require an exact string of at most 10,000 units or null.';
    case 'richText': {
      if (candidateValue === null) return null;
      if (typeof candidateValue !== 'string') {
        return 'Rich text cells require a Markdown string or null.';
      }
      const checked = validateRichCellMarkdown(candidateValue);
      if (!checked.ok) {
        return `Rich text cell rejected (${checked.reason}).`;
      }
      return null;
    }
    case 'file':
    case 'image': {
      if (candidateValue === null) return null;
      if (typeof candidateValue !== 'string') {
        return 'File cells require a valid vault-relative path or null.';
      }
      const checked = validateVaultFilePath(candidateValue);
      if (!checked.ok || checked.value !== candidateValue) {
        return 'File cells require a valid vault-relative path within the current vault.';
      }
      return null;
    }
    case 'checkbox':
      return typeof candidateValue === 'boolean' || candidateValue === null
        ? null
        : 'Checkbox cells require a boolean or null.';
    case 'select':
      if (candidateValue === null) return null;
      return typeof candidateValue === 'string' &&
        property.options.some((option) => option.id === candidateValue)
        ? null
        : 'Select cells require a valid option ID or null.';
    case 'multiSelect': {
      if (candidateValue === null) return null;
      if (!Array.isArray(candidateValue) || candidateValue.length > 200) {
        return 'Multi-select cells require an option ID array or null.';
      }
      const seen = new Set<string>();
      for (const item of candidateValue) {
        if (
          typeof item !== 'string' ||
          seen.has(item) ||
          !property.options.some((option) => option.id === item)
        ) {
          return 'Multi-select cells require unique valid option IDs.';
        }
        seen.add(item);
      }
      return null;
    }
    case 'relation': {
      if (candidateValue === null) return null;
      if (!Array.isArray(candidateValue) || candidateValue.length > 200) {
        return 'Relation cells require a target list or null.';
      }
      if (property.relationLimit === 'single' && candidateValue.length > 1) {
        return 'Single-relation cells allow at most one target.';
      }
      const seen = new Set<string>();
      for (const item of candidateValue) {
        if (typeof item !== 'string' || !item.trim() || item.length > 500) {
          return 'Relation targets must be non-empty strings.';
        }
        const key = item.trim().toLowerCase();
        if (seen.has(key)) {
          return 'Relation targets must be unique.';
        }
        seen.add(key);
      }
      return null;
    }
    default:
      return 'That property type is not editable.';
  }
}

function samePilotDataRawValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => item === b[index]);
  }
  return false;
}

function pilotDataCellValue(
  properties: Record<string, unknown>,
  propertyId: string,
): PilotDataHistoryCellValue | null {
  if (!Object.hasOwn(properties, propertyId)) return { present: false, value: null };
  const value = properties[propertyId];
  if (value === null) return { present: true, value: null };
  if (typeof value === 'number' && Number.isFinite(value)) return { present: true, value };
  if (typeof value === 'string' && value.length <= 10_000) return { present: true, value };
  if (typeof value === 'boolean') return { present: true, value };
  if (
    Array.isArray(value) &&
    value.length <= 200 &&
    value.every((item) => typeof item === 'string' && item.length <= 200)
  ) {
    return { present: true, value: [...value] };
  }
  return null;
}

function isValidPilotDataCellValue(value: PilotDataHistoryCellValue): boolean {
  return value.present === false
    ? value.value === null
    : value.value === null ||
        (typeof value.value === 'number' && Number.isFinite(value.value)) ||
        (typeof value.value === 'string' && value.value.length <= 10_000) ||
        typeof value.value === 'boolean' ||
        (Array.isArray(value.value) &&
          value.value.length <= 200 &&
          value.value.every((item) => typeof item === 'string' && item.length <= 200));
}

function isPilotDataHistoryCellValueForType(value: PilotDataHistoryCellValue, type: PropType): boolean {
  if (value.present === false) return value.value === null;
  if (value.value === null) return isPilotDataEditableType(type);
  if (type === 'number' || type === 'duration')
    return typeof value.value === 'number' && Number.isFinite(value.value);
  if (type === 'text' || type === 'email' || type === 'phone' || type === 'url')
    return typeof value.value === 'string' && value.value.length <= 10_000;
  if (type === 'richText')
    return typeof value.value === 'string' && value.value.length <= MAX_RICH_CELL_LENGTH;
  if (type === 'date' || type === 'datetime')
    return typeof value.value === 'string' && value.value.length <= 100;
  if (type === 'file' || type === 'image')
    return typeof value.value === 'string' && validateVaultFilePath(value.value).ok;
  if (type === 'checkbox') return typeof value.value === 'boolean';
  if (type === 'select') return typeof value.value === 'string' && value.value.length <= 200;
  if (type === 'multiSelect') {
    return (
      Array.isArray(value.value) &&
      value.value.length <= 200 &&
      value.value.every((item) => typeof item === 'string' && item.length <= 200)
    );
  }
  if (type === 'relation') {
    return (
      Array.isArray(value.value) &&
      value.value.length <= 200 &&
      value.value.every((item) => typeof item === 'string' && item.length <= 500)
    );
  }
  return false;
}

function samePilotDataCellValue(a: PilotDataHistoryCellValue, b: PilotDataHistoryCellValue): boolean {
  return a.present === b.present && samePilotDataRawValue(a.value, b.value);
}

function pilotDataDatabasesForPages(state: WorkspaceState, pageIds: PageId[]): Set<PageId> {
  const databases = new Set<PageId>();
  for (const id of pageIds) {
    const page = state.pages[id];
    if (!page) continue;
    if (page.kind === 'database') databases.add(page.id);
    const parent = page.parentId ? state.pages[page.parentId] : undefined;
    if (parent?.kind === 'database') databases.add(parent.id);
  }
  return databases;
}

function pilotDataFingerprint(
  state: WorkspaceState,
  databaseId: PageId,
  unreadable: Set<PageId>,
  protectedReasons: Map<PageId, string>,
): string {
  const database = ownPage(state.pages, databaseId);
  if (!database || database.kind !== 'database') return 'missing';
  const propertyNames = new Set(
    database.database?.properties.map((property) => property.name.trim().toLowerCase()) ?? [],
  );
  const rows = Object.values(state.pages)
    .filter((page) => page.parentId === databaseId)
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    .map((page) => [
      page.id,
      page.parentId,
      page.kind,
      page.title,
      page.order,
      page.trashedAt,
      page.encrypted,
      page.createdAt,
      page.updatedAt,
      page.properties,
      Object.keys(page.extra)
        .filter((key) => propertyNames.has(key.trim().toLowerCase()))
        .sort(),
      unreadable.has(page.id),
      protectedReasons.get(page.id) ?? null,
    ]);
  return JSON.stringify([
    database.id,
    database.parentId,
    database.kind,
    database.title,
    database.trashedAt,
    database.encrypted,
    database.properties,
    database.database,
    unreadable.has(database.id),
    protectedReasons.get(database.id) ?? null,
    rows,
  ]);
}
