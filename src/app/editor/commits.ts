import type { Editor } from '@tiptap/core';
import { isMac } from '../platform/desktop';
import { stepProperties } from '../workspace';
import { hasNamedControlHistory, stepNamedControlHistory } from './namedControlHistory';

// open editors register here so exports and shutdown can save the latest keystrokes first
const pending = new Set<() => void>();
const undoEditors = new WeakMap<HTMLElement, Editor>();
const undoHistoryContexts = new WeakMap<HTMLElement, (direction: 'undo' | 'redo', target: EventTarget | null) => void>();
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

/** Routes shortcuts from an embedded grid or view to the history owner of that focused surface. */
export function registerUndoHistoryContext(
  root: HTMLElement,
  handler: (direction: 'undo' | 'redo', target: EventTarget | null) => void,
): () => void {
  undoHistoryContexts.set(root, handler);
  return () => {
    if (undoHistoryContexts.get(root) === handler) undoHistoryContexts.delete(root);
  };
}

export function focusedEditor(): Editor | null {
  return focused && !focused.isDestroyed ? focused : null;
}

// routes native menu undo and redo to the editor, or to a plain text field
export function undoRedo(direction: 'undo' | 'redo', eventTarget: EventTarget | null = document.activeElement): void {
  const active = eventTarget;
  const contextHandler = undoHistoryContextForTarget(active);
  if (
    active instanceof HTMLElement &&
    active.closest('.named-control-value, .named-control-history')
  ) {
    if (contextHandler) contextHandler(direction, active);
    else {
      const pageId = active.closest<HTMLElement>('[data-page-id]')?.dataset.pageId;
      if (pageId) stepProperties(direction, { kind: 'page', pageId });
    }
    return;
  }
  if (
    (active instanceof HTMLInputElement && !['checkbox', 'radio', 'button'].includes(active.type)) ||
    active instanceof HTMLTextAreaElement
  ) {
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
  if (active instanceof HTMLElement && active.isContentEditable) {
    const targetEditor = editorForTarget(active);
    if (targetEditor) {
      if (stepNamedControlHistory(targetEditor, direction)) return;
      if (direction === 'undo') targetEditor.commands.undo();
      else targetEditor.commands.redo();
    }
    return;
  }
  if (contextHandler) {
    contextHandler(direction, active);
    return;
  }
  const targetEditor = editorForTarget(active);
  if (targetEditor) {
    if (stepNamedControlHistory(targetEditor, direction)) return;
    if (direction === 'undo') targetEditor.commands.undo();
    else targetEditor.commands.redo();
    return;
  }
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
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  if (undoHistoryContextForTarget(target)) return false;
  return false;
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

function undoHistoryContextForTarget(
  target: EventTarget | null,
): ((direction: 'undo' | 'redo', target: EventTarget | null) => void) | null {
  let element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  while (element) {
    const handler = undoHistoryContexts.get(element as HTMLElement);
    if (handler) return handler;
    element = element.parentElement;
  }
  return null;
}
