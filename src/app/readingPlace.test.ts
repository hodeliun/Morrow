// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PageId } from '../core/model';
import type { WorkspaceSession } from '../storage/session';

const KEY = 'morrow.readingPlaces.v2';
const LEGACY_KEY = 'morrow.readingPlaces';

function session(location: string | null, ids: PageId[] = []): WorkspaceSession {
  const pages = Object.fromEntries(ids.map((id) => [id, {}]));
  return { location, getState: () => ({ pages }) } as unknown as WorkspaceSession;
}

async function modules() {
  vi.resetModules();
  const readingPlaces = await import('./readingPlace');
  const workspace = await import('./workspace');
  return { readingPlaces, workspace };
}

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('reading place profile storage', () => {
  it('loads published v2 entries by exact location and page ID, including the side fallback key', async () => {
    const id = 'same-page';
    const sideId = `${id}@side`;
    const first = { scroll: 111, from: 12, to: 12 };
    const second = { scroll: 222, from: 20, to: 22 };
    const side = { scroll: 333, from: 30, to: 30 };
    const differentlyCased = { scroll: 444, from: 40, to: 40 };
    const legacy = JSON.stringify({ 'legacy-only': { scroll: 555, from: 50, to: 50 } });
    window.localStorage.setItem(LEGACY_KEY, legacy);
    window.localStorage.setItem(
      KEY,
      JSON.stringify({
        version: 2,
        entries: [
          [JSON.stringify(['/vault/a', id]), first],
          [JSON.stringify(['/vault/b', id]), second],
          [JSON.stringify(['/vault/a', sideId]), side],
          [JSON.stringify(['/Vault/a', id]), differentlyCased],
          [JSON.stringify(['', 'unscoped-page']), { scroll: 777, from: 70, to: 71 }],
        ],
      }),
    );
    const { readingPlaces, workspace } = await modules();

    workspace.setSession(session('/vault/a', [id]));
    expect(readingPlaces.readingPlace(id)).toEqual(first);
    expect(readingPlaces.readingPlace(id, { side: true })).toEqual(first);
    expect(readingPlaces.readingPlace(sideId)).toBeNull();
    readingPlaces.rememberPlace(id, { scroll: 999 }, { side: true });
    readingPlaces.flushPlaces();
    expect(readingPlaces.readingPlace(id, { side: true })?.scroll).toBe(999);
    const updatedEntries = JSON.parse(window.localStorage.getItem(KEY) ?? 'null').entries;
    expect(updatedEntries).toContainEqual([
      JSON.stringify(['/vault/a', id]),
      { scroll: 999, from: 12, to: 12 },
    ]);
    expect(updatedEntries).toContainEqual([
      JSON.stringify(['/vault/a', sideId]),
      side,
    ]);
    expect(readingPlaces.readingPlace('unscoped-page' as PageId)).toBeNull();
    expect(readingPlaces.readingPlace('legacy-only' as PageId)).toBeNull();
    expect(window.localStorage.getItem(LEGACY_KEY)).toBe(legacy);
    workspace.setSession(session('/vault/b', [id]));
    expect(readingPlaces.readingPlace(id)).toEqual(second);
    expect(readingPlaces.readingPlace(id, { side: true })).toEqual(second);
    expect(readingPlaces.readingPlace(sideId)).toBeNull();
    workspace.setSession(session('/Vault/a', [id]));
    expect(readingPlaces.readingPlace(id)).toEqual(differentlyCased);
    workspace.setSession(session(null, ['unscoped-page']));
    expect(readingPlaces.readingPlace('unscoped-page' as PageId)).toBeNull();
  });

  it('keeps a real page ID ending in @side distinct from a legacy side alias', async () => {
    const canonical = { scroll: 111, from: 12, to: 12 };
    const realSideSuffix = { scroll: 444, from: 40, to: 41 };
    window.localStorage.setItem(
      KEY,
      JSON.stringify({
        version: 2,
        entries: [
          [JSON.stringify(['/vault/a', 'note']), canonical],
          [JSON.stringify(['/vault/a', 'note@side']), realSideSuffix],
        ],
      }),
    );
    const { readingPlaces, workspace } = await modules();
    workspace.setSession(session('/vault/a', ['note', 'note@side']));

    expect(readingPlaces.readingPlace('note' as PageId, { side: true })).toEqual(canonical);
    expect(readingPlaces.readingPlace('note@side' as PageId)).toEqual(realSideSuffix);
  });

  it('does not consult v1 side aliases once the v2 store exists', async () => {
    const legacy = JSON.stringify({ 'note@side': { scroll: 188, from: 17, to: 19 } });
    window.localStorage.setItem(LEGACY_KEY, legacy);
    window.localStorage.setItem(
      KEY,
      JSON.stringify({
        version: 2,
        entries: [[JSON.stringify(['/vault/a', 'note']), { scroll: 88, from: 7, to: 9 }]],
      }),
    );
    const { readingPlaces, workspace } = await modules();
    workspace.setSession(session('/vault/a', ['note']));

    expect(readingPlaces.readingPlace('note' as PageId, { side: true })?.scroll).toBe(88);
    expect(window.localStorage.getItem(LEGACY_KEY)).toBe(legacy);
  });

  it('migrates v1 once to the first trusted vault and keeps the legacy bytes', async () => {
    const legacy = JSON.stringify({ note: { scroll: 88, from: 7, to: 9 } });
    window.localStorage.setItem(LEGACY_KEY, legacy);
    const { readingPlaces, workspace } = await modules();

    workspace.setSession(session(null));
    expect(readingPlaces.readingPlace('note' as PageId)).toBeNull();
    expect(window.localStorage.getItem(KEY)).toBeNull();

    workspace.setSession(session('/vault/first', ['note']));
    expect(readingPlaces.readingPlace('note' as PageId)).toEqual({ scroll: 88, from: 7, to: 9 });
    expect(window.localStorage.getItem(LEGACY_KEY)).toBe(legacy);
    const saved = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as {
      version: number;
      entries: unknown[];
    };
    expect(saved.version).toBe(2);
    expect(saved.entries).toContainEqual([
      JSON.stringify(['/vault/first', 'note']),
      { scroll: 88, from: 7, to: 9 },
    ]);

    workspace.setSession(session('/vault/second'));
    expect(readingPlaces.readingPlace('note' as PageId)).toBeNull();
    expect(window.localStorage.getItem(LEGACY_KEY)).toBe(legacy);
  });

  it('keeps v1 side aliases volatile while storing one canonical place per vault', async () => {
    const legacy = JSON.stringify({
      note: { scroll: 88, from: 7, to: 9 },
      'note@side': { scroll: 188, from: 17, to: 19 },
    });
    window.localStorage.setItem(LEGACY_KEY, legacy);
    const { readingPlaces, workspace } = await modules();

    workspace.setSession(session('/vault/first', ['note']));
    expect(readingPlaces.readingPlace('note' as PageId)?.scroll).toBe(88);
    expect(readingPlaces.readingPlace('note' as PageId, { side: true })?.scroll).toBe(88);
    expect(window.localStorage.getItem(LEGACY_KEY)).toBe(legacy);
    const firstStore = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as {
      entries: unknown[];
    };
    expect(firstStore.entries).toContainEqual([
      JSON.stringify(['/vault/first', 'note']),
      { scroll: 88, from: 7, to: 9 },
    ]);
    expect(firstStore.entries).not.toContainEqual([
      JSON.stringify(['/vault/first', 'note@side']),
      { scroll: 188, from: 17, to: 19 },
    ]);

    workspace.setSession(session('/vault/second', ['note']));
    expect(readingPlaces.readingPlace('note' as PageId)).toBeNull();
    expect(readingPlaces.readingPlace('note' as PageId, { side: true })).toBeNull();
    readingPlaces.rememberPlace('note' as PageId, { scroll: 299, from: 22, to: 23 });
    expect(readingPlaces.readingPlace('note' as PageId, { side: true })?.scroll).toBe(299);
    readingPlaces.flushPlaces();
    const secondStore = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as { entries: unknown[] };
    expect(secondStore.entries).toContainEqual([
      JSON.stringify(['/vault/second', 'note']),
      { scroll: 299, from: 22, to: 23 },
    ]);
    expect(window.localStorage.getItem(LEGACY_KEY)).toBe(legacy);
  });

  it('uses an old side alias only as fallback, then stores side-only updates canonically', async () => {
    const legacy = '{"note@side":{"scroll":188,"from":17,"to":19}}';
    window.localStorage.setItem(LEGACY_KEY, legacy);
    const firstLoad = await modules();
    firstLoad.workspace.setSession(session('/vault/a', ['note']));

    expect(firstLoad.readingPlaces.readingPlace('note' as PageId)).toBeNull();
    expect(firstLoad.readingPlaces.readingPlace('note' as PageId, { side: true })).toEqual({
      scroll: 188,
      from: 17,
      to: 19,
    });
    firstLoad.readingPlaces.rememberPlace('note' as PageId, { scroll: 211 }, { side: true });
    firstLoad.readingPlaces.flushPlaces();

    const canonical = { scroll: 211, from: 17, to: 19 };
    expect(firstLoad.readingPlaces.readingPlace('note' as PageId, { side: true })).toEqual(canonical);
    const migrated = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as {
      entries: Array<[string, unknown]>;
    };
    expect(migrated.entries).toContainEqual([JSON.stringify(['/vault/a', 'note']), canonical]);
    expect(migrated.entries).not.toContainEqual([JSON.stringify(['/vault/a', 'note@side']), expect.anything()]);
    expect(window.localStorage.getItem(LEGACY_KEY)).toBe(legacy);

    const reloaded = await modules();
    reloaded.workspace.setSession(session('/vault/a', ['note']));
    expect(reloaded.readingPlaces.readingPlace('note' as PageId, { side: true })).toEqual(canonical);
    expect(window.localStorage.getItem(LEGACY_KEY)).toBe(legacy);
  });

  it('persists a side-only canonical place across an A-to-B-to-A app reload', async () => {
    const firstLoad = await modules();
    firstLoad.workspace.setSession(session('/vault/a', ['same-page']));
    firstLoad.readingPlaces.rememberPlace('same-page' as PageId, { scroll: 74, from: 8, to: 9 }, { side: true });
    firstLoad.readingPlaces.flushPlaces();

    const afterA = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as {
      entries: Array<[string, unknown]>;
    };
    expect(afterA.entries).toContainEqual([
      JSON.stringify(['/vault/a', 'same-page']),
      { scroll: 74, from: 8, to: 9 },
    ]);
    expect(afterA.entries.some(([key]) => key === JSON.stringify(['/vault/a', 'same-page@side']))).toBe(false);

    const secondLoad = await modules();
    secondLoad.workspace.setSession(session('/vault/b', ['same-page']));
    expect(secondLoad.readingPlaces.readingPlace('same-page' as PageId, { side: true })).toBeNull();
    secondLoad.readingPlaces.rememberPlace('same-page' as PageId, { scroll: 27, from: 5, to: 6 }, { side: true });
    secondLoad.readingPlaces.flushPlaces();
    const afterB = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as {
      entries: Array<[string, unknown]>;
    };
    expect(afterB.entries.map(([key]) => key).sort()).toEqual(
      [JSON.stringify(['/vault/a', 'same-page']), JSON.stringify(['/vault/b', 'same-page'])].sort(),
    );

    const thirdLoad = await modules();
    thirdLoad.workspace.setSession(session('/vault/a', ['same-page']));
    expect(thirdLoad.readingPlaces.readingPlace('same-page' as PageId)).toEqual({ scroll: 74, from: 8, to: 9 });
    expect(thirdLoad.readingPlaces.readingPlace('same-page' as PageId, { side: true })).toEqual({
      scroll: 74,
      from: 8,
      to: 9,
    });
    expect(thirdLoad.readingPlaces.readingPlace('same-page@side' as PageId)).toBeNull();
  });

  it('flushes pending positions before setSession changes the active vault', async () => {
    const { readingPlaces, workspace } = await modules();
    workspace.setSession(session('/vault/a'));
    readingPlaces.rememberPlace('pending' as PageId, { scroll: 41, from: 4, to: 4 });

    workspace.setSession(session('/vault/b'));

    const saved = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as {
      entries: unknown[];
    };
    expect(saved.entries).toContainEqual([
      JSON.stringify(['/vault/a', 'pending']),
      { scroll: 41, from: 4, to: 4 },
    ]);
    expect(readingPlaces.readingPlace('pending' as PageId)).toBeNull();
  });

  it('starts with the selected profile data when a vault is reopened in a separate profile', async () => {
    window.localStorage.setItem(
      KEY,
      JSON.stringify({
        version: 2,
        entries: [[JSON.stringify(['/vault/a', 'profile-page']), { scroll: 37, from: 3, to: 4 }]],
      }),
    );
    const firstProfile = await modules();
    firstProfile.workspace.setSession(session('/vault/a', ['profile-page']));
    expect(firstProfile.readingPlaces.readingPlace('profile-page' as PageId)?.scroll).toBe(37);

    window.localStorage.clear();
    const secondProfile = await modules();
    secondProfile.workspace.setSession(session('/vault/a', ['profile-page']));
    expect(secondProfile.readingPlaces.readingPlace('profile-page' as PageId)).toBeNull();
  });

  it('keeps sessions without a reliable location in separate in-memory scopes', async () => {
    const { readingPlaces, workspace } = await modules();
    const first = session(null);
    const second = session(null);
    workspace.setSession(first);
    readingPlaces.rememberPlace('shared-id' as PageId, { scroll: 15, from: 2, to: 3 });
    readingPlaces.flushPlaces();
    expect(window.localStorage.getItem(KEY)).toBeNull();

    workspace.setSession(second);
    expect(readingPlaces.readingPlace('shared-id' as PageId)).toBeNull();
    readingPlaces.rememberPlace('shared-id' as PageId, { scroll: 27, from: 5, to: 6 });
    workspace.setSession(first);
    expect(readingPlaces.readingPlace('shared-id' as PageId)?.scroll).toBe(15);
    workspace.setSession(second);
    expect(readingPlaces.readingPlace('shared-id' as PageId)?.scroll).toBe(27);
  });

  it.each([
    ['future version', JSON.stringify({ version: 3, entries: [] })],
    ['malformed JSON', '{broken'],
    ['malformed v2 key', JSON.stringify({ version: 2, entries: [['not-a-page-key', { scroll: 1, from: 1, to: 1 }]] })],
  ])('preserves %s bytes and isolates memory fallback by vault', async (_label, protectedText) => {
    window.localStorage.setItem(KEY, protectedText);
    const { readingPlaces, workspace } = await modules();
    workspace.setSession(session('/vault/a'));
    expect(readingPlaces.readingPlace('same' as PageId)).toBeNull();
    readingPlaces.rememberPlace('same' as PageId, { scroll: 51, from: 8, to: 9 });
    readingPlaces.flushPlaces();
    expect(window.localStorage.getItem(KEY)).toBe(protectedText);

    workspace.setSession(session('/vault/b'));
    expect(readingPlaces.readingPlace('same' as PageId)).toBeNull();
    workspace.setSession(session('/vault/a'));
    expect(readingPlaces.readingPlace('same' as PageId)?.scroll).toBe(51);
    expect(window.localStorage.getItem(KEY)).toBe(protectedText);
  });

  it('preserves the exact v1 and v2 bytes when a protected v2 store blocks migration', async () => {
    const protectedV2 = '{\n  "version": 3,\n  "entries": []\n}\n';
    const legacyV1 = ' { "note": { "scroll": 61, "from": 10, "to": 11 } }  \n';
    window.localStorage.setItem(KEY, protectedV2);
    window.localStorage.setItem(LEGACY_KEY, legacyV1);
    const { readingPlaces, workspace } = await modules();
    workspace.setSession(session('/vault/a', ['note']));
    readingPlaces.rememberPlace('note' as PageId, { scroll: 73, from: 12, to: 13 }, { side: true });
    readingPlaces.flushPlaces();

    expect(window.localStorage.getItem(KEY)).toBe(protectedV2);
    expect(window.localStorage.getItem(LEGACY_KEY)).toBe(legacyV1);
    expect(readingPlaces.readingPlace('note' as PageId, { side: true })).toEqual({
      scroll: 73,
      from: 12,
      to: 13,
    });
  });

  it('keeps positions usable and isolated when local storage is unavailable', async () => {
    const storage = window.localStorage;
    const getItem = vi.spyOn(storage, 'getItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    try {
      const { readingPlaces, workspace } = await modules();
      workspace.setSession(session('/vault/a'));
      readingPlaces.rememberPlace('same' as PageId, { scroll: 61, from: 10, to: 11 });
      readingPlaces.flushPlaces();
      expect(readingPlaces.readingPlace('same' as PageId)?.scroll).toBe(61);

      workspace.setSession(session('/vault/b'));
      expect(readingPlaces.readingPlace('same' as PageId)).toBeNull();
    } finally {
      getItem.mockRestore();
    }
  });

  it('rejects invalid cursor bounds and caps the durable page count', async () => {
    const { readingPlaces, workspace } = await modules();
    workspace.setSession(session('/vault/a'));
    readingPlaces.rememberPlace('negative-scroll' as PageId, { scroll: -1 });
    readingPlaces.rememberPlace('unsafe-cursor' as PageId, { from: Number.MAX_SAFE_INTEGER + 1 });
    readingPlaces.flushPlaces();
    let saved = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as { entries: unknown[] };
    expect(saved.entries).toEqual([]);

    vi.resetModules();
    const freshReadingPlaces = await import('./readingPlace');
    const freshWorkspace = await import('./workspace');
    const entries = Array.from({ length: 301 }, (_, index) => [
      JSON.stringify(['/vault/a', `page-${index}`]),
      { scroll: index, from: index, to: index },
    ]);
    window.localStorage.setItem(KEY, JSON.stringify({ version: 2, entries }));
    freshWorkspace.setSession(session('/vault/a'));
    freshReadingPlaces.rememberPlace('page-new' as PageId, { scroll: 400, from: 40, to: 41 });
    freshReadingPlaces.flushPlaces();
    saved = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as { entries: unknown[] };
    expect(saved.entries).toHaveLength(300);
    expect(saved.entries).not.toContainEqual([
      JSON.stringify(['/vault/a', 'page-1']),
      { scroll: 1, from: 1, to: 1 },
    ]);
    expect(saved.entries).toContainEqual([
      JSON.stringify(['/vault/a', 'page-new']),
      { scroll: 400, from: 40, to: 41 },
    ]);
  });

  it('isolates duplicate page instances and transfers the single durable owner on cleanup', async () => {
    window.localStorage.setItem(
      KEY,
      JSON.stringify({
        version: 2,
        entries: [[JSON.stringify(['/vault/a', 'same-page']), { scroll: 38, from: 4, to: 6 }]],
      }),
    );
    const { readingPlaces, workspace } = await modules();
    workspace.setSession(session('/vault/a', ['same-page' as PageId]));
    const owner = {
      instance: { sessionGeneration: 4, instanceId: 'tab-owner', paneId: 'main' },
    };
    const survivor = {
      instance: { sessionGeneration: 4, instanceId: 'tab-survivor', paneId: 'side' },
    };

    expect(readingPlaces.readingPlace('same-page' as PageId, owner)).toEqual({
      scroll: 38,
      from: 4,
      to: 6,
    });
    expect(readingPlaces.readingPlace('same-page' as PageId, survivor)).toBeNull();
    readingPlaces.rememberPlace('same-page' as PageId, { scroll: 112, from: 8, to: 9 }, owner);
    readingPlaces.rememberPlace('same-page' as PageId, { scroll: 227, from: 14, to: 15 }, survivor);
    readingPlaces.flushPlaces();

    let saved = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as { entries: unknown[] };
    expect(saved.entries).toEqual([
      [JSON.stringify(['/vault/a', 'same-page']), { scroll: 112, from: 8, to: 9 }],
    ]);
    readingPlaces.clearReadingPlaceInstances(['tab-owner']);

    expect(readingPlaces.readingPlace('same-page' as PageId, owner)).toBeNull();
    expect(readingPlaces.readingPlace('same-page' as PageId, survivor)?.scroll).toBe(227);
    readingPlaces.rememberPlace('same-page' as PageId, { scroll: 231 }, survivor);
    readingPlaces.flushPlaces();

    saved = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as { entries: unknown[] };
    expect(saved.entries).toEqual([
      [JSON.stringify(['/vault/a', 'same-page']), { scroll: 231, from: 14, to: 15 }],
    ]);
    expect(window.localStorage.getItem(LEGACY_KEY)).toBeNull();
  });

  it('keeps canonical memory aligned with instance-owner writes in durable and memory-only scopes', async () => {
    const { readingPlaces, workspace } = await modules();
    workspace.setSession(session('/vault/a', ['durable-page' as PageId]));
    readingPlaces.rememberPlace('durable-page' as PageId, { scroll: 100, from: 10, to: 11 });
    readingPlaces.flushPlaces();
    const durableOwner = {
      instance: { sessionGeneration: 7, instanceId: 'durable-tab', paneId: 'main' },
    };
    expect(readingPlaces.readingPlace('durable-page' as PageId, durableOwner)?.scroll).toBe(100);
    readingPlaces.rememberPlace('durable-page' as PageId, { scroll: 200 }, durableOwner);
    readingPlaces.flushPlaces();

    expect(readingPlaces.readingPlace('durable-page' as PageId)?.scroll).toBe(200);
    let saved = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as {
      entries: Array<[string, { scroll: number }]>;
    };
    expect(saved.entries).toEqual([
      [JSON.stringify(['/vault/a', 'durable-page']), expect.objectContaining({ scroll: 200 })],
    ]);

    const memoryOnly = await modules();
    memoryOnly.workspace.setSession(session(null, ['memory-page' as PageId]));
    memoryOnly.readingPlaces.rememberPlace('memory-page' as PageId, { scroll: 300 });
    const memoryOwner = {
      instance: { sessionGeneration: 8, instanceId: 'memory-tab', paneId: 'main' },
    };
    expect(memoryOnly.readingPlaces.readingPlace('memory-page' as PageId, memoryOwner)?.scroll).toBe(300);
    memoryOnly.readingPlaces.rememberPlace('memory-page' as PageId, { scroll: 400 }, memoryOwner);

    expect(memoryOnly.readingPlaces.readingPlace('memory-page' as PageId)?.scroll).toBe(400);
    saved = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as typeof saved;
    expect(saved.entries).toEqual([
      [JSON.stringify(['/vault/a', 'durable-page']), expect.objectContaining({ scroll: 200 })],
    ]);
  });
});
