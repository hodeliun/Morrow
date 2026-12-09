// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { Editor } from '@tiptap/core';
import { DOMParser as ProseMirrorDOMParser, DOMSerializer } from '@tiptap/pm/model';
import { Selection, TextSelection } from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import type { DocNode, NamedControlDef } from '../../core/model';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { setPreferences } from '../platform/preferences';
import { PaneContext } from '../tabs';
import { navigate, useRoute } from '../router';
import { PageEditor } from './PageEditor';
import { PasteOnEmptyLine } from './MarkdownPaste';
import { getWorkspaceSessionGeneration, setSession } from '../workspace';
import { stepNamedControlHistory } from './namedControlHistory';
import { NamedControl } from './NamedControl';
import { capturePageEditorRevision, registerPageEditorCoordinator } from './pageEditorCoordination';
import type { PageEditorCoordinator } from './pageEditorCoordination';

const NamedControlWithoutNodeView = NamedControl.extend({
  addNodeView() {
    return null;
  },
});

const sourceControl: NamedControlDef = {
  id: 'source-control',
  name: 'Summary',
  type: 'text',
  value: 'current value',
  defaultValue: 'default value',
};

interface MountedEditor {
  editor: Editor;
  coordinator: PageEditorCoordinator;
}

const sessions: WorkspaceSession[] = [];
const mounted: MountedEditor[] = [];
const roots: Root[] = [];
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  for (const item of mounted.splice(0).reverse()) {
    item.coordinator.dispose();
    item.editor.destroy();
  }
  for (const session of sessions.splice(0)) await session.close();
  document.body.innerHTML = '';
});

async function openVault(
  vault = new MemoryVault(),
): Promise<{ session: WorkspaceSession; vault: MemoryVault }> {
  const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
  if (!opened.ok) throw new Error(opened.error);
  sessions.push(opened.value);
  setSession(opened.value);
  return { session: opened.value, vault };
}

function createPage(session: WorkspaceSession, id: string, doc: DocNode): void {
  const created = session.execute({ type: 'page.create', id, parentId: null, title: id, now: 1 });
  if (!created.ok) throw new Error(created.error);
  const saved = session.execute({ type: 'page.setDoc', id, doc, now: 2 });
  if (!saved.ok) throw new Error(saved.error);
}

function mountEditor(session: WorkspaceSession, pageId: string): Editor {
  const content = session.getState().docs[pageId]!;
  const coordinator = registerPageEditorCoordinator(session, pageId, content, true, () => {});
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: [
      StarterKit,
      PasteOnEmptyLine,
      NamedControlWithoutNodeView.configure({
        hostPageId: pageId,
        hostSession: session,
        hostSessionGeneration: getWorkspaceSessionGeneration(),
      }),
      coordinator.extension,
    ],
    content,
    onUpdate: coordinator.handleUpdate,
  });
  coordinator.attach(editor);
  coordinator.ready();
  mounted.push({ editor, coordinator });
  return editor;
}

function markerPosition(editor: Editor, controlId: string): number {
  let result = -1;
  editor.state.doc.descendants((node, position) => {
    if (node.type.name === 'namedControl' && node.attrs.controlId === controlId) result = position;
  });
  return result;
}

function copyMarker(editor: Editor, controlId: string): string {
  const from = markerPosition(editor, controlId);
  if (from < 0) throw new Error(`Missing source marker ${controlId}.`);
  let copied = editor.state.doc.slice(from, from + 1);
  editor.view.someProp('transformCopied', (transform) => {
    copied = transform(copied, editor.view);
  });
  const html = document.createElement('div');
  DOMSerializer.fromSchema(editor.schema).serializeFragment(copied.content, { document }, html);
  return html.innerHTML;
}

function pasteHtml(editor: Editor, html: string): void {
  const container = document.createElement('div');
  container.innerHTML = html;
  let slice = ProseMirrorDOMParser.fromSchema(editor.schema).parseSlice(container);
  editor.view.someProp('transformPasted', (transform) => {
    slice = transform(slice, editor.view, false);
  });
  let handled = false;
  const event = {
    clipboardData: {
      types: ['text/html', 'text/plain'],
      getData: (type: string) => (type === 'text/html' ? html : type === 'text/plain' ? 'Summary' : ''),
    },
  } as unknown as ClipboardEvent;
  editor.view.someProp('handlePaste', (handler) => {
    if (!handled && handler(editor.view, event, slice)) handled = true;
    return handled ? true : undefined;
  });
  if (!handled) editor.view.dispatch(editor.state.tr.replaceSelection(slice).scrollIntoView());
}

function pasteSerialized(editor: Editor, copied: { dom: HTMLElement; text: string }): void {
  const event = {
    clipboardData: {
      types: ['text/html', 'text/plain'],
      getData: (type: string) => (type === 'text/html' ? copied.dom.innerHTML : copied.text),
    },
  } as unknown as ClipboardEvent;
  editor.view.pasteHTML(copied.dom.innerHTML, event);
}

function sourceDoc(pageId: string): DocNode {
  return {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'source before ' },
          {
            type: 'namedControl',
            attrs: {
              controlId: sourceControl.id,
              pageId,
              label: sourceControl.name,
              provisional: false,
            },
          },
          { type: 'text', text: ' source after' },
        ],
      },
    ],
  };
}

function targetDoc(text = 'left  right'): DocNode {
  return { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

function selectAfter(editor: Editor, prefix: string): void {
  let start = -1;
  editor.state.doc.descendants((node, position) => {
    if (start < 0 && node.isText) start = position;
  });
  if (start < 0) throw new Error('The target note has no text selection point.');
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, start + prefix.length)),
  );
}

function selectAtEnd(editor: Editor): void {
  const end = Math.max(0, editor.state.doc.content.size - 1);
  editor.view.dispatch(editor.state.tr.setSelection(Selection.near(editor.state.doc.resolve(end), 1)));
}

async function setupCopyTarget() {
  const { session, vault } = await openVault();
  const sourcePageId = 'source-note';
  const targetPageId = 'target-note';
  createPage(session, sourcePageId, sourceDoc(sourcePageId));
  const configured = session.execute({
    type: 'page.control.configure',
    id: sourcePageId,
    control: sourceControl,
    now: 3,
  });
  if (!configured.ok) throw new Error(configured.error);
  createPage(session, targetPageId, targetDoc());
  const source = mountEditor(session, sourcePageId);
  const target = mountEditor(session, targetPageId);
  selectAfter(target, 'left ');
  return { session, vault, sourcePageId, targetPageId, source, target };
}

describe('linked named-control paste', () => {
  it('clones a current internal control to a new local id and undoes/redoes atomically', async () => {
    const { session, vault, targetPageId, source, target } = await setupCopyTarget();
    const html = copyMarker(source, sourceControl.id);
    expect(html).toContain('data-morrow-clipboard-token=');

    pasteHtml(target, html);

    const cloned = session.getState().pages[targetPageId]!.controls;
    expect(cloned).toHaveLength(1);
    expect(cloned![0]).toMatchObject({
      name: sourceControl.name,
      type: sourceControl.type,
      value: sourceControl.value,
      defaultValue: sourceControl.defaultValue,
    });
    expect(cloned![0]!.id).not.toBe(sourceControl.id);
    expect(target.getText()).toBe('left Summary right');
    expect(source.getText()).toBe('source before Summary source after');
    expect(capturePageEditorRevision(target, targetPageId)).not.toBeNull();
    const pastedMarker = markerPosition(target, cloned![0]!.id);
    expect(pastedMarker).toBeGreaterThanOrEqual(0);
    expect(target.state.doc.nodeAt(pastedMarker)!.attrs).toMatchObject({
      pageId: targetPageId,
      controlId: cloned![0]!.id,
      clipboardToken: null,
      provisional: false,
    });

    expect(stepNamedControlHistory(target, 'undo')).toBe(true);
    expect(session.getState().pages[targetPageId]!.controls).toEqual([]);
    expect(markerPosition(target, cloned![0]!.id)).toBe(-1);
    expect(target.getText()).toBe('left  right');

    expect(stepNamedControlHistory(target, 'redo')).toBe(true);
    expect(session.getState().pages[targetPageId]!.controls).toEqual(cloned);
    expect(markerPosition(target, cloned![0]!.id)).toBeGreaterThanOrEqual(0);

    expect(await session.flush()).toBe(true);
    for (const item of mounted.splice(0).reverse()) {
      item.coordinator.dispose();
      item.editor.destroy();
    }
    const oldSessionIndex = sessions.indexOf(session);
    if (oldSessionIndex >= 0) sessions.splice(oldSessionIndex, 1);
    await session.close();
    const reopened = await openVault(vault);
    const persistedControls = reopened.session.getState().pages[targetPageId]!.controls;
    const persistedDoc = reopened.session.getState().docs[targetPageId]!;
    expect(persistedControls).toEqual(cloned);
    const reopenedEditor = mountEditor(reopened.session, targetPageId);
    const persistedId = persistedControls![0]!.id;
    expect(markerPosition(reopenedEditor, persistedId)).toBeGreaterThanOrEqual(0);
    expect(capturePageEditorRevision(reopenedEditor, targetPageId)).not.toBeNull();
    expect(persistedDoc.content?.[0]?.content?.some((node) => node.type === 'namedControl')).toBe(true);
  });

  it('literalizes when the source definition changes after the copy', async () => {
    const { session, source, target } = await setupCopyTarget();
    const html = copyMarker(source, sourceControl.id);
    const updated = { ...sourceControl, value: 'changed after copy' };
    const change = session.execute({
      type: 'page.control.setValue',
      id: 'source-note',
      controlId: sourceControl.id,
      value: updated.value,
      now: 4,
    });
    expect(change.ok).toBe(true);
    expect(session.getState().pages['source-note']!.controls?.[0]?.value).toBe(updated.value);

    const container = document.createElement('div');
    container.innerHTML = html;
    let slice = ProseMirrorDOMParser.fromSchema(target.schema).parseSlice(container);
    target.view.someProp('transformPasted', (transform) => {
      slice = transform(slice, target.view, false);
    });
    expect(slice.content.firstChild?.isText).toBe(true);
    expect(slice.content.firstChild?.textContent).toBe('Summary');
    pasteHtml(target, html);
    expect(session.getState().pages['target-note']!.controls).toEqual([]);
    expect(target.getText()).toContain('Summary');
  });

  it('clones a copied list into an empty line before PasteOnEmptyLine and persists it safely', async () => {
    const { session, vault } = await openVault();
    const sourcePageId = 'list-source';
    const targetPageId = 'list-target';
    createPage(session, sourcePageId, {
      type: 'doc',
      content: [
        { type: 'bulletList', content: [{ type: 'listItem', content: sourceDoc(sourcePageId).content }] },
      ],
    });
    expect(
      session.execute({
        type: 'page.control.configure',
        id: sourcePageId,
        control: sourceControl,
        now: 3,
      }).ok,
    ).toBe(true);
    createPage(session, targetPageId, { type: 'doc', content: [{ type: 'paragraph' }] });
    const source = mountEditor(session, sourcePageId);
    const target = mountEditor(session, targetPageId);
    target.commands.setTextSelection(1);
    const copied = source.view.serializeForClipboard(
      source.state.doc.slice(0, source.state.doc.content.size),
    );
    expect(copied.dom.querySelector('[data-morrow-clipboard-token]')).not.toBeNull();
    pasteSerialized(target, copied);

    const cloned = session.getState().pages[targetPageId]!.controls ?? [];
    expect(target.state.doc.firstChild?.type.name).toBe('bulletList');
    expect(cloned).toHaveLength(1);
    expect(cloned[0]!.id).not.toBe(sourceControl.id);
    expect(markerPosition(target, cloned[0]!.id)).toBeGreaterThanOrEqual(0);
    expect(stepNamedControlHistory(target, 'undo')).toBe(true);
    expect(session.getState().pages[targetPageId]!.controls).toEqual([]);
    expect(target.state.doc.firstChild?.type.name).toBe('paragraph');
    expect(stepNamedControlHistory(target, 'redo')).toBe(true);
    expect(session.getState().pages[targetPageId]!.controls).toEqual(cloned);
    expect(target.state.doc.firstChild?.type.name).toBe('bulletList');

    expect(await session.flush()).toBe(true);
    for (const item of mounted.splice(0).reverse()) {
      item.coordinator.dispose();
      item.editor.destroy();
    }
    const sessionIndex = sessions.indexOf(session);
    if (sessionIndex >= 0) sessions.splice(sessionIndex, 1);
    await session.close();
    const reopened = await openVault(vault);
    expect(reopened.session.protectedReasons.has(targetPageId)).toBe(false);
    expect(reopened.session.getState().pages[targetPageId]!.controls).toEqual(cloned);
  });

  it('removes a replaced last destination definition in the same undoable paste', async () => {
    const { session, vault } = await openVault();
    const sourcePageId = 'replace-source';
    const targetPageId = 'replace-target';
    const existing: NamedControlDef = {
      ...sourceControl,
      id: 'existing-control',
      name: 'Existing control',
      value: 'old value',
      defaultValue: 'old default',
    };
    createPage(session, sourcePageId, sourceDoc(sourcePageId));
    createPage(session, targetPageId, {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'before ' },
            {
              type: 'namedControl',
              attrs: { controlId: existing.id, pageId: targetPageId, label: existing.name },
            },
            { type: 'text', text: ' after' },
          ],
        },
      ],
    });
    expect(
      session.executeAll([
        { type: 'page.control.configure', id: sourcePageId, control: sourceControl, now: 3 },
        { type: 'page.control.configure', id: targetPageId, control: existing, now: 3 },
      ]).ok,
    ).toBe(true);
    const source = mountEditor(session, sourcePageId);
    const target = mountEditor(session, targetPageId);
    const existingAt = markerPosition(target, existing.id);
    target.view.dispatch(
      target.state.tr.setSelection(TextSelection.create(target.state.doc, existingAt, existingAt + 1)),
    );

    pasteHtml(target, copyMarker(source, sourceControl.id));

    const cloned = session.getState().pages[targetPageId]!.controls ?? [];
    expect(cloned).toHaveLength(1);
    expect(cloned[0]!.id).not.toBe(existing.id);
    expect(markerPosition(target, existing.id)).toBe(-1);
    expect(markerPosition(target, cloned[0]!.id)).toBeGreaterThanOrEqual(0);
    expect(stepNamedControlHistory(target, 'undo')).toBe(true);
    expect(session.getState().pages[targetPageId]!.controls).toEqual([existing]);
    expect(markerPosition(target, existing.id)).toBeGreaterThanOrEqual(0);
    expect(markerPosition(target, cloned[0]!.id)).toBe(-1);
    expect(target.getText()).toBe('before Existing control after');
    expect(stepNamedControlHistory(target, 'redo')).toBe(true);
    expect(session.getState().pages[targetPageId]!.controls).toEqual(cloned);
    expect(markerPosition(target, existing.id)).toBe(-1);

    expect(await session.flush()).toBe(true);
    for (const item of mounted.splice(0).reverse()) {
      item.coordinator.dispose();
      item.editor.destroy();
    }
    const sessionIndex = sessions.indexOf(session);
    if (sessionIndex >= 0) sessions.splice(sessionIndex, 1);
    await session.close();
    const reopened = await openVault(vault);
    expect(reopened.session.protectedReasons.has(targetPageId)).toBe(false);
    expect(reopened.session.getState().pages[targetPageId]!.controls).toEqual(cloned);
  });

  it('literalizes after the persisted source note changes after the copy', async () => {
    const { session, source, target } = await setupCopyTarget();
    const html = copyMarker(source, sourceControl.id);
    const changedSource = structuredClone(session.getState().docs['source-note']!);
    changedSource.content![0]!.content![0] = { type: 'text', text: 'source changed ' };
    expect(session.execute({ type: 'page.setDoc', id: 'source-note', doc: changedSource, now: 4 }).ok).toBe(
      true,
    );

    const container = document.createElement('div');
    container.innerHTML = html;
    let slice = ProseMirrorDOMParser.fromSchema(target.schema).parseSlice(container);
    target.view.someProp('transformPasted', (transform) => {
      slice = transform(slice, target.view, false);
    });
    expect(slice.content.firstChild?.isText).toBe(true);
    expect(slice.content.firstChild?.textContent).toBe('Summary');
    pasteHtml(target, html);
    expect(session.getState().pages['target-note']!.controls).toEqual([]);
    expect(target.getText()).toContain('Summary');
  });

  it('clones after real PageEditor route navigation in the same session', async () => {
    const { session } = await openVault();
    createPage(session, 'source-note', sourceDoc('source-note'));
    expect(
      session.execute({
        type: 'page.control.configure',
        id: 'source-note',
        control: sourceControl,
        now: 3,
      }).ok,
    ).toBe(true);
    createPage(session, 'target-note', targetDoc());
    window.localStorage.clear();
    window.location.hash = '#/page/source-note';
    setPreferences({ locale: 'en', readingMode: false });
    const host = document.createElement('div');
    host.dataset.pane = 'main';
    document.body.append(host);
    const root = createRoot(host);
    roots.push(root);
    const editors: Partial<Record<string, Editor>> = {};
    function RoutedPage() {
      const route = useRoute();
      if (route.name !== 'page') return null;
      const pageDoc = session.getState().docs[route.id];
      if (!pageDoc) return null;
      return createElement(PageEditor, {
        key: route.id,
        pageId: route.id,
        doc: pageDoc,
        editable: true,
        find: null,
        onExitTop: () => {},
        onDirty: () => {},
        onReady: (editor: Editor) => {
          editors[route.id] = editor;
        },
      });
    }
    const renderRoute = () =>
      createElement(PaneContext.Provider, { value: 'main' }, createElement(RoutedPage));
    await act(async () => root.render(renderRoute()));
    await vi.waitFor(() => expect(editors['source-note']).toBeTruthy());
    const source = editors['source-note']!;
    const from = markerPosition(source, sourceControl.id);
    const copied = source.view.serializeForClipboard(source.state.doc.slice(from, from + 1));
    expect(copied.dom.querySelector('[data-morrow-clipboard-token]')).not.toBeNull();

    await act(async () => navigate({ name: 'page', id: 'target-note', find: null }, { pane: 'main' }));
    await vi.waitFor(() => expect(editors['target-note']).toBeTruthy());
    const target = editors['target-note']!;
    selectAfter(target, 'left ');
    pasteSerialized(target, copied);

    const cloned = session.getState().pages['target-note']!.controls ?? [];
    expect(cloned).toHaveLength(1);
    expect(cloned[0]!.id).not.toBe(sourceControl.id);
    expect(markerPosition(target, cloned[0]!.id)).toBeGreaterThanOrEqual(0);
  });

  it('clones several controls in one coordinated paste and one undo step', async () => {
    const { session } = await openVault();
    const sourcePageId = 'multi-source';
    const targetPageId = 'multi-target';
    const secondControl: NamedControlDef = {
      id: 'source-date',
      name: 'Deadline',
      type: 'date',
      value: '2026-12-07',
      defaultValue: '2026-12-01',
    };
    const source: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'source ' },
            {
              type: 'namedControl',
              attrs: {
                controlId: sourceControl.id,
                pageId: sourcePageId,
                label: sourceControl.name,
                provisional: false,
              },
            },
            { type: 'text', text: ' and ' },
            {
              type: 'namedControl',
              attrs: {
                controlId: secondControl.id,
                pageId: sourcePageId,
                label: secondControl.name,
                provisional: false,
              },
            },
          ],
        },
      ],
    };
    createPage(session, sourcePageId, source);
    const configured = session.executeAll([
      { type: 'page.control.configure', id: sourcePageId, control: sourceControl, now: 3 },
      { type: 'page.control.configure', id: sourcePageId, control: secondControl, now: 3 },
    ]);
    expect(configured.ok).toBe(true);
    createPage(session, targetPageId, targetDoc());
    const sourceEditor = mountEditor(session, sourcePageId);
    const target = mountEditor(session, targetPageId);
    selectAfter(target, 'left ');
    const html = `${copyMarker(sourceEditor, sourceControl.id)}${copyMarker(sourceEditor, secondControl.id)}`;

    pasteHtml(target, html);

    const cloned = session.getState().pages[targetPageId]!.controls ?? [];
    expect(cloned).toHaveLength(2);
    expect(cloned.map(({ id }) => id)).not.toContain(sourceControl.id);
    expect(cloned.map(({ id }) => id)).not.toContain(secondControl.id);
    expect(cloned).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: sourceControl.name,
          value: sourceControl.value,
          defaultValue: sourceControl.defaultValue,
        }),
        expect.objectContaining({
          name: secondControl.name,
          value: secondControl.value,
          defaultValue: secondControl.defaultValue,
        }),
      ]),
    );
    expect(target.getText()).toBe('left SummaryDeadline right');
    expect(stepNamedControlHistory(target, 'undo')).toBe(true);
    expect(session.getState().pages[targetPageId]!.controls).toEqual([]);
    expect(target.getText()).toBe('left  right');
  });

  it('literalizes same-id content from another vault instead of linking across vaults', async () => {
    const first = await setupCopyTarget();
    const html = copyMarker(first.source, sourceControl.id);
    const second = await openVault();
    const pageId = 'source-note';
    createPage(second.session, pageId, sourceDoc(pageId));
    const configured = second.session.execute({
      type: 'page.control.configure',
      id: pageId,
      control: sourceControl,
      now: 3,
    });
    expect(configured.ok).toBe(true);
    const target = mountEditor(second.session, pageId);
    selectAtEnd(target);

    pasteHtml(target, html);

    expect(second.session.getState().pages[pageId]!.controls).toEqual([sourceControl]);
    const markers: string[] = [];
    target.state.doc.descendants((node) => {
      if (node.type.name === 'namedControl') markers.push(String(node.attrs.controlId));
    });
    expect(markers).toEqual([sourceControl.id]);
    expect(target.getText()).toContain('Summary');
  });

  it('literalizes instead of exceeding the destination control limit', async () => {
    const { session, source, target: oldTarget, targetPageId } = await setupCopyTarget();
    const html = copyMarker(source, sourceControl.id);
    const mountedIndex = mounted.findIndex((item) => item.editor === oldTarget);
    if (mountedIndex >= 0) {
      const [item] = mounted.splice(mountedIndex, 1);
      item!.coordinator.dispose();
      item!.editor.destroy();
    }
    const controls: NamedControlDef[] = Array.from({ length: 100 }, (_, index) => ({
      id: `existing-${index}`,
      name: `Existing ${index}`,
      type: 'text' as const,
      value: `${index}`,
      defaultValue: '',
    }));
    const manyMarkers: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: controls.map((control) => ({
            type: 'namedControl',
            attrs: { controlId: control.id, pageId: targetPageId, label: control.name, provisional: false },
          })),
        },
      ],
    };
    const updated = session.executeAll([
      ...controls.map((control) => ({
        type: 'page.control.configure' as const,
        id: targetPageId,
        control,
        now: 5,
      })),
      { type: 'page.setDoc', id: targetPageId, doc: manyMarkers, now: 5 },
    ]);
    expect(updated.ok).toBe(true);
    const target = mountEditor(session, targetPageId);
    selectAtEnd(target);

    pasteHtml(target, html);

    expect(session.getState().pages[targetPageId]!.controls).toHaveLength(100);
    expect(target.state.doc.firstChild?.content.childCount).toBe(101);
    expect(target.getText()).toContain('Summary');
    const pastedControls: string[] = [];
    target.state.doc.descendants((node) => {
      if (node.type.name === 'namedControl' && node.attrs.controlId === sourceControl.id)
        pastedControls.push(node.attrs.controlId);
    });
    expect(pastedControls).toEqual([]);
  });
});
