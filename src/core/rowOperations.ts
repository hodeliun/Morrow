import { applyCommand, databaseHasSequenceDefaults } from './commands';
import type { Command } from './commands';
import { literalizeNamedControls, validateDoc } from './doc';
import { rowsOf } from './database';
import { displayTitle, MAX_TITLE_LENGTH } from './model';
import type { DatabaseDef, DocNode, PageId, PageMeta, PropDef, PropValue, ViewDef, WorkspaceState } from './model';
import {
  inspectInverseRelation,
  planRelationBatchUpdate,
  relationTargets,
  resolveRelationTargetRow,
} from './relations';
import { fail, ok } from './result';
import type { Result } from './result';
import { childrenOf, descendantsOf, isEffectivelyTrashed } from './tree';
import { MAX_ROW_CLIPBOARD_ROWS } from './rowClipboard';

export type RowOperationKind = 'insert' | 'duplicate' | 'trash' | 'reorder';
export type RowPlacement = 'before' | 'after';

export interface RowOperationRecord {
  id: PageId;
  before: PageMeta | null;
  after: PageMeta | null;
  beforeDoc: DocNode | null;
  afterDoc: DocNode | null;
}

export interface RowOperationPlan {
  kind: RowOperationKind;
  databaseId: PageId;
  rowIds: PageId[];
  baseState: WorkspaceState;
  commands: Command[];
  records: RowOperationRecord[];
  beforeOrder: PageId[];
  afterOrder: PageId[];
}

/** Returns the complete order after moving a selected block around one sibling anchor. */
export function rowOrderAfterMove(
  currentIds: readonly PageId[],
  rowIds: readonly PageId[],
  anchorRowId: PageId,
  placement: RowPlacement,
): PageId[] | null {
  const currentSet = new Set(currentIds);
  const selected = new Set(rowIds);
  if (
    currentSet.size !== currentIds.length || selected.size !== rowIds.length || rowIds.length === 0 ||
    rowIds.some((id) => !currentSet.has(id)) || selected.has(anchorRowId) || !currentSet.has(anchorRowId)
  ) return null;
  const selectedInOrder = currentIds.filter((id) => selected.has(id));
  const desired = currentIds.filter((id) => !selected.has(id));
  const anchorIndex = desired.indexOf(anchorRowId);
  if (anchorIndex < 0) return null;
  desired.splice(anchorIndex + (placement === 'after' ? 1 : 0), 0, ...selectedInOrder);
  return desired;
}

/** Returns every row whose sibling index differs between two complete orders. */
export function rowOrderChangedIds(before: readonly PageId[], after: readonly PageId[]): PageId[] {
  const afterIndex = new Map(after.map((id, index) => [id, index]));
  if (
    before.length !== after.length || afterIndex.size !== after.length ||
    before.some((id) => !afterIndex.has(id))
  ) return [...new Set([...before, ...after])];
  return before.filter((id, index) => afterIndex.get(id) !== index);
}

/** Predicts every row whose order metadata a block reorder will touch, without simulating commands. */
export function rowOrderMutationIds(
  before: readonly PageId[],
  after: readonly PageId[],
  pages: WorkspaceState['pages'],
): PageId[] {
  const touched = new Set(rowOrderChangedIds(before, after));
  let firstDifference = 0;
  while (firstDifference < before.length && before[firstDifference] === after[firstDifference])
    firstDifference += 1;
  if (firstDifference === before.length) return [...touched];

  // The first page.move normalizes every live sibling to its position, even if its index stays put.
  const firstMovedId = after[firstDifference];
  const firstMoveFrom = before.indexOf(firstMovedId!);
  if (firstMoveFrom < firstDifference) return [...touched];
  const afterFirstMove = [...before];
  afterFirstMove.splice(firstMoveFrom, 1);
  afterFirstMove.splice(firstDifference, 0, firstMovedId!);
  afterFirstMove.forEach((id, index) => {
    if (pages[id]?.order !== index) touched.add(id);
  });

  // Remaining page.move commands advance through the final prefix; every shifted row has a
  // different index in the final order than it had immediately after the first move.
  for (const id of rowOrderChangedIds(afterFirstMove, after)) touched.add(id);
  return [...touched];
}

function hasStoredValue(value: PropValue | undefined): boolean {
  return value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0);
}

function isDerived(prop: PropDef): boolean {
  return (
    prop.type === 'formula' || prop.type === 'createdTime' || prop.type === 'updatedTime' ||
    prop.fillMode === 'calculated'
  );
}

function tableOf(state: WorkspaceState, databaseId: PageId): DatabaseDef | null {
  const page = state.pages[databaseId];
  return page?.kind === 'database' && page.database && page.trashedAt === null ? page.database : null;
}

function validateTable(
  state: WorkspaceState,
  databaseId: PageId,
  protectedIds: ReadonlySet<PageId> = new Set(),
): Result<DatabaseDef> {
  const database = tableOf(state, databaseId);
  if (!database) return fail('The target is no longer a table.');
  const page = state.pages[databaseId]!;
  if (page.encrypted || protectedIds.has(databaseId)) return fail('The target table is protected or read only.');
  return ok(database);
}

function validateRows(
  state: WorkspaceState,
  databaseId: PageId,
  rowIds: readonly PageId[],
  protectedIds: ReadonlySet<PageId> = new Set(),
): Result<PageMeta[]> {
  if (rowIds.length === 0) return fail('Select at least one row.');
  if (rowIds.length > MAX_ROW_CLIPBOARD_ROWS)
    return fail(`A row operation can include at most ${MAX_ROW_CLIPBOARD_ROWS} rows.`);
  if (new Set(rowIds).size !== rowIds.length) return fail('A row was selected more than once.');
  const rows: PageMeta[] = [];
  for (const id of rowIds) {
    const row = state.pages[id];
    if (!row || row.parentId !== databaseId || isEffectivelyTrashed(state.pages, id))
      return fail('A selected row is no longer in this table. Refresh the selection and try again.');
    if (row.encrypted || protectedIds.has(id)) return fail('Protected rows cannot be operated on.');
    if (row.kind === 'database' || row.database) return fail('A nested table cannot be operated on as a row.');
    rows.push(row);
  }
  return ok(rows);
}

function simulate(state: WorkspaceState, commands: readonly Command[]): Result<WorkspaceState> {
  let next = state;
  for (const command of commands) {
    const applied = applyCommand(next, command);
    if (!applied.ok) return fail(applied.error);
    next = applied.value.state;
  }
  return ok(next);
}

function makePlan(
  state: WorkspaceState,
  kind: RowOperationKind,
  databaseId: PageId,
  rowIds: readonly PageId[],
  commands: Command[],
): Result<RowOperationPlan> {
  if (commands.length === 0) return fail('This row operation would not change anything.');
  const next = simulate(state, commands);
  if (!next.ok) return next;
  const changed = new Set<PageId>();
  const ids = new Set([...Object.keys(state.pages), ...Object.keys(next.value.pages)]);
  for (const id of ids) {
    if (state.pages[id] !== next.value.pages[id] || state.docs[id] !== next.value.docs[id]) changed.add(id);
  }
  const records = [...changed].sort().map((id) => ({
    id,
    before: state.pages[id] ? structuredClone(state.pages[id]!) : null,
    after: next.value.pages[id] ? structuredClone(next.value.pages[id]!) : null,
    beforeDoc: state.docs[id] ? structuredClone(state.docs[id]!) : null,
    afterDoc: next.value.docs[id] ? structuredClone(next.value.docs[id]!) : null,
  }));
  return ok({
    kind,
    databaseId,
    rowIds: [...rowIds],
    baseState: state,
    commands,
    records,
    beforeOrder: childrenOf(state.pages, databaseId).map((row) => row.id),
    afterOrder: childrenOf(next.value.pages, databaseId).map((row) => row.id),
  });
}

/** Resolves a stable before/after anchor against the current sibling order. */
export function rowInsertionIndex(
  state: WorkspaceState,
  databaseId: PageId,
  anchorRowId: PageId | null,
  placement: RowPlacement,
): number | null {
  const siblings = childrenOf(state.pages, databaseId);
  if (anchorRowId === null) return siblings.length;
  const index = siblings.findIndex((row) => row.id === anchorRowId);
  return index < 0 ? null : index + (placement === 'after' ? 1 : 0);
}

export function planInsertRow(
  state: WorkspaceState,
  databaseId: PageId,
  anchorRowId: PageId | null,
  placement: RowPlacement,
  id: PageId,
  now: number,
  protectedIds: ReadonlySet<PageId> = new Set(),
): Result<RowOperationPlan> {
  const database = validateTable(state, databaseId, protectedIds);
  if (!database.ok) return database;
  if (databaseHasSequenceDefaults(database.value))
    return fail('Rows in this table must be created through the durable sequence reservation flow.');
  if (state.pages[id]) return fail('The new row id is already in use.');
  const index = rowInsertionIndex(state, databaseId, anchorRowId, placement);
  if (index === null) return fail('The row used for insertion is no longer in this table.');
  return makePlan(state, 'insert', databaseId, [id], [
    { type: 'page.create', id, parentId: databaseId, title: '', now, index },
  ]);
}

/** Plans several inserted rows as one atomic workspace command batch. */
export function planInsertRowsAfter(
  state: WorkspaceState,
  databaseId: PageId,
  anchorRowId: PageId,
  rows: readonly { id: PageId; title: string; properties: Record<string, PropValue> }[],
  now: number,
  protectedIds: ReadonlySet<PageId> = new Set(),
): Result<RowOperationPlan> {
  const database = validateTable(state, databaseId, protectedIds);
  if (!database.ok) return database;
  if (databaseHasSequenceDefaults(database.value))
    return fail('Rows in this table must be created through the durable sequence reservation flow.');
  if (rows.length === 0) return fail('This row operation would not change anything.');
  if (rows.length > MAX_ROW_CLIPBOARD_ROWS)
    return fail(`A row operation can include at most ${MAX_ROW_CLIPBOARD_ROWS} rows.`);
  const siblings = childrenOf(state.pages, databaseId);
  const anchorIndex = siblings.findIndex((row) => row.id === anchorRowId);
  if (anchorIndex < 0 || isEffectivelyTrashed(state.pages, anchorRowId))
    return fail('The row used for insertion is no longer in this table.');
  const ids = rows.map((row) => row.id);
  if (new Set(ids).size !== ids.length || ids.some((id) => state.pages[id]))
    return fail('A new row id is already in use.');
  const commands = rows.map((row, index): Command => ({
    type: 'page.create',
    id: row.id,
    parentId: databaseId,
    title: row.title,
    properties: row.properties,
    now,
    index: anchorIndex + index + 1,
  }));
  return makePlan(state, 'insert', databaseId, ids, commands);
}

export function planTrashRows(
  state: WorkspaceState,
  databaseId: PageId,
  rowIds: readonly PageId[],
  now: number,
  protectedIds: ReadonlySet<PageId> = new Set(),
): Result<RowOperationPlan> {
  const database = validateTable(state, databaseId, protectedIds);
  if (!database.ok) return database;
  const rows = validateRows(state, databaseId, rowIds, protectedIds);
  if (!rows.ok) return rows;
  return makePlan(state, 'trash', databaseId, rowIds, [
    ...rowIds.map((id): Command => ({ type: 'page.trash', id, now })),
  ]);
}

function reorderMutationProblem(
  state: WorkspaceState,
  changedIds: readonly PageId[],
  commands: readonly Command[],
  protectedIds: ReadonlySet<PageId>,
): string | null {
  const touchedIds = new Set(changedIds);
  for (const command of commands) {
    if (command.type === 'page.move') touchedIds.add(command.id);
  }
  for (const id of touchedIds) {
    const row = state.pages[id];
    if (!row) return 'A row used by this reorder is no longer available.';
    if (row.encrypted || protectedIds.has(id))
      return 'A protected row would be moved as part of this reorder.';
    if (row.kind === 'database' || row.database)
      return 'A nested table cannot be moved with its parent rows.';
  }
  return null;
}

/** Reorders selected rows only when the active table view is manual and contains every sibling. */
export function planReorderRows(
  state: WorkspaceState,
  databaseId: PageId,
  rowIds: readonly PageId[],
  anchorRowId: PageId,
  placement: RowPlacement,
  visibleRowIds: readonly PageId[],
  view: ViewDef,
  protectedIds: ReadonlySet<PageId> = new Set(),
): Result<RowOperationPlan> {
  const database = validateTable(state, databaseId, protectedIds);
  if (!database.ok) return database;
  const rows = validateRows(state, databaseId, rowIds, protectedIds);
  if (!rows.ok) return rows;
  const siblings = childrenOf(state.pages, databaseId);
  const siblingIds = siblings.map((row) => row.id);
  if (
    view.sorts.length > 0 || view.filters.length > 0 ||
    view.groupBy !== null || Boolean(view.search?.trim()) ||
    visibleRowIds.length !== siblingIds.length || visibleRowIds.some((id, index) => id !== siblingIds[index])
  ) return fail('Reordering requires the complete table in an unfiltered, unsorted, ungrouped view.');
  const anchor = siblings.find((row) => row.id === anchorRowId);
  if (!anchor) return fail('The row used for reordering is no longer visible.');
  if (anchor.encrypted || protectedIds.has(anchorRowId) || anchor.kind === 'database' || anchor.database)
    return fail('A protected row cannot be used as a reorder anchor.');

  const selected = new Set(rowIds);
  if (selected.has(anchorRowId)) return fail('Drop the selected rows before or after a different row.');
  const orderedSelection = siblingIds.filter((id) => selected.has(id));
  const desired = rowOrderAfterMove(siblingIds, orderedSelection, anchorRowId, placement);
  if (!desired) return fail('The selected rows could not be placed in that order safely.');
  const commands = commandsForOrder(state, databaseId, desired);
  if (!commands) return fail('The selected rows could not be placed in that order safely.');
  const mutationProblem = reorderMutationProblem(
    state,
    rowOrderMutationIds(siblingIds, desired, state.pages),
    commands,
    protectedIds,
  );
  if (mutationProblem) return fail(mutationProblem);
  const planned = makePlan(state, 'reorder', databaseId, orderedSelection, commands);
  if (!planned.ok) return planned;
  const actualMutationProblem = reorderMutationProblem(
    state,
    planned.value.records.map((record) => record.id),
    commands,
    protectedIds,
  );
  return actualMutationProblem ? fail(actualMutationProblem) : planned;
}

export function planDuplicateRows(
  state: WorkspaceState,
  databaseId: PageId,
  rowIds: readonly PageId[],
  newId: () => PageId,
  now: number,
  copySuffix: string,
  protectedIds: ReadonlySet<PageId> = new Set(),
): Result<RowOperationPlan> {
  const database = validateTable(state, databaseId, protectedIds);
  if (!database.ok) return database;
  const sourceRows = validateRows(state, databaseId, rowIds, protectedIds);
  if (!sourceRows.ok) return sourceRows;
  const entries: Array<{ page: PageMeta; doc: DocNode }> = [];
  for (const page of sourceRows.value) {
    const doc = validateDoc(state.docs[page.id] ?? { type: 'doc' });
    if (!doc.ok) return fail(`The content of “${page.title || 'Untitled'}” cannot be duplicated: ${doc.error}`);
    entries.push({ page, doc: doc.value });
  }

  const occupied = new Set(Object.keys(state.pages));
  const copies: Array<{ source: PageMeta; id: PageId; properties: Record<string, PropValue>; doc: DocNode }> = [];
  for (const entry of entries) {
    let id: PageId | null = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = newId();
      if (/^[A-Za-z0-9_-]{1,64}$/.test(candidate) && !occupied.has(candidate)) {
        id = candidate;
        break;
      }
    }
    if (!id) return fail('A unique row id could not be created. Try the operation again.');
    occupied.add(id);
    const properties: Record<string, PropValue> = {};
    for (const property of database.value.properties) {
      if (isDerived(property)) continue;
      if (property.type === 'relation') {
        const value = entry.page.properties[property.id] ?? null;
        properties[property.id] = null;
        if (!hasStoredValue(value)) continue;
        const inverse = inspectInverseRelation(state, databaseId, property.id);
        if (inverse.status === 'broken')
          return fail(`Relation “${property.name}” has a broken reciprocal link and cannot be duplicated safely.`);
        if (inverse.status === 'valid' && inverse.targetProp?.relationLimit === 'single')
          return fail(`Relation “${property.name}” has a single reciprocal link that cannot be duplicated without displacing an existing link.`);
        const targetId = property.relation;
        const target = targetId ? state.pages[targetId] : undefined;
        if (!target || target.kind !== 'database' || isEffectivelyTrashed(state.pages, targetId!))
          return fail(`Relation “${property.name}” has no available target table and cannot be duplicated safely.`);
        for (const title of relationTargets(value)) {
          const matches = rowsOf(state, target.id).filter(
            (row) => displayTitle(row).trim().toLowerCase() === title.trim().toLowerCase(),
          );
          if (matches.length !== 1 || !resolveRelationTargetRow(state, target.id, title))
            return fail(`Relation “${property.name}” does not point to one unique live row and cannot be duplicated safely.`);
        }
      } else {
        properties[property.id] = structuredClone(entry.page.properties[property.id] ?? null);
      }
    }
    for (const [propertyId, value] of Object.entries(entry.page.properties)) {
      if (!database.value.properties.some((property) => property.id === propertyId))
        properties[propertyId] = structuredClone(value);
    }
    copies.push({ source: entry.page, id, properties, doc: literalizeNamedControls(entry.doc) });
  }

  const insertionIndex = rowInsertionIndex(state, databaseId, rowIds.at(-1) ?? null, 'after');
  if (insertionIndex === null) return fail('A selected row is no longer in this table.');
  const createCommands: Command[] = copies.map(({ source, id, properties, doc }, index) => ({
    type: 'page.create',
    id,
    parentId: databaseId,
    title: `${source.title}${copySuffix ? ` ${copySuffix}` : ''}`.slice(0, MAX_TITLE_LENGTH),
    now,
    index: insertionIndex + index,
    icon: source.icon,
    tags: structuredClone(source.tags),
    hideTasks: source.hideTasks,
    cover: source.cover,
    ...(typeof source.calculatedResultBackground === 'boolean'
      ? { calculatedResultBackground: source.calculatedResultBackground }
      : {}),
    coverPosition: source.coverPosition,
    extra: structuredClone(source.extra),
    properties,
    doc: structuredClone(doc),
  }));
  const created = simulate(state, createCommands);
  if (!created.ok) return created;

  const relationUpdates = copies.flatMap(({ source, id }) =>
    database.value.properties
      .filter((property) => property.type === 'relation' && !isDerived(property))
      .map((property) => ({ rowId: id, propId: property.id, value: source.properties[property.id] ?? null })),
  );
  const relationPlan = planRelationBatchUpdate(created.value, relationUpdates, { protectedIds, now });
  if (!relationPlan.ok) return fail(relationPlan.reason);
  const expectedBacklinks = new Set<string>();
  for (const copy of copies) {
    for (const property of database.value.properties) {
      if (property.type !== 'relation' || isDerived(property)) continue;
      expectedBacklinks.add(`${copy.id}\0${property.id}`);
      const inverse = inspectInverseRelation(created.value, databaseId, property.id);
      if (inverse.status !== 'valid' || !inverse.targetDb || !inverse.targetProp) continue;
      for (const title of relationTargets(copy.source.properties[property.id] ?? null)) {
        const target = resolveRelationTargetRow(created.value, inverse.targetDb.id, title);
        if (target) expectedBacklinks.add(`${target.id}\0${inverse.targetProp.id}`);
      }
    }
  }
  if (relationPlan.touchedCells.some((cell) => !expectedBacklinks.has(`${cell.rowId}\0${cell.propertyId}`)))
    return fail('Duplicating these relations would change an unrelated relation. The rows were not duplicated.');

  return makePlan(state, 'duplicate', databaseId, copies.map((copy) => copy.id), [
    ...createCommands,
    ...relationPlan.commands,
  ]);
}

/** Rebuilds a duplicate plan after its sequence values have been durably reserved. */
export function planDuplicateRowsWithSequenceValues(
  state: WorkspaceState,
  plan: RowOperationPlan,
  valuesByRowId: ReadonlyMap<PageId, Readonly<Record<string, PropValue>>>,
  indexByRowId: ReadonlyMap<PageId, number> = new Map(),
): Result<RowOperationPlan> {
  if (plan.kind !== 'duplicate') return fail('Only duplicate row plans can receive sequence values.');
  const commands = plan.commands.map((command): Command => {
    if (command.type !== 'page.create') return command;
    const values = valuesByRowId.get(command.id);
    const index = indexByRowId.get(command.id);
    return {
      ...command,
      ...(values ? { properties: { ...(command.properties ?? {}), ...values } } : {}),
      ...(index === undefined ? {} : { index }),
    };
  });
  return makePlan(state, 'duplicate', plan.databaseId, plan.rowIds, commands);
}

/** Includes synchronous automation changes in the state fingerprint used by a contextual Undo action. */
export function observeRowOperation(plan: RowOperationPlan, afterState: WorkspaceState): RowOperationPlan {
  const ids = new Set([...Object.keys(plan.baseState.pages), ...Object.keys(afterState.pages)]);
  const records = [...ids]
    .filter((id) => plan.baseState.pages[id] !== afterState.pages[id] || plan.baseState.docs[id] !== afterState.docs[id])
    .sort()
    .map((id) => ({
      id,
      before: plan.baseState.pages[id] ? structuredClone(plan.baseState.pages[id]!) : null,
      after: afterState.pages[id] ? structuredClone(afterState.pages[id]!) : null,
      beforeDoc: plan.baseState.docs[id] ? structuredClone(plan.baseState.docs[id]!) : null,
      afterDoc: afterState.docs[id] ? structuredClone(afterState.docs[id]!) : null,
    }));
  return {
    ...plan,
    records,
    afterOrder: childrenOf(afterState.pages, plan.databaseId).map((row) => row.id),
  };
}

/** Plans one guarded Undo for a whole row operation. */
export function planUndoRowOperation(
  state: WorkspaceState,
  plan: RowOperationPlan,
  now: number,
  protectedIds: ReadonlySet<PageId> = new Set(),
): Result<Command[]> {
  if (plan.rowIds.some((id) => protectedIds.has(id)))
    return fail('Undo is unavailable because one of these rows is protected or read only.');
  for (const record of plan.records) {
    if (
      JSON.stringify(state.pages[record.id] ?? null) !== JSON.stringify(record.after) ||
      JSON.stringify(state.docs[record.id] ?? null) !== JSON.stringify(record.afterDoc)
    ) return fail('These rows changed after the operation, so the Undo was not applied.');
  }

  const recordedIds = new Set(plan.records.map((record) => record.id));
  let commands: Command[];
  if (plan.kind === 'insert' || plan.kind === 'duplicate') {
    if (
      plan.kind === 'duplicate' &&
      plan.records.some((record) => !plan.rowIds.includes(record.id) && protectedIds.has(record.id))
    ) return fail('Undo is unavailable because a reciprocal target is protected or read only.');
    const unrecordedChild = plan.rowIds.some((id) =>
      descendantsOf(state.pages, id).some((child) => !recordedIds.has(child.id)),
    );
    if (unrecordedChild)
      return fail('Undo would also move child pages outside this operation to the trash. Move them first.');
    const restoreBacklinks: Command[] = [];
    if (plan.kind === 'duplicate') {
      const duplicateIds = new Set(plan.rowIds);
      for (const record of plan.records) {
        if (duplicateIds.has(record.id) || !record.before || !record.after) continue;
        const database = record.before.parentId ? state.pages[record.before.parentId]?.database : undefined;
        if (!database) continue;
        const values: Record<string, PropValue> = {};
        for (const property of database.properties) {
          if (
            property.type === 'relation' &&
            JSON.stringify(record.before.properties[property.id] ?? null) !==
              JSON.stringify(record.after.properties[property.id] ?? null)
          ) values[property.id] = structuredClone(record.before.properties[property.id] ?? null);
        }
        if (Object.keys(values).length > 0) {
          restoreBacklinks.push({ type: 'page.setProperties', id: record.id, values, now });
        }
      }
    }
    commands = [
      ...restoreBacklinks,
      ...plan.rowIds.map((id): Command => ({ type: 'page.trash', id, now })),
    ];
  } else if (plan.kind === 'trash') {
    const restoreCommands: Command[] = plan.rowIds.map((id) => ({ type: 'page.restore', id }));
    const restored = simulate(state, restoreCommands);
    if (!restored.ok) return restored;
    const orderCommands = commandsForOrder(restored.value, plan.databaseId, plan.beforeOrder);
    if (!orderCommands) return fail('The original row order could not be restored safely.');
    commands = [...restoreCommands, ...orderCommands];
  } else {
    const currentOrder = childrenOf(state.pages, plan.databaseId).map((row) => row.id);
    const orderCommands = commandsForOrder(state, plan.databaseId, plan.beforeOrder);
    if (!orderCommands) return fail('The original row order could not be restored safely.');
    const mutationProblem = reorderMutationProblem(
      state,
      rowOrderMutationIds(currentOrder, plan.beforeOrder, state.pages),
      orderCommands,
      protectedIds,
    );
    if (mutationProblem) return fail(mutationProblem);
    commands = orderCommands;
  }
  const checked = simulate(state, commands);
  if (!checked.ok) return checked;
  if (plan.kind === 'reorder') {
    const changedIds = Object.keys(state.pages).filter(
      (id) => state.pages[id] !== checked.value.pages[id] || state.docs[id] !== checked.value.docs[id],
    );
    const mutationProblem = reorderMutationProblem(state, changedIds, commands, protectedIds);
    if (mutationProblem) return fail(mutationProblem);
  }
  return ok(commands);
}

function commandsForOrder(state: WorkspaceState, databaseId: PageId, desired: readonly PageId[]): Command[] | null {
  let next = state;
  const commands: Command[] = [];
  const currentIds = childrenOf(state.pages, databaseId).map((row) => row.id);
  if (
    desired.length !== currentIds.length ||
    new Set(desired).size !== desired.length ||
    desired.some((id) => !currentIds.includes(id))
  ) return null;
  for (let index = 0; index < desired.length; index++) {
    const id = desired[index]!;
    const current = childrenOf(next.pages, databaseId).map((row) => row.id);
    if (current[index] === id) continue;
    const command: Command = { type: 'page.move', id, parentId: databaseId, index };
    const applied = applyCommand(next, command);
    if (!applied.ok) return null;
    next = applied.value.state;
    commands.push(command);
  }
  return childrenOf(next.pages, databaseId).map((row) => row.id).every((id, index) => id === desired[index])
    ? commands
    : null;
}
