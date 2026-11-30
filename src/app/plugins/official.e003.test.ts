// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { docToMarkdown } from '../../core/markdown/serialize';
import { markdownToDoc } from '../../core/markdown/parse';
import {
  E003_ELECTRON_EDITABLE,
  E003_ELECTRON_EDITABLE_PATH,
  E003_NATIVE_23_DATABASE,
  E003_NATIVE_23_DATABASE_PATH,
  E003_NATIVE_23_ROW,
  E003_NATIVE_23_ROW_PATH,
  E003_PILOT_22_DATABASE,
  E003_PILOT_22_DATABASE_PATH,
  E003_PILOT_22_EDITABLE,
  E003_PILOT_22_EDITABLE_PATH,
  E003_PILOT_22_LINKED_VIEW,
  E003_PILOT_22_LINKED_VIEW_PATH,
  E003_PILOT_22_ROW,
  E003_PILOT_22_ROW_PATH,
} from '../../storage/fixtures/e003-fork-compatibility';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import type * as Preferences from '../platform/preferences';
import type * as Workspace from '../workspace';
import type * as PluginLoader from './index';
import type * as PluginRegistry from './registry';

const PLUGINS_FOLDER = '.morrow/plugins';
const SETTINGS_FILE = '.morrow/plugins.json';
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

type OfficialGlobals = typeof globalThis & {
  __officialWordCountCleanup?: number;
  __officialWordCountChanges?: number;
  __officialWordCountNotices?: string[];
  __officialWordCountVersion?: number;
  __officialVaultASlowStarted?: () => void;
  __officialVaultASlowGate?: Promise<void>;
  __officialVaultASlowCleanup?: number;
  __officialVaultASlowApi?: unknown;
  __officialVaultASlowLateError?: string;
  __officialBrokenCleanup?: number;
};

function globals(): OfficialGlobals {
  return globalThis as OfficialGlobals;
}

function installModuleUrls() {
  const NativeBlob = globalThis.Blob;
  const NativeURL = globalThis.URL;
  let seq = 0;

  class SyntheticBlob extends NativeBlob {
    readonly source: string;
    constructor(parts: BlobPart[], options?: BlobPropertyBag) {
      super(parts, options);
      this.source = parts.map((part) => (typeof part === 'string' ? part : '')).join('');
    }
  }

  const createObjectURL = vi.fn(
    (blob: SyntheticBlob) =>
      `data:text/javascript;charset=utf-8,${encodeURIComponent(blob.source)}#official-e003-${seq++}`,
  );
  const revokeObjectURL = vi.fn();
  const SyntheticURL = class extends NativeURL {};
  Object.defineProperties(SyntheticURL, {
    createObjectURL: { value: createObjectURL },
    revokeObjectURL: { value: revokeObjectURL },
  });
  vi.stubGlobal('Blob', SyntheticBlob);
  vi.stubGlobal('URL', SyntheticURL);
}

interface VaultHandle {
  memory: MemoryVault;
  session: WorkspaceSession;
  desktopVault: {
    readText(path: string): Promise<string | null>;
    apply: MemoryVault['apply'];
    exists(path: string): Promise<boolean>;
    list(path: string): Promise<Array<{ path: string; size: number; mtime: number }>>;
    reveal: ReturnType<typeof vi.fn>;
  };
}

let idCounter = 0;
const nextId = () => `official-e003-${++idCounter}`;

function toDesktopVault(memory: MemoryVault): VaultHandle['desktopVault'] {
  return {
    readText: (path) => memory.readText(path),
    apply: (ops) => memory.apply(ops),
    exists: (path) => memory.exists(path),
    list: (path) => memory.listFiles(path),
    reveal: vi.fn(async () => {}),
  };
}

async function openSyntheticVault(
  initialFiles: Record<string, string>,
  workspace: typeof Workspace,
): Promise<VaultHandle> {
  const memory = new MemoryVault(initialFiles);
  const repository = new VaultRepository(memory, nextId);
  const opened = await WorkspaceSession.open(repository);
  if (!opened.ok) throw new Error(opened.error);
  const session = opened.value;
  const desktopVault = toDesktopVault(memory);
  if (window.morrow) {
    window.morrow.vault = desktopVault as unknown as NonNullable<Window['morrow']>['vault'];
  }
  workspace.setSession(session);
  return { memory, session, desktopVault };
}

let priorMorrow: Window['morrow'];
let priorPreferences: string | null;
const openSessions: WorkspaceSession[] = [];
let activeLoader: typeof PluginLoader | undefined;

async function setupEnv() {
  vi.resetModules();
  priorMorrow = window.morrow;
  priorPreferences = localStorage.getItem(PREFERENCES_KEY);
  installModuleUrls();
  window.morrow = {
    platform: 'windows',
    version: '2.3.0',
    dataPath: '/synthetic-e003',
  } as unknown as NonNullable<Window['morrow']>;
  const preferences: typeof Preferences = await import('../platform/preferences');
  preferences.setPreferences({ plugins: true });
  const workspace: typeof Workspace = await import('../workspace');
  const loader: typeof PluginLoader = await import('./index');
  const registry: typeof PluginRegistry = await import('./registry');
  activeLoader = loader;
  return { preferences, workspace, loader, registry };
}

afterEach(async () => {
  activeLoader?.stopPlugins();
  activeLoader = undefined;
  while (openSessions.length > 0) {
    const s = openSessions.pop()!;
    if (!s.isClosed) await s.close();
  }
  document.head.querySelectorAll('style[data-plugin]').forEach((el) => el.remove());
  for (const key of [
    '__officialWordCountCleanup',
    '__officialWordCountChanges',
    '__officialWordCountNotices',
    '__officialWordCountVersion',
    '__officialVaultASlowStarted',
    '__officialVaultASlowGate',
    '__officialVaultASlowCleanup',
    '__officialVaultASlowApi',
    '__officialVaultASlowLateError',
    '__officialBrokenCleanup',
  ])
    Reflect.deleteProperty(globalThis, key);
  vi.unstubAllGlobals();
  window.morrow = priorMorrow;
  if (priorPreferences === null) localStorage.removeItem(PREFERENCES_KEY);
  else localStorage.setItem(PREFERENCES_KEY, priorPreferences);
  vi.restoreAllMocks();
});

describe('official 2.3.0 plugin lifecycle & Polaris built-in isolation (#358)', () => {
  it('runs the full official plugin lifecycle: install, enable, use SDK, reload, and disable', async () => {
    const env = await setupEnv();
    const vault = await openSyntheticVault(
      {
        'Notes/Sample.md': '# Sample\n\nOne two three four words.\n',
        [`${PLUGINS_FOLDER}/word-count/manifest.json`]: JSON.stringify({
          id: 'word-count',
          name: 'Word count',
          version: '1.0.0',
          description: 'Counts words on pages.',
          author: 'Official SDK Test',
        }),
        [`${PLUGINS_FOLDER}/word-count/main.js`]: `export default async function (morrow) {
          globalThis.__officialWordCountVersion = 1;
          globalThis.__officialWordCountChanges = 0;
          const saved = await morrow.storage.get();
          await morrow.storage.set({ ...(saved ?? {}), runs: ((saved && saved.runs) || 0) + 1 });
          morrow.styles.add('.word-count-badge { opacity: 0.9; }');
          morrow.commands.add({
            id: 'count',
            name: 'Count words',
            shortcut: 'Mod+Shift+W',
            run: () => {
              const all = morrow.pages.list();
              const target = all.find((p) => p.title === 'Sample');
              const text = target ? morrow.pages.read(target.id) : '';
              const words = (text ?? '').split(/\\s+/).filter(Boolean).length;
              globalThis.__officialWordCountNotices.push('v1:' + words);
              morrow.notice('v1:' + words);
            },
          });
          morrow.slash.add({
            id: 'word-summary',
            title: 'Word summary',
            description: 'Inserts a summary',
            markdown: 'Summary block',
          });
          morrow.onChange(() => {
            globalThis.__officialWordCountChanges++;
          });
          return () => {
            globalThis.__officialWordCountCleanup = (globalThis.__officialWordCountCleanup || 0) + 1;
          };
        }`,
      },
      env.workspace,
    );
    openSessions.push(vault.session);
    globals().__officialWordCountCleanup = 0;
    globals().__officialWordCountNotices = [];

    // 1. Installed, disabled by default
    await env.loader.startPlugins();
    expect(await env.loader.listPlugins()).toEqual([
      {
        id: 'word-count',
        name: 'Word count',
        version: '1.0.0',
        description: 'Counts words on pages.',
        author: 'Official SDK Test',
        enabled: false,
        loaded: false,
        error: null,
      },
    ]);
    expect(env.registry.pluginActions()).toEqual([]);
    expect(env.registry.pluginBlocks()).toEqual([]);

    // 2. Enable: activates, registers command/slash/style/onChange, persists plugins.json & data.json
    await env.loader.setPluginEnabled('word-count', true);
    expect(globals().__officialWordCountVersion).toBe(1);
    expect(JSON.parse(vault.memory.text(SETTINGS_FILE) ?? '{}')).toEqual({ enabled: ['word-count'] });
    expect(JSON.parse(vault.memory.text(`${PLUGINS_FOLDER}/word-count/data.json`) ?? '{}')).toEqual({
      runs: 1,
    });
    expect(env.registry.pluginActions().map((a) => a.id)).toEqual(['plugin:word-count:count']);
    expect(env.registry.pluginBlocks().map((b) => b.id)).toEqual(['plugin:word-count:word-summary']);
    expect(document.head.querySelectorAll('style[data-plugin="word-count"]')).toHaveLength(1);

    // Run registered command and verify onChange reacts to page edits
    const sampleId = Object.keys(vault.session.getState().pages).find(
      (id) => vault.session.getState().pages[id]?.title === 'Sample',
    )!;
    env.registry.pluginActions()[0]!.run({ pageId: sampleId });
    expect(globals().__officialWordCountNotices).toEqual(['v1:7']);
    env.workspace.run({
      type: 'page.setDoc',
      id: sampleId,
      doc: markdownToDoc('Updated two words'),
      now: Date.now(),
    });
    expect(globals().__officialWordCountChanges).toBe(1);

    // 3. Reload after updating main.js: v1 cleans up cleanly, v2 becomes active
    vault.memory.files.set(
      `${PLUGINS_FOLDER}/word-count/main.js`,
      `export default function (morrow) {
        globalThis.__officialWordCountVersion = 2;
        morrow.styles.add('.word-count-badge-v2 { opacity: 1; }');
        morrow.commands.add({
          id: 'count',
          name: 'Count words v2',
          run: () => { globalThis.__officialWordCountNotices.push('v2'); },
        });
        return () => {
          globalThis.__officialWordCountCleanup = (globalThis.__officialWordCountCleanup || 0) + 1;
        };
      }`,
    );
    await env.loader.reloadPlugin('word-count');
    expect(globals().__officialWordCountCleanup).toBe(1);
    expect(globals().__officialWordCountVersion).toBe(2);
    expect(env.registry.pluginActions().map((a) => a.label)).toEqual(['Count words v2']);
    expect(env.registry.pluginBlocks()).toEqual([]);
    expect(document.head.querySelectorAll('style[data-plugin="word-count"]')).toHaveLength(1);
    expect(document.head.querySelector('style[data-plugin="word-count"]')?.textContent).toContain('v2');
    // Old onChange listener from v1 must no longer fire
    env.workspace.run({
      type: 'page.setDoc',
      id: sampleId,
      doc: markdownToDoc('Updated again'),
      now: Date.now(),
    });
    expect(globals().__officialWordCountChanges).toBe(1);
    env.registry.pluginActions()[0]!.run({ pageId: sampleId });
    expect(globals().__officialWordCountNotices).toEqual(['v1:7', 'v2']);

    // 4. Disable: tears down v2 completely and updates plugins.json
    await env.loader.setPluginEnabled('word-count', false);
    expect(globals().__officialWordCountCleanup).toBe(2);
    expect(env.registry.pluginActions()).toEqual([]);
    expect(env.registry.pluginBlocks()).toEqual([]);
    expect(document.head.querySelectorAll('style[data-plugin="word-count"]')).toHaveLength(0);
    expect(JSON.parse(vault.memory.text(SETTINGS_FILE) ?? '{}')).toEqual({ enabled: [] });
    expect(await env.loader.listPlugins()).toMatchObject([
      { id: 'word-count', enabled: false, loaded: false, error: null },
    ]);
  });

  it('cancels in-flight activation and isolates state/commands/errors across a vault switch', async () => {
    const env = await setupEnv();
    const slowStarted = deferred<void>();
    const slowGate = deferred<void>();
    globals().__officialVaultASlowStarted = () => slowStarted.resolve();
    globals().__officialVaultASlowGate = slowGate.promise;
    globals().__officialVaultASlowCleanup = 0;

    const vaultA = await openSyntheticVault(
      {
        [SETTINGS_FILE]: JSON.stringify({ enabled: ['alpha', 'broken', 'slow'] }),
        [`${PLUGINS_FOLDER}/alpha/manifest.json`]: JSON.stringify({
          id: 'alpha',
          name: 'Alpha A',
          version: '1.0.0',
        }),
        [`${PLUGINS_FOLDER}/alpha/main.js`]: `export default (morrow) => {
          morrow.styles.add('.vault-a-only {}');
          morrow.commands.add({ id: 'cmd', name: 'Alpha Cmd', run: () => {} });
          morrow.slash.add({ id: 'blk', title: 'Alpha Block', markdown: 'A' });
        };`,
        [`${PLUGINS_FOLDER}/broken/manifest.json`]: JSON.stringify({
          id: 'broken',
          name: 'Broken A',
          version: '1.0.0',
        }),
        [`${PLUGINS_FOLDER}/broken/main.js`]: `export default () => { throw new Error('Vault A broken plugin'); };`,
        [`${PLUGINS_FOLDER}/slow/manifest.json`]: JSON.stringify({
          id: 'slow',
          name: 'Slow A',
          version: '1.0.0',
        }),
        [`${PLUGINS_FOLDER}/slow/main.js`]: `export default async (morrow) => {
          globalThis.__officialVaultASlowApi = morrow;
          morrow.commands.add({ id: 'slow-early', name: 'Slow Early', run: () => {} });
          globalThis.__officialVaultASlowStarted();
          await globalThis.__officialVaultASlowGate;
          try {
            morrow.commands.add({ id: 'slow-late', name: 'Slow Late', run: () => {} });
          } catch (err) {
            globalThis.__officialVaultASlowLateError = err instanceof Error ? err.message : String(err);
          }
          return () => {
            globalThis.__officialVaultASlowCleanup++;
          };
        };`,
      },
      env.workspace,
    );
    openSessions.push(vaultA.session);

    const startA = env.loader.startPlugins();
    await slowStarted.promise;

    expect(env.registry.pluginActions().map((a) => a.id)).toEqual([
      'plugin:alpha:cmd',
      'plugin:slow:slow-early',
    ]);
    expect(document.head.querySelectorAll('style[data-plugin="alpha"]')).toHaveLength(1);

    // Switch from Vault A to Vault B while `slow` is still suspended in activate()
    await vaultA.session.close();
    expect(env.registry.pluginActions()).toEqual([]);
    expect(env.registry.pluginBlocks()).toEqual([]);
    expect(document.head.querySelectorAll('style[data-plugin="alpha"]')).toHaveLength(0);

    const vaultB = await openSyntheticVault(
      {
        [SETTINGS_FILE]: JSON.stringify({ enabled: ['beta'] }),
        [`${PLUGINS_FOLDER}/beta/manifest.json`]: JSON.stringify({
          id: 'beta',
          name: 'Beta B',
          version: '2.0.0',
        }),
        [`${PLUGINS_FOLDER}/beta/main.js`]: `export default (morrow) => {
          morrow.commands.add({ id: 'cmd', name: 'Beta Cmd', run: () => {} });
          morrow.styles.add('.vault-b-only {}');
        };`,
      },
      env.workspace,
    );
    openSessions.push(vaultB.session);
    await env.loader.startPlugins();

    // Release Vault A's suspended activation after Vault B is already running
    slowGate.resolve();
    await startA;

    expect(globals().__officialVaultASlowLateError).toMatch(/no longer active/i);
    expect(globals().__officialVaultASlowCleanup).toBe(1);
    const oldApi = globals().__officialVaultASlowApi as {
      pages: { create(opts: { title: string }): unknown };
    };
    expect(() => oldApi.pages.create({ title: 'Must not leak into Vault B' })).toThrow(
      /no longer active/i,
    );

    expect(env.registry.pluginActions().map((a) => a.id)).toEqual(['plugin:beta:cmd']);
    expect(env.registry.pluginBlocks()).toEqual([]);
    expect(document.head.querySelectorAll('style[data-plugin="alpha"]')).toHaveLength(0);
    expect(document.head.querySelectorAll('style[data-plugin="beta"]')).toHaveLength(1);
    expect(await env.loader.listPlugins()).toEqual([
      {
        id: 'beta',
        name: 'Beta B',
        version: '2.0.0',
        description: '',
        author: '',
        enabled: true,
        loaded: true,
        error: null,
      },
    ]);
  });

  it('contains invalid manifests and activation failures without breaking the workspace or sibling plugins', async () => {
    const env = await setupEnv();
    const vault = await openSyntheticVault(
      {
        'Workspace Note.md': '# Healthy Note\n\nWorkspace keeps working.\n',
        [SETTINGS_FILE]: JSON.stringify({
          enabled: ['bad-json', 'bad-shape', 'bad-export', 'throws-mid-activate', 'healthy'],
        }),
        [`${PLUGINS_FOLDER}/bad-json/manifest.json`]: '{not valid json',
        [`${PLUGINS_FOLDER}/bad-json/main.js`]:
          'export default () => { throw new Error("must not execute invalid manifest"); };',
        [`${PLUGINS_FOLDER}/bad-shape/manifest.json`]: '["array-not-object"]',
        [`${PLUGINS_FOLDER}/bad-shape/main.js`]:
          'export default () => { throw new Error("must not execute array manifest"); };',
        [`${PLUGINS_FOLDER}/bad-export/manifest.json`]: JSON.stringify({
          id: 'bad-export',
          name: 'Bad Export',
          version: '1.0.0',
        }),
        [`${PLUGINS_FOLDER}/bad-export/main.js`]: 'export const value = 42;',
        [`${PLUGINS_FOLDER}/throws-mid-activate/manifest.json`]: JSON.stringify({
          id: 'throws-mid-activate',
          name: 'Throws Mid Activate',
          version: '1.0.0',
        }),
        [`${PLUGINS_FOLDER}/throws-mid-activate/main.js`]: `export default (morrow) => {
          morrow.commands.add({ id: 'partial', name: 'Partial Cmd', run: () => {} });
          morrow.slash.add({ id: 'partial-slash', title: 'Partial Slash', markdown: 'partial' });
          morrow.styles.add('.partial-style {}');
          morrow.register(() => {
            globalThis.__officialBrokenCleanup = (globalThis.__officialBrokenCleanup || 0) + 1;
          });
          throw new Error('boom during activate');
        };`,
        [`${PLUGINS_FOLDER}/healthy/manifest.json`]: JSON.stringify({
          id: 'healthy',
          name: 'Healthy Plugin',
          version: '1.0.0',
        }),
        [`${PLUGINS_FOLDER}/healthy/main.js`]: `export default (morrow) => {
          morrow.commands.add({ id: 'ok', name: 'Healthy Cmd', run: () => {} });
        };`,
      },
      env.workspace,
    );
    openSessions.push(vault.session);
    globals().__officialBrokenCleanup = 0;

    await env.loader.startPlugins();

    // Partial registrations from throwing plugin are rolled back; healthy plugin stays active
    expect(globals().__officialBrokenCleanup).toBe(1);
    expect(env.registry.pluginActions().map((a) => a.id)).toEqual(['plugin:healthy:ok']);
    expect(env.registry.pluginBlocks()).toEqual([]);
    expect(document.head.querySelectorAll('style[data-plugin="throws-mid-activate"]')).toHaveLength(0);

    const listed = await env.loader.listPlugins();
    expect(listed.map((p) => p.id)).toEqual(['bad-export', 'healthy', 'throws-mid-activate']);
    expect(listed).toEqual([
      expect.objectContaining({
        id: 'bad-export',
        enabled: true,
        loaded: false,
        error: 'main.js should export a function as its default.',
      }),
      expect.objectContaining({
        id: 'healthy',
        enabled: true,
        loaded: true,
        error: null,
      }),
      expect.objectContaining({
        id: 'throws-mid-activate',
        enabled: true,
        loaded: false,
        error: 'boom during activate',
      }),
    ]);

    // Workspace remains healthy and writable
    const pageId = Object.keys(vault.session.getState().pages)[0]!;
    const edit = env.workspace.run({
      type: 'page.setDoc',
      id: pageId,
      doc: markdownToDoc('Workspace still edits cleanly.'),
      now: Date.now(),
    });
    expect(edit.ok).toBe(true);
    await vault.session.flush();
    expect(vault.memory.text('Workspace Note.md')).toContain('Workspace still edits cleanly.');
  });

  it('keeps built-in Polaris / #357 compatibility & legacy fallback working with zero Polaris extensions installed', async () => {
    const env = await setupEnv();
    const vault = await openSyntheticVault(
      {
        [E003_ELECTRON_EDITABLE_PATH]: E003_ELECTRON_EDITABLE,
        [E003_PILOT_22_EDITABLE_PATH]: E003_PILOT_22_EDITABLE,
        [E003_PILOT_22_DATABASE_PATH]: E003_PILOT_22_DATABASE,
        [E003_PILOT_22_ROW_PATH]: E003_PILOT_22_ROW,
        [E003_PILOT_22_LINKED_VIEW_PATH]: E003_PILOT_22_LINKED_VIEW,
        [E003_NATIVE_23_DATABASE_PATH]: E003_NATIVE_23_DATABASE,
        [E003_NATIVE_23_ROW_PATH]: E003_NATIVE_23_ROW,
      },
      env.workspace,
    );
    openSessions.push(vault.session);

    // No Polaris plugin folder exists in .morrow/plugins/
    await env.loader.startPlugins();
    const installed = await env.loader.listPlugins();
    expect(installed).toEqual([]);
    expect(installed.some((p) => p.id.startsWith('polaris'))).toBe(false);

    // 1. Legacy Pilot 2.2 note (morrowNoteStyle) & Electron fork note remain editable and preserve YAML
    const state = vault.session.getState();
    const pilotPage = Object.values(state.pages).find((p) => p.title === 'Pilot 2.2 Note')!;
    const electronPage = Object.values(state.pages).find((p) => p.title === 'Legacy Electron Note')!;
    expect(pilotPage).toBeDefined();
    expect(electronPage).toBeDefined();

    const pilotEdit = env.workspace.run({
      type: 'page.setDoc',
      id: pilotPage.id,
      doc: markdownToDoc(
        `${docToMarkdown(state.docs[pilotPage.id]!)}\n\nEdited without Polaris plugin.`,
      ),
      now: Date.now(),
    });
    expect(pilotEdit.ok).toBe(true);
    const electronEdit = env.workspace.run({
      type: 'page.setDoc',
      id: electronPage.id,
      doc: markdownToDoc(
        docToMarkdown(state.docs[electronPage.id]!).replace(
          'Neighbor paragraph before edit.',
          'Neighbor paragraph edited cleanly.',
        ),
      ),
      now: Date.now(),
    });
    expect(electronEdit.ok).toBe(true);
    await vault.session.flush();
    const savedPilot = vault.memory.text(E003_PILOT_22_EDITABLE_PATH) ?? '';
    expect(savedPilot).toContain('morrowNoteStyle:');
    expect(savedPilot).toContain('pilotRevision: r42');
    expect(savedPilot).toContain('Edited without Polaris plugin.');
    const savedElectron = vault.memory.text(E003_ELECTRON_EDITABLE_PATH) ?? '';
    expect(savedElectron).toContain('okfId: okf-note-101 # preserve fork identifier');
    expect(savedElectron).toContain('anchor: &evidence');
    expect(savedElectron).toContain('mirror: *evidence');
    expect(savedElectron).toContain('Preserved paragraph ^legacy-block-1');

    // 2. Legacy Polaris Dados / linked view fallback (#357 protection) works with zero Polaris plugins
    const pilotDb = Object.values(state.pages).find((p) => p.title === 'Pilot Dados')!;
    const pilotRow = Object.values(state.pages).find((p) => p.title === 'Row One')!;
    const pilotView = Object.values(state.pages).find((p) => p.title === 'Pilot Linked View')!;
    expect(vault.session.protectedReasons.get(pilotDb.id)).toMatch(/Polaris Dados/i);
    expect(vault.session.protectedReasons.get(pilotRow.id)).toMatch(/Polaris Dados/i);
    expect(vault.session.protectedReasons.get(pilotView.id)).toMatch(/Morrow block marker/i);
    expect(
      env.workspace.run({
        type: 'page.setDoc',
        id: pilotView.id,
        doc: markdownToDoc('Attempt overwrite'),
        now: Date.now(),
      }).ok,
    ).toBe(false);
    expect(vault.memory.text(E003_PILOT_22_LINKED_VIEW_PATH)).toBe(E003_PILOT_22_LINKED_VIEW);

    // 3. Built-in 2.3.0 database timeline/form + automations work natively without Polaris extensions
    const nativeDb = Object.values(state.pages).find((p) => p.title === 'Projects 2.3')!;
    const nativeRow = Object.values(state.pages).find((p) => p.title === 'Task Alpha')!;
    expect(nativeDb.database?.views.some((v) => v.type === 'timeline')).toBe(true);
    expect(nativeDb.database?.views.some((v) => v.type === 'form')).toBe(true);
    const auto = env.workspace.run({
      type: 'page.setProperties',
      id: nativeRow.id,
      values: { status: 'done' },
      now: Date.now(),
    });
    expect(auto.ok).toBe(true);
    expect(vault.session.getState().pages[nativeRow.id]?.properties.end).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
