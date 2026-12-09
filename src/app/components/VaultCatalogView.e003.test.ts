// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryVault } from '../../storage/memoryVault';
import { ok } from '../../core/result';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { t } from '../i18n';
import { setSession } from '../workspace';
import type {
  VaultFileAction,
  VaultFileActionResult,
  VaultFileMetadata,
  VaultFilePage,
} from '../platform/desktop';
import { getPreferences, setPreferences } from '../platform/preferences';
import { parseRoute } from '../router';
import { getTabs } from '../tabs';
import { catalogFileForDragToken, CATALOG_FILE_DRAG_TYPE } from '../catalogFileDrag';
import { VaultCatalogView } from './VaultCatalogView';
import type { VaultCatalogBridge } from './VaultCatalogView';

function entry(path: string, kind: VaultFileMetadata['kind'] = 'file'): VaultFileMetadata {
  return {
    name: path.slice(path.lastIndexOf('/') + 1),
    path,
    kind,
    size: 1,
    modified: null,
    identity: `synthetic:${path}`,
  };
}

function page(
  generation: number,
  entries: VaultFileMetadata[],
  nextCursor: string | null = null,
  status: VaultFilePage['status'] = 'ready',
  error: string | null = null,
): VaultFilePage {
  return { generation, entries, nextCursor, status, error };
}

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
    async render(
      nextVault: VaultCatalogBridge,
      renameVaultFile?: Parameters<typeof VaultCatalogView>[0]['renameVaultFile'],
    ) {
      await act(async () => {
        root.render(createElement(VaultCatalogView, { vault: nextVault, renameVaultFile }));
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

async function setControlValue(control: HTMLInputElement | HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), 'value')?.set;
  if (!setter) throw new Error('The control value setter is unavailable.');
  setter.call(control, value);
  await act(async () => {
    control.dispatchEvent(
      new Event(control instanceof HTMLInputElement ? 'input' : 'change', { bubbles: true }),
    );
  });
}

const mounts: Array<ReturnType<typeof mount>> = [];
let nextId = 0;
let session: WorkspaceSession | null = null;

beforeEach(async () => {
  window.localStorage.clear();
  setPreferences({ fileOpenPreferences: {} });
  const opened = await WorkspaceSession.open(
    new VaultRepository(
      new MemoryVault({ 'Catalog test.md': '# Catalog test\n' }),
      () => `catalog-test-${++nextId}`,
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
});

describe('integrated vault catalog view', () => {
  it('loads 200 + 5 entries through the page bridge and filters loaded results', async () => {
    const files = Array.from({ length: 205 }, (_, index) => entry(`Media/Item-${index}.pdf`));
    const requests: Array<[string, string | null, number]> = [];
    const vault: VaultCatalogBridge = {
      identity: async () => ({ id: 'catalog-vault-1', name: 'Test vault' }),
      listFilesPage: async (directory, cursor, limit) => {
        requests.push([directory, cursor ?? null, limit ?? 0]);
        return cursor ? page(12, files.slice(200)) : page(12, files.slice(0, 200), 'after-200');
      },
    };
    const view = mount();
    mounts.push(view);
    await view.render(vault);

    expect(
      view.container.querySelector('[data-testid="vault-catalog-view"]')?.getAttribute('data-status'),
    ).toBe('ready');
    expect(view.container.querySelectorAll('[data-testid="vault-catalog-entry"]')).toHaveLength(200);
    expect(view.container.querySelector('[data-testid="vault-catalog-load-more"]')).not.toBeNull();

    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="vault-catalog-load-more"]')!.click();
      await Promise.resolve();
    });
    expect(view.container.querySelectorAll('[data-testid="vault-catalog-entry"]')).toHaveLength(205);
    expect(
      new Set(
        [...view.container.querySelectorAll<HTMLElement>('[data-testid="vault-catalog-entry"]')].map(
          (item) => item.dataset.filePath,
        ),
      ).size,
    ).toBe(205);
    expect(requests).toEqual([
      ['', null, 200],
      ['', 'after-200', 200],
    ]);

    await setControlValue(
      view.container.querySelector<HTMLInputElement>('[data-testid="vault-catalog-search"]')!,
      'item-204',
    );
    expect(view.container.querySelectorAll('[data-testid="vault-catalog-entry"]')).toHaveLength(1);
    expect(
      view.container.querySelector('[data-testid="vault-catalog-entry"]')?.getAttribute('data-file-path'),
    ).toBe('Media/Item-204.pdf');
    expect(view.container.querySelector('[data-testid="vault-catalog-load-more"]')).toBeNull();
  });

  it('renames a listed file from the catalog entry and reloads the catalog after the operation', async () => {
    let current = entry('Media/Guide.pdf');
    const calls: Array<[
      string,
      string,
      number,
      { size: number | null; modified: number | null; identity: string | null },
    ]> = [];
    const vault: VaultCatalogBridge = {
      identity: async () => ({ id: 'catalog-vault-rename', name: 'Test vault' }),
      listFilesPage: async () => page(22, [current]),
      renameCatalogFile: async () => ({ generation: 22, status: 'renamed', path: 'Media/Guide final.pdf' }),
    };
    const renameVaultFile = async (
      path: string,
      name: string,
      generation: number,
      expected: { size: number | null; modified: number | null; identity: string | null },
    ) => {
      calls.push([path, name, generation, expected]);
      current = entry('Media/Guide final.pdf');
      return ok('Media/Guide final.pdf');
    };
    const view = mount();
    mounts.push(view);
    await view.render(vault, renameVaultFile);

    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="vault-catalog-rename-file"]')!.click();
      await Promise.resolve();
    });
    const input = view.container.querySelector<HTMLInputElement>(
      '[data-testid="vault-catalog-rename-input"]',
    )!;
    await setControlValue(input, 'Guide final.pdf');
    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="vault-catalog-rename-save"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(calls).toEqual([[
      'Media/Guide.pdf',
      'Guide final.pdf',
      22,
      { size: 1, modified: null, identity: 'synthetic:Media/Guide.pdf' },
    ]]);
    expect(view.container.querySelector('[data-file-path="Media/Guide final.pdf"]')).not.toBeNull();
  });

  it('navigates folders and applies type and text filters without opening a file', async () => {
    const requests: Array<[string, string | null]> = [];
    const vault: VaultCatalogBridge = {
      identity: async () => ({ id: 'catalog-vault-2', name: 'Test vault' }),
      listFilesPage: async (directory, cursor) => {
        requests.push([directory, cursor ?? null]);
        if (directory === 'Media')
          return page(21, [
            entry('Media/Photo.png'),
            entry('Media/Notes.pdf'),
            entry('Media/Nested', 'folder'),
          ]);
        return page(21, [entry('Media', 'folder'), entry('Photo-plan.png')]);
      },
    };
    const view = mount();
    mounts.push(view);
    await view.render(vault);

    await setControlValue(
      view.container.querySelector<HTMLSelectElement>('[data-testid="vault-catalog-folder-filter"]')!,
      'Media',
    );
    expect(requests).toEqual([
      ['', null],
      ['Media', null],
    ]);
    expect(view.container.querySelectorAll('[data-testid="vault-catalog-entry"]')).toHaveLength(3);

    await setControlValue(
      view.container.querySelector<HTMLSelectElement>('[data-testid="vault-catalog-type-filter"]')!,
      'png',
    );
    expect(
      [...view.container.querySelectorAll<HTMLElement>('[data-testid="vault-catalog-entry"]')].map(
        (item) => item.dataset.filePath,
      ),
    ).toEqual(['Media/Photo.png', 'Media/Nested']);
    await setControlValue(
      view.container.querySelector<HTMLInputElement>('[data-testid="vault-catalog-search"]')!,
      'PHOTO',
    );
    expect(
      [...view.container.querySelectorAll<HTMLElement>('[data-testid="vault-catalog-entry"]')].map(
        (item) => item.dataset.filePath,
      ),
    ).toEqual(['Media/Photo.png']);

    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="vault-catalog-up-folder"]')!.click();
      await Promise.resolve();
    });
    expect(requests).toEqual([
      ['', null],
      ['Media', null],
      ['', null],
    ]);
    expect(
      [...view.container.querySelectorAll<HTMLElement>('[data-testid="vault-catalog-entry"]')].map(
        (item) => item.dataset.filePath,
      ),
    ).toEqual(['Photo-plan.png']);
    expect(view.container.querySelector('[data-testid="vault-catalog-open-file"]')).not.toBeNull();
  });

  it('shows no matches instead of an empty folder and keeps available filter choices', async () => {
    const vault: VaultCatalogBridge = {
      identity: async () => ({ id: 'catalog-vault-4', name: 'Test vault' }),
      listFilesPage: async () =>
        page(22, [entry('Media/Manual.pdf'), entry('Media/Photo.png'), entry('Media/Reports', 'folder')]),
    };
    const view = mount();
    mounts.push(view);
    await view.render(vault);

    await setControlValue(
      view.container.querySelector<HTMLInputElement>('[data-testid="vault-catalog-search"]')!,
      'no-such-entry',
    );
    expect(
      view.container.querySelector('[data-testid="vault-catalog-view"]')?.getAttribute('data-status'),
    ).toBe('ready');
    expect(view.container.querySelector('[data-testid="vault-catalog-no-matches"]')).not.toBeNull();
    expect(view.container.querySelector('[data-testid="vault-catalog-empty"]')).toBeNull();
    expect(
      [
        ...view.container.querySelectorAll<HTMLSelectElement>(
          '[data-testid="vault-catalog-type-filter"] option',
        ),
      ].map((option) => option.value),
    ).toEqual(['', 'pdf', 'png']);
    expect(
      [
        ...view.container.querySelectorAll<HTMLSelectElement>(
          '[data-testid="vault-catalog-folder-filter"] option',
        ),
      ].map((option) => option.value),
    ).toEqual(['', 'Media/Reports']);

    await setControlValue(
      view.container.querySelector<HTMLInputElement>('[data-testid="vault-catalog-search"]')!,
      '',
    );
    await setControlValue(
      view.container.querySelector<HTMLSelectElement>('[data-testid="vault-catalog-type-filter"]')!,
      'png',
    );
    expect(
      [...view.container.querySelectorAll<HTMLElement>('[data-testid="vault-catalog-entry"]')].map(
        (item) => item.dataset.filePath,
      ),
    ).toEqual(['Media/Photo.png', 'Media/Reports']);
  });

  it('distinguishes a recoverable error from an empty catalog', async () => {
    let attempt = 0;
    const vault: VaultCatalogBridge = {
      identity: async () => ({ id: 'catalog-vault-3', name: 'Test vault' }),
      listFilesPage: async () => {
        attempt += 1;
        return attempt === 1
          ? page(30, [], null, 'ioError', 'Temporary catalog failure.')
          : page(30, [], null, 'empty');
      },
    };
    const view = mount();
    mounts.push(view);
    await view.render(vault);

    expect(
      view.container.querySelector('[data-testid="vault-catalog-view"]')?.getAttribute('data-status'),
    ).toBe('error');
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain(
      'Temporary catalog failure.',
    );
    expect(view.container.querySelector('[data-testid="vault-catalog-empty"]')).toBeNull();

    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="vault-catalog-retry"]')!.click();
      await Promise.resolve();
    });
    expect(
      view.container.querySelector('[data-testid="vault-catalog-view"]')?.getAttribute('data-status'),
    ).toBe('empty');
    expect(view.container.querySelector('[data-testid="vault-catalog-empty"]')?.textContent).toBeTruthy();
    expect(view.container.querySelector('[data-testid="vault-catalog-error"]')).toBeNull();
  });

  it('restores A filters and ignores an earlier A response after A→B→A', async () => {
    const delayedA = deferred<VaultFilePage>();
    const firstA: VaultCatalogBridge = {
      identity: async () => ({ id: 'catalog-vault-a', name: 'A' }),
      listFilesPage: vi.fn(() => delayedA.promise),
    };
    const vaultB: VaultCatalogBridge = {
      identity: async () => ({ id: 'catalog-vault-b', name: 'B' }),
      listFilesPage: async () => page(42, [entry('other-b.pdf')]),
    };
    const secondA: VaultCatalogBridge = {
      identity: async () => ({ id: 'catalog-vault-a', name: 'A' }),
      listFilesPage: async () => page(43, [entry('keep-current-a.pdf')]),
    };
    const view = mount();
    mounts.push(view);
    await view.render(firstA);

    await setControlValue(
      view.container.querySelector<HTMLInputElement>('[data-testid="vault-catalog-search"]')!,
      'keep',
    );
    await view.render(vaultB);
    expect(
      view.container.querySelector('[data-testid="vault-catalog-entry"]')?.getAttribute('data-file-path'),
    ).toBe('other-b.pdf');

    await view.render(secondA);
    expect(
      view.container.querySelector<HTMLInputElement>('[data-testid="vault-catalog-search"]')?.value,
    ).toBe('keep');
    expect(
      view.container.querySelector('[data-testid="vault-catalog-entry"]')?.getAttribute('data-file-path'),
    ).toBe('keep-current-a.pdf');

    await act(async () => {
      delayedA.resolve(page(41, [entry('keep-old-a.pdf')]));
      await Promise.resolve();
    });
    expect(
      [...view.container.querySelectorAll<HTMLElement>('[data-testid="vault-catalog-entry"]')].map(
        (item) => item.dataset.filePath,
      ),
    ).toEqual(['keep-current-a.pdf']);
    expect(firstA.listFilesPage).toHaveBeenCalledOnce();
  });

  it('routes catalog opens through the saved extension preference and reports a missing association', async () => {
    const applicationId = 'OpenWith.DocumentEditor';
    setPreferences({ fileOpenPreferences: { docx: { mode: 'application', applicationId } } });
    const actOnFile = vi.fn(
      async (
        _path: string,
        generation: number,
        _action: VaultFileAction,
        _applicationId?: string,
      ): Promise<VaultFileActionResult> => ({ generation, status: 'noAssociation' }),
    );
    const vault: VaultCatalogBridge = {
      identity: async () => ({ id: 'catalog-vault-action', name: 'Test vault' }),
      listFilesPage: async () =>
        page(55, [
          entry('Media/Manual.DOCX'),
          entry('Media/Artwork.PSD'),
          entry('Media/Preview.pdf'),
          entry('Media/Folder', 'folder'),
        ]),
      actOnFile,
    };
    const view = mount();
    mounts.push(view);
    await view.render(vault);

    expect(view.container.querySelectorAll('[data-testid="vault-catalog-open-file"]')).toHaveLength(3);
    expect(view.container.querySelectorAll('[data-testid="vault-catalog-reveal-file"]')).toHaveLength(2);
    expect(
      view.container.querySelector(
        '[data-file-path="Media/Preview.pdf"] [data-testid="vault-catalog-open-file"]',
      ),
    ).not.toBeNull();

    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="vault-catalog-open-file"]')!.click();
      await Promise.resolve();
    });
    expect(actOnFile).toHaveBeenCalledWith('Media/Manual.DOCX', 55, 'open', applicationId);
    expect(
      view.container
        .querySelector('[data-testid="vault-catalog-file-action-status"]')
        ?.getAttribute('data-action-status'),
    ).toBe('noAssociation');
  });

  it('reports a saved application as unavailable when the native route cannot find it', async () => {
    const applicationId = 'OpenWith.MissingWriter';
    setPreferences({ fileOpenPreferences: { docx: { mode: 'application', applicationId } } });
    const actOnFile = vi.fn(
      async (
        _path: string,
        generation: number,
        _action: VaultFileAction,
        _applicationId?: string,
      ): Promise<VaultFileActionResult> => ({ generation, status: 'unavailable' }),
    );
    const vault: VaultCatalogBridge = {
      identity: async () => ({ id: 'catalog-vault-app-unavailable', name: 'Test vault' }),
      listFilesPage: async () => page(59, [entry('Media/Manual.DOCX')]),
      actOnFile,
    };
    const view = mount();
    mounts.push(view);
    await view.render(vault);

    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="vault-catalog-open-file"]')!.click();
      await Promise.resolve();
    });

    expect(actOnFile).toHaveBeenCalledWith('Media/Manual.DOCX', 59, 'open', applicationId);
    expect(
      view.container
        .querySelector('[data-testid="vault-catalog-file-action-status"]')
        ?.getAttribute('data-action-status'),
    ).toBe('unavailable');
    expect(
      view.container.querySelector('[data-testid="vault-catalog-file-action-status"]')?.textContent,
    ).toContain(t('settings.general.fileOpening.openUnavailable'));
    expect(getPreferences().fileOpenPreferences.docx).toEqual({ mode: 'application', applicationId });
  });

  it('rejects an internal catalog open when the selected extension has no integrated viewer', async () => {
    setPreferences({ fileOpenPreferences: { docx: { mode: 'internal' } } });
    const actOnFile = vi.fn(async (_path: string, generation: number) => ({
      generation,
      status: 'opened' as const,
    }));
    const vault: VaultCatalogBridge = {
      identity: async () => ({ id: 'catalog-vault-internal', name: 'Test vault' }),
      listFilesPage: async () => page(58, [entry('Media/Manual.DOCX')]),
      actOnFile,
    };
    const view = mount();
    mounts.push(view);
    await view.render(vault);

    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="vault-catalog-open-file"]')!.click();
      await Promise.resolve();
    });

    expect(actOnFile).not.toHaveBeenCalled();
    expect(
      view.container
        .querySelector('[data-testid="vault-catalog-file-action-status"]')
        ?.getAttribute('data-action-status'),
    ).toBe('unavailable');
    expect(
      view.container.querySelector('[data-testid="vault-catalog-file-action-status"]')?.textContent,
    ).toContain(t('vaultCatalog.actionUnavailable'));
  });

  it('opens an internal image as its own tab while keeping the catalog file outside note storage', async () => {
    setPreferences({ fileOpenPreferences: { png: { mode: 'internal' } } });
    const actOnFile = vi.fn(async (_path: string, generation: number) => ({
      generation,
      status: 'opened' as const,
    }));
    const vault: VaultCatalogBridge = {
      identity: async () => ({ id: 'catalog-image-vault', name: 'Image vault' }),
      listFilesPage: async () => page(61, [entry(' Photo.png')]),
      actOnFile,
    };
    const tabsBefore = getTabs().tabs.length;
    const storedFilesBefore = await session!.listVaultFiles();
    const view = mount();
    mounts.push(view);
    await view.render(vault);

    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="vault-catalog-open-file"]')!.click();
      await Promise.resolve();
    });

    const tabs = getTabs();
    const activeTab = tabs.tabs.find((tab) => tab.id === tabs.active);
    expect(tabs.tabs).toHaveLength(tabsBefore + 1);
    expect(parseRoute(activeTab?.hash ?? '')).toEqual({
      name: 'image',
      path: ' Photo.png',
      vaultId: 'catalog-image-vault',
    });
    expect(actOnFile).not.toHaveBeenCalled();
    expect(await session!.listVaultFiles()).toEqual(storedFilesBefore);
  });

  it('drags only safe internal catalog resources with a vault and generation token', async () => {
    const vault: VaultCatalogBridge = {
      identity: async () => ({ id: 'catalog-drag-vault', name: 'Drag vault' }),
      listFilesPage: async () =>
        page(90, [
          entry('Media/Photo.png'),
          entry('Manuals/Guide.pdf'),
          entry('Docs/Report.docx'),
          entry('Folders/Archive', 'folder'),
        ]),
    };
    const view = mount();
    mounts.push(view);
    await view.render(vault);

    const rows = [...view.container.querySelectorAll<HTMLElement>('[data-testid="vault-catalog-entry"]')];
    expect(rows.map((row) => row.hasAttribute('draggable'))).toEqual([false, false, false, false]);
    const handles = rows.map((row) =>
      row.querySelector<HTMLButtonElement>('[data-testid="vault-catalog-drag-handle"]'),
    );
    expect(handles.map((handle) => handle?.getAttribute('draggable') === 'true')).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(rows[0]!.querySelector('.vault-catalog-entry-name')?.textContent).toBe('Photo.png');
    const transferData = new Map<string, string>();
    const transfer = {
      effectAllowed: 'none',
      dropEffect: 'none',
      get types() {
        return [...transferData.keys()];
      },
      getData: (type: string) => transferData.get(type) ?? '',
      setData: (type: string, value: string) => transferData.set(type, value),
    } as unknown as DataTransfer;
    const dragStart = new Event('dragstart', { bubbles: true, cancelable: true });
    Object.defineProperty(dragStart, 'dataTransfer', { value: transfer });
    await act(async () => {
      handles[0]!.dispatchEvent(dragStart);
    });

    const token = transfer.getData(CATALOG_FILE_DRAG_TYPE);
    expect(transfer.effectAllowed).toBe('copyMove');
    expect(catalogFileForDragToken(token)).toEqual({
      vaultId: 'catalog-drag-vault',
      generation: 90,
      path: 'Media/Photo.png',
      viewer: 'image',
      size: 1,
      modified: null,
    });
    const dragEnd = new Event('dragend', { bubbles: true });
    Object.defineProperty(dragEnd, 'dataTransfer', { value: transfer });
    await act(async () => {
      handles[0]!.dispatchEvent(dragEnd);
    });
    expect(catalogFileForDragToken(token)).toBeNull();
  });

  it('opens an internal PDF as its own tab without changing the saved extension preference or note storage', async () => {
    setPreferences({ fileOpenPreferences: { pdf: { mode: 'internal' } } });
    const actOnFile = vi.fn(async (_path: string, generation: number) => ({
      generation,
      status: 'opened' as const,
    }));
    const vault: VaultCatalogBridge = {
      identity: async () => ({ id: 'catalog-pdf-vault', name: 'PDF vault' }),
      listFilesPage: async () => page(64, [entry('Manuals/Review.pdf')]),
      actOnFile,
    };
    const tabsBefore = getTabs().tabs.length;
    const sourceTabId = getTabs().active;
    const storedFilesBefore = await session!.listVaultFiles();
    const view = mount();
    mounts.push(view);
    await view.render(vault);

    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="vault-catalog-open-file"]')!.click();
      await Promise.resolve();
    });

    const tabs = getTabs();
    const activeTab = tabs.tabs.find((tab) => tab.id === tabs.active);
    expect(tabs.tabs).toHaveLength(tabsBefore + 1);
    expect(parseRoute(activeTab?.hash ?? '')).toEqual({
      name: 'pdf',
      path: 'Manuals/Review.pdf',
      vaultId: 'catalog-pdf-vault',
      originTabId: sourceTabId,
    });
    expect(getPreferences().fileOpenPreferences.pdf).toEqual({ mode: 'internal' });
    expect(actOnFile).not.toHaveBeenCalled();
    expect(await session!.listVaultFiles()).toEqual(storedFilesBefore);
  });

  it('opens internal audio and video in media tabs without reading or changing note storage', async () => {
    setPreferences({ fileOpenPreferences: { webm: { mode: 'internal' }, wav: { mode: 'internal' } } });
    const actOnFile = vi.fn(async (_path: string, generation: number) => ({
      generation,
      status: 'opened' as const,
    }));
    const vault: VaultCatalogBridge = {
      identity: async () => ({ id: 'catalog-media-vault', name: 'Media vault' }),
      listFilesPage: async () => page(67, [entry('Media/Review.webm'), entry('Media/Voice.WAV')]),
      actOnFile,
    };
    const tabsBefore = getTabs().tabs.length;
    const sourceTabId = getTabs().active;
    const { closeTab } = await import('../tabs');
    const storedFilesBefore = await session!.listVaultFiles();
    const view = mount();
    mounts.push(view);
    await view.render(vault);

    const rows = [...view.container.querySelectorAll<HTMLElement>('[data-testid="vault-catalog-entry"]')];
    for (const [index, expectedPath] of ['Media/Review.webm', 'Media/Voice.WAV'].entries()) {
      await act(async () => {
        rows
          .find((row) => row.dataset.filePath === expectedPath)!
          .querySelector<HTMLButtonElement>('[data-testid="vault-catalog-open-file"]')!
          .click();
        await Promise.resolve();
      });
      const tabs = getTabs();
      const activeTab = tabs.tabs.find((tab) => tab.id === tabs.active);
      expect(activeTab).toBeDefined();
      expect(parseRoute(activeTab?.hash ?? '')).toMatchObject({
        name: 'media',
        path: expectedPath,
        vaultId: 'catalog-media-vault',
        originTabId: sourceTabId,
      });
      if (index === 0 && activeTab) {
        await act(async () => closeTab(activeTab.id));
      }
    }

    expect(getTabs().tabs.length).toBe(tabsBefore + 1);
    expect(actOnFile).not.toHaveBeenCalled();
    expect(getPreferences().fileOpenPreferences).toMatchObject({
      webm: { mode: 'internal' },
      wav: { mode: 'internal' },
    });
    expect(await session!.listVaultFiles()).toEqual(storedFilesBefore);
  });

  it('keeps PDF system opening routed through the selected file action', async () => {
    setPreferences({ fileOpenPreferences: { pdf: { mode: 'system' } } });
    const actOnFile = vi.fn(async (_path: string, generation: number) => ({
      generation,
      status: 'opened' as const,
    }));
    const vault: VaultCatalogBridge = {
      identity: async () => ({ id: 'catalog-pdf-system', name: 'PDF vault' }),
      listFilesPage: async () => page(65, [entry('Manuals/System.pdf')]),
      actOnFile,
    };
    const tabsBefore = getTabs().tabs.length;
    const view = mount();
    mounts.push(view);
    await view.render(vault);

    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="vault-catalog-open-file"]')!.click();
      await Promise.resolve();
    });

    expect(actOnFile).toHaveBeenCalledWith('Manuals/System.pdf', 65, 'open', undefined);
    expect(getTabs().tabs).toHaveLength(tabsBefore);
    expect(getPreferences().fileOpenPreferences.pdf).toEqual({ mode: 'system' });
  });

  it('shows an invalid image path in the catalog instead of silently navigating home', async () => {
    setPreferences({ fileOpenPreferences: { png: { mode: 'internal' } } });
    const path = `Media/${'x'.repeat(4096)}.png`;
    const vault: VaultCatalogBridge = {
      identity: async () => ({ id: 'catalog-image-too-long', name: 'Image vault' }),
      listFilesPage: async () => page(63, [entry(path)]),
      actOnFile: vi.fn(async (_path: string, generation: number) => ({
        generation,
        status: 'opened' as const,
      })),
    };
    const tabsBefore = getTabs();
    const activeBefore = tabsBefore.tabs.find((tab) => tab.id === tabsBefore.active)?.hash;
    const view = mount();
    mounts.push(view);
    await view.render(vault);

    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="vault-catalog-open-file"]')!.click();
      await Promise.resolve();
    });

    const status = view.container.querySelector('[data-testid="vault-catalog-file-action-status"]');
    expect(status?.getAttribute('data-action-status')).toBe('invalidResource');
    expect(status?.textContent).toContain(t('vaultCatalog.invalidImagePath'));
    expect(getTabs().tabs).toHaveLength(tabsBefore.tabs.length);
    expect(getTabs().tabs.find((tab) => tab.id === getTabs().active)?.hash).toBe(activeBefore);
    expect(vault.actOnFile).not.toHaveBeenCalled();
  });

  it('preserves a saved application route for images instead of forcing the internal viewer', async () => {
    const applicationId = 'OpenWith.ImageEditor';
    setPreferences({ fileOpenPreferences: { png: { mode: 'application', applicationId } } });
    const actOnFile = vi.fn(async (_path: string, generation: number) => ({
      generation,
      status: 'opened' as const,
    }));
    const vault: VaultCatalogBridge = {
      identity: async () => ({ id: 'catalog-image-app', name: 'Image vault' }),
      listFilesPage: async () => page(62, [entry('Media/Photo.png')]),
      actOnFile,
    };
    const tabsBefore = getTabs().tabs.length;
    const view = mount();
    mounts.push(view);
    await view.render(vault);

    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="vault-catalog-open-file"]')!.click();
      await Promise.resolve();
    });

    expect(actOnFile).toHaveBeenCalledWith('Media/Photo.png', 62, 'open', applicationId);
    expect(getTabs().tabs).toHaveLength(tabsBefore);
    expect(getPreferences().fileOpenPreferences.png).toEqual({ mode: 'application', applicationId });
  });

  it('keeps session-unavailable feedback for a system open route', async () => {
    setPreferences({ fileOpenPreferences: { docx: { mode: 'system' } } });
    const vault: VaultCatalogBridge = {
      identity: async () => ({ id: 'catalog-vault-system-unavailable', name: 'Test vault' }),
      listFilesPage: async () => page(60, [entry('Media/Manual.DOCX')]),
      actOnFile: async (_path, generation) => ({ generation, status: 'unavailable' }),
    };
    const view = mount();
    mounts.push(view);
    await view.render(vault);

    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="vault-catalog-open-file"]')!.click();
      await Promise.resolve();
    });

    expect(
      view.container.querySelector('[data-testid="vault-catalog-file-action-status"]')?.textContent,
    ).toContain(t('vaultCatalog.actionUnavailable'));
  });

  it('refreshes the active identity after a stale file action', async () => {
    let pageAttempt = 0;
    const identity = vi.fn(async () => ({ id: 'catalog-vault-stale', name: 'Test vault' }));
    const vault: VaultCatalogBridge = {
      identity,
      listFilesPage: async () => {
        pageAttempt += 1;
        return page(pageAttempt === 1 ? 56 : 57, [entry(pageAttempt === 1 ? 'Old.psd' : 'Current.psd')]);
      },
      actOnFile: async (_path, generation) => ({ generation: generation + 1, status: 'stale' }),
    };
    const view = mount();
    mounts.push(view);
    await view.render(vault);

    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="vault-catalog-open-file"]')!.click();
      await Promise.resolve();
    });
    expect(
      view.container
        .querySelector('[data-testid="vault-catalog-file-action-status"]')
        ?.getAttribute('data-action-status'),
    ).toBe('stale');

    await act(async () => {
      view.container
        .querySelector<HTMLButtonElement>('[data-testid="vault-catalog-refresh-file-action"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(identity).toHaveBeenCalledTimes(2);
    expect(
      view.container.querySelector('[data-testid="vault-catalog-entry"]')?.getAttribute('data-file-path'),
    ).toBe('Current.psd');
  });
});
