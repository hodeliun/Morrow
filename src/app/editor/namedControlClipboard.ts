import type { Editor } from '@tiptap/core';
import { Fragment, Slice } from '@tiptap/pm/model';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { DocNode, NamedControlDef, PageId } from '../../core/model';
import { normalizeNamedControls } from '../../core/controls';
import { walk } from '../../core/doc';
import { isEffectivelyTrashed } from '../../core/tree';
import type { WorkspaceSession } from '../../storage/session';
import { capturePageEditorRevision, isPageEditorRevisionCurrent } from './pageEditorCoordination';
import { getSession, getWorkspaceSessionGeneration, isCurrentWorkspaceSession } from '../workspace';

const MAX_LINKS = 64;
const LINK_LIFETIME_MS = 2 * 60 * 1000;

export interface NamedControlClipboardLink {
  readonly session: WorkspaceSession;
  readonly sessionGeneration: number;
  readonly sourcePageId: PageId;
  readonly control: NamedControlDef;
  readonly definitionSignature: string;
  readonly sourcePageRecord: object;
  readonly sourceDocRecord: DocNode;
  readonly sourceDocSignature: string;
  readonly sourcePageUpdatedAt: number;
  readonly sourceLocation: string | null;
  readonly createdAt: number;
}

const links = new Map<string, NamedControlClipboardLink>();

function randomCapability(): string | null {
  try {
    return typeof globalThis.crypto?.randomUUID === 'function' ? globalThis.crypto.randomUUID() : null;
  } catch {
    return null;
  }
}

function pruneLinks(now: number): void {
  for (const [token, link] of links) {
    if (
      now - link.createdAt > LINK_LIFETIME_MS ||
      !isCurrentWorkspaceSession(link.session, link.sessionGeneration)
    )
      links.delete(token);
  }
  while (links.size >= MAX_LINKS) {
    const oldest = links.keys().next().value;
    if (typeof oldest !== 'string') break;
    links.delete(oldest);
  }
}

function hasSourceMarker(doc: DocNode, pageId: PageId, control: NamedControlDef): boolean {
  let found = false;
  walk(doc, (node) => {
    if (
      node.type === 'namedControl' &&
      node.attrs?.controlId === control.id &&
      node.attrs?.label === control.name &&
      node.attrs?.provisional !== true &&
      (node.attrs?.pageId === undefined || node.attrs.pageId === pageId)
    )
      found = true;
  });
  return found;
}

function clearClipboardTokens(slice: Slice): Slice {
  let changed = false;
  const clear = (node: ProseMirrorNode): ProseMirrorNode => {
    if (node.isText) return node;
    if (node.type.name === 'namedControl') {
      if (node.attrs.clipboardToken === null || node.attrs.clipboardToken === undefined) return node;
      changed = true;
      return node.type.create({ ...node.attrs, clipboardToken: null }, node.content, node.marks);
    }
    const children: ProseMirrorNode[] = [];
    node.content.forEach((child) => children.push(clear(child)));
    const content = Fragment.fromArray(children);
    return content.eq(node.content) ? node : node.copy(content);
  };
  const children: ProseMirrorNode[] = [];
  slice.content.forEach((node) => children.push(clear(node)));
  if (!changed) return slice;
  // Fragment is imported through the slice so clipboard-only attrs never reach a saved document.
  return new Slice(Fragment.fromArray(children), slice.openStart, slice.openEnd);
}

/** Adds short-lived in-memory capabilities only to markers copied from a current page editor. */
export function linkNamedControlsForCopy(
  slice: Slice,
  editor: Editor,
  pageId: PageId | '',
  session: WorkspaceSession | undefined,
  sessionGeneration: number | undefined,
): Slice {
  const cleanSlice = clearClipboardTokens(slice);
  if (!pageId || !session || sessionGeneration === undefined) return cleanSlice;
  const revision = capturePageEditorRevision(editor, pageId);
  if (
    !revision ||
    revision.session !== session ||
    revision.sessionGeneration !== sessionGeneration ||
    !isPageEditorRevisionCurrent(editor, revision)
  )
    return cleanSlice;

  const page = session.getState().pages[pageId];
  const sourceDoc = session.getState().docs[pageId];
  const controls = page ? normalizeNamedControls(page.controls) : null;
  if (
    !page ||
    !sourceDoc ||
    !controls ||
    session.isClosed ||
    session.isMutationFenced ||
    JSON.stringify(sourceDoc) !== JSON.stringify(revision.sessionDoc)
  )
    return cleanSlice;
  const byId = new Map(controls.map((control) => [control.id, control]));
  const sourceIds = new Set<string>();
  const collect = (node: ProseMirrorNode): void => {
    if (node.type.name === 'namedControl') {
      const id = node.attrs.controlId;
      const control = typeof id === 'string' ? byId.get(id) : undefined;
      if (
        control &&
        node.attrs.pageId === pageId &&
        node.attrs.label === control.name &&
        node.attrs.provisional !== true &&
        hasSourceMarker(revision.sessionDoc, pageId, control)
      )
        sourceIds.add(control.id);
    }
    node.content.forEach(collect);
  };
  slice.content.forEach(collect);
  if (!sourceIds.size || sourceIds.size > MAX_LINKS) return cleanSlice;

  const now = Date.now();
  pruneLinks(now);
  const tokenById = new Map<string, string>();
  for (const id of sourceIds) {
    const control = byId.get(id)!;
    const token = randomCapability();
    if (!token) continue;
    const link: NamedControlClipboardLink = {
      session,
      sessionGeneration,
      sourcePageId: pageId,
      control: structuredClone(control),
      definitionSignature: JSON.stringify(control),
      sourcePageRecord: page,
      sourceDocRecord: sourceDoc,
      sourceDocSignature: JSON.stringify(sourceDoc),
      sourcePageUpdatedAt: page.updatedAt,
      sourceLocation: session.location,
      createdAt: now,
    };
    links.set(token, link);
    tokenById.set(id, token);
  }

  let changed = false;
  const addTokens = (node: ProseMirrorNode): ProseMirrorNode => {
    if (node.isText) return node;
    if (node.type.name === 'namedControl') {
      const token =
        typeof node.attrs.controlId === 'string' ? (tokenById.get(node.attrs.controlId) ?? null) : null;
      if (node.attrs.clipboardToken === token) return node;
      changed = true;
      return node.type.create({ ...node.attrs, clipboardToken: token }, node.content, node.marks);
    }
    const children: ProseMirrorNode[] = [];
    node.content.forEach((child) => children.push(addTokens(child)));
    const fragment = Fragment.fromArray(children);
    return fragment.eq(node.content) ? node : node.copy(fragment);
  };
  const children: ProseMirrorNode[] = [];
  slice.content.forEach((node) => children.push(addTokens(node)));
  return changed ? new Slice(Fragment.fromArray(children), slice.openStart, slice.openEnd) : cleanSlice;
}

export function namedControlClipboardLink(
  token: unknown,
  attrs: Record<string, unknown>,
  target: {
    pageId: PageId | '';
    session: WorkspaceSession | undefined;
    sessionGeneration: number | undefined;
  },
): NamedControlClipboardLink | null {
  if (
    typeof token !== 'string' ||
    !target.pageId ||
    !target.session ||
    target.sessionGeneration === undefined
  )
    return null;
  const link = links.get(token);
  const now = Date.now();
  if (!link || now - link.createdAt > LINK_LIFETIME_MS) {
    links.delete(token);
    return null;
  }
  if (
    target.session !== link.session ||
    target.sessionGeneration !== link.sessionGeneration ||
    attrs.controlId !== link.control.id ||
    (attrs.pageId !== undefined && attrs.pageId !== link.sourcePageId) ||
    attrs.label !== link.control.name ||
    attrs.provisional === true ||
    !isCurrentWorkspaceSession(link.session, link.sessionGeneration)
  )
    return null;
  try {
    if (getSession() !== link.session || getWorkspaceSessionGeneration() !== link.sessionGeneration)
      return null;
  } catch {
    return null;
  }

  if (link.session.isClosed || link.session.isMutationFenced || link.session.location !== link.sourceLocation)
    return null;

  const currentState = link.session.getState();
  const currentPage = currentState.pages[link.sourcePageId];
  const currentDoc = currentState.docs[link.sourcePageId];
  const currentControls = currentPage ? normalizeNamedControls(currentPage.controls) : null;
  const currentControl = currentControls?.find((control) => control.id === link.control.id);
  if (
    !currentPage ||
    currentPage.encrypted ||
    currentPage.kind === 'canvas' ||
    currentPage.kind === 'database' ||
    isEffectivelyTrashed(currentState.pages, link.sourcePageId) ||
    link.session.unreadable.has(link.sourcePageId) ||
    link.session.protectedReasons.has(link.sourcePageId) ||
    !currentControl ||
    JSON.stringify(currentControl) !== link.definitionSignature ||
    currentPage !== link.sourcePageRecord ||
    currentPage.updatedAt !== link.sourcePageUpdatedAt ||
    currentDoc !== link.sourceDocRecord ||
    !currentDoc ||
    JSON.stringify(currentDoc) !== link.sourceDocSignature ||
    !hasSourceMarker(currentDoc, link.sourcePageId, link.control)
  )
    return null;

  return link;
}
