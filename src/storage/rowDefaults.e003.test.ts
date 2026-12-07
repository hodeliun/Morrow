import { describe, expect, it } from 'vitest';
import type { Command } from '../core/commands';
import { bindFormulaReferences } from '../core/formulaBindings';
import type { DatabaseDef, PropDef } from '../core/model';
import type { VaultOp } from '../core/vault/plan';
import { createRow } from '../app/components/database/data';
import { formValues } from '../app/components/database/FormView';
import { rowCreationUndoAction } from '../app/operations';
import { setSession } from '../app/workspace';
import { MemoryVault } from './memoryVault';
import { WorkspaceSession } from './session';
import { VaultRepository } from './vaultRepository';

let counter = 0;
const newId = () => `defaults-${++counter}`;

class TrackingMemoryVault extends MemoryVault {
  readonly batches: VaultOp[][] = [];

  override async apply(operations: VaultOp[]) {
    this.batches.push(operations.slice());
    return super.apply(operations);
  }
}

async function open(vault: MemoryVault): Promise<WorkspaceSession> {
  const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 60_000 });
  if (!opened.ok) throw new Error(opened.error);
  return opened.value;
}

function database(): DatabaseDef {
  const properties: PropDef[] = [
      { id: 'score', name: 'Score', type: 'number', options: [], fillMode: 'default', defaultValue: 7 },
      { id: 'enabled', name: 'Enabled', type: 'checkbox', options: [], fillMode: 'default', defaultValue: true },
      { id: 'note', name: 'Note', type: 'text', options: [], fillMode: 'default', defaultValue: 'automatic' },
      { id: 'empty', name: 'Empty', type: 'text', options: [], fillMode: 'default', defaultValue: '' },
      { id: 'blank', name: 'Blank', type: 'text', options: [], fillMode: 'default', defaultValue: null },
      {
        id: 'labels', name: 'Labels', type: 'multiSelect', options: [{ id: 'chosen', name: 'Chosen', color: 'blue' }],
        fillMode: 'default', defaultValue: ['chosen'],
      },
    ];
  const sourceDatabase: DatabaseDef = { properties, views: [] };
  const defaultFormula = 'thisRow.Score + 1';
  const defaultFormulaBindings = bindFormulaReferences(defaultFormula, 'table', [
    { id: 'table', title: 'Table', kind: 'database', database: sourceDatabase },
  ]);
  return {
    properties: [
      ...properties,
      {
        id: 'derived', name: 'Derived', type: 'number', options: [], fillMode: 'default',
        defaultFormula, defaultFormulaBindings,
      },
    ],
    views: [],
  };
}

function withoutDefaults(source: DatabaseDef): DatabaseDef {
  return {
    ...source,
    properties: source.properties.map((property) => {
      const manual = { ...property };
      delete manual.fillMode;
      delete manual.defaultValue;
      delete manual.defaultFormula;
      delete manual.defaultFormulaBindings;
      return manual;
    }),
  };
}

async function createDatabaseAndInitialRow(session: WorkspaceSession, definition = database()): Promise<void> {
  const result = session.executeAll([
    {
      type: 'page.create', id: 'table', parentId: null, now: 1, title: 'Table', kind: 'database', database: definition,
    },
    { type: 'page.create', id: 'generated-row', parentId: 'table', now: 2, title: 'Generated' },
  ] as Command[]);
  if (!result.ok) throw new Error(result.error);
  if (!(await session.flush())) throw new Error(session.saveStatus.error ?? 'Initial rows were not saved.');
}

describe('row defaults through vault persistence', () => {
  it('keeps touched form blanks explicit and leaves untouched fields out', () => {
    const fields: PropDef[] = [
      { id: 'text', name: 'Text', type: 'text', options: [], fillMode: 'default' },
      { id: 'number', name: 'Number', type: 'number', options: [], fillMode: 'default' },
      { id: 'checkbox', name: 'Checkbox', type: 'checkbox', options: [], fillMode: 'default' },
      { id: 'multi', name: 'Multi', type: 'multiSelect', options: [], fillMode: 'default' },
      { id: 'manual', name: 'Manual', type: 'text', options: [] },
    ];
    expect(formValues(fields, {})).toEqual({});
    expect(formValues(fields, { text: '', number: '', checkbox: false, multi: [], manual: '' })).toEqual({
      text: '', number: null, checkbox: false, multi: [],
    });
  });

  it('round trips explicit blanks, keeps values after defaults are removed, and undoes/restores the same row', async () => {
    const vault = new TrackingMemoryVault();
    const first = await open(vault);
    await createDatabaseAndInitialRow(first);
    expect(first.getState().pages['generated-row']?.properties).toMatchObject({
      score: 7, enabled: true, note: 'automatic', empty: '', blank: null, labels: ['chosen'], derived: 8,
    });
    expect(await first.flush()).toBe(true);
    expect(vault.text('Table/Generated.md')).toBeDefined();
    await first.close();

    const session = await open(vault);
    setSession(session);
    const id = createRow('table', { score: 0, enabled: false, note: '', labels: [] }, 'Explicit');
    if (!id) throw new Error('The explicit row was not created.');
    expect(session.getState().pages[id]?.properties).toMatchObject({ score: 0, enabled: false, note: '', labels: [], derived: 1 });
    expect(await session.flush()).toBe(true);
    const originalRowText = vault.text('Table/Explicit.md');
    expect(originalRowText).toBeDefined();

    const undo = rowCreationUndoAction('table', id);
    if (!undo) throw new Error('The row undo action was not available.');
    const beforeOpen = session.getState().pages[id]!;
    expect(session.execute({ type: 'page.markOpened', id, now: 4 }).ok).toBe(true);
    await undo.run();
    expect(session.getState().pages[id]?.trashedAt).not.toBeNull();
    expect(session.getState().pages[id]?.id).toBe(beforeOpen.id);
    expect(session.execute({ type: 'page.restore', id }).ok).toBe(true);
    expect(await session.flush()).toBe(true);
    expect(session.getState().pages[id]?.properties).toMatchObject({ score: 0, enabled: false, note: '', labels: [], derived: 1 });

    const table = session.getState().pages.table!;
    const persistedRowBeforeSchemaChange = vault.text('Table/Explicit.md');
    const changed = session.execute({
      type: 'database.set',
      id: table.id,
      now: 5,
      database: withoutDefaults(table.database!),
    });
    if (!changed.ok) throw new Error(changed.error);
    vault.batches.length = 0;
    expect(await session.flush()).toBe(true);
    const writes = vault.batches.flat().filter((operation) => operation.op === 'write').map((operation) => operation.path);
    expect(writes).not.toContain('Table/Explicit.md');
    expect(vault.text('Table/Explicit.md')).toBe(persistedRowBeforeSchemaChange);
    expect(vault.text('Table/Generated.md')).toBeDefined();
    await session.close();

    const reopened = await open(vault);
    const explicit = reopened.getState().pages[id];
    expect(explicit?.properties).toMatchObject({ score: 0, enabled: false, note: '', labels: [], derived: 1 });
    expect(Object.hasOwn(explicit!.properties, 'note')).toBe(true);
    expect(Object.hasOwn(explicit!.properties, 'labels')).toBe(true);
    expect(explicit?.properties.empty).toBe('');
    expect(Object.hasOwn(explicit!.properties, 'blank')).toBe(true);
    expect(explicit?.properties.blank).toBeNull();
    expect(Object.hasOwn(reopened.getState().pages['generated-row']!.properties, 'score')).toBe(true);
    expect(reopened.getState().pages['generated-row']?.properties).toMatchObject({ score: 7, derived: 8 });
    await reopened.close();
  });

  it('rejects a staged default row when its source schema changed after the snapshot', async () => {
    const vault = new TrackingMemoryVault();
    const session = await open(vault);
    await createDatabaseAndInitialRow(session);
    const baseline = vault.text('Table.md');
    if (baseline === undefined) throw new Error('The database file was not saved.');
    const created = session.execute({ type: 'page.create', id: 'staged-row', parentId: 'table', now: 3, title: 'Staged' });
    if (!created.ok) throw new Error(created.error);
    vault.files.set('Table.md', `${baseline}\n# Changed outside Morrow\n`);

    expect(await session.flush()).toBe(false);
    expect(session.saveStatus.error).toMatch(/source database changed on disk/i);
    expect(vault.text('Table/Staged.md')).toBeUndefined();
    await session.close();
  });

  it('does not let an old undo action trash a same-ID row after switching vault sessions', async () => {
    const firstVault = new TrackingMemoryVault();
    const first = await open(firstVault);
    await createDatabaseAndInitialRow(first);
    setSession(first);
    const firstId = createRow('table', {}, 'Shared ID');
    if (!firstId) throw new Error('The source row was not created.');
    const undo = rowCreationUndoAction('table', firstId);
    if (!undo) throw new Error('The row undo action was not available.');

    const secondVault = new TrackingMemoryVault();
    const second = await open(secondVault);
    const secondDatabase = second.executeAll([
      { type: 'page.create', id: 'table', parentId: null, now: 1, title: 'Table', kind: 'database', database: database() },
      { type: 'page.create', id: firstId, parentId: 'table', now: 2, title: 'Shared ID' },
    ]);
    if (!secondDatabase.ok) throw new Error(secondDatabase.error);
    setSession(second);
    await undo.run();
    expect(first.getState().pages[firstId]?.trashedAt).toBeNull();
    expect(second.getState().pages[firstId]?.trashedAt).toBeNull();
    await first.close();
    await second.close();
  });
});
