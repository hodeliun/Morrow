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
    clearData: vi.fn(async () => undefined),
    onEvent: vi.fn(() => () => undefined),
  },
  desktop: {
    platform: 'win32',
    browserTabs: null as unknown,
    openExternal: vi.fn(async (_url: string) => undefined),
  },
  confirmAction: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('../platform/desktop', () => ({ desktop: mocks.desktop }));
mocks.desktop.browserTabs = mocks.api;
vi.mock('../ui', () => ({
  useUi: () => ({ dialog: null, confirm: null }),
  confirmAction: mocks.confirmAction,
  toast: mocks.toast,
}));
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
  mocks.desktop.browserTabs = mocks.api;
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

  it('opens only the synthetic page in the system-selected browser on explicit request', async () => {
    const id = '0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1';
    const address = 'http://127.0.0.1:58080/fixture.html';
    forgetBrowserTabState(id);
    updateBrowserTabState(id, { address, restriction: 'downloadBlockedSession' });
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
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => root.render(createElement(BrowserTab, { id })));
      expect(host.querySelector('.browser-site-policy')?.textContent).toContain('browserTab.sitePolicy');
      expect(host.querySelector('.browser-restriction')?.textContent).toBe(
        'browserTab.downloadBlockedSession',
      );
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[aria-label="browserTab.openExternal"]')!.click();
        await Promise.resolve();
      });

      expect(mocks.desktop.openExternal).toHaveBeenCalledWith(address);
      expect(mocks.toast).toHaveBeenCalledWith('browserTab.externalSent');
      expect(mocks.api.clearData).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      await browserTabLifecycle.closeAll(mocks.api);
      forgetBrowserTabState(id);
      host.remove();
    }
  });

  it('confirms the internal profile scope before requesting its asynchronous clear', async () => {
    const id = '0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1';
    const address = 'http://127.0.0.1:58080/fixture.html';
    forgetBrowserTabState(id);
    updateBrowserTabState(id, { address });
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
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => root.render(createElement(BrowserTab, { id })));
      await act(async () =>
        host.querySelector<HTMLButtonElement>('[aria-label="browserTab.clearData"]')!.click(),
      );

      expect(mocks.confirmAction).toHaveBeenCalledTimes(1);
      expect(mocks.api.clearData).not.toHaveBeenCalled();
      const confirmation = mocks.confirmAction.mock.calls[0]?.[0] as {
        details: string[];
        onConfirm: () => Promise<void>;
      };
      expect(confirmation.details[0]).toContain('browserTab.clearDataScope');

      await act(async () => confirmation.onConfirm());
      expect(mocks.api.clearData).toHaveBeenCalledWith(id);
      expect(mocks.toast).toHaveBeenCalledWith('browserTab.clearDataRequested');

      vi.mocked(mocks.api.clearData).mockRejectedValueOnce(new Error('synthetic clear failure'));
      await act(async () =>
        host.querySelector<HTMLButtonElement>('[aria-label="browserTab.clearData"]')!.click(),
      );
      const failedConfirmation = mocks.confirmAction.mock.calls[1]?.[0] as {
        onConfirm: () => Promise<void>;
      };
      await act(async () => failedConfirmation.onConfirm());
      expect(mocks.toast).toHaveBeenCalledWith('browserTab.clearDataFailed', { tone: 'error' });
    } finally {
      await act(async () => root.unmount());
      await browserTabLifecycle.closeAll(mocks.api);
      forgetBrowserTabState(id);
      host.remove();
    }
  });

  it('falls back to the system browser when the embedded tab API is unavailable', async () => {
    const id = '0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1';
    const address = 'http://127.0.0.1:58080/fallback.html';
    forgetBrowserTabState(id);
    updateBrowserTabState(id, { address, suspended: false });
    mocks.desktop.browserTabs = undefined;
    vi.clearAllMocks();

    const { BrowserTab } = await import('./BrowserTab');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => root.render(createElement(BrowserTab, { id })));
      expect(host.querySelector('.browser-site-policy')).toBeNull();
      const form = host.querySelector('form')!;
      await act(async () => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await Promise.resolve();
      });

      expect(mocks.desktop.openExternal).toHaveBeenCalledWith(address);
      expect(mocks.api.open).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      forgetBrowserTabState(id);
      host.remove();
    }
  });
});
