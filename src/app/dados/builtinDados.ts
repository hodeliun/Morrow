import { displayTitle } from '../../core/model';
import { isEffectivelyTrashed } from '../../core/tree';
import type { WorkspaceSession } from '../../storage/session';
import { captureEditorInsertionTarget } from '../editor/editorInsertion';
import type { EditorInsertionCaptureOptions } from '../editor/editorInsertion';
import { getPreferences } from '../platform/preferences';
import { createDataApi } from '../plugins/dataApi';
import type { PluginEditorInsertionTargetV1 } from '../plugins/editorApi';
import { getDatabaseProvider, registerDatabaseProvider } from '../plugins/providerRegistry';
import { openPage } from '../router';
import {
  getSession,
  getWorkspaceSessionGeneration,
  subscribeWorkspaceSession,
} from '../workspace';
import { createLinkedViewInsertPicker } from './insertView';
import { mountPolarisDados } from './mount';

export const POLARIS_DADOS_PROVIDER_ID = 'polaris-dados';
const BUILTIN_OWNER = 'builtin:polaris-dados';

interface BuiltinRegistration {
  readonly session: WorkspaceSession;
  readonly sessionGeneration: number;
  readonly generation: number;
  readonly isActive: () => boolean;
  readonly data: ReturnType<typeof createDataApi>;
  readonly dispose: () => void;
}

let activeRegistration: BuiltinRegistration | null = null;
let registrationGeneration = 0;
let subscribedWorkspace = false;

function currentSession(): WorkspaceSession | null {
  try {
    return getSession();
  } catch {
    return null;
  }
}

function teardownBuiltinDadosProvider(): void {
  const previous = activeRegistration;
  if (!previous) return;
  activeRegistration = null;
  previous.dispose();
}

function ensureWorkspaceSubscription(): void {
  if (subscribedWorkspace) return;
  subscribedWorkspace = true;
  subscribeWorkspaceSession(() => {
    const next = currentSession();
    if (!next || next.isClosed) {
      teardownBuiltinDadosProvider();
      return;
    }
    ensureBuiltinDadosProvider(next);
  });
}

/**
 * Ensures the built-in Polaris Dados provider is registered on the internal composition host
 * for the active WorkspaceSession without requiring any external extension in `.morrow/plugins/`.
 */
export function ensureBuiltinDadosProvider(targetSession?: WorkspaceSession): boolean {
  ensureWorkspaceSubscription();
  const session = targetSession ?? currentSession();
  if (!session || session.isClosed) {
    teardownBuiltinDadosProvider();
    return false;
  }

  const sessionGeneration = getWorkspaceSessionGeneration();
  if (
    activeRegistration &&
    activeRegistration.session === session &&
    activeRegistration.sessionGeneration === sessionGeneration &&
    activeRegistration.isActive() &&
    getDatabaseProvider(POLARIS_DADOS_PROVIDER_ID)?.owner === BUILTIN_OWNER
  ) {
    return true;
  }

  teardownBuiltinDadosProvider();

  const existing = getDatabaseProvider(POLARIS_DADOS_PROVIDER_ID);
  if (existing && existing.owner !== BUILTIN_OWNER) {
    return true;
  }

  let active = true;
  const generation = ++registrationGeneration;
  const cleanups: Array<() => void> = [];
  const isActive = () =>
    active &&
    !session.isClosed &&
    currentSession() === session &&
    getWorkspaceSessionGeneration() === sessionGeneration;

  let data!: ReturnType<typeof createDataApi>;
  const dispose = () => {
    if (!active) return;
    active = false;
    while (cleanups.length > 0) {
      const cleanup = cleanups.pop();
      try {
        cleanup?.();
      } catch {
        // Isolate cleanup failures during session teardown.
      }
    }
  };

  try {
    data = createDataApi({
      session,
      ownerIsActive: isActive,
      isProviderActive: (databaseId) => {
        const state = session.getState();
        const page = state.pages[databaseId];
        return Boolean(
          page &&
          page.kind === 'database' &&
          !isEffectivelyTrashed(state.pages, databaseId) &&
          !session.unreadable.has(databaseId) &&
          !session.protectedReasons.has(databaseId),
        );
      },
      isHostReadonly: () => getPreferences().readingMode,
      registerCleanup: (cleanup) => cleanups.push(cleanup),
    });

    const unregisterProvider = registerDatabaseProvider(BUILTIN_OWNER, isActive, data, {
      id: POLARIS_DADOS_PROVIDER_ID,
      apiVersion: 1,
      mount: (context) =>
        mountPolarisDados(
          context,
          () =>
            Object.values(session.getState().pages)
              .filter((page) => !isEffectivelyTrashed(session.getState().pages, page.id))
              .map((page) => ({ id: page.id, title: displayTitle(page), kind: page.kind })),
          (pageId) => openPage(pageId),
        ),
    });
    cleanups.push(unregisterProvider);
    cleanups.push(
      session.onClose(() => {
        if (activeRegistration?.generation === generation) {
          teardownBuiltinDadosProvider();
        } else {
          dispose();
        }
      }),
    );
  } catch (error) {
    dispose();
    throw error;
  }

  activeRegistration = {
    session,
    sessionGeneration,
    generation,
    isActive,
    data,
    dispose,
  };
  return true;
}

/** Opens the built-in linked-view insert picker for the active editor target. */
export function openBuiltinLinkedViewPicker(captureOptions?: EditorInsertionCaptureOptions): void {
  const session = currentSession();
  if (!session || !ensureBuiltinDadosProvider(session) || !activeRegistration) return;

  const registration = activeRegistration;
  const insertion = Object.freeze({
    version: 1 as const,
    capture(): PluginEditorInsertionTargetV1 | null {
      return captureEditorInsertionTarget(
        {
          generation: registration.generation,
          isActive: registration.isActive,
        },
        captureOptions,
      );
    },
  });

  const picker = createLinkedViewInsertPicker({
    data: registration.data,
    pages: {
      list: () =>
        Object.values(session.getState().pages)
          .filter((page) => !isEffectivelyTrashed(session.getState().pages, page.id))
          .map((page) => ({ id: page.id, title: displayTitle(page), kind: page.kind })),
    },
    editor: { insertion },
    locale: getPreferences().locale,
  });
  picker.open();
}
