import type { Editor } from '@tiptap/core';
import { isMac } from '../platform/desktop';
import { stepProperties } from '../workspace';
import { hasNamedControlHistory, stepNamedControlHistory } from './namedControlHistory';

// open editors register here so exports and shutdown can save the latest keystrokes first
const pending = new Set<() => void>();
const undoEditors = new WeakMap<HTMLElement, Editor>();
let focused: Editor | null = null;

export function registerCommit(commit: () => void): () => void {
  pending.add(commit);
  return () => pending.delete(commit);
}

export function commitEditors(): void {
  for (const commit of pending) commit();
}

export function setFocusedEditor(editor: Editor | null): void {
  focused = editor;
  if (editor) undoEditors.set(editor.view.dom, editor);
}

/** Keeps page editors addressable by the DOM surface that raised an Undo/Redo event. */
export function registerUndoEditor(editor: Editor): () => void {
  const root = editor.view.dom;
  undoEditors.set(root, editor);
  return () => {
    if (undoEditors.get(root) === editor) undoEditors.delete(root);
    if (focused === editor) focused = null;
  };
}

export function focusedEditor(): Editor | null {
  return focused && !focused.isDestroyed ? focused : null;
}

// routes native menu undo and redo to the editor, or to a plain text field
export function undoRedo(direction: 'undo' | 'redo', eventTarget: EventTarget | null = document.activeElement): void {
  const active = eventTarget;
  if (
    active instanceof HTMLElement &&
    active.closest('.named-control-value, .named-control-history')
  ) {
    stepProperties(direction);
    return;
  }
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    document.execCommand(direction);
    return;
  }
  // a canvas shown inside a page keeps its own history, the menu sends it the same keys
  const canvas = active instanceof HTMLElement ? active.closest('.canvas-view') : null;
  if (canvas) {
    canvas.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'z',
        shiftKey: direction === 'redo',
        bubbles: true,
        ...(isMac ? { metaKey: true } : { ctrlKey: true }),
      }),
    );
    return;
  }
  const targetEditor = editorForTarget(active);
  if (targetEditor) {
    if (stepNamedControlHistory(targetEditor, direction)) return;
    if (direction === 'undo') targetEditor.commands.undo();
    else targetEditor.commands.redo();
    return;
  }
  // anywhere else, such as a property's menu, it steps back through property changes
  stepProperties(direction);
}

// true when ctrl+z belongs to whatever has focus, text being typed, the page editor or a canvas
export function ownsUndo(target: EventTarget | null, direction?: 'undo' | 'redo'): boolean {
  if (
    target instanceof HTMLElement &&
    target.closest('.named-control-value, .named-control-history')
  ) return false;
  if (target instanceof HTMLInputElement && !['checkbox', 'radio', 'button'].includes(target.type)) return true;
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLElement && target.closest('.canvas-view')) return true;
  const targetEditor = editorForTarget(target);
  if (direction && targetEditor && hasNamedControlHistory(targetEditor, direction)) return false;
  if (target instanceof HTMLInputElement) return false;
  return (
    target instanceof HTMLElement && target.isContentEditable
  );
}

function editorForTarget(target: EventTarget | null): Editor | null {
  let element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  while (element) {
    const editor = undoEditors.get(element as HTMLElement);
    if (editor && !editor.isDestroyed) return editor;
    element = element.parentElement;
  }
  return null;
}
