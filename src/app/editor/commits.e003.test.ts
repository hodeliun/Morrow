// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { ownsUndo, registerUndoEditor, setFocusedEditor, undoRedo } from './commits';

const historyMocks = vi.hoisted(() => ({
  hasNamedControlHistory: vi.fn(),
  stepNamedControlHistory: vi.fn(),
}));

vi.mock('./namedControlHistory', () => historyMocks);

const editors: Editor[] = [];

function makeEditor(text: string): Editor {
  const element = document.createElement('div');
  document.body.append(element);
  const editor = new Editor({
    element,
    extensions: [StarterKit],
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
  });
  editors.push(editor);
  return editor;
}

afterEach(() => {
  setFocusedEditor(null);
  for (const editor of editors.splice(0)) editor.destroy();
  document.body.innerHTML = '';
  historyMocks.hasNamedControlHistory.mockReset();
  historyMocks.stepNamedControlHistory.mockReset();
});

describe('Undo/Redo event ownership', () => {
  it('routes an Undo event to its source editor when another editor has the current focus', () => {
    const source = makeEditor('Source');
    const focused = makeEditor('Focused');
    source.commands.insertContent(' A');
    focused.commands.insertContent(' B');
    const focusedAfterEdit = focused.state.doc.textContent;

    setFocusedEditor(source);
    setFocusedEditor(focused);
    focused.view.focus();
    expect(document.activeElement).toBe(focused.view.dom);

    // The extra argument models the target passed by the window capture listener.
    Reflect.apply(undoRedo, null, ['undo', source.view.dom]);

    expect(source.state.doc.textContent).toBe('Source');
    expect(focused.state.doc.textContent).toBe(focusedAfterEdit);
  });

  it('checks and steps named-control history on the event source instead of the recent editor', () => {
    const source = makeEditor('Source');
    const recent = makeEditor('Recent');
    setFocusedEditor(source);
    setFocusedEditor(recent);
    recent.view.focus();
    historyMocks.hasNamedControlHistory.mockImplementation(
      (editor: Editor) => editor === source || editor === recent,
    );
    historyMocks.stepNamedControlHistory.mockReturnValue(true);

    expect(ownsUndo(source.view.dom, 'undo')).toBe(false);
    Reflect.apply(undoRedo, null, ['undo', source.view.dom]);

    expect(historyMocks.stepNamedControlHistory).toHaveBeenCalledWith(source, 'undo');
    expect(historyMocks.stepNamedControlHistory).not.toHaveBeenCalledWith(recent, 'undo');
  });

  it('keeps common text inputs native and routes one synthetic Undo into a canvas', () => {
    const input = document.createElement('input');
    const namedControlInput = document.createElement('input');
    namedControlInput.className = 'named-control-value';
    const canvas = document.createElement('div');
    canvas.className = 'canvas-view';
    document.body.append(input, namedControlInput, canvas);
    expect(ownsUndo(input, 'undo')).toBe(true);
    expect(ownsUndo(namedControlInput, 'undo')).toBe(false);

    let inputIntercepts = 0;
    let canvasIntercepts = 0;
    let canvasEvents = 0;
    const routeGlobalUndo = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLElement && event.target.closest('.canvas-view')) canvasEvents++;
      if (!ownsUndo(event.target, 'undo')) {
        if (event.target === input) inputIntercepts++;
        if (event.target === canvas) canvasIntercepts++;
        undoRedo('undo', event.target);
      }
    };
    window.addEventListener('keydown', routeGlobalUndo, true);
    try {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
      undoRedo('undo', canvas);
    } finally {
      window.removeEventListener('keydown', routeGlobalUndo, true);
    }

    expect(inputIntercepts).toBe(0);
    expect(canvasIntercepts).toBe(0);
    expect(canvasEvents).toBe(1);
  });

  it('routes a nested editor before its containing page editor', () => {
    const page = makeEditor('Page');
    const nested = makeEditor('Synced block');
    page.view.dom.append(nested.view.dom);
    const unregisterNested = registerUndoEditor(nested);
    page.commands.insertContent(' edited');
    nested.commands.insertContent(' edited');
    const pageAfterEdit = page.state.doc.textContent;
    setFocusedEditor(page);
    page.view.focus();

    try {
      undoRedo('undo', nested.view.dom);
    } finally {
      unregisterNested();
    }

    expect(page.state.doc.textContent).toBe(pageAfterEdit);
    expect(nested.state.doc.textContent).toBe('Synced block');
  });
});
