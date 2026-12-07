import { describe, expect, it, vi } from 'vitest';
import type { VaultFileMetadata, VaultFilePage } from './desktop';
import {
  createVaultCatalogModel,
  VAULT_CATALOG_FILTERS_KEY,
  type VaultCatalogStorage,
} from './vaultCatalogModel';
import { createVaultFilePageSession, type VaultFilePageRequest } from './vaultCatalogBridge';

function entry(path: string, kind: VaultFileMetadata['kind'] = 'file'): VaultFileMetadata {
  return {
    name: path.slice(path.lastIndexOf('/') + 1),
    path,
    kind,
    size: 1,
    modified: null,
  };
}

function page(
  generation: number,
  entries: VaultFileMetadata[],
  nextCursor: string | null = null,
  status: VaultFilePage['status'] = 'ready',
  error: string | null = null,
): VaultFilePage {
  return { generation, status, entries, nextCursor, error };
}

function memoryStorage(): VaultCatalogStorage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('vault catalog model', () => {
  it('keeps search, type, and folder filters separate by stable vault identity', () => {
    const storage = memoryStorage();
    const model = createVaultCatalogModel(
      { listFilesPage: vi.fn(async () => page(1, [])) },
      { storage: () => storage },
    );

    model.activateVault('vault-a1');
    model.setFilters({ search: 'Relatório', type: '.PDF', folder: 'Projetos/2026' });
    model.activateVault('vault-b1');
    expect(model.getState().filters).toEqual({ search: '', type: null, folder: '' });
    model.setFilters({ search: 'foto', type: 'png', folder: 'Imagens' });

    model.activateVault('vault-a1');
    expect(model.getState().filters).toEqual({
      search: 'Relatório',
      type: 'pdf',
      folder: 'Projetos/2026',
    });
    expect(storage.values.has(`${VAULT_CATALOG_FILTERS_KEY}.vault-a1`)).toBe(true);
    expect(storage.values.has(`${VAULT_CATALOG_FILTERS_KEY}.vault-b1`)).toBe(true);
  });

  it('uses the bridge cursor and collects 200 + 5 entries without repeats', async () => {
    const requests: Array<{ directory: string; cursor: string | null; limit: number }> = [];
    const returnedCounts: number[] = [];
    const files = Array.from({ length: 205 }, (_, index) => entry(`Media/Item-${index}.pdf`));
    const model = createVaultCatalogModel(
      {
        listFilesPage: async (directory, cursor, limit) => {
          requests.push({ directory, cursor, limit });
          const entries = cursor === null ? files.slice(0, 200) : files.slice(200);
          returnedCounts.push(entries.length);
          return cursor === null ? page(77, entries, 'cursor-after-200') : page(77, entries);
        },
      },
      { storage: () => null },
    );

    model.activateVault('vault-a1');
    model.setFilters({ search: 'media', type: '.PDF', folder: 'Media' });
    const first = await model.loadNextPage();
    expect(first.entries.map((item) => item.path)).toHaveLength(200);
    expect(first.cursor).toBe('cursor-after-200');
    expect(first.hasMore).toBe(true);

    const last = await model.loadNextPage();
    expect(requests).toEqual([
      { directory: 'Media', cursor: null, limit: 200 },
      { directory: 'Media', cursor: 'cursor-after-200', limit: 200 },
    ]);
    expect(last.entries.map((item) => item.path)).toHaveLength(205);
    expect(new Set(last.entries.map((item) => item.path)).size).toBe(205);
    expect(last.entries.map((item) => item.path)).toEqual(
      expect.arrayContaining(['Media/Item-0.pdf', 'Media/Item-200.pdf', 'Media/Item-204.pdf']),
    );
    expect(last.status).toBe('ready');
    expect(last.cursor).toBeNull();
    expect(last.hasMore).toBe(false);
    expect(files).toHaveLength(205);
    expect(returnedCounts).toEqual([200, 5]);
  });

  it('filters by a case-folded name and extension in the selected folder', async () => {
    const requestedDirectories: string[] = [];
    const model = createVaultCatalogModel(
      {
        listFilesPage: async (directory) => {
          requestedDirectories.push(directory);
          return page(18, [
            entry('Notas/Relatório.pdf'),
            entry('Notas/Relatório.png'),
            entry('Notas/Resumo.pdf'),
          ]);
        },
      },
      { storage: () => null },
    );

    model.activateVault('vault-a1');
    model.setFilters({ search: 'relatorio', type: 'pdf', folder: 'Notas' });
    const result = await model.loadNextPage();

    expect(requestedDirectories).toEqual(['Notas']);
    expect(result.entries.map((item) => item.path)).toEqual(['Notas/Relatório.pdf']);
  });

  it('distinguishes an empty folder from filters with no matches and keeps raw entries for filter options', async () => {
    const entries = [
      entry('Media/Manual.pdf'),
      entry('Media/Photo.png'),
      entry('Media/Reports', 'folder'),
    ];
    const model = createVaultCatalogModel(
      { listFilesPage: async () => page(19, entries) },
      { storage: () => null },
    );

    model.activateVault('vault-a1');
    const loaded = await model.loadNextPage();
    const filtered = model.setFilters({ search: 'no-such-entry' });

    expect(loaded.status).toBe('ready');
    expect(filtered).toMatchObject({ status: 'ready', entries: [], availableEntries: entries, hasMore: false });

    const empty = createVaultCatalogModel(
      { listFilesPage: async () => page(20, [], null, 'empty') },
      { storage: () => null },
    );
    empty.activateVault('vault-b1');
    expect(await empty.loadNextPage()).toMatchObject({ status: 'empty', entries: [], availableEntries: [] });
  });

  it('keeps local filters, loaded pages, cursor, and in-flight work when switching views', async () => {
    const firstPage = deferred<VaultFilePage>();
    const requests: Array<{ directory: string; cursor: string | null }> = [];
    const model = createVaultCatalogModel(
      {
        listFilesPage: async (directory, cursor) => {
          requests.push({ directory, cursor });
          if (cursor === null) return firstPage.promise;
          return page(23, [
            entry('Docs/Manual cover.pdf'),
            entry('Docs/Photo.png'),
            entry('Docs/Manual notes.pdf'),
          ]);
        },
      },
      { storage: () => null },
    );

    model.activateVault('vault-a1');
    model.setFilters({ folder: 'Docs' });
    const firstRequest = model.loadNextPage();
    model.setFilters({ search: 'manual', type: 'pdf' });
    firstPage.resolve(page(23, [entry('Docs/Manual.pdf'), entry('Docs/Notes.png')], 'cursor-after-two'));
    const first = await firstRequest;

    expect(first.entries.map((item) => item.path)).toEqual(['Docs/Manual.pdf']);
    expect(first.cursor).toBe('cursor-after-two');
    expect(first.hasMore).toBe(true);
    expect(requests).toEqual([{ directory: 'Docs', cursor: null }]);

    const complete = await model.loadNextPage();
    expect(complete.entries.map((item) => item.path)).toEqual([
      'Docs/Manual.pdf',
      'Docs/Manual cover.pdf',
      'Docs/Manual notes.pdf',
    ]);
    expect(complete.cursor).toBeNull();
    expect(requests).toEqual([
      { directory: 'Docs', cursor: null },
      { directory: 'Docs', cursor: 'cursor-after-two' },
    ]);

    const allEntries = model.setFilters({ search: '', type: null });
    expect(allEntries.entries.map((item) => item.path)).toHaveLength(5);
    expect(allEntries.hasMore).toBe(false);
    expect(requests).toHaveLength(2);
  });

  it('discards delayed A pages after an A→B→A transition through the generation bridge', async () => {
    const firstPage = deferred<VaultFilePage>();
    const requests: VaultFilePageRequest[] = [];
    const bridge = createVaultFilePageSession((request) => {
      requests.push(request);
      return requests.length === 1
        ? firstPage.promise
        : Promise.resolve(page(request.generation, [entry('current-a.bin')]));
    });
    const model = createVaultCatalogModel(bridge, { storage: () => null });

    const firstOpen = bridge.beginTransition();
    bridge.acceptTransition(firstOpen, { generation: 40, sessionGeneration: 40 });
    model.activateVault('vault-a1');
    const delayed = model.loadNextPage();

    const secondOpen = bridge.beginTransition();
    bridge.acceptTransition(secondOpen, { generation: 41, sessionGeneration: 41 });
    model.activateVault('vault-b1');
    const thirdOpen = bridge.beginTransition();
    bridge.acceptTransition(thirdOpen, { generation: 42, sessionGeneration: 42 });
    model.activateVault('vault-a1');
    const current = await model.loadNextPage();

    firstPage.resolve(page(40, [entry('old-a.bin')]));
    await delayed;

    expect(requests.map((request) => request.generation)).toEqual([40, 42]);
    expect(current.entries.map((item) => item.path)).toEqual(['current-a.bin']);
    expect(model.getState().entries.map((item) => item.path)).toEqual(['current-a.bin']);
  });

  it('shows a recoverable page error, retries the same cursor, and exposes empty results', async () => {
    let attempt = 0;
    const requests: Array<string | null> = [];
    const model = createVaultCatalogModel(
      {
        listFilesPage: async (_directory, cursor) => {
          requests.push(cursor);
          attempt += 1;
          return attempt === 1
            ? page(5, [], null, 'ioError', 'Temporary read failure.')
            : page(5, [], null, 'empty');
        },
      },
      { storage: () => null },
    );

    model.activateVault('vault-a1');
    const failed = await model.loadNextPage();
    expect(failed).toMatchObject({ status: 'error', error: 'Temporary read failure.', hasMore: true });

    const recovered = await model.retry();
    expect(recovered).toMatchObject({
      status: 'empty',
      entries: [],
      cursor: null,
      error: null,
      hasMore: false,
    });
    expect(requests).toEqual([null, null]);
  });

  it('retains loaded entries when a later page fails and retries that cursor', async () => {
    let attempt = 0;
    const requests: Array<string | null> = [];
    const model = createVaultCatalogModel(
      {
        listFilesPage: async (_directory, cursor) => {
          requests.push(cursor);
          attempt += 1;
          if (attempt === 1) return page(12, [entry('Media/first.pdf')], 'cursor-after-first');
          if (attempt === 2) return page(12, [], null, 'ioError', 'Temporary read failure.');
          return page(12, [entry('Media/second.pdf')]);
        },
      },
      { storage: () => null },
    );

    model.activateVault('vault-a1');
    await model.loadNextPage();
    const failed = await model.loadNextPage();
    expect(failed).toMatchObject({
      status: 'error',
      cursor: 'cursor-after-first',
      entries: [entry('Media/first.pdf')],
      hasMore: true,
    });

    const recovered = await model.retry();
    expect(recovered.entries.map((item) => item.path)).toEqual(['Media/first.pdf', 'Media/second.pdf']);
    expect(requests).toEqual([null, 'cursor-after-first', 'cursor-after-first']);
  });

  it('does not rewrite truncated stored filters when writes are available', () => {
    const raw = '{"search":"broken"';
    const storage: VaultCatalogStorage = {
      getItem: () => raw,
      setItem: vi.fn(),
    };
    const model = createVaultCatalogModel(
      { listFilesPage: vi.fn(async () => page(9, [])) },
      { storage: () => storage },
    );

    model.activateVault('vault-a1');
    model.setFilters({ search: 'contrato', type: 'pdf' });

    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.getItem(VAULT_CATALOG_FILTERS_KEY + '.vault-a1')).toBe(raw);
    expect(model.getState().filters).toMatchObject({ search: 'contrato', type: 'pdf' });
  });

  it('keeps filters in memory and avoids writes when reads are blocked but writes would work', () => {
    const setItem = vi.fn();
    const storage: VaultCatalogStorage = {
      getItem: () => {
        throw new Error('Storage reads are blocked.');
      },
      setItem,
    };
    const model = createVaultCatalogModel(
      { listFilesPage: vi.fn(async () => page(9, [])) },
      { storage: () => storage },
    );

    model.activateVault('vault-a1');
    model.setFilters({ search: 'contrato', type: 'pdf' });
    model.activateVault('vault-b1');
    model.activateVault('vault-a1');

    expect(model.getState().filters).toMatchObject({ search: 'contrato', type: 'pdf' });
    expect(setItem).not.toHaveBeenCalled();
  });
});
