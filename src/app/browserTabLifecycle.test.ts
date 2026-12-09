import { describe, expect, it, vi } from 'vitest';
import type { BrowserTabBounds, BrowserTabEvent, DesktopBrowserTabsApi } from './platform/desktop';
import { BrowserTabLifecycle } from './browserTabLifecycle';
import {
  forgetBrowserTabState,
  getBrowserTabState,
  suspendBrowserTabStates,
  updateBrowserTabState,
} from './browserTabState';

const boundsA: BrowserTabBounds = { x: 10, y: 20, width: 400, height: 500 };
const boundsB: BrowserTabBounds = { x: 410, y: 20, width: 400, height: 500 };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeApi() {
  const listeners = new Set<(event: BrowserTabEvent) => void>();
  const api: DesktopBrowserTabsApi = {
    open: vi.fn(async (_id, address) => ({ url: address })),
    navigate: vi.fn(async (_id, address) => ({ url: address })),
    show: vi.fn(async () => undefined),
    hide: vi.fn(async () => undefined),
    back: vi.fn(async () => undefined),
    forward: vi.fn(async () => undefined),
    reload: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    clearData: vi.fn(async () => undefined),
    onEvent: vi.fn((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
  };
  return { api, listeners };
}

describe('isolated browser tab lifecycle', () => {
  it('keeps a deferred open hidden when its host switches away', async () => {
    const lifecycle = new BrowserTabLifecycle();
    const { api } = fakeApi();
    const opening = deferred<{ url: string }>();
    vi.mocked(api.open).mockReturnValueOnce(opening.promise);
    const owner = {};

    const shown = lifecycle.show(api, 'tab-a', owner, 'http://fixture.test/a', boundsA);
    await vi.waitFor(() => expect(api.open).toHaveBeenCalledTimes(1));
    const hidden = lifecycle.hide(api, 'tab-a', owner);
    opening.resolve({ url: 'http://fixture.test/a' });

    await Promise.all([shown, hidden]);
    expect(api.show).not.toHaveBeenCalled();
    expect(api.close).not.toHaveBeenCalled();
  });

  it('surfaces passively denied browser actions on the matching tab state', async () => {
    const lifecycle = new BrowserTabLifecycle();
    const { api, listeners } = fakeApi();
    const id = '0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1';
    forgetBrowserTabState(id);
    updateBrowserTabState(id, { address: 'http://127.0.0.1:58080/fixture.html' });
    await lifecycle.show(api, id, {}, 'http://127.0.0.1:58080/fixture.html', boundsA);

    for (const listener of listeners)
      listener({ tabId: id, url: null, title: null, restriction: 'downloadBlocked' });

    expect(getBrowserTabState(id).restriction).toBe('downloadBlocked');
    await lifecycle.closeAll(api);
    forgetBrowserTabState(id);
  });

  it('surfaces Linux download blocks at the internal browser session scope', async () => {
    const lifecycle = new BrowserTabLifecycle();
    const { api, listeners } = fakeApi();
    const firstId = '0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1';
    const secondId = '8cf1110d-c19d-4a53-8bf0-261992588001';
    const firstAddress = 'http://127.0.0.1:58080/first.html';
    const secondAddress = 'http://127.0.0.1:58080/second.html';
    forgetBrowserTabState(firstId);
    forgetBrowserTabState(secondId);
    updateBrowserTabState(firstId, { address: firstAddress });
    updateBrowserTabState(secondId, { address: secondAddress });
    await lifecycle.show(api, firstId, {}, firstAddress, boundsA);
    await lifecycle.show(api, secondId, {}, secondAddress, boundsB);

    for (const listener of listeners)
      listener({
        tabId: '__morrow_web_session_scope__',
        url: null,
        title: null,
        restriction: 'downloadBlockedSession',
      });

    expect(getBrowserTabState(firstId).restriction).toBe('downloadBlockedSession');
    expect(getBrowserTabState(secondId).restriction).toBe('downloadBlockedSession');
    await lifecycle.closeAll(api);
    forgetBrowserTabState(firstId);
    forgetBrowserTabState(secondId);
  });

  it('restores a saved address as suspended and opens it only after explicit activation', async () => {
    const lifecycle = new BrowserTabLifecycle();
    const { api } = fakeApi();
    const owner = {};
    const savedAddress = 'http://fixture.test/restored';

    await expect(
      lifecycle.show(api, 'tab-restored', owner, savedAddress, boundsA, { suspended: true }),
    ).resolves.toBeNull();
    expect(api.open).not.toHaveBeenCalled();
    expect(api.navigate).not.toHaveBeenCalled();
    expect(api.show).not.toHaveBeenCalled();

    await expect(lifecycle.navigate(api, 'tab-restored', owner, savedAddress, boundsA)).resolves.toBe(
      savedAddress,
    );
    expect(api.open).toHaveBeenCalledWith('tab-restored', savedAddress, boundsA);
    expect(api.show).toHaveBeenCalledWith('tab-restored', boundsA);
  });

  it('blocks new tab entries and native work while a vault switch fence is held', async () => {
    const lifecycle = new BrowserTabLifecycle();
    const { api } = fakeApi();
    const releaseFence = lifecycle.acquireVaultSwitchFence();
    try {
      await expect(
        lifecycle.show(
          api,
          '0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1',
          {},
          'http://fixture.test/blocked',
          boundsA,
        ),
      ).resolves.toBeNull();
      await expect(
        lifecycle.navigate(
          api,
          '0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1',
          {},
          'http://fixture.test/blocked',
          boundsA,
        ),
      ).resolves.toBeNull();
      await lifecycle.command(api, '0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1', {}, 'reload');

      expect(api.onEvent).not.toHaveBeenCalled();
      expect(api.open).not.toHaveBeenCalled();
      expect(api.navigate).not.toHaveBeenCalled();
      expect(api.show).not.toHaveBeenCalled();
      expect(api.reload).not.toHaveBeenCalled();
    } finally {
      releaseFence();
    }
  });

  it('fences resize and Go during a pending vault selection, preserving a late open as suspended', async () => {
    const lifecycle = new BrowserTabLifecycle();
    const { api, listeners } = fakeApi();
    const id = '0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1';
    const owner = {};
    const savedAddress = 'http://fixture.test/saved';
    const eventAddress = 'http://fixture.test/redirected';
    forgetBrowserTabState(id);
    updateBrowserTabState(id, { address: savedAddress });

    const opening = deferred<{ url: string }>();
    vi.mocked(api.open).mockReturnValueOnce(opening.promise);
    const openingTab = lifecycle.show(api, id, owner, savedAddress, boundsA);
    await vi.waitFor(() => expect(api.open).toHaveBeenCalledTimes(1));

    const releaseFence = lifecycle.acquireVaultSwitchFence();
    try {
      suspendBrowserTabStates();
      const suspending = lifecycle.suspendAll(api);
      const selection = deferred<{ ok: boolean }>();
      const pendingSelection = selection.promise;

      opening.resolve({ url: savedAddress });
      for (const listener of listeners)
        listener({ tabId: id, url: eventAddress, title: 'Late redirect event' });
      await Promise.all([openingTab, suspending]);
      await lifecycle.closeAll(api);

      const callsBeforeSelectSettles = {
        open: vi.mocked(api.open).mock.calls.length,
        navigate: vi.mocked(api.navigate).mock.calls.length,
        show: vi.mocked(api.show).mock.calls.length,
        back: vi.mocked(api.back).mock.calls.length,
        reload: vi.mocked(api.reload).mock.calls.length,
      };
      expect(getBrowserTabState(id)).toMatchObject({ address: eventAddress, suspended: true });

      selection.resolve({ ok: false });
      await expect(pendingSelection).resolves.toEqual({ ok: false });
      await expect(lifecycle.show(api, id, owner, eventAddress, boundsB)).resolves.toBeNull();
      await expect(lifecycle.navigate(api, id, owner, eventAddress, boundsB)).resolves.toBeNull();
      await lifecycle.command(api, id, owner, 'reload');

      expect(api.open).toHaveBeenCalledTimes(callsBeforeSelectSettles.open);
      expect(api.navigate).toHaveBeenCalledTimes(callsBeforeSelectSettles.navigate);
      expect(api.show).toHaveBeenCalledTimes(callsBeforeSelectSettles.show);
      expect(api.back).toHaveBeenCalledTimes(callsBeforeSelectSettles.back);
      expect(api.reload).toHaveBeenCalledTimes(callsBeforeSelectSettles.reload);
      expect(getBrowserTabState(id).suspended).toBe(true);
    } finally {
      releaseFence();
    }

    try {
      await expect(
        lifecycle.show(api, id, owner, eventAddress, boundsB, { suspended: true }),
      ).resolves.toBeNull();
      expect(api.open).toHaveBeenCalledTimes(1);
      expect(api.show).not.toHaveBeenCalled();

      updateBrowserTabState(id, { address: eventAddress, suspended: false });
      await expect(lifecycle.navigate(api, id, owner, eventAddress, boundsB)).resolves.toBe(eventAddress);
      expect(api.open).toHaveBeenCalledTimes(2);
      expect(api.show).toHaveBeenCalledTimes(1);
    } finally {
      forgetBrowserTabState(id);
    }
  });

  it('hides a webview while a dialog covers its pane and restores its bounds afterward', async () => {
    const lifecycle = new BrowserTabLifecycle();
    const { api } = fakeApi();
    const owner = {};
    const address = 'http://fixture.test/dialog';

    await lifecycle.show(api, 'tab-dialog', owner, address, boundsA);
    await expect(
      lifecycle.show(api, 'tab-dialog', owner, address, boundsA, { blocked: true }),
    ).resolves.toBeNull();
    expect(api.hide).toHaveBeenCalledTimes(1);
    expect(api.show).toHaveBeenCalledTimes(1);

    await lifecycle.show(api, 'tab-dialog', owner, address, boundsB);
    expect(api.show).toHaveBeenLastCalledWith('tab-dialog', boundsB);
  });

  it('cancels an open before registration and closes one that resolves after close', async () => {
    const beforeRegistration = new BrowserTabLifecycle();
    const beforeApi = fakeApi().api;
    const beforeShow = beforeRegistration.show(
      beforeApi,
      'tab-before',
      {},
      'http://fixture.test/before',
      boundsA,
    );
    const cancelled = beforeRegistration.close(beforeApi, 'tab-before');
    await Promise.all([beforeShow, cancelled.done]);
    expect(beforeApi.open).not.toHaveBeenCalled();
    expect(cancelled.isCurrent()).toBe(true);

    const lifecycle = new BrowserTabLifecycle();
    const { api } = fakeApi();
    const opening = deferred<{ url: string }>();
    vi.mocked(api.open).mockReturnValueOnce(opening.promise);
    const firstOwner = {};
    const pending = lifecycle.show(api, 'tab-after', firstOwner, 'http://fixture.test/old', boundsA);
    await vi.waitFor(() => expect(api.open).toHaveBeenCalledTimes(1));
    const closed = lifecycle.close(api, 'tab-after');
    opening.resolve({ url: 'http://fixture.test/old' });
    await Promise.all([pending, closed.done]);
    expect(api.show).not.toHaveBeenCalled();
    expect(api.close).toHaveBeenCalledTimes(1);
    expect(closed.isCurrent()).toBe(true);

    const reopened = lifecycle.show(api, 'tab-after', {}, 'http://fixture.test/new', boundsB);
    await expect(reopened).resolves.toBe('http://fixture.test/new');
    expect(api.open).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.close).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(api.open).mock.invocationCallOrder[1]!,
    );
    expect(api.show).toHaveBeenCalledWith('tab-after', boundsB);
  });

  it('keeps pane reorder bounds with their UUIDs and ignores an old host cleanup', async () => {
    const lifecycle = new BrowserTabLifecycle();
    const { api } = fakeApi();
    const hostA = {};
    const hostB = {};
    const reorderedA = {};
    const reorderedB = {};

    await lifecycle.show(api, 'tab-a', hostA, 'http://fixture.test/a', boundsA);
    await lifecycle.show(api, 'tab-b', hostB, 'http://fixture.test/b', boundsB);
    await lifecycle.show(api, 'tab-a', reorderedA, null, boundsB);
    await lifecycle.show(api, 'tab-b', reorderedB, null, boundsA);
    await lifecycle.hide(api, 'tab-a', hostA);

    expect(lifecycle.isCurrentOwner('tab-a', reorderedA)).toBe(true);
    expect(api.hide).not.toHaveBeenCalled();
    expect(api.show).toHaveBeenLastCalledWith('tab-b', boundsA);
    expect(api.show).toHaveBeenCalledWith('tab-a', boundsB);
  });

  it('closes hidden native tabs before ending the browser session', async () => {
    const lifecycle = new BrowserTabLifecycle();
    const { api } = fakeApi();
    const owner = {};

    await lifecycle.show(api, 'tab-close-all', owner, 'http://fixture.test/close', boundsA);
    await lifecycle.hide(api, 'tab-close-all', owner);
    await lifecycle.closeAll(api);

    expect(api.close).toHaveBeenCalledTimes(1);
    await expect(lifecycle.show(api, 'tab-close-all', {}, null, boundsA)).resolves.toBeNull();
    expect(api.open).toHaveBeenCalledTimes(1);
  });

  it('hides active and closes saved WebViews without a live owner before vault selection', async () => {
    const lifecycle = new BrowserTabLifecycle();
    const { api } = fakeApi();
    const liveId = '0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1';
    const savedId = '0f6e37d9-8a5b-4f32-9b1e-74f53735c1a2';

    updateBrowserTabState(liveId, { address: 'http://fixture.test/live' });
    updateBrowserTabState(savedId, { address: 'http://fixture.test/saved' });
    try {
      await lifecycle.show(api, liveId, {}, 'http://fixture.test/live', boundsA);
      suspendBrowserTabStates();
      await lifecycle.suspendAll(api);

      expect(getBrowserTabState(liveId).suspended).toBe(true);
      expect(api.hide).toHaveBeenCalledWith(liveId);
      expect(api.hide).toHaveBeenCalledWith(savedId);

      await lifecycle.closeAll(api);

      expect(api.close).toHaveBeenCalledWith(liveId);
      expect(api.close).toHaveBeenCalledWith(savedId);
      expect(getBrowserTabState(liveId).address).toBe('http://fixture.test/live');
      expect(getBrowserTabState(savedId).address).toBe('http://fixture.test/saved');
    } finally {
      forgetBrowserTabState(liveId);
      forgetBrowserTabState(savedId);
    }
  });
});
