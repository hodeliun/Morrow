import { describe, expect, it } from 'vitest';
import type { Command } from '../core/commands';
import { newPageMeta } from '../core/model';
import type { DatabaseDef, WorkspaceState } from '../core/model';
import { linkTargetMatches, resolveLinkTarget } from '../core/search';
import type { VaultOp, VaultOpResult } from '../core/vault/plan';
import { rowCreationUndoAction } from '../app/operations';
import { createRowAsync } from '../app/components/database/data';
import { setSession } from '../app/workspace';
import { getUi, setUi } from '../app/ui';
import { MemoryVault } from './memoryVault';
import { WorkspaceSession } from './session';
import { VaultRepository } from './vaultRepository';

let counter = 0;
const newId = () => `relation-defaults-${++counter}`;

class FailBacklinkOnceVault extends MemoryVault {
  failPageId: string | null = null;
  failuresRemaining = 0;

  override async apply(operations: VaultOp[]): Promise<VaultOpResult[]> {
    const index = this.failPageId
      ? operations.findIndex((operation) => operation.op === 'write' && operation.id === this.failPageId)
      : -1;
    if (index < 0 || this.failuresRemaining <= 0) return super.apply(operations);
    this.failuresRemaining--;
    const completed = index > 0 ? await super.apply(operations.slice(0, index)) : [];
    return [...completed, { ok: false, code: 'error', message: 'synthetic inverse write failure' }];
  }
}

class PausedBacklinkVault extends MemoryVault {
  pauseTargetWrite = false;
  onTargetWriteStarted: (() => void) | null = null;
  waitForTargetWrite: Promise<void> | null = null;

  override async apply(operations: VaultOp[]): Promise<VaultOpResult[]> {
    const writesTarget = operations.some((operation) => operation.op === 'write' && operation.id === 'target-row');
    if (this.pauseTargetWrite && writesTarget) {
      this.onTargetWriteStarted?.();
      await this.waitForTargetWrite;
    }
    return super.apply(operations);
  }
}

async function open(vault: MemoryVault): Promise<WorkspaceSession> {
  const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 60_000 });
  if (!opened.ok) throw new Error(opened.error);
  return opened.value;
}

describe('relation row defaults (#425)', () => {
  it('keeps the legacy resolver result for extension and basename whitespace', () => {
    const state = {
      pages: { alpha: newPageMeta({ id: 'alpha', parentId: null, title: 'Alpha' }) },
      docs: {},
    } as WorkspaceState;
    for (const target of ['Alpha .md', 'dir/ Alpha', 'dir/ Alpha .md']) {
      expect(resolveLinkTarget(state, target)).toBe('alpha');
      expect(linkTargetMatches(state, target).map((page) => page.id)).toEqual(['alpha']);
    }
  });

  it('creates one reciprocal link, undoes/restores the same row, and reopens without duplicates', async () => {
    const vault = new MemoryVault();
    const session = await open(vault);
    setSession(session);
    const targetDatabase: DatabaseDef = {
      properties: [{
        id: 'back', name: 'Sources', type: 'relation', options: [], relation: 'source-db', inversePropertyId: 'linked',
      }],
      views: [],
    };
    const sourceDatabase: DatabaseDef = {
      properties: [
        {
          id: 'linked', name: 'Target', type: 'relation', options: [], relation: 'target-db', inversePropertyId: 'back',
          fillMode: 'default', defaultRelationRowIds: ['target-row'], relationLimit: 'single',
        },
        {
          id: 'legacy', name: 'Legacy target', type: 'relation', options: [], relation: 'target-db',
          fillMode: 'default', defaultValue: ['Legacy target'],
        },
      ],
      views: [],
    };
    const setup = session.executeAll([
      { type: 'page.create', id: 'target-db', parentId: null, now: 1, title: 'Targets', kind: 'database', database: targetDatabase },
      { type: 'page.create', id: 'source-db', parentId: null, now: 1, title: 'Sources', kind: 'database', database: sourceDatabase },
      { type: 'page.create', id: 'target-row', parentId: 'target-db', now: 2, title: 'Old target' },
      { type: 'page.create', id: 'legacy-target', parentId: 'target-db', now: 2, title: 'Legacy target' },
    ] as Command[]);
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;
    expect(await session.flush()).toBe(true);

    const targetRow = session.getState().pages['target-row']!;
    expect(session.execute({ type: 'page.rename', id: targetRow.id, title: 'Renamed target', now: 3 }).ok).toBe(true);
    session.unreadable.add('target-row');
    const protectedCreate = session.execute({
      type: 'page.create', id: 'blocked-row', parentId: 'source-db', now: 4, title: 'Blocked source',
    });
    expect(protectedCreate.ok).toBe(false);
    expect(protectedCreate.ok ? '' : protectedCreate.error).toMatch(/protected|unreadable/i);
    expect(session.getState().pages['blocked-row']).toBeUndefined();
    session.unreadable.delete('target-row');
    session.unreadable.add('target-db');
    const protectedTableCreate = session.execute({
      type: 'page.create', id: 'blocked-by-table', parentId: 'source-db', now: 4, title: 'Blocked by table',
    });
    expect(protectedTableCreate.ok).toBe(false);
    expect(protectedTableCreate.ok ? '' : protectedTableCreate.error).toMatch(/table.*protected|unreadable/i);
    expect(session.getState().pages['blocked-by-table']).toBeUndefined();
    session.unreadable.delete('target-db');

    const created = session.execute({
      type: 'page.create', id: 'generated-row', parentId: 'source-db', now: 5, title: 'Generated source',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value.pages['generated-row']?.properties.linked).toEqual(['Renamed target']);
    expect(created.value.pages['generated-row']?.properties.legacy).toEqual(['Legacy target']);
    expect(created.value.pages['target-row']?.properties.back).toEqual(['Generated source']);
    expect(await session.flush()).toBe(true);
    expect(vault.text('Sources.md')).toMatch(/defaultRelationRowIds/);

    const undo = rowCreationUndoAction('source-db', 'generated-row');
    expect(undo).toBeDefined();
    await undo?.run();
    expect(session.getState().pages['generated-row']?.trashedAt).not.toBeNull();
    expect(session.getState().pages['generated-row']?.properties.linked).toBeUndefined();
    expect(session.getState().pages['target-row']?.properties.back).toBeUndefined();
    expect(session.execute({ type: 'page.restore', id: 'generated-row' }).ok).toBe(true);
    expect(session.getState().pages['target-row']?.properties.back).toBeUndefined();
    expect(await session.flush()).toBe(true);
    await session.close();

    const reopened = await open(vault);
    expect(reopened.getState().pages['source-db']?.database?.properties[0]?.defaultRelationRowIds).toEqual(['target-row']);
    expect(reopened.getState().pages['source-db']?.database?.properties[1]?.defaultValue).toEqual(['Legacy target']);
    expect(reopened.getState().pages['generated-row']?.properties.linked).toBeUndefined();
    expect(reopened.getState().pages['generated-row']?.properties.legacy).toEqual(['Legacy target']);
    expect(reopened.getState().pages['target-row']?.properties.back).toBeUndefined();
    expect(reopened.getState().pages['generated-row']?.trashedAt).toBeNull();
    await reopened.close();
  });

  it('refuses undo if the inverse cell changed after the toast was created', async () => {
    const vault = new MemoryVault();
    const session = await open(vault);
    setSession(session);
    const targetDatabase: DatabaseDef = {
      properties: [{
        id: 'back', name: 'Sources', type: 'relation', options: [], relation: 'source-db', inversePropertyId: 'linked',
      }],
      views: [],
    };
    const sourceDatabase: DatabaseDef = {
      properties: [{
        id: 'linked', name: 'Target', type: 'relation', options: [], relation: 'target-db', inversePropertyId: 'back',
        fillMode: 'default', defaultRelationRowIds: ['target-row'],
      }],
      views: [],
    };
    const setup = session.executeAll([
      { type: 'page.create', id: 'target-db', parentId: null, now: 1, title: 'Targets', kind: 'database', database: targetDatabase },
      { type: 'page.create', id: 'source-db', parentId: null, now: 1, title: 'Sources', kind: 'database', database: sourceDatabase },
      { type: 'page.create', id: 'target-row', parentId: 'target-db', now: 2, title: 'Target row' },
    ] as Command[]);
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;
    expect(await session.flush()).toBe(true);
    expect(session.execute({ type: 'page.create', id: 'generated-row', parentId: 'source-db', now: 3, title: 'Generated source' }).ok).toBe(true);
    const undo = rowCreationUndoAction('source-db', 'generated-row');
    expect(undo).toBeDefined();

    expect(session.execute({
      type: 'page.setProperties', id: 'target-row', values: { back: ['Later change'] }, now: 4,
    }).ok).toBe(true);
    await undo?.run();
    expect(session.getState().pages['generated-row']?.trashedAt).toBeNull();
    expect(session.getState().pages['generated-row']?.properties.linked).toEqual(['Target row']);
    expect(session.getState().pages['target-row']?.properties.back).toEqual(['Later change']);
    await session.close();
  });

  it('preflights snapshot source, target, and relation schemas before the reciprocal toast Undo', async () => {
    for (const changedPath of [
      'Sources/Generated source.md',
      'Sources.md',
      'Targets.md',
      'Targets/Target row.md',
    ]) {
      const vault = new MemoryVault();
      const session = await open(vault);
      setSession(session);
      const targetDatabase: DatabaseDef = {
        properties: [{
          id: 'back', name: 'Sources', type: 'relation', options: [], relation: 'source-db', inversePropertyId: 'linked',
        }],
        views: [],
      };
      const sourceDatabase: DatabaseDef = {
        properties: [{
          id: 'linked', name: 'Target', type: 'relation', options: [], relation: 'target-db', inversePropertyId: 'back',
          fillMode: 'default', defaultRelationRowIds: ['target-row'],
        }],
        views: [],
      };
      const setup = session.executeAll([
        { type: 'page.create', id: 'target-db', parentId: null, now: 1, title: 'Targets', kind: 'database', database: targetDatabase },
        { type: 'page.create', id: 'source-db', parentId: null, now: 1, title: 'Sources', kind: 'database', database: sourceDatabase },
        { type: 'page.create', id: 'target-row', parentId: 'target-db', now: 2, title: 'Target row' },
      ] as Command[]);
      expect(setup.ok).toBe(true);
      if (!setup.ok) return;
      expect(await session.flush()).toBe(true);
      expect(await createRowAsync('source-db', {}, 'Generated source', 'generated-row')).toBe('generated-row');

      const undo = rowCreationUndoAction('source-db', 'generated-row');
      expect(undo).toBeDefined();
      const original = vault.text(changedPath)!;
      const external = changedPath === 'Targets/Target row.md'
        ? original.replace('[[Generated source]]', '[[External row]]')
        : `${original}\nExternal edit.\n`;
      expect(external).not.toBe(original);
      vault.files.set(changedPath, external);

      await undo!.run();
      expect(vault.text(changedPath)).toBe(external);
      expect(vault.paths()).toContain('Sources/Generated source.md');
      expect(session.getState().pages['generated-row']?.trashedAt).toBeNull();
      expect(session.getState().pages['generated-row']?.properties.linked).toEqual(['Target row']);
      expect(session.getState().pages['target-row']?.properties.back).toEqual(['Generated source']);
      expect(session.pendingDefaultRowCreationIds).toEqual([]);
      expect(session.queue.hasPending()).toBe(false);
      expect(await session.close()).toBe(true);
    }
  });

  it('retains a partial inverse save for retry and completes both sides after recovery', async () => {
    const vault = new FailBacklinkOnceVault();
    const session = await open(vault);
    setSession(session);
    const targetDatabase: DatabaseDef = {
      properties: [{
        id: 'back', name: 'Sources', type: 'relation', options: [], relation: 'source-db', inversePropertyId: 'linked',
      }],
      views: [],
    };
    const sourceDatabase: DatabaseDef = {
      properties: [{
        id: 'linked', name: 'Target', type: 'relation', options: [], relation: 'target-db', inversePropertyId: 'back',
        fillMode: 'default', defaultRelationRowIds: ['target-row'],
      }],
      views: [],
    };
    const setup = session.executeAll([
      { type: 'page.create', id: 'target-db', parentId: null, now: 1, title: 'Targets', kind: 'database', database: targetDatabase },
      { type: 'page.create', id: 'source-db', parentId: null, now: 1, title: 'Sources', kind: 'database', database: sourceDatabase },
      { type: 'page.create', id: 'target-row', parentId: 'target-db', now: 2, title: 'Target row' },
    ] as Command[]);
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;
    expect(await session.flush()).toBe(true);
    const targetPath = vault.paths().find((path) => path.endsWith('/Target row.md'))!;
    const previousTargetText = vault.text(targetPath);

    vault.failPageId = 'target-row';
    vault.failuresRemaining = 1;
    const created = session.execute({
      type: 'page.create', id: 'new-source', parentId: 'source-db', now: 3, title: 'New source',
    });
    expect(created.ok).toBe(true);
    expect(await session.flush()).toBe(false);
    const sourcePath = vault.paths().find((path) => path.endsWith('/New source.md'))!;
    expect(vault.text(sourcePath)).toMatch(/\[\[Target row\]\]/);
    expect(vault.text(targetPath)).toBe(previousTargetText);
    expect(session.saveStatus.state).toBe('error');

    vault.failPageId = null;
    expect(await session.flush()).toBe(true);
    expect(vault.text(sourcePath)).toMatch(/\[\[Target row\]\]/);
    expect(vault.text(targetPath)).toMatch(/\[\[New source\]\]/);
    expect(session.saveStatus.state).toBe('saved');
    await session.close();
  });

  it('keeps a failed default create retryable and refuses to close before it is durable', async () => {
    const vault = new FailBacklinkOnceVault();
    const session = await open(vault);
    setSession(session);
    const targetDatabase: DatabaseDef = {
      properties: [{
        id: 'back', name: 'Sources', type: 'relation', options: [], relation: 'source-db', inversePropertyId: 'linked',
      }],
      views: [],
    };
    const sourceDatabase: DatabaseDef = {
      properties: [{
        id: 'linked', name: 'Target', type: 'relation', options: [], relation: 'target-db', inversePropertyId: 'back',
        fillMode: 'default', defaultRelationRowIds: ['target-row'],
      }],
      views: [],
    };
    const setup = session.executeAll([
      { type: 'page.create', id: 'target-db', parentId: null, now: 1, title: 'Targets', kind: 'database', database: targetDatabase },
      { type: 'page.create', id: 'source-db', parentId: null, now: 1, title: 'Sources', kind: 'database', database: sourceDatabase },
      { type: 'page.create', id: 'target-row', parentId: 'target-db', now: 2, title: 'Target row' },
    ] as Command[]);
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;
    expect(await session.flush()).toBe(true);

    vault.failPageId = 'target-row';
    vault.failuresRemaining = 100;
    expect(await createRowAsync('source-db', {}, 'Generated source', 'generated-row')).toBeNull();
    expect(session.pendingDefaultRowCreationIds).toEqual(['generated-row']);
    expect(await session.close()).toBe(false);
    expect(session.isClosed).toBe(false);

    vault.failPageId = null;
    expect(await createRowAsync('source-db', {}, 'Generated source', 'generated-row')).toBe('generated-row');
    expect(session.pendingDefaultRowCreationIds).toEqual([]);
    expect(session.getState().pages['generated-row']?.properties.linked).toEqual(['Target row']);
    expect(session.getState().pages['target-row']?.properties.back).toEqual(['Generated source']);
    expect(await session.close()).toBe(true);

    const reopened = await open(vault);
    expect(reopened.getState().pages['generated-row']?.properties.linked).toEqual(['Target row']);
    expect(reopened.getState().pages['target-row']?.properties.back).toEqual(['Generated source']);
    await reopened.close();
  });

  it('waits for reciprocal storage before create success or close', async () => {
    const vault = new PausedBacklinkVault();
    const session = await open(vault);
    setSession(session);
    const targetDatabase: DatabaseDef = {
      properties: [{
        id: 'back', name: 'Sources', type: 'relation', options: [], relation: 'source-db', inversePropertyId: 'linked',
      }],
      views: [],
    };
    const sourceDatabase: DatabaseDef = {
      properties: [{
        id: 'linked', name: 'Target', type: 'relation', options: [], relation: 'target-db', inversePropertyId: 'back',
        fillMode: 'default', defaultRelationRowIds: ['target-row'],
      }],
      views: [],
    };
    const setup = session.executeAll([
      { type: 'page.create', id: 'target-db', parentId: null, now: 1, title: 'Targets', kind: 'database', database: targetDatabase },
      { type: 'page.create', id: 'source-db', parentId: null, now: 1, title: 'Sources', kind: 'database', database: sourceDatabase },
      { type: 'page.create', id: 'target-row', parentId: 'target-db', now: 2, title: 'Target row' },
    ] as Command[]);
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;
    expect(await session.flush()).toBe(true);

    let signalStarted!: () => void;
    const targetWriteStarted = new Promise<void>((resolve) => { signalStarted = resolve; });
    let releaseWrite!: () => void;
    vault.waitForTargetWrite = new Promise<void>((resolve) => { releaseWrite = resolve; });
    vault.onTargetWriteStarted = signalStarted;
    vault.pauseTargetWrite = true;
    let createSettled = false;
    let closeSettled = false;
    const creation = createRowAsync('source-db', {}, 'Generated source').then((id) => {
      createSettled = true;
      return id;
    });
    await targetWriteStarted;
    const generatedRowId = Object.values(session.getState().pages).find(
      (page) => page.title === 'Generated source',
    )?.id;
    expect(generatedRowId).toBeTruthy();
    expect(session.pendingDefaultRowCreationIds).toContain(generatedRowId);
    expect(createSettled).toBe(false);

    const closing = session.close().then((closed) => {
      closeSettled = true;
      return closed;
    });
    await Promise.resolve();
    expect(closeSettled).toBe(true);
    expect(await closing).toBe(false);
    expect(session.isClosed).toBe(false);

    releaseWrite();
    expect(await creation).toBe(generatedRowId);
    expect(await session.close()).toBe(true);
    expect(vault.text('Sources/Generated source.md')).toMatch(/\[\[Target row\]\]/);
    expect(vault.text('Targets/Target row.md')).toMatch(/\[\[Generated source\]\]/);
  });

  it('waits for durable reciprocal writes before the toast Undo reports success', async () => {
    const vault = new PausedBacklinkVault();
    const session = await open(vault);
    setSession(session);
    const targetDatabase: DatabaseDef = {
      properties: [{
        id: 'back', name: 'Sources', type: 'relation', options: [], relation: 'source-db', inversePropertyId: 'linked',
      }],
      views: [],
    };
    const sourceDatabase: DatabaseDef = {
      properties: [{
        id: 'linked', name: 'Target', type: 'relation', options: [], relation: 'target-db', inversePropertyId: 'back',
        fillMode: 'default', defaultRelationRowIds: ['target-row'],
      }],
      views: [],
    };
    const setup = session.executeAll([
      { type: 'page.create', id: 'target-db', parentId: null, now: 1, title: 'Targets', kind: 'database', database: targetDatabase },
      { type: 'page.create', id: 'source-db', parentId: null, now: 1, title: 'Sources', kind: 'database', database: sourceDatabase },
      { type: 'page.create', id: 'target-row', parentId: 'target-db', now: 2, title: 'Target row' },
    ] as Command[]);
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;
    expect(await session.flush()).toBe(true);
    expect(await createRowAsync('source-db', {}, 'Generated source', 'generated-row')).toBe('generated-row');

    setUi({ toasts: [] });
    const undo = rowCreationUndoAction('source-db', 'generated-row');
    expect(undo).toBeDefined();
    let undoSettled = false;
    let releaseWrite!: () => void;
    const targetWriteStarted = new Promise<void>((resolve) => {
      vault.onTargetWriteStarted = resolve;
    });
    vault.waitForTargetWrite = new Promise<void>((resolve) => { releaseWrite = resolve; });
    vault.pauseTargetWrite = true;
    const undoRun = undo!.run().then(() => { undoSettled = true; });
    await targetWriteStarted;

    expect(undoSettled).toBe(false);
    expect(getUi().toasts).toEqual([]);
    expect(session.pendingDefaultRowCreationIds).toContain('generated-row');
    expect(await session.close()).toBe(false);
    expect(session.isClosed).toBe(false);

    releaseWrite();
    await undoRun;
    expect(getUi().toasts.length).toBeGreaterThan(0);
    expect(session.getState().pages['generated-row']?.trashedAt).not.toBeNull();
    expect(session.getState().pages['target-row']?.properties.back).toBeUndefined();
    expect(vault.text('Targets/Target row.md')).not.toMatch(/\[\[Generated source\]\]/);
    expect(await session.close()).toBe(true);
  });

  it('retains a partial toast Undo for retry and vetoes close until both sides land', async () => {
    const vault = new FailBacklinkOnceVault();
    const session = await open(vault);
    setSession(session);
    const targetDatabase: DatabaseDef = {
      properties: [{
        id: 'back', name: 'Sources', type: 'relation', options: [], relation: 'source-db', inversePropertyId: 'linked',
      }],
      views: [],
    };
    const sourceDatabase: DatabaseDef = {
      properties: [{
        id: 'linked', name: 'Target', type: 'relation', options: [], relation: 'target-db', inversePropertyId: 'back',
        fillMode: 'default', defaultRelationRowIds: ['target-row'],
      }],
      views: [],
    };
    const setup = session.executeAll([
      { type: 'page.create', id: 'target-db', parentId: null, now: 1, title: 'Targets', kind: 'database', database: targetDatabase },
      { type: 'page.create', id: 'source-db', parentId: null, now: 1, title: 'Sources', kind: 'database', database: sourceDatabase },
      { type: 'page.create', id: 'target-row', parentId: 'target-db', now: 2, title: 'Target row' },
    ] as Command[]);
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;
    expect(await session.flush()).toBe(true);
    expect(await createRowAsync('source-db', {}, 'Generated source', 'generated-row')).toBe('generated-row');

    vault.failPageId = 'target-row';
    vault.failuresRemaining = 10;
    const undo = rowCreationUndoAction('source-db', 'generated-row');
    expect(undo).toBeDefined();
    await undo!.run();
    expect(session.getState().pages['generated-row']?.trashedAt).not.toBeNull();
    expect(session.pendingDefaultRowCreationIds).toEqual(['generated-row']);
    expect(await session.close()).toBe(false);
    expect(session.isClosed).toBe(false);

    vault.failPageId = null;
    expect(await session.flush()).toBe(true);
    expect(session.pendingDefaultRowCreationIds).toEqual([]);
    expect(await session.close()).toBe(true);
    const reopened = await open(vault);
    expect(reopened.getState().pages['generated-row']?.trashedAt).not.toBeNull();
    expect(reopened.getState().pages['generated-row']?.properties.linked).toBeUndefined();
    expect(reopened.getState().pages['target-row']?.properties.back).toBeUndefined();
    await reopened.close();
  });

  it('preflights the default relation target schema and selected row on disk', async () => {
    for (const changed of ['schema', 'row'] as const) {
      const vault = new MemoryVault();
      const session = await open(vault);
      setSession(session);
      const targetDatabase: DatabaseDef = {
        properties: [{
          id: 'back', name: 'Sources', type: 'relation', options: [], relation: 'source-db', inversePropertyId: 'linked',
        }],
        views: [],
      };
      const sourceDatabase: DatabaseDef = {
        properties: [{
          id: 'linked', name: 'Target', type: 'relation', options: [], relation: 'target-db', inversePropertyId: 'back',
          fillMode: 'default', defaultRelationRowIds: ['target-row'],
        }],
        views: [],
      };
      const setup = session.executeAll([
        { type: 'page.create', id: 'target-db', parentId: null, now: 1, title: 'Targets', kind: 'database', database: targetDatabase },
        { type: 'page.create', id: 'source-db', parentId: null, now: 1, title: 'Sources', kind: 'database', database: sourceDatabase },
        { type: 'page.create', id: 'target-row', parentId: 'target-db', now: 2, title: 'Target row' },
      ] as Command[]);
      expect(setup.ok).toBe(true);
      if (!setup.ok) return;
      expect(await session.flush()).toBe(true);

      const targetPath = vault.paths().find((path) => path.endsWith(changed === 'schema' ? 'Targets.md' : '/Target row.md'))!;
      const original = vault.text(targetPath)!;
      vault.files.set(
        targetPath,
        changed === 'schema' ? original.replace('name: Sources', 'name: Renamed sources') : `${original}\nExternal edit.\n`,
      );
      expect(session.execute({
        type: 'page.create', id: 'generated-row', parentId: 'source-db', now: 3, title: 'Generated source',
      }).ok).toBe(true);
      expect(await session.flush()).toBe(false);
      expect(vault.paths().some((path) => path.endsWith('/Generated source.md'))).toBe(false);
      vault.files.set(targetPath, original);
      expect(await session.flush()).toBe(true);
      await session.close();
    }
  });

  it('discards only a default create rejected by its pre-mutation target check and permits a same-ID retry', async () => {
    for (const changed of ['schema', 'row'] as const) {
      const vault = new MemoryVault();
      const session = await open(vault);
      setSession(session);
      const targetDatabase: DatabaseDef = {
        properties: [{
          id: 'back', name: 'Sources', type: 'relation', options: [], relation: 'source-db', inversePropertyId: 'linked',
        }],
        views: [],
      };
      const sourceDatabase: DatabaseDef = {
        properties: [{
          id: 'linked', name: 'Target', type: 'relation', options: [], relation: 'target-db', inversePropertyId: 'back',
          fillMode: 'default', defaultRelationRowIds: ['target-row'],
        }],
        views: [],
      };
      const setup = session.executeAll([
        { type: 'page.create', id: 'target-db', parentId: null, now: 1, title: 'Targets', kind: 'database', database: targetDatabase },
        { type: 'page.create', id: 'source-db', parentId: null, now: 1, title: 'Sources', kind: 'database', database: sourceDatabase },
        { type: 'page.create', id: 'target-row', parentId: 'target-db', now: 2, title: 'Target row' },
        { type: 'page.create', id: 'unrelated', parentId: null, now: 2, title: 'Unrelated' },
      ] as Command[]);
      expect(setup.ok).toBe(true);
      if (!setup.ok) return;
      expect(await session.flush()).toBe(true);
      expect(session.execute({
        type: 'page.rename', id: 'unrelated', title: 'Persisted before retry', now: 3,
      }).ok).toBe(true);

      const targetPath = changed === 'schema' ? 'Targets.md' : 'Targets/Target row.md';
      const original = vault.text(targetPath)!;
      const external = changed === 'schema'
        ? original.replace('inversePropertyId: linked', 'inversePropertyId: unrelated')
        : `${original}\nExternal edit.\n`;
      expect(external).not.toBe(original);
      vault.files.set(targetPath, external);

      expect(await createRowAsync('source-db', {}, 'Generated source', 'first')).toBeNull();
      expect(vault.text(targetPath)).toBe(external);
      expect(vault.paths()).not.toContain('Sources/Generated source.md');
      expect(session.getState().pages.first).toBeUndefined();
      expect(session.getState().pages['target-row']?.properties.back).toBeUndefined();
      expect(vault.text('Persisted before retry.md')).toBeDefined();
      expect(session.getState().pages.unrelated?.title).toBe('Persisted before retry');
      expect(session.pendingDefaultRowCreationIds).toEqual([]);
      expect(session.queue.hasPending()).toBe(false);

      if (changed === 'schema') {
        expect(await session.close()).toBe(true);
        vault.files.set(targetPath, original);
        const reopenedAfterConflict = await open(vault);
        await reopenedAfterConflict.close();
        continue;
      }

      vault.files.set(targetPath, original);
      expect(await createRowAsync('source-db', {}, 'Generated source', 'first')).toBe('first');
      expect(vault.paths().filter((path) => path.endsWith('/Generated source.md'))).toHaveLength(1);
      expect(session.getState().pages['target-row']?.properties.back).toEqual(['Generated source']);
      expect(await session.close()).toBe(true);
      const reopened = await open(vault);
      expect(reopened.getState().pages.first?.properties.linked).toEqual(['Target row']);
      expect(reopened.getState().pages['target-row']?.properties.back).toEqual(['Generated source']);
      await reopened.close();
    }
  });

  it('allows a target row created in the same batch as a defaulted source row', async () => {
    const vault = new MemoryVault();
    const session = await open(vault);
    const targetDatabase: DatabaseDef = {
      properties: [{
        id: 'back', name: 'Sources', type: 'relation', options: [], relation: 'source-db', inversePropertyId: 'linked',
      }],
      views: [],
    };
    const sourceDatabase: DatabaseDef = {
      properties: [{
        id: 'linked', name: 'Target', type: 'relation', options: [], relation: 'target-db', inversePropertyId: 'back',
        fillMode: 'default', defaultRelationRowIds: ['target-row'],
      }],
      views: [],
    };
    const created = session.executeAll([
      { type: 'page.create', id: 'target-db', parentId: null, now: 1, title: 'Targets', kind: 'database', database: targetDatabase },
      { type: 'page.create', id: 'source-db', parentId: null, now: 1, title: 'Sources', kind: 'database', database: sourceDatabase },
      { type: 'page.create', id: 'target-row', parentId: 'target-db', now: 2, title: 'Target row' },
      { type: 'page.create', id: 'generated-row', parentId: 'source-db', now: 3, title: 'Generated source' },
    ] as Command[]);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value.pages['generated-row']?.properties.linked).toEqual(['Target row']);
    expect(created.value.pages['target-row']?.properties.back).toEqual(['Generated source']);
    expect(await session.flush()).toBe(true);
    await session.close();
  });
});
