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

describe('independent #457 replays', () => {
  async function setupPair() {
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const s = activeSession = opened.value;
    setSession(s);
    clearPropertyHistory();
    const id = 'review-page';
    const A: NamedControlDef = { ...control, id: 'a', name: 'Alpha' };
    const B: NamedControlDef = { ...control, id: 'b', name: 'Bravo', value: 'B value' };
    const body: DocNode = { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'before ' },
      { type: 'namedControl', attrs: { controlId: A.id, pageId: id, label: A.name, provisional: false } },
      { type: 'text', text: ' between ' },
      { type: 'namedControl', attrs: { controlId: B.id, pageId: id, label: B.name, provisional: false } },
      { type: 'text', text: ' after' },
    ] }] };
    const setup = s.executeAll([
      { type: 'page.create', id, parentId: null, title: 'Review', now: 1 },
      { type: 'page.control.configure', id, control: A, now: 2 },
      { type: 'page.control.configure', id, control: B, now: 2 },
      { type: 'page.setDoc', id, doc: body, now: 2 },
    ]);
    if (!setup.ok) throw new Error(setup.error);
    function pair() {
      const c = registerPageEditorCoordinator(s, id, body, true, () => {});
      const e = new Editor({ element: document.createElement('div'), extensions: [StarterKit, TestControl, c.extension], content: body, onUpdate: c.handleUpdate });
      c.attach(e); c.ready();
      return [e, c] as const;
    }
    const [e, c] = pair();
    const [p, pc] = pair();
    editor = e; coordinator = c; peerEditor = p; peerCoordinator = pc;
    function pos(key: string) {
      let found = -1;
      e.state.doc.descendants((n, at) => { if (n.type.name === 'namedControl' && n.attrs.controlId === key) found = at; });
      return found;
    }
    function ids() { return s.getState().pages[id]!.controls?.map((x) => x.id).sort(); }
    function step(direction: 'undo' | 'redo') {
      if (stepNamedControlHistory(e, direction)) return true;
      return direction === 'undo' ? e.commands.undo() : e.commands.redo();
    }
    function remove(from = 'a', to = from) {
      e.view.dispatch(e.state.tr.delete(pos(from), pos(to) + 1));
    }
    return { e, c, p, s, id, ids, step, remove, pos, vault };
  }

  it('removes and restores a range containing two controls and selected prose', async () => {
    const { e, p, s, id, ids, step, remove, pos, vault } = await setupPair();
    remove('a', 'b');
    expect(ids()).toEqual([]);
    expect(e.getText()).not.toContain('between');
    expect(p.getJSON()).toEqual(e.getJSON());
    expect(step('undo')).toBe(true);
    expect(ids()).toEqual(['a', 'b']);
    expect(pos('a')).toBeGreaterThan(0);
    expect(pos('b')).toBeGreaterThan(0);
    expect(e.getText()).toContain('between');
    expect(p.getJSON()).toEqual(e.getJSON());
    expect(step('redo')).toBe(true);
    expect(ids()).toEqual([]);
    expect(pos('a')).toBe(-1);
    expect(pos('b')).toBe(-1);
    expect(e.getText()).not.toContain('between');
    expect(p.getJSON()).toEqual(e.getJSON());
    await s.flush();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    expect(opened.value.getState().pages[id]!.controls ?? []).toEqual([]);
    expect(JSON.stringify(opened.value.getState().docs[id])).not.toContain('namedControl');
    await opened.value.close();
  });

  it('steps older typing between undoing removal and redoing removal', async () => {
    const { e, p, ids, step, remove, pos } = await setupPair();
    e.view.dispatch(e.state.tr.insertText('typed ', 1));
    remove();
    expect(ids()).toEqual(['b']);
    expect(step('undo')).toBe(true);
    expect(ids()).toEqual(['a', 'b']);
    expect(pos('a')).toBeGreaterThan(0);
    expect(step('undo')).toBe(true);
    expect(e.getText()).not.toContain('typed');
    expect(step('redo')).toBe(true);
    expect(e.getText()).toContain('typed');
    expect(ids()).toEqual(['a', 'b']);
    expect(step('redo')).toBe(true);
    expect(ids()).toEqual(['b']);
    expect(pos('a')).toBe(-1);
    expect(p.getJSON()).toEqual(e.getJSON());
  });

  it('does not confuse a fresh prose branch with the discarded removal redo at identical depth', async () => {
    const { e, p, ids, step, remove, pos } = await setupPair();
    remove();
    expect(step('undo')).toBe(true);
    expect(ids()).toEqual(['a', 'b']);
    e.view.dispatch(e.state.tr.insertText('fresh ', 1));
    expect(e.getText()).toContain('fresh');
    expect(step('undo')).toBe(true);
    expect(e.getText()).not.toContain('fresh');
    expect(step('redo')).toBe(true);
    expect(e.getText()).toContain('fresh');
    expect(ids()).toEqual(['a', 'b']);
    expect(pos('a')).toBeGreaterThan(0);
    expect(p.getJSON()).toEqual(e.getJSON());
  });

  it('does not consume value Undo if the batch is temporarily refused', async () => {
    const { s, id } = await setupPair();
    expect(run({ type: 'page.control.setValue', id, controlId: 'a', value: null, now: 3 }).ok).toBe(true);
    const currentValue = () => s.getState().pages[id]!.controls?.find((x) => x.id === 'a')?.value;
    const executeAll = s.executeAll;
    s.executeAll = () => ({ ok: false, error: 'rejected for test' });
    try {
      expect(stepProperties('undo')).toBe(true);
      expect(currentValue()).toBeNull();
    } finally {
      s.executeAll = executeAll;
    }
    expect(stepProperties('undo')).toBe(true);
    expect(currentValue()).toBe('Initial');
    expect(stepProperties('redo')).toBe(true);
    expect(currentValue()).toBeNull();
  });

  it('can retry rejected marker deletion and rejected marker restoration without phantom steps', async () => {
    const { e, p, s, ids, step, remove, pos } = await setupPair();
    const executeAll = s.executeAll;
    const reject = () => ({ ok: false as const, error: 'rejected for test' });
    s.executeAll = reject;
    try {
      remove();
      expect(ids()).toEqual(['a', 'b']);
      expect(pos('a')).toBeGreaterThan(0);
      expect(p.getJSON()).toEqual(e.getJSON());
      expect(step('undo')).toBe(false);
    } finally {
      s.executeAll = executeAll;
    }
    remove();
    expect(ids()).toEqual(['b']);
    s.executeAll = reject;
    try {
      expect(step('undo')).toBe(true);
      expect(ids()).toEqual(['b']);
      expect(pos('a')).toBe(-1);
      expect(p.getJSON()).toEqual(e.getJSON());
    } finally {
      s.executeAll = executeAll;
    }
    expect(step('undo')).toBe(true);
    expect(ids()).toEqual(['a', 'b']);
    expect(step('undo')).toBe(false);
    expect(step('redo')).toBe(true);
    expect(ids()).toEqual(['b']);
    expect(step('redo')).toBe(false);
  });

  it('retains one marker history event when a listener throws after deletion is accepted', async () => {
    const { e, p, s, ids, step, remove } = await setupPair();
    const unsubscribe = s.subscribe(() => { throw new Error('listener failed after accepting deletion'); });
    try { remove(); } finally { unsubscribe(); }
    expect(ids()).toEqual(['b']);
    expect(p.getJSON()).toEqual(e.getJSON());
    expect(step('undo')).toBe(true);
    expect(ids()).toEqual(['a', 'b']);
    expect(step('undo')).toBe(false);
    expect(step('redo')).toBe(true);
    expect(ids()).toEqual(['b']);
    expect(step('redo')).toBe(false);
  });

  it('retains one opposite value step after a listener throws after accepting Undo', async () => {
    const { s, id } = await setupPair();
    const currentValue = () => s.getState().pages[id]!.controls?.find((x) => x.id === 'a')?.value;
    expect(run({ type: 'page.control.setValue', id, controlId: 'a', value: null, now: 3 }).ok).toBe(true);
    const unsubscribe = s.subscribe(() => { throw new Error('listener failed after accepting Undo'); });
    let threw = false;
    try { stepProperties('undo'); } catch { threw = true; } finally { unsubscribe(); }
    expect(currentValue()).toBe('Initial');
    expect({ threw, redo: stepProperties('redo'), value: currentValue() }).toEqual({ threw: false, redo: true, value: null });
    expect(stepProperties('redo')).toBe(false);
  });

});
