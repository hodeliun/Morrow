// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { t } from '../i18n';
import { PaneContext } from '../tabs';
import type { VaultImageReadResult } from '../platform/desktop';
import type { VaultImageViewBridge } from './VaultImageView';
import { VaultImageView } from './VaultImageView';
import { setSession } from '../workspace';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function mount() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  return {
    container,
    async render(vault: VaultImageViewBridge, path = 'Media/Photo.png', vaultId = 'image-vault-a', pane = 'main') {
      await act(async () => {
        root.render(
          createElement(PaneContext.Provider, { value: pane },
            createElement(VaultImageView, { path, vaultId, vault }),
          ),
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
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
    new VaultRepository(new MemoryVault({ 'Image view test.md': '# Test\n' }), () => `image-test-${++nextId}`),
    { delayMs: 0 },
  );
  if (!opened.ok) throw new Error(opened.error);
  session = opened.value;
  setSession(session);
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test-image');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
});

afterEach(async () => {
  while (mounts.length > 0) mounts.pop()?.unmount();
  await session?.close();
  session = null;
  vi.restoreAllMocks();
});

function readyResult(generation: number, bytes = new Uint8Array([1, 2, 3])): VaultImageReadResult {
  return { generation, status: 'ready', data: bytes };
}

describe('vault image resource tab', () => {
  it('displays the original bytes with zoom controls and releases its object URL on close', async () => {
    const vault: VaultImageViewBridge = {
      identity: async () => ({ id: 'image-vault-a', name: 'Images' }),
      currentGeneration: () => 7,
      subscribeGeneration: () => () => {},
      readCatalogImage: async (_path, generation) => readyResult(generation),
    };
    const view = mount();
    mounts.push(view);
    await view.render(vault);

    const image = view.container.querySelector<HTMLImageElement>('[data-testid="vault-image-preview"]');
    expect(image?.getAttribute('src')).toBe('blob:test-image');
    expect(image?.getAttribute('alt')).toBe('Photo.png');
    expect(view.container.textContent).toContain('3 B');

    await act(async () => {
      view.container
        .querySelector<HTMLButtonElement>(`[aria-label="${t('vaultImage.zoomIn')}"]`)
        ?.click();
    });
    expect(view.container.querySelector('[data-testid="vault-image-zoom"]')?.textContent).toBe('110%');

    await act(async () => {
      view.container.querySelector('[data-testid="vault-image-stage"]')?.dispatchEvent(
        new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true }),
      );
    });
    expect(view.container.querySelector('[data-testid="vault-image-zoom"]')?.textContent).toBe('120%');

    await act(async () => {
      Object.defineProperty(image, 'naturalWidth', { configurable: true, value: 40 });
      Object.defineProperty(image, 'naturalHeight', { configurable: true, value: 20 });
      image?.dispatchEvent(new Event('load', { bubbles: false }));
    });
    expect(view.container.textContent).toContain('40 × 20');
    expect(URL.createObjectURL).toHaveBeenCalledOnce();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    view.unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:test-image');
  });

  it('keeps keyboard zoom inside the image pane and leaves forms and application shortcuts alone', async () => {
    const vault: VaultImageViewBridge = {
      identity: async () => ({ id: 'image-vault-a', name: 'Images' }),
      currentGeneration: () => 7,
      subscribeGeneration: () => () => {},
      readCatalogImage: async (_path, generation) => readyResult(generation),
    };
    const first = mount();
    const second = mount();
    mounts.push(first, second);
    await first.render(vault, 'Media/First.png', 'image-vault-a', 'pane-one');
    await second.render(vault, 'Media/Second.png', 'image-vault-a', 'pane-two');

    expect(first.container.querySelector('[data-testid="vault-image-view"]')?.getAttribute('data-pane')).toBe('pane-one');
    expect(second.container.querySelector('[data-testid="vault-image-view"]')?.getAttribute('data-pane')).toBe('pane-two');
    const secondStage = second.container.querySelector('[data-testid="vault-image-stage"]')!;
    await act(async () => {
      secondStage.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true }));
    });
    expect(first.container.querySelector('[data-testid="vault-image-zoom"]')?.textContent).toBe('100%');
    expect(second.container.querySelector('[data-testid="vault-image-zoom"]')?.textContent).toBe('110%');

    const input = document.createElement('input');
    first.container.querySelector('[data-testid="vault-image-view"]')!.append(input);
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true }));
    });
    expect(first.container.querySelector('[data-testid="vault-image-zoom"]')?.textContent).toBe('100%');

    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '+', cancelable: true }));
      const shortcut = new KeyboardEvent('keydown', { key: '0', ctrlKey: true, bubbles: true, cancelable: true });
      secondStage.dispatchEvent(shortcut);
      expect(shortcut.defaultPrevented).toBe(false);
    });
    expect(first.container.querySelector('[data-testid="vault-image-zoom"]')?.textContent).toBe('100%');
    expect(second.container.querySelector('[data-testid="vault-image-zoom"]')?.textContent).toBe('110%');
  });

  it('shows a missing file explicitly and permits a retry', async () => {
    const readCatalogImage = vi.fn(async (path: string, generation: number): Promise<VaultImageReadResult> => ({
      generation,
      status: path === 'Media/Photo.png' ? 'notFound' : 'failed',
      data: null,
    }));
    const vault: VaultImageViewBridge = {
      identity: async () => ({ id: 'image-vault-a', name: 'Images' }),
      currentGeneration: () => 8,
      subscribeGeneration: () => () => {},
      readCatalogImage,
    };
    const view = mount();
    mounts.push(view);
    await view.render(vault);

    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain(t('vaultCatalog.fileMissing'));
    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="vault-image-retry"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readCatalogImage).toHaveBeenCalledTimes(2);
  });

  it('rejects an image path beyond the native byte limit without requesting the file', async () => {
    const readCatalogImage = vi.fn(async (_path: string, generation: number) => readyResult(generation));
    const vault: VaultImageViewBridge = {
      identity: async () => ({ id: 'image-vault-a', name: 'Images' }),
      currentGeneration: () => 8,
      subscribeGeneration: () => () => {},
      readCatalogImage,
    };
    const view = mount();
    mounts.push(view);
    await view.render(vault, `${'界'.repeat(1365)}.png`);

    expect(view.container.querySelector('[data-testid="vault-image-view"]')?.getAttribute('data-status'))
      .toBe('invalidResource');
    expect(readCatalogImage).not.toHaveBeenCalled();
  });

  it('discards a delayed read after switching vault generation', async () => {
    const delayed = deferred<VaultImageReadResult>();
    let generation = 9;
    let vaultId = 'image-vault-a';
    const listeners = new Set<() => void>();
    const vault: VaultImageViewBridge = {
      identity: async () => ({ id: vaultId, name: 'Images' }),
      currentGeneration: () => generation,
      subscribeGeneration: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      readCatalogImage: async (_path, requestedGeneration) =>
        requestedGeneration === 9 ? delayed.promise : readyResult(requestedGeneration),
    };
    const view = mount();
    mounts.push(view);
    await view.render(vault);

    await act(async () => {
      generation = 10;
      vaultId = 'image-vault-b';
      for (const listener of [...listeners]) listener();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(view.container.querySelector('[data-testid="vault-image-view"]')?.getAttribute('data-status')).toBe('stale');
    delayed.resolve(readyResult(9));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(view.container.querySelector('[data-testid="vault-image-preview"]')).toBeNull();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('releases the current image resource when the vault changes', async () => {
    let generation = 11;
    let vaultId = 'image-vault-a';
    const listeners = new Set<() => void>();
    const vault: VaultImageViewBridge = {
      identity: async () => ({ id: vaultId, name: 'Images' }),
      currentGeneration: () => generation,
      subscribeGeneration: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      readCatalogImage: async (_path, requestedGeneration) => readyResult(requestedGeneration),
    };
    const view = mount();
    mounts.push(view);
    await view.render(vault);
    expect(view.container.querySelector('[data-testid="vault-image-preview"]')).not.toBeNull();

    await act(async () => {
      generation = 12;
      vaultId = 'image-vault-b';
      for (const listener of [...listeners]) listener();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(view.container.querySelector('[data-testid="vault-image-view"]')?.getAttribute('data-status')).toBe('stale');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:test-image');
  });
});
