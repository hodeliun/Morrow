import { Extension } from '@tiptap/core';
import type { AnyExtension, Editor, EditorEvents } from '@tiptap/core';
import { closeHistory, isHistoryTransaction, redoDepth } from '@tiptap/pm/history';
import type { Node as ProseNode } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import { Step } from '@tiptap/pm/transform';
import type { Command } from '../../core/commands';
import { normalizeNamedControls } from '../../core/controls';
import { walk } from '../../core/doc';
import { linkedBlockIds } from '../../core/links';
import type { DocNode, NamedControlDef, PageId, WorkspaceState } from '../../core/model';
import { fail, ok } from '../../core/result';
import type { Result } from '../../core/result';
import { isEffectivelyTrashed } from '../../core/tree';
import type { WorkspaceSession } from '../../storage/session';
import { targetPane } from '../tabs';
import type { PaneId } from '../tabs';
import { registerCommit } from './commits';
import {
  invalidateNamedControlHistoryRedo,
  recordNamedControlHistoryChanges,
} from './namedControlHistoryRegistry';
import { toast } from '../ui';
import { getSession, getWorkspaceSessionGeneration, isCurrentWorkspaceSession, runAll } from '../workspace';

const HOST_SYNC = 'morrowPageEditorHostSync';
const entries = new WeakMap<WorkspaceSession, Map<PageId, Entry>>();
const peersByEditor = new WeakMap<Editor, Peer>();

type ConflictKind = 'external' | 'peer-sync' | 'external-clean-sync' | 'unrepresentable';

interface AcceptedProjection {
  editorDoc: DocNode;
  sessionDoc: DocNode;
}

interface Entry {
  session: WorkspaceSession;
  pageId: PageId;
  baselineSessionDoc: DocNode;
  baselinePMDoc: DocNode | null;
  draftPMDoc: DocNode;
  acceptedProjection: AcceptedProjection | null;
  observedSessionDoc: DocNode;
  projected: boolean;
  dirty: boolean;
  conflict: ConflictKind | null;
  error: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  timerOwner: Peer | null;
  peers: Set<Peer>;
  preservedPeerDrafts: DocNode[];
  owner: Peer | null;
  commitInProgress: boolean;
  commitAuthorized: boolean;
  pendingCommitDoc: DocNode | null;
  pendingAckDoc: DocNode | null;
  unregisterCommit: (() => void) | null;
  unsubscribeSession: (() => void) | null;
  unsubscribeClose: (() => void) | null;
  commit: () => boolean;
}

interface Peer {
  entry: Entry;
  editor: Editor | null;
  pane: PaneId;
  workspaceGeneration: number | null;
  editable: boolean;
  editableGeneration: number;
  ready: boolean;
  disposed: boolean;
  insertionListeners: Set<() => void>;
  hostSyncDepth: number;
  pendingRoot: Transaction | null;
  pendingExpected: DocNode | null;
  onDirty: (dirty: boolean) => void;
  preserveBlockId: (id: string) => boolean;
}

/** Private host identity used by the plugin insertion capture; it never crosses the plugin API. */
export interface PageEditorInsertionPeer {
  readonly identity: object;
  readonly session: WorkspaceSession;
  readonly sessionGeneration: number | null;
  readonly pageId: PageId;
  readonly pane: PaneId;
  readonly editableGeneration: number;
}

/** Captured review state for one page-editor peer before an atomic named-control change. */
export interface PageEditorRevision {
  readonly identity: object;
  readonly session: WorkspaceSession;
  readonly sessionGeneration: number;
  readonly location: string | null;
  readonly pageId: PageId;
  readonly editableGeneration: number;
  readonly sessionDoc: DocNode;
  readonly editorDoc: DocNode;
  readonly controlDefinitions: string;
}

export type PageEditorNamedControlChange =
  | { readonly type: 'configure'; readonly control: NamedControlDef; readonly includeValue?: boolean }
  | { readonly type: 'configureMany'; readonly controls: readonly NamedControlDef[]; readonly includeValue?: boolean }
  | {
      readonly type: 'configureAndDeleteMany';
      readonly controls: readonly NamedControlDef[];
      readonly controlIds: readonly string[];
      readonly includeValue?: boolean;
    }
  | { readonly type: 'delete'; readonly controlId: string }
  | { readonly type: 'deleteMany'; readonly controlIds: readonly string[] }
  | null;

export function pageEditorInsertionPeerFor(editor: Editor): PageEditorInsertionPeer | null {
  const peer = peersByEditor.get(editor);
  if (!peer || peer.disposed || peer.editor !== editor) return null;
  return {
    identity: peer,
    session: peer.entry.session,
    sessionGeneration: peer.workspaceGeneration,
    pageId: peer.entry.pageId,
    pane: peer.pane,
    editableGeneration: peer.editableGeneration,
  };
}

export function isPageEditorInsertionPeerCurrent(editor: Editor, expected: PageEditorInsertionPeer): boolean {
  const peer = peersByEditor.get(editor);
  return Boolean(
    peer &&
    peer === expected.identity &&
    peer.editor === editor &&
    !peer.disposed &&
    peer.entry.session === expected.session &&
    peer.workspaceGeneration === expected.sessionGeneration &&
    peer.entry.pageId === expected.pageId &&
    peer.pane === expected.pane &&
    peer.editableGeneration === expected.editableGeneration,
  );
}

/**
 * Checks the live page-editor context without comparing transient draft docs.
 * This is also useful for distinguishing a mutation fence from a stale peer.
 */
export function isPageEditorInsertionContextCurrent(editor: Editor, expected: PageEditorInsertionPeer): boolean {
  const peer = peersByEditor.get(editor);
  if (
    !peer ||
    !isPageEditorInsertionPeerCurrent(editor, expected) ||
    !peer.ready ||
    peer.workspaceGeneration === null ||
    !isCurrentWorkspaceSession(peer.entry.session, peer.workspaceGeneration) ||
    !peer.editable ||
    peer.disposed ||
    !editor.isEditable ||
    editor.isDestroyed ||
    peer.entry.session.isClosed ||
    peer.entry.conflict ||
    peer.entry.error ||
    peer.entry.commitInProgress ||
    !peer.entry.projected ||
    !peer.entry.draftPMDoc
  )
    return false;

  const state = peer.entry.session.getState();
  const page = state.pages[peer.entry.pageId];
  return Boolean(
    page &&
      !page.encrypted &&
      !isEffectivelyTrashed(state.pages, peer.entry.pageId) &&
      !peer.entry.session.unreadable.has(peer.entry.pageId) &&
      !peer.entry.session.protectedReasons.has(peer.entry.pageId) &&
      state.docs[peer.entry.pageId],
  );
}

/**
 * Cheap context gate for offering page-editor-only actions while a transaction's
 * coordinator draft is still catching up. Execution must still use
 * `canInsertPageEditorTarget`, which also compares the live editor and peers.
 */
export function canOfferPageEditorTarget(editor: Editor, expected: PageEditorInsertionPeer): boolean {
  return isPageEditorInsertionContextCurrent(editor, expected) && !expected.session.isMutationFenced;
}

export function canInsertPageEditorTarget(editor: Editor, expected: PageEditorInsertionPeer): boolean {
  const peer = peersByEditor.get(editor);
  if (
    !peer ||
    !isPageEditorInsertionPeerCurrent(editor, expected) ||
    !peer.ready ||
    peer.workspaceGeneration === null ||
    !isCurrentWorkspaceSession(peer.entry.session, peer.workspaceGeneration) ||
    !peer.editable ||
    peer.disposed ||
    !editor.isEditable ||
    editor.isDestroyed ||
    peer.entry.session.isClosed
  )
    return false;

  const entry = peer.entry;
  if (
    entry.conflict || entry.error || entry.commitInProgress || !entry.projected || !entry.draftPMDoc ||
    hasProvisionalEditorNode(entry.draftPMDoc)
  )
    return false;
  const state = entry.session.getState();
  const page = state.pages[entry.pageId];
  const current = state.docs[entry.pageId];
  if (
    !page ||
    page.encrypted ||
    isEffectivelyTrashed(state.pages, entry.pageId) ||
    entry.session.unreadable.has(entry.pageId) ||
    entry.session.protectedReasons.has(entry.pageId) ||
    !current ||
    !samePageContent(current, entry.baselineSessionDoc) ||
    !samePageContent(current, entry.observedSessionDoc) ||
    !jsonEqual(editor.getJSON(), entry.draftPMDoc)
  )
    return false;

  return [...entry.peers].every((item) => {
    if (!item.ready || item.disposed) return true;
    return Boolean(
      item.editor && !item.editor.isDestroyed && jsonEqual(item.editor.getJSON(), entry.draftPMDoc),
    );
  });
}

/** Captures the current page-editor peer and its document baselines before a named-control edit. */
export function capturePageEditorRevision(editor: Editor, pageId: PageId): PageEditorRevision | null {
  const peer = peersByEditor.get(editor);
  if (!peer || peer.entry.pageId !== pageId || !isCurrentPageEditorRevisionPeer(peer, editor)) return null;
  const entry = peer.entry;
  const session = entry.session;
  const sessionGeneration = getWorkspaceSessionGeneration();
  try {
    if (getSession() !== session || !isCurrentWorkspaceSession(session, sessionGeneration)) return null;
  } catch {
    return null;
  }
  const current = session.getState().docs[pageId];
  if (
    !current ||
    !entry.projected ||
    !entry.draftPMDoc ||
    entry.conflict ||
    entry.error ||
    entry.commitInProgress ||
    session.isMutationFenced ||
    !jsonEqual(current, entry.baselineSessionDoc) ||
    !jsonEqual(current, entry.observedSessionDoc) ||
    !jsonEqual(editor.getJSON(), entry.draftPMDoc) ||
    !revisionPageIsWritable(session, pageId)
  )
    return null;

  return {
    identity: peer,
    session,
    sessionGeneration,
    location: session.location,
    pageId,
    editableGeneration: peer.editableGeneration,
    sessionDoc: structuredClone(entry.baselineSessionDoc),
    editorDoc: structuredClone(entry.draftPMDoc),
    controlDefinitions: controlDefinitionsSignature(session.getState().pages[pageId]!),
  };
}

/**
 * Applies a reviewed page-editor transaction and its named-control metadata as one workspace batch.
 * No caller writes the NodeView document directly, and stale peers cannot replace a newer page.
 */
export function commitPageEditorRevision(
  editor: Editor,
  revision: PageEditorRevision,
  transaction: Transaction,
  change: PageEditorNamedControlChange,
  dispatchOwner?: (transaction: Transaction) => void,
): Result<WorkspaceState> {
  if (!isCurrentPageEditorRevision(revision, editor))
    return fail('The page changed while this control was being configured. Review it again before saving.');

  const peer = peersByEditor.get(editor)!;
  const entry = peer.entry;
  const ownerTransaction = transaction.setMeta(HOST_SYNC, true);
  let targetDoc: DocNode;
  peer.hostSyncDepth++;
  try {
    targetDoc = editor.state.applyTransaction(ownerTransaction).state.doc.toJSON() as DocNode;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  } finally {
    peer.hostSyncDepth--;
  }
  const persistedDoc = withoutProvisionalEditorNodes(targetDoc);
  const currentSessionDoc = revision.session.getState().docs[revision.pageId];
  if (!currentSessionDoc) return fail('The page is no longer available. Review it again before saving this control.');
  const writeDocument = !samePersistedPageBody(editor, currentSessionDoc, persistedDoc);
  const writePage = change !== null || writeDocument;
  const expectedSessionDoc = writeDocument ? persistedDoc : currentSessionDoc;
  if (
    !transaction.docChanged ||
    !jsonEqual(transaction.before.toJSON(), revision.editorDoc) ||
    !jsonEqual(editor.getJSON(), revision.editorDoc) ||
    !revisionCommandsMatch(revision.session, revision.pageId, targetDoc, change)
  )
    return fail('The page changed while this control was being configured. Review it again before saving.');

  const livePeers = [...entry.peers].filter(
    (item) => item.ready && item.editor && !item.editor.isDestroyed,
  );
  const prepared: Array<{ peer: Peer; transaction: Transaction }> = [];
  let projectedBaseline: DocNode;
  try {
    for (const item of livePeers) {
      if (!jsonEqual(item.editor!.getJSON(), revision.editorDoc)) {
        return fail('Another open view has a different page draft. Review the page before saving this control.');
      }
      const nextTransaction = item === peer
        ? ownerTransaction
        : buildFanoutTransaction(item, ownerTransaction.steps.map((step) => step.toJSON()), targetDoc);
      preflightHostSync(item, nextTransaction, targetDoc);
      prepared.push({ peer: item, transaction: nextTransaction });
    }
    const projected = livePeers.map((item) => projectDoc(item.editor!, persistedDoc));
    projectedBaseline = projected[0] ?? projectDoc(editor, persistedDoc);
    if (projected.some((doc) => !jsonEqual(doc, projectedBaseline)))
      return fail('The saved page cannot be represented consistently in all open views.');
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }

  if (!isCurrentPageEditorRevision(revision, editor))
    return fail('The page changed while this control was being configured. Review it again before saving.');

  const now = Date.now();
  const configuredControls = change?.type === 'configure'
    ? [change.control]
    : change?.type === 'configureMany'
      ? change.controls
      : change?.type === 'configureAndDeleteMany'
        ? change.controls
      : [];
  const deletedControlIds = change?.type === 'delete'
    ? [change.controlId]
    : change?.type === 'deleteMany'
      ? change.controlIds
      : change?.type === 'configureAndDeleteMany'
        ? change.controlIds
      : [];
  const includeValue = change?.type === 'configure' || change?.type === 'configureMany' || change?.type === 'configureAndDeleteMany'
    ? change.includeValue === true
    : false;
  const commands: Command[] = [
    ...configuredControls.map((control) => ({
      type: 'page.control.configure' as const,
      id: revision.pageId,
      control,
      ...(includeValue ? { includeValue: true } : {}),
      now,
    })),
    ...deletedControlIds.map((controlId) => ({ type: 'page.control.delete' as const, id: revision.pageId, controlId, now })),
    ...(writeDocument ? [{ type: 'page.setDoc' as const, id: revision.pageId, doc: persistedDoc, now }] : []),
  ];

  const previousStates = prepared.map(({ peer: preparedPeer }) => ({
    peer: preparedPeer,
    state: preparedPeer.editor!.state,
  }));
  try {
    for (const item of prepared) {
      item.peer.hostSyncDepth++;
      try {
        if (item.peer === peer && dispatchOwner) dispatchOwner(item.transaction);
        else item.peer.editor!.view.dispatch(item.transaction);
        if (!jsonEqual(item.peer.editor!.getJSON(), targetDoc)) {
          throw new Error('The page change could not be synchronized across all open views.');
        }
      } finally {
        item.peer.hostSyncDepth--;
      }
    }
    if (!isCurrentPageEditorRevision(revision, editor, targetDoc)) {
      throw new Error('The page changed before all open views accepted the control update.');
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const restoreError = restorePageEditorStates(previousStates);
    if (restoreError) {
      preservePeerDrafts(entry);
      reportError(entry, `${message} Editor state restoration also failed: ${restoreError}`, 'peer-sync');
      notifyDirty(entry);
      return fail(`${message} Editor state restoration also failed: ${restoreError}`);
    }
    return fail(message);
  }

  entry.commitInProgress = writePage;
  entry.pendingCommitDoc = writePage ? expectedSessionDoc : null;
  entry.pendingAckDoc = null;
  let result: Result<WorkspaceState>;
  try {
    result = writePage ? runAll(commands) : ok(revision.session.getState());
  } catch (error) {
    const accepted = acceptedRevisionState(
      revision,
      editor,
      targetDoc,
      expectedSessionDoc,
      change,
      prepared.map(({ peer: preparedPeer }) => preparedPeer),
    );
    if (accepted) {
      // Session listeners run after the batch is enqueued. A later listener can throw
      // after the exact page and definition have already been accepted; keep that commit.
      result = ok(accepted);
    } else {
      entry.commitInProgress = false;
      entry.pendingCommitDoc = null;
      entry.pendingAckDoc = null;
      const message = error instanceof Error ? error.message : String(error);
      const restoreError = restorePageEditorStates(previousStates);
      if (restoreError) {
        preservePeerDrafts(entry);
        reportError(entry, `${message} Editor state restoration also failed: ${restoreError}`, 'peer-sync');
        notifyDirty(entry);
        return fail(`${message} Editor state restoration also failed: ${restoreError}`);
      }
      return fail(message);
    }
  }
  if (!result.ok) {
    entry.commitInProgress = false;
    entry.pendingCommitDoc = null;
    entry.pendingAckDoc = null;
    const restoreError = restorePageEditorStates(previousStates);
    if (restoreError) {
      preservePeerDrafts(entry);
      reportError(entry, `${result.error} Editor state restoration also failed: ${restoreError}`, 'peer-sync');
      notifyDirty(entry);
      return fail(`${result.error} Editor state restoration also failed: ${restoreError}`);
    }
    return result;
  }

  const savedDoc = result.value.docs[revision.pageId]!;
  entry.commitInProgress = false;
  entry.pendingCommitDoc = null;
  entry.pendingAckDoc = null;
  entry.baselineSessionDoc = savedDoc;
  entry.observedSessionDoc = savedDoc;
  entry.baselinePMDoc = projectedBaseline;
  entry.draftPMDoc = targetDoc;
  entry.acceptedProjection = { editorDoc: structuredClone(targetDoc), sessionDoc: structuredClone(savedDoc) };
  entry.projected = true;
  entry.conflict = null;
  entry.error = null;
  entry.dirty = hasProvisionalEditorNode(targetDoc) || !samePageContent(entry.baselinePMDoc, targetDoc);
  entry.owner = entry.dirty ? peer : null;
  entry.commitAuthorized = entry.dirty && peer.editable && !entry.session.isClosed;
  entry.preservedPeerDrafts = [];
  if (entry.dirty && !hasProvisionalEditorNode(targetDoc)) scheduleCommit(entry, peer);
  else clearTimer(entry);
  for (const item of prepared) {
    if (item.peer === peer) {
      try {
        item.peer.editor!.view.dispatch(closeHistoryTransaction(item.peer.editor!));
      } catch {
        // The saved document is already clean; a history boundary is best effort.
      }
    }
  }
  notifyDirty(entry);
  return result;
}

export function subscribePageEditorInsertionPeer(
  editor: Editor,
  expected: PageEditorInsertionPeer,
  listener: () => void,
): () => void {
  const peer = peersByEditor.get(editor);
  if (!peer || peer !== expected.identity || peer.disposed) return () => {};
  peer.insertionListeners.add(listener);
  return () => peer.insertionListeners.delete(listener);
}

export interface PageEditorCoordinator {
  extension: AnyExtension;
  attach(editor: Editor): void;
  ready(): void;
  content(): DocNode;
  handleUpdate(update: EditorEvents['update']): void;
  observeSessionDoc(doc: DocNode): void;
  setEditable(editable: boolean): void;
  setPane(pane: PaneId): void;
  commit(): boolean;
  dispose(): void;
}

function jsonEqual(first: unknown, second: unknown): boolean {
  if (Object.is(first, second)) return true;
  if (Array.isArray(first) || Array.isArray(second)) {
    return (
      Array.isArray(first) &&
      Array.isArray(second) &&
      first.length === second.length &&
      first.every((value, index) => jsonEqual(value, second[index]))
    );
  }
  if (first && second && typeof first === 'object' && typeof second === 'object') {
    const firstKeys = Object.keys(first).sort();
    const secondKeys = Object.keys(second).sort();
    return (
      firstKeys.length === secondKeys.length &&
      firstKeys.every(
        (key, index) => key === secondKeys[index] && jsonEqual((first as Record<string, unknown>)[key], (second as Record<string, unknown>)[key]),
      )
    );
  }
  return false;
}

function withoutTrailingEmpty(doc: DocNode): DocNode {
  const content = [...(doc.content ?? [])];
  while (content.length > 0) {
    const last = content[content.length - 1]!;
    if (last.type !== 'paragraph' || (last.content?.length ?? 0) > 0) break;
    content.pop();
  }
  return { ...doc, content };
}

function samePageContent(first: DocNode, second: DocNode): boolean {
  return jsonEqual(withoutTrailingEmpty(first), withoutTrailingEmpty(second));
}

/** Compares Markdown-visible content while ignoring editor-only routing flags on control markers. */
function samePersistedPageBody(editor: Editor, first: DocNode, second: DocNode): boolean {
  const markdownShape = (doc: DocNode): DocNode => {
    const normalize = (node: DocNode): DocNode => {
      let attrs = node.attrs;
      if (node.type === 'namedControl' && attrs) {
        const { pageId: _pageId, provisional: _provisional, ...persistedAttrs } = attrs;
        attrs = persistedAttrs;
      }
      return {
        ...node,
        ...(attrs ? { attrs } : {}),
        ...(node.content ? { content: node.content.map(normalize) } : {}),
      };
    };
    return normalize(projectDoc(editor, withoutProvisionalEditorNodes(doc)));
  };
  try {
    return samePageContent(markdownShape(first), markdownShape(second));
  } catch {
    return false;
  }
}

function trailingEmptyParagraphs(doc: DocNode): DocNode[] {
  const content = doc.content ?? [];
  let count = 0;
  for (let index = content.length - 1; index >= 0; index--) {
    const node = content[index]!;
    if (node.type !== 'paragraph' || (node.content?.length ?? 0) > 0) break;
    count += 1;
  }
  return content.slice(content.length - count);
}

function preserveTrailingEmptyParagraphs(projected: DocNode, current: DocNode): DocNode {
  const projectedPads = trailingEmptyParagraphs(projected);
  const currentPads = trailingEmptyParagraphs(current);
  if (currentPads.length <= projectedPads.length) return projected;
  return {
    ...projected,
    content: [...(projected.content ?? []), ...currentPads.slice(projectedPads.length)],
  };
}

function projectDoc(editor: Editor, doc: DocNode): DocNode {
  return editor.schema.nodeFromJSON(doc).toJSON() as DocNode;
}

function projectHostSyncDoc(editor: Editor, doc: DocNode): DocNode {
  return preserveTrailingEmptyParagraphs(projectDoc(editor, doc), editor.getJSON() as DocNode);
}

interface NodeAttributeChange {
  position: number;
  target: ProseNode;
}

function collectAttributeChanges(
  current: ProseNode,
  target: ProseNode,
  position: number,
  changes: NodeAttributeChange[],
): boolean {
  if (current.type !== target.type || current.childCount !== target.childCount) return false;
  if (current.isText || target.isText) return current.eq(target);
  if (!jsonEqual(current.marks.map((mark) => mark.toJSON()), target.marks.map((mark) => mark.toJSON())))
    return false;

  if (!jsonEqual(current.attrs, target.attrs)) changes.push({ position, target });
  let offset = 0;
  for (let index = 0; index < current.childCount; index++) {
    const child = current.child(index);
    if (!collectAttributeChanges(child, target.child(index), position + 1 + offset, changes)) return false;
    offset += child.nodeSize;
  }
  return true;
}

function attributeOnlyTransaction(editor: Editor, target: ProseNode): Transaction | null {
  const changes: NodeAttributeChange[] = [];
  if (!collectAttributeChanges(editor.state.doc, target, -1, changes) || changes.length === 0) return null;
  const transaction = editor.state.tr;
  for (const change of changes) {
    transaction.setNodeMarkup(change.position, change.target.type, change.target.attrs, change.target.marks);
  }
  return jsonEqual(transaction.doc.toJSON(), target.toJSON()) ? transaction : null;
}

function preflightHostSync(peer: Peer, transaction: Transaction, expectedDoc: DocNode): void {
  const editor = peer.editor;
  if (!editor || editor.isDestroyed) throw new Error('An open page editor closed before its changes could be shared.');
  const pendingRoot = peer.pendingRoot;
  const pendingExpected = peer.pendingExpected;
  peer.hostSyncDepth++;
  try {
    const simulation = editor.state.applyTransaction(transaction);
    if (!jsonEqual(simulation.state.doc.toJSON(), expectedDoc)) {
      throw new Error('The page could not be synchronized across all open views.');
    }
  } finally {
    peer.hostSyncDepth--;
    peer.pendingRoot = pendingRoot;
    peer.pendingExpected = pendingExpected;
  }
}

function prepareHostSync(peer: Peer, target: DocNode): Transaction | null {
  const editor = peer.editor;
  if (!editor || editor.isDestroyed) throw new Error('An open page editor closed before its changes could be shared.');
  const current = editor.state.doc;
  const targetNode = editor.schema.nodeFromJSON(target);
  let transaction = attributeOnlyTransaction(editor, targetNode);
  if (!transaction) {
    const start = current.content.findDiffStart(targetNode.content);
    if (start === null) return null;
    const end = current.content.findDiffEnd(targetNode.content);
    if (!end) throw new Error('The page change could not be applied to all open views.');
    const overlap = start - Math.min(end.a, end.b);
    const endA = end.a + Math.max(0, overlap);
    const endB = end.b + Math.max(0, overlap);
    transaction = editor.state.tr.replace(start, endA, targetNode.slice(start, endB));
  }
  if (!jsonEqual(transaction.doc.toJSON(), target)) {
    throw new Error('The page change could not be applied safely to all open views.');
  }
  transaction.setMeta('addToHistory', false).setMeta(HOST_SYNC, true);
  preflightHostSync(peer, transaction, target);
  return transaction;
}

function dropUnlinkedBlockIds(doc: DocNode, linked: Set<string>, preserve: (id: string) => boolean): DocNode {
  const visit = (node: DocNode): DocNode => {
    const id = node.attrs?.blockId;
    const attrs =
      typeof id === 'string' && id.length > 0 && !linked.has(id) && !preserve(id)
        ? { ...(node.attrs ?? {}), blockId: null }
        : node.attrs;
    const content = node.content?.map(visit);
    const contentChanged = Boolean(content && content.some((child, index) => child !== node.content?.[index]));
    if (attrs === node.attrs && !contentChanged) return node;
    return {
      ...node,
      ...(attrs ? { attrs } : {}),
      ...(content ? { content } : {}),
    };
  };
  return visit(doc);
}

function blockIds(doc: DocNode): Set<string> {
  const ids = new Set<string>();
  walk(doc, (node) => {
    const id = node.attrs?.blockId;
    if (typeof id === 'string' && id.length > 0) ids.add(id);
  });
  return ids;
}

/** Removes obsolete block anchors in the shared draft without adding undo history. */
function cleanUnlinkedBlockIds(entry: Entry): boolean {
  if (!entry.draftPMDoc) return false;
  const state = entry.session.getState();
  const drafts = [...(entries.get(entry.session)?.values() ?? [])]
    .filter((draft) => draft.dirty && draft.draftPMDoc)
    .map((draft) => [draft.pageId, draft.draftPMDoc!] as const);
  const docs = Object.fromEntries(drafts);
  docs[entry.pageId] = entry.draftPMDoc;
  const linked = linkedBlockIds({ ...state, docs: { ...state.docs, ...docs } }, entry.pageId);
  const baselineIds = blockIds(entry.baselineSessionDoc);
  const isPendingCopy = (id: string) => [...entry.peers].some((peer) => peer.preserveBlockId(id));
  const shouldPreserve = (id: string) => baselineIds.has(id) || isPendingCopy(id);
  const cleaned = dropUnlinkedBlockIds(entry.draftPMDoc, linked, shouldPreserve);
  if (jsonEqual(cleaned, entry.draftPMDoc)) return true;

  const livePeers = [...entry.peers].filter(
    (peer) => peer.ready && peer.editor && !peer.editor.isDestroyed,
  );
  try {
    const targetByPeer = livePeers.map((peer) => ({
      peer,
      target: projectHostSyncDoc(peer.editor!, cleaned),
    }));
    const target = targetByPeer[0]?.target ?? cleaned;
    if (targetByPeer.some(({ target: peerTarget }) => !jsonEqual(peerTarget, target))) {
      throw new Error('The page could not be cleaned consistently in all open views.');
    }
    const prepared = targetByPeer.flatMap(({ peer }) => {
      const transaction = prepareHostSync(peer, target);
      return transaction ? [{ peer, transaction }] : [];
    });

    for (const { peer, transaction } of prepared) {
      peer.hostSyncDepth++;
      try {
        peer.editor!.view.dispatch(transaction);
        if (!jsonEqual(peer.editor!.getJSON(), target)) {
          throw new Error('An open view changed during block ID cleanup.');
        }
      } finally {
        peer.hostSyncDepth--;
      }
    }
    entry.draftPMDoc = target;
    return true;
  } catch (error) {
    preservePeerDrafts(entry);
    const message = error instanceof Error ? error.message : String(error);
    reportError(entry, `${message} The page draft is being kept and autosave stopped.`, 'peer-sync');
    notifyDirty(entry);
    return false;
  }
}

/** Checks that every ready peer can accept a host document without applying it. */
export function canSynchronizePageEditorDoc(
  session: WorkspaceSession,
  pageId: PageId,
  currentDoc: DocNode,
  nextDoc: DocNode,
): boolean {
  if (session.isClosed || session.getState().docs[pageId] !== currentDoc) return false;
  const entry = entries.get(session)?.get(pageId);
  if (!entry) return true;
  if (!isPageEditorDocumentSynchronized(session, pageId)) return false;
  const livePeers = [...entry.peers].filter(
    (peer) => peer.ready && peer.editor && !peer.editor.isDestroyed,
  );
  try {
    const targetByPeer = livePeers.map((peer) => ({ peer, target: projectHostSyncDoc(peer.editor!, nextDoc) }));
    const firstTarget = targetByPeer[0]?.target;
    if (firstTarget && targetByPeer.some(({ target }) => !jsonEqual(target, firstTarget))) return false;
    for (const { peer, target } of targetByPeer) prepareHostSync(peer, target);
    return true;
  } catch {
    return false;
  }
}

/** Returns whether the coordinator and all ready editors reflect the session's current page. */
export function isPageEditorDocumentSynchronized(session: WorkspaceSession, pageId: PageId): boolean {
  if (session.isClosed) return false;
  const entry = entries.get(session)?.get(pageId);
  if (!entry) return true;
  const current = session.getState().docs[pageId];
  if (
    !current ||
    entry.dirty ||
    entry.conflict ||
    entry.error ||
    entry.commitInProgress ||
    !entry.projected ||
    !jsonEqual(current, entry.baselineSessionDoc) ||
    !jsonEqual(current, entry.observedSessionDoc)
  ) return false;
  return [...entry.peers].every((peer) => {
    if (!peer.ready || !peer.editor || peer.editor.isDestroyed) return true;
    return jsonEqual(peer.editor.getJSON(), entry.draftPMDoc);
  });
}

function clearTimer(entry: Entry): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = null;
  entry.timerOwner = null;
}

function notifyDirty(entry: Entry): void {
  for (const peer of entry.peers) peer.onDirty(entry.dirty);
}

function reportError(entry: Entry, message: string, conflict: ConflictKind | null = null): void {
  if (conflict) entry.conflict = conflict;
  const changed = entry.error !== message;
  entry.error = message;
  clearTimer(entry);
  if (changed) toast(message, { tone: 'error' });
}

function removeEntry(entry: Entry): void {
  entry.unregisterCommit?.();
  entry.unregisterCommit = null;
  entry.unsubscribeSession?.();
  entry.unsubscribeSession = null;
  entry.unsubscribeClose?.();
  entry.unsubscribeClose = null;
  const byPage = entries.get(entry.session);
  byPage?.delete(entry.pageId);
  if (byPage?.size === 0) entries.delete(entry.session);
}

function preservePeerDrafts(entry: Entry): void {
  entry.preservedPeerDrafts = [...entry.peers]
    .filter((peer) => peer.editor && !peer.editor.isDestroyed)
    .map((peer) => peer.editor!.getJSON() as DocNode);
}

function setClean(entry: Entry, rawDoc: DocNode, projectedDoc: DocNode, notify = true): void {
  clearTimer(entry);
  entry.baselineSessionDoc = rawDoc;
  entry.observedSessionDoc = rawDoc;
  entry.baselinePMDoc = projectedDoc;
  entry.draftPMDoc = projectedDoc;
  entry.acceptedProjection = null;
  entry.projected = true;
  entry.dirty = false;
  entry.conflict = null;
  entry.error = null;
  entry.owner = null;
  entry.commitAuthorized = false;
  entry.preservedPeerDrafts = [];
  if (notify) notifyDirty(entry);
}

function scheduleCommit(entry: Entry, owner: Peer): void {
  clearTimer(entry);
  if (
    !entry.dirty ||
    entry.conflict ||
    entry.session.isClosed ||
    ![...entry.peers].some((peer) => peer.ready && peer.editable)
  )
    return;
  entry.timerOwner = owner;
  entry.timer = setTimeout(() => {
    entry.timer = null;
    const timerOwner = entry.timerOwner;
    entry.timerOwner = null;
    if (!timerOwner || timerOwner.disposed) {
      const writable = [...entry.peers].find((peer) => peer.ready && peer.editable);
      if (!writable) return;
    }
    commitEntry(entry);
  }, 250);
}

function updateFromSession(entry: Entry, doc: DocNode | undefined): void {
  if (!doc) {
    if (entry.dirty) {
      reportError(entry, 'This page is no longer available. The editor draft is being kept.', 'external');
      notifyDirty(entry);
    }
    return;
  }

  if (entry.commitInProgress && entry.pendingCommitDoc && jsonEqual(doc, entry.pendingCommitDoc)) {
    entry.pendingAckDoc = doc;
    entry.observedSessionDoc = doc;
    return;
  }

  if (!jsonEqual(doc, entry.baselineSessionDoc)) entry.acceptedProjection = null;

  if (jsonEqual(doc, entry.baselineSessionDoc) && entry.conflict !== 'external-clean-sync') {
    entry.observedSessionDoc = doc;
    if (entry.conflict === 'external') {
      entry.conflict = null;
      entry.error = null;
      const owner = entry.owner ?? [...entry.peers].find((peer) => peer.ready && peer.editable) ?? null;
      if (entry.dirty && entry.commitAuthorized && owner) scheduleCommit(entry, owner);
    }
    return;
  }

  // A named-control history step writes the live editor draft together with its page metadata.
  if (entry.dirty && jsonEqual(doc, entry.draftPMDoc)) {
    setClean(entry, doc, doc);
    return;
  }

  if (entry.dirty) {
    if (jsonEqual(doc, entry.observedSessionDoc) && entry.conflict === 'external') return;
    entry.observedSessionDoc = doc;
    reportError(
      entry,
      'The page changed outside this editor. Its draft is kept, and autosave stopped to avoid overwriting the newer page.',
      'external',
    );
    notifyDirty(entry);
    return;
  }

  if (entry.conflict === 'peer-sync' || entry.conflict === 'unrepresentable') {
    entry.observedSessionDoc = doc;
    return;
  }
  if (entry.conflict !== 'external-clean-sync' && jsonEqual(doc, entry.observedSessionDoc)) return;

  const livePeers = [...entry.peers].filter(
    (peer) => peer.ready && peer.editor && !peer.editor.isDestroyed,
  );
  if (livePeers.length === 0) {
    entry.baselineSessionDoc = doc;
    entry.observedSessionDoc = doc;
    entry.baselinePMDoc = null;
    entry.draftPMDoc = doc;
    entry.projected = false;
    entry.conflict = null;
    entry.error = null;
    entry.preservedPeerDrafts = [];
    return;
  }

  try {
    const targetByPeer = livePeers.map((peer) => ({ peer, target: projectHostSyncDoc(peer.editor!, doc) }));
    const firstTarget = targetByPeer[0]!.target;
    if (targetByPeer.some(({ target }) => !jsonEqual(target, firstTarget))) {
      throw new Error('The page could not be loaded consistently in all open views.');
    }

    const prepared: Array<{ peer: Peer; transaction: Transaction }> = [];
    for (const { peer, target } of targetByPeer) {
      const editor = peer.editor!;
      const current = editor.state.doc;
      const targetNode = editor.schema.nodeFromJSON(target);
      let transaction = attributeOnlyTransaction(editor, targetNode);
      if (!transaction) {
        const start = current.content.findDiffStart(targetNode.content);
        if (start === null) continue;
        const end = current.content.findDiffEnd(targetNode.content);
        if (!end) throw new Error('The page change could not be applied to all open views.');
        const overlap = start - Math.min(end.a, end.b);
        const endA = end.a + Math.max(0, overlap);
        const endB = end.b + Math.max(0, overlap);
        transaction = editor.state.tr.replace(start, endA, targetNode.slice(start, endB));
      }
      if (!jsonEqual(transaction.doc.toJSON(), target)) {
        throw new Error('The page change could not be applied safely to all open views.');
      }
      transaction.setMeta('addToHistory', false).setMeta(HOST_SYNC, true);
      preflightHostSync(peer, transaction, target);
      prepared.push({ peer, transaction });
    }

    setClean(entry, doc, firstTarget, false);
    for (const { peer, transaction } of prepared) {
      peer.hostSyncDepth++;
      try {
        peer.editor!.view.dispatch(transaction);
        if (!jsonEqual(peer.editor!.state.doc.toJSON(), firstTarget)) {
          throw new Error('An editor changed the page during synchronization.');
        }
      } finally {
        peer.hostSyncDepth--;
      }
    }
    notifyDirty(entry);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    entry.baselineSessionDoc = doc;
    entry.observedSessionDoc = doc;
    entry.baselinePMDoc = null;
    entry.draftPMDoc = doc;
    entry.projected = false;
    entry.conflict = 'external-clean-sync';
    reportError(entry, `${message} The editor kept its current content and blocked writes.`, 'external-clean-sync');
    notifyDirty(entry);
  }
}

function buildFanoutTransaction(peer: Peer, stepJSON: unknown[], targetDoc: DocNode): Transaction {
  const editor = peer.editor;
  if (!editor || editor.isDestroyed) throw new Error('An open page editor closed before its changes could be shared.');
  const transaction = editor.state.tr;
  for (const serialized of stepJSON) transaction.step(Step.fromJSON(editor.schema, serialized));
  if (!jsonEqual(transaction.doc.toJSON(), targetDoc)) {
    throw new Error('The page draft could not be applied to all open views.');
  }
  transaction.setMeta('addToHistory', false).setMeta(HOST_SYNC, true);
  preflightHostSync(peer, transaction, targetDoc);
  return transaction;
}

function collectLocalSteps(peer: Peer, update: EditorEvents['update'], initial: DocNode): {
  steps: unknown[];
  finalDoc: DocNode;
} {
  let expected = initial;
  const steps: unknown[] = [];
  for (const transaction of [update.transaction, ...update.appendedTransactions]) {
    if (!jsonEqual(transaction.before.toJSON(), expected)) {
      throw new Error('The page editor is behind the latest draft.');
    }
    if (!transaction.docChanged) continue;
    for (const step of transaction.steps) steps.push(step.toJSON());
    expected = transaction.doc.toJSON() as DocNode;
  }
  const editorDoc = peer.editor?.state.doc.toJSON() as DocNode | undefined;
  if (!editorDoc || !jsonEqual(expected, editorDoc)) {
      throw new Error('The page update could not be matched across open views.');
  }
  return { steps, finalDoc: expected };
}

function failLocalSync(entry: Entry, peer: Peer, finalDoc: DocNode, message: string): void {
  entry.acceptedProjection = null;
  preservePeerDrafts(entry);
  entry.draftPMDoc = finalDoc;
  entry.dirty = !entry.baselinePMDoc || !samePageContent(entry.baselinePMDoc, finalDoc);
  entry.owner = peer;
  entry.commitAuthorized = peer.editable && !entry.session.isClosed;
  reportError(entry, `${message} Drafts are kept in the open editors; autosave stopped.`, 'peer-sync');
  notifyDirty(entry);
}

function handleUpdate(entry: Entry, peer: Peer, update: EditorEvents['update']): void {
  if (update.transaction.getMeta(HOST_SYNC) || peer.hostSyncDepth > 0 || !peer.ready) return;
  if (entry.conflict === 'external-clean-sync' || entry.conflict === 'peer-sync' || entry.conflict === 'unrepresentable') {
    return;
  }
  const initial = entry.draftPMDoc;
  let local: { steps: unknown[]; finalDoc: DocNode };
  try {
    if (!initial) throw new Error('The editor page has not been normalized safely.');
    local = collectLocalSteps(peer, update, initial);
  } catch (error) {
    const doc = (peer.editor?.getJSON() ?? initial) as DocNode;
    failLocalSync(entry, peer, doc, error instanceof Error ? error.message : String(error));
    return;
  }

  const prepared: Array<{ peer: Peer; transaction: Transaction }> = [];
  try {
    for (const other of entry.peers) {
      if (other === peer || !other.ready || !other.editor || other.editor.isDestroyed) continue;
      if (!jsonEqual(other.editor.state.doc.toJSON(), initial)) {
        throw new Error('Another open view has a different page draft.');
      }
      prepared.push({
        peer: other,
        transaction: buildFanoutTransaction(other, local.steps, local.finalDoc),
      });
    }
  } catch (error) {
    failLocalSync(entry, peer, local.finalDoc, error instanceof Error ? error.message : String(error));
    return;
  }

  for (const { peer: other, transaction } of prepared) {
    other.hostSyncDepth++;
    try {
      other.editor!.view.dispatch(transaction);
      if (!jsonEqual(other.editor!.state.doc.toJSON(), local.finalDoc)) {
        failLocalSync(
          entry,
          peer,
          local.finalDoc,
          'The page changed differently in another open view.',
        );
        return;
      }
    } finally {
      other.hostSyncDepth--;
    }
  }

  entry.draftPMDoc = local.finalDoc;
  entry.acceptedProjection = null;
  entry.owner = peer;
  entry.dirty = !entry.baselinePMDoc || !samePageContent(entry.baselinePMDoc, local.finalDoc);
  entry.commitAuthorized = peer.editable && !entry.session.isClosed;
  entry.error = entry.conflict ? entry.error : null;
  if (entry.dirty && !entry.conflict) scheduleCommit(entry, peer);
  else clearTimer(entry);
  notifyDirty(entry);
}

function namedControlMarkerCount(doc: DocNode, pageId: PageId, controlId: string): number {
  let count = 0;
  walk(doc, (node) => {
    if (
      node.type === 'namedControl' &&
      node.attrs?.controlId === controlId &&
      (node.attrs?.pageId === undefined || node.attrs.pageId === pageId)
    ) count++;
  });
  return count;
}

function removedNamedControlDefinitions(peer: Peer, targetDoc: DocNode): NamedControlDef[] {
  const { entry } = peer;
  const beforeDoc = entry.draftPMDoc;
  const controls = entry.session.getState().pages[entry.pageId]?.controls ?? [];
  if (!beforeDoc) return [];
  return controls.filter((control) =>
    namedControlMarkerCount(beforeDoc, entry.pageId, control.id) > 0 &&
    namedControlMarkerCount(targetDoc, entry.pageId, control.id) === 0,
  );
}

function finishCommit(entry: Entry, doc: DocNode, committedDraft: DocNode): boolean {
  const sourceDraft = structuredClone(entry.draftPMDoc);
  entry.commitInProgress = false;
  entry.pendingCommitDoc = null;
  entry.pendingAckDoc = null;
  entry.baselineSessionDoc = doc;
  const currentSessionDoc = entry.session.getState().docs[entry.pageId];
  entry.observedSessionDoc = currentSessionDoc ?? doc;
  entry.baselinePMDoc = committedDraft;
  entry.projected = true;
  if (!currentSessionDoc || !jsonEqual(currentSessionDoc, doc)) {
    entry.dirty = true;
    reportError(
      entry,
      'The page changed again while the editor was saving. Its draft is kept and autosave stopped.',
      'external',
    );
    notifyDirty(entry);
    return false;
  }
  if (entry.conflict) {
    // The synchronous session listener may have found a new conflict while the save ran.
    // Keep that decision and the newer draft instead of treating the save echo as clean.
    entry.dirty = true;
    notifyDirty(entry);
    return false;
  }
  entry.conflict = null;
  entry.error = null;
  entry.acceptedProjection = { editorDoc: sourceDraft, sessionDoc: structuredClone(doc) };
  if (hasProvisionalEditorNode(entry.draftPMDoc)) {
    entry.dirty = true;
    entry.commitAuthorized = entry.commitAuthorized || [...entry.peers].some((peer) => peer.ready && peer.editable);
    clearTimer(entry);
    notifyDirty(entry);
    return true;
  }
  if (samePageContent(committedDraft, entry.draftPMDoc)) {
    setClean(entry, doc, committedDraft);
    entry.acceptedProjection = { editorDoc: sourceDraft, sessionDoc: structuredClone(doc) };
    return !entry.dirty && !entry.conflict && !entry.error;
  }
  entry.dirty = true;
  entry.commitAuthorized = entry.commitAuthorized || [...entry.peers].some((peer) => peer.ready && peer.editable);
  const owner = entry.owner ?? [...entry.peers].find((peer) => peer.ready && peer.editable) ?? null;
  if (owner && entry.commitAuthorized) scheduleCommit(entry, owner);
  else clearTimer(entry);
  notifyDirty(entry);
  return false;
}

function commitEntry(entry: Entry): boolean {
  if (!entry.dirty) return !entry.error;
  if (entry.commitInProgress) return false;
  if (entry.session.isClosed) {
    reportError(entry, 'The workspace session is closed. The editor draft is being kept.');
    return false;
  }
  if (entry.conflict && entry.conflict !== 'external') return false;
  const current = entry.session.getState().docs[entry.pageId];
  if (!current || !jsonEqual(current, entry.baselineSessionDoc)) {
    entry.observedSessionDoc = current ?? entry.observedSessionDoc;
    reportError(
      entry,
      'The page changed outside this editor. Its draft is kept, and autosave stopped to avoid overwriting the newer page.',
      'external',
    );
    return false;
  }
  if (entry.conflict === 'external') {
    entry.conflict = null;
    entry.error = null;
  }
  if (!entry.commitAuthorized && ![...entry.peers].some((peer) => peer.ready && peer.editable)) {
    reportError(entry, 'The editor is read-only. Its draft is being kept until editing is available.');
    return false;
  }

  if (!cleanUnlinkedBlockIds(entry)) return false;

  const hasProvisional = hasProvisionalEditorNode(entry.draftPMDoc);
  const doc = withoutProvisionalEditorNodes(entry.draftPMDoc);
  if (!entry.baselinePMDoc || samePageContent(entry.baselinePMDoc, doc)) {
    if (hasProvisional) {
      entry.dirty = true;
      clearTimer(entry);
      notifyDirty(entry);
      return true;
    }
    setClean(entry, current, doc);
    return !entry.dirty && !entry.conflict && !entry.error;
  }

  entry.pendingAckDoc = null;
  entry.commitInProgress = true;
  entry.pendingCommitDoc = doc;
  let result: ReturnType<WorkspaceSession['execute']>;
  try {
    result = entry.session.execute({ type: 'page.setDoc', id: entry.pageId, doc, now: Date.now() });
  } catch (error) {
    entry.commitInProgress = false;
    entry.pendingCommitDoc = null;
    entry.pendingAckDoc = null;
    reportError(entry, error instanceof Error ? error.message : String(error));
    notifyDirty(entry);
    return false;
  }
  if (!result.ok) {
    entry.commitInProgress = false;
    entry.pendingCommitDoc = null;
    entry.pendingAckDoc = null;
    reportError(entry, result.error);
    notifyDirty(entry);
    return false;
  }

  const saved = result.value.docs[entry.pageId];
  if (!saved) {
    entry.commitInProgress = false;
    entry.pendingCommitDoc = null;
    entry.pendingAckDoc = null;
    reportError(entry, 'The page save was accepted without a saved document. The editor draft is being kept.');
    return false;
  }
  return finishCommit(entry, saved, doc);
}

/** Drains a page's shared editor draft for host operations such as closing its view. */
export function commitPageEditorDraft(session: WorkspaceSession, pageId: PageId): boolean {
  if (session.isClosed) return false;
  const entry = entries.get(session)?.get(pageId);
  if (!entry) return true;
  return commitEntry(entry);
}

function isCurrentPageEditorRevisionPeer(peer: Peer, editor: Editor): boolean {
  return Boolean(
    peer.editor === editor &&
    !editor.isDestroyed &&
    !peer.disposed &&
    peer.ready &&
    peer.editable &&
    editor.isEditable &&
    !peer.entry.session.isClosed &&
    !peer.entry.session.isMutationFenced,
  );
}

function expectedControlDefinitionsSignature(
  revision: PageEditorRevision,
  change: PageEditorNamedControlChange,
): string | null {
  let controls: Array<{
    id: string;
    name: string;
    type: string;
    options: unknown;
    relation: unknown;
    textFormat: unknown;
    format: NamedControlDef['format'] | null;
    defaultValue: unknown;
  }>;
  try {
    controls = JSON.parse(revision.controlDefinitions) as typeof controls;
  } catch {
    return null;
  }

  const configured = change?.type === 'configure'
    ? [change.control]
    : change?.type === 'configureMany'
      ? change.controls
      : change?.type === 'configureAndDeleteMany'
        ? change.controls
      : [];
  for (const control of configured) {
    const normalized = normalizeNamedControls([control])?.[0];
    if (!normalized) return null;
    controls = controls.filter((item) => item.id !== normalized.id);
    controls.push({
      id: normalized.id,
      name: normalized.name,
      type: normalized.type,
      options: normalized.options ?? null,
      relation: normalized.relation ?? null,
      textFormat: normalized.textFormat ?? null,
      format: canonicalControlFormat(normalized.format),
      defaultValue: normalized.defaultValue,
    });
  }
  const deleted = change?.type === 'delete'
    ? [change.controlId]
    : change?.type === 'deleteMany'
      ? change.controlIds
      : change?.type === 'configureAndDeleteMany'
        ? change.controlIds
      : [];
  if (deleted.length > 0) {
    const deletedIds = new Set(deleted);
    controls = controls.filter((item) => !deletedIds.has(item.id));
  }

  controls.sort((first, second) => first.id.localeCompare(second.id));
  return JSON.stringify(controls);
}

/** Returns the exact state accepted by this revision's batch after a listener throws. */
function acceptedRevisionState(
  revision: PageEditorRevision,
  editor: Editor,
  targetDoc: DocNode,
  persistedDoc: DocNode,
  change: PageEditorNamedControlChange,
  preparedPeers: Peer[],
): WorkspaceState | null {
  const peer = peersByEditor.get(editor);
  if (
    !peer ||
    peer !== revision.identity ||
    !isCurrentPageEditorRevisionPeer(peer, editor) ||
    peer.entry.session !== revision.session ||
    peer.entry.pageId !== revision.pageId ||
    peer.editableGeneration !== revision.editableGeneration ||
    revision.session.location !== revision.location ||
    revision.session.isClosed ||
    revision.session.isMutationFenced ||
    !peer.entry.commitInProgress ||
    !peer.entry.pendingCommitDoc ||
    !jsonEqual(peer.entry.pendingCommitDoc, persistedDoc) ||
    !isCurrentWorkspaceSession(revision.session, revision.sessionGeneration)
  )
    return null;

  try {
    if (getSession() !== revision.session || getWorkspaceSessionGeneration() !== revision.sessionGeneration)
      return null;
  } catch {
    return null;
  }

  const state = revision.session.getState();
  const page = state.pages[revision.pageId];
  const expectedSignature = expectedControlDefinitionsSignature(revision, change);
  if (
    !page ||
    page.encrypted ||
    page.kind === 'canvas' ||
    page.kind === 'database' ||
    isEffectivelyTrashed(state.pages, revision.pageId) ||
    revision.session.unreadable.has(revision.pageId) ||
    revision.session.protectedReasons.has(revision.pageId) ||
    !expectedSignature ||
    controlDefinitionsSignature(page) !== expectedSignature ||
    !jsonEqual(state.docs[revision.pageId], persistedDoc) ||
    !jsonEqual(editor.getJSON(), targetDoc)
  )
    return null;

  for (const item of preparedPeers) {
    const preparedEditor = item.editor;
    if (item.disposed || !preparedEditor || preparedEditor.isDestroyed) continue;
    if (!jsonEqual(preparedEditor.getJSON(), targetDoc)) return null;
  }
  return state;
}

function isCurrentPageEditorRevision(
  revision: PageEditorRevision,
  editor: Editor,
  expectedPeerDoc: DocNode = revision.editorDoc,
): boolean {
  const peer = peersByEditor.get(editor);
  if (
    !peer ||
    peer !== revision.identity ||
    !isCurrentPageEditorRevisionPeer(peer, editor) ||
    peer.entry.session !== revision.session ||
    peer.entry.pageId !== revision.pageId ||
    peer.editableGeneration !== revision.editableGeneration ||
    revision.session.location !== revision.location ||
    !isCurrentWorkspaceSession(revision.session, revision.sessionGeneration)
  )
    return false;

  try {
    if (getSession() !== revision.session || getWorkspaceSessionGeneration() !== revision.sessionGeneration)
      return false;
  } catch {
    return false;
  }

  const entry = peer.entry;
  const state = revision.session.getState();
  const page = state.pages[revision.pageId];
  const current = state.docs[revision.pageId];
  const sameCapturedBaseline =
    jsonEqual(entry.baselineSessionDoc, revision.sessionDoc) &&
    jsonEqual(entry.observedSessionDoc, revision.sessionDoc) &&
    jsonEqual(current, revision.sessionDoc);
  const sameCoordinatedProjection = Boolean(
    entry.acceptedProjection &&
    jsonEqual(entry.acceptedProjection.editorDoc, revision.editorDoc) &&
    jsonEqual(entry.acceptedProjection.editorDoc, entry.draftPMDoc) &&
    jsonEqual(entry.acceptedProjection.sessionDoc, entry.baselineSessionDoc) &&
    jsonEqual(entry.acceptedProjection.sessionDoc, entry.observedSessionDoc) &&
    jsonEqual(entry.acceptedProjection.sessionDoc, current),
  );
  if (
    !page ||
    page.encrypted ||
    page.kind === 'canvas' ||
    page.kind === 'database' ||
    isEffectivelyTrashed(state.pages, revision.pageId) ||
    revision.session.unreadable.has(revision.pageId) ||
    revision.session.protectedReasons.has(revision.pageId) ||
    !current ||
    entry.conflict ||
    entry.error ||
    entry.commitInProgress ||
    !entry.projected ||
    !entry.draftPMDoc ||
    !jsonEqual(entry.draftPMDoc, revision.editorDoc) ||
    (!sameCapturedBaseline && !sameCoordinatedProjection) ||
    controlDefinitionsSignature(page) !== revision.controlDefinitions ||
    !jsonEqual(editor.getJSON(), expectedPeerDoc)
  )
    return false;

  return [...entry.peers].every((item) => {
    if (!item.ready || item.disposed) return true;
    return Boolean(item.editor && !item.editor.isDestroyed && jsonEqual(item.editor.getJSON(), expectedPeerDoc));
  });
}

/** Checks whether a captured page/editor revision is still the live write target. */
export function isPageEditorRevisionCurrent(editor: Editor, revision: PageEditorRevision): boolean {
  return isCurrentPageEditorRevision(revision, editor);
}

function restorePageEditorStates(states: Array<{ peer: Peer; state: EditorState }>): string | null {
  let failure: string | null = null;
  for (const { peer, state } of [...states].reverse()) {
    const editor = peer.editor;
    if (!editor || editor.isDestroyed) {
      failure ??= 'an editor closed before its prior state could be restored';
      continue;
    }
    try {
      editor.view.updateState(state);
      if (editor.state !== state) throw new Error('the editor did not accept its saved state');
    } catch (error) {
      failure ??= error instanceof Error ? error.message : String(error);
    }
  }
  return failure;
}

function revisionPageIsWritable(session: WorkspaceSession, pageId: PageId): boolean {
  if (session.isClosed || session.isMutationFenced) return false;
  const state = session.getState();
  const page = state.pages[pageId];
  return Boolean(
    page &&
    state.docs[pageId] &&
    !page.encrypted &&
    page.kind !== 'canvas' &&
    page.kind !== 'database' &&
    !session.unreadable.has(pageId) &&
    !session.protectedReasons.has(pageId) &&
    !isEffectivelyTrashed(state.pages, pageId),
  );
}

function revisionCommandsMatch(
  session: WorkspaceSession,
  pageId: PageId,
  targetDoc: DocNode,
  change: PageEditorNamedControlChange,
): boolean {
  if (!revisionPageIsWritable(session, pageId)) return false;
  if (!change) return true;
  const configured = change.type === 'configure'
    ? [change.control]
    : change.type === 'configureMany'
      ? change.controls
      : change.type === 'configureAndDeleteMany'
        ? change.controls
      : [];
  for (const control of configured) {
    if (!control.id || control.id.length > 64) return false;
    let matchingMarkers = 0;
    let invalidMarker = false;
    walk(targetDoc, (node) => {
      if (
        node.type === 'namedControl' &&
        node.attrs?.controlId === control.id &&
        (node.attrs?.pageId === undefined || node.attrs.pageId === pageId)
      ) {
        matchingMarkers++;
        if (node.attrs?.label !== control.name || node.attrs?.provisional === true) invalidMarker = true;
      }
    });
    if (matchingMarkers === 0 || invalidMarker) return false;
  }
  const deleted = change.type === 'delete'
    ? [change.controlId]
    : change.type === 'deleteMany'
      ? change.controlIds
      : change.type === 'configureAndDeleteMany'
        ? change.controlIds
      : [];
  const existingControlIds = new Set((session.getState().pages[pageId]?.controls ?? []).map((control) => control.id));
  for (const controlId of deleted) {
    if (!controlId || controlId.length > 64 || !existingControlIds.has(controlId)) return false;
    let nonProvisionalMarker = false;
    walk(targetDoc, (node) => {
      if (
        node.type === 'namedControl' &&
        node.attrs?.controlId === controlId &&
        (node.attrs?.pageId === undefined || node.attrs.pageId === pageId) &&
        node.attrs?.provisional !== true
      ) nonProvisionalMarker = true;
    });
    // Undoing a new definition leaves its provisional marker behind; removing the last
    // configured marker leaves no marker. Both states can remove the definition.
    if (nonProvisionalMarker) return false;
  }
  return true;
}

function closeHistoryTransaction(editor: Editor): Transaction {
  return closeHistory(editor.state.tr);
}

function controlDefinitionsSignature(page: { controls?: NamedControlDef[] }): string {
  return JSON.stringify(
    (page.controls ?? [])
      .map((control) => ({
        id: control.id,
        name: control.name,
        type: control.type,
        options: control.options ?? null,
        relation: control.relation ?? null,
        textFormat: control.textFormat ?? null,
        format: canonicalControlFormat(control.format),
        defaultValue: control.defaultValue,
      }))
      .sort((first, second) => first.id.localeCompare(second.id)),
  );
}

function canonicalControlFormat(
  format: NamedControlDef['format'],
): NamedControlDef['format'] | null {
  if (!format) return null;
  const canonical: NonNullable<NamedControlDef['format']> = {};
  if (format.min !== undefined) canonical.min = format.min;
  if (format.max !== undefined) canonical.max = format.max;
  if (format.step !== undefined) canonical.step = format.step;
  return Object.keys(canonical).length > 0 ? canonical : null;
}

function hasProvisionalEditorNode(doc: DocNode): boolean {
  let provisional = false;
  walk(doc, (node) => {
    if (
      (node.type === 'namedControl' || node.type === 'calculatedResult') &&
      node.attrs?.provisional === true
    )
      provisional = true;
  });
  return provisional;
}

function withoutProvisionalEditorNodes(doc: DocNode): DocNode {
  const visit = (node: DocNode): DocNode | null => {
    if (
      (node.type === 'namedControl' || node.type === 'calculatedResult') &&
      node.attrs?.provisional === true
    )
      return null;
    if (!node.content) return node;
    let changed = false;
    const content: DocNode[] = [];
    for (const child of node.content) {
      const next = visit(child);
      if (next !== child) changed = true;
      if (next) content.push(next);
    }
    return changed ? { ...node, content } : node;
  };
  return visit(doc) ?? { type: 'doc', content: [] };
}

function getEntry(session: WorkspaceSession, pageId: PageId, initialDoc: DocNode): Entry {
  let byPage = entries.get(session);
  if (!byPage) {
    byPage = new Map();
    entries.set(session, byPage);
  }
  let entry = byPage.get(pageId);
  const currentDoc = session.getState().docs[pageId] ?? initialDoc;
  if (!entry) {
    entry = {
      session,
      pageId,
      baselineSessionDoc: currentDoc,
      baselinePMDoc: null,
      draftPMDoc: currentDoc,
      acceptedProjection: null,
      observedSessionDoc: currentDoc,
      projected: false,
      dirty: false,
      conflict: null,
      error: null,
      timer: null,
      timerOwner: null,
      peers: new Set(),
      preservedPeerDrafts: [],
      owner: null,
      commitInProgress: false,
      commitAuthorized: false,
      pendingCommitDoc: null,
      pendingAckDoc: null,
      unregisterCommit: null,
      unsubscribeSession: null,
      unsubscribeClose: null,
      commit: () => false,
    };
    entry.commit = () => commitEntry(entry!);
    byPage.set(pageId, entry);
    entry.unsubscribeSession = session.subscribe(() => updateFromSession(entry!, session.getState().docs[pageId]));
    entry.unsubscribeClose = session.onClose(() => {
      clearTimer(entry!);
      entry!.unsubscribeSession?.();
      entry!.unsubscribeSession = null;
      entry!.unregisterCommit?.();
      entry!.unregisterCommit = null;
      entry!.commitAuthorized = false;
      entry!.unsubscribeClose = null;
      for (const peer of entry!.peers) {
        peer.editable = false;
        peer.editor?.setEditable(false, false);
      }
      entry!.error = 'The workspace session is closed. The editor draft remains isolated from new sessions.';
    });
  } else if (entry.peers.size === 0 && !entry.dirty && !session.isClosed) {
    entry.baselineSessionDoc = currentDoc;
    entry.observedSessionDoc = currentDoc;
    entry.baselinePMDoc = null;
    entry.draftPMDoc = currentDoc;
    entry.acceptedProjection = null;
    entry.projected = false;
    entry.conflict = null;
    entry.error = null;
  } else if (entry.dirty && !jsonEqual(currentDoc, entry.baselineSessionDoc)) {
    entry.observedSessionDoc = currentDoc;
    reportError(
      entry,
      'The page changed outside this editor. Its draft is kept, and autosave stopped to avoid overwriting the newer page.',
      'external',
    );
  }
  return entry;
}

export function registerPageEditorCoordinator(
  session: WorkspaceSession,
  pageId: PageId,
  initialDoc: DocNode,
  editable: boolean,
  onDirty: (dirty: boolean) => void,
  pane: PaneId = targetPane(),
  preserveBlockId: (id: string) => boolean = () => false,
): PageEditorCoordinator {
  const entry = getEntry(session, pageId, initialDoc);
  const peer: Peer = {
    entry,
    editor: null,
    pane,
    workspaceGeneration: activeWorkspaceGenerationFor(session),
    editable: editable && !session.isClosed,
    editableGeneration: 0,
    ready: false,
    disposed: false,
    insertionListeners: new Set(),
    hostSyncDepth: 0,
    pendingRoot: null,
    pendingExpected: null,
    onDirty,
    preserveBlockId,
  };
  entry.peers.add(peer);
  if (!session.isClosed && !entry.unregisterCommit) {
    entry.unregisterCommit = registerCommit(entry.commit);
  }
  if (entry.dirty) onDirty(true);

  const extension = Extension.create({
    name: 'morrowPageEditorCoordinator',
    priority: 1000,
    dispatchTransaction({ transaction, next }) {
      if (!peer.ready || peer.disposed || peer.hostSyncDepth > 0 || transaction.getMeta(HOST_SYNC)) {
        next(transaction);
        return;
      }
      if (!transaction.docChanged) {
        next(transaction);
        return;
      }
      if (session.isClosed) {
        reportError(entry, 'The workspace session is closed. The editor draft is being kept.');
        return;
      }
      if (!peer.editable) {
        reportError(entry, 'This page is read-only. Its current draft is being kept.');
        return;
      }
      if (
        entry.conflict === 'external' ||
        entry.conflict === 'external-clean-sync' ||
        entry.conflict === 'peer-sync' ||
        entry.conflict === 'unrepresentable'
      ) {
        return;
      }
      if (!entry.draftPMDoc || !jsonEqual(transaction.before.toJSON(), entry.draftPMDoc)) {
        reportError(entry, 'This page editor is behind the latest draft. The change was refused and the draft was kept.', 'peer-sync');
        return;
      }

      const targetDoc = transaction.doc.toJSON() as DocNode;
      const removedControls = removedNamedControlDefinitions(peer, targetDoc);
      if (removedControls.length > 0) {
        const editor = peer.editor;
        const revision = editor && !editor.isDestroyed
          ? capturePageEditorRevision(editor, entry.pageId)
          : null;
        if (!editor || !revision) {
          reportError(entry, 'The page changed before its last named-control marker could be removed. Review the page and try again.');
          return;
        }
        const coordinatedTransaction = closeHistory(transaction).setMeta('addToHistory', true);
        const change: PageEditorNamedControlChange = removedControls.length === 1
          ? { type: 'delete', controlId: removedControls[0]!.id }
          : { type: 'deleteMany', controlIds: removedControls.map((control) => control.id) };
        const result = commitPageEditorRevision(
          editor,
          revision,
          coordinatedTransaction,
          change,
          (acceptedTransaction) => next(acceptedTransaction),
        );
        if (!result.ok) {
          if (isCurrentPageEditorRevision(revision, editor)) toast(result.error, { tone: 'error' });
          else reportError(entry, result.error);
          return;
        }
        recordNamedControlHistoryChanges(
          editor,
          entry.pageId,
          removedControls.map((control) => ({ controlId: control.id, before: control, after: null })),
        );
        return;
      }

      const previousRoot = peer.pendingRoot;
      const previousExpected = peer.pendingExpected;
      peer.pendingRoot = transaction;
      peer.pendingExpected = transaction.doc.toJSON() as DocNode;
      const editor = peer.editor && !peer.editor.isDestroyed ? peer.editor : null;
      const redoDepthBefore = editor ? redoDepth(editor.state) : 0;
      try {
        next(transaction);
        if (
          editor &&
          transaction.docChanged &&
          transaction.getMeta('addToHistory') !== false &&
          !isHistoryTransaction(transaction) &&
          redoDepthBefore > 0 &&
          redoDepth(editor.state) === 0
        ) invalidateNamedControlHistoryRedo(editor);
      } finally {
        peer.pendingRoot = previousRoot;
        peer.pendingExpected = previousExpected;
      }
    },
    addProseMirrorPlugins() {
      return [
        new Plugin({
          filterTransaction: (transaction) => {
            if (!peer.ready || peer.disposed) return true;
            if (peer.hostSyncDepth > 0 || transaction.getMeta(HOST_SYNC)) return true;
            if (!transaction.docChanged) return true;
            if (session.isClosed) {
              reportError(entry, 'The workspace session is closed. The editor draft is being kept.');
              return false;
            }
            if (!peer.editable) {
              reportError(entry, 'This page is read-only. Its current draft is being kept.');
              return false;
            }
            if (
              entry.conflict === 'external' ||
              entry.conflict === 'external-clean-sync' ||
              entry.conflict === 'peer-sync' ||
              entry.conflict === 'unrepresentable'
            ) return false;

            if (peer.pendingRoot && peer.pendingRoot !== transaction) {
              if (!peer.pendingExpected) return false;
              if (!jsonEqual(transaction.before.toJSON(), peer.pendingExpected)) {
                reportError(entry, 'A block update could not be synchronized; the draft was kept.', 'peer-sync');
                return false;
              }
              peer.pendingExpected = transaction.doc.toJSON() as DocNode;
              return true;
            }

            if (peer.pendingRoot === transaction) return true;

            if (!entry.draftPMDoc || !jsonEqual(transaction.before.toJSON(), entry.draftPMDoc)) {
              reportError(entry, 'This page editor is behind the latest draft. The change was refused and the draft was kept.', 'peer-sync');
              return false;
            }
            return true;
          },
        }),
      ];
    },
  });

  return {
    extension,
    attach(editor) {
      peer.editor = editor;
      peersByEditor.set(editor, peer);
      try {
        if (!entry.projected || !entry.baselinePMDoc) {
          entry.baselinePMDoc = projectDoc(editor, entry.baselineSessionDoc);
          entry.draftPMDoc = entry.dirty ? projectDoc(editor, entry.draftPMDoc) : entry.baselinePMDoc;
          entry.projected = true;
        } else {
          entry.baselinePMDoc = projectDoc(editor, entry.baselinePMDoc);
          entry.draftPMDoc = projectDoc(editor, entry.draftPMDoc);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        entry.projected = false;
        entry.conflict = 'unrepresentable';
        reportError(entry, `This page cannot be represented safely in the editor (${message}). Writes are blocked.`, 'unrepresentable');
      }
    },
    ready() {
      peer.ready = true;
      if (entry.dirty) peer.onDirty(true);
    },
    content() {
      return entry.draftPMDoc;
    },
    handleUpdate(update) {
      handleUpdate(entry, peer, update);
    },
    observeSessionDoc(doc) {
      const current = session.getState().docs[pageId];
      if (current && jsonEqual(current, doc)) updateFromSession(entry, current);
    },
    setEditable(next) {
      const editableNow = next && !session.isClosed;
      if (peer.editable !== editableNow) {
        peer.editable = editableNow;
        peer.editableGeneration += 1;
        for (const listener of [...peer.insertionListeners]) listener();
      }
      if (![...entry.peers].some((item) => item.ready && item.editable)) {
        clearTimer(entry);
        if (entry.dirty) entry.commitAuthorized = false;
      }
    },
    setPane(next) {
      if (peer.pane === next) return;
      peer.pane = next;
      for (const listener of [...peer.insertionListeners]) listener();
    },
    commit() {
      return commitEntry(entry);
    },
    dispose() {
      if (peer.disposed) return;
      if (entry.peers.size === 1 && entry.dirty && peer.editable && !session.isClosed) commitEntry(entry);
      peer.disposed = true;
      peer.ready = false;
      if (peer.editor && peersByEditor.get(peer.editor) === peer) peersByEditor.delete(peer.editor);
      for (const listener of [...peer.insertionListeners]) listener();
      entry.peers.delete(peer);
      if (entry.peers.size === 0) {
        clearTimer(entry);
        if (!entry.dirty && !session.isClosed) removeEntry(entry);
        else if (!entry.dirty) {
          entry.unregisterCommit?.();
          entry.unregisterCommit = null;
        }
      } else if (![...entry.peers].some((item) => item.ready && item.editable) && entry.dirty) {
        clearTimer(entry);
        entry.commitAuthorized = false;
      }
    },
  };
}

function activeWorkspaceGenerationFor(session: WorkspaceSession): number | null {
  try {
    return getSession() === session ? getWorkspaceSessionGeneration() : null;
  } catch {
    return null;
  }
}
