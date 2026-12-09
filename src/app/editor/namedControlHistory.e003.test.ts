// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { Editor, Node } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { closeHistory, undoDepth } from '@tiptap/pm/history';
import type { DocNode, NamedControlDef } from '../../core/model';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { clearPropertyHistory, run, runAll, setSession, stepProperties } from '../workspace';
import { NamedControl } from './NamedControl';
import {
  capturePageEditorRevision,
  commitPageEditorRevision,
  registerPageEditorCoordinator,
} from './pageEditorCoordination';
import type { PageEditorCoordinator } from './pageEditorCoordination';
import {
  hasNamedControlHistory,
  recordNamedControlConfiguration,
  stepNamedControlHistory,
} from './namedControlHistory';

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
  renderHTML: ({ node }) => [
    'span',
    { 'data-morrow-control': node.attrs.controlId },
    String(node.attrs.label),
  ],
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

async function setupConfiguredControlHistory(pageId: string) {
  const opened = await WorkspaceSession.open(new VaultRepository(new MemoryVault(), () => 'generated'), {
    delayMs: 0,
  });
  if (!opened.ok) throw new Error(opened.error);
  activeSession = opened.value;
  setSession(activeSession);
  clearPropertyHistory();
  const configured: NamedControlDef = { ...control, id: `control-${pageId}`, name: 'Saved control' };
  const created = activeSession.execute({
    type: 'page.create',
    id: pageId,
    parentId: null,
    title: 'Controls',
    now: 1,
  });
  if (!created.ok) throw new Error(created.error);
  const initialDoc = activeSession.getState().docs[pageId]!;
  coordinator = registerPageEditorCoordinator(activeSession, pageId, initialDoc, true, () => {});
  editor = new Editor({
    element: document.createElement('div'),
    extensions: [StarterKit, TestControl, coordinator.extension],
    content: initialDoc,
    onUpdate: coordinator.handleUpdate,
  });
  coordinator.attach(editor);
  coordinator.ready();
  const provisional = editor.schema.nodes.namedControl!.create({
    controlId: configured.id,
    pageId,
    label: configured.name,
    provisional: true,
  });
  editor.view.dispatch(editor.state.tr.insert(1, provisional));
  const revision = capturePageEditorRevision(editor, pageId);
  expect(revision).not.toBeNull();
  let markerPosition = -1;
  editor.state.doc.descendants((node, position) => {
    if (node.type.name === 'namedControl' && node.attrs.controlId === configured.id)
      markerPosition = position;
  });
  const marker = editor.state.doc.nodeAt(markerPosition);
  expect(marker?.type.name).toBe('namedControl');
  const result = commitPageEditorRevision(
    editor,
    revision!,
    closeHistory(editor.state.tr)
      .setNodeMarkup(markerPosition, undefined, {
        ...marker!.attrs,
        label: configured.name,
        provisional: false,
      })
      .setMeta('addToHistory', true),
    { type: 'configure', control: configured },
  );
  if (!result.ok) throw new Error(result.error);
  recordNamedControlConfiguration(editor, pageId, configured.id, null, configured);
  return { pageId, configured };
}

describe('named text control history', () => {
  function controlPositions(controlId: string): number[] {
    const found: number[] = [];
    editor!.state.doc.descendants((node, position) => {
      if (node.type.name === 'namedControl' && node.attrs.controlId === controlId) found.push(position);
    });
    return found;
  }

  function changeControlDefault(pageId: string, original: NamedControlDef): NamedControlDef {
    const revision = capturePageEditorRevision(editor!, pageId)!;
    const modified = { ...original, defaultValue: 'Changed only default' };
    let transaction = closeHistory(editor!.state.tr).setMeta('addToHistory', true);
    for (const position of controlPositions(original.id)) {
      transaction = transaction.setNodeMarkup(position, undefined, {
        ...editor!.state.doc.nodeAt(position)!.attrs,
      });
    }
    expect(
      commitPageEditorRevision(editor!, revision, transaction, { type: 'configure', control: modified }).ok,
    ).toBe(true);
    recordNamedControlConfiguration(editor!, pageId, original.id, original, modified);
    return modified;
  }

  it('undoes and redoes the marker and definition together while preserving later prose', async () => {
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    activeSession = opened.value;
    setSession(activeSession);
    clearPropertyHistory();
    const created = activeSession.execute({
      type: 'page.create',
      id: 'control-page',
      parentId: null,
      title: 'Controls',
      now: 1,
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
      controlId: control.id,
      pageId: 'control-page',
      label: 'Summary',
      provisional: true,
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
    const transaction = closeHistory(editor.state.tr)
      .setMeta('addToHistory', true)
      .setNodeMarkup(markerPosition, undefined, {
        ...marker!.attrs,
        label: control.name,
        provisional: false,
      })
      .setMeta('addToHistory', true);
    const firstSave = commitPageEditorRevision(editor, revision!, transaction, {
      type: 'configure',
      control,
    });
    if (!firstSave.ok) throw new Error(firstSave.error);
    recordNamedControlConfiguration(editor, 'control-page', control.id, null, control);

    // A later non-history edit must survive undo of the control configuration.
    const proseTransaction = editor.state.tr.insertText(' newer prose').setMeta('addToHistory', false);
    editor.view.dispatch(proseTransaction);
    expect(coordinator.commit()).toBe(true);

    expect(stepNamedControlHistory(editor, 'undo')).toBe(true);
    expect(activeSession.getState().pages['control-page']!.controls).toEqual([]);
    expect(editor.getText()).toContain('newer prose');
    const markerAfterUndo = (editor.getJSON() as DocNode).content?.[0]?.content?.find(
      (item) => item.type === 'namedControl',
    );
    expect(markerAfterUndo).toMatchObject({
      type: 'namedControl',
      attrs: { controlId: 'summary', provisional: true },
    });
    await activeSession.flush();
    const literal = vault
      .paths()
      .map((path) => vault.text(path) ?? '')
      .find((text) => text.includes('newer prose'));
    expect(literal).toContain('newer prose');
    expect(literal).not.toContain('data-morrow-control="summary"');

    expect(stepNamedControlHistory(editor, 'redo')).toBe(true);
    expect(activeSession.getState().pages['control-page']!.controls).toEqual([control]);
    expect(editor.getText()).toContain('newer prose');
    const markerAfterRedo = (editor.getJSON() as DocNode).content?.[0]?.content?.find(
      (item) => item.type === 'namedControl',
    );
    expect(markerAfterRedo).toMatchObject({
      type: 'namedControl',
      attrs: { controlId: 'summary', provisional: false },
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
      type: 'page.create',
      id: 'value-page',
      parentId: null,
      title: 'Values',
      now: 1,
    });
    if (!created.ok) throw new Error(created.error);
    const body: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Keep this prose. ' },
            {
              type: 'namedControl',
              attrs: { controlId: control.id, pageId: 'value-page', label: control.name, provisional: false },
            },
          ],
        },
      ],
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

    const changed = run({
      type: 'page.control.setValue',
      id: 'value-page',
      controlId: control.id,
      value: null,
      now: 3,
    });
    if (!changed.ok) throw new Error(changed.error);

    const second: NamedControlDef = {
      id: 'other',
      name: 'Other',
      type: 'text',
      value: 'B value',
      defaultValue: 'B default',
    };
    const provisional = editor.schema.nodes.namedControl!.create({
      controlId: second.id,
      pageId: 'value-page',
      label: second.name,
      provisional: true,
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
        ...secondMarker!.attrs,
        label: second.name,
        provisional: false,
      }),
      { type: 'configure', control: second },
    );
    if (!configured.ok) throw new Error(configured.error);
    recordNamedControlConfiguration(editor, 'value-page', second.id, null, second);

    // A later editor save must survive undo and redo of A's value by ID.
    editor.view.dispatch(editor.state.tr.insertText(' Newer prose.').setMeta('addToHistory', false));
    expect(coordinator.commit()).toBe(true);

    expect(stepProperties('undo')).toBe(true);
    expect(
      activeSession.getState().pages['value-page']!.controls?.find((item) => item.id === control.id)?.value,
    ).toBe('Initial');
    expect(
      activeSession.getState().pages['value-page']!.controls?.find((item) => item.id === second.id)?.value,
    ).toBe('B value');
    expect(stepProperties('redo')).toBe(true);
    expect(
      activeSession.getState().pages['value-page']!.controls?.find((item) => item.id === control.id)?.value,
    ).toBeNull();
    expect(
      activeSession.getState().pages['value-page']!.controls?.find((item) => item.id === second.id)?.value,
    ).toBe('B value');
    expect(editor.getText()).toContain('Newer prose.');

    expect(stepProperties('undo')).toBe(true);
    await activeSession.flush();
    coordinator.dispose();
    coordinator = null;
    editor.destroy();
    editor = null;
    await activeSession.close();
    activeSession = null;

    const reopened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), {
      delayMs: 0,
    });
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
      type: 'page.create',
      id: 'delete-page',
      parentId: null,
      title: 'Delete',
      now: 1,
    });
    if (!created.ok) throw new Error(created.error);
    const first: NamedControlDef = { ...control, id: 'first', name: 'First' };
    const second: NamedControlDef = {
      id: 'second',
      name: 'Second',
      type: 'text',
      value: 'B',
      defaultValue: 'B',
    };
    const body: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Keep this prose. ' },
            {
              type: 'namedControl',
              attrs: { controlId: first.id, pageId: 'delete-page', label: first.name, provisional: false },
            },
            { type: 'text', text: ' and ' },
            {
              type: 'namedControl',
              attrs: { controlId: second.id, pageId: 'delete-page', label: second.name, provisional: false },
            },
          ],
        },
      ],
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
    expect(activeSession.getState().pages['delete-page']!.controls?.map((item) => item.id)).toEqual([
      second.id,
    ]);
    expect(JSON.stringify(activeSession.getState().docs['delete-page'])).not.toContain(first.id);
    expect(JSON.stringify(activeSession.getState().docs['delete-page'])).toContain(second.id);
    expect(peerEditor.getJSON()).toEqual(editor.getJSON());

    editor.view.dispatch(editor.state.tr.insertText(' Newer prose.').setMeta('addToHistory', false));
    expect(coordinator.commit()).toBe(true);
    expect(stepNamedControlHistory(editor, 'undo')).toBe(true);
    expect(
      activeSession
        .getState()
        .pages['delete-page']!.controls?.map((item) => item.id)
        .sort(),
    ).toEqual([first.id, second.id]);
    expect(editor.getText()).toContain('Newer prose.');
    expect(peerEditor.getJSON()).toEqual(editor.getJSON());

    expect(stepNamedControlHistory(editor, 'redo')).toBe(true);
    expect(activeSession.getState().pages['delete-page']!.controls?.map((item) => item.id)).toEqual([
      second.id,
    ]);
    expect(editor.getText()).toContain('Newer prose.');
    expect(peerEditor.getJSON()).toEqual(editor.getJSON());

    await activeSession.flush();
    const savedMarkdown = vault
      .paths()
      .map((path) => vault.text(path) ?? '')
      .join('\n');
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
    const reopened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), {
      delayMs: 0,
    });
    if (!reopened.ok) throw new Error(reopened.error);
    activeSession = reopened.value;
    setSession(activeSession);
    expect(activeSession.getState().pages['delete-page']!.controls?.map((item) => item.id)).toEqual([
      second.id,
    ]);
    expect(JSON.stringify(activeSession.getState().docs['delete-page'])).not.toContain(first.id);
    expect(JSON.stringify(activeSession.getState().docs['delete-page'])).toContain(second.id);
    expect(JSON.stringify(activeSession.getState().docs['delete-page'])).toContain('Newer prose.');
  });

  it('undoes reset by control ID without changing a neighboring value', async () => {
    const opened = await WorkspaceSession.open(new VaultRepository(new MemoryVault(), () => 'generated'), {
      delayMs: 0,
    });
    if (!opened.ok) throw new Error(opened.error);
    activeSession = opened.value;
    setSession(activeSession);
    clearPropertyHistory();
    const created = activeSession.execute({
      type: 'page.create',
      id: 'reset-page',
      parentId: null,
      title: 'Reset',
      now: 1,
    });
    if (!created.ok) throw new Error(created.error);
    const first: NamedControlDef = { ...control, id: 'first', name: 'First', value: 'Current' };
    const second: NamedControlDef = {
      id: 'second',
      name: 'Second',
      type: 'text',
      value: 'B',
      defaultValue: 'B',
    };
    const configured = activeSession.executeAll([
      { type: 'page.control.configure', id: 'reset-page', control: first, now: 2 },
      { type: 'page.control.configure', id: 'reset-page', control: second, now: 2 },
    ]);
    if (!configured.ok) throw new Error(configured.error);

    const edited = run({
      type: 'page.control.setValue',
      id: 'reset-page',
      controlId: first.id,
      value: 'Typed',
      now: 3,
    });
    if (!edited.ok) throw new Error(edited.error);
    const reset = run({ type: 'page.control.reset', id: 'reset-page', controlId: first.id, now: 4 });
    if (!reset.ok) throw new Error(reset.error);
    expect(
      activeSession.getState().pages['reset-page']!.controls?.find((item) => item.id === first.id)?.value,
    ).toBe('Default');

    expect(stepProperties('undo')).toBe(true);
    expect(
      activeSession.getState().pages['reset-page']!.controls?.find((item) => item.id === first.id)?.value,
    ).toBe('Typed');
    expect(
      activeSession.getState().pages['reset-page']!.controls?.find((item) => item.id === second.id)?.value,
    ).toBe('B');
    expect(stepProperties('redo')).toBe(true);
    expect(
      activeSession.getState().pages['reset-page']!.controls?.find((item) => item.id === first.id)?.value,
    ).toBe('Default');
    expect(
      activeSession.getState().pages['reset-page']!.controls?.find((item) => item.id === second.id)?.value,
    ).toBe('B');
  });

  it('undoes and redoes typed scalar values without coercing zero, false, blank, or dates', async () => {
    const opened = await WorkspaceSession.open(new VaultRepository(new MemoryVault(), () => 'generated'), {
      delayMs: 0,
    });
    if (!opened.ok) throw new Error(opened.error);
    activeSession = opened.value;
    setSession(activeSession);
    clearPropertyHistory();
    const created = activeSession.execute({
      type: 'page.create',
      id: 'scalar-history-page',
      parentId: null,
      title: 'Scalar history',
      now: 1,
    });
    if (!created.ok) throw new Error(created.error);
    const controls: NamedControlDef[] = [
      { id: 'text', name: 'Text', type: 'text', value: '', defaultValue: 'default' },
      {
        id: 'number',
        name: 'Number',
        type: 'number',
        value: 0,
        defaultValue: 2.5,
        format: { min: 0, max: 10, step: 0.5 },
      },
      {
        id: 'slider',
        name: 'Slider',
        type: 'slider',
        value: 2,
        defaultValue: 6,
        format: { min: 2, max: 8, step: 2 },
      },
      { id: 'checkbox', name: 'Checkbox', type: 'checkbox', value: false, defaultValue: true },
      { id: 'date', name: 'Date', type: 'date', value: null, defaultValue: '2026-12-07' },
    ];
    const configured = activeSession.executeAll(
      controls.map((control) => ({
        type: 'page.control.configure' as const,
        id: 'scalar-history-page',
        control,
        now: 2,
      })),
    );
    if (!configured.ok) throw new Error(configured.error);
    const changed = runAll([
      {
        type: 'page.control.setValue',
        id: 'scalar-history-page',
        controlId: 'text',
        value: 'current',
        now: 3,
      },
      { type: 'page.control.setValue', id: 'scalar-history-page', controlId: 'number', value: 4.5, now: 3 },
      { type: 'page.control.setValue', id: 'scalar-history-page', controlId: 'slider', value: 8, now: 3 },
      {
        type: 'page.control.setValue',
        id: 'scalar-history-page',
        controlId: 'checkbox',
        value: true,
        now: 3,
      },
      {
        type: 'page.control.setValue',
        id: 'scalar-history-page',
        controlId: 'date',
        value: '2026-12-08',
        now: 3,
      },
    ]);
    if (!changed.ok) throw new Error(changed.error);

    expect(
      activeSession.getState().pages['scalar-history-page']!.controls?.map((item) => item.value),
    ).toEqual(['current', 4.5, 8, true, '2026-12-08']);
    expect(stepProperties('undo')).toBe(true);
    expect(
      activeSession.getState().pages['scalar-history-page']!.controls?.map((item) => item.value),
    ).toEqual(['', 0, 2, false, null]);
    expect(stepProperties('redo')).toBe(true);
    expect(
      activeSession.getState().pages['scalar-history-page']!.controls?.map((item) => item.value),
    ).toEqual(['current', 4.5, 8, true, '2026-12-08']);
  });

  it('keeps the recorded control change reachable after ProseMirror compacts and reuses its depth', async () => {
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    activeSession = opened.value;
    setSession(activeSession);
    clearPropertyHistory();
    const id = 'compacted-history-page';
    const first: NamedControlDef = { ...control, id: 'first', name: 'First' };
    const second: NamedControlDef = { ...control, id: 'second', name: 'Second' };
    const body: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'before ' },
            {
              type: 'namedControl',
              attrs: { controlId: first.id, pageId: id, label: first.name, provisional: false },
            },
            { type: 'text', text: ' between ' },
            {
              type: 'namedControl',
              attrs: { controlId: second.id, pageId: id, label: second.name, provisional: false },
            },
            { type: 'text', text: ' after' },
          ],
        },
      ],
    };
    const setup = activeSession.executeAll([
      { type: 'page.create', id, parentId: null, title: 'Compacted history', now: 1 },
      { type: 'page.control.configure', id, control: first, now: 2 },
      { type: 'page.control.configure', id, control: second, now: 2 },
      { type: 'page.setDoc', id, doc: body, now: 2 },
    ]);
    if (!setup.ok) throw new Error(setup.error);

    const pair = () => {
      const peer = registerPageEditorCoordinator(activeSession!, id, body, true, () => {});
      const target = new Editor({
        element: document.createElement('div'),
        extensions: [StarterKit, TestControl, peer.extension],
        content: body,
        onUpdate: peer.handleUpdate,
      });
      peer.attach(target);
      peer.ready();
      return [target, peer] as const;
    };
    const [target, targetPeer] = pair();
    const [mirror, mirrorPeer] = pair();
    editor = target;
    coordinator = targetPeer;
    peerEditor = mirror;
    peerCoordinator = mirrorPeer;

    const position = (controlId: string) => {
      let found = -1;
      target.state.doc.descendants((node, at) => {
        if (node.type.name === 'namedControl' && node.attrs.controlId === controlId) found = at;
      });
      return found;
    };
    for (let index = 0; index < 119; index++)
      target.view.dispatch(closeHistory(target.state.tr.insertText('x', 1)));
    expect(undoDepth(target.state)).toBe(119);

    const firstPosition = position(first.id);
    const firstMarker = target.state.doc.nodeAt(firstPosition);
    target.view.dispatch(target.state.tr.delete(firstPosition, firstPosition + firstMarker!.nodeSize));
    expect(undoDepth(target.state)).toBe(120);
    expect(
      activeSession
        .getState()
        .pages[id]!.controls?.map((item) => item.id)
        .sort(),
    ).toEqual([second.id]);

    for (let index = 0; index < 21; index++)
      target.view.dispatch(closeHistory(target.state.tr.insertText('y', 1)));
    expect(undoDepth(target.state)).toBe(120);
    expect(target.getText().startsWith('y'.repeat(21))).toBe(true);

    for (let index = 20; index >= 0; index--) {
      expect(stepNamedControlHistory(target, 'undo')).toBe(false);
      expect(target.commands.undo()).toBe(true);
      if (index > 0) expect(target.getText().startsWith('y'.repeat(index))).toBe(true);
      else expect(target.getText().startsWith('x')).toBe(true);
      expect(activeSession.getState().pages[id]!.controls?.map((item) => item.id)).toEqual([second.id]);
    }

    expect(stepNamedControlHistory(target, 'undo')).toBe(true);
    expect(
      activeSession
        .getState()
        .pages[id]!.controls?.map((item) => item.id)
        .sort(),
    ).toEqual([first.id, second.id]);
    expect(position(first.id)).toBeGreaterThan(0);
    expect(stepNamedControlHistory(target, 'redo')).toBe(true);
    expect(activeSession.getState().pages[id]!.controls?.map((item) => item.id)).toEqual([second.id]);
    expect(position(first.id)).toBe(-1);
    expect(target.getJSON()).toEqual(mirror.getJSON());
  });

  it('keeps a declined control Undo available for retry without consuming its PM event', async () => {
    const { pageId, configured } = await setupConfiguredControlHistory('retry-page');
    const beforeDoc = editor!.getJSON();
    coordinator!.setEditable(false);

    expect(stepNamedControlHistory(editor!, 'undo')).toBe(true);
    expect(editor!.getJSON()).toEqual(beforeDoc);
    expect(activeSession!.getState().pages[pageId]!.controls).toEqual([configured]);

    coordinator!.setEditable(true);
    expect(stepNamedControlHistory(editor!, 'undo')).toBe(true);
    expect(activeSession!.getState().pages[pageId]!.controls).toEqual([]);
    const provisional = (editor!.getJSON() as DocNode).content?.[0]?.content?.find(
      (item) => item.type === 'namedControl',
    );
    expect(provisional).toMatchObject({ attrs: { controlId: configured.id, provisional: true } });

    expect(stepNamedControlHistory(editor!, 'redo')).toBe(true);
    expect(activeSession!.getState().pages[pageId]!.controls).toEqual([configured]);
  });

  it('does not mistake an empty same-marker signature for a control history event', async () => {
    const { pageId, configured } = await setupConfiguredControlHistory('empty-signature-page');
    editor!.view.dispatch(closeHistory(editor!.state.tr.insertText('ordinary prose ', 1)));
    expect(coordinator!.commit()).toBe(true);

    // A same-marker configuration record over a prose-only PM event has no control effect to bind to.
    recordNamedControlConfiguration(editor!, pageId, configured.id, configured, configured);
    expect(hasNamedControlHistory(editor!, 'undo')).toBe(false);
    expect(stepNamedControlHistory(editor!, 'undo')).toBe(false);
    expect(editor!.commands.undo()).toBe(true);
    expect(editor!.getText()).not.toContain('ordinary prose');

    expect(stepNamedControlHistory(editor!, 'undo')).toBe(true);
    expect(activeSession!.getState().pages[pageId]!.controls).toEqual([]);
    expect(stepNamedControlHistory(editor!, 'redo')).toBe(true);
    expect(activeSession!.getState().pages[pageId]!.controls).toEqual([configured]);
  });

  it('retires a control history step after its workspace session expires', async () => {
    const { pageId, configured } = await setupConfiguredControlHistory('expired-page');
    const beforeDoc = editor!.getJSON();
    expect(hasNamedControlHistory(editor!, 'undo')).toBe(true);

    const opened = await WorkspaceSession.open(new VaultRepository(new MemoryVault(), () => 'generated'), {
      delayMs: 0,
    });
    if (!opened.ok) throw new Error(opened.error);
    const replacementSession = opened.value;
    setSession(replacementSession);
    expect(hasNamedControlHistory(editor!, 'undo')).toBe(false);
    expect(stepNamedControlHistory(editor!, 'undo')).toBe(false);
    expect(editor!.getJSON()).toEqual(beforeDoc);
    expect(activeSession!.getState().pages[pageId]!.controls).toEqual([configured]);

    setSession(activeSession!);
    expect(hasNamedControlHistory(editor!, 'undo')).toBe(false);
    await replacementSession.close();
  });

  it.each(['review', '__proto__'])(
    'keeps rename history live while Undo temporarily removes a Markdown alias (%s)',
    async (controlId) => {
      const path = 'Two markers.md';
      const original = [
        '---',
        'morrowControls:',
        `  - id: ${controlId}`,
        '    name: Before',
        '    type: text',
        '    value: now',
        '    defaultValue: default',
        '---',
        `First <span data-morrow-control="${controlId}">Before</span> second <span data-morrow-control="${controlId}">Before</span>.`,
        '',
      ].join('\n');
      const vault = new MemoryVault({ [path]: original });
      const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), {
        delayMs: 0,
      });
      if (!opened.ok) throw new Error(opened.error);
      const session = (activeSession = opened.value);
      setSession(session);
      const pageId = Object.keys(session.getState().pages)[0]!;
      expect(session.protectedReasons.has(pageId)).toBe(false);
      expect(session.unreadable.has(pageId)).toBe(false);
      const before = session.getState().pages[pageId]!.controls![0]!;
      const after = { ...before, name: 'After' };
      const body = session.getState().docs[pageId]!;
      const peer = (coordinator = registerPageEditorCoordinator(session, pageId, body, true, () => {}));
      const target = (editor = new Editor({
        element: document.createElement('div'),
        extensions: [
          StarterKit,
          NamedControl.configure({ hostPageId: pageId, hostSession: session }),
          peer.extension,
        ],
        content: body,
        onUpdate: peer.handleUpdate,
      }));
      peer.attach(target);
      peer.ready();

      const positions = () => {
        const found: number[] = [];
        target.state.doc.descendants((node, position) => {
          if (node.type.name === 'namedControl' && node.attrs.controlId === before.id) found.push(position);
        });
        return found;
      };
      const initialPositions = positions();
      expect(initialPositions).toHaveLength(2);
      const revision = capturePageEditorRevision(target, pageId)!;
      let rename = closeHistory(target.state.tr).setMeta('addToHistory', true);
      for (const position of initialPositions) {
        rename = rename.setNodeMarkup(position, undefined, {
          ...target.state.doc.nodeAt(position)!.attrs,
          pageId,
          label: after.name,
        });
      }
      expect(
        commitPageEditorRevision(target, revision, rename, { type: 'configure', control: after }).ok,
      ).toBe(true);
      recordNamedControlConfiguration(target, pageId, before.id, before, after);

      target.view.dispatch(
        closeHistory(target.state.tr.delete(initialPositions[0]!, initialPositions[0]! + 1)),
      );
      expect(positions()).toHaveLength(1);
      const undo = () => stepNamedControlHistory(target, 'undo') || target.commands.undo();

      expect(undo()).toBe(true);
      expect(positions()).toHaveLength(2);
      expect(session.getState().pages[pageId]!.controls).toEqual([after]);
      expect(undo()).toBe(true);
      expect(positions()).toHaveLength(2);
      expect(session.getState().pages[pageId]!.controls).toEqual([before]);
      expect(peer.commit()).toBe(true);
      expect(await session.flush()).toBe(true);
      expect((vault.text(path) ?? '').match(/>Before<\/span>/g)).toHaveLength(2);

      expect(stepNamedControlHistory(target, 'redo')).toBe(true);
      expect(session.getState().pages[pageId]!.controls).toEqual([after]);
      expect(positions()).toHaveLength(2);
      expect(target.commands.redo()).toBe(true);
      expect(positions()).toHaveLength(1);
      expect(session.getState().pages[pageId]!.controls).toEqual([after]);
      expect(peer.commit()).toBe(true);
      expect(await session.flush()).toBe(true);
      const saved = vault.text(path)!;
      expect(saved.match(/>After<\/span>/g)).toHaveLength(1);
      expect(saved).not.toContain('>Before</span>');
    },
  );

  it('keeps default-only history available after Undo restores a temporarily removed alias', async () => {
    const { pageId, configured } = await setupConfiguredControlHistory('default-alias-page');
    const firstPosition = controlPositions(configured.id)[0]!;
    const marker = editor!.state.doc.nodeAt(firstPosition)!;
    editor!.view.dispatch(closeHistory(editor!.state.tr.insert(firstPosition + marker.nodeSize, marker)));
    const modified = changeControlDefault(pageId, configured);
    expect(controlPositions(configured.id)).toHaveLength(2);

    editor!.view.dispatch(
      closeHistory(editor!.state.tr.delete(firstPosition, firstPosition + marker.nodeSize)),
    );
    expect(controlPositions(configured.id)).toHaveLength(1);
    expect(hasNamedControlHistory(editor!, 'undo')).toBe(false);
    expect(editor!.commands.undo()).toBe(true);
    expect(controlPositions(configured.id)).toHaveLength(2);
    expect(activeSession!.getState().pages[pageId]!.controls).toEqual([modified]);
    expect(hasNamedControlHistory(editor!, 'undo')).toBe(true);

    expect(stepNamedControlHistory(editor!, 'undo')).toBe(true);
    expect(activeSession!.getState().pages[pageId]!.controls).toEqual([configured]);
    expect(stepNamedControlHistory(editor!, 'redo')).toBe(true);
    expect(activeSession!.getState().pages[pageId]!.controls).toEqual([modified]);
  });

  it('keeps default-only history through later prose and a non-history position shift', async () => {
    const { pageId, configured } = await setupConfiguredControlHistory('default-shift-page');
    const modified = changeControlDefault(pageId, configured);
    editor!.view.dispatch(closeHistory(editor!.state.tr.insertText('ordinary prose ', 1)));
    expect(hasNamedControlHistory(editor!, 'undo')).toBe(false);
    expect(editor!.commands.undo()).toBe(true);
    editor!.view.dispatch(editor!.state.tr.insertText('shift ', 1).setMeta('addToHistory', false));

    expect(hasNamedControlHistory(editor!, 'undo')).toBe(true);
    expect(stepNamedControlHistory(editor!, 'undo')).toBe(true);
    expect(editor!.getText()).toContain('shift ');
    expect(activeSession!.getState().pages[pageId]!.controls).toEqual([configured]);
    expect(stepNamedControlHistory(editor!, 'redo')).toBe(true);
    expect(activeSession!.getState().pages[pageId]!.controls).toEqual([modified]);
  });
});
