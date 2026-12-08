// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import type { VaultMediaReadResult } from '../platform/desktop';
import { PaneContext } from '../tabs';
import { setSession } from '../workspace';
import type { VaultMediaViewBridge } from './VaultMediaView';
import { VaultMediaView } from './VaultMediaView';

function mount() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  return {
    container,
    async render(
      vault: VaultMediaViewBridge | null,
      path = 'Media/Review.webm',
      vaultId = 'media-vault-a',
      pane = 'pane-two',
    ) {
      await act(async () => {
        root.render(
          createElement(
            PaneContext.Provider,
            { value: pane },
            createElement(VaultMediaView, { path, vaultId, vault }),
          ),
        );
        for (let index = 0; index < 10; index++) await Promise.resolve();
      });
    },
    unmount() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

const mounts: Array<ReturnType<typeof mount>> = [];
let session: WorkspaceSession | null = null;
let nextId = 0;

beforeEach(async () => {
  window.localStorage.clear();
  const opened = await WorkspaceSession.open(
    new VaultRepository(
      new MemoryVault({
        'Media/Review.webm': 'synthetic webm',
        'Media/Voice.wav': 'synthetic wav',
      }),
      () => `media-test-${++nextId}`,
    ),
    { delayMs: 0 },
  );
  if (!opened.ok) throw new Error(opened.error);
  session = opened.value;
  setSession(session);
});

afterEach(async () => {
  while (mounts.length > 0) mounts.pop()?.unmount();
  await session?.close();
  session = null;
  vi.restoreAllMocks();
});

function ready(generation: number, size = 256): VaultMediaReadResult {
  return { generation, status: 'ready', size };
}

function bridge(identity = 'media-vault-a'): VaultMediaViewBridge {
  return {
    identity: async () => ({ id: identity, name: 'Synthetic media vault' }),
    currentGeneration: () => 9,
    subscribeGeneration: () => () => {},
    readCatalogMedia: async (_path, generation) => ready(generation),
    openFile: async (_path, _applicationId, generation) => ({
      generation: generation ?? 9,
      status: 'opened',
    }),
  };
}

async function changeValue(control: HTMLInputElement | HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), 'value')?.set;
  setter?.call(control, value);
  await act(async () => {
    control.dispatchEvent(new Event(control instanceof HTMLInputElement ? 'input' : 'change', { bubbles: true }));
  });
}

describe('vault audio and video resource tab', () => {
  it.each([
    ['Media/Voice.wav', 'audio'],
    ['Media/Review.webm', 'video'],
  ] as const)('uses the generation-scoped byte-range URL for %s', async (path, kind) => {
    const readCatalogMedia = vi.fn(async (_path: string, generation: number) => ready(generation, 4096));
    const view = mount();
    mounts.push(view);
    await view.render({ ...bridge(), readCatalogMedia }, path);

    const player = view.container.querySelector<HTMLMediaElement>('[data-testid="vault-media-player"]');
    expect(player?.tagName.toLowerCase()).toBe(kind);
    expect(player?.controls).toBe(true);
    expect(player?.preload).toBe('metadata');
    expect(player?.getAttribute('src')).toMatch(/^morrow-file:\/\/localhost\/vault\/Media\/(?:Voice\.wav|Review\.webm)\?generation=9$/);
    expect(view.container.querySelector('[data-testid="vault-media-size"]')?.textContent).toBe('4 KB');
    expect(view.container.querySelector('[data-testid="vault-media-view"]')?.getAttribute('data-pane')).toBe('pane-two');
    expect(readCatalogMedia).toHaveBeenCalledWith(path, 9);
  });

  it('applies playback speed and volume controls to the current player', async () => {
    const view = mount();
    mounts.push(view);
    await view.render(bridge());

    const player = view.container.querySelector<HTMLVideoElement>('[data-testid="vault-media-player"]')!;
    await changeValue(view.container.querySelector<HTMLSelectElement>('[data-testid="vault-media-speed"]')!, '1.5');
    await changeValue(view.container.querySelector<HTMLInputElement>('[data-testid="vault-media-volume"]')!, '0.4');
    expect(player.playbackRate).toBe(1.5);
    expect(player.volume).toBeCloseTo(0.4);
  });

  it('distinguishes missing files, unavailable placeholders, and unsupported codecs', async () => {
    const withoutBridge = mount();
    mounts.push(withoutBridge);
    await withoutBridge.render(null);
    expect(withoutBridge.container.querySelector('[data-testid="vault-media-view"]')?.getAttribute('data-status')).toBe('bridgeUnavailable');
    expect(withoutBridge.container.querySelector('[role="alert"]')?.textContent).toContain(t('vaultCatalog.actionUnavailable'));
    expect(withoutBridge.container.querySelector('[data-testid="vault-media-open-external"]')).toBeNull();

    const missing = mount();
    mounts.push(missing);
    await missing.render({
      ...bridge(),
      readCatalogMedia: async (_path, generation) => ({ generation, status: 'notFound', size: null }),
    }, 'Media/Missing.webm');
    expect(missing.container.querySelector('[data-testid="vault-media-view"]')?.getAttribute('data-status')).toBe('notFound');
    expect(missing.container.querySelector('[role="alert"]')?.textContent).toContain(t('vaultCatalog.fileMissing'));
    expect(missing.container.querySelector('[data-testid="vault-media-player"]')).toBeNull();
    expect(missing.container.querySelector('[data-testid="vault-media-open-external"]')).toBeNull();

    const unavailable = mount();
    mounts.push(unavailable);
    await unavailable.render({
      ...bridge(),
      readCatalogMedia: async (_path, generation) => ({ generation, status: 'unavailable', size: null }),
    }, 'Media/Offline.webm');
    expect(unavailable.container.querySelector('[data-testid="vault-media-view"]')?.getAttribute('data-status')).toBe('unavailable');
    expect(unavailable.container.querySelector('[role="alert"]')?.textContent).toContain(t('vaultMedia.unavailable'));
    expect(unavailable.container.querySelector('[data-testid="vault-media-player"]')).toBeNull();
    expect(unavailable.container.querySelector('[data-testid="vault-media-open-external"]')).toBeNull();

    const openFile = vi.fn(async (_path: string, _applicationId: string | undefined, generation: number | null | undefined) => ({
      generation: generation ?? 9,
      status: 'opened' as const,
    }));
    const placeholder = mount();
    mounts.push(placeholder);
    await placeholder.render({
      ...bridge(),
      readCatalogMedia: async (_path, generation) => ({ generation, status: 'offlinePlaceholder', size: null }),
      openFile,
    }, 'Media/OnlineOnly.wav');
    expect(placeholder.container.querySelector('[data-testid="vault-media-view"]')?.getAttribute('data-status')).toBe('offlinePlaceholder');
    expect(placeholder.container.querySelector('[role="alert"]')?.textContent).toContain(t('vaultMedia.offlinePlaceholder'));
    expect(placeholder.container.querySelector('[data-testid="vault-media-player"]')).toBeNull();
    expect(openFile).not.toHaveBeenCalled();
    const openButton = placeholder.container.querySelector<HTMLButtonElement>('[data-testid="vault-media-open-external"]')!;
    expect(openButton).toBeTruthy();
    await act(async () => {
      openButton.click();
      for (let index = 0; index < 10; index++) await Promise.resolve();
    });
    expect(openFile).toHaveBeenCalledOnce();
    expect(openFile).toHaveBeenCalledWith('Media/OnlineOnly.wav', undefined, 9);
    expect(placeholder.container.querySelector('[data-testid="vault-media-open-result"]')?.textContent).toContain(t('vaultMedia.openedExternally'));

    const decodeFailed = mount();
    mounts.push(decodeFailed);
    await decodeFailed.render(bridge());
    const decodePlayer = decodeFailed.container.querySelector<HTMLVideoElement>('[data-testid="vault-media-player"]')!;
    Object.defineProperty(decodePlayer, 'error', { configurable: true, value: { code: 3 } });
    await act(async () => decodePlayer.dispatchEvent(new Event('error')));
    expect(decodeFailed.container.querySelector('[data-testid="vault-media-view"]')?.getAttribute('data-status')).toBe('failed');
    expect(decodeFailed.container.querySelector('[role="alert"]')?.textContent).toContain(t('vaultMedia.failed'));

    const unsupported = mount();
    mounts.push(unsupported);
    await unsupported.render(bridge());
    const unsupportedPlayer = unsupported.container.querySelector<HTMLVideoElement>('[data-testid="vault-media-player"]')!;
    Object.defineProperty(unsupportedPlayer, 'error', { configurable: true, value: { code: 4 } });
    await act(async () => unsupportedPlayer.dispatchEvent(new Event('error')));
    expect(unsupported.container.querySelector('[data-testid="vault-media-view"]')?.getAttribute('data-status')).toBe('unsupported');
    expect(unsupported.container.querySelector('[role="alert"]')?.textContent).toContain(t('vaultMedia.codecMissing'));
    expect(unsupported.container.querySelector('[data-testid="vault-media-open-external"]')).not.toBeNull();
  });

  it('rejects a stale vault before reading a same-named resource', async () => {
    const readCatalogMedia = vi.fn();
    const view = mount();
    mounts.push(view);
    await view.render({ ...bridge('different-vault'), readCatalogMedia });

    expect(view.container.querySelector('[data-testid="vault-media-view"]')?.getAttribute('data-status')).toBe('stale');
    expect(view.container.textContent).toContain(t('vaultCatalog.actionStale'));
    expect(readCatalogMedia).not.toHaveBeenCalled();
    expect(view.container.querySelector('[data-testid="vault-media-player"]')).toBeNull();
  });

  it('pauses and removes the generation-bound source when the vault changes', async () => {
    let generation = 9;
    let identity = 'media-vault-a';
    const listeners = new Set<() => void>();
    const readCatalogMedia = vi.fn(async (_path: string, requestedGeneration: number) => ready(requestedGeneration));
    const createCatalogMediaUrl = vi.fn(async (_path: string, requestedGeneration: number) => ({
      capability: `generation-${requestedGeneration}`,
      url: `http://127.0.0.1:43210/${requestedGeneration.toString().padStart(43, 'x')}`,
    }));
    const revokeCatalogMediaUrl = vi.fn(async (_capability: string) => undefined);
    const vault: VaultMediaViewBridge = {
      identity: async () => ({ id: identity, name: 'Synthetic media vault' }),
      currentGeneration: () => generation,
      subscribeGeneration: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      readCatalogMedia,
      createCatalogMediaUrl,
      revokeCatalogMediaUrl,
    };
    const view = mount();
    mounts.push(view);
    await view.render(vault);

    const player = view.container.querySelector<HTMLVideoElement>('[data-testid="vault-media-player"]')!;
    const pause = vi.fn();
    const load = vi.fn();
    Object.defineProperty(player, 'pause', { configurable: true, value: pause });
    Object.defineProperty(player, 'load', { configurable: true, value: load });
    await act(async () => {
      generation = 10;
      identity = 'media-vault-b';
      for (const listener of [...listeners]) listener();
      for (let index = 0; index < 10; index++) await Promise.resolve();
    });

    expect(view.container.querySelector('[data-testid="vault-media-view"]')?.getAttribute('data-status')).toBe('stale');
    expect(view.container.querySelector('[data-testid="vault-media-player"]')).toBeNull();
    expect(readCatalogMedia).toHaveBeenCalledTimes(1);
    expect(pause).toHaveBeenCalledOnce();
    expect(load).toHaveBeenCalledOnce();
    expect(player.getAttribute('src')).toBeNull();
    expect(revokeCatalogMediaUrl).toHaveBeenCalledOnce();
    expect(revokeCatalogMediaUrl).toHaveBeenCalledWith('generation-9');
  });

  it('pauses when the app is hidden and clears the source when the media tab closes', async () => {
    const revokeCatalogMediaUrl = vi.fn(async (_capability: string) => undefined);
    const view = mount();
    mounts.push(view);
    await view.render({
      ...bridge(),
      createCatalogMediaUrl: async () => ({
        capability: 'unmounted-capability',
        url: 'http://127.0.0.1:43210/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
      }),
      revokeCatalogMediaUrl,
    });

    const player = view.container.querySelector<HTMLVideoElement>('[data-testid="vault-media-player"]')!;
    expect(player.getAttribute('src')).toBe(
      'http://127.0.0.1:43210/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
    );
    const pause = vi.fn();
    const load = vi.fn();
    Object.defineProperty(player, 'pause', { configurable: true, value: pause });
    Object.defineProperty(player, 'load', { configurable: true, value: load });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(pause).toHaveBeenCalledOnce();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });

    view.unmount();
    expect(pause).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledOnce();
    expect(player.getAttribute('src')).toBeNull();
    expect(revokeCatalogMediaUrl).toHaveBeenCalledOnce();
    expect(revokeCatalogMediaUrl).toHaveBeenCalledWith('unmounted-capability');
  });

  it('revokes the Linux capability when media playback reports an error', async () => {
    const revokeCatalogMediaUrl = vi.fn(async (_capability: string) => undefined);
    const view = mount();
    mounts.push(view);
    await view.render({
      ...bridge(),
      createCatalogMediaUrl: async () => ({
        capability: 'failed-capability',
        url: 'http://127.0.0.1:43210/yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy',
      }),
      revokeCatalogMediaUrl,
    });

    const player = view.container.querySelector<HTMLVideoElement>('[data-testid="vault-media-player"]')!;
    Object.defineProperty(player, 'error', { configurable: true, value: { code: 3 } });
    await act(async () => player.dispatchEvent(new Event('error')));

    expect(view.container.querySelector('[data-testid="vault-media-view"]')?.getAttribute('data-status')).toBe('failed');
    expect(revokeCatalogMediaUrl).toHaveBeenCalledOnce();
    expect(revokeCatalogMediaUrl).toHaveBeenCalledWith('failed-capability');
  });
});
