// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { ownsUndo, registerUndoEditor, undoRedo } from './commits';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { registerPageEditorCoordinator } from './pageEditorCoordination';
import { BLOCK_ITEMS, namedControlEligible, slashItems } from './SlashCommand';
import { setSession } from '../workspace';

const history = vi.hoisted(() => ({ hasNamedControlHistory: vi.fn(), stepNamedControlHistory: vi.fn() }));
vi.mock('./namedControlHistory', () => history);
const open = async () => {
  const result = await WorkspaceSession.open(new VaultRepository(new MemoryVault(), () => 'generated'), { delayMs: 0 });
  if (!result.ok) throw Error(result.error);
  return result.value;
};

it.each(['undo', 'redo'] as const)('keeps an embedded canvas and its native text input independent for %s', (direction) => {
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new Editor({element: host, extensions: [StarterKit]});
  const unregister = registerUndoEditor(editor);
  history.hasNamedControlHistory.mockImplementation((candidate, dir) => candidate === editor && dir === direction);
  const figure = editor.view.dom.appendChild(document.createElement('figure'));
  figure.contentEditable = 'false';
  const canvas = figure.appendChild(document.createElement('div'));
  canvas.tabIndex = 0;
  canvas.className = 'canvas-view';
  const textarea = canvas.appendChild(document.createElement('textarea'));
  let windowCaptures = 0;
  let canvasHandler = 0;
  canvas.addEventListener('keydown', () => canvasHandler++);
  const route = (event: KeyboardEvent) => {
    windowCaptures++;
    if (windowCaptures > 3) { event.stopPropagation(); return; } // Bound the genuine redispatch loop.
    if (!ownsUndo(event.target, direction)) {
      event.preventDefault();
      event.stopPropagation();
      undoRedo(direction, event.target);
    }
  };
  window.addEventListener('keydown', route, true);
  try {
    canvas.dispatchEvent(new KeyboardEvent('keydown', {key:'z', bubbles:true, ctrlKey:true, shiftKey:direction==='redo'}));
    expect.soft(windowCaptures, 'keydown must not reenter global capture').toBe(1);
    expect.soft(canvasHandler, 'real key should reach the canvas handler once').toBe(1);
    expect.soft(ownsUndo(textarea, direction), 'typing surface must keep native ownership').toBe(true);
  } finally {
    window.removeEventListener('keydown', route, true);
    unregister();
    editor.destroy();
    host.remove();
  }
});
it('denies slash creation immediately after switching the active session while old editor is live', async () => {
  const old = await open();
  const next = await open();
  setSession(old);
  const id = 'same-note-id';
  const created = old.execute({type:'page.create', id, parentId:null, title:'Old note', now:1});
  if (!created.ok) throw Error(created.error);
  const doc = old.getState().docs[id]!;
  const coordinator = registerPageEditorCoordinator(old, id, doc, true, () => {});
  const editor = new Editor({ element: document.createElement('div'), extensions:[StarterKit, coordinator.extension], content:doc });
  coordinator.attach(editor);
  coordinator.ready();
  try {
    expect(namedControlEligible(editor,id)).toBe(true);
    setSession(next);
    expect(old.isClosed).toBe(false);
    expect(namedControlEligible(editor,id)).toBe(false);
    expect(slashItems('text control', namedControlEligible(editor,id)).some((item) => item.id === 'namedControl')).toBe(false);
    const item = BLOCK_ITEMS.find((candidate) => candidate.id === 'namedControl');
    if (!item) throw Error('text control slash item missing');
    const before = editor.getJSON();
    item.run(editor, {from: 1, to: 1}, {
      createChild: () => null,
      hostPageId: id,
      canCreateNamedControl: (candidate, pageId) => namedControlEligible(candidate, pageId),
    });
    expect(editor.getJSON()).toEqual(before);
  } finally {
    coordinator.dispose();
    editor.destroy();
    await old.close();
    await next.close();
  }
});
