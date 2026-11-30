// plugins: javascript in the vault's .morrow/plugins folder, one folder each with a manifest.json and a
// main.js. they run inside morrow with the same reach into your notes it has, so they stay off on each
// computer until turned on there, and each one is turned on by name
import type { Editor, Range } from '@tiptap/core';
import { Puzzle } from 'lucide-react';
import { markdownToDoc } from '../../core/markdown/parse';
import { docToMarkdown } from '../../core/markdown/serialize';
import { displayTitle } from '../../core/model';
import type { PageId } from '../../core/model';
import type { WorkspaceSession } from '../../storage/session';
import { focusedEditor } from '../editor/commits';
import { createPage } from '../operations';
import { desktop } from '../platform/desktop';
import { getPreferences } from '../platform/preferences';
import { activeRoute, openPage } from '../router';
import { toast } from '../ui';
import {
  getSession,
  getState,
  getWorkspaceSessionGeneration,
  run,
  subscribeWorkspaceSession,
} from '../workspace';
import { addPluginAction, addPluginBlock, pluginActions, pluginBlocks } from './registry';

export const PLUGINS_FOLDER = '.morrow/plugins';
const SETTINGS_FILE = '.morrow/plugins.json';
const ID = /^[a-z0-9][\w-]{0,63}$/i;

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
}

export interface PluginInfo extends PluginManifest {
  enabled: boolean;
  loaded: boolean;
  error: string | null;
}

interface Running {
  generation: number;
  active: boolean;
  activated: boolean;
  cleanups: Array<() => void>;
  cleanupWrappers: WeakMap<() => void, () => void>;
}

interface LoadAttempt {
  generation: number;
  promise: Promise<void>;
}

interface StartOperation {
  promise: Promise<void>;
  invalidatedIds: Set<string>;
  pendingAtStart: Set<string>;
}

interface PendingPluginSetting {
  generation: number;
  enabled: boolean;
}

type VaultBridge = NonNullable<NonNullable<typeof desktop>['vault']>;

interface PluginContext {
  vault: VaultBridge | null;
  session: WorkspaceSession | null;
  sessionGeneration: number;
}

const running = new Map<string, Running>();
const loading = new Map<string, LoadAttempt>();
const ownerGenerations = new Map<string, number>();
const pluginActionGenerations = new Map<string, number>();
const pendingPluginSettings = new Map<string, PendingPluginSetting>();
const errors = new Map<string, string>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());
let startOperation: StartOperation | null = null;
let pluginLifecycleGeneration = 0;
let lastStartedLifecycleGeneration: number | null = null;

export function subscribePluginList(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const vault = () => desktop?.vault ?? null;

function currentSession(): WorkspaceSession | null {
  try {
    return getSession();
  } catch {
    return null;
  }
}

function captureContext(): PluginContext {
  return {
    vault: vault(),
    session: currentSession(),
    sessionGeneration: getWorkspaceSessionGeneration(),
  };
}

function isSameContext(context: PluginContext): boolean {
  return (
    vault() === context.vault &&
    currentSession() === context.session &&
    getWorkspaceSessionGeneration() === context.sessionGeneration &&
    !context.session?.isClosed
  );
}

// Switching workspace sessions immediately isolates and tears down plugins from the previous vault.
subscribeWorkspaceSession(() => {
  pendingPluginSettings.clear();
  stopPlugins();
});

async function readJson(path: string, targetVault: VaultBridge | null = vault()): Promise<unknown> {
  try {
    const text = await targetVault?.readText(path);
    return text ? (JSON.parse(text) as unknown) : null;
  } catch {
    return null;
  }
}

async function writeText(
  path: string,
  text: string,
  targetVault: VaultBridge | null = vault(),
): Promise<void> {
  const result = (await targetVault?.apply([{ op: 'write', path, text }])) as Array<{
    ok: boolean;
    message?: string;
  }>;
  const failed = result?.find((item) => !item.ok);
  if (failed) throw new Error(failed.message ?? 'Could not save.');
}

async function enabledIds(targetVault: VaultBridge | null = vault()): Promise<string[]> {
  const raw = (await readJson(SETTINGS_FILE, targetVault)) as { enabled?: unknown } | null;
  return Array.isArray(raw?.enabled) ? raw.enabled.filter((id): id is string => typeof id === 'string') : [];
}

async function readManifest(
  id: string,
  targetVault: VaultBridge | null = vault(),
): Promise<PluginManifest | null> {
  const raw = (await readJson(
    `${PLUGINS_FOLDER}/${id}/manifest.json`,
    targetVault,
  )) as Partial<PluginManifest> | null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = (value: unknown, fallback = '') =>
    typeof value === 'string' ? value.slice(0, 300) : fallback;
  return {
    id,
    name: text(raw.name, id),
    version: text(raw.version),
    description: text(raw.description),
    author: text(raw.author),
  };
}

// every plugin in the vault's folder, turned on or not
export async function listPlugins(): Promise<PluginInfo[]> {
  const api = vault();
  if (!api || !(await api.exists(PLUGINS_FOLDER).catch(() => false))) return [];
  const files = await api.list(PLUGINS_FOLDER).catch(() => []);
  const ids = new Set<string>();
  for (const file of files) {
    const match = /^\.morrow\/plugins\/([^/]+)\/manifest\.json$/.exec(file.path);
    if (match && ID.test(match[1]!)) ids.add(match[1]!);
  }
  const enabled = await enabledIds(api);
  const plugins: PluginInfo[] = [];
  for (const id of [...ids].sort()) {
    const manifest = await readManifest(id, api);
    if (!manifest) continue;
    plugins.push({
      ...manifest,
      enabled: enabled.includes(id),
      loaded: running.has(id),
      error: errors.get(id) ?? null,
    });
  }
  return plugins;
}

function isCurrentLoad(id: string, attempt: LoadAttempt): boolean {
  return loading.get(id) === attempt && ownerGenerations.get(id) === attempt.generation;
}

function registerCleanup(id: string, state: Running, cleanup: () => void): () => void {
  const existing = state.cleanupWrappers.get(cleanup);
  if (existing) return existing;

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    cleanup();
  };
  state.cleanupWrappers.set(cleanup, dispose);
  if (state.active && running.get(id) === state) state.cleanups.push(dispose);
  else dispose();
  return dispose;
}

function unloadState(id: string, state: Running): void {
  if (running.get(id) === state) running.delete(id);
  if (!state.active) return;
  state.active = false;
  for (const cleanup of state.cleanups.splice(0).reverse()) {
    try {
      cleanup();
    } catch {
      // a plugin that fails to tidy up is still turned off
    }
  }
}

function invalidatePlugin(id: string): number {
  const generation = (ownerGenerations.get(id) ?? 0) + 1;
  ownerGenerations.set(id, generation);
  loading.delete(id);
  errors.delete(id);
  const state = running.get(id);
  if (state) unloadState(id, state);
  return generation;
}

function cancelPendingLoad(id: string): void {
  const generation = (ownerGenerations.get(id) ?? 0) + 1;
  ownerGenerations.set(id, generation);
  loading.delete(id);
  const state = running.get(id);
  if (state && !state.activated) unloadState(id, state);
}

function nextPluginActionGeneration(id: string): number {
  const generation = (pluginActionGenerations.get(id) ?? 0) + 1;
  pluginActionGenerations.set(id, generation);
  return generation;
}

// what a plugin is given to work with. everything it adds is taken away again when it is turned off
function pluginApi(id: string, state: Running, context: PluginContext) {
  const ownerIsActive = () =>
    running.get(id) === state && state.active && isSameContext(context);
  const assertActive = () => {
    if (!ownerIsActive()) throw new Error('The plugin instance is no longer active.');
  };
  const keep = (cleanup: () => void) => registerCleanup(id, state, cleanup);
  if (context.session) {
    keep(
      context.session.onClose(() => {
        if (running.get(id) === state) {
          invalidatePlugin(id);
          notify();
        }
      }),
    );
  }
  const pageInfo = (pageId: PageId) => {
    const page = getState().pages[pageId];
    if (!page) return null;
    return {
      id: page.id,
      title: displayTitle(page),
      path: getSession().pathOf(page.id),
      tags: [...page.tags],
      properties: { ...page.extra },
      parentId: page.parentId,
      kind: page.kind,
    };
  };
  return Object.freeze({
    version: desktop?.version ?? '',
    plugin: id,
    commands: {
      add(command: { id: string; name: string; shortcut?: string; run: () => void }) {
        assertActive();
        if (typeof command?.id !== 'string' || typeof command.run !== 'function')
          throw new Error('A command needs an id and run.');
        const action = {
          id: `plugin:${id}:${command.id}`,
          label: String(command.name ?? command.id),
          group: 'General' as const,
          icon: Puzzle,
          ...(typeof command.shortcut === 'string' ? { shortcut: command.shortcut } : {}),
          keywords: `plugin ${id}`,
          run: () => {
            if (ownerIsActive()) command.run();
          },
        };
        const unregister = addPluginAction(id, action);
        return keep(() => {
          if (pluginActions().includes(action)) unregister();
        });
      },
    },
    slash: {
      add(item: {
        id: string;
        title: string;
        description?: string;
        keywords?: string;
        markdown?: string;
        run?: () => void;
      }) {
        assertActive();
        if (typeof item?.id !== 'string') throw new Error('A slash item needs an id.');
        const block = {
          id: `plugin:${id}:${item.id}`,
          title: String(item.title ?? item.id),
          ...(item.description ? { description: String(item.description) } : {}),
          icon: Puzzle,
          keywords: `${item.keywords ?? ''} plugin ${id}`,
          run: (editor: Editor, range: Range) => {
            if (!ownerIsActive()) return;
            editor.chain().focus().deleteRange(range).run();
            if (typeof item.markdown === 'string')
              editor
                .chain()
                .focus()
                .insertContent(markdownToDoc(item.markdown).content ?? [])
                .run();
            else item.run?.();
          },
        };
        const unregister = addPluginBlock(id, block);
        return keep(() => {
          if (pluginBlocks().includes(block)) unregister();
        });
      },
    },
    pages: {
      list: () => {
        assertActive();
        return Object.keys(getState().pages).map(pageInfo).filter(Boolean);
      },
      get: (pageId: string) => {
        assertActive();
        return pageInfo(pageId);
      },
      read: (pageId: string) => {
        assertActive();
        const doc = getState().docs[pageId];
        return doc ? docToMarkdown(doc) : null;
      },
      current: () => {
        assertActive();
        const route = activeRoute();
        return route.name === 'page' ? pageInfo(route.id) : null;
      },
      open: (pageId: string) => {
        assertActive();
        return openPage(pageId);
      },
      create(options: { title?: string; markdown?: string; parentId?: string | null }) {
        assertActive();
        const pageId = createPage({
          title: options?.title ?? 'Untitled',
          parentId: options?.parentId ?? null,
          open: false,
        });
        if (pageId && typeof options?.markdown === 'string')
          run({ type: 'page.setDoc', id: pageId, doc: markdownToDoc(options.markdown), now: Date.now() });
        return pageId;
      },
      write(pageId: string, markdown: string) {
        assertActive();
        const result = run({
          type: 'page.setDoc',
          id: pageId,
          doc: markdownToDoc(String(markdown)),
          now: Date.now(),
        });
        if (!result.ok) throw new Error(result.error);
      },
    },
    editor: {
      insert(markdown: string) {
        assertActive();
        const editor = focusedEditor();
        if (!editor || editor.isDestroyed) return false;
        return editor
          .chain()
          .focus()
          .insertContent(markdownToDoc(String(markdown)).content ?? [])
          .run();
      },
      selectedText() {
        assertActive();
        const editor = focusedEditor();
        if (!editor || editor.isDestroyed) return '';
        const { from, to } = editor.state.selection;
        return editor.state.doc.textBetween(from, to, '\n');
      },
    },
    onChange(listener: () => void) {
      assertActive();
      const targetSession = context.session ?? getSession();
      return keep(
        targetSession.subscribe(() => {
          if (ownerIsActive()) listener();
        }),
      );
    },
    notice: (message: string) => {
      assertActive();
      toast(String(message));
    },
    styles: {
      add(css: string) {
        assertActive();
        const style = document.createElement('style');
        style.dataset.plugin = id;
        style.textContent = String(css);
        document.head.appendChild(style);
        return keep(() => style.remove());
      },
    },
    storage: {
      async get() {
        assertActive();
        const value = await readJson(`${PLUGINS_FOLDER}/${id}/data.json`, context.vault);
        assertActive();
        return value;
      },
      async set(value: unknown) {
        assertActive();
        await writeText(`${PLUGINS_FOLDER}/${id}/data.json`, JSON.stringify(value, null, 2), context.vault);
        assertActive();
      },
    },
    register: (cleanup: () => void) => {
      assertActive();
      return keep(cleanup);
    },
  });
}

function load(id: string, expectedGeneration?: number, context: PluginContext = captureContext()): Promise<void> {
  if (!ID.test(id) || !context.vault || !isSameContext(context)) return Promise.resolve();

  let generation = expectedGeneration;
  if (generation === undefined) {
    const current = loading.get(id);
    if (current && isCurrentLoad(id, current)) return current.promise;
    const state = running.get(id);
    if (state?.active && state.activated) return Promise.resolve();
    generation = (ownerGenerations.get(id) ?? 0) + 1;
    ownerGenerations.set(id, generation);
  } else if (ownerGenerations.get(id) !== generation) {
    return Promise.resolve();
  }

  const current = loading.get(id);
  if (current && current.generation === generation && isCurrentLoad(id, current)) return current.promise;
  const currentState = running.get(id);
  if (currentState?.active && currentState.activated) return Promise.resolve();
  if (currentState) unloadState(id, currentState);

  errors.delete(id);
  const attempt: LoadAttempt = { generation, promise: Promise.resolve() };
  const promise = Promise.resolve()
    .then(() => loadAttempt(id, attempt, context))
    .finally(() => {
      if (loading.get(id) === attempt) loading.delete(id);
    });
  attempt.promise = promise;
  loading.set(id, attempt);
  return promise;
}

async function loadAttempt(id: string, attempt: LoadAttempt, context: PluginContext): Promise<void> {
  let state: Running | undefined;
  let url: string | undefined;
  const unsubscribeClose = context.session?.onClose(() => {
    if (isCurrentLoad(id, attempt)) {
      invalidatePlugin(id);
      notify();
    }
  });
  try {
    if (!isCurrentLoad(id, attempt) || !isSameContext(context)) return;
    const manifest = await readManifest(id, context.vault);
    if (!isCurrentLoad(id, attempt) || !isSameContext(context)) return;
    if (!manifest) {
      errors.set(id, 'manifest.json is missing or invalid.');
      return;
    }

    const code = await context.vault?.readText(`${PLUGINS_FOLDER}/${id}/main.js`);
    if (!isCurrentLoad(id, attempt) || !isSameContext(context)) return;
    if (!code) {
      errors.set(id, 'main.js is missing.');
      return;
    }

    state = {
      generation: attempt.generation,
      active: true,
      activated: false,
      cleanups: [],
      cleanupWrappers: new WeakMap(),
    };
    running.set(id, state);
    url = URL.createObjectURL(
      new Blob([`${code}\n//# sourceURL=morrow-plugin-${id}.js`], { type: 'text/javascript' }),
    );
    const module = (await import(/* @vite-ignore */ url)) as {
      default?: (api: unknown) => unknown;
      activate?: (api: unknown) => unknown;
    };
    if (!isCurrentLoad(id, attempt) || !isSameContext(context) || running.get(id) !== state || !state.active)
      return;
    const activate = module.default ?? module.activate;
    if (typeof activate !== 'function') throw new Error('main.js should export a function as its default.');
    const result = await activate(pluginApi(id, state, context));
    if (typeof result === 'function') registerCleanup(id, state, result as () => void);
    if (isCurrentLoad(id, attempt) && isSameContext(context) && running.get(id) === state && state.active)
      state.activated = true;
    else if (running.get(id) === state) unloadState(id, state);
  } catch (error) {
    if (!isCurrentLoad(id, attempt) || !isSameContext(context)) {
      if (state && running.get(id) === state) unloadState(id, state);
      return;
    }
    if (state && running.get(id) === state) unloadState(id, state);
    if (!isCurrentLoad(id, attempt) || !isSameContext(context)) return;
    errors.set(id, error instanceof Error ? error.message : String(error));
  } finally {
    unsubscribeClose?.();
    if (url) URL.revokeObjectURL(url);
  }
}

// at start, and when plugins are allowed on this computer, the ones turned on in this vault load
export function startPlugins(): Promise<void> {
  const context = captureContext();
  if (!getPreferences().plugins || !context.vault || context.session?.isClosed) {
    startOperation = null;
    return Promise.resolve();
  }
  if (startOperation) return startOperation.promise;

  const operation: StartOperation = {
    promise: Promise.resolve(),
    invalidatedIds: new Set(),
    pendingAtStart: new Set(pendingPluginSettings.keys()),
  };
  lastStartedLifecycleGeneration = pluginLifecycleGeneration;
  startOperation = operation;
  const unsubscribeClose = context.session?.onClose(() => {
    if (startOperation === operation) stopPlugins();
  });
  operation.promise = Promise.resolve()
    .then(async () => {
      const ids = await enabledIds(context.vault);
      if (startOperation !== operation || !getPreferences().plugins || !isSameContext(context)) return;
      for (const id of ids) {
        if (startOperation !== operation || !getPreferences().plugins || !isSameContext(context)) return;
        if (
          operation.invalidatedIds.has(id) ||
          operation.pendingAtStart.has(id) ||
          pendingPluginSettings.has(id)
        )
          continue;
        await load(id, undefined, context);
      }
      if (startOperation !== operation || !getPreferences().plugins || !isSameContext(context)) return;
      for (const id of errors.keys())
        toast(`The plugin “${id}” could not start: ${errors.get(id)}`, { tone: 'error' });
      notify();
    })
    .finally(() => {
      unsubscribeClose?.();
      if (startOperation === operation) startOperation = null;
    });
  return operation.promise;
}

export function stopPlugins(): void {
  pluginLifecycleGeneration += 1;
  startOperation = null;
  const ids = new Set([...ownerGenerations.keys(), ...loading.keys(), ...running.keys(), ...errors.keys()]);
  for (const id of ids) invalidatePlugin(id);
  notify();
}

export async function setPluginEnabled(id: string, enabled: boolean): Promise<void> {
  const context = captureContext();
  startOperation?.invalidatedIds.add(id);
  const actionGeneration = nextPluginActionGeneration(id);
  const lifecycleGeneration = pluginLifecycleGeneration;
  pendingPluginSettings.set(id, { generation: actionGeneration, enabled });
  if (!enabled) cancelPendingLoad(id);
  try {
    const ids = new Set(await enabledIds(context.vault));
    if (!isSameContext(context)) return;
    if (enabled) ids.add(id);
    else ids.delete(id);
    await writeText(SETTINGS_FILE, `${JSON.stringify({ enabled: [...ids].sort() }, null, 2)}\n`, context.vault);
    if (pendingPluginSettings.get(id)?.generation === actionGeneration) pendingPluginSettings.delete(id);
    if (!isSameContext(context)) return;
    if (pluginActionGenerations.get(id) === actionGeneration) {
      const lifecycleIsCurrent = pluginLifecycleGeneration === lifecycleGeneration;
      const currentLifecycleHasStarted = lastStartedLifecycleGeneration === pluginLifecycleGeneration;
      if (
        enabled &&
        getPreferences().plugins &&
        context.vault &&
        (lifecycleIsCurrent || currentLifecycleHasStarted)
      )
        await load(id, undefined, context);
      else if (!enabled && lifecycleIsCurrent) invalidatePlugin(id);
    }
    if (isSameContext(context)) notify();
  } catch (error) {
    if (pendingPluginSettings.get(id)?.generation === actionGeneration) pendingPluginSettings.delete(id);
    const lifecycleIsCurrent = pluginLifecycleGeneration === lifecycleGeneration;
    const currentLifecycleHasStarted = lastStartedLifecycleGeneration === pluginLifecycleGeneration;
    if (
      !enabled &&
      isSameContext(context) &&
      pluginActionGenerations.get(id) === actionGeneration &&
      (lifecycleIsCurrent || currentLifecycleHasStarted) &&
      getPreferences().plugins &&
      context.vault
    ) {
      try {
        const persistedIds = await enabledIds(context.vault);
        if (
          isSameContext(context) &&
          pluginActionGenerations.get(id) === actionGeneration &&
          (pluginLifecycleGeneration === lifecycleGeneration ||
            lastStartedLifecycleGeneration === pluginLifecycleGeneration) &&
          getPreferences().plugins &&
          persistedIds.includes(id)
        )
          await load(id, undefined, context);
      } catch {
        // Preserve the settings write error after trying to restore the persisted state.
      }
    }
    throw error;
  } finally {
    if (pendingPluginSettings.get(id)?.generation === actionGeneration) pendingPluginSettings.delete(id);
  }
}

export async function reloadPlugin(id: string): Promise<void> {
  if (pendingPluginSettings.has(id)) return;
  const context = captureContext();
  startOperation?.invalidatedIds.add(id);
  const actionGeneration = nextPluginActionGeneration(id);
  const lifecycleGeneration = pluginLifecycleGeneration;
  const generation = invalidatePlugin(id);
  try {
    if (!getPreferences().plugins || !isSameContext(context) || !context.vault) return;
    const ids = await enabledIds(context.vault);
    if (
      pluginActionGenerations.get(id) !== actionGeneration ||
      pluginLifecycleGeneration !== lifecycleGeneration ||
      ownerGenerations.get(id) !== generation ||
      pendingPluginSettings.has(id) ||
      !getPreferences().plugins ||
      !isSameContext(context) ||
      !ids.includes(id)
    )
      return;
    await load(id, generation, context);
  } finally {
    if (
      pluginActionGenerations.get(id) === actionGeneration &&
      pluginLifecycleGeneration === lifecycleGeneration &&
      ownerGenerations.get(id) === generation &&
      isSameContext(context)
    )
      notify();
  }
}

const README = `# Morrow plugins

Each plugin is a folder here, named after its id, holding two files:

- manifest.json: {"id": "word-count", "name": "Word count", "version": "1.0.0", "description": "...", "author": "..."}
- main.js: a JavaScript module whose default export is a function Morrow calls with its API

\`\`\`js
export default function (morrow) {
  morrow.commands.add({
    id: 'count',
    name: 'Count the words on this page',
    run: () => {
      const page = morrow.pages.current();
      const words = (morrow.pages.read(page.id) ?? '').split(/\\s+/).filter(Boolean).length;
      morrow.notice(\`\${words} words\`);
    },
  });
}
\`\`\`

Plugins run with the same access to your notes Morrow has. Only add ones you trust.
See PLUGINS.md in Morrow's repository for everything the API offers.
`;

// makes the folder, with a note on how to write a plugin, and shows it
export async function openPluginsFolder(): Promise<void> {
  const api = vault();
  if (!api) return;
  if (!(await api.exists(`${PLUGINS_FOLDER}/README.md`).catch(() => false)))
    await writeText(`${PLUGINS_FOLDER}/README.md`, README, api).catch(() => undefined);
  await api.reveal(`${PLUGINS_FOLDER}/README.md`);
}
