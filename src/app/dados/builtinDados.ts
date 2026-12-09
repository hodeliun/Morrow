import {
  inspectLinkedViewDependencies,
  inspectSourceChangeCompatibility,
} from '../../core/databaseDependencies';
import { displayTitle } from '../../core/model';
import { validateGridFillRelationTargets } from '../../core/gridFill';
import { isEffectivelyTrashed } from '../../core/tree';
import type { WorkspaceSession } from '../../storage/session';
import { captureEditorInsertionTarget } from '../editor/editorInsertion';
import type { EditorInsertionCaptureOptions } from '../editor/editorInsertion';
import { openVaultFile, resolveVaultFileInfo } from '../platform/attachments';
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
import {
  changeLinkedViewSource,
  removeLinkedViewEmbed,
  type LinkedViewHostActions,
} from './linkedViewHost';
import { mountPolarisDados } from './mount';
import type { GridFillMountActions } from './gridFillActions';
import type { GridClipboardMountActions } from './gridClipboard';
import { readFormulaDatabaseSnapshot } from './formulaDatabaseSnapshot';
export { readFormulaDatabaseSnapshot };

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

    const createHostActions = (context: Parameters<typeof mountPolarisDados>[0]): LinkedViewHostActions | undefined => {
      if (!context.view) return undefined;
      let boundPageId: string;
      let boundViewId: string;
      let boundSourceId: string;
      try {
        const snap = context.view.snapshot();
        boundPageId = snap.pageId;
        boundViewId = snap.viewId;
        boundSourceId = snap.sourceDatabaseId;
      } catch {
        return undefined;
      }

      const isHostWritable = () => {
        if (session.isClosed || getPreferences().readingMode) return false;
        const state = session.getState();
        const owner = state.pages[boundPageId];
        return Boolean(
          owner &&
          !owner.encrypted &&
          !isEffectivelyTrashed(state.pages, boundPageId) &&
          !session.unreadable.has(boundPageId) &&
          !session.protectedReasons.has(boundPageId),
        );
      };

      const buildAssessment = (
        viewConfig: Parameters<LinkedViewHostActions['previewSourceChange']>[0],
        targetDatabaseId: string,
      ) => {
        const state = session.getState();
        return inspectSourceChangeCompatibility({
          state,
          viewConfig,
          currentSourceDatabaseId: boundSourceId,
          targetSourceDatabaseId: targetDatabaseId,
          hostPageId: boundPageId,
          protectedIds: new Set(session.protectedReasons.keys()),
          unreadableIds: session.unreadable,
        });
      };

      return {
        inspectDependencies: () =>
          inspectLinkedViewDependencies(session.getState(), boundPageId, boundViewId),
        listSourceCandidates: (viewConfig) => {
          const state = session.getState();
          return Object.values(state.pages)
            .filter((page) => page.kind === 'database' && !isEffectivelyTrashed(state.pages, page.id))
            .sort((a, b) => displayTitle(a).localeCompare(displayTitle(b)))
            .map((page) => {
              const isProtected =
                page.encrypted ||
                session.unreadable.has(page.id) ||
                session.protectedReasons.has(page.id);
              return {
                id: page.id,
                title: displayTitle(page),
                protected: isProtected,
                assessment: buildAssessment(viewConfig, page.id),
              };
            });
        },
        previewSourceChange: buildAssessment,
        changeSource: async (targetDatabaseId) => {
          const res = changeLinkedViewSource({
            session,
            pageId: boundPageId,
            viewId: boundViewId,
            targetDatabaseId,
            isHostReadonly: () => getPreferences().readingMode,
          });
          if (!res.ok) {
            return { ok: false, message: res.message, assessment: res.assessment };
          }
          if (res.status === 'no-op') {
            return { ok: true, assessment: res.assessment };
          }
          const flushed = await session.flush();
          if (!flushed) {
            return {
              ok: false,
              message: session.saveStatus.error ?? 'Could not save workspace changes.',
              assessment: res.assessment,
            };
          }
          return { ok: true, assessment: res.assessment };
        },
        removeView: async () => {
          const res = removeLinkedViewEmbed({
            session,
            pageId: boundPageId,
            viewId: boundViewId,
            element: context.element,
            isHostReadonly: () => getPreferences().readingMode,
          });
          if (!res.ok) {
            return { ok: false, message: res.message };
          }
          const flushed = await session.flush();
          if (!flushed) {
            return {
              ok: false,
              message: session.saveStatus.error ?? 'Could not save workspace changes.',
            };
          }
          return { ok: true };
        },
        isHostWritable,
        openPage: (pageId) => openPage(pageId),
        vaultFiles: {
          listVaultFiles: () => session.listVaultFiles(),
          resolveVaultFile: (path) => resolveVaultFileInfo(path, session),
          openVaultFile: (path) => openVaultFile(path, session),
          subscribeVaultFiles: (listener) => session.onFilesChange(listener),
        },
      };
    };

    const createGridFillActions = (
      context: Parameters<typeof mountPolarisDados>[0],
      hostActions: LinkedViewHostActions | undefined,
    ): GridFillMountActions => ({
      applyCells: (input) => {
        if (
          !isActive() ||
          context.signal.aborted ||
          !context.editable ||
          getPreferences().readingMode ||
          context.databaseId !== input.databaseId
        ) {
          return { ok: false, message: 'This grid is no longer editable.' };
        }
        let snapshot: ReturnType<typeof context.data.snapshot>;
        try {
          snapshot = context.data.snapshot(context.databaseId);
        } catch {
          return { ok: false, message: 'The database snapshot is no longer available.' };
        }
        if (snapshot.status !== 'ready' || snapshot.readonly || snapshot.revision !== input.expectedRevision) {
          return { ok: false, message: 'The database changed or became read only.' };
        }

        if (context.view) {
          let viewSnapshot: ReturnType<typeof context.view.snapshot>;
          try {
            viewSnapshot = context.view.snapshot();
          } catch {
            return { ok: false, message: 'The linked view is no longer available.' };
          }
          const expectedView = input.expectedView;
          if (
            !expectedView ||
            viewSnapshot.status !== 'ready' ||
            viewSnapshot.readonly ||
            viewSnapshot.pageId !== expectedView.pageId ||
            viewSnapshot.viewId !== expectedView.viewId ||
            viewSnapshot.sourceDatabaseId !== expectedView.sourceDatabaseId ||
            viewSnapshot.revision !== expectedView.revision ||
            !hostActions?.isHostWritable()
          ) {
            return { ok: false, message: 'The linked view changed or became read only.' };
          }
        } else if (input.expectedView !== null) {
          return { ok: false, message: 'The linked view identity is no longer available.' };
        }

        const relationCheck = validateGridFillRelationTargets(
          session.getState(),
          context.databaseId,
          input.cells,
          input.sourceCells,
        );
        if (!relationCheck.ok) {
          return { ok: false, message: 'A relation target is missing or ambiguous; nothing was changed.' };
        }
        const applied = session.applyPilotDataCells({
          databaseId: context.databaseId,
          cells: input.cells,
          expectedRevision: input.expectedRevision,
        });
        return applied.ok ? applied : { ok: false, message: applied.message };
      },
    });

    const createGridClipboardActions = (
      context: Parameters<typeof mountPolarisDados>[0],
      hostActions: LinkedViewHostActions | undefined,
    ): GridClipboardMountActions => ({
      applyCells: (input) => {
        if (
          !isActive() ||
          context.signal.aborted ||
          !context.editable ||
          getPreferences().readingMode ||
          context.databaseId !== input.databaseId
        ) {
          return { ok: false, message: 'The provider mount is inactive or read only.' };
        }
        let snapshot: ReturnType<typeof context.data.snapshot>;
        try {
          snapshot = context.data.snapshot(context.databaseId);
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
        if (snapshot.status !== 'ready' || snapshot.readonly || snapshot.revision !== input.expectedRevision) {
          return {
            ok: false,
            message:
              snapshot.status === 'ready'
                ? snapshot.diagnostic?.message ?? 'The database changed or became read only.'
                : snapshot.status === 'unsupported'
                  ? snapshot.diagnostic.message
                  : 'The database is no longer available.',
          };
        }

        if (context.view) {
          let viewSnapshot: ReturnType<typeof context.view.snapshot>;
          try {
            viewSnapshot = context.view.snapshot();
          } catch (error) {
            return { ok: false, message: error instanceof Error ? error.message : String(error) };
          }
          const expectedView = input.expectedView;
          if (
            !expectedView ||
            viewSnapshot.status !== 'ready' ||
            viewSnapshot.readonly ||
            viewSnapshot.pageId !== expectedView.pageId ||
            viewSnapshot.viewId !== expectedView.viewId ||
            viewSnapshot.sourceDatabaseId !== expectedView.sourceDatabaseId ||
            viewSnapshot.revision !== expectedView.revision ||
            !hostActions?.isHostWritable()
          ) {
            return { ok: false, message: 'The linked view changed or became read only.' };
          }
        } else if (input.expectedView !== null) {
          return { ok: false, message: 'The linked view identity is no longer available.' };
        }

        const applied = session.applyPilotDataCells({
          databaseId: context.databaseId,
          cells: input.cells,
          expectedRevision: input.expectedRevision,
        });
        return applied.ok ? applied : { ok: false, message: applied.message };
      },
    });

    const unregisterProvider = registerDatabaseProvider(BUILTIN_OWNER, isActive, data, {
      id: POLARIS_DADOS_PROVIDER_ID,
      apiVersion: 1,
      mount: (context) => {
        const hostActions = createHostActions(context);
        return mountPolarisDados(
          context,
          () =>
            Object.values(session.getState().pages)
              .filter((page) => !isEffectivelyTrashed(session.getState().pages, page.id))
              .map((page) => ({ id: page.id, title: displayTitle(page), kind: page.kind })),
          (pageId) => openPage(pageId),
          hostActions,
          (targetDatabaseId) => readFormulaDatabaseSnapshot(session, targetDatabaseId),
          (listener) => session.subscribe(listener),
          createGridFillActions(context, hostActions),
          createGridClipboardActions(context, hostActions),
        );
      },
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
