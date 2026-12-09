import {
  contactDisplayText,
  contactHref,
  formatContactStoredValue,
  isContactPropType,
  parseContactValue,
} from '../../core/contacts';
import type { ContactPropType } from '../../core/contacts';
import {
  formatCivilDate,
  formatDateTimeForInput,
  formatDuration,
  formatTimestampDisplay,
  isValidCivilDate,
  parseDateTimeInput,
  parseDurationInput,
  validateDurationValue,
} from '../../core/dateTimeDuration';
import type { LinkedViewDependencyInspection } from '../../core/databaseDependencies';
import { databaseRowLabel, documentFormulaResult, formatFormulaResultValue } from '../../core/database';
import { planGridFill } from '../../core/gridFill';
import type {
  GridFillCellUpdate,
  GridFillColumn,
  GridFillMode,
  GridFillPlan,
  GridFillResult,
  GridFillRow,
} from '../../core/gridFill';
import { planGridClipboardPaste, serializeGridClipboard } from '../../core/gridClipboard';
import type { GridClipboardCell, GridPasteColumn } from '../../core/gridClipboard';
import type { PropDef, PropType, PropValue, WorkspaceState } from '../../core/model';
import { isCalculatedProperty } from '../../core/model';
import { resolveRelationTargetRow } from '../../core/relations';
import {
  namedFormulaBindingSignature,
  resolveNamedFormulaBinding,
} from '../../core/namedReferenceNetwork';
import {
  isVaultFilePropType,
  isVaultImageFile,
  validateVaultFilePath,
  vaultFileLabel,
} from '../../core/vaultFiles';
import {
  isRichTextPropType,
  richCellPlainText,
  validateRichCellMarkdown,
} from '../../core/richCell';
import {
  openRichCellModal,
  renderRichCellPreviewElement,
  richCellLabelsFromProvider,
  type RichCellModalController,
} from '../components/database/richCellModal';
import {
  openVaultFile as openSessionVaultFile,
  resolveVaultFileInfo,
} from '../platform/attachments';
import { openExternal } from '../platform/desktop';
import { contextualHistoryOwner, getSession, stepProperties } from '../workspace';
import { registerUndoHistoryContext } from '../editor/commits';
import {
  POLARIS_DADOS_MAX_COLUMN_WIDTH,
  POLARIS_DADOS_MAX_FROZEN_COLUMNS,
  POLARIS_DADOS_MIN_COLUMN_WIDTH,
  POLARIS_DADOS_ROW_TITLE_COLUMN,
} from '../../core/polarisDadosView';
import type {
  PolarisDadosColumnAlign,
  PolarisDadosColumnWrap,
  PolarisDadosFilterCombinator,
  PolarisDadosFilterGroup,
  PolarisDadosFilterGroupSet,
  PolarisDadosFilterOperator,
  PolarisDadosFilterRule,
  PolarisDadosFrozenCount,
  PolarisDadosRowHeight,
  PolarisDadosViewLayout,
} from '../../core/polarisDadosView';
import type { LinkedViewHostActions } from './linkedViewHost';
import type { GridFillMountActions, GridFillViewIdentity } from './gridFillActions';
import type {
  DataApi,
  DataApiDiagnostic,
  DataApiErrorCode,
  DataApiRow,
  DataApiSnapshot,
} from '../plugins/dataApi';
import type {
  LinkedViewApi,
  LinkedViewConfig,
  LinkedViewDeepReadonly,
  LinkedViewSnapshot,
} from '../plugins/linkedViewApi';
import type { DatabaseProviderContext } from '../plugins/providerApi';
import type {
  FormulaProjectionSnapshotResult,
} from './formulaRelationProjection';
import type {
  EvaluatedCell,
  FormulaDatabasePage,
  FormulaEvaluationScope,
  FormulaDatabaseTitleResolution,
  ProviderProperty,
  ReadySnapshot,
} from './formulas';
import {
  createFormulaEvaluationScope,
  evaluateCell,
  formulaDatabaseSnapshotSignature,
  formulaDatabaseTitleCandidatesSignature,
  resolveFormulaDatabaseTitle,
} from './formulas';
import {
  mergePrioritizedColumnOrder,
  moveColumnByStep,
  projectLinkedView,
  reorderColumnOrder,
  ROW_TITLE_COLUMN_KEY,
  type PresentedProperty,
} from './linkedView';
import {
  countSavedFilterRules,
  defaultOperatorForType,
  filterOperatorsForType,
  isUnaryFilterOperator,
} from './linkedViewFilters';
import {
  cellEditStartKey,
  isImeComposingEvent,
  numberEditStartKey,
  parseDecimalNumberInput,
} from './cellEditing';
import {
  cellRangeSize,
  copyPlainTextToClipboard,
  expandCellRange,
  isCellInRange,
  isEditableCellPropertyType,
  resolveIdCellRange,
  type CellRangeDirection,
  type IdCellCoord,
  type IdCellRangeSelection,
} from '../../core/cellRange';
import { providerMessages } from './locale';
import { readGridClipboardEvent, writeGridClipboard } from './gridClipboard';
import type { GridClipboardMountActions, GridClipboardViewIdentity } from './gridClipboard';
import {
  formatFormulaPropNumber,
  formatNumberCell as formatSharedNumberCell,
  formatPropNumber,
  progressBarMetrics,
  resolveDisplayLocale,
  scaleMetrics,
  validateNumericConstraint,
  type NumberDisplayFormat,
} from './numberFormatting';

const PROVIDER_ID = 'polaris-dados';

interface DraftBase {
  readonly rowId: string;
  readonly propertyId: string;
  readonly expectedRevision: string;
  blocked: 'stale' | 'readonly' | 'disabled' | null;
  errorCode: DataApiErrorCode | null;
  errorDetail: string | null;
}

interface NumberDraft extends DraftBase {
  readonly kind: 'number';
  readonly initialRawValue: string;
  rawValue: string;
  composing: boolean;
}

interface TextDraft extends DraftBase {
  readonly kind: 'text';
  /** The exact host value captured when the editor opened, including original CRLFs. */
  readonly initialRawValue: string;
  rawValue: string;
  /** The normalized value the textarea can display. */
  readonly initialVisibleValue: string;
  readonly schemaSignature: string;
  focused: boolean;
  composing: boolean;
  selectionStart: number | null;
  selectionEnd: number | null;
}

type CheckboxInitialValue =
  | { readonly kind: 'missing' }
  | { readonly kind: 'null' }
  | { readonly kind: 'boolean'; readonly value: boolean };

interface CheckboxDraft extends DraftBase {
  readonly kind: 'checkbox';
  readonly initialValue: CheckboxInitialValue;
  readonly schemaSignature: string;
  checked: boolean;
  cleared: boolean;
  touched: boolean;
  focused: boolean;
}

interface ContactDraft extends DraftBase {
  readonly kind: 'contact';
  readonly propType: ContactPropType;
  targetValue: string;
  labelValue: string;
}

interface ChoiceDraft extends DraftBase {
  readonly kind: 'choice';
  readonly multi: boolean;
  selectedIds: string[];
  searchQuery: string;
}

interface DateDraft extends DraftBase {
  readonly kind: 'date';
  rawValue: string;
  composing?: boolean;
}

interface DateTimeDraft extends DraftBase {
  readonly kind: 'datetime';
  rawValue: string;
  composing?: boolean;
}

interface DurationDraft extends DraftBase {
  readonly kind: 'duration';
  rawValue: string;
  composing?: boolean;
}

interface FileDraft extends DraftBase {
  readonly kind: 'file';
  readonly propType: 'file' | 'image';
  selectedPath: string;
  searchQuery: string;
}

interface RichTextDraft extends DraftBase {
  readonly kind: 'richText';
  readonly initialRawValue: string;
  rawValue: string;
}

type Draft =
  | NumberDraft
  | TextDraft
  | CheckboxDraft
  | ContactDraft
  | ChoiceDraft
  | DateDraft
  | DateTimeDraft
  | DurationDraft
  | FileDraft
  | RichTextDraft;

interface PendingFlush {
  readonly kind: 'cell' | 'history';
  errorDetail: string | null;
  retryAvailable: boolean;
}

interface GridFillInteraction {
  readonly sourceRange: IdCellRangeSelection;
  readonly sourceCells: readonly GridFillCellUpdate[];
  readonly expectedRevision: string;
  readonly expectedRowIds: readonly string[];
  readonly expectedColumnIds: readonly string[];
  readonly expectedView: GridFillViewIdentity | null;
  targetCell: IdCellCoord | null;
  mode: GridFillMode;
  plan: GridFillResult<GridFillPlan> | null;
  dragging: boolean;
  pointerId: number | null;
}

interface TextFocusReturnIntent {
  readonly sourceKey: string;
  readonly targetKey: string;
  canceled: boolean;
  cleanup: () => void;
}

interface PointerGesture {
  released: boolean;
  readonly afterClick: Array<() => void>;
}

interface StoredTextDraft {
  readonly version: 1;
  readonly phase: 'editing' | 'patching' | 'pending-flush';
  readonly databaseId: string;
  readonly rowId: string;
  readonly propertyId: string;
  readonly expectedRevision: string;
  readonly schemaSignature: string;
  readonly initialRawValue: string;
  readonly initialVisibleValue: string;
  readonly rawValue: string;
  readonly blocked: DraftBase['blocked'];
  readonly errorDetail: string | null;
  readonly focused: boolean;
  readonly selectionStart: number | null;
  readonly selectionEnd: number | null;
  readonly pendingFlushErrorDetail: string | null;
}

interface StoredCheckboxDraft {
  readonly version: 2;
  readonly kind: 'checkbox';
  readonly phase: 'editing' | 'patching' | 'pending-flush';
  readonly databaseId: string;
  readonly rowId: string;
  readonly propertyId: string;
  readonly expectedRevision: string;
  readonly schemaSignature: string;
  readonly initialValue: CheckboxInitialValue;
  readonly checked: boolean;
  readonly cleared?: boolean;
  readonly touched: boolean;
  readonly blocked: DraftBase['blocked'];
  readonly errorDetail: string | null;
  readonly focused: boolean;
  readonly pendingFlushErrorDetail: string | null;
}

interface RestoredTextDraft {
  readonly draft: TextDraft;
  readonly patchIntent: boolean;
  readonly pendingFlush: boolean;
  readonly pendingFlushErrorDetail: string | null;
}

interface RestoredCheckboxDraft {
  readonly draft: CheckboxDraft;
  readonly patchIntent: boolean;
  readonly pendingFlush: boolean;
  readonly pendingFlushErrorDetail: string | null;
}

function isCheckboxInitialValue(value: unknown): value is CheckboxInitialValue {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.kind === 'missing' || record.kind === 'null') return true;
  return record.kind === 'boolean' && typeof record.value === 'boolean';
}

function readCheckboxInitialValue(
  properties: Readonly<Record<string, unknown>>,
  propertyId: string,
): CheckboxInitialValue | null {
  if (!Object.hasOwn(properties, propertyId)) return { kind: 'missing' };
  const value = properties[propertyId];
  if (value === null) return { kind: 'null' };
  if (typeof value === 'boolean') return { kind: 'boolean', value };
  return null;
}

function sameCheckboxInitialValue(left: CheckboxInitialValue, right: CheckboxInitialValue): boolean {
  return (
    left.kind === right.kind &&
    (left.kind !== 'boolean' || (right.kind === 'boolean' && left.value === right.value))
  );
}

function restoreTextDraft(serialized: string, databaseId: string): RestoredTextDraft | null {
  try {
    const value: unknown = JSON.parse(serialized);
    if (typeof value !== 'object' || value === null) return null;
    const stored = value as Record<string, unknown>;
    if (
      stored.version !== 1 ||
      stored.databaseId !== databaseId ||
      (stored.phase !== 'editing' && stored.phase !== 'patching' && stored.phase !== 'pending-flush') ||
      typeof stored.rowId !== 'string' ||
      typeof stored.propertyId !== 'string' ||
      typeof stored.expectedRevision !== 'string' ||
      typeof stored.schemaSignature !== 'string' ||
      typeof stored.initialRawValue !== 'string' ||
      typeof stored.initialVisibleValue !== 'string' ||
      typeof stored.rawValue !== 'string' ||
      (stored.blocked !== null &&
        stored.blocked !== 'stale' &&
        stored.blocked !== 'readonly' &&
        stored.blocked !== 'disabled') ||
      (stored.errorDetail !== null && typeof stored.errorDetail !== 'string') ||
      typeof stored.focused !== 'boolean' ||
      (stored.selectionStart !== null &&
        (typeof stored.selectionStart !== 'number' || !Number.isInteger(stored.selectionStart))) ||
      (stored.selectionEnd !== null &&
        (typeof stored.selectionEnd !== 'number' || !Number.isInteger(stored.selectionEnd))) ||
      (stored.pendingFlushErrorDetail !== null && typeof stored.pendingFlushErrorDetail !== 'string')
    ) {
      return null;
    }
    const selectionStart = stored.selectionStart as number | null;
    const selectionEnd = stored.selectionEnd as number | null;
    const blocked = stored.blocked as DraftBase['blocked'];
    return {
      draft: {
        kind: 'text',
        rowId: stored.rowId,
        propertyId: stored.propertyId,
        expectedRevision: stored.expectedRevision,
        schemaSignature: stored.schemaSignature,
        initialRawValue: stored.initialRawValue,
        initialVisibleValue: stored.initialVisibleValue,
        rawValue: stored.rawValue,
        blocked,
        errorCode: blocked === 'stale' ? 'stale-revision' : blocked === 'readonly' ? 'host-readonly' : null,
        errorDetail: stored.errorDetail,
        focused: stored.focused,
        composing: false,
        selectionStart,
        selectionEnd,
      },
      patchIntent: stored.phase === 'patching',
      pendingFlush: stored.phase === 'pending-flush',
      pendingFlushErrorDetail: stored.pendingFlushErrorDetail,
    };
  } catch {
    return null;
  }
}

function restoreCheckboxDraft(serialized: string, databaseId: string): RestoredCheckboxDraft | null {
  try {
    const value: unknown = JSON.parse(serialized);
    if (typeof value !== 'object' || value === null) return null;
    const stored = value as Record<string, unknown>;
    if (
      stored.version !== 2 ||
      stored.kind !== 'checkbox' ||
      stored.databaseId !== databaseId ||
      (stored.phase !== 'editing' && stored.phase !== 'patching' && stored.phase !== 'pending-flush') ||
      typeof stored.rowId !== 'string' ||
      typeof stored.propertyId !== 'string' ||
      typeof stored.expectedRevision !== 'string' ||
      typeof stored.schemaSignature !== 'string' ||
      !isCheckboxInitialValue(stored.initialValue) ||
      typeof stored.checked !== 'boolean' ||
      typeof stored.touched !== 'boolean' ||
      (stored.blocked !== null &&
        stored.blocked !== 'stale' &&
        stored.blocked !== 'readonly' &&
        stored.blocked !== 'disabled') ||
      (stored.errorDetail !== null && typeof stored.errorDetail !== 'string') ||
      typeof stored.focused !== 'boolean' ||
      (stored.pendingFlushErrorDetail !== null && typeof stored.pendingFlushErrorDetail !== 'string')
    ) {
      return null;
    }
    const blocked = stored.blocked as DraftBase['blocked'];
    return {
      draft: {
        kind: 'checkbox',
        rowId: stored.rowId,
        propertyId: stored.propertyId,
        expectedRevision: stored.expectedRevision,
        schemaSignature: stored.schemaSignature,
        initialValue: stored.initialValue,
        checked: stored.checked,
        cleared: stored.cleared === true,
        touched: stored.touched,
        blocked,
        errorCode: blocked === 'stale' ? 'stale-revision' : blocked === 'readonly' ? 'host-readonly' : null,
        errorDetail: stored.errorDetail,
        focused: stored.focused,
      },
      patchIntent: stored.phase === 'patching',
      pendingFlush: stored.phase === 'pending-flush',
      pendingFlushErrorDetail: stored.pendingFlushErrorDetail,
    };
  } catch {
    return null;
  }
}

interface Notice {
  readonly kind: 'status' | 'error';
  readonly message: string;
  readonly detail?: string;
}

interface FocusSnapshot {
  readonly inside: boolean;
  readonly key: string | null;
  readonly selectionStart: number | null;
  readonly selectionEnd: number | null;
}

interface GridFocusSnapshot {
  readonly key: string | null;
  readonly cellKey: string;
}

interface LinkedViewDraft {
  readonly expectedRevision: string;
  title: string;
  columnOrder: string[];
  columnOrderTouched: boolean;
  filterPropertyId: string;
  filterValue: string;
  filterTouched: boolean;
  filterGroups: PolarisDadosFilterGroupSet | null;
  filterGroupsTouched: boolean;
  stale: boolean;
  staged: boolean;
  errorDetail: string | null;
}

interface PendingViewFlush {
  readonly kind: 'config' | 'history';
  readonly direction?: 'undo' | 'redo';
  errorDetail: string | null;
}

type CellDisplay = EvaluatedCell & {
  readonly text: string;
  readonly accessibleText: string;
  readonly selectOptionId?: string;
};

let nextViewFormId = 0;
let nextCheckboxStatusId = 0;
let nextFilterGroupId = 0;

/** Mount the Polaris Dados grid into the host-owned root. */
export function mountPolarisDados(
  context: DatabaseProviderContext,
  readDatabasePages?: () => readonly FormulaDatabasePage[],
  openPage?: (pageId: string) => void,
  hostActions?: LinkedViewHostActions,
  readFormulaDatabaseSnapshot?: (databaseId: string) => FormulaProjectionSnapshotResult,
  subscribeFormulaDatabaseChanges?: (listener: () => void) => () => void,
  gridFillActions?: GridFillMountActions,
  gridClipboardActions?: GridClipboardMountActions,
): () => void {
  const { element, databaseId, data, locale, editable, signal } = context;
  const transientState = context.transientState;
  const contextView: unknown = context.view;
  let viewVersionSupported = contextView === null || contextView === undefined;
  try {
    viewVersionSupported ||=
      typeof contextView === 'object' &&
      contextView !== null &&
      (contextView as { readonly version?: unknown }).version === 1;
  } catch {
    viewVersionSupported = false;
  }
  const unsupportedViewApi = contextView !== null && contextView !== undefined && !viewVersionSupported;
  const view: LinkedViewApi | null =
    viewVersionSupported && contextView ? (contextView as LinkedViewApi) : null;
  if (signal.aborted) return () => {};

  const document = element.ownerDocument;
  const messages = providerMessages(locale);
  const displayLocale = resolveDisplayLocale(locale);
  const previousAttributes = new Map<string, string | null>(
    ['data-provider', 'role', 'aria-label', 'tabindex'].map((name) => [name, element.getAttribute(name)]),
  );
  element.dataset.provider = PROVIDER_ID;
  element.setAttribute('role', 'region');
  element.setAttribute('aria-label', messages.region);
  element.setAttribute('tabindex', '0');

  const container = document.createElement('div');
  container.className = 'polaris-dados';
  container.dataset.providerContent = PROVIDER_ID;
  container.style.color = 'var(--morrow-text, inherit)';
  container.style.font = 'inherit';
  element.replaceChildren(container);

  let currentSnapshot: DataApiSnapshot | null = null;
  let currentViewSnapshot: LinkedViewSnapshot | null = null;
  const formulaScopes = new WeakMap<
    ReadySnapshot,
    { readonly signature: string; readonly scope: FormulaEvaluationScope }
  >();
  let formulaDependencyEpoch = 0;
  let draft: Draft | null = null;
  let viewDraft: LinkedViewDraft | null = null;
  let viewPanelOpen = false;
  let viewSubpanel: null | 'dependencies' | 'source' | 'remove' = null;
  let selectedSourceTargetId: string | null = null;
  let sourceChangeError: string | null = null;
  let removeViewError: string | null = null;
  let viewPendingFlush: PendingViewFlush | null = null;
  let viewBusy = false;
  let viewMutationInFlight = false;
  let localCollapsed: boolean | null = null;
  let localLayout: PolarisDadosViewLayout | null = null;
  let quickSearchDraft: string | null = null;
  let inlineTitleDraft: string | null = null;
  let openColumnMenuKey: string | null = null;
  let draggingColumnKey: string | null = null;
  let resizingColumn: { key: string; width: number } | null = null;
  const expandedCells = new Set<string>();
  const cellExpandKey = (rowId: string, columnId: string) => `${rowId}:${columnId}`;
  const expandFocusKey = (rowId: string, columnId: string) => `expand:${rowId}:${columnId}`;
  let cellRange: IdCellRangeSelection | null = null;
  let gridFill: GridFillInteraction | null = null;
  let dragAnchor: IdCellCoord | null = null;
  let isDraggingRange = false;
  let suppressNextRangeClick = false;
  let handledShiftPointerDown = false;
  let updatingRangeFocus = false;
  let pendingFlush: PendingFlush | null = null;
  let activeRichModal: RichCellModalController | null = null;
  const closeActiveRichModal = () => {
    if (!activeRichModal) return;
    const current = activeRichModal;
    activeRichModal = null;
    current.close();
  };
  let notice: Notice | null = null;
  let busy = false;
  let disposed = false;
  let unsubscribeData = () => {};
  let unsubscribeView = () => {};
  let unsubscribeFiles = () => {};
  let unsubscribeFormulaDatabaseChanges = () => {};
  const vaultFiles = hostActions?.vaultFiles ?? {
    listVaultFiles: () => {
      try {
        return getSession().listVaultFiles();
      } catch {
        return Promise.resolve([]);
      }
    },
    resolveVaultFile: (path: string) => resolveVaultFileInfo(path),
    openVaultFile: (path: string) => openSessionVaultFile(path),
    subscribeVaultFiles: (listener: () => void) => {
      try {
        return getSession().onFilesChange(listener);
      } catch {
        return () => {};
      }
    },
  };
  let restoreDraftFocusPending = false;
  let patchIntentPending = false;
  let restoreFocusScheduled = false;
  let textFocusReturnIntent: TextFocusReturnIntent | null = null;
  let pointerGesture: PointerGesture | null = null;
  const restoreFocusGeneration = Symbol('restore-text-focus');

  const clearTextFocusReturnIntent = (intent = textFocusReturnIntent) => {
    if (!intent || textFocusReturnIntent !== intent) return;
    intent.cleanup();
    textFocusReturnIntent = null;
  };

  const cancelTextFocusReturnIntent = (intent = textFocusReturnIntent) => {
    if (!intent || textFocusReturnIntent !== intent) return;
    intent.canceled = true;
    clearTextFocusReturnIntent(intent);
  };

  const createTextFocusReturnIntent = (sourceKey: string, targetKey: string): TextFocusReturnIntent => {
    cancelTextFocusReturnIntent();
    const intent: TextFocusReturnIntent = {
      sourceKey,
      targetKey,
      canceled: false,
      cleanup: () => {},
    };
    const cancel = () => cancelTextFocusReturnIntent(intent);
    const onFocusIn = (event: FocusEvent) => {
      const focusWindow = document.defaultView;
      const target = event.target;
      if (!focusWindow || !(target instanceof focusWindow.HTMLElement) || !element.contains(target)) {
        cancel();
        return;
      }
      const key = target.getAttribute('data-focus-key');
      if (key === intent.sourceKey) return;
      if (key === intent.targetKey) {
        clearTextFocusReturnIntent(intent);
        return;
      }
      cancel();
    };
    const onPointerDown = () => cancel();
    const onKeyDown = () => cancel();
    intent.cleanup = () => {
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
    textFocusReturnIntent = intent;
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return intent;
  };

  const onDocumentPointerDown = () => {
    pointerGesture = { released: false, afterClick: [] };
  };
  const onDocumentPointerMove = (event: PointerEvent) => {
    if (gridFill?.dragging && (gridFill.pointerId === null || gridFill.pointerId === event.pointerId)) {
      updateGridFillTarget(event);
      return;
    }
    if (!dragAnchor || disposed || signal.aborted) return;
    const table = container.querySelector<HTMLTableElement>('table.polaris-dados-grid');
    if (!table) return;
    const targetEl =
      event.target && typeof (event.target as Element).closest === 'function'
        ? (event.target as Element)
        : null;
    let cell = targetEl?.closest<HTMLTableCellElement>('td[data-row-id][data-col-id]') ?? null;
    if ((!cell || cell.closest('table') !== table) && typeof document.elementFromPoint === 'function') {
      const pointEl = document.elementFromPoint(event.clientX, event.clientY);
      cell = pointEl?.closest<HTMLTableCellElement>('td[data-row-id][data-col-id]') ?? null;
    }
    if (!cell || cell.closest('table') !== table) return;
    const rowId = cell.dataset.rowId;
    const colId = cell.dataset.colId;
    if (!rowId || !colId) return;
    if (!isDraggingRange && rowId === dragAnchor.rowId && colId === dragAnchor.colId) return;
    isDraggingRange = true;
    table.classList.add('is-cell-dragging');
    document.defaultView?.getSelection()?.removeAllRanges();
    cellRange = { anchor: dragAnchor, focus: { rowId, colId } };
    updatingRangeFocus = true;
    try {
      focusGridCell(cell, true);
    } finally {
      updatingRangeFocus = false;
    }
    syncGridRangeAttributes(table);
  };
  const onDocumentPointerUp = (event: PointerEvent) => {
    if (gridFill?.dragging && (gridFill.pointerId === null || gridFill.pointerId === event.pointerId)) {
      gridFill.dragging = false;
      gridFill.pointerId = null;
      if (!gridFill.targetCell) gridFill = null;
      render(false, gridFill ? 'grid-fill-copy' : null);
    }
    if (isDraggingRange) {
      suppressNextRangeClick = true;
      document.defaultView?.setTimeout(() => {
        suppressNextRangeClick = false;
      }, 0);
    }
    dragAnchor = null;
    isDraggingRange = false;
    container.querySelector<HTMLTableElement>('table.polaris-dados-grid')?.classList.remove('is-cell-dragging');
    const completedGesture = pointerGesture;
    if (!completedGesture) return;
    completedGesture.released = true;
    document.defaultView?.setTimeout(() => {
      if (pointerGesture === completedGesture) pointerGesture = null;
    }, 0);
  };
  const onDocumentPointerCancel = (event: PointerEvent) => {
    if (gridFill?.dragging && (gridFill.pointerId === null || gridFill.pointerId === event.pointerId)) {
      gridFill = null;
      render(false);
    }
    dragAnchor = null;
    isDraggingRange = false;
    suppressNextRangeClick = false;
    container.querySelector<HTMLTableElement>('table.polaris-dados-grid')?.classList.remove('is-cell-dragging');
    pointerGesture = null;
  };
  const onDocumentClick = () => {
    const completedGesture = pointerGesture;
    if (!completedGesture?.released) return;
    pointerGesture = null;
    for (const afterClick of completedGesture.afterClick) afterClick();
  };

  try {
    const serialized = transientState?.read();
    if (typeof serialized === 'string') {
      const restored =
        restoreCheckboxDraft(serialized, databaseId) ?? restoreTextDraft(serialized, databaseId);
      if (restored) {
        draft = restored.draft;
        patchIntentPending = restored.patchIntent;
        restoreDraftFocusPending = restored.draft.focused && !restored.pendingFlush;
        if (restored.pendingFlush) {
          pendingFlush = {
            kind: 'cell',
            errorDetail: restored.pendingFlushErrorDetail,
            retryAvailable: true,
          };
          notice = {
            kind: 'status',
            message: messages.pendingFlushRetry,
            detail: restored.pendingFlushErrorDetail ?? undefined,
          };
        } else if (restored.draft.blocked === 'stale') {
          notice = {
            kind: 'error',
            message: messages.staleDraft,
            detail: restored.draft.errorDetail ?? undefined,
          };
        }
      }
    }
  } catch {
    // The optional volatile slot may be absent or already revoked by the host.
  }

  const textSchemaSignature = (snapshot: ReadySnapshot): string => JSON.stringify(snapshot.schema.properties);

  const formulaScopeForRender = (snapshot: ReadySnapshot): FormulaEvaluationScope => {
    let databaseTitle: FormulaDatabaseTitleResolution = { status: 'unavailable' };
    let databasePages: readonly FormulaDatabasePage[] = [];
    if (readDatabasePages) {
      try {
        databasePages = readDatabasePages();
        databaseTitle = resolveFormulaDatabaseTitle(snapshot.databaseId, databasePages);
      } catch {
        databaseTitle = { status: 'unavailable' };
      }
    }
    if (databasePages.length === 0) {
      databasePages = [{ id: snapshot.databaseId, title: '', kind: 'database' }];
    }
    const signature = JSON.stringify([databaseTitle, databasePages, formulaDependencyEpoch]);
    const cached = formulaScopes.get(snapshot);
    if (cached?.signature === signature) return cached.scope;
    const scope = createFormulaEvaluationScope(snapshot, databaseTitle, {
      databasePages,
      readDatabaseSnapshot: readFormulaDatabaseSnapshot,
      resolveNamedReference: (binding, documentEvaluationContext) => {
        const state = getSession().getState();
        const value = resolveNamedFormulaBinding(binding, state, (pageId, resultId) =>
          documentFormulaResult(pageId, resultId, state, undefined, undefined, undefined, documentEvaluationContext),
        );
        if (value === undefined) throw new Error(`Bound named reference “${binding.source}” is unavailable.`);
        return value;
      },
      namedReferenceSignature: (binding) => namedFormulaBindingSignature(binding, getSession().getState()),
    });
    formulaScopes.set(snapshot, { signature, scope });
    return scope;
  };

  const checkpointDraft = () => {
    if (draft?.kind === 'text') {
      const stored: StoredTextDraft = {
        version: 1,
        phase: pendingFlush?.kind === 'cell' ? 'pending-flush' : patchIntentPending ? 'patching' : 'editing',
        databaseId,
        rowId: draft.rowId,
        propertyId: draft.propertyId,
        expectedRevision: draft.expectedRevision,
        schemaSignature: draft.schemaSignature,
        initialRawValue: draft.initialRawValue,
        initialVisibleValue: draft.initialVisibleValue,
        rawValue: draft.rawValue,
        blocked: draft.blocked,
        errorDetail: draft.errorDetail,
        focused: draft.focused,
        selectionStart: draft.selectionStart,
        selectionEnd: draft.selectionEnd,
        pendingFlushErrorDetail: pendingFlush?.kind === 'cell' ? pendingFlush.errorDetail : null,
      };
      try {
        transientState?.write(JSON.stringify(stored));
      } catch {
        // A revoked generation cannot update the host's retained slot.
      }
      return;
    }
    if (draft?.kind !== 'checkbox') return;
    const stored: StoredCheckboxDraft = {
      version: 2,
      kind: 'checkbox',
      phase: pendingFlush?.kind === 'cell' ? 'pending-flush' : patchIntentPending ? 'patching' : 'editing',
      databaseId,
      rowId: draft.rowId,
      propertyId: draft.propertyId,
      expectedRevision: draft.expectedRevision,
      schemaSignature: draft.schemaSignature,
      initialValue: draft.initialValue,
      checked: draft.checked,
      ...(draft.cleared ? { cleared: true } : {}),
      touched: draft.touched,
      blocked: draft.blocked,
      errorDetail: draft.errorDetail,
      focused: draft.focused,
      pendingFlushErrorDetail: pendingFlush?.kind === 'cell' ? pendingFlush.errorDetail : null,
    };
    try {
      transientState?.write(JSON.stringify(stored));
    } catch {
      // A revoked generation cannot update the host's retained slot.
    }
  };

  const clearDraftCheckpoint = () => {
    try {
      transientState?.write(undefined);
    } catch {
      // A revoked generation cannot update the host's retained slot.
    }
  };

  const restoreDraftFocus = () => {
    if (
      disposed ||
      signal.aborted ||
      !restoreDraftFocusPending ||
      (draft?.kind !== 'text' && draft?.kind !== 'checkbox') ||
      pendingFlush
    )
      return;
    const restoredDraft = draft;
    const target = [...container.querySelectorAll<HTMLElement>('[data-focus-key]')].find(
      (candidate) =>
        candidate.getAttribute('data-focus-key') ===
        focusKey('input', restoredDraft.rowId, restoredDraft.propertyId),
    );
    if (!target || !element.isConnected) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement && active !== target) {
      restoreDraftFocusPending = false;
      return;
    }

    const selectionStart = restoredDraft.kind === 'text' ? restoredDraft.selectionStart : null;
    const selectionEnd = restoredDraft.kind === 'text' ? restoredDraft.selectionEnd : null;
    restoreDraftFocusPending = false;
    target.focus({ preventScroll: true });
    if (target.tagName !== 'TEXTAREA') return;
    const textarea = target as HTMLTextAreaElement;
    if (selectionStart === null || selectionEnd === null) return;
    const start = Math.max(0, Math.min(selectionStart, textarea.value.length));
    const end = Math.max(start, Math.min(selectionEnd, textarea.value.length));
    try {
      textarea.setSelectionRange(start, end);
    } catch {
      // The host may use a textarea implementation without selection support.
    }
  };

  const scheduleDraftFocusRestore = () => {
    if (restoreFocusScheduled || !restoreDraftFocusPending) return;
    restoreFocusScheduled = true;
    const generationSignal = signal;
    const generation = restoreFocusGeneration;
    queueMicrotask(() => {
      restoreFocusScheduled = false;
      if (generationSignal !== signal || generation !== restoreFocusGeneration || generationSignal.aborted)
        return;
      restoreDraftFocus();
    });
  };

  const draftWriteBlocked = () =>
    !draft ||
    draft.blocked === 'stale' ||
    draft.blocked === 'disabled' ||
    !editable ||
    busy ||
    !!pendingFlush ||
    currentSnapshot?.status !== 'ready';

  const checkboxDraftReadonly = () =>
    draft?.kind !== 'checkbox' ||
    draft.blocked !== null ||
    !editable ||
    busy ||
    pendingFlush?.kind === 'cell' ||
    currentSnapshot?.status !== 'ready' ||
    currentSnapshot.readonly ||
    typeof data.patchCheckboxCell !== 'function';

  const checkboxDraftIndeterminate = (activeDraft: CheckboxDraft) =>
    activeDraft.cleared || (activeDraft.initialValue.kind !== 'boolean' && !activeDraft.touched);

  const checkboxDraftWriteBlocked = () =>
    checkboxDraftReadonly() ||
    (draft?.kind === 'checkbox' &&
      !draft.cleared &&
      draft.initialValue.kind !== 'boolean' &&
      !draft.touched);

  const checkboxDraftStatus = (activeDraft: CheckboxDraft) => {
    const selected = activeDraft.cleared
      ? messages.blank
      : activeDraft.checked
        ? messages.trueValue
        : messages.falseValue;
    if (activeDraft.blocked !== null) {
      const value = activeDraft.touched
        ? selected
        : activeDraft.initialValue.kind === 'missing'
          ? messages.missing
          : activeDraft.initialValue.kind === 'null'
            ? messages.blank
            : selected;
      return messages.checkboxDraftValue(value);
    }
    if (activeDraft.touched || activeDraft.initialValue.kind === 'boolean')
      return messages.checkboxWillSave(selected);
    if (activeDraft.initialValue.kind === 'missing') return messages.checkboxInitialMissing;
    return messages.checkboxInitialNull;
  };

  const textDraftReadonly = () =>
    draft?.kind !== 'text' ||
    draft.blocked === 'stale' ||
    draft.blocked === 'readonly' ||
    draft.blocked === 'disabled' ||
    !editable ||
    busy ||
    pendingFlush?.kind === 'cell' ||
    currentSnapshot?.status !== 'ready' ||
    currentSnapshot.readonly;

  const captureFocus = (): FocusSnapshot => {
    const active = document.activeElement;
    if (!active || !element.contains(active)) {
      return { inside: false, key: null, selectionStart: null, selectionEnd: null };
    }
    let selectionStart: number | null = null;
    let selectionEnd: number | null = null;
    if (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') {
      try {
        const control = active as HTMLInputElement | HTMLTextAreaElement;
        selectionStart = control.selectionStart;
        selectionEnd = control.selectionEnd;
      } catch {
        // Number inputs do not expose selection ranges in every WebView.
      }
    }
    return {
      inside: true,
      key: active.getAttribute('data-focus-key'),
      selectionStart,
      selectionEnd,
    };
  };

  const focusGridCell = (cell: HTMLTableCellElement, preventScroll = false): void => {
    const editButton = [...cell.querySelectorAll<HTMLButtonElement>('button[data-action="edit"]')].find(
      (button) => !button.disabled && button.getAttribute('aria-disabled') !== 'true' && button.tabIndex >= 0,
    );
    const target = editButton ?? cell;
    if (preventScroll) target.focus({ preventScroll: true });
    else target.focus();
  };

  const captureGridFocus = (table: HTMLTableElement | null): GridFocusSnapshot | null => {
    const active = document.activeElement;
    if (!table || !(active instanceof document.defaultView!.HTMLElement) || !table.contains(active))
      return null;
    const cell = active.closest<HTMLTableCellElement>('td[data-focus-key]');
    if (!cell || cell.closest('table') !== table) return null;
    if (
      active !== cell &&
      !active.matches('button[data-action="edit"], button[data-action="toggle-expand"]')
    )
      return null;
    return { key: active.getAttribute('data-focus-key'), cellKey: cell.getAttribute('data-focus-key')! };
  };

  const focusGridTarget = (target: HTMLElement): HTMLElement | null => {
    updatingRangeFocus = true;
    try {
      if (target.matches('td[data-focus-key]')) focusGridCell(target as HTMLTableCellElement, true);
      else if (
        target instanceof document.defaultView!.HTMLButtonElement &&
        target.matches('button[data-action="edit"]') &&
        (target.disabled || target.getAttribute('aria-disabled') === 'true' || target.tabIndex < 0)
      ) {
        return null;
      } else target.focus({ preventScroll: true });
      const active = document.activeElement;
      return active instanceof document.defaultView!.HTMLElement &&
        (target === active || target.contains(active))
        ? active
        : null;
    } finally {
      updatingRangeFocus = false;
    }
  };

  const restoreGridFocus = (
    snapshot: GridFocusSnapshot,
    table = container.querySelector<HTMLTableElement>('table.polaris-dados-grid'),
  ): HTMLElement | null => {
    const target =
      table && snapshot.key
        ? [...table.querySelectorAll<HTMLElement>('[data-focus-key]')].find(
            (candidate) => candidate.getAttribute('data-focus-key') === snapshot.key,
          )
        : undefined;
    if (target) {
      const focused = focusGridTarget(target);
      if (focused) return focused;
    }
    const cell = table
      ? [...table.querySelectorAll<HTMLTableCellElement>('td[data-focus-key]')].find(
          (candidate) => candidate.getAttribute('data-focus-key') === snapshot.cellKey,
        )
      : undefined;
    if (cell) {
      const focused = focusGridTarget(cell);
      if (focused) return focused;
    }
    element.focus({ preventScroll: true });
    return document.activeElement === element ? element : null;
  };

  const restoreFocusSelection = (target: HTMLElement, focus: FocusSnapshot): void => {
    if (
      (target.tagName !== 'INPUT' && target.tagName !== 'TEXTAREA') ||
      focus.selectionStart === null ||
      focus.selectionEnd === null
    ) {
      return;
    }
    try {
      const control = target as HTMLInputElement | HTMLTextAreaElement;
      const start = Math.max(0, Math.min(focus.selectionStart, control.value.length));
      const end = Math.max(start, Math.min(focus.selectionEnd, control.value.length));
      control.setSelectionRange(start, end);
    } catch {
      // Number inputs do not expose selection ranges in every WebView.
    }
  };

  const render = (focusRoot = false, focusOverride: string | null = null, preserveUnkeyedFocus = false) => {
    if (disposed) return;
    const focus = captureFocus();
    const gridFocus = captureGridFocus(container.querySelector<HTMLTableElement>('table.polaris-dados-grid'));
    const restoreDraft =
      restoreDraftFocusPending &&
      (draft?.kind === 'text' || draft?.kind === 'checkbox') &&
      !pendingFlush &&
      !focusOverride;
    const fragment = document.createDocumentFragment();

    if (unsupportedViewApi) {
      fragment.append(statusNode('error', messages.unsupportedViewApi));
    } else if (view) {
      fragment.append(renderViewToolbar());
      if (viewPanelOpen) fragment.append(renderViewSettingsPanel());
      if (currentViewSnapshot?.status === 'missing') {
        fragment.append(statusNode('error', messages.noDatabase));
      } else if (currentViewSnapshot?.status === 'unsupported') {
        fragment.append(statusNode('error', messages.noDatabase, currentViewSnapshot.diagnostic.message));
      } else if (!currentViewSnapshot) {
        fragment.append(statusNode('status', messages.loading));
      } else if (currentViewSnapshot.sourceStatus.status !== 'available') {
        fragment.append(
          statusNode('error', messages.noDatabase, currentViewSnapshot.sourceStatus.diagnostic?.message),
        );
      } else if (!currentSnapshot) {
        fragment.append(statusNode('status', messages.loading));
      } else if (currentSnapshot.status === 'missing') {
        fragment.append(statusNode('error', messages.noDatabase));
      } else if (currentSnapshot.status === 'unsupported') {
        fragment.append(statusNode('error', messages.noDatabase, currentSnapshot.diagnostic));
      } else if (currentViewSnapshot.status === 'ready') {
        const readySnapshot = currentSnapshot;
        if (readySnapshot?.status === 'ready') {
          const projection = linkedProjection(readySnapshot, currentViewSnapshot.config);
          container.dataset.viewCollapsed = projection.collapsed ? 'true' : 'false';
          if (!projection.collapsed) {
            fragment.append(renderLinkedBody(readySnapshot, currentViewSnapshot.config));
            if (projection.filterUnavailable) fragment.append(statusNode('status', messages.filterUnavailable));
            if (
              currentViewSnapshot.config.columnOrder.some(
                (id) =>
                  id !== POLARIS_DADOS_ROW_TITLE_COLUMN &&
                  !readySnapshot.schema.properties.some((property) => property.id === id),
              )
            ) {
              fragment.append(statusNode('status', messages.unavailableColumnReferences));
            }
          }
        }
      }
      if (currentViewSnapshot?.status === 'ready' && currentViewSnapshot.readonly) {
        fragment.append(statusNode('status', messages.readonly, currentViewSnapshot.diagnostic?.message));
      }
    } else if (!currentSnapshot) {
      fragment.append(statusNode('status', messages.loading));
    } else if (currentSnapshot.status === 'missing') {
      fragment.append(statusNode('error', messages.noDatabase));
    } else if (currentSnapshot.status === 'unsupported') {
      fragment.append(statusNode('error', messages.noDatabase, currentSnapshot.diagnostic));
    } else {
      fragment.append(renderGrid(currentSnapshot));
    }
    if (!view) appendSnapshotNotice(fragment, currentSnapshot);
    if (draft && !pendingFlush && !draftIsVisible(currentSnapshot))
      fragment.append(renderDetachedDraftNotice());
    appendCurrentNotice(fragment);
    container.replaceChildren(fragment);
    const activeGridTable = container.querySelector<HTMLTableElement>('table.polaris-dados-grid');
    if (activeGridTable) syncGridRangeAttributes(activeGridTable);
    syncGridFillControls();

    if (focusRoot) {
      element.focus({ preventScroll: true });
      return;
    }
    if (restoreDraft) {
      if (element.isConnected) restoreDraftFocus();
      else scheduleDraftFocusRestore();
      return;
    }
    if (!focus.inside && !focusOverride) return;
    const key = focusOverride ?? focus.key;
    if (key) {
      const target = [...container.querySelectorAll<HTMLElement>('[data-focus-key]')].find(
        (candidate) => candidate.getAttribute('data-focus-key') === key,
      );
      const focusedTarget = target ? focusGridTarget(target) : null;
      if (focusedTarget) {
        restoreFocusSelection(focusedTarget, focus);
        return;
      }
      if (gridFocus) {
        const restored = restoreGridFocus(gridFocus);
        if (restored) restoreFocusSelection(restored, focus);
      }
      return;
    }
    if (gridFocus) {
      const restored = restoreGridFocus(gridFocus);
      if (restored) restoreFocusSelection(restored, focus);
      return;
    }
    if (preserveUnkeyedFocus) return;
    if (document.activeElement !== element) element.focus({ preventScroll: true });
  };

  const effectiveCollapsed = (): boolean =>
    currentViewSnapshot?.status === 'ready'
      ? (localCollapsed ?? currentViewSnapshot.config.collapsed === true)
      : false;

  const effectiveLayout = (): PolarisDadosViewLayout =>
    currentViewSnapshot?.status === 'ready'
      ? (localLayout ?? currentViewSnapshot.config.layout ?? 'table')
      : 'table';

  const rowTitleLabelFor = (snapshot: ReadySnapshot): string =>
    snapshot.schema.titleLabel?.trim() || messages.rowTitleColumn;

  const linkedProjection = (snapshot: ReadySnapshot, config: LinkedViewConfig) =>
    projectLinkedView(snapshot, config, rowTitleLabelFor(snapshot), {
      ...(quickSearchDraft !== null ? { searchOverride: quickSearchDraft } : {}),
      ...(localCollapsed !== null ? { collapsedOverride: localCollapsed } : {}),
      ...(localLayout !== null ? { layoutOverride: localLayout } : {}),
      formulaScope: formulaScopeForRender(snapshot),
    });

  const isLinkedReadOnly = (): boolean =>
    currentViewSnapshot?.status !== 'ready' ||
    currentViewSnapshot.readonly ||
    !editable ||
    currentSnapshot?.status !== 'ready' ||
    currentSnapshot.readonly;

  const activeLinkedFilterCount = (config: LinkedViewConfig): number => {
    const effectiveSearch = quickSearchDraft ?? config.search ?? '';
    return countSavedFilterRules(config) + (effectiveSearch.trim() ? 1 : 0);
  };

  const renderChevronIcon = (collapsed: boolean): SVGSVGElement => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', collapsed ? 'm9 18 6-6-6-6' : 'm6 9 6 6 6-6');
    svg.append(path);
    return svg;
  };

  const renderLayoutSelect = (
    action: 'view-layout' | 'view-options-layout',
    currentLayout: PolarisDadosViewLayout,
    disabled: boolean,
  ): HTMLSelectElement => {
    const select = document.createElement('select');
    select.className = 'text-input small polaris-dados-layout-select';
    select.dataset.action = action;
    select.dataset.focusKey = action;
    select.setAttribute('aria-label', messages.layoutLabel);
    select.title = messages.layoutLabel;
    const layouts: ReadonlyArray<readonly [PolarisDadosViewLayout, string]> = [
      ['table', messages.layoutTable],
      ['list', messages.layoutList],
      ['gallery', messages.layoutGallery],
    ];
    for (const [value, label] of layouts) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      select.append(option);
    }
    select.value = currentLayout;
    select.disabled = disabled;
    select.addEventListener('change', () => {
      const nextLayout = select.value as PolarisDadosViewLayout;
      if (isLinkedReadOnly()) {
        localLayout = nextLayout;
        render(false, action);
        return;
      }
      localLayout = null;
      void commitLinkedConfigPatch({ layout: nextLayout }, action);
    });
    return select;
  };

  const createFilterStateBanner = (
    config: LinkedViewConfig,
    disabled: boolean,
  ): HTMLElement => {
    const stateBar = document.createElement('div');
    stateBar.className = 'db-filter-state';
    stateBar.dataset.viewFilterState = 'true';
    stateBar.setAttribute('role', 'status');
    const savedCount = countSavedFilterRules(config);
    const effectiveSearch = quickSearchDraft ?? config.search ?? '';
    const hasQuick = effectiveSearch.trim().length > 0;
    const totalCount = savedCount + (hasQuick ? 1 : 0);

    const summary = document.createElement('span');
    summary.textContent = messages.activeFilters(totalCount);
    stateBar.append(summary);

    if (savedCount > 0) {
      const savedBadge = document.createElement('span');
      savedBadge.className = 'db-saved-filter-badge';
      savedBadge.dataset.viewSavedFilter = 'true';
      savedBadge.textContent = messages.savedFiltersCount(savedCount);
      stateBar.append(savedBadge);
    }

    if (hasQuick) {
      const quickBadge = document.createElement('span');
      quickBadge.className = 'db-quick-filter-badge';
      quickBadge.dataset.viewQuickFilter = 'true';
      quickBadge.textContent = `${messages.quickFilterActive}: ${effectiveSearch.trim()}`;
      stateBar.append(quickBadge);

      const clearQuickBtn = document.createElement('button');
      clearQuickBtn.type = 'button';
      clearQuickBtn.className = 'link-button';
      clearQuickBtn.dataset.action = 'view-clear-quick-filter';
      clearQuickBtn.dataset.focusKey = 'view-clear-quick-filter';
      clearQuickBtn.textContent = messages.clearQuickFilter;
      clearQuickBtn.disabled = disabled;
      clearQuickBtn.addEventListener('pointerdown', (event) => {
        event.preventDefault();
      });
      clearQuickBtn.addEventListener('click', () => {
        void clearQuickFilter();
      });
      stateBar.append(clearQuickBtn);
    }

    const clearButton = document.createElement('button');
    clearButton.type = 'button';
    clearButton.className = 'link-button';
    clearButton.dataset.action = 'view-clear-filters';
    clearButton.dataset.focusKey = 'view-clear-filters';
    clearButton.textContent = messages.clearFilters;
    clearButton.disabled = disabled;
    clearButton.addEventListener('pointerdown', (event) => {
      event.preventDefault();
    });
    clearButton.addEventListener('click', () => {
      void clearLinkedFilters();
    });
    stateBar.append(clearButton);
    return stateBar;
  };

  const refreshToolbarFilterState = () => {
    const toolbar = container.querySelector<HTMLElement>('[data-view-toolbar="true"]');
    if (!toolbar || currentViewSnapshot?.status !== 'ready') return;
    const config = currentViewSnapshot.config;
    const count = activeLinkedFilterCount(config);
    const collapsed = effectiveCollapsed();
    toolbar.querySelector('[data-view-filter-state="true"]')?.remove();
    if (!collapsed && count > 0) {
      toolbar.append(createFilterStateBanner(config, viewBusy || !!viewPendingFlush || !!draft));
    }
    const optionsButton = toolbar.querySelector<HTMLButtonElement>('[data-action="view-settings-toggle"]');
    if (optionsButton) {
      optionsButton.querySelector('.db-options-count')?.remove();
      if (count > 0) {
        const badge = document.createElement('span');
        badge.className = 'db-options-count';
        badge.setAttribute('aria-hidden', 'true');
        badge.textContent = String(count);
        optionsButton.append(badge);
      }
    }
  };

  const commitInlineTitle = () => {
    if (inlineTitleDraft === null || currentViewSnapshot?.status !== 'ready') return;
    const nextTitle = inlineTitleDraft;
    inlineTitleDraft = null;
    if (nextTitle === currentViewSnapshot.config.title) return;
    if (isLinkedReadOnly()) return;
    void commitLinkedConfigPatch({ title: nextTitle }, 'view-inline-title');
  };

  const commitQuickSearch = () => {
    if (quickSearchDraft === null || currentViewSnapshot?.status !== 'ready') return;
    const nextSearch = quickSearchDraft;
    if (isLinkedReadOnly()) return;
    quickSearchDraft = null;
    if (nextSearch === (currentViewSnapshot.config.search ?? '')) {
      refreshToolbarFilterState();
      return;
    }
    void commitLinkedConfigPatch({ search: nextSearch }, 'view-quick-search');
  };

  const clearQuickFilter = async () => {
    if (currentViewSnapshot?.status !== 'ready') return;
    quickSearchDraft = null;
    const config = currentViewSnapshot.config;
    const input = container.querySelector<HTMLInputElement>('[data-action="view-quick-search"]');
    if (input) input.value = '';
    if ((config.search ?? '').length > 0 && !isLinkedReadOnly()) {
      await commitLinkedConfigPatch({ search: '' }, 'view-quick-search');
      return;
    }
    refreshToolbarFilterState();
    if (currentSnapshot?.status === 'ready') refreshLinkedTable();
  };

  const clearSavedFilters = async () => {
    if (currentViewSnapshot?.status !== 'ready' || isLinkedReadOnly()) return;
    const config = currentViewSnapshot.config;
    const hasSaved = config.filter !== null || (config.filterGroups?.groups.length ?? 0) > 0;
    if (!hasSaved) return;
    if (viewDraft) {
      viewDraft.filterPropertyId = '';
      viewDraft.filterValue = '';
      viewDraft.filterTouched = false;
      viewDraft.filterGroups = null;
      viewDraft.filterGroupsTouched = false;
    }
    await commitLinkedConfigPatch({ filter: null, filterGroups: null }, 'view-settings-toggle');
  };

  const clearLinkedFilters = async () => {
    if (currentViewSnapshot?.status !== 'ready') return;
    quickSearchDraft = null;
    const config = currentViewSnapshot.config;
    const hasPersisted =
      config.filter !== null ||
      (config.filterGroups?.groups.length ?? 0) > 0 ||
      (config.search ?? '').length > 0;
    if (hasPersisted && !isLinkedReadOnly()) {
      if (viewDraft) {
        viewDraft.filterPropertyId = '';
        viewDraft.filterValue = '';
        viewDraft.filterTouched = false;
        viewDraft.filterGroups = null;
        viewDraft.filterGroupsTouched = false;
      }
      await commitLinkedConfigPatch(
        { filter: null, filterGroups: null, search: '' },
        'view-quick-search',
      );
      return;
    }
    const input = container.querySelector<HTMLInputElement>('[data-action="view-quick-search"]');
    if (input) input.value = '';
    refreshToolbarFilterState();
    if (currentSnapshot?.status === 'ready') refreshLinkedTable();
  };

  const renderViewToolbar = (): HTMLElement => {
    const toolbar = document.createElement('div');
    toolbar.dataset.viewToolbar = 'true';
    toolbar.className = 'polaris-dados-view-toolbar';
    const readyConfig = currentViewSnapshot?.status === 'ready' ? currentViewSnapshot.config : null;
    const collapsed = effectiveCollapsed();
    const hideTitle = readyConfig?.hideTitle === true;
    const layout = effectiveLayout();
    const readOnly = isLinkedReadOnly();
    const controlLocked =
      currentViewSnapshot?.status !== 'ready' ||
      viewBusy ||
      !!viewPendingFlush ||
      !!viewDraft?.staged ||
      !!draft;

    const heading = document.createElement('div');
    heading.className = 'polaris-dados-view-heading';

    const collapseToggle = document.createElement('button');
    collapseToggle.type = 'button';
    collapseToggle.className = 'icon-button tiny polaris-dados-collapse-toggle';
    collapseToggle.dataset.action = 'view-collapse-toggle';
    collapseToggle.dataset.focusKey = 'view-collapse-toggle';
    collapseToggle.setAttribute('aria-expanded', String(!collapsed));
    collapseToggle.setAttribute('aria-label', collapsed ? messages.expandView : messages.collapseView);
    collapseToggle.title = collapsed ? messages.expandView : messages.collapseView;
    collapseToggle.disabled = controlLocked;
    collapseToggle.append(renderChevronIcon(collapsed));
    collapseToggle.addEventListener('click', () => {
      const nextCollapsed = !effectiveCollapsed();
      if (readOnly) {
        localCollapsed = nextCollapsed;
        render(false, 'view-collapse-toggle');
        return;
      }
      localCollapsed = null;
      void commitLinkedConfigPatch({ collapsed: nextCollapsed }, 'view-collapse-toggle');
    });
    heading.append(collapseToggle);

    if (!hideTitle) {
      if (readyConfig && !readOnly) {
        const titleInput = document.createElement('input');
        titleInput.type = 'text';
        titleInput.className = 'text-input small polaris-dados-view-title-input';
        titleInput.dataset.action = 'view-inline-title';
        titleInput.dataset.focusKey = 'view-inline-title';
        titleInput.setAttribute('aria-label', messages.viewTitleLabel);
        titleInput.value = inlineTitleDraft ?? readyConfig.title;
        titleInput.readOnly = controlLocked;
        titleInput.addEventListener('input', () => {
          inlineTitleDraft = titleInput.value;
        });
        titleInput.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            commitInlineTitle();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            inlineTitleDraft = null;
            titleInput.value = readyConfig.title;
            titleInput.blur();
          }
        });
        titleInput.addEventListener('blur', () => {
          commitInlineTitle();
        });
        heading.append(titleInput);
      } else {
        const title = document.createElement('strong');
        title.className = 'polaris-dados-view-title';
        title.textContent = readyConfig ? readyConfig.title : messages.viewSettings;
        title.dataset.viewTitle = 'true';
        heading.append(title);
      }
    }
    toolbar.append(heading);

    const tools = document.createElement('div');
    tools.className = 'polaris-dados-view-tools db-tools';
    if (!collapsed && readyConfig) {
      tools.append(renderLayoutSelect('view-layout', layout, controlLocked));

      const searchLabel = document.createElement('label');
      searchLabel.className = 'db-search polaris-dados-search';
      const searchInput = document.createElement('input');
      searchInput.type = 'search';
      searchInput.className = 'text-input small';
      searchInput.dataset.action = 'view-quick-search';
      searchInput.dataset.focusKey = 'view-quick-search';
      searchInput.setAttribute('aria-label', messages.searchRows);
      searchInput.placeholder = messages.searchRows;
      searchInput.value = quickSearchDraft ?? readyConfig.search ?? '';
      searchInput.disabled = controlLocked;
      searchInput.addEventListener('input', () => {
        quickSearchDraft = searchInput.value;
        refreshToolbarFilterState();
        if (currentSnapshot?.status === 'ready') refreshLinkedTable();
      });
      searchInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          commitQuickSearch();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          quickSearchDraft = null;
          searchInput.value = readyConfig.search ?? '';
          refreshToolbarFilterState();
          if (currentSnapshot?.status === 'ready') refreshLinkedTable();
        }
      });
      searchLabel.append(searchInput);
      tools.append(searchLabel);
    }

    const activeCount = readyConfig ? activeLinkedFilterCount(readyConfig) : 0;
    const settings = document.createElement('button');
    settings.type = 'button';
    settings.className = `text-tool db-options-button${viewPanelOpen ? ' is-active' : ''}`;
    settings.dataset.action = 'view-settings-toggle';
    settings.dataset.focusKey = 'view-settings-toggle';
    settings.setAttribute('aria-haspopup', 'dialog');
    settings.setAttribute('aria-expanded', String(viewPanelOpen));
    settings.disabled = controlLocked;
    const settingsLabel = document.createElement('span');
    settingsLabel.textContent = messages.options;
    settings.append(settingsLabel);
    if (activeCount > 0) {
      const badge = document.createElement('span');
      badge.className = 'db-options-count';
      badge.setAttribute('aria-hidden', 'true');
      badge.textContent = String(activeCount);
      settings.append(badge);
    }
    settings.addEventListener('click', toggleViewSettings);
    tools.append(settings);
    toolbar.append(tools);

    if (!collapsed && readyConfig && activeCount > 0) {
      toolbar.append(createFilterStateBanner(readyConfig, controlLocked));
    }

    return toolbar;
  };

  const viewFormId = `polaris-view-${++nextViewFormId}`;

  const renderViewSettingsPanel = (): HTMLElement => {
    const panel = document.createElement('section');
    panel.className = 'polaris-dados-view-panel db-panel';
    panel.dataset.viewSettings = 'true';
    panel.dataset.viewOptionsMenu = 'true';
    panel.setAttribute('aria-label', messages.options);
    if (currentViewSnapshot?.status !== 'ready') {
      panel.append(statusNode('error', messages.noDatabase));
      return panel;
    }
    const config = currentViewSnapshot.config;
    const active = viewDraft;
    const properties = currentSnapshot?.status === 'ready' ? currentSnapshot.schema.properties : [];
    const filter = config.filter;
    const filterProperty = filter
      ? properties.find((property) => property.id === filter.propertyId && property.type === 'number')
      : null;
    const filterUnavailable = !!filter && !filterProperty;
    const readOnly = isLinkedReadOnly();
    const lockOptions = viewBusy || !!viewPendingFlush || !!draft;

    const optionsMenu = document.createElement('div');
    optionsMenu.className = 'db-options-menu';

    const openSourceBtn = document.createElement('button');
    openSourceBtn.type = 'button';
    openSourceBtn.className = 'db-options-item';
    openSourceBtn.dataset.action = 'view-open-source';
    openSourceBtn.dataset.focusKey = 'view-open-source';
    openSourceBtn.textContent = messages.openSource;
    openSourceBtn.disabled = !openPage;
    openSourceBtn.addEventListener('click', () => {
      openPage?.(databaseId);
    });
    optionsMenu.append(openSourceBtn);

    const hideTitleLabel = document.createElement('label');
    hideTitleLabel.className = 'db-options-toggle';
    const hideTitleSpan = document.createElement('span');
    hideTitleSpan.textContent = messages.hideTitle;
    const hideTitleCheck = document.createElement('input');
    hideTitleCheck.type = 'checkbox';
    hideTitleCheck.dataset.action = 'view-hide-title';
    hideTitleCheck.dataset.focusKey = 'view-hide-title';
    hideTitleCheck.checked = config.hideTitle === true;
    hideTitleCheck.disabled = readOnly || lockOptions;
    hideTitleCheck.addEventListener('change', () => {
      void commitLinkedConfigPatch({ hideTitle: hideTitleCheck.checked }, 'view-hide-title');
    });
    hideTitleLabel.append(hideTitleSpan, hideTitleCheck);
    optionsMenu.append(hideTitleLabel);

    const collapseLabel = document.createElement('label');
    collapseLabel.className = 'db-options-toggle';
    const collapseSpan = document.createElement('span');
    collapseSpan.textContent = messages.collapseView;
    const collapseCheck = document.createElement('input');
    collapseCheck.type = 'checkbox';
    collapseCheck.dataset.action = 'view-collapse-option';
    collapseCheck.dataset.focusKey = 'view-collapse-option';
    collapseCheck.checked = effectiveCollapsed();
    collapseCheck.disabled = lockOptions;
    collapseCheck.addEventListener('change', () => {
      if (readOnly) {
        localCollapsed = collapseCheck.checked;
        render(false, 'view-collapse-option');
        return;
      }
      localCollapsed = null;
      void commitLinkedConfigPatch({ collapsed: collapseCheck.checked }, 'view-collapse-option');
    });
    collapseLabel.append(collapseSpan, collapseCheck);
    optionsMenu.append(collapseLabel);

    const layoutRow = document.createElement('div');
    layoutRow.className = 'db-options-toggle';
    const layoutText = document.createElement('span');
    layoutText.textContent = messages.layoutLabel;
    layoutRow.append(layoutText, renderLayoutSelect('view-options-layout', effectiveLayout(), lockOptions));
    optionsMenu.append(layoutRow);

    if (effectiveLayout() === 'table') {
      const frozenRow = document.createElement('label');
      frozenRow.className = 'db-options-toggle';
      const frozenText = document.createElement('span');
      frozenText.textContent = messages.frozenColumnsLabel;
      const frozenSelect = document.createElement('select');
      frozenSelect.className = 'text-input small polaris-dados-layout-select';
      frozenSelect.dataset.action = 'view-frozen-columns';
      frozenSelect.dataset.focusKey = 'view-frozen-columns';
      frozenSelect.setAttribute('aria-label', messages.frozenColumnsLabel);
      frozenSelect.disabled = readOnly || lockOptions;
      const currentFrozen = config.frozenColumns ?? 0;
      for (const count of [0, 1, 2, 3, 4] as const) {
        const opt = document.createElement('option');
        opt.value = String(count);
        opt.textContent =
          count === 0
            ? messages.frozenNone
            : count === 1
              ? messages.frozenFirst
              : messages.frozenCount(count);
        opt.selected = currentFrozen === count;
        frozenSelect.append(opt);
      }
      frozenSelect.value = String(currentFrozen);
      frozenSelect.addEventListener('change', () => {
        const nextFrozen = Math.min(
          POLARIS_DADOS_MAX_FROZEN_COLUMNS,
          Math.max(0, Number(frozenSelect.value) || 0),
        ) as PolarisDadosFrozenCount;
        void commitLinkedConfigPatch({ frozenColumns: nextFrozen }, 'view-frozen-columns');
      });
      frozenRow.append(frozenText, frozenSelect);
      optionsMenu.append(frozenRow);

      const rowHeightRow = document.createElement('label');
      rowHeightRow.className = 'db-options-toggle';
      const rowHeightText = document.createElement('span');
      rowHeightText.textContent = messages.rowHeightLabel;
      const rowHeightSelect = document.createElement('select');
      rowHeightSelect.className = 'text-input small polaris-dados-layout-select';
      rowHeightSelect.dataset.action = 'view-row-height';
      rowHeightSelect.dataset.focusKey = 'view-row-height';
      rowHeightSelect.setAttribute('aria-label', messages.rowHeightLabel);
      rowHeightSelect.disabled = readOnly || lockOptions;
      const currentRowHeight = config.rowHeight ?? 'normal';
      for (const [val, label] of [
        ['compact', messages.rowHeightCompact],
        ['normal', messages.rowHeightNormal],
        ['tall', messages.rowHeightTall],
      ] as const) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = label;
        opt.selected = currentRowHeight === val;
        rowHeightSelect.append(opt);
      }
      rowHeightSelect.value = currentRowHeight;
      rowHeightSelect.addEventListener('change', () => {
        const value = rowHeightSelect.value;
        const nextRowHeight: PolarisDadosRowHeight =
          value === 'compact' || value === 'tall' ? value : 'normal';
        void commitLinkedConfigPatch({ rowHeight: nextRowHeight }, 'view-row-height');
      });
      rowHeightRow.append(rowHeightText, rowHeightSelect);
      optionsMenu.append(rowHeightRow);
    }

    if (activeLinkedFilterCount(config) > 0) {
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'db-options-item';
      clearBtn.dataset.action = 'view-options-clear-filters';
      clearBtn.dataset.focusKey = 'view-options-clear-filters';
      clearBtn.textContent = messages.clearFilters;
      clearBtn.disabled = lockOptions || (readOnly && quickSearchDraft === null);
      clearBtn.addEventListener('click', () => {
        void clearLinkedFilters();
      });
      optionsMenu.append(clearBtn);
    }

    if (countSavedFilterRules(config) > 0) {
      const clearSavedBtn = document.createElement('button');
      clearSavedBtn.type = 'button';
      clearSavedBtn.className = 'db-options-item';
      clearSavedBtn.dataset.action = 'view-clear-saved-filters';
      clearSavedBtn.dataset.focusKey = 'view-clear-saved-filters';
      clearSavedBtn.textContent = messages.clearSavedFilters;
      clearSavedBtn.disabled = lockOptions || readOnly;
      clearSavedBtn.addEventListener('click', () => {
        void clearSavedFilters();
      });
      optionsMenu.append(clearSavedBtn);
    }

    if (hostActions) {
      const depSeparator = document.createElement('div');
      depSeparator.className = 'db-options-separator';
      optionsMenu.append(depSeparator);

      const inspection = hostActions.inspectDependencies();
      const impactCount = inspection
        ? inspection.siblingLinkedViews.length +
          inspection.officialEmbeds.length +
          inspection.sourceMap.incomingRelations.length +
          inspection.sourceMap.formulas.length
        : 0;
      const hostWritable = hostActions.isHostWritable();

      const depsBtn = document.createElement('button');
      depsBtn.type = 'button';
      depsBtn.className = `db-options-item${viewSubpanel === 'dependencies' ? ' is-active' : ''}`;
      depsBtn.dataset.action = 'view-dependencies-toggle';
      depsBtn.dataset.focusKey = 'view-dependencies-toggle';
      depsBtn.setAttribute('aria-expanded', String(viewSubpanel === 'dependencies'));
      depsBtn.disabled = lockOptions;
      const depsLabel = document.createElement('span');
      depsLabel.textContent = messages.dependencies;
      depsBtn.append(depsLabel);
      if (impactCount > 0) {
        const badge = document.createElement('span');
        badge.className = 'db-options-item-badge';
        badge.textContent = String(impactCount);
        depsBtn.append(badge);
      }
      depsBtn.addEventListener('click', () => {
        viewSubpanel = viewSubpanel === 'dependencies' ? null : 'dependencies';
        sourceChangeError = null;
        removeViewError = null;
        render(false, 'view-dependencies-toggle');
      });
      optionsMenu.append(depsBtn);

      const sourceBtn = document.createElement('button');
      sourceBtn.type = 'button';
      sourceBtn.className = `db-options-item${viewSubpanel === 'source' ? ' is-active' : ''}`;
      sourceBtn.dataset.action = 'view-change-source-toggle';
      sourceBtn.dataset.focusKey = 'view-change-source-toggle';
      sourceBtn.setAttribute('aria-expanded', String(viewSubpanel === 'source'));
      sourceBtn.textContent = messages.changeSource;
      sourceBtn.disabled = lockOptions || !hostWritable;
      sourceBtn.addEventListener('click', () => {
        viewSubpanel = viewSubpanel === 'source' ? null : 'source';
        sourceChangeError = null;
        removeViewError = null;
        render(false, 'view-change-source-toggle');
      });
      optionsMenu.append(sourceBtn);

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = `db-options-item is-danger${viewSubpanel === 'remove' ? ' is-active' : ''}`;
      removeBtn.dataset.action = 'view-remove-toggle';
      removeBtn.dataset.focusKey = 'view-remove-toggle';
      removeBtn.setAttribute('aria-expanded', String(viewSubpanel === 'remove'));
      removeBtn.textContent = messages.removeThisView;
      removeBtn.disabled = lockOptions || !hostWritable;
      removeBtn.addEventListener('click', () => {
        viewSubpanel = viewSubpanel === 'remove' ? null : 'remove';
        sourceChangeError = null;
        removeViewError = null;
        render(false, 'view-remove-toggle');
      });
      optionsMenu.append(removeBtn);
    }

    const separator = document.createElement('div');
    separator.className = 'db-options-separator';
    optionsMenu.append(separator);
    panel.append(optionsMenu);

    if (hostActions && viewSubpanel === 'dependencies') {
      panel.append(renderDependenciesSubpanel(hostActions.inspectDependencies(), properties));
    } else if (hostActions && viewSubpanel === 'source') {
      panel.append(renderChangeSourceSubpanel(hostActions, config, lockOptions));
    } else if (hostActions && viewSubpanel === 'remove') {
      panel.append(renderRemoveViewSubpanel(hostActions, config, lockOptions));
    }

    const form = document.createElement('form');
    form.dataset.viewSettingsForm = 'true';
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void saveViewDraft();
    });
    form.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !viewDraft?.staged && !viewPendingFlush) {
        event.preventDefault();
        event.stopPropagation();
        cancelViewDraft();
      }
    });

    const titleLabel = document.createElement('label');
    titleLabel.htmlFor = `${viewFormId}-title`;
    titleLabel.textContent = messages.viewTitleLabel;
    const titleInput = document.createElement('input');
    titleInput.id = `${viewFormId}-title`;
    titleInput.type = 'text';
    titleInput.autocomplete = 'off';
    titleInput.value = active?.title ?? config.title;
    titleInput.disabled = readOnly || !active;
    titleInput.readOnly = !!active?.stale || !!active?.staged || !!draft || viewBusy || !!viewPendingFlush;
    titleInput.dataset.action = 'view-title';
    titleInput.addEventListener('input', () => {
      if (viewDraft) viewDraft.title = titleInput.value;
    });
    form.append(titleLabel, titleInput);

    const priority = document.createElement('fieldset');
    priority.dataset.viewPriorityList = 'true';
    const priorityLegend = document.createElement('legend');
    priorityLegend.textContent = messages.columnPriority;
    priority.append(priorityLegend);
    const priorityHint = document.createElement('p');
    priorityHint.textContent = messages.columnPriorityHint;
    priority.append(priorityHint);
    const priorityItems = document.createElement('div');
    priorityItems.dataset.viewPriorityItems = 'true';
    priority.append(priorityItems);
    renderPriorityItems(
      priorityItems,
      properties,
      active?.columnOrder ?? [...config.columnOrder],
      readOnly || !active || active.stale || active.staged || !!draft || viewBusy,
    );
    form.append(priority);
    ensureMissingColumnControls(
      form,
      properties,
      active?.columnOrder ?? config.columnOrder,
      readOnly || !active || active.stale || active.staged || !!draft || viewBusy,
    );

    const filterFieldset = document.createElement('fieldset');
    const filterLegend = document.createElement('legend');
    filterLegend.textContent = messages.filterLabel;
    filterFieldset.append(filterLegend);
    const filterPropertyLabel = document.createElement('label');
    filterPropertyLabel.htmlFor = `${viewFormId}-filter-property`;
    filterPropertyLabel.textContent = messages.filterPropertyLabel;
    const filterSelect = document.createElement('select');
    filterSelect.id = `${viewFormId}-filter-property`;
    filterSelect.dataset.action = 'view-filter-property';
    const none = document.createElement('option');
    none.value = '';
    none.textContent = messages.filterNone;
    filterSelect.append(none);
    const currentFilterId = active?.filterPropertyId ?? filter?.propertyId ?? '';
    const validFilter = properties.some(
      (property) => property.id === currentFilterId && property.type === 'number',
    );
    if (filterUnavailable && !active?.filterTouched) {
      const unavailable = document.createElement('option');
      unavailable.value = currentFilterId;
      unavailable.dataset.unavailable = 'true';
      unavailable.textContent = messages.unavailableProperty;
      unavailable.disabled = true;
      filterSelect.append(unavailable);
    }
    for (const property of properties.filter((candidate) => candidate.type === 'number')) {
      const option = document.createElement('option');
      option.value = property.id;
      option.textContent = property.name;
      filterSelect.append(option);
    }
    filterSelect.value = validFilter || (filterUnavailable && !active?.filterTouched) ? currentFilterId : '';
    filterSelect.disabled = readOnly || !active || active.stale || active.staged || !!draft || viewBusy;
    filterSelect.addEventListener('change', () => {
      if (!viewDraft || filterSelect.selectedOptions[0]?.dataset.unavailable === 'true') return;
      viewDraft.filterPropertyId = filterSelect.value;
      viewDraft.filterTouched = true;
      refreshViewFilterValueState();
    });
    filterFieldset.append(filterPropertyLabel, filterSelect);

    const filterValueLabel = document.createElement('label');
    filterValueLabel.htmlFor = `${viewFormId}-filter-value`;
    filterValueLabel.textContent = messages.filterValueLabel;
    const filterValue = document.createElement('input');
    filterValue.id = `${viewFormId}-filter-value`;
    filterValue.type = 'number';
    filterValue.step = 'any';
    filterValue.value = active?.filterValue ?? (filter ? String(filter.value) : '');
    filterValue.dataset.action = 'view-filter-value';
    filterValue.disabled = readOnly || !active || !validFilter;
    filterValue.readOnly = !!active?.stale || !!active?.staged || !!draft || viewBusy || !!viewPendingFlush;
    filterValue.addEventListener('input', () => {
      if (!viewDraft) return;
      viewDraft.filterValue = filterValue.value;
      viewDraft.filterTouched = true;
    });
    filterFieldset.append(filterValueLabel, filterValue);
    if (filterUnavailable && !active?.filterTouched) {
      const warning = document.createElement('p');
      warning.setAttribute('role', 'status');
      warning.dataset.viewFilterWarning = 'true';
      warning.textContent = messages.filterUnavailable;
      filterFieldset.append(warning);
    }
    form.append(filterFieldset);

    const filterGroupsFieldset = document.createElement('fieldset');
    filterGroupsFieldset.className = 'polaris-dados-filter-groups';
    filterGroupsFieldset.dataset.viewFilterGroups = 'true';
    const filterGroupsLegend = document.createElement('legend');
    filterGroupsLegend.textContent = messages.filterGroupsTitle;
    filterGroupsFieldset.append(filterGroupsLegend);
    const filterGroupsBody = document.createElement('div');
    filterGroupsBody.dataset.viewFilterGroupsBody = 'true';
    filterGroupsFieldset.append(filterGroupsBody);
    renderFilterGroupsBuilder(
      filterGroupsBody,
      properties,
      readOnly || !active || active.stale || active.staged || !!draft || viewBusy,
    );
    form.append(filterGroupsFieldset);

    if (currentSnapshot?.status === 'ready') {
      panel.append(renderColumnsOptionsSection(currentSnapshot, config, readOnly || lockOptions));
    }

    const history = document.createElement('div');
    const undo = document.createElement('button');
    undo.type = 'button';
    undo.dataset.action = 'view-undo';
    undo.dataset.focusKey = 'view-undo';
    undo.textContent = messages.undoView;
    undo.disabled =
      currentViewSnapshot.readonly ||
      !editable ||
      viewBusy ||
      !!viewPendingFlush ||
      !!draft ||
      !currentViewSnapshot.history.canUndo;
    undo.addEventListener('click', () => void applyViewHistory('undo'));
    const redo = document.createElement('button');
    redo.type = 'button';
    redo.dataset.action = 'view-redo';
    redo.dataset.focusKey = 'view-redo';
    redo.textContent = messages.redoView;
    redo.disabled =
      currentViewSnapshot.readonly ||
      !editable ||
      viewBusy ||
      !!viewPendingFlush ||
      !!draft ||
      !currentViewSnapshot.history.canRedo;
    redo.addEventListener('click', () => void applyViewHistory('redo'));
    history.append(undo, redo);
    form.append(history);

    const actions = document.createElement('div');
    const save = document.createElement('button');
    save.type = 'submit';
    save.dataset.action = 'view-save';
    save.dataset.focusKey = 'view-save';
    save.textContent = messages.save;
    save.disabled = readOnly || !active || active.stale || active.staged || !!draft || viewBusy;
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.dataset.action = 'view-cancel';
    cancel.dataset.focusKey = 'view-cancel';
    cancel.textContent = messages.cancel;
    cancel.disabled = !active || active.staged || viewBusy;
    cancel.addEventListener('click', cancelViewDraft);
    actions.append(save, cancel);
    form.append(actions);
    panel.append(form);
    return panel;
  };

  const renderDependencyListBlock = (
    heading: string,
    sectionKey: string,
    items: readonly string[],
  ): HTMLElement | null => {
    if (items.length === 0) return null;
    const block = document.createElement('div');
    block.className = 'db-dependency-group';
    block.dataset.dependencySection = sectionKey;
    const title = document.createElement('strong');
    title.className = 'db-dependency-heading';
    title.textContent = `${heading} (${items.length})`;
    const list = document.createElement('ul');
    list.className = 'db-dependency-list';
    for (const entry of items) {
      const li = document.createElement('li');
      li.textContent = entry;
      list.append(li);
    }
    block.append(title, list);
    return block;
  };

  const renderDependenciesSubpanel = (
    inspection: LinkedViewDependencyInspection | null,
    properties: readonly ProviderProperty[],
  ): HTMLElement => {
    const box = document.createElement('section');
    box.className = 'db-dependency-subpanel';
    box.dataset.viewDependenciesPanel = 'true';
    box.setAttribute('aria-label', messages.dependenciesTitle);

    const heading = document.createElement('h4');
    heading.className = 'db-dependency-title';
    heading.textContent = messages.dependenciesTitle;
    box.append(heading);

    if (!inspection) {
      const empty = document.createElement('p');
      empty.className = 'muted small';
      empty.textContent = messages.dependenciesNone;
      box.append(empty);
      return box;
    }

    const propNames = new Map(properties.map((p) => [p.id, p.name]));
    const summary = document.createElement('p');
    summary.className = 'muted small';
    summary.textContent = messages.dependenciesSourceSummary(
      inspection.sourceMap.databaseTitle,
      inspection.sourceMap.rowCount,
      inspection.sourceMap.propertyCount,
    );
    box.append(summary);

    const linkedItems = inspection.sourceMap.linkedViews.map((item) => {
      const isCurrent = item.pageId === inspection.pageId && item.viewId === inspection.viewId;
      const refs = item.referencedPropertyIds
        .map((id) => propNames.get(id) ?? id)
        .join(', ');
      const suffix = refs ? ` [${refs}]` : '';
      return `${item.pageTitle} → ${item.title || item.viewId}${isCurrent ? ` (${messages.dependenciesCurrentTag})` : ''}${suffix}`;
    });
    const embedItems = inspection.officialEmbeds.map((item) =>
      `${item.pageTitle} → ![[${item.label}${item.anchor ? `#${item.anchor}` : ''}]]`,
    );
    const relationItems = [
      ...inspection.sourceMap.incomingRelations.map(
        (rel) => `${rel.databaseTitle}.${rel.propertyName} → ${inspection.sourceMap.databaseTitle}`,
      ),
      ...inspection.sourceMap.outgoingRelations.map(
        (rel) => `${inspection.sourceMap.databaseTitle}.${rel.propertyName} → ${rel.targetDatabaseId}`,
      ),
    ];
    const formulaItems = inspection.sourceMap.formulas.map(
      (formula) =>
        `${formula.scope === 'cross-database' ? `${formula.databaseTitle}.` : ''}${formula.propertyName}: ${formula.formula}`,
    );

    const blocks = [
      renderDependencyListBlock(messages.dependenciesLinkedViews, 'linked-views', linkedItems),
      renderDependencyListBlock(messages.dependenciesOfficialEmbeds, 'official-embeds', embedItems),
      renderDependencyListBlock(messages.dependenciesRelations, 'relations', relationItems),
      renderDependencyListBlock(messages.dependenciesFormulas, 'formulas', formulaItems),
    ].filter((node): node is HTMLElement => node !== null);

    if (blocks.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'muted small';
      empty.textContent = messages.dependenciesNone;
      box.append(empty);
    } else {
      for (const block of blocks) box.append(block);
    }
    return box;
  };

  const formatSourceAssessmentMessage = (
    assessment: ReturnType<LinkedViewHostActions['previewSourceChange']>,
  ): string => {
    if (assessment.blocker === 'host-protected') return messages.sourceBlockedHost;
    if (assessment.blocker === 'target-protected') {
      return messages.sourceBlockedProtected(assessment.targetTitle ?? assessment.targetDatabaseId);
    }
    if (assessment.blocker === 'target-not-database') {
      return messages.sourceBlockedNotDatabase(assessment.targetTitle ?? assessment.targetDatabaseId);
    }
    if (assessment.blocker === 'target-missing' || assessment.blocker === 'target-trashed') {
      return messages.sourceBlockedMissing;
    }
    if (assessment.blocker === 'incompatible-schema' || assessment.blocker === 'target-unsupported') {
      return messages.sourceBlockedIncompatible(assessment.reasons);
    }
    if (assessment.sameSource) return messages.sourceSameNotice;
    return messages.sourceCompatibleHint(assessment.targetTitle ?? assessment.targetDatabaseId);
  };

  const renderChangeSourceSubpanel = (
    actions: LinkedViewHostActions,
    config: LinkedViewConfig,
    lockOptions: boolean,
  ): HTMLElement => {
    const box = document.createElement('section');
    box.className = 'db-dependency-subpanel';
    box.dataset.viewSourcePanel = 'true';
    box.setAttribute('aria-label', messages.changeSource);

    const heading = document.createElement('h4');
    heading.className = 'db-dependency-title';
    heading.textContent = messages.changeSource;
    box.append(heading);

    const inspection = actions.inspectDependencies();
    if (inspection) {
      const siblingCount = inspection.siblingLinkedViews.length + inspection.officialEmbeds.length;
      if (siblingCount > 0) {
        const impactNote = document.createElement('p');
        impactNote.className = 'muted small';
        impactNote.dataset.viewSourceImpact = 'true';
        impactNote.textContent = messages.removeViewSiblingsPreserved(siblingCount);
        box.append(impactNote);
      }
    }

    const candidates = actions.listSourceCandidates(config);
    if (candidates.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'muted small';
      empty.textContent = messages.sourceNoOtherDatabases;
      box.append(empty);
      return box;
    }

    const defaultCandidate =
      candidates.find((c) => c.id === selectedSourceTargetId)?.id ??
      candidates.find((c) => c.id !== databaseId)?.id ??
      candidates[0]!.id;
    selectedSourceTargetId = defaultCandidate;

    const targetLabel = document.createElement('label');
    targetLabel.className = 'db-dependency-field';
    const labelSpan = document.createElement('span');
    labelSpan.textContent = messages.sourceTargetLabel;
    const select = document.createElement('select');
    select.className = 'text-input small';
    select.dataset.action = 'view-source-target';
    select.dataset.focusKey = 'view-source-target';
    select.disabled = lockOptions;
    for (const candidate of candidates) {
      const option = document.createElement('option');
      option.value = candidate.id;
      const tags: string[] = [];
      if (candidate.id === databaseId) tags.push(messages.dependenciesCurrentTag);
      if (candidate.protected) tags.push(messages.dependenciesProtectedTag);
      option.textContent = tags.length > 0 ? `${candidate.title} (${tags.join(', ')})` : candidate.title;
      select.append(option);
    }
    select.value = defaultCandidate;
    targetLabel.append(labelSpan, select);
    box.append(targetLabel);

    const preview = document.createElement('p');
    preview.dataset.viewSourcePreview = 'true';
    box.append(preview);

    const buttonsRow = document.createElement('div');
    buttonsRow.className = 'db-dependency-actions';
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'button small';
    confirmBtn.dataset.action = 'view-source-confirm';
    confirmBtn.dataset.focusKey = 'view-source-confirm';
    confirmBtn.textContent = messages.sourceConfirmChange;

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'button small';
    cancelBtn.dataset.action = 'view-source-cancel';
    cancelBtn.dataset.focusKey = 'view-source-cancel';
    cancelBtn.textContent = messages.cancel;
    cancelBtn.disabled = lockOptions;
    cancelBtn.addEventListener('click', () => {
      viewSubpanel = null;
      sourceChangeError = null;
      render(false, 'view-change-source-toggle');
    });

    const syncPreview = () => {
      const targetId = select.value;
      selectedSourceTargetId = targetId;
      const assessment = actions.previewSourceChange(config, targetId);
      const hostWritable = actions.isHostWritable();
      preview.className = assessment.allowed && hostWritable ? 'muted small' : 'db-dependency-alert';
      preview.setAttribute('role', assessment.allowed && hostWritable ? 'status' : 'alert');
      if (!hostWritable) {
        preview.dataset.viewSourceBlocked = 'true';
        preview.textContent = messages.sourceBlockedHost;
      } else if (sourceChangeError) {
        preview.dataset.viewSourceBlocked = 'true';
        preview.textContent = sourceChangeError;
      } else {
        if (!assessment.allowed && !assessment.sameSource) preview.dataset.viewSourceBlocked = 'true';
        else delete preview.dataset.viewSourceBlocked;
        preview.textContent = formatSourceAssessmentMessage(assessment);
      }
      const allowed = hostWritable && assessment.allowed && !lockOptions;
      confirmBtn.disabled = !allowed;
      confirmBtn.dataset.compatibleDisabled = String(!hostWritable || !assessment.allowed);
    };

    select.addEventListener('change', () => {
      sourceChangeError = null;
      syncPreview();
    });

    confirmBtn.addEventListener('click', () => {
      void (async () => {
        if (viewBusy || lockOptions) return;
        const targetId = select.value;
        viewBusy = true;
        refreshViewFormState();
        const result = await actions.changeSource(targetId);
        if (signal.aborted || disposed) return;
        viewBusy = false;
        if (!result.ok) {
          sourceChangeError = result.message ?? messages.saveError('');
          notice = { kind: 'error', message: sourceChangeError, detail: result.message };
          refreshCurrentNotice();
          syncPreview();
          refreshViewFormState();
          return;
        }
        viewSubpanel = null;
        sourceChangeError = null;
        viewPanelOpen = false;
        viewDraft = null;
        notice = {
          kind: 'status',
          message: messages.sourceChangedNotice(result.assessment?.targetTitle ?? targetId),
        };
        render();
      })();
    });

    syncPreview();
    buttonsRow.append(confirmBtn, cancelBtn);
    box.append(buttonsRow);
    return box;
  };

  const renderRemoveViewSubpanel = (
    actions: LinkedViewHostActions,
    config: LinkedViewConfig,
    lockOptions: boolean,
  ): HTMLElement => {
    const box = document.createElement('section');
    box.className = 'db-dependency-subpanel';
    box.dataset.viewRemovePanel = 'true';
    box.setAttribute('aria-label', messages.removeViewTitle);

    const heading = document.createElement('h4');
    heading.className = 'db-dependency-title';
    heading.textContent = messages.removeViewTitle;
    box.append(heading);

    const inspection = actions.inspectDependencies();
    const preview = document.createElement('p');
    preview.className = 'muted small';
    preview.dataset.viewRemovePreview = 'true';
    preview.textContent = messages.removeViewImpactSummary(
      config.title || messages.unnamedDatabase,
      inspection?.pageTitle ?? '',
      inspection?.sourceMap.databaseTitle ?? databaseId,
    );
    box.append(preview);

    if (inspection) {
      const siblingCount = inspection.siblingLinkedViews.length + inspection.officialEmbeds.length;
      if (siblingCount > 0) {
        const siblingNote = document.createElement('p');
        siblingNote.className = 'muted small';
        siblingNote.dataset.viewRemoveSiblings = 'true';
        siblingNote.textContent = messages.removeViewSiblingsPreserved(siblingCount);
        box.append(siblingNote);
      }
    }

    const hostWritable = actions.isHostWritable();
    if (!hostWritable || removeViewError) {
      const alert = document.createElement('p');
      alert.className = 'db-dependency-alert';
      alert.setAttribute('role', 'alert');
      alert.dataset.viewRemoveBlocked = 'true';
      alert.textContent = removeViewError ?? messages.removeViewBlockedHost;
      box.append(alert);
    }

    const buttonsRow = document.createElement('div');
    buttonsRow.className = 'db-dependency-actions';
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'button small danger';
    confirmBtn.dataset.action = 'view-remove-confirm';
    confirmBtn.dataset.focusKey = 'view-remove-confirm';
    confirmBtn.textContent = messages.removeViewConfirm;
    confirmBtn.disabled = lockOptions || !hostWritable;
    confirmBtn.addEventListener('click', () => {
      void (async () => {
        if (viewBusy || lockOptions) return;
        viewBusy = true;
        refreshViewFormState();
        const result = await actions.removeView();
        if (signal.aborted || disposed) return;
        viewBusy = false;
        if (!result.ok) {
          removeViewError = result.message ?? messages.removeViewBlockedHost;
          notice = { kind: 'error', message: removeViewError, detail: result.message };
          refreshCurrentNotice();
          render(false, 'view-remove-toggle');
        }
      })();
    });

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'button small';
    cancelBtn.dataset.action = 'view-remove-cancel';
    cancelBtn.dataset.focusKey = 'view-remove-cancel';
    cancelBtn.textContent = messages.cancel;
    cancelBtn.disabled = lockOptions;
    cancelBtn.addEventListener('click', () => {
      viewSubpanel = null;
      removeViewError = null;
      render(false, 'view-remove-toggle');
    });

    buttonsRow.append(confirmBtn, cancelBtn);
    box.append(buttonsRow);
    return box;
  };

  const cloneDraftFilterGroups = (
    groups: LinkedViewDeepReadonly<PolarisDadosFilterGroupSet> | null | undefined,
  ): PolarisDadosFilterGroupSet | null => {
    if (!groups || groups.groups.length === 0) return null;
    return {
      combinator: groups.combinator,
      groups: groups.groups.map((group) => ({
        id: group.id,
        combinator: group.combinator,
        rules: group.rules.map((rule) => ({ ...rule })),
      })),
    };
  };

  const columnTypeForId = (
    propertyId: string,
    properties: readonly ProviderProperty[],
  ): ProviderProperty['type'] | typeof ROW_TITLE_COLUMN_KEY => {
    if (propertyId === ROW_TITLE_COLUMN_KEY) return ROW_TITLE_COLUMN_KEY;
    return properties.find((candidate) => candidate.id === propertyId)?.type ?? 'text';
  };

  const renderFilterGroupsBuilder = (
    target: HTMLElement,
    properties: readonly ProviderProperty[],
    disabled: boolean,
  ) => {
    target.replaceChildren();
    const activeGroups = viewDraft?.filterGroups ?? null;
    const defaultPropId = properties[0]?.id ?? ROW_TITLE_COLUMN_KEY;
    const defaultType = columnTypeForId(defaultPropId, properties);

    const rootControls = document.createElement('div');
    rootControls.className = 'polaris-dados-filter-groups-header';
    const combinatorLabel = document.createElement('label');
    combinatorLabel.className = 'polaris-dados-filter-combinator';
    const combinatorText = document.createElement('span');
    combinatorText.textContent = messages.filterCombinatorLabel;
    const rootSelect = document.createElement('select');
    rootSelect.className = 'text-input small';
    rootSelect.dataset.action = 'view-filter-root-combinator';
    rootSelect.dataset.focusKey = 'view-filter-root-combinator';
    rootSelect.disabled = disabled || !activeGroups || activeGroups.groups.length === 0;
    for (const [val, label] of [
      ['and', messages.filterCombinatorAnd],
      ['or', messages.filterCombinatorOr],
    ] as const) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      rootSelect.append(opt);
    }
    rootSelect.value = activeGroups?.combinator ?? 'and';
    rootSelect.addEventListener('change', () => {
      if (!viewDraft || !viewDraft.filterGroups) return;
      viewDraft.filterGroups = {
        ...viewDraft.filterGroups,
        combinator: rootSelect.value as PolarisDadosFilterCombinator,
      };
      viewDraft.filterGroupsTouched = true;
    });
    combinatorLabel.append(combinatorText, rootSelect);
    rootControls.append(combinatorLabel);

    const addGroupBtn = document.createElement('button');
    addGroupBtn.type = 'button';
    addGroupBtn.className = 'button small';
    addGroupBtn.dataset.action = 'view-filter-add-group';
    addGroupBtn.dataset.focusKey = 'view-filter-add-group';
    addGroupBtn.textContent = messages.filterAddGroup;
    addGroupBtn.disabled = disabled;
    addGroupBtn.addEventListener('click', () => {
      if (!viewDraft) return;
      const base = viewDraft.filterGroups ?? { combinator: 'and' as const, groups: [] };
      const newGroup: PolarisDadosFilterGroup = {
        id: `fg-${++nextFilterGroupId}`,
        combinator: 'and',
        rules: [{ propertyId: defaultPropId, op: defaultOperatorForType(defaultType), value: '' }],
      };
      viewDraft.filterGroups = {
        combinator: base.combinator,
        groups: [...base.groups, newGroup],
      };
      viewDraft.filterGroupsTouched = true;
      renderFilterGroupsBuilder(target, properties, disabled);
    });
    rootControls.append(addGroupBtn);
    target.append(rootControls);

    if (!activeGroups || activeGroups.groups.length === 0) return;

    activeGroups.groups.forEach((group, groupIndex) => {
      const groupEl = document.createElement('div');
      groupEl.className = 'polaris-dados-filter-group';
      groupEl.dataset.filterGroupId = group.id;

      const groupHeader = document.createElement('div');
      groupHeader.className = 'polaris-dados-filter-group-head';
      const groupTitle = document.createElement('strong');
      groupTitle.textContent = messages.filterGroupLabel(groupIndex + 1);
      const groupComb = document.createElement('select');
      groupComb.className = 'text-input small';
      groupComb.dataset.action = 'view-filter-group-combinator';
      groupComb.dataset.groupId = group.id;
      groupComb.dataset.focusKey = `view-filter-group-combinator:${group.id}`;
      groupComb.disabled = disabled;
      for (const [val, label] of [
        ['and', messages.filterCombinatorAnd],
        ['or', messages.filterCombinatorOr],
      ] as const) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = label;
        groupComb.append(opt);
      }
      groupComb.value = group.combinator;
      groupComb.addEventListener('change', () => {
        if (!viewDraft?.filterGroups) return;
        viewDraft.filterGroups = {
          ...viewDraft.filterGroups,
          groups: viewDraft.filterGroups.groups.map((g) =>
            g.id === group.id ? { ...g, combinator: groupComb.value as PolarisDadosFilterCombinator } : g,
          ),
        };
        viewDraft.filterGroupsTouched = true;
      });
      const removeGroupBtn = document.createElement('button');
      removeGroupBtn.type = 'button';
      removeGroupBtn.className = 'button small';
      removeGroupBtn.dataset.action = 'view-filter-remove-group';
      removeGroupBtn.dataset.groupId = group.id;
      removeGroupBtn.textContent = messages.filterRemoveGroup;
      removeGroupBtn.disabled = disabled;
      removeGroupBtn.addEventListener('click', () => {
        if (!viewDraft?.filterGroups) return;
        const remaining = viewDraft.filterGroups.groups.filter((g) => g.id !== group.id);
        viewDraft.filterGroups = remaining.length > 0 ? { ...viewDraft.filterGroups, groups: remaining } : null;
        viewDraft.filterGroupsTouched = true;
        renderFilterGroupsBuilder(target, properties, disabled);
      });
      groupHeader.append(groupTitle, groupComb, removeGroupBtn);
      groupEl.append(groupHeader);

      group.rules.forEach((rule, ruleIndex) => {
        const ruleRow = document.createElement('div');
        ruleRow.className = 'polaris-dados-filter-rule';
        ruleRow.dataset.filterRuleIndex = String(ruleIndex);

        const propSelect = document.createElement('select');
        propSelect.className = 'text-input small';
        propSelect.dataset.action = 'view-filter-rule-property';
        propSelect.dataset.groupId = group.id;
        propSelect.dataset.ruleIndex = String(ruleIndex);
        propSelect.dataset.focusKey = `view-filter-rule-property:${group.id}:${ruleIndex}`;
        propSelect.disabled = disabled;

        const titleOpt = document.createElement('option');
        titleOpt.value = ROW_TITLE_COLUMN_KEY;
        titleOpt.textContent =
          currentSnapshot?.status === 'ready' ? rowTitleLabelFor(currentSnapshot) : messages.rowTitleColumn;
        propSelect.append(titleOpt);
        const propExists =
          rule.propertyId === ROW_TITLE_COLUMN_KEY ||
          properties.some((candidate) => candidate.id === rule.propertyId);
        if (!propExists) {
          const missingOpt = document.createElement('option');
          missingOpt.value = rule.propertyId;
          missingOpt.textContent = messages.unavailableProperty;
          missingOpt.disabled = true;
          propSelect.append(missingOpt);
        }
        for (const prop of properties) {
          const opt = document.createElement('option');
          opt.value = prop.id;
          opt.textContent = prop.name;
          propSelect.append(opt);
        }
        propSelect.value = rule.propertyId;

        const colType = columnTypeForId(rule.propertyId, properties);
        const operators = filterOperatorsForType(colType);
        const opSelect = document.createElement('select');
        opSelect.className = 'text-input small';
        opSelect.dataset.action = 'view-filter-rule-op';
        opSelect.dataset.groupId = group.id;
        opSelect.dataset.ruleIndex = String(ruleIndex);
        opSelect.dataset.focusKey = `view-filter-rule-op:${group.id}:${ruleIndex}`;
        opSelect.setAttribute('aria-label', messages.filterOperatorLabel);
        opSelect.disabled = disabled;
        for (const op of operators) {
          const opt = document.createElement('option');
          opt.value = op;
          opt.textContent = messages.filterOpLabels[op];
          opSelect.append(opt);
        }
        if (!operators.includes(rule.op)) {
          const fallbackOpt = document.createElement('option');
          fallbackOpt.value = rule.op;
          fallbackOpt.textContent = messages.filterOpLabels[rule.op] ?? rule.op;
          opSelect.append(fallbackOpt);
        }
        opSelect.value = rule.op;

        const updateRule = (patchRule: Partial<PolarisDadosFilterRule>, rerender: boolean) => {
          if (!viewDraft?.filterGroups) return;
          viewDraft.filterGroups = {
            ...viewDraft.filterGroups,
            groups: viewDraft.filterGroups.groups.map((g) =>
              g.id === group.id
                ? {
                    ...g,
                    rules: g.rules.map((r, idx) => (idx === ruleIndex ? { ...r, ...patchRule } : r)),
                  }
                : g,
            ),
          };
          viewDraft.filterGroupsTouched = true;
          if (rerender) renderFilterGroupsBuilder(target, properties, disabled);
        };

        propSelect.addEventListener('change', () => {
          const nextType = columnTypeForId(propSelect.value, properties);
          const nextOps = filterOperatorsForType(nextType);
          const nextOp = nextOps.includes(rule.op) ? rule.op : nextOps[0]!;
          updateRule({ propertyId: propSelect.value, op: nextOp, value: undefined }, true);
        });
        opSelect.addEventListener('change', () => {
          const nextOp = opSelect.value as PolarisDadosFilterOperator;
          updateRule(
            { op: nextOp, ...(isUnaryFilterOperator(nextOp) ? { value: undefined } : {}) },
            true,
          );
        });

        ruleRow.append(propSelect, opSelect);

        if (!isUnaryFilterOperator(rule.op)) {
          const propDef = properties.find((candidate) => candidate.id === rule.propertyId);
          if (propDef?.type === 'select' && rule.op !== 'contains' && propDef.options.length > 0) {
            const valSelect = document.createElement('select');
            valSelect.className = 'text-input small';
            valSelect.dataset.action = 'view-filter-rule-value';
            valSelect.dataset.groupId = group.id;
            valSelect.dataset.ruleIndex = String(ruleIndex);
            valSelect.dataset.focusKey = `view-filter-rule-value:${group.id}:${ruleIndex}`;
            valSelect.disabled = disabled;
            const blankOpt = document.createElement('option');
            blankOpt.value = '';
            blankOpt.textContent = '—';
            valSelect.append(blankOpt);
            for (const optDef of propDef.options) {
              const opt = document.createElement('option');
              opt.value = optDef.id;
              opt.textContent = optDef.name;
              valSelect.append(opt);
            }
            valSelect.value = typeof rule.value === 'string' ? rule.value : '';
            valSelect.addEventListener('change', () => {
              updateRule({ value: valSelect.value }, false);
            });
            ruleRow.append(valSelect);
          } else {
            const valInput = document.createElement('input');
            valInput.className = 'text-input small';
            valInput.type =
              colType === 'number' ? 'number' : colType === 'date' ? 'date' : 'text';
            if (colType === 'number') valInput.step = 'any';
            if (colType === 'duration') valInput.placeholder = messages.durationPlaceholder;
            valInput.dataset.action = 'view-filter-rule-value';
            valInput.dataset.groupId = group.id;
            valInput.dataset.ruleIndex = String(ruleIndex);
            valInput.dataset.focusKey = `view-filter-rule-value:${group.id}:${ruleIndex}`;
            valInput.disabled = disabled;
            valInput.value =
              rule.value === undefined || rule.value === null ? '' : String(rule.value);
            valInput.addEventListener('input', () => {
              if (colType === 'number') {
                const trimmed = valInput.value.trim();
                const parsed = trimmed === '' ? null : Number(trimmed);
                updateRule(
                  { value: parsed !== null && Number.isFinite(parsed) ? parsed : valInput.value },
                  false,
                );
              } else {
                updateRule({ value: valInput.value }, false);
              }
            });
            ruleRow.append(valInput);
          }
        }

        const removeRuleBtn = document.createElement('button');
        removeRuleBtn.type = 'button';
        removeRuleBtn.className = 'button small';
        removeRuleBtn.dataset.action = 'view-filter-remove-rule';
        removeRuleBtn.dataset.groupId = group.id;
        removeRuleBtn.dataset.ruleIndex = String(ruleIndex);
        removeRuleBtn.textContent = messages.filterRemoveRule;
        removeRuleBtn.disabled = disabled;
        removeRuleBtn.addEventListener('click', () => {
          if (!viewDraft?.filterGroups) return;
          const nextGroups = viewDraft.filterGroups.groups
            .map((g) =>
              g.id === group.id
                ? { ...g, rules: g.rules.filter((_r, idx) => idx !== ruleIndex) }
                : g,
            )
            .filter((g) => g.rules.length > 0);
          viewDraft.filterGroups =
            nextGroups.length > 0 ? { ...viewDraft.filterGroups, groups: nextGroups } : null;
          viewDraft.filterGroupsTouched = true;
          renderFilterGroupsBuilder(target, properties, disabled);
        });
        ruleRow.append(removeRuleBtn);
        groupEl.append(ruleRow);
      });

      const addRuleBtn = document.createElement('button');
      addRuleBtn.type = 'button';
      addRuleBtn.className = 'button small';
      addRuleBtn.dataset.action = 'view-filter-add-rule';
      addRuleBtn.dataset.groupId = group.id;
      addRuleBtn.textContent = messages.filterAddRule;
      addRuleBtn.disabled = disabled;
      addRuleBtn.addEventListener('click', () => {
        if (!viewDraft?.filterGroups) return;
        viewDraft.filterGroups = {
          ...viewDraft.filterGroups,
          groups: viewDraft.filterGroups.groups.map((g) =>
            g.id === group.id
              ? {
                  ...g,
                  rules: [
                    ...g.rules,
                    { propertyId: defaultPropId, op: defaultOperatorForType(defaultType), value: '' },
                  ],
                }
              : g,
          ),
        };
        viewDraft.filterGroupsTouched = true;
        renderFilterGroupsBuilder(target, properties, disabled);
      });
      groupEl.append(addRuleBtn);
      target.append(groupEl);
    });
  };

  const renderColumnsOptionsSection = (
    snapshot: ReadySnapshot,
    config: LinkedViewConfig,
    disabled: boolean,
  ): HTMLElement => {
    const section = document.createElement('fieldset');
    section.className = 'polaris-dados-columns-panel';
    section.dataset.viewColumnsPanel = 'true';
    const legend = document.createElement('legend');
    legend.textContent = messages.columnsSection;
    section.append(legend);

    const projection = linkedProjection(snapshot, config);
    const hiddenSet = new Set(config.hiddenColumns ?? []);
    if (hiddenSet.size > 0) {
      const showAllBtn = document.createElement('button');
      showAllBtn.type = 'button';
      showAllBtn.className = 'button small';
      showAllBtn.dataset.action = 'view-show-all-columns';
      showAllBtn.dataset.focusKey = 'view-show-all-columns';
      showAllBtn.textContent = messages.showAllColumns;
      showAllBtn.disabled = disabled;
      showAllBtn.addEventListener('click', () => {
        void commitLinkedConfigPatch({ hiddenColumns: [] }, 'view-settings-toggle');
      });
      section.append(showAllBtn);
    }

    const visibleCols = projection.properties;
    for (const column of projection.allProperties) {
      const row = document.createElement('div');
      row.className = 'polaris-dados-column-option-row';
      row.dataset.columnKey = column.columnId;

      const nameSpan = document.createElement('span');
      nameSpan.className = 'polaris-dados-column-option-name';
      nameSpan.textContent = column.name;
      row.append(nameSpan);

      if (column.kind === 'property') {
        const visLabel = document.createElement('label');
        visLabel.className = 'polaris-dados-column-option-toggle';
        const visCheck = document.createElement('input');
        visCheck.type = 'checkbox';
        visCheck.dataset.action = 'view-col-visible';
        visCheck.dataset.columnId = column.id;
        visCheck.dataset.focusKey = `view-col-visible:${column.id}`;
        visCheck.checked = !column.hidden;
        visCheck.disabled = disabled;
        visCheck.setAttribute('aria-label', `${messages.columnVisibleLabel}: ${column.name}`);
        visCheck.addEventListener('change', () => {
          void applyColumnHidden(column.id, !visCheck.checked, `view-col-visible:${column.id}`);
        });
        const visText = document.createElement('span');
        visText.textContent = messages.columnVisibleLabel;
        visLabel.append(visCheck, visText);
        row.append(visLabel);
      }

      const visibleIdx = visibleCols.findIndex((c) => c.columnId === column.columnId);
      const moveLeftBtn = document.createElement('button');
      moveLeftBtn.type = 'button';
      moveLeftBtn.className = 'button small';
      moveLeftBtn.dataset.action = 'view-col-move-left';
      moveLeftBtn.dataset.columnKey = column.columnId;
      moveLeftBtn.dataset.focusKey = `view-col-move-left:${column.columnId}`;
      moveLeftBtn.textContent = '←';
      moveLeftBtn.setAttribute('aria-label', `${messages.moveColumnLeft}: ${column.name}`);
      moveLeftBtn.disabled = disabled || visibleIdx <= 0;
      moveLeftBtn.addEventListener('click', () => {
        void applyColumnStepMove(column.columnId, -1, `view-col-move-left:${column.columnId}`);
      });

      const moveRightBtn = document.createElement('button');
      moveRightBtn.type = 'button';
      moveRightBtn.className = 'button small';
      moveRightBtn.dataset.action = 'view-col-move-right';
      moveRightBtn.dataset.columnKey = column.columnId;
      moveRightBtn.dataset.focusKey = `view-col-move-right:${column.columnId}`;
      moveRightBtn.textContent = '→';
      moveRightBtn.setAttribute('aria-label', `${messages.moveColumnRight}: ${column.name}`);
      moveRightBtn.disabled = disabled || visibleIdx < 0 || visibleIdx >= visibleCols.length - 1;
      moveRightBtn.addEventListener('click', () => {
        void applyColumnStepMove(column.columnId, 1, `view-col-move-right:${column.columnId}`);
      });

      const alignSelect = document.createElement('select');
      alignSelect.className = 'text-input small';
      alignSelect.dataset.action = 'view-col-align';
      alignSelect.dataset.columnKey = column.columnId;
      alignSelect.dataset.focusKey = `view-col-align:${column.columnId}`;
      alignSelect.setAttribute('aria-label', `${messages.columnAlignLabel}: ${column.name}`);
      alignSelect.disabled = disabled;
      for (const [val, label] of [
        ['left', messages.alignLeft],
        ['center', messages.alignCenter],
        ['right', messages.alignRight],
      ] as const) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = label;
        alignSelect.append(opt);
      }
      alignSelect.value = column.align;
      alignSelect.addEventListener('change', () => {
        void applyColumnAlign(
          column.columnId,
          alignSelect.value as PolarisDadosColumnAlign,
          `view-col-align:${column.columnId}`,
        );
      });

      const wrapLabel = document.createElement('label');
      wrapLabel.className = 'polaris-dados-column-option-toggle';
      const wrapCheck = document.createElement('input');
      wrapCheck.type = 'checkbox';
      wrapCheck.dataset.action = 'view-col-wrap';
      wrapCheck.dataset.columnKey = column.columnId;
      wrapCheck.dataset.focusKey = `view-col-wrap:${column.columnId}`;
      wrapCheck.checked = column.wrap === 'wrap';
      wrapCheck.disabled = disabled;
      wrapCheck.setAttribute('aria-label', `${messages.columnWrapLabel}: ${column.name}`);
      wrapCheck.addEventListener('change', () => {
        void applyColumnWrap(
          column.columnId,
          wrapCheck.checked ? 'wrap' : 'nowrap',
          `view-col-wrap:${column.columnId}`,
        );
      });
      const wrapText = document.createElement('span');
      wrapText.textContent = messages.wrapText;
      wrapLabel.append(wrapCheck, wrapText);

      const widthInput = document.createElement('input');
      widthInput.type = 'number';
      widthInput.className = 'text-input small polaris-dados-col-width-input';
      widthInput.min = String(POLARIS_DADOS_MIN_COLUMN_WIDTH);
      widthInput.max = String(POLARIS_DADOS_MAX_COLUMN_WIDTH);
      widthInput.value = String(column.width);
      widthInput.dataset.action = 'view-col-width';
      widthInput.dataset.columnKey = column.columnId;
      widthInput.dataset.focusKey = `view-col-width:${column.columnId}`;
      widthInput.setAttribute('aria-label', `${messages.columnWidthLabel}: ${column.name}`);
      widthInput.disabled = disabled;
      widthInput.addEventListener('change', () => {
        const parsed = parseFiniteNumber(widthInput.value);
        if (!parsed.ok) return;
        void applyColumnWidth(column.columnId, parsed.value, `view-col-width:${column.columnId}`);
      });

      row.append(moveLeftBtn, moveRightBtn, alignSelect, wrapLabel, widthInput);
      section.append(row);
    }

    return section;
  };

  const renderPriorityItems = (
    target: HTMLElement,
    properties: readonly ProviderProperty[],
    order: readonly string[],
    disabled: boolean,
  ) => {
    const activeElement = document.activeElement;
    const priorityFocus =
      activeElement instanceof document.defaultView!.HTMLElement &&
      element.contains(activeElement) &&
      target.contains(activeElement) &&
      activeElement.dataset.action &&
      activeElement.dataset.columnId
        ? {
            control: activeElement,
            action: activeElement.dataset.action,
            columnId: activeElement.dataset.columnId,
          }
        : null;
    target.replaceChildren();
    const knownIds = properties.map((property) => property.id);
    const priorityIds = order.filter((id) => knownIds.includes(id));
    properties.forEach((property) => {
      const row = document.createElement('div');
      const priorityButton = document.createElement('button');
      priorityButton.type = 'button';
      priorityButton.dataset.action = 'view-priority';
      priorityButton.dataset.columnId = property.id;
      priorityButton.setAttribute('aria-pressed', String(priorityIds.includes(property.id)));
      priorityButton.textContent = property.name;
      priorityButton.disabled = disabled;
      priorityButton.addEventListener('click', () => {
        if (!viewDraft) return;
        const nextPriorities = [...priorityIds];
        if (!priorityIds.includes(property.id)) nextPriorities.push(property.id);
        else nextPriorities.splice(nextPriorities.indexOf(property.id), 1);
        viewDraft.columnOrder = mergePrioritizedColumnOrder(viewDraft.columnOrder, knownIds, nextPriorities);
        viewDraft.columnOrderTouched = true;
        renderPriorityItems(target, properties, viewDraft.columnOrder, disabled);
      });
      row.append(priorityButton);
      const priorityIndex = priorityIds.indexOf(property.id);
      if (priorityIndex >= 0) {
        row.append(
          createMoveButton('view-move-up', messages.moveUp, property.id, priorityIndex === 0 || disabled),
        );
        row.append(
          createMoveButton(
            'view-move-down',
            messages.moveDown,
            property.id,
            priorityIndex === priorityIds.length - 1 || disabled,
          ),
        );
      }
      target.append(row);
    });
    if (
      priorityFocus &&
      element.contains(target) &&
      (document.activeElement === priorityFocus.control ||
        document.activeElement === document.body ||
        document.activeElement === document.documentElement)
    ) {
      const candidates = [
        ...target.querySelectorAll<HTMLButtonElement>('button[data-action][data-column-id]'),
      ];
      const equivalent =
        candidates.find(
          (candidate) =>
            !candidate.disabled &&
            candidate.dataset.action === priorityFocus.action &&
            candidate.dataset.columnId === priorityFocus.columnId,
        ) ??
        candidates.find(
          (candidate) =>
            !candidate.disabled &&
            (candidate.dataset.action === 'view-move-up' || candidate.dataset.action === 'view-move-down') &&
            candidate.dataset.columnId === priorityFocus.columnId,
        ) ??
        candidates.find(
          (candidate) =>
            !candidate.disabled &&
            candidate.dataset.action === 'view-priority' &&
            candidate.dataset.columnId === priorityFocus.columnId,
        );
      equivalent?.focus({ preventScroll: true });
    }
  };

  const ensureMissingColumnControls = (
    form: HTMLFormElement,
    properties: readonly ProviderProperty[],
    order: readonly string[],
    disabled: boolean,
  ) => {
    const knownIds = properties.map((property) => property.id);
    const missing = order.some((id) => id !== POLARIS_DADOS_ROW_TITLE_COLUMN && !knownIds.includes(id));
    let warning = form.querySelector<HTMLElement>('[data-missing-column-warning]');
    let remove = form.querySelector<HTMLButtonElement>('[data-action="view-remove-unavailable-columns"]');
    if (!missing) {
      warning?.remove();
      remove?.remove();
      return;
    }
    if (!warning) {
      warning = document.createElement('p');
      warning.setAttribute('role', 'status');
      warning.dataset.missingColumnWarning = 'true';
      warning.textContent = messages.unavailableColumnReferences;
      form.append(warning);
    }
    if (!remove) {
      remove = document.createElement('button');
      remove.type = 'button';
      remove.dataset.action = 'view-remove-unavailable-columns';
      remove.textContent = messages.removeUnavailableColumns;
      remove.addEventListener('click', () => {
        if (!viewDraft) return;
        const focusWasInRoot = document.activeElement === remove && element.contains(remove);
        const currentProperties =
          currentSnapshot?.status === 'ready' ? currentSnapshot.schema.properties : [];
        const currentIds = currentProperties.map((property) => property.id);
        viewDraft.columnOrder = viewDraft.columnOrder.filter(
          (id) => id === POLARIS_DADOS_ROW_TITLE_COLUMN || currentIds.includes(id),
        );
        viewDraft.columnOrderTouched = true;
        const list = form.querySelector<HTMLElement>('[data-view-priority-items]');
        if (list) renderPriorityItems(list, currentProperties, viewDraft.columnOrder, false);
        ensureMissingColumnControls(form, currentProperties, viewDraft.columnOrder, false);
        if (
          focusWasInRoot &&
          (document.activeElement === remove ||
            document.activeElement === document.body ||
            document.activeElement === document.documentElement)
        ) {
          container.querySelector<HTMLButtonElement>('[data-action="view-settings-toggle"]')?.focus({
            preventScroll: true,
          });
        }
      });
      form.append(remove);
    }
    remove.disabled = disabled;
  };

  const createMoveButton = (
    action: 'view-move-up' | 'view-move-down',
    label: string,
    propertyId: string,
    disabled: boolean,
  ): HTMLButtonElement => {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.action = action;
    button.dataset.columnId = propertyId;
    button.textContent = label;
    button.disabled = disabled;
    button.addEventListener('click', () => {
      if (!viewDraft) return;
      const properties = currentSnapshot?.status === 'ready' ? currentSnapshot.schema.properties : [];
      const knownIds = properties.map((property) => property.id);
      const priorities = viewDraft.columnOrder.filter((id) => knownIds.includes(id));
      const index = priorities.indexOf(propertyId);
      const nextIndex = action === 'view-move-up' ? index - 1 : index + 1;
      if (index < 0 || nextIndex < 0 || nextIndex >= priorities.length) return;
      [priorities[index], priorities[nextIndex]] = [priorities[nextIndex]!, priorities[index]!];
      viewDraft.columnOrder = mergePrioritizedColumnOrder(viewDraft.columnOrder, knownIds, priorities);
      viewDraft.columnOrderTouched = true;
      const target = container.querySelector<HTMLElement>('[data-view-priority-items]');
      if (target) renderPriorityItems(target, properties, viewDraft.columnOrder, false);
    });
    return button;
  };

  const refreshViewFilterValueState = () => {
    const select = container.querySelector<HTMLSelectElement>('[data-action="view-filter-property"]');
    const value = container.querySelector<HTMLInputElement>('[data-action="view-filter-value"]');
    if (!select || !value) return;
    select.value = viewDraft?.filterPropertyId ?? '';
    const valid =
      currentSnapshot?.status === 'ready' &&
      currentSnapshot.schema.properties.some(
        (property) => property.id === viewDraft?.filterPropertyId && property.type === 'number',
      );
    const hardReadonly =
      !viewDraft ||
      !editable ||
      currentViewSnapshot?.status !== 'ready' ||
      currentViewSnapshot.readonly ||
      currentSnapshot?.status !== 'ready' ||
      currentSnapshot.readonly;
    const draftLocked =
      viewBusy || !!viewPendingFlush || !!draft || !!viewDraft?.stale || !!viewDraft?.staged;
    value.disabled = !valid || hardReadonly;
    value.readOnly = !value.disabled && draftLocked;
  };

  const isViewDraftDirty = (): boolean => {
    if (!viewDraft || currentViewSnapshot?.status !== 'ready') return false;
    const config = currentViewSnapshot.config;
    return (
      viewDraft.title !== config.title ||
      (viewDraft.columnOrderTouched &&
        JSON.stringify(viewDraft.columnOrder) !== JSON.stringify(config.columnOrder)) ||
      (viewDraft.filterTouched && !sameFilterDraft(viewDraft, config)) ||
      (viewDraft.filterGroupsTouched &&
        JSON.stringify(viewDraft.filterGroups ?? null) !== JSON.stringify(config.filterGroups ?? null))
    );
  };

  const sameFilterDraft = (candidate: LinkedViewDraft, config: LinkedViewConfig): boolean => {
    if (!candidate.filterTouched) return true;
    if (!candidate.filterPropertyId) return config.filter === null;
    const value = parseFiniteNumber(candidate.filterValue);
    return (
      !!value.ok &&
      config.filter?.propertyId === candidate.filterPropertyId &&
      config.filter.op === 'gte' &&
      config.filter.value === value.value
    );
  };

  const beginViewDraft = () => {
    if (!view || currentViewSnapshot?.status !== 'ready') {
      viewDraft = null;
      return;
    }
    const config = currentViewSnapshot.config;
    viewDraft = {
      expectedRevision: currentViewSnapshot.revision,
      title: config.title,
      columnOrder: [...config.columnOrder],
      columnOrderTouched: false,
      filterPropertyId: config.filter?.propertyId ?? '',
      filterValue: config.filter ? String(config.filter.value) : '',
      filterTouched: false,
      filterGroups: cloneDraftFilterGroups(config.filterGroups),
      filterGroupsTouched: false,
      stale: false,
      staged: false,
      errorDetail: null,
    };
  };

  const toggleViewSettings = () => {
    if (
      !view ||
      draft ||
      viewBusy ||
      viewPendingFlush ||
      viewDraft?.staged ||
      currentViewSnapshot?.status !== 'ready'
    )
      return;
    if (viewPanelOpen && viewDraft && isViewDraftDirty()) return;
    if (viewPanelOpen && viewDraft) {
      viewPanelOpen = false;
      viewSubpanel = null;
      selectedSourceTargetId = null;
      sourceChangeError = null;
      removeViewError = null;
      viewDraft = null;
      notice = null;
    } else if (!viewPanelOpen) {
      viewPanelOpen = true;
      beginViewDraft();
    }
    render(false, 'view-settings-toggle');
  };

  const cancelViewDraft = () => {
    if (!viewDraft || viewDraft.staged || viewBusy || disposed) return;
    viewDraft = null;
    viewPanelOpen = false;
    viewSubpanel = null;
    selectedSourceTargetId = null;
    sourceChangeError = null;
    removeViewError = null;
    notice = null;
    render(false, 'view-settings-toggle');
  };

  const saveViewDraft = async () => {
    if (
      !view ||
      !viewDraft ||
      !viewPanelOpen ||
      viewDraft.stale ||
      viewDraft.staged ||
      viewBusy ||
      draft ||
      disposed ||
      signal.aborted ||
      currentViewSnapshot?.status !== 'ready'
    )
      return;
    const active = viewDraft;
    const config = currentViewSnapshot.config;
    const patch: Partial<LinkedViewConfig> = {};
    if (active.title !== config.title) Object.assign(patch, { title: active.title });
    if (
      active.columnOrderTouched &&
      JSON.stringify(active.columnOrder) !== JSON.stringify(config.columnOrder)
    )
      Object.assign(patch, { columnOrder: [...active.columnOrder] });
    if (active.filterTouched && !sameFilterDraft(active, config)) {
      if (!active.filterPropertyId) Object.assign(patch, { filter: null });
      else {
        const parsed = parseFiniteNumber(active.filterValue);
        const property =
          currentSnapshot?.status === 'ready'
            ? currentSnapshot.schema.properties.find(
                (candidate) => candidate.id === active.filterPropertyId && candidate.type === 'number',
              )
            : undefined;
        if (!property || !parsed.ok) {
          notice = { kind: 'error', message: messages.invalidNumber };
          refreshCurrentNotice();
          return;
        }
        Object.assign(patch, {
          filter: { propertyId: property.id, op: 'gte' as const, value: parsed.value },
        });
      }
    }
    if (active.filterGroupsTouched) {
      const schemaProps = currentSnapshot?.status === 'ready' ? currentSnapshot.schema.properties : [];
      const rawGroups = active.filterGroups;
      if (!rawGroups || rawGroups.groups.length === 0) {
        if ((config.filterGroups?.groups.length ?? 0) > 0) {
          Object.assign(patch, { filterGroups: null });
        }
      } else {
        const cleanedGroups: PolarisDadosFilterGroup[] = [];
        for (const group of rawGroups.groups) {
          if (group.rules.length === 0) continue;
          const cleanedRules: PolarisDadosFilterRule[] = [];
          for (const rule of group.rules) {
            const prop = schemaProps.find((candidate) => candidate.id === rule.propertyId);
            if (prop?.type === 'number' && !isUnaryFilterOperator(rule.op)) {
              const parsed = parseFiniteNumber(
                rule.value === undefined || rule.value === null ? '' : String(rule.value),
              );
              if (!parsed.ok) {
                notice = { kind: 'error', message: messages.invalidNumber };
                refreshCurrentNotice();
                return;
              }
              cleanedRules.push({ propertyId: rule.propertyId, op: rule.op, value: parsed.value });
            } else if (isUnaryFilterOperator(rule.op)) {
              cleanedRules.push({ propertyId: rule.propertyId, op: rule.op });
            } else {
              cleanedRules.push({
                propertyId: rule.propertyId,
                op: rule.op,
                value: rule.value ?? '',
              });
            }
          }
          if (cleanedRules.length > 0) {
            cleanedGroups.push({
              id: group.id,
              combinator: group.combinator,
              rules: cleanedRules,
            });
          }
        }
        const nextFilterGroups: PolarisDadosFilterGroupSet | null =
          cleanedGroups.length > 0 ? { combinator: rawGroups.combinator, groups: cleanedGroups } : null;
        if (JSON.stringify(nextFilterGroups) !== JSON.stringify(config.filterGroups ?? null)) {
          Object.assign(patch, { filterGroups: nextFilterGroups });
        }
      }
    }
    if (!Object.keys(patch).length) {
      notice = { kind: 'status', message: messages.viewNoChanges };
      refreshCurrentNotice();
      return;
    }

    let result;
    viewMutationInFlight = true;
    try {
      result = view.patchConfig({ patch, expectedRevision: active.expectedRevision });
    } catch (error) {
      result = {
        status: 'error' as const,
        code: 'save-failed' as const,
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      viewMutationInFlight = false;
    }
    if (signal.aborted || disposed) return;
    if (result.status === 'error') {
      active.errorDetail = result.message;
      if ('staged' in result && result.staged) {
        active.staged = true;
        viewPendingFlush = { kind: 'config', errorDetail: null };
        viewBusy = true;
        notice = { kind: 'status', message: messages.saving };
        refreshCurrentNotice();
        refreshViewFormState();
        await flushViewPending();
        return;
      } else if (result.code === 'stale-revision') {
        active.stale = true;
      }
      notice = {
        kind: 'error',
        message:
          result.code === 'stale-revision' ? messages.viewDraftStale : messages.saveError(result.message),
        detail: result.message,
      };
      refreshCurrentNotice();
      refreshViewFormState();
      return;
    }
    if (result.status === 'no-op') {
      currentViewSnapshot = view.snapshot();
      beginViewDraft();
      notice = { kind: 'status', message: messages.viewNoChanges };
      refreshCurrentNotice();
      refreshViewFormState();
      return;
    }
    active.staged = true;
    viewPendingFlush = { kind: 'config', errorDetail: null };
    viewBusy = true;
    notice = { kind: 'status', message: messages.saving };
    refreshCurrentNotice();
    refreshViewFormState();
    await flushViewPending();
  };

  const applyViewHistory = async (direction: 'undo' | 'redo') => {
    if (
      !view ||
      viewBusy ||
      viewPendingFlush ||
      disposed ||
      signal.aborted ||
      currentViewSnapshot?.status !== 'ready'
    )
      return;
    if (draft) {
      notice = { kind: 'status', message: messages.viewResolveDraft };
      refreshCurrentNotice();
      return;
    }
    if (viewDraft && isViewDraftDirty()) {
      notice = { kind: 'status', message: messages.viewResolveDraft };
      refreshCurrentNotice();
      return;
    }
    const expectedRevision = currentViewSnapshot.revision;
    let result;
    viewMutationInFlight = true;
    try {
      result = view.history({ direction, expectedRevision });
    } catch (error) {
      result = {
        status: 'error' as const,
        code: 'save-failed' as const,
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      viewMutationInFlight = false;
    }
    if (signal.aborted || disposed) return;
    if (result.status === 'error') {
      if ('staged' in result && result.staged) {
        viewPendingFlush = { kind: 'history', direction, errorDetail: null };
        viewBusy = true;
        notice = { kind: 'status', message: messages.saving };
        refreshCurrentNotice();
        refreshViewFormState();
        await flushViewPending();
        return;
      }
      notice = { kind: 'error', message: messages.viewHistoryError(result.message), detail: result.message };
      refreshCurrentNotice();
      refreshViewFormState();
      return;
    }
    if (result.status === 'no-op') {
      notice = { kind: 'status', message: direction === 'undo' ? messages.viewNoUndo : messages.viewNoRedo };
      refreshCurrentNotice();
      return;
    }
    viewPendingFlush = { kind: 'history', direction, errorDetail: null };
    viewBusy = true;
    notice = { kind: 'status', message: messages.saving };
    refreshCurrentNotice();
    refreshViewFormState();
    await flushViewPending();
  };

  const commitLinkedConfigPatch = async (
    patch: Partial<LinkedViewConfig>,
    focusAfter: string | null = null,
  ): Promise<boolean> => {
    if (
      !view ||
      viewBusy ||
      viewPendingFlush ||
      viewMutationInFlight ||
      draft ||
      disposed ||
      signal.aborted ||
      currentViewSnapshot?.status !== 'ready' ||
      isLinkedReadOnly()
    ) {
      return false;
    }
    let result;
    viewMutationInFlight = true;
    try {
      result = view.patchConfig({ patch, expectedRevision: currentViewSnapshot.revision });
    } catch (error) {
      result = {
        status: 'error' as const,
        code: 'save-failed' as const,
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      viewMutationInFlight = false;
    }
    if (signal.aborted || disposed) return false;
    if (result.status === 'no-op') {
      currentViewSnapshot = view.snapshot();
      if (focusAfter) render(false, focusAfter);
      return true;
    }
    if (result.status === 'error' && !('staged' in result && result.staged)) {
      notice = {
        kind: 'error',
        message:
          result.code === 'stale-revision' ? messages.viewDraftStale : messages.saveError(result.message),
        detail: result.message,
      };
      refreshCurrentNotice();
      return false;
    }
    viewPendingFlush = { kind: 'config', errorDetail: null };
    viewBusy = true;
    notice = { kind: 'status', message: messages.saving };
    refreshCurrentNotice();
    refreshViewFormState();
    await flushViewPending(focusAfter);
    return !viewPendingFlush;
  };

  const flushViewPending = async (focusAfter: string | null = null) => {
    if (!view || !viewPendingFlush || disposed || signal.aborted) return;
    const pending = viewPendingFlush;
    viewBusy = true;
    pending.errorDetail = null;
    notice = { kind: 'status', message: messages.saving };
    refreshCurrentNotice();
    refreshViewFormState();
    let result;
    try {
      result = await view.flush();
    } catch (error) {
      result = {
        status: 'error' as const,
        code: 'save-failed' as const,
        message: error instanceof Error ? error.message : String(error),
        staged: true as const,
      };
    }
    if (signal.aborted || disposed) return;
    viewBusy = false;
    if (result.status === 'error') {
      pending.errorDetail = result.message;
      notice = { kind: 'error', message: messages.saveError(result.message), detail: result.message };
      refreshCurrentNotice();
      refreshViewFormState();
      return;
    }

    viewPendingFlush = null;
    try {
      currentViewSnapshot = view.snapshot();
    } catch {
      // The subscription remains authoritative if an immediate read fails after persistence.
    }
    if (pending.kind === 'config') {
      if (!viewDraft || viewDraft.staged || !isViewDraftDirty()) {
        beginViewDraft();
        syncViewDraftControls();
      } else if (currentViewSnapshot?.status === 'ready') {
        viewDraft = {
          ...viewDraft,
          expectedRevision: currentViewSnapshot.revision,
          ...(viewDraft.columnOrderTouched
            ? {}
            : { columnOrder: [...currentViewSnapshot.config.columnOrder] }),
        };
        syncViewDraftControls();
      }
    } else if (viewDraft) {
      beginViewDraft();
      syncViewDraftControls();
    }
    notice = { kind: 'status', message: messages.saved };
    if (focusAfter) {
      render(false, focusAfter);
    } else if (viewDraft) {
      refreshToolbarFilterState();
      refreshCurrentNotice();
      refreshViewFormState();
      if (currentSnapshot?.status === 'ready') refreshLinkedTable();
    } else {
      render();
    }
  };

  const retryViewFlush = async () => {
    if (!viewPendingFlush || viewBusy || disposed || signal.aborted) return;
    await flushViewPending();
  };

  const refreshViewFormState = () => {
    const hardReadonly =
      !viewDraft ||
      !editable ||
      currentViewSnapshot?.status !== 'ready' ||
      currentViewSnapshot.readonly ||
      currentSnapshot?.status !== 'ready' ||
      currentSnapshot.readonly;
    const draftLocked =
      viewBusy || !!viewPendingFlush || !!draft || !!viewDraft?.stale || !!viewDraft?.staged;
    const disableEdit = hardReadonly || draftLocked;
    const toolbarLocked =
      viewBusy ||
      !!draft ||
      !!viewPendingFlush ||
      !!viewDraft?.staged ||
      currentViewSnapshot?.status !== 'ready';
    for (const control of [
      ...container.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>(
        '[data-action^="view-"]',
      ),
    ]) {
      const action = control.dataset.action;
      if (action === 'view-title' || action === 'view-filter-value') {
        const input = control as HTMLInputElement;
        input.disabled = hardReadonly;
        input.readOnly = !hardReadonly && draftLocked;
      } else if (action === 'view-open-source') {
        control.disabled = !openPage;
      } else if (
        action === 'view-collapse-toggle' ||
        action === 'view-collapse-option' ||
        action === 'view-layout' ||
        action === 'view-options-layout' ||
        action === 'view-quick-search' ||
        action === 'view-clear-quick-filter' ||
        action === 'view-clear-filters' ||
        action === 'view-options-clear-filters' ||
        action === 'view-settings-toggle' ||
        action === 'view-dependencies-toggle'
      ) {
        control.disabled = toolbarLocked;
      } else if (
        action === 'view-clear-saved-filters' ||
        action === 'view-show-all-columns' ||
        action === 'view-col-visible' ||
        action === 'view-col-align' ||
        action === 'view-col-wrap' ||
        action === 'view-col-width' ||
        action === 'view-col-move-left' ||
        action === 'view-col-move-right'
      ) {
        control.disabled = isLinkedReadOnly() || viewBusy || !!viewPendingFlush || !!draft;
      } else if (action === 'view-change-source-toggle' || action === 'view-remove-toggle' || action === 'view-remove-confirm') {
        control.disabled = viewBusy || !!viewPendingFlush || !!draft || !(hostActions?.isHostWritable() ?? false);
      } else if (action === 'view-source-target' || action === 'view-source-cancel' || action === 'view-remove-cancel') {
        control.disabled = viewBusy || !!viewPendingFlush || !!draft;
      } else if (action === 'view-source-confirm') {
        control.disabled =
          viewBusy ||
          !!viewPendingFlush ||
          !!draft ||
          !(hostActions?.isHostWritable() ?? false) ||
          control.dataset.compatibleDisabled === 'true';
      } else if (action === 'view-hide-title') {
        control.disabled = isLinkedReadOnly() || viewBusy || !!viewPendingFlush || !!draft;
      } else if (action === 'view-inline-title') {
        const input = control as HTMLInputElement;
        input.disabled = isLinkedReadOnly();
        input.readOnly = toolbarLocked;
      } else if (action === 'view-cancel') control.disabled = !viewDraft || !!viewDraft?.staged || viewBusy;
      else if (action === 'view-undo')
        control.disabled =
          disableEdit || currentViewSnapshot?.status !== 'ready' || !currentViewSnapshot.history.canUndo;
      else if (action === 'view-redo')
        control.disabled =
          disableEdit || currentViewSnapshot?.status !== 'ready' || !currentViewSnapshot.history.canRedo;
      else if (action === 'view-retry') control.disabled = viewBusy;
      else control.disabled = disableEdit;
    }
    refreshViewFilterValueState();
  };

  const syncViewDraftControls = () => {
    if (!viewDraft || currentViewSnapshot?.status !== 'ready') return;
    const form = container.querySelector<HTMLFormElement>('[data-view-settings-form]');
    if (!form) return;
    const properties = currentSnapshot?.status === 'ready' ? currentSnapshot.schema.properties : [];
    const titleInput = form.querySelector<HTMLInputElement>('[data-action="view-title"]');
    if (titleInput) titleInput.value = viewDraft.title;
    const priorityItems = form.querySelector<HTMLElement>('[data-view-priority-items]');
    const readOnly =
      currentViewSnapshot.readonly ||
      !editable ||
      currentSnapshot?.status !== 'ready' ||
      currentSnapshot.readonly;
    if (priorityItems)
      renderPriorityItems(
        priorityItems,
        properties,
        viewDraft.columnOrder,
        readOnly || viewDraft.stale || viewDraft.staged || !!draft || viewBusy,
      );
    ensureMissingColumnControls(
      form,
      properties,
      viewDraft.columnOrder,
      readOnly || viewDraft.stale || viewDraft.staged || !!draft || viewBusy,
    );

    const filterSelect = form.querySelector<HTMLSelectElement>('[data-action="view-filter-property"]');
    const filterValue = form.querySelector<HTMLInputElement>('[data-action="view-filter-value"]');
    if (filterSelect && filterValue) {
      const configFilter = currentViewSnapshot.config.filter;
      filterSelect.replaceChildren();
      const none = document.createElement('option');
      none.value = '';
      none.textContent = messages.filterNone;
      filterSelect.append(none);
      const valid =
        !!configFilter &&
        properties.some((property) => property.id === configFilter.propertyId && property.type === 'number');
      if (configFilter && !valid) {
        const unavailable = document.createElement('option');
        unavailable.value = configFilter.propertyId;
        unavailable.dataset.unavailable = 'true';
        unavailable.textContent = messages.unavailableProperty;
        unavailable.disabled = true;
        filterSelect.append(unavailable);
      }
      for (const property of properties.filter((candidate) => candidate.type === 'number')) {
        const option = document.createElement('option');
        option.value = property.id;
        option.textContent = property.name;
        filterSelect.append(option);
      }
      filterSelect.value = configFilter ? configFilter.propertyId : '';
      filterValue.value = configFilter ? String(configFilter.value) : '';
      const filterUnavailable = !!configFilter && !valid;
      let warning = form.querySelector<HTMLElement>('[data-view-filter-warning]');
      if (filterUnavailable && !warning) {
        warning = document.createElement('p');
        warning.setAttribute('role', 'status');
        warning.dataset.viewFilterWarning = 'true';
        warning.textContent = messages.filterUnavailable;
        filterValue.after(warning);
      } else if (!filterUnavailable) warning?.remove();
    }
    const filterGroupsBody = form.querySelector<HTMLElement>('[data-view-filter-groups-body]');
    if (filterGroupsBody) {
      renderFilterGroupsBuilder(
        filterGroupsBody,
        properties,
        readOnly || viewDraft.stale || viewDraft.staged || !!draft || viewBusy,
      );
    }
    const columnsPanel = container.querySelector<HTMLElement>('[data-view-columns-panel]');
    if (columnsPanel && currentSnapshot?.status === 'ready') {
      columnsPanel.replaceWith(
        renderColumnsOptionsSection(
          currentSnapshot,
          currentViewSnapshot.config,
          readOnly || viewBusy || !!viewPendingFlush || !!draft,
        ),
      );
    }
    refreshViewFormState();
  };

  const refreshCurrentNotice = () => {
    container.querySelector(':scope > [data-current-notice]')?.remove();
    if (notice) appendCurrentNotice(container);
  };

  const refreshCellDraftControls = () => {
    if (!draft) return;
    const editor = [...container.querySelectorAll<HTMLElement>('[data-editor]')].find(
      (candidate) => candidate.dataset.editor === draft?.propertyId,
    );
    const textarea = editor?.querySelector<HTMLTextAreaElement>('textarea[data-field]');
    const checkbox = editor?.querySelector<HTMLInputElement>('input[type="checkbox"][data-field]');
    const checkboxStatus = editor?.querySelector<HTMLElement>('[data-checkbox-status]');
    const checkboxClear = editor?.querySelector<HTMLButtonElement>('[data-action="checkbox-clear"]');
    const save = editor?.querySelector<HTMLButtonElement>('[data-action="save"]');
    const cancel = editor?.querySelector<HTMLButtonElement>('[data-action="cancel"]');
    if (textarea) {
      const readonly = textDraftReadonly();
      if (textarea.readOnly !== readonly) textarea.readOnly = readonly;
    }
    if (checkbox && draft?.kind === 'checkbox') {
      checkbox.disabled = checkboxDraftReadonly();
      checkbox.checked = draft.checked;
      checkbox.indeterminate = checkboxDraftIndeterminate(draft);
      if (checkboxStatus) checkboxStatus.textContent = checkboxDraftStatus(draft);
      if (checkboxClear) {
        checkboxClear.disabled =
          checkboxDraftReadonly() ||
          draft.cleared ||
          (draft.initialValue.kind !== 'boolean' && !draft.touched);
      }
    }
    if (save) save.disabled = draft?.kind === 'checkbox' ? checkboxDraftWriteBlocked() : draftWriteBlocked();
    if (cancel) cancel.disabled = busy || pendingFlush?.kind === 'cell';
  };

  const syncGridRangeAttributes = (table: HTMLTableElement | null): void => {
    if (!table) return;
    const rows = [...table.querySelectorAll<HTMLTableRowElement>('tbody tr[data-row-id]')];
    const rowIds = rows.map((row) => row.dataset.rowId!);
    const firstCells = rows[0] ? [...rows[0].querySelectorAll<HTMLTableCellElement>('td[data-col-id]')] : [];
    const colIds = firstCells.map((cell) => cell.dataset.colId!);
    const resolved = resolveIdCellRange(cellRange, rowIds, colIds);
    for (let r = 0; r < rows.length; r += 1) {
      const cells = [...rows[r]!.querySelectorAll<HTMLTableCellElement>('td[data-col-id]')];
      for (let c = 0; c < cells.length; c += 1) {
        const cell = cells[c]!;
        cell.dataset.rowIndex = String(r);
        cell.dataset.colIndex = String(c);
        const inRange = resolved ? isCellInRange(resolved.bounds, r, c) : false;
        const isAnchor = resolved ? r === resolved.anchor.rowIndex && c === resolved.anchor.colIndex : false;
        const isFocus = resolved ? r === resolved.focus.rowIndex && c === resolved.focus.colIndex : false;
        if (inRange) cell.dataset.cellSelected = 'true';
        else delete cell.dataset.cellSelected;
        cell.classList.toggle('is-cell-selected', inRange);
        if (isAnchor) cell.dataset.cellAnchor = 'true';
        else delete cell.dataset.cellAnchor;
        cell.classList.toggle('is-cell-anchor', isAnchor);
        if (isFocus) cell.dataset.cellFocus = 'true';
        else delete cell.dataset.cellFocus;
        cell.classList.toggle('is-cell-focus', isFocus);
      }
    }
    const model = getActiveGridTableModel();
    if (model?.table === table) decorateGridForFill(table, model.rows, model.columns);
  };

  const attachGridRangeListeners = (table: HTMLTableElement): void => {
    table.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || draft || viewDraft || viewPanelOpen) return;
      const target =
        event.target && typeof (event.target as Element).closest === 'function'
          ? (event.target as Element)
          : null;
      if (!target) return;
      if (
        target.closest(
          '.polaris-dados-col-resize, thead, [data-action="toggle-expand"], [data-col-menu], [role="dialog"], [role="menu"]',
        )
      ) {
        return;
      }
      const cell = target.closest<HTMLTableCellElement>('td[data-row-id][data-col-id]');
      if (!cell || cell.closest('table') !== table) return;
      const rowId = cell.dataset.rowId;
      const colId = cell.dataset.colId;
      if (!rowId || !colId) return;
      const coord: IdCellCoord = { rowId, colId };
      if (event.shiftKey) {
        event.preventDefault();
        handledShiftPointerDown = true;
        const activeCell =
          document.activeElement instanceof document.defaultView!.Element
            ? document.activeElement.closest<HTMLTableCellElement>('td[data-row-id][data-col-id]')
            : null;
        const fallbackCoord: IdCellCoord =
          activeCell && activeCell.closest('table') === table && activeCell.dataset.rowId && activeCell.dataset.colId
            ? { rowId: activeCell.dataset.rowId, colId: activeCell.dataset.colId }
            : coord;
        const anchor = cellRange?.anchor ?? fallbackCoord;
        cellRange = { anchor, focus: coord };
        updatingRangeFocus = true;
        try {
          focusGridCell(cell, true);
        } finally {
          updatingRangeFocus = false;
        }
        syncGridRangeAttributes(table);
        return;
      }
      handledShiftPointerDown = false;
      dragAnchor = coord;
      isDraggingRange = false;
      cellRange = { anchor: coord, focus: coord };
      syncGridRangeAttributes(table);
    });

    table.addEventListener(
      'click',
      (event) => {
        if (suppressNextRangeClick) {
          suppressNextRangeClick = false;
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (event.shiftKey) {
          const target =
            event.target && typeof (event.target as Element).closest === 'function'
              ? (event.target as Element)
              : null;
          if (
            target?.closest(
              '.polaris-dados-col-resize, thead, [data-action="toggle-expand"], [data-col-menu], [role="dialog"], [role="menu"]',
            )
          ) {
            return;
          }
          const cell = target?.closest<HTMLTableCellElement>('td[data-row-id][data-col-id]') ?? null;
          if (!cell || cell.closest('table') !== table) return;
          event.preventDefault();
          event.stopPropagation();
          if (!handledShiftPointerDown) {
            const rowId = cell.dataset.rowId;
            const colId = cell.dataset.colId;
            if (rowId && colId) {
              const coord: IdCellCoord = { rowId, colId };
              const anchor = cellRange?.anchor ?? coord;
              cellRange = { anchor, focus: coord };
              updatingRangeFocus = true;
              try {
                focusGridCell(cell, true);
              } finally {
                updatingRangeFocus = false;
              }
              syncGridRangeAttributes(table);
            }
          }
          handledShiftPointerDown = false;
        }
      },
      true,
    );

    table.addEventListener('focusin', (event) => {
      if (updatingRangeFocus || isDraggingRange || draft) return;
      const target =
        event.target && typeof (event.target as Element).closest === 'function'
          ? (event.target as Element)
          : null;
      if (!target || target.closest('thead, [data-action="toggle-expand"], [data-action="grid-fill-handle"]')) return;
      const cell = target.closest<HTMLTableCellElement>('td[data-row-id][data-col-id]');
      if (!cell || cell.closest('table') !== table) return;
      const rowId = cell.dataset.rowId;
      const colId = cell.dataset.colId;
      if (!rowId || !colId) return;
      cellRange = { anchor: { rowId, colId }, focus: { rowId, colId } };
      syncGridRangeAttributes(table);
    });
  };

  const renderGrid = (snapshot: ReadySnapshot): HTMLTableElement => {
    const formulaScope = formulaScopeForRender(snapshot);
    const table = document.createElement('table');
    table.className = 'polaris-dados-grid';
    table.setAttribute('aria-label', messages.table);
    table.style.borderCollapse = 'collapse';
    table.style.width = '100%';

    const head = document.createElement('thead');
    const headingRow = document.createElement('tr');
    for (const property of snapshot.schema.properties) {
      const heading = document.createElement('th');
      heading.scope = 'col';
      heading.textContent = property.name;
      heading.dataset.columnId = property.id;
      heading.style.textAlign = 'start';
      heading.style.padding = '0.45rem 0.65rem';
      heading.style.borderBottom = '1px solid currentColor';
      heading.style.opacity = '0.75';
      headingRow.append(heading);
    }
    head.append(headingRow);
    table.append(head);

    const body = document.createElement('tbody');
    for (const row of snapshot.rows) body.append(renderRow(snapshot, row, formulaScope));
    table.append(body);
    attachGridRangeListeners(table);
    syncGridRangeAttributes(table);
    return table;
  };

  const colHeaderFocusKey = (columnId: string): string => `col-header:${columnId}`;
  const colResizeFocusKey = (columnId: string): string => `col-resize:${columnId}`;

  const applyColumnStepMove = async (
    columnId: string,
    delta: -1 | 1,
    focusKeyAfter: string | null = colHeaderFocusKey(columnId),
  ) => {
    if (
      currentViewSnapshot?.status !== 'ready' ||
      currentSnapshot?.status !== 'ready' ||
      isLinkedReadOnly()
    )
      return;
    const knownIds = currentSnapshot.schema.properties.map((p) => p.id);
    const hiddenIds = currentViewSnapshot.config.hiddenColumns ?? [];
    const nextOrder = moveColumnByStep(
      currentViewSnapshot.config.columnOrder,
      knownIds,
      hiddenIds,
      columnId,
      delta,
    );
    if (!nextOrder) return;
    await commitLinkedConfigPatch({ columnOrder: nextOrder }, focusKeyAfter);
  };

  const applyColumnDrop = async (sourceColumnId: string, targetColumnId: string) => {
    if (
      currentViewSnapshot?.status !== 'ready' ||
      currentSnapshot?.status !== 'ready' ||
      isLinkedReadOnly()
    )
      return;
    const knownIds = currentSnapshot.schema.properties.map((p) => p.id);
    const hiddenIds = currentViewSnapshot.config.hiddenColumns ?? [];
    const nextOrder = reorderColumnOrder(
      currentViewSnapshot.config.columnOrder,
      knownIds,
      hiddenIds,
      sourceColumnId,
      targetColumnId,
      'before',
    );
    if (!nextOrder) return;
    await commitLinkedConfigPatch({ columnOrder: nextOrder }, colHeaderFocusKey(sourceColumnId));
  };

  const applyColumnWidth = async (
    columnId: string,
    nextWidth: number | null,
    focusKeyAfter: string | null = colResizeFocusKey(columnId),
  ) => {
    if (currentViewSnapshot?.status !== 'ready' || isLinkedReadOnly()) return;
    const nextWidths = { ...(currentViewSnapshot.config.columnWidths ?? {}) };
    if (nextWidth === null) {
      delete nextWidths[columnId];
    } else {
      nextWidths[columnId] = Math.round(
        Math.min(POLARIS_DADOS_MAX_COLUMN_WIDTH, Math.max(POLARIS_DADOS_MIN_COLUMN_WIDTH, nextWidth)),
      );
    }
    await commitLinkedConfigPatch({ columnWidths: nextWidths }, focusKeyAfter);
  };

  const applyColumnHidden = async (
    propertyId: string,
    hidden: boolean,
    focusKeyAfter: string | null = null,
  ) => {
    if (currentViewSnapshot?.status !== 'ready' || isLinkedReadOnly()) return;
    const currentHidden = currentViewSnapshot.config.hiddenColumns ?? [];
    const nextHidden = hidden
      ? [...new Set([...currentHidden, propertyId])]
      : currentHidden.filter((id) => id !== propertyId);
    if (hidden && openColumnMenuKey === propertyId) openColumnMenuKey = null;
    await commitLinkedConfigPatch({ hiddenColumns: nextHidden }, focusKeyAfter);
  };

  const applyColumnAlign = async (
    columnId: string,
    align: PolarisDadosColumnAlign,
    focusKeyAfter: string | null = null,
  ) => {
    if (currentViewSnapshot?.status !== 'ready' || isLinkedReadOnly()) return;
    const nextAlign = { ...(currentViewSnapshot.config.columnAlign ?? {}) };
    if (align === 'left') delete nextAlign[columnId];
    else nextAlign[columnId] = align;
    await commitLinkedConfigPatch({ columnAlign: nextAlign }, focusKeyAfter);
  };

  const applyColumnWrap = async (
    columnId: string,
    wrap: PolarisDadosColumnWrap,
    focusKeyAfter: string | null = null,
  ) => {
    if (currentViewSnapshot?.status !== 'ready' || isLinkedReadOnly()) return;
    const nextWrap = { ...(currentViewSnapshot.config.columnWrap ?? {}) };
    if (wrap === 'nowrap') delete nextWrap[columnId];
    else nextWrap[columnId] = wrap;
    await commitLinkedConfigPatch({ columnWrap: nextWrap }, focusKeyAfter);
  };

  const renderColumnHeaderMenu = (
    projection: ReturnType<typeof linkedProjection>,
    config: LinkedViewConfig,
    disabled: boolean,
  ): HTMLElement | null => {
    if (!openColumnMenuKey) return null;
    const visibleCols = projection.properties;
    const colIndex = visibleCols.findIndex((c) => c.columnId === openColumnMenuKey);
    if (colIndex < 0) return null;
    const column = visibleCols[colIndex]!;

    const menu = document.createElement('div');
    menu.className = 'polaris-dados-col-menu db-panel';
    menu.dataset.colMenu = column.columnId;
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', messages.columnActionsLabel(column.name));
    menu.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        const key = column.columnId;
        openColumnMenuKey = null;
        render(false, colHeaderFocusKey(key));
      }
    });

    const moveLeftBtn = document.createElement('button');
    moveLeftBtn.type = 'button';
    moveLeftBtn.className = 'db-options-item';
    moveLeftBtn.dataset.action = 'col-move-left';
    moveLeftBtn.dataset.columnKey = column.columnId;
    moveLeftBtn.dataset.focusKey = `col-move-left:${column.columnId}`;
    moveLeftBtn.textContent = messages.moveColumnLeft;
    moveLeftBtn.disabled = disabled || colIndex === 0;
    moveLeftBtn.addEventListener('click', () => {
      void applyColumnStepMove(column.columnId, -1, colHeaderFocusKey(column.columnId));
    });

    const moveRightBtn = document.createElement('button');
    moveRightBtn.type = 'button';
    moveRightBtn.className = 'db-options-item';
    moveRightBtn.dataset.action = 'col-move-right';
    moveRightBtn.dataset.columnKey = column.columnId;
    moveRightBtn.dataset.focusKey = `col-move-right:${column.columnId}`;
    moveRightBtn.textContent = messages.moveColumnRight;
    moveRightBtn.disabled = disabled || colIndex >= visibleCols.length - 1;
    moveRightBtn.addEventListener('click', () => {
      void applyColumnStepMove(column.columnId, 1, colHeaderFocusKey(column.columnId));
    });

    const alignGroup = document.createElement('div');
    alignGroup.className = 'polaris-dados-col-menu-row';
    const alignLabel = document.createElement('span');
    alignLabel.textContent = messages.columnAlignLabel;
    alignGroup.append(alignLabel);
    for (const [val, label] of [
      ['left', messages.alignLeft],
      ['center', messages.alignCenter],
      ['right', messages.alignRight],
    ] as const) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `button small${column.align === val ? ' is-active' : ''}`;
      btn.dataset.action = 'col-align';
      btn.dataset.align = val;
      btn.dataset.columnKey = column.columnId;
      btn.dataset.focusKey = `col-align:${column.columnId}:${val}`;
      btn.setAttribute('aria-pressed', String(column.align === val));
      btn.textContent = label;
      btn.disabled = disabled;
      btn.addEventListener('click', () => {
        void applyColumnAlign(column.columnId, val, `col-align:${column.columnId}:${val}`);
      });
      alignGroup.append(btn);
    }

    const wrapBtn = document.createElement('button');
    wrapBtn.type = 'button';
    wrapBtn.className = 'db-options-item';
    wrapBtn.dataset.action = 'col-wrap-toggle';
    wrapBtn.dataset.columnKey = column.columnId;
    wrapBtn.dataset.focusKey = `col-wrap-toggle:${column.columnId}`;
    wrapBtn.setAttribute('aria-pressed', String(column.wrap === 'wrap'));
    wrapBtn.textContent = column.wrap === 'wrap' ? messages.nowrapText : messages.wrapText;
    wrapBtn.disabled = disabled;
    wrapBtn.addEventListener('click', () => {
      void applyColumnWrap(
        column.columnId,
        column.wrap === 'wrap' ? 'nowrap' : 'wrap',
        `col-wrap-toggle:${column.columnId}`,
      );
    });

    menu.append(moveLeftBtn, moveRightBtn, alignGroup, wrapBtn);

    if (column.kind === 'property') {
      const hideBtn = document.createElement('button');
      hideBtn.type = 'button';
      hideBtn.className = 'db-options-item';
      hideBtn.dataset.action = 'col-hide';
      hideBtn.dataset.columnId = column.id;
      hideBtn.dataset.focusKey = `col-hide:${column.id}`;
      hideBtn.textContent = messages.hideColumn;
      hideBtn.disabled = disabled;
      hideBtn.addEventListener('click', () => {
        void applyColumnHidden(column.id, true, 'view-settings-toggle');
      });
      menu.append(hideBtn);
    }

    if (Object.hasOwn(config.columnWidths ?? {}, column.columnId)) {
      const resetWidthBtn = document.createElement('button');
      resetWidthBtn.type = 'button';
      resetWidthBtn.className = 'db-options-item';
      resetWidthBtn.dataset.action = 'col-width-reset';
      resetWidthBtn.dataset.columnKey = column.columnId;
      resetWidthBtn.dataset.focusKey = `col-width-reset:${column.columnId}`;
      resetWidthBtn.textContent = messages.resetColumnWidth;
      resetWidthBtn.disabled = disabled;
      resetWidthBtn.addEventListener('click', () => {
        void applyColumnWidth(column.columnId, null, colHeaderFocusKey(column.columnId));
      });
      menu.append(resetWidthBtn);
    }

    return menu;
  };

  const stickyLeftOffsets = (
    columns: readonly PresentedProperty[],
    frozen: number,
    widthOf: (column: PresentedProperty) => number,
  ): Array<number | null> => {
    let left = 0;
    return columns.map((column, index) => {
      if (index >= frozen) return null;
      const offset = left;
      left += widthOf(column);
      return offset;
    });
  };

  const applyStickyColumnStyle = (
    target: HTMLElement,
    stickyLeft: number | null,
    isFrozenLast: boolean,
    isHeader: boolean,
  ) => {
    if (stickyLeft === null) return;
    target.classList.add('is-frozen');
    if (isFrozenLast) target.classList.add('is-frozen-last');
    target.dataset.frozenColumn = 'true';
    target.style.position = 'sticky';
    target.style.left = `${stickyLeft}px`;
    target.style.zIndex = isHeader ? '3' : '2';
    target.style.background = 'var(--bg)';
  };

  const createCellExpandButton = (
    row: DataApiRow,
    columnId: string,
    columnName: string,
    expanded: boolean,
  ): HTMLButtonElement => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'polaris-dados-cell-expand';
    btn.dataset.action = 'toggle-expand';
    btn.dataset.rowId = row.id;
    btn.dataset.colId = columnId;
    btn.dataset.focusKey = expandFocusKey(row.id, columnId);
    btn.setAttribute('aria-expanded', String(expanded));
    const label = expanded
      ? messages.collapseCell(columnName, row.title)
      : messages.expandCell(columnName, row.title);
    btn.setAttribute('aria-label', label);
    btn.title = label;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', expanded ? 'm18 15-6-6-6 6' : 'm6 9 6 6 6-6');
    svg.append(path);
    btn.append(svg);
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      toggleCellExpand(row.id, columnId, expandFocusKey(row.id, columnId));
    });
    return btn;
  };

  const renderDisplayPropertyIndicator = (): HTMLSpanElement => {
    const badge = document.createElement('span');
    badge.className = 'db-display-indicator';
    badge.dataset.displayProperty = 'true';
    badge.setAttribute('role', 'img');
    badge.setAttribute('aria-label', messages.displayPropertyIndicator);
    badge.title = messages.displayPropertyIndicator;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z');
    const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    circle.setAttribute('cx', '12');
    circle.setAttribute('cy', '12');
    circle.setAttribute('r', '3');
    svg.append(path, circle);
    badge.append(svg);
    return badge;
  };

  const linkedRowDisplayLabel = (
    snapshot: ReadySnapshot,
    row: DataApiRow,
    formulaScope: FormulaEvaluationScope,
  ): string => {
    const displayPropId = snapshot.schema.displayPropertyId;
    if (!displayPropId) return row.title;
    const property = snapshot.schema.properties.find((candidate) => candidate.id === displayPropId);
    if (!property) return row.title;
    const display = displayCell(row, snapshot.schema.properties, property, formulaScope);
    if (display.kind === 'missing' || display.kind === 'null' || display.kind === 'error') {
      return row.title;
    }
    if (isContactPropType(property.type) && display.kind === 'text') {
      return contactDisplayText(property.type, display.value).trim() || row.title;
    }
    if (isVaultFilePropType(property.type) && display.kind === 'text') {
      return vaultFileLabel(display.value).trim() || row.title;
    }
    if (isRichTextPropType(property.type) && display.kind === 'text') {
      return richCellPlainText(display.value).trim() || row.title;
    }
    return display.text.trim() || row.title;
  };

  const renderLinkedGrid = (snapshot: ReadySnapshot, config: LinkedViewConfig): HTMLTableElement => {
    const formulaScope = formulaScopeForRender(snapshot);
    const projection = linkedProjection(snapshot, config);
    const readOnly = isLinkedReadOnly() || viewBusy || !!viewPendingFlush || !!draft;
    const widthOf = (column: PresentedProperty): number =>
      resizingColumn?.key === column.columnId ? resizingColumn.width : column.width;
    const totalWidth = projection.properties.reduce((sum, column) => sum + widthOf(column), 0);
    const frozen = Math.min(projection.frozenColumns, projection.properties.length);
    const offsets = stickyLeftOffsets(projection.properties, frozen, widthOf);
    const displayTargetId = snapshot.schema.displayPropertyId ?? ROW_TITLE_COLUMN_KEY;

    const table = document.createElement('table');
    table.className = `polaris-dados-grid is-row-${projection.rowHeight}`;
    table.dataset.frozenColumns = String(frozen);
    table.dataset.rowHeight = projection.rowHeight;
    table.dataset.displayPropertyId = snapshot.schema.displayPropertyId ?? '';
    table.setAttribute('aria-label', projection.hideTitle ? messages.linkedViewRegion : projection.title);
    table.style.borderCollapse = 'collapse';
    table.style.tableLayout = 'fixed';
    table.style.width = `${totalWidth}px`;
    table.style.minWidth = '100%';
    if (!projection.hideTitle) {
      const caption = document.createElement('caption');
      caption.dataset.viewTitle = 'true';
      caption.textContent = projection.title;
      table.append(caption);
    }

    const colgroup = document.createElement('colgroup');
    const colElements = new Map<string, HTMLTableColElement>();
    for (const column of projection.properties) {
      const col = document.createElement('col');
      col.dataset.columnKey = column.columnId;
      col.style.width = `${widthOf(column)}px`;
      colgroup.append(col);
      colElements.set(column.columnId, col);
    }
    table.append(colgroup);

    const head = document.createElement('thead');
    const headingRow = document.createElement('tr');
    projection.properties.forEach((column, colIndex) => {
      const colWidth = widthOf(column);
      const stickyLeft = offsets[colIndex] ?? null;
      const heading = document.createElement('th');
      heading.scope = 'col';
      heading.dataset.columnKey = column.key;
      heading.dataset.colId = column.columnId;
      if (column.kind === 'property') {
        heading.dataset.columnId = column.id;
        heading.dataset.columnType = column.property.type;
        heading.dataset.propDisplay = column.property.display ?? '';
        heading.dataset.propCurrency = column.property.currency ?? '';
        heading.dataset.propTimezone = column.property.timezone ?? '';
        heading.dataset.propIcon = column.property.icon ?? '';
        heading.dataset.propDescription = column.property.description ?? '';
        heading.dataset.propFormat = propFormatSignature(column.property);
      } else {
        heading.dataset.columnType = 'title';
      }
      heading.dataset.columnAlign = column.align;
      heading.dataset.columnWrap = column.wrap;
      heading.style.textAlign = column.align;
      heading.style.width = `${colWidth}px`;
      heading.style.padding =
        projection.rowHeight === 'compact'
          ? '0.2rem 0.5rem'
          : projection.rowHeight === 'tall'
            ? '0.5rem 0.65rem'
            : '0.45rem 0.65rem';
      heading.style.borderBottom = '1px solid currentColor';
      heading.style.whiteSpace = column.wrap === 'wrap' ? 'normal' : 'nowrap';
      if (stickyLeft !== null) {
        applyStickyColumnStyle(heading, stickyLeft, colIndex === frozen - 1, true);
        heading.style.opacity = '1';
      } else {
        heading.style.position = 'relative';
        heading.style.opacity = '0.85';
      }

      if (!readOnly) {
        heading.draggable = true;
        heading.addEventListener('dragstart', (event) => {
          const target = event.target;
          if (
            target instanceof document.defaultView!.HTMLElement &&
            target.closest('.polaris-dados-col-resize')
          ) {
            event.preventDefault();
            return;
          }
          draggingColumnKey = column.columnId;
          heading.classList.add('is-moving');
          if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', column.columnId);
          }
        });
        heading.addEventListener('dragover', (event) => {
          if (draggingColumnKey && draggingColumnKey !== column.columnId) {
            event.preventDefault();
          }
        });
        heading.addEventListener('drop', (event) => {
          event.preventDefault();
          const sourceKey =
            draggingColumnKey ?? event.dataTransfer?.getData('text/plain') ?? null;
          draggingColumnKey = null;
          heading.classList.remove('is-moving');
          if (sourceKey && sourceKey !== column.columnId) {
            void applyColumnDrop(sourceKey, column.columnId);
          }
        });
        heading.addEventListener('dragend', () => {
          draggingColumnKey = null;
          heading.classList.remove('is-moving');
        });
      }

      const headerRow = document.createElement('div');
      headerRow.className = 'db-header-row polaris-dados-col-header-row';
      const headerBtn = document.createElement('button');
      headerBtn.type = 'button';
      headerBtn.className = 'polaris-dados-col-header-btn';
      headerBtn.dataset.action = 'col-header-menu';
      headerBtn.dataset.columnKey = column.columnId;
      headerBtn.dataset.focusKey = colHeaderFocusKey(column.columnId);
      headerBtn.setAttribute('aria-haspopup', 'menu');
      headerBtn.setAttribute('aria-expanded', String(openColumnMenuKey === column.columnId));
      headerBtn.setAttribute('aria-label', messages.columnActionsLabel(column.name));
      if (column.kind === 'property' && column.property.description) {
        headerBtn.title = column.property.description;
      }
      headerBtn.textContent = column.name;
      headerBtn.style.textAlign = 'inherit';
      headerBtn.style.whiteSpace = column.wrap === 'wrap' ? 'normal' : 'nowrap';
      headerBtn.disabled = readOnly;
      headerBtn.addEventListener('click', () => {
        openColumnMenuKey = openColumnMenuKey === column.columnId ? null : column.columnId;
        render(false, colHeaderFocusKey(column.columnId));
      });
      headerBtn.addEventListener('keydown', (event) => {
        if (readOnly) return;
        if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
          if (event.key === 'ArrowLeft') {
            event.preventDefault();
            event.stopPropagation();
            void applyColumnStepMove(column.columnId, -1, colHeaderFocusKey(column.columnId));
          } else if (event.key === 'ArrowRight') {
            event.preventDefault();
            event.stopPropagation();
            void applyColumnStepMove(column.columnId, 1, colHeaderFocusKey(column.columnId));
          }
        }
      });
      headerRow.append(headerBtn);
      if (column.columnId === displayTargetId) {
        heading.dataset.displayProperty = 'true';
        headerRow.append(renderDisplayPropertyIndicator());
      }
      heading.append(headerRow);

      if (!readOnly) {
        const resizer = document.createElement('span');
        resizer.className = 'db-resize polaris-dados-col-resize';
        resizer.role = 'separator';
        resizer.setAttribute('aria-orientation', 'vertical');
        resizer.setAttribute('aria-label', messages.columnResizeLabel(column.name));
        resizer.setAttribute('aria-valuemin', String(POLARIS_DADOS_MIN_COLUMN_WIDTH));
        resizer.setAttribute('aria-valuemax', String(POLARIS_DADOS_MAX_COLUMN_WIDTH));
        resizer.setAttribute('aria-valuenow', String(colWidth));
        resizer.tabIndex = 0;
        resizer.dataset.action = 'col-resize';
        resizer.dataset.columnKey = column.columnId;
        resizer.dataset.focusKey = colResizeFocusKey(column.columnId);

        resizer.addEventListener('dblclick', (event) => {
          event.preventDefault();
          event.stopPropagation();
          void applyColumnWidth(column.columnId, null, colResizeFocusKey(column.columnId));
        });
        resizer.addEventListener('pointerdown', (event) => {
          event.preventDefault();
          event.stopPropagation();
          try {
            resizer.setPointerCapture?.(event.pointerId);
          } catch {
            // Virtual test environments may not implement pointer capture.
          }
          const startX = event.clientX;
          const startWidth = colWidth;
          let latestWidth = startWidth;
          const onMove = (moved: PointerEvent) => {
            latestWidth = Math.round(
              Math.min(
                POLARIS_DADOS_MAX_COLUMN_WIDTH,
                Math.max(POLARIS_DADOS_MIN_COLUMN_WIDTH, startWidth + moved.clientX - startX),
              ),
            );
            resizingColumn = { key: column.columnId, width: latestWidth };
            const colEl = colElements.get(column.columnId);
            if (colEl) colEl.style.width = `${latestWidth}px`;
            heading.style.width = `${latestWidth}px`;
            resizer.setAttribute('aria-valuenow', String(latestWidth));
            const nextTotal = projection.properties.reduce(
              (sum, candidate) =>
                sum + (candidate.columnId === column.columnId ? latestWidth : candidate.width),
              0,
            );
            table.style.width = `${nextTotal}px`;
            if (frozen > 0 && colIndex < frozen) {
              const liveOffsets = stickyLeftOffsets(projection.properties, frozen, (candidate) =>
                candidate.columnId === column.columnId ? latestWidth : candidate.width,
              );
              for (let idx = colIndex + 1; idx < frozen; idx += 1) {
                const offset = liveOffsets[idx];
                if (offset === null || offset === undefined) continue;
                const th = headingRow.children[idx] as HTMLElement | undefined;
                if (th) th.style.left = `${offset}px`;
                for (const bodyRow of table.querySelectorAll<HTMLTableRowElement>('tbody tr')) {
                  const td = bodyRow.cells[idx] as HTMLElement | undefined;
                  if (td) td.style.left = `${offset}px`;
                }
              }
            }
          };
          const finish = () => {
            document.removeEventListener('pointermove', onMove);
            document.removeEventListener('pointerup', finish);
            document.removeEventListener('pointercancel', finish);
            resizingColumn = null;
            if (latestWidth !== startWidth) {
              void applyColumnWidth(column.columnId, latestWidth, colResizeFocusKey(column.columnId));
            }
          };
          document.addEventListener('pointermove', onMove);
          document.addEventListener('pointerup', finish);
          document.addEventListener('pointercancel', finish);
        });
        resizer.addEventListener('keydown', (event) => {
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault();
            event.stopPropagation();
            const step = event.shiftKey ? 40 : 20;
            const delta = event.key === 'ArrowLeft' ? -step : step;
            void applyColumnWidth(
              column.columnId,
              colWidth + delta,
              colResizeFocusKey(column.columnId),
            );
          } else if (event.key === 'Home') {
            event.preventDefault();
            event.stopPropagation();
            void applyColumnWidth(column.columnId, null, colResizeFocusKey(column.columnId));
          }
        });
        heading.append(resizer);
      }

      headingRow.append(heading);
    });
    head.append(headingRow);
    table.append(head);

    const body = document.createElement('tbody');
    for (const row of projection.rows) {
      body.append(
        renderLinkedRow(
          snapshot,
          row,
          projection.properties,
          formulaScope,
          offsets,
          frozen,
          projection.rowHeight,
        ),
      );
    }
    table.append(body);
    attachGridRangeListeners(table);
    syncGridRangeAttributes(table);
    return table;
  };

  const renderLinkedRowFields = (
    snapshot: ReadySnapshot,
    row: DataApiRow,
    properties: readonly PresentedProperty[],
    formulaScope: FormulaEvaluationScope,
  ): HTMLElement => {
    const fields = document.createElement('div');
    fields.className = 'polaris-dados-record-fields';
    for (const column of properties) {
      if (column.kind !== 'property') continue;
      const item = document.createElement('div');
      item.className = 'polaris-dados-record-field';
      const label = document.createElement('span');
      label.className = 'polaris-dados-record-label';
      label.textContent = column.name;
      const valueCell = document.createElement('div');
      valueCell.className = 'polaris-dados-record-value';
      valueCell.dataset.field = column.id;
      if (draft?.rowId === row.id && draft.propertyId === column.id && draft.kind !== 'richText' && pendingFlush?.kind !== 'cell') {
        valueCell.append(renderEditor(row, column.property));
      } else {
        const value = displayCell(row, snapshot.schema.properties, column.property, formulaScope);
        const canEdit =
          editable &&
          !snapshot.readonly &&
          !draft &&
          canEditProperty(column.property) &&
          !busy &&
          !pendingFlush &&
          !viewDraft;
        if (canEdit)
          valueCell.append(renderEditableCellControl(row, column.property, value, snapshot.revision));
        else if (isRichTextPropType(column.property.type))
          valueCell.append(renderRichViewButton(row, column.property, value));
        else valueCell.append(renderCellValue(column.property, value));
      }
      item.append(label, valueCell);
      fields.append(item);
    }
    return fields;
  };

  const renderLinkedList = (
    snapshot: ReadySnapshot,
    projection: ReturnType<typeof linkedProjection>,
  ): HTMLElement => {
    const formulaScope = formulaScopeForRender(snapshot);
    const list = document.createElement('div');
    list.className = 'polaris-dados-list';
    list.setAttribute('role', 'list');
    list.setAttribute('aria-label', projection.hideTitle ? messages.linkedViewRegion : projection.title);
    for (const row of projection.rows) {
      const item = document.createElement('article');
      item.className = 'polaris-dados-list-item';
      item.setAttribute('role', 'listitem');
      item.dataset.rowId = row.id;
      const title = document.createElement('div');
      title.className = 'polaris-dados-record-title';
      title.textContent = linkedRowDisplayLabel(snapshot, row, formulaScope);
      item.append(title, renderLinkedRowFields(snapshot, row, projection.properties, formulaScope));
      list.append(item);
    }
    return list;
  };

  const renderLinkedGallery = (
    snapshot: ReadySnapshot,
    projection: ReturnType<typeof linkedProjection>,
  ): HTMLElement => {
    const formulaScope = formulaScopeForRender(snapshot);
    const gallery = document.createElement('div');
    gallery.className = 'polaris-dados-gallery';
    gallery.setAttribute('aria-label', projection.hideTitle ? messages.linkedViewRegion : projection.title);
    for (const row of projection.rows) {
      const card = document.createElement('article');
      card.className = 'polaris-dados-card';
      card.dataset.rowId = row.id;
      const title = document.createElement('div');
      title.className = 'polaris-dados-record-title';
      title.textContent = linkedRowDisplayLabel(snapshot, row, formulaScope);
      card.append(title, renderLinkedRowFields(snapshot, row, projection.properties, formulaScope));
      gallery.append(card);
    }
    return gallery;
  };

  const renderLinkedBody = (snapshot: ReadySnapshot, config: LinkedViewConfig): HTMLElement => {
    const projection = linkedProjection(snapshot, config);
    const readOnly = isLinkedReadOnly() || viewBusy || !!viewPendingFlush || !!draft;
    const body = document.createElement('div');
    body.className = 'polaris-dados-body';
    body.dataset.linkedBody = 'true';
    body.dataset.linkedLayout = projection.layout;
    if (projection.layout === 'list') {
      body.append(renderLinkedList(snapshot, projection));
    } else if (projection.layout === 'gallery') {
      body.append(renderLinkedGallery(snapshot, projection));
    } else {
      const colMenu = renderColumnHeaderMenu(projection, config, readOnly);
      if (colMenu) body.append(colMenu);
      const wrap = document.createElement('div');
      wrap.className = 'polaris-dados-grid-wrap';
      wrap.append(renderLinkedGrid(snapshot, config));
      body.append(wrap);
    }
    if (projection.rows.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'muted small polaris-dados-empty';
      empty.dataset.linkedEmpty = 'true';
      empty.textContent = messages.emptyRows;
      body.append(empty);
    }
    return body;
  };

  const renderLinkedRow = (
    snapshot: ReadySnapshot,
    row: DataApiRow,
    columns: readonly PresentedProperty[],
    formulaScope: FormulaEvaluationScope,
    offsets: readonly (number | null)[],
    frozen: number,
    rowHeight: PolarisDadosRowHeight,
  ): HTMLTableRowElement => {
    const tableRow = document.createElement('tr');
    tableRow.dataset.rowId = row.id;
    const rowExpanded = columns.some((column) =>
      expandedCells.has(cellExpandKey(row.id, column.columnId)),
    );
    if (rowExpanded) {
      tableRow.classList.add('is-row-expanded');
      tableRow.dataset.expanded = 'true';
    }
    columns.forEach((column, colIndex) => {
      tableRow.append(
        renderLinkedCell(
          snapshot,
          row,
          column,
          formulaScope,
          offsets[colIndex] ?? null,
          colIndex === frozen - 1,
          rowHeight,
          rowExpanded,
        ),
      );
    });
    return tableRow;
  };

  const applyCellPresentation = (
    cell: HTMLTableCellElement,
    align: PolarisDadosColumnAlign,
    wrap: PolarisDadosColumnWrap,
    rowHeight: PolarisDadosRowHeight,
    cellExpanded: boolean,
    rowExpanded: boolean,
  ) => {
    cell.dataset.columnAlign = align;
    cell.dataset.columnWrap = wrap;
    cell.dataset.rowHeight = rowHeight;
    cell.style.textAlign = align;
    cell.style.padding =
      rowHeight === 'compact'
        ? '0.2rem 0.5rem'
        : rowHeight === 'tall'
          ? '0.55rem 0.65rem'
          : '0.45rem 0.65rem';
    if (cellExpanded) {
      cell.classList.add('is-cell-expanded');
      cell.dataset.cellExpanded = 'true';
    }
    if (rowExpanded || rowHeight === 'tall') {
      cell.style.verticalAlign = 'top';
    }
    if (wrap === 'wrap' || cellExpanded || rowHeight === 'tall') {
      cell.style.whiteSpace = 'normal';
      cell.style.overflowWrap = 'anywhere';
      cell.style.overflow = cellExpanded || wrap === 'wrap' ? 'visible' : 'hidden';
      cell.style.textOverflow = 'clip';
    } else {
      cell.style.whiteSpace = 'nowrap';
      cell.style.overflow = 'hidden';
      cell.style.textOverflow = 'ellipsis';
    }
  };

  const renderLinkedCell = (
    snapshot: ReadySnapshot,
    row: DataApiRow,
    column: PresentedProperty,
    formulaScope: FormulaEvaluationScope,
    stickyLeft: number | null,
    isFrozenLast: boolean,
    rowHeight: PolarisDadosRowHeight,
    rowExpanded: boolean,
  ): HTMLTableCellElement => {
    const cellExpanded = expandedCells.has(cellExpandKey(row.id, column.columnId));
    if (column.kind === 'property') {
      const cell = renderCell(snapshot, row, column.property, formulaScope);
      cell.dataset.columnKey = column.key;
      cell.dataset.colId = column.columnId;
      applyCellPresentation(cell, column.align, column.wrap, rowHeight, cellExpanded, rowExpanded);
      applyStickyColumnStyle(cell, stickyLeft, isFrozenLast, false);
      const isEditingThisCell =
        draft?.rowId === row.id && draft.propertyId === column.id && pendingFlush?.kind !== 'cell';
      if (!isEditingThisCell && !isRichTextPropType(column.property.type)) {
        const display = displayCell(row, snapshot.schema.properties, column.property, formulaScope);
        if (
          cellExpanded ||
          display.accessibleText.length >= 24 ||
          display.accessibleText.includes('\n')
        ) {
          const inner = document.createElement('div');
          inner.className = 'polaris-dados-cell-inner';
          const existing = [...cell.childNodes];
          for (const child of existing) inner.append(child);
          inner.append(createCellExpandButton(row, column.columnId, column.name, cellExpanded));
          cell.append(inner);
        }
      }
      return cell;
    }
    const cell = document.createElement('td');
    cell.dataset.rowId = row.id;
    cell.dataset.columnKey = column.key;
    cell.dataset.colId = column.columnId;
    cell.dataset.rowTitle = 'true';
    cell.dataset.focusKey = gridCellFocusKey(row.id, '@row-title');
    cell.tabIndex = -1;
    cell.style.borderBottom = '1px solid currentColor';
    applyCellPresentation(cell, column.align, column.wrap, rowHeight, cellExpanded, rowExpanded);
    applyStickyColumnStyle(cell, stickyLeft, isFrozenLast, false);
    const title = document.createElement('span');
    title.textContent = row.title;
    title.setAttribute('aria-label', `${column.name}: ${row.title}`);
    if (cellExpanded || row.title.length >= 24 || row.title.includes('\n')) {
      const inner = document.createElement('div');
      inner.className = 'polaris-dados-cell-inner';
      inner.append(title, createCellExpandButton(row, column.columnId, column.name, cellExpanded));
      cell.append(inner);
    } else {
      cell.append(title);
    }
    return cell;
  };

  const renderRow = (
    snapshot: ReadySnapshot,
    row: DataApiRow,
    formulaScope: FormulaEvaluationScope,
  ): HTMLTableRowElement => {
    const tableRow = document.createElement('tr');
    tableRow.dataset.rowId = row.id;
    for (const property of snapshot.schema.properties) {
      tableRow.append(renderCell(snapshot, row, property, formulaScope));
    }
    return tableRow;
  };

  const renderCell = (
    snapshot: ReadySnapshot,
    row: DataApiRow,
    property: ProviderProperty,
    formulaScope: FormulaEvaluationScope,
  ): HTMLTableCellElement => {
    const cell = document.createElement('td');
    cell.dataset.rowId = row.id;
    cell.dataset.colId = property.id;
    cell.dataset.field = property.id;
    cell.dataset.focusKey = gridCellFocusKey(row.id, `property:${property.id}`);
    cell.tabIndex = -1;
    cell.style.padding = '0.45rem 0.65rem';
    cell.style.borderBottom = '1px solid currentColor';

    if (draft?.rowId === row.id && draft.propertyId === property.id && draft.kind !== 'richText' && pendingFlush?.kind !== 'cell') {
      cell.append(renderEditor(row, property));
    } else {
      const value = displayCell(row, snapshot.schema.properties, property, formulaScope);
      const canEdit =
        editable &&
        !snapshot.readonly &&
        !draft &&
        canEditProperty(property) &&
        !busy &&
        !pendingFlush &&
        !viewDraft;
      if (canEdit) cell.append(renderEditableCellControl(row, property, value, snapshot.revision));
      else if (isRichTextPropType(property.type)) cell.append(renderRichViewButton(row, property, value));
      else cell.append(renderCellValue(property, value));
    }
    return cell;
  };

  const updateGridInPlace = (snapshot: ReadySnapshot): boolean => {
    const table = container.querySelector<HTMLTableElement>('table');
    const headingRow = table?.querySelector('thead tr');
    const renderedRows = [...(table?.querySelectorAll<HTMLTableRowElement>('tbody tr') ?? [])];
    if (
      !table ||
      !headingRow ||
      headingRow.children.length !== snapshot.schema.properties.length ||
      renderedRows.length !== snapshot.rows.length
    )
      return false;

    const headings = [...headingRow.querySelectorAll<HTMLTableCellElement>('th')];
    if (headings.some((heading, index) => heading.dataset.columnId !== snapshot.schema.properties[index]?.id))
      return false;
    if (renderedRows.some((row, index) => row.dataset.rowId !== snapshot.rows[index]?.id)) return false;
    if (renderedRows.some((row) => row.querySelectorAll('td').length !== snapshot.schema.properties.length))
      return false;

    const gridFocus = captureGridFocus(table);
    const formulaScope = formulaScopeForRender(snapshot);
    for (let column = 0; column < snapshot.schema.properties.length; column += 1) {
      const property = snapshot.schema.properties[column]!;
      headings[column]!.textContent = property.name;
    }
    for (let rowIndex = 0; rowIndex < snapshot.rows.length; rowIndex += 1) {
      const row = snapshot.rows[rowIndex]!;
      const renderedRow = renderedRows[rowIndex]!;
      const cells = [...renderedRow.querySelectorAll<HTMLTableCellElement>('td')];
      for (let column = 0; column < snapshot.schema.properties.length; column += 1) {
        const property = snapshot.schema.properties[column]!;
        const cell = cells[column]!;
        if (draft?.rowId === row.id && draft.propertyId === property.id) {
          const textarea = cell.querySelector<HTMLTextAreaElement>('textarea[data-field]');
          const checkbox = cell.querySelector<HTMLInputElement>('input[type="checkbox"][data-field]');
          const checkboxStatus = cell.querySelector<HTMLElement>('[data-checkbox-status]');
          const checkboxClear = cell.querySelector<HTMLButtonElement>('button[data-action="checkbox-clear"]');
          const save = cell.querySelector<HTMLButtonElement>('button[data-action="save"]');
          const cancel = cell.querySelector<HTMLButtonElement>('button[data-action="cancel"]');
          if (textarea) {
            const readonly = textDraftReadonly();
            if (textarea.readOnly !== readonly) textarea.readOnly = readonly;
          }
          if (checkbox && draft?.kind === 'checkbox') {
            checkbox.disabled = checkboxDraftReadonly();
            checkbox.checked = draft.checked;
            checkbox.indeterminate = checkboxDraftIndeterminate(draft);
            if (checkboxStatus) checkboxStatus.textContent = checkboxDraftStatus(draft);
            if (checkboxClear) {
              checkboxClear.disabled =
                checkboxDraftReadonly() ||
                draft.cleared ||
                (draft.initialValue.kind !== 'boolean' && !draft.touched);
            }
          }
          if (save)
            save.disabled = draft?.kind === 'checkbox' ? checkboxDraftWriteBlocked() : draftWriteBlocked();
          if (cancel) cancel.disabled = busy || pendingFlush?.kind === 'cell';
          continue;
        }
        cell.replaceWith(renderCell(snapshot, row, property, formulaScope));
      }
    }
    refreshNotices(snapshot);
    syncGridRangeAttributes(table);
    if (gridFocus) restoreGridFocus(gridFocus, table);
    return true;
  };

  const updateLinkedGridInPlace = (snapshot: ReadySnapshot): boolean => {
    if (currentViewSnapshot?.status !== 'ready') return false;
    const projection = linkedProjection(snapshot, currentViewSnapshot.config);
    if (projection.collapsed || projection.layout !== 'table') return false;
    const table = container.querySelector<HTMLTableElement>('table');
    const headingRow = table?.querySelector('thead tr');
    const renderedRows = [...(table?.querySelectorAll<HTMLTableRowElement>('tbody tr') ?? [])];
    const hasCaption = Boolean(table?.querySelector('caption'));
    if (
      !table ||
      !headingRow ||
      hasCaption !== !projection.hideTitle ||
      headingRow.children.length !== projection.properties.length ||
      renderedRows.length !== projection.rows.length ||
      (projection.rows.length === 0) !== Boolean(container.querySelector('[data-linked-empty]'))
    )
      return false;
    const headings = [...headingRow.querySelectorAll<HTMLTableCellElement>('th')];
    const cols = [...table.querySelectorAll<HTMLTableColElement>('colgroup col')];
    const frozen = Math.min(projection.frozenColumns, projection.properties.length);
    if (
      table.dataset.frozenColumns !== String(frozen) ||
      table.dataset.rowHeight !== projection.rowHeight ||
      (table.dataset.displayPropertyId ?? '') !== (snapshot.schema.displayPropertyId ?? '')
    ) {
      return false;
    }
    if (headings.some((heading, index) => heading.dataset.columnKey !== projection.properties[index]?.key))
      return false;
    if (
      headings.some((heading, index) => {
        const prop = projection.properties[index];
        if (!prop) return true;
        if (
          heading.dataset.columnAlign !== prop.align ||
          heading.dataset.columnWrap !== prop.wrap ||
          cols[index]?.style.width !== `${prop.width}px`
        ) {
          return true;
        }
        if (prop.kind !== 'property') return heading.dataset.columnType !== 'title';
        return (
          heading.dataset.columnType !== prop.property.type ||
          (heading.dataset.propDisplay ?? '') !== (prop.property.display ?? '') ||
          (heading.dataset.propCurrency ?? '') !== (prop.property.currency ?? '') ||
          (heading.dataset.propTimezone ?? '') !== (prop.property.timezone ?? '') ||
          (heading.dataset.propIcon ?? '') !== (prop.property.icon ?? '') ||
          (heading.dataset.propDescription ?? '') !== (prop.property.description ?? '') ||
          (heading.dataset.propFormat ?? '') !== propFormatSignature(prop.property)
        );
      })
    ) {
      return false;
    }
    if (renderedRows.some((row, index) => row.dataset.rowId !== projection.rows[index]?.id)) return false;
    if (renderedRows.some((row) => row.querySelectorAll('td').length !== projection.properties.length))
      return false;
    if (
      renderedRows.some((row) =>
        [...row.querySelectorAll<HTMLTableCellElement>('td')].some(
          (cell, index) => cell.dataset.columnKey !== projection.properties[index]?.key,
        ),
      )
    )
      return false;

    const gridFocus = captureGridFocus(table);
    const formulaScope = formulaScopeForRender(snapshot);
    table.setAttribute('aria-label', projection.hideTitle ? messages.linkedViewRegion : projection.title);
    const caption = table.querySelector('caption');
    if (caption) caption.textContent = projection.title;
    const toolbarTitle = container.querySelector<HTMLElement>('[data-view-toolbar] [data-view-title]');
    if (toolbarTitle) toolbarTitle.textContent = projection.title;
    const inlineInput = container.querySelector<HTMLInputElement>(
      '[data-view-toolbar] [data-action="view-inline-title"]',
    );
    if (inlineInput && inlineTitleDraft === null && document.activeElement !== inlineInput) {
      inlineInput.value = projection.title;
    }
    for (let column = 0; column < projection.properties.length; column += 1) {
      const colProp = projection.properties[column]!;
      const headerBtn = headings[column]!.querySelector<HTMLButtonElement>('[data-action="col-header-menu"]');
      if (headerBtn) {
        headerBtn.textContent = colProp.name;
        headerBtn.setAttribute('aria-label', messages.columnActionsLabel(colProp.name));
      } else {
        headings[column]!.textContent = colProp.name;
      }
    }
    const offsets = stickyLeftOffsets(projection.properties, frozen, (column) => column.width);
    for (let rowIndex = 0; rowIndex < projection.rows.length; rowIndex += 1) {
      const row = projection.rows[rowIndex]!;
      const renderedRow = renderedRows[rowIndex]!;
      const rowExpanded = projection.properties.some((column) =>
        expandedCells.has(cellExpandKey(row.id, column.columnId)),
      );
      renderedRow.classList.toggle('is-row-expanded', rowExpanded);
      if (rowExpanded) renderedRow.dataset.expanded = 'true';
      else delete renderedRow.dataset.expanded;
      const cells = [...renderedRow.querySelectorAll<HTMLTableCellElement>('td')];
      for (let columnIndex = 0; columnIndex < projection.properties.length; columnIndex += 1) {
        const column = projection.properties[columnIndex]!;
        const cell = cells[columnIndex]!;
        if (column.kind === 'property' && draft?.rowId === row.id && draft.propertyId === column.id) {
          const textarea = cell.querySelector<HTMLTextAreaElement>('textarea[data-field]');
          const checkbox = cell.querySelector<HTMLInputElement>('input[type="checkbox"][data-field]');
          const checkboxStatus = cell.querySelector<HTMLElement>('[data-checkbox-status]');
          const checkboxClear = cell.querySelector<HTMLButtonElement>('button[data-action="checkbox-clear"]');
          const save = cell.querySelector<HTMLButtonElement>('button[data-action="save"]');
          const cancel = cell.querySelector<HTMLButtonElement>('button[data-action="cancel"]');
          if (textarea) {
            const readonly = textDraftReadonly();
            if (textarea.readOnly !== readonly) textarea.readOnly = readonly;
          }
          if (checkbox && draft?.kind === 'checkbox') {
            checkbox.disabled = checkboxDraftReadonly() || !!viewDraft;
            checkbox.checked = draft.checked;
            checkbox.indeterminate = checkboxDraftIndeterminate(draft);
            if (checkboxStatus) checkboxStatus.textContent = checkboxDraftStatus(draft);
            if (checkboxClear) {
              checkboxClear.disabled =
                checkboxDraftReadonly() ||
                !!viewDraft ||
                draft.cleared ||
                (draft.initialValue.kind !== 'boolean' && !draft.touched);
            }
          }
          if (save)
            save.disabled =
              (draft?.kind === 'checkbox' ? checkboxDraftWriteBlocked() : draftWriteBlocked()) || !!viewDraft;
          if (cancel) cancel.disabled = busy || pendingFlush?.kind === 'cell';
          continue;
        }
        cell.replaceWith(
          renderLinkedCell(
            snapshot,
            row,
            column,
            formulaScope,
            offsets[columnIndex] ?? null,
            columnIndex === frozen - 1,
            projection.rowHeight,
            rowExpanded,
          ),
        );
      }
    }
    refreshNotices(snapshot);
    syncGridRangeAttributes(table);
    if (gridFocus) restoreGridFocus(gridFocus, table);
    return true;
  };

  const updateLinkedFormulaCellsInPlace = (snapshot: ReadySnapshot): boolean => {
    if (currentViewSnapshot?.status !== 'ready') return false;
    const body = container.querySelector<HTMLElement>('[data-linked-body]');
    if (!body) return false;
    const projection = linkedProjection(snapshot, currentViewSnapshot.config);
    const formulaScope = formulaScopeForRender(snapshot);
    const rowsById = new Map(snapshot.rows.map((row) => [row.id, row]));
    const formulaColumns = new Map(
      projection.allProperties
        .filter(
          (column): column is Extract<PresentedProperty, { readonly kind: 'property' }> =>
            column.kind === 'property' && isCalculatedProperty(column.property),
        )
        .map((column) => [column.columnId, column]),
    );
    const displayProperty = snapshot.schema.properties.find(
      (property) => property.id === snapshot.schema.displayPropertyId,
    );
    let updated = false;

    if (body.dataset.linkedLayout !== 'table') {
      for (const item of body.querySelectorAll<HTMLElement>('[data-row-id]')) {
        const rowId = item.dataset.rowId;
        const row = rowId ? rowsById.get(rowId) : undefined;
        if (!row) continue;
        const title = item.querySelector<HTMLElement>('.polaris-dados-record-title');
        if (title && displayProperty && isCalculatedProperty(displayProperty)) {
          title.textContent = linkedRowDisplayLabel(snapshot, row, formulaScope);
          updated = true;
        }
        for (const value of item.querySelectorAll<HTMLElement>('.polaris-dados-record-value[data-field]')) {
          const propertyId = value.dataset.field;
          const column = propertyId ? formulaColumns.get(propertyId) : undefined;
          if (!column) continue;
          value.replaceChildren(
            renderCellValue(
              column.property,
              displayCell(row, snapshot.schema.properties, column.property, formulaScope),
            ),
          );
          updated = true;
        }
      }
      return updated;
    }

    const table = body.querySelector<HTMLTableElement>('table.polaris-dados-grid');
    if (!table) return false;

    for (const renderedRow of table.querySelectorAll<HTMLTableRowElement>('tbody tr[data-row-id]')) {
      const rowId = renderedRow.dataset.rowId;
      const row = rowId ? rowsById.get(rowId) : undefined;
      if (!row) continue;
      const rowExpanded = renderedRow.dataset.expanded === 'true';
      for (const cell of renderedRow.querySelectorAll<HTMLTableCellElement>('td[data-col-id]')) {
        const propertyId = cell.dataset.colId;
        const column = propertyId ? formulaColumns.get(propertyId) : undefined;
        if (!column) continue;
        const replacement = renderLinkedCell(
          snapshot,
          row,
          column,
          formulaScope,
          null,
          cell.classList.contains('is-frozen-last'),
          projection.rowHeight,
          rowExpanded,
        );
        cell.replaceChildren(...replacement.childNodes);
        updated = true;
      }
    }
    return updated;
  };

  const refreshLinkedTable = () => {
    if (!view || currentViewSnapshot?.status !== 'ready' || currentSnapshot?.status !== 'ready') return;
    if (effectiveCollapsed()) {
      container.querySelector('[data-linked-body]')?.remove();
      refreshNotices(currentSnapshot);
      return;
    }
    const replacement = renderLinkedBody(currentSnapshot, currentViewSnapshot.config);
    const previous = container.querySelector<HTMLElement>('[data-linked-body]');
    const previousTable = previous?.querySelector<HTMLTableElement>('table') ?? null;
    const gridFocus = captureGridFocus(previousTable);
    if (previous) previous.replaceWith(replacement);
    else {
      const anchor =
        container.querySelector<HTMLElement>('[data-view-settings]') ??
        container.querySelector<HTMLElement>('[data-view-toolbar]');
      anchor?.after(replacement);
    }
    const toolbarTitle = container.querySelector<HTMLElement>('[data-view-toolbar] [data-view-title]');
    if (toolbarTitle) toolbarTitle.textContent = currentViewSnapshot.config.title;
    refreshNotices(currentSnapshot);
    const nextTable = replacement.querySelector<HTMLTableElement>('table');
    if (nextTable) syncGridRangeAttributes(nextTable);
    syncGridFillControls();
    if (gridFocus && nextTable) restoreGridFocus(gridFocus, nextTable);
  };

  const canEditProperty = (property: ProviderProperty): boolean =>
    !isCalculatedProperty(property) && (
    property.type === 'number' ||
    (property.type === 'text' && typeof data.patchTextCell === 'function') ||
    (property.type === 'checkbox' && typeof data.patchCheckboxCell === 'function') ||
    (isContactPropType(property.type) && typeof data.patchContactCell === 'function') ||
    ((property.type === 'select' || property.type === 'multiSelect') &&
      typeof data.patchChoiceCell === 'function') ||
    ((property.type === 'date' || property.type === 'datetime') &&
      typeof data.patchDateCell === 'function') ||
    (property.type === 'duration' && typeof data.patchDurationCell === 'function') ||
    (isVaultFilePropType(property.type) && typeof data.patchFileCell === 'function') ||
    (isRichTextPropType(property.type) && typeof data.patchRichTextCell === 'function'));

  const openCellEditor = (
    row: DataApiRow,
    property: ProviderProperty,
    value: CellDisplay,
    revision: string,
    seedText: string | null,
  ): boolean => {
    if (busy || pendingFlush || draft || disposed || signal.aborted || !editable || viewDraft) return false;
    let latest: DataApiSnapshot;
    try {
      latest = data.snapshot(databaseId);
    } catch {
      return false;
    }
    if (latest.status !== 'ready' || latest.readonly || latest.revision !== revision) {
      snapshotUpdated(latest);
      return false;
    }
    const latestRow = latest.rows.find((candidate) => candidate.id === row.id);
    const latestProperty = latest.schema.properties.find((candidate) => candidate.id === property.id);
    if (!latestRow || latestProperty?.type !== property.type) {
      snapshotUpdated(latest);
      return false;
    }
    const latestValue = latestRow.properties[property.id];
    const base = {
      rowId: row.id,
      propertyId: property.id,
      expectedRevision: latest.revision,
      blocked: null,
      errorCode: null,
      errorDetail: null,
    } as const;
    const collapseMultiCellRangeForEdit = () => {
      if (!cellRange) return;
      const isDifferentAnchorFocus =
        cellRange.anchor.rowId !== cellRange.focus.rowId || cellRange.anchor.colId !== cellRange.focus.colId;
      const model = getActiveGridTableModel();
      const resolved = model
        ? resolveIdCellRange(
            cellRange,
            model.rows.map((candidate) => candidate.id),
            model.columns.map((candidate) => candidate.colId),
          )
        : null;
      if ((resolved && cellRangeSize(resolved.bounds) > 1) || isDifferentAnchorFocus) {
        cellRange = {
          anchor: { rowId: row.id, colId: property.id },
          focus: { rowId: row.id, colId: property.id },
        };
      }
    };
    if (property.type === 'text') {
      if (typeof data.patchTextCell !== 'function') return false;
      const originalRawValue = typeof latestValue === 'string' ? latestValue : '';
      const rawValue = seedText ?? originalRawValue;
      draft = {
        ...base,
        kind: 'text',
        initialRawValue: originalRawValue,
        rawValue,
        initialVisibleValue: normalizeTextAreaValue(originalRawValue),
        schemaSignature: textSchemaSignature(latest),
        focused: false,
        composing: false,
        selectionStart: seedText === null ? 0 : rawValue.length,
        selectionEnd: seedText === null ? 0 : rawValue.length,
      };
      checkpointDraft();
    } else if (property.type === 'checkbox') {
      if (typeof data.patchCheckboxCell !== 'function') return false;
      const initialValue = readCheckboxInitialValue(latestRow.properties, property.id);
      if (!initialValue) return false;
      draft = {
        ...base,
        kind: 'checkbox',
        initialValue,
        schemaSignature: textSchemaSignature(latest),
        checked: initialValue.kind === 'boolean' ? initialValue.value : false,
        cleared: false,
        touched: false,
        focused: false,
      };
      checkpointDraft();
    } else if (isContactPropType(property.type)) {
      if (seedText !== null || typeof data.patchContactCell !== 'function') return false;
      const raw = typeof latestValue === 'string' ? latestValue : '';
      const parsed = raw ? parseContactValue(property.type, raw) : { raw: '', label: null, target: '' };
      draft = {
        ...base,
        kind: 'contact',
        propType: property.type,
        targetValue: parsed.target,
        labelValue: parsed.label ?? '',
      };
    } else if (property.type === 'select' || property.type === 'multiSelect') {
      if (seedText !== null || typeof data.patchChoiceCell !== 'function') return false;
      const selectedIds =
        property.type === 'multiSelect'
          ? Array.isArray(latestValue)
            ? latestValue.filter((item): item is string => typeof item === 'string')
            : []
          : typeof latestValue === 'string' && latestValue
            ? [latestValue]
            : [];
      draft = {
        ...base,
        kind: 'choice',
        multi: property.type === 'multiSelect',
        selectedIds,
        searchQuery: '',
      };
    } else if (property.type === 'date') {
      if (seedText !== null || typeof data.patchDateCell !== 'function') return false;
      draft = {
        ...base,
        kind: 'date',
        rawValue: typeof latestValue === 'string' ? latestValue : '',
      };
    } else if (property.type === 'datetime') {
      if (seedText !== null || typeof data.patchDateCell !== 'function') return false;
      draft = {
        ...base,
        kind: 'datetime',
        rawValue: typeof latestValue === 'string' ? formatDateTimeForInput(latestValue, property.timezone) : '',
      };
    } else if (property.type === 'duration') {
      if (seedText !== null || typeof data.patchDurationCell !== 'function') return false;
      draft = {
        ...base,
        kind: 'duration',
        rawValue:
          typeof latestValue === 'number' ? formatDuration(latestValue, property.durationUnit) : '',
      };
    } else if (isVaultFilePropType(property.type)) {
      if (seedText !== null || typeof data.patchFileCell !== 'function') return false;
      draft = {
        ...base,
        kind: 'file',
        propType: property.type,
        selectedPath: typeof latestValue === 'string' ? latestValue : '',
        searchQuery: '',
      };
    } else if (isRichTextPropType(property.type)) {
      if (seedText !== null || typeof data.patchRichTextCell !== 'function') return false;
      const initialRawValue = typeof latestValue === 'string' ? latestValue : '';
      draft = {
        ...base,
        kind: 'richText',
        initialRawValue,
        rawValue: initialRawValue,
      };
      collapseMultiCellRangeForEdit();
      syncGridRangeAttributes(container.querySelector<HTMLTableElement>('table.polaris-dados-grid'));
      notice = null;
      closeActiveRichModal();
      const triggerButton = container.querySelector<HTMLElement>(
        `[data-focus-key="${focusKey('edit', row.id, property.id)}"]`,
      );
      activeRichModal = openRichCellModal({
        ownerDocument: document,
        title: `${property.name} · ${row.title}`,
        initialMarkdown: initialRawValue,
        editable: true,
        labels: richCellLabelsFromProvider(messages),
        vaultFiles,
        openExternal,
        returnFocusTo: triggerButton,
        onSave: async (nextMarkdown) => {
          if (
            !draft ||
            draft.kind !== 'richText' ||
            draft.rowId !== row.id ||
            draft.propertyId !== property.id
          ) {
            return messages.staleDraft;
          }
          if (draft.blocked === 'stale') return messages.staleDraft;
          if (draft.blocked !== null) return draft.errorDetail ?? messages.readonly;
          const normalizedNext = nextMarkdown ?? null;
          const normalizedInitial = draft.initialRawValue.trim() ? draft.initialRawValue : null;
          if (normalizedNext === normalizedInitial) {
            activeRichModal = null;
            draft = null;
            notice = null;
            render(true);
            return true;
          }
          draft.rawValue = nextMarkdown ?? '';
          await saveDraft();
          if (pendingFlush !== null || draft !== null || notice?.kind === 'error') {
            return notice?.message ?? 'Save failed.';
          }
          activeRichModal = null;
          return true;
        },
        onCancel: () => {
          activeRichModal = null;
          cancelDraft();
        },
      });
      return true;
    } else if (property.type === 'number') {
      if (typeof data.patchCell !== 'function') return false;
      const initialRawValue = value.kind === 'number' ? String(value.value) : '';
      draft = {
        ...base,
        kind: 'number',
        initialRawValue,
        rawValue: seedText ?? initialRawValue,
        composing: false,
      };
    } else return false;
    collapseMultiCellRangeForEdit();
    notice = null;
    render(false, focusKey('input', row.id, property.id));
    if (seedText !== null && draft?.kind === 'text') {
      const textarea = [...container.querySelectorAll<HTMLTextAreaElement>('textarea[data-field]')].find(
        (candidate) => candidate.dataset.rowId === row.id && candidate.dataset.field === property.id,
      );
      if (textarea) {
        const caret = textarea.value.length;
        try {
          textarea.setSelectionRange(caret, caret);
        } catch {
          // Keep the seeded draft usable when a host textarea cannot expose its selection.
        }
        draft.selectionStart = caret;
        draft.selectionEnd = caret;
        checkpointDraft();
      }
    } else if (seedText !== null && draft?.kind === 'number') {
      const numberInput = [...container.querySelectorAll<HTMLInputElement>('input[data-field]')].find(
        (candidate) => candidate.dataset.rowId === row.id && candidate.dataset.field === property.id,
      );
      if (numberInput) {
        const caret = numberInput.value.length;
        try {
          numberInput.setSelectionRange(caret, caret);
        } catch {
          // Keep the seeded draft usable when a host input cannot expose its selection.
        }
      }
    }
    return true;
  };

  const renderRichViewButton = (
    row: DataApiRow,
    property: ProviderProperty,
    value: CellDisplay,
  ): HTMLButtonElement => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'prop-select prop-rich-trigger polaris-dados-rich-view-btn';
    button.dataset.action = 'rich-view';
    button.dataset.richOpen = 'view';
    button.dataset.rowId = row.id;
    button.dataset.field = property.id;
    button.setAttribute('aria-label', `${property.name} (${messages.richView})`);
    button.append(renderCellValue(property, value));
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      closeActiveRichModal();
      const rawMarkdown = value.kind === 'text' ? value.value : '';
      activeRichModal = openRichCellModal({
        ownerDocument: document,
        title: `${property.name} · ${row.title}`,
        initialMarkdown: rawMarkdown,
        editable: false,
        labels: richCellLabelsFromProvider(messages),
        vaultFiles,
        openExternal,
        returnFocusTo: button,
        onSave: () => true,
        onCancel: () => {
          activeRichModal = null;
        },
      });
    });
    return button;
  };

  const renderEditableCellControl = (
    row: DataApiRow,
    property: ProviderProperty,
    value: CellDisplay,
    revision: string,
  ): HTMLElement => {
    if (isContactPropType(property.type) && value.kind === 'text') {
      const href = contactHref(property.type, value.value);
      if (href) {
        const wrap = document.createElement('div');
        wrap.className = 'polaris-dados-contact-cell';
        const link = renderCellValue(property, value);
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'icon-button tiny';
        editBtn.dataset.action = 'edit';
        editBtn.dataset.rowId = row.id;
        editBtn.dataset.field = property.id;
        editBtn.dataset.focusKey = focusKey('edit', row.id, property.id);
        editBtn.setAttribute('aria-label', messages.editCell(property.name, row.title));
        editBtn.textContent = '✎';
        editBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          openCellEditor(row, property, value, revision, null);
        });
        wrap.append(link, editBtn);
        return wrap;
      }
    }
    if (isVaultFilePropType(property.type) && value.kind === 'text' && value.value) {
      const wrap = document.createElement('div');
      wrap.className = 'polaris-dados-file-cell';
      const display = renderCellValue(property, value);
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'icon-button tiny';
      editBtn.dataset.action = 'edit';
      editBtn.dataset.rowId = row.id;
      editBtn.dataset.field = property.id;
      editBtn.dataset.focusKey = focusKey('edit', row.id, property.id);
      editBtn.setAttribute('aria-label', messages.editCell(property.name, row.title));
      editBtn.textContent = '✎';
      editBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        openCellEditor(row, property, value, revision, null);
      });
      wrap.append(display, editBtn);
      return wrap;
    }
    return renderEditButton(row, property, value, revision);
  };

  const renderEditButton = (
    row: DataApiRow,
    property: ProviderProperty,
    value: CellDisplay,
    revision: string,
  ): HTMLButtonElement => {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.action = 'edit';
    button.dataset.rowId = row.id;
    button.dataset.field = property.id;
    button.dataset.focusKey = focusKey('edit', row.id, property.id);
    button.setAttribute('aria-label', messages.editCell(property.name, row.title));
    button.style.color = 'inherit';
    button.style.font = 'inherit';
    button.style.background = 'transparent';
    button.style.border = '0';
    button.style.padding = '0';
    button.style.width = '100%';
    button.style.textAlign = 'inherit';
    button.style.whiteSpace = 'inherit';
    button.style.cursor = 'pointer';
    button.append(renderCellValue(property, value));
    button.addEventListener('click', () => {
      openCellEditor(row, property, value, revision, null);
    });
    if (property.type === 'text' || property.type === 'number') {
      button.addEventListener('keydown', (event) => {
        if (
          event.defaultPrevented ||
          !button.isConnected ||
          event.target !== button ||
          button.ownerDocument.activeElement !== button
        )
          return;
        const startEvent = {
          key: event.key,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          altKey: event.altKey,
          altGraph: event.getModifierState('AltGraph'),
          isComposing: event.isComposing,
          keyCode: event.keyCode,
        };
        const startKey =
          property.type === 'number' ? numberEditStartKey(startEvent) : cellEditStartKey(startEvent);
        if (startKey.kind !== 'text' || !openCellEditor(row, property, value, revision, startKey.text)) return;
        event.preventDefault();
        event.stopPropagation();
      });
    }
    return button;
  };

  const attachExternalBlurCommit = (
    editor: HTMLElement,
    control: HTMLElement,
    activeDraft: Draft,
    isComposing: () => boolean,
    onBlurCheckpoint?: () => void,
  ): void => {
    let blurSaveGeneration = 0;
    let blurSaveTimer: number | null = null;
    const cancelDeferredBlurSave = () => {
      blurSaveGeneration += 1;
      if (blurSaveTimer !== null) document.defaultView?.clearTimeout(blurSaveTimer);
      blurSaveTimer = null;
    };
    const saveAfterLeavingEditor = (event: FocusEvent) => {
      onBlurCheckpoint?.();
      const next = event.relatedTarget;
      const focusWindow = document.defaultView;
      if (
        isComposing() ||
        !focusWindow ||
        !(next instanceof focusWindow.HTMLElement) ||
        next === document.body ||
        next === document.documentElement ||
        editor.contains(next) ||
        (!(next instanceof focusWindow.HTMLTableCellElement) &&
          next.hasAttribute('data-row-id') &&
          next.hasAttribute('data-field')) ||
        (next instanceof focusWindow.HTMLTableCellElement && next.contains(editor)) ||
        next.closest('[role="tab"], .brand, .history-buttons, a[href]')
      )
        return;

      const generation = ++blurSaveGeneration;
      const saveIfStillOutside = () => {
        if (generation !== blurSaveGeneration) return;
        if (pointerGesture) {
          pointerGesture.afterClick.push(saveIfStillOutside);
          return;
        }
        blurSaveTimer = focusWindow.setTimeout(() => {
          blurSaveTimer = null;
          const hostPane = element.closest<HTMLElement>('.pane');
          if (
            generation !== blurSaveGeneration ||
            disposed ||
            signal.aborted ||
            !element.isConnected ||
            !editor.isConnected ||
            !container.contains(control) ||
            (hostPane &&
              (hostPane.classList.contains('is-cached') ||
                hostPane.inert ||
                hostPane.getAttribute('aria-hidden') === 'true' ||
                hostPane.style.display === 'none')) ||
            draft !== activeDraft ||
            isComposing() ||
            busy ||
            pendingFlush ||
            !editable ||
            document.activeElement !== next
          )
            return;
          if (activeDraft.kind === 'number' && activeDraft.rawValue === activeDraft.initialRawValue) {
            draft = null;
            notice = null;
            render(false, null, true);
            return;
          }
          void saveDraft({ preserveFocus: true });
        }, 0);
      };
      // A pointerdown may blur the editor well before click activates navigation. Wait for that
      // click, then revalidate this exact draft and mount before committing.
      saveIfStillOutside();
    };
    editor.addEventListener('focusin', cancelDeferredBlurSave);
    editor.addEventListener('focusout', saveAfterLeavingEditor);
  };

  const renderEditor = (row: DataApiRow, property: ProviderProperty): HTMLElement => {
    if (draft?.kind === 'text') return renderTextEditor(row, property, draft);
    if (draft?.kind === 'checkbox') return renderCheckboxEditor(row, property, draft);
    if (draft?.kind === 'contact') return renderContactEditor(row, property, draft);
    if (draft?.kind === 'choice') return renderChoiceEditor(row, property, draft);
    if (draft?.kind === 'file') return renderFileEditor(row, property, draft);
    const editor = document.createElement('div');
    editor.dataset.editor = property.id;
    const isTemporalOrDuration =
      draft?.kind === 'date' || draft?.kind === 'datetime' || draft?.kind === 'duration';
    const input = document.createElement('input');
    input.type = draft?.kind === 'date' ? 'date' : 'text';
    if (draft?.kind === 'number') input.inputMode = 'decimal';
    if (draft?.kind === 'duration') input.placeholder = messages.durationPlaceholder;
    if (draft?.kind === 'datetime') input.placeholder = 'YYYY-MM-DD HH:mm';
    input.autocomplete = 'off';
    input.value =
      draft?.kind === 'number' ||
      draft?.kind === 'date' ||
      draft?.kind === 'datetime' ||
      draft?.kind === 'duration'
        ? draft.rawValue
        : '';
    input.dataset.field = property.id;
    input.dataset.rowId = row.id;
    input.dataset.focusKey = focusKey('input', row.id, property.id);
    input.setAttribute('aria-label', messages.editorCell(property.name, row.title));
    const activeInputDraft = draft;
    const syncInputDraft = () => {
      if (
        !draft ||
        (draft.kind !== 'number' &&
          draft.kind !== 'date' &&
          draft.kind !== 'datetime' &&
          draft.kind !== 'duration') ||
        draft.rowId !== row.id ||
        draft.propertyId !== property.id
      ) {
        return;
      }
      draft.rawValue = input.value;
      if (draft.errorCode === 'stale-revision') return;
      draft.errorCode = null;
      draft.errorDetail = null;
      notice = null;
      if (currentSnapshot?.status === 'ready') updateGridInPlace(currentSnapshot);
    };
    let inputComposing = false;
    input.addEventListener('input', syncInputDraft);
    input.addEventListener('compositionstart', () => {
      inputComposing = true;
      if (
        draft &&
        (draft.kind === 'number' ||
          draft.kind === 'date' ||
          draft.kind === 'datetime' ||
          draft.kind === 'duration') &&
        draft.rowId === row.id &&
        draft.propertyId === property.id
      ) {
        draft.composing = true;
      }
    });
    input.addEventListener('compositionupdate', () => {
      inputComposing = true;
      if (
        draft &&
        (draft.kind === 'number' ||
          draft.kind === 'date' ||
          draft.kind === 'datetime' ||
          draft.kind === 'duration') &&
        draft.rowId === row.id &&
        draft.propertyId === property.id
      ) {
        draft.composing = true;
      }
    });
    input.addEventListener('compositionend', () => {
      inputComposing = false;
      if (
        draft &&
        (draft.kind === 'number' ||
          draft.kind === 'date' ||
          draft.kind === 'datetime' ||
          draft.kind === 'duration') &&
        draft.rowId === row.id &&
        draft.propertyId === property.id
      ) {
        draft.composing = false;
      }
      syncInputDraft();
    });
    input.addEventListener('keydown', (event) => {
      if (isImeComposingEvent(event, inputComposing)) {
        event.stopPropagation();
        return;
      }
      if (event.key === 'Enter' && (!event.shiftKey || event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        event.stopPropagation();
        void saveDraft({ preserveFocus: true, returnFocusToCell: true });
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancelDraft({ returnFocusToCell: true });
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        // WebKitGTK may not bind Ctrl+Z to the focused input's undo manager. Invoke its native
        // command explicitly; the resulting input event keeps the local draft in sync.
        event.stopPropagation();
        try {
          const command = event.shiftKey ? 'redo' : 'undo';
          if (input.ownerDocument.execCommand(command)) event.preventDefault();
        } catch {
          // Let the input's default editing behavior run when native undo is unavailable.
        }
      }
    });
    editor.append(input);
    if (
      activeInputDraft &&
      (activeInputDraft.kind === 'number' ||
        activeInputDraft.kind === 'date' ||
        activeInputDraft.kind === 'datetime' ||
        activeInputDraft.kind === 'duration')
    ) {
      attachExternalBlurCommit(
        editor,
        input,
        activeInputDraft,
        () => inputComposing || Boolean(activeInputDraft.composing),
      );
    }

    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.gap = '0.35rem';
    const save = document.createElement('button');
    save.type = 'button';
    save.dataset.action = 'save';
    save.dataset.focusKey = focusKey('save', row.id, property.id);
    save.textContent = messages.save;
    save.disabled = draftWriteBlocked();
    save.addEventListener('click', () => void saveDraft());
    actions.append(save);
    if (isTemporalOrDuration) {
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.dataset.action = 'clear';
      clearBtn.dataset.focusKey = focusKey('clear', row.id, property.id);
      clearBtn.textContent = messages.clearValue;
      clearBtn.disabled = draftWriteBlocked();
      clearBtn.addEventListener('click', () => {
        if (
          !draft ||
          (draft.kind !== 'date' && draft.kind !== 'datetime' && draft.kind !== 'duration')
        ) {
          return;
        }
        draft.rawValue = '';
        input.value = '';
        void saveDraft();
      });
      actions.append(clearBtn);
    }
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.dataset.action = 'cancel';
    cancel.dataset.focusKey = focusKey('cancel', row.id, property.id);
    cancel.textContent = messages.cancel;
    cancel.disabled = busy;
    cancel.addEventListener('click', () => cancelDraft());
    actions.append(cancel);
    editor.append(actions);
    return editor;
  };

  const renderCheckboxEditor = (
    row: DataApiRow,
    property: ProviderProperty,
    activeDraft: CheckboxDraft,
  ): HTMLElement => {
    const editor = document.createElement('div');
    editor.dataset.editor = property.id;
    const label = document.createElement('label');
    label.style.display = 'inline-flex';
    label.style.alignItems = 'center';
    label.style.gap = '0.35rem';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = activeDraft.checked;
    checkbox.indeterminate = checkboxDraftIndeterminate(activeDraft);
    checkbox.disabled = checkboxDraftReadonly();
    checkbox.dataset.field = property.id;
    checkbox.dataset.rowId = row.id;
    checkbox.dataset.focusKey = focusKey('input', row.id, property.id);
    checkbox.setAttribute('aria-label', messages.editorCell(property.name, row.title));
    const labelText = document.createElement('span');
    labelText.textContent = messages.editorCell(property.name, row.title);
    label.append(checkbox, labelText);

    const status = document.createElement('span');
    status.dataset.checkboxStatus = property.id;
    status.textContent = checkboxDraftStatus(activeDraft);
    checkbox.setAttribute('aria-describedby', `polaris-checkbox-status-${++nextCheckboxStatusId}`);
    status.id = checkbox.getAttribute('aria-describedby')!;
    checkbox.addEventListener('focus', () => {
      if (draft?.kind !== 'checkbox' || draft.rowId !== row.id || draft.propertyId !== property.id) return;
      draft.focused = true;
      checkpointDraft();
    });
    checkbox.addEventListener('blur', () => {
      if (draft?.kind !== 'checkbox' || draft.rowId !== row.id || draft.propertyId !== property.id) return;
      draft.focused = false;
      checkpointDraft();
    });
    checkbox.addEventListener('change', () => {
      if (draft?.kind !== 'checkbox' || draft.rowId !== row.id || draft.propertyId !== property.id) return;
      if (checkboxDraftReadonly()) {
        checkbox.checked = draft.checked;
        checkbox.indeterminate = checkboxDraftIndeterminate(draft);
        return;
      }
      draft.checked = checkbox.checked;
      draft.cleared = false;
      draft.touched = true;
      draft.focused = document.activeElement === checkbox;
      draft.errorCode = null;
      draft.errorDetail = null;
      notice = null;
      status.textContent = checkboxDraftStatus(draft);
      checkpointDraft();
      if (currentSnapshot?.status === 'ready') {
        if (view) refreshCellDraftControls();
        else updateGridInPlace(currentSnapshot);
      }
    });
    checkbox.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancelDraft({ returnFocusToCell: true });
      } else if (event.key === ' ') {
        // Keep Space's browser checkbox action. Stop only host-level key handling.
        event.stopPropagation();
      }
    });
    editor.append(label, status);

    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.gap = '0.35rem';
    const save = document.createElement('button');
    save.type = 'button';
    save.dataset.action = 'save';
    save.dataset.focusKey = focusKey('save', row.id, property.id);
    save.textContent = messages.save;
    save.disabled = checkboxDraftWriteBlocked();
    save.addEventListener('click', () => void saveDraft());
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.dataset.action = 'checkbox-clear';
    clearBtn.dataset.focusKey = focusKey('clear', row.id, property.id);
    clearBtn.textContent = messages.checkboxClear;
    clearBtn.disabled =
      checkboxDraftReadonly() ||
      activeDraft.cleared ||
      (activeDraft.initialValue.kind !== 'boolean' && !activeDraft.touched);
    clearBtn.addEventListener('click', () => {
      if (draft?.kind !== 'checkbox' || draft.rowId !== row.id || draft.propertyId !== property.id) return;
      if (checkboxDraftReadonly()) return;
      draft.cleared = true;
      draft.checked = false;
      draft.touched = true;
      draft.errorCode = null;
      draft.errorDetail = null;
      notice = null;
      checkbox.checked = false;
      checkbox.indeterminate = true;
      status.textContent = checkboxDraftStatus(draft);
      checkpointDraft();
      if (currentSnapshot?.status === 'ready') {
        if (view) refreshCellDraftControls();
        else updateGridInPlace(currentSnapshot);
      }
    });
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.dataset.action = 'cancel';
    cancel.dataset.focusKey = focusKey('cancel', row.id, property.id);
    cancel.textContent = messages.cancel;
    cancel.disabled = busy || pendingFlush?.kind === 'cell';
    cancel.addEventListener('click', () => cancelDraft());
    actions.append(save, clearBtn, cancel);
    editor.append(actions);
    return editor;
  };

  const renderContactEditor = (
    row: DataApiRow,
    property: ProviderProperty,
    activeDraft: ContactDraft,
  ): HTMLElement => {
    const editor = document.createElement('div');
    editor.dataset.editor = property.id;
    const targetInput = document.createElement('input');
    targetInput.type = 'text';
    targetInput.autocomplete = 'off';
    targetInput.value = activeDraft.targetValue;
    targetInput.dataset.field = property.id;
    targetInput.dataset.rowId = row.id;
    targetInput.dataset.contactTarget = 'true';
    targetInput.dataset.focusKey = focusKey('input', row.id, property.id);
    targetInput.setAttribute('aria-label', messages.editorCell(property.name, row.title));
    targetInput.addEventListener('input', () => {
      if (draft?.kind !== 'contact' || draft.rowId !== row.id || draft.propertyId !== property.id) return;
      draft.targetValue = targetInput.value;
      if (draft.errorCode === 'stale-revision') return;
      draft.errorCode = null;
      draft.errorDetail = null;
      notice = null;
    });

    const labelInput = document.createElement('input');
    labelInput.type = 'text';
    labelInput.autocomplete = 'off';
    labelInput.value = activeDraft.labelValue;
    labelInput.placeholder = messages.contactLabelPlaceholder;
    labelInput.dataset.field = property.id;
    labelInput.dataset.rowId = row.id;
    labelInput.dataset.contactLabel = 'true';
    labelInput.dataset.focusKey = focusKey('contact-label', row.id, property.id);
    labelInput.setAttribute('aria-label', messages.contactLabel(property.name));
    labelInput.addEventListener('input', () => {
      if (draft?.kind !== 'contact' || draft.rowId !== row.id || draft.propertyId !== property.id) return;
      draft.labelValue = labelInput.value;
      if (draft.errorCode === 'stale-revision') return;
      draft.errorCode = null;
      draft.errorDetail = null;
      notice = null;
    });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        void saveDraft();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancelDraft({ returnFocusToCell: true });
      }
    };
    targetInput.addEventListener('keydown', onKeyDown);
    labelInput.addEventListener('keydown', onKeyDown);
    editor.append(targetInput, labelInput);

    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.gap = '0.35rem';
    const save = document.createElement('button');
    save.type = 'button';
    save.dataset.action = 'save';
    save.dataset.focusKey = focusKey('save', row.id, property.id);
    save.textContent = messages.save;
    save.disabled = draftWriteBlocked();
    save.addEventListener('click', () => void saveDraft());
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.dataset.action = 'contact-clear';
    clearBtn.dataset.focusKey = focusKey('clear', row.id, property.id);
    clearBtn.textContent = messages.clearValue;
    clearBtn.disabled = draftWriteBlocked();
    clearBtn.addEventListener('click', () => {
      if (draft?.kind !== 'contact' || draft.rowId !== row.id || draft.propertyId !== property.id) return;
      draft.targetValue = '';
      draft.labelValue = '';
      void saveDraft();
    });
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.dataset.action = 'cancel';
    cancel.dataset.focusKey = focusKey('cancel', row.id, property.id);
    cancel.textContent = messages.cancel;
    cancel.disabled = busy;
    cancel.addEventListener('click', () => cancelDraft());
    actions.append(save, clearBtn, cancel);
    editor.append(actions);
    return editor;
  };

  const renderChoiceEditor = (
    row: DataApiRow,
    property: ProviderProperty,
    activeDraft: ChoiceDraft,
  ): HTMLElement => {
    const editor = document.createElement('div');
    editor.dataset.editor = property.id;
    const search = document.createElement('input');
    search.type = 'text';
    search.autocomplete = 'off';
    search.value = activeDraft.searchQuery;
    search.placeholder = messages.choiceSearchPlaceholder;
    search.dataset.choiceSearch = 'true';
    search.dataset.field = property.id;
    search.dataset.rowId = row.id;
    search.dataset.focusKey = focusKey('input', row.id, property.id);
    search.setAttribute('aria-label', messages.editorCell(property.name, row.title));

    const listbox = document.createElement('div');
    listbox.className = 'polaris-dados-choice-list';
    listbox.setAttribute('role', 'listbox');
    listbox.setAttribute('aria-label', messages.editorCell(property.name, row.title));
    listbox.setAttribute('aria-multiselectable', activeDraft.multi ? 'true' : 'false');

    const rebuildOptions = () => {
      const needle = activeDraft.searchQuery.trim().toLowerCase();
      const filtered = property.options.filter((option) => option.name.toLowerCase().includes(needle));
      if (filtered.length === 0) {
        const empty = document.createElement('span');
        empty.className = 'muted small';
        empty.textContent = messages.choiceNoOptions;
        listbox.replaceChildren(empty);
        return;
      }
      const buttons = filtered.map((option) => {
        const selected = activeDraft.selectedIds.includes(option.id);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'polaris-dados-choice-option';
        btn.setAttribute('role', 'option');
        btn.dataset.optionId = option.id;
        btn.setAttribute('aria-selected', selected ? 'true' : 'false');
        const chip = document.createElement('span');
        chip.className = `chip color-${option.color}`;
        chip.textContent = option.name;
        const mark = document.createElement('span');
        mark.textContent = selected ? '✓' : '';
        btn.append(chip, mark);
        btn.addEventListener('click', () => {
          if (draft?.kind !== 'choice' || draft.rowId !== row.id || draft.propertyId !== property.id) return;
          if (draft.multi) {
            draft.selectedIds = draft.selectedIds.includes(option.id)
              ? draft.selectedIds.filter((id) => id !== option.id)
              : [...draft.selectedIds, option.id];
          } else {
            draft.selectedIds = draft.selectedIds[0] === option.id ? [] : [option.id];
          }
          rebuildOptions();
        });
        return btn;
      });
      listbox.replaceChildren(...buttons);
    };

    search.addEventListener('input', () => {
      if (draft?.kind !== 'choice' || draft.rowId !== row.id || draft.propertyId !== property.id) return;
      draft.searchQuery = search.value;
      rebuildOptions();
    });
    search.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancelDraft({ returnFocusToCell: true });
      } else if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        void saveDraft();
      }
    });
    rebuildOptions();
    editor.append(search, listbox);

    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.gap = '0.35rem';
    const save = document.createElement('button');
    save.type = 'button';
    save.dataset.action = 'save';
    save.dataset.focusKey = focusKey('save', row.id, property.id);
    save.textContent = messages.save;
    save.disabled = draftWriteBlocked();
    save.addEventListener('click', () => void saveDraft());
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.dataset.action = 'choice-clear';
    clearBtn.dataset.focusKey = focusKey('clear', row.id, property.id);
    clearBtn.textContent = messages.clearValue;
    clearBtn.disabled = draftWriteBlocked();
    clearBtn.addEventListener('click', () => {
      if (draft?.kind !== 'choice' || draft.rowId !== row.id || draft.propertyId !== property.id) return;
      draft.selectedIds = [];
      rebuildOptions();
    });
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.dataset.action = 'cancel';
    cancel.dataset.focusKey = focusKey('cancel', row.id, property.id);
    cancel.textContent = messages.cancel;
    cancel.disabled = busy;
    cancel.addEventListener('click', () => cancelDraft());
    actions.append(save, clearBtn, cancel);
    editor.append(actions);
    return editor;
  };

  const renderFileEditor = (
    row: DataApiRow,
    property: ProviderProperty,
    activeDraft: FileDraft,
  ): HTMLElement => {
    const editor = document.createElement('div');
    editor.dataset.editor = property.id;
    const search = document.createElement('input');
    search.type = 'text';
    search.autocomplete = 'off';
    search.value = activeDraft.searchQuery;
    search.placeholder =
      activeDraft.propType === 'image' ? messages.imageSearchPlaceholder : messages.fileSearchPlaceholder;
    search.dataset.fileSearch = 'true';
    search.dataset.field = property.id;
    search.dataset.rowId = row.id;
    search.dataset.focusKey = focusKey('input', row.id, property.id);
    search.setAttribute('aria-label', messages.editorCell(property.name, row.title));

    const listbox = document.createElement('div');
    listbox.className = 'polaris-dados-choice-list polaris-dados-file-list';
    listbox.setAttribute('role', 'listbox');
    listbox.setAttribute('aria-label', messages.editorCell(property.name, row.title));

    let loadedFiles: readonly {
      readonly id: string;
      readonly name: string;
      readonly type: string;
    }[] = [];

    const matchingFiles = () => {
      const needle = activeDraft.searchQuery.trim().toLowerCase();
      return loadedFiles
        .filter((file) => validateVaultFilePath(file.id).ok)
        .filter((file) =>
          activeDraft.propType === 'image' ? isVaultImageFile(file.id, file.type) : true,
        )
        .filter(
          (file) =>
            !needle ||
            file.name.toLowerCase().includes(needle) ||
            file.id.toLowerCase().includes(needle),
        );
    };

    const rebuildOptions = () => {
      const filtered = matchingFiles();
      if (filtered.length === 0) {
        const empty = document.createElement('span');
        empty.className = 'muted small';
        empty.textContent = messages.fileNoMatches;
        listbox.replaceChildren(empty);
        return;
      }
      const buttons = filtered.map((file) => {
        const selected = activeDraft.selectedPath === file.id;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'polaris-dados-choice-option polaris-dados-file-option';
        btn.setAttribute('role', 'option');
        btn.dataset.fileOption = file.id;
        btn.setAttribute('aria-selected', selected ? 'true' : 'false');

        const isImage = isVaultImageFile(file.id, file.type);
        const iconSlot = document.createElement('span');
        iconSlot.className = 'prop-file-picker-icon';
        iconSlot.textContent = isImage ? '🖼' : '📎';
        if (isImage) {
          void vaultFiles
            .resolveVaultFile(file.id)
            .catch(() => null)
            .then((resolved) => {
              if (!resolved || !resolved.exists || !resolved.url || disposed || signal.aborted) return;
              const img = document.createElement('img');
              img.className = 'prop-file-thumb';
              img.src = resolved.url;
              img.alt = '';
              img.loading = 'lazy';
              img.draggable = false;
              iconSlot.replaceWith(img);
            });
        }

        const meta = document.createElement('span');
        meta.className = 'db-file-option-meta';
        const nameEl = document.createElement('span');
        nameEl.textContent = file.name;
        const pathEl = document.createElement('span');
        pathEl.className = 'db-file-option-path';
        pathEl.textContent = file.id;
        meta.append(nameEl, pathEl);

        const mark = document.createElement('span');
        mark.textContent = selected ? '✓' : '';
        btn.append(iconSlot, meta, mark);
        btn.addEventListener('click', () => {
          if (draft?.kind !== 'file' || draft.rowId !== row.id || draft.propertyId !== property.id) return;
          draft.selectedPath = draft.selectedPath === file.id ? '' : file.id;
          rebuildOptions();
        });
        return btn;
      });
      listbox.replaceChildren(...buttons);
    };

    search.addEventListener('input', () => {
      if (draft?.kind !== 'file' || draft.rowId !== row.id || draft.propertyId !== property.id) return;
      draft.searchQuery = search.value;
      rebuildOptions();
    });
    search.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancelDraft({ returnFocusToCell: true });
      } else if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        const filtered = matchingFiles();
        if (
          draft?.kind === 'file' &&
          draft.rowId === row.id &&
          draft.propertyId === property.id &&
          !draft.selectedPath &&
          filtered[0]
        ) {
          draft.selectedPath = filtered[0].id;
        }
        void saveDraft();
      }
    });

    void vaultFiles
      .listVaultFiles()
      .catch(() => [])
      .then((list) => {
        if (disposed || signal.aborted) return;
        loadedFiles = list;
        rebuildOptions();
      });
    rebuildOptions();
    editor.append(search, listbox);

    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.gap = '0.35rem';
    const save = document.createElement('button');
    save.type = 'button';
    save.dataset.action = 'save';
    save.dataset.focusKey = focusKey('save', row.id, property.id);
    save.textContent = messages.save;
    save.disabled = draftWriteBlocked();
    save.addEventListener('click', () => void saveDraft());
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.dataset.action = 'file-clear';
    clearBtn.dataset.focusKey = focusKey('clear', row.id, property.id);
    clearBtn.textContent = messages.clearValue;
    clearBtn.disabled = draftWriteBlocked();
    clearBtn.addEventListener('click', () => {
      if (draft?.kind !== 'file' || draft.rowId !== row.id || draft.propertyId !== property.id) return;
      draft.selectedPath = '';
      void saveDraft();
    });
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.dataset.action = 'cancel';
    cancel.dataset.focusKey = focusKey('cancel', row.id, property.id);
    cancel.textContent = messages.cancel;
    cancel.disabled = busy;
    cancel.addEventListener('click', () => cancelDraft());
    actions.append(save, clearBtn, cancel);
    editor.append(actions);
    return editor;
  };

  const renderTextEditor = (row: DataApiRow, property: ProviderProperty, activeDraft: TextDraft) => {
    const editor = document.createElement('div');
    editor.dataset.editor = property.id;
    const textarea = document.createElement('textarea');
    textarea.rows = 3;
    textarea.autocomplete = 'off';
    textarea.value = normalizeTextAreaValue(activeDraft.rawValue);
    textarea.readOnly =
      activeDraft.blocked === 'stale' ||
      activeDraft.blocked === 'readonly' ||
      activeDraft.blocked === 'disabled' ||
      !editable ||
      busy ||
      pendingFlush?.kind === 'cell' ||
      currentSnapshot?.status !== 'ready' ||
      currentSnapshot.readonly;
    textarea.dataset.field = property.id;
    textarea.dataset.rowId = row.id;
    textarea.dataset.focusKey = focusKey('input', row.id, property.id);
    textarea.setAttribute('aria-label', messages.editorCell(property.name, row.title));
    const syncTextDraftFromTextarea = () => {
      if (draft?.kind !== 'text' || draft.rowId !== row.id || draft.propertyId !== property.id) return;
      const currentDraft = draft;
      if (
        currentDraft.blocked === 'stale' ||
        currentDraft.blocked === 'readonly' ||
        currentDraft.blocked === 'disabled' ||
        pendingFlush?.kind === 'cell' ||
        !editable ||
        currentSnapshot?.status !== 'ready' ||
        currentSnapshot.readonly
      ) {
        textarea.value = normalizeTextAreaValue(currentDraft.rawValue);
        return;
      }
      const visibleValue = normalizeTextAreaValue(textarea.value);
      // Keep the exact original host string when edits return to the opening value, including CRLFs.
      currentDraft.rawValue =
        visibleValue === currentDraft.initialVisibleValue ? currentDraft.initialRawValue : visibleValue;
      currentDraft.focused = true;
      currentDraft.selectionStart = textarea.selectionStart;
      currentDraft.selectionEnd = textarea.selectionEnd;
      currentDraft.errorCode = null;
      currentDraft.errorDetail = null;
      notice = null;
      checkpointDraft();
      if (currentSnapshot?.status === 'ready') updateGridInPlace(currentSnapshot);
    };
    textarea.addEventListener('input', syncTextDraftFromTextarea);
    const checkpointTextSelection = () => {
      if (
        disposed ||
        signal.aborted ||
        draft?.kind !== 'text' ||
        draft.rowId !== row.id ||
        draft.propertyId !== property.id
      ) {
        return;
      }
      draft.focused = document.activeElement === textarea;
      draft.selectionStart = textarea.selectionStart;
      draft.selectionEnd = textarea.selectionEnd;
      checkpointDraft();
    };
    textarea.addEventListener('focus', checkpointTextSelection);
    textarea.addEventListener('blur', checkpointTextSelection);
    attachExternalBlurCommit(
      editor,
      textarea,
      activeDraft,
      () => activeDraft.composing,
      checkpointTextSelection,
    );
    textarea.addEventListener('compositionstart', () => {
      if (draft === activeDraft) activeDraft.composing = true;
    });
    textarea.addEventListener('compositionupdate', () => {
      if (draft === activeDraft) activeDraft.composing = true;
    });
    textarea.addEventListener('compositionend', () => {
      if (draft === activeDraft) activeDraft.composing = false;
      syncTextDraftFromTextarea();
    });
    textarea.addEventListener('select', checkpointTextSelection);
    textarea.addEventListener('keyup', checkpointTextSelection);
    textarea.addEventListener('click', checkpointTextSelection);
    textarea.addEventListener('keydown', (event) => {
      if (isImeComposingEvent(event, activeDraft.composing)) {
        event.stopPropagation();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        void saveDraft({ preserveFocus: true, returnFocusToCell: true });
      } else if (event.key === 'Enter') {
        // Enter and Shift+Enter insert a newline; saving is always explicit.
        event.stopPropagation();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancelDraft({ returnFocusToCell: true });
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        // Keep text undo local to the textarea and away from contextual host history.
        event.stopPropagation();
      }
    });
    editor.append(textarea);

    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.gap = '0.35rem';
    const save = document.createElement('button');
    save.type = 'button';
    save.dataset.action = 'save';
    save.dataset.focusKey = focusKey('save', row.id, property.id);
    save.textContent = messages.save;
    save.disabled = draftWriteBlocked();
    save.addEventListener('click', () => void saveDraft());
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.dataset.action = 'cancel';
    cancel.dataset.focusKey = focusKey('cancel', row.id, property.id);
    cancel.textContent = messages.cancel;
    cancel.disabled = busy;
    cancel.addEventListener('click', () => cancelDraft());
    actions.append(save, cancel);
    editor.append(actions);
    return editor;
  };

  const renderCellValue = (property: ProviderProperty, value: CellDisplay): HTMLElement => {
    const wrapper = value.kind === 'error' ? document.createElement('div') : null;
    const output = document.createElement('span');
    output.dataset.valueKind = value.kind;
    output.dataset.propertyId = property.id;
    const numericDisplayEligible = property.type === 'number' || property.type === 'formula';
    const progressBar = numericDisplayEligible && property.display === 'bar' && value.kind === 'number';
    const scaleDisplay = numericDisplayEligible && property.display === 'scale' && value.kind === 'number';
    if (progressBar) {
      const metrics = progressBarMetrics(value.value, property.min, property.max);
      const labelFormat = { ...property, display: undefined };
      const formattedValue = formatPropNumber(value.value, labelFormat, displayLocale);
      const formattedMin = formatPropNumber(metrics.min, labelFormat, displayLocale);
      const formattedMax = formatPropNumber(metrics.max, labelFormat, displayLocale);
      const range =
        metrics.min === 0
          ? `${formattedValue} / ${formattedMax}`
          : `${formattedValue} (${formattedMin}–${formattedMax})`;
      output.className = 'prop-progress';
      output.title = range;
      output.setAttribute('role', 'progressbar');
      output.setAttribute('aria-valuemin', '0');
      output.setAttribute('aria-valuemax', '100');
      output.setAttribute('aria-valuenow', String(metrics.percent));
      output.setAttribute('aria-valuetext', `${metrics.percent}% (${range})`);
      output.setAttribute('aria-label', property.name);

      const track = document.createElement('span');
      track.className = 'prop-progress-track';
      const fill = document.createElement('span');
      fill.className = 'prop-progress-fill';
      fill.style.width = `${metrics.fraction * 100}%`;
      track.append(fill);
      const label = document.createElement('span');
      label.className = 'prop-progress-label';
      label.textContent = `${metrics.percent}%`;
      output.append(track, label);
    } else if (scaleDisplay) {
      const metrics = scaleMetrics(value.value, property.min, property.max);
      const labelFormat = { ...property, display: undefined };
      const formattedValue = formatPropNumber(value.value, labelFormat, displayLocale);
      const formattedMax = formatPropNumber(metrics.max, labelFormat, displayLocale);
      const summary = `${formattedValue} / ${formattedMax}`;
      output.className = 'prop-scale';
      output.dataset.display = 'scale';
      output.title = summary;
      output.setAttribute('role', 'meter');
      output.setAttribute('aria-valuemin', String(metrics.min));
      output.setAttribute('aria-valuemax', String(metrics.max));
      output.setAttribute('aria-valuenow', String(value.value));
      output.setAttribute('aria-label', `${property.name}: ${summary}`);

      if (metrics.useStars) {
        const stars = document.createElement('span');
        stars.className = 'prop-scale-stars';
        stars.setAttribute('aria-hidden', 'true');
        stars.textContent = '★'.repeat(metrics.filledStars);
        const empty = document.createElement('span');
        empty.className = 'prop-scale-stars-empty';
        empty.textContent = '☆'.repeat(metrics.starCount - metrics.filledStars);
        stars.append(empty);
        output.append(stars);
      } else {
        const track = document.createElement('span');
        track.className = 'prop-scale-track';
        track.setAttribute('aria-hidden', 'true');
        const fill = document.createElement('span');
        fill.className = 'prop-scale-fill';
        fill.style.width = `${metrics.fraction * 100}%`;
        track.append(fill);
        output.append(track);
      }
      const valSpan = document.createElement('span');
      valSpan.className = 'prop-scale-value';
      valSpan.textContent = summary;
      output.append(valSpan);
    } else if (isContactPropType(property.type) && value.kind === 'text') {
      const parsed = parseContactValue(property.type, value.value);
      const href = contactHref(property.type, value.value);
      const text = parsed.label ?? parsed.target;
      if (href) {
        const link = document.createElement('a');
        link.className = 'prop-link';
        link.href = href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.title = parsed.target;
        link.dataset.valueKind = value.kind;
        link.dataset.propertyId = property.id;
        link.textContent = text;
        link.setAttribute('aria-label', `${property.name}: ${text}`);
        link.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          openExternal(href);
        });
        return link;
      }
      output.textContent = text;
      output.setAttribute('aria-label', `${property.name}: ${text || messages.blank}`);
    } else if (isVaultFilePropType(property.type) && value.kind === 'text' && value.value) {
      const checked = validateVaultFilePath(value.value);
      const safePath = checked.ok ? checked.value : null;
      const label = vaultFileLabel(value.value) || value.value;
      const isImage = property.type === 'image' || isVaultImageFile(value.value);
      output.className = 'prop-file-cell';
      output.dataset.filePath = value.value;

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'prop-file-chip';
      openBtn.dataset.action = 'file-open';
      openBtn.dataset.filePath = value.value;
      openBtn.dataset.fileKind = isImage ? 'image' : 'file';

      const iconEl = document.createElement('span');
      iconEl.setAttribute('aria-hidden', 'true');
      iconEl.textContent = isImage ? '🖼' : '📎';
      const labelEl = document.createElement('span');
      labelEl.className = 'prop-file-label';
      labelEl.textContent = label;
      openBtn.append(iconEl, labelEl);

      const markMissing = () => {
        output.dataset.missing = 'true';
        openBtn.dataset.missing = 'true';
        openBtn.classList.add('is-missing');
        openBtn.classList.remove('prop-file-open');
        openBtn.disabled = true;
        openBtn.title = messages.missingFileTitle(value.value);
        openBtn.setAttribute('aria-label', `${property.name}: ${label} (${messages.missingFile})`);
        if (!openBtn.querySelector('.prop-file-missing-badge')) {
          const badge = document.createElement('span');
          badge.className = 'prop-file-missing-badge';
          badge.textContent = messages.missingFile;
          openBtn.append(badge);
        }
      };

      if (!safePath) {
        markMissing();
      } else {
        output.dataset.missing = 'false';
        openBtn.dataset.missing = 'false';
        openBtn.classList.add('prop-file-open');
        openBtn.title = safePath;
        openBtn.setAttribute('aria-label', messages.openVaultFile(label));
        openBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          if (openBtn.dataset.missing === 'true') return;
          void vaultFiles.openVaultFile(safePath);
        });
        void vaultFiles
          .resolveVaultFile(safePath)
          .catch(() => null)
          .then((resolved) => {
            if (disposed || signal.aborted) return;
            if (!resolved || !resolved.exists) {
              markMissing();
              return;
            }
            output.dataset.missing = 'false';
            openBtn.dataset.missing = 'false';
            openBtn.dataset.fileKind = resolved.isImage ? 'image' : 'file';
            if (resolved.isImage && resolved.url) {
              const img = document.createElement('img');
              img.className = 'prop-file-thumb';
              img.src = resolved.url;
              img.alt = resolved.label;
              img.loading = 'lazy';
              img.draggable = false;
              iconEl.replaceWith(img);
            }
          });
      }
      output.append(openBtn);
      output.setAttribute('aria-label', `${property.name}: ${label}`);
    } else if (isRichTextPropType(property.type)) {
      const rawMarkdown = value.kind === 'text' ? value.value : '';
      const preview = renderRichCellPreviewElement(rawMarkdown, {
        document,
        emptyLabel: messages.blank,
        resolveVaultFile: vaultFiles.resolveVaultFile,
        signal,
      });
      if (value.kind === 'error') {
        const message = document.createElement('span');
        message.className = 'formula-error';
        message.textContent = value.text;
        const details = document.createElement('details');
        const heading = document.createElement('summary');
        heading.textContent = messages.details;
        const content = document.createElement('code');
        content.textContent = value.message;
        details.append(heading, content);
        preview.replaceChildren(message, details);
      }
      preview.dataset.valueKind = value.kind;
      preview.dataset.propertyId = property.id;
      preview.setAttribute('aria-label', `${property.name}: ${value.accessibleText}`);
      return preview;
    } else if (property.type === 'select' && value.kind === 'text' && value.value) {
      const label = value.text;
      const opt =
        value.selectOptionId
          ? property.options.find((candidate) => candidate.id === value.selectOptionId)
          : undefined;
      const chip = document.createElement('span');
      chip.className = `chip color-${opt?.color ?? 'gray'}`;
      if (opt) chip.dataset.optionId = opt.id;
      chip.textContent = label;
      output.append(chip);
      output.setAttribute('aria-label', `${property.name}: ${value.accessibleText}`);
    } else if (property.type === 'multiSelect' && value.kind === 'list') {
      output.className = 'polaris-dados-chips';
      value.value.forEach((item) => {
        const name = String(item);
        const opt = property.options.find((candidate) => candidate.name === name);
        const chip = document.createElement('span');
        chip.className = `chip color-${opt?.color ?? 'gray'}`;
        if (opt) chip.dataset.optionId = opt.id;
        chip.textContent = name;
        output.append(chip);
      });
      output.setAttribute('aria-label', `${property.name}: ${value.accessibleText}`);
    } else if (property.type === 'relation' && value.kind === 'list') {
      output.className = 'polaris-dados-relations';
      const state = getSession().getState();
      value.value.forEach((item) => {
        const target = String(item);
        const page = property.relation
          ? isCalculatedProperty(property)
            ? (() => {
                const candidate = state.pages[target];
                return candidate?.parentId === property.relation ? candidate : undefined;
              })()
            : resolveRelationTargetRow(state, property.relation, target)
          : undefined;
        const chip = document.createElement('span');
        chip.className = `relation-chip${page ? '' : ' is-missing'}`;
        chip.setAttribute('role', 'link');
        if (page) {
          const label = databaseRowLabel(state, page);
          chip.dataset.pageId = page.id;
          chip.tabIndex = 0;
          chip.title = messages.relationOpenTarget(label);
          chip.textContent = label;
          chip.addEventListener('click', (event) => {
            event.stopPropagation();
            openPage?.(page.id);
          });
          chip.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            event.stopPropagation();
            openPage?.(page.id);
          });
        } else {
          chip.textContent = target;
          chip.title = messages.relationMissingTarget(target);
        }
        output.append(chip);
      });
      output.setAttribute('aria-label', `${property.name}: ${value.accessibleText}`);
    } else {
      if (property.type === 'text' && value.kind === 'text' && value.value.includes('\n')) {
        output.style.whiteSpace = 'pre-wrap';
      }
      output.textContent = value.text;
      output.setAttribute('aria-label', `${property.name}: ${value.accessibleText}`);
    }
    if (value.kind === 'error') {
      const details = document.createElement('details');
      const heading = document.createElement('summary');
      heading.textContent = messages.details;
      const content = document.createElement('code');
      content.textContent = value.message;
      details.append(heading, content);
      wrapper!.append(output, details);
    }
    return wrapper ?? output;
  };

  const formatNumberCell = (value: number, property: ProviderProperty): string => {
    const typedProp = property as ProviderProperty & {
      readonly formulaResultType?: string;
      readonly format?: NumberDisplayFormat;
    };
    if (typedProp.type === 'formula') {
      return formatFormulaPropNumber(value, typedProp, displayLocale) ??
        formatSharedNumberCell(value, undefined, displayLocale);
    }
    if (
      typedProp.type === 'number' ||
      property.display ||
      property.currency ||
      property.precision !== undefined ||
      property.locale ||
      property.negativeStyle
    ) {
      const mergedFormat: NumberDisplayFormat = {
        ...(typedProp.format ?? {}),
        ...(property.display ? { display: property.display } : {}),
        ...(property.currency ? { currency: property.currency } : {}),
        ...(property.precision !== undefined ? { precision: property.precision } : {}),
        ...(property.locale ? { locale: property.locale } : {}),
        ...(property.negativeStyle ? { negativeStyle: property.negativeStyle } : {}),
      };
      return formatPropNumber(value, mergedFormat, displayLocale);
    }
    return formatSharedNumberCell(value, undefined, displayLocale);
  };

  const displayCell = (
    row: DataApiRow,
    properties: readonly ProviderProperty[],
    property: ProviderProperty,
    formulaScope: FormulaEvaluationScope,
  ): CellDisplay => {
    let evaluated: EvaluatedCell;
    try {
      evaluated = evaluateCell(row, properties, property, formulaScope);
    } catch (error) {
      evaluated = {
        kind: 'error',
        message: error instanceof Error ? error.message : String(error),
      };
    }
    switch (evaluated.kind) {
      case 'missing':
        return { ...evaluated, text: messages.missing, accessibleText: messages.missing };
      case 'null':
        return { ...evaluated, text: messages.blank, accessibleText: messages.blank };
      case 'number': {
        if (property.type === 'duration') {
          const text = formatDuration(evaluated.value, property.durationUnit);
          return { ...evaluated, text, accessibleText: text };
        }
        if (property.type === 'createdTime' || property.type === 'updatedTime') {
          const text = formatTimestampDisplay(evaluated.value, displayLocale, property.timezone);
          return { ...evaluated, text, accessibleText: text || messages.blank };
        }
        const text = formatNumberCell(evaluated.value, property);
        return { ...evaluated, text, accessibleText: text };
      }
      case 'boolean': {
        const text = evaluated.value ? messages.trueValue : messages.falseValue;
        return { ...evaluated, text, accessibleText: text };
      }
      case 'text': {
        if (property.type === 'formula' && property.formulaResultType === 'date') {
          const text = formatFormulaResultValue(property, evaluated.value, displayLocale);
          return { ...evaluated, text, accessibleText: text || messages.blank };
        }
        if (property.type === 'select') {
          const calculatedOption = isCalculatedProperty(property)
            ? property.options.find((option) => option.id === evaluated.value)
            : undefined;
          const resolved = isCalculatedProperty(property)
            ? calculatedOption
              ? { label: calculatedOption.name, optionId: calculatedOption.id, error: null }
              : {
                  label: '',
                  error: `Calculated “${property.name}” did not resolve to an option ID.`,
                }
            : {
                label: evaluated.value,
                optionId: typeof row.properties[property.id] === 'string'
                  ? row.properties[property.id] as string
                  : undefined,
                error: null,
              };
          if (resolved.error) {
            return {
              kind: 'error',
              message: resolved.error,
              text: messages.formulaError,
              accessibleText: messages.formulaError,
            };
          }
          return {
            ...evaluated,
            text: resolved.label,
            accessibleText: resolved.label || messages.blank,
            ...(resolved.optionId ? { selectOptionId: resolved.optionId } : {}),
          };
        }
        if (property.type === 'date') {
          const text = formatCivilDate(evaluated.value, displayLocale);
          return { ...evaluated, text, accessibleText: text || messages.blank };
        }
        if (property.type === 'datetime') {
          const text = formatTimestampDisplay(evaluated.value, displayLocale, property.timezone);
          return { ...evaluated, text, accessibleText: text || messages.blank };
        }
        return { ...evaluated, text: evaluated.value, accessibleText: evaluated.value || messages.blank };
      }
      case 'list': {
        const relationTargetDbId = property.type === 'relation' ? property.relation : undefined;
        const state = relationTargetDbId ? getSession().getState() : null;
        const items =
          state && relationTargetDbId
            ? evaluated.value.map((item) => {
                const target = String(item);
                const row = isCalculatedProperty(property)
                  ? (() => {
                      const candidate = state.pages[target];
                      return candidate?.parentId === relationTargetDbId ? candidate : undefined;
                    })()
                  : resolveRelationTargetRow(state, relationTargetDbId, target);
                return row ? databaseRowLabel(state, row) : target;
              })
            : evaluated.value.map((item) => String(item));
        const text = items.join(', ');
        return { ...evaluated, text, accessibleText: text || messages.blank };
      }
      case 'error': {
        const text = messages.formulaError;
        return { ...evaluated, text, accessibleText: messages.formulaError };
      }
    }
  };

  const statusNode = (
    kind: 'status' | 'error',
    message: string,
    detail?: string | DataApiDiagnostic | null,
    action?: () => void,
    actionId = 'retry',
  ): HTMLElement => {
    const wrapper = document.createElement('div');
    wrapper.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    wrapper.setAttribute('aria-live', kind === 'error' ? 'assertive' : 'polite');
    wrapper.dataset.notice = kind;
    const summary = document.createElement('span');
    summary.textContent = message;
    wrapper.append(summary);

    const detailText = typeof detail === 'string' ? detail : detail?.message;
    if (detailText) {
      const details = document.createElement('details');
      const heading = document.createElement('summary');
      heading.textContent = messages.details;
      const content = document.createElement('code');
      content.textContent = detailText;
      details.append(heading, content);
      wrapper.append(details);
    }
    if (action) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.dataset.action = actionId;
      retry.dataset.focusKey = actionId === 'view-retry' ? 'view-retry' : 'retry-flush';
      retry.textContent = messages.retry;
      retry.disabled = busy || viewBusy;
      retry.addEventListener('click', action);
      wrapper.append(retry);
    }
    return wrapper;
  };

  const appendSnapshotNotice = (target: DocumentFragment, snapshot: DataApiSnapshot | null) => {
    if (snapshot?.status === 'ready' && snapshot.readonly) {
      target.append(statusNode('status', messages.readonly, snapshot.diagnostic));
    } else if (snapshot?.status === 'ready' && !editable) {
      target.append(statusNode('status', messages.readonly));
    }
  };

  const appendCurrentNotice = (target: DocumentFragment | HTMLElement) => {
    if (!notice) return;
    const viewRetry = !!viewPendingFlush?.errorDetail;
    const action = viewRetry
      ? () => void retryViewFlush()
      : pendingFlush?.retryAvailable
        ? () => void retryFlush()
        : undefined;
    const current = statusNode(
      notice.kind,
      notice.message,
      notice.detail,
      action,
      viewRetry ? 'view-retry' : 'retry',
    );
    current.dataset.currentNotice = 'true';
    target.append(current);
  };

  const refreshNotices = (snapshot: DataApiSnapshot) => {
    for (const previous of [...container.querySelectorAll<HTMLElement>(':scope > [data-notice]')])
      previous.remove();
    const notices = document.createDocumentFragment();
    if (!view) appendSnapshotNotice(notices, snapshot);
    else if (snapshot.status === 'ready' && (snapshot.readonly || !editable)) {
      notices.append(statusNode('status', messages.readonly, snapshot.diagnostic));
    }
    if (view && currentViewSnapshot?.status === 'ready') {
      if (currentViewSnapshot.readonly)
        notices.append(statusNode('status', messages.readonly, currentViewSnapshot.diagnostic?.message));
      if (snapshot.status === 'ready') {
        const projection = linkedProjection(snapshot, currentViewSnapshot.config);
        if (!projection.collapsed) {
          if (projection.filterUnavailable) notices.append(statusNode('status', messages.filterUnavailable));
          if (
            currentViewSnapshot.config.columnOrder.some(
              (id) =>
                id !== POLARIS_DADOS_ROW_TITLE_COLUMN &&
                !snapshot.schema.properties.some((property) => property.id === id),
            )
          ) {
            notices.append(statusNode('status', messages.unavailableColumnReferences));
          }
        }
      }
    }
    if (draft && !pendingFlush && !draftIsVisible(snapshot)) notices.append(renderDetachedDraftNotice());
    appendCurrentNotice(notices);
    container.append(notices);
  };

  const draftIsVisible = (snapshot: DataApiSnapshot | null): boolean =>
    !!draft &&
    snapshot?.status === 'ready' &&
    (view && currentViewSnapshot?.status === 'ready'
      ? linkedProjection(snapshot, currentViewSnapshot.config).rows.some((row) => row.id === draft?.rowId)
      : snapshot.rows.some((row) => row.id === draft?.rowId)) &&
    snapshot.schema.properties.some((property) => property.id === draft?.propertyId);

  const textDraftStaleReason = (textDraft: TextDraft, snapshot: DataApiSnapshot): string | null => {
    if (snapshot.status !== 'ready') {
      return snapshot.status === 'unsupported'
        ? snapshot.diagnostic.message
        : 'The database is no longer available.';
    }
    if (snapshot.revision !== textDraft.expectedRevision)
      return 'The data changed after this draft was opened.';
    if (textSchemaSignature(snapshot) !== textDraft.schemaSignature)
      return 'The database schema changed after this draft was opened.';
    if (!snapshot.rows.some((row) => row.id === textDraft.rowId))
      return 'The row for this text draft is no longer available.';
    const property = snapshot.schema.properties.find((candidate) => candidate.id === textDraft.propertyId);
    if (!property || property.type !== 'text')
      return 'The text property for this draft is no longer available.';
    return null;
  };

  const checkboxDraftStaleReason = (
    checkboxDraft: CheckboxDraft,
    snapshot: DataApiSnapshot,
  ): string | null => {
    if (snapshot.status !== 'ready') {
      return snapshot.status === 'unsupported'
        ? snapshot.diagnostic.message
        : 'The database is no longer available.';
    }
    if (snapshot.revision !== checkboxDraft.expectedRevision)
      return 'The data changed after this checkbox draft was opened.';
    if (textSchemaSignature(snapshot) !== checkboxDraft.schemaSignature)
      return 'The database schema changed after this checkbox draft was opened.';
    const row = snapshot.rows.find((candidate) => candidate.id === checkboxDraft.rowId);
    if (!row) return 'The row for this checkbox draft is no longer available.';
    const property = snapshot.schema.properties.find(
      (candidate) => candidate.id === checkboxDraft.propertyId,
    );
    if (!property || property.type !== 'checkbox')
      return 'The checkbox property for this draft is no longer available.';
    const currentValue = readCheckboxInitialValue(row.properties, checkboxDraft.propertyId);
    if (!currentValue || !sameCheckboxInitialValue(currentValue, checkboxDraft.initialValue))
      return 'The checkbox value changed without a matching revision.';
    return null;
  };

  const resolveRestoredPatchIntent = (snapshot: DataApiSnapshot): void => {
    if (!patchIntentPending || (draft?.kind !== 'text' && draft?.kind !== 'checkbox')) return;
    const activeDraft = draft;
    patchIntentPending = false;

    let staleReason: string | null = null;
    if (activeDraft.kind === 'text') {
      if (snapshot.status !== 'ready') {
        staleReason = textDraftStaleReason(activeDraft, snapshot);
      } else {
        const row = snapshot.rows.find((candidate) => candidate.id === activeDraft.rowId);
        const property = snapshot.schema.properties.find(
          (candidate) => candidate.id === activeDraft.propertyId,
        );
        if (textSchemaSignature(snapshot) !== activeDraft.schemaSignature) {
          staleReason = 'The database schema changed while this text edit was being saved.';
        } else if (!row) {
          staleReason = 'The row for this text draft is no longer available.';
        } else if (!property || property.type !== 'text') {
          staleReason = 'The text property for this draft is no longer available.';
        } else if (snapshot.revision !== activeDraft.expectedRevision) {
          if (row.properties[activeDraft.propertyId] === activeDraft.rawValue) {
            // The value and revision prove that the in-memory patch was accepted. Retry only its flush.
            pendingFlush = { kind: 'cell', errorDetail: null, retryAvailable: true };
            activeDraft.focused = false;
            restoreDraftFocusPending = false;
            notice = { kind: 'status', message: messages.pendingFlushRetry };
          } else {
            staleReason = 'The data changed while this text edit was being saved; the draft was preserved.';
          }
        } else {
          const value = row.properties[activeDraft.propertyId];
          const visibleValue = typeof value === 'string' ? normalizeTextAreaValue(value) : '';
          if (visibleValue !== activeDraft.initialVisibleValue) {
            staleReason =
              'The cell changed without a matching revision while this text edit was being saved.';
          } else if (!editable) {
            activeDraft.blocked = 'disabled';
            activeDraft.errorCode = null;
            activeDraft.errorDetail = null;
            notice = { kind: 'status', message: messages.readonly };
          } else if (snapshot.readonly) {
            activeDraft.blocked = 'readonly';
            activeDraft.errorCode = 'host-readonly';
            activeDraft.errorDetail = snapshot.diagnostic?.message ?? null;
            notice = {
              kind: 'status',
              message: messages.readonly,
              detail: activeDraft.errorDetail ?? undefined,
            };
          } else {
            activeDraft.blocked = null;
            activeDraft.errorCode = null;
            activeDraft.errorDetail = null;
            notice = null;
          }
        }
      }
    } else if (snapshot.status !== 'ready') {
      staleReason = checkboxDraftStaleReason(activeDraft, snapshot);
    } else {
      const row = snapshot.rows.find((candidate) => candidate.id === activeDraft.rowId);
      const property = snapshot.schema.properties.find(
        (candidate) => candidate.id === activeDraft.propertyId,
      );
      const currentValue = row ? readCheckboxInitialValue(row.properties, activeDraft.propertyId) : null;
      if (textSchemaSignature(snapshot) !== activeDraft.schemaSignature) {
        staleReason = 'The database schema changed while this checkbox edit was being saved.';
      } else if (!row) {
        staleReason = 'The row for this checkbox draft is no longer available.';
      } else if (!property || property.type !== 'checkbox') {
        staleReason = 'The checkbox property for this draft is no longer available.';
      } else if (snapshot.revision !== activeDraft.expectedRevision) {
        if (
          (activeDraft.cleared &&
            (currentValue?.kind === 'missing' || currentValue?.kind === 'null') &&
            activeDraft.initialValue.kind === 'boolean') ||
          (!activeDraft.cleared &&
            currentValue?.kind === 'boolean' &&
            currentValue.value === activeDraft.checked &&
            !sameCheckboxInitialValue(activeDraft.initialValue, {
              kind: 'boolean',
              value: activeDraft.checked,
            }))
        ) {
          // The selected boolean replaced the captured state, so only its flush can be retried.
          pendingFlush = { kind: 'cell', errorDetail: null, retryAvailable: true };
          activeDraft.focused = false;
          restoreDraftFocusPending = false;
          notice = { kind: 'status', message: messages.pendingFlushRetry };
        } else {
          staleReason = 'The data changed while this checkbox edit was being saved; the draft was preserved.';
        }
      } else if (!sameCheckboxInitialValue(currentValue ?? { kind: 'missing' }, activeDraft.initialValue)) {
        staleReason = 'The checkbox value changed without a matching revision.';
      } else if (!editable) {
        activeDraft.blocked = 'disabled';
        activeDraft.errorCode = null;
        activeDraft.errorDetail = null;
        notice = { kind: 'status', message: messages.readonly };
      } else if (snapshot.readonly) {
        activeDraft.blocked = 'readonly';
        activeDraft.errorCode = 'host-readonly';
        activeDraft.errorDetail = snapshot.diagnostic?.message ?? null;
        notice = {
          kind: 'status',
          message: messages.readonly,
          detail: activeDraft.errorDetail ?? undefined,
        };
      } else {
        activeDraft.blocked = null;
        activeDraft.errorCode = null;
        activeDraft.errorDetail = null;
        notice = null;
      }
    }

    if (staleReason) {
      activeDraft.blocked = 'stale';
      activeDraft.errorCode = 'stale-revision';
      activeDraft.errorDetail = staleReason;
      notice = { kind: 'error', message: messages.staleDraft, detail: staleReason };
    }
    checkpointDraft();
  };

  const renderDetachedDraftNotice = (): HTMLElement => {
    const wrapper = statusNode('error', messages.staleDraft, draft?.errorDetail);
    if (draft?.kind === 'text') {
      const copyableDraft = document.createElement('textarea');
      copyableDraft.rows = 3;
      copyableDraft.readOnly = true;
      copyableDraft.value = normalizeTextAreaValue(draft.rawValue);
      copyableDraft.dataset.draftValue = draft.propertyId;
      copyableDraft.dataset.focusKey = focusKey('input', draft.rowId, draft.propertyId);
      copyableDraft.setAttribute('aria-label', messages.staleDraft);
      copyableDraft.style.display = 'block';
      copyableDraft.style.width = '100%';
      wrapper.append(copyableDraft);
    } else if (draft?.kind === 'checkbox') {
      const preview = document.createElement('label');
      preview.style.display = 'inline-flex';
      preview.style.alignItems = 'center';
      preview.style.gap = '0.35rem';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = draft.checked;
      checkbox.indeterminate = checkboxDraftIndeterminate(draft);
      checkbox.disabled = true;
      checkbox.dataset.draftValue = draft.propertyId;
      checkbox.setAttribute('aria-label', `${draft.propertyId}: ${checkboxDraftStatus(draft)}`);
      const status = document.createElement('span');
      status.textContent = checkboxDraftStatus(draft);
      preview.append(checkbox, status);
      wrapper.append(preview);
    }
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.dataset.action = 'cancel';
    cancel.dataset.focusKey = 'cancel-detached-draft';
    cancel.textContent = messages.cancel;
    cancel.disabled = busy || pendingFlush?.kind === 'cell';
    cancel.addEventListener('click', () => cancelDraft());
    wrapper.append(cancel);
    return wrapper;
  };

  function snapshotUpdated(snapshot: DataApiSnapshot): void {
    if (disposed) return;
    currentSnapshot = snapshot;
    if (gridFill && (snapshot.status !== 'ready' || snapshot.revision !== gridFill.expectedRevision)) {
      gridFill.dragging = false;
      gridFill.pointerId = null;
      gridFill.plan = null;
      render();
      return;
    }
    if (gridFill) {
      render();
      return;
    }
    if (patchIntentPending && !busy) resolveRestoredPatchIntent(snapshot);
    if (draft) {
      if (!busy && pendingFlush?.kind !== 'cell') {
        const staleReason =
          draft.kind === 'text'
            ? draft.blocked === 'stale'
              ? (draft.errorDetail ?? 'The data changed after this draft was opened.')
              : textDraftStaleReason(draft, snapshot)
            : draft.kind === 'checkbox'
              ? draft.blocked === 'stale'
                ? (draft.errorDetail ?? 'The data changed after this checkbox draft was opened.')
                : checkboxDraftStaleReason(draft, snapshot)
              : snapshot.status !== 'ready' || snapshot.revision !== draft.expectedRevision
                ? snapshot.status === 'ready'
                  ? 'This draft was opened from an older data revision.'
                  : snapshot.status === 'unsupported'
                    ? snapshot.diagnostic.message
                    : 'The database is no longer available.'
                : null;
        if (staleReason) {
          draft.blocked = 'stale';
          draft.errorCode = 'stale-revision';
          draft.errorDetail = staleReason;
          notice = { kind: 'error', message: messages.staleDraft, detail: draft.errorDetail };
        } else if (!editable) {
          draft.blocked = 'disabled';
          draft.errorDetail = null;
          notice = { kind: 'status', message: messages.readonly };
        } else if (snapshot.status === 'ready' && snapshot.readonly) {
          draft.blocked = 'readonly';
          draft.errorDetail = snapshot.diagnostic?.message ?? null;
          notice = { kind: 'status', message: messages.readonly, detail: draft.errorDetail ?? undefined };
        } else if (draft.blocked === 'readonly' || draft.blocked === 'disabled') {
          draft.blocked = null;
          if (
            draft.errorCode === 'host-readonly' ||
            draft.errorCode === 'provider-inactive' ||
            draft.errorCode === 'read-only' ||
            draft.errorCode === 'save-conflict' ||
            draft.errorCode === 'owner-inactive' ||
            draft.errorCode === 'session-closed'
          ) {
            draft.errorCode = null;
          }
          draft.errorDetail = null;
          notice = null;
        }
        checkpointDraft();
        if (draft.kind === 'richText' && activeRichModal) {
          activeRichModal.setBlocked(draft.blocked !== null);
          if (draft.blocked === 'stale') activeRichModal.setError(messages.staleDraft);
          else if (draft.blocked === 'readonly' || draft.blocked === 'disabled') {
            activeRichModal.setError(draft.errorDetail ?? messages.readonly);
          } else {
            activeRichModal.setError(null);
          }
        }
      }
      if (view) {
        if (!container.querySelector('[data-linked-body]')) {
          render();
          return;
        }
        // Keep the linked table's shared projection stable while a cell draft is open.
        // In particular, a view configuration update must not reorder/remove the row
        // underneath an active number editor. The next cancel/save render applies it.
        refreshCellDraftControls();
        refreshNotices(snapshot);
        return;
      }
      if (snapshot.status === 'ready' && updateGridInPlace(snapshot)) return;
      render();
      return;
    }
    if (viewDraft && view) {
      if (snapshot.status === 'ready' && !updateLinkedGridInPlace(snapshot)) refreshLinkedTable();
      else if (snapshot.status !== 'ready') refreshNotices(snapshot);
      return;
    }
    if (view && snapshot.status === 'ready' && updateLinkedGridInPlace(snapshot)) return;
    render();
  }

  const formulaDependenciesChanged = (scope: FormulaEvaluationScope): boolean => {
    for (const [databaseId, previousSignature] of scope.databaseSnapshotDependencies) {
      let result: FormulaProjectionSnapshotResult | undefined;
      try {
        result = readFormulaDatabaseSnapshot?.(databaseId);
      } catch (error) {
        result = {
          status: 'unavailable',
          message: error instanceof Error ? error.message : String(error),
        };
      }
      if (formulaDatabaseSnapshotSignature(result) !== previousSignature) return true;
    }

    if (scope.databaseTitleDependencies.size > 0) {
      let pages = scope.databasePages;
      try {
        pages = readDatabasePages?.() ?? pages;
      } catch {
        // Keep the last known page list; the lookup will be retried on the next session change.
      }
      for (const [title, previousSignature] of scope.databaseTitleDependencies) {
        if (formulaDatabaseTitleCandidatesSignature(title, pages) !== previousSignature) return true;
      }
    }
    if (scope.namedReferenceDependencies.size > 0) {
      let state: WorkspaceState;
      try {
        state = getSession().getState();
      } catch {
        return true;
      }
      for (const dependency of scope.namedReferenceDependencies.values()) {
        if (namedFormulaBindingSignature(dependency.binding, state) !== dependency.signature) return true;
      }
    }
    return false;
  };

  const onFormulaDatabaseChange = (): void => {
    if (disposed || signal.aborted || currentSnapshot?.status !== 'ready') return;
    const snapshot = currentSnapshot;
    const scope = formulaScopes.get(snapshot)?.scope;
    if (!scope) return;
    try {
      if (!formulaDependenciesChanged(scope)) return;
      formulaDependencyEpoch += 1;

      if (view && (draft || viewDraft)) {
        updateLinkedFormulaCellsInPlace(snapshot);
        if (draft) refreshCellDraftControls();
        refreshNotices(snapshot);
        refreshCurrentNotice();
        if (viewDraft) refreshViewFormState();
        return;
      }
      if (view) {
        if (!updateLinkedGridInPlace(snapshot)) refreshLinkedTable();
      } else if (!updateGridInPlace(snapshot)) {
        render(false);
      }
    } catch {
      // A derived refresh must not interrupt the workspace session's other listeners.
    }
  };

  function viewSnapshotUpdated(snapshot: LinkedViewSnapshot): void {
    if (disposed) return;
    currentViewSnapshot = snapshot;
    if (viewMutationInFlight) return;
    if (
      viewDraft &&
      !viewDraft.staged &&
      viewPendingFlush?.kind !== 'history' &&
      (snapshot.status !== 'ready' || snapshot.revision !== viewDraft.expectedRevision)
    ) {
      viewDraft.stale = true;
      notice = { kind: 'error', message: messages.viewDraftStale };
    }
    if (draft) {
      if (!container.querySelector('[data-linked-body]')) {
        render();
        return;
      }
      // Linked view settings are shared by every mount; defer their projection while
      // a cell draft is open so its DOM/input/history remain stable until resolution.
      if (currentSnapshot) refreshNotices(currentSnapshot);
      refreshCurrentNotice();
      refreshViewFormState();
      return;
    }
    if (viewDraft) {
      if (!draft && currentSnapshot?.status === 'ready' && !updateLinkedGridInPlace(currentSnapshot))
        refreshLinkedTable();
      if (currentSnapshot) refreshNotices(currentSnapshot);
      refreshCurrentNotice();
      refreshViewFormState();
      return;
    }
    if (currentSnapshot?.status === 'ready' && updateLinkedGridInPlace(currentSnapshot)) return;
    render();
  }

  function cancelDraft(options: { readonly returnFocusToCell?: boolean } = {}): void {
    if (!draft || busy || pendingFlush?.kind === 'cell' || disposed) return;
    const closedDraft = draft;
    const wasCheckpointed = draft.kind === 'text' || draft.kind === 'checkbox';
    const returnFocusKey =
      options.returnFocusToCell && closedDraft.kind !== 'richText'
        ? focusKey('edit', closedDraft.rowId, closedDraft.propertyId)
        : null;
    closeActiveRichModal();
    draft = null;
    patchIntentPending = false;
    restoreDraftFocusPending = false;
    if (wasCheckpointed) clearDraftCheckpoint();
    notice = null;
    if (returnFocusKey) render(false, returnFocusKey);
    else render(true);
  }

  async function saveDraft(
    options: { readonly preserveFocus?: boolean; readonly returnFocusToCell?: boolean } = {},
  ): Promise<void> {
    if (!draft || draft.blocked === 'stale' || busy || pendingFlush || disposed || signal.aborted) return;
    const activeDraft = draft;
    const returnFocusKey =
      options.returnFocusToCell &&
      captureFocus().key === focusKey('input', activeDraft.rowId, activeDraft.propertyId)
        ? focusKey('edit', activeDraft.rowId, activeDraft.propertyId)
        : null;
    if (activeDraft.kind === 'checkbox' && !activeDraft.cleared && checkboxDraftIndeterminate(activeDraft)) return;
    const refreshDraftUi = () => {
      if (view) {
        refreshCurrentNotice();
        refreshCellDraftControls();
      } else if (
        !currentSnapshot ||
        currentSnapshot.status !== 'ready' ||
        !updateGridInPlace(currentSnapshot)
      ) {
        render();
      }
    };

    let latest: DataApiSnapshot;
    try {
      latest = data.snapshot(databaseId);
    } catch (error) {
      activeDraft.blocked = 'readonly';
      activeDraft.errorDetail = error instanceof Error ? error.message : String(error);
      notice = { kind: 'status', message: messages.readonly, detail: activeDraft.errorDetail };
      checkpointDraft();
      refreshDraftUi();
      return;
    }
    snapshotUpdated(latest);
    if (draft !== activeDraft || activeDraft.blocked !== null) return;
    if (
      latest.status !== 'ready' ||
      latest.readonly ||
      !editable ||
      latest.revision !== activeDraft.expectedRevision
    ) {
      // snapshotUpdated has retained and fenced the draft; never stage from a stale UI snapshot.
      refreshDraftUi();
      return;
    }

    if (activeDraft.kind === 'text' && typeof data.patchTextCell !== 'function') {
      activeDraft.blocked = 'readonly';
      activeDraft.errorDetail = 'Text editing is not available in this host.';
      notice = { kind: 'status', message: messages.readonly, detail: activeDraft.errorDetail };
      refreshDraftUi();
      return;
    }
    if (activeDraft.kind === 'checkbox' && typeof data.patchCheckboxCell !== 'function') {
      activeDraft.blocked = 'readonly';
      activeDraft.errorDetail = 'Checkbox editing is not available in this host.';
      notice = { kind: 'status', message: messages.readonly, detail: activeDraft.errorDetail };
      checkpointDraft();
      refreshDraftUi();
      return;
    }
    if (activeDraft.kind === 'contact' && typeof data.patchContactCell !== 'function') {
      activeDraft.blocked = 'readonly';
      activeDraft.errorDetail = 'Contact editing is not available in this host.';
      notice = { kind: 'status', message: messages.readonly, detail: activeDraft.errorDetail };
      refreshDraftUi();
      return;
    }
    if (activeDraft.kind === 'choice' && typeof data.patchChoiceCell !== 'function') {
      activeDraft.blocked = 'readonly';
      activeDraft.errorDetail = 'Choice editing is not available in this host.';
      notice = { kind: 'status', message: messages.readonly, detail: activeDraft.errorDetail };
      refreshDraftUi();
      return;
    }
    if ((activeDraft.kind === 'date' || activeDraft.kind === 'datetime') && typeof data.patchDateCell !== 'function') {
      activeDraft.blocked = 'readonly';
      activeDraft.errorDetail = 'Date editing is not available in this host.';
      notice = { kind: 'status', message: messages.readonly, detail: activeDraft.errorDetail };
      refreshDraftUi();
      return;
    }
    if (activeDraft.kind === 'duration' && typeof data.patchDurationCell !== 'function') {
      activeDraft.blocked = 'readonly';
      activeDraft.errorDetail = 'Duration editing is not available in this host.';
      notice = { kind: 'status', message: messages.readonly, detail: activeDraft.errorDetail };
      refreshDraftUi();
      return;
    }
    if (activeDraft.kind === 'file' && typeof data.patchFileCell !== 'function') {
      activeDraft.blocked = 'readonly';
      activeDraft.errorDetail = 'File editing is not available in this host.';
      notice = { kind: 'status', message: messages.readonly, detail: activeDraft.errorDetail };
      refreshDraftUi();
      return;
    }
    if (activeDraft.kind === 'richText' && typeof data.patchRichTextCell !== 'function') {
      activeDraft.blocked = 'readonly';
      activeDraft.errorDetail = 'Rich text editing is not available in this host.';
      notice = { kind: 'status', message: messages.readonly, detail: activeDraft.errorDetail };
      refreshDraftUi();
      return;
    }

    let numberValue: number | null = null;
    let dateValue: string | null = null;
    let durationValue: number | null = null;
    let fileValue: string | null = null;
    let richTextValue: string | null = null;
    const draftProperty = latest.schema.properties.find(
      (candidate) => candidate.id === activeDraft.propertyId,
    );
    if (activeDraft.kind === 'number') {
      const parsed = parseFiniteNumber(activeDraft.rawValue);
      if (!parsed.ok) {
        activeDraft.errorCode = 'invalid-value';
        activeDraft.errorDetail = null;
        notice = { kind: 'error', message: messages.invalidNumber };
        refreshDraftUi();
        return;
      }
      if (draftProperty) {
        const constraint = validateNumericConstraint(draftProperty, parsed.value);
        if (constraint) {
          const detail =
            constraint.kind === 'min'
              ? messages.numberBelowMin(draftProperty.name, constraint.limit)
              : constraint.kind === 'max'
                ? messages.numberAboveMax(draftProperty.name, constraint.limit)
                : constraint.kind === 'step'
                  ? messages.numberInvalidStep(draftProperty.name, constraint.step)
                  : messages.invalidNumber;
          activeDraft.errorCode = 'invalid-value';
          activeDraft.errorDetail = detail;
          notice = { kind: 'error', message: detail, detail };
          refreshDraftUi();
          return;
        }
      }
      numberValue = parsed.value;
    } else if (activeDraft.kind === 'date') {
      const trimmed = activeDraft.rawValue.trim();
      if (trimmed !== '' && !isValidCivilDate(trimmed)) {
        const detail = messages.invalidDate(draftProperty?.name ?? activeDraft.propertyId);
        activeDraft.errorCode = 'invalid-value';
        activeDraft.errorDetail = detail;
        notice = { kind: 'error', message: detail, detail };
        refreshDraftUi();
        return;
      }
      dateValue = trimmed === '' ? null : trimmed;
    } else if (activeDraft.kind === 'datetime') {
      const parsed = parseDateTimeInput(activeDraft.rawValue, draftProperty?.timezone);
      if (!parsed.ok) {
        const detail = messages.invalidDateTime(draftProperty?.name ?? activeDraft.propertyId);
        activeDraft.errorCode = 'invalid-value';
        activeDraft.errorDetail = detail;
        notice = { kind: 'error', message: detail, detail };
        refreshDraftUi();
        return;
      }
      dateValue = parsed.value;
    } else if (activeDraft.kind === 'duration') {
      const parsed = parseDurationInput(activeDraft.rawValue, draftProperty?.durationUnit);
      if (!parsed.ok) {
        const detail =
          parsed.kind === 'max'
            ? messages.durationTooLarge(draftProperty?.name ?? activeDraft.propertyId)
            : messages.invalidDuration(draftProperty?.name ?? activeDraft.propertyId);
        activeDraft.errorCode = 'invalid-value';
        activeDraft.errorDetail = detail;
        notice = { kind: 'error', message: detail, detail };
        refreshDraftUi();
        return;
      }
      if (parsed.value !== null && draftProperty) {
        const check = validateDurationValue(parsed.value, draftProperty);
        if (!check.ok) {
          const detail =
            check.kind === 'max'
              ? messages.durationTooLarge(draftProperty.name)
              : messages.invalidDuration(draftProperty.name);
          activeDraft.errorCode = 'invalid-value';
          activeDraft.errorDetail = detail;
          notice = { kind: 'error', message: detail, detail };
          refreshDraftUi();
          return;
        }
      }
      durationValue = parsed.value;
    } else if (activeDraft.kind === 'file') {
      const trimmed = activeDraft.selectedPath.trim();
      if (trimmed !== '') {
        const checked = validateVaultFilePath(trimmed);
        if (!checked.ok) {
          const detail = messages.invalidVaultFilePath(draftProperty?.name ?? activeDraft.propertyId);
          activeDraft.errorCode = 'invalid-value';
          activeDraft.errorDetail = detail;
          notice = { kind: 'error', message: detail, detail };
          refreshDraftUi();
          return;
        }
        fileValue = checked.value;
      } else {
        fileValue = null;
      }
    } else if (activeDraft.kind === 'richText') {
      const trimmed = activeDraft.rawValue.trim();
      if (trimmed !== '') {
        const checked = validateRichCellMarkdown(activeDraft.rawValue);
        if (!checked.ok) {
          const detail =
            checked.reason === 'unsafe-link'
              ? messages.richUnsafeLink
              : checked.reason === 'unsafe-image'
                ? messages.richUnsafeImage
                : checked.reason === 'too-long'
                  ? messages.richTooLong
                  : messages.richUnsupported;
          activeDraft.errorCode = 'invalid-value';
          activeDraft.errorDetail = detail;
          notice = { kind: 'error', message: detail, detail };
          refreshDraftUi();
          return;
        }
        richTextValue = checked.value;
      } else {
        richTextValue = null;
      }
    } else if (activeDraft.kind === 'text' && activeDraft.rawValue.length > 10_000) {
      activeDraft.errorCode = 'invalid-value';
      activeDraft.errorDetail = null;
      notice = { kind: 'error', message: messages.invalidTextLength };
      checkpointDraft();
      refreshDraftUi();
      return;
    }

    busy = true;
    notice = { kind: 'status', message: messages.saving };
    if (activeDraft.kind === 'text' || activeDraft.kind === 'checkbox') {
      activeDraft.focused = false;
      patchIntentPending = true;
      checkpointDraft();
    }
    refreshDraftUi();
    let result: ReturnType<DataApi['patchCell']>;
    try {
      result =
        activeDraft.kind === 'number'
          ? data.patchCell({
              databaseId,
              rowId: activeDraft.rowId,
              propertyId: activeDraft.propertyId,
              value: numberValue!,
              expectedRevision: activeDraft.expectedRevision,
            })
          : activeDraft.kind === 'text'
            ? data.patchTextCell!({
                databaseId,
                rowId: activeDraft.rowId,
                propertyId: activeDraft.propertyId,
                value: activeDraft.rawValue,
                expectedRevision: activeDraft.expectedRevision,
              })
            : activeDraft.kind === 'contact'
              ? data.patchContactCell!({
                  databaseId,
                  rowId: activeDraft.rowId,
                  propertyId: activeDraft.propertyId,
                  value: formatContactStoredValue(
                    activeDraft.propType,
                    activeDraft.targetValue,
                    activeDraft.labelValue,
                  ),
                  expectedRevision: activeDraft.expectedRevision,
                })
                  : activeDraft.kind === 'choice'
                    ? data.patchChoiceCell!({
                        databaseId,
                        rowId: activeDraft.rowId,
                        propertyId: activeDraft.propertyId,
                        value: activeDraft.multi
                          ? activeDraft.selectedIds.length
                            ? [...activeDraft.selectedIds]
                            : null
                          : (activeDraft.selectedIds[0] ?? null),
                        expectedRevision: activeDraft.expectedRevision,
                      })
                    : activeDraft.kind === 'date' || activeDraft.kind === 'datetime'
                      ? data.patchDateCell!({
                          databaseId,
                          rowId: activeDraft.rowId,
                          propertyId: activeDraft.propertyId,
                          value: dateValue,
                          expectedRevision: activeDraft.expectedRevision,
                        })
                      : activeDraft.kind === 'duration'
                        ? data.patchDurationCell!({
                            databaseId,
                            rowId: activeDraft.rowId,
                            propertyId: activeDraft.propertyId,
                            value: durationValue,
                            expectedRevision: activeDraft.expectedRevision,
                          })
                        : activeDraft.kind === 'file'
                          ? data.patchFileCell!({
                              databaseId,
                              rowId: activeDraft.rowId,
                              propertyId: activeDraft.propertyId,
                              value: fileValue,
                              expectedRevision: activeDraft.expectedRevision,
                            })
                          : activeDraft.kind === 'richText'
                            ? data.patchRichTextCell!({
                                databaseId,
                                rowId: activeDraft.rowId,
                                propertyId: activeDraft.propertyId,
                                value: richTextValue,
                                expectedRevision: activeDraft.expectedRevision,
                              })
                            : data.patchCheckboxCell!({
                              databaseId,
                              rowId: activeDraft.rowId,
                              propertyId: activeDraft.propertyId,
                              value: activeDraft.cleared ? null : activeDraft.checked,
                              expectedRevision: activeDraft.expectedRevision,
                            });
    } catch (error) {
      result = {
        status: 'error' as const,
        code: 'save-failed' as const,
        message: error instanceof Error ? error.message : String(error),
      };
    }
    if (signal.aborted || disposed) return;

    if (result.status === 'error') {
      busy = false;
      patchIntentPending = false;
      if (draft) {
        draft.errorCode = result.code;
        draft.errorDetail = result.message;
        if (result.code === 'stale-revision') draft.blocked = 'stale';
        else if (
          result.code === 'host-readonly' ||
          result.code === 'provider-inactive' ||
          result.code === 'read-only' ||
          result.code === 'save-conflict' ||
          result.code === 'owner-inactive' ||
          result.code === 'session-closed'
        ) {
          draft.blocked = 'readonly';
        }
      }
      notice =
        result.code === 'stale-revision'
          ? { kind: 'error', message: messages.staleDraft, detail: result.message }
          : { kind: 'error', message: messages.saveError(result.message), detail: result.message };
      checkpointDraft();
      refreshDraftUi();
      return;
    }

    patchIntentPending = false;
    pendingFlush = { kind: 'cell', errorDetail: null, retryAvailable: false };
    if (activeDraft.kind === 'text' || activeDraft.kind === 'checkbox') {
      draft = activeDraft;
      checkpointDraft();
    } else {
      draft = null;
    }
    notice = { kind: 'status', message: messages.saving };
    const returnFocusIntent =
      returnFocusKey
        ? createTextFocusReturnIntent(
            focusKey('input', activeDraft.rowId, activeDraft.propertyId),
            returnFocusKey,
          )
        : null;
    await flushPending({ preserveFocus: options.preserveFocus, returnFocusKey, returnFocusIntent });
  }

  async function applyHistory(direction: 'undo' | 'redo'): Promise<void> {
    if (busy || disposed || signal.aborted) return;
    if (pendingFlush) {
      notice = { kind: 'status', message: messages.pendingFlushRetry };
      refreshCurrentNotice();
      return;
    }
    if (view && (viewDraft || viewBusy || viewPendingFlush || draft)) {
      notice = { kind: 'status', message: messages.viewResolveDraft };
      refreshCurrentNotice();
      return;
    }
    let snapshot: DataApiSnapshot;
    try {
      snapshot = data.snapshot(databaseId);
    } catch (error) {
      notice = { kind: 'error', message: messages.saveError(String(error)), detail: String(error) };
      render(true);
      return;
    }
    if (snapshot.status !== 'ready') {
      notice = { kind: 'error', message: messages.noDatabase };
      render(true);
      return;
    }

    const hadGridFocus = captureGridFocus(container.querySelector<HTMLTableElement>('table.polaris-dados-grid'));
    busy = true;
    notice = { kind: 'status', message: messages.saving };
    if (hadGridFocus) render(false, null, true);
    else render(true);
    let result;
    try {
      result = data.history({ databaseId, direction, expectedRevision: snapshot.revision });
    } catch (error) {
      result = {
        status: 'error' as const,
        code: 'save-failed' as const,
        message: error instanceof Error ? error.message : String(error),
      };
    }
    if (signal.aborted || disposed) return;
    if (result.status === 'error') {
      busy = false;
      notice = { kind: 'error', message: messages.saveError(result.message), detail: result.message };
      if (hadGridFocus) render(false, null, true);
      else render(true);
      return;
    }
    if (result.status === 'no-op') {
      busy = false;
      notice = {
        kind: 'status',
        message: direction === 'undo' ? messages.nothingToUndo : messages.nothingToRedo,
      };
      if (hadGridFocus) render(false, null, true);
      else render(true);
      return;
    }
    pendingFlush = { kind: 'history', errorDetail: null, retryAvailable: false };
    await flushPending(hadGridFocus ? { preserveFocus: true } : {});
  }

  async function flushPending(
    options: {
      readonly preserveFocus?: boolean;
      readonly returnFocusKey?: string | null;
      readonly returnFocusIntent?: TextFocusReturnIntent | null;
    } = {},
  ): Promise<void> {
    if (!pendingFlush || disposed || signal.aborted) {
      clearTextFocusReturnIntent(options.returnFocusIntent);
      return;
    }
    busy = true;
    pendingFlush.errorDetail = null;
    pendingFlush.retryAvailable = false;
    notice = { kind: 'status', message: messages.saving };
    render(!options.preserveFocus, null, options.preserveFocus);
    let result;
    try {
      result = await data.flush(databaseId);
    } catch (error) {
      result = {
        status: 'error' as const,
        code: 'save-failed' as const,
        message: error instanceof Error ? error.message : String(error),
      };
    }
    if (signal.aborted || disposed) {
      clearTextFocusReturnIntent(options.returnFocusIntent);
      return;
    }
    busy = false;
    if (result.status === 'error') {
      pendingFlush.errorDetail = result.message;
      pendingFlush.retryAvailable = true;
      notice = { kind: 'error', message: messages.saveError(result.message), detail: result.message };
      checkpointDraft();
      render(false, null, options.preserveFocus);
      clearTextFocusReturnIntent(options.returnFocusIntent);
      return;
    }

    const completed = pendingFlush;
    pendingFlush = null;
    if (completed.kind === 'cell' && (draft?.kind === 'text' || draft?.kind === 'checkbox')) {
      draft = null;
      clearDraftCheckpoint();
    }
    notice = { kind: 'status', message: messages.saved };
    try {
      currentSnapshot = data.snapshot(databaseId);
    } catch {
      // The subscription remains the source of display updates; a snapshot failure must not hide success.
    }
    const focusCell =
      options.returnFocusKey &&
      options.returnFocusIntent &&
      textFocusReturnIntent === options.returnFocusIntent &&
      !options.returnFocusIntent.canceled &&
      (document.activeElement === document.body || document.activeElement === document.documentElement) &&
      element.isConnected &&
      container.isConnected
        ? options.returnFocusKey
        : null;
    render(false, focusCell, options.preserveFocus);
    clearTextFocusReturnIntent(options.returnFocusIntent);
  }

  async function retryFlush(): Promise<void> {
    if (!pendingFlush || busy || disposed || signal.aborted) return;
    await flushPending();
  }

  const navigateGridArrow = (event: KeyboardEvent): boolean => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key) ||
      viewPanelOpen ||
      viewDraft ||
      draft
    ) {
      return false;
    }

    const target = event.target;
    if (!(target instanceof document.defaultView!.HTMLElement)) return false;
    if (document.activeElement !== target) return false;
    const enteringFromRegion = target === element && document.activeElement === element;
    if (!enteringFromRegion) {
      if (!element.contains(target)) return false;
      const excluded = target.closest<HTMLElement>(
        'input, textarea, select, [contenteditable="true"], [data-view-settings], [data-view-toolbar], [data-col-menu], [role="dialog"], [role="menu"], [role="separator"], thead, button:not([data-action="edit"]):not([data-action="toggle-expand"]), summary',
      );
      if (excluded && element.contains(excluded)) {
        return false;
      }
    }

    const table = enteringFromRegion
      ? container.querySelector<HTMLTableElement>('table.polaris-dados-grid')
      : target.closest<HTMLTableElement>('table.polaris-dados-grid');
    if (!table || !container.contains(table)) {
      if (!enteringFromRegion) return false;
      event.preventDefault();
      return true;
    }

    const rows = [...table.querySelectorAll<HTMLTableRowElement>('tbody tr')];
    if (enteringFromRegion) {
      event.preventDefault();
      const firstCell = rows[0]?.cells[0];
      if (firstCell) focusGridCell(firstCell);
      return true;
    }

    const currentCell = target.closest<HTMLTableCellElement>('td');
    if (!currentCell || currentCell.closest('table') !== table) return false;
    const currentRow = currentCell.parentElement;
    if (!(currentRow instanceof document.defaultView!.HTMLTableRowElement)) return false;
    const currentRowIndex = rows.indexOf(currentRow);
    const currentColumnIndex = [...currentRow.cells].indexOf(currentCell);
    if (currentRowIndex < 0 || currentColumnIndex < 0) return false;

    let nextRowIndex = currentRowIndex;
    let nextColumnIndex = currentColumnIndex;
    if (event.key === 'ArrowUp') nextRowIndex = Math.max(0, currentRowIndex - 1);
    else if (event.key === 'ArrowDown') nextRowIndex = Math.min(rows.length - 1, currentRowIndex + 1);
    else if (event.key === 'ArrowLeft') nextColumnIndex = Math.max(0, currentColumnIndex - 1);
    else if (event.key === 'ArrowRight') {
      nextColumnIndex = Math.min(rows[currentRowIndex]!.cells.length - 1, currentColumnIndex + 1);
    }

    event.preventDefault();
    const nextCell = rows[nextRowIndex]?.cells[nextColumnIndex];
    if (nextCell) {
      const nextRowId = nextCell.dataset.rowId;
      const nextColId = nextCell.dataset.colId;
      if (nextRowId && nextColId) {
        cellRange = {
          anchor: { rowId: nextRowId, colId: nextColId },
          focus: { rowId: nextRowId, colId: nextColId },
        };
      }
      updatingRangeFocus = true;
      try {
        focusGridCell(nextCell);
      } finally {
        updatingRangeFocus = false;
      }
      syncGridRangeAttributes(table);
    }
    return true;
  };

  const getActiveGridTableModel = (): {
    readonly table: HTMLTableElement;
    readonly snapshot: ReadySnapshot;
    readonly rows: readonly DataApiRow[];
    readonly columns: readonly (
      | { readonly kind: 'row-title'; readonly colId: string }
      | { readonly kind: 'property'; readonly colId: string; readonly property: ProviderProperty }
    )[];
    readonly formulaScope: FormulaEvaluationScope;
  } | null => {
    const table = container.querySelector<HTMLTableElement>('table.polaris-dados-grid');
    if (!table || !container.contains(table) || currentSnapshot?.status !== 'ready') return null;
    const snapshot = currentSnapshot;
    const formulaScope = formulaScopeForRender(snapshot);
    if (view && currentViewSnapshot?.status === 'ready') {
      const projection = linkedProjection(snapshot, currentViewSnapshot.config);
      if (projection.collapsed || projection.layout !== 'table') return null;
      return {
        table,
        snapshot,
        rows: projection.rows,
        columns: projection.properties.map((col) =>
          col.kind === 'row-title'
            ? { kind: 'row-title' as const, colId: col.columnId }
            : { kind: 'property' as const, colId: col.columnId, property: col.property },
        ),
        formulaScope,
      };
    }
    return {
      table,
      snapshot,
      rows: snapshot.rows,
      columns: snapshot.schema.properties.map((property) => ({
        kind: 'property' as const,
        colId: property.id,
        property,
      })),
      formulaScope,
    };
  };

  const gridFillRowsFor = (rows: readonly DataApiRow[]): GridFillRow[] =>
    rows.map((row) => ({
      id: row.id,
      title: row.title,
      properties: row.properties as Record<string, PropValue>,
    }));

  const gridFillColumnsFor = (
    model: NonNullable<ReturnType<typeof getActiveGridTableModel>>,
  ): GridFillColumn[] => {
    const writable =
      Boolean(gridFillActions) &&
      editable &&
      !model.snapshot.readonly &&
      !busy &&
      !pendingFlush &&
      !draft &&
      !viewDraft &&
      !viewPanelOpen &&
      !viewBusy &&
      !viewPendingFlush &&
      (!view || !isLinkedReadOnly());
    return model.columns.map((column) => {
      if (column.kind === 'row-title') {
        return { id: column.colId, type: 'row-title', editable: false };
      }
      const property = column.property as PropDef;
      const relationFillAvailable = column.property.type === 'relation' && Boolean(gridFillActions);
      return {
        id: column.colId,
        type: column.property.type as PropType,
        property,
        editable:
          writable &&
          (canEditProperty(column.property) || relationFillAvailable) &&
          column.property.fillMode !== 'calculated',
      };
    });
  };

  const currentGridFillViewIdentity = (): GridFillViewIdentity | null | undefined => {
    if (!view) return null;
    try {
      const snapshot = view.snapshot();
      if (snapshot.status !== 'ready') return undefined;
      return {
        pageId: snapshot.pageId,
        viewId: snapshot.viewId,
        sourceDatabaseId: snapshot.sourceDatabaseId,
        revision: snapshot.revision,
      };
    } catch {
      return undefined;
    }
  };

  const sameFillView = (
    left: GridFillViewIdentity | null | undefined,
    right: GridFillViewIdentity | null,
  ): boolean =>
    left === null && right === null ||
    Boolean(
      left && right &&
      left.pageId === right.pageId &&
      left.viewId === right.viewId &&
      left.sourceDatabaseId === right.sourceDatabaseId &&
      left.revision === right.revision,
    );

  const sameFillRange = (
    left: IdCellRangeSelection | null,
    right: IdCellRangeSelection,
  ): boolean => Boolean(
    left &&
    left.anchor.rowId === right.anchor.rowId &&
    left.anchor.colId === right.anchor.colId &&
    left.focus.rowId === right.focus.rowId &&
    left.focus.colId === right.focus.colId,
  );

  const gridFillPlanFor = (
    interaction: GridFillInteraction,
    model: NonNullable<ReturnType<typeof getActiveGridTableModel>>,
    targetCell: IdCellCoord,
    mode: GridFillMode,
  ): GridFillResult<GridFillPlan> => planGridFill({
    rows: gridFillRowsFor(model.rows),
    columns: gridFillColumnsFor(model),
    sourceRange: interaction.sourceRange,
    targetCell,
    mode,
  });

  const isGridFillStale = (
    interaction: GridFillInteraction,
    model: ReturnType<typeof getActiveGridTableModel> = getActiveGridTableModel(),
  ): boolean => {
    if (!model || !sameFillRange(cellRange, interaction.sourceRange)) return true;
    if (
      model.snapshot.revision !== interaction.expectedRevision ||
      model.rows.length !== interaction.expectedRowIds.length ||
      model.columns.length !== interaction.expectedColumnIds.length ||
      model.rows.some((row, index) => row.id !== interaction.expectedRowIds[index]) ||
      model.columns.some((column, index) => column.colId !== interaction.expectedColumnIds[index])
    ) return true;
    let latest: DataApiSnapshot;
    try {
      latest = data.snapshot(databaseId);
    } catch {
      return true;
    }
    if (latest.status !== 'ready' || latest.readonly || latest.revision !== interaction.expectedRevision) return true;
    return !sameFillView(currentGridFillViewIdentity(), interaction.expectedView);
  };

  const updateGridFillTarget = (event: PointerEvent): void => {
    const interaction = gridFill;
    if (!interaction?.dragging || disposed || signal.aborted) return;
    if (interaction.pointerId !== null && interaction.pointerId !== event.pointerId) return;
    const model = getActiveGridTableModel();
    if (!model) return;
    const pointTarget = event.pointerType === 'touch' && typeof document.elementFromPoint === 'function'
      ? document.elementFromPoint(event.clientX, event.clientY)
      : null;
    const targetEl = event.target instanceof document.defaultView!.Element ? event.target : null;
    let cell = pointTarget?.closest<HTMLTableCellElement>('td[data-row-id][data-col-id]') ??
      targetEl?.closest<HTMLTableCellElement>('td[data-row-id][data-col-id]') ?? null;
    if ((!cell || cell.closest('table') !== model.table) && typeof document.elementFromPoint === 'function') {
      const point = document.elementFromPoint(event.clientX, event.clientY);
      cell = point?.closest<HTMLTableCellElement>('td[data-row-id][data-col-id]') ?? null;
    }
    if (!cell || cell.closest('table') !== model.table) {
      interaction.targetCell = null;
      interaction.plan = null;
      paintGridFillPreview(model.table, interaction);
      return;
    }
    const rowId = cell.dataset.rowId;
    const colId = cell.dataset.colId;
    if (!rowId || !colId) return;
    interaction.targetCell = { rowId, colId };
    interaction.plan = isGridFillStale(interaction, model)
      ? { ok: false, error: 'selection-unavailable' }
      : gridFillPlanFor(interaction, model, interaction.targetCell, interaction.mode);
    paintGridFillPreview(model.table, interaction);
    document.defaultView?.getSelection()?.removeAllRanges();
  };

  const beginGridFill = (event?: PointerEvent): void => {
    if (event && event.button !== 0) return;
    if (busy || pendingFlush || draft || viewDraft || viewPanelOpen || disposed || signal.aborted || !cellRange) return;
    const model = getActiveGridTableModel();
    if (!model || !gridFillActions || model.snapshot.readonly || (view && isLinkedReadOnly())) return;
    const rowIds = model.rows.map((row) => row.id);
    const columnIds = model.columns.map((column) => column.colId);
    if (!resolveIdCellRange(cellRange, rowIds, columnIds)) return;
    const columns = gridFillColumnsFor(model);
    const resolved = resolveIdCellRange(cellRange, rowIds, columnIds);
    if (!resolved) return;
    const sourceColumns = columns.slice(resolved.bounds.colStart, resolved.bounds.colEnd + 1);
    if (sourceColumns.some((column) => !column.editable)) {
      notice = { kind: 'status', message: messages.fillUnavailable };
      refreshCurrentNotice();
      return;
    }
    let latest: DataApiSnapshot;
    try {
      latest = data.snapshot(databaseId);
    } catch {
      return;
    }
    if (latest.status !== 'ready' || latest.readonly || latest.revision !== model.snapshot.revision) return;
    const expectedView = currentGridFillViewIdentity();
    if (expectedView === undefined) return;
    const sourceCells: GridFillCellUpdate[] = [];
    for (let rowIndex = resolved.bounds.rowStart; rowIndex <= resolved.bounds.rowEnd; rowIndex += 1) {
      for (let columnIndex = resolved.bounds.colStart; columnIndex <= resolved.bounds.colEnd; columnIndex += 1) {
        const row = model.rows[rowIndex]!;
        const column = model.columns[columnIndex]!;
        const sourceValue = column.kind === 'property' ? (row.properties[column.colId] ?? null) : row.title;
        const value: PropValue = Array.isArray(sourceValue)
          ? [...sourceValue] as string[]
          : sourceValue as PropValue;
        sourceCells.push({
          rowId: row.id,
          propertyId: column.colId,
          value,
        });
      }
    }
    gridFill = {
      sourceRange: { anchor: { ...cellRange.anchor }, focus: { ...cellRange.focus } },
      sourceCells,
      expectedRevision: latest.revision,
      expectedRowIds: rowIds,
      expectedColumnIds: columnIds,
      expectedView,
      targetCell: null,
      mode: 'copy',
      plan: null,
      dragging: true,
      pointerId: event?.pointerId ?? null,
    };
    event?.preventDefault();
    event?.stopPropagation();
  };

  const setGridFillMode = (mode: GridFillMode): void => {
    if (!gridFill || !gridFill.targetCell) return;
    gridFill.mode = mode;
    const model = getActiveGridTableModel();
    gridFill.plan = model && !isGridFillStale(gridFill, model)
      ? gridFillPlanFor(gridFill, model, gridFill.targetCell, mode)
      : { ok: false, error: 'selection-unavailable' };
    render(false, mode === 'copy' ? 'grid-fill-copy' : 'grid-fill-sequence');
  };

  const cancelGridFill = (focusSource = true): void => {
    const source = gridFill?.sourceRange.focus;
    gridFill = null;
    const focusKey = focusSource && source ? focusKeyForCell(source.rowId, source.colId) : null;
    render(false, focusKey);
  };

  const focusKeyForCell = (rowId: string, colId: string): string => gridCellFocusKey(rowId, `property:${colId}`);

  const renderGridFillControls = (): HTMLElement | null => {
    const interaction = gridFill;
    if (!interaction || interaction.dragging) return null;
    const wrapper = document.createElement('div');
    wrapper.className = 'polaris-dados-fill-controls';
    wrapper.dataset.testid = 'grid-fill-preview';
    wrapper.setAttribute('role', 'group');
    wrapper.setAttribute('aria-label', messages.fillHandle);
    const stale = isGridFillStale(interaction);
    const preview = document.createElement('span');
    preview.dataset.testid = 'grid-fill-preview-count';
    preview.setAttribute('role', 'status');
    preview.textContent = stale ? messages.fillStale : interaction.plan?.ok
      ? messages.fillPreview(interaction.plan.value.affectedCells)
      : messages.fillUnavailable;
    wrapper.append(preview);

    const copy = document.createElement('button');
    copy.type = 'button';
    copy.dataset.testid = 'grid-fill-copy';
    copy.dataset.focusKey = 'grid-fill-copy';
    copy.textContent = messages.fillCopy;
    copy.setAttribute('aria-pressed', String(interaction.mode === 'copy'));
    copy.disabled = stale;
    copy.addEventListener('click', () => setGridFillMode('copy'));
    wrapper.append(copy);

    const sequence = document.createElement('button');
    sequence.type = 'button';
    sequence.dataset.testid = 'grid-fill-sequence';
    sequence.dataset.focusKey = 'grid-fill-sequence';
    sequence.textContent = messages.fillSequence;
    sequence.setAttribute('aria-pressed', String(interaction.mode === 'sequence'));
    sequence.disabled = stale || !interaction.plan?.ok || !interaction.plan.value.canSequence;
    sequence.addEventListener('click', () => setGridFillMode('sequence'));
    wrapper.append(sequence);

    const apply = document.createElement('button');
    apply.type = 'button';
    apply.dataset.testid = 'grid-fill-apply';
    apply.dataset.focusKey = 'grid-fill-apply';
    apply.textContent = messages.fillApply;
    apply.disabled = stale || !interaction.plan?.ok || busy || !!pendingFlush;
    apply.addEventListener('click', () => void applyGridFill());
    wrapper.append(apply);

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.dataset.testid = 'grid-fill-cancel';
    cancel.dataset.focusKey = 'grid-fill-cancel';
    cancel.textContent = messages.fillCancel;
    cancel.addEventListener('click', () => cancelGridFill());
    wrapper.append(cancel);
    return wrapper;
  };

  const syncGridFillControls = (): void => {
    const existing = container.querySelector<HTMLElement>('[data-testid="grid-fill-preview"]');
    const controls = renderGridFillControls();
    if (existing && controls) existing.replaceWith(controls);
    else if (existing) existing.remove();
    else if (controls) container.append(controls);
  };

  const applyGridFill = async (): Promise<void> => {
    const interaction = gridFill;
    if (
      !interaction ||
      !interaction.plan?.ok ||
      !interaction.targetCell ||
      !gridFillActions ||
      busy ||
      pendingFlush ||
      disposed ||
      signal.aborted
    ) return;
    const model = getActiveGridTableModel();
    if (!model || isGridFillStale(interaction, model)) {
      notice = { kind: 'error', message: messages.fillStale };
      render();
      return;
    }
    const latestPlan = gridFillPlanFor(interaction, model, interaction.targetCell, interaction.mode);
    if (
      !latestPlan.ok ||
      JSON.stringify(latestPlan.value.updates) !== JSON.stringify(interaction.plan.value.updates)
    ) {
      notice = { kind: 'error', message: messages.fillStale };
      render();
      return;
    }
    let latestView: GridFillViewIdentity | null | undefined;
    try {
      const snapshot = data.snapshot(databaseId);
      if (snapshot.status !== 'ready' || snapshot.readonly || snapshot.revision !== interaction.expectedRevision) {
        throw new Error(messages.fillStale);
      }
      latestView = currentGridFillViewIdentity();
    } catch {
      notice = { kind: 'error', message: messages.fillStale };
      render();
      return;
    }
    if (!sameFillView(latestView, interaction.expectedView)) {
      notice = { kind: 'error', message: messages.fillStale };
      render();
      return;
    }
    const applied = gridFillActions.applyCells({
      databaseId,
      cells: latestPlan.value.updates,
      sourceCells: interaction.sourceCells,
      expectedRevision: interaction.expectedRevision,
      expectedView: interaction.expectedView,
    });
    if (!applied.ok) {
      notice = { kind: 'error', message: messages.fillUnavailable, detail: applied.message };
      refreshCurrentNotice();
      return;
    }
    gridFill = null;
    notice = null;
    if (applied.updatedCount === 0) {
      render(false, focusKeyForCell(interaction.sourceRange.focus.rowId, interaction.sourceRange.focus.colId));
      return;
    }
    pendingFlush = { kind: 'history', errorDetail: null, retryAvailable: false };
    render(false, focusKeyForCell(interaction.sourceRange.focus.rowId, interaction.sourceRange.focus.colId));
    await flushPending({ preserveFocus: true });
    if (signal.aborted || disposed) return;
    if (!pendingFlush?.errorDetail) {
      notice = { kind: 'status', message: messages.fillApplied(applied.updatedCount) };
      refreshCurrentNotice();
    }
  };

  const paintGridFillPreview = (table: HTMLTableElement, interaction: GridFillInteraction): void => {
    for (const cell of table.querySelectorAll<HTMLTableCellElement>('td[data-fill-preview]')) {
      delete cell.dataset.fillPreview;
      delete cell.dataset.fillPreviewValue;
      cell.style.outline = '';
      cell.style.backgroundColor = '';
    }
    if (!interaction.plan?.ok || isGridFillStale(interaction)) return;
    const model = getActiveGridTableModel();
    if (!model || model.table !== table) return;
    for (const update of interaction.plan.value.updates) {
      const row = CSS.escape(update.rowId);
      const col = CSS.escape(update.propertyId);
      const cell = table.querySelector<HTMLTableCellElement>(`td[data-row-id="${row}"][data-col-id="${col}"]`);
      if (!cell) continue;
      const sourceRow = model.rows.find((candidate) => candidate.id === update.rowId);
      const column = model.columns.find((candidate) => candidate.colId === update.propertyId);
      if (!sourceRow || !column) continue;
      const previewRow: DataApiRow = {
        ...sourceRow,
        properties: { ...sourceRow.properties, [update.propertyId]: update.value },
      };
      cell.dataset.fillPreview = 'true';
      cell.dataset.fillPreviewValue = formatClipboardCell(model.snapshot, previewRow, column, model.formulaScope);
      cell.style.outline = '2px dashed currentColor';
      cell.style.backgroundColor = 'rgba(64, 128, 220, 0.12)';
    }
  };

  const decorateGridForFill = (
    table: HTMLTableElement,
    rows: readonly DataApiRow[],
    columns: readonly (
      | { readonly kind: 'row-title'; readonly colId: string }
      | { readonly kind: 'property'; readonly colId: string; readonly property: ProviderProperty }
    )[],
  ): void => {
    for (const oldHandle of table.querySelectorAll<HTMLButtonElement>('[data-action="grid-fill-handle"]')) {
      oldHandle.remove();
    }
    const interaction = gridFill;
    if (interaction) {
      paintGridFillPreview(table, interaction);
      return;
    }
    if (!gridFillActions || !editable || !cellRange) return;
    const rowIds = rows.map((row) => row.id);
    const columnIds = columns.map((column) => column.colId);
    const resolved = resolveIdCellRange(cellRange, rowIds, columnIds);
    if (!resolved) return;
    const model = getActiveGridTableModel();
    if (!model || model.table !== table || model.snapshot.readonly || (view && isLinkedReadOnly())) return;
    const sourceColumns = gridFillColumnsFor(model).slice(resolved.bounds.colStart, resolved.bounds.colEnd + 1);
    if (sourceColumns.length === 0 || sourceColumns.some((column) => !column.editable)) return;
    const rowId = rowIds[resolved.bounds.rowEnd];
    const colId = columnIds[resolved.bounds.colEnd];
    if (!rowId || !colId) return;
    const anchorCell = table.querySelector<HTMLTableCellElement>(
      `td[data-row-id="${CSS.escape(rowId)}"][data-col-id="${CSS.escape(colId)}"]`,
    );
    if (!anchorCell) return;
    if (!anchorCell.style.position) anchorCell.style.position = 'relative';
    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'polaris-dados-fill-handle';
    handle.dataset.testid = 'grid-fill-handle';
    handle.dataset.action = 'grid-fill-handle';
    handle.setAttribute('aria-label', messages.fillHandle);
    handle.title = messages.fillHandle;
    handle.style.position = 'absolute';
    handle.style.right = '-4px';
    handle.style.bottom = '-4px';
    handle.style.width = '10px';
    handle.style.height = '10px';
    handle.style.padding = '0';
    handle.style.zIndex = '5';
    handle.style.cursor = 'crosshair';
    handle.addEventListener('pointerdown', (event) => beginGridFill(event));
    handle.addEventListener('click', (event) => {
      if (event.detail !== 0) return;
      const clickModel = getActiveGridTableModel();
      if (!clickModel || !cellRange) return;
      const clickRowIds = clickModel.rows.map((row) => row.id);
      const clickColIds = clickModel.columns.map((column) => column.colId);
      const clickRange = resolveIdCellRange(cellRange, clickRowIds, clickColIds);
      if (!clickRange) return;
      const targetRowIndex = clickRange.bounds.rowEnd + 1 < clickRowIds.length
        ? clickRange.bounds.rowEnd + 1
        : clickRange.bounds.rowStart > 0
          ? clickRange.bounds.rowStart - 1
          : -1;
      const target = targetRowIndex >= 0
        ? { rowId: clickRowIds[targetRowIndex]!, colId: clickColIds[clickRange.bounds.colEnd]! }
        : clickRange.bounds.colEnd + 1 < clickColIds.length
          ? { rowId: clickRowIds[clickRange.bounds.rowEnd]!, colId: clickColIds[clickRange.bounds.colEnd + 1]! }
          : null;
      if (!target) return;
      beginGridFill();
      if (!gridFill) return;
      gridFill.dragging = false;
      gridFill.pointerId = null;
      gridFill.targetCell = target;
      gridFill.plan = gridFillPlanFor(gridFill, clickModel, target, 'copy');
      render(false, 'grid-fill-copy');
    });
    anchorCell.append(handle);
  };

  const formatClipboardCell = (
    snapshot: ReadySnapshot,
    row: DataApiRow,
    column:
      | { readonly kind: 'row-title'; readonly colId: string }
      | { readonly kind: 'property'; readonly colId: string; readonly property: ProviderProperty },
    formulaScope: FormulaEvaluationScope,
  ): string => {
    if (column.kind === 'row-title') return row.title;
    const { property } = column;
    const value = displayCell(row, snapshot.schema.properties, property, formulaScope);
    if (value.kind === 'missing' || value.kind === 'null') return '';
    if (isContactPropType(property.type) && value.kind === 'text') {
      const parsed = parseContactValue(property.type, value.value);
      return parsed.label ?? parsed.target;
    }
    if (isVaultFilePropType(property.type) && value.kind === 'text') {
      return vaultFileLabel(value.value) || value.value;
    }
    if (isRichTextPropType(property.type) && value.kind === 'text') {
      return richCellPlainText(value.value);
    }
    return value.text;
  };

  const typedClipboardCell = (
    snapshot: ReadySnapshot,
    row: DataApiRow,
    column:
      | { readonly kind: 'row-title'; readonly colId: string }
      | { readonly kind: 'property'; readonly colId: string; readonly property: ProviderProperty },
    formulaScope: FormulaEvaluationScope,
  ): GridClipboardCell => {
    const display = formatClipboardCell(snapshot, row, column, formulaScope);
    if (column.kind === 'row-title') return { type: 'title', value: row.title, display };
    const { property } = column;
    if (property.type === 'formula') {
      const evaluated = evaluateCell(row, snapshot.schema.properties, property, formulaScope);
      if (evaluated.kind === 'number') return { type: 'number', value: evaluated.value, display };
      if (evaluated.kind === 'boolean') return { type: 'checkbox', value: evaluated.value, display };
      if (evaluated.kind === 'text') return { type: 'text', value: evaluated.value, display };
      if (evaluated.kind === 'null' || evaluated.kind === 'missing') {
        return { type: 'formula', value: null, display: '' };
      }
      return { type: 'text', value: display, display };
    }
    if (property.type === 'createdTime' || property.type === 'updatedTime') {
      return { type: 'text', value: display, display };
    }
    const raw = row.properties[property.id] ?? null;
    if (property.type === 'select') {
      if (raw === null) return { type: 'select', value: null, display };
      const option = typeof raw === 'string' ? property.options.find((candidate) => candidate.id === raw) : undefined;
      return option
        ? { type: 'select', value: option.name, display }
        : { type: 'text', value: display, display };
    }
    if (property.type === 'multiSelect') {
      if (raw === null) return { type: 'multiSelect', value: null, display };
      const ids = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : null;
      const names = ids?.map((id) => property.options.find((candidate) => candidate.id === id)?.name);
      return names && names.every((name): name is string => typeof name === 'string')
        ? { type: 'multiSelect', value: names, display }
        : { type: 'text', value: display, display };
    }
    return { type: property.type, value: structuredClone(raw) as PropValue, display };
  };

  const copySelectedRange = async (copyEvent?: ClipboardEvent): Promise<boolean> => {
    const model = getActiveGridTableModel();
    if (!model || !cellRange) return false;
    const rowIds = model.rows.map((row) => row.id);
    const colIds = model.columns.map((col) => col.colId);
    const resolved = resolveIdCellRange(cellRange, rowIds, colIds);
    if (!resolved) return false;
    const clipboardRows: GridClipboardCell[][] = [];
    for (let rowIndex = resolved.bounds.rowStart; rowIndex <= resolved.bounds.rowEnd; rowIndex += 1) {
      const row: GridClipboardCell[] = [];
      for (let colIndex = resolved.bounds.colStart; colIndex <= resolved.bounds.colEnd; colIndex += 1) {
        row.push(
          typedClipboardCell(
            model.snapshot,
            model.rows[rowIndex]!,
            model.columns[colIndex]!,
            model.formulaScope,
          ),
        );
      }
      clipboardRows.push(row);
    }
    const copied = serializeGridClipboard(clipboardRows);
    if (copied.ok) await writeGridClipboard(copied.envelope, document, copyEvent);
    else await copyPlainTextToClipboard(copied.text, document, copyEvent);
    notice = { kind: 'status', message: messages.cellsCopied(cellRangeSize(resolved.bounds)) };
    refreshCurrentNotice();
    return true;
  };

  const pasteSelectedRange = async (pasteEvent: ClipboardEvent): Promise<boolean> => {
    if (busy || pendingFlush || draft || viewDraft || viewPanelOpen || disposed || signal.aborted) return false;
    const eventTarget = pasteEvent.target instanceof document.defaultView!.HTMLElement ? pasteEvent.target : null;
    if (
      eventTarget &&
      (isTextEditingTarget(eventTarget, document) ||
        eventTarget.closest('[role="menu"], [role="listbox"], [role="dialog"], [data-col-menu]'))
    ) return false;
    if (isTextEditingTarget(document.activeElement, document) || !cellRange) return false;
    const model = getActiveGridTableModel();
    if (!model) return false;
    const cell = eventTarget?.closest<HTMLTableCellElement>('td[data-row-id][data-col-id]') ?? null;
    if (!cell || cell.closest('table') !== model.table) return false;
    const rowId = cell.dataset.rowId;
    const colId = cell.dataset.colId;
    if (!rowId || !colId) return false;

    pasteEvent.preventDefault();
    pasteEvent.stopPropagation();
    const selection =
      cellRange.focus.rowId === rowId && cellRange.focus.colId === colId
        ? cellRange
        : { anchor: { rowId, colId }, focus: { rowId, colId } };
    let expectedView: GridClipboardViewIdentity | null = null;
    let linkedViewReadonly = false;
    if (view) {
      let viewSnapshot: LinkedViewSnapshot;
      try {
        viewSnapshot = view.snapshot();
      } catch {
        notice = { kind: 'error', message: messages.pasteRefused, detail: messages.staleDraft };
        refreshCurrentNotice();
        return true;
      }
      if (
        viewSnapshot.status !== 'ready' ||
        viewSnapshot.sourceDatabaseId !== databaseId ||
        currentViewSnapshot?.status !== 'ready' ||
        currentViewSnapshot.revision !== viewSnapshot.revision
      ) {
        notice = { kind: 'error', message: messages.pasteRefused, detail: messages.staleDraft };
        refreshCurrentNotice();
        return true;
      }
      linkedViewReadonly = viewSnapshot.readonly;
      expectedView = {
        pageId: viewSnapshot.pageId,
        viewId: viewSnapshot.viewId,
        sourceDatabaseId: viewSnapshot.sourceDatabaseId,
        revision: viewSnapshot.revision,
      };
    }
    const readOnly =
      !editable ||
      model.snapshot.readonly ||
      (view !== null && (isLinkedReadOnly() || linkedViewReadonly)) ||
      viewBusy ||
      !!viewPendingFlush;
    if (readOnly) {
      notice = { kind: 'status', message: messages.readonly };
      refreshCurrentNotice();
      return true;
    }

    const parsed = readGridClipboardEvent(pasteEvent);
    if (!parsed.ok) {
      notice = { kind: 'error', message: messages.pasteRefused, detail: parsed.error };
      refreshCurrentNotice();
      return true;
    }
    const rowIds = model.rows.map((row) => row.id);
    const columns: GridPasteColumn[] = model.columns.map((column) =>
      column.kind === 'row-title'
        ? { id: column.colId, type: 'title', editable: false }
        : {
            id: column.colId,
            type: column.property.type,
            property: column.property as unknown as PropDef,
            editable:
              isEditableCellPropertyType(column.property.type) &&
              canEditProperty(column.property) &&
              column.property.fillMode !== 'calculated',
          },
    );
    const planned = planGridClipboardPaste({
      payload: parsed.value.payload,
      rowIds,
      columns,
      selection,
      locale,
    });
    if (!planned.ok) {
      notice = { kind: 'error', message: messages.pasteRefused, detail: planned.error };
      refreshCurrentNotice();
      return true;
    }

    const currentModel = getActiveGridTableModel();
    const latestRowIds = currentModel?.rows.map((row) => row.id) ?? [];
    const latestColIds = currentModel?.columns.map((column) => column.colId) ?? [];
    if (
      !currentModel ||
      currentModel.table !== model.table ||
      currentModel.snapshot.revision !== model.snapshot.revision ||
      latestRowIds.length !== rowIds.length ||
      latestRowIds.some((id, index) => id !== rowIds[index]) ||
      latestColIds.length !== columns.length ||
      latestColIds.some((id, index) => id !== columns[index]?.id)
    ) {
      notice = { kind: 'error', message: messages.pasteRefused, detail: messages.staleDraft };
      refreshCurrentNotice();
      return true;
    }

    let latestSnapshot: DataApiSnapshot;
    try {
      latestSnapshot = data.snapshot(databaseId);
    } catch (error) {
      notice = { kind: 'error', message: messages.pasteRefused, detail: messages.saveError(String(error)) };
      refreshCurrentNotice();
      return true;
    }
    if (latestSnapshot.status !== 'ready' || latestSnapshot.readonly || latestSnapshot.revision !== model.snapshot.revision) {
      notice = {
        kind: 'error',
        message: messages.pasteRefused,
        detail:
          latestSnapshot.status === 'ready'
            ? latestSnapshot.diagnostic?.message ?? messages.staleDraft
            : latestSnapshot.status === 'unsupported'
              ? latestSnapshot.diagnostic.message
              : messages.staleDraft,
      };
      refreshCurrentNotice();
      return true;
    }

    const hadGridFocus = captureGridFocus(model.table);
    busy = true;
    let result:
      | { readonly ok: true; readonly updatedCount: number; readonly revision: string }
      | { readonly ok: false; readonly message: string };
    try {
      if (!gridClipboardActions || signal.aborted || disposed) {
        busy = false;
        notice = { kind: 'error', message: messages.pasteRefused, detail: messages.readonly };
        refreshCurrentNotice();
        return true;
      }
      result = gridClipboardActions.applyCells({
        databaseId,
        cells: planned.value.updates,
        expectedRevision: latestSnapshot.revision,
        expectedView,
      });
    } catch (error) {
      result = { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    if (signal.aborted || disposed) return true;
    if (!result.ok) {
      busy = false;
      notice = { kind: 'error', message: messages.pasteRefused, detail: result.message };
      refreshCurrentNotice();
      return true;
    }
    if (result.updatedCount === 0) {
      busy = false;
      return true;
    }
    pendingFlush = { kind: 'history', errorDetail: null, retryAvailable: false };
    await flushPending({
      preserveFocus: true,
      returnFocusKey: hadGridFocus?.key ?? hadGridFocus?.cellKey ?? null,
    });
    if (signal.aborted || disposed) return true;
    if (notice?.kind !== 'error') {
      notice = { kind: 'status', message: messages.cellsPasted(result.updatedCount) };
      refreshCurrentNotice();
    }
    return true;
  };

  const clearSelectedRange = async (): Promise<void> => {
    if (busy || pendingFlush || draft || viewDraft || viewPanelOpen || disposed || signal.aborted) return;
    const model = getActiveGridTableModel();
    if (!model || !cellRange) return;
    const readOnly =
      !editable ||
      model.snapshot.readonly ||
      (view !== null && isLinkedReadOnly()) ||
      viewBusy ||
      !!viewPendingFlush;
    if (readOnly) {
      notice = { kind: 'status', message: messages.readonly };
      refreshCurrentNotice();
      return;
    }
    const rowIds = model.rows.map((row) => row.id);
    const colIds = model.columns.map((col) => col.colId);
    const resolved = resolveIdCellRange(cellRange, rowIds, colIds);
    if (!resolved) return;

    const cellsToClear: Array<{ rowId: string; propertyId: string }> = [];
    for (let r = resolved.bounds.rowStart; r <= resolved.bounds.rowEnd; r += 1) {
      const row = model.rows[r]!;
      for (let c = resolved.bounds.colStart; c <= resolved.bounds.colEnd; c += 1) {
        const col = model.columns[c]!;
        if (col.kind !== 'property') continue;
        if (!isEditableCellPropertyType(col.property.type) || !canEditProperty(col.property)) continue;
        cellsToClear.push({ rowId: row.id, propertyId: col.property.id });
      }
    }
    if (cellsToClear.length === 0) return;
    if (typeof data.clearCells !== 'function') {
      notice = { kind: 'status', message: messages.readonly };
      refreshCurrentNotice();
      return;
    }

    let latestSnapshot: DataApiSnapshot;
    try {
      latestSnapshot = data.snapshot(databaseId);
    } catch (error) {
      notice = { kind: 'error', message: messages.saveError(String(error)), detail: String(error) };
      refreshCurrentNotice();
      return;
    }
    if (latestSnapshot.status !== 'ready' || latestSnapshot.readonly) {
      notice = { kind: 'status', message: messages.readonly, detail: latestSnapshot.status === 'ready' ? latestSnapshot.diagnostic?.message : undefined };
      refreshCurrentNotice();
      return;
    }

    const hadGridFocus = captureGridFocus(model.table);
    busy = true;
    let result: ReturnType<NonNullable<DataApi['clearCells']>>;
    try {
      result = data.clearCells({
        databaseId,
        cells: cellsToClear,
        expectedRevision: latestSnapshot.revision,
      });
    } catch (error) {
      result = {
        status: 'error' as const,
        code: 'save-failed' as const,
        message: error instanceof Error ? error.message : String(error),
      };
    }
    if (signal.aborted || disposed) return;
    if (result.status === 'error') {
      busy = false;
      notice = { kind: 'error', message: messages.saveError(result.message), detail: result.message };
      refreshCurrentNotice();
      return;
    }
    if (result.clearedCount === 0) {
      busy = false;
      return;
    }
    pendingFlush = { kind: 'history', errorDetail: null, retryAvailable: false };
    await flushPending({
      preserveFocus: true,
      returnFocusKey: hadGridFocus?.key ?? hadGridFocus?.cellKey ?? null,
    });
    if (signal.aborted || disposed) return;
    if (notice?.kind !== 'error') {
      notice = { kind: 'status', message: messages.cellsCleared(result.clearedCount) };
      refreshCurrentNotice();
    }
  };

  const handleRangeShiftArrow = (event: KeyboardEvent): boolean => {
    if (
      event.defaultPrevented ||
      isImeComposingEvent(event) ||
      !event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key) ||
      viewPanelOpen ||
      viewDraft ||
      draft
    ) {
      return false;
    }
    const target = event.target;
    if (!(target instanceof document.defaultView!.HTMLElement) || document.activeElement !== target) {
      return false;
    }
    if (!element.contains(target) || isTextEditingTarget(target, document)) return false;
    const excluded = target.closest<HTMLElement>(
      'input, textarea, select, [contenteditable="true"], [data-view-settings], [data-view-toolbar], [data-col-menu], [role="dialog"], [role="menu"], [role="separator"], thead, button:not([data-action="edit"]):not([data-action="rich-view"]), summary',
    );
    if (excluded && element.contains(excluded)) return false;
    const model = getActiveGridTableModel();
    if (!model || model.rows.length === 0 || model.columns.length === 0) return false;
    const currentCell = target.closest<HTMLTableCellElement>('td[data-row-id][data-col-id]');
    if (!currentCell || currentCell.closest('table') !== model.table) return false;
    const rowIds = model.rows.map((row) => row.id);
    const colIds = model.columns.map((col) => col.colId);
    const activeRowIdx = rowIds.indexOf(currentCell.dataset.rowId ?? '');
    const activeColIdx = colIds.indexOf(currentCell.dataset.colId ?? '');
    if (activeRowIdx < 0 || activeColIdx < 0) return false;

    const currentResolved = resolveIdCellRange(cellRange, rowIds, colIds);
    const expanded = expandCellRange(
      currentResolved ? { anchor: currentResolved.anchor, focus: currentResolved.focus } : null,
      { rowIndex: activeRowIdx, colIndex: activeColIdx },
      event.key as CellRangeDirection,
      rowIds.length,
      colIds.length,
    );
    if (!expanded) return false;
    event.preventDefault();
    event.stopPropagation();
    cellRange = {
      anchor: { rowId: rowIds[expanded.anchor.rowIndex]!, colId: colIds[expanded.anchor.colIndex]! },
      focus: { rowId: rowIds[expanded.focus.rowIndex]!, colId: colIds[expanded.focus.colIndex]! },
    };
    const nextCell =
      model.table.querySelector<HTMLTableCellElement>(
        `tbody tr[data-row-id="${CSS.escape(cellRange.focus.rowId)}"] td[data-col-id="${CSS.escape(cellRange.focus.colId)}"]`,
      ) ?? null;
    if (nextCell) {
      updatingRangeFocus = true;
      try {
        focusGridCell(nextCell, true);
      } finally {
        updatingRangeFocus = false;
      }
    }
    syncGridRangeAttributes(model.table);
    return true;
  };

  const handleRangeKeyAction = (event: KeyboardEvent): boolean => {
    if (event.defaultPrevented || isImeComposingEvent(event) || viewPanelOpen || viewDraft || draft) {
      return false;
    }
    const target = event.target;
    if (!(target instanceof document.defaultView!.HTMLElement)) return false;
    if (!element.contains(target)) return false;
    if (
      target.closest(
        '[data-view-settings], [data-view-toolbar], [data-col-menu], [role="dialog"], [role="menu"]',
      )
    ) {
      return false;
    }
    if (isTextEditingTarget(target, document) || isTextEditingTarget(document.activeElement, document)) {
      return false;
    }

    const key = event.key.toLowerCase();
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && key === 'c') {
      if (!cellRange) return false;
      const model = getActiveGridTableModel();
      if (!model) return false;
      event.preventDefault();
      event.stopPropagation();
      void copySelectedRange();
      return true;
    }

    if (
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey &&
      (event.key === 'Delete' || event.key === 'Backspace')
    ) {
      if (!cellRange) return false;
      const model = getActiveGridTableModel();
      if (!model) return false;
      event.preventDefault();
      event.stopPropagation();
      void clearSelectedRange();
      return true;
    }

    if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key === 'Escape') {
      if (!cellRange) return false;
      const table = container.querySelector<HTMLTableElement>('table.polaris-dados-grid');
      if (!table) return false;
      cellRange = null;
      syncGridRangeAttributes(table);
      event.preventDefault();
      event.stopPropagation();
      return true;
    }

    return false;
  };

  const openLinkedRowFromTitle = (event: KeyboardEvent): boolean => {
    if (
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.key !== 'Enter' ||
      !event.altKey ||
      event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.getModifierState('AltGraph') ||
      !openPage ||
      !view ||
      disposed ||
      signal.aborted ||
      busy ||
      draft ||
      viewDraft ||
      pendingFlush ||
      viewPendingFlush ||
      viewBusy ||
      viewMutationInFlight
    ) {
      return false;
    }

    const target = event.target;
    if (!(target instanceof document.defaultView!.HTMLTableCellElement)) return false;
    if (
      document.activeElement !== target ||
      !element.contains(target) ||
      !target.matches('td[data-row-title="true"]')
    )
      return false;
    const table = target.closest<HTMLTableElement>('table.polaris-dados-grid');
    const row = target.closest<HTMLTableRowElement>('tr[data-row-id]');
    if (
      !table ||
      !container.contains(table) ||
      !row ||
      row.closest('table') !== table ||
      !row.closest('tbody')
    )
      return false;
    const rowId = row.dataset.rowId;
    if (!rowId || !row.contains(target)) return false;

    let latestView: LinkedViewSnapshot;
    let latestData: DataApiSnapshot;
    try {
      latestView = view.snapshot();
      latestData = data.snapshot(databaseId);
    } catch {
      return false;
    }
    if (
      latestView.status !== 'ready' ||
      latestView.sourceDatabaseId !== databaseId ||
      latestView.sourceStatus.status !== 'available' ||
      latestData.status !== 'ready' ||
      latestData.databaseId !== databaseId
    ) {
      return false;
    }
    const projection = linkedProjection(latestData, latestView.config);
    if (!projection.rows.some((candidate) => candidate.id === rowId)) return false;
    if (![...table.querySelectorAll<HTMLTableRowElement>('tbody tr')].some((candidate) => candidate === row))
      return false;

    try {
      openPage(rowId);
    } catch {
      return false;
    }
    event.preventDefault();
    return true;
  };

  const toggleCellExpand = (rowId: string, columnId: string, returnFocusKey: string | null) => {
    const key = cellExpandKey(rowId, columnId);
    if (expandedCells.has(key)) expandedCells.delete(key);
    else expandedCells.add(key);
    render(false, returnFocusKey);
  };

  const toggleLinkedCellFromKeyboard = (event: KeyboardEvent): boolean => {
    if (
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.key !== 'Enter' ||
      !event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      viewPanelOpen ||
      viewDraft ||
      draft
    ) {
      return false;
    }
    const target = event.target;
    if (!(target instanceof document.defaultView!.HTMLElement) || document.activeElement !== target) {
      return false;
    }
    if (!element.contains(target) || isTextEditingTarget(target, document)) return false;
    const excluded = target.closest<HTMLElement>(
      'input, textarea, select, [contenteditable="true"], [data-view-settings], [data-view-toolbar], [data-col-menu], [role="dialog"], [role="menu"], [role="separator"], thead, button:not([data-action="edit"]):not([data-action="toggle-expand"]), summary',
    );
    if (excluded && element.contains(excluded)) return false;
    const table = target.closest<HTMLTableElement>('table.polaris-dados-grid');
    const cell = target.closest<HTMLTableCellElement>('td[data-col-id]');
    const row = cell?.closest<HTMLTableRowElement>('tr[data-row-id]');
    if (!table || !container.contains(table) || !cell || !row || !row.closest('tbody')) return false;
    const rowId = row.dataset.rowId;
    const colId = cell.dataset.colId;
    if (!rowId || !colId) return false;
    event.preventDefault();
    event.stopPropagation();
    const returnKey = target.getAttribute('data-focus-key') ?? cell.getAttribute('data-focus-key');
    toggleCellExpand(rowId, colId, returnKey);
    return true;
  };

  const onRootKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && gridFill) {
      event.preventDefault();
      event.stopPropagation();
      cancelGridFill();
      return;
    }
    if (openLinkedRowFromTitle(event)) return;
    if (toggleLinkedCellFromKeyboard(event)) return;
    if (handleRangeShiftArrow(event)) return;
    if (handleRangeKeyAction(event)) return;
    if (navigateGridArrow(event)) return;
    if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z') return;
    const activeElement = document.activeElement;
    if (isTextEditingTarget(activeElement, document) || isTextEditingTarget(event.target, document)) {
      // Preserve the input's native text undo and keep the host shortcut from handling this event.
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    dispatchContextualHistory(event.shiftKey ? 'redo' : 'undo');
  };

  const dispatchContextualHistory = (direction: 'undo' | 'redo') => {
    const linkedView = currentViewSnapshot?.status === 'ready'
      ? {
          pageId: currentViewSnapshot.pageId,
          viewId: currentViewSnapshot.viewId,
          sourceDatabaseId: currentViewSnapshot.sourceDatabaseId,
        }
      : undefined;
    const owner = contextualHistoryOwner({ databaseId, ...(linkedView ? { linkedView } : {}) }, direction);
    if (owner === 'data') void applyHistory(direction);
    else if (owner === 'view') void applyViewHistory(direction);
    else if (owner === 'page') stepProperties(direction, { kind: 'database', databaseId });
  };

  const onRootCopy = (event: ClipboardEvent) => {
    if (viewPanelOpen || viewDraft || draft || !cellRange) return;
    const active = document.activeElement;
    if (isTextEditingTarget(active, document) || isTextEditingTarget(event.target, document)) return;
    void copySelectedRange(event);
  };

  const onRootPaste = (event: ClipboardEvent) => {
    if (viewPanelOpen || viewDraft || draft || !cellRange) return;
    void pasteSelectedRange(event);
  };

  const onUserInteraction = () => {
    restoreDraftFocusPending = false;
  };

  const onAbort = () => cleanup();
  const unregisterUndoHistoryContext = registerUndoHistoryContext(element, (direction) => {
    dispatchContextualHistory(direction);
  });
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    closeActiveRichModal();
    cancelTextFocusReturnIntent();
    pointerGesture = null;
    gridFill = null;
    dragAnchor = null;
    isDraggingRange = false;
    unsubscribeData();
    unsubscribeView();
    unsubscribeFiles();
    unsubscribeFormulaDatabaseChanges();
    element.removeEventListener('keydown', onRootKeyDown);
    element.removeEventListener('copy', onRootCopy);
    element.removeEventListener('paste', onRootPaste);
    element.removeEventListener('pointerdown', onUserInteraction, true);
    element.removeEventListener('focusin', onUserInteraction, true);
    element.removeEventListener('keydown', onUserInteraction, true);
    document.removeEventListener('pointerdown', onDocumentPointerDown, true);
    document.removeEventListener('pointermove', onDocumentPointerMove, true);
    document.removeEventListener('pointerup', onDocumentPointerUp, true);
    document.removeEventListener('pointercancel', onDocumentPointerCancel, true);
    document.removeEventListener('click', onDocumentClick, true);
    signal.removeEventListener('abort', onAbort);
    unregisterUndoHistoryContext();
    container.replaceChildren();
    element.replaceChildren();
    for (const [name, previous] of previousAttributes) {
      if (previous === null) element.removeAttribute(name);
      else element.setAttribute(name, previous);
    }
  };

  element.addEventListener('keydown', onRootKeyDown);
  element.addEventListener('copy', onRootCopy);
  element.addEventListener('paste', onRootPaste);
  element.addEventListener('pointerdown', onUserInteraction, true);
  element.addEventListener('focusin', onUserInteraction, true);
  element.addEventListener('keydown', onUserInteraction, true);
  document.addEventListener('pointerdown', onDocumentPointerDown, true);
  document.addEventListener('pointermove', onDocumentPointerMove, true);
  document.addEventListener('pointerup', onDocumentPointerUp, true);
  document.addEventListener('pointercancel', onDocumentPointerCancel, true);
  document.addEventListener('click', onDocumentClick, true);
  signal.addEventListener('abort', onAbort, { once: true });
  if (unsupportedViewApi) render();
  else {
    try {
      const unsubscribe = data.subscribe(databaseId, snapshotUpdated);
      if (disposed || signal.aborted) unsubscribe();
      else unsubscribeData = unsubscribe;
    } catch (error) {
      notice = {
        kind: 'error',
        message: messages.noDatabase,
        detail: error instanceof Error ? error.message : String(error),
      };
      render();
    }
    if (view) {
      try {
        const unsubscribe = view.subscribe(viewSnapshotUpdated);
        if (disposed || signal.aborted) unsubscribe();
        else unsubscribeView = unsubscribe;
      } catch (error) {
        notice = {
          kind: 'error',
          message: messages.noDatabase,
          detail: error instanceof Error ? error.message : String(error),
        };
        render();
      }
    }
    if (vaultFiles.subscribeVaultFiles) {
      try {
        const unsubscribe = vaultFiles.subscribeVaultFiles(() => {
          if (disposed || signal.aborted || currentSnapshot?.status !== 'ready') return;
          if (view) refreshLinkedTable();
          else if (!updateGridInPlace(currentSnapshot)) render(false);
        });
        if (disposed || signal.aborted) unsubscribe();
        else unsubscribeFiles = unsubscribe;
      } catch {
        // Ignore file-subscription errors in detached test mounts.
      }
    }
    if (subscribeFormulaDatabaseChanges) {
      try {
        const unsubscribe = subscribeFormulaDatabaseChanges(onFormulaDatabaseChange);
        if (disposed || signal.aborted) unsubscribe();
        else unsubscribeFormulaDatabaseChanges = unsubscribe;
      } catch {
        // A first-party dependency listener cannot take down the mounted database surface.
      }
    }
  }
  if (signal.aborted) cleanup();
  return cleanup;
}

export function parseFiniteNumber(
  rawValue: string,
): { readonly ok: true; readonly value: number } | { readonly ok: false } {
  return parseDecimalNumberInput(rawValue);
}

function propFormatSignature(property: ProviderProperty): string {
  return JSON.stringify([
    property.display ?? '',
    property.currency ?? '',
    property.precision ?? null,
    property.locale ?? '',
    property.negativeStyle ?? '',
    property.min ?? null,
    property.max ?? null,
    property.step ?? null,
    property.timezone ?? '',
    property.durationUnit ?? '',
  ]);
}

function focusKey(action: string, rowId: string, propertyId: string): string {
  return `${action}:${rowId}:${propertyId}`;
}

function gridCellFocusKey(rowId: string, columnKey: string): string {
  return focusKey('grid-cell', rowId, columnKey);
}

function normalizeTextAreaValue(value: string): string {
  return value.replace(/\r\n?/g, '\n');
}

function isTextEditingTarget(target: EventTarget | null, document: Document): boolean {
  const view = document.defaultView;
  if (!view || !(target instanceof view.HTMLElement)) return false;
  if (target instanceof view.HTMLTextAreaElement) return true;
  if (target instanceof view.HTMLInputElement) {
    return ['text', 'number', 'search', 'email', 'url', 'tel', 'password', 'date', 'datetime-local'].includes(
      target.type,
    );
  }
  let ancestor: HTMLElement | null = target;
  while (ancestor) {
    const value = ancestor.getAttribute('contenteditable');
    if (value !== null) {
      switch (value.toLowerCase()) {
        case '':
        case 'true':
        case 'plaintext-only':
          return true;
        case 'false':
          return false;
      }
    }
    ancestor = ancestor.parentElement;
  }
  if (target.isContentEditable) return true;
  return false;
}
