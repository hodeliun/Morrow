// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { Editor, Node } from '@tiptap/core';
import { DOMParser as ProseMirrorDOMParser, DOMSerializer } from '@tiptap/pm/model';
import StarterKit from '@tiptap/starter-kit';
import type { DocNode, NamedControlDef } from '../../core/model';
import { readPageText } from '../../core/vault/pageFile';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { getWorkspaceSessionGeneration, setSession } from '../workspace';
import { NamedControl } from './NamedControl';
import {
  capturePageEditorRevision,
  commitPageEditorRevision,
  isPageEditorRevisionCurrent,
  registerPageEditorCoordinator,
} from './pageEditorCoordination';
import type { PageEditorCoordinator } from './pageEditorCoordination';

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

const NamedControlWithoutNodeView = NamedControl.extend({
  addNodeView() {
    return null;
  },
});

const control: NamedControlDef = {
  id: 'summary',
  name: 'Summary',
  type: 'text',
  value: '',
  defaultValue: '',
};

let session: WorkspaceSession | null = null;
let editor: Editor | null = null;
let disposeCoordinator: (() => void) | null = null;
let peerEditor: Editor | null = null;
let peerCoordinator: PageEditorCoordinator | null = null;

async function openVault(vault = new MemoryVault()): Promise<WorkspaceSession> {
  const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
  if (!opened.ok) throw new Error(opened.error);
  session = opened.value;
  setSession(session);
  return session;
}

async function createPage(active: WorkspaceSession, id: string, doc: DocNode): Promise<void> {
  const created = active.execute({ type: 'page.create', id, parentId: null, title: id, now: 1 });
  if (!created.ok) throw new Error(created.error);
  const saved = active.execute({ type: 'page.setDoc', id, doc, now: 2 });
  if (!saved.ok) throw new Error(saved.error);
}

afterEach(async () => {
  peerCoordinator?.dispose();
  peerCoordinator = null;
  peerEditor?.destroy();
  peerEditor = null;
  disposeCoordinator?.();
  disposeCoordinator = null;
  editor?.destroy();
  editor = null;
  if (session) await session.close();
  session = null;
  document.body.innerHTML = '';
});

describe('named control coordinator review', () => {
  it('literalizes a same-note native copy without adding clipboard provenance to its HTML', async () => {
    const active = await openVault();
    const pageId = 'paste-proof-page';
    const sourceDoc: DocNode = {
      type: 'doc',
      content: [{
        type: 'paragraph',
        content: [
          { type: 'namedControl', attrs: { controlId: control.id, pageId, label: control.name } },
          { type: 'text', text: ' normal text', marks: [{ type: 'bold' }] },
        ],
      }],
    };
    await createPage(active, pageId, sourceDoc);
    const configured = active.execute({
      type: 'page.control.configure', id: pageId, control, now: 3,
    });
    expect(configured.ok).toBe(true);

    editor = new Editor({
      element: document.createElement('div'),
      extensions: [
        StarterKit,
        NamedControlWithoutNodeView.configure({
          hostPageId: pageId,
          hostSession: active,
          hostSessionGeneration: getWorkspaceSessionGeneration(),
        }),
      ],
      content: sourceDoc,
    });
    let copied = editor.state.doc.slice(0);
    editor.view.someProp('transformCopied', (transform) => {
      copied = transform(copied, editor!.view);
    });
    const html = document.createElement('div');
    DOMSerializer.fromSchema(editor.schema).serializeFragment(copied.content, { document }, html);
    expect(html.innerHTML).not.toContain('data-morrow-clipboard-origin');

    const read = ProseMirrorDOMParser.fromSchema(editor.schema).parseSlice(html);
    let pasted = read;
    editor.view.someProp('transformPasted', (transform) => {
      pasted = transform(pasted, editor!.view, false);
    });
    expect(pasted.content.firstChild!.firstChild!.toJSON()).toMatchObject({
      type: 'text', text: 'Summary',
    });
    expect(pasted.content.firstChild!.child(1).toJSON()).toMatchObject({
      type: 'text', text: ' normal text', marks: [{ type: 'bold' }],
    });
    expect(JSON.stringify(pasted.toJSON())).not.toContain('namedControl');
  });

  it('refuses a stale configuration batch and preserves concurrently saved prose', async () => {
    const active = await openVault();
    const pageId = 'review-page';
    const draft: DocNode = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'original prose' }] },
        { type: 'paragraph', content: [{ type: 'namedControl', attrs: {
          controlId: control.id, pageId, label: 'Summary', provisional: true,
        } }] },
      ],
    };
    await createPage(active, pageId, draft);

    const coordinator = registerPageEditorCoordinator(active, pageId, draft, true, () => {});
    disposeCoordinator = () => coordinator.dispose();
    editor = new Editor({
      element: document.createElement('div'),
      extensions: [StarterKit, TestControl, coordinator.extension],
      content: draft,
      onUpdate: coordinator.handleUpdate,
    });
    coordinator.attach(editor);
    coordinator.ready();

    // The editor has a local draft while the configuration popover is open.
    editor.commands.insertContentAt(1, 'local draft ');
    const localDraft = editor.getJSON() as DocNode;
    const revision = capturePageEditorRevision(editor, pageId);
    expect(revision).not.toBeNull();
    const remoteDoc: DocNode = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'newer external prose' }] }],
    };
    const externalSave = active.execute({ type: 'page.setDoc', id: pageId, doc: remoteDoc, now: 3 });
    expect(externalSave.ok).toBe(true);

    let markerPosition: number | null = null;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'namedControl') markerPosition = pos;
    });
    expect(markerPosition).not.toBeNull();
    const marker = editor.state.doc.nodeAt(markerPosition!);
    const transaction = editor.state.tr.setNodeMarkup(markerPosition!, undefined, {
      ...marker!.attrs, label: control.name, provisional: false,
    });
    const save = commitPageEditorRevision(editor, revision!, transaction, { type: 'configure', control });

    expect(save.ok).toBe(false);
    expect(active.getState().docs[pageId]).toEqual(remoteDoc);
    expect(active.getState().pages[pageId]!.controls).toEqual([]);
    expect(editor.getJSON()).toEqual(localDraft);
  });

  it('keeps a cancelled provisional marker out of the vault', async () => {
    const vault = new MemoryVault();
    const active = await openVault(vault);
    const pageId = 'cancel-page';
    const baseline: DocNode = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Keep this note.' }] }],
    };
    await createPage(active, pageId, baseline);
    const coordinator = registerPageEditorCoordinator(active, pageId, baseline, true, () => {});
    disposeCoordinator = () => coordinator.dispose();
    editor = new Editor({
      element: document.createElement('div'),
      extensions: [StarterKit, TestControl, coordinator.extension],
      content: baseline,
      onUpdate: coordinator.handleUpdate,
    });
    coordinator.attach(editor);
    coordinator.ready();

    const provisional = editor.schema.nodes.namedControl!.create({
      controlId: control.id, pageId, label: 'Summary', provisional: true,
    });
    editor.view.dispatch(editor.state.tr.insert(1, provisional));
    expect(coordinator.commit()).toBe(true);
    expect(JSON.stringify(editor.getJSON())).toContain('provisional');
    expect(active.getState().docs[pageId]).toEqual(baseline);
    expect(active.getState().pages[pageId]!.controls).toEqual([]);

    const revision = capturePageEditorRevision(editor, pageId);
    expect(revision).not.toBeNull();
    let markerPosition: number | null = null;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'namedControl') markerPosition = pos;
    });
    expect(markerPosition).not.toBeNull();
    const marker = editor.state.doc.nodeAt(markerPosition!);
    const cancellation = editor.state.tr
      .delete(markerPosition!, markerPosition! + marker!.nodeSize)
      .setMeta('addToHistory', false);
    const cancelled = commitPageEditorRevision(editor, revision!, cancellation, null);
    expect(cancelled.ok).toBe(true);
    expect(active.getState().docs[pageId]).toEqual(baseline);
    expect(active.getState().pages[pageId]!.controls).toEqual([]);
    await active.flush();
    coordinator.dispose();
    disposeCoordinator = null;
    editor.destroy();
    editor = null;
    await active.close();
    session = null;

    const reopened = await openVault(vault);
    expect(reopened.getState().pages[pageId]!.controls).toEqual([]);
    expect(reopened.getState().docs[pageId]).toEqual(baseline);
  });

  it('reopens a configured control from a synthetic vault as a marker plus definition', async () => {
    const vault = new MemoryVault();
    const active = await openVault(vault);
    const pageId = 'reopen-page';
    const provisional: DocNode = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Synthetic note.' }] },
        { type: 'paragraph', content: [{ type: 'namedControl', attrs: {
          controlId: control.id, pageId, label: control.name, provisional: true,
        } }] },
      ],
    };
    await createPage(active, pageId, provisional);
    const coordinator = registerPageEditorCoordinator(active, pageId, provisional, true, () => {});
    disposeCoordinator = () => coordinator.dispose();
    editor = new Editor({
      element: document.createElement('div'),
      extensions: [StarterKit, TestControl, coordinator.extension],
      content: provisional,
      onUpdate: coordinator.handleUpdate,
    });
    coordinator.attach(editor);
    coordinator.ready();
    peerCoordinator = registerPageEditorCoordinator(active, pageId, provisional, true, () => {});
    peerEditor = new Editor({
      element: document.createElement('div'),
      extensions: [StarterKit, TestControl, peerCoordinator.extension],
      content: provisional,
      onUpdate: peerCoordinator.handleUpdate,
    });
    peerCoordinator.attach(peerEditor);
    peerCoordinator.ready();
    const revision = capturePageEditorRevision(editor, pageId);
    expect(revision).not.toBeNull();
    let markerPosition: number | null = null;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'namedControl') markerPosition = pos;
    });
    expect(markerPosition).not.toBeNull();
    const marker = editor.state.doc.nodeAt(markerPosition!);
    const transaction = editor.state.tr.setNodeMarkup(markerPosition!, undefined, {
      ...marker!.attrs, label: control.name, provisional: false,
    });
    const saved = commitPageEditorRevision(editor, revision!, transaction, { type: 'configure', control });
    expect(saved.ok).toBe(true);
    expect(active.getState().pages[pageId]!.controls).toEqual([control]);
    expect(peerEditor.getJSON()).toEqual(editor.getJSON());
    await active.flush();
    peerCoordinator.dispose();
    peerCoordinator = null;
    peerEditor.destroy();
    peerEditor = null;
    coordinator.dispose();
    disposeCoordinator = null;
    editor.destroy();
    editor = null;
    await active.close();
    session = null;

    const reopened = await openVault(vault);
    expect(reopened.getState().pages[pageId]!.controls).toEqual([control]);
    expect(reopened.getState().docs[pageId]).toEqual({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Synthetic note.' }] },
        { type: 'paragraph', content: [{ type: 'namedControl', attrs: { controlId: control.id, label: control.name } }] },
      ],
    });
  });
});

async function openReviewPage() {
  const vault = new MemoryVault();
  const active = await openVault(vault);
  const pageId = 'review-atomic';
  const baseline: DocNode = {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'before' }] }],
  };
  await createPage(active, pageId, baseline);
  expect(await active.flush()).toBe(true);
  const coordinator = registerPageEditorCoordinator(active, pageId, baseline, true, () => {});
  disposeCoordinator = () => coordinator.dispose();
  const view = new Editor({
    element: document.createElement('div'),
    extensions: [StarterKit, TestControl, coordinator.extension],
    content: baseline,
    onUpdate: coordinator.handleUpdate,
  });
  editor = view;
  coordinator.attach(view);
  coordinator.ready();

  const put = (controlId: string, label: string) => {
    view.view.dispatch(view.state.tr.insert(1, view.schema.nodes.namedControl!.create({
      controlId, pageId, label, provisional: true,
    })));
  };
  const markerPosition = (controlId: string) => {
    let position: number | null = null;
    view.state.doc.descendants((node, pos) => {
      if (node.type.name === 'namedControl' && node.attrs.controlId === controlId) position = pos;
    });
    return position;
  };
  const configured = (controlId = control.id) => {
    const position = markerPosition(controlId);
    if (position === null) throw new Error(`Missing marker ${controlId}`);
    const marker = view.state.doc.nodeAt(position)!;
    return view.state.tr.setNodeMarkup(position, undefined, {
      ...marker.attrs, label: control.name, provisional: false,
    });
  };
  const cancelled = (controlId: string) => {
    const position = markerPosition(controlId);
    if (position === null) throw new Error(`Missing marker ${controlId}`);
    const marker = view.state.doc.nodeAt(position)!;
    return view.state.tr.delete(position, position + marker.nodeSize);
  };
  return { vault, active, pageId, baseline, coordinator, view, put, configured, cancelled };
}

const BODY_PRESERVATION_TEXT =
  'Prefix  __Before unchanged.__\n\nChoice: <span data-morrow-control="choice">Choice</span>  Suffix\n\nTail\n';
const BODY_PRESERVATION_FIXTURE = [
  '---',
  'morrowControls:',
  '  - id: choice',
  '    name: Choice',
  '    type: select',
  '    value: ready-id',
  '    defaultValue: ready-id',
  '    options:',
  '      - id: ready-id',
  '        name: Ready',
  '        color: green',
  '      - id: later-id',
  '        name: Later',
  '        color: blue',
  '---',
  '',
  BODY_PRESERVATION_TEXT,
].join('\n');

async function openBodyReviewPage() {
  const vault = new MemoryVault({ 'Body preservation.md': BODY_PRESERVATION_FIXTURE });
  const active = await openVault(vault);
  const page = Object.values(active.getState().pages).find((candidate) => candidate.title === 'Body preservation');
  if (!page) throw new Error('The synthetic body-preservation note did not load.');
  const baseline = active.getState().docs[page.id]!;
  const coordinator = registerPageEditorCoordinator(active, page.id, baseline, true, () => {});
  disposeCoordinator = () => coordinator.dispose();
  const view = new Editor({
    element: document.createElement('div'),
    extensions: [StarterKit, TestControl, coordinator.extension],
    content: baseline,
    onUpdate: coordinator.handleUpdate,
  });
  editor = view;
  coordinator.attach(view);
  coordinator.ready();
  const path = active.pathOf(page.id);
  if (!path) throw new Error('The synthetic note has no file path.');
  return { vault, active, pageId: page.id, baseline, coordinator, view, path };
}

function markerPosition(view: Editor, controlId: string): number {
  let position: number | null = null;
  view.state.doc.descendants((node, pos) => {
    if (node.type.name === 'namedControl' && node.attrs.controlId === controlId) position = pos;
  });
  if (position === null) throw new Error(`Missing named-control marker ${controlId}`);
  return position;
}

function openSecondReviewPeer(active: WorkspaceSession, pageId: string, baseline: DocNode): Editor {
  const coordinator = registerPageEditorCoordinator(active, pageId, baseline, true, () => {});
  peerCoordinator = coordinator;
  const view = new Editor({
    element: document.createElement('div'),
    extensions: [StarterKit, TestControl, coordinator.extension],
    content: coordinator.content(),
    onUpdate: coordinator.handleUpdate,
  });
  peerEditor = view;
  coordinator.attach(view);
  coordinator.ready();
  return view;
}

describe('named control atomic review regressions', () => {
  it('rolls back every peer when a later editor dispatch throws before the batch', async () => {
    const { vault, active, pageId, baseline, view, put, configured } = await openReviewPage();
    const second = openSecondReviewPeer(active, pageId, baseline);
    put(control.id, control.name);
    const draft = view.getJSON();
    expect(second.getJSON()).toEqual(draft);
    const revision = capturePageEditorRevision(view, pageId)!;
    const beforeFile = vault.text(vault.paths()[0]!);
    const dispatch = second.view.dispatch;
    second.view.dispatch = () => { throw new Error('injected second peer dispatch failure'); };
    let result: ReturnType<typeof commitPageEditorRevision>;
    try {
      result = commitPageEditorRevision(view, revision, configured(), { type: 'configure', control });
    } finally {
      second.view.dispatch = dispatch;
    }

    expect(result!.ok).toBe(false);
    expect(view.getJSON()).toEqual(draft);
    expect(second.getJSON()).toEqual(draft);
    expect(active.getState().docs[pageId]).toEqual(baseline);
    expect(active.getState().pages[pageId]!.controls).toEqual([]);
    expect(await active.flush()).toBe(true);
    expect(vault.text(vault.paths()[0]!)).toBe(beforeFile);
  });

  it('restores all peer states when the workspace batch refuses the change', async () => {
    const { vault, active, pageId, baseline, view, put, configured } = await openReviewPage();
    const second = openSecondReviewPeer(active, pageId, baseline);
    put(control.id, control.name);
    const draft = view.getJSON();
    const revision = capturePageEditorRevision(view, pageId)!;
    const beforeFile = vault.text(vault.paths()[0]!);
    const result = commitPageEditorRevision(view, revision, configured(), {
      type: 'configure',
      control: { ...control, type: 'invalid' as 'text' },
    });

    expect(result.ok).toBe(false);
    expect(view.getJSON()).toEqual(draft);
    expect(second.getJSON()).toEqual(draft);
    expect(active.getState().docs[pageId]).toEqual(baseline);
    expect(active.getState().pages[pageId]!.controls).toEqual([]);
    expect(await active.flush()).toBe(true);
    expect(vault.text(vault.paths()[0]!)).toBe(beforeFile);
  });

  it('does not persist a second pending marker when configuring one control', async () => {
    const { vault, active, pageId, view, put, configured } = await openReviewPage();
    put('unrelated', 'Do not keep draft');
    put(control.id, control.name);
    const revision = capturePageEditorRevision(view, pageId)!;
    const result = commitPageEditorRevision(view, revision, configured(), { type: 'configure', control });
    expect(result.ok).toBe(true);
    expect(view.getJSON()).toMatchObject({
      content: expect.arrayContaining([
        expect.objectContaining({ content: expect.arrayContaining([
          expect.objectContaining({ attrs: expect.objectContaining({ controlId: 'unrelated', provisional: true }) }),
        ]) }),
      ]),
    });
    expect(JSON.stringify(active.getState().docs[pageId])).not.toContain('unrelated');
    expect(await active.flush()).toBe(true);
    expect(vault.text(vault.paths()[0]!)).not.toContain('Do not keep draft');
  });

  it('cancels one provisional marker without persisting or dropping another', async () => {
    const { vault, active, pageId, view, put, cancelled } = await openReviewPage();
    put('unrelated', 'Do not keep draft');
    put(control.id, control.name);
    const draft = view.getJSON();
    const beforeFile = vault.text(vault.paths()[0]!);
    const revision = capturePageEditorRevision(view, pageId)!;
    const result = commitPageEditorRevision(view, revision, cancelled(control.id), null);

    expect(result.ok).toBe(true);
    expect(view.getJSON()).not.toEqual(draft);
    expect(JSON.stringify(view.getJSON())).toContain('unrelated');
    expect(await active.flush()).toBe(true);
    expect(vault.text(vault.paths()[0]!)).toBe(beforeFile);
  });

  it('allows prose saves after undo restores a canceled provisional marker', async () => {
    const { vault, active, pageId, baseline, coordinator, view, put, cancelled } = await openReviewPage();
    put(control.id, control.name);
    const revision = capturePageEditorRevision(view, pageId)!;
    expect(commitPageEditorRevision(view, revision, cancelled(control.id), null).ok).toBe(true);
    expect(active.getState().docs[pageId]).toEqual(baseline);
    view.commands.undo();
    view.commands.insertContentAt(1, 'later ');
    expect(coordinator.commit()).toBe(true);
    expect(JSON.stringify(active.getState().docs[pageId])).toContain('later ');
    expect(JSON.stringify(active.getState().docs[pageId])).not.toContain('namedControl');
    expect(await active.flush()).toBe(true);
    expect(vault.text(vault.paths()[0]!)).not.toContain('data-morrow-control=');
  });
});

describe('named control review post-acceptance regressions', () => {
  it('rejects a stale format-only batch and preserves the newer bounds and editor draft', async () => {
    const { active, pageId, view, put } = await openReviewPage();
    const before: NamedControlDef = {
      id: 'amount',
      name: 'Amount',
      type: 'number',
      value: 12,
      defaultValue: 10,
      format: { min: 0, max: 50, step: 1 },
    };
    const configured = active.execute({
      type: 'page.control.configure',
      id: pageId,
      control: before,
      now: 3,
    });
    expect(configured.ok).toBe(true);
    put(before.id, before.name);
    view.commands.insertContentAt(1, 'local draft ');
    const localDraft = view.getJSON();
    const revision = capturePageEditorRevision(view, pageId)!;
    let position: number | null = null;
    view.state.doc.descendants((node, pos) => {
      if (node.type.name === 'namedControl' && node.attrs.controlId === before.id) position = pos;
    });
    if (position === null) throw new Error('Missing amount marker');
    const marker = view.state.doc.nodeAt(position)!;
    const transaction = view.state.tr.setNodeMarkup(position, undefined, {
      ...marker.attrs,
      label: 'Budget',
      provisional: false,
    });

    const result = commitPageEditorRevision(
      view,
      revision,
      transaction,
      {
        type: 'configure',
        control: { ...before, name: 'Budget', format: { min: 0, max: 40, step: 1 } },
      },
      (ownedTransaction) => {
        const remoteFormat = active.execute({
          type: 'page.control.configure',
          id: pageId,
          control: { ...before, format: { min: 0, max: 45, step: 1 } },
          now: 4,
        });
        expect(remoteFormat.ok).toBe(true);
        view.view.dispatch(ownedTransaction);
      },
    );

    expect(result.ok).toBe(false);
    expect(active.getState().pages[pageId]!.controls).toEqual([
      { ...before, format: { min: 0, max: 45, step: 1 } },
    ]);
    expect(view.getJSON()).toEqual(localDraft);
    expect(view.getJSON()).toMatchObject({
      content: expect.arrayContaining([
        expect.objectContaining({
          content: expect.arrayContaining([
            expect.objectContaining({ attrs: expect.objectContaining({ controlId: before.id, label: 'Amount' }) }),
          ]),
        }),
      ]),
    });
  });

  it('keeps an accepted batch when a later public session listener throws', async () => {
    const { vault, active, pageId, baseline, view, put, configured } = await openReviewPage();
    const second = openSecondReviewPeer(active, pageId, baseline);
    put(control.id, control.name);
    const revision = capturePageEditorRevision(view, pageId)!;
    const acceptedEditorDoc = configured().doc.toJSON();
    const beforeFile = vault.text(vault.paths()[0]!);
    const unsubscribe = active.subscribe(() => {
      throw new Error('injected listener failure after batch acceptance');
    });

    let result: ReturnType<typeof commitPageEditorRevision>;
    try {
      result = commitPageEditorRevision(view, revision, configured(), { type: 'configure', control });
    } finally {
      unsubscribe();
    }

    expect(result!.ok).toBe(true);
    expect(view.getJSON()).toEqual(acceptedEditorDoc);
    expect(second.getJSON()).toEqual(acceptedEditorDoc);
    expect(active.getState().pages[pageId]!.controls).toEqual([control]);
    expect(active.getState().docs[pageId]).not.toEqual(baseline);
    expect(await active.flush()).toBe(true);
    expect(vault.text(vault.paths()[0]!)).not.toBe(beforeFile);
  });

  it('accepts a format-bearing configureMany batch after a later listener throws', async () => {
    const { vault, active, pageId, view, put } = await openReviewPage();
    const controls: NamedControlDef[] = [
      {
        id: 'amount',
        name: 'Amount',
        type: 'number',
        value: 12.5,
        defaultValue: null,
        format: { min: 0, max: 50, step: 0.5 },
      },
      {
        id: 'range',
        name: 'Range',
        type: 'slider',
        value: 2.5,
        defaultValue: null,
        format: { min: 0, max: 10, step: 0.5 },
      },
    ];
    for (const item of controls) put(item.id, item.name);
    const revision = capturePageEditorRevision(view, pageId)!;
    let transaction = view.state.tr;
    for (const item of controls) {
      let position: number | null = null;
      view.state.doc.descendants((node, pos) => {
        if (node.type.name === 'namedControl' && node.attrs.controlId === item.id) position = pos;
      });
      if (position === null) throw new Error(`Missing marker ${item.id}`);
      const marker = view.state.doc.nodeAt(position)!;
      transaction = transaction.setNodeMarkup(position, undefined, {
        ...marker.attrs,
        label: item.name,
        provisional: false,
      });
    }
    const acceptedEditorDoc = transaction.doc.toJSON();
    const unsubscribe = active.subscribe(() => {
      throw new Error('injected listener failure after format-bearing batch acceptance');
    });

    let result: ReturnType<typeof commitPageEditorRevision>;
    try {
      result = commitPageEditorRevision(view, revision, transaction, {
        type: 'configureMany',
        controls,
      });
    } finally {
      unsubscribe();
    }

    expect(result!.ok).toBe(true);
    expect(view.getJSON()).toEqual(acceptedEditorDoc);
    expect(active.getState().pages[pageId]!.controls).toEqual(controls);
    expect(await active.flush()).toBe(true);
    expect(vault.text(vault.paths()[0]!)).toContain('step: 0.5');
  });

  it('keeps a captured revision current after only the control current value changes', async () => {
    const { active, pageId, view, put } = await openReviewPage();
    const before: NamedControlDef = {
      id: 'amount',
      name: 'Amount',
      type: 'number',
      value: 12,
      defaultValue: 10,
      format: { min: 0, max: 50, step: 0.5 },
    };
    const configured = active.execute({
      type: 'page.control.configure',
      id: pageId,
      control: before,
      now: 3,
    });
    expect(configured.ok).toBe(true);
    put(before.id, before.name);
    const revision = capturePageEditorRevision(view, pageId)!;
    const updatedValue = active.execute({
      type: 'page.control.setValue',
      id: pageId,
      controlId: before.id,
      value: 12.5,
      now: 4,
    });
    expect(updatedValue.ok).toBe(true);
    expect(isPageEditorRevisionCurrent(view, revision)).toBe(true);

    let position: number | null = null;
    view.state.doc.descendants((node, pos) => {
      if (node.type.name === 'namedControl' && node.attrs.controlId === before.id) position = pos;
    });
    if (position === null) throw new Error('Missing amount marker');
    const marker = view.state.doc.nodeAt(position)!;
    const after = { ...before, name: 'Budget', value: 12.5 };
    const transaction = view.state.tr.setNodeMarkup(position, undefined, {
      ...marker.attrs,
      label: after.name,
      provisional: false,
    });
    const result = commitPageEditorRevision(view, revision, transaction, { type: 'configure', control: after });

    expect(result.ok).toBe(true);
    expect(active.getState().pages[pageId]!.controls).toEqual([after]);
  });

  it('allows a revision after its own autosave acknowledges the same provisional editor document', async () => {
    const { vault, active, pageId, baseline, view, coordinator, configured } = await openReviewPage();
    view.commands.insertContentAt(1, '/tex');
    expect(coordinator.commit()).toBe(true);
    expect(await active.flush()).toBe(true);
    expect(vault.text(vault.paths()[0]!)).toBe('/texbefore\n');

    const marker = view.schema.nodes.namedControl!.create({
      controlId: control.id,
      pageId,
      label: control.name,
      provisional: true,
    });
    view.view.dispatch(view.state.tr.replaceWith(1, 5, marker));
    const revision = capturePageEditorRevision(view, pageId)!;
    const expectedEditorDoc = configured().doc.toJSON();

    expect(coordinator.commit()).toBe(true);
    expect(await active.flush()).toBe(true);
    expect(vault.text(vault.paths()[0]!)).toBe('before\n');
    expect(active.getState().docs[pageId]).toEqual(baseline);

    const result = commitPageEditorRevision(view, revision, configured(), { type: 'configure', control });
    expect(result.ok).toBe(true);
    expect(view.getJSON()).toEqual(expectedEditorDoc);
    expect(active.getState().pages[pageId]!.controls).toEqual([control]);
  });

  it('preserves Markdown body bytes for control-only commits but writes a legitimate body edit', async () => {
    const { vault, active, pageId, view, path } = await openBodyReviewPage();
    const expectedBody = readPageText(BODY_PRESERVATION_FIXTURE).body;
    expect(readPageText(vault.text(path)!).body).toBe(expectedBody);
    const before = active.getState().pages[pageId]!.controls?.find((item) => item.id === 'choice');
    if (!before) throw new Error('The synthetic control did not load.');
    const revision = capturePageEditorRevision(view, pageId);
    if (!revision) throw new Error('Could not capture the editor revision.');
    const position = markerPosition(view, before.id);
    const marker = view.state.doc.nodeAt(position)!;
    const metadataOnly = view.state.tr.setNodeMarkup(position, undefined, {
      ...marker.attrs,
      pageId,
      provisional: false,
    });
    const updatedDefault = { ...before, defaultValue: 'later-id' };
    const unsubscribe = active.subscribe(() => {
      throw new Error('injected listener failure after metadata-only commit acceptance');
    });
    let saved: ReturnType<typeof commitPageEditorRevision>;
    try {
      saved = commitPageEditorRevision(view, revision, metadataOnly, {
        type: 'configure',
        control: updatedDefault,
        includeValue: true,
      });
    } finally {
      unsubscribe();
    }
    expect(saved.ok).toBe(true);
    expect(await active.flush()).toBe(true);
    expect(readPageText(vault.text(path)!).body).toBe(expectedBody);
    expect(vault.text(path)).toContain('defaultValue: later-id');

    disposeCoordinator?.();
    disposeCoordinator = null;
    editor?.destroy();
    editor = null;
    await active.close();
    session = null;
    const reopened = await openVault(vault);
    const reopenedPage = reopened.getState().pages[pageId]!;
    expect(reopenedPage.controls?.find((item) => item.id === before.id)?.defaultValue).toBe('later-id');
    expect(readPageText(vault.text(path)!).body).toBe(expectedBody);

    const reopenedDoc = reopened.getState().docs[pageId]!;
    const coordinator = registerPageEditorCoordinator(reopened, pageId, reopenedDoc, true, () => {});
    disposeCoordinator = () => coordinator.dispose();
    const reopenedEditor = new Editor({
      element: document.createElement('div'),
      extensions: [StarterKit, TestControl, coordinator.extension],
      content: reopenedDoc,
      onUpdate: coordinator.handleUpdate,
    });
    editor = reopenedEditor;
    coordinator.attach(reopenedEditor);
    coordinator.ready();
    const contentRevision = capturePageEditorRevision(reopenedEditor, pageId);
    if (!contentRevision) throw new Error('Could not capture the reopened editor revision.');
    let changed = reopenedEditor.state.tr.insertText('Edited ', 1);
    let changedPosition: number | null = null;
    changed.doc.descendants((node, pos) => {
      if (node.type.name === 'namedControl' && node.attrs.controlId === before.id) changedPosition = pos;
    });
    if (changedPosition === null) throw new Error('The control marker disappeared from the body draft.');
    const changedMarker = changed.doc.nodeAt(changedPosition)!;
    changed = changed.setNodeMarkup(changedPosition, undefined, {
      ...changedMarker.attrs,
      pageId,
      label: 'Choice revised',
      provisional: false,
    });
    const changedControl = { ...updatedDefault, name: 'Choice revised' };
    const bodySave = commitPageEditorRevision(reopenedEditor, contentRevision, changed, {
      type: 'configure',
      control: changedControl,
    });
    expect(bodySave.ok).toBe(true);
    expect(await reopened.flush()).toBe(true);
    const changedBody = readPageText(vault.text(path)!).body;
    expect(changedBody).not.toBe(expectedBody);
    expect(changedBody).toContain('Edited Prefix');
    expect(changedBody).toContain('Suffix');
  });
});
