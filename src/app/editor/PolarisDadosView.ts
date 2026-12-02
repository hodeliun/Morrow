import { Node } from '@tiptap/core';
import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import type { DocNode, PageId } from '../../core/model';
import { isEffectivelyTrashed } from '../../core/tree';
import {
  decodePolarisDadosViewMarker,
  encodePolarisDadosViewMarker,
  isPolarisDadosViewData,
  polarisDadosViewDocIssue,
} from '../../core/polarisDadosView';
import type { PolarisDadosViewData } from '../../core/polarisDadosView';
import type { WorkspaceSession } from '../../storage/session';
import { getPreferences, subscribePreferences } from '../platform/preferences';
import { ensureBuiltinDadosProvider, POLARIS_DADOS_PROVIDER_ID } from '../dados/builtinDados';
import { registerLinkedViewEditorBridge, removeLinkedViewEmbed } from '../dados/linkedViewHost';
import { providerMessages } from '../dados/locale';
import { createLinkedViewApi } from '../plugins/linkedViewApi';
import type { LinkedViewApi } from '../plugins/linkedViewApi';
import { createProviderDataScope } from '../plugins/providerDataScope';
import { createProviderMountState } from '../plugins/providerMountState';
import {
  getDatabaseProvider,
  registerMountedDatabaseProvider,
  subscribeDatabaseProviders,
} from '../plugins/providerRegistry';
import type { RegisteredDatabaseProvider } from '../plugins/providerRegistry';
import { selectedProviderMarker } from '../plugins/providerMarker';
import { getSession, getWorkspaceSessionGeneration, subscribeWorkspaceSession } from '../workspace';
import { commitPageEditorDraft } from './pageEditorCoordination';

export interface PolarisDadosViewMountContext {
  readonly session: WorkspaceSession;
  readonly pageId: PageId;
}

interface PolarisDadosViewOptions {
  mountContext: PolarisDadosViewMountContext | null;
}

interface ProviderMountKey {
  readonly version: number;
  readonly viewId: string;
  readonly sourceDatabaseId: PageId;
  readonly provider: RegisteredDatabaseProvider;
  readonly locale: string;
  readonly editable: boolean;
}

interface ActiveProviderMount {
  readonly key: ProviderMountKey;
  readonly generation: symbol;
  readonly element: HTMLElement;
  readonly controller: AbortController;
  readonly disposeScope: () => void;
  readonly cleanupLinkedView: () => void;
  readonly view: LinkedViewApi;
  active: boolean;
  cleanupProvider: (() => void) | null;
  unregisterRoot: (() => void) | null;
  unregisterEditorBridge: (() => void) | null;
}

function sameMountKey(a: ProviderMountKey, b: ProviderMountKey): boolean {
  return (
    a.version === b.version &&
    a.viewId === b.viewId &&
    a.sourceDatabaseId === b.sourceDatabaseId &&
    a.provider === b.provider &&
    a.locale === b.locale &&
    a.editable === b.editable
  );
}

function fallbackElement(
  ownerDocument: Document,
  titleValue: unknown,
  sourceValue: unknown,
  message = 'Linked view unavailable.',
  hideTitle = false,
): HTMLElement {
  const dom = ownerDocument.createElement('aside');
  dom.className = 'polaris-dados-view-fallback';
  dom.contentEditable = 'false';

  const title = ownerDocument.createElement('strong');
  title.textContent = hideTitle
    ? 'Linked view'
    : typeof titleValue === 'string'
      ? titleValue
      : 'Linked view';
  const unavailable = ownerDocument.createElement('p');
  unavailable.textContent = message;
  dom.append(title, unavailable);
  if (!hideTitle) {
    const source = ownerDocument.createElement('p');
    source.append(ownerDocument.createTextNode('Source database: '));
    const sourceId = ownerDocument.createElement('code');
    sourceId.textContent = typeof sourceValue === 'string' ? sourceValue : '';
    source.append(sourceId);
    dom.append(source);
  }

  return dom;
}

function hasBoundView(doc: DocNode | undefined, viewId: string, sourceDatabaseId: PageId): boolean {
  if (!doc) return false;
  let count = 0;
  let matches = false;
  const visit = (node: DocNode) => {
    if (node.type === 'polarisDadosView' && node.attrs?.viewId === viewId) {
      count++;
      matches = node.attrs.sourceDatabaseId === sourceDatabaseId;
    }
    node.content?.forEach(visit);
  };
  visit(doc);
  return count === 1 && matches;
}

function mountLinkedViewProvider(
  dom: HTMLElement,
  initialData: PolarisDadosViewData,
  context: PolarisDadosViewMountContext,
  editor: Editor,
  editorView: EditorView,
  getPos: () => number | undefined,
): { update(data: PolarisDadosViewData): void; destroy(): void } {
  const document = editorView.dom.ownerDocument;
  let data = initialData;
  let activeMount: ActiveProviderMount | null = null;
  let failed: { readonly key: ProviderMountKey; readonly message: string } | null = null;
  let disposed = false;
  let removeSessionListener = () => {};
  let removePreferenceListener = () => {};
  let removeProviderListener = () => {};
  let removeEditorContextListener = () => {};
  let removeCloseListener = () => {};
  let removeWorkspaceSessionListener = () => {};
  let sessionGeneration = getWorkspaceSessionGeneration();
  const transientState = createProviderMountState();
  let hostSessionChanged = sessionGeneration !== 0 && getSession() !== context.session;

  const isHostWritable = (): boolean => {
    if (disposed || hostSessionChanged || getWorkspaceSessionGeneration() !== sessionGeneration) return false;
    if (context.session.isClosed || !editor.isEditable || getPreferences().readingMode) return false;
    const state = context.session.getState();
    const owner = state.pages[context.pageId];
    return Boolean(
      owner &&
      !owner.encrypted &&
      !isEffectivelyTrashed(state.pages, context.pageId) &&
      !context.session.unreadable.has(context.pageId) &&
      !context.session.protectedReasons.has(context.pageId),
    );
  };

  const removeViewNodeFromEditor = (): boolean => {
    if (!isHostWritable() || editor.isDestroyed) return false;
    const pos = getPos();
    let targetPos: number | null = null;
    let targetSize = 0;
    if (typeof pos === 'number' && pos >= 0) {
      const candidate = editor.state.doc.nodeAt(pos);
      if (candidate?.type.name === 'polarisDadosView' && candidate.attrs?.viewId === data.viewId) {
        targetPos = pos;
        targetSize = candidate.nodeSize;
      }
    }
    if (targetPos === null) {
      editor.state.doc.descendants((candidate, candidatePos) => {
        if (targetPos !== null) return false;
        if (candidate.type.name === 'polarisDadosView' && candidate.attrs?.viewId === data.viewId) {
          targetPos = candidatePos;
          targetSize = candidate.nodeSize;
          return false;
        }
        return true;
      });
    }
    if (targetPos === null) return false;
    editorView.dispatch(editor.state.tr.delete(targetPos, targetPos + targetSize));
    return true;
  };

  const renderFallback = (message?: string) => {
    const fallback = fallbackElement(
      document,
      data.title,
      data.sourceDatabaseId,
      message,
      data.hideTitle === true,
    );
    if (isHostWritable()) {
      const state = context.session.getState();
      if (hasBoundView(state.docs[context.pageId], data.viewId, data.sourceDatabaseId)) {
        const msg = providerMessages(getPreferences().locale);
        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'button small danger';
        removeBtn.dataset.action = 'fallback-remove-view';
        removeBtn.textContent = msg.removeThisView;
        removeBtn.addEventListener('click', () => {
          if (!isHostWritable()) return;
          if (removeViewNodeFromEditor()) {
            commitPageEditorDraft(context.session, context.pageId);
          } else {
            void removeLinkedViewEmbed({
              session: context.session,
              pageId: context.pageId,
              viewId: data.viewId,
              isHostReadonly: () => !isHostWritable(),
            });
          }
          void context.session.flush();
        });
        fallback.append(removeBtn);
      }
    }
    dom.replaceChildren(fallback);
  };

  const stopMount = (mount: ActiveProviderMount, showFallback = true) => {
    if (activeMount !== mount || !mount.active) return;
    activeMount = null;
    mount.active = false;
    mount.controller.abort();
    try {
      mount.unregisterEditorBridge?.();
    } catch {
      // Bridge cleanup is isolated to this root.
    }
    mount.unregisterEditorBridge = null;
    try {
      mount.disposeScope();
    } catch {
      // A failed scope cleanup cannot keep another linked view alive.
    }
    const cleanupProvider = mount.cleanupProvider;
    mount.cleanupProvider = null;
    try {
      cleanupProvider?.();
    } catch {
      // A provider cleanup is isolated to this root.
    }
    try {
      mount.cleanupLinkedView();
    } catch {
      // Continue releasing this root if a linked-view listener throws.
    }
    try {
      mount.unregisterRoot?.();
    } catch {
      // The registry removes roots independently.
    }
    mount.element.replaceChildren();
    if (showFallback && !disposed) renderFallback();
  };

  const reconcile = () => {
    if (disposed) return;
    if (hostSessionChanged || getWorkspaceSessionGeneration() !== sessionGeneration) {
      transientState.reconcile(null);
      if (activeMount) stopMount(activeMount);
      else renderFallback();
      return;
    }
    const state = context.session.getState();
    const owner = state.pages[context.pageId];
    if (
      context.session.isClosed ||
      !owner ||
      owner.encrypted ||
      isEffectivelyTrashed(state.pages, owner.id) ||
      context.session.unreadable.has(context.pageId) ||
      context.session.protectedReasons.has(context.pageId) ||
      !state.docs[context.pageId] ||
      polarisDadosViewDocIssue(state.docs[context.pageId]!) !== null ||
      !hasBoundView(state.docs[context.pageId], data.viewId, data.sourceDatabaseId)
    ) {
      transientState.reconcile(null);
      if (activeMount) stopMount(activeMount);
      failed = null;
      renderFallback('The linked view is no longer available in this note.');
      return;
    }
    const source = state.pages[data.sourceDatabaseId];
    if (!source || isEffectivelyTrashed(state.pages, source.id)) {
      transientState.reconcile(null);
      if (activeMount) stopMount(activeMount);
      failed = null;
      renderFallback(source ? 'The source database is in the trash.' : 'The source database is unavailable.');
      return;
    }

    if (source.kind !== 'database') {
      transientState.reconcile(null);
      if (activeMount) stopMount(activeMount);
      failed = null;
      renderFallback('The source database is unavailable.');
      return;
    }

    const marker = Object.hasOwn(source.extra, 'polarisDados')
      ? selectedProviderMarker(source.extra.polarisDados)
      : { provider: POLARIS_DADOS_PROVIDER_ID };
    if (!marker) {
      transientState.reconcile(null);
      if (activeMount) stopMount(activeMount);
      failed = null;
      renderFallback('The source database has no supported provider.');
      return;
    }
    if (marker.provider === POLARIS_DADOS_PROVIDER_ID) {
      ensureBuiltinDadosProvider(context.session);
    }
    transientState.reconcile({
      session: context.session,
      sessionGeneration,
      providerId: marker.provider,
      surface: [context.pageId, data.viewId, source.id],
    });
    const provider = getDatabaseProvider(marker.provider);
    if (!provider) {
      if (activeMount) stopMount(activeMount);
      failed = null;
      renderFallback('The source database provider is unavailable.');
      return;
    }

    let sourceSnapshot;
    try {
      sourceSnapshot = provider.data.snapshot(source.id);
    } catch (error) {
      if (activeMount) stopMount(activeMount);
      failed = null;
      renderFallback(
        (error instanceof Error ? error.message : 'The source database could not be read.').slice(0, 300),
      );
      return;
    }
    if (sourceSnapshot.status !== 'ready') {
      if (activeMount) stopMount(activeMount);
      failed = null;
      renderFallback(
        sourceSnapshot.status === 'unsupported'
          ? sourceSnapshot.diagnostic.message
          : 'The source database is unavailable.',
      );
      return;
    }

    const preferences = getPreferences();
    const editable = editor.isEditable && !preferences.readingMode;
    const key: ProviderMountKey = {
      version: data.version,
      viewId: data.viewId,
      sourceDatabaseId: data.sourceDatabaseId,
      provider,
      locale: preferences.locale,
      editable,
    };
    if (activeMount && sameMountKey(activeMount.key, key)) {
      let currentSnapshot;
      try {
        currentSnapshot = activeMount.view.snapshot();
      } catch {
        currentSnapshot = null;
      }
      if (
        currentSnapshot?.status === 'ready' &&
        currentSnapshot.pageId === context.pageId &&
        currentSnapshot.viewId === data.viewId &&
        currentSnapshot.sourceDatabaseId === data.sourceDatabaseId &&
        currentSnapshot.sourceStatus.status === 'available'
      )
        return;
      stopMount(activeMount, false);
    }
    if (failed && sameMountKey(failed.key, key)) {
      renderFallback(failed.message);
      return;
    }
    if (activeMount) stopMount(activeMount, false);

    const element = document.createElement('div');
    element.className = 'database database-provider-root polaris-dados-linked-provider-root';
    element.dataset.morrowDatabaseProvider = provider.id;
    element.contentEditable = 'false';
    const controller = new AbortController();
    const generation = Symbol(data.viewId);
    const ownerViewIsActive = () => {
      const currentState = context.session.getState();
      const currentOwner = currentState.pages[context.pageId];
      const ownerDoc = currentState.docs[context.pageId];
      return (
        !hostSessionChanged &&
        getWorkspaceSessionGeneration() === sessionGeneration &&
        !context.session.isClosed &&
        Boolean(currentOwner && ownerDoc) &&
        !isEffectivelyTrashed(currentState.pages, context.pageId) &&
        !currentOwner!.encrypted &&
        !context.session.unreadable.has(context.pageId) &&
        !context.session.protectedReasons.has(context.pageId) &&
        polarisDadosViewDocIssue(ownerDoc!) === null &&
        hasBoundView(ownerDoc, data.viewId, data.sourceDatabaseId)
      );
    };
    const mountRef: { current: ActiveProviderMount | null } = { current: null };
    const isActive = () => {
      const mount = mountRef.current;
      return Boolean(
        mount &&
        mount.active &&
        activeMount === mount &&
        ownerViewIsActive() &&
        !context.session.isClosed &&
        provider.ownerIsActive() &&
        getDatabaseProvider(provider.id) === provider,
      );
    };
    const currentEditable = () => editor.isEditable && !getPreferences().readingMode;
    const scope = createProviderDataScope(provider.data, source.id, {
      isActive,
      editable: currentEditable,
    });
    const linkedViewCleanups = new Set<() => void>();
    let view;
    try {
      view = createLinkedViewApi({
        session: context.session,
        pageId: context.pageId,
        viewId: data.viewId,
        sourceDatabaseId: source.id,
        mountGeneration: generation,
        ownerIsActive: () => provider.ownerIsActive() && ownerViewIsActive(),
        isMountGenerationActive: (candidate) => candidate === generation && isActive(),
        isHostReadonly: () => !currentEditable(),
        registerCleanup: (cleanup) => {
          linkedViewCleanups.add(cleanup);
        },
      });
    } catch (error) {
      scope.dispose();
      for (const cleanup of [...linkedViewCleanups]) {
        try {
          cleanup();
        } catch {
          // A failed bound-handle cleanup cannot block the inert fallback.
        }
      }
      linkedViewCleanups.clear();
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      failed = { key, message };
      renderFallback(message);
      return;
    }
    const cleanupLinkedView = () => {
      for (const cleanup of [...linkedViewCleanups]) cleanup();
      linkedViewCleanups.clear();
    };
    const mount: ActiveProviderMount = {
      key,
      generation,
      element,
      controller,
      disposeScope: () => scope.dispose(),
      cleanupLinkedView,
      view,
      active: true,
      cleanupProvider: null,
      unregisterRoot: null,
      unregisterEditorBridge: null,
    };
    mountRef.current = mount;
    activeMount = mount;

    let viewSnapshot: ReturnType<LinkedViewApi['snapshot']>;
    try {
      viewSnapshot = view.snapshot();
    } catch (error) {
      mount.active = false;
      activeMount = null;
      controller.abort();
      scope.dispose();
      cleanupLinkedView();
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      failed = { key, message };
      renderFallback(message);
      return;
    }
    if (viewSnapshot.status !== 'ready' || viewSnapshot.sourceStatus.status !== 'available') {
      mount.active = false;
      activeMount = null;
      controller.abort();
      scope.dispose();
      cleanupLinkedView();
      const message =
        viewSnapshot.status === 'unsupported'
          ? viewSnapshot.diagnostic.message
          : viewSnapshot.status === 'missing'
            ? 'The linked view or its source database is unavailable.'
            : (viewSnapshot.sourceStatus.diagnostic?.message ?? 'The source database is unavailable.');
      failed = { key, message };
      renderFallback(message);
      return;
    }

    const unregisterRoot = registerMountedDatabaseProvider(provider, source.id, element, () =>
      stopMount(mount),
    );
    if (!unregisterRoot) {
      mount.active = false;
      activeMount = null;
      controller.abort();
      scope.dispose();
      cleanupLinkedView();
      renderFallback('The source database provider changed before it could mount.');
      return;
    }
    mount.unregisterRoot = unregisterRoot;
    mount.unregisterEditorBridge = registerLinkedViewEditorBridge(element, {
      isEditable: isHostWritable,
      removeViewNode: removeViewNodeFromEditor,
    });

    try {
      const mountTransientState = transientState.bind(
        {
          session: context.session,
          sessionGeneration,
          owner: provider.owner,
          providerId: provider.id,
          surface: [context.pageId, data.viewId, source.id],
        },
        controller.signal,
        isActive,
      );
      const cleanup = provider.mount({
        element,
        databaseId: source.id,
        data: scope.api,
        locale: preferences.locale,
        editable,
        signal: controller.signal,
        transientState: mountTransientState,
        view,
      });
      if (cleanup !== undefined && typeof cleanup !== 'function') {
        throw new Error('A provider mount must return a cleanup function or nothing.');
      }
      mount.cleanupProvider = typeof cleanup === 'function' ? cleanup : null;
      if (!isActive()) {
        const cleanupAfterReentrantUnmount = mount.cleanupProvider;
        mount.cleanupProvider = null;
        try {
          cleanupAfterReentrantUnmount?.();
        } catch {
          // A mount that unloads itself still gets its returned cleanup exactly once.
        }
        stopMount(mount);
        return;
      }
      failed = null;
      dom.replaceChildren(element);
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      stopMount(mount, false);
      failed = { key, message };
      renderFallback(message);
    }
  };

  const onEditorContextChange = () => reconcile();
  editorView.dom.addEventListener('morrow:linked-view-context', onEditorContextChange);
  removeEditorContextListener = () =>
    editorView.dom.removeEventListener('morrow:linked-view-context', onEditorContextChange);
  removeSessionListener = context.session.subscribe(reconcile);
  removePreferenceListener = subscribePreferences(reconcile);
  removeProviderListener = subscribeDatabaseProviders(reconcile);
  removeWorkspaceSessionListener = subscribeWorkspaceSession(() => {
    const nextGeneration = getWorkspaceSessionGeneration();
    if (disposed || nextGeneration === sessionGeneration) return;
    transientState.reconcile(null);
    if (activeMount) stopMount(activeMount, false);
    // Provider cleanup can synchronously replace the host session again. A nested
    // notification owns that newer generation and may already have mounted it.
    if (disposed || getWorkspaceSessionGeneration() !== nextGeneration) return;
    let currentSession: WorkspaceSession | null = null;
    try {
      currentSession = getSession();
    } catch {
      // Explicit editor contexts remain usable before the workspace is installed globally.
    }
    if (currentSession === context.session && !context.session.isClosed) {
      sessionGeneration = nextGeneration;
      hostSessionChanged = false;
      failed = null;
      reconcile();
      return;
    }
    hostSessionChanged = true;
    failed = null;
    renderFallback();
  });
  removeCloseListener = context.session.onClose(() => destroy());
  renderFallback();
  reconcile();

  function destroy(): void {
    if (disposed) return;
    disposed = true;
    removeEditorContextListener();
    removeSessionListener();
    removePreferenceListener();
    removeProviderListener();
    removeCloseListener();
    removeWorkspaceSessionListener();
    transientState.dispose();
    if (activeMount) stopMount(activeMount, false);
  }

  return {
    update(nextData) {
      data = nextData;
      reconcile();
    },
    destroy,
  };
}

function rawPolarisDadosViewMarkers(doc: ProseMirrorNode): Map<string, number> {
  const markers = new Map<string, number>();
  doc.descendants((node) => {
    if (node.type.name !== 'rawBlock' || typeof node.attrs.text !== 'string') return;
    const source = node.attrs.text as string;
    const openings = /<!--[ \t\r\n]*morrow:polaris-dados-view\s*:/gi;
    let match: RegExpExecArray | null;
    while ((match = openings.exec(source))) {
      const end = source.indexOf('-->', match.index);
      const marker = source.slice(match.index, end === -1 ? source.length : end + 3);
      markers.set(marker, (markers.get(marker) ?? 0) + 1);
    }
  });
  return markers;
}

function addsRawPolarisDadosViewMarker(before: ProseMirrorNode, after: ProseMirrorNode): boolean {
  const previous = rawPolarisDadosViewMarkers(before);
  for (const [marker, count] of rawPolarisDadosViewMarkers(after)) {
    if (count > (previous.get(marker) ?? 0)) return true;
  }
  return false;
}

export const PolarisDadosView = Node.create<PolarisDadosViewOptions>({
  name: 'polarisDadosView',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: false,

  addOptions() {
    return { mountContext: null };
  },

  addAttributes() {
    return {
      version: { default: null },
      viewId: { default: null },
      sourceDatabaseId: { default: null },
      title: { default: null },
      columnOrder: { default: null },
      filter: { default: null },
      hideTitle: { default: null },
      collapsed: { default: null },
      layout: { default: null },
      search: { default: null },
      filterGroups: { default: null },
      columnWidths: { default: null },
      hiddenColumns: { default: null },
      columnAlign: { default: null },
      columnWrap: { default: null },
      frozenColumns: { default: null },
      rowHeight: { default: null },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'div[data-morrow-polaris-dados-view]',
        getAttrs: (element) => {
          const marker = (element as HTMLElement).getAttribute('data-morrow-polaris-dados-view');
          const data = marker ? decodePolarisDadosViewMarker(marker) : null;
          return data ?? false;
        },
      },
    ];
  },

  renderHTML({ node }) {
    const data = isPolarisDadosViewData(node.attrs) ? node.attrs : null;
    const marker = data ? encodePolarisDadosViewMarker(data) : '';
    const hideTitle = data?.hideTitle === true;
    const title = hideTitle ? 'Linked view' : typeof data?.title === 'string' ? data.title : 'Linked view';
    const source = typeof data?.sourceDatabaseId === 'string' ? data.sourceDatabaseId : '';
    if (hideTitle) {
      return [
        'div',
        { 'data-morrow-polaris-dados-view': marker },
        ['strong', {}, title],
        ['p', {}, 'Linked view unavailable.'],
      ];
    }
    return [
      'div',
      { 'data-morrow-polaris-dados-view': marker },
      ['strong', {}, title],
      ['p', {}, 'Linked view unavailable.'],
      ['p', {}, 'Source database: ', ['code', {}, source]],
    ];
  },

  addNodeView() {
    return ({ node, editor, view, getPos }) => {
      const ownerDocument = view.dom.ownerDocument;
      const dom = ownerDocument.createElement('div');
      dom.className = 'polaris-dados-view-node';
      let data = isPolarisDadosViewData(node.attrs) ? node.attrs : null;
      let providerMount: ReturnType<typeof mountLinkedViewProvider> | null = null;
      if (data && this.options.mountContext) {
        providerMount = mountLinkedViewProvider(
          dom,
          data,
          this.options.mountContext,
          editor,
          view,
          getPos,
        );
      } else {
        dom.append(
          fallbackElement(
            ownerDocument,
            node.attrs.title,
            node.attrs.sourceDatabaseId,
            undefined,
            node.attrs.hideTitle === true,
          ),
        );
      }

      return {
        dom,
        update(nextNode) {
          if (nextNode.type !== node.type || !isPolarisDadosViewData(nextNode.attrs)) return false;
          data = nextNode.attrs;
          providerMount?.update(data);
          if (!providerMount) {
            dom.replaceChildren(
              fallbackElement(
                ownerDocument,
                data.title,
                data.sourceDatabaseId,
                undefined,
                data.hideTitle === true,
              ),
            );
          }
          return true;
        },
        stopEvent(event) {
          const NativeNode = ownerDocument.defaultView?.Node;
          return Boolean(
            providerMount && NativeNode && event.target instanceof NativeNode && dom.contains(event.target),
          );
        },
        ignoreMutation(mutation) {
          return mutation.type !== 'selection' && dom.contains(mutation.target);
        },
        destroy() {
          providerMount?.destroy();
        },
      };
    };
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        filterTransaction: (transaction) => {
          if (!transaction.docChanged) return true;
          return (
            polarisDadosViewDocIssue(transaction.doc.toJSON()) === null &&
            !addsRawPolarisDadosViewMarker(transaction.before, transaction.doc)
          );
        },
      }),
    ];
  },
});
