import {
  ArrowDown,
  ArrowDownAZ,
  ArrowDownUp,
  ArrowUp,
  ArrowUpAZ,
  Calendar,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ClipboardList,
  Columns3,
  Download,
  Eye,
  EyeOff,
  Filter,
  GalleryVerticalEnd,
  GanttChart,
  GripVertical,
  GitFork,
  LayoutDashboard,
  LayoutList,
  Maximize2,
  Plus,
  Play,
  Search,
  Settings2,
  SlidersHorizontal,
  Table2,
  Trash2,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { dateKey } from '../../../core/daily';
import { databaseHasSequenceDefaults } from '../../../core/commands';
import { conditionalFormatCssStyle, resolveConditionalFormatForCell, resolveConditionalFormatForRow } from '../../../core/conditionalFormatEvaluation';
import { dateTimeCalendarDay, isValidCivilDate, parseDateTimeInput } from '../../../core/dateTimeDuration';
import {
  formatCivilDate,
  formatDuration,
  formatTimestampDisplay,
} from '../../../core/dateTimeDuration';
import { inspectDatabaseDependencies } from '../../../core/databaseDependencies';
import type { DatabaseDependencyMap } from '../../../core/databaseDependencies';
import {
  databaseRowLabel,
  filterOpsFor,
  formatFormulaResultValue,
  formatValue,
  formulaResult,
  arrangeGroups,
  groupKey,
  groupRows,
  moveGroup,
  propType,
  rowsOf,
  TITLE_PROP,
  titleColumnLabel,
  moveKey,
  viewColumns,
  VIEW_LABELS,
  visibleRows,
  newView,
  valueOf,
  matchesFilter,
  viewFrozenColumnCount,
  withViewColumnOrder,
  withViewFrozenColumnCount,
  withViewHiddenColumns,
} from '../../../core/database';
import {
  footerCalculationForView,
  summarizeFooterCalculation,
} from '../../../core/footerCalculations';
import type { FooterCalculationResult } from '../../../core/footerCalculations';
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
} from '../../../core/cellRange';
import { planGridFill, validateGridFillRelationTargets } from '../../../core/gridFill';
import type { GridFillColumn, GridFillMode, GridFillPlan, GridFillResult, GridFillRow } from '../../../core/gridFill';
import { sameValue } from '../../../core/vault/pageFile';
import { childrenOf, isEffectivelyTrashed } from '../../../core/tree';
import { planCurrencyDistribution, MAX_CURRENCY_DISTRIBUTION_ROWS } from '../../../core/tableActionDistribution';
import type { CurrencyDistributionPlan } from '../../../core/tableActionDistribution';
import {
  currencyCodeForProperty,
  currencyNumberPrecision,
  isCurrencyNumberProperty,
} from '../../../core/tableActionSchema';
import {
  createRowClipboardPayload,
  serializeRowClipboard,
} from '../../../core/rowClipboard';
import {
  observeRowOperation,
  planDuplicateRows,
  planReorderRows,
  planTrashRows,
  planUndoRowOperation,
  rowOrderAfterMove,
  rowOrderMutationIds,
} from '../../../core/rowOperations';
import type { RowOperationPlan, RowPlacement } from '../../../core/rowOperations';
import {
  planGridClipboardPaste,
  serializeGridClipboard,
} from '../../../core/gridClipboard';
import type { GridClipboardCell, GridPasteColumn } from '../../../core/gridClipboard';
import {
  getSession,
  getState,
  getWorkspaceSessionGeneration,
  isCurrentWorkspaceSession,
  confirmRecoverableRowMove,
  contextualHistoryOwner,
  run,
  runReciprocalRowCommands,
  stepDatabaseViewHistory,
  runRowCommands,
  stepProperties,
  useWorkspace,
} from '../../workspace';
import { displayTitle, isCalculatedProperty, VIEW_TYPES } from '../../../core/model';
import { formatFormulaPropNumber, formatPropNumber } from '../../../core/numberFormatting';
import { unclaimedKeys } from '../../../core/properties';
import { resolveLinkTarget } from '../../../core/search';
import { MAX_COLUMN_WIDTH, MIN_COLUMN_WIDTH } from '../../../core/migrations';
import type {
  DocNode,
  DatabaseActionDef,
  DatabaseDef,
  FooterCalculation,
  FilterOp,
  PageId,
  PageMeta,
  PropDef,
  PropValue,
  ViewDef,
  ViewType,
  WorkspaceState,
} from '../../../core/model';
import { fileUrl } from '../../platform/attachments';
import { readGridClipboardEvent, writeGridClipboard } from '../../dados/gridClipboard';
import { newId, pickFiles, saveFile } from '../../platform/files';
import { copyText } from '../../platform/desktop';
import { rowCreationUndoAction } from '../../operations';
import { eventsToIcs, parseIcs } from '../../../core/ics';
import { confirmAction, toast } from '../../ui';
import { openPage } from '../../router';
import {
  CELL_EDIT_START_EVENT,
  cellEditStartKey,
  isImeComposingEvent,
  numberEditStartKey,
} from '../../dados/cellEditing';
import { ownsUndo, registerUndoHistoryContext } from '../../editor/commits';
import { usePreferences } from '../../platform/preferences';
import { Menu } from '../Menu';
import { Popover } from '../Popover';
import { Switch } from '../primitives';
import { Emoji } from '../Emoji';
import { PageIcon } from '../Sidebar';
import {
  addColumnsFromPages,
  createRowAsync,
  insertPropertyAt,
  insertRelationPropertyAt,
  setDisplayProperty,
  setTitleLabel,
  setValue,
  setValues,
  titleLabelConflicts,
  updateDatabase,
  updateView,
} from './data';
import { BulkEditBar, toggleRowSelection } from './BulkEdit';
import { RowMovePreviewDialog } from './RowMovePreviewDialog';
import { Grouped, Limited } from './Grouped';
import { AutomationsPanel } from './AutomationsPanel';
import { ConditionalFormatsPanel } from './ConditionalFormatsPanel';
import { DashboardView } from './DashboardView';
import { FormView } from './FormView';
import { TimelineView } from './TimelineView';
import {
  Chip,
  DraftInput,
  NewProperty,
  PropertyCreationForm,
  PropertyDisplay,
  PropertyInput,
} from './PropertyValue';
import { ColumnDescription, ColumnFilterControl, PropertySettings } from './PropertySettings';
import { FooterCalculationSettings, footerCalculationLabel } from './FooterCalculationSettings';
import { dateLocale, t, tp, useTranslation } from '../../i18n';
import { filterLabel, propLabel, viewLabel, viewName } from '../../i18n/labels';

const VIEW_ICONS: Record<ViewType, LucideIcon> = {
  table: Table2,
  board: Columns3,
  calendar: Calendar,
  list: LayoutList,
  gallery: GalleryVerticalEnd,
  dashboard: LayoutDashboard,
  timeline: GanttChart,
  form: ClipboardList,
};

const viewKey = (id: PageId) => `morrow.view.${id}`;
const EMPTY_RENDERED_ROW_IDS: PageId[] = [];
const EMPTY_PROTECTED_ROW_IDS: ReadonlySet<PageId> = new Set();

interface RowReorderTarget {
  anchorRowId: PageId;
  placement: RowPlacement;
}

interface RowReorderDrag {
  pointerId: number;
  captureTarget: HTMLButtonElement;
  startX: number;
  startY: number;
  handleRowId: PageId;
  sourceIds: PageId[];
  visibleRowIds: PageId[];
  viewId: string;
  viewSnapshot: string;
  session: ReturnType<typeof getSession>;
  generation: number;
  baseState: WorkspaceState;
  started: boolean;
  target: RowReorderTarget | null;
}

interface RowReorderContext {
  pageId: PageId;
  viewId: string;
  view: ViewDef | null;
  viewSnapshot: string;
  selectedIds: ReadonlySet<PageId>;
  enabled: boolean;
  blockedRowIds: ReadonlySet<PageId>;
}

interface RowReorderActions {
  canReorder: (
    visibleIds: readonly PageId[],
    displayedView: ViewDef | null,
    currentState?: WorkspaceState,
  ) => boolean;
  prepare: (rowIds: readonly PageId[]) => {
    session: ReturnType<typeof getSession>;
    generation: number;
    state: WorkspaceState;
  } | null;
  apply: (
    plan: RowOperationPlan,
    session: ReturnType<typeof getSession>,
    generation: number,
    sourceIds: readonly PageId[],
    successMessage: string,
    afterApply?: () => void,
  ) => boolean;
  permission: (
    session: ReturnType<typeof getSession>,
    generation: number,
    rowIds: readonly PageId[],
  ) => string | null;
  focus: (rowId: PageId) => void;
}

function rowReorderSourceIds(
  handleRowId: PageId,
  visibleRowIds: readonly PageId[],
  selectedIds: ReadonlySet<PageId>,
): PageId[] {
  if (!selectedIds.has(handleRowId)) return [handleRowId];
  return visibleRowIds.filter((id) => selectedIds.has(id));
}

function sameRowIds(left: readonly PageId[], right: readonly PageId[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function rowIdsFromTableRoot(
  tableRootRef: { current: HTMLElement | null },
  context: RowReorderContext,
): PageId[] {
  const table = Array.from(tableRootRef.current?.querySelectorAll<HTMLTableElement>('table.db-table') ?? [])
    .find((candidate) =>
      candidate.dataset.databaseId === context.pageId && candidate.dataset.viewId === context.viewId,
    );
  return Array.from(table?.querySelectorAll<HTMLTableRowElement>('tbody tr[data-row-id]') ?? [])
    .map((row) => row.dataset.rowId)
    .filter((id): id is PageId => !!id);
}

function rowOperationTime(): number {
  return Date.now();
}

function protectedRowIds(session: ReturnType<typeof getSession>): Set<PageId> {
  return new Set([...session.unreadable, ...session.protectedReasons.keys()]);
}

function rowActionProblem(
  editable: boolean,
  session: ReturnType<typeof getSession>,
  generation: number,
  databaseId: PageId,
  rowIds: readonly PageId[],
  allowMutationFence = false,
): string | null {
  if (!editable) return t('database.rowActionUnavailable');
  if (!isCurrentWorkspaceSession(session, generation) || session.isClosed)
    return t('database.rowActionUnavailable');
  if (session.isMutationFenced && !allowMutationFence) return t('database.rowActionUnavailable');
  if (session.saveStatus.errorCode === 'save-conflict')
    return session.saveStatus.error ?? t('database.rowSaveConflict');

  const state = session.getState();
  const database = state.pages[databaseId];
  if (
    !database || database.kind !== 'database' || !database.database || database.encrypted ||
    isEffectivelyTrashed(state.pages, databaseId)
  ) return t('database.rowActionUnavailable');
  if (session.unreadable.has(databaseId) || session.protectedReasons.has(databaseId))
    return session.protectedReasons.get(databaseId) ?? t('database.rowProtected');

  for (const id of rowIds) {
    const row = state.pages[id];
    if (!row || row.parentId !== databaseId || isEffectivelyTrashed(state.pages, id))
      return t('database.rowActionUnavailable');
    if (row.encrypted || session.unreadable.has(id) || session.protectedReasons.has(id))
      return session.protectedReasons.get(id) ?? t('database.rowProtected');
  }
  return null;
}

function canReorderRowsWithView(
  databaseId: PageId,
  visibleIds: readonly PageId[],
  displayedView: ViewDef | null,
  currentState: WorkspaceState,
): boolean {
  const siblings = childrenOf(currentState.pages, databaseId).map((row) => row.id);
  return (
    displayedView?.type === 'table' &&
    displayedView.sorts.length === 0 &&
    displayedView.filters.length === 0 &&
    displayedView.groupBy === null &&
    !displayedView.search?.trim() &&
    visibleIds.length === siblings.length &&
    visibleIds.every((id, index) => id === siblings[index])
  );
}

function releaseRowReorderPointerCapture(drag: RowReorderDrag): void {
  try {
    if (drag.captureTarget.hasPointerCapture(drag.pointerId))
      drag.captureTarget.releasePointerCapture(drag.pointerId);
  } catch {
    // Pointer capture is best effort and may already have been released by the browser.
  }
}
function useRowReorderDragEffect({
  pageId,
  drag,
  setDrag,
  dragRef,
  contextRef,
  actionsRef,
  tableRootRef,
}: {
  pageId: PageId;
  drag: RowReorderDrag | null;
  setDrag: (next: RowReorderDrag | null) => void;
  dragRef: { current: RowReorderDrag | null };
  contextRef: { current: RowReorderContext | null };
  actionsRef: { current: RowReorderActions | null };
  tableRootRef: { current: HTMLElement | null };
}): void {
  useEffect(() => {
    if (!drag) return;
    const initialPointerId = drag.pointerId;
    const update = (next: RowReorderDrag | null) => {
      dragRef.current = next;
      setDrag(next);
    };
    const cancel = (message?: string) => {
      const active = dragRef.current;
      if (active?.pointerId !== initialPointerId) return;
      update(null);
      releaseRowReorderPointerCapture(active);
      if (message) toast(message, { tone: 'error' });
    };
    const current = (active: RowReorderDrag) => {
      const context = contextRef.current;
      const actions = actionsRef.current;
      if (
        !context || !actions || !context.enabled || !context.view ||
        context.pageId !== pageId || context.viewId !== active.viewId ||
        context.viewSnapshot !== active.viewSnapshot ||
        getWorkspaceSessionGeneration() !== active.generation ||
        !isCurrentWorkspaceSession(active.session, active.generation) || active.session.isClosed
      ) return null;
      let currentState: WorkspaceState;
      try {
        currentState = active.session.getState();
      } catch {
        return null;
      }
      if (!currentState.pages[context.pageId] || currentState !== active.baseState) return null;
      const visibleIds = rowIdsFromTableRoot(tableRootRef, context);
      if (
        !sameRowIds(visibleIds, active.visibleRowIds) ||
        !actions.canReorder(visibleIds, context.view, currentState) ||
        !sameRowIds(rowReorderSourceIds(active.handleRowId, visibleIds, context.selectedIds), active.sourceIds) ||
        active.sourceIds.some((id) => context.blockedRowIds.has(id)) ||
        actions.permission(active.session, active.generation, active.sourceIds)
      ) return null;
      return { context, actions, visibleIds, currentState };
    };
    const targetAt = (event: PointerEvent, active: RowReorderDrag): RowReorderTarget | null => {
      const checked = current(active);
      if (!checked) return null;
      const table = Array.from(tableRootRef.current?.querySelectorAll<HTMLTableElement>('table.db-table') ?? [])
        .find((candidate) =>
          candidate.dataset.databaseId === checked.context.pageId && candidate.dataset.viewId === checked.context.viewId,
        );
      if (!table) return null;
      const point = typeof document.elementFromPoint === 'function'
        ? document.elementFromPoint(event.clientX, event.clientY)
        : null;
      const eventTarget = event.target instanceof Element ? event.target : null;
      const row = point?.closest<HTMLTableRowElement>('tbody tr[data-row-id]') ??
        eventTarget?.closest<HTMLTableRowElement>('tbody tr[data-row-id]') ?? null;
      if (!row || row.closest('table') !== table) return null;
      const anchorRowId = row.dataset.rowId;
      if (
        !anchorRowId || !checked.visibleIds.includes(anchorRowId) ||
        active.sourceIds.includes(anchorRowId) || checked.context.blockedRowIds.has(anchorRowId)
      ) return null;
      const rect = row.getBoundingClientRect();
      const placement: RowPlacement = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
      const desiredIds = rowOrderAfterMove(checked.visibleIds, active.sourceIds, anchorRowId, placement);
      if (!desiredIds) return null;
      const changedIds = rowOrderMutationIds(checked.visibleIds, desiredIds, checked.currentState.pages);
      if (!changedIds.length) return null;
      const unsafeRow = changedIds.some((id) => {
        const row = checked.currentState.pages[id];
        return (
          checked.context.blockedRowIds.has(id) || !row || row.encrypted ||
          active.session.unreadable.has(id) || active.session.protectedReasons.has(id) ||
          row.kind === 'database' || Boolean(row.database)
        );
      });
      return unsafeRow ? null : { anchorRowId, placement };
    };
    const onPointerMove = (event: PointerEvent) => {
      const active = dragRef.current;
      if (!active || event.pointerId !== active.pointerId) return;
      if (event.buttons === 0 && event.pointerType !== 'touch') {
        cancel();
        return;
      }
      if (!active.started && Math.hypot(event.clientX - active.startX, event.clientY - active.startY) < 5) return;
      if (!current(active)) {
        cancel(t('database.rowActionStale'));
        return;
      }
      const target = targetAt(event, active);
      if (
        active.started && active.target?.anchorRowId === target?.anchorRowId &&
        active.target?.placement === target?.placement
      ) return;
      update({ ...active, started: true, target });
    };
    const onPointerUp = (event: PointerEvent) => {
      const active = dragRef.current;
      if (!active || event.pointerId !== active.pointerId) return;
      if (!active.started && Math.hypot(event.clientX - active.startX, event.clientY - active.startY) < 5) {
        cancel();
        return;
      }
      const checked = current(active);
      if (!checked) {
        cancel(t('database.rowActionStale'));
        return;
      }
      const target = targetAt(event, active);
      if (!target) {
        cancel();
        return;
      }
      const prepared = checked.actions.prepare(active.sourceIds);
      if (!prepared) {
        cancel();
        return;
      }
      const visibleIds = rowIdsFromTableRoot(tableRootRef, checked.context);
      const latestContext = contextRef.current;
      if (
        !latestContext || !latestContext.view || latestContext.viewId !== active.viewId ||
        latestContext.viewSnapshot !== active.viewSnapshot ||
        prepared.session !== active.session || prepared.generation !== active.generation ||
        prepared.state !== active.baseState || prepared.session.getState() !== active.baseState ||
        !isCurrentWorkspaceSession(prepared.session, prepared.generation) ||
        !sameRowIds(visibleIds, active.visibleRowIds) ||
        !checked.actions.canReorder(visibleIds, latestContext.view, prepared.state) ||
        !sameRowIds(rowReorderSourceIds(active.handleRowId, visibleIds, latestContext.selectedIds), active.sourceIds)
      ) {
        cancel(t('database.rowActionStale'));
        return;
      }
      const plan = planReorderRows(
        prepared.state,
        latestContext.pageId,
        active.sourceIds,
        target.anchorRowId,
        target.placement,
        visibleIds,
        latestContext.view,
        protectedRowIds(prepared.session),
      );
      if (!plan.ok) {
        cancel(plan.error);
        return;
      }
      cancel();
      checked.actions.apply(
        plan.value,
        prepared.session,
        prepared.generation,
        active.sourceIds,
        t('database.rowsMoved'),
        () => checked.actions.focus(active.sourceIds[0]!),
      );
    };
    const onPointerCancel = (event: PointerEvent) => {
      if (event.pointerId === initialPointerId) cancel();
    };
    const onLostPointerCapture = (event: PointerEvent) => {
      if (event.pointerId === initialPointerId) cancel();
    };
    const onPointerDown = () => cancel();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    const onBlur = () => cancel();
    document.addEventListener('pointermove', onPointerMove, true);
    document.addEventListener('pointerup', onPointerUp, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('pointercancel', onPointerCancel, true);
    document.addEventListener('lostpointercapture', onLostPointerCapture, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('pointermove', onPointerMove, true);
      document.removeEventListener('pointerup', onPointerUp, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('pointercancel', onPointerCancel, true);
      document.removeEventListener('lostpointercapture', onLostPointerCapture, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [drag, dragRef, setDrag, contextRef, actionsRef, tableRootRef, pageId]);
  useEffect(() => () => {
    const active = dragRef.current;
    if (!active) return;
    dragRef.current = null;
    releaseRowReorderPointerCapture(active);
  }, [dragRef]);
}

interface PendingTableActionAttempt {
  rowId: PageId;
  actionSnapshot: string;
  rowSnapshot: string;
  undo: ReturnType<typeof rowCreationUndoAction>;
}

interface PendingCurrencyDistributionAttempt {
  actionSnapshot: string;
  sourceSnapshot: string;
  schemaSnapshot: string;
  distribution: CurrencyDistributionPlan;
  observed: RowOperationPlan;
  rowSnapshots: Record<PageId, string | null>;
  undoPending: boolean;
  undo: { label: string; run: () => void | Promise<void> };
}

// Retry identity lives only in this session. A process crash between writes is not an atomic transaction.
const pendingTableActionAttempts = new WeakMap<ReturnType<typeof getSession>, Map<string, PendingTableActionAttempt>>();
const pendingCurrencyDistributionAttempts = new WeakMap<
  ReturnType<typeof getSession>,
  Map<string, PendingCurrencyDistributionAttempt>
>();
const activeTableActionRuns = new WeakMap<ReturnType<typeof getSession>, Set<string>>();

function dispatchDatabaseHistory(databaseId: PageId, viewId: string, direction: 'undo' | 'redo'): void {
  const owner = contextualHistoryOwner({ databaseId, databaseViewId: viewId }, direction);
  if (owner === 'view') {
    stepDatabaseViewHistory(direction, { databaseId, viewId });
    return;
  }
  if (owner === 'page') {
    stepProperties(direction, { kind: 'database', databaseId });
    return;
  }
  if (owner !== 'data') return;

  const session = getSession();
  const generation = getWorkspaceSessionGeneration();
  const result = session.pilotDataHistoryChange({
    databaseId,
    direction,
    expectedRevision: session.pilotDataRevision(databaseId),
  });
  if (!result.ok) {
    toast(result.message, { tone: 'error' });
    return;
  }
  if (result.status === 'no-op') return;
  void session.flush().then((saved) => {
    if (saved || !isCurrentWorkspaceSession(session, generation)) return;
    toast(session.saveStatus.error ?? t('database.rowSaveConflict'), { tone: 'error' });
  });
}

function tableActionAttemptKey(databaseId: PageId, actionId: string, sourceRowId: PageId): string {
  return `${databaseId}\0${actionId}\0${sourceRowId}`;
}

function tableActionAttemptsFor(session: ReturnType<typeof getSession>): Map<string, PendingTableActionAttempt> {
  let attempts = pendingTableActionAttempts.get(session);
  if (!attempts) {
    attempts = new Map();
    pendingTableActionAttempts.set(session, attempts);
  }
  return attempts;
}

function currencyDistributionAttemptsFor(
  session: ReturnType<typeof getSession>,
): Map<string, PendingCurrencyDistributionAttempt> {
  let attempts = pendingCurrencyDistributionAttempts.get(session);
  if (!attempts) {
    attempts = new Map();
    pendingCurrencyDistributionAttempts.set(session, attempts);
  }
  return attempts;
}

function activeTableActionKeysFor(session: ReturnType<typeof getSession>): Set<string> {
  let active = activeTableActionRuns.get(session);
  if (!active) {
    active = new Set();
    activeTableActionRuns.set(session, active);
  }
  return active;
}

function tableActionPageSnapshot(session: ReturnType<typeof getSession>, id: PageId): string | null {
  const state = session.getState();
  const page = state.pages[id];
  if (!page) return null;
  const { lastOpenedAt: _lastOpenedAt, ...stablePage } = page;
  return JSON.stringify({ page: stablePage, doc: state.docs[id] }) ?? null;
}

function formatCurrencyDistributionAmount(value: number, property: PropDef): string {
  return formatPropNumber(value, { ...property, display: 'currency', precision: 2 }, dateLocale());
}

function currencyDistributionSchemaSnapshot(database: DatabaseDef | null | undefined): string {
  return JSON.stringify({
    properties: database?.properties ?? [],
    automations: database?.automations ?? [],
  });
}

function reconcileCurrencyDistributionRows(
  attempt: PendingCurrencyDistributionAttempt,
  session: ReturnType<typeof getSession>,
): boolean {
  const state = session.getState();
  for (const id of attempt.observed.rowIds) {
    const snapshot = tableActionPageSnapshot(session, id);
    if (snapshot === attempt.rowSnapshots[id]) continue;
    const record = attempt.observed.records.find((candidate) => candidate.id === id);
    const page = state.pages[id];
    if (!record?.after || !page) return false;
    const withoutLifecycleFields = (value: PageMeta) => {
      const {
        lastOpenedAt: _lastOpenedAt,
        order: _order,
        parentId: _parentId,
        trashedAt: _trashedAt,
        updatedAt: _updatedAt,
        ...stablePage
      } = value;
      return stablePage;
    };
    if (
      JSON.stringify(withoutLifecycleFields(record.after)) !== JSON.stringify(withoutLifecycleFields(page)) ||
      JSON.stringify(record.afterDoc ?? null) !== JSON.stringify(state.docs[id] ?? null)
    ) return false;
    attempt.rowSnapshots[id] = snapshot;
  }
  return true;
}

function rowUndoProblem(
  editable: boolean,
  session: ReturnType<typeof getSession>,
  generation: number,
  plan: RowOperationPlan,
): string | null {
  const ownerProblem = rowActionProblem(editable, session, generation, plan.databaseId, []);
  if (ownerProblem) return ownerProblem;
  const state = session.getState();
  for (const record of plan.records) {
    const page = state.pages[record.id];
    if (page?.encrypted || session.unreadable.has(record.id) || session.protectedReasons.has(record.id))
      return session.protectedReasons.get(record.id) ?? t('database.rowProtected');
  }
  return null;
}

function readViewChoice(id: PageId): string | null {
  try {
    return localStorage.getItem(viewKey(id));
  } catch {
    return null;
  }
}

export function DatabaseView({
  page,
  editable,
  onlyView = null,
}: {
  page: PageMeta;
  editable: boolean;
  // one view shown alone, without the tabs for the others, as a database embedded with #view does
  onlyView?: string | null;
}) {
  useTranslation();
  const state = useWorkspace();
  const editableRef = useRef(editable);
  useEffect(() => {
    editableRef.current = editable;
  }, [editable]);
  const database = useMemo(() => page.database ?? { properties: [], views: [] }, [page.database]);
  const [viewId, setViewId] = useState<string | null>(() => readViewChoice(page.id));
  const view =
    database.views.find((candidate) => candidate.id === (onlyView ?? viewId)) ?? database.views[0] ?? null;
  const formatRequestHandlerRef = useRef<((propId: string) => void) | null>(null);
  const [searchDraftByView, setSearchDraftByView] = useState<
    Record<string, { baseSearch: string; draft: string }>
  >({});
  const savedSearch = view?.search ?? '';
  const storedSearch = view ? searchDraftByView[view.id] : undefined;
  const searchDraft =
    view && storedSearch?.baseSearch === savedSearch ? storedSearch.draft : savedSearch;
  const searchView = useMemo(
    () => (view && (view.search ?? '') !== searchDraft ? { ...view, search: searchDraft } : view),
    [searchDraft, view],
  );
  const displayedViewRef = useRef<{ id: string; view: ViewDef | null }>({ id: view?.id ?? '', view: searchView });
  useEffect(() => {
    displayedViewRef.current = { id: view?.id ?? '', view: searchView };
  }, [searchView, view?.id]);
  const allRows = useMemo(() => rowsOf(state, page.id), [state, page.id]);
  const rows = useMemo(
    () => (searchView ? visibleRows(allRows, searchView, database) : allRows),
    [allRows, searchView, database],
  );
  const commitSearchDraft = (valueOverride?: string) => {
    if (!view) return;
    const nextValue = (valueOverride ?? searchDraft).slice(0, 500);
    if (!editable) return;
    setSearchDraftByView((current) => {
      const next = { ...current };
      delete next[view.id];
      return next;
    });
    if (nextValue === (view.search ?? '')) return;
    updateView(page.id, view.id, (current) => {
      const { search: _old, ...rest } = current;
      return nextValue.trim() ? { ...rest, search: nextValue } : rest;
    });
  };
  const cancelSearchDraft = () => {
    if (!view) return;
    setSearchDraftByView((current) => {
      const next = { ...current };
      delete next[view.id];
      return next;
    });
  };
  const clearViewFilters = () => {
    if (!view) return;
    setSearchDraftByView((current) => {
      const next = { ...current };
      delete next[view.id];
      return next;
    });
    if (!editable) return;
    if (view.filters.length === 0 && !(view.search ?? '').trim()) return;
    updateView(page.id, view.id, (current) => {
      const { search: _old, ...rest } = current;
      return { ...rest, filters: [] };
    });
  };
  const [tabMenu, setTabMenu] = useState<{ view: ViewDef; anchor: HTMLElement } | null>(null);
  const [movingView, setMovingView] = useState<string | null>(null);
  const [addMenu, setAddMenu] = useState<HTMLElement | null>(null);
  const selectionScope = `${page.id}:${view?.id ?? ''}`;
  const historyViewId = view?.id;
  const tableRootRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!historyViewId) return;
    const root = tableRootRef.current;
    if (!root) return;
    return registerUndoHistoryContext(root, (direction, target) => {
      if (
        target instanceof HTMLElement &&
        target.closest('.named-control-value, .named-control-history')
      ) {
        stepProperties(direction, { kind: 'database', databaseId: page.id });
        return;
      }
      dispatchDatabaseHistory(page.id, historyViewId, direction);
    });
  }, [page.id, historyViewId]);
  const rowReorderContextRef = useRef<RowReorderContext | null>(null);
  const rowReorderActionsRef = useRef<RowReorderActions | null>(null);
  const [rowReorderDrag, setRowReorderDrag] = useState<RowReorderDrag | null>(null);
  const rowReorderPreviewSourceIds = useMemo(
    () => new Set(rowReorderDrag?.sourceIds ?? []),
    [rowReorderDrag?.sourceIds],
  );
  const rowReorderDragRef = useRef<RowReorderDrag | null>(null);
  const [reportedRows, setReportedRows] = useState<{ scope: string; ids: PageId[] }>({ scope: '', ids: [] });
  const reportRenderedRows = useCallback((items: PageMeta[]) => {
    const ids = items.map((row) => row.id);
    setReportedRows((current) =>
      current.scope === selectionScope && current.ids.length === ids.length &&
      current.ids.every((id, index) => id === ids[index])
        ? current
        : { scope: selectionScope, ids },
    );
  }, [selectionScope]);
  const renderedRowIds = reportedRows.scope === selectionScope ? reportedRows.ids : EMPTY_RENDERED_ROW_IDS;
  const orderedRenderedRowIds = useMemo(() => [...new Set(renderedRowIds)], [renderedRowIds]);
  const currentRenderedRowIds = () => {
    const selector = `table.db-table[data-database-id="${page.id}"][data-view-id="${view?.id ?? ''}"] tbody tr[data-row-id]`;
    return Array.from(tableRootRef.current?.querySelectorAll<HTMLTableRowElement>(selector) ?? [])
      .map((row) => row.dataset.rowId)
      .filter((id): id is PageId => !!id);
  };
  const currentReorderRowIds = () => {
    const context = rowReorderContextRef.current;
    return context ? rowIdsFromTableRoot(tableRootRef, context) : [];
  };
  const hasRenderedRows = (ids: readonly PageId[]) => {
    const current = new Set(currentRenderedRowIds());
    return ids.every((id) => current.has(id));
  };
  const [selection, setSelection] = useState<{ scope: string; ids: Set<PageId> }>(() => ({
    scope: selectionScope,
    ids: new Set(),
  }));
  const [movePreview, setMovePreview] = useState<{
    session: ReturnType<typeof getSession>;
    generation: number;
    state: WorkspaceState;
    rowIds: PageId[];
  } | null>(null);
  const [focusRequest, setFocusRequest] = useState<{ rowId: PageId; token: number } | null>(null);
  const focusToken = useRef(0);
  const requestRowFocus = (rowId: PageId) => {
    focusToken.current += 1;
    setFocusRequest({ rowId, token: focusToken.current });
  };
  const selected = useMemo(
    () => (selection.scope === selectionScope ? selection.ids : new Set<PageId>()),
    [selection, selectionScope],
  );
  const lastSelectedRef = useRef<{ scope: string; id: PageId | null }>({ scope: selectionScope, id: null });

  const choose = (id: string) => {
    setViewId(id);
    try {
      localStorage.setItem(viewKey(page.id), id);
    } catch {
      // the choice is only remembered for convenience
    }
  };

  // a database always has at least one view
  useEffect(() => {
    if (editable && database.views.length === 0)
      updateDatabase(page.id, (current) => ({ ...current, views: [newView('table', current, newId)] }));
  }, [editable, database.views.length, page.id]);

  const rowsById = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);
  const selectedRows = useMemo(
    () =>
      view?.type === 'table' && editable
        ? orderedRenderedRowIds.flatMap((id) => {
            const row = rowsById.get(id);
            return row && selected.has(id) ? [row] : [];
          })
        : [],
    [view?.type, editable, orderedRenderedRowIds, rowsById, selected],
  );

  const visibleRowIds = renderedRowIds;
  let reorderSession: ReturnType<typeof getSession> | null = null;
  try {
    reorderSession = getSession();
  } catch {
    // the row margin stays unavailable until a workspace session is ready
  }
  const reorderGeneration = getWorkspaceSessionGeneration();
  const protectedIdsForReorder = reorderSession ? protectedRowIds(reorderSession) : EMPTY_PROTECTED_ROW_IDS;
  const blockedRowIdsForReorder = new Set<PageId>();
  for (const id of visibleRowIds) {
    const row = state.pages[id];
    if (
      !row || row.parentId !== page.id || row.encrypted || protectedIdsForReorder.has(id) ||
      isEffectivelyTrashed(state.pages, id) || row.kind === 'database' || row.database
    ) blockedRowIdsForReorder.add(id);
  }
  const displayedReorderView = searchView ?? view;
  const reorderProblem = reorderSession
    ? rowActionProblem(editable, reorderSession, reorderGeneration, page.id, [])
    : t('database.rowActionUnavailable');
  const rowReorderEnabled = Boolean(
    view?.type === 'table' &&
    visibleRowIds.length > 1 &&
    reorderProblem === null &&
    canReorderRowsWithView(page.id, visibleRowIds, displayedReorderView, state),
  );
  const rowReorderContext: RowReorderContext = {
    pageId: page.id,
    viewId: view?.id ?? '',
    view: displayedReorderView,
    viewSnapshot: displayedReorderView ? JSON.stringify(displayedReorderView) : '',
    selectedIds: selected,
    enabled: rowReorderEnabled,
    blockedRowIds: blockedRowIdsForReorder,
  };
  useEffect(() => {
    rowReorderContextRef.current = rowReorderContext;
  });
  useRowReorderDragEffect({
    pageId: page.id,
    drag: rowReorderDrag,
    setDrag: setRowReorderDrag,
    dragRef: rowReorderDragRef,
    contextRef: rowReorderContextRef,
    actionsRef: rowReorderActionsRef,
    tableRootRef,
  });

  if (!view) return null;
  // properties in the order of the view's columns, for cards and lists as well as the table
  const visible = viewColumns(view, database.properties).filter(
    (column): column is PropDef => column !== TITLE_PROP && !view.hidden.includes(column.id),
  );
  const clearSelection = () => {
    setSelection({ scope: selectionScope, ids: new Set() });
    lastSelectedRef.current = { scope: selectionScope, id: null };
  };
  const toggleRow = (id: PageId, shiftKey: boolean, visibleRowIds: PageId[]) => {
    const anchor = lastSelectedRef.current.scope === selectionScope ? lastSelectedRef.current.id : null;
    setSelection((current) => {
      const base = current.scope === selectionScope ? current.ids : new Set<PageId>();
      return {
        scope: selectionScope,
        ids: toggleRowSelection(base, visibleRowIds, id, anchor, shiftKey),
      };
    });
    lastSelectedRef.current = { scope: selectionScope, id };
  };
  const toggleAllRows = (ids: PageId[], checked: boolean) => {
    setSelection((current) => {
      const next = new Set(current.scope === selectionScope ? current.ids : []);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return { scope: selectionScope, ids: next };
    });
    lastSelectedRef.current = { scope: selectionScope, id: null };
  };

  const prepareRowAction = (rowIds: readonly PageId[]) => {
    if (!hasRenderedRows(rowIds)) {
      toast(t('database.rowActionStale'), { tone: 'error' });
      return null;
    }
    let session: ReturnType<typeof getSession>;
    try {
      session = getSession();
    } catch {
      toast(t('database.rowActionUnavailable'), { tone: 'error' });
      return null;
    }
    const generation = getWorkspaceSessionGeneration();
    const problem = rowActionProblem(editable, session, generation, page.id, rowIds);
    if (problem) {
      toast(problem, { tone: 'error' });
      return null;
    }
    return { session, generation, state: session.getState() };
  };

  const canReorderWithView = (
    visibleIds: readonly PageId[],
    displayedView: ViewDef | null,
    currentState: WorkspaceState = state,
  ) => canReorderRowsWithView(page.id, visibleIds, displayedView, currentState);

  const presentRowPlan = (
    observed: RowOperationPlan,
    session: ReturnType<typeof getSession>,
    generation: number,
    message: string,
    tone?: 'error',
    afterApply?: () => void,
    durableReciprocalBatch = false,
    checkPages: PageId[] = [],
  ): void => {
    const undo = () => {
      if (!isCurrentWorkspaceSession(session, generation) || session.isClosed) return;
      const current = session.getState();
      if (
        (observed.kind === 'insert' || observed.kind === 'duplicate') &&
        !hasRenderedRows(observed.rowIds)
      ) {
        toast(t('database.rowActionStale'), { tone: 'error' });
        return;
      }
      const currentSavedView = current.pages[page.id]?.database?.views.find((candidate) => candidate.id === view?.id);
      const currentDisplayedView = displayedViewRef.current.id === view?.id
        ? displayedViewRef.current.view
        : currentSavedView ?? null;
      if (observed.kind === 'reorder' && !canReorderWithView(currentRenderedRowIds(), currentDisplayedView, current)) {
        toast(t('database.rowActionStale'), { tone: 'error' });
        return;
      }
      const undoProblem = rowUndoProblem(editableRef.current, session, generation, observed);
      if (undoProblem) {
        toast(undoProblem, { tone: 'error' });
        return;
      }
      const commands = planUndoRowOperation(current, observed, Date.now(), protectedRowIds(session));
      if (!commands.ok) {
        toast(commands.error, { tone: 'error' });
        return;
      }
      if (session.getState() !== current || !isCurrentWorkspaceSession(session, generation)) {
        toast(t('database.rowActionStale'), { tone: 'error' });
        return;
      }
      if (durableReciprocalBatch) {
        void runReciprocalRowCommands({
          session,
          generation,
          expectedState: current,
          commands: commands.value,
          checkPages,
          phase: 'undo',
          validateBeforeStage: () => {
            if (!hasRenderedRows(observed.rowIds)) return t('database.rowActionStale');
            const problem = rowActionProblem(
              editableRef.current,
              session,
              generation,
              page.id,
              observed.rowIds,
              true,
            );
            if (problem) return problem;
            const currentState = session.getState();
            for (const record of observed.records) {
              const row = currentState.pages[record.id];
              if (!record.after || !row || isEffectivelyTrashed(currentState.pages, record.id))
                return t('database.rowActionStale');
            }
            return null;
          },
        });
      } else {
        runRowCommands(commands.value);
      }
    };
    toast(message, { ...(tone ? { tone } : {}), action: { label: t('toasts.undo'), run: undo } });
    afterApply?.();
  };

  const applyRowPlan = (
    plan: RowOperationPlan,
    session: ReturnType<typeof getSession>,
    generation: number,
    sourceIds: readonly PageId[],
    successMessage: string,
    afterApply?: () => void,
  ): boolean => {
    if (!hasRenderedRows(sourceIds)) {
      toast(t('database.rowActionStale'), { tone: 'error' });
      return false;
    }
    const problem = rowActionProblem(editable, session, generation, page.id, sourceIds);
    if (problem) {
      toast(problem, { tone: 'error' });
      return false;
    }
    if (session.getState() !== plan.baseState) {
      toast(t('database.rowActionStale'), { tone: 'error' });
      return false;
    }
    const reciprocalDuplicate = plan.kind === 'duplicate' &&
      plan.records.some((record) => !plan.rowIds.includes(record.id));
    if (reciprocalDuplicate && !session.supportsReciprocalRowBatchRecovery) {
      toast(t('database.rowActionUnavailable'), { tone: 'error' });
      return false;
    }
    const checkPages = [...new Set([
      page.id,
      ...sourceIds,
      ...plan.records.map((record) => record.id),
      ...plan.records.map((record) => record.before?.parentId).filter((id): id is PageId => !!id),
      ...plan.records.map((record) => record.after?.parentId).filter((id): id is PageId => !!id),
    ])];
    if (reciprocalDuplicate) {
      void runReciprocalRowCommands({
        session,
        generation,
        expectedState: plan.baseState,
        commands: plan.commands,
        checkPages,
        phase: 'duplicate',
        validateBeforeStage: () => {
          if (!hasRenderedRows(sourceIds)) return t('database.rowActionStale');
          const problem = rowActionProblem(
            editableRef.current,
            session,
            generation,
            page.id,
            sourceIds,
            true,
          );
          if (problem) return problem;
          const currentState = session.getState();
          for (const record of plan.records) {
            const row = currentState.pages[record.id];
            if (!record.after) return t('database.rowActionStale');
            if (row) {
              if (isEffectivelyTrashed(currentState.pages, record.id)) return t('database.rowActionStale');
              continue;
            }
            // A duplicate's new rows are part of the prepared batch, not live until staging.
            const parentId = record.after.parentId;
            const parent = parentId ? currentState.pages[parentId] : undefined;
            if (
              plan.baseState.pages[record.id] || record.before !== null || !parent ||
              parent.kind !== 'database' || isEffectivelyTrashed(currentState.pages, parent.id)
            ) return t('database.rowActionStale');
          }
          return null;
        },
      }).then((applied) => {
        if (applied.ok && isCurrentWorkspaceSession(session, generation) && !session.isClosed) {
          presentRowPlan(
            observeRowOperation(plan, applied.value),
            session,
            generation,
            successMessage,
            undefined,
            afterApply,
            true,
            checkPages,
          );
        }
      });
      return true;
    }
    const applied = runRowCommands(plan.commands);
    if (!applied.ok) return false;
    presentRowPlan(
      observeRowOperation(plan, applied.value),
      session,
      generation,
      successMessage,
      undefined,
      afterApply,
    );
    return true;
  };

  const selectedRowIds = selectedRows.map((row) => row.id);
  const rowReorderPreview = rowReorderDrag?.started
    ? {
        sourceIds: rowReorderPreviewSourceIds,
        anchorRowId: rowReorderDrag.target?.anchorRowId ?? null,
        placement: rowReorderDrag.target?.placement ?? null,
      }
    : null;
  const openMovePreview = () => {
    if (!selectedRowIds.length) return;
    const prepared = prepareRowAction(selectedRowIds);
    if (!prepared) return;
    setMovePreview({ ...prepared, rowIds: [...selectedRowIds] });
  };
  const movePreviewProblem = movePreview
    ? rowActionProblem(editable, movePreview.session, movePreview.generation, page.id, movePreview.rowIds)
    : null;
  const movePreviewStale = Boolean(
    movePreview && (
      movePreviewProblem ||
      movePreview.session.isClosed ||
      movePreview.session.getState() !== movePreview.state ||
      !movePreview.rowIds.every((id) => renderedRowIds.includes(id))
    ),
  );
  const reorderableView =
    canReorderWithView(visibleRowIds, searchView ?? view, state) &&
    selectedRowIds.length === selected.size &&
    selectedRowIds.length > 0;
  const selectedIndices = visibleRowIds
    .map((id, index) => (selected.has(id) ? index : -1))
    .filter((index) => index >= 0);
  const canMoveSelectedUp = reorderableView && selectedIndices[0]! > 0;
  const canMoveSelectedDown =
    reorderableView && selectedIndices.at(-1)! < visibleRowIds.length - 1;
  const insertSelectedRow = (placement: 'before' | 'after') => {
    if (!selectedRowIds.length) return;
    const prepared = prepareRowAction(selectedRowIds);
    if (!prepared) return;
    const anchorRowId = placement === 'before' ? selectedRowIds[0]! : selectedRowIds.at(-1)!;
    const sourceRowIds = [...selectedRowIds];
    void createRowAsync(page.id, {}, '', undefined, {
      anchorRowId,
      placement,
      isAnchorVisible: () => hasRenderedRows(sourceRowIds),
    }).then((id) => {
      if (!isCurrentWorkspaceSession(prepared.session, prepared.generation)) return;
      if (!id) {
        toast(t('database.rowActionStale'), { tone: 'error' });
        return;
      }
      const problem = rowActionProblem(editable, prepared.session, prepared.generation, page.id, [id]);
      if (problem) {
        toast(problem, { tone: 'error' });
        return;
      }
      setSelection({ scope: selectionScope, ids: new Set([id]) });
      lastSelectedRef.current = { scope: selectionScope, id };
      requestRowFocus(id);
      const action = rowCreationUndoAction(page.id, id);
      const visibleAction = action
        ? {
            label: action.label,
            run: () => {
              if (!hasRenderedRows([id])) {
                toast(t('database.rowActionStale'), { tone: 'error' });
                return;
              }
              action.run();
            },
          }
        : undefined;
      toast(t('database.rowCreated'), visibleAction ? { action: visibleAction } : {});
    });
  };

  const copySelectedRows = async () => {
    if (!selectedRowIds.length) return;
    const prepared = prepareRowAction(selectedRowIds);
    if (!prepared) return;
    const payload = createRowClipboardPayload(
      prepared.state,
      page.id,
      selectedRowIds,
      protectedRowIds(prepared.session),
    );
    if (!payload.ok) {
      toast(payload.error, { tone: 'error' });
      return;
    }
    const serialized = serializeRowClipboard(payload.value);
    if (!serialized.ok) {
      toast(serialized.error, { tone: 'error' });
      return;
    }
    const copied = await copyText(serialized.value);
    if (!isCurrentWorkspaceSession(prepared.session, prepared.generation)) return;
    if (!copied) {
      toast(t('database.rowCopyFailed'), { tone: 'error' });
      return;
    }
    toast(
      t(selectedRowIds.length === 1 ? 'database.rowCopiedOne' : 'database.rowsCopied', {
        count: selectedRowIds.length,
      }),
    );
  };

  const duplicateSelectedRows = () => {
    if (!selectedRowIds.length) return;
    const prepared = prepareRowAction(selectedRowIds);
    if (!prepared) return;
    const plan = planDuplicateRows(
      prepared.state,
      page.id,
      selectedRowIds,
      newId,
      rowOperationTime(),
      t('database.rowCopySuffix'),
      protectedRowIds(prepared.session),
    );
    if (!plan.ok) {
      toast(plan.error, { tone: 'error' });
      return;
    }
    const successMessage = t(plan.value.rowIds.length === 1 ? 'database.rowDuplicatedOne' : 'database.rowsDuplicated', {
      count: plan.value.rowIds.length,
    });
    const afterDuplicate = (resultPlan: RowOperationPlan) => {
      const ids = new Set(resultPlan.rowIds);
      setSelection({ scope: selectionScope, ids });
      const first = resultPlan.rowIds[0]!;
      lastSelectedRef.current = { scope: selectionScope, id: first };
      requestRowFocus(first);
    };

    if (databaseHasSequenceDefaults(prepared.state.pages[page.id]?.database)) {
      let stagedPlan: RowOperationPlan | null = null;
      void prepared.session.duplicateSequencedDatabaseRows({
        plan: plan.value,
        sourceRowIds: selectedRowIds,
        copySuffix: t('database.rowCopySuffix'),
        protectedIds: protectedRowIds(prepared.session),
        validateBeforeStage: async () => {
          if (!isCurrentWorkspaceSession(prepared.session, prepared.generation))
            return t('database.rowActionUnavailable');
          if (!hasRenderedRows(selectedRowIds)) return t('database.rowActionStale');
          return rowActionProblem(editable, prepared.session, prepared.generation, page.id, selectedRowIds);
        },
        onStaged: (observed) => {
          stagedPlan = observed;
        },
      }).then((result) => {
        if (!isCurrentWorkspaceSession(prepared.session, prepared.generation)) return;
        if (!result.ok) {
          if (stagedPlan) {
            presentRowPlan(stagedPlan, prepared.session, prepared.generation, result.error, 'error', () =>
              afterDuplicate(stagedPlan!),
            );
          } else {
            toast(result.error, { tone: 'error' });
          }
          return;
        }
        presentRowPlan(result.value, prepared.session, prepared.generation, successMessage, undefined, () =>
          afterDuplicate(result.value),
        );
      });
      return;
    }

    applyRowPlan(
      plan.value,
      prepared.session,
      prepared.generation,
      selectedRowIds,
      successMessage,
      () => afterDuplicate(plan.value),
    );
  };

  const trashSelectedRows = () => {
    if (!selectedRowIds.length) return;
    const prepared = prepareRowAction(selectedRowIds);
    if (!prepared) return;
    const selectedSet = new Set(selectedRowIds);
    const firstIndex = rows.findIndex((row) => selectedSet.has(row.id));
    const focusAfter =
      rows.slice(firstIndex).find((row) => !selectedSet.has(row.id)) ??
      [...rows.slice(0, firstIndex)].reverse().find((row) => !selectedSet.has(row.id));
    confirmAction({
      title: t('database.rowTrashConfirmTitle'),
      body: t('database.rowTrashConfirmBody'),
      confirmLabel: t('pageMenu.moveToTrash'),
      danger: true,
      onConfirm: () => {
        if (!hasRenderedRows(selectedRowIds)) {
          toast(t('database.rowActionStale'), { tone: 'error' });
          return;
        }
        const problem = rowActionProblem(
          editable,
          prepared.session,
          prepared.generation,
          page.id,
          selectedRowIds,
        );
        if (problem) {
          toast(problem, { tone: 'error' });
          return;
        }
        const state = prepared.session.getState();
        const plan = planTrashRows(
          state,
          page.id,
          selectedRowIds,
          Date.now(),
          protectedRowIds(prepared.session),
        );
        if (!plan.ok) {
          toast(plan.error, { tone: 'error' });
          return;
        }
        applyRowPlan(
          plan.value,
          prepared.session,
          prepared.generation,
          selectedRowIds,
          t(selectedRowIds.length === 1 ? 'database.rowTrashedOne' : 'database.rowsTrashed', {
            count: selectedRowIds.length,
          }),
          () => {
            clearSelection();
            if (focusAfter) requestRowFocus(focusAfter.id);
          },
        );
      },
    });
  };

  const moveSelectedRows = (direction: 'up' | 'down') => {
    if (!selectedRowIds.length) return;
    const prepared = prepareRowAction(selectedRowIds);
    if (!prepared) return;
    const visibleRowIds = currentRenderedRowIds();
    const indices = selectedRowIds
      .map((id) => visibleRowIds.indexOf(id))
      .filter((index) => index >= 0)
      .sort((a, b) => a - b);
    const anchorIndex = direction === 'up' ? indices[0]! - 1 : indices.at(-1)! + 1;
    const anchorRowId = visibleRowIds[anchorIndex];
    if (anchorRowId === undefined) return;
    const plan = planReorderRows(
      prepared.state,
      page.id,
      selectedRowIds,
      anchorRowId,
      direction === 'up' ? 'before' : 'after',
      visibleRowIds,
      searchView ?? view,
      protectedRowIds(prepared.session),
    );
    if (!plan.ok) {
      toast(plan.error, { tone: 'error' });
      return;
    }
    applyRowPlan(
      plan.value,
      prepared.session,
      prepared.generation,
      selectedRowIds,
      t('database.rowsMoved'),
      () => requestRowFocus(selectedRowIds[0]!),
    );
  };

  const updateRowReorderDrag = (next: RowReorderDrag | null) => {
    rowReorderDragRef.current = next;
    setRowReorderDrag(next);
  };

  const beginRowReorder = (handleRowId: PageId, event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || rowReorderDragRef.current) return;
    rowReorderActionsRef.current = {
      canReorder: canReorderWithView,
      prepare: prepareRowAction,
      apply: applyRowPlan,
      permission: (session, generation, rowIds) => rowActionProblem(editable, session, generation, page.id, rowIds),
      focus: requestRowFocus,
    };
    const context = rowReorderContextRef.current;
    const actions = rowReorderActionsRef.current;
    if (!context?.enabled || !context.view || !actions) return;
    const visibleIds = currentReorderRowIds();
    if (!visibleIds.includes(handleRowId)) return;
    const sourceIds = rowReorderSourceIds(handleRowId, visibleIds, context.selectedIds);
    if (!sourceIds.length || sourceIds.some((id) => context.blockedRowIds.has(id))) return;
    const prepared = actions.prepare(sourceIds);
    if (!prepared) return;
    if (
      prepared.state !== prepared.session.getState() ||
      !isCurrentWorkspaceSession(prepared.session, prepared.generation) ||
      !actions.canReorder(visibleIds, context.view, prepared.state)
    ) {
      toast(t('database.rowActionStale'), { tone: 'error' });
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const captureTarget = event.currentTarget;
    try {
      captureTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is unavailable in some hosts; document listeners remain a fallback.
    }
    updateRowReorderDrag({
      pointerId: event.pointerId,
      captureTarget,
      startX: event.clientX,
      startY: event.clientY,
      handleRowId,
      sourceIds,
      visibleRowIds: visibleIds,
      viewId: context.viewId,
      viewSnapshot: context.viewSnapshot,
      session: prepared.session,
      generation: prepared.generation,
      baseState: prepared.state,
      started: false,
      target: null,
    });
  };



  return (
    <section
      ref={tableRootRef}
      className="database"
      aria-label={t('sidebar.database')}
      onKeyDown={(event) => {
        if (
          event.key === 'Escape' &&
          selectedRows.length > 0 &&
          !(event.target as HTMLElement).closest('input, textarea, select, [role="dialog"]')
        ) {
          clearSelection();
        }
      }}
    >
      <div className="db-bar">
        <div className="db-tabs" role="tablist" aria-label={t('database.views')}>
          {(onlyView ? database.views.filter((candidate) => candidate.id === view.id) : database.views).map(
            (candidate) => {
              const Icon = VIEW_ICONS[candidate.type];
              return (
                <button
                  key={candidate.id}
                  type="button"
                  role="tab"
                  aria-selected={candidate.id === view.id}
                  className={`db-tab${candidate.id === view.id ? ' is-active' : ''}${movingView === candidate.id ? ' is-moving' : ''}`}
                  onClick={() => choose(candidate.id)}
                  // a view is dragged along the tabs to another place
                  draggable={editable}
                  onDragStart={(event) => {
                    event.dataTransfer.effectAllowed = 'move';
                    event.dataTransfer.setData('text/x-morrow-view', candidate.id);
                    setMovingView(candidate.id);
                  }}
                  onDragEnd={() => setMovingView(null)}
                  onDragOver={(event) => movingView && event.preventDefault()}
                  onDrop={(event) => {
                    event.preventDefault();
                    const moved = movingView;
                    setMovingView(null);
                    if (!moved || moved === candidate.id) return;
                    updateDatabase(page.id, (current) => {
                      const order = moveKey(
                        current.views.map((item) => item.id),
                        moved,
                        candidate.id,
                      );
                      return {
                        ...current,
                        views: order.map((id) => current.views.find((item) => item.id === id)!),
                      };
                    });
                  }}
                  onContextMenu={(event) => {
                    if (!editable) return;
                    event.preventDefault();
                    setTabMenu({ view: candidate, anchor: event.currentTarget });
                  }}
                  onDoubleClick={(event) =>
                    editable && setTabMenu({ view: candidate, anchor: event.currentTarget })
                  }
                >
                  <Icon size={14} /> {viewName(candidate)}
                </button>
              );
            },
          )}
          {editable && !onlyView && (
            <button
              type="button"
              className="icon-button small"
              aria-label={t('database.addAView')}
              onClick={(event) => setAddMenu(event.currentTarget)}
            >
              <Plus size={14} />
            </button>
          )}
        </div>
        <Toolbar
          dbId={page.id}
          database={database}
          view={searchView ?? view}
          rows={allRows}
          editable={editable}
          onlyView={onlyView}
          searchDraft={searchDraft}
          onSearchDraftChange={(value) => {
            setSearchDraftByView((current) => ({
              ...current,
              [view.id]: { baseSearch: savedSearch, draft: value.slice(0, 500) },
            }));
          }}
          onSearchCommit={commitSearchDraft}
          onSearchCancel={cancelSearchDraft}
          onClearFilters={clearViewFilters}
          formatRequestHandlerRef={formatRequestHandlerRef}
        />
      </div>
      {editable && <ColumnSuggestion dbId={page.id} database={database} rows={allRows} />}
      {selectedRows.length > 0 && (
        <BulkEditBar
          dbId={page.id}
          database={database}
          selectedRows={selectedRows}
          onClear={clearSelection}
          rowActions={{
            onInsert: insertSelectedRow,
            onCopy: () => void copySelectedRows(),
            onPreviewMove: openMovePreview,
            onDuplicate: duplicateSelectedRows,
            onTrash: trashSelectedRows,
            onMove: moveSelectedRows,
            canMoveUp: canMoveSelectedUp,
            canMoveDown: canMoveSelectedDown,
          }}
        />
      )}

      {(view.type === 'table' || view.type === 'list' || view.type === 'gallery') &&
        (() => {
          // a table, list or gallery, split into groups when the view groups its rows
          const draw = (shown: PageMeta[]) =>
            view.type === 'table' ? (
              <TableView
                dbId={page.id}
                database={database}
                view={view}
                rows={shown}
                props={visible}
                editable={editable}
                selectedIds={selected}
                rowReorderEnabled={rowReorderEnabled}
                rowReorderVisibleRowIds={visibleRowIds}
                rowReorderBlockedIds={blockedRowIdsForReorder}
                rowReorderSelectionBlocked={visibleRowIds.some(
                  (id) => selected.has(id) && blockedRowIdsForReorder.has(id),
                )}
                rowReorderPreview={rowReorderPreview}
                onRowReorderPointerDown={beginRowReorder}
                focusRequest={focusRequest}
                onToggleRow={(id, shiftKey) =>
                  toggleRow(
                    id,
                    shiftKey,
                    shown.map((item) => item.id),
                  )
                }
                onToggleAll={toggleAllRows}
                onRequestFormat={(propId) => formatRequestHandlerRef.current?.(propId)}
              />
            ) : view.type === 'list' ? (
              <ListView rows={shown} props={visible} database={database} />
            ) : (
              <GalleryView rows={shown} props={visible} database={database} />
            );
          const grouped = !!view.groupBy && database.properties.some((prop) => prop.id === view.groupBy);
          return grouped ? (
            <Grouped
              dbId={page.id}
              database={database}
              view={view}
              rows={rows}
              editable={editable}
              onVisibleRowsChange={reportRenderedRows}
            >
              {draw}
            </Grouped>
          ) : (
            <Limited key={view.id} view={view} rows={rows} onVisibleRowsChange={reportRenderedRows}>
              {draw}
            </Limited>
          );
        })()}
      {view.type === 'board' && (
        <BoardView
          dbId={page.id}
          database={database}
          view={view}
          rows={rows}
          props={visible}
          editable={editable}
        />
      )}
      {view.type === 'dashboard' && (
        <DashboardView dbId={page.id} database={database} view={view} rows={rows} editable={editable} />
      )}
      {view.type === 'calendar' && (
        <CalendarView
          dbId={page.id}
          database={database}
          view={view}
          rows={rows}
          props={visible}
          editable={editable}
        />
      )}
      {view.type === 'timeline' && (
        <TimelineView database={database} view={view} rows={rows} editable={editable} />
      )}
      {view.type === 'form' && (
        <FormView dbId={page.id} database={database} hidden={view.hidden} editable={editable} />
      )}
      {view.type !== 'table' && view.type !== 'dashboard' && view.type !== 'form' && editable && (
        <button type="button" className="db-new-row" onClick={() => void newRowAndOpen(page.id, {})}>
          <Plus size={14} /> {t('database.new')}
        </button>
      )}
      <p className="db-count muted small">
        {rows.length === allRows.length
          ? tp('database.rows', rows.length)
          : t('database.rowsOf', { count: rows.length, total: allRows.length })}
      </p>

      {addMenu && (
        <Menu
          anchor={addMenu}
          label={t('database.addAView')}
          onClose={() => setAddMenu(null)}
          entries={VIEW_TYPES.map((type) => ({
            label: viewLabel(type),
            icon: VIEW_ICONS[type],
            onSelect: () => {
              const created = newView(type, database, newId);
              if (updateDatabase(page.id, (current) => ({ ...current, views: [...current.views, created] })))
                choose(created.id);
            },
          }))}
        />
      )}
      {tabMenu && (
        <ViewSettings
          dbId={page.id}
          database={database}
          view={tabMenu.view}
          anchor={tabMenu.anchor}
          onClose={() => setTabMenu(null)}
        />
      )}
      {movePreview && (
        <RowMovePreviewDialog
          state={movePreview.state}
          sourceDatabaseId={page.id}
          rowIds={movePreview.rowIds}
          protectedIds={protectedRowIds(movePreview.session)}
          stale={movePreviewStale}
          canConfirm={
            movePreview.session.supportsSimpleRowMoveRecovery &&
            movePreview.session.unreadable.size === 0 &&
            movePreview.session.protectedReasons.size === 0 &&
            movePreview.rowIds.every((id) =>
              movePreview.session.pathOf(id)?.toLocaleLowerCase().endsWith('.md'),
            )
          }
          onConfirm={async (destinationDatabaseId, mappings) => {
            if (!hasRenderedRows(movePreview.rowIds)) {
              toast(t('database.rowActionStale'), { tone: 'error' });
              return false;
            }
            const problem = rowActionProblem(
              editableRef.current,
              movePreview.session,
              movePreview.generation,
              page.id,
              movePreview.rowIds,
            );
            if (problem) {
              toast(problem, { tone: 'error' });
              return false;
            }
            const result = await confirmRecoverableRowMove({
              session: movePreview.session,
              generation: movePreview.generation,
              expectedState: movePreview.state,
              sourceDatabaseId: page.id,
              destinationDatabaseId,
              rowIds: movePreview.rowIds,
              mappings,
              isEditable: () => editableRef.current,
            });
            if (!result.ok) {
              toast(result.error, { tone: 'error' });
              return false;
            }
            toast(t('database.rowMoveComplete'));
            clearSelection();
            setMovePreview(null);
            return true;
          }}
          onClose={() => setMovePreview(null)}
        />
      )}
    </section>
  );
}

// the rows with a date go out as a calendar file, all day events on their dates
function exportIcs(dbId: PageId, propId: string, rows: PageMeta[]): void {
  const page = getState().pages[dbId];
  const events = rows.flatMap((row) => {
    const value = row.properties[propId];
    return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)
      ? [
          {
            uid: `${row.id}@morrow`,
            date: value.slice(0, 10),
            time: null,
            title: displayTitle(row),
            description: '',
          },
        ]
      : [];
  });
  const name = page ? displayTitle(page) : 'Calendar';
  saveFile(`${name}.ics`, eventsToIcs(name, events), 'text/calendar');
}

// each event in a calendar file becomes a row on its date, with its notes as the row's text
async function importIcs(dbId: PageId, propId: string): Promise<void> {
  const capturedSession = getSession();
  const generation = getWorkspaceSessionGeneration();
  const isCurrent = () => isCurrentWorkspaceSession(capturedSession, generation);
  const [file] = await pickFiles('.ics,text/calendar', false);
  if (!isCurrent() || !file) return;
  const text = await file.text();
  if (!isCurrent()) return;
  const events = parseIcs(text);
  let imported = 0;
  for (const event of events.slice(0, 2000)) {
    if (!isCurrent()) return;
    const id = await createRowAsync(dbId, { [propId]: event.date }, event.title || event.date);
    if (!isCurrent()) return;
    if (!id) continue;
    imported++;
    if (event.description)
      run({
        type: 'page.setDoc',
        id,
        now: Date.now(),
        doc: {
          type: 'doc',
          content: event.description
            .split('\n')
            .map((line) => ({ type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [] })),
        },
      });
  }
  if (!isCurrent()) return;
  toast(t('database.importedIcs', { count: imported }));
}

async function newRowAndOpen(dbId: PageId, values: Record<string, PropValue>): Promise<void> {
  const capturedSession = getSession();
  const generation = getWorkspaceSessionGeneration();
  const id = await createRowAsync(dbId, values);
  if (id && isCurrentWorkspaceSession(capturedSession, generation)) {
    const action = rowCreationUndoAction(dbId, id, Object.keys(values));
    toast(t('database.rowCreated'), action ? { action } : {});
    openPage(id);
  }
}

function withViewType(current: ViewDef, type: ViewType, database: DatabaseDef): ViewDef {
  const fresh = newView(type, database, () => current.id);
  return {
    ...current,
    type,
    groupBy: current.groupBy ?? fresh.groupBy,
    dateProp: current.dateProp ?? fresh.dateProp,
    ...(type === 'timeline'
      ? { endProp: current.endProp !== undefined ? current.endProp : fresh.endProp }
      : {}),
  };
}

function ViewSettings({
  dbId,
  database,
  view,
  anchor,
  onClose,
}: {
  dbId: PageId;
  database: DatabaseDef;
  view: ViewDef;
  anchor: HTMLElement;
  onClose: () => void;
}) {
  return (
    <Popover anchor={anchor} onClose={onClose} label={t('database.viewSettings')}>
      <label className="field">
        <span>{t('database.name')}</span>
        <DraftInput
          type="text"
          label={t('database.viewName')}
          className="text-input small"
          value={view.name}
          editable
          historyContext={{ kind: 'database-view', databaseId: dbId, viewId: view.id }}
          onCommit={(name) =>
            updateView(dbId, view.id, (current) => ({
              ...current,
              name: name.trim() || VIEW_LABELS[current.type],
            }))
          }
        />
      </label>
      <label className="field">
        <span>{t('slash.sections.layout')}</span>
        <select
          className="text-input small"
          value={view.type}
          onChange={(event) =>
            updateView(dbId, view.id, (current) => withViewType(current, event.target.value as ViewType, database))
          }
        >
          {VIEW_TYPES.map((type) => (
            <option key={type} value={type}>
              {viewLabel(type)}
            </option>
          ))}
        </select>
      </label>
      <div className="popover-actions">
        <button
          type="button"
          className="button small"
          onClick={() => {
            updateDatabase(dbId, (current) => ({
              ...current,
              views: [...current.views, { ...view, id: newId(), name: `${view.name} copy` }],
            }));
            onClose();
          }}
        >
          {t('pageMenu.duplicate')}
        </button>
        <button
          type="button"
          className="button small danger"
          disabled={database.views.length <= 1}
          onClick={() => {
            updateDatabase(dbId, (current) => ({
              ...current,
              views: current.views.filter((candidate) => candidate.id !== view.id),
            }));
            onClose();
          }}
        >
          <Trash2 size={13} /> {t('database.deleteView')}
        </button>
      </div>
    </Popover>
  );
}

type ToolPanel = 'options' | 'filter' | 'sort' | 'properties' | 'layout' | 'format' | 'automations' | 'actions' | 'dependencies';

function TableActionsPanel({
  dbId,
  database,
  editable,
}: {
  dbId: PageId;
  database: DatabaseDef;
  editable: boolean;
}) {
  const [name, setName] = useState('');
  const [disabledWhen, setDisabledWhen] = useState('');
  const [actionType, setActionType] = useState<DatabaseActionDef['type']>('createRow');
  const [totalPropId, setTotalPropId] = useState('');
  const [countPropId, setCountPropId] = useState('');
  const [amountPropId, setAmountPropId] = useState('');
  const checkboxProperties = database.properties.filter((property) => property.type === 'checkbox');
  const currencyProperties = database.properties.filter(
    (property) => isCurrencyNumberProperty(property) && property.fillMode !== 'calculated' && currencyNumberPrecision(property) === 2,
  );
  const countProperties = database.properties.filter(
    (property) => property.type === 'number' && property.fillMode !== 'calculated' && property.display === undefined &&
      property.currency === undefined && property.format?.currency === undefined,
  );
  const selectedTotalProperty = currencyProperties.find((property) => property.id === totalPropId) ?? currencyProperties[0];
  const selectedCountProperty = countProperties.find((property) => property.id === countPropId) ?? countProperties[0];
  const amountCurrencyProperties = currencyProperties.filter(
    (property) => currencyCodeForProperty(property) === currencyCodeForProperty(selectedTotalProperty),
  );
  const selectedAmountProperty = amountCurrencyProperties.find((property) => property.id === amountPropId) ??
    amountCurrencyProperties[0];
  const canAdd = Boolean(name.trim()) && (database.actions?.length ?? 0) < 20 &&
    (actionType === 'createRow' || Boolean(selectedTotalProperty && selectedCountProperty && selectedAmountProperty));
  const add = () => {
    const clean = name.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
    if (!clean) {
      toast(t('database.tableActionNameRequired'), { tone: 'error' });
      return;
    }
    if (database.actions?.some((action) => action.name.trim().toLowerCase() === clean.toLowerCase())) {
      toast(t('database.tableActionDuplicateName'), { tone: 'error' });
      return;
    }
    if ((database.actions?.length ?? 0) >= 20) {
      toast(t('database.tableActionLimit'), { tone: 'error' });
      return;
    }
    let session: ReturnType<typeof getSession>;
    try {
      session = getSession();
    } catch {
      toast(t('database.rowActionUnavailable'), { tone: 'error' });
      return;
    }
    const problem = rowActionProblem(editable, session, getWorkspaceSessionGeneration(), dbId, []);
    if (problem) {
      toast(problem, { tone: 'error' });
      return;
    }
    const property = checkboxProperties.find((candidate) => candidate.id === disabledWhen);
    const action: DatabaseActionDef | null = actionType === 'createRow'
      ? {
          id: newId(),
          name: clean,
          type: 'createRow',
          ...(property ? { disabledWhen: { prop: property.id, op: 'checked', value: null } } : {}),
        }
      : selectedTotalProperty && selectedCountProperty && selectedAmountProperty
        ? {
            id: newId(),
            name: clean,
            type: 'distributeCurrency',
            totalProp: selectedTotalProperty.id,
            countProp: selectedCountProperty.id,
            amountProp: selectedAmountProperty.id,
            ...(property ? { disabledWhen: { prop: property.id, op: 'checked', value: null } } : {}),
          }
        : null;
    if (!action) {
      toast(t('database.tableActionDistributionNeedsColumns'), { tone: 'error' });
      return;
    }
    if (!updateDatabase(dbId, (current) => ({ ...current, actions: [...(current.actions ?? []), action] }))) {
      toast(t('database.rowActionUnavailable'), { tone: 'error' });
      return;
    }
    setName('');
    setDisabledWhen('');
  };
  const remove = (actionId: string) => {
    let session: ReturnType<typeof getSession>;
    try {
      session = getSession();
    } catch {
      toast(t('database.rowActionUnavailable'), { tone: 'error' });
      return;
    }
    const problem = rowActionProblem(editable, session, getWorkspaceSessionGeneration(), dbId, []);
    if (problem) {
      toast(problem, { tone: 'error' });
      return;
    }
    updateDatabase(dbId, (current) => ({
      ...current,
      actions: (current.actions ?? []).filter((action) => action.id !== actionId),
    }));
  };

  return (
    <div className="db-table-actions-settings">
      <p className="muted small">{t('database.tableActionsDescription')}</p>
      {(database.actions?.length ?? 0) > 0 && (
        <ul className="db-table-action-list">
          {database.actions!.map((action) => (
            <li key={action.id}>
              <span>{action.name}</span>
              <button
                type="button"
                className="icon-button tiny"
                aria-label={t('database.tableActionRemove', { name: action.name })}
                title={t('database.tableActionRemove', { name: action.name })}
                disabled={!editable}
                onClick={() => remove(action.id)}
              >
                <Trash2 size={13} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="db-table-action-new"
        onSubmit={(event) => {
          event.preventDefault();
          add();
        }}
      >
        <label>
          <span>{t('database.tableActionName')}</span>
          <input
            className="text-input small"
            value={name}
            maxLength={80}
            placeholder={t('database.tableActionNamePlaceholder')}
            disabled={!editable}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <label>
          <span>{t('database.tableActionOperation')}</span>
          <select
            className="text-input small"
            data-action-config="operation"
            value={actionType}
            disabled={!editable}
            onChange={(event) => setActionType(event.target.value as DatabaseActionDef['type'])}
          >
            <option value="createRow">{t('database.tableActionCreateRow')}</option>
            <option value="distributeCurrency">{t('database.tableActionDistributeCurrency')}</option>
          </select>
        </label>
        {actionType === 'distributeCurrency' && (
          <>
            <label>
              <span>{t('database.tableActionTotalColumn')}</span>
              <select
                className="text-input small"
                data-action-config="total"
                value={selectedTotalProperty?.id ?? ''}
                disabled={!editable || currencyProperties.length === 0}
                onChange={(event) => setTotalPropId(event.target.value)}
              >
                {currencyProperties.map((property) => <option key={property.id} value={property.id}>{property.name}</option>)}
              </select>
            </label>
            <label>
              <span>{t('database.tableActionCountColumn')}</span>
              <select
                className="text-input small"
                data-action-config="count"
                value={selectedCountProperty?.id ?? ''}
                disabled={!editable || countProperties.length === 0}
                onChange={(event) => setCountPropId(event.target.value)}
              >
                {countProperties.map((property) => <option key={property.id} value={property.id}>{property.name}</option>)}
              </select>
            </label>
            <label>
              <span>{t('database.tableActionAmountColumn')}</span>
              <select
                className="text-input small"
                data-action-config="amount"
                value={selectedAmountProperty?.id ?? ''}
                disabled={!editable || amountCurrencyProperties.length === 0}
                onChange={(event) => setAmountPropId(event.target.value)}
              >
                {amountCurrencyProperties.map((property) => <option key={property.id} value={property.id}>{property.name}</option>)}
              </select>
            </label>
            <p className="muted small">{t('database.tableActionDistributionLimit', { limit: MAX_CURRENCY_DISTRIBUTION_ROWS })}</p>
            {currencyProperties.length === 0 || countProperties.length === 0 ? (
              <p className="muted small">{t('database.tableActionDistributionNeedsColumns')}</p>
            ) : null}
          </>
        )}
        {checkboxProperties.length > 0 && (
          <label>
            <span>{t('database.tableActionDisabledWhen')}</span>
            <select
              className="text-input small"
              data-action-config="disabledWhen"
              value={disabledWhen}
              disabled={!editable}
              onChange={(event) => setDisabledWhen(event.target.value)}
            >
              <option value="">{t('database.tableActionAlwaysEnabled')}</option>
              {checkboxProperties.map((property) => (
                <option key={property.id} value={property.id}>
                  {t('database.tableActionChecked', { name: property.name })}
                </option>
              ))}
            </select>
          </label>
        )}
        <button type="submit" className="button small primary" disabled={!editable || !canAdd}>
          <Plus size={13} /> {t('database.tableActionAdd')}
        </button>
      </form>
      {checkboxProperties.length === 0 && (
        <p className="muted small">{t('database.tableActionNoCondition')}</p>
      )}
    </div>
  );
}

// the frontmatter keys rows already have but no column shows yet, such as the properties of notes that
// came from obsidian, offered once until they are added or dismissed
function ColumnSuggestion({
  dbId,
  database,
  rows,
}: {
  dbId: PageId;
  database: DatabaseDef;
  rows: PageMeta[];
}) {
  const keys = useMemo(() => unclaimedKeys(database, rows), [database, rows]);
  const storageKey = `morrow.columns-dismissed.${dbId}`;
  const [dismissed, setDismissed] = useState<string>(() => {
    try {
      return localStorage.getItem(storageKey) ?? '';
    } catch {
      return '';
    }
  });
  const signature = keys.join('\n');
  if (keys.length === 0 || dismissed === signature) return null;
  const names = keys.slice(0, 4).join(', ');
  const shown = keys.length > 4 ? t('database.andMore', { names, count: keys.length - 4 }) : names;
  return (
    <div className="db-suggest" role="note">
      <Columns3 size={14} />
      <span>{tp('database.suggestColumns', keys.length, { names: shown })}</span>
      <button type="button" className="button small" onClick={() => addColumnsFromPages(dbId, keys)}>
        {t('database.addAsColumns')}
      </button>
      <button
        type="button"
        className="icon-button tiny"
        aria-label={t('common.dismiss')}
        onClick={() => {
          setDismissed(signature);
          try {
            localStorage.setItem(storageKey, signature);
          } catch {
            // only a convenience
          }
        }}
      >
        <X size={13} />
      </button>
    </div>
  );
}

function Toolbar({
  dbId,
  database,
  view,
  rows,
  editable,
  onlyView,
  searchDraft,
  onSearchDraftChange,
  onSearchCommit,
  onSearchCancel,
  onClearFilters,
  formatRequestHandlerRef,
}: {
  dbId: PageId;
  database: DatabaseDef;
  view: ViewDef;
  rows: PageMeta[];
  editable: boolean;
  onlyView: string | null;
  searchDraft: string;
  onSearchDraftChange: (value: string) => void;
  onSearchCommit: (value?: string) => void;
  onSearchCancel: () => void;
  onClearFilters: () => void;
  formatRequestHandlerRef: React.MutableRefObject<((propId: string) => void) | null>;
}) {
  const state = useWorkspace();
  const unclaimed = useMemo(() => unclaimedKeys(database, rows), [database, rows]);
  const dependencyMap = useMemo(() => inspectDatabaseDependencies(state, dbId), [state, dbId]);
  const [panel, setPanel] = useState<{ kind: ToolPanel; anchor: HTMLElement } | null>(null);
  const optionsAnchorRef = useRef<HTMLButtonElement>(null);
  const [formatDefaultProp, setFormatDefaultProp] = useState<string | null>(null);
  useLayoutEffect(() => {
    formatRequestHandlerRef.current = (propId) => {
      if (!editable || !database.properties.some((property) => property.id === propId)) return;
      setFormatDefaultProp(propId);
      const anchor = optionsAnchorRef.current;
      if (anchor) setPanel({ kind: 'format', anchor });
    };
    return () => {
      formatRequestHandlerRef.current = null;
    };
  }, [formatRequestHandlerRef, editable, database.properties]);
  const open = (kind: ToolPanel) => (event: React.MouseEvent<HTMLElement>) =>
    setPanel({ kind, anchor: event.currentTarget });
  const names = [
    { id: TITLE_PROP, name: titleColumnLabel(database, t('database.name')), type: 'text' as const },
    ...database.properties,
  ];
  const activeCount = view.filters.length + (searchDraft.trim() ? 1 : 0);
  const changeViewType = (type: ViewType) =>
    updateView(dbId, view.id, (current) => withViewType(current, type, database));

  return (
    <div className="db-tools">
      <select
        className="text-input small db-layout-select"
        aria-label={t('slash.sections.layout')}
        title={t('slash.sections.layout')}
        value={view.type}
        disabled={!editable || !!onlyView}
        onChange={(event) => changeViewType(event.target.value as ViewType)}
      >
        {VIEW_TYPES.map((type) => (
          <option key={type} value={type}>
            {viewLabel(type)}
          </option>
        ))}
      </select>
      {view.type !== 'form' && (
        <label className="db-search">
          <Search size={13} aria-hidden="true" />
          <input
            type="search"
            className="text-input small"
            aria-label={t('database.searchRows')}
            placeholder={t('database.searchRows')}
            value={searchDraft}
            onChange={(event) => onSearchDraftChange(event.target.value)}
            onBlur={(event) => onSearchCommit(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                onSearchCommit(event.currentTarget.value);
              } else if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                onSearchCancel();
              }
            }}
          />
        </label>
      )}
      <button
        ref={optionsAnchorRef}
        type="button"
        className={`text-tool db-options-button${panel !== null ? ' is-active' : ''}`}
        onClick={open('options')}
        title={t('database.tableOptions')}
        aria-label={t('database.tableOptionsState', {
          filters: view.filters.length,
          sorts: view.sorts.length,
          search: searchDraft.trim() ? t('database.searchActive') : t('database.searchInactive'),
        })}
        aria-haspopup="dialog"
        aria-expanded={panel?.kind === 'options'}
      >
        <SlidersHorizontal size={13} aria-hidden="true" />
        <span>{t('database.options')}</span>
        {view.filters.length > 0 && (
          <span className="db-options-count" aria-hidden="true">
            <Filter size={10} /> {view.filters.length}
          </span>
        )}
        {view.sorts.length > 0 && (
          <span className="db-options-count" aria-hidden="true">
            <ArrowDownUp size={10} /> {view.sorts.length}
          </span>
        )}
      </button>
      {activeCount > 0 && (
        <div className="db-filter-state" role="status">
          <span>{t('database.activeFilters', { count: activeCount })}</span>
          <button
            type="button"
            className="link-button"
            disabled={!editable && !searchDraft.trim()}
            onClick={onClearFilters}
          >
            {t('database.clearFilters')}
          </button>
        </div>
      )}
      {panel?.kind === 'options' && (
        <Popover
          anchor={panel.anchor}
          onClose={() => setPanel(null)}
          label={t('database.tableOptions')}
          className="db-panel"
        >
          <div className="db-options-menu">
            {view.type !== 'form' && (
              <>
                <button
                  type="button"
                  className="db-options-item"
                  disabled={!editable}
                  onClick={() =>
                    setPanel({ kind: 'filter', anchor: optionsAnchorRef.current ?? panel.anchor })
                  }
                >
                  <Filter size={14} />
                  <span>{t('database.filter')}</span>
                  {view.filters.length > 0 && (
                    <span className="db-options-item-badge">{view.filters.length}</span>
                  )}
                </button>
                <button
                  type="button"
                  className="db-options-item"
                  disabled={!editable}
                  onClick={() =>
                    setPanel({ kind: 'sort', anchor: optionsAnchorRef.current ?? panel.anchor })
                  }
                >
                  <ArrowDownUp size={14} />
                  <span>{t('database.sort')}</span>
                  {view.sorts.length > 0 && (
                    <span className="db-options-item-badge">{view.sorts.length}</span>
                  )}
                </button>
              </>
            )}
            {view.type !== 'dashboard' && view.type !== 'form' && (
              <button
                type="button"
                className="db-options-item"
                disabled={!editable}
                onClick={() =>
                  setPanel({ kind: 'layout', anchor: optionsAnchorRef.current ?? panel.anchor })
                }
              >
                <Settings2 size={14} />
                <span>
                  {view.type === 'calendar' || view.type === 'timeline'
                    ? t('database.date')
                    : view.groupBy
                      ? t('database.group')
                      : t('slash.sections.layout')}
                </span>
              </button>
            )}
            <button
              type="button"
              className="db-options-item"
              onClick={() =>
                setPanel({ kind: 'properties', anchor: optionsAnchorRef.current ?? panel.anchor })
              }
            >
              <Eye size={14} />
              <span>{t('database.properties')}</span>
            </button>
            {view.type === 'table' && editable && (
              <button
                type="button"
                className="db-options-item"
                onClick={() => {
                  setFormatDefaultProp(null);
                  setPanel({ kind: 'format', anchor: optionsAnchorRef.current ?? panel.anchor });
                }}
              >
                <span>{t('database.conditionalFormatting')}</span>
                {!!view.conditionalFormats?.length && (
                  <span className="db-options-item-badge">{view.conditionalFormats.length}</span>
                )}
              </button>
            )}
            <button
              type="button"
              className="db-options-item"
              data-action="db-dependencies"
              onClick={() =>
                setPanel({ kind: 'dependencies', anchor: optionsAnchorRef.current ?? panel.anchor })
              }
            >
              <GitFork size={14} />
              <span>{t('database.dependencies')}</span>
              {dependencyMap.totalImpactCount > 0 && (
                <span className="db-options-item-badge">{dependencyMap.totalImpactCount}</span>
              )}
            </button>
            {editable && (
              <button
                type="button"
                className="db-options-item"
                onClick={() =>
                  setPanel({ kind: 'automations', anchor: optionsAnchorRef.current ?? panel.anchor })
                }
              >
                <Zap size={14} />
                <span>{t('database.automations')}</span>
                {!!database.automations?.length && (
                  <span className="db-options-item-badge">{database.automations.length}</span>
                )}
              </button>
            )}
            {editable && (
              <button
                type="button"
                className="db-options-item"
                data-action="db-table-actions"
                onClick={() => setPanel({ kind: 'actions', anchor: optionsAnchorRef.current ?? panel.anchor })}
              >
                <Play size={14} />
                <span>{t('database.tableActions')}</span>
                {!!database.actions?.length && (
                  <span className="db-options-item-badge">{database.actions.length}</span>
                )}
              </button>
            )}
            {activeCount > 0 && (
              <>
                <div className="db-options-separator" />
                <button
                  type="button"
                  className="db-options-item"
                  disabled={!editable && !searchDraft.trim()}
                  onClick={() => {
                    onClearFilters();
                    setPanel(null);
                  }}
                >
                  <X size={14} />
                  <span>{t('database.clearFilters')}</span>
                </button>
              </>
            )}
          </div>
        </Popover>
      )}
      {panel?.kind === 'automations' && (
        <Popover
          anchor={panel.anchor}
          onClose={() => setPanel(null)}
          label={t('database.automations')}
          className="db-panel is-wide"
        >
          <AutomationsPanel dbId={dbId} database={database} />
        </Popover>
      )}
      {panel?.kind === 'format' && (
        <Popover
          anchor={panel.anchor}
          onClose={() => setPanel(null)}
          label={t('database.conditionalFormatting')}
          className="db-panel is-wide"
        >
          <ConditionalFormatsPanel
            dbId={dbId}
            database={database}
            view={view}
            editable={editable}
            defaultPropId={formatDefaultProp}
          />
        </Popover>
      )}
      {panel?.kind === 'actions' && (
        <Popover
          anchor={panel.anchor}
          onClose={() => setPanel(null)}
          label={t('database.tableActions')}
          className="db-panel is-wide"
        >
          <TableActionsPanel dbId={dbId} database={database} editable={editable} />
        </Popover>
      )}
      {panel?.kind === 'dependencies' && (
        <Popover
          anchor={panel.anchor}
          onClose={() => setPanel(null)}
          label={t('database.dependenciesTitle')}
          className="db-panel is-wide"
        >
          <DatabaseDependenciesPanel
            database={database}
            map={dependencyMap}
            onOpenPage={(pageId) => {
              setPanel(null);
              openPage(pageId);
            }}
          />
        </Popover>
      )}
      {panel?.kind === 'filter' && (
        <Popover
          anchor={panel.anchor}
          onClose={() => setPanel(null)}
          label={t('database.filters')}
          className="db-panel"
        >
          {view.filters.length === 0 && <p className="muted small">{t('database.noFilters')}</p>}
          {view.filters.map((rule) => {
            const type = propType(database, rule.prop) ?? 'text';
            const prop = database.properties.find((candidate) => candidate.id === rule.prop);
            const ops = filterOpsFor(type === 'title' ? 'text' : type);
            const needsValue = !['empty', 'notEmpty', 'checked', 'unchecked'].includes(rule.op);
            const change = (patch: Partial<typeof rule>) =>
              updateView(dbId, view.id, (current) => ({
                ...current,
                filters: current.filters.map((item) => (item.id === rule.id ? { ...item, ...patch } : item)),
              }));
            return (
              <div key={rule.id} className="db-rule">
                <select
                  className="text-input small"
                  aria-label={t('database.property')}
                  value={rule.prop}
                  onChange={(event) => {
                    const nextType = propType(database, event.target.value) ?? 'text';
                    change({
                      prop: event.target.value,
                      op: filterOpsFor(nextType === 'title' ? 'text' : nextType)[0]!,
                      value: null,
                    });
                  }}
                >
                  {names.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
                <select
                  className="text-input small"
                  aria-label={t('database.condition')}
                  value={rule.op}
                  onChange={(event) => change({ op: event.target.value as FilterOp })}
                >
                  {ops.map((op) => (
                    <option key={op} value={op}>
                      {filterLabel(op)}
                    </option>
                  ))}
                </select>
                {needsValue &&
                  (prop && (prop.type === 'select' || prop.type === 'multiSelect') ? (
                    <select
                      className="text-input small"
                      aria-label={t('database.value')}
                      value={String(rule.value ?? '')}
                      onChange={(event) => change({ value: event.target.value || null })}
                    >
                      <option value="">{t('database.choose')}</option>
                      {prop.options.map((option) => (
                        <option key={option.id} value={option.id}>
                          {option.name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      className="text-input small"
                      aria-label={t('database.value')}
                      type={prop?.type === 'number' ? 'number' : prop?.type === 'date' ? 'date' : 'text'}
                      value={rule.value === null ? '' : String(rule.value)}
                      onChange={(event) =>
                        change({
                          value:
                            prop?.type === 'number' && event.target.value
                              ? Number(event.target.value)
                              : event.target.value,
                        })
                      }
                    />
                  ))}
                <button
                  type="button"
                  className="icon-button tiny"
                  aria-label={t('database.removeFilter')}
                  onClick={() =>
                    updateView(dbId, view.id, (current) => ({
                      ...current,
                      filters: current.filters.filter((item) => item.id !== rule.id),
                    }))
                  }
                >
                  <X size={13} />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            className="link-button"
            onClick={() =>
              updateView(dbId, view.id, (current) => ({
                ...current,
                filters: [...current.filters, { id: newId(), prop: TITLE_PROP, op: 'contains', value: '' }],
              }))
            }
          >
            <Plus size={13} /> {t('database.addAFilter')}
          </button>
        </Popover>
      )}
      {panel?.kind === 'sort' && (
        <Popover
          anchor={panel.anchor}
          onClose={() => setPanel(null)}
          label={t('database.sorting')}
          className="db-panel"
        >
          {view.sorts.length === 0 && <p className="muted small">{t('database.noSorts')}</p>}
          {view.sorts.map((sort, index) => (
            <div key={`${sort.prop}-${index}`} className="db-rule">
              <select
                className="text-input small"
                aria-label={t('database.sortBy')}
                value={sort.prop}
                onChange={(event) =>
                  updateView(dbId, view.id, (current) => ({
                    ...current,
                    sorts: current.sorts.map((item, i) =>
                      i === index ? { ...item, prop: event.target.value } : item,
                    ),
                  }))
                }
              >
                {[
                  ...names,
                  { id: 'created', name: t('database.created') },
                  { id: 'updated', name: t('database.edited') },
                ].map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
              <select
                className="text-input small"
                aria-label={t('database.direction')}
                value={sort.dir}
                onChange={(event) =>
                  updateView(dbId, view.id, (current) => ({
                    ...current,
                    sorts: current.sorts.map((item, i) =>
                      i === index ? { ...item, dir: event.target.value === 'desc' ? 'desc' : 'asc' } : item,
                    ),
                  }))
                }
              >
                <option value="asc">{t('database.ascending')}</option>
                <option value="desc">{t('database.descending')}</option>
              </select>
              <button
                type="button"
                className="icon-button tiny"
                aria-label={t('database.removeSort')}
                onClick={() =>
                  updateView(dbId, view.id, (current) => ({
                    ...current,
                    sorts: current.sorts.filter((_item, i) => i !== index),
                  }))
                }
              >
                <X size={13} />
              </button>
            </div>
          ))}
          <button
            type="button"
            className="link-button"
            onClick={() =>
              updateView(dbId, view.id, (current) => ({
                ...current,
                sorts: [...current.sorts, { prop: TITLE_PROP, dir: 'asc' }],
              }))
            }
          >
            <Plus size={13} /> {t('database.addASort')}
          </button>
        </Popover>
      )}
      {panel?.kind === 'layout' && (
        <Popover
          anchor={panel.anchor}
          onClose={() => setPanel(null)}
          label={t('slash.sections.layout')}
          className="db-panel"
        >
          {!onlyView && (
            <label className="field">
              <span>{t('slash.sections.layout')}</span>
              <select
                className="text-input small"
                value={view.type}
                onChange={(event) => changeViewType(event.target.value as ViewType)}
              >
                {VIEW_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {viewLabel(type)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="field">
            <span>
              {view.type === 'board'
                ? t('database.groupCardsBy')
                : view.type === 'calendar'
                  ? t('database.placeRowsBy')
                  : view.type === 'timeline'
                    ? t('database.timelineStart')
                    : t('database.groupRowsBy')}
            </span>
            <select
              className="text-input small"
              value={
                (view.type === 'calendar' || view.type === 'timeline' ? view.dateProp : view.groupBy) ?? ''
              }
              onChange={(event) =>
                updateView(dbId, view.id, (current) =>
                  current.type === 'calendar' || current.type === 'timeline'
                    ? { ...current, dateProp: event.target.value || null }
                    : { ...current, groupBy: event.target.value || null },
                )
              }
            >
              <option value="">{t('database.none')}</option>
              {database.properties
                .filter((prop) =>
                  view.type === 'calendar' || view.type === 'timeline'
                    ? prop.type === 'date' || prop.type === 'datetime'
                    : ['select', 'multiSelect', 'checkbox'].includes(prop.type),
                )
                .map((prop) => (
                  <option key={prop.id} value={prop.id}>
                    {prop.name}
                  </option>
                ))}
            </select>
          </label>
          {view.type === 'timeline' && (
            <label className="field">
              <span>{t('database.timelineEnd')}</span>
              <select
                className="text-input small"
                value={view.endProp ?? ''}
                onChange={(event) =>
                  updateView(dbId, view.id, (current) => ({
                    ...current,
                    endProp: event.target.value || null,
                  }))
                }
              >
                <option value="">{t('database.timelineOneDay')}</option>
                {database.properties
                  .filter((prop) => (prop.type === 'date' || prop.type === 'datetime') && prop.id !== view.dateProp)
                  .map((prop) => (
                    <option key={prop.id} value={prop.id}>
                      {prop.name}
                    </option>
                  ))}
              </select>
            </label>
          )}
          {view.type !== 'calendar' && view.type !== 'timeline' && view.groupBy && (
            <GroupSettings dbId={dbId} database={database} view={view} rows={rows} />
          )}
          {view.type === 'table' && (
            <>
              <label className="field">
                <span>{t('database.frozenColumns')}</span>
                <select
                  className="text-input small"
                  data-action="db-frozen-columns"
                  disabled={!editable}
                  value={String(
                    viewFrozenColumnCount(
                      view,
                      viewColumns(view, database.properties).filter(
                        (column) => column === TITLE_PROP || !view.hidden.includes(column.id),
                      ),
                    ),
                  )}
                  onChange={(event) =>
                    updateView(dbId, view.id, (current) => {
                      const columns = viewColumns(current, database.properties).filter(
                        (column) => column === TITLE_PROP || !current.hidden.includes(column.id),
                      );
                      return withViewFrozenColumnCount(current, Number(event.target.value), columns);
                    })
                  }
                >
                  <option value="0">{t('database.frozenNone')}</option>
                  {[1, 2, 3, 4].map((count) => (
                    <option key={count} value={count}>
                      {count === 1 ? t('database.frozenFirst') : t('database.frozenCount', { count })}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>{t('database.rowHeight')}</span>
                <select
                  className="text-input small"
                  data-action="db-row-height"
                  disabled={!editable}
                  value={view.rowHeight ?? 'normal'}
                  onChange={(event) =>
                    updateView(dbId, view.id, (current) => {
                      const { rowHeight: _old, ...rest } = current;
                      const rowHeight = event.target.value;
                      return rowHeight === 'compact' || rowHeight === 'tall'
                        ? { ...rest, rowHeight }
                        : rest;
                    })
                  }
                >
                  <option value="compact">{t('database.rowHeightCompact')}</option>
                  <option value="normal">{t('database.rowHeightNormal')}</option>
                  <option value="tall">{t('database.rowHeightTall')}</option>
                </select>
              </label>
            </>
          )}
          {view.type !== 'calendar' && view.type !== 'board' && view.type !== 'timeline' && (
            <label className="field">
              <span>{t('database.loadLimit')}</span>
              <select
                className="text-input small"
                value={view.limit === undefined ? 'default' : String(view.limit)}
                onChange={(event) =>
                  updateView(dbId, view.id, (current) => {
                    const { limit: _old, ...rest } = current;
                    return event.target.value === 'default'
                      ? rest
                      : { ...rest, limit: Number(event.target.value) };
                  })
                }
              >
                <option value="default">{t('database.limitDefault')}</option>
                {[10, 25, 50, 100, 200, 500].map((count) => (
                  <option key={count} value={count}>
                    {t('database.limitRows', { count })}
                  </option>
                ))}
                <option value="0">{t('database.limitAll')}</option>
              </select>
            </label>
          )}
        </Popover>
      )}
      {panel?.kind === 'properties' && (
        <Popover
          anchor={panel.anchor}
          onClose={() => setPanel(null)}
          label={t('database.properties')}
          className="db-panel"
        >
          <ul className="db-prop-list">
            {database.properties.map((prop) => {
              const hidden = view.hidden.includes(prop.id);
              return (
                <li key={prop.id}>
                  <span className="db-prop-name">
                    {prop.icon && (
                      <span className="db-header-icon" aria-hidden="true">
                        <Emoji emoji={prop.icon} />
                      </span>
                    )}
                    {prop.name}
                  </span>
                  <span className="muted small">{propLabel(prop.type)}</span>
                  <button
                    type="button"
                    className="icon-button tiny"
                    aria-label={
                      hidden
                        ? t('database.showProp', { name: prop.name })
                        : t('database.hideProp', { name: prop.name })
                    }
                    disabled={!editable}
                    onClick={() =>
                      updateView(dbId, view.id, (current) =>
                        withViewHiddenColumns(
                          current,
                          hidden
                            ? current.hidden.filter((id) => id !== prop.id)
                            : [...current.hidden, prop.id],
                          database.properties,
                        ),
                      )
                    }
                  >
                    {hidden ? <EyeOff size={13} /> : <Eye size={13} />}
                  </button>
                </li>
              );
            })}
          </ul>
          {editable && <NewProperty dbId={dbId} database={database} />}
          {editable && unclaimed.length > 0 && (
            <>
              <p className="db-panel-heading">{t('database.inYourPages')}</p>
              <ul className="db-prop-list">
                {unclaimed.map((key) => (
                  <li key={key}>
                    <span className="db-prop-name">{key}</span>
                    <button
                      type="button"
                      className="icon-button tiny"
                      aria-label={t('database.addColumnAria', { key })}
                      title={t('database.addAsAColumn')}
                      onClick={() => addColumnsFromPages(dbId, [key])}
                    >
                      <Plus size={13} />
                    </button>
                  </li>
                ))}
              </ul>
              {unclaimed.length > 1 && (
                <button
                  type="button"
                  className="button small"
                  onClick={() => addColumnsFromPages(dbId, unclaimed)}
                >
                  {t('database.addAllAsColumns')}
                </button>
              )}
            </>
          )}
        </Popover>
      )}
    </div>
  );
}

// the groups of a grouped view: each can be left out or moved up or down, and empty ones hidden
function GroupSettings({
  dbId,
  database,
  view,
  rows,
}: {
  dbId: PageId;
  database: DatabaseDef;
  view: ViewDef;
  rows: PageMeta[];
}) {
  const groups = groupRows(rows, view.groupBy, database);
  const ordered = arrangeGroups(groups, { ...view, hiddenGroups: [], hideEmptyGroups: false });
  const hidden = view.hiddenGroups ?? [];
  return (
    <>
      <p className="db-panel-heading">{t('database.groups')}</p>
      <ul className="db-prop-list db-group-list">
        {ordered.map((group, index) => {
          const key = groupKey(group);
          const off = hidden.includes(key);
          return (
            <li key={key}>
              <span className={`chip color-${group.color}`}>{group.label}</span>
              <span className="muted small">{group.rows.length}</span>
              <button
                type="button"
                className="icon-button tiny"
                aria-label={t('database.moveGroupUp', { name: group.label })}
                disabled={index === 0}
                onClick={() =>
                  updateView(dbId, view.id, (current) => ({
                    ...current,
                    groupOrder: moveGroup(groups, current, key, -1),
                  }))
                }
              >
                <ArrowUp size={13} />
              </button>
              <button
                type="button"
                className="icon-button tiny"
                aria-label={t('database.moveGroupDown', { name: group.label })}
                disabled={index === ordered.length - 1}
                onClick={() =>
                  updateView(dbId, view.id, (current) => ({
                    ...current,
                    groupOrder: moveGroup(groups, current, key, 1),
                  }))
                }
              >
                <ArrowDown size={13} />
              </button>
              <button
                type="button"
                className="icon-button tiny"
                aria-label={
                  off
                    ? t('database.showGroup', { name: group.label })
                    : t('database.hideGroup', { name: group.label })
                }
                onClick={() =>
                  updateView(dbId, view.id, (current) => {
                    const list = current.hiddenGroups ?? [];
                    return {
                      ...current,
                      hiddenGroups: off ? list.filter((item) => item !== key) : [...list, key],
                    };
                  })
                }
              >
                {off ? <EyeOff size={13} /> : <Eye size={13} />}
              </button>
            </li>
          );
        })}
      </ul>
      <label className="field-inline">
        <span>{t('database.hideEmptyGroups')}</span>
        <Switch
          label={t('database.hideEmptyGroups')}
          checked={view.hideEmptyGroups === true}
          onChange={(hideEmptyGroups) =>
            updateView(dbId, view.id, (current) => {
              const { hideEmptyGroups: _old, ...rest } = current;
              return hideEmptyGroups ? { ...rest, hideEmptyGroups: true } : rest;
            })
          }
        />
      </label>
    </>
  );
}

// rename a property, change its type or options, or delete it
interface ViewProps {
  dbId: PageId;
  database: DatabaseDef;
  view: ViewDef;
  rows: PageMeta[];
  props: PropDef[];
  editable: boolean;
}

function RowTitle({
  row,
  titleLabel,
  editable,
  autoFocus,
  focusKey,
  tableRef,
  expanded,
  onToggleExpand,
}: {
  row: PageMeta;
  titleLabel?: string;
  editable: boolean;
  autoFocus?: boolean;
  focusKey?: string;
  tableRef?: { current: HTMLTableElement | null };
  expanded?: boolean;
  onToggleExpand?: () => void;
}) {
  return (
    <div className="db-title">
      <span className="tree-icon">
        <PageIcon page={row} />
      </span>
      <DraftInput
        type="text"
        label={titleLabel ?? t('database.name')}
        className="db-title-input"
        value={row.title}
        placeholder={t('page.untitled')}
        editable={editable}
        onCommit={(title) => run({ type: 'page.rename', id: row.id, title, now: Date.now() })}
      />
      {autoFocus && tableRef && <FocusLast key={focusKey ?? row.id} rowId={row.id} tableRef={tableRef} />}
      {onToggleExpand && (
        <button
          type="button"
          className="icon-button tiny db-row-expand"
          data-action="db-row-expand"
          aria-expanded={Boolean(expanded)}
          aria-label={
            expanded
              ? t('database.collapseRow', { title: displayTitle(row) })
              : t('database.expandRow', { title: displayTitle(row) })
          }
          title={
            expanded
              ? t('database.collapseRow', { title: displayTitle(row) })
              : t('database.expandRow', { title: displayTitle(row) })
          }
          onClick={onToggleExpand}
        >
          {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
        </button>
      )}
      <button
        type="button"
        className="icon-button tiny db-open"
        aria-label={t('database.openTitle', { title: displayTitle(row) })}
        title={t('common.open')}
        onClick={() => openPage(row.id)}
      >
        <Maximize2 size={13} />
      </button>
    </div>
  );
}

// moves focus into the title of a row just added to a table
function FocusLast({
  rowId,
  tableRef,
}: {
  rowId: PageId;
  tableRef: { current: HTMLTableElement | null };
}) {
  useEffect(() => {
    const input = Array.from(
      tableRef.current?.querySelectorAll<HTMLInputElement>('tbody tr[data-row-id] .db-title-input') ?? [],
    ).find((candidate) => candidate.closest('tr')?.dataset.rowId === rowId);
    input?.focus({ preventScroll: true });
  }, [rowId, tableRef]);
  return null;
}

const TITLE_WIDTH = 260;
const COLUMN_WIDTH = 180;
const ROW_REORDER_WIDTH = 24;
const SELECT_WIDTH = 34;

function SelectAllCheckbox({
  checked,
  indeterminate,
  disabled,
  onChange,
}: {
  checked: boolean;
  indeterminate: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <input
      ref={ref}
      type="checkbox"
      className="prop-checkbox db-row-checkbox"
      aria-label={t('database.selectAllRows')}
      checked={checked}
      disabled={disabled}
      onChange={(event) => onChange(event.target.checked)}
    />
  );
}

// drag a column's right edge to size it, a double click goes back to the usual width
function ColumnResizer({
  width,
  onResize,
  onDone,
  onReset,
}: {
  width: number;
  onResize: (width: number) => void;
  onDone: (width: number) => void;
  onReset: () => void;
}) {
  return (
    <span
      className="db-resize"
      role="separator"
      aria-orientation="vertical"
      aria-label={t('database.dragToResize')}
      onDoubleClick={onReset}
      onPointerDown={(event) => {
        event.preventDefault();
        const handle = event.currentTarget;
        handle.setPointerCapture(event.pointerId);
        const start = event.clientX;
        let next = width;
        const move = (moved: PointerEvent) => {
          next = Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, width + moved.clientX - start));
          onResize(next);
        };
        const up = () => {
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('pointerup', up);
          handle.removeEventListener('pointercancel', up);
          onDone(next);
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', up);
        handle.addEventListener('pointercancel', up);
      }}
    />
  );
}

function isOriginTextControl(target: EventTarget | null): boolean {
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLSelectElement) return true;
  if (target instanceof HTMLInputElement) {
    return !['checkbox', 'radio', 'button', 'submit', 'reset'].includes(target.type);
  }
  return target instanceof HTMLElement && target.isContentEditable;
}

function hasOriginTextSelection(target: EventTarget | null): boolean {
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
    if (['checkbox', 'radio', 'button'].includes(target.type)) return false;
    try {
      return (
        typeof target.selectionStart === 'number' &&
        typeof target.selectionEnd === 'number' &&
        target.selectionStart !== target.selectionEnd
      );
    } catch {
      return false;
    }
  }
  return false;
}

function formatFooterCalculationResult(
  result: FooterCalculationResult,
  calculation: FooterCalculation,
  column: typeof TITLE_PROP | PropDef,
  locale: string,
  legacySummary = false,
): string {
  if (result.error) return '!';
  const { value } = result;
  if (value === null) return '—';
  if (
    calculation === 'percentEmpty' ||
    calculation === 'percentNonEmpty' ||
    calculation === 'percentChecked' ||
    calculation === 'percentUnchecked'
  ) {
    if (typeof value !== 'number') return String(value);
    return legacySummary
      ? `${Math.round(value * 100)}%`
      : new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(value);
  }
  if (column !== TITLE_PROP) {
    if (
      calculation === 'range' &&
      (column.type === 'date' ||
        column.type === 'datetime' ||
        column.type === 'createdTime' ||
        column.type === 'updatedTime' ||
        (column.type === 'formula' && column.formulaResultType === 'date')) &&
      typeof value === 'number'
    ) {
      return t(value === 1 ? 'database.footerRangeDay' : 'database.footerRangeDays', { count: value });
    }
    if (column.type === 'date' && typeof value === 'string') return formatCivilDate(value, locale);
    if (column.type === 'datetime' && typeof value === 'string')
      return formatTimestampDisplay(value, locale, column.timezone);
    if ((column.type === 'createdTime' || column.type === 'updatedTime') && typeof value === 'number')
      return formatTimestampDisplay(value, locale, column.timezone);
    if (column.type === 'formula' && column.formulaResultType === 'date' && typeof value === 'string')
      return formatFormulaResultValue(column, value, locale);
    if (
      column.type === 'duration' &&
      ['sum', 'average', 'median', 'min', 'max', 'range'].includes(calculation) &&
      typeof value === 'number'
    ) {
      return formatDuration(value, column.durationUnit);
    }
  }
  if (
    calculation === 'sum' ||
    calculation === 'average' ||
    calculation === 'median' ||
    calculation === 'min' ||
    calculation === 'max' ||
    calculation === 'range'
  ) {
    if (typeof value === 'number' && column !== TITLE_PROP) {
      return (
        (column.type === 'formula' ? formatFormulaPropNumber(value, column, locale) : undefined) ??
        formatPropNumber(value, column, locale)
      );
    }
  }
  return typeof value === 'number'
    ? new Intl.NumberFormat(locale, { maximumFractionDigits: 10 }).format(value)
    : String(value);
}

function formatOriginCellText(
  row: PageMeta,
  column: typeof TITLE_PROP | PropDef,
  database: DatabaseDef,
  state: WorkspaceState,
): string {
  if (column === TITLE_PROP) return row.title;
  const locale = dateLocale();
  if (isCalculatedProperty(column)) {
    const result = formulaResult(row, column, database);
    if (result.error) return t('database.error');
    if (column.type === 'relation') {
      const targets = Array.isArray(result.value)
        ? result.value.filter((value): value is string => typeof value === 'string')
        : typeof result.value === 'string'
          ? [result.value]
          : [];
      const targetRows = column.relation ? rowsOf(state, column.relation) : [];
      return targets
        .map((targetId) => {
          const target = targetRows.find((candidate) => candidate.id === targetId);
          return target ? databaseRowLabel(state, target) : targetId;
        })
        .join(', ');
    }
    if (column.type === 'number' && typeof result.value === 'number')
      return formatPropNumber(result.value, column, locale);
    if (column.type === 'date' && typeof result.value === 'string')
      return formatCivilDate(result.value, locale);
    if (column.type === 'datetime' && typeof result.value === 'string')
      return formatTimestampDisplay(result.value, locale, column.timezone);
    if (column.type === 'duration' && typeof result.value === 'number')
      return formatDuration(result.value, column.durationUnit);
    if (column.type === 'select') return formatValue(column, result.value as PropValue);
    if (typeof result.value === 'number') {
      return (
        formatFormulaPropNumber(result.value, column, locale) ??
        formatFormulaResultValue(column, result.value, locale)
      );
    }
    return formatFormulaResultValue(column, result.value, locale);
  }
  if (column.type === 'createdTime') {
    return formatTimestampDisplay(row.createdAt, locale, column.timezone);
  }
  if (column.type === 'updatedTime') {
    return formatTimestampDisplay(row.updatedAt, locale, column.timezone);
  }
  const raw = row.properties[column.id] ?? null;
  if (raw === null || raw === undefined) return '';
  if (column.type === 'number' && typeof raw === 'number') {
    const fmt =
      column.display === 'bar' || column.display === 'scale'
        ? { ...column, display: undefined }
        : column;
    return formatPropNumber(raw, fmt, locale);
  }
  if (column.type === 'date' && typeof raw === 'string') {
    return formatCivilDate(raw, locale);
  }
  if (column.type === 'datetime' && typeof raw === 'string') {
    return formatTimestampDisplay(raw, locale, column.timezone);
  }
  if (column.type === 'duration' && typeof raw === 'number') {
    return formatDuration(raw, column.durationUnit);
  }
  if (column.type === 'relation') {
    const targets = Array.isArray(raw) ? raw : [String(raw)];
    const targetRows = column.relation ? rowsOf(state, column.relation) : null;
    return targets
      .map((target) => {
        const matched = targetRows?.find(
          (candidate) => displayTitle(candidate).trim().toLowerCase() === target.trim().toLowerCase(),
        );
        const id = matched?.id ?? (targetRows ? undefined : resolveLinkTarget(state, target));
        const page = id ? state.pages[id] : undefined;
        return page ? databaseRowLabel(state, page) : target;
      })
      .join(', ');
  }
  return formatValue(column, raw);
}

interface OriginGridFillInteraction {
  readonly sourceRange: IdCellRangeSelection;
  readonly expectedRevision: string;
  readonly expectedRowIds: readonly PageId[];
  readonly expectedColumnIds: readonly string[];
  readonly viewId: string;
  readonly session: ReturnType<typeof getSession>;
  readonly sessionGeneration: number;
  targetCell: IdCellCoord | null;
  mode: GridFillMode;
  plan: GridFillResult<GridFillPlan> | null;
  dragging: boolean;
  pointerId: number | null;
}

function originClipboardCell(
  row: PageMeta,
  column: typeof TITLE_PROP | PropDef,
  database: DatabaseDef,
  state: WorkspaceState,
): GridClipboardCell {
  const display = formatOriginCellText(row, column, database, state);
  if (column === TITLE_PROP) return { type: 'title', value: row.title, display };
  if (column.type === 'formula') {
    const result = formulaResult(row, column, database);
    if (result.error) return { type: 'text', value: display, display };
    if (typeof result.value === 'number') return { type: 'number', value: result.value, display };
    if (typeof result.value === 'boolean') return { type: 'checkbox', value: result.value, display };
    if (typeof result.value === 'string') return { type: 'text', value: result.value, display };
    if (result.value === null) return { type: 'formula', value: null, display };
    return { type: 'text', value: display, display };
  }
  if (column.type === 'createdTime' || column.type === 'updatedTime') {
    return { type: 'text', value: display, display };
  }
  const raw = row.properties[column.id] ?? null;
  if (column.type === 'select') {
    if (raw === null) return { type: 'select', value: null, display };
    const option = typeof raw === 'string' ? column.options.find((candidate) => candidate.id === raw) : undefined;
    return option
      ? { type: 'select', value: option.name, display }
      : { type: 'text', value: display, display };
  }
  if (column.type === 'multiSelect') {
    if (raw === null) return { type: 'multiSelect', value: null, display };
    const ids = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : null;
    const names = ids?.map((id) => column.options.find((candidate) => candidate.id === id)?.name);
    return names && names.every((name): name is string => typeof name === 'string')
      ? { type: 'multiSelect', value: names, display }
      : { type: 'text', value: display, display };
  }
  return { type: column.type, value: raw, display };
}

function TableView({
  dbId,
  database,
  view,
  rows,
  props,
  editable,
  selectedIds,
  rowReorderEnabled,
  rowReorderVisibleRowIds,
  rowReorderBlockedIds,
  rowReorderSelectionBlocked,
  rowReorderPreview,
  onRowReorderPointerDown,
  focusRequest,
  onToggleRow,
  onToggleAll,
  onRequestFormat,
}: ViewProps & {
  selectedIds: Set<PageId>;
  rowReorderEnabled: boolean;
  rowReorderVisibleRowIds: readonly PageId[];
  rowReorderBlockedIds: ReadonlySet<PageId>;
  rowReorderSelectionBlocked: boolean;
  rowReorderPreview: {
    sourceIds: ReadonlySet<PageId>;
    anchorRowId: PageId | null;
    placement: RowPlacement | null;
  } | null;
  onRowReorderPointerDown: (rowId: PageId, event: React.PointerEvent<HTMLButtonElement>) => void;
  focusRequest: { rowId: PageId; token: number } | null;
  onToggleRow: (id: PageId, shiftKey: boolean) => void;
  onToggleAll: (ids: PageId[], checked: boolean) => void;
  onRequestFormat: (propId: string) => void;
}) {
  const state = useWorkspace();
  const sessionAtRender = getSession();
  const workspaceGenerationAtRender = getWorkspaceSessionGeneration();
  const tableRef = useRef<HTMLTableElement>(null);
  const [cellRange, setCellRange] = useState<IdCellRangeSelection | null>(null);
  const [isDraggingCells, setIsDraggingCells] = useState(false);
  const dragAnchorRef = useRef<IdCellCoord | null>(null);
  const isDraggingRef = useRef(false);
  const suppressClickRef = useRef(false);
  const handledShiftPointerRef = useRef(false);
  const updatingRangeFocusRef = useRef(false);
  const pendingCellFocusRef = useRef<IdCellCoord | null>(null);
  const [header, setHeader] = useState<{ prop: PropDef; anchor: HTMLElement } | null>(null);
  const [titleMenuAnchor, setTitleMenuAnchor] = useState<HTMLElement | null>(null);
  const [inserting, setInserting] = useState<{
    anchorKey: string;
    position: 'before' | 'after';
    anchor: HTMLElement;
  } | null>(null);
  const [adding, setAdding] = useState<HTMLElement | null>(null);
  const [focusNew, setFocusNew] = useState<string | null>(null);
  const [pendingTableActionId, setPendingTableActionId] = useState<string | null>(null);
  const pendingTableActionRef = useRef<string | null>(null);
  const runningTableActionRef = useRef<string | null>(null);
  const [expandedByView, setExpandedByView] = useState<Record<string, boolean>>({});
  const titleLabel = titleColumnLabel(database, t('database.name'));
  const shiftKeyRef = useRef(false);
  // the width being dragged, saved to the view once the drag ends
  const [dragging, setDragging] = useState<{ key: string; width: number } | null>(null);
  // the column being dragged to another place
  const [moving, setMoving] = useState<string | null>(null);
  const toggleExpandedRow = (rowId: PageId) => {
    const key = `${view.id}:${rowId}`;
    setExpandedByView((current) => ({ ...current, [key]: !current[key] }));
  };
  const rowHeight = view.rowHeight ?? 'normal';
  const showRowReorder = rowReorderEnabled && rows.length > 1 && sameRowIds(rowReorderVisibleRowIds, rows.map((row) => row.id));
  const columns = useMemo(() => viewColumns(view, props), [props, view]);
  const keyOf = (column: (typeof columns)[number]) => (column === TITLE_PROP ? TITLE_PROP : column.id);
  const footerResults = columns.flatMap((column) => {
    const columnId = keyOf(column);
    const calculation = footerCalculationForView(view, columnId);
    if (!calculation) return [];
    let formulaError: string | null = null;
    const values = rows.map((row) => {
      if (column !== TITLE_PROP && isCalculatedProperty(column)) {
        const formula = formulaResult(row, column, database);
        if (formula.error) formulaError = formula.error;
        return (Array.isArray(formula.value) ? formula.value.map(String) : formula.value) as PropValue;
      }
      return valueOf(row, columnId, database);
    });
    const summary = formulaError
      ? { value: null, error: formulaError }
      : summarizeFooterCalculation(values, calculation, column, view.summaries !== undefined);
    return [
      {
        column,
        columnId,
        calculation,
        ...summary,
      },
    ];
  });
  const footerResultByColumn = new Map(footerResults.map((item) => [item.columnId, item]));
  const rowIds = useMemo(() => rows.map((row) => row.id), [rows]);
  const rowIdsRef = useRef(rowIds);
  const selectedIdsRef = useRef(selectedIds);
  const editableRef = useRef(editable);
  useLayoutEffect(() => {
    rowIdsRef.current = rowIds;
    selectedIdsRef.current = selectedIds;
    editableRef.current = editable;
  }, [editable, rowIds, selectedIds]);
  const colIds = useMemo(
    () => columns.map((column) => (column === TITLE_PROP ? TITLE_PROP : column.id)),
    [columns],
  );
  const resolvedRange = useMemo(
    () => resolveIdCellRange(cellRange, rowIds, colIds),
    [cellRange, rowIds, colIds],
  );
  const isMultiCellSelected = resolvedRange ? cellRangeSize(resolvedRange.bounds) > 1 : false;
  const [gridFill, setGridFill] = useState<OriginGridFillInteraction | null>(null);
  const gridFillRef = useRef<OriginGridFillInteraction | null>(gridFill);
  const focusGridFillCopyRef = useRef(false);
  useLayoutEffect(() => {
    gridFillRef.current = gridFill;
  }, [gridFill]);
  const setGridFillInteraction = useCallback((next: OriginGridFillInteraction | null) => {
    gridFillRef.current = next;
    setGridFill(next);
  }, []);
  const fillPlannerRows: GridFillRow[] = rows.map((row) => ({
    id: row.id,
    title: displayTitle(row),
    properties: row.properties as Record<string, PropValue>,
  }));
  const fillPlannerColumns: GridFillColumn[] = columns.map((column) =>
    column === TITLE_PROP
      ? { id: TITLE_PROP, type: 'title', editable: false }
      : {
          id: column.id,
          type: column.type,
          property: column,
          editable: editable && isEditableCellPropertyType(column.type) && column.fillMode !== 'calculated',
        },
  );
  const buildGridFillPlan = (
    sourceRange: IdCellRangeSelection,
    targetCell: IdCellCoord,
    mode: GridFillMode,
  ) => planGridFill({
    rows: fillPlannerRows,
    columns: fillPlannerColumns,
    sourceRange,
    targetCell,
    mode,
  });
  const fillPlannerRef = useRef(buildGridFillPlan);
  useLayoutEffect(() => {
    fillPlannerRef.current = buildGridFillPlan;
  });
  const sameCellRange = (left: IdCellRangeSelection | null, right: IdCellRangeSelection): boolean => Boolean(
    left &&
    left.anchor.rowId === right.anchor.rowId &&
    left.anchor.colId === right.anchor.colId &&
    left.focus.rowId === right.focus.rowId &&
    left.focus.colId === right.focus.colId,
  );
  const isGridFillStale = (interaction: OriginGridFillInteraction): boolean => {
    if (
      !sameCellRange(cellRange, interaction.sourceRange) ||
      interaction.viewId !== view.id ||
      rowIds.length !== interaction.expectedRowIds.length ||
      colIds.length !== interaction.expectedColumnIds.length ||
      rowIds.some((id, index) => id !== interaction.expectedRowIds[index]) ||
      colIds.some((id, index) => id !== interaction.expectedColumnIds[index]) ||
      !isCurrentWorkspaceSession(interaction.session, interaction.sessionGeneration)
    ) return true;
    try {
      return interaction.session.pilotDataRevision(dbId) !== interaction.expectedRevision;
    } catch {
      return true;
    }
  };
  const fillSourceEditable = Boolean(
    editable &&
    resolvedRange &&
    fillPlannerColumns.slice(resolvedRange.bounds.colStart, resolvedRange.bounds.colEnd + 1).length > 0 &&
    fillPlannerColumns
      .slice(resolvedRange.bounds.colStart, resolvedRange.bounds.colEnd + 1)
      .every((column) => column.editable),
  );
  const fillSession = getSession();
  const fillOwner = state.pages[dbId];
  const fillSourceRows = resolvedRange
    ? rows.slice(resolvedRange.bounds.rowStart, resolvedRange.bounds.rowEnd + 1)
    : [];
  const fillCanStart = Boolean(
    fillSourceEditable &&
    !gridFill &&
    !fillSession.isClosed &&
    fillSession.saveStatus.errorCode !== 'save-conflict' &&
    !fillSession.unreadable.has(dbId) &&
    !fillSession.protectedReasons.has(dbId) &&
    fillOwner &&
    !fillOwner.encrypted &&
    fillSourceRows.every((row) =>
      !fillSession.unreadable.has(row.id) && !fillSession.protectedReasons.has(row.id) && !row.encrypted,
    ),
  );
  const gridFillStale = gridFill ? isGridFillStale(gridFill) : false;
  const gridFillPreviewValues = new Map<string, string>();
  if (gridFill?.plan?.ok && !gridFillStale) {
    for (const update of gridFill.plan.value.updates) {
      const row = state.pages[update.rowId];
      const column = columns.find((candidate) => candidate !== TITLE_PROP && candidate.id === update.propertyId);
      if (!row || !column) continue;
      const previewRow = {
        ...row,
        properties: { ...row.properties, [update.propertyId]: update.value },
      };
      gridFillPreviewValues.set(
        `${update.rowId}\0${update.propertyId}`,
        formatOriginCellText(previewRow, column, database, state),
      );
    }
  }

  const focusTableCell = (coord: IdCellCoord, focusControl = true) => {
    const table = tableRef.current;
    if (!table) return;
    const cell = table.querySelector<HTMLTableCellElement>(
      `tbody tr[data-row-id="${CSS.escape(coord.rowId)}"] td[data-col-id="${CSS.escape(coord.colId)}"]`,
    );
    if (!cell) return;
    const trigger = focusControl
      ? cell.querySelector<HTMLElement>(
          'button.prop-number-display:not(:disabled), button.date-field:not(:disabled), button.prop-select:not(:disabled), button[data-action="file-edit"]:not(:disabled), input.prop-checkbox:not(:disabled)',
        )
      : null;
    const target = trigger ?? cell;
    updatingRangeFocusRef.current = true;
    try {
      target.focus({ preventScroll: true });
    } finally {
      updatingRangeFocusRef.current = false;
    }
  };

  const beginGridFill = (event?: React.PointerEvent<HTMLButtonElement>) => {
    if (event && event.button !== 0) return;
    if (!fillSourceEditable || !cellRange || !tableRef.current) return;
    const session = getSession();
    const owner = session.getState().pages[dbId];
    if (
      session.isClosed ||
      session.saveStatus.errorCode === 'save-conflict' ||
      session.unreadable.has(dbId) ||
      session.protectedReasons.has(dbId) ||
      owner?.encrypted ||
      !owner ||
      !resolveIdCellRange(cellRange, rowIds, colIds)
    ) {
      toast(t('database.fillUnavailable'), { tone: 'error' });
      return;
    }
    const source = resolveIdCellRange(cellRange, rowIds, colIds);
    if (!source) return;
    const sourceRows = rows.slice(source.bounds.rowStart, source.bounds.rowEnd + 1);
    if (sourceRows.some((row) =>
      session.unreadable.has(row.id) || session.protectedReasons.has(row.id) || row.encrypted,
    )) {
      toast(t('database.fillUnavailable'), { tone: 'error' });
      return;
    }
    const interaction: OriginGridFillInteraction = {
      sourceRange: { anchor: { ...cellRange.anchor }, focus: { ...cellRange.focus } },
      expectedRevision: session.pilotDataRevision(dbId),
      expectedRowIds: [...rowIds],
      expectedColumnIds: [...colIds],
      viewId: view.id,
      session,
      sessionGeneration: getWorkspaceSessionGeneration(),
      targetCell: null,
      mode: 'copy',
      plan: null,
      dragging: true,
      pointerId: event?.pointerId ?? null,
    };
    if (!event) {
      const targetRowIndex = source.bounds.rowEnd + 1 < rowIds.length
        ? source.bounds.rowEnd + 1
        : source.bounds.rowStart > 0
          ? source.bounds.rowStart - 1
          : -1;
      const target = targetRowIndex >= 0
        ? { rowId: rowIds[targetRowIndex]!, colId: colIds[source.bounds.colEnd]! }
        : source.bounds.colEnd + 1 < colIds.length
          ? { rowId: rowIds[source.bounds.rowEnd]!, colId: colIds[source.bounds.colEnd + 1]! }
          : null;
      if (!target) return;
      interaction.targetCell = target;
      interaction.plan = fillPlannerRef.current(interaction.sourceRange, target, 'copy');
      interaction.dragging = false;
      focusGridFillCopyRef.current = true;
    }
    setGridFillInteraction(interaction);
    event?.preventDefault();
    event?.stopPropagation();
  };

  const setOriginGridFillMode = (mode: GridFillMode) => {
    const current = gridFillRef.current;
    if (!current?.targetCell) return;
    const plan = fillPlannerRef.current(current.sourceRange, current.targetCell, mode);
    setGridFillInteraction({ ...current, mode, plan });
  };

  const cancelOriginGridFill = useCallback(() => {
    const current = gridFillRef.current;
    if (current) pendingCellFocusRef.current = current.sourceRange.focus;
    setGridFillInteraction(null);
  }, [setGridFillInteraction]);

  const applyOriginGridFill = () => {
    const interaction = gridFillRef.current;
    if (!interaction?.plan?.ok || !interaction.targetCell || isGridFillStale(interaction)) {
      if (interaction) setGridFillInteraction({ ...interaction, dragging: false, plan: null });
      toast(t('database.fillStale'), { tone: 'error' });
      return;
    }
    const session = getSession();
    if (
      session !== interaction.session ||
      !isCurrentWorkspaceSession(interaction.session, interaction.sessionGeneration) ||
      session.saveStatus.errorCode === 'save-conflict'
    ) {
      toast(t('database.fillStale'), { tone: 'error' });
      return;
    }
    const currentPlan = fillPlannerRef.current(interaction.sourceRange, interaction.targetCell, interaction.mode);
    if (
      !currentPlan.ok ||
      JSON.stringify(currentPlan.value.updates) !== JSON.stringify(interaction.plan.value.updates)
    ) {
      setGridFillInteraction({ ...interaction, plan: { ok: false, error: 'selection-unavailable' } });
      toast(t('database.fillStale'), { tone: 'error' });
      return;
    }
    const latestState = session.getState();
    const owner = latestState.pages[dbId];
    if (
      !owner ||
      owner.kind !== 'database' ||
      owner.encrypted ||
      isEffectivelyTrashed(latestState.pages, dbId) ||
      session.unreadable.has(dbId) ||
      session.protectedReasons.has(dbId)
    ) {
      toast(t('database.fillUnavailable'), { tone: 'error' });
      return;
    }
    const source = resolveIdCellRange(interaction.sourceRange, rowIds, colIds);
    if (!source) {
      toast(t('database.fillStale'), { tone: 'error' });
      return;
    }
    const sourceCells: Array<{ rowId: PageId; propertyId: string; value: PropValue }> = [];
    const sourceRowIds = new Set<PageId>();
    for (let rowIndex = source.bounds.rowStart; rowIndex <= source.bounds.rowEnd; rowIndex += 1) {
      const row = rows[rowIndex]!;
      sourceRowIds.add(row.id);
      for (let columnIndex = source.bounds.colStart; columnIndex <= source.bounds.colEnd; columnIndex += 1) {
        const column = columns[columnIndex]!;
        sourceCells.push({
          rowId: row.id,
          propertyId: column === TITLE_PROP ? TITLE_PROP : column.id,
          value: column === TITLE_PROP ? displayTitle(row) : (row.properties[column.id] ?? null),
        });
      }
    }
    const protectedSource = [...sourceRowIds].some((rowId) => {
      const row = latestState.pages[rowId];
      return !row || row.parentId !== dbId || row.encrypted || isEffectivelyTrashed(latestState.pages, rowId) ||
        session.unreadable.has(rowId) || session.protectedReasons.has(rowId);
    });
    if (protectedSource) {
      toast(t('database.fillUnavailable'), { tone: 'error' });
      return;
    }
    const protectedDestination = currentPlan.value.updates.find((update) => {
      const row = latestState.pages[update.rowId];
      return !row || row.parentId !== dbId || row.encrypted || isEffectivelyTrashed(latestState.pages, row.id) ||
        session.unreadable.has(row.id) || session.protectedReasons.has(row.id);
    });
    if (protectedDestination) {
      toast(t('database.fillUnavailable'), { tone: 'error' });
      return;
    }
    const changedUpdates = currentPlan.value.updates.filter((update) => {
      const row = latestState.pages[update.rowId]!;
      const currentValue = row.properties[update.propertyId] ?? null;
      return !sameValue(currentValue, update.value);
    });
    const relationCheck = validateGridFillRelationTargets(
      latestState,
      dbId,
      changedUpdates,
      sourceCells,
    );
    if (!relationCheck.ok) {
      toast(t('database.fillUnavailable'), { tone: 'error' });
      return;
    }
    if (changedUpdates.length === 0) {
      pendingCellFocusRef.current = interaction.sourceRange.focus;
      setGridFillInteraction(null);
      return;
    }
    const applied = setValues(changedUpdates.map((update) => ({
      rowId: update.rowId,
      propId: update.propertyId,
      value: update.value,
    })));
    if (!applied) return;
    pendingCellFocusRef.current = interaction.sourceRange.focus;
    setGridFillInteraction(null);
    toast(t('database.fillApplied', { count: changedUpdates.length }));
  };

  useEffect(() => {
    if (!gridFill) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      cancelOriginGridFill();
    };
    document.addEventListener('keydown', onEscape, true);
    return () => document.removeEventListener('keydown', onEscape, true);
  }, [gridFill, cancelOriginGridFill]);

  useLayoutEffect(() => {
    if (!gridFill || gridFill.dragging || !focusGridFillCopyRef.current) return;
    focusGridFillCopyRef.current = false;
    pendingCellFocusRef.current = null;
    const fillCopy = tableRef.current?.parentElement?.querySelector<HTMLButtonElement>('[data-testid="grid-fill-copy"]');
    fillCopy?.focus({ preventScroll: true });
  }, [gridFill]);

  useLayoutEffect(() => {
    const pending = pendingCellFocusRef.current;
    if (!pending) return;
    pendingCellFocusRef.current = null;
    const table = tableRef.current;
    if (!table) return;
    if (document.activeElement && table.contains(document.activeElement)) return;
    focusTableCell(pending, !isMultiCellSelected);
  });

  useEffect(() => {
    const onPointerMove = (event: PointerEvent) => {
      const fill = gridFillRef.current;
      if (fill?.dragging && (fill.pointerId === null || fill.pointerId === event.pointerId)) {
        const table = tableRef.current;
        if (!table) return;
      const pointTarget = event.pointerType === 'touch' && typeof document.elementFromPoint === 'function'
        ? document.elementFromPoint(event.clientX, event.clientY)
        : null;
      const targetEl =
          event.target && typeof (event.target as Element).closest === 'function'
            ? (event.target as Element)
            : null;
      let fillCell = pointTarget?.closest<HTMLTableCellElement>('td[data-row-id][data-col-id]') ??
        targetEl?.closest<HTMLTableCellElement>('td[data-row-id][data-col-id]') ?? null;
        if ((!fillCell || fillCell.closest('table') !== table) && typeof document.elementFromPoint === 'function') {
          const point = document.elementFromPoint(event.clientX, event.clientY);
          fillCell = point?.closest<HTMLTableCellElement>('td[data-row-id][data-col-id]') ?? null;
        }
        if (!fillCell || fillCell.closest('table') !== table) {
          setGridFillInteraction({ ...fill, targetCell: null, plan: null });
          return;
        }
        const rowId = fillCell.dataset.rowId;
        const colId = fillCell.dataset.colId;
        if (!rowId || !colId) return;
        const targetCell = { rowId, colId };
        const plan = fillPlannerRef.current(fill.sourceRange, targetCell, fill.mode);
        setGridFillInteraction({ ...fill, targetCell, plan });
        window.getSelection()?.removeAllRanges();
        return;
      }
      const anchor = dragAnchorRef.current;
      const table = tableRef.current;
      if (!anchor || !table) return;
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
      if (!isDraggingRef.current && rowId === anchor.rowId && colId === anchor.colId) return;
      isDraggingRef.current = true;
      setIsDraggingCells(true);
      window.getSelection()?.removeAllRanges();
      const focusCoord: IdCellCoord = { rowId, colId };
      setCellRange({ anchor, focus: focusCoord });
      focusTableCell(focusCoord, false);
    };
    const finishDrag = (event: PointerEvent) => {
      const fill = gridFillRef.current;
      if (fill?.dragging && (fill.pointerId === null || fill.pointerId === event.pointerId)) {
        if (event.type === 'pointercancel') {
          cancelOriginGridFill();
          return;
        }
        if (!fill.targetCell) {
          cancelOriginGridFill();
          return;
        }
        suppressClickRef.current = true;
        window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 0);
        focusGridFillCopyRef.current = true;
        setGridFillInteraction({ ...fill, dragging: false, pointerId: null });
        return;
      }
      if (!dragAnchorRef.current && !isDraggingRef.current) return;
      if (isDraggingRef.current) {
        suppressClickRef.current = true;
        window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 0);
      }
      dragAnchorRef.current = null;
      isDraggingRef.current = false;
      setIsDraggingCells(false);
    };
    document.addEventListener('pointermove', onPointerMove, true);
    document.addEventListener('pointerup', finishDrag, true);
    document.addEventListener('pointercancel', finishDrag, true);
    return () => {
      document.removeEventListener('pointermove', onPointerMove, true);
      document.removeEventListener('pointerup', finishDrag, true);
      document.removeEventListener('pointercancel', finishDrag, true);
    };
  }, [cancelOriginGridFill, setGridFillInteraction]);

  const copySelectedCells = (copyEvent?: ClipboardEvent): boolean => {
    if (!resolvedRange) return false;
    const clipboardRows: GridClipboardCell[][] = [];
    for (let rowIndex = resolvedRange.bounds.rowStart; rowIndex <= resolvedRange.bounds.rowEnd; rowIndex += 1) {
      const row: GridClipboardCell[] = [];
      for (let colIndex = resolvedRange.bounds.colStart; colIndex <= resolvedRange.bounds.colEnd; colIndex += 1) {
        row.push(originClipboardCell(rows[rowIndex]!, columns[colIndex]!, database, state));
      }
      clipboardRows.push(row);
    }
    const copied = serializeGridClipboard(clipboardRows);
    if (copied.ok) void writeGridClipboard(copied.envelope, document, copyEvent);
    else void copyPlainTextToClipboard(copied.text, document, copyEvent);
    return true;
  };

  const pasteSelectedCells = (pasteEvent: ClipboardEvent): boolean => {
    const eventTarget = pasteEvent.target instanceof Element ? pasteEvent.target : null;
    const editingMenu = eventTarget?.closest(
      '[role="menu"], [role="listbox"], [role="dialog"], [data-col-menu], [data-view-toolbar], [data-view-settings]',
    );
    if (
      isOriginTextControl(eventTarget) ||
      isOriginTextControl(document.activeElement) ||
      editingMenu
    ) return false;
    const cell = eventTarget?.closest<HTMLTableCellElement>('td[data-row-id][data-col-id]') ?? null;
    if (!cell || cell.closest('table') !== tableRef.current || !cellRange) return false;
    const rowId = cell.dataset.rowId;
    const colId = cell.dataset.colId;
    if (!rowId || !colId) return false;

    pasteEvent.preventDefault();
    pasteEvent.stopPropagation();
    const selection =
      cellRange.focus.rowId === rowId && cellRange.focus.colId === colId
        ? cellRange
        : { anchor: { rowId, colId }, focus: { rowId, colId } };
    if (!editable) {
      toast(t('database.pasteRefused'), { tone: 'error' });
      return true;
    }
    if (
      getSession() !== sessionAtRender ||
      getWorkspaceSessionGeneration() !== workspaceGenerationAtRender ||
      !isCurrentWorkspaceSession(sessionAtRender, workspaceGenerationAtRender) ||
      getState() !== state
    ) {
      toast(t('database.pasteRefused'), { tone: 'error' });
      return true;
    }
    const currentDatabase = state.pages[dbId];
    if (
      currentDatabase?.kind !== 'database' ||
      !currentDatabase.database?.views.some((candidate) => candidate.id === view.id)
    ) {
      toast(t('database.pasteRefused'), { tone: 'error' });
      return true;
    }

    const parsed = readGridClipboardEvent(pasteEvent);
    if (!parsed.ok) {
      toast(t('database.pasteRefused'), { tone: 'error' });
      return true;
    }
    const pasteColumns: GridPasteColumn[] = columns.map((column) =>
      column === TITLE_PROP
        ? { id: TITLE_PROP, type: 'title', editable: false }
        : {
            id: column.id,
            type: column.type,
            property: column,
            editable:
              isEditableCellPropertyType(column.type) &&
              column.fillMode !== 'calculated',
          },
    );
    const planned = planGridClipboardPaste({
      payload: parsed.value.payload,
      rowIds,
      columns: pasteColumns,
      selection,
      locale: dateLocale(),
    });
    if (!planned.ok) {
      toast(t('database.pasteRefused'), { tone: 'error' });
      return true;
    }

    const session = sessionAtRender;
    const hasBlockedRow = planned.value.updates.some((update) => {
      const row = state.pages[update.rowId];
      return (
        !row ||
        row.parentId !== dbId ||
        row.encrypted ||
        session.unreadable.has(update.rowId) ||
        session.protectedReasons.has(update.rowId)
      );
    });
    if (
      hasBlockedRow ||
      session.unreadable.has(dbId) ||
      session.protectedReasons.has(dbId) ||
      session.saveStatus.errorCode === 'save-conflict'
    ) {
      toast(t('database.pasteRefused'), { tone: 'error' });
      return true;
    }

    const updates = planned.value.updates.filter((update) => {
      const row = state.pages[update.rowId];
      const before = row?.properties[update.propertyId] ?? null;
      return JSON.stringify(before) !== JSON.stringify(update.value);
    });
    if (updates.length === 0) return true;
    if (getSession() !== session || !isCurrentWorkspaceSession(session, workspaceGenerationAtRender) || getState() !== state) {
      toast(t('database.pasteRefused'), { tone: 'error' });
      return true;
    }
    pendingCellFocusRef.current = selection.focus;
    setValues(updates.map(({ rowId: updateRowId, propertyId, value }) => ({
      rowId: updateRowId,
      propId: propertyId,
      value,
    })));
    return true;
  };

  const clearSelectedCells = (): void => {
    if (!resolvedRange) return;
    if (!editable) {
      toast(t('database.readonlyRangeRefused'), { tone: 'error' });
      return;
    }
    const session = getSession();
    const affectedRows = rows.slice(resolvedRange.bounds.rowStart, resolvedRange.bounds.rowEnd + 1);
    const blockedRow = affectedRows.find(
      (row) => session.unreadable.has(row.id) || session.protectedReasons.has(row.id) || row.encrypted,
    );
    if (blockedRow || session.unreadable.has(dbId) || session.protectedReasons.has(dbId)) {
      const reason =
        (blockedRow ? session.protectedReasons.get(blockedRow.id) : undefined) ??
        session.protectedReasons.get(dbId) ??
        t('database.protectedRangeRefused');
      toast(reason, { tone: 'error' });
      return;
    }
    const updates: Array<{ rowId: PageId; propId: string; value: PropValue }> = [];
    for (let r = resolvedRange.bounds.rowStart; r <= resolvedRange.bounds.rowEnd; r += 1) {
      const row = rows[r]!;
      for (let c = resolvedRange.bounds.colStart; c <= resolvedRange.bounds.colEnd; c += 1) {
        const column = columns[c]!;
        if (
          column === TITLE_PROP ||
          !isEditableCellPropertyType(column.type) ||
          column.fillMode === 'calculated'
        ) continue;
        const currentValue = row.properties[column.id];
        if (!Object.hasOwn(row.properties, column.id) || currentValue === null || currentValue === undefined) {
          continue;
        }
        updates.push({ rowId: row.id, propId: column.id, value: null });
      }
    }
    if (updates.length === 0) return;
    pendingCellFocusRef.current = cellRange?.focus ?? null;
    setValues(updates);
  };

  const moveOrExpandCellRange = (
    targetCell: HTMLTableCellElement,
    direction: CellRangeDirection,
    shiftKey: boolean,
  ): boolean => {
    const activeRowId = targetCell.dataset.rowId;
    const activeColId = targetCell.dataset.colId;
    if (!activeRowId || !activeColId) return false;
    const activeRowIdx = rowIds.indexOf(activeRowId);
    const activeColIdx = colIds.indexOf(activeColId);
    if (activeRowIdx < 0 || activeColIdx < 0) return false;

    const expanded = expandCellRange(
      shiftKey && resolvedRange
        ? { anchor: resolvedRange.anchor, focus: resolvedRange.focus }
        : null,
      { rowIndex: activeRowIdx, colIndex: activeColIdx },
      direction,
      rowIds.length,
      colIds.length,
    );
    if (!expanded) return false;
    const nextAnchor: IdCellCoord = shiftKey
      ? { rowId: rowIds[expanded.anchor.rowIndex]!, colId: colIds[expanded.anchor.colIndex]! }
      : { rowId: rowIds[expanded.focus.rowIndex]!, colId: colIds[expanded.focus.colIndex]! };
    const nextFocus: IdCellCoord = {
      rowId: rowIds[expanded.focus.rowIndex]!,
      colId: colIds[expanded.focus.colIndex]!,
    };
    setCellRange({ anchor: nextAnchor, focus: nextFocus });
    focusTableCell(nextFocus, !shiftKey);
    return true;
  };
  const moveColumn = (key: string, before: string) =>
    updateView(dbId, view.id, (current) =>
      withViewColumnOrder(
        current,
        moveKey(viewColumns(current, database.properties).map(keyOf), key, before),
      ),
    );
  const widthOf = (key: string) =>
    dragging?.key === key
      ? dragging.width
      : (view.widths?.[key] ?? (key === TITLE_PROP ? TITLE_WIDTH : COLUMN_WIDTH));
  const saveWidth = (key: string, width: number | null) => {
    setDragging(null);
    updateView(dbId, view.id, (current) => {
      const widths = { ...current.widths };
      if (width === null) delete widths[key];
      else widths[key] = width;
      return { ...current, widths };
    });
  };
  const resizer = (key: string) =>
    editable && (
      <ColumnResizer
        width={widthOf(key)}
        onResize={(width) => setDragging({ key, width })}
        onDone={(width) => saveWidth(key, width)}
        onReset={() => saveWidth(key, null)}
      />
    );
  const total =
    (showRowReorder ? ROW_REORDER_WIDTH : 0) +
    (editable ? SELECT_WIDTH : 0) +
    widthOf(TITLE_PROP) +
    props.reduce((sum, prop) => sum + widthOf(prop.id), 0) +
    (editable ? 36 : 0);
  const selectedCount = rows.filter((row) => selectedIds.has(row.id)).length;
  const allChecked = rows.length > 0 && selectedCount === rows.length;
  const someChecked = selectedCount > 0 && selectedCount < rows.length;
  const selectedActionRows = rows.filter((row) => selectedIds.has(row.id));
  const selectedActionRow = selectedActionRows.length === 1 ? selectedActionRows[0] : null;
  const tableActionDisabledReason = (action: DatabaseActionDef): string | null => {
    if (pendingTableActionId !== null) return 'pending';
    if (!editable) return 'unavailable';
    if (selectedIds.size !== 1 || !selectedActionRow) return 'selection';
    let session: ReturnType<typeof getSession>;
    try {
      session = getSession();
    } catch {
      return 'unavailable';
    }
    if (rowActionProblem(editable, session, getWorkspaceSessionGeneration(), dbId, [selectedActionRow.id]))
      return 'unavailable';
    if (action.disabledWhen) {
      const conditionProperty = database.properties.find(
        (property) => property.id === action.disabledWhen!.prop && property.type === 'checkbox',
      );
      if (!conditionProperty) return 'condition';
      try {
        if (matchesFilter(selectedActionRow, { id: action.id, ...action.disabledWhen }, database))
          return 'condition';
      } catch {
        return 'condition';
      }
    }
    return null;
  };
  const setTableActionPending = (actionId: string | null) => {
    pendingTableActionRef.current = actionId;
    setPendingTableActionId(actionId);
  };
  const makeCurrencyDistributionUndo = (
    observed: RowOperationPlan,
    session: ReturnType<typeof getSession>,
    generation: number,
    actionKey: string,
    attempts: Map<string, PendingCurrencyDistributionAttempt>,
    activeKeys: Set<string>,
    getAttempt: () => PendingCurrencyDistributionAttempt | null,
  ) => ({
    label: t('toasts.undo'),
    run: async () => {
      if (!isCurrentWorkspaceSession(session, generation) || session.isClosed || activeKeys.has(actionKey)) return;
      activeKeys.add(actionKey);
      try {
        const attempt = getAttempt();
        if (attempt?.undoPending) {
          if (!(await session.flush())) {
            toast(t('database.tableActionUndoNotSaved', {
              error: session.saveStatus.error ?? t('database.tableActionSavePending'),
            }), { tone: 'error', action: attempt.undo });
            return;
          }
          attempt.undoPending = false;
          if (attempts.get(actionKey) === attempt) attempts.delete(actionKey);
          for (const id of observed.rowIds) session.clearDefaultRowCreationPending(id);
          toast(t('database.tableActionUndoSaved'), { tone: 'info' });
          return;
        }
        const current = session.getState();
        const problem = rowUndoProblem(editableRef.current, session, generation, observed);
        if (problem) {
          toast(problem, { tone: 'error' });
          return;
        }
        const commands = planUndoRowOperation(current, observed, Date.now(), protectedRowIds(session));
        if (!commands.ok) {
          toast(commands.error, { tone: 'error' });
          return;
        }
        if (session.getState() !== current || !isCurrentWorkspaceSession(session, generation)) {
          toast(t('database.rowActionStale'), { tone: 'error' });
          return;
        }
        const applied = runRowCommands(commands.value);
        if (!applied.ok) return;
        const undoAttempt = getAttempt();
        if (undoAttempt) undoAttempt.undoPending = true;
        if (!(await session.flush())) {
          toast(t('database.tableActionUndoNotSaved', {
            error: session.saveStatus.error ?? t('database.tableActionSavePending'),
          }), { tone: 'error', ...(undoAttempt ? { action: undoAttempt.undo } : {}) });
          return;
        }
        if (undoAttempt) {
          undoAttempt.undoPending = false;
          if (attempts.get(actionKey) === undoAttempt) attempts.delete(actionKey);
        }
        for (const id of observed.rowIds) session.clearDefaultRowCreationPending(id);
        toast(t('database.tableActionUndoSaved'), { tone: 'info' });
      } finally {
        activeKeys.delete(actionKey);
      }
    },
  });
  const runCurrencyDistributionAction = (action: Extract<DatabaseActionDef, { type: 'distributeCurrency' }>) => {
    if (pendingTableActionRef.current !== null || runningTableActionRef.current !== null) return;
    const disabledReason = tableActionDisabledReason(action);
    if (disabledReason) return;
    const sourceRow = selectedActionRow;
    if (!sourceRow) return;
    let session: ReturnType<typeof getSession>;
    try {
      session = getSession();
    } catch {
      toast(t('database.rowActionUnavailable'), { tone: 'error' });
      return;
    }
    const generation = getWorkspaceSessionGeneration();
    const initialState = session.getState();
    const initialDatabase = initialState.pages[dbId];
    const initialSource = initialState.pages[sourceRow.id];
    if (!initialDatabase || !initialSource) {
      toast(t('database.rowActionStale'), { tone: 'error' });
      return;
    }
    const actionKey = tableActionAttemptKey(dbId, action.id, sourceRow.id);
    const activeKeys = activeTableActionKeysFor(session);
    if (activeKeys.has(actionKey)) return;
    const attempts = currencyDistributionAttemptsFor(session);
    const actionSnapshot = JSON.stringify(action);
    const schemaSnapshot = currencyDistributionSchemaSnapshot(initialDatabase.database);
    const priorAttempt = attempts.get(actionKey);
    if (priorAttempt?.undoPending) {
      if (activeKeys.has(actionKey)) return;
      activeKeys.add(actionKey);
      setTableActionPending(action.id);
      runningTableActionRef.current = action.id;
      void (async () => {
        try {
          if (!isCurrentWorkspaceSession(session, generation) || session.isClosed) return;
          const saved = await session.flush();
          if (!isCurrentWorkspaceSession(session, generation)) return;
          if (!saved) {
            toast(t('database.tableActionUndoNotSaved', {
              error: session.saveStatus.error ?? t('database.tableActionSavePending'),
            }), { tone: 'error', action: priorAttempt.undo });
            return;
          }
          priorAttempt.undoPending = false;
          if (attempts.get(actionKey) === priorAttempt) attempts.delete(actionKey);
          for (const id of priorAttempt.observed.rowIds) session.clearDefaultRowCreationPending(id);
          toast(t('database.tableActionUndoSaved'), { tone: 'info' });
        } finally {
          runningTableActionRef.current = null;
          if (pendingTableActionRef.current === action.id) setTableActionPending(null);
          activeKeys.delete(actionKey);
        }
      })();
      return;
    }
    let distribution: CurrencyDistributionPlan;
    if (priorAttempt) {
      const sourceSnapshot = tableActionPageSnapshot(session, sourceRow.id);
      const rowsUnchanged = reconcileCurrencyDistributionRows(priorAttempt, session);
      if (
        priorAttempt.actionSnapshot !== actionSnapshot ||
        priorAttempt.schemaSnapshot !== schemaSnapshot ||
        priorAttempt.sourceSnapshot !== sourceSnapshot ||
        !rowsUnchanged
      ) {
        toast(t('database.tableActionRowsPendingChanged'), { tone: 'error', action: priorAttempt.undo });
        return;
      }
      distribution = priorAttempt.distribution;
    } else {
      const planned = planCurrencyDistribution(
        initialState,
        dbId,
        sourceRow.id,
        action,
        newId,
        0,
      );
      if (!planned.ok) {
        toast(planned.error, { tone: 'error' });
        return;
      }
      distribution = planned.value;
    }
    const database = initialDatabase.database;
    const totalProperty = database?.properties.find((property) => property.id === action.totalProp);
    const amountProperty = database?.properties.find((property) => property.id === action.amountProp);
    if (!database || !totalProperty || !amountProperty) {
      toast(t('database.rowActionStale'), { tone: 'error' });
      return;
    }
    const amountPreview = distribution.amountValues.map((value, index) =>
      t('database.tableActionDistributePreviewRow', {
        index: index + 1,
        amount: formatCurrencyDistributionAmount(value, amountProperty),
      }),
    );
    const releaseActionLock = () => {
      if (pendingTableActionRef.current === action.id) setTableActionPending(null);
      activeKeys.delete(actionKey);
    };
    activeKeys.add(actionKey);
    setTableActionPending(action.id);
    confirmAction({
      title: t('database.tableActionConfirmTitle', { name: action.name }),
      body: t(distribution.usedRemainderFallback
        ? 'database.tableActionDistributeSmallAmountBody'
        : 'database.tableActionDistributeConfirmBody', {
        count: distribution.amountValues.length,
        row: displayTitle(sourceRow),
        database: displayTitle(initialDatabase),
        total: formatCurrencyDistributionAmount(distribution.totalCents / 100, totalProperty),
      }),
      details: amountPreview,
      confirmLabel: t('database.tableActionDistributeConfirm'),
      onCancel: releaseActionLock,
      onConfirm: () => {
        if (runningTableActionRef.current !== null) {
          releaseActionLock();
          return;
        }
        runningTableActionRef.current = action.id;
        return (async () => {
          const currentProblem = () => {
            if (!isCurrentWorkspaceSession(session, generation) || session.isClosed)
              return t('database.rowActionUnavailable');
            if (
              !rowIdsRef.current.includes(sourceRow.id) ||
              selectedIdsRef.current.size !== 1 ||
              !selectedIdsRef.current.has(sourceRow.id)
            ) return t('database.rowActionStale');
            const currentState = session.getState();
            const currentDatabase = currentState.pages[dbId];
            const currentSource = currentState.pages[sourceRow.id];
            const rowProblem = rowActionProblem(
              editableRef.current,
              session,
              generation,
              dbId,
              [sourceRow.id],
            );
            if (rowProblem) return rowProblem;
            const currentAction = currentDatabase?.database?.actions?.find((candidate) => candidate.id === action.id);
            if (
              currentState !== initialState || currentDatabase !== initialDatabase || currentSource !== initialSource ||
              !currentAction || JSON.stringify(currentAction) !== actionSnapshot
            ) return t('database.rowActionStale');
            if (action.disabledWhen) {
              const conditionProperty = currentDatabase.database?.properties.find(
                (property) => property.id === action.disabledWhen!.prop && property.type === 'checkbox',
              );
              if (!conditionProperty) return t('database.tableActionConditionChanged');
              try {
                if (matchesFilter(currentSource!, { id: action.id, ...action.disabledWhen }, currentDatabase.database!))
                  return t('database.tableActionConditionChanged');
              } catch {
                return t('database.tableActionConditionChanged');
              }
            }
            return null;
          };
          const reportPending = (attempt: PendingCurrencyDistributionAttempt, error: string) => {
            toast(t('database.tableActionRowsNotSaved', { error }), { tone: 'error', action: attempt.undo });
          };
          try {
            const problem = currentProblem();
            if (problem) {
              toast(problem, { tone: 'error' });
              return;
            }
            let attempt = attempts.get(actionKey);
            if (attempt) {
              const currentDatabase = session.getState().pages[dbId]?.database;
              const rowsUnchanged = reconcileCurrencyDistributionRows(attempt, session);
              if (
                attempt.actionSnapshot !== actionSnapshot ||
                attempt.schemaSnapshot !== currencyDistributionSchemaSnapshot(currentDatabase) ||
                attempt.sourceSnapshot !== tableActionPageSnapshot(session, sourceRow.id) ||
                !rowsUnchanged
              ) {
                toast(t('database.tableActionRowsPendingChanged'), { tone: 'error', action: attempt.undo });
                return;
              }
            } else {
              const plannedForExecution = planCurrencyDistribution(
                initialState,
                dbId,
                sourceRow.id,
                action,
                (() => {
                  let nextId = 0;
                  const rowIds = distribution.operation.rowIds;
                  return () => rowIds[nextId++]!;
                })(),
                Date.now(),
              );
              if (!plannedForExecution.ok) {
                toast(plannedForExecution.error, { tone: 'error' });
                return;
              }
              distribution = plannedForExecution.value;
              const applied = runRowCommands(distribution.operation.commands);
              if (!applied.ok) return;
              const observed = observeRowOperation(distribution.operation, session.getState());
              const rowSnapshots = Object.fromEntries(
                observed.rowIds.map((id) => [id, tableActionPageSnapshot(session, id)]),
              ) as Record<PageId, string | null>;
              let ownedAttempt: PendingCurrencyDistributionAttempt | null = null;
              const undo = makeCurrencyDistributionUndo(
                observed,
                session,
                generation,
                actionKey,
                attempts,
                activeKeys,
                () => ownedAttempt,
              );
              attempt = {
                actionSnapshot,
                sourceSnapshot: tableActionPageSnapshot(session, sourceRow.id) ?? '',
                schemaSnapshot,
                distribution,
                observed,
                rowSnapshots,
                undoPending: false,
                undo,
              };
              ownedAttempt = attempt;
              attempts.set(actionKey, attempt);
            }
            const saved = await session.flush();
            if (!isCurrentWorkspaceSession(session, generation)) return;
            if (!saved) {
              const currentDatabase = session.getState().pages[dbId]?.database;
              if (
                attempt.schemaSnapshot !== currencyDistributionSchemaSnapshot(currentDatabase) ||
                !reconcileCurrencyDistributionRows(attempt, session)
              ) {
                toast(t('database.tableActionRowsPendingChanged'), { tone: 'error', action: attempt.undo });
              } else {
                reportPending(attempt, session.saveStatus.error ?? t('database.tableActionSavePending'));
              }
              return;
            }
            const currentDatabase = session.getState().pages[dbId]?.database;
            if (
              attempt.schemaSnapshot !== currencyDistributionSchemaSnapshot(currentDatabase) ||
              !reconcileCurrencyDistributionRows(attempt, session)
            ) {
              toast(t('database.tableActionRowsPendingChanged'), { tone: 'error', action: attempt.undo });
              return;
            }
            if (attempts.get(actionKey) === attempt) attempts.delete(actionKey);
            for (const id of attempt.observed.rowIds) session.clearDefaultRowCreationPending(id);
            toast(t('database.tableActionRowsCreated', { count: attempt.distribution.amountValues.length }), {
              action: attempt.undo,
            });
            const focusId = [...attempt.observed.rowIds].reverse().find((id) => {
              const row = session.getState().pages[id];
              return row?.parentId === dbId && row.trashedAt === null;
            });
            if (focusId) setFocusNew(focusId);
          } catch (error) {
            if (!isCurrentWorkspaceSession(session, generation)) return;
            const attempt = attempts.get(actionKey);
            if (attempt) reportPending(attempt, error instanceof Error ? error.message : String(error));
            else toast(t('database.tableActionFailed', { error: error instanceof Error ? error.message : String(error) }), { tone: 'error' });
          } finally {
            runningTableActionRef.current = null;
            releaseActionLock();
          }
        })();
      },
    });
  };
  const runTableAction = (action: DatabaseActionDef) => {
    if (action.type === 'distributeCurrency') {
      runCurrencyDistributionAction(action);
      return;
    }
    if (pendingTableActionRef.current !== null || runningTableActionRef.current !== null) return;
    const disabledReason = tableActionDisabledReason(action);
    if (disabledReason) {
      if (disabledReason === 'unavailable' && selectedActionRow) {
        try {
          const session = getSession();
          const problem = rowActionProblem(
            editableRef.current,
            session,
            getWorkspaceSessionGeneration(),
            dbId,
            [selectedActionRow.id],
          );
          if (problem) toast(problem, { tone: 'error' });
        } catch {
          toast(t('database.rowActionUnavailable'), { tone: 'error' });
        }
      }
      return;
    }
    const sourceRow = selectedActionRow;
    if (!sourceRow) return;
    let session: ReturnType<typeof getSession>;
    try {
      session = getSession();
    } catch {
      toast(t('database.rowActionUnavailable'), { tone: 'error' });
      return;
    }
    const generation = getWorkspaceSessionGeneration();
    const initialState = session.getState();
    const initialDatabase = initialState.pages[dbId];
    const initialSource = initialState.pages[sourceRow.id];
    if (!initialDatabase || !initialSource) {
      toast(t('database.rowActionStale'), { tone: 'error' });
      return;
    }

    const actionKey = tableActionAttemptKey(dbId, action.id, sourceRow.id);
    const activeKeys = activeTableActionKeysFor(session);
    if (activeKeys.has(actionKey)) return;
    activeKeys.add(actionKey);
    const releaseActionLock = () => {
      if (pendingTableActionRef.current === action.id) setTableActionPending(null);
      activeKeys.delete(actionKey);
    };
    setTableActionPending(action.id);
    confirmAction({
      title: t('database.tableActionConfirmTitle', { name: action.name }),
      body: t('database.tableActionConfirmBody', {
        name: action.name,
        row: displayTitle(sourceRow),
        database: state.pages[dbId] ? displayTitle(state.pages[dbId]!) : t('database.tableActions'),
      }),
      confirmLabel: t('database.tableActionConfirm'),
      onCancel: releaseActionLock,
      onConfirm: () => {
        if (runningTableActionRef.current !== null) {
          releaseActionLock();
          return;
        }
        runningTableActionRef.current = action.id;
        return (async () => {
          let createdId: PageId | null = null;
          let requestedId: PageId | null = null;
          const actionSnapshot = JSON.stringify(action);
          const attempts = tableActionAttemptsFor(session);
          const finishWithError = (message: string, stagedId?: PageId) => {
            const stagedPage = stagedId ? session.getState().pages[stagedId] : undefined;
            const attempt = stagedId ? attempts.get(actionKey) : undefined;
            const relationDefaultPending = stagedId !== undefined &&
              session.pendingDefaultRowCreationIds.includes(stagedId);
            const undo = !relationDefaultPending && stagedPage?.parentId === dbId && stagedPage.trashedAt === null
              ? attempt && attempt.rowId === stagedId ? attempt.undo : undefined
              : undefined;
            const safeMessage = relationDefaultPending
              ? t('database.tableActionRetryBeforeUndo', {
                  error: session.saveStatus.error ?? t('database.tableActionSavePending'),
                })
              : message;
            toast(safeMessage, { tone: 'error', ...(undo ? { action: undo } : {}) });
          };
          const rememberAttempt = (rowId: PageId): boolean => {
            const existing = attempts.get(actionKey);
            if (existing) return existing.rowId === rowId;
            const row = session.getState().pages[rowId];
            const rowSnapshot = tableActionPageSnapshot(session, rowId);
            if (!row || row.parentId !== dbId || row.trashedAt !== null || !rowSnapshot) return false;
            attempts.set(actionKey, {
              rowId,
              actionSnapshot,
              rowSnapshot,
              undo: rowCreationUndoAction(dbId, rowId),
            });
            return true;
          };
          const currentActionProblem = (requireUnchangedDatabase: boolean): string | null => {
            if (!isCurrentWorkspaceSession(session, generation) || session.isClosed)
              return t('database.rowActionUnavailable');
            if (
              !rowIdsRef.current.includes(sourceRow.id) ||
              selectedIdsRef.current.size !== 1 ||
              !selectedIdsRef.current.has(sourceRow.id)
            ) return t('database.rowActionStale');
            const currentState = session.getState();
            const currentDatabase = currentState.pages[dbId];
            const currentSource = currentState.pages[sourceRow.id];
            const problem = rowActionProblem(
              editableRef.current,
              session,
              generation,
              dbId,
              [sourceRow.id],
            );
            if (problem) return problem;
            const currentDatabaseDef = currentDatabase?.database;
            const currentAction = currentDatabaseDef?.actions?.find((candidate) => candidate.id === action.id);
            if (!currentSource || !currentDatabaseDef || !currentAction || JSON.stringify(currentAction) !== actionSnapshot)
              return t('database.rowActionStale');
            if (action.disabledWhen) {
              const conditionProperty = currentDatabaseDef.properties.find(
                (property) => property.id === action.disabledWhen!.prop && property.type === 'checkbox',
              );
              if (!conditionProperty) return t('database.tableActionConditionChanged');
              try {
                if (matchesFilter(currentSource, { id: action.id, ...action.disabledWhen }, currentDatabaseDef))
                  return t('database.tableActionConditionChanged');
              } catch {
                return t('database.tableActionConditionChanged');
              }
            }
            if (requireUnchangedDatabase && currentDatabase !== initialDatabase) return t('database.rowActionStale');
            if (currentSource !== initialSource) return t('database.rowActionStale');
            return null;
          };
          try {
            const problem = currentActionProblem(true);
            if (problem) {
              toast(problem, { tone: 'error' });
              return;
            }

            let attempt = attempts.get(actionKey);
            if (attempt) {
              const pendingPage = session.getState().pages[attempt.rowId];
              if (!pendingPage || pendingPage.parentId !== dbId || pendingPage.trashedAt !== null) {
                attempts.delete(actionKey);
                attempt = undefined;
              } else if (
                attempt.actionSnapshot !== actionSnapshot ||
                tableActionPageSnapshot(session, attempt.rowId) !== attempt.rowSnapshot
              ) {
                finishWithError(t('database.tableActionPendingChanged'), attempt.rowId);
                return;
              }
            }
            if (attempt) {
              createdId = attempt.rowId;
            } else {
              requestedId = newId();
              createdId = await createRowAsync(dbId, {}, '', requestedId, {
                anchorRowId: sourceRow.id,
                placement: 'after',
                isAnchorVisible: () => rowIdsRef.current.includes(sourceRow.id),
                canCreate: () => currentActionProblem(false) === null,
                onStaged: rememberAttempt,
              });
              if (!isCurrentWorkspaceSession(session, generation)) return;
              const stagedRowExists = attempts.get(actionKey)?.rowId === requestedId;
              if (!createdId) {
                const pendingAttempt = attempts.get(actionKey);
                if (stagedRowExists) {
                  finishWithError(
                    t('database.tableActionNotSaved', {
                      error: session.saveStatus.error ?? t('database.tableActionSavePending'),
                    }),
                    requestedId,
                  );
                } else if (pendingAttempt) {
                  finishWithError(t('database.tableActionPendingChanged'), pendingAttempt.rowId);
                } else {
                  const actionProblem = currentActionProblem(false) ?? t('database.rowActionStale');
                  toast(t('database.tableActionFailed', { error: actionProblem }), { tone: 'error' });
                }
                return;
              }
            }

            const saved = await session.flush();
            if (!isCurrentWorkspaceSession(session, generation)) return;
            const createdPage = session.getState().pages[createdId];
            if (!saved) {
              finishWithError(
                t('database.tableActionNotSaved', {
                  error: session.saveStatus.error ?? t('database.tableActionSavePending'),
                }),
                createdId,
              );
              return;
            }
            if (!createdPage || createdPage.parentId !== dbId || createdPage.trashedAt !== null) {
              attempts.delete(actionKey);
              toast(t('database.tableActionFailed', { error: t('database.rowActionStale') }), { tone: 'error' });
              return;
            }
            if (attempts.get(actionKey)?.rowId === createdId && tableActionPageSnapshot(session, createdId) !== attempts.get(actionKey)?.rowSnapshot) {
              finishWithError(t('database.tableActionPendingChanged'), createdId);
              return;
            }
            const successfulAttempt = attempts.get(actionKey);
            attempts.delete(actionKey);
            session.clearDefaultRowCreationPending(createdId);
            const undo = successfulAttempt?.rowId === createdId
              ? successfulAttempt.undo
              : undefined;
            toast(t('database.rowCreated'), undo ? { action: undo } : {});
            setFocusNew(createdId);
          } catch (error) {
            if (!isCurrentWorkspaceSession(session, generation)) return;
            const message = error instanceof Error ? error.message : String(error);
            const stagedId = createdId ?? requestedId;
            finishWithError(
              t('database.tableActionNotSaved', { error: message }),
              stagedId ?? undefined,
            );
          } finally {
            runningTableActionRef.current = null;
            releaseActionLock();
          }
        })();
      },
    });
  };
  // the first columns the view keeps in place while the table scrolls sideways, each from where the ones
  // before it end. the row checkboxes stay in place with them
  const frozen = Math.min(viewFrozenColumnCount(view, columns), columns.length);
  const lead = (showRowReorder ? ROW_REORDER_WIDTH : 0) + (editable ? SELECT_WIDTH : 0);
  const stuck = (index: number, headerCell = false): React.CSSProperties | undefined => {
    if (index >= frozen) return undefined;
    let left = lead;
    for (let at = 0; at < index; at++) left += widthOf(keyOf(columns[at]!));
    return { position: 'sticky', left, zIndex: headerCell ? 3 : 2 };
  };
  const stuckClass = (index: number) =>
    index < frozen ? ` is-frozen${index === frozen - 1 ? ' is-frozen-last' : ''}` : '';
  const selectStuck = (headerCell = false): React.CSSProperties | undefined =>
    frozen > 0
      ? { position: 'sticky', left: showRowReorder ? ROW_REORDER_WIDTH : 0, zIndex: headerCell ? 3 : 2 }
      : undefined;
  const reorderStuck = (headerCell = false): React.CSSProperties | undefined =>
    frozen > 0 ? { position: 'sticky', left: 0, zIndex: headerCell ? 3 : 2 } : undefined;
  return (
    <div className="db-table-wrap">
      <table
        ref={tableRef}
        className={`db-table${editable ? ' is-filled' : ''}${isDraggingCells ? ' is-cell-dragging' : ''} is-row-${rowHeight}`}
        data-database-id={dbId}
        data-view-id={view.id}
        data-frozen-columns={frozen}
        data-row-height={rowHeight}
        style={{ width: total }}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          const target = event.target as HTMLElement;
          if (
            target.closest(
              '.db-col-select, .db-resize, thead, [data-action="db-row-expand"], .db-panel, [role="dialog"], [role="menu"]',
            )
          ) {
            return;
          }
          const cell = target.closest<HTMLTableCellElement>('td[data-row-id][data-col-id]');
          if (!cell || cell.closest('table') !== tableRef.current) return;
          const rowId = cell.dataset.rowId;
          const colId = cell.dataset.colId;
          if (!rowId || !colId) return;
          const coord: IdCellCoord = { rowId, colId };
          if (event.shiftKey) {
            event.preventDefault();
            handledShiftPointerRef.current = true;
            const activeCell =
              document.activeElement instanceof HTMLElement
                ? document.activeElement.closest<HTMLTableCellElement>('td[data-row-id][data-col-id]')
                : null;
            const fallbackCoord: IdCellCoord =
              activeCell &&
              activeCell.closest('table') === tableRef.current &&
              activeCell.dataset.rowId &&
              activeCell.dataset.colId
                ? { rowId: activeCell.dataset.rowId, colId: activeCell.dataset.colId }
                : coord;
            setCellRange((current) => ({ anchor: current?.anchor ?? fallbackCoord, focus: coord }));
            focusTableCell(coord, false);
            return;
          }
          handledShiftPointerRef.current = false;
          dragAnchorRef.current = coord;
          isDraggingRef.current = false;
          setCellRange({ anchor: coord, focus: coord });
        }}
        onClickCapture={(event) => {
          if (suppressClickRef.current) {
            suppressClickRef.current = false;
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          if (event.shiftKey) {
            const target = event.target as HTMLElement;
            if (
              target.closest(
                '.db-col-select, .db-resize, thead, [data-action="db-row-expand"], .db-panel, [role="dialog"], [role="menu"]',
              )
            ) {
              return;
            }
            const cell = target.closest<HTMLTableCellElement>('td[data-row-id][data-col-id]');
            if (!cell || cell.closest('table') !== tableRef.current) return;
            event.preventDefault();
            event.stopPropagation();
            if (!handledShiftPointerRef.current) {
              const rowId = cell.dataset.rowId;
              const colId = cell.dataset.colId;
              if (rowId && colId) {
                const coord: IdCellCoord = { rowId, colId };
                setCellRange((current) => ({ anchor: current?.anchor ?? coord, focus: coord }));
                focusTableCell(coord, false);
              }
            }
            handledShiftPointerRef.current = false;
          }
        }}
        onFocusCapture={(event) => {
          if (updatingRangeFocusRef.current || isDraggingRef.current) return;
          const target = event.target as HTMLElement;
          if (target.closest('[data-testid="grid-fill-handle"]')) return;
          if (target.closest('.db-col-select, thead, [data-action="db-row-expand"], .db-panel, [role="dialog"], [role="menu"]')) {
            return;
          }
          const cell = target.closest<HTMLTableCellElement>('td[data-row-id][data-col-id]');
          if (!cell || cell.closest('table') !== tableRef.current) return;
          const rowId = cell.dataset.rowId;
          const colId = cell.dataset.colId;
          if (!rowId || !colId) return;
          setCellRange({ anchor: { rowId, colId }, focus: { rowId, colId } });
        }}
        onCopy={(event) => {
          if ((event.target as HTMLElement).closest('tfoot')) return;
          if (!resolvedRange) return;
          if (!isMultiCellSelected && hasOriginTextSelection(event.target)) return;
          copySelectedCells(event.nativeEvent);
        }}
        onPaste={(event) => {
          const target = event.target;
          if (isOriginTextControl(target)) return;
          if (
            target instanceof Element &&
            target.closest(
              '[role="menu"], [role="listbox"], [role="dialog"], [data-col-menu], [data-view-toolbar], [data-view-settings]',
            )
          ) return;
          pasteSelectedCells(event.nativeEvent);
        }}
        onKeyDownCapture={(event) => {
          if (isImeComposingEvent(event.nativeEvent)) return;
          const target = event.target as HTMLElement;
          if (target.closest('tfoot')) return;
          if (target.closest('.db-col-select, thead, .db-panel, [role="dialog"], [role="menu"]')) return;
          if (
            isMultiCellSelected &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            !event.shiftKey &&
            (event.key === 'Delete' || event.key === 'Backspace')
          ) {
            event.preventDefault();
            event.stopPropagation();
            clearSelectedCells();
          }
        }}
        onKeyDown={(event) => {
          if (event.defaultPrevented) return;
          const target = event.target as HTMLElement;
          if (target.closest('tfoot')) return;
          if (target.closest('.db-col-select, thead, .db-panel, [role="dialog"], [role="menu"]')) return;
          const cell = target.closest<HTMLTableCellElement>('td[data-row-id][data-col-id]');
          if (!cell || cell.closest('table') !== tableRef.current) return;

          if (editable && target === cell) {
            const isNumberCell = cell.dataset.propType === 'number';
            const isTextOrTitleCell =
              cell.dataset.propType === 'text' || cell.dataset.colId === TITLE_PROP;
            if (isNumberCell || isTextOrTitleCell) {
              const startKeyEvent = {
                key: event.key,
                ctrlKey: event.ctrlKey,
                metaKey: event.metaKey,
                altKey: event.altKey,
                altGraph: event.getModifierState('AltGraph'),
                isComposing: event.nativeEvent.isComposing,
                keyCode: event.nativeEvent.keyCode,
              };
              const rowId = cell.dataset.rowId;
              const colId = cell.dataset.colId;
              if (isNumberCell) {
                const startKey = numberEditStartKey(startKeyEvent);
                if (startKey.kind === 'text') {
                  const trigger = cell.querySelector<HTMLButtonElement>(
                    'button.prop-number-display:not(:disabled)',
                  );
                  if (trigger) {
                    if (isMultiCellSelected && rowId && colId) {
                      setCellRange({ anchor: { rowId, colId }, focus: { rowId, colId } });
                    }
                    event.preventDefault();
                    event.stopPropagation();
                    trigger.dispatchEvent(
                      new CustomEvent(CELL_EDIT_START_EVENT, { detail: { text: startKey.text } }),
                    );
                    return;
                  }
                }
              } else {
                const startKey = cellEditStartKey(startKeyEvent);
                if (startKey.kind === 'text' || startKey.kind === 'composition') {
                  const control = cell.querySelector<HTMLInputElement | HTMLTextAreaElement>(
                    'input.db-title-input:not([readonly]):not(:disabled), input.prop-input:not([readonly]):not(:disabled), textarea.prop-input:not([readonly]):not(:disabled)',
                  );
                  if (control) {
                    if (isMultiCellSelected && rowId && colId) {
                      setCellRange({ anchor: { rowId, colId }, focus: { rowId, colId } });
                    }
                    control.focus({ preventScroll: true });
                    if (startKey.kind === 'text') {
                      event.preventDefault();
                      event.stopPropagation();
                      control.dispatchEvent(
                        new CustomEvent(CELL_EDIT_START_EVENT, { detail: { text: startKey.text } }),
                      );
                    }
                    return;
                  }
                }
              }
            }
          }

          if (isImeComposingEvent(event.nativeEvent)) return;

          const inText = isOriginTextControl(target);
          if (
            ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key) &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey
          ) {
            if (event.shiftKey) {
              const verticalInSingleLineInput =
                target instanceof HTMLInputElement &&
                (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
                cell.dataset.propType !== 'number' &&
                cell.dataset.propType !== 'datetime' &&
                cell.dataset.propType !== 'duration';
              if (isMultiCellSelected || !inText || verticalInSingleLineInput) {
                if (moveOrExpandCellRange(cell, event.key as CellRangeDirection, true)) {
                  event.preventDefault();
                  event.stopPropagation();
                }
              }
              return;
            }
            if (!inText) {
              if (moveOrExpandCellRange(cell, event.key as CellRangeDirection, false)) {
                event.preventDefault();
                event.stopPropagation();
              }
            }
            return;
          }

          const key = event.key.toLowerCase();
          if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && key === 'c') {
            if (!resolvedRange) return;
            if (!isMultiCellSelected && hasOriginTextSelection(target)) return;
            if (copySelectedCells()) {
              event.preventDefault();
              event.stopPropagation();
            }
            return;
          }

          if (
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            !event.shiftKey &&
            (event.key === 'Delete' || event.key === 'Backspace')
          ) {
            if (!resolvedRange || inText) return;
            event.preventDefault();
            event.stopPropagation();
            clearSelectedCells();
            return;
          }

          if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key === 'Escape') {
            if (cellRange && (isMultiCellSelected || !inText)) {
              const focusCoord = resolvedRange
                ? {
                    rowId: rowIds[resolvedRange.focus.rowIndex]!,
                    colId: colIds[resolvedRange.focus.colIndex]!,
                  }
                : cellRange.focus;
              setCellRange(null);
              focusTableCell(focusCoord, true);
              event.preventDefault();
              event.stopPropagation();
            }
            return;
          }

          if ((event.ctrlKey || event.metaKey) && !event.altKey && (key === 'z' || key === 'y')) {
            if (ownsUndo(target)) return;
            const redo = key === 'y' || event.shiftKey;
            const coord =
              cell.dataset.rowId && cell.dataset.colId
                ? { rowId: cell.dataset.rowId, colId: cell.dataset.colId }
                : null;
            pendingCellFocusRef.current = coord;
            event.preventDefault();
            event.stopPropagation();
            dispatchDatabaseHistory(dbId, view.id, redo ? 'redo' : 'undo');
          }
        }}
      >
        <colgroup>
          {showRowReorder && <col className="db-col-reorder" style={{ width: ROW_REORDER_WIDTH }} />}
          {editable && <col className="db-col-select" style={{ width: SELECT_WIDTH }} />}
          {columns.map((column) => (
            <col key={keyOf(column)} style={{ width: widthOf(keyOf(column)) }} />
          ))}
          {/* the add column takes whatever room is left, so the others keep the width they were given */}
          {editable && <col />}
        </colgroup>
        <thead>
          <tr>
            {showRowReorder && (
              <th
                scope="col"
                className={`db-col-reorder${frozen > 0 ? ' is-frozen' : ''}`}
                style={reorderStuck(true)}
                aria-label={t('database.reorderRows')}
              />
            )}
            {editable && (
              <th
                scope="col"
                className={`db-col-select${frozen > 0 ? ' is-frozen' : ''}`}
                style={selectStuck(true)}
              >
                <SelectAllCheckbox
                  checked={allChecked}
                  indeterminate={someChecked}
                  disabled={rows.length === 0}
                  onChange={(checked) =>
                    onToggleAll(
                      rows.map((row) => row.id),
                      checked,
                    )
                  }
                />
              </th>
            )}
            {columns.map((column, index) => {
              const key = keyOf(column);
              // a column is dragged by its header to another place, the name column too
              const drag = editable
                ? {
                    draggable: true,
                    onDragStart: (event: React.DragEvent) => {
                      if ((event.target as HTMLElement).closest('.db-resize')) return event.preventDefault();
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('text/x-morrow-column', key);
                      setMoving(key);
                    },
                    onDragEnd: () => setMoving(null),
                    onDragOver: (event: React.DragEvent) => {
                      if (moving) event.preventDefault();
                    },
                    onDrop: (event: React.DragEvent) => {
                      event.preventDefault();
                      if (moving) moveColumn(moving, key);
                      setMoving(null);
                    },
                  }
                : {};
              if (column === TITLE_PROP)
                return (
                  <th
                    key={key}
                    scope="col"
                    data-col-id={TITLE_PROP}
                    data-display-property={!database.displayPropertyId ? 'true' : undefined}
                    className={`db-col-title${moving === key ? ' is-moving' : ''}${stuckClass(index)}`}
                    style={stuck(index, true)}
                    {...drag}
                  >
                    <div className="db-header-row">
                      <button
                        type="button"
                        className="db-header db-title-header"
                        disabled={!editable}
                        onClick={(event) => {
                          setHeader(null);
                          setInserting(null);
                          setTitleMenuAnchor(event.currentTarget);
                        }}
                      >
                        {titleLabel}
                      </button>
                      {!database.displayPropertyId && <DefaultDisplayIndicator />}
                    </div>
                    {resizer(TITLE_PROP)}
                  </th>
                );
              return (
                <th
                  key={key}
                  scope="col"
                  data-col-id={column.id}
                  data-display-property={database.displayPropertyId === column.id ? 'true' : undefined}
                  className={`${moving === key ? 'is-moving' : ''}${stuckClass(index)}` || undefined}
                  style={stuck(index, true)}
                  {...drag}
                >
                  <div className="db-header-row">
                    <button
                      type="button"
                      className="db-header"
                      disabled={!editable}
                      onClick={(event) => {
                        setTitleMenuAnchor(null);
                        setInserting(null);
                        setHeader({ prop: column, anchor: event.currentTarget });
                      }}
                    >
                      {column.icon && (
                        <span className="db-header-icon" aria-hidden="true">
                          <Emoji emoji={column.icon} />
                        </span>
                      )}
                      <span className="db-header-name">{column.name}</span>
                    </button>
                    {database.displayPropertyId === column.id && <DefaultDisplayIndicator />}
                    {column.description?.trim() && (
                      <ColumnDescription
                        propId={column.id}
                        propName={column.name}
                        description={column.description.trim()}
                      />
                    )}
                  </div>
                  {resizer(column.id)}
                </th>
              );
            })}
            {editable && (
              <th className="db-col-add">
                <button
                  type="button"
                  className="icon-button tiny"
                  aria-label={t('page.addAProperty')}
                  onClick={(event) => setAdding(event.currentTarget)}
                >
                  <Plus size={13} />
                </button>
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => {
            const isSelected = editable && selectedIds.has(row.id);
            const isExpanded = Boolean(expandedByView[`${view.id}:${row.id}`]);
            const rowClass = `${isSelected ? 'is-selected' : ''}${isExpanded ? ' is-row-expanded' : ''}`.trim();
            const rowStyle = conditionalFormatCssStyle(resolveConditionalFormatForRow(row, view, database, state));
            const isReorderSource = rowReorderPreview?.sourceIds.has(row.id) ?? false;
            const reorderPlacement = rowReorderPreview?.anchorRowId === row.id
              ? rowReorderPreview.placement ?? undefined
              : undefined;
            return (
              <tr
                key={row.id}
                className={rowClass || undefined}
                data-row-id={row.id}
                data-expanded={isExpanded ? 'true' : undefined}
                data-row-reorder-source={isReorderSource ? 'true' : undefined}
                data-row-reorder-placement={reorderPlacement}
                style={rowStyle}
                onKeyDown={(event) => {
                  const target = event.target;
                  const inPlainTextInput =
                    target instanceof HTMLInputElement && target.closest('td')?.dataset.propType === 'text';
                  if (
                    !event.nativeEvent.isComposing &&
                    event.nativeEvent.keyCode !== 229 &&
                    event.shiftKey &&
                    event.key === 'Enter' &&
                    !event.ctrlKey &&
                    !event.metaKey &&
                    !event.altKey &&
                    !(target instanceof HTMLTextAreaElement) &&
                    !inPlainTextInput
                  ) {
                    event.preventDefault();
                    toggleExpandedRow(row.id);
                  }
                }}
              >
                {showRowReorder && (
                  <td
                    className={`db-col-reorder${frozen > 0 ? ' is-frozen' : ''}`}
                    style={{ ...rowStyle, ...(reorderStuck(false) ?? {}) }}
                  >
                    {!rowReorderBlockedIds.has(row.id) && (
                      <button
                        type="button"
                        className="db-row-reorder-handle"
                        data-testid="row-reorder-handle"
                        aria-label={t('database.rowReorderHandle', { title: displayTitle(row) })}
                        title={t('database.rowReorderHandle', { title: displayTitle(row) })}
                        disabled={selectedIds.has(row.id) && rowReorderSelectionBlocked}
                        tabIndex={-1}
                        onPointerDown={(event) => onRowReorderPointerDown(row.id, event)}
                      >
                        <GripVertical size={14} aria-hidden="true" />
                      </button>
                    )}
                  </td>
                )}
                {editable && (
                  <td className={`db-col-select${frozen > 0 ? ' is-frozen' : ''}`} style={{ ...rowStyle, ...(selectStuck(false) ?? {}) }}>
                    <input
                      type="checkbox"
                      className="prop-checkbox db-row-checkbox"
                      aria-label={t('database.selectRow', { title: displayTitle(row) })}
                      checked={isSelected}
                      onClick={(event) => {
                        shiftKeyRef.current = event.shiftKey;
                      }}
                      onChange={() => {
                        const shift = shiftKeyRef.current;
                        shiftKeyRef.current = false;
                        onToggleRow(row.id, shift);
                      }}
                    />
                  </td>
                )}
                {columns.map((column, index) => {
                  const colId = keyOf(column);
                  const inCellRange = resolvedRange
                    ? isCellInRange(resolvedRange.bounds, rowIndex, index)
                    : false;
                  const isCellAnchor = resolvedRange
                    ? rowIndex === resolvedRange.anchor.rowIndex && index === resolvedRange.anchor.colIndex
                    : false;
                  const isCellFocus = resolvedRange
                    ? rowIndex === resolvedRange.focus.rowIndex && index === resolvedRange.focus.colIndex
                    : false;
                  const fillPreviewValue = gridFillPreviewValues.get(`${row.id}\0${colId}`);
                  const isFillPreview = fillPreviewValue !== undefined;
                  const isFillHandleCell = Boolean(
                    fillCanStart &&
                    resolvedRange &&
                    column !== TITLE_PROP &&
                    rowIndex === resolvedRange.bounds.rowEnd &&
                    index === resolvedRange.bounds.colEnd,
                  );
                  const rangeClasses = `${inCellRange ? ' is-cell-selected' : ''}${isCellAnchor ? ' is-cell-anchor' : ''}${isCellFocus ? ' is-cell-focus' : ''}${isFillPreview ? ' is-fill-preview' : ''}${isFillHandleCell ? ' db-fill-anchor' : ''}`;
                  const rangeAttrs = {
                    tabIndex: -1,
                    'data-row-id': row.id,
                    'data-col-id': colId,
                    'data-row-index': rowIndex,
                    'data-col-index': index,
                    'data-cell-selected': inCellRange ? 'true' : undefined,
                    'data-cell-anchor': isCellAnchor ? 'true' : undefined,
                    'data-cell-focus': isCellFocus ? 'true' : undefined,
                    'data-fill-preview-value': fillPreviewValue,
                  } as const;
                  return column === TITLE_PROP ? (
                    <td
                      key={TITLE_PROP}
                      {...rangeAttrs}
                      className={`db-col-title${stuckClass(index)}${rangeClasses}`}
                      style={{ ...conditionalFormatCssStyle(resolveConditionalFormatForCell(row, TITLE_PROP, view, database, state)), ...(stuck(index, false) ?? {}) }}
                    >
                      <RowTitle
                        row={row}
                        titleLabel={titleLabel}
                        editable={editable}
                        autoFocus={focusNew === row.id || focusRequest?.rowId === row.id}
                        focusKey={
                          focusRequest?.rowId === row.id
                            ? `request:${focusRequest.token}`
                            : focusNew === row.id
                              ? `new:${focusNew}`
                              : undefined
                        }
                        tableRef={tableRef}
                        expanded={isExpanded}
                        onToggleExpand={() => toggleExpandedRow(row.id)}
                      />
                    </td>
                  ) : (
                    <td
                      key={column.id}
                      {...rangeAttrs}
                      data-prop-type={column.type}
                      className={
                        // a tick box sits in the middle of its column, against the left edge it looked cramped
                        `${column.type === 'checkbox' ? 'db-col-checkbox' : ''}${stuckClass(index)}${rangeClasses}`.trim() ||
                        undefined
                      }
                      style={{ ...conditionalFormatCssStyle(resolveConditionalFormatForCell(row, column.id, view, database, state)), ...(stuck(index, false) ?? {}) }}
                    >
                      <PropertyInput
                        dbId={dbId}
                        prop={column}
                        row={row}
                        editable={editable && column.fillMode !== 'calculated'}
                        expanded={isExpanded}
                      />
                      {isFillHandleCell && (
                        <button
                          type="button"
                          className="db-fill-handle"
                          data-testid="grid-fill-handle"
                          aria-label={t('database.fillHandle')}
                          title={t('database.fillHandle')}
                          onPointerDown={beginGridFill}
                          onClick={(event) => {
                            if (event.detail === 0) beginGridFill();
                          }}
                        />
                      )}
                    </td>
                  );
                })}
                {editable && <td style={rowStyle} />}
              </tr>
            );
          })}
        </tbody>
        {(editable || footerResults.length > 0) && (
          <tfoot>
            {editable && (
              <tr className="db-footer-new-row" data-footer-new-row="true">
                {showRowReorder && (
                  <td
                    className={`db-col-reorder${frozen > 0 ? ' is-frozen' : ''}`}
                    style={reorderStuck(false)}
                  />
                )}
                <td className={`db-col-select${frozen > 0 ? ' is-frozen' : ''}`} style={selectStuck(false)} />
                {columns.map((column, index) => {
                  const columnId = keyOf(column);
                  return (
                    <td
                      key={columnId}
                      data-col-id={columnId}
                      className={
                        `${column === TITLE_PROP ? 'db-col-title' : ''}${stuckClass(index)}`.trim() || undefined
                      }
                      style={stuck(index, false)}
                    >
                      {column === TITLE_PROP && (
                        <button
                          type="button"
                          className="db-new-row"
                          onClick={() => {
                            const capturedSession = getSession();
                            const generation = getWorkspaceSessionGeneration();
                            void createRowAsync(dbId).then((id) => {
                              if (!id || !isCurrentWorkspaceSession(capturedSession, generation)) return;
                              const action = rowCreationUndoAction(dbId, id);
                              toast(t('database.rowCreated'), action ? { action } : {});
                              setFocusNew(id);
                            });
                          }}
                        >
                          <Plus size={14} /> {t('database.new')}
                        </button>
                      )}
                    </td>
                  );
                })}
                <td />
              </tr>
            )}
            {footerResults.length > 0 && (
              <tr className="db-footer-calculations" aria-label={t('database.footerResults')}>
                {showRowReorder && <td className={`db-col-reorder${frozen > 0 ? ' is-frozen' : ''}`} style={reorderStuck(false)} />}
                {editable && (
                  <td className={`db-col-select${frozen > 0 ? ' is-frozen' : ''}`} style={selectStuck(false)} />
                )}
                {columns.map((column, index) => {
                  const columnId = keyOf(column);
                  const result = footerResultByColumn.get(columnId);
                  const display = result
                    ? formatFooterCalculationResult(
                        result,
                        result.calculation,
                        result.column,
                        dateLocale(),
                        view.summaries !== undefined,
                      )
                    : '';
                  return (
                    <td
                      key={columnId}
                      data-col-id={columnId}
                      className={`${column === TITLE_PROP ? 'db-col-title' : ''}${stuckClass(index)} db-footer-cell`.trim()}
                      style={stuck(index, false)}
                      data-footer-column-id={columnId}
                      data-footer-calculation={result?.calculation}
                    >
                      {result && (
                        <output
                          className="db-footer-value"
                          data-footer-value={String(result.value)}
                          aria-label={t('database.footerResult', {
                            calculation: footerCalculationLabel(result.calculation),
                            value: display,
                          })}
                          title={result.error ?? footerCalculationLabel(result.calculation)}
                        >
                          {display}
                        </output>
                      )}
                    </td>
                  );
                })}
                {editable && <td />}
              </tr>
            )}
          </tfoot>
        )}
      </table>
      {gridFill && !gridFill.dragging && (
        <div className="db-fill-controls" data-testid="grid-fill-preview" role="group" aria-label={t('database.fillHandle')}>
          <span className="db-fill-preview-count" data-testid="grid-fill-preview-count" role="status">
            {gridFillStale
              ? t('database.fillStale')
              : gridFill.plan?.ok
                ? t('database.fillPreview', { count: gridFill.plan.value.affectedCells })
                : t('database.fillUnavailable')}
          </span>
          <button
            type="button"
            data-testid="grid-fill-copy"
            aria-pressed={gridFill.mode === 'copy'}
            disabled={gridFillStale}
            onClick={() => setOriginGridFillMode('copy')}
          >
            {t('database.fillCopy')}
          </button>
          <button
            type="button"
            data-testid="grid-fill-sequence"
            aria-pressed={gridFill.mode === 'sequence'}
            disabled={gridFillStale || !gridFill.plan?.ok || !gridFill.plan.value.canSequence}
            onClick={() => setOriginGridFillMode('sequence')}
          >
            {t('database.fillSequence')}
          </button>
          <button
            type="button"
            data-testid="grid-fill-apply"
            disabled={gridFillStale || !gridFill.plan?.ok}
            onClick={applyOriginGridFill}
          >
            {t('database.fillApply')}
          </button>
          <button type="button" data-testid="grid-fill-cancel" onClick={cancelOriginGridFill}>
            {t('database.fillCancel')}
          </button>
        </div>
      )}
      {!!database.actions?.length && (
        <div className="db-table-action-buttons" role="group" aria-label={t('database.tableActions')}>
          {database.actions.map((action) => {
            const disabledReason = tableActionDisabledReason(action);
            const disabledTitle = disabledReason === 'condition'
              ? t('database.tableActionDisabledByCondition')
              : disabledReason === 'selection'
                ? t('database.tableActionSelectOne')
                : disabledReason === 'pending'
                  ? t('database.tableActionWaiting')
                  : disabledReason === 'unavailable'
                    ? t('database.rowActionUnavailable')
                    : undefined;
            return (
              <button
                key={action.id}
                type="button"
                className="button small db-table-action-button"
                aria-label={action.name}
                aria-description={disabledTitle}
                aria-busy={disabledReason === 'pending'}
                title={disabledTitle ?? action.name}
                data-action={`table-action-${action.id}`}
                data-disabled-reason={disabledReason ?? undefined}
                disabled={disabledReason !== null}
                onClick={() => runTableAction(action)}
              >
                {disabledReason === 'pending' ? <Zap size={13} /> : <Play size={13} />}
                {action.name}
              </button>
            );
          })}
        </div>
      )}
      {titleMenuAnchor && (
        <TitleColumnSettings
          dbId={dbId}
          database={database}
          view={view}
          anchor={titleMenuAnchor}
          onInsertColumn={(position) => {
            const anchor = titleMenuAnchor;
            setTitleMenuAnchor(null);
            setInserting({ anchorKey: TITLE_PROP, position, anchor });
          }}
          onClose={() => setTitleMenuAnchor(null)}
        />
      )}
      {header && (
        <PropertySettings
          dbId={dbId}
          database={database}
          prop={header.prop}
          view={view}
          anchor={header.anchor}
          onInsertColumn={(position) => {
            const anchor = header.anchor;
            const anchorKey = header.prop.id;
            setHeader(null);
            setInserting({ anchorKey, position, anchor });
          }}
          onRequestFormat={(propId) => {
            onRequestFormat(propId);
            setHeader(null);
          }}
          onClose={() => setHeader(null)}
        />
      )}
      {inserting && (
        <InsertColumnPopover
          dbId={dbId}
          database={database}
          view={view}
          anchor={inserting.anchor}
          anchorKey={inserting.anchorKey}
          position={inserting.position}
          onClose={() => setInserting(null)}
        />
      )}
      {adding && (
        <Popover
          anchor={adding}
          onClose={() => setAdding(null)}
          label={t('database.newProperty')}
          className="db-panel"
        >
          <NewProperty dbId={dbId} database={database} onDone={() => setAdding(null)} />
        </Popover>
      )}
    </div>
  );
}

function firstDocImage(node: DocNode | undefined): string | null {
  if (!node) return null;
  if (node.type === 'image' && typeof node.attrs?.fileId === 'string') return node.attrs.fileId;
  for (const child of node.content ?? []) {
    const found = firstDocImage(child);
    if (found) return found;
  }
  return null;
}

function Card({
  row,
  props,
  database,
  cover,
}: {
  row: PageMeta;
  props: PropDef[];
  database: DatabaseDef;
  cover?: boolean;
}) {
  const state = useWorkspace();
  const doc = state.docs[row.id];
  const coverGradient = row.cover?.startsWith('gradient-') ? row.cover : null;
  const coverFileId = useMemo(() => {
    if (coverGradient) return null;
    if (row.cover) return row.cover;
    return firstDocImage(doc);
  }, [coverGradient, row.cover, doc]);
  const showCover = Boolean(cover || coverGradient || coverFileId);
  const [loadedImage, setLoadedImage] = useState<{ fileId: string; url: string | null } | null>(null);
  const progress = useMemo(() => taskProgress(doc), [doc]);
  useEffect(() => {
    if (!showCover || !coverFileId) return;
    let live = true;
    void fileUrl(coverFileId).then((url) => {
      if (live) setLoadedImage({ fileId: coverFileId, url });
    });
    return () => {
      live = false;
    };
  }, [showCover, coverFileId]);
  const image = coverFileId && loadedImage?.fileId === coverFileId ? loadedImage.url : null;
  return (
    <button type="button" className="db-card" onClick={() => openPage(row.id)}>
      {showCover &&
        (coverGradient ? (
          <span className={`db-cover cover-${coverGradient}`} data-cover={coverGradient} />
        ) : (
          <span className="db-cover" data-cover={coverFileId ?? undefined}>
            {image ? (
              <img
                src={image}
                alt=""
                style={row.cover && !row.cover.startsWith('gradient-') ? { objectPosition: `center ${row.coverPosition}%` } : undefined}
              />
            ) : (
              <span className="db-cover-empty" />
            )}
          </span>
        ))}
      <span className="db-card-title">
        {row.icon && <Emoji emoji={row.icon} className="db-card-icon" />}
        {databaseRowLabel(state, row)}
      </span>
      <span className="db-card-props">
        {props.map((prop) => (
          <PropertyDisplay key={prop.id} prop={prop} value={valueOf(row, prop.id, database)} />
        ))}
      </span>
      {progress.total > 0 && (
        <span
          className="db-progress"
          title={t('database.tasksDone', { done: progress.done, total: progress.total })}
        >
          <span className="db-progress-bar">
            <span style={{ width: `${Math.round((progress.done / progress.total) * 100)}%` }} />
          </span>
          <span className="db-progress-label">
            {progress.done}/{progress.total}
          </span>
        </span>
      )}
    </button>
  );
}

// how many of the checklist items in a page are ticked
function taskProgress(doc: DocNode | undefined): { done: number; total: number } {
  let done = 0;
  let total = 0;
  const visit = (node: DocNode) => {
    if (node.type === 'taskItem') {
      total++;
      if (node.attrs?.checked === true) done++;
    }
    for (const child of node.content ?? []) visit(child);
  };
  if (doc) visit(doc);
  return { done, total };
}

const DRAG = 'application/x-morrow-row';

function BoardView({ dbId, database, view, rows, props, editable }: ViewProps) {
  const prop = database.properties.find((candidate) => candidate.id === view.groupBy);
  // an empty column for rows without a value only adds noise. the view's order and hidden groups count too
  const groups = arrangeGroups(groupRows(rows, view.groupBy, database), view).filter(
    (group) => group.key !== null || group.rows.length > 0,
  );
  const [over, setOver] = useState<string | null>(null);
  if (!prop) return <p className="muted db-hint">{t('database.boardHint')}</p>;
  const shown = props.filter((item) => item.id !== prop.id);
  const valueFor = (key: string | null): PropValue => {
    if (prop.type === 'checkbox') return key === 'true';
    if (key === null) return null;
    return prop.type === 'multiSelect' ? [key] : key;
  };
  return (
    <div className="db-board">
      {groups.map((group) => {
        const key = group.key ?? '__none';
        return (
          <section
            key={key}
            className={`db-column color-${group.color ?? 'gray'}${over === key ? ' is-over' : ''}`}
            aria-label={group.label}
            onDragOver={(event) => {
              if (!editable || !event.dataTransfer.types.includes(DRAG)) return;
              event.preventDefault();
              setOver(key);
            }}
            onDragLeave={() => setOver((current) => (current === key ? null : current))}
            onDrop={(event) => {
              setOver(null);
              const id = event.dataTransfer.getData(DRAG);
              if (id) setValue(id, prop.id, valueFor(group.key));
            }}
          >
            <header className="db-column-head">
              <span className="db-column-dot" aria-hidden="true" />
              <Chip option={{ name: group.label, color: group.color }} />
              <span className="muted small">{group.rows.length}</span>
            </header>
            {group.rows.map((row) => (
              <div
                key={row.id}
                draggable={editable}
                onDragStart={(event) => {
                  event.dataTransfer.setData(DRAG, row.id);
                  event.dataTransfer.effectAllowed = 'move';
                }}
              >
                <Card row={row} props={shown} database={database} />
              </div>
            ))}
            {editable && (
              <button
                type="button"
                className="db-new-row"
                onClick={() => void newRowAndOpen(dbId, { [prop.id]: valueFor(group.key) })}
              >
                <Plus size={13} /> {t('database.new')}
              </button>
            )}
          </section>
        );
      })}
    </div>
  );
}

function CalendarView({ dbId, database, view, rows, props, editable }: ViewProps) {
  const state = useWorkspace();
  const [month, setMonth] = useState(() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1);
  });
  const [over, setOver] = useState<string | null>(null);
  const { weekStart } = usePreferences();
  const prop = database.properties.find((candidate) => candidate.id === view.dateProp);
  if (!prop) return <p className="muted db-hint">{t('database.calendarHint')}</p>;
  const canEditDate = editable && prop.fillMode !== 'calculated';
  const shown = props.filter((item) => item.id !== prop.id);
  const start = new Date(month);
  start.setDate(1 - ((month.getDay() - weekStart + 7) % 7));
  const days = Array.from(
    { length: 42 },
    (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i),
  );
  const byDay = new Map<string, PageMeta[]>();
  for (const row of rows) {
    const value = valueOf(row, prop.id, database);
    if (typeof value === 'string') {
      const dayKey =
        prop.type === 'datetime'
          ? dateTimeCalendarDay(value, prop.timezone)
          : isValidCivilDate(value)
            ? value
            : null;
      if (dayKey) byDay.set(dayKey, [...(byDay.get(dayKey) ?? []), row]);
    }
  }
  const calendarValueForDay = (dayKey: string): string => {
    if (prop.type === 'datetime') {
      const parsed = parseDateTimeInput(`${dayKey}T09:00`, prop.timezone);
      if (parsed.ok && parsed.value) return parsed.value;
    }
    return dayKey;
  };
  const today = dateKey(new Date());
  const shift = (delta: number) => setMonth(new Date(month.getFullYear(), month.getMonth() + delta, 1));
  return (
    <div className="db-calendar">
      <header className="db-calendar-head">
        <h3>{month.toLocaleDateString(dateLocale(), { month: 'long', year: 'numeric' })}</h3>
        <button
          type="button"
          className="icon-button small"
          aria-label={t('database.previousMonth')}
          onClick={() => shift(-1)}
        >
          <ChevronLeft size={15} />
        </button>
        <button
          type="button"
          className="button small"
          onClick={() => setMonth(new Date(new Date().getFullYear(), new Date().getMonth(), 1))}
        >
          {t('sidebar.today')}
        </button>
        <button
          type="button"
          className="icon-button small"
          aria-label={t('database.nextMonth')}
          onClick={() => shift(1)}
        >
          <ChevronRight size={15} />
        </button>
        <span className="db-calendar-files">
          <button
            type="button"
            className="button small"
            title={t('database.exportIcsHint')}
            onClick={() => exportIcs(dbId, prop.id, rows)}
          >
            <Download size={14} /> .ics
          </button>
          {canEditDate && (
            <button
              type="button"
              className="button small"
              title={t('database.importIcsHint')}
              onClick={() => void importIcs(dbId, prop.id)}
            >
              <Upload size={14} /> .ics
            </button>
          )}
        </span>
      </header>
      <div className="db-calendar-grid" role="grid">
        {days.slice(0, 7).map((day) => (
          <div key={day.toISOString()} className="db-weekday" role="columnheader">
            {day.toLocaleDateString(dateLocale(), { weekday: 'short' })}
          </div>
        ))}
        {days.map((day) => {
          const key = dateKey(day);
          const inMonth = day.getMonth() === month.getMonth();
          return (
            <div
              key={key}
              role="gridcell"
              className={`db-day${inMonth ? '' : ' is-outside'}${key === today ? ' is-today' : ''}${over === key ? ' is-over' : ''}`}
              onDragOver={(event) => {
                if (!canEditDate || !event.dataTransfer.types.includes(DRAG)) return;
                event.preventDefault();
                setOver(key);
              }}
              onDragLeave={() => setOver((current) => (current === key ? null : current))}
              onDrop={(event) => {
                setOver(null);
                if (!canEditDate) return;
                const id = event.dataTransfer.getData(DRAG);
                if (id) setValue(id, prop.id, calendarValueForDay(key));
              }}
            >
              <span className="db-day-number">{day.getDate()}</span>
              {(byDay.get(key) ?? []).map((row) => (
                <button
                  key={row.id}
                  type="button"
                  className="db-event"
                  draggable={canEditDate}
                  onDragStart={(event) => event.dataTransfer.setData(DRAG, row.id)}
                  onClick={() => openPage(row.id)}
                >
                  <span className="db-event-title">
                    {row.icon && <Emoji emoji={row.icon} className="db-card-icon" />}
                    {databaseRowLabel(state, row)}
                  </span>
                  {shown.length > 0 && (
                    <span className="db-event-props">
                      {shown.map((item) => (
                        <PropertyDisplay key={item.id} prop={item} value={valueOf(row, item.id, database)} />
                      ))}
                    </span>
                  )}
                </button>
              ))}
              {canEditDate && (
                <button
                  type="button"
                  className="db-day-add"
                  aria-label={t('database.newRowOn', { date: day.toLocaleDateString(dateLocale()) })}
                  onClick={() => void newRowAndOpen(dbId, { [prop.id]: calendarValueForDay(key) })}
                >
                  <Plus size={12} />
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ListView({ rows, props, database }: { rows: PageMeta[]; props: PropDef[]; database: DatabaseDef }) {
  const state = useWorkspace();
  return (
    <ul className="link-list db-list">
      {rows.map((row) => (
        <li key={row.id}>
          <button type="button" className="link-row" onClick={() => openPage(row.id)}>
            <span className="tree-icon">
              <PageIcon page={row} />
            </span>
            <span className="link-row-title">{databaseRowLabel(state, row)}</span>
            <span className="db-card-props">
              {props.map((prop) => (
                <PropertyDisplay key={prop.id} prop={prop} value={valueOf(row, prop.id, database)} />
              ))}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function GalleryView({
  rows,
  props,
  database,
}: {
  rows: PageMeta[];
  props: PropDef[];
  database: DatabaseDef;
}) {
  return (
    <div className="db-gallery">
      {rows.map((row) => (
        <Card key={row.id} row={row} props={props} database={database} cover />
      ))}
    </div>
  );
}

function DatabaseDependenciesPanel({
  database,
  map,
  onOpenPage,
}: {
  database: DatabaseDef;
  map: DatabaseDependencyMap;
  onOpenPage: (pageId: PageId) => void;
}) {
  const propNames = useMemo(
    () => new Map(database.properties.map((prop) => [prop.id, prop.name])),
    [database.properties],
  );
  const summaryParts = [
    map.linkedViews.length > 0 ? `${t('database.dependenciesLinkedViews')}: ${map.linkedViews.length}` : null,
    map.officialEmbeds.length > 0
      ? `${t('database.dependenciesOfficialEmbeds')}: ${map.officialEmbeds.length}`
      : null,
    map.incomingRelations.length > 0
      ? `${t('database.dependenciesIncomingRelations')}: ${map.incomingRelations.length}`
      : null,
    map.formulas.length > 0 ? `${t('database.dependenciesFormulas')}: ${map.formulas.length}` : null,
  ].filter(Boolean);

  return (
    <div className="db-dependencies-popover" data-db-dependencies-panel="true">
      <p className="db-dependency-title">
        <strong>{t('database.dependenciesTitle')}</strong>
      </p>
      {!map.hasDependencies ? (
        <p className="muted small">{t('database.dependenciesNone')}</p>
      ) : (
        <>
          {map.hasExternalImpact && (
            <p className="db-dependency-alert" role="status" data-db-dependencies-warning="true">
              {t('database.dependenciesDeleteWarning', {
                count: map.totalImpactCount,
                summary: summaryParts.join(' · '),
              })}
            </p>
          )}
          {map.linkedViews.length > 0 && (
            <div className="db-dependency-group" data-dependency-section="linked-views">
              <strong className="db-dependency-heading">
                {t('database.dependenciesLinkedViews')} ({map.linkedViews.length})
              </strong>
              <ul className="db-dependency-list">
                {map.linkedViews.map((item) => {
                  const refs = item.referencedPropertyIds
                    .map((id) => propNames.get(id) ?? id)
                    .join(', ');
                  return (
                    <li key={`${item.pageId}:${item.viewId}`} className="db-dependency-row">
                      <span>
                        {item.pageTitle} → {item.title || item.viewId}
                        {refs ? ` [${refs}]` : ''}
                      </span>
                      <button
                        type="button"
                        className="link-button"
                        onClick={() => onOpenPage(item.pageId)}
                      >
                        {t('database.dependenciesOpenPage')}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {map.officialEmbeds.length > 0 && (
            <div className="db-dependency-group" data-dependency-section="official-embeds">
              <strong className="db-dependency-heading">
                {t('database.dependenciesOfficialEmbeds')} ({map.officialEmbeds.length})
              </strong>
              <ul className="db-dependency-list">
                {map.officialEmbeds.map((item, idx) => (
                  <li key={`${item.pageId}:${item.anchor ?? idx}`} className="db-dependency-row">
                    <span>
                      {item.pageTitle} → ![[{item.label}
                      {item.anchor ? `#${item.anchor}` : ''}]]
                    </span>
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => onOpenPage(item.pageId)}
                    >
                      {t('database.dependenciesOpenPage')}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {map.incomingRelations.length > 0 && (
            <div className="db-dependency-group" data-dependency-section="incoming-relations">
              <strong className="db-dependency-heading">
                {t('database.dependenciesIncomingRelations')} ({map.incomingRelations.length})
              </strong>
              <ul className="db-dependency-list">
                {map.incomingRelations.map((rel) => (
                  <li key={`${rel.databaseId}:${rel.propertyId}`} className="db-dependency-row">
                    <span>
                      {rel.databaseTitle}.{rel.propertyName} → {map.databaseTitle}
                    </span>
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => onOpenPage(rel.databaseId)}
                    >
                      {t('database.dependenciesOpenPage')}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {map.outgoingRelations.length > 0 && (
            <div className="db-dependency-group" data-dependency-section="outgoing-relations">
              <strong className="db-dependency-heading">
                {t('database.dependenciesOutgoingRelations')} ({map.outgoingRelations.length})
              </strong>
              <ul className="db-dependency-list">
                {map.outgoingRelations.map((rel) => (
                  <li key={`${rel.databaseId}:${rel.propertyId}`} className="db-dependency-row">
                    <span>
                      {rel.propertyName} → {rel.targetDatabaseId}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {map.formulas.length > 0 && (
            <div className="db-dependency-group" data-dependency-section="formulas">
              <strong className="db-dependency-heading">
                {t('database.dependenciesFormulas')} ({map.formulas.length})
              </strong>
              <ul className="db-dependency-list">
                {map.formulas.map((formula) => (
                  <li key={`${formula.databaseId}:${formula.propertyId}`} className="db-dependency-row">
                    <span>
                      {formula.scope === 'cross-database' ? `${formula.databaseTitle}.` : ''}
                      {formula.propertyName}: <code>{formula.formula}</code>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function DefaultDisplayIndicator() {
  const label = t('database.defaultDisplayColumn');
  return (
    <span className="db-display-indicator" data-display-property="true" role="img" aria-label={label} title={label}>
      <Eye size={13} aria-hidden="true" />
    </span>
  );
}

function TitleColumnSettings({
  dbId,
  database,
  view,
  anchor,
  onInsertColumn,
  onClose,
}: {
  dbId: PageId;
  database: DatabaseDef;
  view: ViewDef;
  anchor: HTMLElement;
  onInsertColumn: (position: 'before' | 'after') => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(database.titleLabel ?? '');
  const [conflict, setConflict] = useState(false);
  const errorId = useId();

  const saveLabel = () => {
    const clean = draft.trim().replace(/[\r\n\t]+/g, ' ').slice(0, 200);
    if (!clean) return;
    if (titleLabelConflicts(database, clean)) {
      setConflict(true);
      return;
    }
    if (clean === database.titleLabel || setTitleLabel(dbId, clean)) onClose();
  };

  const restoreLabel = () => {
    if (setTitleLabel(dbId, null)) onClose();
  };

  return (
    <Popover
      anchor={anchor}
      onClose={onClose}
      label={t('database.renameNameColumn')}
      className="db-panel"
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          saveLabel();
        }}
      >
        <label className="field">
          <span>{t('database.nameColumnLabel')}</span>
          <input
            type="text"
            className="text-input small"
            data-action="db-title-label-input"
            data-autofocus
            maxLength={200}
            value={draft}
            placeholder={t('database.name')}
            aria-invalid={conflict || undefined}
            aria-describedby={conflict ? errorId : undefined}
            onChange={(event) => {
              setDraft(event.target.value);
              setConflict(false);
            }}
          />
        </label>
        {conflict && (
          <div className="field-error" id={errorId} role="alert">
            {t('database.titleLabelAlreadyUsed')}
          </div>
        )}
        <div className="popover-actions">
          <button
            type="submit"
            className="button small primary"
            data-action="db-title-label-save"
            disabled={!draft.trim()}
          >
            {t('common.save')}
          </button>
          <button
            type="button"
            className="button small"
            data-action="db-title-label-restore"
            disabled={!database.titleLabel}
            onClick={restoreLabel}
          >
            {t('database.restoreNameColumn')}
          </button>
        </div>
      </form>
      <ColumnFilterControl dbId={dbId} view={view} propId={TITLE_PROP} propType="title" />
      {view.type === 'table' && (
        <FooterCalculationSettings
          dbId={dbId}
          view={view}
          columnId={TITLE_PROP}
          columnName={titleColumnLabel(database, t('database.name'))}
          columnType="title"
        />
      )}
      <div className="popover-actions">
        {database.displayPropertyId ? (
          <button
            type="button"
            className="button small"
            data-action="db-display-property-restore"
            onClick={() => setDisplayProperty(dbId, null)}
          >
            <Eye size={13} /> {t('database.useTitleForDisplay')}
          </button>
        ) : (
          <span className="muted small" data-display-property-active="true">
            <Eye size={13} /> {t('database.defaultDisplayColumn')}
          </span>
        )}
        <button
          type="button"
          className="button small"
          data-action="col-sort-asc"
          onClick={() => {
            updateView(dbId, view.id, (current) => ({
              ...current,
              sorts: [{ prop: TITLE_PROP, dir: 'asc' }],
            }));
            onClose();
          }}
        >
          <ArrowUpAZ size={13} /> {t('database.sortAscending')}
        </button>
        <button
          type="button"
          className="button small"
          data-action="col-sort-desc"
          onClick={() => {
            updateView(dbId, view.id, (current) => ({
              ...current,
              sorts: [{ prop: TITLE_PROP, dir: 'desc' }],
            }));
            onClose();
          }}
        >
          <ArrowDownAZ size={13} /> {t('database.sortDescending')}
        </button>
        <button
          type="button"
          className="button small"
          data-action="col-insert-left"
          onClick={() => onInsertColumn('before')}
        >
          <Plus size={13} /> {t('database.insertColumnBefore')}
        </button>
        <button
          type="button"
          className="button small"
          data-action="col-insert-right"
          onClick={() => onInsertColumn('after')}
        >
          <Plus size={13} /> {t('database.insertColumnAfter')}
        </button>
      </div>
    </Popover>
  );
}

function InsertColumnPopover({
  dbId,
  database,
  view,
  anchor,
  anchorKey,
  position,
  onClose,
}: {
  dbId: PageId;
  database: DatabaseDef;
  view: ViewDef;
  anchor: HTMLElement;
  anchorKey: string;
  position: 'before' | 'after';
  onClose: () => void;
}) {
  return (
    <Popover
      anchor={anchor}
      onClose={onClose}
      label={t(position === 'before' ? 'database.insertColumnBefore' : 'database.insertColumnAfter')}
      className="db-panel"
    >
      <PropertyCreationForm
        dbId={dbId}
        database={database}
        autoFocus
        actions={{
          form: 'col-insert-form',
          name: 'col-insert-name',
          type: 'col-insert-type-picker',
          legacyType: 'col-insert-type',
          submit: 'col-insert-submit',
        }}
        onCreate={(created, relationInverse) => {
          const ok =
            created.type === 'relation'
              ? insertRelationPropertyAt(dbId, anchorKey, position, created, view.id, relationInverse)
              : insertPropertyAt(dbId, anchorKey, position, created, view.id);
          if (ok) onClose();
          return ok;
        }}
      />
    </Popover>
  );
}
