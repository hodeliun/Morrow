import type { Editor } from '@tiptap/core';
import { redo, redoDepth, undo, undoDepth } from '@tiptap/pm/history';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { Transaction } from '@tiptap/pm/state';
import type { NamedControlDef, PageId } from '../../core/model';
import { namedControlValuesEqual } from '../../core/controls';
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
  undoEffect: MarkerHistoryEffect;
  redoEffect?: MarkerHistoryEffect;
}

interface MarkerHistoryEffect {
  from: Record<string, string>;
  to: Record<string, string>;
  steps: Record<string, string>;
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
  const copiedChanges = changes.map((change) => ({
    controlId: change.controlId,
    before: change.before ? { ...change.before } : null,
    after: change.after ? { ...change.after } : null,
  }));
  const undoTransaction = historyTransaction(editor, 'undo');
  if (!undoTransaction) return;
  const undoEffect = markerHistoryEffect(editor.state.doc, undoTransaction, copiedChanges);
  if (!hasControlHistoryEffect(undoEffect, copiedChanges)) return;
  const history = histories.get(editor) ?? { undo: [], redo: [] };
  history.undo.push({
    pageId,
    changes: copiedChanges,
    session,
    generation,
    location: session.location,
    undoEffect,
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
  const step = currentStep(editor, direction);
  if (!step) return false;
  const transaction = historyTransaction(editor, direction);
  return Boolean(transaction && historyEffectMatches(editor, transaction, step, direction));
}

/** Steps the editor marker and page definition as one user-visible undo/redo. */
export function stepNamedControlHistory(editor: Editor, direction: 'undo' | 'redo'): boolean {
  const step = currentStep(editor, direction);
  if (!step) return false;
  const transaction = historyTransaction(editor, direction);
  if (!transaction || !historyEffectMatches(editor, transaction, step, direction)) return false;
  const history = histories.get(editor)!;
  const from = direction === 'undo' ? history.undo : history.redo;
  const revision = capturePageEditorRevision(editor, step.pageId);
  if (!revision) {
    toast('The page changed before this control history step. Review the page and try again.', { tone: 'error' });
    return true;
  }

  const currentPage = revision.session.getState().pages[step.pageId];
  if (!currentPage) return true;
  let restoresControlValue = false;
  const targetControls = step.changes.map((change) => {
    const target = direction === 'undo' ? change.before : change.after;
    const current = (currentPage.controls ?? []).find((control) => control.id === change.controlId) ?? null;
    const opposite = direction === 'undo' ? change.after : change.before;
    const expectedCurrentValue = direction === 'undo' ? change.after?.value : change.before?.value;
    const valueWasChanged = Boolean(
      change.before && change.after &&
      !namedControlValuesEqual(change.before.value, change.after.value),
    );
    const shouldRestoreValue = Boolean(
      target && current && opposite && valueWasChanged &&
      namedControlValuesEqual(current.value, expectedCurrentValue ?? null),
    );
    if (shouldRestoreValue) restoresControlValue = true;
    return target
      ? { ...target, value: shouldRestoreValue ? target.value : current ? current.value : target.value }
      : null;
  });
  const configured = targetControls.filter((control): control is NamedControlDef => control !== null);
  const deletedControlIds = step.changes
    .filter((_, index) => targetControls[index] === null)
    .map((change) => change.controlId);
  const namedControlChange = configured.length > 0 && deletedControlIds.length > 0
    ? { type: 'configureAndDeleteMany' as const, controls: configured, controlIds: deletedControlIds, includeValue: restoresControlValue }
    : configured.length === 1
      ? { type: 'configure' as const, control: configured[0]!, includeValue: restoresControlValue }
      : configured.length > 1
        ? { type: 'configureMany' as const, controls: configured, includeValue: restoresControlValue }
        : deletedControlIds.length === 1
          ? { type: 'delete' as const, controlId: deletedControlIds[0]! }
          : deletedControlIds.length > 1
            ? { type: 'deleteMany' as const, controlIds: deletedControlIds }
            : null;

  const result = commitPageEditorRevision(
    editor,
    revision,
    transaction,
    namedControlChange,
  );
  if (!result.ok) {
    toast(result.error, { tone: 'error' });
    return true;
  }

  from.pop();
  if (direction === 'undo') {
    const redoTransaction = historyTransaction(editor, 'redo');
    if (redoTransaction) step.redoEffect = markerHistoryEffect(editor.state.doc, redoTransaction, step.changes);
    history.redo.push(step);
  } else {
    const undoTransaction = historyTransaction(editor, 'undo');
    if (undoTransaction) step.undoEffect = markerHistoryEffect(editor.state.doc, undoTransaction, step.changes);
    delete step.redoEffect;
    history.undo.push(step);
  }
  return true;
}

function currentStep(editor: Editor, direction: 'undo' | 'redo'): ControlConfigurationStep | null {
  const history = histories.get(editor);
  const stack = direction === 'undo' ? history?.undo : history?.redo;
  if (!history || !stack) return null;

  while (stack.length > 0) {
    const step = stack[stack.length - 1]!;
    if (!sessionIsCurrent(step) || !step.session.getState().docs[step.pageId]) {
      stack.pop();
      continue;
    }
    const depth = direction === 'undo' ? undoDepth(editor.state) : redoDepth(editor.state);
    if (depth === 0) {
      stack.pop();
      continue;
    }
    const effect = direction === 'undo' ? step.undoEffect : step.redoEffect;
    if (!effect) {
      stack.pop();
      continue;
    }
    if (step.changes.some(({ controlId }) => markerSignature(editor.state.doc, controlId) !== effect.from[controlId]))
      return null;
    return step;
  }
  return null;
}

function historyTransaction(editor: Editor, direction: 'undo' | 'redo'): Transaction | null {
  const result: { transaction: Transaction | null } = { transaction: null };
  const applied = (direction === 'undo' ? undo : redo)(editor.state, (transaction) => {
    result.transaction = transaction;
  });
  return applied ? result.transaction : null;
}

function historyEffectMatches(
  editor: Editor,
  transaction: Transaction,
  step: ControlConfigurationStep,
  direction: 'undo' | 'redo',
): boolean {
  const expected = direction === 'undo' ? step.undoEffect : step.redoEffect;
  if (!expected) return false;
  const actual = markerHistoryEffect(editor.state.doc, transaction, step.changes);
  return step.changes.every(({ controlId }) => {
    const from = expected.from[controlId];
    const to = expected.to[controlId];
    if (from === undefined || to === undefined || actual.from[controlId] !== from || actual.to[controlId] !== to)
      return false;
    return from !== to || (
      hasControlHistoryStep(expected.steps[controlId]) && actual.steps[controlId] === expected.steps[controlId]
    );
  });
}

function hasControlHistoryEffect(effect: MarkerHistoryEffect, changes: ControlConfigurationChange[]): boolean {
  return changes.every(({ controlId }) =>
    effect.from[controlId] !== effect.to[controlId] || hasControlHistoryStep(effect.steps[controlId]),
  );
}

function hasControlHistoryStep(signature: string | undefined): boolean {
  return Boolean(signature && signature !== '[]');
}

function markerHistoryEffect(
  currentDoc: ProseMirrorNode,
  transaction: Transaction,
  changes: ControlConfigurationChange[],
): MarkerHistoryEffect {
  const from: Record<string, string> = Object.create(null);
  const to: Record<string, string> = Object.create(null);
  const steps: Record<string, string> = Object.create(null);
  for (const { controlId } of changes) {
    from[controlId] = markerSignature(currentDoc, controlId);
    to[controlId] = markerSignature(transaction.doc, controlId);
    steps[controlId] = JSON.stringify(
      transaction.steps
        .map((step) => step.toJSON())
        .filter((step) => containsControlId(step, controlId))
        .map(normalizeHistoryStep),
    );
  }
  return { from, to, steps };
}

function markerSignature(doc: ProseMirrorNode, controlId: string): string {
  const markers: unknown[] = [];
  doc.descendants((node) => {
    if (node.type.name === 'namedControl' && node.attrs.controlId === controlId)
      markers.push(node.attrs);
  });
  return JSON.stringify(markers);
}

function containsControlId(value: unknown, controlId: string): boolean {
  if (Array.isArray(value)) return value.some((item) => containsControlId(item, controlId));
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (record.controlId === controlId) return true;
  return Object.values(record).some((item) => containsControlId(item, controlId));
}

function normalizeHistoryStep(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const normalized = { ...(value as Record<string, unknown>) };
  delete normalized.from;
  delete normalized.to;
  delete normalized.gapFrom;
  delete normalized.gapTo;
  return normalized;
}

function sessionIsCurrent(step: ControlConfigurationStep): boolean {
  try {
    return getSession() === step.session && getWorkspaceSessionGeneration() === step.generation &&
      step.session.location === step.location && !step.session.isClosed;
  } catch {
    return false;
  }
}
