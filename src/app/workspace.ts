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
import { isSimpleRowMovePreview, planRowMovePreview } from '../core/rowMovePreview';
import type { RowPropertyMapping } from '../core/rowMovePreview';
import { displayTitle, isCalculatedProperty } from '../core/model';
import type { NamedControlDef, NamedControlValue, PageId, PageMeta, PropDef, WorkspaceState } from '../core/model';
import type { Result } from '../core/result';
import type { SaveStatus } from '../storage/saveQueue';
import type { TemplateBatchInput, WorkspaceSession } from '../storage/session';
import { getPreferences } from './platform/preferences';
import { createPilotDataBackend } from '../storage/pilotData';
import type { DataApiRow } from './plugins/dataApi';
import { createFormulaRelationProjectionContext } from './dados/formulaRelationProjection';
import type { FormulaProjectionDatabaseSnapshot, FormulaProjectionSnapshotResult } from './dados/formulaRelationProjection';
import { readFormulaDatabaseSnapshot } from './dados/formulaDatabaseSnapshot';
import { setReadingVaultScope } from './readingPlace';
import { toast } from './ui';

let session: WorkspaceSession | null = null;
let sessionGeneration = 0;
const sessionListeners = new Set<() => void>();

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
  setReadingVaultScope(next.location, next, Object.keys(next.getState().pages));
  session = next;
  sessionGeneration += 1;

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

export function runAll(commands: Command[]): Result<WorkspaceState> {
  const prepared = commands.map(withNoteDefaults);
  const before = propertySnapshots(prepared);
  const beforeControlValues = controlValueSnapshots(prepared);
  const prior = getState();
  const activeSession = getSession();
  const generation = getWorkspaceSessionGeneration();
  const result =
    prepared.length === 1 ? getSession().execute(prepared[0]!) : getSession().executeAll(prepared);
  if (!result.ok) toast(result.error, { tone: 'error' });
  else {
    recordHistory(activeSession, generation, before, beforeControlValues, result.value);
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
const MAX_PROPERTY_STEPS = 100;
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
  session: WorkspaceSession;
  generation: number;
  location: string | null;
  before: Snapshot | null;
  after: Snapshot | null;
  controlValues: ControlValueChange[];
}
let undoStack: WorkspaceHistoryStep[] = [];
let redoStack: WorkspaceHistoryStep[] = [];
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
): void {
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
  if (!before && controlValues.length === 0) return;
  undoStack = [...undoStack, {
    session: activeSession,
    generation,
    location: activeSession.location,
    before,
    after,
    controlValues,
  }].slice(-MAX_PROPERTY_STEPS);
  redoStack = [];
  recorded += 1;
}

// how many property changes have been recorded, so a field can tell whether its own change was one
export function propertyChangeCount(): number {
  return recorded;
}

export function clearPropertyHistory(): void {
  undoStack = [];
  redoStack = [];
}

// puts the properties back as they were before the last change, false when there is nothing to undo
export function stepProperties(direction: 'undo' | 'redo'): boolean {
  const [from, to] = direction === 'undo' ? [undoStack, redoStack] : [redoStack, undoStack];
  const step = from.pop();
  if (!step) return false;
  if (
    session !== step.session || sessionGeneration !== step.generation ||
    step.session.location !== step.location || step.session.isClosed
  ) return true;
  const target = direction === 'undo' ? step.before : step.after;
  const pages = getState().pages;
  const commands: Command[] = (target ?? []).flatMap(({ id, database, properties, extra }): Command[] => {
    const page = pages[id];
    if (!page) return [];
    const now = Date.now();
    return [
      ...(page.kind === 'database' && database ? [{ type: 'database.set' as const, id, database, now }] : []),
      { type: 'page.setFields' as const, id, properties, extra, now },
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
  if (commands.length === 0) return true;
  replaying = true;
  try {
    const result = step.session.executeAll(commands);
    if (!result.ok) {
      from.push(step);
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
    if (accepted) to.push(step);
    else {
      from.push(step);
      toast(error instanceof Error ? error.message : String(error), { tone: 'error' });
    }
    return true;
  } finally {
    replaying = false;
  }
  to.push(step);
  return true;
}

function historyStepMatchesState(
  step: WorkspaceHistoryStep,
  direction: 'undo' | 'redo',
  state: WorkspaceState,
): boolean {
  const target = direction === 'undo' ? step.before : step.after;
  if (target && JSON.stringify(snapshot(target.map((page) => page.id), state)) !== JSON.stringify(target)) return false;
  return step.controlValues.every((change) => {
    const control = state.pages[change.id]?.controls?.find((item) => item.id === change.controlId);
    return Boolean(control && namedControlValuesEqual(control.value, direction === 'undo' ? change.before : change.after));
  });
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
