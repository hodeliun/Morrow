import type { Command } from '../../../core/commands';
import {
  insertPropertyInDatabase,
  newOption,
  planDuplicateProperty,
  rowsOf,
  titleLabelMatchesProperty,
} from '../../../core/database';
import type { DatabaseDef, PageId, PropDef, PropValue, SelectOption, ViewDef } from '../../../core/model';
import { adoptRows } from '../../../core/properties';
import { newId } from '../../platform/files';
import { toast } from '../../ui';
import { getSession, getState, run, runAll } from '../../workspace';

export function databaseOf(id: PageId): DatabaseDef | null {
  return getState().pages[id]?.database ?? null;
}

// every change to a database's properties and views goes through here as one step. rows whose frontmatter
// has a key named like a property, such as one just added, get that value in it
export function updateDatabase(
  id: PageId,
  change: (database: DatabaseDef) => DatabaseDef,
  addKeys: string[] = [],
): boolean {
  const current = databaseOf(id);
  if (!current) return false;
  const adopted = adoptRows(change(current), rowsOf(getState(), id), newId, addKeys);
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
  ]).ok;
}

// turns frontmatter keys the rows already have into columns, with a type that fits their values
export function addColumnsFromPages(id: PageId, keys: string[]): boolean {
  return updateDatabase(id, (database) => database, keys);
}

export function updateProp(dbId: PageId, propId: string, change: (prop: PropDef) => PropDef): void {
  updateDatabase(dbId, (database) => ({
    ...database,
    properties: database.properties.map((prop) => (prop.id === propId ? change(prop) : prop)),
  }));
}

export function updateView(dbId: PageId, viewId: string, change: (view: ViewDef) => ViewDef): void {
  updateDatabase(dbId, (database) => ({
    ...database,
    views: database.views.map((view) => (view.id === viewId ? change(view) : view)),
  }));
}

export function setValue(rowId: PageId, propId: string, value: PropValue): boolean {
  return run({ type: 'page.setProperties', id: rowId, values: { [propId]: value }, now: Date.now() }).ok;
}

export function setValues(updates: Array<{ rowId: PageId; propId: string; value: PropValue }>): boolean {
  if (updates.length === 0) return true;
  const now = Date.now();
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
