import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

  it('accepts official local routes including agent deep links', async () => {
    const tabs = await loadTabs();
    for (const route of ['#/page/a%20b', '#/tags/one/two', '#/search?q=hello', '#/agent/session%20id'])
      tabs.openTab(route);

    expect(tabs.getTabs().tabs.map((tab) => tab.hash)).toEqual([
      '#/',
      '#/page/a%20b',
      '#/tags/one/two',
      '#/search?q=hello',
      '#/agent/session%20id',
    ]);
  });

  it.each([
    ['ambiguous panes', ambiguousTwoPaneFixture()],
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
});
