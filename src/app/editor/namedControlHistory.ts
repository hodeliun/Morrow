import type { Editor } from '@tiptap/core';
import { redo, redoDepth, undo, undoDepth } from '@tiptap/pm/history';
import type { Transaction } from '@tiptap/pm/state';
import type { NamedControlDef, PageId } from '../../core/model';
import type { WorkspaceSession } from '../../storage/session';
import { getSession, getWorkspaceSessionGeneration } from '../workspace';
import {
  registerNamedControlHistoryRedoInvalidator,
  registerNamedControlHistoryRecorder,
} from './namedControlHistoryRegistry';
import {
  capturePageEditorRevision,
  commitPageEditorRevision,
} from './pageEditorCoordination';
import { toast } from '../ui';

interface ControlConfigurationChange {
  controlId: string;
  before: NamedControlDef | null;
  after: NamedControlDef | null;
}

interface ControlConfigurationStep {
  pageId: PageId;
  changes: ControlConfigurationChange[];
  session: WorkspaceSession;
  generation: number;
  location: string | null;
  undoDepthAfter: number;
  redoDepthAfter?: number;
}

interface EditorControlHistory {
  undo: ControlConfigurationStep[];
  redo: ControlConfigurationStep[];
}

const histories = new WeakMap<Editor, EditorControlHistory>();

export function recordNamedControlConfiguration(
  editor: Editor,
  pageId: PageId,
  controlId: string,
  before: NamedControlDef | null,
  after: NamedControlDef | null,
): void {
  recordNamedControlChanges(editor, pageId, [{ controlId, before, after }]);
}

export function recordNamedControlChanges(
  editor: Editor,
  pageId: PageId,
  changes: ControlConfigurationChange[],
): void {
  if (changes.length === 0) return;
  let session: WorkspaceSession;
  let generation: number;
  try {
    session = getSession();
    generation = getWorkspaceSessionGeneration();
  } catch {
    return;
  }
  const history = histories.get(editor) ?? { undo: [], redo: [] };
  history.undo.push({
    pageId,
    changes: changes.map((change) => ({
      controlId: change.controlId,
      before: change.before ? { ...change.before } : null,
      after: change.after ? { ...change.after } : null,
    })),
    session,
    generation,
    location: session.location,
    undoDepthAfter: undoDepth(editor.state),
  });
  history.redo = [];
  histories.set(editor, history);
}

registerNamedControlHistoryRecorder(recordNamedControlChanges);
registerNamedControlHistoryRedoInvalidator((editor) => {
  const history = histories.get(editor);
  if (history) history.redo = [];
});

export function hasNamedControlHistory(editor: Editor, direction: 'undo' | 'redo'): boolean {
  const history = histories.get(editor);
  const step = direction === 'undo' ? history?.undo.at(-1) : history?.redo.at(-1);
  if (!step || !sessionIsCurrent(step)) return false;
  return direction === 'undo'
    ? undoDepth(editor.state) === step.undoDepthAfter
    : redoDepth(editor.state) === step.redoDepthAfter;
}

/** Steps the editor marker and page definition as one user-visible undo/redo. */
export function stepNamedControlHistory(editor: Editor, direction: 'undo' | 'redo'): boolean {
  if (!hasNamedControlHistory(editor, direction)) return false;
  const history = histories.get(editor)!;
  const from = direction === 'undo' ? history.undo : history.redo;
  const step = from.at(-1)!;
  const revision = capturePageEditorRevision(editor, step.pageId);
  if (!revision) {
    toast('The page changed before this control history step. Review the page and try again.', { tone: 'error' });
    return true;
  }

  const currentPage = revision.session.getState().pages[step.pageId];
  if (!currentPage) return true;
  const targetControls = step.changes.map((change) => {
    const target = direction === 'undo' ? change.before : change.after;
    const current = (currentPage.controls ?? []).find((control) => control.id === change.controlId) ?? null;
    return target ? { ...target, value: current ? current.value : target.value } : null;
  });
  let transaction: Transaction | null = null;
  const didStep = (direction === 'undo' ? undo : redo)(editor.state, (next) => { transaction = next; });
  if (!didStep || !transaction) return true;

  const result = commitPageEditorRevision(
    editor,
    revision,
    transaction,
    targetControls.every((control): control is NamedControlDef => control !== null)
      ? targetControls.length === 1
        ? { type: 'configure', control: targetControls[0]! }
        : { type: 'configureMany', controls: targetControls }
      : targetControls.every((control) => control === null)
        ? step.changes.length === 1
          ? { type: 'delete', controlId: step.changes[0]!.controlId }
          : { type: 'deleteMany', controlIds: step.changes.map((change) => change.controlId) }
        : null,
  );
  if (!result.ok) {
    toast(result.error, { tone: 'error' });
    return true;
  }

  from.pop();
  if (direction === 'undo') {
    step.redoDepthAfter = redoDepth(editor.state);
    history.redo.push(step);
  } else {
    step.undoDepthAfter = undoDepth(editor.state);
    delete step.redoDepthAfter;
    history.undo.push(step);
  }
  return true;
}

function sessionIsCurrent(step: ControlConfigurationStep): boolean {
  try {
    return getSession() === step.session && getWorkspaceSessionGeneration() === step.generation &&
      step.session.location === step.location && !step.session.isClosed;
  } catch {
    return false;
  }
}
