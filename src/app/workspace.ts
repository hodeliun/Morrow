import { useSyncExternalStore } from 'react';
import { createNamedControlHistoryReplayCommand, type Command } from '../core/commands';
import { noteStyleValue } from '../core/noteStyle';
import { automationValues } from '../core/automations';
import { dateKey } from '../core/daily';
import {
  documentFormulaResult,
  formulaResult,
  rowsOf,
  setLegacyFormulaContextFactory,
  setRelatedLookup,
} from '../core/database';
import type { FormulaDependencyEvaluator } from '../core/database';
import {
  formulaBindingAt,
  resolveNamedFormulaBinding,
  type ResolvableNamedFormulaBinding,
} from '../core/namedReferenceNetwork';
import {
  shouldUseLegacyFormula,
  type FormulaEvaluationContext,
  type FormulaRuntimeValue,
  type FormulaTableRef,
} from '../core/legacyFormula';
import {
  createLegacyTableProjectionContext,
  createLegacyTableProjectionScope,
  formulaMayProjectLegacyTable,
  MAX_TABLE_PROJECTION_ROWS,
  resolveLegacyTableDatabaseTitle,
  type LegacyTableDatabaseTitleResolution,
  type LegacyTableProjectionScope,
} from '../core/legacyTableProjection';
import { isEffectivelyTrashed } from '../core/tree';
import { namedControlValuesEqual } from '../core/controls';
import { isRecoverableRowMovePreview, isSimpleRowMovePreview, planRowMovePreview } from '../core/rowMovePreview';
import type { RowPropertyMapping } from '../core/rowMovePreview';
import { displayTitle, isCalculatedProperty } from '../core/model';
import type { NamedControlDef, NamedControlValue, PageId, PageMeta, PropDef, ViewDef, WorkspaceState } from '../core/model';
import type { Result } from '../core/result';
import type { SaveStatus } from '../storage/saveQueue';
import type { TemplateBatchInput, WorkspaceSession } from '../storage/session';
import { getPreferences } from './platform/preferences';
import { createPilotDataBackend } from '../storage/pilotData';
import { encodedHistorySize } from '../storage/historyBudget';
import { pilotLinkedViewHistorySequence } from '../storage/pilotLinkedViews';
import type { PilotLinkedViewBinding } from '../storage/pilotLinkedViews';
import type { DataApiRow } from './plugins/dataApi';
import { createFormulaRelationProjectionContext } from './dados/formulaRelationProjection';
import type { FormulaProjectionDatabaseSnapshot, FormulaProjectionSnapshotResult } from './dados/formulaRelationProjection';
import { readFormulaDatabaseSnapshot } from './dados/formulaDatabaseSnapshot';
import { setReadingVaultScope } from './readingPlace';
import { toast } from './ui';
import { t } from './i18n';

let session: WorkspaceSession | null = null;
let sessionGeneration = 0;
const sessionListeners = new Set<() => void>();
let historyQueueUnsubscribe: () => void = () => {};
let historyCloseUnsubscribe: () => void = () => {};
let historyDataEditUnsubscribe: () => void = () => {};

function isFormulaTableRef(value: FormulaRuntimeValue | undefined): value is FormulaTableRef {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && value.formulaKind === 'table';
}

function readRelatedFormulaCell(
  state: WorkspaceState,
  snapshot: FormulaProjectionDatabaseSnapshot,
  row: DataApiRow,
  property: PropDef,
  evaluateDependency: FormulaDependencyEvaluator,
): FormulaRuntimeValue {
  if (isCalculatedProperty(property)) {
    const page = state.pages[row.id];
    const databasePage = state.pages[snapshot.databaseId];
    if (!page || page.parentId !== snapshot.databaseId || databasePage?.kind !== 'database' || !databasePage.database) {
      throw new Error(`Calculated column “${property.name}” is unavailable in table “${snapshot.databaseId}”.`);
    }
    const result = evaluateDependency(page, property, databasePage.database);
    if (result.error) throw new Error(result.error);
    return result.value;
  }
  if (property.type === 'createdTime') return row.createdAt ?? null;
  if (property.type === 'updatedTime') return row.updatedAt ?? null;
  if (!Object.hasOwn(row.properties, property.id)) return null;
  const raw = row.properties[property.id];
  if (raw === null || raw === undefined) return null;
  if (property.type === 'select') {
    if (typeof raw !== 'string') throw new Error(`Select column “${property.name}” has an invalid option.`);
    const option = property.options.find((candidate) => candidate.id === raw);
    if (!option) throw new Error(`Select column “${property.name}” has an unknown option.`);
    return option.name;
  }
  if (property.type === 'multiSelect') {
    const ids = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : null;
    if (!ids) throw new Error(`Multi-select column “${property.name}” has an invalid value.`);
    return ids.map((id) => {
      if (typeof id !== 'string') throw new Error(`Multi-select column “${property.name}” has an invalid option.`);
      const option = property.options.find((candidate) => candidate.id === id);
      if (!option) throw new Error(`Multi-select column “${property.name}” has an unknown option.`);
      return option.name;
    });
  }
  return toFormulaProjectionRuntimeValue(raw);
}

function toFormulaProjectionRuntimeValue(value: unknown): FormulaRuntimeValue {
  if (Array.isArray(value)) return value.map(toFormulaProjectionRuntimeValue);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new Error('The property value has an unsupported shape.');
}

export function setSession(next: WorkspaceSession): void {
  if (session === next) return;
  clearPropertyHistory();
  historyQueueUnsubscribe();
  historyCloseUnsubscribe();
  historyDataEditUnsubscribe();
  setReadingVaultScope(next.location, next, Object.keys(next.getState().pages));
  session = next;
  sessionGeneration += 1;
  historyQueueUnsubscribe = next.queue?.subscribe(() => syncPropertyHistoryProtection(next)) ?? (() => {});
  historyDataEditUnsubscribe = next.subscribePilotDataEdits?.((_databaseId, changes) => {
    if (session === next) pruneConflictingPropertyRedoForDataEdit(next, changes);
  }) ?? (() => {});
  historyCloseUnsubscribe = next.onClose?.(() => {
    if (session !== next) return;
    clearPropertyHistory();
    historyQueueUnsubscribe();
    historyQueueUnsubscribe = () => {};
    historyDataEditUnsubscribe();
    historyDataEditUnsubscribe = () => {};
  }) ?? (() => {});

  const pilotData = createPilotDataBackend(next);
  const projectionScopes = new WeakMap<
    WorkspaceState,
    Map<
      string,
      {
        readonly databaseTitle: LegacyTableDatabaseTitleResolution;
        readonly databasePages: readonly { readonly id: string; readonly title: string; readonly kind: string }[];
        readonly projectionCandidates: Map<string, boolean>;
        scope?: LegacyTableProjectionScope | null;
      }
    >
  >();
  const formulaSnapshots = new WeakMap<WorkspaceState, Map<string, FormulaProjectionSnapshotResult>>();
  const snapshotResultFor = (state: WorkspaceState, databaseId: string): FormulaProjectionSnapshotResult => {
    let snapshots = formulaSnapshots.get(state);
    if (!snapshots) {
      snapshots = new Map();
      formulaSnapshots.set(state, snapshots);
    }
    const cached = snapshots.get(databaseId);
    if (cached) return cached;
    const result = readFormulaDatabaseSnapshot(next, databaseId);
    if (result.status === 'ready') snapshots.set(databaseId, result);
    return result;
  };
  setLegacyFormulaContextFactory((page, property, database, evaluateDependency, documentEvaluation) => {
    const state = next.getState();
    const databaseId = page.parentId;
    const databasePage = databaseId ? state.pages[databaseId] : undefined;
    const ownerDatabase = databasePage?.kind === 'database' ? databasePage.database : undefined;
    const source = property.formula ?? '';
    const bindings = property.formulaBindings ?? [];
    const hasNamedReferenceBinding = bindings.some(
      (binding) =>
        binding.kind === 'control' ||
        binding.kind === 'result' ||
        binding.kind === 'ambiguous' ||
        binding.kind === 'database' ||
        binding.kind === 'property',
    );
    const hasDatabaseReferenceBinding = bindings.some(
      (binding) => binding.kind === 'database' || binding.kind === 'property',
    );
    const previewRow = Boolean(databaseId && page.id === `formula-preview:${databaseId}`);
    if (
      (state.pages[page.id] !== page && !previewRow) ||
      (ownerDatabase && ownerDatabase !== database) ||
      (!ownerDatabase && !hasNamedReferenceBinding)
    ) {
      return undefined;
    }
    const isCalculatedRelation = property.type === 'relation' && property.fillMode === 'calculated';
    const useProjection = Boolean(ownerDatabase && databaseId);
    if (!hasNamedReferenceBinding && !isCalculatedRelation && !shouldUseLegacyFormula(source, {
      hasResultMetadata: property.formulaResultType !== undefined || property.format !== undefined,
      optedIn: database.legacyFormulaDialect === 'polaris-dados-v1',
    })) {
      return undefined;
    }

    let projectionEntry:
      | {
          readonly databaseTitle: LegacyTableDatabaseTitleResolution;
          readonly databasePages: readonly { readonly id: string; readonly title: string; readonly kind: string }[];
          readonly projectionCandidates: Map<string, boolean>;
          scope?: LegacyTableProjectionScope | null;
        }
      | undefined;
    if (useProjection && databaseId) {
      let scopesForState = projectionScopes.get(state);
      if (!scopesForState) {
        scopesForState = new Map();
        projectionScopes.set(state, scopesForState);
      }
      if (!scopesForState.has(databaseId)) {
        const databasePages = Object.values(state.pages)
          .filter((candidate) => !isEffectivelyTrashed(state.pages, candidate.id))
          .map((candidate) => ({ id: candidate.id, title: displayTitle(candidate), kind: candidate.kind }));
        scopesForState.set(databaseId, {
          databaseTitle: resolveLegacyTableDatabaseTitle(databaseId, databasePages),
          databasePages,
          projectionCandidates: new Map(),
        });
      }
      projectionEntry = scopesForState.get(databaseId);
      let mayProject = projectionEntry!.projectionCandidates.get(source);
      if (mayProject === undefined) {
        mayProject = formulaMayProjectLegacyTable(source, projectionEntry!.databaseTitle);
        projectionEntry!.projectionCandidates.set(source, mayProject);
      }
      if (mayProject && projectionEntry!.scope === undefined) {
        const currentRows = rowsOf(state, databaseId);
        if (currentRows.length > MAX_TABLE_PROJECTION_ROWS) {
          // The adapter rejects before reading row properties; avoid cloning a source already over limit.
          projectionEntry!.scope = createLegacyTableProjectionScope(
            { databaseId, rows: currentRows },
            projectionEntry!.databaseTitle,
          );
        } else {
          const snapshot = pilotData.snapshot(databaseId);
          projectionEntry!.scope =
            snapshot.status === 'ready'
              ? createLegacyTableProjectionScope(snapshot, projectionEntry!.databaseTitle)
              : null;
        }
      }
    }

    const relationalDatabase = ownerDatabase ?? { properties: [], views: [] };
    const relationalDatabaseId = useProjection && databaseId ? databaseId : page.id;
    const relationalSnapshot = useProjection && databaseId
      ? snapshotResultFor(state, databaseId)
      : hasDatabaseReferenceBinding
        ? {
            status: 'ready' as const,
            snapshot: { databaseId: relationalDatabaseId, schema: relationalDatabase, rows: [] },
          }
        : null;
    const formulaSnapshotsForContext = new Map<string, FormulaProjectionSnapshotResult>();
    if (databaseId && relationalSnapshot) formulaSnapshotsForContext.set(databaseId, relationalSnapshot);
    const snapshotResultForContext = (targetDatabaseId: string): FormulaProjectionSnapshotResult => {
      let result = formulaSnapshotsForContext.get(targetDatabaseId);
      if (!result) {
        result = snapshotResultFor(state, targetDatabaseId);
        formulaSnapshotsForContext.set(targetDatabaseId, result);
      }
      return result;
    };
    const relational = relationalSnapshot?.status === 'ready' && (ownerDatabase && databaseId || hasDatabaseReferenceBinding)
      ? createFormulaRelationProjectionContext({
          source,
          bindings,
          currentPage: page,
          currentDatabase: relationalDatabase,
          currentFormulaProperty: property,
          currentSnapshot: relationalSnapshot.snapshot,
          databasePages:
            projectionEntry?.databasePages ??
            Object.values(state.pages)
              .filter((candidate) => !isEffectivelyTrashed(state.pages, candidate.id))
              .map((candidate) => ({ id: candidate.id, title: displayTitle(candidate), kind: candidate.kind })),
          snapshotFor: (targetDatabaseId) => {
            const result = snapshotResultForContext(targetDatabaseId);
            if (result.status !== 'ready') throw new Error(result.message);
            return result.snapshot;
          },
          readFormulaCell: (targetSnapshot, row, targetProperty) =>
            readRelatedFormulaCell(state, targetSnapshot, row, targetProperty, evaluateDependency),
        })
      : undefined;
    const localTable = projectionEntry && projectionEntry.projectionCandidates.get(source) && projectionEntry.scope
      ? createLegacyTableProjectionContext(
          projectionEntry.scope!,
          ownerDatabase?.properties ?? database.properties,
          source,
          (row, projectedProperty) => {
            const propertyToRead = database.properties.find((candidate) => candidate.id === projectedProperty.id);
            const pageToRead = state.pages[row.id];
            if (!propertyToRead || !pageToRead || pageToRead.parentId !== databaseId) {
              throw new Error(`Calculated column “${projectedProperty.name}” is unavailable for row “${row.id}”.`);
            }
            const result = formulaResult(pageToRead, propertyToRead, database);
            if (result.error) throw new Error(result.error);
            return result.value;
          },
        )
      : undefined;
    const resolveNamedReference = (span: { start: number; end: number }): FormulaRuntimeValue | undefined => {
      const binding = formulaBindingAt(source, bindings, span);
      if (
        !binding ||
        binding.kind === 'database' ||
        binding.kind === 'property'
      )
        return undefined;
      return resolveNamedFormulaBinding(
        binding as ResolvableNamedFormulaBinding,
        state,
        (pageId, resultId) =>
          documentFormulaResult(pageId, resultId, state, undefined, undefined, undefined, documentEvaluation),
      );
    };
    if (!relational && !localTable && !hasNamedReferenceBinding) return undefined;

    const relationalTables = new WeakSet<object>();
    const markRelationalTable = (value: FormulaRuntimeValue | undefined): FormulaRuntimeValue | undefined => {
      if (isFormulaTableRef(value)) relationalTables.add(value);
      return value;
    };
    const context: FormulaEvaluationContext = {
      resolveIdentifier(name, span, resolveDefault) {
        const named = resolveNamedReference(span);
        if (named !== undefined) return named;
        const resolved = relational?.resolveIdentifier?.(name, span, resolveDefault);
        if (resolved !== undefined) return markRelationalTable(resolved);
        return localTable?.resolveIdentifier?.(name, span, resolveDefault);
      },
      resolveProperty(name, span) {
        const resolved = relational?.resolveProperty?.(name, span);
        return resolved !== undefined ? resolved : localTable?.resolveProperty?.(name, span);
      },
      resolveRelationProperty(name) {
        return relational?.resolveRelationProperty?.(name);
      },
      resolveMember(receiver, name, span, receiverExpression) {
        if (isFormulaTableRef(receiver) && !relationalTables.has(receiver)) {
          const local = localTable?.resolveMember?.(receiver, name, span, receiverExpression);
          if (local !== undefined) return local;
        }
        const resolved = relational?.resolveMember?.(receiver, name, span, receiverExpression);
        return resolved !== undefined
          ? resolved
          : localTable?.resolveMember?.(receiver, name, span, receiverExpression);
      },
      invokeMethod(receiver, name, arguments_, evaluate, span) {
        if (isFormulaTableRef(receiver) && !relationalTables.has(receiver)) {
          const local = localTable?.invokeMethod?.(receiver, name, arguments_, evaluate, span);
          if (local !== undefined) return local;
        }
        const resolved = relational?.invokeMethod?.(receiver, name, arguments_, evaluate, span);
        return resolved !== undefined
          ? resolved
          : localTable?.invokeMethod?.(receiver, name, arguments_, evaluate, span);
      },
      resolveRelationResult(value, relation) {
        return relational?.resolveRelationResult?.(value, relation);
      },
    };
    return context;
  });

  // a formula's rollup() finds a relation's rows in the workspace open now
  setRelatedLookup((titles, databaseId) => {
    const state = next.getState();
    const wanted = new Set(titles.map((title) => title.trim().toLowerCase()).filter(Boolean));
    if (wanted.size === 0) return [];
    const candidates = databaseId
      ? rowsOf(state, databaseId)
      : Object.values(state.pages).filter((page) => page.trashedAt === null);
    return candidates
      .filter((page) => wanted.has(displayTitle(page).toLowerCase()))
      .map((page) => {
        const parent = page.parentId ? state.pages[page.parentId] : undefined;
        return { page, database: parent?.kind === 'database' ? (parent.database ?? null) : null };
      });
  });
  for (const listener of [...sessionListeners]) listener();
}

export function getSession(): WorkspaceSession {
  if (!session) throw new Error('Workspace is not open yet.');
  return session;
}

export function getWorkspaceSessionGeneration(): number {
  return sessionGeneration;
}

/** True only while an async result still belongs to the workspace that started it. */
export function isCurrentWorkspaceSession(expected: WorkspaceSession, generation: number): boolean {
  return session === expected && sessionGeneration === generation;
}

export function subscribeWorkspaceSession(listener: () => void): () => void {
  sessionListeners.add(listener);
  return () => sessionListeners.delete(listener);
}

export function getState(): WorkspaceState {
  return getSession().getState();
}

// runs a command and tells the user when it is refused
export function run(command: Command): Result<WorkspaceState> {
  return runAll([command]);
}

export function runAll(
  commands: Command[],
  databaseViewContext?: DatabaseViewHistoryBinding,
): Result<WorkspaceState> {
  const prepared = commands.map(withNoteDefaults);
  const before = propertySnapshots(prepared);
  const beforeControlValues = controlValueSnapshots(prepared);
  const prior = getState();
  const activeSession = getSession();
  const generation = getWorkspaceSessionGeneration();
  const preservePilotDataHistory = Boolean(databaseViewContext) || prepared.every(
    (command) => command.type === 'page.setProperties' || command.type === 'page.setFields',
  );
  const executeOptions = preservePilotDataHistory ? { preservePilotDataHistory: true } : undefined;
  const result =
    prepared.length === 1
      ? getSession().execute(prepared[0]!, executeOptions)
      : getSession().executeAll(prepared, executeOptions);
  if (!result.ok) toast(result.error, { tone: 'error' });
  else {
    recordHistory(activeSession, generation, before, beforeControlValues, result.value, databaseViewContext);
    runAutomations(prior, result.value, prepared);
  }
  return result;
}

/** Flushes first, then applies one target-revision-checked template batch to the captured session. */
export async function runTemplateBatch(input: TemplateBatchInput): Promise<Result<WorkspaceState>> {
  const capturedSession = getSession();
  const generation = sessionGeneration;
  const prior = capturedSession.getState();
  const commands = input.commands.map(withNoteDefaults);
  const before = propertySnapshots(commands);
  let flushed = await capturedSession.flush();
  while (!flushed && capturedSession.queue.status.state !== 'error' && capturedSession.queue.hasPending())
    flushed = await capturedSession.flush();
  if (!isCurrentWorkspaceSession(capturedSession, generation))
    return { ok: false, error: 'The workspace changed while the template was being prepared.' };
  if (!flushed) {
    const error = capturedSession.queue.status.error ?? 'Pending changes could not be saved.';
    toast(error, { tone: 'error' });
    return { ok: false, error };
  }

  const result = capturedSession.applyTemplateBatch({ ...input, commands });
  if (!result.ok) {
    toast(result.error, { tone: 'error' });
    return result;
  }
  recordHistory(capturedSession, generation, before, [], result.value);
  runAutomations(prior, result.value, commands);
  return result;
}

function withNoteDefaults(command: Command): Command {
  if (command.type !== 'page.create' || (command.kind !== undefined && command.kind !== 'page')) return command;
  const preferences = getPreferences();
  let next = command;
  const hasResultBackgroundInExtra = Object.keys(command.extra ?? {}).some(
    (key) => key.toLowerCase() === 'morrowcalculatedresultbackground',
  );
  if (
    command.calculatedResultBackground === undefined &&
    !hasResultBackgroundInExtra &&
    !preferences.defaultCalculatedResultBackground
  ) {
    next = { ...next, calculatedResultBackground: preferences.defaultCalculatedResultBackground };
  }
  if (command.noteStyle !== undefined || noteStyleValue(command.extra ?? {}) !== undefined) return next;
  if (!preferences.defaultNoteStyle) return next;
  const parent = command.parentId ? getState().pages[command.parentId] : undefined;
  if (parent?.kind === 'database') return next;
  const defaultStyle = { ...preferences.defaultNoteStyle };
  delete defaultStyle.formulaResultBackground;
  return { ...next, noteStyle: defaultStyle };
}

/** Runs one structural row batch without adding a partial property-only Ctrl+Z entry. */
export function runRowCommands(commands: Command[]): Result<WorkspaceState> {
  const prepared = commands.map(withNoteDefaults);
  const prior = getState();
  const result = getSession().executeAll(prepared);
  if (!result.ok) {
    toast(result.error, { tone: 'error' });
    return result;
  }
  runAutomations(prior, result.value, prepared);
  return { ok: true, value: getState() };
}

/** Runs a reciprocal row batch only after its file journal has been durably verified. */
export async function runReciprocalRowCommands(input: {
  session: WorkspaceSession;
  generation: number;
  expectedState: WorkspaceState;
  commands: Command[];
  checkPages: PageId[];
  phase: 'duplicate' | 'undo' | 'restore';
  validateBeforeStage?: () => string | null;
}): Promise<Result<WorkspaceState>> {
  const prepared = input.commands.map(withNoteDefaults);
  const prior = input.session.getState();
  const current = () => isCurrentWorkspaceSession(input.session, input.generation) && !input.session.isClosed;
  const result = await input.session.applyReciprocalRowBatch({
    expectedState: input.expectedState,
    commands: prepared,
    checkPages: input.checkPages,
    phase: input.phase,
    isCurrent: current,
    validateBeforeStage: input.validateBeforeStage,
  });
  if (!result.ok) {
    if (current()) toast(result.error, { tone: 'error' });
    return result;
  }
  if (current()) runAutomations(prior, result.value, prepared);
  return { ok: true, value: input.session.getState() };
}

/** Revalidates a compatible preview and moves one simple row through the durable session path. */
export async function confirmSimpleRowMove(input: {
  session: WorkspaceSession;
  generation: number;
  expectedState: WorkspaceState;
  sourceDatabaseId: PageId;
  destinationDatabaseId: PageId;
  rowId: PageId;
  mappings: RowPropertyMapping;
  isEditable: () => boolean;
}): Promise<Result<WorkspaceState>> {
  const current = () =>
    input.isEditable() && isCurrentWorkspaceSession(input.session, input.generation) && !input.session.isClosed;
  if (!current()) return { ok: false, error: 'The row move is no longer available in this workspace.' };
  if (!input.session.supportsSimpleRowMoveRecovery)
    return { ok: false, error: 'This storage cannot recover a row move after the vault is reopened.' };
  if (input.session.getState() !== input.expectedState)
    return { ok: false, error: 'The workspace changed after this preview. Reopen the preview.' };

  const flushed = await input.session.flush();
  if (!current()) return { ok: false, error: 'The workspace changed while the preview was open.' };
  if (!flushed)
    return {
      ok: false,
      error: input.session.saveStatus.error ?? 'Pending changes could not be saved before moving the row.',
    };
  const state = input.session.getState();
  if (state !== input.expectedState)
    return { ok: false, error: 'The workspace changed while pending saves finished. Reopen the preview.' };
  if (input.session.unreadable.size > 0 || input.session.protectedReasons.size > 0)
    return { ok: false, error: 'A protected page prevents checking all references to this row.' };
  if (!input.session.pathOf(input.rowId)?.toLocaleLowerCase().endsWith('.md'))
    return { ok: false, error: 'Only a Markdown row can use this recovery step.' };

  const protectedIds = new Set(input.session.protectedReasons.keys());
  for (const id of input.session.unreadable) protectedIds.add(id);
  const planned = planRowMovePreview(
    state,
    input.sourceDatabaseId,
    input.destinationDatabaseId,
    [input.rowId],
    input.mappings,
    protectedIds,
  );
  if (!planned.ok) return planned;
  if (!planned.value.compatible || !isSimpleRowMovePreview(state, planned.value))
    return { ok: false, error: 'This preview is outside the supported single-row move case.' };
  const row = planned.value.rows[0];
  if (!row) return { ok: false, error: 'The row is no longer available.' };

  return input.session.moveSimpleDatabaseRow({
    expectedState: state,
    rowId: row.id,
    sourceDatabaseId: input.sourceDatabaseId,
    destinationDatabaseId: input.destinationDatabaseId,
    mappings: input.mappings,
    properties: row.properties,
    extra: row.extra,
    isCurrent: current,
  });
}

/** Revalidates a mapped batch and moves its rows through the bounded replay journal. */
export async function confirmRecoverableRowMove(input: {
  session: WorkspaceSession;
  generation: number;
  expectedState: WorkspaceState;
  sourceDatabaseId: PageId;
  destinationDatabaseId: PageId;
  rowIds: readonly PageId[];
  mappings: RowPropertyMapping;
  isEditable: () => boolean;
}): Promise<Result<WorkspaceState>> {
  if (input.rowIds.length === 1)
    return confirmSimpleRowMove({
      ...input,
      rowId: input.rowIds[0]!,
    });
  const current = () =>
    input.isEditable() && isCurrentWorkspaceSession(input.session, input.generation) && !input.session.isClosed;
  if (!current()) return { ok: false, error: 'The row move is no longer available in this workspace.' };
  if (!input.session.supportsSimpleRowMoveRecovery)
    return { ok: false, error: 'This storage cannot recover a row move after the vault is reopened.' };
  if (input.session.getState() !== input.expectedState)
    return { ok: false, error: 'The workspace changed after this preview. Reopen the preview.' };

  const flushed = await input.session.flush();
  if (!current()) return { ok: false, error: 'The workspace changed while the preview was open.' };
  if (!flushed)
    return {
      ok: false,
      error: input.session.saveStatus.error ?? 'Pending changes could not be saved before moving the rows.',
    };
  const state = input.session.getState();
  if (state !== input.expectedState)
    return { ok: false, error: 'The workspace changed while pending saves finished. Reopen the preview.' };
  if (input.session.unreadable.size > 0 || input.session.protectedReasons.size > 0)
    return { ok: false, error: 'A protected page prevents checking all references to this row batch.' };
  if (input.rowIds.some((id) => !input.session.pathOf(id)?.toLocaleLowerCase().endsWith('.md')))
    return { ok: false, error: 'Only Markdown rows can use this recovery step.' };

  const protectedIds = new Set(input.session.protectedReasons.keys());
  for (const id of input.session.unreadable) protectedIds.add(id);
  const planned = planRowMovePreview(
    state,
    input.sourceDatabaseId,
    input.destinationDatabaseId,
    input.rowIds,
    input.mappings,
    protectedIds,
  );
  if (!planned.ok) return planned;
  if (!planned.value.compatible || !isRecoverableRowMovePreview(state, planned.value))
    return {
      ok: false,
      error: planned.value.issues.join('\n') || 'This preview is outside the supported recoverable batch case.',
    };

  return input.session.moveSimpleDatabaseRows({
    expectedState: state,
    rowIds: input.rowIds,
    sourceDatabaseId: input.sourceDatabaseId,
    destinationDatabaseId: input.destinationDatabaseId,
    mappings: input.mappings,
    isCurrent: current,
  });
}

/** Create a sequenced row through the session's durable reservation path. */
export async function createSequencedDatabaseRow(
  command: Extract<Command, { type: 'page.create' }>,
  resolveIndex?: (state: WorkspaceState) => number | null,
  onStaged?: (rowId: PageId) => void,
  validateBeforeStage?: () => Promise<string | null>,
): Promise<Result<PageId>> {
  const capturedSession = getSession();
  const generation = sessionGeneration;
  const isCurrent = () => isCurrentWorkspaceSession(capturedSession, generation);
  const preparedCommand = withNoteDefaults(command) as Extract<Command, { type: 'page.create' }>;
  const guardedResolveIndex = resolveIndex
    ? (state: WorkspaceState) => (isCurrent() ? resolveIndex(state) : null)
    : undefined;
  const guardedOnStaged = onStaged
    ? (rowId: PageId) => { if (isCurrent()) onStaged(rowId); }
    : undefined;
  const guardedValidateBeforeStage = validateBeforeStage
    ? async () => {
        if (!isCurrent() || capturedSession.isClosed) return 'The workspace changed before the row could be created.';
        const error = await validateBeforeStage();
        if (!isCurrent() || capturedSession.isClosed) return 'The workspace changed while the row was being checked.';
        return error;
      }
    : undefined;
  const result = await capturedSession.createSequencedDatabaseRow(
    preparedCommand,
    (before, after) => {
      if (isCurrent()) runAutomations(before, after, [preparedCommand]);
    },
    guardedResolveIndex,
    guardedOnStaged,
    guardedValidateBeforeStage,
  );
  if (!isCurrent()) return { ok: false, error: 'The workspace changed while creating the row. Reopen it and retry.' };
  if (!result.ok) toast(result.error, { tone: 'error' });
  return result;
}

// rows whose properties a command changed set off their database's automations, which set others
function runAutomations(prior: WorkspaceState, next: WorkspaceState, commands: Command[]): void {
  const ids = new Set<PageId>();
  for (const command of commands)
    if (
      command.type === 'page.setProperties' ||
      command.type === 'page.setFields' ||
      command.type === 'page.create'
    )
      ids.add(command.id);
  const today = dateKey(new Date());
  for (const id of ids) {
    const row = next.pages[id];
    const database = row?.parentId ? next.pages[row.parentId]?.database : undefined;
    if (!row || !database?.automations?.length) continue;
    const values = automationValues(database, prior.pages[id]?.properties ?? {}, row.properties, today);
    if (Object.keys(values).length)
      getSession().execute({ type: 'page.setProperties', id, values, now: Date.now() });
  }
}

// property values and types live outside a page's text, so the editor's undo never sees them. ctrl+z away
// from the text steps back through them here, a type change and the values it converted as one step
const PROPERTY_COMMANDS = new Set<Command['type']>([
  'database.set', 'page.setProperties', 'page.setFields',
]);
export type WorkspaceHistoryContext =
  | { kind: 'page'; pageId: PageId }
  | { kind: 'database'; databaseId: PageId }
  | { kind: 'database-view'; databaseId: PageId; viewId: string };

export interface DatabaseViewHistoryBinding {
  databaseId: PageId;
  viewId: string;
}

export type ContextualHistoryOwner = 'data' | 'view' | 'page' | null;

const MAX_PROPERTY_STEPS_PER_CONTEXT = 10;
type Snapshot = Array<{
  id: PageId;
  database: PageMeta['database'];
  properties: PageMeta['properties'];
  extra: PageMeta['extra'];
}>;
interface ControlValueChange {
  id: PageId;
  controlId: string;
  control: NamedControlDef;
  before: NamedControlValue;
  after: NamedControlValue;
}
interface WorkspaceHistoryStep {
  id: string;
  session: WorkspaceSession;
  generation: number;
  location: string | null;
  scopes: string[];
  sequence: number;
  direction: 'undo' | 'redo';
  commitCandidate: number;
  bytes: number;
  protection: 'pending' | 'busy' | 'conflict' | 'ready';
  before: Snapshot | null;
  after: Snapshot | null;
  controlValues: ControlValueChange[];
}
interface DatabaseViewHistoryStep {
  id: string;
  session: WorkspaceSession;
  generation: number;
  location: string | null;
  databaseId: PageId;
  viewId: string;
  sequence: number;
  direction: 'undo' | 'redo';
  commitCandidate: number;
  bytes: number;
  protection: 'pending' | 'busy' | 'conflict' | 'ready';
  before: ViewDef;
  after: ViewDef;
}
const undoStack: WorkspaceHistoryStep[] = [];
const redoStack: WorkspaceHistoryStep[] = [];
const databaseViewUndoStack: DatabaseViewHistoryStep[] = [];
const databaseViewRedoStack: DatabaseViewHistoryStep[] = [];
let replaying = false;
let recorded = 0;

function snapshot(ids: PageId[], state: WorkspaceState = getState()): Snapshot {
  const pages = state.pages;
  return ids.flatMap((id) => {
    const page = pages[id];
    return page ? [{ id, database: page.database, properties: page.properties, extra: page.extra }] : [];
  });
}

function propertySnapshots(commands: Command[]): Snapshot | null {
  if (replaying || !session) return null;
  const ids = commands
    .filter((command) => PROPERTY_COMMANDS.has(command.type))
    .map((command) => ('id' in command ? command.id : null));
  return ids.length > 0 ? snapshot([...new Set(ids.filter((id): id is PageId => id !== null))]) : null;
}

function controlValueSnapshots(commands: Command[]): Array<Omit<ControlValueChange, 'after'>> {
  if (replaying || !session) return [];
  const changes = new Map<string, Omit<ControlValueChange, 'after'>>();
  const pages = getState().pages;
  for (const command of commands) {
    if (command.type !== 'page.control.setValue' && command.type !== 'page.control.reset') continue;
    const control = pages[command.id]?.controls?.find((item) => item.id === command.controlId);
    if (!control) continue;
    const key = `${command.id}\u0000${command.controlId}`;
    if (!changes.has(key))
      changes.set(key, { id: command.id, controlId: command.controlId, control, before: control.value });
  }
  return [...changes.values()];
}

function recordHistory(
  activeSession: WorkspaceSession,
  generation: number,
  before: Snapshot | null,
  beforeControlValues: Array<Omit<ControlValueChange, 'after'>>,
  afterState: WorkspaceState,
  databaseViewContext?: DatabaseViewHistoryBinding,
): void {
  let viewChange: { before: ViewDef; after: ViewDef } | null = null;
  if (databaseViewContext && before) {
    const databaseBefore = before.find((page) => page.id === databaseViewContext.databaseId)?.database;
    const beforeView = databaseBefore?.views.find((view) => view.id === databaseViewContext.viewId);
    const afterView = afterState.pages[databaseViewContext.databaseId]?.database?.views.find(
      (view) => view.id === databaseViewContext.viewId,
    );
    if (beforeView && afterView && JSON.stringify(beforeView) !== JSON.stringify(afterView)) {
      viewChange = { before: copyDatabaseView(beforeView), after: copyDatabaseView(afterView) };
    }
    before = before.filter((page) => page.id !== databaseViewContext.databaseId);
  }
  let after = before ? snapshot(before.map((page) => page.id), afterState) : null;
  if (before && JSON.stringify(before) === JSON.stringify(after)) {
    before = null;
    after = null;
  }
  const controlValues = beforeControlValues.flatMap((change): ControlValueChange[] => {
    const control = afterState.pages[change.id]?.controls?.find((item) => item.id === change.controlId);
    if (!control || namedControlValuesEqual(control.value, change.before)) return [];
    return [{ ...change, after: control.value }];
  });
  if (!before && controlValues.length === 0 && !viewChange) return;
  if (before && after) invalidateOverlappingPilotDataHistory(activeSession, before, after, afterState);
  const scopes = historyScopeKeys(
    [
      ...(before?.map((page) => page.id) ?? []),
      ...controlValues.map((change) => change.id),
    ],
    afterState,
  );
  if (scopes.length > 0) {
    clearRedoForScopes(scopes, activeSession);
    const commitCandidate = activeSession.queue.revision;
    const protection = commitCandidate > activeSession.queue.committedRevision ? 'pending' : 'ready';
    const step: WorkspaceHistoryStep = {
      id: randomHistoryId(),
      session: activeSession,
      generation,
      location: activeSession.location,
      scopes,
      sequence: activeSession.historyBudget.nextSequence(),
      direction: 'undo',
      commitCandidate,
      bytes: encodedHistorySize({ before, after, controlValues }),
      protection,
      before,
      after,
      controlValues,
    };
    if (activeSession.historyBudget.register({
      id: propertyHistoryBudgetId(step),
      bytes: step.bytes,
      sequence: step.sequence,
      protected: protection !== 'ready',
      evict: () => removeHistoryStep(step),
    })) {
      undoStack.push(step);
      trimPropertyHistory(undoStack, step.session);
      recorded += 1;
    }
  }
  if (viewChange && databaseViewContext) {
    recordDatabaseViewHistory(activeSession, generation, databaseViewContext, viewChange.before, viewChange.after);
  }
}

function invalidateOverlappingPilotDataHistory(
  activeSession: WorkspaceSession,
  before: Snapshot,
  after: Snapshot,
  state: WorkspaceState,
): void {
  for (const beforePage of before) {
    const afterPage = after.find((page) => page.id === beforePage.id);
    const page = state.pages[beforePage.id];
    const parent = page?.parentId ? state.pages[page.parentId] : undefined;
    if (!afterPage || parent?.kind !== 'database') continue;
    const changedProperties = changedRecordKeys(beforePage.properties ?? {}, afterPage.properties ?? {});
    if (changedProperties.length === 0) continue;
    activeSession.invalidatePilotDataHistoryCells?.(
      parent.id,
      changedProperties.map((propertyId) => ({ rowId: beforePage.id, propertyId })),
    );
  }
}

// how many property changes have been recorded, so a field can tell whether its own change was one
export function propertyChangeCount(): number {
  return recorded;
}

export function clearPropertyHistory(): void {
  for (const step of [...undoStack, ...redoStack]) removeHistoryStep(step);
  for (const step of [...databaseViewUndoStack, ...databaseViewRedoStack]) removeDatabaseViewHistoryStep(step);
}

// puts the properties back as they were before the last change, false when there is nothing to undo
export function stepProperties(
  direction: 'undo' | 'redo',
  context?: WorkspaceHistoryContext,
): boolean {
  if (context?.kind === 'database-view')
    return stepDatabaseViewHistory(direction, { databaseId: context.databaseId, viewId: context.viewId });
  const [from, to] = direction === 'undo' ? [undoStack, redoStack] : [redoStack, undoStack];
  const scopeKey = context ? workspaceHistoryScopeKey(context) : null;
  const step = latestPropertyHistoryStep(from, scopeKey);
  if (!context) {
    const viewStep = latestDatabaseViewHistoryStepForSession(
      direction === 'undo' ? databaseViewUndoStack : databaseViewRedoStack,
    );
    if (viewStep && (!step || viewStep.sequence > step.sequence)) {
      return stepDatabaseViewHistory(direction, { databaseId: viewStep.databaseId, viewId: viewStep.viewId });
    }
  }
  if (!step) return false;
  if (step.protection === 'conflict' || step.protection === 'busy') {
    toast(t('database.propertyHistoryConflict'), { tone: 'error' });
    return true;
  }
  if (!isTopPropertyHistoryStep(step, from)) {
    toast(t('database.propertyHistoryConflict'), { tone: 'error' });
    return true;
  }
  if (
    session !== step.session || sessionGeneration !== step.generation ||
    step.session.location !== step.location || step.session.isClosed
  ) {
    removeHistoryStep(step);
    return true;
  }
  const expected = direction === 'undo' ? step.after : step.before;
  if (!historyStepMatchesSnapshot(step, direction, step.session.getState(), expected)) {
    markPropertyHistoryConflict(step);
    toast(t('database.propertyHistoryConflict'), { tone: 'error' });
    return true;
  }
  const target = direction === 'undo' ? step.before : step.after;
  const source = direction === 'undo' ? step.after : step.before;
  const pages = getState().pages;
  const commands: Command[] = (target ?? []).flatMap((targetPage): Command[] => {
    const { id } = targetPage;
    const page = pages[id];
    if (!page) return [];
    const sourcePage = source?.find((candidate) => candidate.id === id);
    const now = Date.now();
    const database: NonNullable<PageMeta['database']> | undefined = sourcePage &&
        !sameSnapshotValue(sourcePage.database, targetPage.database)
      ? mergeChangedRecord(
          page.database ?? {}, sourcePage.database ?? {}, targetPage.database ?? {},
        ) as NonNullable<PageMeta['database']>
      : undefined;
    const beforeProperties = sourcePage?.properties ?? {};
    const targetProperties = targetPage.properties ?? {};
    const properties = sourcePage && changedRecordKeys(beforeProperties, targetProperties).length > 0
      ? mergeChangedRecord(page.properties, beforeProperties, targetProperties)
      : undefined;
    const beforeExtra = sourcePage?.extra ?? {};
    const targetExtra = targetPage.extra ?? {};
    const extra = sourcePage && changedRecordKeys(beforeExtra, targetExtra).length > 0
      ? mergeChangedRecord(page.extra, beforeExtra, targetExtra)
      : undefined;
    return [
      ...(page.kind === 'database' && database ? [{ type: 'database.set' as const, id, database, now }] : []),
      ...(properties || extra
        ? [{ type: 'page.setFields' as const, id, ...(properties ? { properties } : {}), ...(extra ? { extra } : {}), now }]
        : []),
    ];
  });
  for (const change of step.controlValues) {
    const control = pages[change.id]?.controls?.find((item) => item.id === change.controlId);
    if (!control) continue;
    const expectedValue = direction === 'undo' ? change.after : change.before;
    const value = direction === 'undo' ? change.before : change.after;
    if (namedControlValuesEqual(control.value, value)) continue;
    commands.push(createNamedControlHistoryReplayCommand(
      { type: 'page.control.setValue', id: change.id, controlId: change.controlId, value, now: Date.now() },
      change.control,
      expectedValue,
    ));
  }
  if (commands.length === 0) {
    markPropertyHistoryConflict(step);
    toast(t('database.propertyHistoryConflict'), { tone: 'error' });
    return true;
  }
  step.protection = 'busy';
  step.session.historyBudget.update(propertyHistoryBudgetId(step), { protected: true });
  replaying = true;
  try {
    const result = step.session.executeAll(commands, {
      preservePilotDataHistory: commands.every((command) => command.type !== 'database.set'),
    });
    if (!result.ok) {
      restorePropertyHistoryProtection(step);
      toast(result.error, { tone: 'error' });
      return true;
    }
  } catch (error) {
    const accepted = (() => {
      try {
        return session === step.session && sessionGeneration === step.generation &&
          step.session.location === step.location && !step.session.isClosed &&
          historyStepMatchesState(step, direction, step.session.getState());
      } catch {
        return false;
      }
    })();
    if (accepted) movePropertyHistoryStep(step, from, to, direction);
    else {
      markPropertyHistoryConflict(step);
      toast(error instanceof Error ? error.message : String(error), { tone: 'error' });
    }
    return true;
  } finally {
    replaying = false;
  }
  movePropertyHistoryStep(step, from, to, direction);
  return true;
}

export function stepDatabaseViewHistory(
  direction: 'undo' | 'redo',
  binding: DatabaseViewHistoryBinding,
): boolean {
  const [from, to] =
    direction === 'undo'
      ? [databaseViewUndoStack, databaseViewRedoStack]
      : [databaseViewRedoStack, databaseViewUndoStack];
  const step = latestDatabaseViewHistoryStep(from, binding);
  if (!step) return false;
  if (step.protection === 'conflict' || step.protection === 'busy') {
    toast(t('database.propertyHistoryConflict'), { tone: 'error' });
    return true;
  }
  if (
    session !== step.session || sessionGeneration !== step.generation ||
    step.session.location !== step.location || step.session.isClosed
  ) {
    removeDatabaseViewHistoryStep(step);
    return true;
  }

  const currentPage = step.session.getState().pages[step.databaseId];
  const currentViews = currentPage?.kind === 'database' ? currentPage.database?.views ?? [] : [];
  const currentMatches = currentViews.filter((view) => view.id === step.viewId);
  const expected = direction === 'undo' ? step.after : step.before;
  if (currentMatches.length !== 1 || JSON.stringify(currentMatches[0]) !== JSON.stringify(expected)) {
    markDatabaseViewHistoryConflict(step);
    toast(t('database.propertyHistoryConflict'), { tone: 'error' });
    return true;
  }

  const target = direction === 'undo' ? step.before : step.after;
  if (currentPage?.kind !== 'database' || !currentPage.database) {
    markDatabaseViewHistoryConflict(step);
    toast(t('database.propertyHistoryConflict'), { tone: 'error' });
    return true;
  }
  const database = {
    ...currentPage.database,
    views: currentPage.database.views.map((view) =>
      view.id === step.viewId ? copyDatabaseView(target) : view,
    ),
  };
  step.protection = 'busy';
  step.session.historyBudget.update(databaseViewHistoryBudgetId(step), { protected: true });
  replaying = true;
  try {
    const result = step.session.execute(
      { type: 'database.set', id: step.databaseId, database, now: Date.now() },
      { preservePilotDataHistory: true },
    );
    if (!result.ok) {
      step.protection = step.commitCandidate > step.session.queue.committedRevision ? 'pending' : 'ready';
      step.session.historyBudget.update(databaseViewHistoryBudgetId(step), {
        protected: step.protection !== 'ready',
      });
      toast(result.error, { tone: 'error' });
      return true;
    }
  } catch (error) {
    const acceptedPage = step.session.getState().pages[step.databaseId];
    const acceptedView = acceptedPage?.kind === 'database'
      ? acceptedPage.database?.views.filter((view) => view.id === step.viewId)
      : undefined;
    if (acceptedView?.length === 1 && JSON.stringify(acceptedView[0]) === JSON.stringify(target)) {
      moveDatabaseViewHistoryStep(step, from, to, direction);
    } else {
      markDatabaseViewHistoryConflict(step);
      toast(error instanceof Error ? error.message : String(error), { tone: 'error' });
    }
    return true;
  } finally {
    replaying = false;
  }
  moveDatabaseViewHistoryStep(step, from, to, direction);
  return true;
}

function historyStepMatchesState(
  step: WorkspaceHistoryStep,
  direction: 'undo' | 'redo',
  state: WorkspaceState,
): boolean {
  const expected = direction === 'undo' ? step.before : step.after;
  return historyStepMatchesSnapshot(step, direction === 'undo' ? 'redo' : 'undo', state, expected);
}

function historyStepMatchesSnapshot(
  step: WorkspaceHistoryStep,
  direction: 'undo' | 'redo',
  state: WorkspaceState,
  expected: Snapshot | null,
): boolean {
  for (const expectedPage of expected ?? []) {
    const currentPage = state.pages[expectedPage.id];
    if (!currentPage) return false;
    const beforePage = step.before?.find((page) => page.id === expectedPage.id);
    const afterPage = step.after?.find((page) => page.id === expectedPage.id);
    if (!beforePage || !afterPage) {
      if (!sameSnapshotValue(currentPage.database, expectedPage.database) ||
        !sameSnapshotValue(currentPage.properties, expectedPage.properties) ||
        !sameSnapshotValue(currentPage.extra, expectedPage.extra)) return false;
      continue;
    }
    if (!recordChangesMatch(
      currentPage.database ?? {}, beforePage.database ?? {}, afterPage.database ?? {}, expectedPage.database ?? {},
    )) return false;
    if (!recordChangesMatch(currentPage.properties, beforePage.properties ?? {}, afterPage.properties ?? {},
      expectedPage.properties ?? {})) return false;
    if (!recordChangesMatch(currentPage.extra, beforePage.extra ?? {}, afterPage.extra ?? {}, expectedPage.extra ?? {}))
      return false;
  }
  return step.controlValues.every((change) => {
    const control = state.pages[change.id]?.controls?.find((item) => item.id === change.controlId);
    return Boolean(control && namedControlValuesEqual(control.value, direction === 'undo' ? change.after : change.before));
  });
}

function sameSnapshotValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function changedRecordKeys(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => {
    const hasBefore = Object.hasOwn(before, key);
    const hasAfter = Object.hasOwn(after, key);
    return hasBefore !== hasAfter || (hasBefore && !sameSnapshotValue(before[key], after[key]));
  });
}

function mergeChangedRecord<T extends object>(
  current: T,
  before: object,
  after: object,
): T {
  const beforeRecord = before as Record<string, unknown>;
  const afterRecord = after as Record<string, unknown>;
  const next = { ...current } as Record<string, unknown>;
  for (const key of changedRecordKeys(beforeRecord, afterRecord)) {
    if (Object.hasOwn(afterRecord, key)) next[key] = afterRecord[key];
    else delete next[key];
  }
  return next as T;
}

function recordChangesMatch(
  current: object,
  before: object,
  after: object,
  expected: object,
): boolean {
  const currentRecord = current as Record<string, unknown>;
  const beforeRecord = before as Record<string, unknown>;
  const afterRecord = after as Record<string, unknown>;
  const expectedRecord = expected as Record<string, unknown>;
  return changedRecordKeys(beforeRecord, afterRecord).every((key) => {
    const hasCurrent = Object.hasOwn(currentRecord, key);
    const hasExpected = Object.hasOwn(expectedRecord, key);
    return hasCurrent === hasExpected && (!hasExpected || sameSnapshotValue(currentRecord[key], expectedRecord[key]));
  });
}

function historyScopeKeys(ids: PageId[], state: WorkspaceState): string[] {
  const keys = new Set<string>();
  for (const id of ids) {
    const page = state.pages[id];
    if (!page) continue;
    const parent = page.parentId ? state.pages[page.parentId] : undefined;
    const context: WorkspaceHistoryContext = page.kind === 'database'
      ? { kind: 'database', databaseId: page.id }
      : parent?.kind === 'database'
        ? { kind: 'database', databaseId: parent.id }
        : { kind: 'page', pageId: page.id };
    keys.add(workspaceHistoryScopeKey(context));
  }
  return [...keys];
}

function workspaceHistoryScopeKey(context: WorkspaceHistoryContext): string {
  if (context.kind === 'database') return JSON.stringify(['database', context.databaseId]);
  if (context.kind === 'database-view')
    return JSON.stringify(['database-view', context.databaseId, context.viewId]);
  return JSON.stringify(['page', context.pageId]);
}

function latestPropertyHistoryStep(stack: WorkspaceHistoryStep[], scopeKey: string | null): WorkspaceHistoryStep | null {
  let latest: WorkspaceHistoryStep | null = null;
  for (const step of stack) {
    if (scopeKey && !step.scopes.includes(scopeKey)) continue;
    if (!latest || step.sequence > latest.sequence) latest = step;
  }
  return latest;
}

function isTopPropertyHistoryStep(step: WorkspaceHistoryStep, stack: WorkspaceHistoryStep[]): boolean {
  return step.scopes.every((scope) => latestPropertyHistoryStep(stack, scope) === step);
}

function movePropertyHistoryStep(
  step: WorkspaceHistoryStep,
  from: WorkspaceHistoryStep[],
  to: WorkspaceHistoryStep[],
  direction: 'undo' | 'redo',
): void {
  const index = from.indexOf(step);
  if (index >= 0) from.splice(index, 1);
  step.direction = direction === 'undo' ? 'redo' : 'undo';
  step.sequence = step.session.historyBudget.nextSequence();
  step.commitCandidate = step.session.queue.revision;
  step.protection = step.commitCandidate > step.session.queue.committedRevision ? 'pending' : 'ready';
  to.push(step);
  step.session.historyBudget.update(propertyHistoryBudgetId(step), {
    sequence: step.sequence,
    protected: step.protection !== 'ready',
  });
  trimPropertyHistory(to, step.session);
}

function markPropertyHistoryConflict(step: WorkspaceHistoryStep): void {
  step.protection = 'conflict';
  step.session.historyBudget.update(propertyHistoryBudgetId(step), { protected: true });
}

function restorePropertyHistoryProtection(step: WorkspaceHistoryStep): void {
  step.protection = step.commitCandidate > step.session.queue.committedRevision ? 'pending' : 'ready';
  step.session.historyBudget.update(propertyHistoryBudgetId(step), {
    protected: step.protection !== 'ready',
  });
}

function removeHistoryStepFrom(stack: WorkspaceHistoryStep[], id: string): void {
  const index = stack.findIndex((step) => step.id === id);
  if (index >= 0) stack.splice(index, 1);
}

function removeHistoryStep(step: WorkspaceHistoryStep): void {
  removeHistoryStepFrom(undoStack, step.id);
  removeHistoryStepFrom(redoStack, step.id);
  step.session.historyBudget.remove(propertyHistoryBudgetId(step));
}

function clearRedoForScopes(scopes: string[], activeSession: WorkspaceSession): void {
  for (const step of [...redoStack]) {
    if (step.session === activeSession && step.scopes.some((scope) => scopes.includes(scope))) removeHistoryStep(step);
  }
}

function pruneConflictingPropertyRedoForDataEdit(
  activeSession: WorkspaceSession,
  changes: readonly { rowId: PageId; propertyId: string }[],
): void {
  if (replaying || changes.length === 0) return;
  const changedProperties = new Map<PageId, Set<string>>();
  for (const change of changes) {
    const properties = changedProperties.get(change.rowId) ?? new Set<string>();
    properties.add(change.propertyId);
    changedProperties.set(change.rowId, properties);
  }
  for (const step of [...redoStack]) {
    if (step.session !== activeSession) continue;
    const overlaps = [...changedProperties].some(([rowId, propertyIds]) => {
      const before = step.before?.find((page) => page.id === rowId)?.properties ?? {};
      const after = step.after?.find((page) => page.id === rowId)?.properties ?? {};
      return changedRecordKeys(before, after).some((propertyId) => propertyIds.has(propertyId));
    });
    if (overlaps) removeHistoryStep(step);
  }
}

function trimPropertyHistory(stack: WorkspaceHistoryStep[], activeSession: WorkspaceSession): void {
  const scopes = new Set(stack.filter((step) => step.session === activeSession).flatMap((step) => step.scopes));
  for (const scope of scopes) {
    while (stack.filter((step) => step.session === activeSession && step.scopes.includes(scope)).length > MAX_PROPERTY_STEPS_PER_CONTEXT) {
      // The per-context cap limits applicable history independently of save readiness; removing a
      // snapshot does not remove the corresponding pending write from the session queue.
      const oldest = stack
        .filter((step) => step.session === activeSession && step.scopes.includes(scope))
        .sort((left, right) => left.sequence - right.sequence)[0];
      if (!oldest) break;
      removeHistoryStep(oldest);
    }
  }
}

function syncPropertyHistoryProtection(activeSession: WorkspaceSession): void {
  for (const step of [...undoStack, ...redoStack]) {
    if (step.session !== activeSession || step.protection === 'conflict' || step.protection === 'busy') continue;
    step.protection = step.commitCandidate > activeSession.queue.committedRevision ? 'pending' : 'ready';
    activeSession.historyBudget.update(propertyHistoryBudgetId(step), {
      protected: step.protection !== 'ready',
    });
  }
  syncDatabaseViewHistoryProtection(activeSession);
  trimPropertyHistory(undoStack, activeSession);
  trimPropertyHistory(redoStack, activeSession);
}

function copyDatabaseView(view: ViewDef): ViewDef {
  return JSON.parse(JSON.stringify(view)) as ViewDef;
}

function recordDatabaseViewHistory(
  activeSession: WorkspaceSession,
  generation: number,
  binding: DatabaseViewHistoryBinding,
  before: ViewDef,
  after: ViewDef,
): void {
  clearRedoForDatabaseView(binding, activeSession);
  const commitCandidate = activeSession.queue.revision;
  const protection = commitCandidate > activeSession.queue.committedRevision ? 'pending' : 'ready';
  const step: DatabaseViewHistoryStep = {
    id: randomHistoryId(),
    session: activeSession,
    generation,
    location: activeSession.location,
    databaseId: binding.databaseId,
    viewId: binding.viewId,
    sequence: activeSession.historyBudget.nextSequence(),
    direction: 'undo',
    commitCandidate,
    bytes: encodedHistorySize({ databaseId: binding.databaseId, viewId: binding.viewId, before, after }),
    protection,
    before,
    after,
  };
  if (!activeSession.historyBudget.register({
    id: databaseViewHistoryBudgetId(step),
    bytes: step.bytes,
    sequence: step.sequence,
    protected: protection !== 'ready',
    evict: () => removeDatabaseViewHistoryStep(step),
  })) return;
  databaseViewUndoStack.push(step);
  trimDatabaseViewHistory(databaseViewUndoStack, activeSession, binding);
}

function clearRedoForDatabaseView(binding: DatabaseViewHistoryBinding, activeSession: WorkspaceSession): void {
  for (const step of [...databaseViewRedoStack]) {
    if (
      step.session === activeSession && step.databaseId === binding.databaseId && step.viewId === binding.viewId
    ) removeDatabaseViewHistoryStep(step);
  }
}

function removeDatabaseViewHistoryStep(step: DatabaseViewHistoryStep): void {
  removeDatabaseViewHistoryStepFrom(databaseViewUndoStack, step.id);
  removeDatabaseViewHistoryStepFrom(databaseViewRedoStack, step.id);
  step.session.historyBudget.remove(databaseViewHistoryBudgetId(step));
}

function removeDatabaseViewHistoryStepFrom(stack: DatabaseViewHistoryStep[], id: string): void {
  const index = stack.findIndex((step) => step.id === id);
  if (index >= 0) stack.splice(index, 1);
}

function databaseViewHistoryBudgetId(step: DatabaseViewHistoryStep): string {
  return `database-view:${step.id}`;
}

function latestDatabaseViewHistoryStep(
  stack: DatabaseViewHistoryStep[],
  binding: DatabaseViewHistoryBinding,
): DatabaseViewHistoryStep | null {
  let latest: DatabaseViewHistoryStep | null = null;
  for (const step of stack) {
    if (step.databaseId !== binding.databaseId || step.viewId !== binding.viewId) continue;
    if (!latest || step.sequence > latest.sequence) latest = step;
  }
  return latest;
}

function latestDatabaseViewHistoryStepForSession(stack: DatabaseViewHistoryStep[]): DatabaseViewHistoryStep | null {
  let latest: DatabaseViewHistoryStep | null = null;
  for (const step of stack) {
    if (step.session !== session) continue;
    if (!latest || step.sequence > latest.sequence) latest = step;
  }
  return latest;
}

function trimDatabaseViewHistory(
  stack: DatabaseViewHistoryStep[],
  activeSession: WorkspaceSession,
  binding: DatabaseViewHistoryBinding,
): void {
  while (
    stack.filter((step) =>
      step.session === activeSession && step.databaseId === binding.databaseId && step.viewId === binding.viewId,
    ).length > MAX_PROPERTY_STEPS_PER_CONTEXT
  ) {
    const oldest = stack
      .filter((step) =>
        step.session === activeSession && step.databaseId === binding.databaseId && step.viewId === binding.viewId,
      )
      .sort((left, right) => left.sequence - right.sequence)[0];
    if (!oldest) break;
    removeDatabaseViewHistoryStep(oldest);
  }
}

function syncDatabaseViewHistoryProtection(activeSession: WorkspaceSession): void {
  for (const step of [...databaseViewUndoStack, ...databaseViewRedoStack]) {
    if (step.session !== activeSession || step.protection === 'conflict' || step.protection === 'busy') continue;
    step.protection = step.commitCandidate > activeSession.queue.committedRevision ? 'pending' : 'ready';
    activeSession.historyBudget.update(databaseViewHistoryBudgetId(step), {
      protected: step.protection !== 'ready',
    });
  }
  const bindings = new Map<string, DatabaseViewHistoryBinding>();
  for (const step of [...databaseViewUndoStack, ...databaseViewRedoStack]) {
    if (step.session !== activeSession) continue;
    const binding = { databaseId: step.databaseId, viewId: step.viewId };
    bindings.set(JSON.stringify(binding), binding);
  }
  for (const binding of bindings.values()) {
    trimDatabaseViewHistory(databaseViewUndoStack, activeSession, binding);
    trimDatabaseViewHistory(databaseViewRedoStack, activeSession, binding);
  }
}

function markDatabaseViewHistoryConflict(step: DatabaseViewHistoryStep): void {
  step.protection = 'conflict';
  step.session.historyBudget.update(databaseViewHistoryBudgetId(step), { protected: true });
}

function moveDatabaseViewHistoryStep(
  step: DatabaseViewHistoryStep,
  from: DatabaseViewHistoryStep[],
  to: DatabaseViewHistoryStep[],
  direction: 'undo' | 'redo',
): void {
  removeDatabaseViewHistoryStepFrom(from, step.id);
  step.direction = direction === 'undo' ? 'redo' : 'undo';
  step.sequence = step.session.historyBudget.nextSequence();
  step.commitCandidate = step.session.queue.revision;
  step.protection = step.commitCandidate > step.session.queue.committedRevision ? 'pending' : 'ready';
  to.push(step);
  step.session.historyBudget.update(databaseViewHistoryBudgetId(step), {
    sequence: step.sequence,
    protected: step.protection !== 'ready',
  });
  const binding = { databaseId: step.databaseId, viewId: step.viewId };
  trimDatabaseViewHistory(to, step.session, binding);
}

function propertyHistoryBudgetId(step: WorkspaceHistoryStep): string {
  return `page:${step.id}`;
}

function randomHistoryId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function propertyHistorySequence(
  direction: 'undo' | 'redo',
  context?: WorkspaceHistoryContext,
): number | null {
  if (context?.kind === 'database-view')
    return databaseViewHistorySequence(direction, { databaseId: context.databaseId, viewId: context.viewId });
  const scopeKey = context ? workspaceHistoryScopeKey(context) : null;
  const stack = direction === 'undo' ? undoStack : redoStack;
  return latestPropertyHistoryStep(stack, scopeKey)?.sequence ?? null;
}

export function databaseViewHistorySequence(
  direction: 'undo' | 'redo',
  binding: DatabaseViewHistoryBinding,
): number | null {
  const stack = direction === 'undo' ? databaseViewUndoStack : databaseViewRedoStack;
  return latestDatabaseViewHistoryStep(stack, binding)?.sequence ?? null;
}

export function contextualHistoryOwner(input: {
  databaseId: PageId;
  linkedView?: PilotLinkedViewBinding;
  databaseViewId?: string;
}, direction: 'undo' | 'redo'): ContextualHistoryOwner {
  const current = getSession();
  const candidates: Array<{ owner: Exclude<ContextualHistoryOwner, null>; sequence: number | null }> = [
    { owner: 'data', sequence: current.pilotDataHistorySequence(input.databaseId, direction) },
    {
      owner: 'view',
      sequence: input.databaseViewId !== undefined
        ? databaseViewHistorySequence(direction, { databaseId: input.databaseId, viewId: input.databaseViewId })
        : input.linkedView
          ? pilotLinkedViewHistorySequence(current, input.linkedView, direction)
          : null,
    },
    {
      owner: 'page',
      sequence: propertyHistorySequence(direction, { kind: 'database', databaseId: input.databaseId }),
    },
  ];
  const latest = candidates
    .filter((candidate): candidate is { owner: Exclude<ContextualHistoryOwner, null>; sequence: number } => candidate.sequence !== null)
    .sort((left, right) => right.sequence - left.sequence)[0];
  return latest?.owner ?? null;
}

export function useWorkspace(): WorkspaceState {
  const current = getSession();
  return useSyncExternalStore(current.subscribe, current.getState);
}

export function useSaveStatus(): SaveStatus {
  const queue = getSession().queue;
  return useSyncExternalStore(
    (listener) => queue.subscribe(listener),
    () => queue.status,
  );
}
