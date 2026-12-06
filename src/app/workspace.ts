import { useSyncExternalStore } from 'react';
import type { Command } from '../core/commands';
import { automationValues } from '../core/automations';
import { dateKey } from '../core/daily';
import { rowsOf, setLegacyFormulaContextFactory, setRelatedLookup } from '../core/database';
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
import { displayTitle } from '../core/model';
import type { PageId, PageMeta, WorkspaceState } from '../core/model';
import type { Result } from '../core/result';
import type { SaveStatus } from '../storage/saveQueue';
import type { WorkspaceSession } from '../storage/session';
import { createPilotDataBackend } from '../storage/pilotData';
import { toast } from './ui';

let session: WorkspaceSession | null = null;
let sessionGeneration = 0;
const sessionListeners = new Set<() => void>();

export function setSession(next: WorkspaceSession): void {
  if (session === next) return;
  session = next;
  sessionGeneration += 1;

  const pilotData = createPilotDataBackend(next);
  const projectionScopes = new WeakMap<
    WorkspaceState,
    Map<
      string,
      {
        readonly databaseTitle: LegacyTableDatabaseTitleResolution;
        readonly projectionCandidates: Map<string, boolean>;
        scope?: LegacyTableProjectionScope | null;
      }
    >
  >();
  setLegacyFormulaContextFactory((page, property, database) => {
    const state = next.getState();
    const databaseId = page.parentId;
    if (!databaseId) return undefined;
    const databasePage = state.pages[databaseId];
    if (
      state.pages[page.id] !== page ||
      !databasePage ||
      databasePage.kind !== 'database' ||
      databasePage.database !== database
    ) {
      return undefined;
    }

    let scopesForState = projectionScopes.get(state);
    if (!scopesForState) {
      scopesForState = new Map();
      projectionScopes.set(state, scopesForState);
    }
    if (!scopesForState.has(databaseId)) {
      const pages = Object.values(state.pages)
        .filter((candidate) => !isEffectivelyTrashed(state.pages, candidate.id))
        .map((candidate) => ({ id: candidate.id, title: displayTitle(candidate), kind: candidate.kind }));
      scopesForState.set(databaseId, {
        databaseTitle: resolveLegacyTableDatabaseTitle(databaseId, pages),
        projectionCandidates: new Map(),
      });
    }

    const projectionEntry = scopesForState.get(databaseId)!;
    const source = property.formula ?? '';
    let mayProject = projectionEntry.projectionCandidates.get(source);
    if (mayProject === undefined) {
      mayProject = formulaMayProjectLegacyTable(source, projectionEntry.databaseTitle);
      projectionEntry.projectionCandidates.set(source, mayProject);
    }
    if (!mayProject) return undefined;
    if (projectionEntry.scope === undefined) {
      const currentRows = rowsOf(state, databaseId);
      if (currentRows.length > MAX_TABLE_PROJECTION_ROWS) {
        // The adapter rejects before reading row properties; avoid cloning a source already over limit.
        projectionEntry.scope = createLegacyTableProjectionScope(
          { databaseId, rows: currentRows },
          projectionEntry.databaseTitle,
        );
      } else {
        const snapshot = pilotData.snapshot(databaseId);
        projectionEntry.scope =
          snapshot.status === 'ready'
            ? createLegacyTableProjectionScope(snapshot, projectionEntry.databaseTitle)
            : null;
      }
    }

    const scope = projectionEntry.scope;
    if (!scope) return undefined;
    return createLegacyTableProjectionContext(scope, database.properties, source);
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
  const before = propertySnapshots(commands);
  const prior = getState();
  const result =
    commands.length === 1 ? getSession().execute(commands[0]!) : getSession().executeAll(commands);
  if (!result.ok) toast(result.error, { tone: 'error' });
  else {
    if (before) recordProperties(before);
    runAutomations(prior, result.value, commands);
  }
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
const PROPERTY_COMMANDS = new Set<Command['type']>(['database.set', 'page.setProperties', 'page.setFields']);
const MAX_PROPERTY_STEPS = 100;
type Snapshot = Array<{
  id: PageId;
  database: PageMeta['database'];
  properties: PageMeta['properties'];
  extra: PageMeta['extra'];
}>;
let undoStack: Array<{ before: Snapshot; after: Snapshot }> = [];
let redoStack: Array<{ before: Snapshot; after: Snapshot }> = [];
let replaying = false;
let recorded = 0;

function snapshot(ids: PageId[]): Snapshot {
  const pages = getState().pages;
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

function recordProperties(before: Snapshot): void {
  const after = snapshot(before.map((page) => page.id));
  if (JSON.stringify(before) === JSON.stringify(after)) return;
  undoStack = [...undoStack, { before, after }].slice(-MAX_PROPERTY_STEPS);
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
  const target = direction === 'undo' ? step.before : step.after;
  const pages = getState().pages;
  const commands: Command[] = target.flatMap(({ id, database, properties, extra }): Command[] => {
    const page = pages[id];
    if (!page) return [];
    const now = Date.now();
    return [
      ...(page.kind === 'database' && database ? [{ type: 'database.set' as const, id, database, now }] : []),
      { type: 'page.setFields' as const, id, properties, extra, now },
    ];
  });
  replaying = true;
  try {
    const result = getSession().executeAll(commands);
    if (!result.ok) {
      toast(result.error, { tone: 'error' });
      return true;
    }
  } finally {
    replaying = false;
  }
  to.push(step);
  return true;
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
