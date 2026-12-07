import { describe, expect, it } from 'vitest';
import type { VaultFilePage } from './desktop';
import { createVaultFilePageSession, type VaultFilePageRequest } from './vaultCatalogBridge';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function page(generation: number, name: string): VaultFilePage {
  return {
    generation,
    status: 'ready',
    entries: [{ name, path: name, kind: 'file', size: 1, modified: null }],
    nextCursor: null,
    error: null,
  };
}

describe('vault metadata page session', () => {
  it('discards a delayed page after switching A→B→A', async () => {
    const firstPage = deferred<VaultFilePage>();
    const requests: VaultFilePageRequest[] = [];
    const session = createVaultFilePageSession((request) => {
      requests.push(request);
      return requests.length === 1
        ? firstPage.promise
        : Promise.resolve(page(request.generation, 'current-a.bin'));
    });

    const firstOpen = session.beginTransition();
    session.acceptTransition(firstOpen, { generation: 40, sessionGeneration: 40 });
    const delayed = session.listFilesPage('');
    expect(requests[0]?.generation).toBe(40);

    const secondOpen = session.beginTransition();
    session.acceptTransition(secondOpen, { generation: 41, sessionGeneration: 41 });
    const thirdOpen = session.beginTransition();
    session.acceptTransition(thirdOpen, { generation: 42, sessionGeneration: 42 });

    firstPage.resolve(page(40, 'old-a.bin'));
    await expect(delayed).resolves.toMatchObject({ status: 'stale', entries: [], nextCursor: null });

    await expect(session.listFilesPage('')).resolves.toMatchObject({
      generation: 42,
      status: 'ready',
      entries: [{ name: 'current-a.bin' }],
    });
    expect(requests.map((request) => request.generation)).toEqual([40, 42]);
  });

  it('does not restore an older session when open responses arrive out of order', async () => {
    const requests: VaultFilePageRequest[] = [];
    const session = createVaultFilePageSession((request) => {
      requests.push(request);
      return Promise.resolve(page(request.generation, 'active.bin'));
    });

    const olderOpen = session.beginTransition();
    const newerOpen = session.beginTransition();
    session.acceptTransition(newerOpen, { generation: 52, sessionGeneration: 52 });
    session.acceptTransition(olderOpen, { generation: 51, sessionGeneration: 51 });

    await session.listFilesPage('');
    expect(requests[0]?.generation).toBe(52);
  });
});
