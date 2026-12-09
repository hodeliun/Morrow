import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Command } from '../core/commands';
import { newView } from '../core/database';
import type { DatabaseDef, PropDef } from '../core/model';
import type { VaultOp, VaultOpResult } from '../core/vault/plan';
import { observeRowOperation, planDuplicateRows, planUndoRowOperation } from '../core/rowOperations';
import { MemoryVault } from './memoryVault';
import { WorkspaceSession } from './session';
import { RECIPROCAL_ROW_BATCH_JOURNAL_PATH } from './reciprocalRowBatchRecovery';
import { ROW_DUPLICATE_RECOVERY_PATH } from './rowDuplicateRecovery';
import { SIMPLE_ROW_MOVE_JOURNAL_PATH } from './simpleRowMoveRecovery';
import { REGISTRY_PATH, VaultRepository } from './vaultRepository';

const label: PropDef = { id: 'label', name: 'Label', type: 'text', options: [] };

const relationDatabases = () => {
  const forward: PropDef = {
    id: 'links', name: 'Links', type: 'relation', options: [], relation: 'db-target', inversePropertyId: 'back',
  };
  const inverse: PropDef = {
    id: 'back', name: 'Backlinks', type: 'relation', options: [], relation: 'db-main',
    inversePropertyId: 'links', relationLimit: 'multiple',
  };
  const main: DatabaseDef = { properties: [label, forward], views: [] };
  const target: DatabaseDef = { properties: [label, inverse], views: [] };
  main.views = [newView('table', main, () => 'main-view')];
  target.views = [newView('table', target, () => 'target-view')];
  return { main, target };
};

class InterruptedMemoryVault extends MemoryVault {
  failBefore: ((operation: VaultOp) => boolean) | null = null;
  completedMutationsBeforeFailure = 0;

  override async apply(operations: VaultOp[]): Promise<VaultOpResult[]> {
    const shouldFail = this.failBefore;
    const index = shouldFail ? operations.findIndex(shouldFail) : -1;
    if (index < 0) return super.apply(operations);
    this.failBefore = null;
    this.completedMutationsBeforeFailure = operations.slice(0, index)
      .filter((operation) => operation.op !== 'check').length;
    const completed = index > 0 ? await super.apply(operations.slice(0, index)) : [];
    return [...completed, { ok: false, code: 'error', message: 'injected failure after the preceding writes' }];
  }
}

let repositorySequence = 0;
const sessions: WorkspaceSession[] = [];

async function open(vault: MemoryVault): Promise<WorkspaceSession> {
  const result = await WorkspaceSession.open(
    new VaultRepository(vault, () => `reciprocal-row-${++repositorySequence}`),
    { delayMs: 0 },
  );
  if (!result.ok) throw new Error(result.error);
  sessions.push(result.value);
  return result.value;
}

async function seed(vault: MemoryVault): Promise<WorkspaceSession> {
  const session = await open(vault);
  const { main, target } = relationDatabases();
  const result = session.executeAll([
    { type: 'page.create', id: 'db-main', parentId: null, title: 'Main', kind: 'database', now: 1, database: main },
    { type: 'page.create', id: 'db-target', parentId: null, title: 'Target', kind: 'database', now: 1, database: target },
    {
      type: 'page.create', id: 'row-alpha', parentId: 'db-main', title: 'Alpha', now: 2,
      properties: { label: 'A', links: ['Target row'] },
    },
    {
      type: 'page.create', id: 'row-beta', parentId: 'db-main', title: 'Beta', now: 3,
      properties: { label: 'B', links: ['Target row'] },
    },
    {
      type: 'page.create', id: 'row-target', parentId: 'db-target', title: 'Target row', now: 4,
      properties: { label: 'T', back: ['Alpha', 'Beta'] },
    },
    {
      type: 'page.create', id: 'db-other', parentId: null, title: 'Other', kind: 'database', now: 5,
      database: { properties: [label], views: [newView('table', { properties: [label], views: [] }, () => 'other-view')] },
    },
    { type: 'page.create', id: 'other-target', parentId: 'db-other', title: 'Target row', now: 6 },
  ]);
  if (!result.ok) throw new Error(result.error);
  if (!(await session.flush())) throw new Error(session.saveStatus.error ?? 'The reciprocal fixture did not save.');
  return session;
}

function duplicatePlan(session: WorkspaceSession) {
  let nextId = 0;
  const plan = planDuplicateRows(
    session.getState(),
    'db-main',
    ['row-alpha', 'row-beta'],
    () => `copy-${++nextId}`,
    50,
    'copy',
  );
  if (!plan.ok) throw new Error(plan.error);
  return plan.value;
}

function checkPages(commands: readonly Command[]): string[] {
  return [...new Set([
    'db-main', 'db-target', 'row-alpha', 'row-beta', 'row-target', 'copy-1', 'copy-2',
    ...commands.flatMap((command) => 'id' in command ? [command.id] : []),
  ])];
}

afterEach(async () => {
  while (sessions.length) await sessions.pop()!.close();
});

describe('E003-G85 (#436): reciprocal row batch recovery', () => {
  it('replays interrupted duplication and Undo before scanning, with links and trash coherent after reopen', async () => {
    const vault = new InterruptedMemoryVault();
    const session = await seed(vault);
    const targetPath = session.pathOf('row-target')!;
    const targetBefore = vault.text(targetPath)!;
    const plan = duplicatePlan(session);
    vault.failBefore = (operation) => operation.op === 'write' && operation.id === 'row-target';

    const duplicated = await session.applyReciprocalRowBatch({
      expectedState: plan.baseState,
      commands: plan.commands,
      checkPages: checkPages(plan.commands),
      phase: 'duplicate',
    });
    expect(duplicated.ok).toBe(false);
    expect(session.isMutationFenced).toBe(true);
    expect(session.execute({ type: 'page.rename', id: 'row-alpha', title: 'Blocked edit', now: 55 }).ok).toBe(false);
    await expect(session.writeMeta('blocked-test.json', '{}')).rejects.toThrow('changes are disabled');
    expect(vault.text('.morrow/blocked-test.json')).toBeUndefined();
    expect(vault.text(targetPath)).toBe(targetBefore);
    expect(vault.paths().some((path) => path.includes('Alpha copy'))).toBe(true);
    expect(vault.text(RECIPROCAL_ROW_BATCH_JOURNAL_PATH)).toBeTruthy();
    vault.failBefore = (operation) => operation.op === 'write' && operation.path === REGISTRY_PATH;
    const interruptedReplay = await WorkspaceSession.open(
      new VaultRepository(vault, () => `interrupted-replay-${++repositorySequence}`),
      { delayMs: 0 },
    );
    expect(interruptedReplay.ok).toBe(false);
    expect(vault.completedMutationsBeforeFailure).toBeGreaterThan(0);
    expect(vault.text(RECIPROCAL_ROW_BATCH_JOURNAL_PATH)).toBeTruthy();
    const recovered = await open(vault);
    let state = recovered.getState();
    expect(state.pages['row-target']?.properties.back).toEqual(['Alpha', 'Beta', 'Alpha copy', 'Beta copy']);
    expect(state.pages['copy-1']?.properties.links).toEqual(['Target row']);
    expect(state.pages['copy-2']?.properties.links).toEqual(['Target row']);
    expect(state.pages['other-target']?.properties).toEqual({});
    expect(vault.text(RECIPROCAL_ROW_BATCH_JOURNAL_PATH)).toBeUndefined();

    const observed = observeRowOperation(plan, state);
    const undo = planUndoRowOperation(state, observed, 60);
    if (!undo.ok) throw new Error(undo.error);
    const copyPath = recovered.pathOf('copy-1')!;
    const secondCopyPath = recovered.pathOf('copy-2')!;
    const targetAfterDuplicate = vault.text(recovered.pathOf('row-target')!)!;
    vault.failBefore = (operation) => operation.op === 'rename' && operation.from === secondCopyPath;
    const undone = await recovered.applyReciprocalRowBatch({
      expectedState: state,
      commands: undo.value,
      checkPages: checkPages(undo.value),
      phase: 'undo',
    });
    expect(undone.ok).toBe(false);
    expect(recovered.isMutationFenced).toBe(true);
    expect(vault.text(recovered.pathOf('row-target')!)).toBe(targetAfterDuplicate);
    expect(vault.text(copyPath)).toBeUndefined();
    expect(vault.paths().some((path) => path.startsWith('.trash/') && path.includes('Alpha copy'))).toBe(true);
    expect(vault.text(RECIPROCAL_ROW_BATCH_JOURNAL_PATH)).toBeTruthy();

    const reopened = await open(vault);
    state = reopened.getState();
    expect(state.pages['row-target']?.properties.back).toEqual(['Alpha', 'Beta']);
    expect(state.pages['row-alpha']?.properties.links).toEqual(['Target row']);
    expect(state.pages['row-beta']?.properties.links).toEqual(['Target row']);
    expect(state.pages['copy-1']?.properties.links).toEqual(['Target row']);
    expect(state.pages['copy-2']?.properties.links).toEqual(['Target row']);
    expect(state.pages['copy-1']?.trashedAt).not.toBeNull();
    expect(state.pages['copy-2']?.trashedAt).not.toBeNull();
    expect(vault.text(RECIPROCAL_ROW_BATCH_JOURNAL_PATH)).toBeUndefined();
  });

  it.each([
    ['a #440 row transfer', SIMPLE_ROW_MOVE_JOURNAL_PATH],
    ['a #432 sequenced duplicate', ROW_DUPLICATE_RECOVERY_PATH],
  ])('refuses reciprocal duplication while %s is pending before staging rows', async (_label, journalPath) => {
    const vault = new InterruptedMemoryVault();
    const session = await seed(vault);
    const before = structuredClone(session.getState());
    const markdownBefore = new Map(
      vault.paths().filter((path) => path.toLowerCase().endsWith('.md')).map((path) => [path, vault.text(path)]),
    );
    vault.external({ [journalPath]: 'pending' });

    const plan = duplicatePlan(session);
    const result = await session.applyReciprocalRowBatch({
      expectedState: plan.baseState,
      commands: plan.commands,
      checkPages: checkPages(plan.commands),
      phase: 'duplicate',
    });

    expect(result.ok).toBe(false);
    expect(session.getState()).toEqual(before);
    for (const [path, text] of markdownBefore) expect(vault.text(path)).toBe(text);
    expect(vault.text(RECIPROCAL_ROW_BATCH_JOURNAL_PATH)).toBeUndefined();
    expect(vault.text(journalPath)).toBe('pending');
  });

  it('blocks #432 sequenced duplication while a reciprocal recovery journal is pending', async () => {
    const vault = new InterruptedMemoryVault();
    const session = await seed(vault);
    const database = session.getState().pages['db-main']!;
    const sequenced = session.execute({
      type: 'database.set',
      id: 'db-main',
      now: 30,
      database: {
        ...database.database!,
        properties: [...database.database!.properties, {
          id: 'serial', name: 'Serial', type: 'number', options: [], fillMode: 'default',
          defaultSequence: { start: 101, increment: 1 },
        }],
      },
    });
    expect(sequenced.ok).toBe(true);
    expect(await session.flush()).toBe(true);
    const plan = duplicatePlan(session);
    const before = structuredClone(session.getState());
    const markdownBefore = new Map(
      vault.paths().filter((path) => path.toLowerCase().endsWith('.md')).map((path) => [path, vault.text(path)]),
    );
    vault.external({ [RECIPROCAL_ROW_BATCH_JOURNAL_PATH]: 'pending' });

    const result = await session.duplicateSequencedDatabaseRows({
      plan,
      sourceRowIds: ['row-alpha', 'row-beta'],
      copySuffix: 'copy',
      protectedIds: new Set(),
    });

    expect(result.ok).toBe(false);
    expect(session.getState()).toEqual(before);
    for (const [path, text] of markdownBefore) expect(vault.text(path)).toBe(text);
    expect(vault.text(ROW_DUPLICATE_RECOVERY_PATH)).toBeUndefined();
    expect(vault.text(RECIPROCAL_ROW_BATCH_JOURNAL_PATH)).toBe('pending');
  });

  it('refuses replay after a changed page breaks every safe prefix and preserves its bytes and journal', async () => {
    const vault = new InterruptedMemoryVault();
    const session = await seed(vault);
    const targetPath = session.pathOf('row-target')!;
    const plan = duplicatePlan(session);
    vault.failBefore = (operation) => operation.op === 'write' && operation.id === 'row-target';
    const duplicated = await session.applyReciprocalRowBatch({
      expectedState: plan.baseState,
      commands: plan.commands,
      checkPages: checkPages(plan.commands),
      phase: 'duplicate',
    });
    expect(duplicated.ok).toBe(false);

    const externalBytes = `${vault.text(targetPath)}\nExternal edit preserved.\n`;
    vault.external({ [targetPath]: externalBytes });
    const refused = await WorkspaceSession.open(
      new VaultRepository(vault, () => `recovery-refusal-${++repositorySequence}`),
      { delayMs: 0 },
    );
    expect(refused.ok).toBe(false);
    expect(vault.text(targetPath)).toBe(externalBytes);
    expect(vault.text(RECIPROCAL_ROW_BATCH_JOURNAL_PATH)).toBeTruthy();
  });

  it('rejects an over-limit recovery envelope before journal or page writes', async () => {
    const vault = new InterruptedMemoryVault();
    let session = await seed(vault);
    const sources = ['Alpha', 'Beta', 'Chi', 'Delta', 'Epsilon'];
    const sourceIds = ['row-alpha', 'row-beta', 'row-chi', 'row-delta', 'row-epsilon'];
    const targets = Array.from({ length: 1_000 }, (_, i) => ({
      type: 'page.create' as const,
      id: `large-${i}`,
      parentId: 'db-target',
      title: `T ${i}`,
      now: 21,
      properties: { back: [sources[Math.floor(i / 200)]!] },
    }));
    const setup = session.executeAll([
      ...targets,
      ...sources.slice(2).map((title, i) => ({
        type: 'page.create' as const,
        id: sourceIds[i + 2]!,
        parentId: 'db-main',
        title,
        now: 20,
      })),
      ...sourceIds.map((id, i) => ({
        type: 'page.setProperties' as const,
        id,
        now: 22,
        values: { links: targets.slice(i * 200, (i + 1) * 200).map((row) => row.title) },
      })),
    ]);
    if (!setup.ok) throw new Error(setup.error);
    expect(await session.flush()).toBe(true);
    await session.close();
    session = await open(vault);

    let copyId = 0;
    const planned = planDuplicateRows(
      session.getState(),
      'db-main',
      sourceIds,
      () => `large-copy-${++copyId}`,
      25,
      'copy',
    );
    if (!planned.ok) throw new Error(planned.error);
    const plan = planned.value;
    const markdownBefore = new Map(
      vault.paths().filter((path) => path.endsWith('.md')).map((path) => [path, vault.text(path)]),
    );
    vault.failBefore = (op) => op.op === 'write' && op.id === 'large-copy-2';

    const attempted = await session.applyReciprocalRowBatch({
      expectedState: plan.baseState,
      commands: plan.commands,
      // Keep the caller guard set small so this reaches the repository parser's mutation limit.
      checkPages: ['db-main'],
      phase: 'duplicate',
    });

    expect(attempted.ok).toBe(false);
    expect(attempted.ok ? '' : attempted.error).toContain('recovery journal');
    expect(session.getState()).toBe(plan.baseState);
    expect(session.isMutationFenced).toBe(false);
    expect(vault.failBefore).not.toBeNull();
    expect(vault.text(RECIPROCAL_ROW_BATCH_JOURNAL_PATH)).toBeUndefined();
    expect(vault.paths().some((path) => path.endsWith('Alpha copy.md'))).toBe(false);
    for (const [path, text] of markdownBefore) expect(vault.text(path)).toBe(text);

    await session.close();
    const reopened = await WorkspaceSession.open(
      new VaultRepository(vault, () => `over-limit-reopen-${++repositorySequence}`),
      { delayMs: 0 },
    );
    expect(reopened.ok).toBe(true);
    if (reopened.ok) {
      sessions.push(reopened.value);
      expect(reopened.value.getState().pages['row-alpha']?.properties.links).toHaveLength(200);
    }
  }, 25_000);

  it.each([false, true])('rolls back staged reciprocal rows after a pre-mutation CAS refusal while preserving external edits (accept unrelated: %s)', async (acceptUnrelated) => {
    const vault = new InterruptedMemoryVault();
    const session = await seed(vault);
    const targetPath = session.pathOf('row-target')!;
    const otherPath = session.pathOf('other-target')!;
    const expectedTarget = vault.text(targetPath)!;
    const expectedOther = vault.text(otherPath)!;
    const externalTarget = `${expectedTarget}\nExternal CAS edit.\n`;
    const externalOther = `${expectedOther}\nIndependent watcher edit.\n`;
    const plan = duplicatePlan(session);
    const realRead = vault.readText.bind(vault);
    let fired = false;
    vi.spyOn(vault, 'readText').mockImplementation(async (path) => {
      if (!fired && path === targetPath && session.getState().pages['copy-1']) {
        fired = true;
        vault.external({ [targetPath]: externalTarget });
        if (acceptUnrelated) vault.external({ [otherPath]: externalOther });
      }
      return realRead(path);
    });

    const outcome = await session.applyReciprocalRowBatch({
      expectedState: plan.baseState,
      commands: plan.commands,
      checkPages: checkPages(plan.commands),
      phase: 'duplicate',
    });

    expect(fired).toBe(true);
    expect(outcome.ok).toBe(false);
    expect(vault.text(targetPath)).toBe(externalTarget);
    expect(vault.text(otherPath)).toBe(acceptUnrelated ? externalOther : expectedOther);
    expect(vault.text(RECIPROCAL_ROW_BATCH_JOURNAL_PATH)).toBeUndefined();
    expect(vault.paths().some((path) => path.endsWith('Alpha copy.md'))).toBe(false);
    const reopened = await open(vault);
    expect(reopened.getState().pages['copy-1']).toBeUndefined();
    expect(reopened.getState().pages['row-target']?.properties.back).toEqual(['Alpha', 'Beta']);
    if (acceptUnrelated) {
      expect(JSON.stringify(reopened.getState().docs['other-target'])).toContain('Independent watcher edit.');
      expect(JSON.stringify(session.getState().docs['other-target'])).toContain('Independent watcher edit.');
    }
    expect(session.getState().pages['copy-1']).toBeUndefined();
    expect(session.isMutationFenced).toBe(false);
    expect(await session.flush()).toBe(true);
  });

  it('rolls back staging when the reciprocal journal CAS rejects before writing', async () => {
    const vault = new InterruptedMemoryVault();
    const session = await seed(vault);
    const targetPath = session.pathOf('row-target')!;
    const externalTarget = `${vault.text(targetPath)!}\nExternal edit at journal CAS.\n`;
    const plan = duplicatePlan(session);
    const realApply = vault.apply.bind(vault);
    let fired = false;
    vi.spyOn(vault, 'apply').mockImplementation(async (ops) => {
      if (!fired && ops.some((op) => op.op === 'write' && op.path === RECIPROCAL_ROW_BATCH_JOURNAL_PATH)) {
        fired = true;
        vault.external({ [targetPath]: externalTarget });
      }
      return realApply(ops);
    });

    const outcome = await session.applyReciprocalRowBatch({
      expectedState: plan.baseState,
      commands: plan.commands,
      checkPages: checkPages(plan.commands),
      phase: 'duplicate',
    });

    expect(fired).toBe(true);
    expect(outcome.ok).toBe(false);
    expect(vault.text(targetPath)).toBe(externalTarget);
    expect(vault.text(RECIPROCAL_ROW_BATCH_JOURNAL_PATH)).toBeUndefined();
    expect(vault.paths().some((path) => path.endsWith('Alpha copy.md'))).toBe(false);
    expect(session.getState().pages['copy-1']).toBeUndefined();
    expect(session.isMutationFenced).toBe(false);
    expect(session.queue.failedBeforeMutation).toBe(false);
  });

  it('keeps staging fenced when a journal CAS conflict reveals another pending recovery', async () => {
    const vault = new InterruptedMemoryVault();
    const session = await seed(vault);
    const plan = duplicatePlan(session);
    const realApply = vault.apply.bind(vault);
    let fired = false;
    vi.spyOn(vault, 'apply').mockImplementation(async (ops) => {
      if (!fired && ops.some((op) => op.op === 'write' && op.path === RECIPROCAL_ROW_BATCH_JOURNAL_PATH)) {
        fired = true;
        vault.external({ [SIMPLE_ROW_MOVE_JOURNAL_PATH]: 'pending recovery' });
      }
      return realApply(ops);
    });

    const outcome = await session.applyReciprocalRowBatch({
      expectedState: plan.baseState,
      commands: plan.commands,
      checkPages: checkPages(plan.commands),
      phase: 'duplicate',
    });

    expect(fired).toBe(true);
    expect(outcome.ok).toBe(false);
    expect(vault.text(RECIPROCAL_ROW_BATCH_JOURNAL_PATH)).toBeUndefined();
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBe('pending recovery');
    expect(session.getState().pages['copy-1']).toBeDefined();
    expect(session.isMutationFenced).toBe(true);
    expect(session.queue.failedBeforeMutation).toBe(false);
  });

  it('keeps the row batch fenced when the journal write outcome is ambiguous', async () => {
    const vault = new InterruptedMemoryVault();
    const session = await seed(vault);
    const plan = duplicatePlan(session);
    const realApply = vault.apply.bind(vault);
    let fired = false;
    vi.spyOn(vault, 'apply').mockImplementation(async (ops) => {
      if (!fired && ops.some((op) => op.op === 'write' && op.path === RECIPROCAL_ROW_BATCH_JOURNAL_PATH)) {
        fired = true;
        return [{ ok: false, code: 'error', message: 'The journal write result is ambiguous.' }];
      }
      return realApply(ops);
    });

    const outcome = await session.applyReciprocalRowBatch({
      expectedState: plan.baseState,
      commands: plan.commands,
      checkPages: checkPages(plan.commands),
      phase: 'duplicate',
    });

    expect(fired).toBe(true);
    expect(outcome.ok).toBe(false);
    expect(session.getState().pages['copy-1']).toBeDefined();
    expect(session.isMutationFenced).toBe(true);
    expect(session.queue.failedBeforeMutation).toBe(false);
  });
});
