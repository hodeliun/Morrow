// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { Editor, Node } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { closeHistory } from '@tiptap/pm/history';
import type { DocNode, NamedControlDef } from '../../core/model';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { clearPropertyHistory, run, setSession, stepProperties } from '../workspace';
import { capturePageEditorRevision, commitPageEditorRevision, registerPageEditorCoordinator } from './pageEditorCoordination';
import type { PageEditorCoordinator } from './pageEditorCoordination';
import { recordNamedControlConfiguration, stepNamedControlHistory } from './namedControlHistory';

const TestControl = Node.create({
  name: 'namedControl',
  group: 'inline',
  inline: true,
  atom: true,
  addAttributes: () => ({
    controlId: { default: null },
    pageId: { default: null },
    label: { default: 'Control' },
    provisional: { default: false },
  }),
  renderHTML: ({ node }) => ['span', { 'data-morrow-control': node.attrs.controlId }, String(node.attrs.label)],
});

const control: NamedControlDef = {
  id: 'summary',
  name: 'Summary',
  type: 'text',
  value: 'Initial',
  defaultValue: 'Default',
};

let activeSession: WorkspaceSession | null = null;
let editor: Editor | null = null;
let coordinator: PageEditorCoordinator | null = null;
let peerEditor: Editor | null = null;
let peerCoordinator: PageEditorCoordinator | null = null;

afterEach(async () => {
  peerCoordinator?.dispose();
  peerCoordinator = null;
  peerEditor?.destroy();
  peerEditor = null;
  coordinator?.dispose();
  coordinator = null;
  editor?.destroy();
  editor = null;
  clearPropertyHistory();
  if (activeSession) await activeSession.close();
  activeSession = null;
  document.body.innerHTML = '';
});

describe('named text control history', () => {
  it('undoes and redoes the marker and definition together while preserving later prose', async () => {
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    activeSession = opened.value;
    setSession(activeSession);
    clearPropertyHistory();
    const created = activeSession.execute({
      type: 'page.create', id: 'control-page', parentId: null, title: 'Controls', now: 1,
    });
    if (!created.ok) throw new Error(created.error);

    const initialDoc = activeSession.getState().docs['control-page']!;
    coordinator = registerPageEditorCoordinator(activeSession, 'control-page', initialDoc, true, () => {});
    editor = new Editor({
      element: document.createElement('div'),
      extensions: [StarterKit, TestControl, coordinator.extension],
      content: initialDoc,
      onUpdate: coordinator.handleUpdate,
    });
    coordinator.attach(editor);
    coordinator.ready();

    const provisional = editor.schema.nodes.namedControl!.create({
      controlId: control.id, pageId: 'control-page', label: 'Summary', provisional: true,
    });
    editor.view.dispatch(editor.state.tr.insert(1, provisional));

    const revision = capturePageEditorRevision(editor, 'control-page');
    expect(revision).not.toBeNull();

    let markerPosition = 0;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'namedControl') markerPosition = pos;
    });
    const marker = editor.state.doc.nodeAt(markerPosition);
    expect(marker?.type.name).toBe('namedControl');
    const transaction = closeHistory(editor.state.tr).setMeta('addToHistory', true).setNodeMarkup(markerPosition, undefined, {
      ...marker!.attrs, label: control.name, provisional: false,
    }).setMeta('addToHistory', true);
    const firstSave = commitPageEditorRevision(editor, revision!, transaction, { type: 'configure', control });
    if (!firstSave.ok) throw new Error(firstSave.error);
    recordNamedControlConfiguration(editor, 'control-page', control.id, null, control);

    // A later non-history edit must survive undo of the control configuration.
    const proseTransaction = editor.state.tr.insertText(' newer prose').setMeta('addToHistory', false);
    editor.view.dispatch(proseTransaction);
    expect(coordinator.commit()).toBe(true);

    expect(stepNamedControlHistory(editor, 'undo')).toBe(true);
    expect(activeSession.getState().pages['control-page']!.controls).toEqual([]);
    expect(editor.getText()).toContain('newer prose');
    const markerAfterUndo = (editor.getJSON() as DocNode).content?.[0]?.content?.find((item) => item.type === 'namedControl');
    expect(markerAfterUndo).toMatchObject({
      type: 'namedControl', attrs: { controlId: 'summary', provisional: true },
    });
    await activeSession.flush();
    const literal = vault.paths().map((path) => vault.text(path) ?? '').find((text) => text.includes('newer prose'));
    expect(literal).toContain('newer prose');
    expect(literal).not.toContain('data-morrow-control="summary"');

    expect(stepNamedControlHistory(editor, 'redo')).toBe(true);
    expect(activeSession.getState().pages['control-page']!.controls).toEqual([control]);
    expect(editor.getText()).toContain('newer prose');
    const markerAfterRedo = (editor.getJSON() as DocNode).content?.[0]?.content?.find((item) => item.type === 'namedControl');
    expect(markerAfterRedo).toMatchObject({
      type: 'namedControl', attrs: { controlId: 'summary', provisional: false },
    });
  });

  it('undoes and redoes reset or clear without touching note prose', async () => {
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    activeSession = opened.value;
    setSession(activeSession);
    clearPropertyHistory();
    const created = activeSession.execute({
      type: 'page.create', id: 'value-page', parentId: null, title: 'Values', now: 1,
    });
    if (!created.ok) throw new Error(created.error);
    const body: DocNode = {
      type: 'doc',
      content: [{
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Keep this prose. ' },
          { type: 'namedControl', attrs: { controlId: control.id, pageId: 'value-page', label: control.name, provisional: false } },
        ],
      }],
    };
    const setup = activeSession.executeAll([
      { type: 'page.control.configure', id: 'value-page', control, now: 2 },
      { type: 'page.setDoc', id: 'value-page', doc: body, now: 2 },
    ]);
    if (!setup.ok) throw new Error(setup.error);

    coordinator = registerPageEditorCoordinator(activeSession, 'value-page', body, true, () => {});
    editor = new Editor({
      element: document.createElement('div'),
      extensions: [StarterKit, TestControl, coordinator.extension],
      content: body,
      onUpdate: coordinator.handleUpdate,
    });
    coordinator.attach(editor);
    coordinator.ready();

    const changed = run({ type: 'page.control.setValue', id: 'value-page', controlId: control.id, value: null, now: 3 });
    if (!changed.ok) throw new Error(changed.error);

    const second: NamedControlDef = {
      id: 'other', name: 'Other', type: 'text', value: 'B value', defaultValue: 'B default',
    };
    const provisional = editor.schema.nodes.namedControl!.create({
      controlId: second.id, pageId: 'value-page', label: second.name, provisional: true,
    });
    editor.view.dispatch(editor.state.tr.insert(editor.state.doc.content.size - 1, provisional));
    const revision = capturePageEditorRevision(editor, 'value-page');
    expect(revision).not.toBeNull();
    let secondPosition = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'namedControl' && node.attrs.controlId === second.id) secondPosition = pos;
    });
    const secondMarker = editor.state.doc.nodeAt(secondPosition);
    const configured = commitPageEditorRevision(
      editor,
      revision!,
      editor.state.tr.setNodeMarkup(secondPosition, undefined, {
        ...secondMarker!.attrs, label: second.name, provisional: false,
      }),
      { type: 'configure', control: second },
    );
    if (!configured.ok) throw new Error(configured.error);
    recordNamedControlConfiguration(editor, 'value-page', second.id, null, second);

    // A later editor save must survive undo and redo of A's value by ID.
    editor.view.dispatch(editor.state.tr.insertText(' Newer prose.').setMeta('addToHistory', false));
    expect(coordinator.commit()).toBe(true);

    expect(stepProperties('undo')).toBe(true);
    expect(activeSession.getState().pages['value-page']!.controls?.find((item) => item.id === control.id)?.value).toBe('Initial');
    expect(activeSession.getState().pages['value-page']!.controls?.find((item) => item.id === second.id)?.value).toBe('B value');
    expect(stepProperties('redo')).toBe(true);
    expect(activeSession.getState().pages['value-page']!.controls?.find((item) => item.id === control.id)?.value).toBeNull();
    expect(activeSession.getState().pages['value-page']!.controls?.find((item) => item.id === second.id)?.value).toBe('B value');
    expect(editor.getText()).toContain('Newer prose.');

    expect(stepProperties('undo')).toBe(true);
    await activeSession.flush();
    coordinator.dispose();
    coordinator = null;
    editor.destroy();
    editor = null;
    await activeSession.close();
    activeSession = null;

    const reopened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!reopened.ok) throw new Error(reopened.error);
    activeSession = reopened.value;
    setSession(activeSession);
    const savedControls = activeSession.getState().pages['value-page']!.controls ?? [];
    expect(savedControls.find((item) => item.id === control.id)?.value).toBe('Initial');
    expect(savedControls.find((item) => item.id === second.id)?.value).toBe('B value');
    const savedDoc = activeSession.getState().docs['value-page']!;
    expect(JSON.stringify(savedDoc).toLowerCase()).toContain('newer prose');
    expect(JSON.stringify(savedDoc)).toContain('other');
  });

  it('removes the definition with its last marker and restores both with Undo and Redo', async () => {
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    activeSession = opened.value;
    setSession(activeSession);
    clearPropertyHistory();
    const created = activeSession.execute({
      type: 'page.create', id: 'delete-page', parentId: null, title: 'Delete', now: 1,
    });
    if (!created.ok) throw new Error(created.error);
    const first: NamedControlDef = { ...control, id: 'first', name: 'First' };
    const second: NamedControlDef = { id: 'second', name: 'Second', type: 'text', value: 'B', defaultValue: 'B' };
    const body: DocNode = {
      type: 'doc',
      content: [{
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Keep this prose. ' },
          { type: 'namedControl', attrs: { controlId: first.id, pageId: 'delete-page', label: first.name, provisional: false } },
          { type: 'text', text: ' and ' },
          { type: 'namedControl', attrs: { controlId: second.id, pageId: 'delete-page', label: second.name, provisional: false } },
        ],
      }],
    };
    const setup = activeSession.executeAll([
      { type: 'page.control.configure', id: 'delete-page', control: first, now: 2 },
      { type: 'page.control.configure', id: 'delete-page', control: second, now: 2 },
      { type: 'page.setDoc', id: 'delete-page', doc: body, now: 2 },
    ]);
    if (!setup.ok) throw new Error(setup.error);

    coordinator = registerPageEditorCoordinator(activeSession, 'delete-page', body, true, () => {});
    editor = new Editor({
      element: document.createElement('div'),
      extensions: [StarterKit, TestControl, coordinator.extension],
      content: body,
      onUpdate: coordinator.handleUpdate,
    });
    coordinator.attach(editor);
    coordinator.ready();
    peerCoordinator = registerPageEditorCoordinator(activeSession, 'delete-page', body, true, () => {});
    peerEditor = new Editor({
      element: document.createElement('div'),
      extensions: [StarterKit, TestControl, peerCoordinator.extension],
      content: body,
      onUpdate: peerCoordinator.handleUpdate,
    });
    peerCoordinator.attach(peerEditor);
    peerCoordinator.ready();

    let firstPosition = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'namedControl' && node.attrs.controlId === first.id) firstPosition = pos;
    });
    const firstMarker = editor.state.doc.nodeAt(firstPosition);
    editor.view.dispatch(editor.state.tr.delete(firstPosition, firstPosition + firstMarker!.nodeSize));
    expect(activeSession.getState().pages['delete-page']!.controls?.map((item) => item.id)).toEqual([second.id]);
    expect(JSON.stringify(activeSession.getState().docs['delete-page'])).not.toContain(first.id);
    expect(JSON.stringify(activeSession.getState().docs['delete-page'])).toContain(second.id);
    expect(peerEditor.getJSON()).toEqual(editor.getJSON());

    editor.view.dispatch(editor.state.tr.insertText(' Newer prose.').setMeta('addToHistory', false));
    expect(coordinator.commit()).toBe(true);
    expect(stepNamedControlHistory(editor, 'undo')).toBe(true);
    expect(activeSession.getState().pages['delete-page']!.controls?.map((item) => item.id).sort()).toEqual([first.id, second.id]);
    expect(editor.getText()).toContain('Newer prose.');
    expect(peerEditor.getJSON()).toEqual(editor.getJSON());

    expect(stepNamedControlHistory(editor, 'redo')).toBe(true);
    expect(activeSession.getState().pages['delete-page']!.controls?.map((item) => item.id)).toEqual([second.id]);
    expect(editor.getText()).toContain('Newer prose.');
    expect(peerEditor.getJSON()).toEqual(editor.getJSON());

    await activeSession.flush();
    const savedMarkdown = vault.paths().map((path) => vault.text(path) ?? '').join('\n');
    expect(savedMarkdown).not.toContain(`data-morrow-control="${first.id}"`);
    expect(savedMarkdown).toContain(`data-morrow-control="${second.id}"`);
    expect(savedMarkdown).toContain('Newer prose.');

    peerCoordinator.dispose();
    peerCoordinator = null;
    peerEditor.destroy();
    peerEditor = null;
    coordinator.dispose();
    coordinator = null;
    editor.destroy();
    editor = null;
    await activeSession.close();
    activeSession = null;
    const reopened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!reopened.ok) throw new Error(reopened.error);
    activeSession = reopened.value;
    setSession(activeSession);
    expect(activeSession.getState().pages['delete-page']!.controls?.map((item) => item.id)).toEqual([second.id]);
    expect(JSON.stringify(activeSession.getState().docs['delete-page'])).not.toContain(first.id);
    expect(JSON.stringify(activeSession.getState().docs['delete-page'])).toContain(second.id);
    expect(JSON.stringify(activeSession.getState().docs['delete-page'])).toContain('Newer prose.');
  });

  it('undoes reset by control ID without changing a neighboring value', async () => {
    const opened = await WorkspaceSession.open(new VaultRepository(new MemoryVault(), () => 'generated'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    activeSession = opened.value;
    setSession(activeSession);
    clearPropertyHistory();
    const created = activeSession.execute({
      type: 'page.create', id: 'reset-page', parentId: null, title: 'Reset', now: 1,
    });
    if (!created.ok) throw new Error(created.error);
    const first: NamedControlDef = { ...control, id: 'first', name: 'First', value: 'Current' };
    const second: NamedControlDef = { id: 'second', name: 'Second', type: 'text', value: 'B', defaultValue: 'B' };
    const configured = activeSession.executeAll([
      { type: 'page.control.configure', id: 'reset-page', control: first, now: 2 },
      { type: 'page.control.configure', id: 'reset-page', control: second, now: 2 },
    ]);
    if (!configured.ok) throw new Error(configured.error);

    const edited = run({ type: 'page.control.setValue', id: 'reset-page', controlId: first.id, value: 'Typed', now: 3 });
    if (!edited.ok) throw new Error(edited.error);
    const reset = run({ type: 'page.control.reset', id: 'reset-page', controlId: first.id, now: 4 });
    if (!reset.ok) throw new Error(reset.error);
    expect(activeSession.getState().pages['reset-page']!.controls?.find((item) => item.id === first.id)?.value).toBe('Default');

    expect(stepProperties('undo')).toBe(true);
    expect(activeSession.getState().pages['reset-page']!.controls?.find((item) => item.id === first.id)?.value).toBe('Typed');
    expect(activeSession.getState().pages['reset-page']!.controls?.find((item) => item.id === second.id)?.value).toBe('B');
    expect(stepProperties('redo')).toBe(true);
    expect(activeSession.getState().pages['reset-page']!.controls?.find((item) => item.id === first.id)?.value).toBe('Default');
    expect(activeSession.getState().pages['reset-page']!.controls?.find((item) => item.id === second.id)?.value).toBe('B');
  });
});
