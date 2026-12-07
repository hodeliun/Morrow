import { Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { anchorSlice, isBlockAnchor, replaceAnchorSlice } from '../../core/anchors';
import { inlineText, walk } from '../../core/doc';
import type { DocNode, NamedControlDef, PageId } from '../../core/model';
import { fail, ok } from '../../core/result';
import type { Result } from '../../core/result';
import { isEffectivelyTrashed } from '../../core/tree';
import { normalizeNamedControls } from '../../core/controls';
import type { WorkspaceSession } from '../../storage/session';
import { getSession, getWorkspaceSessionGeneration, isCurrentWorkspaceSession, run } from '../workspace';

export interface SyncedBlockOwner {
  readonly session: WorkspaceSession;
  readonly sessionGeneration: number;
}

export interface SyncedBlockSave {
  readonly doc: DocNode;
  readonly anchor: string;
}

export interface SyncedBlockControlGuardContext {
  readonly pageId: PageId;
  readonly anchor: string;
  readonly sourceDoc: DocNode;
  readonly controls: readonly NamedControlDef[];
}

export interface SyncedBlockControlGuardState {
  sourceId: PageId;
  anchor: string;
  disabled: boolean;
  isWriting: boolean;
}

const controlGuardStates = new WeakMap<SyncedBlockOwner, SyncedBlockControlGuardState>();

export function initializeSyncedBlockControlGuard(
  owner: SyncedBlockOwner,
  sourceId: PageId,
  anchor: string,
): void {
  const current = controlGuardStates.get(owner);
  if (current) {
    current.sourceId = sourceId;
    current.anchor = anchor;
    return;
  }
  controlGuardStates.set(owner, { sourceId, anchor, disabled: false, isWriting: false });
}

export function updateSyncedBlockControlGuard(
  owner: SyncedBlockOwner,
  patch: Partial<SyncedBlockControlGuardState>,
): void {
  const current = controlGuardStates.get(owner);
  if (current) Object.assign(current, patch);
}

export function getSyncedBlockControlGuardState(
  owner: SyncedBlockOwner,
): Readonly<SyncedBlockControlGuardState> | null {
  return controlGuardStates.get(owner) ?? null;
}

export function disposeSyncedBlockControlGuard(owner: SyncedBlockOwner): void {
  controlGuardStates.delete(owner);
}

/** Rejects local synced-editor transactions that would orphan or alter named-control metadata. */
export function createSyncedBlockControlGuard(options: {
  getContext: () => SyncedBlockControlGuardContext | null;
  isHostSync: () => boolean;
  onRefuse: () => void;
}) {
  return Extension.create({
    name: 'syncedBlockNamedControlGuard',
    addProseMirrorPlugins() {
      return [
        new Plugin({
          filterTransaction: (transaction) => {
            if (!transaction.docChanged || options.isHostSync()) return true;
            const context = options.getContext();
            const source = context && anchorSlice(context.sourceDoc, context.anchor);
            const nextSource =
              source &&
              context &&
              replaceAnchorSlice(
                context.sourceDoc,
                context.anchor,
                (transaction.doc.toJSON() as DocNode).content ?? [],
              );
            const accepted = Boolean(
              context &&
              source &&
              nextSource &&
              syncedBlockNamedControlEditIsSafe(
                transaction.before.toJSON() as DocNode,
                transaction.doc.toJSON() as DocNode,
                context.sourceDoc,
                nextSource,
                context.pageId,
                context.controls,
              ),
            );
            if (!accepted) options.onRefuse();
            return accepted;
          },
        }),
      ];
    },
  });
}

/** Keeps marker attributes read-only unless an existing definition can represent the marker. */
export function syncedBlockNamedControlEditIsSafe(
  beforeSlice: DocNode,
  nextSlice: DocNode,
  sourceDoc: DocNode,
  nextSourceDoc: DocNode,
  pageId: PageId,
  controls: readonly NamedControlDef[],
): boolean {
  const definitions = normalizeNamedControls([...controls]);
  if (!definitions) return false;
  const beforeMarkers = namedControlMarkerSignatures(beforeSlice, pageId);
  const nextMarkers = namedControlMarkerSignatures(nextSlice, pageId);
  let removed = 0;
  let added = 0;
  for (const [signature, count] of beforeMarkers)
    removed += Math.max(0, count - (nextMarkers.get(signature) ?? 0));
  for (const [signature, count] of nextMarkers)
    added += Math.max(0, count - (beforeMarkers.get(signature) ?? 0));
  // A partial editor can add or remove markers, but cannot represent changing one marker into another.
  if (removed > 0 && added > 0) return false;
  if (added > 0) {
    for (const [signature, count] of nextMarkers) {
      if (count <= (beforeMarkers.get(signature) ?? 0)) continue;
      let attrs: Record<string, unknown>;
      try {
        attrs = JSON.parse(signature) as Record<string, unknown>;
      } catch {
        return false;
      }
      const definition = definitions.find((item) => item.id === attrs.controlId);
      if (
        !definition ||
        attrs.pageId !== pageId ||
        attrs.label !== definition.name ||
        attrs.provisional !== false ||
        Object.prototype.hasOwnProperty.call(attrs, 'clipboardToken')
      )
        return false;
    }
  }

  const sourceMarkers = namedControlMarkerCounts(sourceDoc);
  const nextSourceMarkers = namedControlMarkerCounts(nextSourceDoc);
  for (const definition of definitions) {
    if ((sourceMarkers.get(definition.id) ?? 0) > 0 && (nextSourceMarkers.get(definition.id) ?? 0) === 0)
      return false;
  }
  return true;
}

/** Commits a synchronized slice only while its source, route, and representation remain current. */
export function commitSyncedBlockSlice(
  owner: SyncedBlockOwner,
  pageId: PageId,
  anchor: string,
  sourceSliceSignature: string,
  blocks: DocNode[],
): Result<SyncedBlockSave> {
  if (!isSyncedBlockOwnerCurrent(owner))
    return fail('The workspace changed. This synchronized block was not saved.');
  const state = owner.session.getState();
  const page = state.pages[pageId];
  const source = state.docs[pageId];
  if (
    !page ||
    !source ||
    page.encrypted ||
    page.kind === 'database' ||
    page.kind === 'canvas' ||
    isEffectivelyTrashed(state.pages, pageId) ||
    owner.session.unreadable.has(pageId) ||
    owner.session.protectedReasons.has(pageId)
  )
    return fail('The synchronized source is no longer available for editing.');

  const currentSlice = anchorSlice(source, anchor);
  if (!currentSlice) return fail('The synchronized section no longer exists. Review it before saving.');
  if (JSON.stringify(currentSlice.content ?? []) !== sourceSliceSignature)
    return fail('The synchronized section changed elsewhere. Review it before saving.');

  if (!isBlockAnchor(anchor) && blocks[0]?.type !== 'heading')
    return fail('A heading-linked section must keep its heading. This edit was not saved.');
  if (isBlockAnchor(anchor) && blocks.length !== 1)
    return fail('A block link can only represent one block. This edit was not saved.');

  const next = replaceAnchorSlice(source, anchor, blocks);
  if (!next) return fail('The synchronized section could not be replaced safely.');
  const currentSliceDoc: DocNode = { type: 'doc', content: currentSlice.content ?? [] };
  const nextSliceDoc: DocNode = { type: 'doc', content: blocks };
  if (
    !syncedBlockNamedControlEditIsSafe(
      currentSliceDoc,
      nextSliceDoc,
      source,
      next,
      pageId,
      page.controls ?? [],
    )
  )
    return fail(
      'A synchronized section cannot remove its last named-control marker or change its definition. This edit was not saved.',
    );
  const nextAnchor = isBlockAnchor(anchor)
    ? anchor
    : blocks[0]?.type === 'heading'
      ? inlineText(blocks[0]).trim()
      : '';
  if (!nextAnchor) return fail('The heading link would have no destination. This edit was not saved.');

  const represented = anchorSlice(next, nextAnchor);
  if (!represented || !sameRepresentedSlice(anchor, represented.content ?? [], blocks))
    return fail('This edit cannot be represented by the synchronized link. It was not saved.');

  if (!isSyncedBlockOwnerCurrent(owner))
    return fail('The workspace changed. This synchronized block was not saved.');
  let saved: ReturnType<typeof run>;
  try {
    saved = run({ type: 'page.setDoc', id: pageId, doc: next, now: Date.now() });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  if (!saved.ok) return fail(saved.error);
  const savedDoc = saved.value.docs[pageId];
  if (!savedDoc) return fail('The synchronized source was not returned after save.');
  return ok({ doc: savedDoc, anchor: nextAnchor });
}

export function isSyncedBlockOwnerCurrent(owner: SyncedBlockOwner): boolean {
  if (owner.session.isClosed || owner.session.isMutationFenced) return false;
  try {
    return (
      getSession() === owner.session &&
      getWorkspaceSessionGeneration() === owner.sessionGeneration &&
      isCurrentWorkspaceSession(owner.session, owner.sessionGeneration)
    );
  } catch {
    return false;
  }
}

function sameRepresentedSlice(anchor: string, represented: DocNode[], blocks: DocNode[]): boolean {
  if (isBlockAnchor(anchor)) {
    const id = anchor.slice(1);
    let placed = false;
    const withId = (node: DocNode): DocNode => {
      if (placed) return node;
      if (node.type === 'paragraph') {
        placed = true;
        return { ...node, attrs: { ...node.attrs, blockId: id } };
      }
      return node.content ? { ...node, content: node.content.map(withId) } : node;
    };
    const expected = blocks.map(withId);
    return placed && JSON.stringify(represented) === JSON.stringify(expected);
  }
  return JSON.stringify(represented) === JSON.stringify(blocks);
}

function namedControlMarkerSignatures(doc: DocNode, ownerPageId: PageId): Map<string, number> {
  const result = new Map<string, number>();
  const knownAttributes = new Set(['controlId', 'pageId', 'label', 'provisional', 'clipboardToken']);
  walk(doc, (node) => {
    if (node.type !== 'namedControl') return;
    const raw = node.attrs ?? {};
    // Markdown omits these fields; mirror only the corresponding Node schema defaults,
    // resolving an omitted owner explicitly from the synchronized source page.
    const attributes: Record<string, unknown> = {
      controlId: raw.controlId === undefined ? null : raw.controlId,
      pageId: raw.pageId === undefined || raw.pageId === null ? ownerPageId : raw.pageId,
      label: raw.label === undefined ? 'Control' : raw.label,
      provisional: raw.provisional === undefined ? false : raw.provisional,
    };
    if (raw.clipboardToken !== undefined && raw.clipboardToken !== null)
      attributes.clipboardToken = raw.clipboardToken;
    for (const key of Object.keys(raw).filter((key) => !knownAttributes.has(key)).sort())
      attributes[key] = raw[key];
    const signature = JSON.stringify(attributes);
    result.set(signature, (result.get(signature) ?? 0) + 1);
  });
  return result;
}

function namedControlMarkerCounts(doc: DocNode): Map<string, number> {
  const result = new Map<string, number>();
  walk(doc, (node) => {
    if (node.type !== 'namedControl' || typeof node.attrs?.controlId !== 'string') return;
    const id = node.attrs.controlId;
    result.set(id, (result.get(id) ?? 0) + 1);
  });
  return result;
}
