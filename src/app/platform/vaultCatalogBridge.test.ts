import { describe, expect, it, vi } from 'vitest';
import type { VaultFileActionResult, VaultFilePage } from './desktop';
import {
  createVaultFilePageSession,
  usesLegacyMobileSystemOpen,
  type VaultFileActionRequest,
  type VaultFilePageRequest,
} from './vaultCatalogBridge';

describe('mobile system file opening bridge', () => {
  it('keeps Android system opens on the existing command and routes other actions through the catalog', () => {
    expect(usesLegacyMobileSystemOpen('android', 'open')).toBe(true);
    expect(usesLegacyMobileSystemOpen('android', 'open', 'OpenWith.Writer')).toBe(false);
    expect(usesLegacyMobileSystemOpen('android', 'reveal')).toBe(false);
    expect(usesLegacyMobileSystemOpen('win32', 'open')).toBe(false);
  });
});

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
  it('keeps image reads bound to the authorized generation and discards stale bytes', async () => {
    const delayedRead = deferred<{ status: 'ready'; data: Uint8Array | null }>();
    const requests: Array<{ path: string; generation: number }> = [];
    const session = createVaultFilePageSession(
      (request) => Promise.resolve(page(request.generation, 'unused')),
      undefined,
      (request) => {
        requests.push(request);
        return delayedRead.promise;
      },
    );
    const firstOpen = session.beginTransition();
    session.acceptTransition(firstOpen, { generation: 39, sessionGeneration: 39 });
    const delayed = session.readImageAtGeneration('Media/Photo.png', 39);

    const secondOpen = session.beginTransition();
    session.acceptTransition(secondOpen, { generation: 40, sessionGeneration: 40 });
    delayedRead.resolve({ status: 'ready', data: new Uint8Array([1, 2, 3]) });

    await expect(delayed).resolves.toEqual({ generation: 40, status: 'stale', data: null });
    await expect(session.readImageAtGeneration('Media/manual.pdf', 40)).resolves.toEqual({
      generation: 40,
      status: 'invalidResource',
      data: null,
    });
    await expect(session.readImageAtGeneration('../outside.png', 40)).resolves.toMatchObject({
      status: 'invalidResource',
      data: null,
    });
    expect(requests).toEqual([{ path: 'Media/Photo.png', generation: 39 }]);
  });

  it('keeps PDF reads bound to the authorized generation and rejects same-path bytes after a vault switch', async () => {
    const delayedRead = deferred<{ status: 'ready'; data: Uint8Array | null }>();
    const requests: Array<{ path: string; generation: number }> = [];
    const session = createVaultFilePageSession(
      (request) => Promise.resolve(page(request.generation, 'unused')),
      undefined,
      undefined,
      (request) => {
        requests.push(request);
        return delayedRead.promise;
      },
    );
    const firstOpen = session.beginTransition();
    session.acceptTransition(firstOpen, { generation: 39, sessionGeneration: 39 });
    const delayed = session.readPdfAtGeneration('Media/Official.pdf', 39);

    const secondOpen = session.beginTransition();
    session.acceptTransition(secondOpen, { generation: 40, sessionGeneration: 40 });
    delayedRead.resolve({ status: 'ready', data: new Uint8Array([1, 2, 3]) });

    await expect(delayed).resolves.toEqual({ generation: 40, status: 'stale', data: null });
    await expect(session.readPdfAtGeneration('Media/Photo.png', 40)).resolves.toEqual({
      generation: 40,
      status: 'invalidResource',
      data: null,
    });
    await expect(session.readPdfAtGeneration('../outside.pdf', 40)).resolves.toMatchObject({
      status: 'invalidResource',
      data: null,
    });
    expect(requests).toEqual([{ path: 'Media/Official.pdf', generation: 39 }]);
  });

  it('preserves exact catalog PDF paths through the limited reader seam', async () => {
    const requests: Array<{ path: string; generation: number }> = [];
    const session = createVaultFilePageSession(
      (request) => Promise.resolve(page(request.generation, 'unused')),
      undefined,
      undefined,
      async (request) => {
        requests.push(request);
        return { status: 'ready', data: new Uint8Array([1]) };
      },
    );
    const open = session.beginTransition();
    session.acceptTransition(open, { generation: 39, sessionGeneration: 39 });
    const exactPath = ' Manuals/Official Report.PDF';

    await expect(session.readPdfAtGeneration(exactPath, 39)).resolves.toMatchObject({ status: 'ready' });
    expect(requests).toEqual([{ path: exactPath, generation: 39 }]);
  });

  it('passes exact catalog image paths longer than cell paths through the authorized bridge', async () => {
    const requests: Array<{ path: string; generation: number }> = [];
    const session = createVaultFilePageSession(
      (request) => Promise.resolve(page(request.generation, 'unused')),
      undefined,
      async (request) => {
        requests.push(request);
        return { status: 'ready', data: new Uint8Array([1]) };
      },
    );
    const open = session.beginTransition();
    session.acceptTransition(open, { generation: 39, sessionGeneration: 39 });
    const exactPath = ' Photo.png';
    const longPath = `${'x'.repeat(600)}.png`;

    await expect(session.readImageAtGeneration(exactPath, 39)).resolves.toMatchObject({ status: 'ready' });
    await expect(session.readImageAtGeneration(longPath, 39)).resolves.toMatchObject({ status: 'ready' });
    expect(requests).toEqual([
      { path: exactPath, generation: 39 },
      { path: longPath, generation: 39 },
    ]);
  });

  it('notifies image resources when the current vault generation changes', () => {
    const session = createVaultFilePageSession((request) =>
      Promise.resolve(page(request.generation, 'unused')),
    );
    const changed = vi.fn();
    session.subscribeGeneration(changed);
    const firstOpen = session.beginTransition();
    session.acceptTransition(firstOpen, { generation: 45, sessionGeneration: 45 });
    const secondOpen = session.beginTransition();
    session.acceptTransition(secondOpen, { generation: 46, sessionGeneration: 46 });

    expect(changed).toHaveBeenCalledTimes(3);
    expect(session.currentGeneration()).toBe(46);
  });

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

  it('binds file actions to the current generation and discards a delayed A→B→A action', async () => {
    const delayedAction = deferred<VaultFileActionResult>();
    const actionRequests: VaultFileActionRequest[] = [];
    const session = createVaultFilePageSession(
      (request) => Promise.resolve(page(request.generation, 'unused')),
      (request) => {
        actionRequests.push(request);
        return actionRequests.length === 1
          ? delayedAction.promise
          : Promise.resolve({ generation: request.generation, status: 'revealed' });
      },
    );

    const firstOpen = session.beginTransition();
    session.acceptTransition(firstOpen, { generation: 61, sessionGeneration: 61 });
    const delayed = session.actOnFile('Manual.docx', 61, 'open');
    expect(actionRequests).toEqual([{ path: 'Manual.docx', generation: 61, action: 'open' }]);

    const secondOpen = session.beginTransition();
    session.acceptTransition(secondOpen, { generation: 62, sessionGeneration: 62 });
    const thirdOpen = session.beginTransition();
    session.acceptTransition(thirdOpen, { generation: 63, sessionGeneration: 63 });

    delayedAction.resolve({ generation: 61, status: 'opened' });
    await expect(delayed).resolves.toEqual({ generation: 63, status: 'stale' });
    await expect(session.actOnFile('Artwork.psd', 63, 'reveal')).resolves.toEqual({
      generation: 63,
      status: 'revealed',
    });
    await expect(session.actOnFile('Manual.docx', 61, 'open')).resolves.toEqual({
      generation: 63,
      status: 'stale',
    });
    expect(actionRequests).toEqual([
      { path: 'Manual.docx', generation: 61, action: 'open' },
      { path: 'Artwork.psd', generation: 63, action: 'reveal' },
    ]);
  });

  it('reports file actions unavailable when the active session has no action command', async () => {
    const session = createVaultFilePageSession((request) =>
      Promise.resolve(page(request.generation, 'unused')),
    );
    const open = session.beginTransition();
    session.acceptTransition(open, { generation: 71, sessionGeneration: 71 });

    await expect(session.actOnFile('Manual.docx', 71, 'open')).resolves.toEqual({
      generation: 71,
      status: 'unavailable',
    });
  });

  it('opens with the generation captured before asynchronous file resolution', async () => {
    const actionRequests: VaultFileActionRequest[] = [];
    const session = createVaultFilePageSession(
      (request) => Promise.resolve(page(request.generation, 'unused')),
      (request) => {
        actionRequests.push(request);
        return Promise.resolve({ generation: request.generation, status: 'opened' });
      },
    );
    const open = session.beginTransition();
    session.acceptTransition(open, { generation: 81, sessionGeneration: 81 });
    const capturedGeneration = session.currentGeneration();

    await expect(
      session.openFileAtGeneration('Manual.docx', capturedGeneration, 'C:\\Apps\\Writer.exe'),
    ).resolves.toEqual({ generation: 81, status: 'opened' });
    expect(actionRequests).toEqual([
      {
        path: 'Manual.docx',
        generation: 81,
        action: 'open',
        applicationId: 'C:\\Apps\\Writer.exe',
      },
    ]);

    const switched = session.beginTransition();
    session.acceptTransition(switched, { generation: 82, sessionGeneration: 82 });
    await expect(
      session.openFileAtGeneration('Manual.docx', capturedGeneration, 'C:\\Apps\\Writer.exe'),
    ).resolves.toEqual({ generation: 82, status: 'stale' });
    expect(actionRequests).toHaveLength(1);
  });
});
