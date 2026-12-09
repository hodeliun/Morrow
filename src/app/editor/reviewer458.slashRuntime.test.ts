// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { Editor, Node } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { setSession } from '../workspace';
import { namedControlEligible, SlashCommand } from './SlashCommand';
import { registerPageEditorCoordinator } from './pageEditorCoordination';

type CapturedUpdate = { query: string; loading: boolean; items: Array<{ id: string }> };
const captured = vi.hoisted(() => ({ updates: [] as CapturedUpdate[] }));

vi.mock('./SuggestionMenu', () => ({
  renderSuggestion: () => () => ({
    onStart() {},
    onUpdate(props: CapturedUpdate) {
      captured.updates.push(props);
    },
  }),
}));

const marker = Node.create({
  name: 'namedControl',
  inline: true,
  group: 'inline',
  atom: true,
  renderHTML: () => ['span'],
});

async function openSession(): Promise<WorkspaceSession> {
  const opened = await WorkspaceSession.open(new VaultRepository(new MemoryVault(), () => 'generated'), {
    delayMs: 0,
  });
  if (!opened.ok) throw new Error(opened.error);
  return opened.value;
}

async function setupEditor(id: string) {
  const session = await openSession();
  setSession(session);
  const created = session.execute({ type: 'page.create', id, title: 'Note', parentId: null, now: 1 });
  if (!created.ok) throw new Error(created.error);
  const doc = session.getState().docs[id]!;
  const coordinator = registerPageEditorCoordinator(session, id, doc, true, () => {});
  const editor = new Editor({
    element: document.body.appendChild(document.createElement('div')),
    content: doc,
    extensions: [
      StarterKit,
      marker,
      coordinator.extension,
      SlashCommand.configure({ hostPageId: id, createChild: () => null }),
    ],
    onUpdate: coordinator.handleUpdate,
  });
  coordinator.attach(editor);
  coordinator.ready();
  return {
    session,
    editor,
    coordinator,
    async close() {
      coordinator.dispose();
      editor.destroy();
      await session.close();
    },
  };
}

async function settledMenu(query: string): Promise<CapturedUpdate> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const update = captured.updates.findLast((item) => item.query === query);
    if (update && !update.loading) return update;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`The slash menu did not settle for query: ${query}`);
}

function containsControl(editor: Editor): boolean {
  let found = false;
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'namedControl') found = true;
  });
  return found;
}

function executeMenuItem(update: CapturedUpdate, item: { id: string }): void {
  (update as unknown as { command: (selected: never) => void }).command(item as never);
}

it('offers and executes named-control insertion after the coordinated draft catches up', async () => {
  captured.updates.length = 0;
  const harness = await setupEditor('normal');
  const { editor } = harness;
  try {
    editor.view.focus();
    expect(namedControlEligible(editor, 'normal')).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText('/'));
    const first = await settledMenu('');
    expect(first.items.some(({ id }) => id === 'namedControl')).toBe(true);

    editor.view.dispatch(editor.state.tr.insertText('text control'));
    const typed = await settledMenu('text control');
    const item = typed.items.find(({ id }) => id === 'namedControl');
    expect(item).toBeDefined();
    if (!item) throw new Error('The eligible named-control menu item is missing.');

    executeMenuItem(typed, item);
    expect(containsControl(editor)).toBe(true);
  } finally {
    await harness.close();
  }
});

it('rejects a menu item retained across an active-workspace switch', async () => {
  captured.updates.length = 0;
  const harness = await setupEditor('old-note');
  const next = await openSession();
  const { editor } = harness;
  try {
    editor.view.focus();
    editor.view.dispatch(editor.state.tr.insertText('/'));
    editor.view.dispatch(editor.state.tr.insertText('text control'));
    const typed = await settledMenu('text control');
    const item = typed.items.find(({ id }) => id === 'namedControl');
    expect(item).toBeDefined();
    if (!item) throw new Error('The eligible named-control menu item is missing.');

    const before = editor.getJSON();
    setSession(next);
    expect(namedControlEligible(editor, 'old-note')).toBe(false);
    executeMenuItem(typed, item);

    expect(editor.getJSON()).toEqual(before);
    expect(containsControl(editor)).toBe(false);
  } finally {
    await harness.close();
    await next.close();
  }
});

it('drops an obsolete async menu result when the query changes before resolution', async () => {
  captured.updates.length = 0;
  const harness = await setupEditor('fast-query');
  const { editor } = harness;
  try {
    editor.view.focus();
    editor.view.dispatch(editor.state.tr.insertText('/'));
    editor.view.dispatch(editor.state.tr.insertText('text control'));

    const typed = await settledMenu('text control');
    expect(typed.items.some(({ id }) => id === 'namedControl')).toBe(true);
    expect(captured.updates.filter((item) => item.query === '').every((item) => item.loading)).toBe(true);
  } finally {
    await harness.close();
  }
});
