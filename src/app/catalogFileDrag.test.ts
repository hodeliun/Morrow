import { describe, expect, it, vi } from 'vitest';
import {
  beginCatalogFileDrag,
  catalogFileForDragToken,
  catalogFileGenerationIsCurrent,
  catalogFileIsListedAtGeneration,
  endCatalogFileDrag,
} from './catalogFileDrag';

describe('catalog file pane drags', () => {
  it('resolves only an active catalog drag token and releases it at drag end', () => {
    const file = {
      vaultId: 'vault-a',
      generation: 12,
      path: 'Media/Photo.png',
      viewer: 'image' as const,
    };
    const token = beginCatalogFileDrag(file);

    expect(catalogFileForDragToken(token)).toEqual(file);
    endCatalogFileDrag(token);
    expect(catalogFileForDragToken(token)).toBeNull();
  });

  it('binds a catalog drag to its vault identity and generation', () => {
    const file = {
      vaultId: 'vault-a',
      generation: 12,
      path: 'Manuals/Guide.pdf',
      viewer: 'pdf' as const,
    };

    expect(catalogFileGenerationIsCurrent(file, 'vault-a', 12)).toBe(true);
    expect(catalogFileGenerationIsCurrent(file, 'vault-b', 12)).toBe(false);
    expect(catalogFileGenerationIsCurrent(file, 'vault-a', 13)).toBe(false);
    expect(catalogFileGenerationIsCurrent(file, 'vault-a', null)).toBe(false);
  });

  it('checks the exact listed file and metadata across pages without reading its contents', async () => {
    const file = {
      vaultId: 'vault-a',
      generation: 12,
      path: 'Manuals/Guide.pdf',
      viewer: 'pdf' as const,
      size: 2048,
      modified: 99,
    };
    const listFilesPage = vi.fn()
      .mockResolvedValueOnce({
        generation: 12,
        status: 'ready',
        entries: [],
        nextCursor: 'next',
        error: null,
      })
      .mockResolvedValueOnce({
        generation: 12,
        status: 'ready',
        entries: [{ name: 'Guide.pdf', path: file.path, kind: 'file', size: 2048, modified: 99 }],
        nextCursor: null,
        error: null,
      });

    await expect(catalogFileIsListedAtGeneration(file, listFilesPage)).resolves.toBe(true);
    expect(listFilesPage).toHaveBeenNthCalledWith(1, 'Manuals', null, 200);
    expect(listFilesPage).toHaveBeenNthCalledWith(2, 'Manuals', 'next', 200);
  });

  it('rejects a missing, changed, or stale catalog listing before placement', async () => {
    const file = {
      vaultId: 'vault-a',
      generation: 12,
      path: 'Manuals/Guide.pdf',
      viewer: 'pdf' as const,
      size: 2048,
      modified: 99,
    };
    const page = {
      generation: 12,
      status: 'ready' as const,
      entries: [{ name: 'Guide.pdf', path: file.path, kind: 'file' as const, size: 1024, modified: 99 }],
      nextCursor: null,
      error: null,
    };

    await expect(catalogFileIsListedAtGeneration(file, async () => page)).resolves.toBe(false);
    await expect(
      catalogFileIsListedAtGeneration(file, async () => ({ ...page, generation: 13 })),
    ).resolves.toBe(false);
    await expect(
      catalogFileIsListedAtGeneration(file, async () => ({ ...page, entries: [] })),
    ).resolves.toBe(false);
  });
});
