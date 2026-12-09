import { describe, expect, it, vi } from 'vitest';
import type { Command } from '../core/commands';
import type { VaultOp } from '../core/vault/plan';
import { createRowAsync } from './components/database/data';
import { setSession } from './workspace';
import { switchVault } from './vaults';
import { MemoryVault } from '../storage/memoryVault';
import { WorkspaceSession } from '../storage/session';
import { VaultRepository } from '../storage/vaultRepository';

const { select, state, currentGeneration, close } = vi.hoisted(() => ({
  select: vi.fn().mockResolvedValue({ ok: true }),
  state: vi.fn().mockResolvedValue({ current: '/vault', recent: [] }),
  currentGeneration: vi.fn().mockReturnValue(1),
  close: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./platform/desktop', async (getOriginal) => {
  const actual = await getOriginal();
  return {
    ...(actual as Record<string, unknown>),
    desktop: { vault: { select, state, currentGeneration, close } },
  };
});

let counter = 0;

class InterruptedVault extends MemoryVault {
  interrupt = false;

  override async apply(operations: VaultOp[]) {
    const stop = this.interrupt
      ? operations.findIndex((operation) => operation.op === 'write' && operation.id === 'target')
      : -1;
    if (stop < 0) return super.apply(operations);
    return [...await super.apply(operations.slice(0, stop)), {
      ok: false as const,
      code: 'error' as const,
      message: 'synthetic persistent failure',
    }];
  }
}

async function open(vault: MemoryVault): Promise<WorkspaceSession> {
  const result = await WorkspaceSession.open(
    new VaultRepository(vault, () => `switch-default-${++counter}`),
    { delayMs: 60_000 },
  );
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

describe('switching vaults with a relation-default save pending (#425)', () => {
  it('does not select or reload after a partial default batch remains undurable', async () => {
    const vault = new InterruptedVault();
    const session = await open(vault);
    setSession(session);
    const fixtures: Command[] = [
      {
        type: 'page.create', id: 'targets', parentId: null, title: 'Targets', now: 1,
        kind: 'database', database: {
          views: [], properties: [{
            id: 'back', name: 'Back', options: [], type: 'relation', relation: 'source',
            relationLimit: 'single', inversePropertyId: 'linked',
          }],
        },
      },
      {
        type: 'page.create', id: 'source', parentId: null, title: 'Source', now: 1,
        kind: 'database', database: {
          views: [], properties: [{
            id: 'linked', name: 'Linked', options: [], type: 'relation', relation: 'targets',
            inversePropertyId: 'back', fillMode: 'default', defaultRelationRowIds: ['target'],
          }],
        },
      },
      { type: 'page.create', id: 'target', parentId: 'targets', title: 'Target', now: 2 },
    ];
    expect(session.executeAll(fixtures).ok).toBe(true);
    expect(await session.flush()).toBe(true);

    const reload = vi.fn();
    vi.stubGlobal('window', { location: { reload } });
    select.mockClear();
    try {
      vault.interrupt = true;
      expect(await createRowAsync('source', {}, 'New row', 'first')).toBeNull();
      expect(session.pendingDefaultRowCreationIds).toEqual(['first']);
      expect(await session.close()).toBe(false);

      expect(await switchVault('D:/synthetic-other-vault')).toBe(false);
      expect(select).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
      expect(session.isClosed).toBe(false);
    } finally {
      vault.interrupt = false;
      await session.close();
      vi.unstubAllGlobals();
    }
  });

  it('holds an exclusive mutation fence through select and releases it on success or error', async () => {
    const vault = new MemoryVault();
    const session = await open(vault);
    setSession(session);
    const fixtures: Command[] = [
      {
        type: 'page.create', id: 'targets', parentId: null, title: 'Targets', now: 1,
        kind: 'database', database: {
          views: [], properties: [{
            id: 'back', name: 'Back', options: [], type: 'relation', relation: 'source',
            relationLimit: 'single', inversePropertyId: 'linked',
          }],
        },
      },
      {
        type: 'page.create', id: 'source', parentId: null, title: 'Source', now: 1,
        kind: 'database', database: {
          views: [], properties: [{
            id: 'linked', name: 'Linked', options: [], type: 'relation', relation: 'targets',
            inversePropertyId: 'back', fillMode: 'default', defaultRelationRowIds: ['target'],
          }],
        },
      },
      { type: 'page.create', id: 'target', parentId: 'targets', title: 'Target', now: 2 },
    ];
    expect(session.executeAll(fixtures).ok).toBe(true);
    expect(await session.flush()).toBe(true);

    const reload = vi.fn();
    vi.stubGlobal('window', { location: { reload } });
    select.mockClear();
    let releaseSelect!: () => void;
    const selectStarted = new Promise<void>((resolve) => {
      select.mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((done) => { releaseSelect = done; });
        return { ok: true };
      });
    });
    try {
      const switching = switchVault('D:/synthetic-other-vault');
      await selectStarted;
      expect(session.isMutationFenced).toBe(true);
      expect(await createRowAsync('source', {}, 'Blocked row', 'blocked')).toBeNull();
      expect(session.getState().pages.blocked).toBeUndefined();
      expect(session.pendingDefaultRowCreationIds).toEqual([]);

      releaseSelect();
      expect(await switching).toBe(true);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(session.isMutationFenced).toBe(false);

      expect(await createRowAsync('source', {}, 'Allowed row', 'allowed')).toBe('allowed');
      expect(session.getState().pages.allowed?.properties.linked).toEqual(['Target']);

      select.mockImplementationOnce(async () => ({ ok: false, error: 'synthetic select error' }));
      expect(await switchVault('D:/synthetic-failed-vault')).toBe(false);
      expect(session.isMutationFenced).toBe(false);
    } finally {
      releaseSelect?.();
      await session.close();
      vi.unstubAllGlobals();
    }
  });
});
