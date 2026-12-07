import type { Editor } from '@tiptap/core';
import type { NamedControlDef, PageId } from '../../core/model';

export interface NamedControlHistoryChange {
  controlId: string;
  before: NamedControlDef | null;
  after: NamedControlDef | null;
}

type Recorder = (editor: Editor, pageId: PageId, changes: NamedControlHistoryChange[]) => void;
type RedoInvalidator = (editor: Editor) => void;

let recorder: Recorder | null = null;
let redoInvalidator: RedoInvalidator | null = null;

export function registerNamedControlHistoryRecorder(next: Recorder): void {
  recorder = next;
}

export function registerNamedControlHistoryRedoInvalidator(next: RedoInvalidator): void {
  redoInvalidator = next;
}

export function invalidateNamedControlHistoryRedo(editor: Editor): void {
  redoInvalidator?.(editor);
}

export function recordNamedControlHistoryChanges(
  editor: Editor,
  pageId: PageId,
  changes: NamedControlHistoryChange[],
): void {
  recorder?.(editor, pageId, changes);
}
