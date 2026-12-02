import { inspectSourceChangeCompatibility } from '../../core/databaseDependencies';
import type { SourceChangeAssessment } from '../../core/databaseDependencies';
import type { DocNode, FileMeta, PageId } from '../../core/model';
import type { VaultFileResolution } from '../platform/attachments';
import {
  decodePolarisDadosViewMarker,
  encodePolarisDadosViewMarker,
  isPolarisDadosViewData,
  POLARIS_DADOS_ROW_TITLE_COLUMN,
  POLARIS_DADOS_VIEW_NODE,
  polarisDadosViewDocIssue,
} from '../../core/polarisDadosView';
import type { PolarisDadosViewData } from '../../core/polarisDadosView';
import { isEffectivelyTrashed } from '../../core/tree';
import type { WorkspaceSession } from '../../storage/session';
import {
  canSynchronizePageEditorDoc,
  commitPageEditorDraft,
  isPageEditorDocumentSynchronized,
} from '../editor/pageEditorCoordination';
import type { LinkedViewConfig } from '../plugins/linkedViewApi';
import type { LinkedViewDependencyInspection } from '../../core/databaseDependencies';

export interface LinkedViewEditorBridge {
  readonly isEditable: () => boolean;
  readonly removeViewNode: () => boolean;
}

export interface LinkedViewSourceCandidate {
  readonly id: PageId;
  readonly title: string;
  readonly protected: boolean;
  readonly assessment: SourceChangeAssessment;
}

export interface LinkedViewVaultFileActions {
  readonly listVaultFiles: () => Promise<readonly FileMeta[]>;
  readonly resolveVaultFile: (path: string) => Promise<VaultFileResolution | null>;
  readonly openVaultFile: (path: string) => Promise<boolean>;
  readonly subscribeVaultFiles?: (listener: () => void) => () => void;
}

export interface LinkedViewHostActions {
  readonly inspectDependencies: () => LinkedViewDependencyInspection | null;
  readonly listSourceCandidates: (viewConfig: LinkedViewConfig) => readonly LinkedViewSourceCandidate[];
  readonly previewSourceChange: (
    viewConfig: LinkedViewConfig,
    targetDatabaseId: PageId,
  ) => SourceChangeAssessment;
  readonly changeSource: (targetDatabaseId: PageId) => Promise<{
    readonly ok: boolean;
    readonly message?: string;
    readonly assessment?: SourceChangeAssessment;
  }>;
  readonly removeView: () => Promise<{ readonly ok: boolean; readonly message?: string }>;
  readonly isHostWritable: () => boolean;
  readonly openPage?: (pageId: PageId) => void;
  readonly vaultFiles?: LinkedViewVaultFileActions;
}

const editorBridges = new WeakMap<HTMLElement, LinkedViewEditorBridge>();

export function registerLinkedViewEditorBridge(
  element: HTMLElement,
  bridge: LinkedViewEditorBridge,
): () => void {
  editorBridges.set(element, bridge);
  return () => {
    if (editorBridges.get(element) === bridge) editorBridges.delete(element);
  };
}

export function getLinkedViewEditorBridge(element: HTMLElement): LinkedViewEditorBridge | null {
  return editorBridges.get(element) ?? null;
}

function findUniqueViewData(doc: DocNode, viewId: string): PolarisDadosViewData | null {
  if (polarisDadosViewDocIssue(doc) !== null) return null;
  let found: PolarisDadosViewData | null = null;
  let count = 0;
  const visit = (node: DocNode) => {
    if (node.type === POLARIS_DADOS_VIEW_NODE && node.attrs?.viewId === viewId) {
      count += 1;
      if (isPolarisDadosViewData(node.attrs)) found = node.attrs;
    }
    node.content?.forEach(visit);
  };
  visit(doc);
  return count === 1 ? found : null;
}

function replaceViewNodeAttrs(doc: DocNode, viewId: string, attrs: PolarisDadosViewData): DocNode | null {
  let changed = false;
  const visit = (node: DocNode): DocNode => {
    if (node.type === POLARIS_DADOS_VIEW_NODE && node.attrs?.viewId === viewId) {
      changed = true;
      return { type: node.type, attrs: { ...attrs } };
    }
    if (!node.content) return node;
    let childChanged = false;
    const content = node.content.map((child) => {
      const next = visit(child);
      if (next !== child) childChanged = true;
      return next;
    });
    if (!childChanged) return node;
    changed = true;
    return { ...node, content };
  };
  const next = visit(doc);
  return changed ? next : null;
}

function removeViewNodeFromDoc(doc: DocNode, viewId: string): DocNode | null {
  let removed = false;
  const visitChildren = (nodes: readonly DocNode[]): DocNode[] => {
    const out: DocNode[] = [];
    for (const child of nodes) {
      if (child.type === POLARIS_DADOS_VIEW_NODE && child.attrs?.viewId === viewId) {
        removed = true;
        continue;
      }
      if (Array.isArray(child.content)) {
        const nextChildren = visitChildren(child.content);
        if (nextChildren !== child.content) {
          out.push({ ...child, content: nextChildren });
          continue;
        }
      }
      out.push(child);
    }
    return out;
  };
  const nextContent = visitChildren(doc.content ?? []);
  if (!removed) return null;
  return {
    ...doc,
    content: nextContent.length > 0 ? nextContent : [{ type: 'paragraph' }],
  };
}

export type ChangeLinkedViewSourceResult =
  | {
      readonly ok: true;
      readonly status: 'staged' | 'no-op';
      readonly pageId: PageId;
      readonly viewId: string;
      readonly sourceDatabaseId: PageId;
      readonly assessment: SourceChangeAssessment;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly assessment?: SourceChangeAssessment;
    };

/** Changes the source database of a linked view only after validating protection and schema compatibility. */
export function changeLinkedViewSource(params: {
  readonly session: WorkspaceSession;
  readonly pageId: PageId;
  readonly viewId: string;
  readonly targetDatabaseId: PageId;
  readonly isHostReadonly?: () => boolean;
}): ChangeLinkedViewSourceResult {
  const { session, pageId, viewId, targetDatabaseId, isHostReadonly } = params;
  if (session.isClosed) {
    return { ok: false, code: 'session-closed', message: 'The workspace session is closed.' };
  }
  if (session.saveStatus.errorCode === 'save-conflict') {
    return {
      ok: false,
      code: 'save-conflict',
      message: session.saveStatus.error ?? 'A previous save conflicted.',
    };
  }
  if (isHostReadonly?.()) {
    return { ok: false, code: 'host-protected', message: 'Morrow is in read-only mode.' };
  }

  const initialState = session.getState();
  const hostPage = initialState.pages[pageId];
  const initialDoc = initialState.docs[pageId];
  if (!hostPage || isEffectivelyTrashed(initialState.pages, pageId) || !initialDoc) {
    return { ok: false, code: 'host-unavailable', message: 'The host page is unavailable.' };
  }
  if (
    hostPage.encrypted ||
    session.unreadable.has(pageId) ||
    session.protectedReasons.has(pageId)
  ) {
    return {
      ok: false,
      code: 'host-protected',
      message: session.protectedReasons.get(pageId) ?? 'The host page is protected or read-only.',
    };
  }

  const initialData = findUniqueViewData(initialDoc, viewId);
  if (!initialData) {
    return { ok: false, code: 'view-missing', message: 'The linked view could not be located uniquely.' };
  }

  const initialAssessment = inspectSourceChangeCompatibility({
    state: initialState,
    viewConfig: initialData,
    currentSourceDatabaseId: initialData.sourceDatabaseId,
    targetSourceDatabaseId: targetDatabaseId,
    hostPageId: pageId,
    protectedIds: new Set(session.protectedReasons.keys()),
    unreadableIds: session.unreadable,
  });
  if (initialAssessment.sameSource && initialAssessment.compatible && initialAssessment.blocker === null) {
    return {
      ok: true,
      status: 'no-op',
      pageId,
      viewId,
      sourceDatabaseId: targetDatabaseId,
      assessment: initialAssessment,
    };
  }
  if (!initialAssessment.allowed) {
    return {
      ok: false,
      code: initialAssessment.blocker ?? 'incompatible-schema',
      message: initialAssessment.reasons[0] ?? 'The selected database is not compatible with this view.',
      assessment: initialAssessment,
    };
  }

  if (!commitPageEditorDraft(session, pageId)) {
    return {
      ok: false,
      code: 'page-editor-conflict',
      message: 'The open page editor could not commit its current draft.',
    };
  }

  const latestState = session.getState();
  const latestDoc = latestState.docs[pageId];
  const latestData = latestDoc ? findUniqueViewData(latestDoc, viewId) : null;
  if (!latestDoc || !latestData) {
    return { ok: false, code: 'view-missing', message: 'The linked view is no longer present.' };
  }
  const latestAssessment = inspectSourceChangeCompatibility({
    state: latestState,
    viewConfig: latestData,
    currentSourceDatabaseId: latestData.sourceDatabaseId,
    targetSourceDatabaseId: targetDatabaseId,
    hostPageId: pageId,
    protectedIds: new Set(session.protectedReasons.keys()),
    unreadableIds: session.unreadable,
  });
  if (!latestAssessment.allowed) {
    return {
      ok: false,
      code: latestAssessment.blocker ?? 'incompatible-schema',
      message: latestAssessment.reasons[0] ?? 'The selected database is no longer compatible with this view.',
      assessment: latestAssessment,
    };
  }

  const targetPropIds = new Set(
    (latestState.pages[targetDatabaseId]?.database?.properties ?? []).map((prop) => prop.id),
  );
  const isValidTargetColumnKey = (id: string) =>
    id === POLARIS_DADOS_ROW_TITLE_COLUMN || targetPropIds.has(id);
  const filterRecord = <T>(record: Readonly<Record<string, T>> | undefined): Record<string, T> | undefined => {
    if (!record) return undefined;
    const entries = Object.entries(record).filter(([key]) => isValidTargetColumnKey(key));
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
  };
  const filteredHiddenColumns = latestData.hiddenColumns?.filter(isValidTargetColumnKey);
  const filteredColumnWidths = filterRecord(latestData.columnWidths);
  const filteredColumnAlign = filterRecord(latestData.columnAlign);
  const filteredColumnWrap = filterRecord(latestData.columnWrap);

  const nextData: PolarisDadosViewData = {
    version: 1,
    viewId: latestData.viewId,
    sourceDatabaseId: targetDatabaseId,
    title: latestData.title,
    columnOrder: [...latestData.columnOrder],
    filter: latestData.filter ? { ...latestData.filter } : null,
    ...(latestData.hideTitle === true ? { hideTitle: true } : {}),
    ...(latestData.collapsed === true ? { collapsed: true } : {}),
    ...(latestData.layout === 'list' || latestData.layout === 'gallery' ? { layout: latestData.layout } : {}),
    ...(typeof latestData.search === 'string' && latestData.search.length > 0 ? { search: latestData.search } : {}),
    ...(latestData.filterGroups ? { filterGroups: latestData.filterGroups } : {}),
    ...(filteredColumnWidths ? { columnWidths: filteredColumnWidths } : {}),
    ...(filteredHiddenColumns && filteredHiddenColumns.length > 0 ? { hiddenColumns: filteredHiddenColumns } : {}),
    ...(filteredColumnAlign ? { columnAlign: filteredColumnAlign } : {}),
    ...(filteredColumnWrap ? { columnWrap: filteredColumnWrap } : {}),
    ...(typeof latestData.frozenColumns === 'number' &&
    latestData.frozenColumns >= 1 &&
    latestData.frozenColumns <= 4
      ? { frozenColumns: latestData.frozenColumns }
      : {}),
    ...(latestData.rowHeight === 'compact' || latestData.rowHeight === 'tall'
      ? { rowHeight: latestData.rowHeight }
      : {}),
  };
  const canonical = decodePolarisDadosViewMarker(encodePolarisDadosViewMarker(nextData));
  if (!canonical) {
    return { ok: false, code: 'invalid-config', message: 'The updated view payload is invalid.' };
  }

  const nextDoc = replaceViewNodeAttrs(latestDoc, viewId, canonical);
  if (!nextDoc) {
    return { ok: false, code: 'view-missing', message: 'The linked view node could not be updated.' };
  }
  if (!canSynchronizePageEditorDoc(session, pageId, latestDoc, nextDoc)) {
    return {
      ok: false,
      code: 'page-editor-conflict',
      message: 'An open page editor cannot accept this source change safely.',
    };
  }

  const exec = session.execute({ type: 'page.setDoc', id: pageId, doc: nextDoc, now: Date.now() });
  if (!exec.ok) {
    return { ok: false, code: 'read-only', message: exec.error };
  }
  if (!isPageEditorDocumentSynchronized(session, pageId)) {
    return {
      ok: false,
      code: 'page-editor-conflict',
      message: 'An open page editor did not synchronize after changing the source.',
    };
  }

  return {
    ok: true,
    status: 'staged',
    pageId,
    viewId,
    sourceDatabaseId: targetDatabaseId,
    assessment: latestAssessment,
  };
}

export type RemoveLinkedViewResult =
  | {
      readonly ok: true;
      readonly status: 'staged';
      readonly viaEditor: boolean;
      readonly pageId: PageId;
      readonly viewId: string;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
    };

/** Removes only the linked-view embed node from its host note, leaving the source database intact. */
export function removeLinkedViewEmbed(params: {
  readonly session: WorkspaceSession;
  readonly pageId: PageId;
  readonly viewId: string;
  readonly element?: HTMLElement;
  readonly isHostReadonly?: () => boolean;
}): RemoveLinkedViewResult {
  const { session, pageId, viewId, element, isHostReadonly } = params;
  if (session.isClosed) {
    return { ok: false, code: 'session-closed', message: 'The workspace session is closed.' };
  }
  if (session.saveStatus.errorCode === 'save-conflict') {
    return {
      ok: false,
      code: 'save-conflict',
      message: session.saveStatus.error ?? 'A previous save conflicted.',
    };
  }
  if (isHostReadonly?.()) {
    return { ok: false, code: 'host-protected', message: 'Morrow is in read-only mode.' };
  }

  const state = session.getState();
  const hostPage = state.pages[pageId];
  const hostDoc = state.docs[pageId];
  if (!hostPage || isEffectivelyTrashed(state.pages, pageId) || !hostDoc) {
    return { ok: false, code: 'host-unavailable', message: 'The host page is unavailable.' };
  }
  if (
    hostPage.encrypted ||
    session.unreadable.has(pageId) ||
    session.protectedReasons.has(pageId)
  ) {
    return {
      ok: false,
      code: 'host-protected',
      message: session.protectedReasons.get(pageId) ?? 'The host page is protected or read-only.',
    };
  }

  const bridge = element ? getLinkedViewEditorBridge(element) : null;
  if (bridge) {
    if (!bridge.isEditable()) {
      return { ok: false, code: 'host-protected', message: 'The host editor is read-only.' };
    }
    if (!bridge.removeViewNode()) {
      return { ok: false, code: 'view-missing', message: 'The linked view could not be removed from the editor.' };
    }
    commitPageEditorDraft(session, pageId);
    return { ok: true, status: 'staged', viaEditor: true, pageId, viewId };
  }

  if (!findUniqueViewData(hostDoc, viewId)) {
    return { ok: false, code: 'view-missing', message: 'The linked view could not be located uniquely.' };
  }
  if (!commitPageEditorDraft(session, pageId)) {
    return {
      ok: false,
      code: 'page-editor-conflict',
      message: 'The open page editor could not commit its current draft.',
    };
  }

  const latestDoc = session.getState().docs[pageId];
  if (!latestDoc || !findUniqueViewData(latestDoc, viewId)) {
    return { ok: false, code: 'view-missing', message: 'The linked view is no longer present.' };
  }
  const nextDoc = removeViewNodeFromDoc(latestDoc, viewId);
  if (!nextDoc) {
    return { ok: false, code: 'view-missing', message: 'The linked view node could not be removed.' };
  }
  if (!canSynchronizePageEditorDoc(session, pageId, latestDoc, nextDoc)) {
    return {
      ok: false,
      code: 'page-editor-conflict',
      message: 'An open page editor cannot accept this view removal safely.',
    };
  }
  const exec = session.execute({ type: 'page.setDoc', id: pageId, doc: nextDoc, now: Date.now() });
  if (!exec.ok) {
    return { ok: false, code: 'read-only', message: exec.error };
  }
  return { ok: true, status: 'staged', viaEditor: false, pageId, viewId };
}
