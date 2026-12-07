import { mergeAttributes, Node } from '@tiptap/core';
import type { Editor } from '@tiptap/core';
import type { DocNode, NamedControlDef, PageId } from '../../core/model';
import { normalizeNamedControls } from '../../core/controls';
import { walk } from '../../core/doc';
import { ReactNodeViewRenderer } from '@tiptap/react';
import { Fragment, Slice } from '@tiptap/pm/model';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { closeHistory } from '@tiptap/pm/history';
import type { WorkspaceSession } from '../../storage/session';
import { NamedControlNode } from '../components/NamedControl';
import { newId } from '../platform/files';
import { recordNamedControlChanges } from './namedControlHistory';
import {
  capturePageEditorRevision,
  commitPageEditorRevision,
  isPageEditorRevisionCurrent,
} from './pageEditorCoordination';
import { linkNamedControlsForCopy, namedControlClipboardLink } from './namedControlClipboard';

const namedControlPasteHandlers = new WeakMap<EditorView, (slice: Slice) => boolean>();

/** Lets an earlier structural paste handler give linked controls their atomic page-editor path first. */
export function handleNamedControlPasteBeforeBlocks(view: EditorView, slice: Slice): boolean {
  return namedControlPasteHandlers.get(view)?.(slice) ?? false;
}

interface NamedControlOptions {
  hostPageId: PageId | '';
  hostSession?: WorkspaceSession;
  hostSessionGeneration?: number;
}

export const NamedControl = Node.create<NamedControlOptions>({
  name: 'namedControl',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  draggable: false,
  addOptions() {
    return { hostPageId: '', hostSession: undefined, hostSessionGeneration: undefined };
  },
  addAttributes() {
    return {
      controlId: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-morrow-control'),
        renderHTML: (attributes) =>
          attributes.controlId ? { 'data-morrow-control': String(attributes.controlId) } : {},
      },
      pageId: {
        default: this.options.hostPageId || null,
        parseHTML: (element) => element.getAttribute('data-morrow-page-id') ?? '',
        renderHTML: (attributes) =>
          attributes.pageId ? { 'data-morrow-page-id': String(attributes.pageId) } : {},
      },
      label: {
        default: 'Control',
        parseHTML: (element) => element.textContent ?? 'Control',
        renderHTML: () => ({}),
      },
      provisional: {
        default: false,
        parseHTML: (element) => element.getAttribute('data-morrow-control-provisional') === 'true',
        renderHTML: (attributes) =>
          attributes.provisional === true ? { 'data-morrow-control-provisional': 'true' } : {},
      },
      clipboardToken: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-morrow-clipboard-token'),
        renderHTML: (attributes) =>
          typeof attributes.clipboardToken === 'string' && attributes.clipboardToken
            ? { 'data-morrow-clipboard-token': attributes.clipboardToken }
            : {},
      },
    };
  },
  parseHTML() {
    return [{ tag: 'span[data-morrow-control]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      'span',
      mergeAttributes(HTMLAttributes, { class: 'named-control' }),
      String(node.attrs.label ?? 'Control'),
    ];
  },
  renderText({ node }) {
    return String(node.attrs.label ?? 'Control');
  },
  addNodeView() {
    return ReactNodeViewRenderer(NamedControlNode);
  },
  addProseMirrorPlugins() {
    const editor = this.editor;
    const { hostPageId, hostSession, hostSessionGeneration } = this.options;
    return [
      new Plugin({
        view(view) {
          const handle = (slice: Slice) =>
            pasteLinkedControls(editor, view, slice, hostPageId, hostSession, hostSessionGeneration);
          namedControlPasteHandlers.set(view, handle);
          return {
            destroy() {
              if (namedControlPasteHandlers.get(view) === handle) namedControlPasteHandlers.delete(view);
            },
          };
        },
        props: {
          transformCopied(slice) {
            return linkNamedControlsForCopy(slice, editor, hostPageId, hostSession, hostSessionGeneration);
          },
          transformPasted(slice, view) {
            const destinationReady = canCloneIntoPage(editor, hostPageId, hostSession, hostSessionGeneration);
            let changed = false;
            const linkCache = new Map<string, boolean>();
            const transform = (node: ProseMirrorNode): ProseMirrorNode => {
              if (node.isText) return node;
              if (node.type.name === 'namedControl') {
                const token = node.attrs.clipboardToken;
                const valid =
                  destinationReady &&
                  typeof token === 'string' &&
                  (linkCache.has(token)
                    ? linkCache.get(token)!
                    : Boolean(
                        namedControlClipboardLink(token, node.attrs, {
                          pageId: hostPageId,
                          session: hostSession,
                          sessionGeneration: hostSessionGeneration,
                        }),
                      ));
                if (typeof token === 'string' && !linkCache.has(token)) linkCache.set(token, valid);
                if (valid) return node;
                changed = true;
                return view.state.schema.text(namedControlLabel(node), node.marks);
              }
              const children: ProseMirrorNode[] = [];
              node.content.forEach((child) => children.push(transform(child)));
              const content = Fragment.fromArray(children);
              return content.eq(node.content) ? node : node.copy(content);
            };
            const children: ProseMirrorNode[] = [];
            slice.content.forEach((node) => children.push(transform(node)));
            return changed ? new Slice(Fragment.fromArray(children), slice.openStart, slice.openEnd) : slice;
          },
          handlePaste(view, _event, slice) {
            return pasteLinkedControls(editor, view, slice, hostPageId, hostSession, hostSessionGeneration);
          },
        },
      }),
    ];
  },
});

function namedControlLabel(node: ProseMirrorNode): string {
  const label = String(node.attrs.label ?? '');
  return label.trim() ? label : 'Control';
}

function literalizeNamedControls(slice: Slice, view: EditorView): Slice {
  const transform = (node: ProseMirrorNode): ProseMirrorNode => {
    if (node.isText) return node;
    if (node.type.name === 'namedControl') return view.state.schema.text(namedControlLabel(node), node.marks);
    const children: ProseMirrorNode[] = [];
    node.content.forEach((child) => children.push(transform(child)));
    const content = Fragment.fromArray(children);
    return content.eq(node.content) ? node : node.copy(content);
  };
  return new Slice(Fragment.fromArray(slice.content.content.map(transform)), slice.openStart, slice.openEnd);
}

function canCloneIntoPage(
  editor: Editor,
  pageId: PageId | '',
  session: WorkspaceSession | undefined,
  sessionGeneration: number | undefined,
): boolean {
  if (!pageId || !session || sessionGeneration === undefined || editor.isDestroyed) return false;
  const revision = capturePageEditorRevision(editor, pageId);
  return Boolean(
    revision &&
    revision.session === session &&
    revision.sessionGeneration === sessionGeneration &&
    isPageEditorRevisionCurrent(editor, revision),
  );
}

type ClipboardLink = NonNullable<ReturnType<typeof namedControlClipboardLink>>;

function pasteLinkedControls(
  editor: Editor,
  view: EditorView,
  slice: Slice,
  pageId: PageId | '',
  session: WorkspaceSession | undefined,
  sessionGeneration: number | undefined,
): boolean {
  const candidates: Array<{ node: ProseMirrorNode; token: string }> = [];
  const controls: ProseMirrorNode[] = [];
  const visit = (node: ProseMirrorNode): void => {
    if (node.type.name === 'namedControl') {
      controls.push(node);
      if (typeof node.attrs.clipboardToken === 'string')
        candidates.push({ node, token: node.attrs.clipboardToken });
    }
    node.content.forEach(visit);
  };
  slice.content.forEach(visit);
  if (candidates.length === 0) return false;

  const revision = pageId ? capturePageEditorRevision(editor, pageId) : null;
  if (
    !revision ||
    revision.session !== session ||
    revision.sessionGeneration !== sessionGeneration ||
    editor.view !== view ||
    !isPageEditorRevisionCurrent(editor, revision)
  )
    return true;

  const linksByToken = new Map<string, ClipboardLink>();
  for (const { node, token } of candidates) {
    const link = namedControlClipboardLink(token, node.attrs, {
      pageId,
      session,
      sessionGeneration,
    });
    if (!link) return pasteAsText(view, slice, revision, editor);
    linksByToken.set(token, link);
  }

  const destination = revision.session.getState().pages[revision.pageId];
  const currentControls = destination ? normalizeNamedControls(destination.controls) : null;
  if (!currentControls) return pasteAsText(view, slice, revision, editor);

  const targetDocBefore = revision.editorDoc;
  const beforeMarkers = namedControlMarkerCounts(targetDocBefore);

  const cloneKey = (link: ClipboardLink) => `${link.sourcePageId}\0${link.control.id}`;
  const cloneByOrigin = new Map<string, NamedControlDef>();
  const takenIds = new Set(currentControls.map((control) => control.id));
  const uniqueLinks = new Map<string, ClipboardLink>();
  for (const link of linksByToken.values()) uniqueLinks.set(cloneKey(link), link);
  for (const [key, link] of uniqueLinks) {
    const id = uniqueControlId(takenIds);
    if (!id) return pasteAsText(view, slice, revision, editor);
    takenIds.add(id);
    cloneByOrigin.set(key, { ...structuredClone(link.control), id });
  }
  const newControls = [...cloneByOrigin.values()];
  if (!normalizeNamedControls([...currentControls, ...newControls]))
    return pasteAsText(view, slice, revision, editor);

  const idByToken = new Map<string, string>();
  for (const [token, link] of linksByToken) idByToken.set(token, cloneByOrigin.get(cloneKey(link))!.id);
  let unresolved = false;
  const clone = (node: ProseMirrorNode): ProseMirrorNode => {
    if (node.isText) return node;
    if (node.type.name === 'namedControl') {
      const token = node.attrs.clipboardToken;
      const controlId = typeof token === 'string' ? idByToken.get(token) : undefined;
      const link = typeof token === 'string' ? linksByToken.get(token) : undefined;
      if (!controlId || !link) {
        unresolved = true;
        return node;
      }
      return node.type.create(
        {
          ...node.attrs,
          controlId,
          pageId: revision.pageId,
          label: link.control.name,
          provisional: false,
          clipboardToken: null,
        },
        node.content,
        node.marks,
      );
    }
    const children: ProseMirrorNode[] = [];
    node.content.forEach((child) => children.push(clone(child)));
    const content = Fragment.fromArray(children);
    return content.eq(node.content) ? node : node.copy(content);
  };
  const children: ProseMirrorNode[] = [];
  slice.content.forEach((node) => children.push(clone(node)));
  if (unresolved || controls.length !== candidates.length) return pasteAsText(view, slice, revision, editor);

  const pasted = new Slice(Fragment.fromArray(children), slice.openStart, slice.openEnd);
  const transaction = closeHistory(linkedPasteTransaction(view, pasted)).setMeta('addToHistory', true);
  if (!transaction.docChanged) return true;
  const targetDocAfter = transaction.doc.toJSON() as DocNode;
  const afterMarkers = namedControlMarkerCounts(targetDocAfter);
  const removedControls = currentControls.filter(
    (control) => (beforeMarkers.get(control.id) ?? 0) > 0 && (afterMarkers.get(control.id) ?? 0) === 0,
  );
  const change =
    removedControls.length > 0
      ? {
          type: 'configureAndDeleteMany' as const,
          controls: newControls,
          controlIds: removedControls.map((control) => control.id),
        }
      : newControls.length === 1
        ? { type: 'configure' as const, control: newControls[0]! }
        : { type: 'configureMany' as const, controls: newControls };
  const result = commitPageEditorRevision(editor, revision, transaction, change, (accepted) =>
    view.dispatch(accepted),
  );
  if (!result.ok) return pasteAsText(view, slice, revision, editor);
  recordNamedControlChanges(editor, revision.pageId, [
    ...newControls.map((control) => ({ controlId: control.id, before: null, after: control })),
    ...removedControls.map((control) => ({ controlId: control.id, before: control, after: null })),
  ]);
  return true;
}

function namedControlMarkerCounts(doc: DocNode): Map<string, number> {
  const counts = new Map<string, number>();
  walk(doc, (node) => {
    if (node.type !== 'namedControl' || typeof node.attrs?.controlId !== 'string') return;
    counts.set(node.attrs.controlId, (counts.get(node.attrs.controlId) ?? 0) + 1);
  });
  return counts;
}

function linkedPasteTransaction(view: EditorView, slice: Slice) {
  const { $from, empty } = view.state.selection;
  let hasBlocks = false;
  slice.content.forEach((node) => {
    if (node.isBlock && !node.isTextblock) hasBlocks = true;
  });
  if (empty && $from.parent.type.name === 'paragraph' && $from.parent.content.size === 0 && hasBlocks) {
    let content = slice.content;
    const first = content.firstChild;
    const { bulletList, taskList } = view.state.schema.nodes;
    if (first?.type.name === 'listItem' && bulletList)
      content = Fragment.from(bulletList.create(null, content));
    if (first?.type.name === 'taskItem' && taskList) content = Fragment.from(taskList.create(null, content));
    return view.state.tr.replaceRange($from.before(), $from.after(), new Slice(content, 0, 0));
  }
  return view.state.tr.replaceSelection(slice);
}

function uniqueControlId(taken: Set<string>): string | null {
  for (let attempt = 0; attempt < 32; attempt++) {
    const candidate = newId();
    if (/^[A-Za-z0-9_-]{1,64}$/.test(candidate) && !taken.has(candidate)) return candidate;
  }
  return null;
}

function pasteAsText(
  view: EditorView,
  slice: Slice,
  revision: ReturnType<typeof capturePageEditorRevision>,
  editor: Editor,
): boolean {
  if (!revision || !isPageEditorRevisionCurrent(editor, revision)) return true;
  const safe = literalizeNamedControls(slice, view);
  view.dispatch(linkedPasteTransaction(view, safe).scrollIntoView());
  return true;
}
