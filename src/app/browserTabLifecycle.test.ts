import { describe, expect, it, vi } from 'vitest';
import type { BrowserTabBounds, BrowserTabEvent, DesktopBrowserTabsApi } from './platform/desktop';
import { BrowserTabLifecycle } from './browserTabLifecycle';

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
});
