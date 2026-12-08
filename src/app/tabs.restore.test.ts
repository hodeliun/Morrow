import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageId } from '../core/model';
import type { DesktopBrowserTabsApi } from './platform/desktop';
import { webTabIdFromHash } from './routeIds';

const KEY = 'morrow.tabs';

class MemoryStorage {
  readonly values = new Map<string, string>();
  readonly getItem = vi.fn((key: string) => this.values.get(key) ?? null);
  readonly setItem = vi.fn((key: string, value: string) => this.values.set(key, value));
  readonly removeItem = vi.fn((key: string) => this.values.delete(key));
  readonly clear = vi.fn(() => this.values.clear());
}

let storage: MemoryStorage;
let hashValue: string;
let eventTarget: EventTarget;
let dispatchHashChangesOnAssignment: boolean;
let replacedUrls: string[];

function setHash(value: string, dispatch = true): void {
  const next = value.startsWith('#') ? value : '';
  if (next === hashValue) return;
  hashValue = next;
  if (dispatch) eventTarget.dispatchEvent(new Event('hashchange'));
}

function setupBrowser(hash = ''): void {
  storage = new MemoryStorage();
  hashValue = hash;
  dispatchHashChangesOnAssignment = true;
  replacedUrls = [];
  eventTarget = new EventTarget();
  const location = {} as Location;
  Object.defineProperty(location, 'hash', {
    get: () => hashValue,
    set: (value: string) => setHash(value, dispatchHashChangesOnAssignment),
    configurable: true,
  });
  const windowLike = {
    location,
    localStorage: storage,
    addEventListener: eventTarget.addEventListener.bind(eventTarget),
    removeEventListener: eventTarget.removeEventListener.bind(eventTarget),
    dispatchEvent: eventTarget.dispatchEvent.bind(eventTarget),
  } as unknown as Window;
  vi.stubGlobal('window', windowLike);
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('history', {
    replaceState: (_state: unknown, _unused: string, url: string) => {
      replacedUrls.push(url);
      const hashIndex = url.indexOf('#');
      setHash(hashIndex >= 0 ? url.slice(hashIndex) : '', false);
    },
  });
  vi.stubGlobal(
    'HashChangeEvent',
    class extends Event {
      constructor(type: string) {
        super(type);
      }
    },
  );
}

function legacyFixture() {
  return {
    tabs: [
      {
        id: 'tab-one',
        hash: '#/page/pane-test-alpha',
        back: ['#/page/alpha-before'],
        forward: ['#/page/alpha-after'],
        side: {
          hash: '#/page/pane-test-beta',
          back: ['#/page/beta-before'],
          forward: ['#/page/beta-after'],
        },
      },
      { id: 'tab-two', hash: '#/page/other', back: [], forward: [], side: null },
    ],
    active: 'tab-one',
    pane: 'side',
    closed: ['#/page/closed'],
  };
}

function currentFixture(): string {
  return JSON.stringify({
    schemaVersion: 2,
    paneLayout: {
      version: 1,
      id: 'saved-layout',
      root: {
        kind: 'split',
        id: 'saved-split',
        axis: 'columns',
        ratio: 0.5,
        first: { kind: 'leaf', id: 'first', tabId: 'legacy-one' },
        second: { kind: 'leaf', id: 'second', tabId: 'legacy-one:side' },
      },
      focusedPaneId: 'second',
    },
    tabs: [
      {
        id: 'legacy-one',
        groupId: 'legacy-one',
        target: '#/page/pane-test-alpha',
        back: ['#/page/alpha-before'],
        forward: ['#/page/alpha-after'],
      },
      {
        id: 'legacy-one:side',
        groupId: 'legacy-one',
        target: '#/page/pane-test-beta',
        back: ['#/page/beta-before'],
        forward: ['#/page/beta-after'],
      },
    ],
    closed: ['#/page/closed'],
  });
}

function singlePaneV2Fixture(): string {
  return JSON.stringify({
    schemaVersion: 2,
    paneLayout: {
      version: 1,
      id: 'saved-layout',
      root: { kind: 'leaf', id: 'first', tabId: 'legacy-one' },
      focusedPaneId: 'first',
    },
    tabs: [
      {
        id: 'legacy-one',
        groupId: 'legacy-one',
        target: '#/page/pane-test-alpha',
        back: ['#/page/alpha-before'],
        forward: [],
      },
    ],
    closed: [],
  });
}

function fourPaneFixture(): string {
  return JSON.stringify({
    schemaVersion: 2,
    paneLayout: {
      version: 1,
      id: 'four-layout',
      root: {
        kind: 'split',
        id: 'root',
        axis: 'columns',
        ratio: 0.5,
        first: {
          kind: 'split',
          id: 'left',
          axis: 'rows',
          ratio: 0.5,
          first: { kind: 'leaf', id: 'one', tabId: 'group-one' },
          second: { kind: 'leaf', id: 'two', tabId: 'group-one:side' },
        },
        second: {
          kind: 'split',
          id: 'right',
          axis: 'rows',
          ratio: 0.5,
          first: { kind: 'leaf', id: 'three', tabId: 'group-two' },
          second: { kind: 'leaf', id: 'four', tabId: 'group-two:side' },
        },
      },
      focusedPaneId: 'four',
    },
    tabs: [
      ...['group-one', 'group-one:side', 'group-two', 'group-two:side'].map((id) => ({
        id,
        groupId: id.replace(/:side$/, ''),
        target: `#/page/${id}`,
        back: [],
        forward: [],
      })),
    ],
    closed: [],
  });
}

function emptyPrimaryFourPaneFixture(): string {
  const snapshot = JSON.parse(fourPaneFixture()) as {
    paneLayout: { root: { first: { first: { tabId: string | null } } } };
  };
  snapshot.paneLayout.root.first.first.tabId = null;
  return JSON.stringify(snapshot);
}

function mainAliasCollisionFixture(): string {
  const snapshot = JSON.parse(fourPaneFixture()) as {
    paneLayout: { root: unknown; focusedPaneId: string };
  };
  snapshot.paneLayout.root = {
    kind: 'split',
    id: 'alias-root',
    axis: 'columns',
    ratio: 0.5,
    first: { kind: 'leaf', id: 'main-primary', tabId: 'group-one' },
    second: {
      kind: 'split',
      id: 'alias-right',
      axis: 'rows',
      ratio: 0.5,
      first: { kind: 'leaf', id: 'main', tabId: 'group-two' },
      second: { kind: 'leaf', id: 'last', tabId: 'group-two:side' },
    },
  };
  snapshot.paneLayout.focusedPaneId = 'main';
  return JSON.stringify(snapshot);
}

function ambiguousTwoPaneFixture(): string {
  const snapshot = JSON.parse(currentFixture()) as {
    paneLayout: { root: { second: { tabId: string } } };
    tabs: Array<{ id: string; groupId: string }>;
  };
  snapshot.paneLayout.root.second.tabId = 'legacy-two';
  snapshot.tabs[1]!.id = 'legacy-two';
  snapshot.tabs[1]!.groupId = 'legacy-two';
  return JSON.stringify(snapshot);
}

async function loadTabs() {
  vi.resetModules();
  return import('./tabs');
}

beforeEach(() => {
  vi.resetModules();
  setupBrowser();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('saved two-pane session restore', () => {
  it('restores v0 main hash, side route, histories, focus and closed tabs without startup writes', async () => {
    const raw = JSON.stringify(legacyFixture());
    storage.values.set(KEY, raw);
    const tabs = await loadTabs();

    const state = tabs.getTabs();
    expect(state).toMatchObject({
      active: 'tab-one',
      pane: 'side',
      closed: ['#/page/closed'],
    });
    expect(state.tabs[0]).toMatchObject({
      id: 'tab-one',
      hash: '#/page/pane-test-alpha',
      back: ['#/page/alpha-before'],
      forward: ['#/page/alpha-after'],
      side: {
        hash: '#/page/pane-test-beta',
        back: ['#/page/beta-before'],
        forward: ['#/page/beta-after'],
      },
    });

    const stop = tabs.startTabs();
    expect(window.location.hash).toBe('#/page/pane-test-alpha');
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.values.get(KEY)).toBe(raw);
    stop();
  });

  it('keeps an explicit main deep link over the stored side focus without rewriting startup state', async () => {
    const raw = JSON.stringify(legacyFixture());
    storage.values.set(KEY, raw);
    setHash('#/page/deep-link');
    const tabs = await loadTabs();

    const state = tabs.getTabs();
    expect(state.pane).toBe('side');
    expect(state.tabs[0]).toMatchObject({
      hash: '#/page/deep-link',
      back: ['#/page/alpha-before'],
      forward: ['#/page/alpha-after'],
      side: { hash: '#/page/pane-test-beta', back: ['#/page/beta-before'] },
    });
    const stop = tabs.startTabs();
    expect(window.location.hash).toBe('#/page/deep-link');
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.values.get(KEY)).toBe(raw);
    tabs.showInSide('#/page/beta-next');
    const saved = JSON.parse(storage.values.get(KEY)!) as { tabs: Array<Record<string, unknown>> };
    expect(saved.tabs[0]).toMatchObject({
      hash: '#/page/deep-link',
      back: ['#/page/alpha-before'],
      forward: ['#/page/alpha-after'],
      side: { hash: '#/page/beta-next', back: ['#/page/beta-before', '#/page/pane-test-beta'] },
    });
    stop();
  });

  it('keeps v0 storage in v0 format when a user changes a side route', async () => {
    storage.values.set(KEY, JSON.stringify(legacyFixture()));
    const tabs = await loadTabs();

    tabs.showInSide('#/page/beta-next');

    const written = JSON.parse(storage.values.get(KEY)!) as Record<string, unknown>;
    expect(written).not.toHaveProperty('schemaVersion');
    expect(written).toMatchObject({ active: 'tab-one', pane: 'side' });
    expect((written.tabs as Array<Record<string, unknown>>)[0]).toMatchObject({
      id: 'tab-one',
      hash: '#/page/pane-test-alpha',
      side: { hash: '#/page/beta-next' },
    });

    const writesBeforeReload = storage.setItem.mock.calls.length;
    const reloaded = await loadTabs();
    expect(reloaded.getTabs()).toMatchObject({ active: 'tab-one', pane: 'side' });
    expect(reloaded.getTabs().tabs[0]).toMatchObject({
      id: 'tab-one',
      hash: '#/page/pane-test-alpha',
      side: { hash: '#/page/beta-next', back: ['#/page/beta-before', '#/page/pane-test-beta'] },
    });
    reloaded.startTabs();
    expect(window.location.hash).toBe('#/page/pane-test-alpha');
    expect(storage.setItem).toHaveBeenCalledTimes(writesBeforeReload);
  });

  it('restores and writes a representable v2 main/side pair without changing its IDs or schema', async () => {
    const raw = currentFixture();
    storage.values.set(KEY, raw);
    setHash('#/page/pane-test-alpha');
    const tabs = await loadTabs();

    expect(tabs.getTabs()).toMatchObject({
      active: 'legacy-one',
      pane: 'side',
      tabs: [
        {
          id: 'legacy-one',
          hash: '#/page/pane-test-alpha',
          back: ['#/page/alpha-before'],
          side: {
            hash: '#/page/pane-test-beta',
            back: ['#/page/beta-before'],
          },
        },
      ],
    });
    expect(storage.setItem).not.toHaveBeenCalled();

    tabs.showInSide('#/page/beta-next');

    const { readPaneTabsSnapshot } = await import('./paneLayoutStorage');
    const written = readPaneTabsSnapshot(storage.values.get(KEY)!);
    expect(written.kind).toBe('current');
    if (written.kind !== 'current') throw new Error('Expected a v2 snapshot');
    expect(written.snapshot.layout).toMatchObject({
      id: 'saved-layout',
      focusedPaneId: 'second',
      root: {
        kind: 'split',
        id: 'saved-split',
        axis: 'columns',
        ratio: 0.5,
        first: { id: 'first', tabId: 'legacy-one' },
        second: { id: 'second', tabId: 'legacy-one:side' },
      },
    });
    expect(written.snapshot.layout.tabs.map((tab) => tab.id)).toEqual(['legacy-one', 'legacy-one:side']);
    expect(written.snapshot.layout.tabs[1]).toMatchObject({
      target: '#/page/beta-next',
      back: ['#/page/beta-before', '#/page/pane-test-beta'],
    });
  });

  it('restores, navigates and round trips an existing v2 four-pane tree with its stable pane IDs', async () => {
    const raw = fourPaneFixture();
    storage.values.set(KEY, raw);
    setHash('#/page/group-one');
    const tabs = await loadTabs();

    expect(tabs.getTabs()).toMatchObject({
      layoutMode: true,
      active: 'group-two:side',
      pane: 'four',
      persistenceMode: 'current',
    });
    expect(tabs.routeHashForPane('one')).toBe('#/page/group-one');
    expect(tabs.routeHashForPane('two')).toBe('#/page/group-one:side');
    expect(tabs.routeHashForPane('three')).toBe('#/page/group-two');
    expect(tabs.routeHashForPane('four')).toBe('#/page/group-two:side');
    expect(storage.setItem).not.toHaveBeenCalled();

    tabs.setActivePane('three');
    tabs.showInPane('#/page/third-next', 'three');
    expect(window.location.hash).toBe('#/page/group-one');
    expect(tabs.getTabs().pane).toBe('three');
    expect(tabs.getTabs().tabs.find((tab) => tab.id === 'group-two')?.back).toEqual(['#/page/group-two']);

    const { readPaneTabsSnapshot } = await import('./paneLayoutStorage');
    const written = readPaneTabsSnapshot(storage.values.get(KEY)!);
    expect(written.kind).toBe('current');
    if (written.kind !== 'current') throw new Error('Expected a v2 snapshot');
    expect(written.snapshot.layout).toMatchObject({
      id: 'four-layout',
      focusedPaneId: 'three',
      root: JSON.parse(raw).paneLayout.root,
    });
    expect(written.snapshot.layout.tabs.find((tab) => tab.id === 'group-two')).toMatchObject({
      target: '#/page/third-next',
      back: ['#/page/group-two'],
    });

    const writesBeforeReopen = storage.setItem.mock.calls.length;
    vi.resetModules();
    const reopened = await import('./tabs');
    expect(reopened.getTabs()).toMatchObject({ layoutMode: true, pane: 'three' });
    expect(reopened.routeHashForPane('one')).toBe('#/page/group-one');
    expect(reopened.routeHashForPane('three')).toBe('#/page/third-next');
    expect(storage.setItem).toHaveBeenCalledTimes(writesBeforeReopen);
  });

  it.each(['site', 'pdf'] as const)(
    'restores a mixed four-pane session and keeps the fifth %s instance suspended',
    async (suspendedInstance) => {
      const siteId = '0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1';
      const loopbackAddress = 'http://127.0.0.1:48123/first';
      const noteHash = '#/page/welcome';
      const databaseHash = '#/page/mixed-records';
      const siteHash = `#/web/${siteId}`;
      const { routeHash } = await import('./router');
      const pdfHash = routeHash({
        name: 'pdf',
        path: 'Mixed Records/Research Source.pdf',
        vaultId: 'synthetic-mixed-vault',
        originTabId: 'database-instance',
      });
      const mediaHash = routeHash({
        name: 'media',
        path: 'Mixed Records/Clip.webm',
        vaultId: 'synthetic-mixed-vault',
        originTabId: 'database-instance',
      });
      const raw = JSON.stringify({
        schemaVersion: 2,
        paneLayout: {
          version: 1,
          id: 'mixed-session',
          root: {
            kind: 'split',
            id: 'mixed-root',
            axis: 'columns',
            ratio: 0.5,
            first: {
              kind: 'split',
              id: 'mixed-left',
              axis: 'rows',
              ratio: 0.5,
              first: { kind: 'leaf', id: 'pane-note', tabId: 'note-instance' },
              second: { kind: 'leaf', id: 'pane-database', tabId: 'database-instance' },
            },
            second: {
              kind: 'split',
              id: 'mixed-right',
              axis: 'rows',
              ratio: 0.5,
              first: {
                kind: 'leaf',
                id: suspendedInstance === 'pdf' ? 'pane-site' : 'pane-pdf',
                tabId: suspendedInstance === 'pdf' ? 'site-instance' : 'pdf-instance',
              },
              second: { kind: 'leaf', id: 'pane-media', tabId: 'media-instance' },
            },
          },
          focusedPaneId: 'pane-media',
        },
        tabs: [
          {
            id: 'note-instance',
            groupId: 'note-instance',
            target: noteHash,
            back: ['#/page/older-note'],
            forward: ['#/page/newer-note'],
          },
          {
            id: 'database-instance',
            groupId: 'database-instance',
            target: databaseHash,
            back: ['#/files'],
            forward: ['#/files'],
          },
          {
            id: 'pdf-instance',
            groupId: 'pdf-instance',
            target: pdfHash,
            back: ['#/page/mixed-records'],
            forward: ['#/files'],
          },
          {
            id: 'media-instance',
            groupId: 'media-instance',
            target: mediaHash,
            back: ['#/page/mixed-records'],
            forward: ['#/files'],
          },
          {
            id: 'site-instance',
            groupId: 'site-instance',
            target: siteHash,
            back: [noteHash],
            forward: [],
          },
        ],
        closed: [],
      });
      storage.values.set(KEY, raw);
      storage.values.set(
        'morrow.browser-tabs.v1',
        JSON.stringify({ version: 1, tabs: { [siteId]: loopbackAddress } }),
      );
      setHash(noteHash);

      let tabs = await loadTabs();
      const { visiblePaneLeaves } = await import('./paneLayout');
      const { parseRoute } = await import('./router');
      const initial = tabs.getTabs();
      expect(initial).toMatchObject({ layoutMode: true, active: 'media-instance', pane: 'pane-media' });
      expect(visiblePaneLeaves(initial.layoutTemplate!).map(({ id, tabId }) => ({ id, tabId }))).toEqual([
        { id: 'pane-note', tabId: 'note-instance' },
        { id: 'pane-database', tabId: 'database-instance' },
        {
          id: suspendedInstance === 'pdf' ? 'pane-site' : 'pane-pdf',
          tabId: suspendedInstance === 'pdf' ? 'site-instance' : 'pdf-instance',
        },
        { id: 'pane-media', tabId: 'media-instance' },
      ]);
      expect(initial.layoutTemplate!.tabs).toEqual([
        {
          id: 'note-instance',
          groupId: 'note-instance',
          target: noteHash,
          back: ['#/page/older-note'],
          forward: ['#/page/newer-note'],
        },
        {
          id: 'database-instance',
          groupId: 'database-instance',
          target: databaseHash,
          back: ['#/files'],
          forward: ['#/files'],
        },
        {
          id: 'pdf-instance',
          groupId: 'pdf-instance',
          target: pdfHash,
          back: ['#/page/mixed-records'],
          forward: ['#/files'],
        },
        {
          id: 'media-instance',
          groupId: 'media-instance',
          target: mediaHash,
          back: ['#/page/mixed-records'],
          forward: ['#/files'],
        },
        {
          id: 'site-instance',
          groupId: 'site-instance',
          target: siteHash,
          back: [noteHash],
          forward: [],
        },
      ]);
      expect(parseRoute(pdfHash)).toMatchObject({
        name: 'pdf',
        path: 'Mixed Records/Research Source.pdf',
        vaultId: 'synthetic-mixed-vault',
        originTabId: 'database-instance',
      });
      expect(parseRoute(mediaHash)).toMatchObject({
        name: 'media',
        path: 'Mixed Records/Clip.webm',
        vaultId: 'synthetic-mixed-vault',
        originTabId: 'database-instance',
      });
      expect(parseRoute(noteHash)).toMatchObject({ name: 'page', id: 'welcome' });
      expect(parseRoute(databaseHash)).toMatchObject({ name: 'page', id: 'mixed-records' });
      expect(storage.setItem).not.toHaveBeenCalled();

      let browserState = await import('./browserTabState');
      expect(browserState.getBrowserTabState(siteId)).toMatchObject({
        address: loopbackAddress,
        suspended: true,
      });

      const focusedPane = suspendedInstance === 'pdf' ? 'pane-site' : 'pane-pdf';
      const focusedInstance = suspendedInstance === 'pdf' ? 'site-instance' : 'pdf-instance';
      tabs.setActivePane(focusedPane);
      const persistedFocus = JSON.parse(storage.values.get(KEY)!) as {
        paneLayout: { focusedPaneId: string };
      };
      expect(persistedFocus.paneLayout.focusedPaneId).toBe(focusedPane);
      vi.resetModules();
      tabs = await import('./tabs');
      browserState = await import('./browserTabState');
      expect(tabs.getTabs()).toMatchObject({ layoutMode: true, active: focusedInstance, pane: focusedPane });
      expect(tabs.getTabs().layoutTemplate!.tabs).toEqual(initial.layoutTemplate!.tabs);
      expect(tabs.routeHashForPane('pane-note')).toBe(noteHash);
      expect(tabs.routeHashForPane('pane-database')).toBe(databaseHash);
      expect(tabs.routeHashForPane('pane-pdf')).toBe(suspendedInstance === 'pdf' ? '#/' : pdfHash);
      expect(tabs.routeHashForPane('pane-media')).toBe(mediaHash);
      expect(tabs.routeHashForPane('pane-site')).toBe(suspendedInstance === 'pdf' ? siteHash : '#/');
      expect(window.location.hash).toBe(noteHash);

      const { BrowserTabLifecycle } = await import('./browserTabLifecycle');
      const browserApi = {
        open: vi.fn(async (_id: string, address: string) => ({ url: address })),
        navigate: vi.fn(async (_id: string, address: string) => ({ url: address })),
        show: vi.fn(async (_id: string, _bounds: unknown) => undefined),
        hide: vi.fn(async (_id: string) => undefined),
        back: vi.fn(async (_id: string) => undefined),
        forward: vi.fn(async (_id: string) => undefined),
        reload: vi.fn(async (_id: string) => undefined),
        close: vi.fn(async (_id: string) => undefined),
        onEvent: vi.fn((_listener: unknown) => () => undefined),
    } as unknown as DesktopBrowserTabsApi;
      const lifecycle = new BrowserTabLifecycle();
      const owner = {};
      const initialBounds = { x: 10, y: 20, width: 480, height: 320 };
      await lifecycle.show(browserApi, siteId, owner, loopbackAddress, initialBounds, {
        suspended: browserState.getBrowserTabState(siteId).suspended,
      });
      expect(browserApi.open).not.toHaveBeenCalled();
      expect(browserApi.show).not.toHaveBeenCalled();

      browserState.updateBrowserTabState(siteId, { suspended: false });
      await lifecycle.navigate(browserApi, siteId, owner, loopbackAddress, initialBounds);
      expect(browserApi.open).toHaveBeenCalledWith(siteId, loopbackAddress, initialBounds);
      expect(browserApi.show).toHaveBeenCalledWith(siteId, initialBounds);
      await lifecycle.show(browserApi, siteId, owner, loopbackAddress, initialBounds, { blocked: true });
      expect(browserApi.hide).toHaveBeenCalledWith(siteId);
      const scaledBounds = { x: 20, y: 40, width: 960, height: 640 };
      await lifecycle.show(browserApi, siteId, owner, loopbackAddress, scaledBounds);
      expect(browserApi.show).toHaveBeenLastCalledWith(siteId, scaledBounds);
      await lifecycle.closeAll(browserApi);
    },
  );

  it('uses live pane routes and history when presets suspend and restore instances', async () => {
    storage.values.set(KEY, fourPaneFixture());
    setHash('#/page/group-one');
    let tabs = await loadTabs();

    tabs.showInPane('#/page/beta-live', 'two');
    expect(tabs.getTabs().tabs.find((tab) => tab.id === 'group-one:side')).toMatchObject({
      hash: '#/page/beta-live',
      back: ['#/page/group-one:side'],
    });

    tabs.setPanePreset('single');
    const collapsed = JSON.parse(storage.values.get(KEY)!) as {
      tabs: Array<{ id: string; target: string; back: string[] }>;
    };
    expect(collapsed.tabs.find((tab) => tab.id === 'group-one:side')).toMatchObject({
      target: '#/page/beta-live',
      back: ['#/page/group-one:side'],
    });

    vi.resetModules();
    tabs = await import('./tabs');
    tabs.setPanePreset('two-columns');
    const resumed = tabs.getTabs().layoutTemplate!;
    expect(resumed.tabs.find((tab) => tab.id === 'group-one:side')).toMatchObject({
      target: '#/page/beta-live',
      back: ['#/page/group-one:side'],
    });
  });

  it('creates a persisted instance when a user navigates into an empty pane', async () => {
    const snapshot = JSON.parse(fourPaneFixture()) as {
      paneLayout: { root: { first: { first: { tabId: string | null } } } };
    };
    snapshot.paneLayout.root.first.first.tabId = null;
    storage.values.set(KEY, JSON.stringify(snapshot));
    setHash('#/');
    const tabs = await loadTabs();
    const { visiblePaneLeaves } = await import('./paneLayout');

    tabs.showInPane('#/page/new-empty-pane', 'one');

    const state = tabs.getTabs();
    const leaves = visiblePaneLeaves(state.layoutTemplate!);
    const assigned = leaves.find((leaf) => leaf.id === 'one')?.tabId;
    expect(assigned).toBeTruthy();
    expect(tabs.routeHashForPane('one')).toBe('#/page/new-empty-pane');
    expect(state.tabs.find((tab) => tab.id === assigned)).toMatchObject({
      hash: '#/page/new-empty-pane',
      back: [],
    });
    expect(leaves).toHaveLength(4);
    expect(leaves.filter((leaf) => leaf.tabId === assigned)).toHaveLength(1);
    const stored = JSON.parse(storage.values.get(KEY)!) as { tabs: Array<{ id: string; target: string }> };
    expect(stored.tabs.find((tab) => tab.id === assigned)?.target).toBe('#/page/new-empty-pane');
    expect(storage.setItem).toHaveBeenCalledTimes(1);
  });

  it('moves an existing instance between panes without changing its history', async () => {
    const snapshot = JSON.parse(fourPaneFixture()) as {
      tabs: Array<{ id: string; back: string[]; forward: string[] }>;
    };
    for (const tab of snapshot.tabs) {
      tab.back = [`#/page/${tab.id}-before`];
      tab.forward = [`#/page/${tab.id}-after`];
    }
    storage.values.set(KEY, JSON.stringify(snapshot));
    setHash('#/page/group-one');
    const tabs = await loadTabs();
    const histories = tabs.getTabs().layoutTemplate!.tabs.map((tab) => ({
      id: tab.id,
      back: [...tab.back],
      forward: [...tab.forward],
    }));
    const { visiblePaneLeaves } = await import('./paneLayout');

    expect(tabs.moveTabToPane('group-one', 'three')).toBe(true);

    const state = tabs.getTabs();
    expect(state).toMatchObject({ active: 'group-one', pane: 'three' });
    expect(visiblePaneLeaves(state.layoutTemplate!).map((leaf) => leaf.tabId)).toEqual([
      'group-two',
      'group-one:side',
      'group-one',
      'group-two:side',
    ]);
    expect(
      state.layoutTemplate!.tabs.map((tab) => ({ id: tab.id, back: [...tab.back], forward: [...tab.forward] })),
    ).toEqual(histories);
    expect(tabs.routeHashForPane('one')).toBe('#/page/group-two');
    expect(tabs.routeHashForPane('three')).toBe('#/page/group-one');
    expect(window.location.hash).toBe('#/page/group-two');
    expect(storage.setItem).toHaveBeenCalledTimes(1);
  });

  it('moves a selector choice only into its exact pane while that pane remains empty', async () => {
    storage.values.set(KEY, currentFixture());
    const tabs = await loadTabs();
    tabs.setPanePreset('two-by-two');
    const { visiblePaneLeaves } = await import('./paneLayout');
    const leaves = visiblePaneLeaves(tabs.getTabs().layoutTemplate!);
    const target = leaves.find((leaf) => leaf.tabId === null)!;
    const histories = tabs.getTabs().layoutTemplate!.tabs.map((tab) => ({
      id: tab.id,
      back: [...tab.back],
      forward: [...tab.forward],
    }));
    const writesBeforeMoves = storage.setItem.mock.calls.length;

    expect(tabs.moveTabToEmptyPane('legacy-one', target.id)).toBe(true);
    expect(visiblePaneLeaves(tabs.getTabs().layoutTemplate!).find((leaf) => leaf.id === target.id)?.tabId)
      .toBe('legacy-one');
    expect(tabs.routeHashForPane(target.id)).toBe('#/page/pane-test-alpha');
    expect(tabs.moveTabToEmptyPane('legacy-one:side', target.id)).toBe(false);
    expect(tabs.moveTabToEmptyPane('legacy-one:side', 'missing-target')).toBe(false);
    expect(
      tabs.getTabs().layoutTemplate!.tabs.map((tab) => ({
        id: tab.id,
        back: [...tab.back],
        forward: [...tab.forward],
      })),
    ).toEqual(histories);
    expect(storage.setItem).toHaveBeenCalledTimes(writesBeforeMoves + 1);
  });

  it('splits an existing instance from its own pane without duplicating its history', async () => {
    storage.values.set(KEY, currentFixture());
    const tabs = await loadTabs();
    tabs.setPanePreset('two-columns');
    const { visiblePaneLeaves } = await import('./paneLayout');
    const source = visiblePaneLeaves(tabs.getTabs().layoutTemplate!)[0]!;
    const before = tabs.getTabs().layoutTemplate!.tabs.map((tab) => ({
      id: tab.id,
      back: [...tab.back],
      forward: [...tab.forward],
    }));

    expect(tabs.splitTabToPane('legacy-one', source.id, 'left')).toBe(true);

    const state = tabs.getTabs();
    const leaves = visiblePaneLeaves(state.layoutTemplate!);
    expect(leaves.map((leaf) => leaf.tabId)).toEqual(['legacy-one', null, 'legacy-one:side']);
    expect(tabs.routeHashForPane(source.id)).toBe('#/');
    expect(tabs.routeHashForPane(leaves[0]!.id)).toBe('#/page/pane-test-alpha');
    expect(state.pane).toBe(leaves[0]!.id);
    expect(
      state.layoutTemplate!.tabs.map((tab) => ({ id: tab.id, back: [...tab.back], forward: [...tab.forward] })),
    ).toEqual(before);
  });

  it('opens a new page or catalog resource in an edge split while preserving the original pane', async () => {
    storage.values.set(KEY, currentFixture());
    const tabs = await loadTabs();
    tabs.setPanePreset('two-columns');
    const { visiblePaneLeaves } = await import('./paneLayout');
    const originalLeaves = visiblePaneLeaves(tabs.getTabs().layoutTemplate!).map((leaf) => ({
      id: leaf.id,
      tabId: leaf.tabId,
    }));

    expect(tabs.openRouteInPane('#/page/dropped-note', originalLeaves[0]!.id, 'right')).toBe(true);
    let state = tabs.getTabs();
    let leaves = visiblePaneLeaves(state.layoutTemplate!);
    expect(leaves.map((leaf) => leaf.tabId)).toEqual([
      'legacy-one',
      expect.any(String),
      'legacy-one:side',
    ]);
    expect(tabs.routeHashForPane(leaves[0]!.id)).toBe('#/page/pane-test-alpha');
    expect(tabs.routeHashForPane(leaves[1]!.id)).toBe('#/page/dropped-note');

    storage.values.set(KEY, currentFixture());
    const fileTabs = await loadTabs();
    fileTabs.setPanePreset('two-columns');
    const target = visiblePaneLeaves(fileTabs.getTabs().layoutTemplate!)[0]!;
    const { parseRoute, routeHash } = await import('./router');
    expect(
      fileTabs.openImageResourceTab(
        routeHash({ name: 'image', path: 'Media/Photo.png', vaultId: 'vault-a' }),
        target.id,
        'top',
      ),
    ).toBe('opened');
    state = fileTabs.getTabs();
    leaves = visiblePaneLeaves(state.layoutTemplate!);
    expect(leaves).toHaveLength(3);
    expect(fileTabs.routeHashForPane(target.id)).toBe('#/page/pane-test-alpha');
    expect(parseRoute(fileTabs.routeHashForPane(leaves[0]!.id))).toMatchObject({
      name: 'image',
      path: 'Media/Photo.png',
      vaultId: 'vault-a',
    });
  });

  it('opens a dropped page in an occupied center without replacing its history and can return through an empty pane', async () => {
    const snapshot = JSON.parse(fourPaneFixture()) as {
      paneLayout: { root: { second: { second: { tabId: string | null } } } };
      tabs: Array<{ id: string; back: string[]; forward: string[] }>;
    };
    snapshot.paneLayout.root.second.second.tabId = null;
    const occupant = snapshot.tabs.find((tab) => tab.id === 'group-one')!;
    occupant.back = ['#/page/alpha-before'];
    occupant.forward = ['#/page/alpha-after'];
    storage.values.set(KEY, JSON.stringify(snapshot));
    setHash('#/page/group-one');
    const tabs = await loadTabs();
    const { visiblePaneLeaves } = await import('./paneLayout');
    const before = tabs.getTabs().layoutTemplate!.tabs.find((tab) => tab.id === 'group-one')!;

    expect(tabs.openRouteInPane('#/page/dropped-note', 'one')).toBe(true);

    let state = tabs.getTabs();
    const replacementId = visiblePaneLeaves(state.layoutTemplate!).find((leaf) => leaf.id === 'one')?.tabId;
    expect(replacementId).toBeTruthy();
    expect(replacementId).not.toBe('group-one');
    expect(tabs.routeHashForPane('one')).toBe('#/page/dropped-note');
    expect(state.layoutTemplate!.tabs.find((tab) => tab.id === 'group-one')).toEqual(before);

    expect(tabs.moveTabToEmptyPane('group-one', 'four')).toBe(true);
    state = tabs.getTabs();
    expect(visiblePaneLeaves(state.layoutTemplate!).find((leaf) => leaf.id === 'four')?.tabId).toBe('group-one');
    expect(tabs.routeHashForPane('four')).toBe('#/page/group-one');
    expect(state.layoutTemplate!.tabs.find((tab) => tab.id === 'group-one')).toEqual(before);

    tabs.goBack('four');
    expect(tabs.routeHashForPane('four')).toBe('#/page/alpha-before');
    tabs.goForward('four');
    expect(tabs.routeHashForPane('four')).toBe('#/page/group-one');
    expect(tabs.getTabs().layoutTemplate!.tabs.find((tab) => tab.id === 'group-one')).toMatchObject({
      back: ['#/page/alpha-before'],
      forward: ['#/page/alpha-after'],
    });
  });

  it('splits at an edge into a new pane and rejects a fifth visible leaf', async () => {
    storage.values.set(KEY, currentFixture());
    const tabs = await loadTabs();
    tabs.setPanePreset('two-columns');
    const previousHistory = tabs.getTabs().layoutTemplate!.tabs.find((tab) => tab.id === 'legacy-one:side');
    const { visiblePaneLeaves } = await import('./paneLayout');
    const firstPane = visiblePaneLeaves(tabs.getTabs().layoutTemplate!)[0]!.id;
    const writesBeforeSplit = storage.setItem.mock.calls.length;

    expect(tabs.splitTabToPane('legacy-one:side', firstPane, 'right')).toBe(true);
    const splitState = tabs.getTabs();
    const leaves = visiblePaneLeaves(splitState.layoutTemplate!);
    expect(leaves).toHaveLength(3);
    expect(leaves.map((leaf) => leaf.tabId)).toEqual(['legacy-one', 'legacy-one:side', null]);
    expect(splitState.layoutTemplate!.tabs.find((tab) => tab.id === 'legacy-one:side')).toEqual(previousHistory);
    expect(splitState.pane).toBe(leaves[1]!.id);
    expect(storage.setItem).toHaveBeenCalledTimes(writesBeforeSplit + 1);

    tabs.setPanePreset('single');
    tabs.setPanePreset('two-by-two');
    const restored = tabs.getTabs().layoutTemplate!;
    expect(restored.tabs).toEqual(splitState.layoutTemplate!.tabs);
    expect(
      new Set(visiblePaneLeaves(restored).flatMap((leaf) => (leaf.tabId ? [leaf.tabId] : []))),
    ).toEqual(new Set(['legacy-one', 'legacy-one:side']));

    storage.values.set(KEY, fourPaneFixture());
    const fourPaneTabs = await loadTabs();
    const writesBeforeRejectedDrop = storage.setItem.mock.calls.length;
    expect(fourPaneTabs.splitTabToPane('group-two:side', 'one', 'left')).toBe(false);
    expect(storage.setItem).toHaveBeenCalledTimes(writesBeforeRejectedDrop);
    expect(visiblePaneLeaves(fourPaneTabs.getTabs().layoutTemplate!)).toHaveLength(4);
  });

  it('creates a new instance in an empty pane after a v0 session opts into four panes', async () => {
    storage.values.set(KEY, JSON.stringify(legacyFixture()));
    const tabs = await loadTabs();
    tabs.setPanePreset('two-by-two');
    const { visiblePaneLeaves } = await import('./paneLayout');
    const emptyPane = visiblePaneLeaves(tabs.getTabs().layoutTemplate!).find((leaf) => leaf.tabId === null);
    expect(emptyPane).toBeTruthy();

    tabs.showInPane('#/page/new-v0-pane', emptyPane!.id);

    const state = tabs.getTabs();
    const assigned = visiblePaneLeaves(state.layoutTemplate!).find((leaf) => leaf.id === emptyPane!.id)?.tabId;
    expect(assigned).toBeTruthy();
    expect(tabs.routeHashForPane(emptyPane!.id)).toBe('#/page/new-v0-pane');
    expect(state.tabs.find((tab) => tab.id === assigned)).toMatchObject({
      hash: '#/page/new-v0-pane',
      back: [],
    });
    expect(visiblePaneLeaves(state.layoutTemplate!)).toHaveLength(4);
    const stored = JSON.parse(storage.values.get(KEY)!) as {
      schemaVersion: number;
      tabs: Array<{ id: string; target: string }>;
    };
    expect(stored.schemaVersion).toBe(2);
    expect(stored.tabs.find((tab) => tab.id === assigned)?.target).toBe('#/page/new-v0-pane');
  });

  it('prefers the two-pane legacy adapter when a representable v2 snapshot has background tabs', async () => {
    const snapshot = JSON.parse(currentFixture()) as {
      tabs: Array<{ id: string; groupId: string; target: string; back: string[]; forward: string[] }>;
    };
    snapshot.tabs.push({
      id: 'background',
      groupId: 'background',
      target: '#/page/background',
      back: ['#/page/background-before'],
      forward: [],
    });
    storage.values.set(KEY, JSON.stringify(snapshot));
    setHash('#/page/pane-test-alpha');
    const tabs = await loadTabs();

    expect(tabs.getTabs()).toMatchObject({ layoutMode: false, persistenceMode: 'current' });
    expect(tabs.getTabs().tabs.map((tab) => tab.id)).toContain('background');
    tabs.activateTab('background');
    expect(tabs.getTabs()).toMatchObject({ active: 'background', layoutMode: false });
    expect(window.location.hash).toBe('#/page/background');
    const written = JSON.parse(storage.values.get(KEY)!) as { schemaVersion: number };
    expect(written.schemaVersion).toBe(2);
  });

  it('restores a valid two-pane v2 tree whose leaves belong to separate groups', async () => {
    const raw = ambiguousTwoPaneFixture();
    storage.values.set(KEY, raw);
    const tabs = await loadTabs();
    const { visiblePaneLeaves } = await import('./paneLayout');

    expect(tabs.getTabs()).toMatchObject({ layoutMode: true, persistenceMode: 'current', persistenceIssue: null });
    const leaves = visiblePaneLeaves(tabs.getTabs().layoutTemplate!);
    expect(leaves.map((leaf) => leaf.tabId)).toEqual(['legacy-one', 'legacy-two']);
    expect(tabs.routeHashForPane(leaves[0]!.id)).toBe('#/page/pane-test-alpha');
    expect(tabs.routeHashForPane(leaves[1]!.id)).toBe('#/page/pane-test-beta');
    expect(storage.setItem).not.toHaveBeenCalled();

    tabs.startTabs();
    expect(window.location.hash).toBe('#/page/pane-test-alpha');
    expect(storage.values.get(KEY)).toBe(raw);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('opens and closes an image tab in its selected v2 pane while restoring that pane source', async () => {
    storage.values.set(KEY, ambiguousTwoPaneFixture());
    const tabs = await loadTabs();
    const { visiblePaneLeaves } = await import('./paneLayout');
    const beforeLeaves = visiblePaneLeaves(tabs.getTabs().layoutTemplate!).map(({ id, tabId }) => ({ id, tabId }));
    const firstRoute = tabs.routeHashForPane('first');
    const exactLongPath = `${'界'.repeat(1364)}.png`;
    const { parseRoute, routeHash } = await import('./router');
    const result = tabs.openImageResourceTab(
      routeHash({ name: 'image', path: exactLongPath, vaultId: 'image-vault' }),
      'second',
    );

    expect(result).toBe('opened');
    let state = tabs.getTabs();
    let leaves = visiblePaneLeaves(state.layoutTemplate!);
    const image = state.tabs.find((tab) => tab.hash.startsWith('#/image?'))!;
    expect(leaves.map(({ id }) => id)).toEqual(beforeLeaves.map(({ id }) => id));
    expect(leaves.find((leaf) => leaf.id === 'first')?.tabId).toBe('legacy-one');
    expect(tabs.routeHashForPane('first')).toBe(firstRoute);
    expect(tabs.routeHashForPane('second')).toBe(image.hash);
    expect(parseRoute(image.hash)).toMatchObject({
      name: 'image',
      path: exactLongPath,
      vaultId: 'image-vault',
      originTabId: 'legacy-two',
    });
    expect(state.layoutTemplate?.tabs.find((tab) => tab.id === image.id)?.groupId).not.toBe('legacy-two');
    expect(JSON.parse(storage.values.get(KEY)!).tabs.some((tab: { target: string }) => tab.target === image.hash)).toBe(true);

    tabs.closeTab(image.id);
    state = tabs.getTabs();
    leaves = visiblePaneLeaves(state.layoutTemplate!);
    expect(tabs.routeHashForPane('second')).toBe('#/page/pane-test-beta');
    expect(leaves.map(({ id, tabId }) => ({ id, tabId }))).toEqual(beforeLeaves);
    expect(state.tabs.some((tab) => tab.id === image.id)).toBe(false);
    expect(state.closed.at(-1)).toBe(image.hash);
    expect(JSON.parse(storage.values.get(KEY)!).tabs.some((tab: { target: string }) => tab.target === image.hash)).toBe(false);
  });

  it('opens and closes a PDF tab in its selected v2 pane while restoring that pane source', async () => {
    storage.values.set(KEY, ambiguousTwoPaneFixture());
    const tabs = await loadTabs();
    tabs.activateTab('legacy-one');
    expect(tabs.getTabs().active).toBe('legacy-one');
    const { visiblePaneLeaves } = await import('./paneLayout');
    const beforeLeaves = visiblePaneLeaves(tabs.getTabs().layoutTemplate!).map(({ id, tabId }) => ({ id, tabId }));
    const { parseRoute, routeHash } = await import('./router');
    const result = tabs.openPdfResourceTab(
      routeHash({ name: 'pdf', path: 'Manuals/Guide 1.pdf', vaultId: 'pdf-vault' }),
      'second',
    );

    expect(result).toBe('opened');
    let state = tabs.getTabs();
    let leaves = visiblePaneLeaves(state.layoutTemplate!);
    const pdf = state.tabs.find((tab) => tab.hash.startsWith('#/pdf?'))!;
    expect(leaves.map(({ id }) => id)).toEqual(beforeLeaves.map(({ id }) => id));
    expect(leaves.find((leaf) => leaf.id === 'first')?.tabId).toBe('legacy-one');
    expect(tabs.routeHashForPane('first')).toBe('#/page/pane-test-alpha');
    expect(tabs.routeHashForPane('second')).toBe(pdf.hash);
    expect(parseRoute(pdf.hash)).toMatchObject({
      name: 'pdf',
      path: 'Manuals/Guide 1.pdf',
      vaultId: 'pdf-vault',
      originTabId: 'legacy-two',
    });

    tabs.closeTab(pdf.id);
    state = tabs.getTabs();
    leaves = visiblePaneLeaves(state.layoutTemplate!);
    expect(tabs.routeHashForPane('second')).toBe('#/page/pane-test-beta');
    expect(leaves.map(({ id, tabId }) => ({ id, tabId }))).toEqual(beforeLeaves);
    expect(state.tabs.some((tab) => tab.id === pdf.id)).toBe(false);
    expect(state.closed.at(-1)).toBe(pdf.hash);
  });

  it('opens and closes a media tab in its selected v2 pane while restoring that pane source', async () => {
    storage.values.set(KEY, ambiguousTwoPaneFixture());
    const tabs = await loadTabs();
    const { visiblePaneLeaves } = await import('./paneLayout');
    const beforeLeaves = visiblePaneLeaves(tabs.getTabs().layoutTemplate!).map(({ id, tabId }) => ({ id, tabId }));
    const { parseRoute, routeHash } = await import('./router');
    const result = tabs.openMediaResourceTab(
      routeHash({ name: 'media', path: 'Media/Review.webm', vaultId: 'media-vault' }),
      'second',
    );

    expect(result).toBe('opened');
    let state = tabs.getTabs();
    let leaves = visiblePaneLeaves(state.layoutTemplate!);
    const media = state.tabs.find((tab) => tab.hash.startsWith('#/media?'))!;
    expect(leaves.find(({ id }) => id === 'first')?.tabId).toBe('legacy-one');
    expect(tabs.routeHashForPane('second')).toBe(media.hash);
    expect(parseRoute(media.hash)).toMatchObject({
      name: 'media',
      path: 'Media/Review.webm',
      vaultId: 'media-vault',
      originTabId: 'legacy-two',
    });

    tabs.closeTab(media.id);
    state = tabs.getTabs();
    leaves = visiblePaneLeaves(state.layoutTemplate!);
    expect(tabs.routeHashForPane('second')).toBe('#/page/pane-test-beta');
    expect(leaves.map(({ id, tabId }) => ({ id, tabId }))).toEqual(beforeLeaves);
    expect(state.tabs.some((tab) => tab.id === media.id)).toBe(false);
    expect(state.closed.at(-1)).toBe(media.hash);
  });

  it('restores a V1 PDF origin when closing even if another tab is to its right', async () => {
    storage.values.set(KEY, JSON.stringify(legacyFixture()));
    const tabs = await loadTabs();
    const { parseRoute, routeHash } = await import('./router');
    const sourceHash = tabs.getTabs().tabs.find((tab) => tab.id === 'tab-one')!.hash;
    const result = tabs.openPdfResourceTab(
      routeHash({ name: 'pdf', path: 'Manuals/Guide.pdf', vaultId: 'pdf-vault' }),
    );

    expect(result).toBe('opened');
    let state = tabs.getTabs();
    const pdf = state.tabs.find((tab) => tab.hash.startsWith('#/pdf?'))!;
    expect(parseRoute(pdf.hash)).toMatchObject({ name: 'pdf', originTabId: 'tab-one' });
    expect(state.tabs.map((tab) => tab.id)).toContain('tab-two');

    tabs.closeTab(pdf.id);
    state = tabs.getTabs();
    expect(state.active).toBe('tab-one');
    expect(state.tabs.find((tab) => tab.id === 'tab-one')?.hash).toBe(sourceHash);
    expect(state.tabs.some((tab) => tab.id === 'tab-two')).toBe(true);
  });

  it('keeps a pinned V1 source through restart and restores it when the PDF resource closes', async () => {
    storage.values.set(KEY, JSON.stringify(legacyFixture()));
    let tabs = await loadTabs();
    const { routeHash } = await import('./router');
    tabs.setTabPinned('tab-one', true);
    tabs.openPdfResourceTab(routeHash({ name: 'pdf', path: 'Manuals/Pinned.pdf', vaultId: 'pdf-vault' }));
    const resourceHash = tabs.getTabs().tabs.find((tab) => tab.hash.startsWith('#/pdf?'))!.hash;

    tabs = await loadTabs();
    let state = tabs.getTabs();
    const pdf = state.tabs.find((tab) => tab.hash === resourceHash)!;
    expect(pdf).toBeDefined();
    expect(state.tabs.find((tab) => tab.id === 'tab-one')?.pinned).toBe(true);

    tabs.closeTab(pdf.id);
    state = tabs.getTabs();
    expect(state.active).toBe('tab-one');
    expect(state.tabs.find((tab) => tab.id === 'tab-one')?.pinned).toBe(true);
    expect(state.closed.at(-1)).toBe(resourceHash);
  });

  it('discards a stale V1 PDF route without keeping its path in closed tabs', async () => {
    storage.values.set(KEY, JSON.stringify(legacyFixture()));
    const tabs = await loadTabs();
    const { routeHash } = await import('./router');
    tabs.openPdfResourceTab(routeHash({ name: 'pdf', path: 'Manuals/Same Name.pdf', vaultId: 'old-vault' }));
    const pdf = tabs.getTabs().tabs.find((tab) => tab.hash.startsWith('#/pdf?'))!;

    expect(tabs.discardPdfResourceTabForPane('main')).toBe(true);
    const state = tabs.getTabs();
    expect(state.tabs.some((tab) => tab.id === pdf.id)).toBe(false);
    expect(state.tabs.find((tab) => tab.id === 'tab-one')?.hash).toBe('#/page/pane-test-alpha');
    expect(state.active).toBe('tab-one');
    expect(state.closed).not.toContain(pdf.hash);
    expect(JSON.stringify(state)).not.toContain('Same Name.pdf');
    expect(JSON.stringify(JSON.parse(storage.values.get(KEY)!))).not.toContain('Same Name.pdf');
  });

  it('discards a stale media route without keeping its path in closed tabs', async () => {
    storage.values.set(KEY, JSON.stringify(legacyFixture()));
    const tabs = await loadTabs();
    const { routeHash } = await import('./router');
    tabs.openMediaResourceTab(routeHash({ name: 'media', path: 'Media/Same Name.webm', vaultId: 'old-vault' }));
    const media = tabs.getTabs().tabs.find((tab) => tab.hash.startsWith('#/media?'))!;

    expect(tabs.discardMediaResourceTabForPane('main')).toBe(true);
    const state = tabs.getTabs();
    expect(state.tabs.some((tab) => tab.id === media.id)).toBe(false);
    expect(state.tabs.find((tab) => tab.id === 'tab-one')?.hash).toBe('#/page/pane-test-alpha');
    expect(state.closed).not.toContain(media.hash);
    expect(JSON.stringify(state)).not.toContain('Same Name.webm');
    expect(JSON.stringify(JSON.parse(storage.values.get(KEY)!))).not.toContain('Same Name.webm');
  });

  it('hides a pinned stale V1 PDF path while keeping the pinned tab shell', async () => {
    storage.values.set(KEY, JSON.stringify(legacyFixture()));
    const tabs = await loadTabs();
    const { routeHash, parseRoute } = await import('./router');
    tabs.openPdfResourceTab(routeHash({ name: 'pdf', path: 'Manuals/Pinned Old.pdf', vaultId: 'old-vault' }));
    const pdf = tabs.getTabs().tabs.find((tab) => tab.hash.startsWith('#/pdf?'))!;
    tabs.setTabPinned(pdf.id, true);

    expect(tabs.discardPdfResourceTabForPane('main')).toBe(true);
    const state = tabs.getTabs();
    const hidden = state.tabs.find((tab) => tab.id === pdf.id)!;
    expect(hidden.pinned).toBe(true);
    expect(parseRoute(hidden.hash).name).toBe('home');
    expect(hidden.hash).toBe('#/');
    expect(state.closed).not.toContain(pdf.hash);
    expect(JSON.stringify(JSON.parse(storage.values.get(KEY)!))).not.toContain('Pinned Old.pdf');
  });

  it('discards a stale PDF path from its v2 pane and restores the pane origin', async () => {
    storage.values.set(KEY, ambiguousTwoPaneFixture());
    const tabs = await loadTabs();
    const { routeHash } = await import('./router');
    tabs.openPdfResourceTab(
      routeHash({ name: 'pdf', path: 'Manuals/Same Name.pdf', vaultId: 'old-vault' }),
      'second',
    );
    const pdf = tabs.getTabs().tabs.find((tab) => tab.hash.startsWith('#/pdf?'))!;

    expect(tabs.discardPdfResourceTabForPane('second')).toBe(true);
    const state = tabs.getTabs();
    expect(tabs.routeHashForPane('second')).toBe('#/page/pane-test-beta');
    expect(state.tabs.some((tab) => tab.id === pdf.id)).toBe(false);
    expect(state.closed).not.toContain(pdf.hash);
    expect(JSON.stringify(JSON.parse(storage.values.get(KEY)!))).not.toContain('Same Name.pdf');
  });

  it('keeps a pinned V2 PDF resource open when its pane close shortcut runs', async () => {
    storage.values.set(KEY, ambiguousTwoPaneFixture());
    const tabs = await loadTabs();
    const { routeHash } = await import('./router');
    tabs.openPdfResourceTab(routeHash({ name: 'pdf', path: 'Manuals/Pinned V2.pdf', vaultId: 'pdf-vault' }), 'second');
    const pdf = tabs.getTabs().tabs.find((tab) => tab.hash.startsWith('#/pdf?'))!;
    tabs.setTabPinned(pdf.id, true);

    tabs.closeTab(pdf.id);
    const state = tabs.getTabs();
    expect(state.tabs.find((tab) => tab.id === pdf.id)).toMatchObject({ hash: pdf.hash, pinned: true });
    expect(tabs.routeHashForPane('second')).toBe(pdf.hash);
    expect(state.closed).not.toContain(pdf.hash);
  });

  it('reopens a v0 single-tab two-column layout with an empty pane, then persists a new group in it', async () => {
    const source = legacyFixture();
    source.tabs.splice(1);
    source.tabs[0]!.side = null;
    source.pane = 'main';
    source.closed = [];
    storage.values.set(KEY, JSON.stringify(source));
    setHash('#/');
    let tabs = await loadTabs();

    tabs.setPanePreset('two-columns');
    const { visiblePaneLeaves } = await import('./paneLayout');
    const firstWrite = JSON.parse(storage.values.get(KEY)!) as { schemaVersion: number };
    expect(firstWrite.schemaVersion).toBe(2);
    let leaves = visiblePaneLeaves(tabs.getTabs().layoutTemplate!);
    expect(leaves).toHaveLength(2);
    expect(leaves[1]!.tabId).toBeNull();

    const writesBeforeReopen = storage.setItem.mock.calls.length;
    vi.resetModules();
    tabs = await import('./tabs');
    leaves = visiblePaneLeaves(tabs.getTabs().layoutTemplate!);
    expect(tabs.getTabs()).toMatchObject({ layoutMode: true, persistenceMode: 'current' });
    expect(leaves).toHaveLength(2);
    expect(leaves[1]!.tabId).toBeNull();
    expect(storage.setItem).toHaveBeenCalledTimes(writesBeforeReopen);

    const emptyPane = leaves[1]!;
    tabs.showInPane('#/page/new-v0-group', emptyPane.id);
    const createdId = visiblePaneLeaves(tabs.getTabs().layoutTemplate!).find(
      (leaf) => leaf.id === emptyPane.id,
    )?.tabId;
    expect(createdId).toBeTruthy();
    expect(tabs.getTabs().layoutTemplate!.tabs.find((tab) => tab.id === createdId)?.groupId).not.toBe('tab-one');
    expect(tabs.routeHashForPane(emptyPane.id)).toBe('#/page/new-v0-group');

    vi.resetModules();
    tabs = await import('./tabs');
    expect(tabs.getTabs()).toMatchObject({ layoutMode: true, persistenceMode: 'current' });
    expect(visiblePaneLeaves(tabs.getTabs().layoutTemplate!).map((leaf) => leaf.tabId)).toEqual([
      'tab-one',
      createdId,
    ]);
    expect(tabs.routeHashForPane(emptyPane.id)).toBe('#/page/new-v0-group');
  });

  it('suspends v2 pane instances with their histories and restores them after reopening presets', async () => {
    const snapshot = JSON.parse(fourPaneFixture()) as {
      tabs: Array<{ id: string; back: string[]; forward: string[] }>;
    };
    for (const tab of snapshot.tabs) {
      tab.back = [`#/page/${tab.id}-before`];
      tab.forward = [`#/page/${tab.id}-after`];
    }
    const raw = JSON.stringify(snapshot);
    storage.values.set(KEY, raw);
    setHash('#/page/group-one');
    let tabs = await loadTabs();
    const { visiblePaneLeaves } = await import('./paneLayout');

    for (const [preset, count] of [
      ['single', 1],
      ['two-columns', 2],
      ['one-left-two-right', 3],
      ['two-by-two', 4],
    ] as const) {
      tabs.setPanePreset(preset);
      const state = tabs.getTabs();
      const layout = state.layoutTemplate!;
      const leaves = visiblePaneLeaves(layout);
      expect(tabs.getTabs()).toMatchObject({ layoutMode: true, persistenceMode: 'current' });
      expect(leaves).toHaveLength(count);
      expect(leaves.length).toBeLessThanOrEqual(4);
      expect(state.pane).toBe(layout.focusedPaneId);
      expect(leaves.find((leaf) => leaf.id === state.pane)?.tabId).toBe(state.active);
    }

    const persisted = JSON.parse(storage.values.get(KEY)!) as {
      tabs: Array<{ id: string; back: string[]; forward: string[] }>;
      paneLayout: { focusedPaneId: string };
    };
    expect(persisted.tabs.map((tab) => tab.id)).toEqual(snapshot.tabs.map((tab) => tab.id));
    expect(persisted.tabs).toEqual(snapshot.tabs);
    expect(persisted.paneLayout.focusedPaneId).toBe(tabs.getTabs().pane);

    const writesBeforeReopen = storage.setItem.mock.calls.length;
    vi.resetModules();
    tabs = await import('./tabs');
    expect(tabs.getTabs()).toMatchObject({ layoutMode: true, persistenceMode: 'current' });
    expect(visiblePaneLeaves(tabs.getTabs().layoutTemplate!)).toHaveLength(4);
    expect(storage.setItem).toHaveBeenCalledTimes(writesBeforeReopen);
  });

  it('commits a v2 divider ratio once and rejects a resize session after the tree changes', async () => {
    storage.values.set(KEY, fourPaneFixture());
    const tabs = await loadTabs();
    const { beginPaneResize, findPaneSplit, visiblePaneLeaves } = await import('./paneLayout');
    const original = tabs.getTabs().layoutTemplate!;
    const originalLeafIds = visiblePaneLeaves(original).map((leaf) => leaf.id);
    const session = beginPaneResize(original, 'left')!;

    const stationaryClickRatio = (await import('./paneLayout')).paneSplitRatioAfterPointerDelta(
      session.initialRatio,
      403,
      403,
      800,
    );
    expect(tabs.commitPaneResize(session, stationaryClickRatio)).toBe(false);
    expect(storage.setItem).not.toHaveBeenCalled();

    expect(tabs.commitPaneResize(session, 0.73)).toBe(true);
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    expect(findPaneSplit(tabs.getTabs().layoutTemplate!.root, 'left')?.ratio).toBe(0.73);
    expect(visiblePaneLeaves(tabs.getTabs().layoutTemplate!).map((leaf) => leaf.id)).toEqual(originalLeafIds);

    const obsolete = beginPaneResize(tabs.getTabs().layoutTemplate!, 'left')!;
    tabs.setPanePreset('two-columns');
    storage.setItem.mockClear();

    expect(tabs.commitPaneResize(obsolete, 0.61)).toBe(false);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('restores an exact resized ratio and split id for the v2 two-pane legacy adapter', async () => {
    storage.values.set(KEY, currentFixture());
    const tabs = await loadTabs();
    const { beginPaneResize, findPaneSplit } = await import('./paneLayout');
    const initial = tabs.getTabs().layoutTemplate!;
    const session = beginPaneResize(initial, 'saved-split')!;

    expect(tabs.getTabs()).toMatchObject({ layoutMode: false, persistenceMode: 'current' });
    expect(tabs.commitPaneResize(session, 0.68)).toBe(true);
    expect(storage.setItem).toHaveBeenCalledTimes(1);

    const writes = storage.setItem.mock.calls.length;
    vi.resetModules();
    const reopened = await import('./tabs');
    const restored = reopened.getTabs().layoutTemplate!;
    expect(findPaneSplit(restored.root, 'saved-split')?.ratio).toBe(0.68);
    expect(storage.setItem).toHaveBeenCalledTimes(writes);
  });

  it('resizes a side opened from a v2 root leaf before reloading', async () => {
    storage.values.set(KEY, singlePaneV2Fixture());
    const tabs = await loadTabs();
    expect(tabs.getTabs()).toMatchObject({ layoutMode: false, persistenceMode: 'current' });
    expect(tabs.getTabs().layoutTemplate?.root.kind).toBe('leaf');

    tabs.openSide('#/page/new-side');
    expect(tabs.getTabs().layoutTemplate?.root.kind).toBe('leaf');
    const session = tabs.beginCurrentSplitResize();

    expect(session).toMatchObject({ layoutId: 'saved-layout', splitId: 'saved-layout:split:root' });
    expect(tabs.commitPaneResize(session!, 0.67)).toBe(true);
    expect(tabs.getTabs().layoutTemplate?.root).toMatchObject({
      kind: 'split',
      id: 'saved-layout:split:root',
      ratio: 0.67,
    });

    const { readPaneTabsSnapshot } = await import('./paneLayoutStorage');
    const stored = readPaneTabsSnapshot(storage.values.get(KEY)!);
    expect(stored.kind).toBe('current');
    if (stored.kind !== 'current') throw new Error('Expected a v2 snapshot');
    expect(stored.snapshot.layout.root).toMatchObject({ id: 'saved-layout:split:root', ratio: 0.67 });
  });

  it('persists only the ratio through a startup deep-link overlay and keeps later navigation', async () => {
    const raw = currentFixture();
    storage.values.set(KEY, raw);
    const launch = '#/page/deep-link?anchor=opening';
    setHash(launch);
    const tabs = await loadTabs();
    const session = tabs.beginCurrentSplitResize();

    expect(tabs.getTabs().tabs[0]?.hash).toBe(launch);
    expect(session).not.toBeNull();
    expect(tabs.commitPaneResize(session!, 0.64)).toBe(true);
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    const { readPaneTabsSnapshot } = await import('./paneLayoutStorage');
    const resized = readPaneTabsSnapshot(storage.values.get(KEY)!);
    expect(resized.kind).toBe('current');
    if (resized.kind !== 'current') throw new Error('Expected a v2 snapshot');
    expect(resized.snapshot.layout.root).toMatchObject({ id: 'saved-split', ratio: 0.64 });
    expect(resized.snapshot.layout.tabs.find((tab) => tab.id === 'legacy-one')?.target).toBe(
      '#/page/pane-test-alpha',
    );
    expect(tabs.getTabs().tabs[0]?.hash).toBe(launch);

    const stop = tabs.startTabs({ restoreMainHash: false });
    tabs.showInMain('#/page/legitimate-navigation');
    stop();
    const navigated = readPaneTabsSnapshot(storage.values.get(KEY)!);
    expect(navigated.kind).toBe('current');
    if (navigated.kind !== 'current') throw new Error('Expected a v2 snapshot');
    expect(navigated.snapshot.layout.tabs.find((tab) => tab.id === 'legacy-one')?.target).toBe(
      '#/page/legitimate-navigation',
    );
  });

  it.each([
    ['single', 1],
    ['two-columns', 2],
  ] as const)(
    'reopens %s with suspended histories, then grows to three and four panes',
    async (preset, count) => {
      const snapshot = JSON.parse(fourPaneFixture()) as {
        tabs: Array<{ id: string; back: string[]; forward: string[] }>;
      };
      for (const tab of snapshot.tabs) {
        tab.back = [`#/page/${tab.id}-before`];
        tab.forward = [`#/page/${tab.id}-after`];
      }
      storage.values.set(KEY, JSON.stringify(snapshot));
      setHash('#/page/group-one');
      let tabs = await loadTabs();
      const { visiblePaneLeaves } = await import('./paneLayout');
      const originalIds = snapshot.tabs.map((tab) => tab.id);

      tabs.setPanePreset(preset);
      const focusedId = tabs.getTabs().active;
      expect(visiblePaneLeaves(tabs.getTabs().layoutTemplate!)).toHaveLength(count);
      const hiddenWrite = JSON.parse(storage.values.get(KEY)!) as {
        paneLayout: { focusedPaneId: string };
        tabs: Array<{ id: string; target: string; back: string[]; forward: string[] }>;
      };
      expect(hiddenWrite.tabs.map((tab) => tab.id)).toEqual(originalIds);
      expect(hiddenWrite.tabs).toEqual(snapshot.tabs);
      expect(hiddenWrite.paneLayout.focusedPaneId).toBe(tabs.getTabs().pane);

      const writesBeforeReopen = storage.setItem.mock.calls.length;
      vi.resetModules();
      tabs = await import('./tabs');
      expect(tabs.getTabs()).toMatchObject({
        layoutMode: true,
        active: focusedId,
        pane: hiddenWrite.paneLayout.focusedPaneId,
      });
      expect(visiblePaneLeaves(tabs.getTabs().layoutTemplate!)).toHaveLength(count);
      expect(storage.setItem).toHaveBeenCalledTimes(writesBeforeReopen);

      tabs.setPanePreset('one-left-two-right');
      expect(visiblePaneLeaves(tabs.getTabs().layoutTemplate!)).toHaveLength(3);
      tabs.setPanePreset('two-by-two');
      const resumed = tabs.getTabs();
      const leaves = visiblePaneLeaves(resumed.layoutTemplate!);
      expect(leaves).toHaveLength(4);
      expect(new Set(leaves.flatMap((leaf) => (leaf.tabId ? [leaf.tabId] : []))).size).toBe(4);
      expect(leaves.find((leaf) => leaf.id === resumed.pane)?.tabId).toBe(focusedId);
      expect(resumed.layoutTemplate!.tabs.map((tab) => tab.id)).toEqual(originalIds);
      expect(resumed.layoutTemplate!.tabs).toEqual(snapshot.tabs);
    },
  );

  it('upgrades v0 only after an explicit preset and shows suspended tabs in an available pane', async () => {
    storage.values.set(KEY, JSON.stringify(legacyFixture()));
    const tabs = await loadTabs();

    tabs.setPanePreset('one-left-two-right');

    const state = tabs.getTabs();
    const { visiblePaneLeaves } = await import('./paneLayout');
    expect(state).toMatchObject({ layoutMode: true, persistenceMode: 'current', active: 'tab-one:side' });
    expect(visiblePaneLeaves(state.layoutTemplate!).map((leaf) => leaf.tabId)).toEqual([
      'tab-one',
      'tab-one:side',
      'tab-two',
    ]);
    const stored = JSON.parse(storage.values.get(KEY)!) as {
      schemaVersion: number;
      tabs: Array<{ id: string }>;
    };
    expect(stored.schemaVersion).toBe(2);
    expect(stored.tabs.map((tab) => tab.id)).toEqual(['tab-one', 'tab-one:side', 'tab-two']);

    tabs.setPanePreset('single');
    tabs.activateTab('tab-two');
    expect(tabs.getTabs().active).toBe('tab-two');
    expect(window.location.hash).toBe('#/page/other');
    expect(visiblePaneLeaves(tabs.getTabs().layoutTemplate!).map((leaf) => leaf.tabId)).toEqual(['tab-two']);
    expect(visiblePaneLeaves(tabs.getTabs().layoutTemplate!).length).toBeLessThanOrEqual(4);
    tabs.setPanePreset('two-by-two');
    const resumed = visiblePaneLeaves(tabs.getTabs().layoutTemplate!);
    expect(resumed).toHaveLength(4);
    expect(new Set(resumed.flatMap((leaf) => (leaf.tabId ? [leaf.tabId] : [])))).toEqual(
      new Set(['tab-one', 'tab-one:side', 'tab-two']),
    );
    expect(resumed.filter((leaf) => leaf.tabId === null)).toHaveLength(1);
  });

  it.each([
    ['Today startup overlay', '#/', '#/page/today'],
    ['explicit launch route', '#/page/launch-page', '#/page/launch-page'],
  ])('migrates v0 from its original baseline after a %s', async (_name, initialHash, expectedTarget) => {
    const raw = JSON.stringify(legacyFixture());
    storage.values.set(KEY, raw);
    setHash(initialHash);
    const tabs = await loadTabs();
    tabs.startTabs({ restoreMainHash: false });
    if (initialHash === '#/') {
      expect(tabs.runStartupNavigation(() => tabs.showInMain('#/page/today', true))).toBe(true);
    }
    expect(storage.setItem).not.toHaveBeenCalled();

    tabs.setPanePreset('two-by-two');

    const stored = JSON.parse(storage.values.get(KEY)!) as {
      schemaVersion: number;
      tabs: Array<{ id: string; target: string }>;
    };
    expect(stored.schemaVersion).toBe(2);
    expect(stored.tabs.find((tab) => tab.id === 'tab-one')?.target).toBe(expectedTarget);
    expect(storage.setItem).toHaveBeenCalledTimes(1);
  });

  it('keeps a conflicted v2 baseline protected when a preset changes the pane tree', async () => {
    const raw = fourPaneFixture();
    storage.values.set(KEY, raw);
    setHash('#/page/group-one');
    const tabs = await loadTabs();
    expect(tabs.getTabs().persistenceMode).toBe('current');
    const externalRaw = `${raw} `;
    storage.values.set(KEY, externalRaw);

    tabs.setPanePreset('two-columns');

    expect(tabs.getTabs()).toMatchObject({
      layoutMode: true,
      persistenceMode: 'temporary',
      persistenceIssue: 'storage-conflict',
    });
    expect(storage.values.get(KEY)).toBe(externalRaw);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('restores a neutral URL from the primary pane even when another pane held focus', async () => {
    const raw = fourPaneFixture();
    storage.values.set(KEY, raw);
    setHash('#/');
    const tabs = await loadTabs();
    tabs.startTabs({ restoreMainHash: true });

    expect(window.location.hash).toBe('#/page/group-one');
    expect(tabs.getTabs().pane).toBe('four');
    expect(storage.values.get(KEY)).toBe(raw);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it.each([
    ['home', '#/', { name: 'home' }],
    ['today', '#/page/today', { name: 'page', id: 'today', find: null }],
  ] as const)('applies the startup %s route to primary without stealing saved pane focus or writing', async (_name, hash, route) => {
    const raw = fourPaneFixture();
    storage.values.set(KEY, raw);
    setHash('#/');
    const tabs = await loadTabs();
    const router = await import('./router');
    tabs.startTabs({ restoreMainHash: false });

    expect(tabs.runStartupNavigation(() => tabs.showInMain(router.routeHash(route), true))).toBe(true);

    expect(window.location.hash).toBe(hash);
    expect(tabs.routeHashForPane('one')).toBe(hash);
    expect(tabs.getTabs()).toMatchObject({ active: 'group-two:side', pane: 'four' });
    expect(storage.values.get(KEY)).toBe(raw);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('keeps an explicit pane ID main local while startup routing uses the primary helper', async () => {
    const raw = mainAliasCollisionFixture();
    storage.values.set(KEY, raw);
    setHash('#/page/group-one');
    const tabs = await loadTabs();
    const router = await import('./router');
    tabs.startTabs({ restoreMainHash: false });

    router.navigate({ name: 'search', query: 'needle' }, { replace: true, pane: 'main' });

    expect(tabs.routeHashForPane('main-primary')).toBe('#/page/group-one');
    expect(tabs.routeHashForPane('main')).toBe('#/search?q=needle');
    expect(window.location.hash).toBe('#/page/group-one');
    expect(tabs.getTabs()).toMatchObject({ active: 'group-two', pane: 'main' });
    const persisted = JSON.parse(storage.values.get(KEY)!) as {
      tabs: Array<{ id: string; target: string }>;
    };
    expect(persisted.tabs.find((tab) => tab.id === 'group-two')?.target).toBe('#/search?q=needle');
    expect(persisted.tabs.find((tab) => tab.id === 'group-one')?.target).toBe('#/page/group-one');
  });

  it('shows an explicit deep link in a saved empty primary pane as a warned temporary overlay', async () => {
    const raw = emptyPrimaryFourPaneFixture();
    const launch = '#/page/test-database';
    storage.values.set(KEY, raw);
    setHash(launch);
    const tabs = await loadTabs();

    expect(tabs.getTabs()).toMatchObject({
      layoutMode: true,
      persistenceMode: 'temporary',
      persistenceIssue: 'unassigned-primary-launch',
      pane: 'four',
    });
    expect(tabs.routeHashForPane('one')).toBe(launch);
    expect(window.location.hash).toBe(launch);
    tabs.startTabs({ restoreMainHash: false });
    expect(storage.setItem).not.toHaveBeenCalled();

    tabs.showInPane('#/page/next-database', 'one');
    expect(tabs.routeHashForPane('one')).toBe('#/page/next-database');
    expect(window.location.hash).toBe('#/page/next-database');
    expect(storage.values.get(KEY)).toBe(raw);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('keeps a launch overlay visible without materializing it when a preset is selected', async () => {
    const raw = emptyPrimaryFourPaneFixture();
    const launch = '#/page/test-database';
    storage.values.set(KEY, raw);
    setHash(launch);
    const tabs = await loadTabs();
    const { visiblePaneLeaves } = await import('./paneLayout');

    tabs.setPanePreset('two-columns');

    expect(tabs.getTabs()).toMatchObject({ layoutMode: true, persistenceMode: 'temporary' });
    const primary = visiblePaneLeaves(tabs.getTabs().layoutTemplate!)[0]!;
    expect(tabs.routeHashForPane(primary.id)).toBe(launch);
    expect(window.location.hash).toBe(launch);
    expect(primary.tabId).toBeNull();
    expect(tabs.getTabs().layoutTemplate!.tabs.some((tab) => tab.target === launch)).toBe(false);
    expect(storage.values.get(KEY)).toBe(raw);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('does not cancel a launch reading lease for a synthetic equal hashchange', async () => {
    const snapshot = JSON.parse(fourPaneFixture()) as { tabs: Array<{ target: string }> };
    const source = '#/page/group-one?find=Block+10';
    snapshot.tabs[0]!.target = source;
    storage.values.set(KEY, JSON.stringify(snapshot));
    setHash(source);
    const tabs = await loadTabs();
    tabs.startTabs({ restoreMainHash: false });

    window.dispatchEvent(new Event('hashchange'));

    expect(tabs.startupReadingFocusAllowed()).toBe(true);
    expect(tabs.consumeStartupLaunchPosition('one', 'group-one', 'find')).toBe(true);
    expect(storage.setItem).not.toHaveBeenCalled();

    tabs.showInPane('#/page/secondary-next', 'four');
    expect(tabs.startupReadingFocusAllowed()).toBe(false);
  });

  it('updates the window hash and independent history when the primary pane navigates', async () => {
    storage.values.set(KEY, fourPaneFixture());
    setHash('#/page/group-one');
    const tabs = await loadTabs();
    tabs.startTabs({ restoreMainHash: false });

    tabs.showInPane('#/page/primary-next', 'one');
    expect(window.location.hash).toBe('#/page/primary-next');
    expect(tabs.routeHashForPane('one')).toBe('#/page/primary-next');
    expect(tabs.canGo(tabs.getTabs().tabs.find((tab) => tab.id === 'group-one')!, 'one', 'back')).toBe(true);

    tabs.goBack('one');
    expect(window.location.hash).toBe('#/page/group-one');
    expect(tabs.routeHashForPane('one')).toBe('#/page/group-one');
    expect(tabs.routeHashForPane('four')).toBe('#/page/group-two:side');
  });

  it('maps an existing tab selection to its assigned pane without changing the main route', async () => {
    storage.values.set(KEY, fourPaneFixture());
    setHash('#/page/group-one');
    const tabs = await loadTabs();

    tabs.activateTab('group-one:side');

    expect(tabs.getTabs()).toMatchObject({ active: 'group-one:side', pane: 'two' });
    expect(window.location.hash).toBe('#/page/group-one');
    const written = JSON.parse(storage.values.get(KEY)!) as { paneLayout: { focusedPaneId: string } };
    expect(written.paneLayout.focusedPaneId).toBe('two');
  });

  it('keeps primary deep links in the window URL while navigating a restored non-primary pane', async () => {
    const raw = fourPaneFixture();
    storage.values.set(KEY, raw);
    setHash('#/agent/boot%20session');
    const tabs = await loadTabs();
    tabs.startTabs({ restoreMainHash: false });

    expect(storage.setItem).not.toHaveBeenCalled();
    expect(tabs.routeHashForPane('one')).toBe('#/agent/boot%20session');
    expect(tabs.routeHashForPane('four')).toBe('#/page/group-two:side');
    tabs.showInPane('#/agent/session%20id', 'four');
    expect(window.location.hash).toBe('#/agent/boot%20session');
    expect(tabs.routeHashForPane('four')).toBe('#/agent/session%20id');

    const persisted = JSON.parse(storage.values.get(KEY)!) as {
      paneLayout: { focusedPaneId: string };
      tabs: Array<{ id: string; target: string }>;
    };
    expect(persisted.paneLayout.focusedPaneId).toBe('four');
    expect(persisted.tabs.find((tab) => tab.id === 'group-two:side')?.target).toBe('#/agent/session%20id');
  });

  it('does not overwrite a v2 four-pane snapshot after its storage baseline changes', async () => {
    const raw = fourPaneFixture();
    storage.values.set(KEY, raw);
    setHash('#/page/group-one');
    const tabs = await loadTabs();
    expect(tabs.getTabs()).toMatchObject({ layoutMode: true, pane: 'four', persistenceMode: 'current' });
    const externalRaw = `${raw} `;
    storage.values.set(KEY, externalRaw);

    tabs.setActivePane('three');

    expect(tabs.getTabs().pane).toBe('three');
    expect(tabs.getTabs()).toMatchObject({ persistenceMode: 'temporary', persistenceIssue: 'storage-conflict' });
    expect(tabs.getTabs().pane).toBe('three');
    expect(storage.values.get(KEY)).toBe(externalRaw);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('keeps a v2 side focus while an explicit deep link replaces only the main route in memory', async () => {
    const raw = currentFixture();
    storage.values.set(KEY, raw);
    setHash('#/page/deep-link');
    const tabs = await loadTabs();

    expect(tabs.getTabs().pane).toBe('side');
    expect(tabs.getTabs().tabs[0]).toMatchObject({
      hash: '#/page/deep-link',
      back: ['#/page/alpha-before'],
      forward: ['#/page/alpha-after'],
      side: { hash: '#/page/pane-test-beta', back: ['#/page/beta-before'] },
    });
    const stop = tabs.startTabs();
    expect(window.location.hash).toBe('#/page/deep-link');
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.values.get(KEY)).toBe(raw);
    tabs.showInSide('#/page/beta-next');
    const { readPaneTabsSnapshot } = await import('./paneLayoutStorage');
    const written = readPaneTabsSnapshot(storage.values.get(KEY)!);
    expect(written.kind).toBe('current');
    if (written.kind !== 'current') throw new Error('Expected a v2 snapshot');
    expect(written.snapshot.layout.tabs.find((tab) => tab.id === 'legacy-one')).toMatchObject({
      target: '#/page/deep-link',
      back: ['#/page/alpha-before'],
      forward: ['#/page/alpha-after'],
    });
    stop();
  });

  it('cleans launch find and anchor once in memory while preserving the saved pane and histories', async () => {
    const raw = JSON.stringify(legacyFixture());
    storage.values.set(KEY, raw);
    setHash('#/page/pane-test-alpha?find=Block+10&anchor=Synthetic+beta');
    const tabs = await loadTabs();

    expect(tabs.getTabs().pane).toBe('side');
    expect(tabs.consumeStartupLaunchPosition('main', 'pane-test-alpha', 'find')).toBe(true);
    expect(window.location.hash).toBe('#/page/pane-test-alpha');
    expect(tabs.getTabs().pane).toBe('side');
    expect(tabs.getTabs().tabs[0]).toMatchObject({
      hash: '#/page/pane-test-alpha',
      back: ['#/page/alpha-before'],
      forward: ['#/page/alpha-after'],
      side: { hash: '#/page/pane-test-beta', back: ['#/page/beta-before'] },
    });

    expect(tabs.consumeStartupLaunchPosition('main', 'pane-test-alpha', 'anchor')).toBe(true);
    expect(tabs.consumeStartupLaunchPosition('main', 'pane-test-alpha', 'find')).toBe(false);
    expect(tabs.getTabs().pane).toBe('side');
    expect(storage.values.get(KEY)).toBe(raw);
    expect(storage.setItem).not.toHaveBeenCalled();

    tabs.showInSide('#/page/beta-next');
    const persisted = JSON.parse(storage.values.get(KEY)!) as { tabs: Array<Record<string, unknown>> };
    expect(persisted.tabs[0]).toMatchObject({
      hash: '#/page/pane-test-alpha',
      back: ['#/page/alpha-before'],
      forward: ['#/page/alpha-after'],
    });
  });

  it('does not treat a later find route as startup cleanup', async () => {
    storage.values.set(KEY, JSON.stringify(legacyFixture()));
    setHash('#/page/pane-test-alpha');
    const tabs = await loadTabs();
    tabs.startTabs();

    tabs.showInMain('#/page/pane-test-alpha?find=Later');
    expect(tabs.consumeStartupLaunchPosition('main', 'pane-test-alpha', 'find')).toBe(false);
    expect(window.location.hash).toBe('#/page/pane-test-alpha?find=Later');
    expect(storage.setItem).toHaveBeenCalled();
  });

  it('revokes a launch-position cleanup after leaving and returning to its original route', async () => {
    const source = '#/page/pane-test-alpha?find=Block+10';
    storage.values.set(KEY, JSON.stringify(legacyFixture()));
    setHash(source);
    const tabs = await loadTabs();
    tabs.startTabs();

    tabs.showInMain('#/page/pane-test-beta');
    tabs.showInMain(source);

    expect(window.location.hash).toBe(source);
    expect(tabs.consumeStartupLaunchPosition('main', 'pane-test-alpha', 'find')).toBe(false);
    expect(storage.setItem).toHaveBeenCalled();
  });

  it('revokes launch cleanup synchronously when A→B→A happens before hashchange delivery', async () => {
    const source = '#/page/pane-test-alpha?find=Block+10';
    storage.values.set(KEY, JSON.stringify(legacyFixture()));
    setHash(source);
    const tabs = await loadTabs();
    tabs.startTabs();
    dispatchHashChangesOnAssignment = false;

    tabs.showInMain('#/page/pane-test-beta');
    tabs.showInMain(source);
    dispatchHashChangesOnAssignment = true;

    expect(window.location.hash).toBe(source);
    expect(tabs.consumeStartupLaunchPosition('main', 'pane-test-alpha', 'find')).toBe(false);
    window.dispatchEvent(new Event('hashchange'));
    expect(tabs.consumeStartupLaunchPosition('main', 'pane-test-alpha', 'find')).toBe(false);
  });

  it.each([
    ['home', '#/'],
    ['today', '#/page/today'],
  ])('applies the neutral-URL %s start route in main without consuming saved history', async (_name, route) => {
    const raw = JSON.stringify(legacyFixture());
    storage.values.set(KEY, raw);
    setHash('#/');
    const tabs = await loadTabs();
    const stop = tabs.startTabs({ restoreMainHash: false });

    expect(tabs.runStartupNavigation(() => tabs.showInMain(route, true))).toBe(true);
    expect(window.location.hash).toBe(route);
    expect(tabs.getTabs().pane).toBe('side');
    expect(tabs.getTabs().tabs[0]).toMatchObject({
      hash: route,
      back: ['#/page/alpha-before'],
      forward: ['#/page/alpha-after'],
      side: { hash: '#/page/pane-test-beta', back: ['#/page/beta-before'], forward: ['#/page/beta-after'] },
    });
    expect(storage.setItem).not.toHaveBeenCalled();

    tabs.showInSide('#/page/beta-after-startup');
    const saved = JSON.parse(storage.values.get(KEY)!) as { tabs: Array<Record<string, unknown>> };
    expect(saved.tabs[0]).toMatchObject({
      hash: route,
      back: ['#/page/alpha-before'],
      forward: ['#/page/alpha-after'],
      side: { hash: '#/page/beta-after-startup' },
    });
    stop();
  });

  it('cancels a pending startup route after a user interaction', async () => {
    const raw = JSON.stringify(legacyFixture());
    storage.values.set(KEY, raw);
    const tabs = await loadTabs();
    const stop = tabs.startTabs({ restoreMainHash: false });
    window.dispatchEvent(new Event('pointerdown'));

    let applied = false;
    expect(tabs.runStartupNavigation(() => (applied = true))).toBe(false);
    expect(applied).toBe(false);
    expect(storage.values.get(KEY)).toBe(raw);
    expect(storage.setItem).not.toHaveBeenCalled();
    stop();
  });

  it.each([
    ['main target', (snapshot: ReturnType<typeof legacyFixture>, invalid: string) => (snapshot.tabs[0]!.hash = invalid)],
    ['main back', (snapshot: ReturnType<typeof legacyFixture>, invalid: string) => (snapshot.tabs[0]!.back[0] = invalid)],
    ['main forward', (snapshot: ReturnType<typeof legacyFixture>, invalid: string) => (snapshot.tabs[0]!.forward[0] = invalid)],
    ['side target', (snapshot: ReturnType<typeof legacyFixture>, invalid: string) => (snapshot.tabs[0]!.side!.hash = invalid)],
    ['closed target', (snapshot: ReturnType<typeof legacyFixture>, invalid: string) => (snapshot.closed[0] = invalid)],
  ])('protects v0 storage with an invalid %s instead of restoring or rewriting it', async (_name, mutate) => {
    const snapshot = legacyFixture();
    mutate(snapshot, '#/page/%ZZ');
    const raw = JSON.stringify(snapshot);
    storage.values.set(KEY, raw);
    const tabs = await loadTabs();

    expect(tabs.getTabs()).toMatchObject({ persistenceMode: 'temporary', persistenceIssue: 'unsupported-route' });
    const stop = tabs.startTabs({ restoreMainHash: true });
    tabs.openTab('#/page/progress');
    expect(replacedUrls).not.toContain('#/page/%ZZ');
    expect(storage.values.get(KEY)).toBe(raw);
    expect(storage.setItem).not.toHaveBeenCalled();
    stop();
  });

  it('protects a structurally valid v2 snapshot when a closed route cannot be decoded', async () => {
    const snapshot = JSON.parse(currentFixture()) as { closed: string[] };
    snapshot.closed[0] = '#/page/%ZZ';
    const raw = JSON.stringify(snapshot);
    storage.values.set(KEY, raw);
    const tabs = await loadTabs();

    expect(tabs.getTabs()).toMatchObject({ persistenceMode: 'temporary', persistenceIssue: 'unsupported-route' });
    tabs.openTab('#/agent/session%20id');
    expect(storage.values.get(KEY)).toBe(raw);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('restores and navigates the catalog in v0/v2 while keeping Files and unsupported routes distinct', async () => {
    const legacy = legacyFixture();
    legacy.tabs[0]!.hash = '#/catalog';
    legacy.closed = ['#/files'];
    const legacyRaw = JSON.stringify(legacy);
    storage.values.set(KEY, legacyRaw);
    let tabs = await loadTabs();

    expect(tabs.getTabs()).toMatchObject({
      persistenceMode: 'legacy',
      tabs: [{ hash: '#/catalog' }, { hash: '#/page/other' }],
      closed: ['#/files'],
    });
    const stopLegacy = tabs.startTabs();
    expect(window.location.hash).toBe('#/catalog');
    tabs.showInMain('#/files');
    expect(window.location.hash).toBe('#/files');
    expect(tabs.getTabs().tabs[0]).toMatchObject({ hash: '#/files', back: ['#/page/alpha-before', '#/catalog'] });
    stopLegacy();

    setupBrowser();
    const current = JSON.parse(singlePaneV2Fixture()) as {
      tabs: Array<{ target: string }>;
    };
    current.tabs[0]!.target = '#/catalog';
    const currentRaw = JSON.stringify(current);
    storage.values.set(KEY, currentRaw);
    tabs = await loadTabs();

    expect(tabs.getTabs()).toMatchObject({
      persistenceMode: 'current',
      tabs: [{ hash: '#/catalog' }],
    });
    const stopCurrent = tabs.startTabs();
    expect(window.location.hash).toBe('#/catalog');
    tabs.showInMain('#/files');
    expect(window.location.hash).toBe('#/files');
    expect(tabs.getTabs().tabs[0]?.hash).toBe('#/files');
    stopCurrent();
  });

  it.each(['v0', 'v2'] as const)('keeps an unsupported local route protected in %s storage', async (version) => {
    let raw: string;
    if (version === 'v0') {
      const snapshot = legacyFixture();
      snapshot.tabs[0]!.hash = '#/catalogue';
      raw = JSON.stringify(snapshot);
    } else {
      const snapshot = JSON.parse(singlePaneV2Fixture()) as { tabs: Array<{ target: string }> };
      snapshot.tabs[0]!.target = '#/catalogue';
      raw = JSON.stringify(snapshot);
    }
    storage.values.set(KEY, raw);
    const tabs = await loadTabs();

    expect(tabs.getTabs()).toMatchObject({ persistenceMode: 'temporary', persistenceIssue: 'unsupported-route' });
    tabs.openTab('#/catalog');
    expect(storage.values.get(KEY)).toBe(raw);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('accepts official local routes including Files, the catalog, and agent deep links', async () => {
    const tabs = await loadTabs();
    const imageRoute = '#/image?path=Media%2FPhoto.png&vault=vault-test-1';
    for (const route of [
      '#/page/a%20b',
      '#/tags/one/two',
      '#/search?q=hello',
      '#/files',
      '#/catalog',
      '#/agent/session%20id',
      imageRoute,
    ])
      tabs.openTab(route);

    expect(tabs.getTabs().tabs.map((tab) => tab.hash)).toEqual([
      '#/',
      '#/page/a%20b',
      '#/tags/one/two',
      '#/search?q=hello',
      '#/files',
      '#/catalog',
      '#/agent/session%20id',
      imageRoute,
    ]);
  });

  it.each([
    ['future schema', '{"schemaVersion":3,"tabs":[]}'],
    ['invalid schema', '{"schemaVersion":2,"paneLayout":{"version":1},"tabs":[],"closed":[]}'],
    ['malformed data', '{not-json'],
  ])('keeps %s navigable in a temporary session without overwriting its bytes', async (_name, raw) => {
    storage.values.set(KEY, raw);
    const tabs = await loadTabs();

    expect(tabs.getTabs().persistenceIssue).toBeTruthy();
    expect(storage.setItem).not.toHaveBeenCalled();
    tabs.openTab('#/page/progress');
    tabs.closeSide();

    expect(storage.values.get(KEY)).toBe(raw);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('allocates a fresh reading identity after swapping, closing, and reopening the side', async () => {
    storage.values.set(KEY, JSON.stringify(legacyFixture()));
    const tabs = await loadTabs();
    const readingPlaces = await import('./readingPlace');
    const context = (
      identity: NonNullable<ReturnType<typeof tabs.readingPlaceIdentityForPane>>,
    ) => ({
      side: identity.side,
      instance: {
        sessionGeneration: 1,
        instanceId: identity.instanceId,
        paneId: identity.paneId,
      },
    });
    const main = tabs.readingPlaceIdentityForPane('main')!;
    const side = tabs.readingPlaceIdentityForPane('side')!;
    expect(main.instanceId).not.toBe(side.instanceId);
    readingPlaces.rememberPlace('pane-test-alpha' as PageId, { scroll: 23 }, context(main));
    readingPlaces.rememberPlace('pane-test-beta' as PageId, { scroll: 64 }, context(side));

    tabs.swapSides();
    const swappedMain = tabs.readingPlaceIdentityForPane('main')!;
    const swappedSide = tabs.readingPlaceIdentityForPane('side')!;
    expect(swappedMain.instanceId).toBe(side.instanceId);
    expect(swappedSide.instanceId).toBe(main.instanceId);
    tabs.closeSide();

    expect(readingPlaces.readingPlace('pane-test-beta' as PageId, context(swappedMain))?.scroll).toBe(64);
    expect(readingPlaces.readingPlace('pane-test-alpha' as PageId, context(swappedSide))).toBeNull();
    tabs.openSide('#/page/reopened');

    const reopened = tabs.readingPlaceIdentityForPane('side')!;
    expect(reopened.instanceId).not.toBe(swappedMain.instanceId);
    expect(reopened.instanceId).not.toBe(swappedSide.instanceId);
    expect(readingPlaces.readingPlace('pane-test-beta' as PageId, context(reopened))).toBeNull();
    expect(readingPlaces.readingPlace('pane-test-beta' as PageId, context(swappedMain))?.scroll).toBe(64);
  });

  it('preserves the swapped main reading identity when closing the side before a preset', async () => {
    storage.values.set(KEY, JSON.stringify(legacyFixture()));
    const tabs = await loadTabs();
    const readingPlaces = await import('./readingPlace');
    const context = (
      identity: NonNullable<ReturnType<typeof tabs.readingPlaceIdentityForPane>>,
    ) => ({
      side: identity.side,
      instance: {
        sessionGeneration: 2,
        instanceId: identity.instanceId,
        paneId: identity.paneId,
      },
    });
    const side = tabs.readingPlaceIdentityForPane('side')!;
    readingPlaces.rememberPlace('pane-test-beta' as PageId, { scroll: 146 }, context(side));

    tabs.swapSides();
    const swappedMain = tabs.readingPlaceIdentityForPane('main')!;
    expect(swappedMain.instanceId).toBe(side.instanceId);
    tabs.closeSide();
    expect(readingPlaces.readingPlace('pane-test-beta' as PageId, context(swappedMain))?.scroll).toBe(146);

    tabs.setPanePreset('two-columns');
    const presetMain = tabs.readingPlaceIdentityForPane('main')!;
    expect(presetMain.instanceId).toBe(swappedMain.instanceId);
    expect(readingPlaces.readingPlace('pane-test-beta' as PageId, context(presetMain))?.scroll).toBe(146);
  });

  it('keeps a suspended pane reading instance through preset reduction and re-expansion', async () => {
    storage.values.set(KEY, fourPaneFixture());
    const tabs = await loadTabs();
    const readingPlaces = await import('./readingPlace');
    const identity = tabs.readingPlaceIdentityForPane('two')!;
    const context = {
      instance: {
        sessionGeneration: 3,
        instanceId: identity.instanceId,
        paneId: identity.paneId,
      },
    };
    readingPlaces.rememberPlace('group-one:side' as PageId, { scroll: 146 }, context);

    tabs.setPanePreset('two-columns');
    const reduced = tabs.getTabs().layoutTemplate!;
    const paneLayout = await import('./paneLayout');
    expect(reduced.tabs.some((tab) => tab.id === identity.instanceId)).toBe(true);
    expect(paneLayout.visiblePaneLeaves(reduced).some((leaf) => leaf.tabId === identity.instanceId)).toBe(
      false,
    );
    expect(readingPlaces.readingPlace('group-one:side' as PageId, context)?.scroll).toBe(146);

    tabs.activateTab(identity.instanceId);
    const moved = paneLayout
      .visiblePaneLeaves(tabs.getTabs().layoutTemplate!)
      .map((leaf) => tabs.readingPlaceIdentityForPane(leaf.id))
      .find((candidate) => candidate?.instanceId === identity.instanceId)!;
    expect(moved.paneId).not.toBe(identity.paneId);
    expect(
      readingPlaces.readingPlace('group-one:side' as PageId, {
        instance: {
          sessionGeneration: 3,
          instanceId: moved.instanceId,
          paneId: moved.paneId,
        },
      })?.scroll,
    ).toBe(146);

    tabs.setPanePreset('two-by-two');
    const restored = paneLayout
      .visiblePaneLeaves(tabs.getTabs().layoutTemplate!)
      .map((leaf) => tabs.readingPlaceIdentityForPane(leaf.id))
      .find((candidate) => candidate?.instanceId === identity.instanceId)!;
    expect(restored.instanceId).toBe(identity.instanceId);
    expect(
      readingPlaces.readingPlace('group-one:side' as PageId, {
        instance: {
          sessionGeneration: 3,
          instanceId: restored.instanceId,
          paneId: restored.paneId,
        },
      })?.scroll,
    ).toBe(146);
  });

  it('keeps the v2 main/side adapter after swap, reload, and closing the side', async () => {
    storage.values.set(KEY, currentFixture());
    const tabs = await loadTabs();
    expect(tabs.getTabs().layoutMode).toBe(false);
    tabs.swapSides();

    let saved = JSON.parse(storage.values.get(KEY)!) as {
      schemaVersion: number;
      paneLayout: { root: { first: { tabId: string | null }; second: { tabId: string | null } } };
    };
    expect(saved.schemaVersion).toBe(2);
    expect(saved.paneLayout.root.first.tabId).toBe('legacy-one');
    expect(saved.paneLayout.root.second.tabId).toBe('legacy-one:side');

    const reloaded = await loadTabs();
    expect(reloaded.getTabs().layoutMode).toBe(false);
    reloaded.closeSide();

    saved = JSON.parse(storage.values.get(KEY)!) as typeof saved;
    expect(saved.schemaVersion).toBe(2);
    expect(reloaded.getTabs().persistenceMode).toBe('current');
    expect(reloaded.getTabs().tabs.find((tab) => tab.id === 'legacy-one')?.side).toBeNull();
    expect(saved.paneLayout.root).toBeTruthy();
  });

  it('transfers fallback ownership only to a surviving instance of the same page', async () => {
    storage.values.set(
      KEY,
      JSON.stringify({
        tabs: [
          { id: 'other', hash: '#/page/other', back: [], forward: [], side: null },
          { id: 'owner', hash: '#/page/same-page', back: [], forward: [], side: null },
          { id: 'duplicate', hash: '#/page/same-page', back: [], forward: [], side: null },
        ],
        active: 'owner',
        pane: 'main',
        closed: [],
      }),
    );
    const tabs = await loadTabs();
    const readingPlaces = await import('./readingPlace');
    readingPlaces.setReadingVaultScope('/vault/a', undefined, ['same-page' as PageId]);
    const context = (
      identity: NonNullable<ReturnType<typeof tabs.readingPlaceIdentityForPane>>,
    ) => ({
      side: identity.side,
      instance: {
        sessionGeneration: 11,
        instanceId: identity.instanceId,
        paneId: identity.paneId,
      },
    });

    const owner = tabs.readingPlaceIdentityForPane('main')!;
    expect(owner.tabId).toBe('owner');
    readingPlaces.rememberPlace('same-page' as PageId, { scroll: 11 }, context(owner));
    readingPlaces.flushPlaces();

    tabs.activateTab('duplicate');
    const duplicate = tabs.readingPlaceIdentityForPane('main')!;
    expect(duplicate.tabId).toBe('duplicate');
    readingPlaces.rememberPlace('same-page' as PageId, { scroll: 22 }, context(duplicate));
    readingPlaces.flushPlaces();
    tabs.closeTab('owner');

    readingPlaces.rememberPlace('same-page' as PageId, { scroll: 33 }, context(duplicate));
    readingPlaces.flushPlaces();
    expect(readingPlaces.readingPlace('same-page' as PageId, context(duplicate))?.scroll).toBe(33);
    const saved = JSON.parse(storage.values.get('morrow.readingPlaces.v2') ?? 'null') as {
      entries: Array<[string, { scroll: number }]>;
    };
    expect(saved.entries).toContainEqual([
      JSON.stringify(['/vault/a', 'same-page']),
      expect.objectContaining({ scroll: 33 }),
    ]);
  });

  it('releases fallback ownership when no same-page instance survives, then allows a reopened tab to claim it', async () => {
    storage.values.set(
      KEY,
      JSON.stringify({
        tabs: [
          { id: 'other', hash: '#/page/other', back: [], forward: [], side: null },
          { id: 'owner', hash: '#/page/same-page', back: [], forward: [], side: null },
        ],
        active: 'owner',
        pane: 'main',
        closed: [],
      }),
    );
    const tabs = await loadTabs();
    const readingPlaces = await import('./readingPlace');
    readingPlaces.setReadingVaultScope('/vault/a', undefined, ['same-page' as PageId]);
    const context = (
      identity: NonNullable<ReturnType<typeof tabs.readingPlaceIdentityForPane>>,
    ) => ({
      side: identity.side,
      instance: {
        sessionGeneration: 12,
        instanceId: identity.instanceId,
        paneId: identity.paneId,
      },
    });
    const owner = tabs.readingPlaceIdentityForPane('main')!;
    readingPlaces.rememberPlace('same-page' as PageId, { scroll: 55 }, context(owner));
    readingPlaces.flushPlaces();

    tabs.closeTab('owner');
    expect(readingPlaces.readingPlace('same-page' as PageId, context(owner))).toBeNull();
    tabs.openTab('#/page/same-page');
    const reopened = tabs.readingPlaceIdentityForPane('main')!;
    expect(reopened.instanceId).not.toBe(owner.instanceId);
    expect(readingPlaces.readingPlace('same-page' as PageId, context(reopened))?.scroll).toBe(55);
  });

  it('uses current routes after real hashchange and preserves historical positions without granting ownership', async () => {
    setHash('#/page/A');
    storage.values.set(
      KEY,
      JSON.stringify({
        tabs: [
          { id: 'other', hash: '#/page/C', back: [], forward: [], side: null },
          { id: 'owner', hash: '#/page/A', back: [], forward: [], side: null },
          { id: 'duplicate-prior', hash: '#/page/A', back: [], forward: [], side: null },
          { id: 'duplicate-current', hash: '#/page/A', back: [], forward: [], side: null },
        ],
        active: 'owner',
        pane: 'main',
        closed: [],
      }),
    );
    const tabs = await loadTabs();
    const readingPlaces = await import('./readingPlace');
    readingPlaces.setReadingVaultScope('/vault/a', undefined, ['A' as PageId, 'B' as PageId, 'C' as PageId]);
    const context = (
      identity: NonNullable<ReturnType<typeof tabs.readingPlaceIdentityForPane>>,
    ) => ({
      side: identity.side,
      instance: {
        sessionGeneration: 21,
        instanceId: identity.instanceId,
        paneId: identity.paneId,
      },
    });
    const stop = tabs.startTabs({ restoreMainHash: false });
    try {
      const owner = tabs.readingPlaceIdentityForPane('main')!;
      readingPlaces.rememberPlace('A' as PageId, { scroll: 71 }, context(owner));
      readingPlaces.flushPlaces();

      tabs.activateTab('duplicate-prior');
      const previous = tabs.readingPlaceIdentityForPane('main')!;
      readingPlaces.rememberPlace('A' as PageId, { scroll: 72 }, context(previous));
      readingPlaces.flushPlaces();
      window.location.hash = '#/page/B';
      expect(tabs.getTabs().tabs.find((tab) => tab.id === 'duplicate-prior')?.hash).toBe('#/page/B');

      tabs.activateTab('duplicate-current');
      const current = tabs.readingPlaceIdentityForPane('main')!;
      readingPlaces.rememberPlace('A' as PageId, { scroll: 73 }, context(current));
      readingPlaces.flushPlaces();
      tabs.closeTab('owner');

      readingPlaces.rememberPlace('A' as PageId, { scroll: 99 }, context(previous));
      readingPlaces.flushPlaces();
      expect(readingPlaces.readingPlace('A' as PageId, context(previous))?.scroll).toBe(99);
      expect(readingPlaces.readingPlace('A' as PageId)?.scroll).toBe(71);

      readingPlaces.rememberPlace('A' as PageId, { scroll: 74 }, context(current));
      readingPlaces.flushPlaces();
      expect(readingPlaces.readingPlace('A' as PageId, context(current))?.scroll).toBe(74);
      expect(readingPlaces.readingPlace('A' as PageId)?.scroll).toBe(74);

      tabs.activateTab('duplicate-prior');
      window.location.hash = '#/page/A';
      expect(tabs.getTabs().tabs.find((tab) => tab.id === 'duplicate-prior')?.hash).toBe('#/page/A');
      expect(readingPlaces.readingPlace('A' as PageId, context(previous))?.scroll).toBe(99);
      readingPlaces.rememberPlace('A' as PageId, { scroll: 100 }, context(owner));
      readingPlaces.flushPlaces();
      expect(readingPlaces.readingPlace('A' as PageId)?.scroll).toBe(74);
    } finally {
      stop();
    }
  });

  it('moves fallback eligibility to the remaining A pane when its owner navigates away', async () => {
    const snapshot = JSON.parse(fourPaneFixture()) as {
      tabs: Array<{ id: string; target: string }>;
    };
    snapshot.tabs.find((tab) => tab.id === 'group-one:side')!.target = '#/page/A';
    snapshot.tabs.find((tab) => tab.id === 'group-two')!.target = '#/page/A';
    storage.values.set(KEY, JSON.stringify(snapshot));
    const tabs = await loadTabs();
    const readingPlaces = await import('./readingPlace');
    readingPlaces.setReadingVaultScope('/vault/layout', undefined, ['A' as PageId, 'B' as PageId]);
    const context = (
      identity: NonNullable<ReturnType<typeof tabs.readingPlaceIdentityForPane>>,
    ) => ({
      side: identity.side,
      instance: {
        sessionGeneration: 22,
        instanceId: identity.instanceId,
        paneId: identity.paneId,
      },
    });
    const owner = tabs.readingPlaceIdentityForPane('two')!;
    const current = tabs.readingPlaceIdentityForPane('three')!;
    expect(owner.instanceId).toBe('group-one:side');
    expect(current.instanceId).toBe('group-two');
    readingPlaces.rememberPlace('A' as PageId, { scroll: 71 }, context(owner));
    readingPlaces.rememberPlace('A' as PageId, { scroll: 73 }, context(current));
    readingPlaces.flushPlaces();

    tabs.showInPane('#/page/B', 'two');
    readingPlaces.rememberPlace('A' as PageId, { scroll: 99 }, context(owner));
    readingPlaces.rememberPlace('A' as PageId, { scroll: 74 }, context(current));
    readingPlaces.flushPlaces();

    expect(readingPlaces.readingPlace('A' as PageId, context(owner))?.scroll).toBe(99);
    expect(readingPlaces.readingPlace('A' as PageId, context(current))?.scroll).toBe(74);
    expect(readingPlaces.readingPlace('A' as PageId)?.scroll).toBe(74);
  });

  it('tracks current targets through legacy split aliases after a side swap', async () => {
    storage.values.set(
      KEY,
      JSON.stringify({
        tabs: [
          {
            id: 'split',
            hash: '#/page/A',
            back: [],
            forward: [],
            side: { hash: '#/page/A', back: [], forward: [] },
          },
          { id: 'other', hash: '#/page/C', back: [], forward: [], side: null },
        ],
        active: 'split',
        pane: 'main',
        closed: [],
      }),
    );
    const tabs = await loadTabs();
    const readingPlaces = await import('./readingPlace');
    readingPlaces.setReadingVaultScope('/vault/split', undefined, ['A' as PageId, 'B' as PageId, 'C' as PageId]);
    const context = (
      identity: NonNullable<ReturnType<typeof tabs.readingPlaceIdentityForPane>>,
    ) => ({
      side: identity.side,
      instance: {
        sessionGeneration: 23,
        instanceId: identity.instanceId,
        paneId: identity.paneId,
      },
    });
    const owner = tabs.readingPlaceIdentityForPane('main')!;
    const duplicate = tabs.readingPlaceIdentityForPane('side')!;
    expect(owner.instanceId).not.toBe(duplicate.instanceId);
    readingPlaces.rememberPlace('A' as PageId, { scroll: 71 }, context(owner));
    readingPlaces.rememberPlace('A' as PageId, { scroll: 73 }, context(duplicate));
    readingPlaces.flushPlaces();

    tabs.swapSides();
    const movedDuplicate = tabs.readingPlaceIdentityForPane('main')!;
    const movedOwner = tabs.readingPlaceIdentityForPane('side')!;
    expect(movedDuplicate.instanceId).toBe(duplicate.instanceId);
    expect(movedOwner.instanceId).toBe(owner.instanceId);
    tabs.showInSide('#/page/B');
    readingPlaces.rememberPlace('A' as PageId, { scroll: 99 }, context(movedOwner));
    readingPlaces.rememberPlace('A' as PageId, { scroll: 74 }, context(movedDuplicate));
    readingPlaces.flushPlaces();

    expect(readingPlaces.readingPlace('A' as PageId, context(movedOwner))?.scroll).toBe(99);
    expect(readingPlaces.readingPlace('A' as PageId, context(movedDuplicate))?.scroll).toBe(74);
    expect(readingPlaces.readingPlace('A' as PageId)?.scroll).toBe(74);
  });

  it('restores repeated web handles as distinct pane identities while preserving each history', async () => {
    const identity = '0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1';
    const webHash = `#/web/${identity}`;
    const encodedHash = `#/web/%30${identity.slice(1)}`;
    const emptyQueryHash = `${webHash}?`;
    storage.values.set(
      KEY,
      JSON.stringify({
        tabs: [
          {
            id: 'tab-one',
            hash: webHash,
            back: ['#/page/before-main', encodedHash],
            forward: ['#/page/after-main'],
            side: { hash: emptyQueryHash, back: [webHash], forward: ['#/page/after-side'] },
          },
          { id: 'tab-two', hash: emptyQueryHash, back: ['#/page/before-other'], forward: [], side: null },
        ],
        active: 'tab-one',
        pane: 'main',
        closed: [webHash],
      }),
    );

    const tabs = await loadTabs();
    const restored = tabs.getTabs().tabs;
    const main = restored.find((tab) => tab.id === 'tab-one')!;
    const sideId = main.side!.hash.slice('#/web/'.length);
    const otherId = restored.find((tab) => tab.id === 'tab-two')!.hash.slice('#/web/'.length);

    expect(main.hash).toBe(webHash);
    expect(main.back).toEqual(['#/page/before-main', webHash]);
    expect(main.forward).toEqual(['#/page/after-main']);
    expect(main.side).toEqual({
      hash: `#/web/${sideId}`,
      back: [`#/web/${sideId}`],
      forward: ['#/page/after-side'],
    });
    expect(sideId).not.toBe(identity);
    expect(sideId).not.toContain('?');
    expect(otherId).not.toBe(identity);
    expect(otherId).not.toContain('?');
    expect(otherId).not.toBe(sideId);
    expect(new Set([main.hash, ...main.back].map(webTabIdFromHash).filter(Boolean)).size).toBe(1);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('canonicalizes encoded web handles in v1 and v2 histories without changing non-web routes', async () => {
    const identity = '0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1';
    const webHash = `#/web/${identity}`;
    const emptyQueryHash = `${webHash}?`;

    storage.values.set(
      KEY,
      JSON.stringify({
        tabs: [{ id: 'v1-tab', hash: emptyQueryHash, back: [webHash], forward: ['#/page/v1-kept'], side: null }],
        active: 'v1-tab',
        pane: 'main',
        closed: [],
      }),
    );
    let tabs = await loadTabs();
    let restored = tabs.getTabs().tabs[0]!;
    expect(restored.hash).toBe(webHash);
    expect(restored.back).toEqual([webHash]);
    expect(restored.forward).toEqual(['#/page/v1-kept']);
    expect(new Set([restored.hash, ...restored.back].map(webTabIdFromHash).filter(Boolean)).size).toBe(1);

    const v2 = JSON.parse(singlePaneV2Fixture()) as {
      tabs: Array<{ target: string; back: string[] }>;
    };
    v2.tabs[0]!.target = emptyQueryHash;
    v2.tabs[0]!.back = [webHash, '#/page/v2-kept'];
    storage.values.set(KEY, JSON.stringify(v2));
    tabs = await loadTabs();
    restored = tabs.getTabs().tabs[0]!;
    expect(restored.hash).toBe(webHash);
    expect(restored.back).toEqual([webHash, '#/page/v2-kept']);
    expect(tabs.getTabs().layoutTemplate?.tabs[0]?.target).toBe(webHash);
    expect(new Set([restored.hash, ...restored.back].map(webTabIdFromHash).filter(Boolean)).size).toBe(1);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('refuses duplicate and split requests that would share a web child, including history handles', async () => {
    const tabs = await loadTabs();
    const stop = tabs.startTabs();
    const webHash = '#/web/0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1';

    expect(tabs.openTab(webHash)).toBe(true);
    const active = tabs.getTabs().tabs.find((tab) => tab.id === tabs.getTabs().active)!;
    expect(active.hash).toBe(webHash);
    expect(tabs.openTab(webHash)).toBe(false);
    expect(tabs.openSide()).toBe(false);
    expect(active.side).toBeNull();

    tabs.showInMain('#/page/after-web');
    expect(tabs.getTabs().tabs.find((tab) => tab.id === tabs.getTabs().active)?.back).toContain(webHash);
    expect(tabs.openTab(webHash)).toBe(false);

    expect(tabs.openTab('#/page/normal-page')).toBe(true);
    expect(tabs.openSide('#/page/normal-side')).toBe(true);
    stop();
  });

  it('reopens a closed web handle with a fresh identity when its old history is still live', async () => {
    const identity = '0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1';
    const webHash = `#/web/${identity}`;
    storage.values.set(
      KEY,
      JSON.stringify({
        tabs: [{ id: 'active', hash: '#/page/current', back: [webHash], forward: [], side: null }],
        active: 'active',
        pane: 'main',
        closed: [webHash],
      }),
    );

    const tabs = await loadTabs();
    tabs.reopenClosedTab();
    const reopened = tabs.getTabs().tabs.find((tab) => tab.id === tabs.getTabs().active)!;
    expect(reopened.hash.startsWith('#/web/')).toBe(true);
    expect(reopened.hash).not.toBe(webHash);
    expect(tabs.getTabs().tabs.find((tab) => tab.id === 'active')?.back).toContain(webHash);
    expect(tabs.getTabs().closed).toEqual([]);
  });

  it('normalizes repeated web handles across a restored multi-pane tree', async () => {
    const snapshot = JSON.parse(fourPaneFixture()) as {
      tabs: Array<{ id: string; target: string }>;
    };
    const webHash = '#/web/0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1';
    snapshot.tabs[0]!.target = webHash;
    snapshot.tabs[1]!.target = webHash.replace('/web/0', '/web/%30');
    snapshot.tabs[2]!.target = webHash;
    storage.values.set(KEY, JSON.stringify(snapshot));

    const tabs = await loadTabs();
    const identities = tabs.getTabs().layoutTemplate!.tabs.map((tab) =>
      tab.target.slice('#/web/'.length),
    );
    expect(new Set(identities).size).toBe(4);
    expect(identities[0]).toBe('0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1');
    expect(storage.setItem).not.toHaveBeenCalled();
  });
});
