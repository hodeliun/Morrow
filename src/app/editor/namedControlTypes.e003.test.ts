// @vitest-environment happy-dom
import { afterEach, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { clearPropertyHistory, setSession } from '../workspace';
import { getLocalizedBlocks, namedControlEligible, slashItems } from './SlashCommand';
import { listenForNamedControlConfiguration } from './namedControlRequests';
import { NamedControl } from './NamedControl';
import { registerPageEditorCoordinator } from './pageEditorCoordination';

let activeSession: WorkspaceSession | null = null;
let activeEditor: Editor | null = null;
let disposeCoordinator: (() => void) | null = null;

afterEach(async () => {
  disposeCoordinator?.();
  disposeCoordinator = null;
  activeEditor?.destroy();
  activeEditor = null;
  clearPropertyHistory();
  if (activeSession) await activeSession.close();
  activeSession = null;
});

it('discovers and inserts each supported named-control type through its guarded slash action', async () => {
  const opened = await WorkspaceSession.open(new VaultRepository(new MemoryVault(), () => 'generated'), {
    delayMs: 0,
  });
  if (!opened.ok) throw new Error(opened.error);
  activeSession = opened.value;
  setSession(activeSession);

  const controls = [
    { type: 'text', id: 'namedControl', query: 'text control' },
    { type: 'number', id: 'namedControlNumber', query: 'number control' },
    { type: 'slider', id: 'namedControlSlider', query: 'slider control' },
    { type: 'scale', id: 'namedControlScale', query: 'scale control' },
    { type: 'progress', id: 'namedControlProgress', query: 'progress control' },
    { type: 'checkbox', id: 'namedControlCheckbox', query: 'checkbox control' },
    { type: 'date', id: 'namedControlDate', query: 'date control' },
    { type: 'dateRange', id: 'namedControlDateRange', query: 'date range control' },
    { type: 'select', id: 'namedControlSelect', query: 'select control' },
    { type: 'multiSelect', id: 'namedControlMultiSelect', query: 'multi-select control' },
    { type: 'relation', id: 'namedControlRelation', query: 'relation control' },
  ] as const;
  expect(
    slashItems('control')
      .filter((item) => item.id.startsWith('namedControl'))
      .map((item) => item.id),
  ).toEqual(controls.map((item) => item.id));
  expect(
    slashItems('')
      .filter((item) => item.id.startsWith('namedControl'))
      .map((item) => item.id),
  ).toEqual(['namedControl']);
  expect(slashItems('', false).filter((item) => item.id.startsWith('namedControl'))).toEqual([]);
  for (const expected of controls) {
    const pageId = `slash-controls-${expected.type}`;
    const created = activeSession.execute({
      type: 'page.create',
      id: pageId,
      parentId: null,
      title: 'Controls',
      now: 1,
    });
    if (!created.ok) throw new Error(created.error);
    const doc = activeSession.getState().docs[pageId]!;
    const coordinator = registerPageEditorCoordinator(activeSession, pageId, doc, true, () => {});
    disposeCoordinator = coordinator.dispose;
    const editorElement = document.body.appendChild(document.createElement('div'));
    const editor = new Editor({
      element: editorElement,
      content: doc,
      extensions: [
        StarterKit,
        NamedControl.configure({ hostPageId: pageId, hostSession: activeSession }),
        coordinator.extension,
      ],
      onUpdate: coordinator.handleUpdate,
    });
    activeEditor = editor;
    coordinator.attach(editor);
    coordinator.ready();
    editor.view.focus();
    expect(namedControlEligible(editor, pageId)).toBe(true);
    expect(slashItems(expected.query).some((item) => item.id === expected.id)).toBe(true);
    expect(slashItems(expected.query, false).some((item) => item.id === expected.id)).toBe(false);

    const item = getLocalizedBlocks().find((candidate) => candidate.id === expected.id);
    expect(item).toBeDefined();
    if (!item) throw new Error(`Missing slash action ${expected.id}.`);
    item.run(
      editor,
      { from: 1, to: 1 },
      {
        hostPageId: pageId,
        createChild: () => null,
        canCreateNamedControl: (target, id) => namedControlEligible(target, id),
      },
    );

    let controlId: string | null = null;
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'namedControl' && node.attrs.provisional === true)
        controlId = node.attrs.controlId;
    });
    expect(controlId).toBeTruthy();
    let receivedType: string | null = null;
    const disposeRequest = listenForNamedControlConfiguration(editor, pageId, controlId!, (request) => {
      receivedType = request.type;
    });
    expect(receivedType).toBe(expected.type);
    expect(activeSession.getState().pages[pageId]!.controls ?? []).toEqual([]);
    disposeRequest();

    disposeCoordinator?.();
    disposeCoordinator = null;
    editor.destroy();
    activeEditor = null;
  }
});
