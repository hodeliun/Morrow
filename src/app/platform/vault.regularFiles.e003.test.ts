import { describe, expect, it, vi } from 'vitest';
import type { DesktopVaultApi, VaultFilePage } from './desktop';
import { desktopVaultBridge } from './vault';

function page(entries: VaultFilePage['entries'], generation = 17): VaultFilePage {
  return { generation, status: entries.length ? 'ready' : 'empty', entries, nextCursor: null, error: null };
}

describe('regular vault-file metadata probe (#426)', () => {
  it('accepts only exact regular-file metadata without reading bytes or resolving aliases', async () => {
    const listFilesPage = vi.fn(async () => page([
      { name: 'good.pdf', path: 'attachments/good.pdf', kind: 'file', size: 12, modified: 10 },
      { name: 'folder', path: 'attachments/folder', kind: 'folder', size: null, modified: null },
      // Native catalog pages omit links and reparse points, so the alias has no entry here.
      { name: 'other.pdf', path: 'attachments/other.pdf', kind: 'file', size: 8, modified: 10 },
    ]));
    const currentGeneration = vi.fn(() => 17);
    const exists = vi.fn(async () => true);
    const readBytes = vi.fn(async () => new Uint8Array([1, 2, 3]));
    const api = { listFilesPage, currentGeneration, exists, readBytes } as unknown as DesktopVaultApi;
    const bridge = desktopVaultBridge(api, '/vault');

    await expect(bridge.listRegularFiles?.([
      'attachments/good.pdf',
      'attachments/folder',
      'attachments/alias.pdf',
      'attachments/other.pdf/../good.pdf',
    ])).resolves.toEqual(['attachments/good.pdf']);
    expect(listFilesPage).toHaveBeenCalledWith('attachments', null, 500);
    expect(exists).not.toHaveBeenCalled();
    expect(readBytes).not.toHaveBeenCalled();
  });

  it('rejects metadata returned across a vault-generation change', async () => {
    let generation = 17;
    const listFilesPage = vi.fn(async () => {
      generation = 18;
      return page([
        { name: 'good.pdf', path: 'attachments/good.pdf', kind: 'file', size: 12, modified: 10 },
      ]);
    });
    const bridge = desktopVaultBridge(
      { listFilesPage, currentGeneration: () => generation } as unknown as DesktopVaultApi,
      '/vault',
    );
    await expect(bridge.listRegularFiles?.(['attachments/good.pdf'])).resolves.toEqual([]);
  });
});
