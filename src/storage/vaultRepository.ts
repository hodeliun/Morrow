// stores the workspace as a folder of markdown files, one file per page with metadata in frontmatter
import { canvasDoc, canvasFromDoc, readCanvas, writeCanvas } from '../core/canvas';
import { decryptPage, encryptPage, isEncryptedText, newPageKey } from '../core/crypto';
import type { PageKey } from '../core/crypto';
import { fileIdsInDoc, isDocEmpty, isRecord, validateDoc, walk } from '../core/doc';
import { snapshotsToPrune } from '../core/history';
import {
  markdownHrefPath,
  markdownRetargetSpans,
  markdownToDoc,
  parseWikiLink,
} from '../core/markdown/parse';
import { docToMarkdown, retargetMarkdownHref, UnrepresentableMarkdownError } from '../core/markdown/serialize';
import { displayTitle, emptyDoc, isCalculatedProperty, newPageMeta } from '../core/model';
import type {
  DatabaseDef,
  DocNode,
  FileId,
  FileMeta,
  PageId,
  PageMeta,
  PropValue,
  Snapshot,
  WorkspaceState,
} from '../core/model';
import { errorMessage, fail, ok } from '../core/result';
import type { Result } from '../core/result';
import { childrenOf, isEffectivelyTrashed } from '../core/tree';
import { validateVaultFilePath } from '../core/vaultFiles';
import {
  findUnrepresentableInlineFormulaContext,
  findUnrepresentablePageContent,
  findUnrepresentableVaultMetadata,
  hasUnrepresentableDatabaseSchema,
  localImageAttachmentResolver,
  preserveInlineFormulaSource,
} from '../core/vault/compatibility';
import { linkTargets, placePages } from '../core/vault/layout';
import type { Placement } from '../core/vault/layout';
import {
  loadVault,
  makeResolver,
  MAX_PAGE_BYTES,
  parseOptions,
  readRegistry,
  resolveFile,
  resolveMarkdownPageLink,
} from '../core/vault/load';
import type { LoadedVault, RegistryEntry, Resolver, ScannedFile } from '../core/vault/load';
import {
  composeFrontmatter,
  impliedTitle,
  managedFrontmatter,
  readPageText,
  takeProperties,
  renderPageText,
  sameValue,
  UnsafeFrontmatterUpdateError,
} from '../core/vault/pageFile';
import type { PageSource } from '../core/vault/pageFile';
import {
  captureExplicitMorrowNoteStyleFile,
  captureInheritedMorrowNoteStyleContext,
  findKey,
  isUnambiguousFrontmatter,
  restoreExplicitMorrowNoteStyleFile,
  restoreInheritedMorrowNoteStyleFile,
  splitFrontmatter,
  updateMorrowNoteStyleFile,
} from '../core/vault/frontmatter';
import { isValidNoteStyleInput } from '../core/noteStyle';
import type { NoteStyle } from '../core/noteStyle';
import {
  ATTACHMENTS_DIR,
  basename,
  dirname,
  extension,
  isHiddenPath,
  isAttachmentFolder,
  isImagePath,
  isInTrash,
  isPageFile,
  joinPath,
  MORROW_DIR,
  relativePath,
  resolveRelative,
  safeFileName,
  stripExtension,
  TRASH_DIR,
} from '../core/vault/paths';
import { movedPath, planMoves, replayRename, withFolderMove } from '../core/vault/plan';
import type { FolderMoves, VaultOp, VaultOpGuard, VaultOpResult } from '../core/vault/plan';
import type { LoadedWorkspace } from '../core/migrations';
import { WorkspaceWriteError } from './repository';
import {
  parseRowDuplicateRecoveryJournal,
  ROW_DUPLICATE_RECOVERY_META,
  ROW_DUPLICATE_RECOVERY_PATH,
} from './rowDuplicateRecovery';
import type {
  ExternalPatch,
  FilePlace,
  NoteStyleRestoreContext,
  NoteStyleWriteReceipt,
  StoredFile,
  WorkspaceRepository,
  WriteBatch,
} from './repository';
import type { VaultBridge, VaultCatalogFileVersion, VaultChange } from './vaultBridge';
import {
  parseReciprocalRowBatchJournal,
  reciprocalRowBatchFinalFileState,
  reciprocalRowBatchJournalWriteGuards,
  reciprocalRowBatchOperations,
  reciprocalRowBatchPrefix,
  RECIPROCAL_ROW_BATCH_JOURNAL_PATH,
  serializeReciprocalRowBatchJournal,
} from './reciprocalRowBatchRecovery';
import type {
  ReciprocalRowBatchJournal,
  ReciprocalRowBatchMutation,
  ReciprocalRowBatchPhase,
} from './reciprocalRowBatchRecovery';
import {
  classifyVaultResourceRename,
  parseVaultResourceRenameJournal,
  retargetVaultResourceRenameNote,
  serializeVaultResourceRenameJournal,
  vaultResourceCaseCollisionCouldMatch,
  vaultResourceInventoryLookup,
  vaultResourceRenameOriginalInventory,
  VAULT_RESOURCE_RENAME_JOURNAL_PATH,
} from './vaultResourceRenameRecovery';
import type {
  VaultResourceInventoryLookup,
  VaultResourceRenameJournal,
  VaultResourceRenameReference,
} from './vaultResourceRenameRecovery';
import {
  classifySimpleRowMoveStage,
  expectedSimpleRowMoveAfterText,
  parseSimpleRowMoveJournal,
  serializeSimpleRowMoveJournal,
  SIMPLE_ROW_MOVE_JOURNAL_PATH,
  stableJson,
  validateSimpleRowMoveJournalIdentity,
} from './simpleRowMoveRecovery';
import type { SimpleRowMoveJournal } from './simpleRowMoveRecovery';
import {
  createBatchRowMoveInventory,
  classifyBatchRowMoveStage,
  batchRowMoveJournalByteLength,
  discoverBatchRowMoveReferences,
  expectedBatchRowMoveTexts,
  MAX_BATCH_ROW_MOVE_REFERENCES,
  MAX_BATCH_ROW_MOVE_ROWS,
  parseBatchRowMoveJournal,
  serializeBatchRowMoveJournal,
  validateBatchRowMoveGuardBudget,
  validateBatchRowMoveInventory,
  validateBatchRowMoveInventoryBounds,
  validateBatchRowMoveJournalIdentity,
  validateBatchRowMoveReferenceCoverage,
} from './batchRowMoveRecovery';
import type { BatchRowMoveCurrent, BatchRowMoveFile, BatchRowMoveJournal } from './batchRowMoveRecovery';

interface RenderedPage {
  text: string | null;
  source: PageSource | null;
  linksChange?: boolean;
}

type VaultFileLookup = VaultResourceInventoryLookup;

interface SimpleRowMoveDiskState {
  sourceExists: boolean;
  destinationExists: boolean;
  source: string | null;
  destination: string | null;
  registry: string | null;
}

interface PreparedBatchRowMove {
  journal: BatchRowMoveJournal;
  liveGuards: Array<{ path: string; text: string }>;
  duplicateReceiptText: string | null;
}

function batchRowMoveLiveGuards(
  files: readonly ScannedFile[],
  journal: BatchRowMoveJournal,
): Array<{ path: string; text: string }> {
  const excluded = new Set([
    ...journal.rows.flatMap((row) => [row.sourcePath, row.destinationPath]),
    ...journal.references.map((reference) => reference.path),
    journal.sourceDatabasePath,
    journal.destinationDatabasePath,
  ]);
  return files
    .filter((file) => file.path.toLocaleLowerCase().endsWith('.md') && !excluded.has(file.path))
    .map((file) => ({ path: file.path, text: file.text }));
}

function batchRowMoveGuardPayloadBytes(
  guards: readonly { path: string; expect: string | null }[],
): number {
  const encoder = new TextEncoder();
  return guards.reduce(
    (total, guard) => total + encoder.encode(guard.path).byteLength +
      (guard.expect === null ? 0 : encoder.encode(guard.expect).byteLength),
    0,
  );
}

function rowMoveIds(intent: NonNullable<WriteBatch['rowMoveRecovery']>): PageId[] {
  return intent.rowIds ? [...intent.rowIds] : intent.rowId ? [intent.rowId] : [];
}

interface PendingLinkRetarget {
  kind: 'markdown' | 'wiki';
  destination: string;
  targetId: PageId;
  sourcePathBefore: string | null;
  sourcePathAfter: string | null;
  targetPathBefore: string | null;
  targetPathAfter: string | null;
  sourcePathConfirmed: string | null;
  targetPathConfirmed: string | null;
}

interface PendingLinkTargets {
  markdown: Map<string, PageId>;
  wiki: Map<string, PageId>;
}

function hasChangedNoteStyleFrontmatter(beforeText: string | undefined, currentText: string | null): boolean {
  const before = beforeText === undefined ? null : splitFrontmatter(beforeText);
  const current = currentText === null ? null : splitFrontmatter(currentText);
  const hasStyle = (split: ReturnType<typeof splitFrontmatter> | null) => {
    if (!split) return false;
    if (Object.keys(split.data ?? {}).some((key) => key.toLowerCase() === 'morrownoteStyle'.toLowerCase()))
      return true;
    return /^[ \t]*morrowNoteStyle[ \t]*:/im.test(split.yaml);
  };
  const beforeHasStyle = hasStyle(before);
  const currentHasStyle = hasStyle(current);
  if (!beforeHasStyle && !currentHasStyle) return false;
  if (!beforeText || currentText === null || !before || !current) return true;
  if (before.error || before.data === null || current.error || current.data === null) return true;
  return before.head !== current.head || beforeText.startsWith('\uFEFF') !== currentText.startsWith('\uFEFF');
}

function onlyCalculatedMetadataChanged(
  before: PageMeta | undefined,
  after: PageMeta | undefined,
  persistedDatabase: DatabaseDef | null,
): boolean {
  if (
    !before ||
    !after ||
    before.kind !== 'database' ||
    after.kind !== 'database' ||
    !persistedDatabase ||
    !after.database
  )
    return false;

  const beforePageFields: Partial<PageMeta> = { ...before };
  const afterPageFields: Partial<PageMeta> = { ...after };
  delete beforePageFields.database;
  delete afterPageFields.database;
  delete beforePageFields.updatedAt;
  delete afterPageFields.updatedAt;
  if (!sameValue(beforePageFields, afterPageFields)) return false;

  const { properties: beforeProperties, ...beforeSettings } = persistedDatabase;
  const { properties: afterProperties, ...afterSettings } = after.database;
  if (!sameValue(beforeSettings, afterSettings) || beforeProperties.length !== afterProperties.length)
    return false;

  let calculatedMetadataChanged = false;
  for (let index = 0; index < beforeProperties.length; index++) {
    const beforeProperty = beforeProperties[index]!;
    const afterProperty = afterProperties[index]!;
    const beforeFields = { ...beforeProperty };
    const afterFields = { ...afterProperty };
    for (const field of [
      'formula',
      'formulaBindings',
      'formulaResultType',
      'fillMode',
      'defaultValue',
      'defaultRelationRowIds',
      'defaultSequence',
      'sequenceNext',
      'defaultFormula',
      'defaultFormulaBindings',
    ] as const) {
      delete beforeFields[field];
      delete afterFields[field];
    }
    if (!sameValue(beforeFields, afterFields)) return false;

    const formulaChanged = !sameValue(
      [beforeProperty.formula, beforeProperty.formulaBindings, beforeProperty.formulaResultType],
      [afterProperty.formula, afterProperty.formulaBindings, afterProperty.formulaResultType],
    );
    const defaultChanged = !sameValue(
      [
        beforeProperty.fillMode,
        beforeProperty.defaultValue,
        beforeProperty.defaultRelationRowIds,
        beforeProperty.defaultSequence,
        beforeProperty.sequenceNext,
        beforeProperty.defaultFormula,
        beforeProperty.defaultFormulaBindings,
      ],
      [
        afterProperty.fillMode,
        afterProperty.defaultValue,
        afterProperty.defaultRelationRowIds,
        afterProperty.defaultSequence,
        afterProperty.sequenceNext,
        afterProperty.defaultFormula,
        afterProperty.defaultFormulaBindings,
      ],
    );
    if (formulaChanged) {
      if (!isCalculatedProperty(beforeProperty) || !isCalculatedProperty(afterProperty)) return false;
      calculatedMetadataChanged = true;
    }
    if (defaultChanged) calculatedMetadataChanged = true;
  }
  return calculatedMetadataChanged;
}

function retargetKey(kind: PendingLinkRetarget['kind'], destination: string, targetId: PageId): string {
  return `${kind}\0${destination}\0${targetId}`;
}

function pendingTargetsForSource(
  body: string | null,
  doc: DocNode | undefined,
  pending: ReadonlyMap<string, PendingLinkRetarget> | undefined,
): PendingLinkTargets {
  const targets: PendingLinkTargets = { markdown: new Map(), wiki: new Map() };
  if (!pending?.size) return targets;

  const sourceKeys: Record<PendingLinkRetarget['kind'], Set<string>> = {
    markdown: new Set(),
    wiki: new Set(),
  };
  const currentMarkdown = new Map<string, PageId>();
  const blocked: Record<PendingLinkRetarget['kind'], Set<string>> = {
    markdown: new Set(),
    wiki: new Set(),
  };
  const blockedCurrentMarkdown = new Set<string>();
  const addUnique = (kind: PendingLinkRetarget['kind'], destination: string, targetId: PageId) => {
    if (blocked[kind].has(destination)) return;
    const targetMap = targets[kind];
    const existing = targetMap.get(destination);
    if (existing === undefined) targetMap.set(destination, targetId);
    else if (existing !== targetId) {
      targetMap.delete(destination);
      blocked[kind].add(destination);
    }
  };

  if (body !== null) {
    for (const span of markdownRetargetSpans(body)) {
      if (span.kind === 'markdown' || span.kind === 'image') {
        const destination = markdownHrefPath(span.raw);
        if (destination) sourceKeys.markdown.add(destination.path);
      } else if (span.target) {
        sourceKeys.wiki.add(span.target);
      }
    }
  } else if (doc) {
    walk(doc, (node) => {
      if (
        node.type !== 'pageLink' ||
        typeof node.attrs?.id !== 'string' ||
        typeof node.attrs?.markdownHref !== 'string'
      )
        return true;
      const destination = markdownHrefPath(node.attrs.markdownHref);
      if (!destination) return true;
      if (blockedCurrentMarkdown.has(destination.path)) return true;
      const existing = currentMarkdown.get(destination.path);
      if (existing === undefined) currentMarkdown.set(destination.path, node.attrs.id);
      else if (existing !== node.attrs.id) {
        currentMarkdown.delete(destination.path);
        blockedCurrentMarkdown.add(destination.path);
      }
      return true;
    });
  }

  for (const intention of pending.values()) {
    if (body !== null) {
      if (!sourceKeys[intention.kind].has(intention.destination)) continue;
    } else if (
      intention.kind !== 'markdown' ||
      currentMarkdown.get(intention.destination) !== intention.targetId
    ) {
      continue;
    }
    addUnique(intention.kind, intention.destination, intention.targetId);
  }
  return targets;
}

function affectedPlacements(layout: Map<PageId, Placement>, from: string): Map<PageId, Placement> {
  const affected = new Map<PageId, Placement>();
  const containsPath = (path: string) => path === from || path.startsWith(`${from}/`);
  for (const [id, placement] of layout) {
    if (containsPath(placement.folder) || (placement.file !== null && containsPath(placement.file)))
      affected.set(id, { ...placement });
  }
  return affected;
}

export const REGISTRY_PATH = `${MORROW_DIR}/workspace.json`;
export const RECENT_PATH = `${MORROW_DIR}/recent.json`;
const HISTORY_DIR = `${MORROW_DIR}/history`;
const MAX_RECENT = 300;
const MAX_ACTIVITY_DAYS = 400;

function localDay(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
const DATE_NAME = /^\d{4}-\d{2}-\d{2}$/;

function isEmptyRecentMetadata(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.version === 1 &&
    isRecord(value.opened) &&
    Object.keys(value.opened).length === 0 &&
    isRecord(value.activity) &&
    Object.keys(value.activity).length === 0 &&
    Object.keys(value).every((key) => ['version', 'opened', 'activity'].includes(key))
  );
}

export class VaultRepository implements WorkspaceRepository {
  readonly supportsRowMoveRecovery = true;
  readonly supportsReciprocalRowBatchRecovery = true;
  private layout = new Map<PageId, Placement>();
  private folderOnly = new Set<PageId>();
  private sources = new Map<PageId, PageSource>();
  // what each page file holds on disk, as far as morrow knows
  private texts = new Map<PageId, string>();
  private reserved = new Set<string>();
  // pages that could not be read, their files are never rewritten
  private locked = new Set<PageId>();
  private protectedReasons = new Map<PageId, string>();
  private others = new Set<string>();
  private readonly filesListeners = new Set<() => void>();
  // folders renamed with their pages since the vault was read. pages still name the files inside by where
  // they were, so each is looked up through these until the vault is read again
  private fileMoves: FolderMoves = [];
  private registryText: string | null = null;
  private recentText: string | null = null;
  // keys of unlocked encrypted pages, kept in memory only
  private readonly keys = new Map<PageId, PageKey>();
  // the plain text last encrypted for each page, to tell whether anything changed
  private readonly plainTexts = new Map<PageId, string>();
  private readonly pendingPlain = new Map<PageId, string>();
  // retarget intent kept only in memory when a confirmed move outlives its referrer's failed write
  private readonly pendingLinkRetargets = new Map<PageId, Map<string, PendingLinkRetarget>>();
  // pages whose attachment, cover or canvas file references still need to catch up after a partial save
  private readonly pendingFileRetargets = new Set<PageId>();
  // original note path for pending file retargets whose note was moved before its rewrite completed
  private readonly pendingFileRetargetBefore = new Map<PageId, { path: string; others: VaultFileLookup }>();
  private pendingResourceRename: { journal: VaultResourceRenameJournal; text: string } | null = null;
  // when morrow last wrote each path, lower case. a page moved and rewritten is renamed first and written
  // after, and the file watcher can catch it in between, still holding the text from before the move. such
  // a file is older than morrow's write, so it is not taken for an edit made elsewhere
  private readonly wroteAt = new Map<string, number>();
  // changes the watcher reports while a save is still writing files wait for it to finish. until then the
  // files written so far are not known as morrow's own, and would come back in as new pages
  private saving = 0;
  private held: VaultChange[] = [];
  private readonly historyCleared = new Set<PageId>();
  // saves per day, for the activity chart on the home page
  private readonly days = new Map<string, number>();
  private registryDirty = false;
  private readonly history = new Map<PageId, Snapshot[]>();
  private readonly listeners = new Set<(patch: ExternalPatch) => PageId[]>();
  private stopWatching: (() => void) | null = null;
  private currentState: () => WorkspaceState | null = () => null;
  private lastState: WorkspaceState | null = null;
  private readonly pendingDatabaseChildren = new Set<PageId>();
  private requiresRowMoveReopen = false;
  private requiresReciprocalRowBatchReopen = false;

  constructor(
    private readonly bridge: VaultBridge,
    private readonly newId: () => string,
  ) {}

  get location(): string {
    return this.bridge.root;
  }

  pathOf(id: PageId): string | null {
    const placement = this.layout.get(id);
    return placement ? (placement.file ?? placement.folder) : null;
  }

  previewPagePaths(state: WorkspaceState): ReadonlyMap<PageId, string | null> {
    const placements = placePages(state, this.layout, this.folderOnly, this.reserved);
    return new Map([...placements].map(([id, placement]) => [id, placement.file]));
  }

  canWriteNoteStyleSource(pageId: PageId, style: NoteStyle): boolean {
    const state = this.currentState() ?? this.lastState;
    const page = state?.pages[pageId];
    const placement = this.layout.get(pageId);
    const text = this.texts.get(pageId);
    const parent = page?.parentId ? state?.pages[page.parentId] : undefined;
    if (
      !page ||
      (page.kind !== 'page' && page.kind !== 'journal' && page.kind !== 'templates') ||
      page.encrypted ||
      isEffectivelyTrashed(state?.pages ?? {}, pageId) ||
      parent?.kind === 'database' ||
      !placement?.file ||
      extension(placement.file).toLowerCase() !== 'md' ||
      text === undefined ||
      this.locked.has(pageId) ||
      this.protectedReasons.has(pageId)
    )
      return false;

    const split = splitFrontmatter(text);
    if (split.error) return false;
    const styleKey = split.data ? findKey(split.data, 'morrowNoteStyle') : undefined;
    let context: NoteStyleRestoreContext | null;
    if (styleKey) {
      const captured = captureExplicitMorrowNoteStyleFile(text);
      context = captured ? { kind: 'explicit', context: captured } : null;
    } else {
      const captured = captureInheritedMorrowNoteStyleContext(text);
      context = captured ? { kind: 'inherited', context: captured } : null;
    }
    return context !== null && updateMorrowNoteStyleFile(text, style) !== null;
  }

  // lets edits made elsewhere be read against the live workspace, not the last saved one
  attachState(getState: () => WorkspaceState): void {
    this.currentState = getState;
  }

  async preflightRowRecovery(
    starting: 'reciprocal-batch' | 'sequenced-duplicate' | 'row-move',
  ): Promise<string | null> {
    const paths = starting === 'sequenced-duplicate'
      ? [RECIPROCAL_ROW_BATCH_JOURNAL_PATH, SIMPLE_ROW_MOVE_JOURNAL_PATH, VAULT_RESOURCE_RENAME_JOURNAL_PATH]
      : [
          RECIPROCAL_ROW_BATCH_JOURNAL_PATH,
          SIMPLE_ROW_MOVE_JOURNAL_PATH,
          VAULT_RESOURCE_RENAME_JOURNAL_PATH,
          ROW_DUPLICATE_RECOVERY_PATH,
        ];
    for (const path of paths) {
      if ((await this.bridge.readText(path)) !== null)
        return path === ROW_DUPLICATE_RECOVERY_PATH
          ? 'A sequenced row duplication is awaiting recovery. Reopen the vault before transferring rows.'
          : path === RECIPROCAL_ROW_BATCH_JOURNAL_PATH
            ? 'A reciprocal row batch is awaiting recovery. Reopen the vault before transferring rows.'
            : 'Another row or vault recovery journal is pending. Reopen the vault before starting this operation.';
    }
    return null;
  }

  async preflightRowMoveBatch(input: {
    state: WorkspaceState;
    rowIds: readonly PageId[];
    sourceDatabaseId: PageId;
    destinationDatabaseId: PageId;
  }): Promise<string | null> {
    const recoveryRefusal = await this.preflightRowRecovery('row-move');
    if (recoveryRefusal) return recoveryRefusal;
    const duplicateReceiptBefore = await this.bridge.readText(ROW_DUPLICATE_RECOVERY_PATH);
    if (duplicateReceiptBefore !== null)
      return 'A sequenced row duplication is awaiting recovery. Reopen the vault before transferring rows.';
    const [registryBefore, recentBefore] = await Promise.all([
      this.bridge.readText(REGISTRY_PATH),
      this.bridge.readText(RECENT_PATH),
    ]);
    if (registryBefore === null || registryBefore !== this.registryText || recentBefore !== this.recentText)
      return 'Workspace metadata changed outside Morrow. Reopen the vault before transferring rows.';

    const scan = await this.bridge.scan();
    const [duplicateReceiptAfter, reciprocalJournalAfter, registryAfter, recentAfter] = await Promise.all([
      this.bridge.readText(ROW_DUPLICATE_RECOVERY_PATH),
      this.bridge.readText(RECIPROCAL_ROW_BATCH_JOURNAL_PATH),
      this.bridge.readText(REGISTRY_PATH),
      this.bridge.readText(RECENT_PATH),
    ]);
    if (reciprocalJournalAfter !== null)
      return 'A reciprocal row batch is awaiting recovery. Reopen the vault before transferring rows.';
    if (duplicateReceiptAfter !== null || duplicateReceiptAfter !== duplicateReceiptBefore)
      return 'The sequenced duplicate recovery receipt changed during transfer preflight. No rows were staged.';
    if (registryAfter !== registryBefore || recentAfter !== recentBefore)
      return 'Workspace metadata changed during transfer preflight. No rows were staged.';

    const markdown = new Map(
      scan.files
        .filter((file) => file.path.toLocaleLowerCase().endsWith('.md'))
        .map((file) => [file.path, file.text]),
    );
    const idByPath = new Map(
      [...this.layout].flatMap(([id, placement]) => placement.file ? [[placement.file, id] as const] : []),
    );
    for (const [path, text] of markdown) {
      const id = idByPath.get(path);
      if (!id || this.texts.get(id) !== text)
        return `“${path}” changed or appeared outside Morrow. No rows were staged.`;
    }
    for (const [id, placement] of this.layout) {
      if (
        placement.file?.toLocaleLowerCase().endsWith('.md') &&
        this.texts.has(id) &&
        !markdown.has(placement.file)
      )
        return `“${placement.file}” disappeared outside Morrow. No rows were staged.`;
    }

    const sourceDatabasePath = this.layout.get(input.sourceDatabaseId)?.file;
    const destinationDatabasePath = this.layout.get(input.destinationDatabaseId)?.file;
    if (!sourceDatabasePath || !destinationDatabasePath)
      return 'Both databases need readable Markdown notes before a batch transfer.';
    const sourceFolder = stripExtension(sourceDatabasePath);
    const destinationFolder = stripExtension(destinationDatabasePath);
    const rows: BatchRowMoveFile[] = [];
    const rowTitles = new Map<PageId, string>();
    for (const rowId of input.rowIds) {
      const sourcePath = this.layout.get(rowId)?.file;
      const beforeText = this.texts.get(rowId);
      const page = input.state.pages[rowId];
      if (
        !sourcePath || beforeText === undefined || !page || page.parentId !== input.sourceDatabaseId ||
        !sourcePath.toLocaleLowerCase().endsWith('.md') || dirname(sourcePath) !== sourceFolder
      )
        return 'Every selected row must remain a readable Markdown leaf in the source database.';
      const destinationPath = joinPath(destinationFolder, basename(sourcePath));
      if (markdown.get(sourcePath) !== beforeText || markdown.has(destinationPath))
        return 'A selected row changed or a destination path became occupied. No rows were staged.';
      if ((await this.bridge.listFiles(stripExtension(sourcePath))).length > 0 ||
          await this.bridge.exists(stripExtension(destinationPath)))
        return 'Rows with child files or occupied destination folders cannot use this batch transfer.';
      rows.push({ rowId, sourcePath, destinationPath, beforeText, afterText: beforeText });
      rowTitles.set(rowId, displayTitle(page));
    }

    const inventoryBounds = validateBatchRowMoveInventoryBounds(
      scan.files,
      new Set([...rows.map((row) => row.sourcePath), sourceDatabasePath, destinationDatabasePath]),
    );
    if (!inventoryBounds.ok) return inventoryBounds.error;
    const references = discoverBatchRowMoveReferences(scan.files, registryBefore, rows, rowTitles);
    if (!references.ok) return references.error;
    if (references.value.length > MAX_BATCH_ROW_MOVE_REFERENCES)
      return 'Too many link referrers can be safely retargeted in one batch.';

    const [duplicateReceiptFinal, reciprocalJournalFinal, registryFinal, recentFinal] = await Promise.all([
      this.bridge.readText(ROW_DUPLICATE_RECOVERY_PATH),
      this.bridge.readText(RECIPROCAL_ROW_BATCH_JOURNAL_PATH),
      this.bridge.readText(REGISTRY_PATH),
      this.bridge.readText(RECENT_PATH),
    ]);
    if (reciprocalJournalFinal !== null)
      return 'A reciprocal row batch appeared during transfer preflight. No rows were staged.';
    if (duplicateReceiptFinal !== null || duplicateReceiptFinal !== duplicateReceiptBefore)
      return 'The sequenced duplicate recovery receipt changed during transfer preflight. No rows were staged.';
    if (registryFinal !== registryBefore || recentFinal !== recentBefore)
      return 'Workspace metadata changed during transfer preflight. No rows were staged.';
    return null;
  }

  async load(): Promise<Result<LoadedWorkspace & { firstRun: boolean }>> {
    try {
      await this.recoverPendingReciprocalRowBatch();
      await this.recoverPendingSimpleRowMove();
      await this.recoverPendingVaultResourceRename();
      const [scan, registryText, recentText, duplicateJournalText] = await Promise.all([
        this.bridge.scan(),
        this.bridge.readText(REGISTRY_PATH),
        this.bridge.readText(RECENT_PATH),
        this.bridge.readText(ROW_DUPLICATE_RECOVERY_PATH),
      ]);
      const parseMetadata = (
        text: string | null,
        scanned: unknown,
        kind: 'workspace' | 'recent',
      ): { value: unknown; problem: string | null } => {
        if (text === null)
          return { value: scanned, problem: findUnrepresentableVaultMetadata(scanned, kind) };
        let value: unknown;
        try {
          value = JSON.parse(text) as unknown;
        } catch {
          return {
            value: null,
            problem: `The Morrow ${kind} metadata could not be read and was left untouched.`,
          };
        }
        if (value === null) {
          return { value, problem: `The Morrow ${kind} metadata is not a supported object.` };
        }
        return { value, problem: findUnrepresentableVaultMetadata(value, kind) };
      };
      const registry = parseMetadata(registryText, scan.registry, 'workspace');
      const recent = parseMetadata(recentText, scan.recent, 'recent');
      if (registry.problem || recent.problem) {
        return fail(
          `${registry.problem ?? recent.problem} Opening this vault was stopped before any file could be changed.`,
        );
      }
      let effectiveRegistry = registry.value;
      let duplicateIdentityInjected = false;
      const duplicateJournal = duplicateJournalText
        ? parseRowDuplicateRecoveryJournal(duplicateJournalText)
        : null;
      if (duplicateJournal) {
        const rawRegistry = isRecord(effectiveRegistry) ? effectiveRegistry : {};
        const rawPages = isRecord(rawRegistry.pages) ? rawRegistry.pages : {};
        const registryEntries = readRegistry(effectiveRegistry);
        const scannedPaths = new Set(scan.files.map((file) => file.path));
        const registryPathById = new Map([...registryEntries].map(([path, entry]) => [entry.id, { path, entry }]));
        const assignedIds = new Set(registryPathById.keys());
        const entries = { ...rawPages };
        for (const id of duplicateJournal.rowIds) {
          const path = duplicateJournal.targetPathsByRowId[id];
          if (!path) continue;
          const assigned = registryPathById.get(id);
          if (
            assigned && assigned.path !== path &&
            !(assigned.entry.trashed !== undefined && assigned.entry.parent === duplicateJournal.databaseId)
          )
            return fail('A pending duplicate row id is registered at a different path. Opening this vault was stopped before files or metadata could be changed.');
          const pathEntry = registryEntries.get(path);
          if (pathEntry && pathEntry.id !== id)
            return fail('A pending duplicate destination is assigned to another row id. Opening this vault was stopped before files or metadata could be changed.');
          if (Object.hasOwn(rawPages, path) && (!isRecord(rawPages[path]) || rawPages[path].id !== id))
            return fail('A pending duplicate destination has conflicting workspace identity metadata. Opening this vault was stopped before files or metadata could be changed.');
          if (!scannedPaths.has(path) || pathEntry) continue;
          if (assignedIds.has(id)) continue;
          entries[path] = { id, order: duplicateJournal.orderByRowId[id] };
          assignedIds.add(id);
          duplicateIdentityInjected = true;
        }
        if (duplicateIdentityInjected) effectiveRegistry = { ...rawRegistry, version: rawRegistry.version ?? 1, pages: entries };
      }
      const guardedScan = { ...scan, registry: effectiveRegistry, recent: recent.value };
      const loaded = loadVault(guardedScan, this.newId);
      if (duplicateIdentityInjected) loaded.registryChanged = true;
      this.adopt(loaded);
      this.others = new Set(scan.others);
      this.registryText = duplicateIdentityInjected
        ? registryText
        : registryText ?? (registry.value === null ? null : JSON.stringify(registry.value));
      this.recentText = recentText ?? (recent.value === null ? null : JSON.stringify(recent.value));
      const activity = (recent.value as { activity?: unknown } | null)?.activity;
      if (activity && typeof activity === 'object') {
        for (const [day, count] of Object.entries(activity as Record<string, unknown>)) {
          if (/^\d{4}-\d{2}-\d{2}$/.test(day) && typeof count === 'number' && count > 0)
            this.days.set(day, count);
        }
      }
      this.registryDirty = loaded.registryChanged;
      this.lastState = {
        pages: Object.fromEntries(loaded.pages.map((page) => [page.id, page])),
        docs: loaded.docs,
      };
      this.stopWatching = this.bridge.onChange((changes) => this.onChanges(changes));
      const firstRun =
        scan.files.length === 0 &&
        registry.value === null &&
        scan.folders.every((folder) => isHiddenPath(folder.path) || folder.path === TRASH_DIR);
      return ok({
        pages: loaded.pages,
        docs: loaded.docs,
        problems: loaded.problems,
        unreadable: loaded.unreadable,
        protectedPages: Object.fromEntries(loaded.protectedPages),
        firstRun,
      });
    } catch (error) {
      return fail(`Could not open the folder ${this.bridge.root}: ${errorMessage(error)}`);
    }
  }

  private adopt(loaded: LoadedVault): void {
    this.layout = loaded.layout;
    this.folderOnly = loaded.folderOnly;
    this.sources = loaded.sources;
    this.texts = loaded.texts;
    this.reserved = loaded.reserved;
    this.locked = new Set(loaded.unreadable);
    this.protectedReasons = new Map(loaded.protectedPages);
  }

  validateWrite(batch: WriteBatch): string | null {
    const state = batch.state ?? this.lastState;
    if (!state) return 'Nothing to write yet.';
    const touched = new Set<PageId>([
      ...batch.pages.map((page) => page.id),
      ...batch.docs.map((record) => record.id),
      ...batch.removed,
      ...(batch.fileRetargets ?? []),
      ...(batch.snapshots ?? []).map((snapshot) => snapshot.pageId),
    ]);
    for (const id of touched) if (this.locked.has(id)) return this.protectionMessage(id);

    // Adding or moving a child under a read-only page changes its directory contents and, for
    // databases, the set of rows. Keep the whole parent boundary read only as well.
    for (const id of touched) {
      const page = state.pages[id];
      if (page?.parentId && this.locked.has(page.parentId)) {
        return this.protectionMessage(page.parentId);
      }
    }

    for (const id of this.locked) {
      const beforePage = this.lastState?.pages[id];
      const afterPage = state.pages[id];
      const beforeDoc = this.lastState?.docs[id];
      const afterDoc = state.docs[id];
      if (!sameValue(beforePage, afterPage) || !sameValue(beforeDoc, afterDoc)) {
        return this.protectionMessage(id);
      }
    }

    const removed = new Set(batch.removed.filter((id) => !state.pages[id]));
    for (const id of batch.fileRetargets ?? []) this.pendingFileRetargets.add(id);
    const previous = new Map([...this.layout].filter(([id]) => !removed.has(id)));
    const next = placePages(state, previous, this.folderOnly, this.reserved);
    for (const id of this.locked) {
      const before = this.layout.get(id);
      const after = next.get(id);
      if (before && (!after || before.file !== after.file || before.folder !== after.folder)) {
        return this.protectionMessage(id);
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

  private async validateMetadataBeforeWrite(): Promise<string | null> {
    for (const [path, kind, baseline] of [
      [REGISTRY_PATH, 'workspace', this.registryText],
      [RECENT_PATH, 'recent', this.recentText],
    ] as const) {
      let current: string | null;
      try {
        current = await this.bridge.readText(path);
      } catch {
        return `The Morrow ${kind} metadata could not be checked; no files were changed.`;
      }
      if (current === null) {
        if (baseline !== null) {
          return `The Morrow ${kind} metadata changed after opening; reopen this vault before saving.`;
        }
        continue;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(current) as unknown;
      } catch {
        return `The Morrow ${kind} metadata could not be read and was left untouched.`;
      }
      const issue = findUnrepresentableVaultMetadata(raw, kind);
      if (issue) return `${issue} No files were changed.`;
      if (current !== baseline) {
        return `The Morrow ${kind} metadata changed after opening; reopen this vault before saving.`;
      }
    }
    return null;
  }

  async markInitialized(): Promise<void> {
    if (!this.registryDirty || !this.lastState) return;
    await this.write({ pages: [], docs: [], removed: [], state: this.lastState });
  }

  async write(batch: WriteBatch): Promise<void> {
    if ((batch.noteStylePages?.length ?? 0) > 0 || batch.noteStyleRestore) {
      await this.writeNoteStyleBatch(batch, false);
      return;
    }
    if (batch.rowMoveRecovery && batch.reciprocalRowBatchRecovery)
      throw new WorkspaceWriteError(
        'unsupported-row-recovery-combination',
        'A row move and reciprocal duplication cannot share one recovery batch.',
        false,
      );
    if (!batch.rowMoveRecovery && !batch.reciprocalRowBatchRecovery) return this.writeBatch(batch);
    try {
      await this.writeBatch(batch);
    } catch (error) {
      const beforeMutation = error instanceof WorkspaceWriteError && error.beforeMutation;
      // A failed row move must not be retried by timer, flush, close, or the old in-memory session.
      if (batch.rowMoveRecovery) this.requiresRowMoveReopen = true;
      if (batch.reciprocalRowBatchRecovery && !beforeMutation) this.requiresReciprocalRowBatchReopen = true;
      throw error;
    }
  }

  async writeNoteStyle(
    batch: WriteBatch,
    options: { readonly captureRestoreContext: boolean },
  ): Promise<NoteStyleWriteReceipt> {
    return this.writeNoteStyleBatch(batch, options.captureRestoreContext);
  }

  private async writeNoteStyleBatch(
    batch: WriteBatch,
    captureRestoreContext: boolean,
  ): Promise<NoteStyleWriteReceipt> {
    const state = batch.state ?? this.lastState;
    const pageId = batch.noteStyleRestore?.pageId ?? batch.noteStylePages?.[0];
    const isolated =
      pageId !== undefined &&
      batch.noteStylePages?.length === 1 &&
      batch.noteStylePages[0] === pageId &&
      batch.pages.length === 1 &&
      batch.pages[0]?.id === pageId &&
      batch.docs.length === 0 &&
      batch.removed.length === 0 &&
      (batch.checkPages?.length ?? 0) === 0 &&
      (batch.quietPageIds?.length ?? 0) === 0 &&
      (batch.snapshots?.length ?? 0) === 0;
    if (!state || !isolated)
      throw new WorkspaceWriteError('unsafe-note-style', 'A note-style write must target one Markdown page.', false);
    if (captureRestoreContext && batch.noteStyleRestore)
      throw new WorkspaceWriteError('unsafe-note-style', 'A style restore can not capture a new apply receipt.', false);

    const page = state.pages[pageId];
    const before = this.lastState?.pages[pageId];
    const placement = this.layout.get(pageId);
    const sourceText = this.texts.get(pageId);
    const parent = page?.parentId ? state.pages[page.parentId] : undefined;
    if (
      !page ||
      !before ||
      (page.kind !== 'page' && page.kind !== 'journal' && page.kind !== 'templates') ||
      page.encrypted ||
      isEffectivelyTrashed(state.pages, pageId) ||
      parent?.kind === 'database' ||
      !placement?.file ||
      extension(placement.file).toLowerCase() !== 'md' ||
      sourceText === undefined ||
      this.locked.has(pageId) ||
      this.protectedReasons.has(pageId)
    )
      throw new WorkspaceWriteError(
        'unsafe-note-style',
        'The page has no writable Markdown source for its note style.',
        false,
      );
    const refusal = this.validateWrite(batch);
    if (refusal)
      throw new WorkspaceWriteError('unsafe-note-style', refusal, false);

    let nextText: string | null;
    let restoreContext: NoteStyleRestoreContext | null = null;
    if (batch.noteStyleRestore) {
      const restore = batch.noteStyleRestore;
      nextText = restore.kind === 'restore-inherited'
        ? restoreInheritedMorrowNoteStyleFile(sourceText, restore.appliedStyle, restore.context)
        : restoreExplicitMorrowNoteStyleFile(sourceText, restore.appliedStyle, restore.context);
      if (nextText === null)
        throw new WorkspaceWriteError(
          'save-conflict',
          'The note style source no longer matches the confirmed batch and was left unchanged.',
          false,
        );
    } else {
      const styleKey = findKey(page.extra, 'morrowNoteStyle');
      const rawStyle = styleKey ? page.extra[styleKey] : undefined;
      const style = noteStyleWriteInput(rawStyle);
      if (!style)
        throw new WorkspaceWriteError('unsafe-note-style', 'The note style write is not representable.', false);

      if (captureRestoreContext) {
        const original = splitFrontmatter(sourceText);
        const originalStyleKey = original.data ? findKey(original.data, 'morrowNoteStyle') : undefined;
        if (original.error) {
          throw new WorkspaceWriteError('unsafe-note-style', 'The note style source can not be safely restored.', false);
        }
        if (originalStyleKey) {
          const context = captureExplicitMorrowNoteStyleFile(sourceText);
          if (!context)
            throw new WorkspaceWriteError('unsafe-note-style', 'The original note style can not be safely restored.', false);
          restoreContext = { kind: 'explicit', context };
        } else {
          const context = captureInheritedMorrowNoteStyleContext(sourceText);
          if (!context)
            throw new WorkspaceWriteError('unsafe-note-style', 'The original note style can not be safely restored.', false);
          restoreContext = { kind: 'inherited', context };
        }
      }
      nextText = updateMorrowNoteStyleFile(sourceText, style);
      if (nextText === null)
        throw new WorkspaceWriteError('unsafe-note-style', 'The note style source can not be safely updated.', false);
    }

    if (nextText === sourceText) return { op: 'check', restoreContext: null };
    await this.commitNoteStyleSource(pageId, placement.file, sourceText, nextText, state);
    return { op: 'write', restoreContext };
  }

  private async commitNoteStyleSource(
    pageId: PageId,
    path: string,
    beforeText: string,
    nextText: string,
    state: WorkspaceState,
  ): Promise<void> {
    const parsed = readPageText(nextText);
    if (!parsed.source || parsed.error)
      throw new WorkspaceWriteError('unsafe-note-style', 'The updated note style source could not be verified.', false);
    const operation: VaultOp = { op: 'write', path, text: nextText, expect: beforeText, id: pageId };
    const layout = new Map(this.layout);
    const next = new Map(this.layout);
    const plannedSources = new Map<PageId, PageSource>([[pageId, parsed.source]]);
    this.wroteAt.set(path.toLowerCase(), Date.now());
    this.saving++;
    let acknowledged = false;
    try {
      let results: VaultOpResult[] | null = null;
      try {
        results = await this.bridge.apply([operation]);
      } catch (error) {
        // A bridge observer can throw after the filesystem accepted the one-file CAS. Recover the
        // ACK from the exact target bytes so that a confirmed write keeps its undo receipt.
        try {
          acknowledged = (await this.bridge.readText(path)) === nextText;
        } catch {
          acknowledged = false;
        }
        if (!acknowledged) throw error;
      }

      if (!acknowledged) {
        const result = results?.[0];
        if (!result || !result.ok) {
          const conflict = result && !result.ok && result.code === 'conflict';
          throw new WorkspaceWriteError(
            conflict ? 'save-conflict' : 'save-failed',
            conflict
              ? 'The note changed on disk; its bytes were preserved and the style change was refused.'
              : result && !result.ok
                ? result.message
                : 'The vault stopped before confirming the note-style write.',
            false,
          );
        }
        acknowledged = true;
      }

      try {
        this.applied(operation, layout, next, plannedSources);
        this.layout = layout;
        this.lastState = state;
      } catch {
        // The source write is already acknowledged; repository observers cannot revoke that fact.
        this.texts.set(pageId, nextText);
        this.sources.set(pageId, parsed.source);
      }
    } finally {
      this.saving--;
      if (this.saving === 0 && this.held.length > 0) {
        const held = this.held;
        this.held = [];
        try {
          this.onChanges(held);
        } catch {
          // A post-ACK vault observer can not turn an accepted style write into a refusal.
        }
      }
    }
  }

  private async writeBatch(batch: WriteBatch): Promise<void> {
    if (this.requiresReciprocalRowBatchReopen)
      throw new WorkspaceWriteError(
        'reciprocal-row-batch-reopen-required',
        'A reciprocal row batch is waiting for recovery. Reopen the vault before retrying or making changes.',
        false,
      );
    if (this.requiresRowMoveReopen)
      throw new WorkspaceWriteError(
        'row-move-reopen-required',
        'A row move is waiting for recovery. Reopen the vault before retrying or making changes.',
        false,
      );
    if (
      !batch.reciprocalRowBatchRecovery &&
      (await this.bridge.readText(RECIPROCAL_ROW_BATCH_JOURNAL_PATH)) !== null
    )
      throw new WorkspaceWriteError(
        'reciprocal-row-batch-reopen-required',
        'A reciprocal row batch is waiting for recovery. Reopen the vault before making changes.',
        false,
      );
    const state = batch.state ?? this.lastState;
    if (!state) throw new Error('Nothing to write yet.');
    const refusal = this.validateWrite(batch);
    if (refusal) throw new Error(refusal);
    const metadataRefusal = await this.validateMetadataBeforeWrite();
    if (metadataRefusal) throw new Error(metadataRefusal);

    const docChanged = new Set(batch.docs.map((record) => record.id));
    const metaChanged = new Set(batch.pages.map((page) => page.id));
    const quietPageIds = new Set(batch.quietPageIds ?? []);
    const nonQuietMetaChanged = new Set([...metaChanged].filter((id) => !quietPageIds.has(id)));
    const removed = new Set(batch.removed.filter((id) => !state.pages[id]));

    // a folder that gains content or properties gets a note of its own
    for (const id of [...docChanged, ...nonQuietMetaChanged]) {
      if (this.folderOnly.has(id) && this.wantsFile(state, id)) this.folderOnly.delete(id);
    }

    const previous = new Map([...this.layout].filter(([id]) => !removed.has(id)));
    const next = placePages(state, previous, this.folderOnly, this.reserved);
    const moveOps = planMoves(previous, next);
    // a folder renamed with its page takes the pictures and files inside with it, such as a folder of
    // attachments beside its notes. links to them are written to where they will be after this save
    let planned = this.fileMoves;
    for (const op of moveOps)
      if (op.op === 'rename' && !isPageFile(op.from)) planned = withFolderMove(planned, op.from, op.to);
    const fileWas = (fileId: string) => movedPath(this.fileMoves, fileId);
    const fileAt = (fileId: string) => movedPath(planned, fileId);
    const beforeResourceLookup = fileLookup(this.others);
    const plannedResourceLookup = fileLookup([...this.others].map(fileAt));

    const oldTargets = linkTargets(previous);
    const newTargets = linkTargets(next);
    const retargeted = new Set<PageId>();
    for (const [id, target] of newTargets)
      if (oldTargets.has(id) && oldTargets.get(id) !== target) retargeted.add(id);
    const movedPages = new Set<PageId>();
    for (const [id, placement] of next) {
      const before = previous.get(id);
      if (before && (before.file !== placement.file || before.folder !== placement.folder))
        movedPages.add(id);
    }

    const candidates = new Set<PageId>([...docChanged, ...metaChanged]);
    const structuralCandidates = new Set<PageId>(docChanged);
    const linkReferrers = new Set<PageId>();
    const plannedFileRetargets = new Set<PageId>();
    for (const [id, placement] of next)
      if (!previous.has(id) || movedPages.has(id) || (placement.file && !this.texts.has(id))) {
        candidates.add(id);
        structuralCandidates.add(id);
      }
    if (retargeted.size > 0 || movedPages.size > 0) {
      for (const [id, doc] of Object.entries(state.docs)) {
        if (this.locked.has(id)) continue;
        const retargetedWiki = linksTo(doc, retargeted);
        const linksToMovedMarkdownPage = linksToMarkdownPage(doc, movedPages);
        const movedMarkdownSource = movedPages.has(id) && hasMarkdownPageLink(doc);
        const structurallyAffectedCanvas = state.pages[id]?.kind === 'canvas' && linksTo(doc, movedPages);
        if (retargetedWiki || linksToMovedMarkdownPage || movedMarkdownSource || structurallyAffectedCanvas) {
          candidates.add(id);
          structuralCandidates.add(id);
          if (linksToMovedMarkdownPage || movedMarkdownSource || retargetedWiki) linkReferrers.add(id);
          if (structurallyAffectedCanvas) plannedFileRetargets.add(id);
        }
      }
    }
    for (const id of this.pendingLinkRetargets.keys()) {
      if (!state.pages[id] || removed.has(id) || this.locked.has(id)) continue;
      candidates.add(id);
      structuralCandidates.add(id);
      linkReferrers.add(id);
    }
    for (const id of nonQuietMetaChanged) {
      if (state.pages[id]?.kind !== 'database') continue;
      // lastState may include unsaved local metadata after an external merge. The loaded file text is the
      // persisted schema baseline, so a pending structural edit still forces its rows to be written.
      const persistedDatabaseText = this.texts.get(id);
      const persistedDatabase = persistedDatabaseText ? readPageText(persistedDatabaseText).database : null;
      const calculatedOnly =
        !this.pendingDatabaseChildren.has(id) &&
        onlyCalculatedMetadataChanged(this.lastState?.pages[id], state.pages[id], persistedDatabase);
      if (!calculatedOnly) {
        this.pendingDatabaseChildren.add(id);
        for (const child of childrenOf(state.pages, id, true)) {
          candidates.add(child.id);
          structuralCandidates.add(child.id);
        }
      }
    }
    // pages anywhere that show a file which moves in this save are written again with its new place
    if (planned !== this.fileMoves)
      for (const [id, page] of Object.entries(state.pages)) {
        if (this.locked.has(id)) continue;
        const refs = fileRefsOf(state.docs[id], page.cover, page.kind === 'canvas');
        if (refs.some((fileId) => fileAt(fileId) !== fileWas(fileId))) {
          candidates.add(id);
          structuralCandidates.add(id);
          plannedFileRetargets.add(id);
        }
      }
    for (const id of this.pendingFileRetargets) {
      if (!state.pages[id] || removed.has(id) || this.locked.has(id)) continue;
      candidates.add(id);
      structuralCandidates.add(id);
      plannedFileRetargets.add(id);
    }

    // Put non-mutating metadata and link-referrer checks ahead of moves/removals so a known external
    // edit cannot leave a partially moved target followed by a failed referrer write.
    const ops: VaultOp[] = [
      { op: 'check', path: REGISTRY_PATH, expect: this.registryText },
      { op: 'check', path: RECENT_PATH, expect: this.recentText },
    ];
    const guardedCheckPages = new Set(batch.checkPages ?? []);
    const pagesCreatedInBatch = new Set(
      batch.pages
        .filter((page) => !this.layout.has(page.id))
        .map((page) => page.id),
    );
    for (const id of guardedCheckPages) {
      const source = this.layout.get(id);
      const baseline = this.texts.get(id);
      if (!source?.file || baseline === undefined) {
        if (!this.layout.has(id) && pagesCreatedInBatch.has(id)) continue;
        throw new WorkspaceWriteError(
          'save-conflict',
          'The source database for a staged data edit is no longer available.',
          false,
        );
      }
      ops.push({ op: 'check', path: source.file, expect: baseline, id });
    }
    if (batch.rowMoveRecovery) {
      const movingRows = rowMoveIds(batch.rowMoveRecovery);
      if (movingRows.length === 0)
        throw new WorkspaceWriteError('row-move-unsupported', 'The row move has no selected rows.', false);
      for (const rowId of movingRows) {
        const destinationPath = next.get(rowId)?.file;
        if (!destinationPath)
          throw new WorkspaceWriteError(
            'row-move-unsupported',
            'A selected row has no destination Markdown file and was not written.',
            false,
          );
        ops.push({ op: 'check', path: destinationPath, expect: null });
      }
    }
    for (const id of linkReferrers) {
      const file = previous.get(id)?.file;
      if (!file || !this.texts.has(id) || this.locked.has(id)) continue;
      ops.push({ op: 'check', path: file, expect: this.texts.get(id)!, id });
    }

    for (const id of removed) {
      const before = this.layout.get(id);
      if (before?.file) ops.push({ op: 'remove', path: before.file });
      // a page deleted for good takes its history with it, which would otherwise keep its pictures and
      // files in the attachments folder for ever
      if (before) {
        ops.push({ op: 'delete', path: this.historyPath(id) });
        this.history.delete(id);
      }
    }
    ops.push(...moveOps);

    const resolveOld =
      retargeted.size > 0 || movedPages.size > 0 ? makeResolver(state, previous, this.sources) : null;
    const resolveCurrent = makeResolver(state, next, this.sources);
    const plannedSources = new Map<PageId, PageSource>();
    const plannedLinkRetargets = new Map<PageId, Map<string, PendingLinkRetarget>>();
    const replacedPendingRetargets = new Set(
      [...this.pendingLinkRetargets.keys()].filter((id) => docChanged.has(id)),
    );
    const noOpPendingRetargets = new Set<PageId>();
    const noOpPendingFileRetargets = new Set<PageId>();
    const rememberLinkRetarget = (
      referrerId: PageId,
      targetId: PageId,
      kind: PendingLinkRetarget['kind'],
      rawDestination: string,
    ) => {
      const destination = kind === 'markdown' ? markdownHrefPath(rawDestination)?.path : rawDestination;
      if (!destination) return;
      const key = retargetKey(kind, destination, targetId);
      const old = this.pendingLinkRetargets.get(referrerId)?.get(key);
      let plannedForReferrer = plannedLinkRetargets.get(referrerId);
      if (!plannedForReferrer) {
        plannedForReferrer = new Map();
        plannedLinkRetargets.set(referrerId, plannedForReferrer);
      }
      plannedForReferrer.set(key, {
        kind,
        destination,
        targetId,
        sourcePathBefore: old?.sourcePathBefore ?? previous.get(referrerId)?.file ?? null,
        sourcePathAfter: next.get(referrerId)?.file ?? null,
        targetPathBefore: old?.targetPathBefore ?? previous.get(targetId)?.file ?? null,
        targetPathAfter: next.get(targetId)?.file ?? null,
        sourcePathConfirmed: old?.sourcePathConfirmed ?? this.layout.get(referrerId)?.file ?? null,
        targetPathConfirmed: old?.targetPathConfirmed ?? this.layout.get(targetId)?.file ?? null,
      });
    };
    for (const id of candidates) {
      const placement = next.get(id);
      if (!state.pages[id] || !placement?.file || this.locked.has(id)) continue;
      if (
        quietPageIds.has(id) &&
        !nonQuietMetaChanged.has(id) &&
        !structuralCandidates.has(id) &&
        !movedPages.has(id) &&
        !retargeted.has(id)
      ) {
        continue;
      }
      const pendingLinks = docChanged.has(id)
        ? { markdown: new Map<string, PageId>(), wiki: new Map<string, PageId>() }
        : pendingTargetsForSource(
            this.sources.get(id)?.body ?? null,
            state.docs[id],
            this.pendingLinkRetargets.get(id),
          );
      const rendered = this.render(
        state,
        next,
        newTargets,
        id,
        docChanged.has(id),
        previous.get(id),
        resolveOld,
        resolveCurrent,
        retargeted,
        movedPages,
        pendingLinks,
        this.pendingFileRetargets.has(id),
        (targetId, kind, destination) => rememberLinkRetarget(id, targetId, kind, destination),
        fileWas,
        fileAt,
        beforeResourceLookup,
        plannedResourceLookup,
      );
      if (rendered.linksChange) plannedFileRetargets.add(id);
      const text = rendered.text;
      if (text === null) continue;
      let written = text;
      if (state.pages[id]!.encrypted) {
        // encrypted pages are compared before encryption, a fresh nonce makes every encrypted copy differ
        const pageKey = this.keys.get(id);
        if (!pageKey) continue;
        if (text === this.plainTexts.get(id) && this.texts.has(id) && isEncryptedText(this.texts.get(id)!)) {
          plannedLinkRetargets.delete(id);
          if (this.pendingLinkRetargets.has(id)) noOpPendingRetargets.add(id);
          plannedFileRetargets.delete(id);
          if (this.pendingFileRetargets.has(id)) noOpPendingFileRetargets.add(id);
          continue;
        }
        written = await encryptPage(text, pageKey);
        this.pendingPlain.set(id, text);
      } else if (text === this.texts.get(id)) {
        plannedLinkRetargets.delete(id);
        if (this.pendingLinkRetargets.has(id)) noOpPendingRetargets.add(id);
        plannedFileRetargets.delete(id);
        if (this.pendingFileRetargets.has(id)) noOpPendingFileRetargets.add(id);
        continue;
      }
      if (rendered.source) plannedSources.set(id, rendered.source);
      ops.push({
        op: 'write',
        path: placement.file,
        text: written,
        expect: this.texts.has(id) ? this.texts.get(id)! : null,
        id,
      });
    }
    // turning encryption on removes the plain versions kept in page history
    for (const id of nonQuietMetaChanged) {
      if (
        state.pages[id]?.encrypted &&
        this.layout.has(id) &&
        !this.history.get(id)?.length &&
        !this.historyCleared.has(id)
      ) {
        ops.push({ op: 'delete', path: this.historyPath(id) });
        this.historyCleared.add(id);
      }
    }

    // folders emptied by removals and moves are tidied away, folders with other files stay
    const emptied = new Set<string>();
    for (const id of removed) {
      const before = this.layout.get(id);
      if (before) emptied.add(before.folder);
    }
    for (const id of movedPages) {
      const before = previous.get(id)!;
      const parentFolder = dirname(before.folder);
      if (parentFolder && parentFolder !== TRASH_DIR) emptied.add(parentFolder);
    }

    for (const snapshot of batch.snapshots ?? []) {
      const op = await this.historyOp(snapshot);
      if (op) ops.push(op);
    }

    const edited = batch.docs.length;
    if (edited > 0) {
      const day = localDay(new Date());
      this.days.set(day, (this.days.get(day) ?? 0) + edited);
    }
    const registry = this.registryFor(state, next);
    if (registry.workspace !== this.registryText)
      ops.push({ op: 'write', path: REGISTRY_PATH, text: registry.workspace });
    if (registry.recent !== this.recentText)
      ops.push({ op: 'write', path: RECENT_PATH, text: registry.recent });
    // the shell only removes empty folders, a folder page keeps its folder because the folder is the page
    const folderPages = new Set(
      [...next.values()].filter((p) => p.file === null).map((p) => p.folder.toLowerCase()),
    );
    if (!batch.rowMoveRecovery) {
      for (const folder of [...emptied].sort((a, b) => b.length - a.length)) {
        if (!folderPages.has(folder.toLowerCase())) ops.push({ op: 'rmdir', path: folder });
      }
    }

    let transactionOps = ops;
    if (batch.rowMoveRecovery) {
      const movingRows = rowMoveIds(batch.rowMoveRecovery);
      const movedFolders = new Set<string>();
      for (const rowId of movingRows) {
        const sourceFile = previous.get(rowId)?.file;
        const destinationFile = next.get(rowId)?.file;
        if (!sourceFile || !destinationFile)
          throw new WorkspaceWriteError(
            'row-move-unsupported',
            'A selected row has no canonical Markdown paths.',
            false,
          );
        movedFolders.add(`${stripExtension(sourceFile)}\0${stripExtension(destinationFile)}`);
      }
      if (movingRows.length === 0)
        throw new WorkspaceWriteError(
          'row-move-unsupported',
          'The row move has no selected rows.',
          false,
        );
      const optionalFolderMove = ops.filter(
        (op) => op.op === 'rename' && movedFolders.has(`${op.from}\0${op.to}`),
      );
      if (optionalFolderMove.some((op) => op.op !== 'rename' || op.optional !== true))
        throw new WorkspaceWriteError(
          'row-move-unsupported',
          'A row folder would need to move; only a leaf without attachments can be moved in this recovery slice.',
          false,
        );
      const recentWrite = ops.find((op) => op.op === 'write' && op.path === RECENT_PATH);
      if (recentWrite?.op === 'write') {
        const sameRecentState = (() => {
          try {
            const afterRecent = JSON.parse(recentWrite.text) as unknown;
            if (this.recentText === null) return isEmptyRecentMetadata(afterRecent);
            const beforeRecent = JSON.parse(this.recentText) as unknown;
            return stableJson(beforeRecent) === stableJson(afterRecent);
          } catch {
            return false;
          }
        })();
        if (!sameRecentState)
          throw new WorkspaceWriteError(
            'row-move-unsupported',
            'Recent metadata would change during this move and is outside the single-row recovery journal.',
            false,
          );
      }
      transactionOps = ops.filter((op) => {
        if (optionalFolderMove.includes(op)) return false;
        return !(op.op === 'write' && op.path === RECENT_PATH);
      });
    }
    const movingRows = batch.rowMoveRecovery ? rowMoveIds(batch.rowMoveRecovery) : [];
    if (batch.rowMoveRecovery && movingRows.length > 1) {
      const prepared = await this.prepareBatchRowMoveJournal(batch, transactionOps, previous, next);
      const journal = prepared.journal;
      // Keep watcher events buffered until all file edits, the registry update, and journal cleanup
      // have completed. A failed partial replay requires reopening before the live client can sync.
      this.saving++;
      try {
        const journalWrite = await this.writeBatchRowMoveJournal(journal, prepared.duplicateReceiptText);
        const journalText = journalWrite.journalText;
        const duplicateReceiptText = journalWrite.duplicateReceiptText;
        try {
          transactionOps = [
            { op: 'check', path: SIMPLE_ROW_MOVE_JOURNAL_PATH, expect: journalText },
            ...transactionOps.map((op) =>
              op.op === 'write' && op.path === REGISTRY_PATH
                ? { ...op, expect: journal.registryBefore }
                : op,
            ),
          ];
          transactionOps = this.guardBatchRowMoveMutations(journal, journalText, transactionOps, {
            rows: journal.rows.map((row) => ({ source: row.beforeText, destination: null })),
            references: journal.references.map((reference) => reference.beforeText),
            registry: journal.registryBefore,
          }, prepared.liveGuards, duplicateReceiptText);
          const registryIndex = transactionOps.findIndex(
            (op) => op.op === 'write' && op.path === REGISTRY_PATH,
          );
          const registryOperation = transactionOps[registryIndex];
          if (registryIndex < 0 || registryOperation?.op !== 'write')
            throw new WorkspaceWriteError('row-move-unsupported', 'The guarded workspace index update is missing.', false);
          const beforeRegistryOps = transactionOps.filter((_, index) => index !== registryIndex);
          await this.run(
            beforeRegistryOps,
            next,
            linkReferrers,
            guardedCheckPages,
            plannedSources,
            plannedLinkRetargets,
            replacedPendingRetargets,
            plannedFileRetargets,
            movingRows[0],
          );
          const beforeRegistryCurrent = await this.currentBatchRowMoveState(journal);
          if (!beforeRegistryCurrent || beforeRegistryCurrent.registry !== journal.registryBefore)
            throw new WorkspaceWriteError('row-move-recovery-conflict', 'The batch changed before the workspace index update.', false);
          const allRowsWritten = beforeRegistryCurrent.rows.every((row, index) =>
            !row.sourceExists && row.destinationExists && row.source === null && row.destination === journal.rows[index]!.afterText,
          );
          const allReferencesWritten = beforeRegistryCurrent.references.every((reference, index) =>
            reference.text === journal.references[index]!.afterText,
          );
          if (!allRowsWritten || !allReferencesWritten)
            throw new WorkspaceWriteError('row-move-recovery-conflict', 'The batch files are incomplete before the workspace index update.', false);
          const beforeRegistryScan = await this.bridge.scan();
          const inventory = await validateBatchRowMoveInventory(journal, beforeRegistryScan.files, beforeRegistryCurrent);
          if (!inventory.ok) throw new WorkspaceWriteError('row-move-recovery-conflict', inventory.error, false);
          const coverage = validateBatchRowMoveReferenceCoverage(journal, beforeRegistryScan.files);
          if (!coverage.ok) throw new WorkspaceWriteError('row-move-recovery-conflict', coverage.error, false);
          const registryGuards = [
            ...this.batchRowMoveMutationGuards(journal, journalText, {
              rows: beforeRegistryCurrent.rows.map((row) => ({ source: row.source, destination: row.destination })),
              references: beforeRegistryCurrent.references.map((reference) => reference.text),
              registry: beforeRegistryCurrent.registry,
            }, duplicateReceiptText),
            ...batchRowMoveLiveGuards(beforeRegistryScan.files, journal).map((guard) => ({
              path: guard.path,
              expect: guard.text,
            })),
          ];
          const registryResults = await this.bridge.apply([{ ...registryOperation, guards: registryGuards }]);
          const registryResult = registryResults[0];
          const registryFailure = registryResult && !registryResult.ok ? registryResult : undefined;
          if (registryResults.length !== 1 || !registryResult?.ok)
            throw new WorkspaceWriteError(
              registryFailure?.code === 'conflict' ? 'row-move-recovery-conflict' : 'row-move-recovery-required',
              registryFailure?.message ?? 'The workspace index update stopped before completion.',
              false,
            );
          await this.completeBatchRowMoveJournal(journal, journalText, duplicateReceiptText);
          this.registryText = registryOperation.text;
        } catch (error) {
          const unmoved = await this.isUnmovedBatchRowMove(journal, journalText);
          if (unmoved) await this.deleteBatchRowMoveJournal(journal, journalText, 'ready', duplicateReceiptText);
          else this.requiresRowMoveReopen = true;
          throw new WorkspaceWriteError(
            'row-move-recovery-required',
            unmoved
              ? `The row batch was stopped before any file moved: ${errorMessage(error)}`
              : `The row batch stopped partway through: ${errorMessage(error)} Its journal is saved; reopen the vault to recover safely.`,
            false,
          );
        }
      } finally {
        this.saving--;
        if (this.saving === 0 && this.held.length > 0) {
          const held = this.held;
          this.held = [];
          if (!this.requiresRowMoveReopen) this.onChanges(held);
        }
      }
    } else {
      const rowMoveJournal = batch.rowMoveRecovery
        ? await this.prepareSimpleRowMoveJournal(batch, transactionOps, previous, next)
        : null;
      let journalText: string | null = null;
      if (rowMoveJournal) journalText = await this.writeSimpleRowMoveJournal(rowMoveJournal);
      const reciprocalRowBatchJournal = batch.reciprocalRowBatchRecovery
        ? await this.prepareReciprocalRowBatchJournal(batch.reciprocalRowBatchRecovery.phase, transactionOps)
        : null;
      let reciprocalRowBatchJournalText: string | null = null;
      if (reciprocalRowBatchJournal)
        reciprocalRowBatchJournalText = await this.writeReciprocalRowBatchJournal(reciprocalRowBatchJournal);
      try {
        if (rowMoveJournal && journalText) {
          transactionOps = [
            { op: 'check', path: SIMPLE_ROW_MOVE_JOURNAL_PATH, expect: journalText },
            ...transactionOps.map((op) =>
              op.op === 'write' && op.path === REGISTRY_PATH
                ? { ...op, expect: rowMoveJournal.registryBefore }
                : op,
            ),
          ];
          transactionOps = this.guardSimpleRowMoveMutations(rowMoveJournal, journalText, transactionOps, {
            source: rowMoveJournal.beforeText,
            destination: null,
            registry: rowMoveJournal.registryBefore,
          });
        }
        if (reciprocalRowBatchJournal && reciprocalRowBatchJournalText) {
          const checks = transactionOps.filter((op) => op.op === 'check');
          transactionOps = [
            ...checks,
            ...reciprocalRowBatchOperations(reciprocalRowBatchJournal, reciprocalRowBatchJournalText),
          ];
        }
        await this.run(
          transactionOps,
          next,
          linkReferrers,
          guardedCheckPages,
          plannedSources,
          plannedLinkRetargets,
          replacedPendingRetargets,
          plannedFileRetargets,
          rowMoveJournal?.rowId,
          reciprocalRowBatchJournalText ?? undefined,
        );
        if (reciprocalRowBatchJournal && reciprocalRowBatchJournalText)
          await this.completeReciprocalRowBatchJournal(reciprocalRowBatchJournal, reciprocalRowBatchJournalText);
        if (rowMoveJournal && journalText) await this.completeSimpleRowMoveJournal(rowMoveJournal, journalText);
        if (batch.fileRetargets?.length && this.pendingResourceRename)
          await this.completePendingVaultResourceRename();
      } catch (error) {
        if (reciprocalRowBatchJournal && reciprocalRowBatchJournalText) {
          this.requiresReciprocalRowBatchReopen = true;
          throw new WorkspaceWriteError(
            'reciprocal-row-batch-recovery-required',
            'The reciprocal row batch stopped before it could be verified. Its recovery journal was preserved; reopen the vault before making more changes. ' + errorMessage(error),
            false,
          );
        }
        if (rowMoveJournal && journalText) {
          const unmoved = await this.isUnmovedSimpleRowMove(rowMoveJournal, journalText);
          if (unmoved) {
            await this.deleteSimpleRowMoveJournal(rowMoveJournal, journalText, 'ready');
          } else {
            this.requiresRowMoveReopen = true;
          }
          throw new WorkspaceWriteError(
            'row-move-recovery-required',
            unmoved
              ? `The row move was stopped before any file moved: ${errorMessage(error)}`
              : 'The row move stopped partway through. Its journal is saved; reopen the vault to recover safely.',
            false,
          );
        }
        throw error;
      }
    }
    for (const id of nonQuietMetaChanged) this.pendingDatabaseChildren.delete(id);
    for (const id of removed) this.pendingDatabaseChildren.delete(id);
    for (const id of noOpPendingRetargets) this.pendingLinkRetargets.delete(id);
    for (const id of noOpPendingFileRetargets) {
      this.pendingFileRetargets.delete(id);
      this.pendingFileRetargetBefore.delete(id);
    }
    this.lastState = state;
    this.registryText = registry.workspace;
    if (!batch.rowMoveRecovery) this.recentText = registry.recent;
    this.registryDirty = false;
  }

  private reciprocalRowBatchInterlockGuards(): VaultOpGuard[] {
    return [
      { path: SIMPLE_ROW_MOVE_JOURNAL_PATH, expect: null },
      { path: VAULT_RESOURCE_RENAME_JOURNAL_PATH, expect: null },
      { path: ROW_DUPLICATE_RECOVERY_PATH, expect: null },
    ];
  }

  private async prepareReciprocalRowBatchJournal(
    phase: ReciprocalRowBatchPhase,
    ops: VaultOp[],
  ): Promise<ReciprocalRowBatchJournal> {
    if (this.pendingResourceRename)
      throw new WorkspaceWriteError(
        'reciprocal-row-batch-conflict',
        'A vault resource rename is pending recovery. Reopen the vault before changing reciprocal rows.',
        false,
      );
    for (const path of [
      RECIPROCAL_ROW_BATCH_JOURNAL_PATH,
      SIMPLE_ROW_MOVE_JOURNAL_PATH,
      VAULT_RESOURCE_RENAME_JOURNAL_PATH,
      ROW_DUPLICATE_RECOVERY_PATH,
    ]) {
      const pending = await this.bridge.readText(path);
      if (pending !== null)
        throw new WorkspaceWriteError(
          'reciprocal-row-batch-conflict',
          'Another row or vault recovery journal is pending. Reopen the vault before changing reciprocal rows.',
          false,
        );
    }

    const initial = new Map<string, string | null>();
    const current = new Map<string, string | null>();
    const guardsByPath = new Map<string, string | null>();
    const mutations: ReciprocalRowBatchMutation[] = [];
    const safeWritePath = (path: string) =>
      path === REGISTRY_PATH || path === RECENT_PATH ||
      /^\.morrow\/history\/[A-Za-z0-9_-]{1,64}\.json$/i.test(path) || isPageFile(path);
    const ensureCurrent = async (path: string): Promise<string | null> => {
      if (current.has(path)) return current.get(path)!;
      const text = await this.bridge.readText(path);
      initial.set(path, text);
      current.set(path, text);
      return text;
    };

    for (const op of ops) {
      if (op.op === 'check') {
        const previous = guardsByPath.get(op.path);
        if (previous !== undefined && previous !== op.expect)
          throw new WorkspaceWriteError(
            'reciprocal-row-batch-unsupported',
            'The reciprocal row batch contains conflicting preflight guards.',
            false,
          );
        guardsByPath.set(op.path, op.expect);
        continue;
      }
      if (op.op === 'rmdir') continue;
      if (op.op === 'remove' || op.op === 'delete')
        throw new WorkspaceWriteError(
          'reciprocal-row-batch-unsupported',
          'This reciprocal row operation includes a destructive file action outside its recovery journal.',
          false,
        );
      if (op.op === 'rename') {
        if (op.optional) {
          if (!(await this.bridge.exists(op.from))) continue;
          throw new WorkspaceWriteError(
            'reciprocal-row-batch-unsupported',
            'This reciprocal row operation would move a page folder with separate files; those files must be moved first.',
            false,
          );
        }
        if (!isPageFile(op.from) || !isPageFile(op.to))
          throw new WorkspaceWriteError(
            'reciprocal-row-batch-unsupported',
            'This reciprocal row operation includes a folder move outside its recovery journal.',
            false,
          );
        const before = await ensureCurrent(op.from);
        const destination = await ensureCurrent(op.to);
        if (before === null || destination !== null)
          throw new WorkspaceWriteError(
            'save-conflict',
            'A row file changed or its destination is occupied. No reciprocal row files were changed.',
            false,
            true,
          );
        mutations.push({ kind: 'rename', from: op.from, to: op.to, before });
        current.set(op.from, null);
        current.set(op.to, before);
        continue;
      }
      if (op.op === 'write') {
        if (!safeWritePath(op.path))
          throw new WorkspaceWriteError(
            'reciprocal-row-batch-unsupported',
            'This reciprocal row operation includes a file outside its recovery journal.',
            false,
          );
        const before = await ensureCurrent(op.path);
        if (op.expect !== undefined && op.expect !== before)
          throw new WorkspaceWriteError(
            'save-conflict',
            'A reciprocal row file changed on disk. No reciprocal row files were changed.',
            false,
            true,
          );
        if (before === op.text) continue;
        mutations.push({ kind: 'write', path: op.path, before, after: op.text, ...(op.id ? { id: op.id } : {}) });
        current.set(op.path, op.text);
      }
    }

    if (mutations.length === 0)
      throw new WorkspaceWriteError(
        'reciprocal-row-batch-unsupported',
        'The reciprocal row batch has no recoverable file changes.',
        false,
      );

    const guards: Array<{ path: string; text: string | null }> = [];
    for (const [path, text] of guardsByPath) {
      if (initial.has(path)) {
        if (initial.get(path) !== text)
          throw new WorkspaceWriteError(
            'save-conflict',
            'A reciprocal row file changed after it was prepared. No reciprocal row files were changed.',
            false,
            true,
          );
        continue;
      }
      guards.push({ path, text });
    }

    const journal: ReciprocalRowBatchJournal = {
      version: 1,
      id: this.newId(),
      phase,
      initial: Object.fromEntries(initial),
      mutations,
      guards,
    };
    const serialized = serializeReciprocalRowBatchJournal(journal);
    if (!serialized.ok)
      throw new WorkspaceWriteError('reciprocal-row-batch-too-large', serialized.error, false, true);
    const validated = parseReciprocalRowBatchJournal(serialized.value);
    if (!validated.ok)
      throw new WorkspaceWriteError(
        'reciprocal-row-batch-unsupported',
        `The reciprocal row operation exceeds the recovery journal's supported envelope. No files were changed. ${validated.error}`,
        false,
        true,
      );
    return journal;
  }

  private async writeReciprocalRowBatchJournal(journal: ReciprocalRowBatchJournal): Promise<string> {
    const serialized = serializeReciprocalRowBatchJournal(journal);
    if (!serialized.ok)
      throw new WorkspaceWriteError('reciprocal-row-batch-too-large', serialized.error, false, true);
    const validated = parseReciprocalRowBatchJournal(serialized.value);
    if (!validated.ok)
      throw new WorkspaceWriteError(
        'reciprocal-row-batch-unsupported',
        `The reciprocal row operation exceeds the recovery journal's supported envelope. No files were changed. ${validated.error}`,
        false,
        true,
      );
    const existing = await this.bridge.readText(RECIPROCAL_ROW_BATCH_JOURNAL_PATH);
    if (existing !== null)
      throw new WorkspaceWriteError(
        'reciprocal-row-batch-journal-conflict',
        'An earlier reciprocal row batch must be recovered before another one can start.',
        false,
      );
    const results = await this.bridge.apply([
      {
        op: 'write',
        path: RECIPROCAL_ROW_BATCH_JOURNAL_PATH,
        text: serialized.value,
        expect: null,
        guards: [
          ...reciprocalRowBatchJournalWriteGuards(journal, null),
          ...this.reciprocalRowBatchInterlockGuards(),
        ],
      },
    ]);
    const result = results[0];
    let journalCasRefusal = results.length === 1 && result?.ok === false && result.code === 'conflict';
    if (journalCasRefusal) {
      for (const path of [
        RECIPROCAL_ROW_BATCH_JOURNAL_PATH,
        SIMPLE_ROW_MOVE_JOURNAL_PATH,
        VAULT_RESOURCE_RENAME_JOURNAL_PATH,
        ROW_DUPLICATE_RECOVERY_PATH,
      ]) {
        try {
          if ((await this.bridge.readText(path)) !== null) {
            journalCasRefusal = false;
            break;
          }
        } catch {
          journalCasRefusal = false;
          break;
        }
      }
    }
    if (results.length !== 1 || !result?.ok)
      throw new WorkspaceWriteError(
        journalCasRefusal ? 'reciprocal-row-batch-journal-conflict' : 'reciprocal-row-batch-journal-failed',
        journalCasRefusal
          ? 'A guarded file changed before the reciprocal row journal was written. No row files were changed.'
          : 'The reciprocal row recovery journal could not be confirmed, so the batch needs recovery.',
        false,
        journalCasRefusal,
      );
    return serialized.value;
  }

  private async completeReciprocalRowBatchJournal(
    journal: ReciprocalRowBatchJournal,
    journalText: string,
  ): Promise<void> {
    const currentText = await this.bridge.readText(RECIPROCAL_ROW_BATCH_JOURNAL_PATH);
    if (currentText !== journalText)
      throw new WorkspaceWriteError(
        'reciprocal-row-batch-journal-conflict',
        'The reciprocal row recovery journal changed before completion; it was preserved.',
        false,
      );
    const final = reciprocalRowBatchFinalFileState(journal);
    for (const [path, expected] of Object.entries(final)) {
      if ((await this.bridge.readText(path)) !== expected)
        throw new WorkspaceWriteError(
          'reciprocal-row-batch-verify-failed',
          'The reciprocal row files do not match the completed batch; the recovery journal was preserved.',
          false,
        );
    }
    for (const guard of journal.guards) {
      if ((await this.bridge.readText(guard.path)) !== guard.text)
        throw new WorkspaceWriteError(
          'reciprocal-row-batch-verify-conflict',
          'A guarded file changed before the reciprocal row batch completed; the journal was preserved.',
          false,
        );
    }
    const guards = [
      ...reciprocalRowBatchJournalWriteGuards(journal, journalText, final),
      ...this.reciprocalRowBatchInterlockGuards(),
    ];
    const operations: VaultOp[] = [
      ...guards.map((guard) => ({ op: 'check' as const, path: guard.path, expect: guard.expect })),
      { op: 'delete', path: RECIPROCAL_ROW_BATCH_JOURNAL_PATH, guards },
    ];
    const results = await this.bridge.apply(operations);
    if (results.length !== operations.length || results.some((result) => !result.ok))
      throw new WorkspaceWriteError(
        'reciprocal-row-batch-recovery-required',
        'The reciprocal row batch is complete but its journal could not be cleared. Reopen the vault to finish recovery.',
        false,
      );
  }

  private async recoverPendingReciprocalRowBatch(): Promise<void> {
    const text = await this.bridge.readText(RECIPROCAL_ROW_BATCH_JOURNAL_PATH);
    if (text === null) return;
    const decoded = parseReciprocalRowBatchJournal(text);
    if (!decoded.ok)
      throw new WorkspaceWriteError('reciprocal-row-batch-journal-invalid', decoded.error, false);
    const journal = decoded.value;
    for (const path of [
      SIMPLE_ROW_MOVE_JOURNAL_PATH,
      VAULT_RESOURCE_RENAME_JOURNAL_PATH,
      ROW_DUPLICATE_RECOVERY_PATH,
    ]) {
      const other = await this.bridge.readText(path);
      if (other !== null)
        throw new WorkspaceWriteError(
          'reciprocal-row-batch-recovery-conflict',
          'Another row or vault recovery journal is also pending. No file was changed; resolve the other recovery first.',
          false,
        );
    }
    for (const guard of journal.guards) {
      if ((await this.bridge.readText(guard.path)) !== guard.text)
        throw new WorkspaceWriteError(
          'reciprocal-row-batch-recovery-conflict',
          'A guarded file changed while reciprocal row recovery was pending. Its bytes and the journal were preserved.',
          false,
        );
    }
    const current = new Map<string, string | null>();
    for (const path of Object.keys(journal.initial)) current.set(path, await this.bridge.readText(path));
    const prefix = reciprocalRowBatchPrefix(journal, current);
    if (prefix === null)
      throw new WorkspaceWriteError(
        'reciprocal-row-batch-recovery-conflict',
        'The current row files do not match a safe point in the reciprocal batch. Their bytes and the journal were preserved.',
        false,
      );
    if (prefix < journal.mutations.length) {
    const operations = reciprocalRowBatchOperations(journal, text, prefix).map((operation) => {
      if (operation.op !== 'write' && operation.op !== 'rename') return operation;
      return { ...operation, guards: [...(operation.guards ?? []), ...this.reciprocalRowBatchInterlockGuards()] };
    });
      const results = await this.bridge.apply(operations);
      if (results.length !== operations.length || results.some((result) => !result.ok))
        throw new WorkspaceWriteError(
          'reciprocal-row-batch-recovery-interrupted',
          'Reciprocal row recovery was interrupted. Its journal remains for a safe retry.',
          false,
        );
    }
    await this.completeReciprocalRowBatchJournal(journal, text);
  }

  private async prepareSimpleRowMoveJournal(
    batch: WriteBatch,
    ops: VaultOp[],
    previous: Map<PageId, Placement>,
    next: Map<PageId, Placement>,
  ): Promise<SimpleRowMoveJournal> {
    const intent = batch.rowMoveRecovery!;
    const rowId = intent.rowId ?? intent.rowIds?.[0];
    if (!rowId)
      throw new WorkspaceWriteError('row-move-unsupported', 'The row move has no row identity.', false);
    const changedIds = new Set(batch.pages.map((page) => page.id));
    const previousState = this.lastState;
    const onlyOrderChanged = (before: PageMeta, after: PageMeta): boolean => {
      const { order: _beforeOrder, ...beforeFields } = before;
      const { order: _afterOrder, ...afterFields } = after;
      return (
        stableJson(beforeFields) === stableJson(afterFields) &&
        Number.isFinite(before.order) &&
        Number.isFinite(after.order)
      );
    };
    const allowedOrderChanges = batch.pages.every((page) => {
      if (page.id === rowId) return true;
      const before = previousState?.pages[page.id];
      const placement = previous.get(page.id);
      const isSibling =
        page.parentId === intent.sourceDatabaseId || page.parentId === intent.destinationDatabaseId;
      const databasePath =
        page.parentId === intent.sourceDatabaseId
          ? this.layout.get(intent.sourceDatabaseId)?.file
          : this.layout.get(intent.destinationDatabaseId)?.file;
      return (
        !!before &&
        !!placement?.file &&
        !!databasePath &&
        isSibling &&
        onlyOrderChanged(before, page) &&
        placement.file.startsWith(`${stripExtension(databasePath)}/`) &&
        !placement.file.slice(stripExtension(databasePath).length + 1).includes('/')
      );
    });
    if (
      !changedIds.has(rowId) ||
      !allowedOrderChanges ||
      batch.docs.length !== 0 ||
      batch.removed.length !== 0 ||
      (batch.snapshots?.length ?? 0) !== 0
    )
      throw new WorkspaceWriteError(
        'row-move-unsupported',
        'Only one unchanged Markdown row can use this recovery journal.',
        false,
      );

    const source = previous.get(rowId);
    const destination = next.get(rowId);
    const sourceDatabasePath = this.layout.get(intent.sourceDatabaseId)?.file;
    const destinationDatabasePath = this.layout.get(intent.destinationDatabaseId)?.file;
    const row = batch.state?.pages[rowId];
    if (
      !source?.file ||
      !destination?.file ||
      source.file === destination.file ||
      !sourceDatabasePath ||
      !destinationDatabasePath ||
      !source.file.toLocaleLowerCase().endsWith('.md') ||
      !destination.file.toLocaleLowerCase().endsWith('.md') ||
      row?.parentId !== intent.destinationDatabaseId
    )
      throw new WorkspaceWriteError(
        'row-move-unsupported',
        'This row move is outside the supported Markdown leaf case.',
        false,
      );

    const beforeText = this.texts.get(rowId);
    const sourceOnDisk = await this.bridge.readText(source.file);
    const destinationOnDisk = await this.bridge.readText(destination.file);
    if (beforeText === undefined || sourceOnDisk !== beforeText || destinationOnDisk !== null)
      throw new WorkspaceWriteError(
        'save-conflict',
        'The row file changed or the destination already exists. No row files were moved.',
        false,
      );

    const sourceFolder = stripExtension(source.file);
    const destinationFolder = stripExtension(destination.file);
    const [sourceChildren, destinationFolderExists] = await Promise.all([
      this.bridge.listFiles(sourceFolder),
      this.bridge.exists(destinationFolder),
    ]);
    if (sourceChildren.length > 0 || destinationFolderExists)
      throw new WorkspaceWriteError(
        'row-move-unsupported',
        'Rows with child files or an occupied destination folder are not supported by this move.',
        false,
      );

    const renames = ops.filter((op) => op.op === 'rename');
    const writes = ops.filter((op) => op.op === 'write');
    const checks = ops.filter((op) => op.op === 'check');
    const rowWrite = writes.find(
      (op): op is Extract<VaultOp, { op: 'write' }> =>
        op.op === 'write' && op.id === rowId && op.path === destination.file,
    );
    const registryWrite = writes.find(
      (op): op is Extract<VaultOp, { op: 'write' }> => op.op === 'write' && op.path === REGISTRY_PATH,
    );
    if (
      renames.length !== 1 ||
      renames[0]?.op !== 'rename' ||
      renames[0].from !== source.file ||
      renames[0].to !== destination.file ||
      renames[0].optional === true ||
      writes.length !== (rowWrite ? 2 : 1) ||
      (rowWrite && (rowWrite.expect !== beforeText || rowWrite.text === beforeText)) ||
      registryWrite?.op !== 'write' ||
      typeof registryWrite.text !== 'string' ||
      ops.some((op) => !['check', 'rename', 'write'].includes(op.op))
    )
      throw new WorkspaceWriteError(
        'row-move-unsupported',
        'This transfer needs extra file operations and is not supported by the single-row recovery slice.',
        false,
      );

    const checkByPath = new Map(
      checks.flatMap((op) => (op.op === 'check' ? [[op.path, op.expect] as const] : [])),
    );
    const rowCheck = checkByPath.get(source.file);
    const destinationCheck = checkByPath.get(destination.file);
    if (rowCheck !== beforeText || destinationCheck !== null)
      throw new WorkspaceWriteError(
        'row-move-unsupported',
        'The row move is missing an origin or destination safety check.',
        false,
      );

    for (const databaseId of [intent.sourceDatabaseId, intent.destinationDatabaseId]) {
      const placement = this.layout.get(databaseId);
      const expected = this.texts.get(databaseId);
      if (!placement?.file || expected === undefined || checkByPath.get(placement.file) !== expected)
        throw new WorkspaceWriteError(
          'row-move-unsupported',
          'Both database files must be readable and guarded before moving a row.',
          false,
        );
    }

    const registryBefore = await this.bridge.readText(REGISTRY_PATH);
    if (registryBefore !== this.registryText)
      throw new WorkspaceWriteError(
        'save-conflict',
        'The workspace index changed before the row move.',
        false,
      );
    if ((await this.bridge.readText(RECENT_PATH)) !== this.recentText)
      throw new WorkspaceWriteError(
        'save-conflict',
        'Recent workspace metadata changed before the row move.',
        false,
      );

    const guards = checks
      .filter(
        (op) =>
          op.op === 'check' &&
          op.path !== source.file &&
          op.path !== destination.file &&
          op.path !== REGISTRY_PATH &&
          op.path !== sourceDatabasePath &&
          op.path !== destinationDatabasePath,
      )
      .map((op) => ({ path: op.path, text: op.expect }));
    const sourceDatabaseText = checkByPath.get(sourceDatabasePath);
    const destinationDatabaseText = checkByPath.get(destinationDatabasePath);
    if (typeof sourceDatabaseText !== 'string' || typeof destinationDatabaseText !== 'string')
      throw new WorkspaceWriteError(
        'row-move-unsupported',
        'Both database files must be readable and guarded before moving a row.',
        false,
      );
    const journal: SimpleRowMoveJournal = {
      version: 1,
      id: this.newId(),
      rowId,
      sourceDatabaseId: intent.sourceDatabaseId,
      destinationDatabaseId: intent.destinationDatabaseId,
      sourceDatabasePath,
      destinationDatabasePath,
      sourceDatabaseText,
      destinationDatabaseText,
      mappings: intent.mappings,
      sourcePath: source.file,
      destinationPath: destination.file,
      beforeText,
      afterText: rowWrite?.text ?? beforeText,
      registryBefore,
      registryAfter: registryWrite.text,
      guards,
    };
    const identity = validateSimpleRowMoveJournalIdentity(journal, registryBefore);
    if (!identity.ok || identity.value !== 'before')
      throw new WorkspaceWriteError(
        'row-move-unsupported',
        identity.ok ? 'The workspace identity map is already on the destination side.' : identity.error,
        false,
      );
    for (const databasePath of [sourceDatabasePath, destinationDatabasePath]) {
      const text = checkByPath.get(databasePath);
      const parsed = typeof text === 'string' ? readPageText(text) : null;
      if (!parsed || parsed.kind !== 'database' || !parsed.database)
        throw new WorkspaceWriteError(
          'row-move-unsupported',
          'The source and destination paths must both contain readable database notes.',
          false,
        );
    }
    const expectedAfter = expectedSimpleRowMoveAfterText(journal);
    if (!expectedAfter.ok || expectedAfter.value !== journal.afterText)
      throw new WorkspaceWriteError(
        'row-move-unsupported',
        expectedAfter.ok
          ? 'The destination Markdown does not match the guarded, representable property mapping.'
          : expectedAfter.error,
        false,
      );
    const serialized = serializeSimpleRowMoveJournal(journal);
    if (!serialized.ok) throw new WorkspaceWriteError('row-move-too-large', serialized.error, false);
    return journal;
  }

  private async prepareBatchRowMoveJournal(
    batch: WriteBatch,
    ops: VaultOp[],
    previous: Map<PageId, Placement>,
    next: Map<PageId, Placement>,
  ): Promise<PreparedBatchRowMove> {
    const intent = batch.rowMoveRecovery!;
    const duplicateReceiptText = await this.bridge.readText(ROW_DUPLICATE_RECOVERY_PATH);
    if (duplicateReceiptText !== null)
      throw new WorkspaceWriteError(
        'save-conflict',
        'A sequenced row duplication is awaiting recovery. Reopen the vault before transferring rows; no files were changed.',
        false,
        true,
      );
    const rowIds = rowMoveIds(intent);
    const selected = new Set(rowIds);
    if (rowIds.length < 2 || rowIds.length > MAX_BATCH_ROW_MOVE_ROWS || selected.size !== rowIds.length)
      throw new WorkspaceWriteError('row-move-unsupported', 'The selected row batch exceeds its safe limit.', false);

    const previousState = this.lastState;
    const onlyOrderChanged = (before: PageMeta, after: PageMeta): boolean => {
      const { order: _beforeOrder, ...beforeFields } = before;
      const { order: _afterOrder, ...afterFields } = after;
      return stableJson(beforeFields) === stableJson(afterFields) &&
        Number.isFinite(before.order) && Number.isFinite(after.order);
    };
    const changedIds = new Set(batch.pages.map((page) => page.id));
    const allowedChanges = batch.pages.every((page) => {
      if (selected.has(page.id)) return true;
      const before = previousState?.pages[page.id];
      const placement = previous.get(page.id);
      const isSibling =
        page.parentId === intent.sourceDatabaseId || page.parentId === intent.destinationDatabaseId;
      const databasePath = page.parentId === intent.sourceDatabaseId
        ? this.layout.get(intent.sourceDatabaseId)?.file
        : page.parentId === intent.destinationDatabaseId
          ? this.layout.get(intent.destinationDatabaseId)?.file
          : null;
      return !!before && !!placement?.file && !!databasePath && isSibling && onlyOrderChanged(before, page) &&
        placement.file.startsWith(`${stripExtension(databasePath)}/`) &&
        !placement.file.slice(stripExtension(databasePath).length + 1).includes('/');
    });
    if (
      rowIds.some((id) => !changedIds.has(id)) ||
      !allowedChanges ||
      batch.docs.length !== 0 ||
      batch.removed.length !== 0 ||
      (batch.snapshots?.length ?? 0) !== 0
    )
      throw new WorkspaceWriteError(
        'row-move-unsupported',
        'Only selected rows and source/destination sibling order can change during a batch transfer.',
        false,
      );

    const sourceDatabasePath = this.layout.get(intent.sourceDatabaseId)?.file;
    const destinationDatabasePath = this.layout.get(intent.destinationDatabaseId)?.file;
    if (!sourceDatabasePath || !destinationDatabasePath)
      throw new WorkspaceWriteError('row-move-unsupported', 'Both database notes must have Markdown files.', false);

    const rowFiles: Array<{ rowId: PageId; sourcePath: string; destinationPath: string; beforeText: string; afterText: string }> = [];
    for (const rowId of rowIds) {
      const source = previous.get(rowId);
      const destination = next.get(rowId);
      const row = batch.state?.pages[rowId];
      if (
        !source?.file ||
        !destination?.file ||
        source.file === destination.file ||
        !source.file.toLocaleLowerCase().endsWith('.md') ||
        !destination.file.toLocaleLowerCase().endsWith('.md') ||
        dirname(source.file) !== stripExtension(sourceDatabasePath) ||
        dirname(destination.file) !== stripExtension(destinationDatabasePath) ||
        basename(source.file) !== basename(destination.file) ||
        row?.parentId !== intent.destinationDatabaseId
      )
        throw new WorkspaceWriteError(
          'row-move-unsupported',
          'Every row must remain a direct Markdown leaf with its existing filename.',
          false,
        );

      const beforeText = this.texts.get(rowId);
      const [sourceOnDisk, destinationOnDisk, sourceChildren, destinationFolderExists] = await Promise.all([
        this.bridge.readText(source.file),
        this.bridge.readText(destination.file),
        this.bridge.listFiles(stripExtension(source.file)),
        this.bridge.exists(stripExtension(destination.file)),
      ]);
      if (beforeText === undefined || sourceOnDisk !== beforeText || destinationOnDisk !== null)
        throw new WorkspaceWriteError(
          'save-conflict',
          'A selected row changed or a destination already exists. No row files were moved.',
          false,
        );
      if (sourceChildren.length > 0 || destinationFolderExists)
        throw new WorkspaceWriteError(
          'row-move-unsupported',
          'Rows with child files or occupied destination folders cannot be transferred in this batch.',
          false,
        );
      rowFiles.push({
        rowId,
        sourcePath: source.file,
        destinationPath: destination.file,
        beforeText,
        afterText: beforeText,
      });
    }

    const checks = ops.filter((op) => op.op === 'check');
    const writes = ops.filter((op) => op.op === 'write');
    const renames = ops.filter((op) => op.op === 'rename');
    const checkByPath = new Map(checks.flatMap((op) => op.op === 'check' ? [[op.path, op.expect] as const] : []));
    const expectedRenames = new Set(rowFiles.map((row) => `${row.sourcePath}\0${row.destinationPath}`));
    const rowRenames = renames.filter((op) => op.op === 'rename' && expectedRenames.has(`${op.from}\0${op.to}`));
    if (
      rowRenames.length !== rowFiles.length ||
      renames.length !== rowFiles.length ||
      rowRenames.some((op) => op.op !== 'rename' || op.optional === true) ||
      ops.some((op) => !['check', 'rename', 'write'].includes(op.op))
    )
      throw new WorkspaceWriteError(
        'row-move-unsupported',
        'The batch requires extra filesystem operations outside the recoverable transfer.',
        false,
      );

    const registryWrite = writes.find(
      (op): op is Extract<VaultOp, { op: 'write' }> => op.op === 'write' && op.path === REGISTRY_PATH,
    );
    if (!registryWrite || writes.filter((op) => op.op === 'write' && op.path === REGISTRY_PATH).length !== 1)
      throw new WorkspaceWriteError('row-move-unsupported', 'The batch has no single guarded workspace index update.', false);

    const rowPaths = new Set(rowFiles.flatMap((row) => [row.sourcePath, row.destinationPath]));
    for (const row of rowFiles) {
      if (checkByPath.get(row.sourcePath) !== row.beforeText || checkByPath.get(row.destinationPath) !== null)
        throw new WorkspaceWriteError('row-move-unsupported', 'A row is missing its source or destination safety check.', false);
    }
    for (const databaseId of [intent.sourceDatabaseId, intent.destinationDatabaseId]) {
      const placement = this.layout.get(databaseId);
      const expected = this.texts.get(databaseId);
      if (!placement?.file || expected === undefined || checkByPath.get(placement.file) !== expected)
        throw new WorkspaceWriteError('row-move-unsupported', 'Both databases must be guarded before transfer.', false);
    }

    const references: BatchRowMoveJournal['references'] = [];
    const referencePaths = new Set<string>();
    for (const op of writes) {
      if (op.op !== 'write' || op.path === REGISTRY_PATH) continue;
      if (rowPaths.has(op.path)) {
        const row = rowFiles.find((entry) => entry.destinationPath === op.path);
        if (!row || op.id !== row.rowId || op.expect !== row.beforeText || op.text === row.beforeText)
          throw new WorkspaceWriteError('row-move-unsupported', 'A moved row write does not match its source bytes.', false);
        row.afterText = op.text;
        continue;
      }
      if (!op.id || selected.has(op.id) || referencePaths.has(op.path))
        throw new WorkspaceWriteError('row-move-unsupported', 'A link retarget write has no unique page identity.', false);
      const beforeText = this.texts.get(op.id);
      const sourcePath = previous.get(op.id)?.file;
      if (!sourcePath || sourcePath !== op.path || next.get(op.id)?.file !== sourcePath || beforeText === undefined || op.expect !== beforeText)
        throw new WorkspaceWriteError('row-move-unsupported', 'A link referrer changed or moved during the batch transfer.', false);
      if (checkByPath.get(sourcePath) !== beforeText)
        throw new WorkspaceWriteError('row-move-unsupported', 'A link referrer is missing its external-change guard.', false);
      referencePaths.add(sourcePath);
      references.push({ pageId: op.id, path: sourcePath, beforeText, afterText: op.text });
    }
    if (references.length > 512)
      throw new WorkspaceWriteError('row-move-too-large', 'Too many link referrers can be safely retargeted in one batch.', false);
    for (const write of writes) {
      if (write.op !== 'write') continue;
      if (
        write.path !== REGISTRY_PATH &&
        !rowFiles.some((row) => row.destinationPath === write.path) &&
        !references.some((reference) => reference.path === write.path)
      )
        throw new WorkspaceWriteError('row-move-unsupported', 'The batch would write an unrelated file.', false);
    }

    const registryBefore = await this.bridge.readText(REGISTRY_PATH);
    if (registryBefore === null || registryBefore !== this.registryText)
      throw new WorkspaceWriteError('save-conflict', 'The workspace index changed before the batch transfer.', false);
    if ((await this.bridge.readText(RECENT_PATH)) !== this.recentText)
      throw new WorkspaceWriteError('save-conflict', 'Recent workspace metadata changed before the batch transfer.', false);
    const sourceDatabaseText = checkByPath.get(sourceDatabasePath);
    const destinationDatabaseText = checkByPath.get(destinationDatabasePath);
    if (typeof sourceDatabaseText !== 'string' || typeof destinationDatabaseText !== 'string')
      throw new WorkspaceWriteError('row-move-unsupported', 'Both database files must be readable and guarded.', false);
    for (const text of [sourceDatabaseText, destinationDatabaseText]) {
      const parsed = readPageText(text);
      if (parsed.kind !== 'database' || !parsed.database)
        throw new WorkspaceWriteError('row-move-unsupported', 'Both database files must contain readable schemas.', false);
    }

    const scan = await this.bridge.scan();
    const [freshRegistry, freshRecent] = await Promise.all([
      this.bridge.readText(REGISTRY_PATH),
      this.bridge.readText(RECENT_PATH),
    ]);
    if (freshRegistry !== registryBefore || freshRecent !== this.recentText)
      throw new WorkspaceWriteError('save-conflict', 'Workspace metadata changed during the batch link scan.', false);
    const scannedMarkdown = new Map(
      scan.files
        .filter((file) => file.path.toLocaleLowerCase().endsWith('.md'))
        .map((file) => [file.path, file.text]),
    );
    const idByPath = new Map(
      [...this.layout].flatMap(([id, placement]) => placement.file ? [[placement.file, id] as const] : []),
    );
    for (const file of scannedMarkdown.keys()) {
      const id = idByPath.get(file);
      if (!id || this.texts.get(id) !== scannedMarkdown.get(file))
        throw new WorkspaceWriteError(
          'save-conflict',
          `“${file}” changed or appeared outside Morrow during the batch link scan. No files were changed.`,
          false,
        );
    }
    for (const [id, placement] of this.layout) {
      if (
        placement.file?.toLocaleLowerCase().endsWith('.md') &&
        this.texts.has(id) &&
        !scannedMarkdown.has(placement.file)
      )
        throw new WorkspaceWriteError(
          'save-conflict',
          `“${placement.file}” disappeared outside Morrow during the batch link scan. No files were changed.`,
          false,
        );
    }
    for (const row of rowFiles) {
      if (scannedMarkdown.get(row.sourcePath) !== row.beforeText || scannedMarkdown.has(row.destinationPath))
        throw new WorkspaceWriteError('save-conflict', 'A selected row changed during the batch link scan.', false);
    }
    const inventory = await createBatchRowMoveInventory(
      scan.files,
      new Set([...rowFiles.map((row) => row.sourcePath), sourceDatabasePath, destinationDatabasePath]),
    );
    if (!inventory.ok) throw new WorkspaceWriteError('row-move-too-large', inventory.error, false);

    const rowTitles = new Map<PageId, string>();
    for (const row of rowFiles) {
      const page = batch.state?.pages[row.rowId];
      if (!page) throw new WorkspaceWriteError('row-move-unsupported', 'A selected row has no preview title.', false);
      rowTitles.set(row.rowId, displayTitle(page));
    }
    const discovered = discoverBatchRowMoveReferences(scan.files, registryBefore, rowFiles, rowTitles);
    if (!discovered.ok)
      throw new WorkspaceWriteError('row-move-unsupported', discovered.error, false);
    const discoveredByPath = new Map(discovered.value.map((reference) => [reference.path, reference]));
    if (
      discoveredByPath.size !== references.length ||
      references.some((reference) => {
        const found = discoveredByPath.get(reference.path);
        return !found || found.pageId !== reference.pageId || found.beforeText !== reference.beforeText ||
          readPageText(found.afterText).body !== readPageText(reference.afterText).body;
      })
    )
      throw new WorkspaceWriteError(
        'row-move-unsupported',
        'The fresh Markdown scan found link paths that the staged batch cannot retarget exactly. No files were changed.',
        false,
      );
    const guards = checks
      .filter((op) => op.op === 'check')
      .filter((op) =>
        !rowPaths.has(op.path) &&
        !referencePaths.has(op.path) &&
        op.path !== REGISTRY_PATH &&
        op.path !== sourceDatabasePath &&
        op.path !== destinationDatabasePath,
      )
      .map((op) => ({ path: op.path, text: op.expect }));
    const journal: BatchRowMoveJournal = {
      version: 2,
      id: this.newId(),
      sourceDatabaseId: intent.sourceDatabaseId,
      destinationDatabaseId: intent.destinationDatabaseId,
      sourceDatabasePath,
      destinationDatabasePath,
      sourceDatabaseText,
      destinationDatabaseText,
      mappings: intent.mappings,
      rows: rowFiles,
      references,
      inventory: inventory.value,
      registryBefore,
      registryAfter: registryWrite.text,
      guards,
    };
    const identity = validateBatchRowMoveJournalIdentity(journal, registryBefore);
    if (!identity.ok || identity.value !== 'before')
      throw new WorkspaceWriteError('row-move-unsupported', identity.ok ? 'The workspace index is already moved.' : identity.error, false);
    if (batchRowMoveJournalByteLength(journal) > 2_000_000)
      throw new WorkspaceWriteError('row-move-too-large', 'This row batch is too large for the bounded recovery journal.', false);
    const expected = expectedBatchRowMoveTexts(journal);
    if (
      !expected.ok ||
      expected.value.rows.some((text, index) => text !== journal.rows[index]?.afterText) ||
      expected.value.references.some((text, index) => text !== journal.references[index]?.afterText)
    )
      throw new WorkspaceWriteError(
        'row-move-unsupported',
        expected.ok ? 'A row or link retarget does not match its guarded, representable mapping.' : expected.error,
        false,
      );
    const serialized = serializeBatchRowMoveJournal(journal);
    if (!serialized.ok) throw new WorkspaceWriteError('row-move-too-large', serialized.error, false);
    const liveGuards = batchRowMoveLiveGuards(scan.files, journal);
    const firstMutationGuards = this.batchRowMoveMutationGuards(journal, serialized.value, {
      rows: rowFiles.map((row) => ({ source: row.beforeText, destination: null })),
      references: references.map((reference) => reference.beforeText),
      registry: registryBefore,
    }, duplicateReceiptText);
    const guardBytesPerRename = batchRowMoveGuardPayloadBytes([
      ...firstMutationGuards,
      ...liveGuards.map((guard) => ({ path: guard.path, expect: guard.text })),
    ]);
    const guardBudget = validateBatchRowMoveGuardBudget(guardBytesPerRename, rowFiles.length);
    if (!guardBudget.ok)
      throw new WorkspaceWriteError('row-move-too-large', guardBudget.error, false);
    return {
      journal,
      liveGuards,
      duplicateReceiptText,
    };
  }

  private async writeSimpleRowMoveJournal(journal: SimpleRowMoveJournal): Promise<string> {
    const serialized = serializeSimpleRowMoveJournal(journal);
    if (!serialized.ok) throw new WorkspaceWriteError('row-move-too-large', serialized.error, false);
    const existing = await this.bridge.readText(SIMPLE_ROW_MOVE_JOURNAL_PATH);
    if (existing !== null)
      throw new WorkspaceWriteError(
        'row-move-recovery-required',
        'An earlier row move journal must be recovered before another move can start.',
        false,
      );
    const [result] = await this.bridge.apply([
      {
        op: 'write',
        path: SIMPLE_ROW_MOVE_JOURNAL_PATH,
        text: serialized.value,
        expect: null,
        guards: this.simpleRowMoveMutationGuards(
          journal,
          null,
          journal.beforeText,
          null,
          journal.registryBefore,
        ),
      },
    ]);
    if (!result || !result.ok)
      throw new WorkspaceWriteError(
        'row-move-journal-failed',
        'The move journal could not be saved, so the row was not changed.',
        false,
      );
    return serialized.value;
  }

  private async writeBatchRowMoveJournal(
    journal: BatchRowMoveJournal,
    expectedDuplicateReceiptText: string | null,
  ): Promise<{ journalText: string; duplicateReceiptText: string | null }> {
    const serialized = serializeBatchRowMoveJournal(journal);
    if (!serialized.ok) throw new WorkspaceWriteError('row-move-too-large', serialized.error, false);
    const existing = await this.bridge.readText(SIMPLE_ROW_MOVE_JOURNAL_PATH);
    if (existing !== null)
      throw new WorkspaceWriteError(
        'row-move-recovery-required',
        'An earlier row move journal must be recovered before another transfer can start.',
        false,
      );
    const duplicateReceiptText = await this.bridge.readText(ROW_DUPLICATE_RECOVERY_PATH);
    if (duplicateReceiptText !== expectedDuplicateReceiptText || duplicateReceiptText !== null)
      throw new WorkspaceWriteError(
        'save-conflict',
        'The sequenced duplicate recovery receipt appeared or changed before the transfer journal was saved; no files were changed.',
        false,
        true,
      );
    const guards = this.batchRowMoveMutationGuards(
      journal,
      null,
      {
        rows: journal.rows.map((row) => ({ source: row.beforeText, destination: null })),
        references: journal.references.map((reference) => reference.beforeText),
        registry: journal.registryBefore,
      },
      duplicateReceiptText,
    );
    const [result] = await this.bridge.apply([
      {
        op: 'write',
        path: SIMPLE_ROW_MOVE_JOURNAL_PATH,
        text: serialized.value,
        expect: null,
        guards,
      },
    ]);
    if (!result?.ok) {
      const conflict = result?.code === 'conflict';
      throw new WorkspaceWriteError(
        conflict ? 'save-conflict' : 'row-move-journal-failed',
        conflict
          ? result?.message ?? 'The vault changed before the batch journal was saved; no rows were changed.'
          : 'The batch journal could not be saved, so no rows were changed.',
        false,
        conflict,
      );
    }
    return { journalText: serialized.value, duplicateReceiptText };
  }

  private async currentBatchRowMoveState(journal: BatchRowMoveJournal): Promise<BatchRowMoveCurrent | null> {
    try {
      for (const guard of journal.guards)
        if ((await this.bridge.readText(guard.path)) !== guard.text) return null;
      for (const [path, text] of [
        [journal.sourceDatabasePath, journal.sourceDatabaseText],
        [journal.destinationDatabasePath, journal.destinationDatabaseText],
      ] as const) {
        if ((await this.bridge.readText(path)) !== text) return null;
        const database = readPageText(text);
        if (database.kind !== 'database' || !database.database) return null;
      }

      const rows = await Promise.all(
        journal.rows.map(async (row) => {
          const [sourceExists, destinationExists, source, destination] = await Promise.all([
            this.bridge.exists(row.sourcePath),
            this.bridge.exists(row.destinationPath),
            this.bridge.readText(row.sourcePath),
            this.bridge.readText(row.destinationPath),
          ]);
          if (sourceExists !== (source !== null) || destinationExists !== (destination !== null)) return null;
          return { sourceExists, destinationExists, source, destination };
        }),
      );
      if (rows.some((row) => row === null)) return null;
      const references = await Promise.all(
        journal.references.map(async (reference) => ({ text: await this.bridge.readText(reference.path) })),
      );
      const registry = await this.bridge.readText(REGISTRY_PATH);
      const identity = validateBatchRowMoveJournalIdentity(journal, registry);
      if (!identity.ok) return null;
      return {
        registry,
        rows: rows as NonNullable<(typeof rows)[number]>[],
        references,
      };
    } catch {
      return null;
    }
  }

  private batchRowMoveChecks(
    journal: BatchRowMoveJournal,
    journalText: string,
    current: BatchRowMoveCurrent,
    duplicateReceiptText: string | null,
  ): VaultOp[] {
    return [
      { op: 'check', path: SIMPLE_ROW_MOVE_JOURNAL_PATH, expect: journalText },
      { op: 'check', path: ROW_DUPLICATE_RECOVERY_PATH, expect: duplicateReceiptText },
      { op: 'check', path: RECIPROCAL_ROW_BATCH_JOURNAL_PATH, expect: null },
      ...journal.guards.map((guard) => ({ op: 'check' as const, path: guard.path, expect: guard.text })),
      { op: 'check', path: journal.sourceDatabasePath, expect: journal.sourceDatabaseText },
      { op: 'check', path: journal.destinationDatabasePath, expect: journal.destinationDatabaseText },
      ...journal.rows.flatMap((row, index) => [
        { op: 'check' as const, path: row.sourcePath, expect: current.rows[index]!.source },
        { op: 'check' as const, path: row.destinationPath, expect: current.rows[index]!.destination },
      ]),
      ...journal.references.map((reference, index) => ({
        op: 'check' as const,
        path: reference.path,
        expect: current.references[index]!.text,
      })),
      { op: 'check', path: REGISTRY_PATH, expect: current.registry },
    ];
  }

  private batchRowMoveMutationGuards(
    journal: BatchRowMoveJournal,
    journalText: string | null,
    current: {
      rows: Array<{ source: string | null; destination: string | null }>;
      references: Array<string | null>;
      registry: string | null;
    },
    duplicateReceiptText: string | null,
  ): VaultOpGuard[] {
    return [
      { path: SIMPLE_ROW_MOVE_JOURNAL_PATH, expect: journalText },
      { path: ROW_DUPLICATE_RECOVERY_PATH, expect: duplicateReceiptText },
      { path: RECIPROCAL_ROW_BATCH_JOURNAL_PATH, expect: null },
      ...journal.guards.map((guard) => ({ path: guard.path, expect: guard.text })),
      { path: journal.sourceDatabasePath, expect: journal.sourceDatabaseText },
      { path: journal.destinationDatabasePath, expect: journal.destinationDatabaseText },
      ...journal.rows.flatMap((row, index) => [
        { path: row.sourcePath, expect: current.rows[index]!.source },
        { path: row.destinationPath, expect: current.rows[index]!.destination },
      ]),
      ...journal.references.map((reference, index) => ({ path: reference.path, expect: current.references[index]! })),
      { path: REGISTRY_PATH, expect: current.registry },
    ];
  }

  private guardBatchRowMoveMutations(
    journal: BatchRowMoveJournal,
    journalText: string,
    operations: VaultOp[],
    initial: {
      rows: Array<{ source: string | null; destination: string | null }>;
      references: Array<string | null>;
      registry: string | null;
    },
    liveGuards: readonly { path: string; text: string }[],
    duplicateReceiptText: string | null,
  ): VaultOp[] {
    const current = {
      rows: initial.rows.map((row) => ({ ...row })),
      references: [...initial.references],
      registry: initial.registry,
    };
    return operations.map((operation) => {
      if (operation.op !== 'write' && operation.op !== 'rename' && operation.op !== 'delete') return operation;
      const guards = [
        ...this.batchRowMoveMutationGuards(journal, journalText, current, duplicateReceiptText),
        ...(operation.op === 'rename'
          ? liveGuards.map((guard) => ({ path: guard.path, expect: guard.text }))
          : []),
      ];
      if (operation.op === 'rename') {
        const index = journal.rows.findIndex(
          (row) => row.sourcePath === operation.from && row.destinationPath === operation.to,
        );
        if (index >= 0) {
          current.rows[index]!.source = null;
          current.rows[index]!.destination = journal.rows[index]!.beforeText;
        }
        return { ...operation, guards };
      }
      if (operation.op === 'write') {
        if (operation.path === REGISTRY_PATH) current.registry = operation.text;
        const rowIndex = journal.rows.findIndex((row) => row.destinationPath === operation.path);
        if (rowIndex >= 0) current.rows[rowIndex]!.destination = operation.text;
        const referenceIndex = journal.references.findIndex((reference) => reference.path === operation.path);
        if (referenceIndex >= 0) current.references[referenceIndex] = operation.text;
      }
      return { ...operation, guards };
    });
  }

  private async isUnmovedBatchRowMove(journal: BatchRowMoveJournal, journalText: string): Promise<boolean> {
    if ((await this.bridge.readText(SIMPLE_ROW_MOVE_JOURNAL_PATH)) !== journalText) return false;
    const current = await this.currentBatchRowMoveState(journal);
    const stage = current ? classifyBatchRowMoveStage(journal, current) : null;
    return !!stage?.ok && stage.value === 'replay' &&
      current?.registry === journal.registryBefore &&
      current.rows.every((row, index) =>
        row.sourceExists && !row.destinationExists &&
        row.source === journal.rows[index]!.beforeText && row.destination === null,
      ) &&
      current.references.every((reference, index) => reference.text === journal.references[index]!.beforeText);
  }

  private async completeBatchRowMoveJournal(
    journal: BatchRowMoveJournal,
    journalText: string,
    duplicateReceiptText: string | null,
  ): Promise<void> {
    const current = await this.currentBatchRowMoveState(journal);
    const stage = current ? classifyBatchRowMoveStage(journal, current) : null;
    if (!stage?.ok || stage.value !== 'complete') {
      this.requiresRowMoveReopen = true;
      throw new WorkspaceWriteError(
        'row-move-recovery-required',
        'The row batch could not be verified after writing; reopen the vault to recover it safely.',
        false,
      );
    }
    await this.deleteBatchRowMoveJournal(journal, journalText, 'complete', duplicateReceiptText);
  }

  private async deleteBatchRowMoveJournal(
    journal: BatchRowMoveJournal,
    journalText: string,
    requiredStage: 'ready' | 'complete',
    duplicateReceiptText: string | null,
  ): Promise<void> {
    const current = await this.currentBatchRowMoveState(journal);
    const stage = current ? classifyBatchRowMoveStage(journal, current) : null;
    const atRequiredStage = requiredStage === 'ready'
      ? !!current && current.registry === journal.registryBefore &&
        current.rows.every((row, index) => row.sourceExists && !row.destinationExists &&
          row.source === journal.rows[index]!.beforeText && row.destination === null) &&
        current.references.every((reference, index) => reference.text === journal.references[index]!.beforeText)
      : stage?.ok === true && stage.value === 'complete';
    if (
      !current || !atRequiredStage ||
      (await this.bridge.readText(SIMPLE_ROW_MOVE_JOURNAL_PATH)) !== journalText
    )
      throw new WorkspaceWriteError(
        'row-move-recovery-conflict',
        'The row files, workspace index, or journal changed before the batch journal could be cleared; it was preserved.',
        false,
      );
    const scan = await this.bridge.scan();
    const inventory = await validateBatchRowMoveInventory(journal, scan.files, current);
    if (!inventory.ok)
      throw new WorkspaceWriteError('row-move-recovery-conflict', inventory.error, false);
    const coverage = validateBatchRowMoveReferenceCoverage(journal, scan.files);
    if (!coverage.ok)
      throw new WorkspaceWriteError('row-move-recovery-conflict', coverage.error, false);
    const operations: VaultOp[] = [
      ...this.batchRowMoveChecks(journal, journalText, current, duplicateReceiptText),
      {
        op: 'delete',
        path: SIMPLE_ROW_MOVE_JOURNAL_PATH,
        guards: [
          ...this.batchRowMoveMutationGuards(journal, journalText, {
            rows: current.rows.map((row) => ({ source: row.source, destination: row.destination })),
            references: current.references.map((reference) => reference.text),
            registry: current.registry,
          }, duplicateReceiptText),
          ...batchRowMoveLiveGuards(scan.files, journal).map((guard) => ({ path: guard.path, expect: guard.text })),
        ],
      },
    ];
    const results = await this.bridge.apply(operations);
    if (results.length !== operations.length || results.some((result) => !result.ok))
      throw new WorkspaceWriteError(
        'row-move-recovery-required',
        'The row batch is verified but its journal could not be cleared; reopen the vault to finish recovery.',
        false,
      );
  }

  private async currentSimpleRowMoveState(
    journal: SimpleRowMoveJournal,
  ): Promise<SimpleRowMoveDiskState | null> {
    try {
      for (const guard of journal.guards)
        if ((await this.bridge.readText(guard.path)) !== guard.text) return null;
      for (const databasePath of [journal.sourceDatabasePath, journal.destinationDatabasePath]) {
        const text =
          databasePath === journal.sourceDatabasePath
            ? journal.sourceDatabaseText
            : journal.destinationDatabaseText;
        if ((await this.bridge.readText(databasePath)) !== text) return null;
        const database = typeof text === 'string' ? readPageText(text) : null;
        if (database?.kind !== 'database' || !database.database) return null;
      }
      const [sourceExists, destinationExists, source, destination, registry] = await Promise.all([
        this.bridge.exists(journal.sourcePath),
        this.bridge.exists(journal.destinationPath),
        this.bridge.readText(journal.sourcePath),
        this.bridge.readText(journal.destinationPath),
        this.bridge.readText(REGISTRY_PATH),
      ]);
      if (sourceExists !== (source !== null) || destinationExists !== (destination !== null)) return null;
      const identity = validateSimpleRowMoveJournalIdentity(journal, registry);
      if (!identity.ok) return null;
      return { sourceExists, destinationExists, source, destination, registry };
    } catch {
      return null;
    }
  }

  private async isUnmovedSimpleRowMove(journal: SimpleRowMoveJournal, journalText: string): Promise<boolean> {
    try {
      if ((await this.bridge.readText(SIMPLE_ROW_MOVE_JOURNAL_PATH)) !== journalText) return false;
      const current = await this.currentSimpleRowMoveState(journal);
      const stage = current ? classifySimpleRowMoveStage(journal, current) : null;
      return !!stage?.ok && stage.value === 'ready';
    } catch {
      return false;
    }
  }

  private async completeSimpleRowMoveJournal(
    journal: SimpleRowMoveJournal,
    journalText: string,
  ): Promise<void> {
    const current = await this.currentSimpleRowMoveState(journal);
    const stage = current ? classifySimpleRowMoveStage(journal, current) : null;
    if (!stage?.ok || stage.value !== 'complete') {
      this.requiresRowMoveReopen = true;
      throw new WorkspaceWriteError(
        'row-move-recovery-required',
        'The row move could not be verified after writing; reopen the vault to recover it safely.',
        false,
      );
    }
    await this.deleteSimpleRowMoveJournal(journal, journalText, 'complete');
  }

  private simpleRowMoveChecks(
    journal: SimpleRowMoveJournal,
    journalText: string,
    current: SimpleRowMoveDiskState,
  ): VaultOp[] {
    return [
      { op: 'check', path: SIMPLE_ROW_MOVE_JOURNAL_PATH, expect: journalText },
      { op: 'check', path: RECIPROCAL_ROW_BATCH_JOURNAL_PATH, expect: null },
      ...journal.guards.map((guard) => ({ op: 'check' as const, path: guard.path, expect: guard.text })),
      { op: 'check', path: journal.sourceDatabasePath, expect: journal.sourceDatabaseText },
      { op: 'check', path: journal.destinationDatabasePath, expect: journal.destinationDatabaseText },
      { op: 'check', path: journal.sourcePath, expect: current.source },
      { op: 'check', path: journal.destinationPath, expect: current.destination },
      { op: 'check', path: REGISTRY_PATH, expect: current.registry },
    ];
  }

  private simpleRowMoveMutationGuards(
    journal: SimpleRowMoveJournal,
    journalText: string | null,
    source: string | null,
    destination: string | null,
    registry: string | null,
  ): VaultOpGuard[] {
    return [
      { path: SIMPLE_ROW_MOVE_JOURNAL_PATH, expect: journalText },
      { path: RECIPROCAL_ROW_BATCH_JOURNAL_PATH, expect: null },
      ...journal.guards.map((guard) => ({ path: guard.path, expect: guard.text })),
      { path: journal.sourceDatabasePath, expect: journal.sourceDatabaseText },
      { path: journal.destinationDatabasePath, expect: journal.destinationDatabaseText },
      { path: journal.sourcePath, expect: source },
      { path: journal.destinationPath, expect: destination },
      { path: REGISTRY_PATH, expect: registry },
    ];
  }

  /** Attach guards to every #439 mutation, updating expectations across its ordered phases. */
  private guardSimpleRowMoveMutations(
    journal: SimpleRowMoveJournal,
    journalText: string,
    operations: VaultOp[],
    initial: { source: string | null; destination: string | null; registry: string | null },
  ): VaultOp[] {
    let source = initial.source;
    let destination = initial.destination;
    let registry = initial.registry;
    return operations.map((operation) => {
      if (operation.op !== 'write' && operation.op !== 'rename' && operation.op !== 'delete')
        return operation;
      const guards = this.simpleRowMoveMutationGuards(journal, journalText, source, destination, registry);
      if (operation.op === 'rename') {
        if (operation.from === journal.sourcePath && operation.to === journal.destinationPath) {
          destination = journal.beforeText;
          source = null;
        }
        return { ...operation, guards };
      }
      if (operation.op === 'write') {
        if (operation.path === journal.destinationPath) destination = operation.text;
        if (operation.path === REGISTRY_PATH) registry = operation.text;
      }
      return { ...operation, guards };
    });
  }

  private async deleteSimpleRowMoveJournal(
    journal: SimpleRowMoveJournal,
    journalText: string,
    requiredStage: 'ready' | 'complete',
  ): Promise<void> {
    const current = await this.currentSimpleRowMoveState(journal);
    const stage = current ? classifySimpleRowMoveStage(journal, current) : null;
    if (
      !current ||
      !stage?.ok ||
      stage.value !== requiredStage ||
      (await this.bridge.readText(SIMPLE_ROW_MOVE_JOURNAL_PATH)) !== journalText
    )
      throw new WorkspaceWriteError(
        'row-move-recovery-conflict',
        'The row files, workspace index, or journal changed before the move could be cleared; the journal was preserved.',
        false,
      );
    const checks = this.simpleRowMoveChecks(journal, journalText, current);
    const operations: VaultOp[] = [
      ...checks,
      {
        op: 'delete',
        path: SIMPLE_ROW_MOVE_JOURNAL_PATH,
        guards: this.simpleRowMoveMutationGuards(
          journal,
          journalText,
          current.source,
          current.destination,
          current.registry,
        ),
      },
    ];
    const results = await this.bridge.apply(operations);
    if (results.length !== operations.length || results.some((result) => !result.ok))
      throw new WorkspaceWriteError(
        'row-move-recovery-required',
        'The row move is verified but its journal could not be cleared. Reopen the vault to finish recovery.',
        false,
      );
  }

  private async recoverPendingSimpleRowMove(): Promise<void> {
    const text = await this.bridge.readText(SIMPLE_ROW_MOVE_JOURNAL_PATH);
    if (text === null) return;
    let journalVersion: unknown;
    try {
      journalVersion = (JSON.parse(text) as { version?: unknown }).version;
    } catch {
      // The v1 parser below returns the established malformed-journal message.
    }
    if (journalVersion === 2) {
      const batch = parseBatchRowMoveJournal(text);
      if (!batch.ok) throw new WorkspaceWriteError('row-move-journal-invalid', batch.error, false);
      await this.recoverPendingBatchRowMove(batch.value, text);
      return;
    }
    const decoded = parseSimpleRowMoveJournal(text);
    if (!decoded.ok) throw new WorkspaceWriteError('row-move-journal-invalid', decoded.error, false);
    const journal = decoded.value;
    const current = await this.currentSimpleRowMoveState(journal);
    if (!current)
      throw new WorkspaceWriteError(
        'row-move-recovery-conflict',
        'The row move journal does not match the current row/database identity or a guarded file changed. The journal and files were preserved.',
        false,
      );
    const expectedAfter = expectedSimpleRowMoveAfterText(journal);
    if (!expectedAfter.ok || expectedAfter.value !== journal.afterText)
      throw new WorkspaceWriteError(
        'row-move-journal-invalid',
        expectedAfter.ok
          ? 'The pending row move destination text does not match its guarded source bytes and mapping; no files were changed.'
          : `The pending row move cannot be reconstructed safely: ${expectedAfter.error}`,
        false,
      );
    const classified = classifySimpleRowMoveStage(journal, current);
    if (!classified.ok) throw new WorkspaceWriteError('row-move-recovery-conflict', classified.error, false);
    if (classified.value === 'complete') {
      await this.deleteSimpleRowMoveJournal(journal, text, 'complete');
      return;
    }

    const ops = this.simpleRowMoveChecks(journal, text, current);
    if (classified.value === 'ready') {
      ops.push({ op: 'rename', from: journal.sourcePath, to: journal.destinationPath });
    }
    if (journal.afterText !== journal.beforeText && classified.value !== 'written') {
      ops.push({
        op: 'write',
        path: journal.destinationPath,
        text: journal.afterText,
        expect: journal.beforeText,
      });
    }
    if (current.registry === journal.registryBefore) {
      ops.push({
        op: 'write',
        path: REGISTRY_PATH,
        text: journal.registryAfter,
        expect: journal.registryBefore,
      });
    }
    const guardedOps = this.guardSimpleRowMoveMutations(journal, text, ops, {
      source: current.source,
      destination: current.destination,
      registry: current.registry,
    });
    const results = await this.bridge.apply(guardedOps);
    const failed = results.find((result) => !result.ok);
    if (failed?.code === 'conflict')
      throw new WorkspaceWriteError(
        'row-move-recovery-conflict',
        'A guarded row, database, metadata, or workspace index file changed during replay. Its bytes and the journal were preserved.',
        false,
      );
    if (results.length !== guardedOps.length || failed)
      throw new WorkspaceWriteError(
        'row-move-recovery-interrupted',
        'Row move recovery was interrupted. Its journal remains for a safe retry.',
        false,
      );
    const recovered = await this.currentSimpleRowMoveState(journal);
    const final = recovered ? classifySimpleRowMoveStage(journal, recovered) : null;
    if (!final?.ok || final.value !== 'complete')
      throw new WorkspaceWriteError(
        'row-move-recovery-conflict',
        'The recovered row move did not match its journal; no further files were changed.',
        false,
      );
    await this.deleteSimpleRowMoveJournal(journal, text, 'complete');
  }

  private async recoverPendingBatchRowMove(journal: BatchRowMoveJournal, journalText: string): Promise<void> {
    const duplicateReceiptText = await this.bridge.readText(ROW_DUPLICATE_RECOVERY_PATH);
    if (duplicateReceiptText !== null)
      throw new WorkspaceWriteError(
        'row-move-recovery-conflict',
        'A sequenced row duplication is awaiting recovery. The batch transfer journal and duplicate receipt were preserved; reopen after duplicate recovery.',
        false,
      );
    const current = await this.currentBatchRowMoveState(journal);
    if (!current)
      throw new WorkspaceWriteError(
        'row-move-recovery-conflict',
        'The batch journal does not match the current row/database identities or a guarded file changed. Its bytes and journal were preserved.',
        false,
      );
    const scan = await this.bridge.scan();
    const inventory = await validateBatchRowMoveInventory(journal, scan.files, current);
    if (!inventory.ok)
      throw new WorkspaceWriteError('row-move-recovery-conflict', inventory.error, false);
    const coverage = validateBatchRowMoveReferenceCoverage(journal, scan.files);
    if (!coverage.ok)
      throw new WorkspaceWriteError('row-move-recovery-conflict', coverage.error, false);
    const expected = expectedBatchRowMoveTexts(journal);
    if (
      !expected.ok ||
      expected.value.rows.some((value, index) => value !== journal.rows[index]?.afterText) ||
      expected.value.references.some((value, index) => value !== journal.references[index]?.afterText)
    )
      throw new WorkspaceWriteError(
        'row-move-journal-invalid',
        expected.ok
          ? 'The batch destination text does not match guarded row bytes and link proofs; no files were changed.'
          : `The pending batch cannot be reconstructed safely: ${expected.error}`,
        false,
      );
    const classified = classifyBatchRowMoveStage(journal, current);
    if (!classified.ok) throw new WorkspaceWriteError('row-move-recovery-conflict', classified.error, false);
    if (classified.value === 'complete') {
      await this.deleteBatchRowMoveJournal(journal, journalText, 'complete', duplicateReceiptText);
      return;
    }

    const operations = this.batchRowMoveChecks(journal, journalText, current, duplicateReceiptText);
    for (const [index, row] of journal.rows.entries()) {
      const state = current.rows[index]!;
      if (state.sourceExists) operations.push({ op: 'rename', from: row.sourcePath, to: row.destinationPath });
      if (row.afterText !== row.beforeText && state.destination !== row.afterText)
        operations.push({
          op: 'write',
          path: row.destinationPath,
          text: row.afterText,
          expect: row.beforeText,
        });
    }
    for (const [index, reference] of journal.references.entries()) {
      if (current.references[index]!.text !== reference.afterText)
        operations.push({
          op: 'write',
          path: reference.path,
          text: reference.afterText,
          expect: reference.beforeText,
        });
    }
    if (current.registry === journal.registryBefore)
      operations.push({
        op: 'write',
        path: REGISTRY_PATH,
        text: journal.registryAfter,
        expect: journal.registryBefore,
      });
    const guarded = this.guardBatchRowMoveMutations(journal, journalText, operations, {
      rows: current.rows.map((row) => ({ source: row.source, destination: row.destination })),
      references: current.references.map((reference) => reference.text),
      registry: current.registry,
    }, batchRowMoveLiveGuards(scan.files, journal), duplicateReceiptText);
    const remainingRowRenameBytes = guarded
      .filter((operation) => operation.op === 'rename')
      .reduce((total, operation) => total + batchRowMoveGuardPayloadBytes(operation.guards ?? []), 0);
    const guardBudget = validateBatchRowMoveGuardBudget(remainingRowRenameBytes, 1);
    if (!guardBudget.ok)
      throw new WorkspaceWriteError('row-move-too-large', guardBudget.error, false);
    const registryIndex = guarded.findIndex((op) => op.op === 'write' && op.path === REGISTRY_PATH);
    const registryOperation = guarded[registryIndex];
    if (registryIndex >= 0 && registryOperation?.op !== 'write')
      throw new WorkspaceWriteError('row-move-recovery-interrupted', 'The workspace index update is missing.', false);
    const dataOps = guarded.filter((_, index) => index !== registryIndex);
    const dataResults = dataOps.length > 0 ? await this.bridge.apply(dataOps) : [];
    const dataFailure = dataResults.find((result) => !result.ok);
    if (dataFailure?.code === 'conflict')
      throw new WorkspaceWriteError(
        'row-move-recovery-conflict',
        'A guarded row, link referrer, database, metadata, or workspace index changed during replay. Its bytes and journal were preserved.',
        false,
      );
    if (dataResults.length !== dataOps.length || dataFailure)
      throw new WorkspaceWriteError(
        'row-move-recovery-interrupted',
        'Batch row recovery was interrupted. Its journal remains for a safe retry.',
        false,
      );
    if (registryIndex >= 0) {
      const beforeRegistry = await this.currentBatchRowMoveState(journal);
      const beforeRegistryScan = await this.bridge.scan();
      if (!beforeRegistry || beforeRegistry.registry !== journal.registryBefore)
        throw new WorkspaceWriteError('row-move-recovery-conflict', 'The workspace index changed before batch replay could finish.', false);
      const freshInventory = await validateBatchRowMoveInventory(journal, beforeRegistryScan.files, beforeRegistry);
      const freshCoverage = validateBatchRowMoveReferenceCoverage(journal, beforeRegistryScan.files);
      const allRowsWritten = beforeRegistry.rows.every((row, index) =>
        !row.sourceExists && row.destinationExists && row.destination === journal.rows[index]!.afterText,
      );
      const allReferencesWritten = beforeRegistry.references.every((reference, index) =>
        reference.text === journal.references[index]!.afterText,
      );
      if (!freshInventory.ok || !freshCoverage.ok || !allRowsWritten || !allReferencesWritten)
        throw new WorkspaceWriteError(
          'row-move-recovery-conflict',
          !freshInventory.ok ? freshInventory.error : !freshCoverage.ok ? freshCoverage.error :
            'The batch files are incomplete before the workspace index update.',
          false,
        );
      const registryGuards = [
        ...this.batchRowMoveMutationGuards(journal, journalText, {
          rows: beforeRegistry.rows.map((row) => ({ source: row.source, destination: row.destination })),
          references: beforeRegistry.references.map((reference) => reference.text),
          registry: beforeRegistry.registry,
        }, duplicateReceiptText),
        ...batchRowMoveLiveGuards(beforeRegistryScan.files, journal).map((guard) => ({
          path: guard.path,
          expect: guard.text,
        })),
      ];
      const registryWrite = registryOperation as Extract<VaultOp, { op: 'write' }>;
      const registryResults = await this.bridge.apply([{ ...registryWrite, guards: registryGuards }]);
      const registryResult = registryResults[0];
      const registryFailure = registryResult && !registryResult.ok ? registryResult : undefined;
      if (registryResults.length !== 1 || !registryResult?.ok)
        throw new WorkspaceWriteError(
          registryFailure?.code === 'conflict' ? 'row-move-recovery-conflict' : 'row-move-recovery-interrupted',
          registryFailure?.message ?? 'Batch replay stopped before the workspace index update.',
          false,
        );
    }
    const recovered = await this.currentBatchRowMoveState(journal);
    const final = recovered ? classifyBatchRowMoveStage(journal, recovered) : null;
    if (!final?.ok || final.value !== 'complete')
      throw new WorkspaceWriteError(
        'row-move-recovery-conflict',
        'The recovered batch did not match its journal; no further files were changed.',
        false,
      );
    await this.deleteBatchRowMoveJournal(journal, journalText, 'complete', duplicateReceiptText);
  }

  private async resourceRenameVersions(journal: VaultResourceRenameJournal) {
    if (!this.bridge.fileVersion) return null;
    try {
      const [source, destination] = await Promise.all([
        this.bridge.fileVersion(journal.sourcePath),
        this.bridge.fileVersion(journal.destinationPath),
      ]);
      return { source, destination };
    } catch {
      return null;
    }
  }

  private async deleteVaultResourceRenameJournal(
    journalText: string,
    noteGuards: Array<{ path: string; expect: string | null }> = [],
  ): Promise<void> {
    if ((await this.bridge.readText(VAULT_RESOURCE_RENAME_JOURNAL_PATH)) !== journalText)
      throw new WorkspaceWriteError(
        'vault-resource-rename-recovery-conflict',
        'The resource rename journal changed before it could be cleared; it was preserved.',
        false,
      );
    const guards = [
      { path: VAULT_RESOURCE_RENAME_JOURNAL_PATH, expect: journalText },
      ...noteGuards,
    ];
    const [deleted] = await this.bridge.apply([
      { op: 'delete', path: VAULT_RESOURCE_RENAME_JOURNAL_PATH, guards },
    ]);
    if (!deleted?.ok)
      throw new WorkspaceWriteError(
        'vault-resource-rename-recovery-required',
        'The resource rename was verified but its journal could not be cleared; reopen the vault to retry safely.',
        false,
      );
  }

  private async recoverPendingVaultResourceRename(): Promise<void> {
    const journalText = await this.bridge.readText(VAULT_RESOURCE_RENAME_JOURNAL_PATH);
    if (journalText === null) return;
    const decoded = parseVaultResourceRenameJournal(journalText);
    if (!decoded.ok)
      throw new WorkspaceWriteError('vault-resource-rename-journal-invalid', decoded.error, false);
    const journal = decoded.value;
    const versions = await this.resourceRenameVersions(journal);
    const classified = versions ? classifyVaultResourceRename(journal, versions) : null;
    if (!classified?.ok)
      throw new WorkspaceWriteError(
        'vault-resource-rename-recovery-conflict',
        classified?.error ?? 'The file identity could not be checked; the journal and files were preserved.',
        false,
      );
    if (classified.value === 'ready') {
      await this.deleteVaultResourceRenameJournal(journalText);
      return;
    }

    const scan = await this.bridge.scan();
    const loaded = loadVault(scan, this.newId);
    const scannedText = new Map(scan.files.map((file) => [file.path.toLowerCase(), file.text]));
    const originalInventoryResult = vaultResourceRenameOriginalInventory(journal, scan.others);
    if (!originalInventoryResult.ok)
      throw new WorkspaceWriteError('vault-resource-rename-recovery-conflict', originalInventoryResult.error, false);
    const originalInventory = originalInventoryResult.value;
    const refsByPage = new Map<string, VaultResourceRenameReference[]>();
    for (const reference of journal.references) {
      refsByPage.set(reference.pageId, [...(refsByPage.get(reference.pageId) ?? []), reference]);
    }
    const operations: VaultOp[] = [];
    for (const [pageId, references] of refsByPage) {
      const path = loaded.layout.get(pageId)?.file;
      if (!path || loaded.unreadable.includes(pageId))
        throw new WorkspaceWriteError(
          'vault-resource-rename-recovery-conflict',
          'A recorded link page cannot be identified and read safely; its journal was preserved.',
          false,
        );
      const text = scannedText.get(path.toLowerCase());
      if (text === undefined)
        throw new WorkspaceWriteError(
          'vault-resource-rename-recovery-conflict',
          'A recorded link page disappeared during recovery; its journal was preserved.',
          false,
        );
      const rewritten = retargetVaultResourceRenameNote(
        text,
        pageId,
        path,
        journal,
        references,
        originalInventory,
      );
      if (!rewritten.ok)
        throw new WorkspaceWriteError('vault-resource-rename-recovery-conflict', rewritten.error, false);
      if (rewritten.value !== text) {
        operations.push({
          op: 'write',
          path,
          text: rewritten.value,
          expect: text,
          guards: [{ path: VAULT_RESOURCE_RENAME_JOURNAL_PATH, expect: journalText }],
        });
      }
    }
    if (operations.length > 0) {
      const results = await this.bridge.apply(operations);
      if (results.length !== operations.length || results.some((result) => !result.ok))
        throw new WorkspaceWriteError(
          'vault-resource-rename-recovery-interrupted',
          'Link recovery stopped at a guarded note write. The journal remains for an idempotent retry.',
          false,
        );
    }

    const finalScan = operations.length > 0 ? await this.bridge.scan() : scan;
    const finalLoaded = operations.length > 0 ? loadVault(finalScan, this.newId) : loaded;
    const finalText = new Map(finalScan.files.map((file) => [file.path.toLowerCase(), file.text]));
    const finalOriginalInventoryResult = vaultResourceRenameOriginalInventory(journal, finalScan.others);
    if (!finalOriginalInventoryResult.ok)
      throw new WorkspaceWriteError(
        'vault-resource-rename-recovery-conflict',
        finalOriginalInventoryResult.error,
        false,
      );
    const finalOriginalInventory = finalOriginalInventoryResult.value;
    const finalGuards: Array<{ path: string; expect: string | null }> = [];
    for (const [pageId, references] of refsByPage) {
      const path = finalLoaded.layout.get(pageId)?.file;
      if (!path || finalLoaded.unreadable.includes(pageId))
        throw new WorkspaceWriteError(
          'vault-resource-rename-recovery-conflict',
          'A recorded link page cannot be verified after replay; its journal was preserved.',
          false,
        );
      const text = finalText.get(path.toLowerCase());
      if (text === undefined)
        throw new WorkspaceWriteError(
          'vault-resource-rename-recovery-conflict',
          'A recorded link page disappeared before journal cleanup; its journal was preserved.',
          false,
        );
      const finalRewrite = retargetVaultResourceRenameNote(
        text,
        pageId,
        path,
        journal,
        references,
        finalOriginalInventory,
      );
      if (!finalRewrite.ok || finalRewrite.value !== text)
        throw new WorkspaceWriteError(
          'vault-resource-rename-recovery-conflict',
          finalRewrite.ok
            ? 'A recorded link still points to the old file; its journal was preserved.'
            : finalRewrite.error,
          false,
        );
      finalGuards.push({ path, expect: text });
    }
    const finalVersions = await this.resourceRenameVersions(journal);
    const finalStage = finalVersions ? classifyVaultResourceRename(journal, finalVersions) : null;
    if (!finalStage?.ok || finalStage.value !== 'renamed')
      throw new WorkspaceWriteError(
        'vault-resource-rename-recovery-conflict',
        'The renamed file identity changed before recovery completed; its journal was preserved.',
        false,
      );
    await this.deleteVaultResourceRenameJournal(journalText, finalGuards);
  }

  private async completePendingVaultResourceRename(): Promise<void> {
    const pending = this.pendingResourceRename;
    if (!pending) return;
    const versions = await this.resourceRenameVersions(pending.journal);
    const classified = versions ? classifyVaultResourceRename(pending.journal, versions) : null;
    if (!classified?.ok || classified.value !== 'renamed')
      throw new WorkspaceWriteError(
        'vault-resource-rename-recovery-required',
        'The renamed file could not be verified after saving its links; its journal was preserved for recovery.',
        false,
      );
    const guards: Array<{ path: string; expect: string | null }> = [];
    const scan = await this.bridge.scan();
    const originalInventoryResult = vaultResourceRenameOriginalInventory(pending.journal, scan.others);
    if (!originalInventoryResult.ok)
      throw new WorkspaceWriteError(
        'vault-resource-rename-recovery-required',
        originalInventoryResult.error,
        false,
      );
    const originalInventory = originalInventoryResult.value;
    const grouped = new Map<string, VaultResourceRenameReference[]>();
    for (const reference of pending.journal.references)
      grouped.set(reference.pageId, [...(grouped.get(reference.pageId) ?? []), reference]);
    for (const [pageId, references] of grouped) {
      const path = this.layout.get(pageId)?.file;
      if (!path) continue;
      const text = await this.bridge.readText(path);
      if (text === null)
        throw new WorkspaceWriteError(
          'vault-resource-rename-recovery-required',
          'A link page disappeared before the rename journal could be cleared.',
          false,
        );
      const rewritten = retargetVaultResourceRenameNote(
        text,
        pageId,
        path,
        pending.journal,
        references,
        originalInventory,
      );
      if (!rewritten.ok || rewritten.value !== text)
        throw new WorkspaceWriteError(
          'vault-resource-rename-recovery-required',
          rewritten.ok
            ? 'A link still points to the old file; its rename journal was preserved for retry.'
            : rewritten.error,
          false,
        );
      guards.push({ path, expect: text });
    }
    await this.deleteVaultResourceRenameJournal(pending.text, guards);
    this.pendingResourceRename = null;
  }

  private wantsFile(state: WorkspaceState, id: PageId): boolean {
    const page = state.pages[id];
    const doc = state.docs[id];
    if (!page) return false;
    if (doc && !isDocEmpty(doc)) return true;
    const parent = page.parentId ? state.pages[page.parentId] : undefined;
    const placement = this.layout.get(id);
    const managed = managedFrontmatter(
      page,
      placement ? basename(placement.folder) : '',
      parent?.kind === 'database' ? parent.database : null,
    );
    return managed.size > 0 || Object.keys(page.extra).length > 0;
  }

  private render(
    state: WorkspaceState,
    layout: Map<PageId, Placement>,
    targets: Map<PageId, string>,
    id: PageId,
    edited: boolean,
    before: Placement | undefined,
    resolveOld: Resolver | null,
    resolveCurrent: Resolver,
    retargeted: Set<PageId>,
    movedPages: Set<PageId>,
    pendingTargets: PendingLinkTargets,
    pendingFileRetarget: boolean,
    rememberLinkRetarget: (targetId: PageId, kind: PendingLinkRetarget['kind'], destination: string) => void,
    fileWas: (fileId: string) => string,
    fileAt: (fileId: string) => string,
    beforeResourceLookup: VaultFileLookup,
    plannedResourceLookup: VaultFileLookup,
  ): RenderedPage {
    const page = state.pages[id]!;
    const placement = layout.get(id)!;
    if (page.kind === 'canvas') {
      const canvas = canvasFromDoc(state.docs[id]);
      const nodes = canvas.nodes.map((node) =>
        node.type === 'file' ? { ...node, file: fileAt(node.file) } : node,
      );
      return {
        text: writeCanvas({ ...canvas, nodes }, (pageId) => layout.get(pageId)?.file ?? null),
        source: null,
      };
    }
    // a folder that just got a note of its own, for its tags, properties or kind, has no text yet
    const doc = state.docs[id] ?? emptyDoc();
    const dir = dirname(placement.file!);
    const pendingBefore = this.pendingFileRetargetBefore.get(id);
    const beforeDir = pendingBefore
      ? dirname(pendingBefore.path)
      : before?.file
        ? dirname(before.file)
        : before
          ? dirname(before.folder)
          : dir;
    const beforeResources = pendingBefore?.others ?? beforeResourceLookup;
    const movedMarkdownTarget = (rawHref: string, preserveSuffix = false): string | null => {
      const parsed = markdownHrefPath(rawHref);
      if (!parsed) return null;
      const previous = resolveFile(beforeDir, rawHref, beforeResources.index, beforeResources.names, true);
      if (!previous) return null;
      const current = fileAt(previous.fileId);
      if (!plannedResourceLookup.index.has(current.toLowerCase())) return null;
      const stillResolves = resolveFile(
        dir,
        rawHref,
        plannedResourceLookup.index,
        plannedResourceLookup.names,
        true,
      );
      if (stillResolves?.fileId.toLowerCase() === current.toLowerCase()) return null;
      const target = parsed.path.startsWith('/') ? `/${current}` : relativePath(dir, current);
      if (target === parsed.path) return null;
      return preserveSuffix ? retargetMarkdownHref(rawHref, target) : target;
    };
    const resourceRenameTarget = (href: string, preserveSuffix = false): string | null => {
      const hrefPath = markdownHrefPath(href)?.path;
      const pending = this.pendingResourceRename?.journal;
      if (!hrefPath || !pending) return null;
      if (
        !pending.references.some((reference) => reference.pageId === id && reference.hrefPath === hrefPath)
      ) return null;
      const target = hrefPath.startsWith('/')
        ? `/${pending.destinationPath}`
        : relativePath(dir, pending.destinationPath);
      return preserveSuffix ? retargetMarkdownHref(href, target) : target;
    };
    const markdownTarget = (href: string): string | null => {
      const resourceTarget = resourceRenameTarget(href);
      if (resourceTarget) return resourceTarget;
      const hrefPath = markdownHrefPath(href)?.path;
      const pendingTargetId = hrefPath ? pendingTargets.markdown.get(hrefPath) : undefined;
      if (pendingTargetId) {
        const targetPath = markdownPageTargetPath(pendingTargetId, href, dir, layout, resolveCurrent);
        if (targetPath) rememberLinkRetarget(pendingTargetId, 'markdown', href);
        return targetPath;
      }
      if (resolveOld) {
        const targetId = resolveMarkdownPageLink(href, beforeDir, resolveOld);
        if (targetId && (movedPages.has(id) || movedPages.has(targetId))) {
          const targetPath = markdownPageTargetPath(targetId, href, dir, layout, resolveCurrent);
          if (targetPath) rememberLinkRetarget(targetId, 'markdown', href);
          if (targetPath) return targetPath;
        }
      }
      const path = markdownHrefPath(href)?.path;
      return path ? movedMarkdownTarget(path) : null;
    };
    const wikiTarget = (target: string, embed: boolean): string | null => {
      if (embed) {
        const resourceTarget = resourceRenameTarget(target, true);
        if (resourceTarget) return resourceTarget;
      }
      const pendingTargetId = pendingTargets.wiki.get(target);
      if (pendingTargetId) {
        const targetName = targets.get(pendingTargetId) ?? null;
        if (targetName) rememberLinkRetarget(pendingTargetId, 'wiki', target);
        return targetName;
      }
      if (resolveOld) {
        const targetId = resolveOld.resolve(target, beforeDir);
        if (targetId && retargeted.has(targetId)) {
          const targetName = targets.get(targetId) ?? null;
          if (targetName) rememberLinkRetarget(targetId, 'wiki', target);
          if (targetName) return targetName;
        }
      }
      return embed ? movedMarkdownTarget(target, true) : null;
    };
    let source = this.sources.get(id) ?? null;
    const sourceBody = source?.body ?? null;
    // the note's own words are kept as they are unless a link to a picture or file in them would now lead
    // somewhere else, because the note moved away from it or it moved away from the note. a note moved
    // along with the folder of pictures beside it keeps every link as it was
    const dirBefore = before?.file ? dirname(before.file) : dir;
    const linksChange = fileRefsOf(doc, null, false).some(
      (fileId) => relativePath(dirBefore, fileWas(fileId)) !== relativePath(dir, fileAt(fileId)),
    );
    if (source && source.body !== null && (edited || (linksChange && !pendingFileRetarget))) {
      source = { ...source, body: null };
    }
    let body: string;
    if (source && source.body !== null) {
      body =
        resolveOld || pendingTargets.markdown.size > 0 || pendingTargets.wiki.size > 0 || pendingFileRetarget
          ? retargetLinks(source.body, wikiTarget, markdownTarget, (href) => {
              const resourceTarget = resourceRenameTarget(href);
              if (resourceTarget) return resourceTarget;
              const path = markdownHrefPath(href)?.path;
              return path ? movedMarkdownTarget(path) : null;
            })
          : source.body;
      if (body !== source.body) {
        source = { ...source, body };
      }
    } else {
      try {
        body = docToMarkdown(doc, {
          linkTarget: (pageId) => targets.get(pageId) ?? null,
          markdownLinkTarget: (pageId, href) => {
            const targetPath = markdownPageTargetPath(pageId, href, dir, layout, resolveCurrent);
            const hrefPath = markdownHrefPath(href)?.path;
            const pendingTargetId = hrefPath ? pendingTargets.markdown.get(hrefPath) : undefined;
            if (targetPath && (movedPages.has(id) || movedPages.has(pageId) || pendingTargetId === pageId))
              rememberLinkRetarget(pageId, 'markdown', href);
            return targetPath;
          },
          titleOf: (pageId) => (state.pages[pageId] ? displayTitle(state.pages[pageId]) : null),
          filePath: (fileId) =>
            fileId.includes('/') || fileId.includes('.') ? relativePath(dir, fileAt(fileId)) : null,
        });
      } catch (error) {
        if (error instanceof UnrepresentableMarkdownError) {
          throw new WorkspaceWriteError('unrepresentable-markdown', error.message, false);
        }
        throw error;
      }
    }
    if (sourceBody !== null) body = preserveInlineFormulaSource(sourceBody, body);
    const parent = page.parentId ? state.pages[page.parentId] : undefined;
    const cover = page.cover && !page.cover.startsWith('gradient-') ? fileAt(page.cover) : page.cover;
    const managed = managedFrontmatter(
      cover === page.cover ? page : { ...page, cover },
      basename(placement.folder),
      parent?.kind === 'database' ? parent.database : null,
    );
    let text: string;
    try {
      text = renderPageText(composeFrontmatter(managed, page.extra, source, page), source, body);
    } catch (error) {
      if (error instanceof UnsafeFrontmatterUpdateError) {
        throw new WorkspaceWriteError('unsafe-frontmatter', error.message, false);
      }
      throw error;
    }
    // Keep this candidate local until its corresponding file write succeeds.
    let writtenSource: PageSource | null = null;
    if (source) {
      const written = splitFrontmatter(text);
      writtenSource = {
        ...source,
        body,
        keyOrder: Object.keys(written.data ?? {}),
        rawData: written.data,
        rawHead: text.startsWith('\uFEFF') ? `\uFEFF${written.head}` : written.head,
        rawYaml: written.yaml,
      };
    }
    return { text, source: writtenSource, linksChange };
  }

  // carries out the operations and keeps track of what reached the disk, even when something fails halfway
  private async run(
    ops: VaultOp[],
    next: Map<PageId, Placement>,
    guardedLinkReferrers: ReadonlySet<PageId>,
    guardedCheckPages: ReadonlySet<PageId>,
    plannedSources: ReadonlyMap<PageId, PageSource>,
    plannedLinkRetargets: ReadonlyMap<PageId, ReadonlyMap<string, PendingLinkRetarget>>,
    replacedPendingRetargets: ReadonlySet<PageId>,
    plannedFileRetargets: ReadonlySet<PageId>,
    rowMovePageId?: PageId,
    reciprocalRowBatchJournalText?: string,
  ): Promise<void> {
    const started = Date.now();
    for (const op of ops) if (op.op === 'write') this.wroteAt.set(op.path.toLowerCase(), started);
    this.saving++;
    try {
      await this.runOps(
        ops,
        next,
        guardedLinkReferrers,
        guardedCheckPages,
        plannedSources,
        plannedLinkRetargets,
        replacedPendingRetargets,
        plannedFileRetargets,
        rowMovePageId,
        reciprocalRowBatchJournalText,
      );
    } finally {
      this.saving--;
      if (this.saving === 0 && this.held.length > 0) {
        const held = this.held;
        this.held = [];
        this.onChanges(held);
      }
    }
  }

  private async runOps(
    ops: VaultOp[],
    next: Map<PageId, Placement>,
    guardedLinkReferrers: ReadonlySet<PageId>,
    guardedCheckPages: ReadonlySet<PageId>,
    plannedSources: ReadonlyMap<PageId, PageSource>,
    plannedLinkRetargets: ReadonlyMap<PageId, ReadonlyMap<string, PendingLinkRetarget>>,
    replacedPendingRetargets: ReadonlySet<PageId>,
    plannedFileRetargets: ReadonlySet<PageId>,
    rowMovePageId?: PageId,
    reciprocalRowBatchJournalText?: string,
  ): Promise<void> {
    const gatedOps = reciprocalRowBatchJournalText
      ? ops.map((operation) => {
          if (operation.op !== 'write' && operation.op !== 'rename') return operation;
          return { ...operation, guards: [...(operation.guards ?? []), ...this.reciprocalRowBatchInterlockGuards()] };
        })
      : ops;
    let pending = gatedOps;
    const layout = new Map(this.layout);
    const preAppliedLayout = new Map(layout);
    const preAppliedOthers = fileLookup(this.others);
    const fileMovesBefore = this.fileMoves;
    const confirmedMovedPages = new Set<PageId>();
    const writtenReferrers = new Set<PageId>();
    const writtenFileReferrers = new Set<PageId>();
    let mutationStarted = false;
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (pending.length === 0) break;
        const results: VaultOpResult[] = await this.bridge.apply(pending);
        let failedAt = -1;
        for (let i = 0; i < results.length; i++) {
          const op = pending[i]!;
          const beforeRename = op.op === 'rename' ? affectedPlacements(layout, op.from) : null;
          if (results[i]!.ok) {
            this.applied(op, layout, next, plannedSources);
            if (op.op !== 'check') mutationStarted = true;
            if (op.op === 'write' && op.id) {
              if (guardedLinkReferrers.has(op.id)) writtenReferrers.add(op.id);
              if (plannedFileRetargets.has(op.id)) writtenFileReferrers.add(op.id);
            }
            if (beforeRename) {
              for (const [id, before] of beforeRename) {
                const after = layout.get(id);
                if (after && (after.file !== before.file || after.folder !== before.folder))
                  confirmedMovedPages.add(id);
              }
            }
          } else {
            failedAt = i;
            break;
          }
        }
        if (failedAt === -1 && results.length === pending.length) {
          pending = [];
          break;
        }
        if (failedAt === -1) throw new Error('The desktop shell stopped before finishing the save.');
        const failed = results[failedAt]!;
        const op = pending[failedAt]!;
        if (reciprocalRowBatchJournalText) {
          const conflict = !failed.ok && failed.code === 'conflict';
          throw new WorkspaceWriteError(
            conflict ? 'reciprocal-row-batch-conflict' : 'reciprocal-row-batch-interrupted',
            conflict
              ? 'A guarded file changed during the reciprocal row batch. Its bytes and recovery journal were preserved; reopen the vault to review them.'
              : 'The reciprocal row batch stopped partway through. Its recovery journal is saved; reopen the vault to recover it.',
            false,
          );
        }
        if (rowMovePageId) {
          const conflict = !failed.ok && failed.code === 'conflict';
          throw new WorkspaceWriteError(
            conflict ? 'save-conflict' : 'row-move-recovery-required',
            conflict
              ? 'A file changed during the row move. Its bytes were preserved and the journal must be recovered after reopening.'
              : 'A file operation stopped during the row move. Reopen the vault to recover from its journal.',
            false,
          );
        }
        if (
          !failed.ok &&
          failed.code === 'conflict' &&
          op.op === 'check' &&
          op.id &&
          guardedCheckPages.has(op.id)
        ) {
          const database = this.lastState?.pages[op.id]?.kind === 'database';
          throw new WorkspaceWriteError(
            'save-conflict',
            database
              ? 'The source database changed on disk. The staged row was kept in memory and not written; reopen the vault to review the external version.'
              : 'The source page changed on disk. The staged edit was kept in memory and not written; reopen the vault to review the external version.',
            false,
            !mutationStarted,
          );
        }
        if (
          !failed.ok &&
          failed.code === 'conflict' &&
          op.op === 'check' &&
          op.id &&
          guardedLinkReferrers.has(op.id)
        ) {
          throw new WorkspaceWriteError(
            'save-conflict',
            'A page-link referrer changed on disk; its bytes were preserved and the retarget was refused. Reopen the vault to review the external version.',
            false,
            !mutationStarted,
          );
        }
        if (
          !failed.ok &&
          failed.code === 'conflict' &&
          op.op === 'write' &&
          op.id &&
          guardedCheckPages.has(op.id)
        ) {
          const database = this.lastState?.pages[op.id]?.kind === 'database';
          throw new WorkspaceWriteError(
            'save-conflict',
            database
              ? 'The source database changed during the save; its bytes were preserved and the staged edit was refused. Reopen the vault to review the external version.'
              : 'The source page changed during the save; its bytes were preserved and the staged edit was refused. Reopen the vault to review the external version.',
            false,
          );
        }
        if (
          !failed.ok &&
          failed.code === 'conflict' &&
          op.op === 'write' &&
          op.id &&
          plannedFileRetargets.has(op.id) &&
          this.pendingResourceRename
        ) {
          throw new WorkspaceWriteError(
            'vault-resource-rename-recovery-conflict',
            'A link note changed on disk while its resource rename was pending. Its bytes were preserved; reopen the vault to replay the link change safely.',
            false,
            !mutationStarted,
          );
        }
        if (!failed.ok && failed.code === 'conflict' && op.op === 'write' && op.id) {
          if (guardedLinkReferrers.has(op.id)) {
            throw new WorkspaceWriteError(
              'save-conflict',
              'A page-link referrer changed during retargeting; its bytes were preserved and automatic retry was refused. Reopen the vault to review the external version.',
              false,
            );
          }
          if (hasChangedNoteStyleFrontmatter(this.texts.get(op.id), failed.current)) {
            throw new WorkspaceWriteError(
              'save-conflict',
              'The note style changed on disk; its YAML and the staged edit were kept, and automatic retry was refused. Reopen the note to review the external version.',
              false,
            );
          }
          const currentSplit = failed.current === null ? null : splitFrontmatter(failed.current);
          const ambiguousFrontmatter =
            currentSplit !== null &&
            currentSplit.head !== '' &&
            currentSplit.error === null &&
            currentSplit.data !== null &&
            !isUnambiguousFrontmatter(currentSplit.yaml, currentSplit.data);
          const currentPagePath = this.layout.get(op.id)?.file;
          const reason =
            failed.current === null
              ? null
              : (findUnrepresentablePageContent(failed.current, {
                  resolveAttachmentHref: currentPagePath
                    ? localImageAttachmentResolver(currentPagePath, this.others)
                    : () => false,
                }) ??
                currentSplit?.error ??
                (ambiguousFrontmatter ? 'The current file contains ambiguous YAML frontmatter.' : null) ??
                (isEncryptedText(failed.current) ? 'The current file is encrypted.' : null));
          if (reason) {
            if (ambiguousFrontmatter) {
              throw new WorkspaceWriteError(
                'unsafe-frontmatter',
                'The external page now contains ambiguous YAML frontmatter. Its bytes and the staged edit were kept; history capture and automatic retry were skipped.',
                false,
              );
            }
            throw new Error(
              `The page changed on disk and contains content this version cannot safely represent. It was left untouched: ${reason}`,
            );
          }
          // the file changed on disk in the meantime, that version is kept in page history before it is replaced
          if (failed.current !== null) await this.keepDiskVersion(op.id, failed.current);
          pending = [{ ...op, expect: failed.current }, ...pending.slice(failedAt + 1)];
          continue;
        }
        throw new Error(failed.ok ? 'Unknown error' : failed.message);
      }
      if (pending.length > 0) {
        throw new Error('The file kept changing on disk while Morrow tried to save it.');
      }
    } catch (error) {
      this.rememberFailedLinkRetargets(
        plannedLinkRetargets,
        replacedPendingRetargets,
        guardedLinkReferrers,
        confirmedMovedPages,
        writtenReferrers,
        preAppliedLayout,
        layout,
      );
      if (confirmedMovedPages.size > 0 || this.fileMoves !== fileMovesBefore) {
        for (const id of plannedFileRetargets) {
          if (!writtenFileReferrers.has(id)) {
            this.pendingFileRetargets.add(id);
            const originalPath = preAppliedLayout.get(id)?.file;
            if (originalPath && !this.pendingFileRetargetBefore.has(id)) {
              this.pendingFileRetargetBefore.set(id, { path: originalPath, others: preAppliedOthers });
            }
          }
        }
      }
      this.layout = layout;
      throw error;
    }
    this.layout = new Map(next);
  }

  private rememberFailedLinkRetargets(
    planned: ReadonlyMap<PageId, ReadonlyMap<string, PendingLinkRetarget>>,
    replaced: ReadonlySet<PageId>,
    guardedReferrers: ReadonlySet<PageId>,
    confirmedMovedPages: ReadonlySet<PageId>,
    writtenReferrers: ReadonlySet<PageId>,
    preAppliedLayout: Map<PageId, Placement>,
    confirmedLayout: Map<PageId, Placement>,
  ): void {
    const beforeLinkTargets = linkTargets(preAppliedLayout);
    const confirmedLinkTargets = linkTargets(confirmedLayout);
    const wikiProjectionChanged = new Set<PageId>();
    for (const [id, target] of confirmedLinkTargets) {
      if (beforeLinkTargets.get(id) !== target) wikiProjectionChanged.add(id);
    }
    const referrers = new Set([...guardedReferrers, ...planned.keys()]);
    for (const referrerId of referrers) {
      if (writtenReferrers.has(referrerId)) continue;
      const intentions = planned.get(referrerId);
      const sourceMoved = confirmedMovedPages.has(referrerId);
      const targetMoved =
        intentions !== undefined &&
        [...intentions.values()].some((item) => confirmedMovedPages.has(item.targetId));
      const targetProjectionChanged =
        intentions !== undefined &&
        [...intentions.values()].some(
          (item) => item.kind === 'wiki' && wikiProjectionChanged.has(item.targetId),
        );
      const existing = this.pendingLinkRetargets.get(referrerId);
      const replacing = replaced.has(referrerId) && existing !== undefined;
      if (!sourceMoved && !targetMoved && !targetProjectionChanged && !replacing) continue;

      const pending = existing ?? new Map<string, PendingLinkRetarget>();
      if (replacing) pending.clear();
      for (const [key, intention] of intentions ?? []) {
        if (
          !sourceMoved &&
          !confirmedMovedPages.has(intention.targetId) &&
          !(intention.kind === 'wiki' && wikiProjectionChanged.has(intention.targetId))
        )
          continue;
        const old = pending.get(key);
        pending.set(key, {
          ...intention,
          sourcePathBefore: old?.sourcePathBefore ?? intention.sourcePathBefore,
          sourcePathAfter: intention.sourcePathAfter,
          targetPathBefore: old?.targetPathBefore ?? intention.targetPathBefore,
          targetPathAfter: intention.targetPathAfter,
          sourcePathConfirmed: confirmedLayout.get(referrerId)?.file ?? null,
          targetPathConfirmed: confirmedLayout.get(intention.targetId)?.file ?? null,
        });
      }
      this.pendingLinkRetargets.set(referrerId, pending);
    }
  }

  private applied(
    op: VaultOp,
    layout: Map<PageId, Placement>,
    next: Map<PageId, Placement>,
    plannedSources: ReadonlyMap<PageId, PageSource>,
  ): void {
    switch (op.op) {
      case 'write':
        if (op.path === REGISTRY_PATH) this.registryText = op.text;
        if (op.path === RECENT_PATH) this.recentText = op.text;
        if (op.id) {
          this.pendingLinkRetargets.delete(op.id);
          this.pendingFileRetargets.delete(op.id);
          this.pendingFileRetargetBefore.delete(op.id);
          this.texts.set(op.id, op.text);
          const source = plannedSources.get(op.id);
          if (source) this.sources.set(op.id, source);
          const plain = this.pendingPlain.get(op.id);
          if (plain !== undefined) {
            this.plainTexts.set(op.id, plain);
            this.pendingPlain.delete(op.id);
          }
          const target = next.get(op.id);
          if (target) layout.set(op.id, { ...target });
        }
        break;
      case 'rename':
        replayRename(layout, op.from, op.to);
        // the pictures and files inside a renamed folder went with it
        if (!isPageFile(op.from)) {
          const moved: FolderMoves = [[op.from, op.to]];
          this.fileMoves = withFolderMove(this.fileMoves, op.from, op.to);
          this.others = new Set([...this.others].map((path) => movedPath(moved, path)));
        }
        break;
      case 'remove':
        for (const [id, placement] of layout) {
          if (placement.file !== op.path) continue;
          layout.delete(id);
          this.texts.delete(id);
          this.sources.delete(id);
          this.pendingLinkRetargets.delete(id);
          this.pendingFileRetargets.delete(id);
          this.pendingFileRetargetBefore.delete(id);
          this.folderOnly.delete(id);
          this.locked.delete(id);
          this.protectedReasons.delete(id);
        }
        break;
      default:
        break;
    }
  }

  private registryFor(
    state: WorkspaceState,
    layout: Map<PageId, Placement>,
  ): { workspace: string; recent: string } {
    const pages: Record<string, RegistryEntry> = {};
    const opened: Array<[PageId, number]> = [];
    for (const [id, placement] of [...layout].sort(([, a], [, b]) =>
      (a.file ?? a.folder).localeCompare(b.file ?? b.folder),
    )) {
      const page = state.pages[id];
      if (!page) continue;
      const entry: RegistryEntry = { id, created: page.createdAt, order: page.order };
      if (page.favorite) entry.favorite = true;
      if (page.archivedAt !== null) entry.archived = page.archivedAt;
      if (page.hideTasks) entry.hideTasks = true;
      if (page.trashedAt !== null && isInTrash(placement.folder) && dirname(placement.folder) === TRASH_DIR) {
        entry.trashed = page.trashedAt;
        if (page.parentId) entry.parent = page.parentId;
      }
      if (page.icon && (page.kind === 'canvas' || placement.file === null)) entry.icon = page.icon;
      pages[placement.file ?? placement.folder] = entry;
      if (page.lastOpenedAt !== null) opened.push([id, page.lastOpenedAt]);
    }
    opened.sort((a, b) => b[1] - a[1]);
    const activity = Object.fromEntries(
      [...this.days].sort(([a], [b]) => b.localeCompare(a)).slice(0, MAX_ACTIVITY_DAYS),
    );
    return {
      workspace: `${JSON.stringify({ version: 1, pages }, null, 1)}\n`,
      recent: `${JSON.stringify({ version: 1, opened: Object.fromEntries(opened.slice(0, MAX_RECENT)), activity })}\n`,
    };
  }

  async readMeta(name: string): Promise<string | null> {
    if (!/^[\w-]+\.(json|css)$/.test(name)) return null;
    return this.bridge.readText(`${MORROW_DIR}/${name}`);
  }

  async writeMeta(name: string, text: string, expect?: string | null): Promise<void> {
    if (!/^[\w-]+\.(json|css)$/.test(name)) return;
    const [result] = await this.bridge.apply([{
      op: 'write',
      path: `${MORROW_DIR}/${name}`,
      text,
      ...(expect === undefined ? {} : { expect }),
      ...(name === ROW_DUPLICATE_RECOVERY_META
        ? {
            guards: [
              { path: RECIPROCAL_ROW_BATCH_JOURNAL_PATH, expect: null },
              { path: SIMPLE_ROW_MOVE_JOURNAL_PATH, expect: null },
              { path: VAULT_RESOURCE_RENAME_JOURNAL_PATH, expect: null },
            ],
          }
        : {}),
    }]);
    if (!result || !result.ok) throw new Error(result?.message ?? 'The recovery metadata write did not complete.');
  }

  activity(): Record<string, number> {
    return Object.fromEntries(this.days);
  }

  // ---- page history, one json file per page in .morrow/history

  private historyPath(pageId: PageId): string {
    return `${HISTORY_DIR}/${pageId}.json`;
  }

  private async historyOf(pageId: PageId): Promise<Snapshot[]> {
    const cached = this.history.get(pageId);
    if (cached) return cached;
    let list: Snapshot[];
    try {
      const text = await this.bridge.readText(this.historyPath(pageId));
      const raw: unknown = text ? JSON.parse(text) : null;
      const items =
        raw && typeof raw === 'object' && Array.isArray((raw as { snapshots?: unknown }).snapshots)
          ? (raw as { snapshots: unknown[] }).snapshots
          : [];
      list = items.flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const snapshot = item as Partial<Snapshot>;
        const doc = validateDoc(snapshot.doc);
        if (typeof snapshot.id !== 'string' || typeof snapshot.createdAt !== 'number' || !doc.ok) return [];
        return [
          {
            id: snapshot.id,
            pageId,
            title: String(snapshot.title ?? ''),
            doc: doc.value,
            createdAt: snapshot.createdAt,
            ...(typeof snapshot.name === 'string' && snapshot.name
              ? { name: snapshot.name.slice(0, 200) }
              : {}),
            ...(isRecord(snapshot.properties)
              ? { properties: snapshot.properties as Record<string, PropValue> }
              : {}),
            ...(isRecord(snapshot.extra) ? { extra: snapshot.extra } : {}),
          },
        ];
      });
    } catch {
      list = [];
    }
    this.history.set(pageId, list);
    return list;
  }

  // the page is locked again, its key and plain text leave memory
  lockPage(id: PageId): void {
    this.keys.delete(id);
    this.plainTexts.delete(id);
    this.locked.add(id);
  }

  // a new password for a page, its next save is encrypted
  async protectPage(id: PageId, password: string): Promise<void> {
    this.keys.set(id, await newPageKey(password));
    this.history.set(id, []);
    this.historyCleared.delete(id);
  }

  unprotectPage(id: PageId): void {
    this.keys.delete(id);
    this.plainTexts.delete(id);
  }

  // decrypts a locked page and reads it as if it had just been loaded
  async unlockPage(
    id: PageId,
    password: string,
    state: WorkspaceState,
  ): Promise<Result<{ page: PageMeta; doc: DocNode }>> {
    const text = this.texts.get(id);
    const placement = this.layout.get(id);
    const base = state.pages[id];
    if (!text || !placement?.file || !base) return fail('This page is not on disk.');
    const opened = await decryptPage(text, password);
    if (!opened) return fail('That password is not right.');
    const read = this.readFile(placement.file, opened.plain, base, state, this.layout);
    if (!read.ok) {
      return fail(
        read.reason
          ? `This encrypted page is protected because Morrow cannot safely represent its content: ${read.reason}`
          : 'The page was decrypted but could not be read.',
      );
    }
    this.keys.set(id, opened.pageKey);
    this.plainTexts.set(id, opened.plain);
    if (read.source) this.sources.set(id, read.source);
    this.locked.delete(id);
    this.protectedReasons.delete(id);
    return ok({ page: { ...read.page, encrypted: true }, doc: read.doc });
  }

  // null when the page's newest version already holds exactly this
  private async historyOp(snapshot: Snapshot): Promise<VaultOp | null> {
    const existing = await this.historyOf(snapshot.pageId);
    const content = (item: Snapshot) =>
      JSON.stringify([item.title, item.doc, item.properties ?? {}, item.extra ?? {}]);
    const newest = existing.reduce<Snapshot | null>(
      (latest, item) => (!latest || item.createdAt > latest.createdAt ? item : latest),
      null,
    );
    if (newest && content(newest) === content(snapshot)) return null;
    const list = [...existing, snapshot];
    const prune = new Set(snapshotsToPrune(list));
    const kept = list.filter((item) => !prune.has(item.id)).sort((a, b) => a.createdAt - b.createdAt);
    return this.writeHistory(snapshot.pageId, kept);
  }

  private writeHistory(pageId: PageId, kept: Snapshot[]): VaultOp {
    this.history.set(pageId, kept);
    const text = JSON.stringify({ version: 1, snapshots: kept.map(({ pageId: _pageId, ...rest }) => rest) });
    return { op: 'write', path: this.historyPath(pageId), text };
  }

  async changeSnapshot(pageId: PageId, id: string, change: { name: string } | null): Promise<void> {
    const existing = await this.historyOf(pageId);
    if (!existing.some((item) => item.id === id)) return;
    const kept = existing.flatMap((item) => {
      if (item.id !== id) return [item];
      if (!change) return [];
      const { name: _old, ...rest } = item;
      return [change.name.trim() ? { ...rest, name: change.name.trim().slice(0, 200) } : rest];
    });
    const [result] = await this.bridge.apply([this.writeHistory(pageId, kept)]);
    if (result && !result.ok) throw new Error(result.message);
  }

  private async keepDiskVersion(pageId: PageId, text: string): Promise<void> {
    // a version of an encrypted page is never kept as plain text
    if (isEncryptedText(text) || this.lastState?.pages[pageId]?.encrypted) return;
    const page = this.lastState?.pages[pageId];
    const doc = page?.kind === 'canvas' ? safeCanvas(text) : markdownToDoc(readPageText(text).body);
    if (!doc) return;
    const snapshot: Snapshot = {
      id: this.newId(),
      pageId,
      title: page?.title ?? '',
      doc,
      createdAt: Date.now(),
    };
    const op = await this.historyOp(snapshot);
    if (op) await this.bridge.apply([op]);
  }

  async listSnapshots(pageId: PageId): Promise<Snapshot[]> {
    return [...(await this.historyOf(pageId))].sort((a, b) => b.createdAt - a.createdAt);
  }

  async allSnapshots(): Promise<Snapshot[]> {
    const files = await this.bridge.listFiles(HISTORY_DIR).catch(() => []);
    const all: Snapshot[] = [];
    for (const file of files) {
      const id = basename(stripExtension(file.path));
      all.push(...(await this.historyOf(id)));
    }
    return all;
  }

  // ---- images and files, stored in the attachments folder and referenced by their path

  // the folder new files go in, for the page they were added to
  private attachmentFolder(place?: FilePlace): string {
    const placement = place?.pageId ? this.layout.get(place.pageId) : undefined;
    // a page not saved yet has no folder, its files go where the vault keeps them
    if (!place || place.layout === 'vault' || !placement) return ATTACHMENTS_DIR;
    const file = placement.file ?? `${placement.folder}.md`;
    if (isInTrash(file)) return ATTACHMENTS_DIR;
    if (place.layout === 'beside') return joinPath(dirname(file), ATTACHMENTS_DIR);
    return joinPath(ATTACHMENTS_DIR, safeFileName(basename(placement.folder), 80));
  }

  async putFiles(files: StoredFile[], place?: FilePlace): Promise<FileMeta[]> {
    const folder = this.attachmentFolder(place);
    const metas: FileMeta[] = [];
    for (const file of files) {
      const dot = file.meta.name.lastIndexOf('.');
      const ext =
        dot > 0
          ? file.meta.name
              .slice(dot)
              .replace(/[^.A-Za-z0-9]/g, '')
              .slice(0, 10)
              .toLowerCase()
          : '';
      const base = safeFileName(dot > 0 ? file.meta.name.slice(0, dot) : file.meta.name, 80);
      let path = joinPath(folder, `${base}${ext}`);
      for (let n = 2; this.others.has(path) || (await this.bridge.exists(path)); n++) {
        path = joinPath(folder, `${base} ${n}${ext}`);
      }
      await this.bridge.createFile(path, file.data);
      this.others.add(path);
      metas.push({ ...file.meta, id: path, name: basename(path) });
    }
    if (metas.length > 0) this.notifyFilesChanged();
    return metas;
  }

  currentFileId(id: FileId): FileId {
    return movedPath(this.fileMoves, id);
  }

  async getFile(id: FileId): Promise<StoredFile | null> {
    const path = this.currentFileId(id);
    const data = await this.bridge.readBytes(path);
    if (!data) return null;
    return {
      meta: { id: path, name: basename(path), type: mimeOf(path), size: data.byteLength, createdAt: 0 },
      data,
    };
  }

  fileUrl(id: FileId): string | null {
    return this.bridge.fileUrl(this.currentFileId(id));
  }

  async replaceFile(id: FileId, data: ArrayBuffer): Promise<void> {
    if (!this.bridge.replaceFile) throw new Error('This vault cannot change files in place.');
    await this.bridge.replaceFile(this.currentFileId(id), data);
  }

  // the files in every attachments folder: the vault's own, and those beside notes
  async listFiles(): Promise<FileMeta[]> {
    const folders = new Set([ATTACHMENTS_DIR]);
    for (const path of this.others) {
      const parts = path.split('/');
      const at = parts.findIndex((part) => part.toLowerCase() === ATTACHMENTS_DIR);
      if (at > 0 && at < parts.length - 1) folders.add(parts.slice(0, at + 1).join('/'));
    }
    const seen = new Set<string>();
    const files: Array<{ path: string; size: number; mtime: number }> = [];
    for (const folder of folders) {
      if (isInTrash(folder)) continue;
      for (const file of await this.bridge.listFiles(folder).catch(() => [])) {
        if (seen.has(file.path) || !isAttachmentFolder(dirname(file.path))) continue;
        seen.add(file.path);
        files.push(file);
      }
    }
    return files.map((file) => ({
      id: file.path,
      name: basename(file.path),
      type: mimeOf(file.path),
      size: file.size,
      createdAt: file.mtime,
    }));
  }

  async listVaultFiles(): Promise<FileMeta[]> {
    const byId = new Map<string, FileMeta>();
    for (const file of await this.listFiles()) byId.set(file.id, file);
    for (const rawPath of this.others) {
      if (byId.has(rawPath)) continue;
      if (isHiddenPath(rawPath) || isInTrash(rawPath) || isPageFile(rawPath)) continue;
      if (!validateVaultFilePath(rawPath).ok) continue;
      byId.set(rawPath, {
        id: rawPath,
        name: basename(rawPath),
        type: mimeOf(rawPath),
        size: 0,
        createdAt: 0,
      });
    }
    return [...byId.values()].sort(
      (a, b) => b.createdAt - a.createdAt || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    );
  }

  async hasVaultFile(id: FileId): Promise<boolean> {
    const checked = validateVaultFilePath(id);
    if (!checked.ok) return false;
    const path = this.currentFileId(checked.value);
    if (isPageFile(path) || !validateVaultFilePath(path).ok) return false;
    return this.bridge.exists(path);
  }

  async renameVaultFile(
    path: string,
    name: string,
    generation: number,
    expected: VaultCatalogFileVersion,
    state: WorkspaceState,
  ): Promise<Result<{ path: string; affectedPages: PageId[] }>> {
    if (this.locked.size > 0) return fail('vault-file-rename-protected');
    const checked = validateVaultFilePath(path);
    const destination = joinPath(dirname(path), name);
    const checkedDestination = validateVaultFilePath(destination);
    if (
      !checked.ok ||
      checked.value !== path ||
      isPageFile(path) ||
      !name ||
      name !== name.trim() ||
      /[\\/\0\r\n]/.test(name) ||
      name.endsWith('.') ||
      name.endsWith(' ') ||
      isPageFile(destination) ||
      !checkedDestination.ok ||
      checkedDestination.value !== destination
    )
      return fail('vault-file-rename-invalid');
    if (destination === path) return ok({ path, affectedPages: [] });
    if (
      path.toLowerCase() === destination.toLowerCase() ||
      !this.bridge.renameCatalogFile ||
      !this.bridge.fileVersion ||
      !expected.identity
    ) return fail('vault-file-rename-unavailable');
    const expectedVersionMatches = (actual: VaultCatalogFileVersion | null) =>
      actual !== null &&
      actual.identity === expected.identity &&
      actual.size === expected.size &&
      actual.modified === expected.modified;
    let before: VaultCatalogFileVersion | null;
    try {
      before = await this.bridge.fileVersion(path);
      if (!expectedVersionMatches(before)) return fail(before?.identity ? 'vault-file-rename-stale' : 'vault-file-rename-unavailable');
      if (await this.bridge.exists(destination)) return fail('vault-file-rename-exists');
      if ((await this.bridge.readText(VAULT_RESOURCE_RENAME_JOURNAL_PATH)) !== null)
        return fail('vault-file-rename-recovery-required');
    } catch {
      return fail('vault-file-rename-unavailable');
    }

    const scan = await this.bridge.scan().catch(() => null);
    if (!scan || !scan.others.includes(path))
      return fail('vault-file-rename-unavailable');
    const destinationKey = destination.toLowerCase();
    if (scan.others.some((other) => other.toLowerCase() === destinationKey))
      return fail('vault-file-rename-exists');
    const resourceLookup = fileLookup(scan.others);
    if (resourceLookup.caseCollisions.has(path.toLowerCase()))
      return fail('vault-file-rename-ambiguous-reference');
    const scannedNotes = new Map(scan.files.map((file) => [file.path.toLowerCase(), file.text]));
    const scannedNoteTextByPath = new Map(scan.files.map((file) => [file.path, file.text]));
    const stateNotePaths = new Set(
      Object.keys(state.pages)
        .map((id) => this.layout.get(id)?.file?.toLowerCase())
        .filter((notePath): notePath is string => notePath !== undefined),
    );
    if (scan.files.some((file) => !stateNotePaths.has(file.path.toLowerCase())))
      return fail('vault-file-rename-stale');
    const refs = new Map<string, VaultResourceRenameReference>();
    const guardedNoteText = new Map<string, string>();
    const affectedPages = new Set<PageId>();
    for (const [id, page] of Object.entries(state.pages)) {
      if (this.locked.has(id)) continue;
      const sourcePath = this.layout.get(id)?.file;
      if (!sourcePath) continue;
      const currentText = scannedNotes.get(sourcePath.toLowerCase());
      const baseline = this.texts.get(id);
      if (currentText === undefined || baseline === undefined || currentText !== baseline)
        return fail('vault-file-rename-stale');
      guardedNoteText.set(sourcePath, currentText);
      const dir = dirname(sourcePath);
      for (const span of markdownRetargetSpans(readPageText(currentText).body)) {
        const wikiEmbed = span.kind === 'wiki' && span.raw.startsWith('!');
        if (span.kind === 'wiki' && !wikiEmbed) continue;
        const href = span.kind === 'wiki' ? span.target : span.raw;
        if (!href) continue;
        const parsed = markdownHrefPath(href);
        if (!parsed) continue;
        if (vaultResourceCaseCollisionCouldMatch(dir, href, resourceLookup, path))
          return fail('vault-file-rename-ambiguous-reference');
        const resolved = resolveFile(dir, href, resourceLookup.index, resourceLookup.names);
        if (resolved?.fileId !== path) continue;
        const unambiguous = resolveFile(dir, href, resourceLookup.index, resourceLookup.names, true);
        if (unambiguous?.fileId !== path)
          return fail('vault-file-rename-ambiguous-reference');
        const reference: VaultResourceRenameReference = { pageId: id, sourcePath, hrefPath: parsed.path };
        refs.set(`${id}\0${parsed.path}`, reference);
        affectedPages.add(id);
      }
      const richReferences = fileRefsOf(state.docs[id], page.cover, page.kind === 'canvas').some(
        (fileId) => this.currentFileId(fileId).toLowerCase() === path.toLowerCase(),
      );
      if (richReferences) {
        if (![...refs.values()].some((reference) => reference.pageId === id))
          return fail('vault-file-rename-unavailable');
        affectedPages.add(id);
      }
    }
    const journal: VaultResourceRenameJournal = {
      version: 1,
      id: this.newId(),
      sourcePath: path,
      destinationPath: destination,
      identity: expected.identity,
      size: expected.size ?? before!.size ?? 0,
      modified: expected.modified,
      references: [...refs.values()],
    };
    const encoded = serializeVaultResourceRenameJournal(journal);
    if (!encoded.ok) return fail(encoded.error);
    const journalGuards: Array<{ path: string; expect: string | null }> = [];
    for (const notePath of new Set(journal.references.map((reference) => reference.sourcePath))) {
      const expect = guardedNoteText.get(notePath);
      if (expect === undefined) return fail('vault-file-rename-stale');
      journalGuards.push({ path: notePath, expect });
    }
    try {
      const [saved] = await this.bridge.apply([
        {
          op: 'write',
          path: VAULT_RESOURCE_RENAME_JOURNAL_PATH,
          text: encoded.value,
          expect: null,
          guards: journalGuards,
        },
      ]);
      if (!saved?.ok) return fail(saved?.code === 'conflict' ? 'vault-file-rename-stale' : 'vault-file-rename-failed');
    } catch {
      return fail('vault-file-rename-failed');
    }

    // Recheck after the journal is durable so a new case-folded destination cannot slip past the first scan.
    const secondScan = await this.bridge.scan().catch(() => null);
    if (!secondScan || !secondScan.others.includes(path))
      return fail('vault-file-rename-recovery-required');
    const secondSource = await this.bridge.fileVersion(path).catch(() => null);
    if (!expectedVersionMatches(secondSource)) return fail('vault-file-rename-recovery-required');
    const secondDestinationOccupied = secondScan.others.some((other) => other.toLowerCase() === destinationKey);
    const secondLookup = fileLookup(secondScan.others);
    const secondNotes = new Map(secondScan.files.map((file) => [file.path, file.text]));
    const notesChanged =
      secondNotes.size !== scan.files.length ||
      secondScan.files.some((file) => scannedNoteTextByPath.get(file.path) !== file.text) ||
      scan.files.some((file) => !secondNotes.has(file.path));
    const preRenameConflict = secondDestinationOccupied
      ? 'vault-file-rename-exists'
      : secondLookup.caseCollisions.has(path.toLowerCase())
        ? 'vault-file-rename-ambiguous-reference'
        : notesChanged
          ? 'vault-file-rename-stale'
          : null;
    if (preRenameConflict) {
      try {
        await this.deleteVaultResourceRenameJournal(encoded.value);
      } catch {
        return fail('vault-file-rename-recovery-required');
      }
      return fail(preRenameConflict);
    }

    let result;
    try {
      result = await this.bridge.renameCatalogFile(path, name, generation, expected);
    } catch {
      result = null;
    }
    const [currentSource, currentDestination] = await Promise.all([
      this.bridge.fileVersion(path).catch(() => null),
      this.bridge.fileVersion(destination).catch(() => null),
    ]);
    const stage = classifyVaultResourceRename(journal, {
      source: currentSource,
      destination: currentDestination,
    });
    if (!stage.ok) return fail('vault-file-rename-recovery-required');
    if (stage.value === 'ready') {
      try {
        await this.deleteVaultResourceRenameJournal(encoded.value);
      } catch {
        return fail('vault-file-rename-recovery-required');
      }
      const status = result?.status ?? 'failed';
      const errors = {
        stale: 'vault-file-rename-stale',
        notFound: 'vault-file-rename-missing',
        exists: 'vault-file-rename-exists',
        blocked: 'vault-file-rename-blocked',
        invalidResource: 'vault-file-rename-invalid',
        unavailable: 'vault-file-rename-unavailable',
        failed: 'vault-file-rename-failed',
        renamed: '',
      } as const;
      return fail(errors[status]);
    }
    const movedTo = destination;
    if (result?.status === 'renamed' && result.path !== destination)
      return fail('vault-file-rename-recovery-required');
    this.fileMoves = withFolderMove(this.fileMoves, path, movedTo);
    const moved: FolderMoves = [[path, movedTo]];
    this.others = new Set([...this.others].map((other) => movedPath(moved, other)));
    this.others.add(movedTo);

    for (const [id, page] of Object.entries(state.pages)) {
      if (this.locked.has(id)) continue;
      const referenced = fileRefsOf(state.docs[id], page.cover, page.kind === 'canvas').some(
        (fileId) => this.currentFileId(fileId).toLowerCase() === movedTo.toLowerCase(),
      );
      if (!referenced && !affectedPages.has(id)) continue;
      this.pendingFileRetargets.add(id);
      affectedPages.add(id);
    }
    if (journal.references.length === 0) {
      try {
        await this.deleteVaultResourceRenameJournal(encoded.value);
      } catch {
        this.pendingResourceRename = { journal, text: encoded.value };
        return fail('vault-file-rename-refs-pending');
      }
    } else {
      this.pendingResourceRename = { journal, text: encoded.value };
    }
    this.notifyFilesChanged();
    return ok({ path: movedTo, affectedPages: [...affectedPages] });
  }

  async listRegularVaultFiles(ids: readonly FileId[]): Promise<readonly FileId[]> {
    if (!this.bridge.listRegularFiles || ids.length === 0) return [];
    const checked = ids.filter((id) => {
      const result = validateVaultFilePath(id);
      return result.ok && result.value === id;
    });
    const found = new Set(await this.bridge.listRegularFiles(checked));
    return checked.filter((id) => found.has(id));
  }

  onFilesChange(listener: () => void): () => void {
    this.filesListeners.add(listener);
    return () => this.filesListeners.delete(listener);
  }

  private notifyFilesChanged(): void {
    for (const listener of [...this.filesListeners]) listener();
  }

  async deleteFiles(ids: FileId[]): Promise<void> {
    if (ids.length > 0 && this.locked.size > 0) {
      const id = this.locked.values().next().value as PageId;
      throw new Error(
        `Files could not be deleted because a protected page may reference them: ${this.protectionMessage(id)}`,
      );
    }
    const paths = ids.map((id) => this.currentFileId(id));
    const results = await this.bridge.apply(paths.map((path) => ({ op: 'remove', path })));
    for (const path of paths) this.others.delete(path);
    this.notifyFilesChanged();
    const failed = results.find((result) => !result.ok);
    if (failed && !failed.ok) throw new Error(failed.message);
  }

  close(): void {
    this.stopWatching?.();
    this.stopWatching = null;
  }

  onExternalChange(listener: (patch: ExternalPatch) => PageId[]): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ---- edits made by other apps, sync tools or git

  private onChanges(changes: VaultChange[]): void {
    if (this.saving > 0) {
      this.held.push(...changes);
      return;
    }
    const state = this.currentState() ?? this.lastState;
    if (!state || this.listeners.size === 0) return;
    const result = this.readChanges(changes, state);
    if (!result) return;
    let accepted: PageId[] = [];
    for (const listener of this.listeners) accepted = listener(result.patch);
    result.commit(new Set(accepted));
  }

  readChanges(
    changes: VaultChange[],
    state: WorkspaceState,
  ): { patch: ExternalPatch; commit: (accepted: Set<PageId>) => void } | null {
    const latest = new Map<string, VaultChange>();
    for (const change of changes) {
      if (isHiddenPath(change.path)) continue;
      latest.set(change.path, change);
    }
    const arrived: string[] = [];
    let othersChanged = false;
    for (const change of latest.values()) {
      if (!change.other) continue;
      if (change.text === null) {
        if (this.others.delete(change.path)) othersChanged = true;
      } else {
        if (!this.others.has(change.path)) {
          arrived.push(change.path);
          othersChanged = true;
        }
        this.others.add(change.path);
      }
    }
    if (othersChanged) this.notifyFilesChanged();
    // a path that disappeared may have been a folder of pages
    const pendingReferrerPaths = new Set<string>();
    for (const id of this.pendingLinkRetargets.keys()) {
      const current = this.layout.get(id)?.file;
      if (current) pendingReferrerPaths.add(current.toLowerCase());
    }
    const pageChanges = [...latest.values()].filter(
      (change) =>
        !pendingReferrerPaths.has(change.path.toLowerCase()) &&
        ((change.dir && change.text === null) || (!change.other && isPageFile(change.path))),
    );
    // sync brings files one at a time, so a picture can arrive after the note showing it. a note naming a
    // file that just arrived is read again from the text it already has, to find it
    const again = new Set<string>();
    for (const [id, text] of this.notesNaming(arrived)) {
      const file = this.layout.get(id)?.file;
      if (!file || latest.has(file)) continue;
      again.add(file);
      pageChanges.push({ path: file, text, mtime: 0, birthtime: 0 });
    }
    if (pageChanges.length === 0) return null;

    const byFile = new Map<string, PageId>();
    for (const [id, placement] of this.layout)
      if (placement.file) byFile.set(placement.file.toLowerCase(), id);
    const layout = new Map(this.layout);
    const pages = new Map<PageId, PageMeta>();
    const docs: Record<PageId, DocNode> = {};
    const removed = new Set<PageId>();
    const unreadable = new Set<PageId>();
    const readable = new Set<PageId>();
    const protectedPages = new Map<PageId, string>();
    const clearProtected = new Set<PageId>();
    const protectedDatabases = new Set<PageId>();
    const recoveredDatabases = new Set<PageId>();
    const requiresAccepted = new Map<PageId, PageId[]>();
    const texts = new Map<PageId, string>();
    const sources = new Map<PageId, PageSource | null>();
    const becameFolders = new Set<PageId>();
    const pageOf = (id: PageId) => pages.get(id) ?? state.pages[id];

    // gone: a removed file whose text shows up at a new path is a rename and keeps its page
    const deleted = pageChanges.filter((change) => change.text === null);
    const written = pageChanges.filter((change) => change.text !== null && !change.dir);
    const moves = new Map<string, PageId>();
    for (const change of deleted) {
      const lower = change.path.toLowerCase();
      const inside = (path: string) => {
        const candidate = path.toLowerCase();
        return candidate === lower || candidate.startsWith(`${lower}/`);
      };
      // a page's note sits beside its subpage folder, so the folder going away only removes what was in it
      const ids = change.dir
        ? [...this.layout].filter(([, p]) => (p.file ? inside(p.file) : inside(p.folder))).map(([id]) => id)
        : [byFile.get(lower)].filter((id): id is PageId => id !== undefined);
      for (const id of ids) {
        const text = this.texts.get(id);
        const target =
          text !== undefined
            ? written.find(
                (candidate) =>
                  candidate.text === text &&
                  !byFile.has(candidate.path.toLowerCase()) &&
                  !moves.has(candidate.path),
              )
            : undefined;
        if (target) {
          moves.set(target.path, id);
          continue;
        }
        const hasChildren = childrenOf(state.pages, id, true).some((child) => !ids.includes(child.id));
        if (hasChildren && !change.dir) {
          becameFolders.add(id);
          layout.set(id, { file: null, folder: this.layout.get(id)!.folder });
          docs[id] = emptyDoc();
          pages.set(id, { ...state.pages[id]!, updatedAt: change.mtime || Date.now() });
          texts.delete(id);
        } else removed.add(id);
      }
    }

    const ownerOf = (folder: string): PageId | null => {
      const lower = folder.toLowerCase();
      for (const [id, placement] of layout)
        if (placement.folder.toLowerCase() === lower && !removed.has(id)) return id;
      return null;
    };
    const ensureFolder = (folder: string): PageId | null => {
      if (!folder || folder === TRASH_DIR) return null;
      const known = ownerOf(folder);
      if (known) return known;
      const parentId = ensureFolder(dirname(folder));
      const id = this.newId();
      const now = Date.now();
      pages.set(
        id,
        newPageMeta({
          id,
          parentId,
          title: basename(folder),
          createdAt: now,
          order: Number.MAX_SAFE_INTEGER,
        }),
      );
      docs[id] = emptyDoc();
      layout.set(id, { file: null, folder });
      becameFolders.add(id);
      return id;
    };

    for (const change of written) {
      const text = change.text!;
      const ours = this.wroteAt.get(change.path.toLowerCase());
      if (ours !== undefined && change.mtime > 0 && change.mtime < ours) continue;
      const known = byFile.get(change.path.toLowerCase()) ?? moves.get(change.path);
      const reread = again.has(change.path);
      if (known !== undefined && text === this.texts.get(known) && !moves.has(change.path) && !reread)
        continue;
      const folder = stripExtension(change.path);
      const parentFolder = dirname(folder);
      let id = known;
      if (id === undefined) {
        // a note appearing next to a folder page becomes that folder's note
        const folderPage = ownerOf(folder);
        id = folderPage && layout.get(folderPage)?.file === null ? folderPage : this.newId();
      }
      const current = pageOf(id);
      const wasStructurallyProtectedDatabase =
        this.locked.has(id) && hasUnrepresentableDatabaseSchema(this.texts.get(id) ?? '');
      const parentId = parentFolder === TRASH_DIR ? (current?.parentId ?? null) : ensureFolder(parentFolder);
      const base =
        current ??
        newPageMeta({
          id,
          parentId,
          createdAt: change.birthtime || Date.now(),
          order: Number.MAX_SAFE_INTEGER,
        });
      // a note read again is unchanged, so it keeps the time it was last changed
      const updatedAt = reread ? base.updatedAt : change.mtime || Date.now();
      const page: PageMeta = { ...base, parentId, updatedAt };
      if (parentFolder === TRASH_DIR) page.trashedAt = page.trashedAt ?? Date.now();
      else if (dirname(this.layout.get(id)?.folder ?? '') === TRASH_DIR) page.trashedAt = null;
      layout.set(id, { file: change.path, folder });
      texts.set(id, text);
      const read = this.readFile(change.path, text, page, state, layout);
      if (read.ok) {
        pages.set(id, read.page);
        if (read.database && !pages.has(read.database.id)) pages.set(read.database.id, read.database);
        docs[id] = read.doc;
        sources.set(id, read.source);
        if (this.locked.has(id)) readable.add(id);
        if (wasStructurallyProtectedDatabase && read.page.kind === 'database' && read.page.database) {
          recoveredDatabases.add(id);
        }
      } else {
        pages.set(id, { ...page, encrypted: isEncryptedText(text) || page.encrypted });
        unreadable.add(id);
        if (read.reason) {
          protectedPages.set(id, read.reason);
          docs[id] = { type: 'doc', content: [{ type: 'rawBlock', attrs: { text } }] };
          if (hasUnrepresentableDatabaseSchema(text)) protectedDatabases.add(id);
        } else if (this.protectedReasons.has(id)) {
          clearProtected.add(id);
        }
      }
    }

    if (protectedDatabases.size > 0) {
      const allPages = new Map(
        [...Object.values(state.pages), ...pages.values()].map((page) => [page.id, page]),
      );
      for (const databaseId of protectedDatabases) {
        const reason = `The parent database is protected: ${protectedPages.get(databaseId)}`;
        for (const row of allPages.values()) {
          if (row.parentId !== databaseId || removed.has(row.id)) continue;
          requiresAccepted.set(row.id, [databaseId]);
          protectedPages.set(row.id, reason);
          unreadable.add(row.id);
          readable.delete(row.id);
          pages.set(row.id, row);
          const raw = texts.get(row.id) ?? this.texts.get(row.id);
          if (raw !== undefined)
            docs[row.id] = { type: 'doc', content: [{ type: 'rawBlock', attrs: { text: raw } }] };
        }
      }
    }

    if (recoveredDatabases.size > 0) {
      for (const databaseId of recoveredDatabases) {
        const mergedPages = { ...state.pages, ...Object.fromEntries(pages) };
        const readState: WorkspaceState = { ...state, pages: mergedPages };
        const rows = Object.values(mergedPages).filter(
          (page) => page.parentId === databaseId && !removed.has(page.id),
        );
        for (const row of rows) {
          if (row.parentId !== databaseId || removed.has(row.id)) continue;
          requiresAccepted.set(row.id, [databaseId]);
          const base = pages.get(row.id) ?? row;
          const placement = layout.get(row.id);
          const text = texts.get(row.id) ?? this.texts.get(row.id);
          if (!placement?.file || text === undefined) {
            pages.set(row.id, base);
            if (this.locked.has(row.id)) {
              unreadable.delete(row.id);
              readable.add(row.id);
              clearProtected.add(row.id);
            }
            continue;
          }
          const wasUnreadable = this.locked.has(row.id) || unreadable.has(row.id);
          const read = this.readFile(placement.file, text, base, readState, layout);
          if (read.ok) {
            pages.set(row.id, read.page);
            mergedPages[row.id] = read.page;
            if (read.database) {
              pages.set(read.database.id, read.database);
              mergedPages[read.database.id] = read.database;
            }
            docs[row.id] = read.doc;
            sources.set(row.id, read.source);
            unreadable.delete(row.id);
            protectedPages.delete(row.id);
            clearProtected.delete(row.id);
            if (wasUnreadable) readable.add(row.id);
          } else {
            const unreadablePage = { ...base, encrypted: isEncryptedText(text) || base.encrypted };
            pages.set(row.id, unreadablePage);
            mergedPages[row.id] = unreadablePage;
            unreadable.add(row.id);
            readable.delete(row.id);
            if (read.reason) {
              protectedPages.set(row.id, read.reason);
              clearProtected.delete(row.id);
              docs[row.id] = { type: 'doc', content: [{ type: 'rawBlock', attrs: { text } }] };
            } else {
              protectedPages.delete(row.id);
              if (this.protectedReasons.has(row.id) || clearProtected.has(row.id)) clearProtected.add(row.id);
            }
          }
        }
      }
    }

    if (pages.size === 0 && removed.size === 0) return null;
    const patch: ExternalPatch = {
      pages: [...pages.values()],
      docs,
      removed: [...removed],
      unreadable: [...unreadable],
      readable: [...readable],
      ...(protectedPages.size > 0 ? { protectedPages: Object.fromEntries(protectedPages) } : {}),
      ...(clearProtected.size > 0 ? { clearProtected: [...clearProtected] } : {}),
      ...(requiresAccepted.size > 0 ? { requiresAccepted: Object.fromEntries(requiresAccepted) } : {}),
    };
    return {
      patch,
      commit: (accepted) => {
        for (const id of accepted) {
          if (removed.has(id)) {
            this.layout.delete(id);
            this.texts.delete(id);
            this.sources.delete(id);
            this.pendingLinkRetargets.delete(id);
            this.pendingFileRetargets.delete(id);
            this.pendingFileRetargetBefore.delete(id);
            this.folderOnly.delete(id);
            this.locked.delete(id);
            this.protectedReasons.delete(id);
            continue;
          }
          const placement = layout.get(id);
          if (placement) this.layout.set(id, placement);
          if (becameFolders.has(id)) this.folderOnly.add(id);
          else this.folderOnly.delete(id);
          if (texts.has(id)) this.texts.set(id, texts.get(id)!);
          else if (becameFolders.has(id)) this.texts.delete(id);
          const source = sources.get(id);
          if (sources.has(id)) {
            if (source) this.sources.set(id, source);
            else this.sources.delete(id);
          }
          if (clearProtected.has(id)) this.protectedReasons.delete(id);
          if (unreadable.has(id)) this.locked.add(id);
          if (protectedPages.has(id)) this.protectedReasons.set(id, protectedPages.get(id)!);
          if (readable.has(id)) {
            this.locked.delete(id);
            this.protectedReasons.delete(id);
          }
        }
        this.lastState = this.currentState() ?? this.lastState;
        // registry ids for new pages are written with the next save
        if (patch.pages.some((page) => !this.registryHas(page.id))) this.registryDirty = true;
      },
    };
  }

  // the notes whose text names one of these files, the way a picture or a link to it would
  private notesNaming(paths: string[]): Map<PageId, string> {
    const found = new Map<PageId, string>();
    if (paths.length === 0) return found;
    const names = new Set<string>();
    for (const path of paths) {
      const name = basename(path).toLowerCase();
      names.add(name);
      names.add(encodeURIComponent(name).toLowerCase());
    }
    for (const [id, text] of this.texts) {
      if (!isPageFile(this.layout.get(id)?.file ?? '') || isEncryptedText(text)) continue;
      const lower = text.toLowerCase();
      for (const name of names)
        if (lower.includes(name)) {
          found.set(id, text);
          break;
        }
    }
    return found;
  }

  private registryHas(id: PageId): boolean {
    if (!this.registryText) return false;
    try {
      return [...readRegistry(JSON.parse(this.registryText)).values()].some((entry) => entry.id === id);
    } catch {
      return false;
    }
  }

  private readFile(
    path: string,
    text: string,
    base: PageMeta,
    state: WorkspaceState,
    layout: Map<PageId, Placement>,
  ):
    | { ok: true; page: PageMeta; doc: DocNode; source: PageSource | null; database?: PageMeta }
    | { ok: false; reason?: string } {
    if (text.length > MAX_PAGE_BYTES || isEncryptedText(text)) return { ok: false };
    const folder = stripExtension(path);
    const name = basename(folder);
    const parent = base.parentId ? state.pages[base.parentId] : undefined;
    const dailyDate = parent?.kind === 'journal' && DATE_NAME.test(name) ? name : null;
    const merged = { ...state, pages: { ...state.pages, [base.id]: base } };
    const resolver = makeResolver(merged, layout, this.sources);
    if (extension(path) === 'canvas') {
      try {
        const data = readCanvas(JSON.parse(text || '{}'), (target) =>
          resolver.byPath(stripExtension(target)),
        );
        if (!data) return { ok: false };
        return {
          ok: true,
          page: { ...base, kind: 'canvas', title: name },
          doc: canvasDoc(data),
          source: null,
        };
      } catch {
        return { ok: false };
      }
    }
    const protectionReason = findUnrepresentablePageContent(text, {
      resolveAttachmentHref: localImageAttachmentResolver(path, this.others),
    });
    if (protectionReason) return { ok: false, reason: protectionReason };
    const read = readPageText(text);
    if (read.error) return { ok: false };
    const pageBase = { ...base };
    delete pageBase.calculatedResultBackground;
    const page: PageMeta = {
      ...pageBase,
      title: read.title ?? impliedTitle(name, dailyDate),
      icon: read.icon,
      cover: read.cover,
      ...(typeof read.calculatedResultBackground === 'boolean'
        ? { calculatedResultBackground: read.calculatedResultBackground }
        : {}),
      coverPosition: read.coverPosition,
      kind: read.kind ?? 'page',
      tags: read.tags,
      controls: read.controls,
      database: read.database,
      dailyDate,
      properties: {},
      extra: read.extra,
    };
    // select values the database has not seen become options of a copy, the state itself is never changed here
    let database: PageMeta | undefined;
    if (parent?.kind === 'database' && parent.database) {
      const copy = structuredClone(parent.database);
      takeProperties(copy, page.extra, page.properties, this.newId);
      const added = copy.properties.some(
        (prop, i) => prop.options.length !== parent.database!.properties[i]!.options.length,
      );
      if (added) database = { ...parent, database: copy };
    }
    const index = new Map([...this.others].map((other) => [other.toLowerCase(), other]));
    const names = new Map<string, string[]>();
    for (const other of this.others)
      names.set(basename(other).toLowerCase(), [...(names.get(basename(other).toLowerCase()) ?? []), other]);
    const dir = dirname(path);
    const doc = markdownToDoc(
      read.body,
      parseOptions(dir, resolver, (href) => resolveFile(dir, href, index, names)),
    );
    const formulaContextIssue = findUnrepresentableInlineFormulaContext(read.body, doc);
    if (formulaContextIssue) return { ok: false, reason: formulaContextIssue };
    const valid = validateDoc(doc);
    if (!valid.ok) return { ok: false };
    return { ok: true, page, doc: valid.value, source: read.source, ...(database ? { database } : {}) };
  }
}

function noteStyleWriteInput(value: unknown): NoteStyle | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const style: Record<string, unknown> = {
    font: source.font,
    fontSize: source.fontSize,
    lineHeight: source.lineHeight,
    blockSpacing: source.blockSpacing,
    width: source.width,
  };
  if (typeof source.formulaResultBackground === 'boolean')
    style.formulaResultBackground = source.formulaResultBackground;
  return isValidNoteStyleInput(style) ? style : null;
}

function linksTo(doc: DocNode, ids: Set<PageId>): boolean {
  if (ids.size === 0) return false;
  let found = false;
  walk(doc, (node) => {
    if (found) return false;
    if (node.type === 'pageLink' && typeof node.attrs?.id === 'string' && ids.has(node.attrs.id))
      found = true;
    if (node.type === 'canvas' && Array.isArray(node.attrs?.nodes)) {
      for (const item of node.attrs.nodes as Array<{ type?: string; pageId?: string }>) {
        if (item.type === 'page' && item.pageId && ids.has(item.pageId)) found = true;
      }
    }
    return !found;
  });
  return found;
}

// the vault paths of the pictures and files a page shows: in its words, as its cover, or on a canvas
function fileRefsOf(doc: DocNode | undefined, cover: string | null, canvas: boolean): string[] {
  const refs = cover && !cover.startsWith('gradient-') ? [cover] : [];
  if (!doc) return refs;
  if (canvas) {
    for (const node of canvasFromDoc(doc).nodes) if (node.type === 'file') refs.push(node.file);
    return refs;
  }
  return [...refs, ...fileIdsInDoc(doc).filter(Boolean)];
}

function fileLookup(paths: Iterable<string>): VaultFileLookup {
  return vaultResourceInventoryLookup(paths);
}

function linksToMarkdownPage(doc: DocNode | undefined, ids: Set<PageId>): boolean {
  if (!doc || ids.size === 0) return false;
  let found = false;
  walk(doc, (node) => {
    if (
      node.type === 'pageLink' &&
      typeof node.attrs?.id === 'string' &&
      typeof node.attrs?.markdownHref === 'string' &&
      ids.has(node.attrs.id)
    ) {
      found = true;
    }
    return !found;
  });
  return found;
}

function hasMarkdownPageLink(doc: DocNode | undefined): boolean {
  if (!doc) return false;
  let found = false;
  walk(doc, (node) => {
    if (node.type === 'pageLink' && typeof node.attrs?.markdownHref === 'string') found = true;
    return !found;
  });
  return found;
}

function markdownPageTargetPath(
  id: PageId,
  href: string,
  sourceDir: string,
  layout: Map<PageId, Placement>,
  resolver: Resolver,
): string | null {
  const destination = markdownHrefPath(href);
  if (!destination || !/\.(md|canvas)$/i.test(destination.path)) return null;
  const target = layout.get(id);
  if (!target?.file || isInTrash(target.folder)) return null;
  if (resolveMarkdownPageLink(href, sourceDir, resolver) === id) return null;

  const currentPath = destination.path.startsWith('/')
    ? destination.path.slice(1)
    : resolveRelative(sourceDir, destination.path);
  if (currentPath === target.file) return null;
  return destination.path.startsWith('/') ? `/${target.file}` : relativePath(sourceDir, target.file);
}

// rewrites only source ranges emitted by Morrow's configured Markdown parser
export function retargetLinks(
  body: string,
  newWikiTarget: (target: string, embed: boolean) => string | null,
  newMarkdownTarget?: (href: string) => string | null,
  newImageTarget?: (href: string) => string | null,
): string {
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const span of markdownRetargetSpans(body)) {
    if (span.kind === 'wiki') {
      const bang = span.raw.startsWith('!') ? '!' : '';
      const inner = span.raw.slice(bang.length + 2, -2);
      const originalTarget = span.target ?? parseWikiLink(inner, bang === '!').target;
      const target = newWikiTarget(originalTarget, bang === '!');
      if (!target || target === originalTarget) continue;
      if (span.targetStart !== undefined && span.targetEnd !== undefined) {
        edits.push({ start: span.targetStart, end: span.targetEnd, text: target });
        continue;
      }
      const rest = inner.slice(inner.indexOf(originalTarget) + originalTarget.length);
      edits.push({ start: span.start, end: span.end, text: bang + '[[' + target + rest + ']]' });
      continue;
    }

    const targetPath = span.kind === 'image' ? newImageTarget?.(span.raw) : newMarkdownTarget?.(span.raw);
    if (!targetPath) continue;
    const href = retargetMarkdownHref(span.raw, targetPath);
    if (href !== span.raw) edits.push({ start: span.start, end: span.end, text: href });
  }

  edits.sort((left, right) => right.start - left.start);
  let result = body;
  let nextStart = body.length + 1;
  for (const edit of edits) {
    if (edit.end > nextStart) continue;
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
    nextStart = edit.start;
  }
  return result;
}

function safeCanvas(text: string): DocNode | null {
  try {
    const data = readCanvas(JSON.parse(text), () => null);
    return data ? canvasDoc(data) : null;
  } catch {
    return null;
  }
}

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  bmp: 'image/bmp',
  pdf: 'application/pdf',
  txt: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  zip: 'application/zip',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
};

export function mimeOf(path: string): string {
  return MIME[extension(path)] ?? (isImagePath(path) ? 'image/*' : 'application/octet-stream');
}
