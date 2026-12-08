import { databaseHasSequenceDefaults } from '../../../core/commands';
import type { Command } from '../../../core/commands';
import {
  insertPropertyInDatabase,
  newOption,
  planDuplicateProperty,
  rowsOf,
  titleLabelMatchesProperty,
} from '../../../core/database';
import type { DatabaseDef, PageId, PropDef, PropValue, RelationLimit, SelectOption, ViewDef } from '../../../core/model';
import { isEffectivelyTrashed } from '../../../core/tree';
import { isVaultFilePropType, isVaultImageFile, validateVaultFilePath } from '../../../core/vaultFiles';
import { adoptRows } from '../../../core/properties';
import {
  planCreateRelationProperty,
  planDeletePropertyWithCleanup,
  planEnableInverseRelation,
  planRelationBatchUpdate,
  planUnlinkInverseRelation,
  planUpdateRelationSettings,
} from '../../../core/relations';
import { newId } from '../../platform/files';
import { toast } from '../../ui';
import { t } from '../../i18n';
import {
  createSequencedDatabaseRow,
  getSession,
  getState,
  getWorkspaceSessionGeneration,
  isCurrentWorkspaceSession,
  run,
  runAll,
} from '../../workspace';
import { rowInsertionIndex } from '../../../core/rowOperations';
import type { WorkspaceSession } from '../../../storage/session';

interface PendingDefaultRowCreation {
  readonly id: PageId;
  readonly requestSignature: string;
  readonly pageSignature: string;
}

const pendingDefaultRowCreations = new WeakMap<WorkspaceSession, Map<string, PendingDefaultRowCreation>>();

function pendingCreationsFor(session: WorkspaceSession): Map<string, PendingDefaultRowCreation> {
  let pending = pendingDefaultRowCreations.get(session);
  if (!pending) {
    pending = new Map();
    pendingDefaultRowCreations.set(session, pending);
  }
  return pending;
}

function createdRowSignature(session: WorkspaceSession, id: PageId): string | null {
  const state = session.getState();
  const page = state.pages[id];
  if (!page) return null;
  const { lastOpenedAt: _lastOpenedAt, ...stablePage } = page;
  return JSON.stringify({ page: stablePage, doc: state.docs[id] });
}

function notifyDefaultRowSaveFailure(session: WorkspaceSession): void {
  toast(
    session.saveStatus.error ?? 'The row could not be saved. Retry the same create action before closing the workspace.',
    { tone: 'error' },
  );
}

function mediaDefaultsForCreation(database: DatabaseDef | null | undefined, values: Record<string, PropValue>): PropDef[] {
  return database?.properties.filter(
    (property) => isVaultFilePropType(property.type) && property.fillMode === 'default' &&
      !Object.hasOwn(values, property.id),
  ) ?? [];
}

function relationDefaultsForCreation(database: DatabaseDef | null | undefined, values: Record<string, PropValue>): PropDef[] {
  return database?.properties.filter(
    (property) => property.type === 'relation' && property.fillMode === 'default' &&
      (property.defaultRelationRowIds?.length ?? 0) > 0 && !Object.hasOwn(values, property.id),
  ) ?? [];
}

function hasEffectiveMediaDefault(property: PropDef): boolean {
  return Boolean(property.defaultFormula) ||
    (Object.hasOwn(property, 'defaultValue') && property.defaultValue !== null && property.defaultValue !== '');
}

export function databaseOf(id: PageId): DatabaseDef | null {
  return getState().pages[id]?.database ?? null;
}

// every change to a database's properties and views goes through here as one step. rows whose frontmatter
// has a key named like a property, such as one just added, get that value in it
export function updateDatabase(
  id: PageId,
  change: (database: DatabaseDef) => DatabaseDef,
  addKeys: string[] = [],
  historyViewId?: string,
): boolean {
  const session = getSession();
  const state = session.getState();
  const page = state.pages[id];
  const current = databaseOf(id);
  if (
    !current || !page || page.kind !== 'database' || page.encrypted ||
    session.unreadable.has(id) || session.protectedReasons.has(id) ||
    isEffectivelyTrashed(state.pages, id)
  ) return false;
  const adopted = adoptRows(change(current), rowsOf(state, id), newId, addKeys);
  const now = Date.now();
  return runAll([
    { type: 'database.set', id, database: adopted.database, now },
    ...adopted.rows.map((row): Command => ({
      type: 'page.setFields',
      id: row.id,
      properties: row.properties,
      extra: row.extra,
      now,
    })),
  ], historyViewId !== undefined ? { databaseId: id, viewId: historyViewId } : undefined).ok;
}

// turns frontmatter keys the rows already have into columns, with a type that fits their values
export function addColumnsFromPages(id: PageId, keys: string[]): boolean {
  return updateDatabase(id, (database) => database, keys);
}

export function updateProp(dbId: PageId, propId: string, change: (prop: PropDef) => PropDef): boolean {
  return updateDatabase(dbId, (database) => ({
    ...database,
    properties: database.properties.map((prop) => (prop.id === propId ? change(prop) : prop)),
  }));
}

export function updateView(dbId: PageId, viewId: string, change: (view: ViewDef) => ViewDef): void {
  updateDatabase(dbId, (database) => ({
    ...database,
    views: database.views.map((view) => (view.id === viewId ? change(view) : view)),
  }), [], viewId);
}

export function protectedIdsFromSession(): Set<PageId> {
  const session = getSession();
  const ids = new Set<PageId>(session.unreadable);
  for (const id of session.protectedReasons.keys()) ids.add(id);
  return ids;
}

function touchesRelationProperty(updates: ReadonlyArray<{ rowId: PageId; propId: string }>): boolean {
  const state = getState();
  return updates.some(({ rowId, propId }) => {
    const row = state.pages[rowId];
    const db = row?.parentId ? state.pages[row.parentId]?.database : undefined;
    return db?.properties.some((candidate) => candidate.id === propId && candidate.type === 'relation') ?? false;
  });
}

export function setValue(rowId: PageId, propId: string, value: PropValue): boolean {
  return setValues([{ rowId, propId, value }]);
}

export function setValues(updates: Array<{ rowId: PageId; propId: string; value: PropValue }>): boolean {
  if (updates.length === 0) return true;
  if (touchesRelationProperty(updates)) {
    const plan = planRelationBatchUpdate(getState(), updates, {
      protectedIds: protectedIdsFromSession(),
      now: Date.now(),
    });
    if (!plan.ok) {
      toast(plan.reason, { tone: 'error' });
      return false;
    }
    if (plan.commands.length === 0) return true;
    return runAll(plan.commands).ok;
  }
  const now = Date.now();
  if (updates.length === 1) {
    const [{ rowId, propId, value }] = updates as [{ rowId: PageId; propId: string; value: PropValue }];
    return run({ type: 'page.setProperties', id: rowId, values: { [propId]: value }, now }).ok;
  }
  return runAll(
    updates.map(({ rowId, propId, value }): Command => ({
      type: 'page.setProperties',
      id: rowId,
      values: { [propId]: value },
      now,
    })),
  ).ok;
}

// adds an option to a select property and returns it, or the existing one with that name
export function ensureOption(dbId: PageId, propId: string, name: string): SelectOption | null {
  const prop = databaseOf(dbId)?.properties.find((candidate) => candidate.id === propId);
  const clean = name.trim();
  if (!prop || !clean) return null;
  const existing = prop.options.find((option) => option.name.toLowerCase() === clean.toLowerCase());
  if (existing) return existing;
  const option = newOption(clean, prop.options.length, newId);
  updateProp(dbId, propId, (current) => ({ ...current, options: [...current.options, option] }));
  return option;
}

export function createRow(dbId: PageId, values: Record<string, PropValue> = {}, title = ''): PageId | null {
  const id = newId();
  const result = run({ type: 'page.create', id, parentId: dbId, now: Date.now(), title, properties: values });
  return result.ok ? id : null;
}

export async function createRowAsync(
  dbId: PageId,
  values: Record<string, PropValue> = {},
  title = '',
  requestedId?: PageId,
  position?: {
    anchorRowId: PageId | null;
    placement: 'before' | 'after';
    isAnchorVisible?: () => boolean;
    canCreate?: () => boolean;
    onStaged?: (rowId: PageId) => void;
  },
): Promise<PageId | null> {
  const capturedSession = getSession();
  const sessionGeneration = getWorkspaceSessionGeneration();
  const currentState = capturedSession.getState();
  const positionKey = position ? [position.anchorRowId, position.placement] : null;
  const requestSignature = JSON.stringify([dbId, title, values, positionKey]);
  const requestKey = requestedId ? `id:${requestedId}` : `request:${requestSignature}`;
  const pending = pendingCreationsFor(capturedSession);
  const previous = pending.get(requestKey);
  const id = requestedId ?? previous?.id ?? newId();
  const sourceDatabase = currentState.pages[dbId]?.database;
  const sourceMediaDefaults = mediaDefaultsForCreation(sourceDatabase, values);
  const mediaDefaultSnapshot = JSON.stringify(sourceMediaDefaults);
  const mediaDefaults = sourceMediaDefaults.filter(hasEffectiveMediaDefault);
  let creationValues = values;
  const validateMediaDefaults = async (allowMutationFence = false) => {
    const stateBefore = capturedSession.getState();
    const databasePage = stateBefore.pages[dbId];
    if (
      !isCurrentWorkspaceSession(capturedSession, sessionGeneration) || capturedSession.isClosed ||
      (!allowMutationFence && capturedSession.isMutationFenced) ||
      capturedSession.saveStatus.errorCode === 'save-conflict'
    ) return { ok: false as const, error: t('database.defaultFileUnavailable') };
    if (JSON.stringify(mediaDefaultsForCreation(databasePage?.database, values)) !== mediaDefaultSnapshot) {
      return { ok: false as const, error: t('database.defaultFileChanged') };
    }
    if (
      !databasePage || databasePage.kind !== 'database' || !databasePage.database ||
      databasePage.encrypted || capturedSession.unreadable.has(dbId) ||
      capturedSession.protectedReasons.has(dbId) || isEffectivelyTrashed(stateBefore.pages, dbId)
    ) return { ok: false as const, error: t('database.defaultFileUnavailable') };

    const currentMediaDefaults = mediaDefaultsForCreation(databasePage.database, values)
      .filter(hasEffectiveMediaDefault);
    if (currentMediaDefaults.length === 0) return { ok: true as const, state: stateBefore, properties: values };
    const fileDefaults: Array<{ id: string; name: string; type: 'file' | 'image'; path: string }> = [];
    for (const property of currentMediaDefaults) {
      if (property.defaultFormula) {
        return {
          ok: false as const,
          error: t('database.defaultFileFormulaUnsupported', { name: property.name }),
        };
      }
      if (!isVaultFilePropType(property.type) || typeof property.defaultValue !== 'string') {
        return { ok: false as const, error: t('database.invalidVaultFilePath', { name: property.name }) };
      }
      const checked = validateVaultFilePath(property.defaultValue);
      if (!checked.ok || checked.value !== property.defaultValue) {
        return { ok: false as const, error: t('database.invalidVaultFilePath', { name: property.name }) };
      }
      fileDefaults.push({ id: property.id, name: property.name, type: property.type, path: checked.value });
    }
    const regularFiles = await capturedSession.listRegularVaultFiles(fileDefaults.map((file) => file.path));
    if (
      !isCurrentWorkspaceSession(capturedSession, sessionGeneration) ||
      capturedSession.isClosed ||
      (!allowMutationFence && capturedSession.isMutationFenced) ||
      capturedSession.saveStatus.errorCode === 'save-conflict'
    ) return { ok: false as const, error: t('database.defaultFileUnavailable') };
    const latestState = capturedSession.getState();
    const latestDatabasePage = latestState.pages[dbId];
    if (
      !latestDatabasePage || latestDatabasePage.kind !== 'database' || !latestDatabasePage.database ||
      latestDatabasePage.encrypted || capturedSession.unreadable.has(dbId) ||
      capturedSession.protectedReasons.has(dbId) || isEffectivelyTrashed(latestState.pages, dbId)
    ) {
      return { ok: false as const, error: t('database.defaultFileUnavailable') };
    }
    const latestMediaDefaults = mediaDefaultsForCreation(latestDatabasePage.database, values);
    if (JSON.stringify(latestMediaDefaults) !== mediaDefaultSnapshot) {
      return { ok: false as const, error: t('database.defaultFileChanged') };
    }
    const properties = { ...values };
    for (const fileDefault of fileDefaults) {
      if (!regularFiles.has(fileDefault.path) || (fileDefault.type === 'image' && !isVaultImageFile(fileDefault.path))) {
        return {
          ok: false as const,
          error: fileDefault.type === 'image' && regularFiles.has(fileDefault.path)
            ? t('database.invalidVaultImage', { name: fileDefault.name })
            : t('database.defaultFileMissing', { name: fileDefault.name, path: fileDefault.path }),
        };
      }
      properties[fileDefault.id] = fileDefault.path;
    }
    return { ok: true as const, state: latestState, properties };
  };

  let creationState = currentState;
  if (!previous && mediaDefaults.length > 0) {
    const checked = await validateMediaDefaults();
    if (!checked.ok) {
      toast(checked.error, { tone: 'error' });
      return null;
    }
    creationState = checked.state;
    creationValues = checked.properties;
  }

  if (!previous && creationState.pages[id]) {
    toast('That row ID is already in use. Retry with a new create action.', { tone: 'error' });
    return null;
  }

  if (previous) {
    if (previous.requestSignature !== requestSignature) {
      toast('The pending row changed. Retry its original values before creating another row.', { tone: 'error' });
      return null;
    }
    if (createdRowSignature(capturedSession, previous.id) !== previous.pageSignature) {
      toast('The pending row changed and cannot be retried safely.', { tone: 'error' });
      return null;
    }
    if (!(await capturedSession.flush())) {
      notifyDefaultRowSaveFailure(capturedSession);
      return null;
    }
    capturedSession.clearDefaultRowCreationPending(previous.id);
    pending.delete(requestKey);
    return isCurrentWorkspaceSession(capturedSession, sessionGeneration) ? previous.id : null;
  }

  // A prior defaulted row can be retried by the autosave timer, but it remains guarded until an
  // explicit create action confirms the pending write. Do not stack another create on that state.
  if (capturedSession.pendingDefaultRowCreationIds.length > 0) {
    if (!(await capturedSession.flush())) {
      notifyDefaultRowSaveFailure(capturedSession);
      return null;
    }
    capturedSession.clearAllDefaultRowCreationsPending();
    pending.clear();
    if (!isCurrentWorkspaceSession(capturedSession, sessionGeneration)) return null;
    const checked = await validateMediaDefaults();
    if (!checked.ok) {
      toast(checked.error, { tone: 'error' });
      return null;
    }
    creationState = checked.state;
    creationValues = checked.properties;
  }
  if (!isCurrentWorkspaceSession(capturedSession, sessionGeneration)) return null;

  const creationDatabase = creationState.pages[dbId]?.database;
  const defaultRelationProperties = relationDefaultsForCreation(creationDatabase, creationValues);
  const relationDefaultSnapshot = JSON.stringify(defaultRelationProperties);
  const requiresDurableDefaultSave = defaultRelationProperties.length > 0;

  const index = position
    ? rowInsertionIndex(creationState, dbId, position.anchorRowId, position.placement)
    : null;
  if (position && index === null) {
    toast('The row used for insertion is no longer in this table.', { tone: 'error' });
    return null;
  }
  if (position?.isAnchorVisible && !position.isAnchorVisible()) return null;
  if (position?.canCreate && !position.canCreate()) return null;
  const command: Extract<Command, { type: 'page.create' }> = {
    type: 'page.create',
    id,
    parentId: dbId,
    now: Date.now(),
    title,
    properties: creationValues,
    ...(index !== null ? { index } : {}),
  };
  if (databaseHasSequenceDefaults(creationDatabase)) {
    if (requiresDurableDefaultSave) capturedSession.beginDefaultRowCreation(id);
    const resolveIndex = position
      ? (state: ReturnType<typeof getState>) => {
          if (
            !isCurrentWorkspaceSession(capturedSession, sessionGeneration) ||
            capturedSession.isClosed ||
            capturedSession.isMutationFenced ||
            capturedSession.saveStatus.errorCode === 'save-conflict'
          ) return null;
          const databasePage = state.pages[dbId];
          if (
            !databasePage || databasePage.kind !== 'database' || !databasePage.database || databasePage.encrypted ||
            capturedSession.unreadable.has(dbId) || capturedSession.protectedReasons.has(dbId) ||
            isEffectivelyTrashed(state.pages, dbId)
          ) return null;
          if (position.isAnchorVisible && !position.isAnchorVisible()) return null;
          if (position.canCreate && !position.canCreate()) return null;
          const anchor = position.anchorRowId ? state.pages[position.anchorRowId] : undefined;
          if (
            position.anchorRowId &&
            (!anchor || anchor.parentId !== dbId || anchor.encrypted || isEffectivelyTrashed(state.pages, anchor.id) ||
              capturedSession.unreadable.has(anchor.id) || capturedSession.protectedReasons.has(anchor.id))
          ) return null;
          return rowInsertionIndex(state, dbId, position.anchorRowId, position.placement);
        }
      : undefined;
    const result = await createSequencedDatabaseRow(
      command,
      resolveIndex,
      position?.onStaged,
      async () => {
        const checked = await validateMediaDefaults();
        if (!checked.ok) return checked.error;
        if (
          JSON.stringify(relationDefaultsForCreation(checked.state.pages[dbId]?.database, checked.properties)) !==
          relationDefaultSnapshot
        ) return t('database.defaultRelationChanged');
        return null;
      },
    );
    if (!requiresDurableDefaultSave && !result.ok) return null;
    if (!result.ok && !capturedSession.getState().pages[id]) {
      if (requiresDurableDefaultSave) capturedSession.finishDefaultRowCreation(id);
      return null;
    }
    if (!result.ok && capturedSession.getState().pages[id]?.parentId !== dbId) {
      if (requiresDurableDefaultSave) capturedSession.finishDefaultRowCreation(id);
      return null;
    }
    if (requiresDurableDefaultSave) capturedSession.finishDefaultRowCreation(id);
  } else {
    if (requiresDurableDefaultSave) {
      const result = await capturedSession.applyDefaultRelationBatch(
        id,
        [command],
        creationState,
        [],
        position?.onStaged,
        async () => {
          const checked = await validateMediaDefaults(true);
          return checked.ok ? null : checked.error;
        },
      );
      if (!result.ok) {
        if (result.staged) {
          const pageSignature = createdRowSignature(capturedSession, id);
          if (pageSignature) pending.set(requestKey, { id, requestSignature, pageSignature });
        }
        toast(result.error, { tone: 'error' });
        return null;
      }
      return isCurrentWorkspaceSession(capturedSession, sessionGeneration) ? id : null;
    }
    const result = run(command);
    if (!result.ok) return null;
    position?.onStaged?.(id);
  }

  if (!requiresDurableDefaultSave) return id;
  capturedSession.markDefaultRowCreationPending(id);
  const pageSignature = createdRowSignature(capturedSession, id);
  if (!pageSignature) {
    capturedSession.clearDefaultRowCreationPending(id);
    return null;
  }
  pending.set(requestKey, { id, requestSignature, pageSignature });
  if (!(await capturedSession.flush())) {
    notifyDefaultRowSaveFailure(capturedSession);
    return null;
  }
  capturedSession.clearDefaultRowCreationPending(id);
  pending.delete(requestKey);
  return isCurrentWorkspaceSession(capturedSession, sessionGeneration) ? id : null;
}

export function titleLabelConflicts(database: DatabaseDef, label: string): boolean {
  return titleLabelMatchesProperty(database, label);
}

export function setTitleLabel(dbId: PageId, label: string | null): boolean {
  const clean = label?.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 200) ?? '';
  return updateDatabase(dbId, (database) => {
    const { titleLabel: _old, ...rest } = database;
    return clean ? { ...rest, titleLabel: clean } : rest;
  });
}

export function setDisplayProperty(dbId: PageId, propertyId: string | null): boolean {
  return updateDatabase(dbId, (database) => {
    const { displayPropertyId: _old, ...rest } = database;
    return propertyId ? { ...rest, displayPropertyId: propertyId } : rest;
  });
}

export function insertPropertyAt(
  dbId: PageId,
  anchorKey: string,
  position: 'before' | 'after',
  property: PropDef,
  activeViewId?: string,
): boolean {
  return updateDatabase(dbId, (database) =>
    insertPropertyInDatabase(database, anchorKey, position, property, activeViewId),
  );
}

export function duplicateProperty(
  dbId: PageId,
  propertyId: string,
  includeValues: boolean,
  copySuffix: string,
): PropDef | null {
  const session = getSession();
  const state = session.getState();
  if (includeValues) {
    const blockedRow = rowsOf(state, dbId).find(
      (row) => session.unreadable.has(row.id) || session.protectedReasons.has(row.id) || row.encrypted,
    );
    if (blockedRow) {
      toast(
        session.protectedReasons.get(blockedRow.id) ??
          'A protected row cannot be copied into a new property.',
        { tone: 'error' },
      );
      return null;
    }
  }
  const plan = planDuplicateProperty(
    state,
    dbId,
    propertyId,
    newId(),
    includeValues,
    Date.now(),
    copySuffix,
  );
  if (!plan) return null;
  return runAll(plan.commands).ok ? plan.property : null;
}

export function createRelationProperty(
  dbId: PageId,
  property: PropDef,
  inverse?: { create: boolean; inverseName: string; inverseLimit?: RelationLimit },
): boolean {
  const plan = planCreateRelationProperty({
    state: getState(),
    dbId,
    property,
    ...(inverse?.create
      ? {
          inverse: {
            create: true,
            inversePropId: newId(),
            inverseName: inverse.inverseName,
            inverseLimit: inverse.inverseLimit,
          },
        }
      : {}),
    protectedIds: protectedIdsFromSession(),
    now: Date.now(),
  });
  if (!plan.ok) {
    toast(plan.reason, { tone: 'error' });
    return false;
  }
  return runAll(plan.commands).ok;
}

export function insertRelationPropertyAt(
  dbId: PageId,
  anchorKey: string,
  position: 'before' | 'after',
  property: PropDef,
  activeViewId?: string,
  inverse?: { create: boolean; inverseName: string; inverseLimit?: RelationLimit },
): boolean {
  const plan = planCreateRelationProperty({
    state: getState(),
    dbId,
    property,
    insertAt: { anchorKey, position, activeViewId },
    ...(inverse?.create
      ? {
          inverse: {
            create: true,
            inversePropId: newId(),
            inverseName: inverse.inverseName,
            inverseLimit: inverse.inverseLimit,
          },
        }
      : {}),
    protectedIds: protectedIdsFromSession(),
    now: Date.now(),
  });
  if (!plan.ok) {
    toast(plan.reason, { tone: 'error' });
    return false;
  }
  return runAll(plan.commands).ok;
}

export function enableInverseRelation(
  dbId: PageId,
  propId: string,
  options:
    | { mode: 'create'; inverseName: string; inverseLimit?: RelationLimit }
    | { mode: 'link'; inversePropId: string },
): boolean {
  const plan = planEnableInverseRelation({
    state: getState(),
    dbId,
    propId,
    mode: options.mode,
    inversePropId: options.mode === 'create' ? newId() : options.inversePropId,
    inverseName: options.mode === 'create' ? options.inverseName : undefined,
    inverseLimit: options.mode === 'create' ? options.inverseLimit : undefined,
    protectedIds: protectedIdsFromSession(),
    now: Date.now(),
  });
  if (!plan.ok) {
    toast(plan.reason, { tone: 'error' });
    return false;
  }
  return plan.commands.length === 0 ? true : runAll(plan.commands).ok;
}

export function unlinkInverseRelation(dbId: PageId, propId: string): boolean {
  const plan = planUnlinkInverseRelation({
    state: getState(),
    dbId,
    propId,
    protectedIds: protectedIdsFromSession(),
    now: Date.now(),
  });
  if (!plan.ok) {
    toast(plan.reason, { tone: 'error' });
    return false;
  }
  return plan.commands.length === 0 ? true : runAll(plan.commands).ok;
}

export function updateRelationSettings(
  dbId: PageId,
  propId: string,
  options: { nextRelation?: string | undefined; nextLimit?: RelationLimit },
): boolean {
  const plan = planUpdateRelationSettings({
    state: getState(),
    dbId,
    propId,
    ...options,
    protectedIds: protectedIdsFromSession(),
    now: Date.now(),
  });
  if (!plan.ok) {
    toast(plan.reason, { tone: 'error' });
    return false;
  }
  return plan.commands.length === 0 ? true : runAll(plan.commands).ok;
}

export function deletePropertyWithCleanup(dbId: PageId, propId: string): boolean {
  const plan = planDeletePropertyWithCleanup({
    state: getState(),
    dbId,
    propId,
    protectedIds: protectedIdsFromSession(),
    now: Date.now(),
  });
  if (!plan.ok) {
    toast(plan.reason, { tone: 'error' });
    return false;
  }
  return runAll(plan.commands).ok;
}
