// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { forgetBrowserTabState, getBrowserTabState, updateBrowserTabState } from '../browserTabState';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  api: {
    open: vi.fn(async (_id: string, address: string) => ({ url: address })),
    navigate: vi.fn(async (_id: string, address: string) => ({ url: address })),
    show: vi.fn(async () => undefined),
    hide: vi.fn(async () => undefined),
    back: vi.fn(async () => undefined),
    forward: vi.fn(async () => undefined),
    reload: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    onEvent: vi.fn(() => () => undefined),
  },
}));

vi.mock('../platform/desktop', () => ({ desktop: { platform: 'win32', browserTabs: mocks.api } }));
vi.mock('../ui', () => ({ useUi: () => ({ dialog: null, confirm: null }) }));
vi.mock('../i18n', () => ({ t: (key: string) => key }));

class ImmediateResizeObserver {
  constructor(private readonly callback: ResizeObserverCallback) {}

  observe(): void {
    this.callback([], this as unknown as ResizeObserver);
  }

  unobserve(): void {}

  disconnect(): void {}
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('BrowserTab activation fence', () => {
  it('keeps a submit inert during vault selection and resumes only after the fence releases', async () => {
    const id = '0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1';
    const address = 'http://fixture.test/saved';
    forgetBrowserTabState(id);
    updateBrowserTabState(id, { address, suspended: true });
    vi.clearAllMocks();
    vi.stubGlobal('ResizeObserver', ImmediateResizeObserver);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 10,
      y: 20,
      left: 10,
      top: 20,
      right: 410,
      bottom: 520,
      width: 400,
      height: 500,
      toJSON: () => ({}),
    } as DOMRect);

    const { browserTabLifecycle } = await import('../browserTabLifecycle');
    const { BrowserTab } = await import('./BrowserTab');
    const releaseFence = browserTabLifecycle.acquireVaultSwitchFence();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => root.render(createElement(BrowserTab, { id })));
      const form = host.querySelector('form');
      expect(form).not.toBeNull();

      await act(async () => {
        form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });

      expect(getBrowserTabState(id)).toMatchObject({ address, suspended: true });
      expect(mocks.api.open).not.toHaveBeenCalled();
      expect(mocks.api.navigate).not.toHaveBeenCalled();
      expect(mocks.api.show).not.toHaveBeenCalled();

      releaseFence();
      await act(async () => {
        form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await vi.waitFor(() => expect(mocks.api.open).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(mocks.api.show).toHaveBeenCalledTimes(1));
      });

      expect(getBrowserTabState(id)).toMatchObject({ address, suspended: false });
    } finally {
      releaseFence();
      await act(async () => root.unmount());
      await browserTabLifecycle.closeAll(mocks.api);
      forgetBrowserTabState(id);
      host.remove();
    }
  });
});
