import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  state: vi.fn(),
  currentGeneration: vi.fn(),
  closeVault: vi.fn(),
  tabFence: { active: false },
  acquireVaultSwitchFence: vi.fn(),
  suspendAll: vi.fn(),
  closeAll: vi.fn(),
  suspendBrowserTabStates: vi.fn(),
  clearBrowserTabStates: vi.fn(),
  commitEditors: vi.fn(),
  flush: vi.fn(),
  acquireMutationFence: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('./platform/desktop', () => ({
  desktop: {
    vault: {
      select: mocks.select,
      state: mocks.state,
      currentGeneration: mocks.currentGeneration,
      close: mocks.closeVault,
    },
    browserTabs: {},
  },
}));
vi.mock('./browserTabLifecycle', () => ({
  browserTabLifecycle: {
    acquireVaultSwitchFence: mocks.acquireVaultSwitchFence,
    suspendAll: mocks.suspendAll,
    closeAll: mocks.closeAll,
  },
}));
vi.mock('./browserTabState', () => ({
  suspendBrowserTabStates: mocks.suspendBrowserTabStates,
  clearBrowserTabStates: mocks.clearBrowserTabStates,
}));
vi.mock('./editor/commits', () => ({ commitEditors: mocks.commitEditors }));
vi.mock('./i18n', () => ({ t: (key: string) => key }));
vi.mock('./ui', () => ({ toast: mocks.toast }));
vi.mock('./workspace', () => ({
  getSession: () => ({
    location: '/vault/source',
    pendingDefaultRowCreationIds: [],
    isMutationFenced: false,
    saveStatus: { error: null },
    acquireMutationFence: mocks.acquireMutationFence,
    flush: mocks.flush,
  }),
}));
vi.mock('./legacy', () => ({ COPY_LEGACY_KEY: 'copy-legacy' }));

const reload = vi.fn();
const setItem = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  mocks.select.mockResolvedValue({ ok: false, error: 'destination unavailable' });
  mocks.state.mockResolvedValue({ current: '/vault/source', recent: [] });
  mocks.currentGeneration.mockReturnValue(7);
  mocks.closeVault.mockResolvedValue(undefined);
  mocks.tabFence.active = false;
  mocks.acquireVaultSwitchFence.mockImplementation(() => {
    mocks.tabFence.active = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      mocks.tabFence.active = false;
    };
  });
  mocks.suspendAll.mockResolvedValue(undefined);
  mocks.closeAll.mockResolvedValue(undefined);
  mocks.flush.mockResolvedValue(true);
  mocks.acquireMutationFence.mockReturnValue(vi.fn());
  vi.stubGlobal('window', { location: { reload } });
  vi.stubGlobal('sessionStorage', { setItem });
});

describe('browser tab cleanup on vault switch', () => {
  it('keeps source addresses suspended when destination selection fails without changing vault state', async () => {
    const { switchVault } = await import('./vaults');

    await expect(switchVault('/vault/destination')).resolves.toBe(false);

    expect(mocks.suspendBrowserTabStates).toHaveBeenCalledTimes(1);
    expect(mocks.suspendAll).toHaveBeenCalledTimes(1);
    expect(mocks.closeAll).toHaveBeenCalledTimes(1);
    expect(mocks.closeAll.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.select.mock.invocationCallOrder[0]!,
    );
    expect(mocks.clearBrowserTabStates).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(mocks.tabFence.active).toBe(false);
    expect(mocks.toast).toHaveBeenCalledWith('destination unavailable', { tone: 'error' });
  });

  it('holds the tab fence throughout a pending select and releases it after source recovery', async () => {
    let finishSelection!: (value: { ok: boolean; error?: string }) => void;
    let signalSelectStarted!: () => void;
    const pendingSelection = new Promise<{ ok: boolean; error?: string }>((resolve) => {
      finishSelection = resolve;
    });
    const selectStarted = new Promise<void>((resolve) => {
      signalSelectStarted = resolve;
    });
    mocks.select.mockImplementation(async () => {
      expect(mocks.tabFence.active).toBe(true);
      signalSelectStarted();
      return pendingSelection;
    });
    const { switchVault } = await import('./vaults');

    const switching = switchVault('/vault/destination');
    await selectStarted;
    expect(mocks.tabFence.active).toBe(true);
    expect(mocks.acquireVaultSwitchFence.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.suspendBrowserTabStates.mock.invocationCallOrder[0]!,
    );

    finishSelection({ ok: false, error: 'destination unavailable' });
    await expect(switching).resolves.toBe(false);

    expect(mocks.tabFence.active).toBe(false);
    expect(mocks.clearBrowserTabStates).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('closes and clears browser tabs after destination selection succeeds', async () => {
    mocks.select.mockResolvedValue({ ok: true });
    const { switchVault } = await import('./vaults');

    await expect(switchVault('/vault/destination', { copyLegacy: true })).resolves.toBe(true);

    expect(mocks.suspendAll).toHaveBeenCalledTimes(1);
    expect(mocks.closeAll).toHaveBeenCalledTimes(1);
    expect(mocks.closeAll.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.select.mock.invocationCallOrder[0]!,
    );
    expect(mocks.clearBrowserTabStates).toHaveBeenCalledTimes(1);
    expect(setItem).toHaveBeenCalledWith('copy-legacy', '1');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(mocks.tabFence.active).toBe(true);
  });

  it('never selects a new vault when closing tabs fails, even if select could advance the generation', async () => {
    let selected = '/vault/source';
    let generation = 7;
    mocks.select.mockImplementation(async (dir: string) => {
      selected = dir;
      generation += 1;
      return { ok: true };
    });
    mocks.state.mockImplementation(async () => ({ current: selected, recent: [] }));
    mocks.currentGeneration.mockImplementation(() => generation);
    mocks.closeAll.mockRejectedValue(new Error('native close failed'));
    const { switchVault } = await import('./vaults');

    await expect(switchVault('/vault/destination')).resolves.toBe(false);

    expect(mocks.suspendBrowserTabStates).toHaveBeenCalledTimes(1);
    expect(mocks.select).not.toHaveBeenCalled();
    expect(selected).toBe('/vault/source');
    expect(generation).toBe(7);
    expect(mocks.closeVault).not.toHaveBeenCalled();
    expect(mocks.clearBrowserTabStates).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(mocks.tabFence.active).toBe(false);
    expect(mocks.toast).toHaveBeenCalledWith('browserTab.closeBeforeVaultSwitchFailed', { tone: 'error' });
  });

  it.each([
    ['returns false', async () => ({ ok: false, error: 'rollback failed' })],
    [
      'throws',
      async () => {
        throw new Error('rollback rejected');
      },
    ],
  ])('fails closed if a partially changed selection cannot roll back (%s)', async (_name, rollback) => {
    let selected = '/vault/source';
    mocks.select.mockImplementation(async (dir: string) => {
      if (dir === '/vault/source') return rollback();
      selected = dir;
      return { ok: false, error: 'selection result was interrupted' };
    });
    mocks.state.mockImplementation(async () => ({ current: selected, recent: [] }));
    const { switchVault } = await import('./vaults');

    await expect(switchVault('/vault/destination')).resolves.toBe(false);

    expect(mocks.select).toHaveBeenNthCalledWith(1, '/vault/destination');
    expect(mocks.select).toHaveBeenNthCalledWith(2, '/vault/source');
    expect(mocks.closeVault).toHaveBeenCalledTimes(1);
    expect(mocks.clearBrowserTabStates).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(mocks.toast).toHaveBeenCalledWith('browserTab.vaultSwitchStateUncertain', { tone: 'error' });
    expect(mocks.tabFence.active).toBe(true);
  });

  it('fails closed when a rejected selection advanced the active generation', async () => {
    let selected = '/vault/source';
    let generation = 7;
    mocks.select.mockImplementation(async (dir: string) => {
      selected = dir;
      generation += 1;
      throw new Error('IPC reply lost after selection');
    });
    mocks.state.mockImplementation(async () => ({ current: selected, recent: [] }));
    mocks.currentGeneration.mockImplementation(() => generation);
    const { switchVault } = await import('./vaults');

    await expect(switchVault('/vault/destination')).resolves.toBe(false);

    expect(mocks.select).toHaveBeenCalledTimes(1);
    expect(mocks.closeVault).toHaveBeenCalledTimes(1);
    expect(mocks.clearBrowserTabStates).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(mocks.tabFence.active).toBe(true);
  });
});
