// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as PluginLoader from './index';
import type * as PluginRegistry from './registry';
import type * as Preferences from '../platform/preferences';
import type { WorkspaceSession } from '../../storage/session';

const SETTINGS_FILE = '.morrow/plugins.json';
const PLUGINS_FOLDER = '.morrow/plugins';
const MANIFEST_FILE = `${PLUGINS_FOLDER}/fixture/manifest.json`;
const MAIN_FILE = `${PLUGINS_FOLDER}/fixture/main.js`;
const PREFERENCES_KEY = 'morrow.preferences';

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

type PluginGlobals = typeof globalThis & {
  __morrowActivationGate?: Promise<void>;
  __morrowActivationStarted?: () => void;
  __morrowActivationCount?: number;
  __morrowCleanupCount?: number;
  __morrowOldGate?: Promise<void>;
  __morrowOldStarted?: () => void;
  __morrowNewStarted?: () => void;
  __morrowOldCleanupCount?: number;
  __morrowCurrentStarted?: () => void;
  __morrowFirstGate?: Promise<void>;
  __morrowFirstStarted?: () => void;
  __morrowOtherActivationCount?: number;
  __morrowOldApi?: unknown;
  __morrowEnabledActivationCount?: number;
  __morrowReentrantCleanupCount?: number;
  __morrowReenterStop?: () => void;
  __morrowReentrantReload?: () => Promise<void>;
  __morrowReentrantReloadPromise?: Promise<void>;
};

function pluginGlobals(): PluginGlobals {
  return globalThis as PluginGlobals;
}

function installPluginModuleUrls() {
  const NativeBlob = globalThis.Blob;
  const NativeURL = globalThis.URL;
  let nextModule = 0;

  class FixtureBlob extends NativeBlob {
    readonly source: string;

    constructor(parts: BlobPart[], options?: BlobPropertyBag) {
      super(parts, options);
      this.source = parts.map((part) => (typeof part === 'string' ? part : '')).join('');
    }
  }

  const objectUrls: string[] = [];
  const createObjectURL = vi.fn((blob: FixtureBlob) => {
    const url = `data:text/javascript;charset=utf-8,${encodeURIComponent(blob.source)}#fixture-${nextModule++}`;
    objectUrls.push(url);
    return url;
  });
  const revokeObjectURL = vi.fn();
  const FixtureURL = class extends NativeURL {};
  Object.defineProperties(FixtureURL, {
    createObjectURL: { value: createObjectURL },
    revokeObjectURL: { value: revokeObjectURL },
  });

  vi.stubGlobal('Blob', FixtureBlob);
  vi.stubGlobal('URL', FixtureURL);
  return { objectUrls, createObjectURL, revokeObjectURL };
}

interface Harness {
  files: Map<string, string>;
  readText: ReturnType<typeof vi.fn>;
  apply: ReturnType<typeof vi.fn>;
  delayRead(path: string, promise: Promise<string | null>, started?: () => void): void;
  clearReadDelay(path: string): void;
  loader: typeof PluginLoader;
  registry: typeof PluginRegistry;
  preferences: typeof Preferences;
  session: WorkspaceSession;
  databaseName: string;
  objectUrls: string[];
}

let harness: Harness | undefined;
let priorMorrow: Window['morrow'];
let priorPreferences: string | null;
let databaseSequence = 0;

async function createHarness(options: { enabled?: string[]; code?: string } = {}): Promise<Harness> {
  vi.resetModules();
  priorMorrow = window.morrow;
  priorPreferences = localStorage.getItem(PREFERENCES_KEY);

  const files = new Map<string, string>([
    [SETTINGS_FILE, JSON.stringify({ enabled: options.enabled ?? [] })],
    [
      MANIFEST_FILE,
      JSON.stringify({
        id: 'fixture',
        name: 'Synthetic lifecycle fixture',
        version: '1.0.0',
        description: 'Local test fixture.',
        author: 'Test',
      }),
    ],
    [MAIN_FILE, options.code ?? 'export default () => {};'],
  ]);
  const delayedReads = new Map<string, { promise: Promise<string | null>; started?: () => void }>();
  const readText = vi.fn((path: string) => {
    const delayed = delayedReads.get(path);
    if (delayed) {
      delayed.started?.();
      return delayed.promise;
    }
    return Promise.resolve(files.get(path) ?? null);
  });
  const apply = vi.fn(async (operations: unknown) => {
    const results = (operations as Array<{ op: string; path: string; text?: string }>).map((operation) => {
      if (operation.op !== 'write' || typeof operation.text !== 'string')
        return { ok: false, message: 'Unsupported fixture operation.' };
      files.set(operation.path, operation.text);
      return { ok: true };
    });
    return results;
  });
  const vault = {
    readText,
    apply,
    exists: vi.fn(
      async (path: string) =>
        path === PLUGINS_FOLDER || [...files.keys()].some((file) => file.startsWith(`${path}/`)),
    ),
    list: vi.fn(async (path: string) =>
      [...files.keys()]
        .filter((file) => file.startsWith(`${path}/`))
        .map((file) => ({ path: file, size: files.get(file)?.length ?? 0, mtime: 0 })),
    ),
  };
  window.morrow = {
    platform: 'linux',
    version: 'test',
    dataPath: '/synthetic',
    vault,
  } as unknown as NonNullable<Window['morrow']>;
  const moduleUrls = installPluginModuleUrls();

  const preferences = await import('../platform/preferences');
  preferences.setPreferences({ plugins: true });
  const { openRepository } = await import('../../storage/repository');
  const { WorkspaceSession } = await import('../../storage/session');
  const databaseName = `plugin-loader-${databaseSequence++}`;
  const opened = await WorkspaceSession.open(await openRepository(databaseName));
  if (!opened.ok) throw new Error(opened.error);
  const session = opened.value;
  const workspace = await import('../workspace');
  workspace.setSession(session);

  harness = {
    files,
    readText,
    apply,
    delayRead(path, promise, started) {
      delayedReads.set(path, { promise, started });
    },
    clearReadDelay(path) {
      delayedReads.delete(path);
    },
    loader: await import('./index'),
    registry: await import('./registry'),
    preferences,
    session,
    databaseName,
    objectUrls: moduleUrls.objectUrls,
  };
  return harness;
}

async function deleteDatabase(name: string): Promise<void> {
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = request.onerror = request.onblocked = () => resolve();
  });
}

afterEach(async () => {
  harness?.loader.stopPlugins();
  if (harness && !harness.session.isClosed) await harness.session.close();
  if (harness) await deleteDatabase(harness.databaseName);
  harness = undefined;
  document.head.querySelectorAll('style[data-plugin]').forEach((el) => el.remove());
  for (const key of [
    '__morrowActivationGate',
    '__morrowActivationStarted',
    '__morrowActivationCount',
    '__morrowCleanupCount',
    '__morrowOldGate',
    '__morrowOldStarted',
    '__morrowNewStarted',
    '__morrowOldCleanupCount',
    '__morrowCurrentStarted',
    '__morrowFirstGate',
    '__morrowFirstStarted',
    '__morrowOtherActivationCount',
    '__morrowOldApi',
    '__morrowEnabledActivationCount',
    '__morrowReentrantCleanupCount',
    '__morrowReenterStop',
    '__morrowReentrantReload',
    '__morrowReentrantReloadPromise',
  ])
    Reflect.deleteProperty(globalThis, key);
  vi.unstubAllGlobals();
  window.morrow = priorMorrow;
  if (priorPreferences === null) localStorage.removeItem(PREFERENCES_KEY);
  else localStorage.setItem(PREFERENCES_KEY, priorPreferences);
  vi.restoreAllMocks();
});

describe('plugin loader lifecycle (#231)', () => {
  it('deduplicates startup before settings I/O and ignores a stopped pending startup', async () => {
    const h = await createHarness({ enabled: ['fixture'], code: 'export default () => {};' });
    const settingsRead = deferred<string | null>();
    const settingsStarted = deferred<void>();
    h.delayRead(SETTINGS_FILE, settingsRead.promise, () => settingsStarted.resolve());

    const firstStart = h.loader.startPlugins();
    const duplicateStart = h.loader.startPlugins();
    await settingsStarted.promise;

    expect(duplicateStart).toBe(firstStart);
    expect(h.readText.mock.calls.filter(([path]) => path === SETTINGS_FILE)).toHaveLength(1);
    h.loader.stopPlugins();
    settingsRead.resolve(JSON.stringify({ enabled: ['fixture'] }));
    await Promise.all([firstStart, duplicateStart]);

    expect(h.readText).not.toHaveBeenCalledWith(MAIN_FILE);
    expect(h.objectUrls).toEqual([]);
    expect(h.registry.pluginActions()).toEqual([]);
    expect(h.registry.pluginBlocks()).toEqual([]);
    expect(await h.loader.listPlugins()).toMatchObject([
      { id: 'fixture', enabled: true, loaded: false, error: null },
    ]);
  });

  it('invalidates a main.js read as soon as disable is requested', async () => {
    const h = await createHarness({ enabled: ['fixture'], code: 'export default () => {};' });
    const sourceRead = deferred<string | null>();
    const sourceStarted = deferred<void>();
    h.delayRead(MAIN_FILE, sourceRead.promise, () => sourceStarted.resolve());

    const startup = h.loader.startPlugins();
    await sourceStarted.promise;
    const settingsRead = deferred<string | null>();
    const settingsStarted = deferred<void>();
    h.delayRead(SETTINGS_FILE, settingsRead.promise, () => settingsStarted.resolve());
    const disabled = h.loader.setPluginEnabled('fixture', false);
    await settingsStarted.promise;
    sourceRead.resolve('export default () => { throw new Error("must not activate"); };');
    await startup;
    const restart = h.loader.startPlugins();
    settingsRead.resolve(JSON.stringify({ enabled: ['fixture'] }));
    h.clearReadDelay(SETTINGS_FILE);
    await Promise.all([disabled, restart]);

    expect(h.objectUrls).toEqual([]);
    expect(h.registry.pluginActions()).toEqual([]);
    expect(h.registry.pluginBlocks()).toEqual([]);
    expect(JSON.parse(h.files.get(SETTINGS_FILE) ?? '{}')).toEqual({ enabled: [] });
    expect(await h.loader.listPlugins()).toMatchObject([
      { id: 'fixture', enabled: false, loaded: false, error: null },
    ]);
  });

  it('continues the startup batch for unrelated enabled plugins after one ID is disabled', async () => {
    const h = await createHarness({
      enabled: ['fixture', 'other'],
      code: 'export default () => { throw new Error("must not activate"); };',
    });
    h.files.set(
      `${PLUGINS_FOLDER}/other/manifest.json`,
      JSON.stringify({
        id: 'other',
        name: 'Other synthetic fixture',
        version: '1.0.0',
        description: 'Local test fixture.',
        author: 'Test',
      }),
    );
    h.files.set(
      `${PLUGINS_FOLDER}/other/main.js`,
      `export default (morrow) => {
        globalThis.__morrowOtherActivationCount++;
        morrow.commands.add({ id: 'other', name: 'Other', run: () => {} });
        morrow.slash.add({ id: 'other-block', title: 'Other block', markdown: 'hi' });
      };`,
    );
    const sourceRead = deferred<string | null>();
    const sourceStarted = deferred<void>();
    h.delayRead(MAIN_FILE, sourceRead.promise, () => sourceStarted.resolve());
    pluginGlobals().__morrowOtherActivationCount = 0;

    const startup = h.loader.startPlugins();
    await sourceStarted.promise;
    await h.loader.setPluginEnabled('fixture', false);
    sourceRead.resolve('export default () => { throw new Error("must not activate"); };');
    await startup;

    expect(pluginGlobals().__morrowOtherActivationCount).toBe(1);
    expect(h.registry.pluginActions().map((action) => action.id)).toEqual(['plugin:other:other']);
    expect(h.registry.pluginBlocks().map((block) => block.id)).toEqual(['plugin:other:other-block']);
    expect(await h.loader.listPlugins()).toMatchObject([
      { id: 'fixture', enabled: false, loaded: false, error: null },
      { id: 'other', enabled: true, loaded: true, error: null },
    ]);
  });

  it('reconciles a persisted enable with the fresh startup after stop while preserving unrelated plugins', async () => {
    const h = await createHarness({
      enabled: ['other'],
      code: 'export default () => { globalThis.__morrowEnabledActivationCount++; };',
    });
    h.files.set(
      `${PLUGINS_FOLDER}/other/manifest.json`,
      JSON.stringify({ id: 'other', name: 'Other', version: '1.0.0', description: '', author: 'Test' }),
    );
    h.files.set(
      `${PLUGINS_FOLDER}/other/main.js`,
      'export default () => { globalThis.__morrowOtherActivationCount++; };',
    );
    pluginGlobals().__morrowEnabledActivationCount = 0;
    pluginGlobals().__morrowOtherActivationCount = 0;

    const writeStarted = deferred<void>();
    const writeGate = deferred<void>();
    h.apply.mockImplementationOnce(async (operations) => {
      const result = (operations as Array<{ op: string; path: string; text?: string }>).map((operation) => {
        if (operation.op !== 'write' || typeof operation.text !== 'string')
          return { ok: false, message: 'Unsupported fixture operation.' };
        h.files.set(operation.path, operation.text);
        return { ok: true };
      });
      writeStarted.resolve();
      await writeGate.promise;
      return result;
    });

    const enabling = h.loader.setPluginEnabled('fixture', true);
    await writeStarted.promise;
    expect(JSON.parse(h.files.get(SETTINGS_FILE) ?? '{}')).toMatchObject({ enabled: ['fixture', 'other'] });

    h.preferences.setPreferences({ plugins: false });
    h.loader.stopPlugins();
    h.preferences.setPreferences({ plugins: true });
    await h.loader.startPlugins();

    expect(pluginGlobals().__morrowEnabledActivationCount).toBe(0);
    expect(pluginGlobals().__morrowOtherActivationCount).toBe(1);

    writeGate.resolve();
    await enabling;

    expect(pluginGlobals().__morrowEnabledActivationCount).toBe(1);
    expect(pluginGlobals().__morrowOtherActivationCount).toBe(1);
    expect(await h.loader.listPlugins()).toMatchObject([
      { id: 'fixture', enabled: true, loaded: true, error: null },
      { id: 'other', enabled: true, loaded: true, error: null },
    ]);
  });

  it('restarts a persisted enable in the fresh lifecycle while its earlier activation is held', async () => {
    const h = await createHarness({
      code: `export default async (morrow) => {
        globalThis.__morrowActivationCount++;
        const generation = globalThis.__morrowActivationCount;
        morrow.commands.add({ id: 'shared', name: 'Instance ' + generation, run: () => {} });
        if (generation === 1) {
          globalThis.__morrowOldStarted();
          await globalThis.__morrowOldGate;
          return () => { globalThis.__morrowOldCleanupCount++; };
        }
        globalThis.__morrowNewStarted();
      };`,
    });
    const oldStarted = deferred<void>();
    const oldGate = deferred<void>();
    const newStarted = deferred<void>();
    pluginGlobals().__morrowActivationCount = 0;
    pluginGlobals().__morrowOldCleanupCount = 0;
    pluginGlobals().__morrowOldStarted = () => oldStarted.resolve();
    pluginGlobals().__morrowOldGate = oldGate.promise;
    pluginGlobals().__morrowNewStarted = () => newStarted.resolve();

    const enabling = h.loader.setPluginEnabled('fixture', true);
    await oldStarted.promise;
    expect(JSON.parse(h.files.get(SETTINGS_FILE) ?? '{}')).toMatchObject({ enabled: ['fixture'] });

    h.preferences.setPreferences({ plugins: false });
    h.loader.stopPlugins();
    h.preferences.setPreferences({ plugins: true });
    await h.loader.startPlugins();
    await newStarted.promise;

    expect(pluginGlobals().__morrowActivationCount).toBe(2);
    expect(h.registry.pluginActions().map((action) => action.label)).toEqual(['Instance 2']);

    oldGate.resolve();
    await enabling;

    expect(pluginGlobals().__morrowOldCleanupCount).toBe(1);
    expect(h.registry.pluginActions().map((action) => action.label)).toEqual(['Instance 2']);
    expect(await h.loader.listPlugins()).toMatchObject([
      { id: 'fixture', enabled: true, loaded: true, error: null },
    ]);
  });

  it('restores persisted enabled state after a held disable write fails during a fresh start', async () => {
    const h = await createHarness({
      enabled: ['fixture'],
      code: `export default (morrow) => {
        globalThis.__morrowActivationCount++;
        morrow.commands.add({
          id: 'instance',
          name: 'Instance ' + globalThis.__morrowActivationCount,
          run: () => {},
        });
      };`,
    });
    pluginGlobals().__morrowActivationCount = 0;
    await h.loader.startPlugins();
    expect(pluginGlobals().__morrowActivationCount).toBe(1);

    const writeStarted = deferred<void>();
    const writeGate = deferred<void>();
    h.apply.mockImplementationOnce(async () => {
      writeStarted.resolve();
      await writeGate.promise;
      return [{ ok: false, message: 'synthetic disable write failure' }];
    });
    const disabling = h.loader.setPluginEnabled('fixture', false);
    await writeStarted.promise;

    h.preferences.setPreferences({ plugins: false });
    h.loader.stopPlugins();
    h.preferences.setPreferences({ plugins: true });
    await h.loader.startPlugins();
    expect(pluginGlobals().__morrowActivationCount).toBe(1);

    writeGate.resolve();
    await expect(disabling).rejects.toThrow('synthetic disable write failure');

    expect(JSON.parse(h.files.get(SETTINGS_FILE) ?? '{}')).toMatchObject({ enabled: ['fixture'] });
    expect(pluginGlobals().__morrowActivationCount).toBe(2);
    expect(h.registry.pluginActions().map((action) => action.label)).toEqual(['Instance 2']);
    expect(await h.loader.listPlugins()).toMatchObject([
      { id: 'fixture', enabled: true, loaded: true, error: null },
    ]);
  });

  it('does not publish an activation error when cleanup synchronously stops its generation', async () => {
    const h = await createHarness({
      code: `export default (morrow) => {
        morrow.register(() => {
          globalThis.__morrowReentrantCleanupCount++;
          globalThis.__morrowReenterStop();
        });
        throw new Error('stale activation error');
      };`,
    });
    pluginGlobals().__morrowReentrantCleanupCount = 0;
    pluginGlobals().__morrowReenterStop = () => h.loader.stopPlugins();

    await h.loader.setPluginEnabled('fixture', true);

    expect(pluginGlobals().__morrowReentrantCleanupCount).toBe(1);
    expect(await h.loader.listPlugins()).toMatchObject([
      { id: 'fixture', enabled: true, loaded: false, error: null },
    ]);
  });

  it('does not publish a stale error when failure cleanup reentrantly reloads the same ID', async () => {
    const h = await createHarness({
      enabled: ['fixture'],
      code: `export default (morrow) => {
        globalThis.__morrowActivationCount++;
        const generation = globalThis.__morrowActivationCount;
        morrow.commands.add({ id: 'shared', name: 'Generation ' + generation, run: () => {} });
        if (generation === 1) {
          morrow.register(() => {
            globalThis.__morrowCleanupCount++;
            globalThis.__morrowReentrantReloadPromise = globalThis.__morrowReentrantReload();
          });
          throw new Error('stale activation error');
        }
      };`,
    });
    const settingsStarted = deferred<void>();
    const settingsGate = deferred<string | null>();
    pluginGlobals().__morrowActivationCount = 0;
    pluginGlobals().__morrowCleanupCount = 0;
    pluginGlobals().__morrowReentrantReload = () => {
      h.delayRead(SETTINGS_FILE, settingsGate.promise, () => settingsStarted.resolve());
      return h.loader.reloadPlugin('fixture');
    };

    const startup = h.loader.startPlugins();
    await settingsStarted.promise;
    h.clearReadDelay(SETTINGS_FILE);
    await startup;
    expect(pluginGlobals().__morrowCleanupCount).toBe(1);
    expect(h.registry.pluginActions()).toEqual([]);
    expect(await h.loader.listPlugins()).toMatchObject([
      { id: 'fixture', enabled: true, loaded: false, error: null },
    ]);

    settingsGate.resolve(JSON.stringify({ enabled: ['fixture'] }));
    await pluginGlobals().__morrowReentrantReloadPromise;
    expect(h.registry.pluginActions().map((action) => action.label)).toEqual(['Generation 2']);
    expect(await h.loader.listPlugins()).toMatchObject([
      { id: 'fixture', enabled: true, loaded: true, error: null },
    ]);
  });

  it('revokes captured API calls and disposes late activation cleanup once after disable', async () => {
    const h = await createHarness({
      code: `export default async (morrow) => {
        globalThis.__morrowOldApi = morrow;
        const removeCmd = morrow.commands.add({ id: 'early', name: 'Early', run: () => {} });
        const removeSlash = morrow.slash.add({ id: 'early-slash', title: 'Early slash', markdown: 'x' });
        morrow.styles.add('.early { color: red; }');
        globalThis.__morrowActivationStarted();
        await globalThis.__morrowActivationGate;
        try { morrow.commands.add({ id: 'late', name: 'Late', run: () => {} }); } catch {}
        try { morrow.slash.add({ id: 'late-slash', title: 'Late slash', markdown: 'y' }); } catch {}
        try { morrow.styles.add('.late { color: blue; }'); } catch {}
        try { morrow.onChange(() => {}); } catch {}
        return () => { globalThis.__morrowCleanupCount++; removeCmd(); removeSlash(); };
      };`,
    });
    const started = deferred<void>();
    const activationGate = deferred<void>();
    pluginGlobals().__morrowActivationStarted = () => started.resolve();
    pluginGlobals().__morrowActivationGate = activationGate.promise;
    pluginGlobals().__morrowCleanupCount = 0;
    const subscribe = vi.spyOn(h.session, 'subscribe');

    const enabling = h.loader.setPluginEnabled('fixture', true);
    await started.promise;
    expect(h.registry.pluginActions().map((action) => action.id)).toEqual(['plugin:fixture:early']);
    expect(h.registry.pluginBlocks().map((block) => block.id)).toEqual(['plugin:fixture:early-slash']);
    expect(document.head.querySelectorAll('style[data-plugin="fixture"]')).toHaveLength(1);

    const disabling = h.loader.setPluginEnabled('fixture', false);
    await disabling;
    expect(h.registry.pluginActions()).toEqual([]);
    expect(h.registry.pluginBlocks()).toEqual([]);
    expect(document.head.querySelectorAll('style[data-plugin="fixture"]')).toHaveLength(0);

    const oldApi = pluginGlobals().__morrowOldApi as {
      commands: { add(command: { id: string; name: string; run(): void }): unknown };
      slash: { add(item: { id: string; title: string; markdown?: string }): unknown };
      styles: { add(css: string): unknown };
      onChange(listener: () => void): unknown;
    };
    expect(() => oldApi.commands.add({ id: 'late-direct', name: 'Late direct', run: () => {} })).toThrow(
      /no longer active/i,
    );
    expect(() =>
      oldApi.slash.add({ id: 'late-direct-slash', title: 'Late direct slash', markdown: 'z' }),
    ).toThrow(/no longer active/i);
    expect(() => oldApi.styles.add('.late-direct {}')).toThrow(/no longer active/i);
    expect(() => oldApi.onChange(() => {})).toThrow(/no longer active/i);
    expect(subscribe).not.toHaveBeenCalled();

    activationGate.resolve();
    await enabling;

    expect(pluginGlobals().__morrowCleanupCount).toBe(1);
    expect(h.registry.pluginActions()).toEqual([]);
    expect(h.registry.pluginBlocks()).toEqual([]);
    expect(document.head.querySelectorAll('style[data-plugin="fixture"]')).toHaveLength(0);
    expect(await h.loader.listPlugins()).toMatchObject([
      { id: 'fixture', enabled: false, loaded: false, error: null },
    ]);
  });

  it('keeps a completed plugin active when disabling cannot persist', async () => {
    const h = await createHarness({
      code: `export default (morrow) => {
        morrow.commands.add({ id: 'active', name: 'Active', run: () => {} });
      };`,
    });
    await h.loader.setPluginEnabled('fixture', true);
    expect(h.registry.pluginActions().map((action) => action.id)).toEqual(['plugin:fixture:active']);
    h.apply.mockImplementationOnce(async () => [{ ok: false, message: 'synthetic settings write failure' }]);

    await expect(h.loader.setPluginEnabled('fixture', false)).rejects.toThrow(
      'synthetic settings write failure',
    );

    expect(h.registry.pluginActions().map((action) => action.id)).toEqual(['plugin:fixture:active']);
    expect(await h.loader.listPlugins()).toMatchObject([
      { id: 'fixture', enabled: true, loaded: true, error: null },
    ]);
  });

  it('does not reload when plugins are disallowed or the persisted plugin setting is off', async () => {
    const h = await createHarness({
      code: 'export default () => { throw new Error("must not activate"); };',
    });
    h.preferences.setPreferences({ plugins: false });
    await h.loader.reloadPlugin('fixture');
    h.preferences.setPreferences({ plugins: true });
    await h.loader.reloadPlugin('fixture');

    expect(h.readText).not.toHaveBeenCalledWith(MAIN_FILE);
    expect(h.objectUrls).toEqual([]);
    expect(h.registry.pluginActions()).toEqual([]);
    expect(await h.loader.listPlugins()).toMatchObject([
      { id: 'fixture', enabled: false, loaded: false, error: null },
    ]);
  });

  it('runs late cleanup from a reloaded generation without removing the new instance command or slash item', async () => {
    const h = await createHarness({
      code: `export default async (morrow) => {
        globalThis.__morrowActivationCount++;
        const generation = globalThis.__morrowActivationCount;
        const removeCmd = morrow.commands.add({ id: 'shared', name: 'Instance ' + generation, run: () => {} });
        const removeSlash = morrow.slash.add({ id: 'shared-slash', title: 'Slash ' + generation, markdown: 'g' + generation });
        if (generation === 1) {
          globalThis.__morrowOldStarted();
          await globalThis.__morrowOldGate;
          return () => { globalThis.__morrowOldCleanupCount++; removeCmd(); removeSlash(); };
        }
        globalThis.__morrowNewStarted();
      };`,
    });
    const oldStarted = deferred<void>();
    const oldGate = deferred<void>();
    const newStarted = deferred<void>();
    pluginGlobals().__morrowActivationCount = 0;
    pluginGlobals().__morrowOldCleanupCount = 0;
    pluginGlobals().__morrowOldStarted = () => oldStarted.resolve();
    pluginGlobals().__morrowOldGate = oldGate.promise;
    pluginGlobals().__morrowNewStarted = () => newStarted.resolve();

    const firstLoad = h.loader.setPluginEnabled('fixture', true);
    await oldStarted.promise;
    const reload = h.loader.reloadPlugin('fixture');
    await newStarted.promise;
    await reload;
    expect(h.registry.pluginActions().map((action) => action.label)).toEqual(['Instance 2']);
    expect(h.registry.pluginBlocks().map((block) => block.title)).toEqual(['Slash 2']);

    oldGate.resolve();
    await firstLoad;

    expect(pluginGlobals().__morrowOldCleanupCount).toBe(1);
    expect(h.registry.pluginActions().map((action) => action.label)).toEqual(['Instance 2']);
    expect(h.registry.pluginBlocks().map((block) => block.title)).toEqual(['Slash 2']);
    expect(await h.loader.listPlugins()).toMatchObject([
      { id: 'fixture', enabled: true, loaded: true, error: null },
    ]);
  });

  it('does not let a late activation rejection replace the current generation error', async () => {
    const h = await createHarness({
      code: `export default async (morrow) => {
        globalThis.__morrowActivationCount++;
        if (globalThis.__morrowActivationCount === 1) {
          globalThis.__morrowFirstStarted();
          await globalThis.__morrowFirstGate;
          throw new Error('stale activation error');
        }
        if (globalThis.__morrowActivationCount === 2) {
          morrow.commands.add({ id: 'current', name: 'Current', run: () => {} });
          globalThis.__morrowCurrentStarted();
          return;
        }
        throw new Error('current activation error');
      };`,
    });
    const firstStarted = deferred<void>();
    const firstGate = deferred<void>();
    const currentStarted = deferred<void>();
    pluginGlobals().__morrowActivationCount = 0;
    pluginGlobals().__morrowFirstStarted = () => firstStarted.resolve();
    pluginGlobals().__morrowFirstGate = firstGate.promise;
    pluginGlobals().__morrowCurrentStarted = () => currentStarted.resolve();

    const firstLoad = h.loader.setPluginEnabled('fixture', true);
    await firstStarted.promise;
    const reload = h.loader.reloadPlugin('fixture');
    await currentStarted.promise;
    await reload;
    expect(h.registry.pluginActions().map((action) => action.label)).toEqual(['Current']);

    await h.loader.reloadPlugin('fixture');
    expect(await h.loader.listPlugins()).toMatchObject([
      { id: 'fixture', enabled: true, loaded: false, error: 'current activation error' },
    ]);
    firstGate.resolve();
    await firstLoad;

    expect(h.registry.pluginActions()).toEqual([]);
    expect(await h.loader.listPlugins()).toMatchObject([
      { id: 'fixture', enabled: true, loaded: false, error: 'current activation error' },
    ]);
  });
});
