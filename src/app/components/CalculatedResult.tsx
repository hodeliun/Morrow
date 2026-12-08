import { useLayoutEffect, useRef, useState } from 'react';
import type { NodeViewProps } from '@tiptap/react';
import { NodeViewWrapper } from '@tiptap/react';
import { closeHistory } from '@tiptap/pm/history';
import { documentFormulaResult } from '../../core/database';
import { encodeInlineFormulaAttrs, presentInlineFormulaResult } from '../../core/inlineFormula';
import type { FormulaRuntimeValue } from '../../core/legacyFormula';
import { bindPageFormulaReferences, namedFormulaReferences } from '../../core/namedReferenceNetwork';
import type { FormulaReferenceBinding } from '../../core/model';
import { displayTitle, TEXT_HEX } from '../../core/model';
import { newId } from '../platform/files';
import { dateLocale, t } from '../i18n';
import { useWorkspace } from '../workspace';
import {
  adjustFormulaBindings,
  insertNamedFormulaReference,
  namedFormulaReferenceChoices,
} from './database/formulaEditorModel';

export function CalculatedResultNode({ node, editor, getPos, deleteNode }: NodeViewProps) {
  const state = useWorkspace();
  const extension = editor.extensionManager.extensions.find((item) => item.name === 'calculatedResult');
  const pageId = String(
    node.attrs.pageId || (extension?.options as { hostPageId?: string } | undefined)?.hostPageId || '',
  );
  const resultId =
    typeof node.attrs.resultId === 'string' && node.attrs.resultId ? node.attrs.resultId : newId();
  const name = String(node.attrs.name ?? '');
  const formula = String(node.attrs.formula ?? '');
  const savedBindings: FormulaReferenceBinding[] = Array.isArray(node.attrs.bindings)
    ? (node.attrs.bindings as FormulaReferenceBinding[])
    : [];
  const outputType = typeof node.attrs.outputType === 'string' ? node.attrs.outputType : 'auto';
  const format =
    node.attrs.format && typeof node.attrs.format === 'object' && !Array.isArray(node.attrs.format)
      ? (node.attrs.format as Record<string, unknown>)
      : {};
  const provisional = node.attrs.provisional === true;
  const [editing, setEditing] = useState(provisional);
  const [draftName, setDraftName] = useState(name);
  const [draftFormula, setDraftFormula] = useState(formula);
  const [baseConfig, setBaseConfig] = useState({ name, formula, bindings: JSON.stringify(savedBindings) });
  const [draftBindings, setDraftBindings] = useState<FormulaReferenceBinding[]>(savedBindings);
  const [saveError, setSaveError] = useState('');
  const formulaInputRef = useRef<HTMLTextAreaElement>(null);
  const pendingCaretRef = useRef<number | null>(null);

  const referenceChoices = namedFormulaReferenceChoices(
    namedFormulaReferences(state),
    Object.fromEntries(Object.values(state.pages).map((candidate) => [candidate.id, displayTitle(candidate)])),
    {
      control: (referenceName) => t('controls.referenceControl', { name: referenceName }),
      result: (referenceName) => t('controls.referenceResult', { name: referenceName }),
      database: (referenceName) => t('controls.referenceTable', { name: referenceName }),
      property: (referenceName) => t('controls.referenceColumn', { name: referenceName }),
      unnamed: t('controls.unnamedReference'),
    },
  );
  useLayoutEffect(() => {
    const pending = pendingCaretRef.current;
    if (pending === null || !formulaInputRef.current) return;
    formulaInputRef.current.focus();
    formulaInputRef.current.setSelectionRange(pending, pending);
    pendingCaretRef.current = null;
  }, [draftFormula]);

  const evaluationFormula = editing ? draftFormula : formula;
  const evaluationBindings = bindPageFormulaReferences(
    evaluationFormula,
    pageId,
    state,
    editing ? draftBindings : savedBindings,
  );
  let unconfigured = !evaluationFormula.trim();
  let value = unconfigured ? t('formulaResult.unconfigured') : '';
  let valueError: string | undefined;
  let valueVisual:
    | { type: 'scale'; value: number; min: number; max: number; icon: 'star' | 'number'; color: string; showValue: boolean }
    | { type: 'progress'; value: number; min: number; max: number; color?: string }
    | undefined;
  if (!unconfigured) {
    const result = documentFormulaResult(
      pageId,
      resultId,
      state,
      evaluationFormula,
      evaluationBindings,
      editing ? draftName : name,
    );
    value = result.error ? t('formulaResult.error') : '';
    valueError = result.error ?? undefined;
    if (!valueError) {
      try {
        const presentation = presentInlineFormulaResult(evaluationFormula, result.value as FormulaRuntimeValue, {
          outputType,
          format,
          locale: dateLocale(),
          checkedLabel: t('database.checked'),
          uncheckedLabel: t('database.unchecked'),
        });
        unconfigured = presentation.status === 'unconfigured';
        value = presentation.status === 'unconfigured' ? t('formulaResult.unconfigured') : presentation.value;
        valueVisual = presentation.status === 'value' ? presentation.visual : undefined;
      } catch (error) {
        value = t('formulaResult.error');
        valueError = error instanceof Error ? error.message : String(error);
      }
    }
  }

  const cancel = () => {
    if (provisional) {
      const position = getPos();
      const current = typeof position === 'number' ? editor.state.doc.nodeAt(position) : null;
      if (current) {
        const transaction = closeHistory(editor.state.tr)
          .delete(position!, position! + current.nodeSize)
          .setMeta('addToHistory', false);
        editor.view.dispatch(transaction);
      }
      return;
    }
    setDraftName(name);
    setDraftFormula(formula);
    setDraftBindings(savedBindings);
    setSaveError('');
    setEditing(false);
  };

  const save = () => {
    if (!editor.isEditable || editor.isDestroyed) return;
    if (draftFormula.length > 2000 || draftName.trim().length > 100) {
      setSaveError(t('formulaResult.tooLong'));
      return;
    }
    const position = getPos();
    const current = typeof position === 'number' ? editor.state.doc.nodeAt(position) : null;
    const bindings = bindPageFormulaReferences(
      draftFormula,
      pageId,
      state,
      draftBindings,
    );
    if (
      !current ||
      current.type.name !== 'calculatedResult' ||
      current.attrs.resultId !== node.attrs.resultId
    )
      return;
    if (
      !provisional &&
      (current.attrs.name !== baseConfig.name ||
        current.attrs.formula !== baseConfig.formula ||
        JSON.stringify(current.attrs.bindings ?? []) !== baseConfig.bindings)
    ) {
      setSaveError(t('formulaResult.conflict'));
      return;
    }
    const attrs = {
      ...current.attrs,
      resultId,
      pageId,
      name: draftName.trim(),
      formula: draftFormula,
      bindings,
      outputType: typeof current.attrs.outputType === 'string' ? current.attrs.outputType : 'auto',
      format:
        current.attrs.format && typeof current.attrs.format === 'object' && !Array.isArray(current.attrs.format)
          ? current.attrs.format
          : {},
      provisional: false,
    };
    if (
      !encodeInlineFormulaAttrs({
        resultId: attrs.resultId,
        pageId: attrs.pageId,
        name: attrs.name,
        formula: attrs.formula,
        bindings: attrs.bindings,
        outputType: attrs.outputType,
        format: attrs.format,
      })
    ) {
      setSaveError(t('formulaResult.invalid'));
      return;
    }
    let transaction = editor.state.tr.setNodeMarkup(position!, undefined, attrs);
    transaction = closeHistory(transaction);
    if (provisional) transaction = transaction.setMeta('addToHistory', false);
    editor.view.dispatch(transaction);
    setBaseConfig({ name: String(attrs.name), formula: draftFormula, bindings: JSON.stringify(bindings) });
    setDraftBindings(bindings);
    setSaveError('');
    setEditing(false);
    editor.commands.focus();
  };

  const stopMouseDown = (event: React.MouseEvent) => event.stopPropagation();

  const insertNamedReference = (key: string) => {
    const reference = referenceChoices.find((candidate) => candidate.key === key);
    if (!reference) return;
    const textarea = formulaInputRef.current;
    const selection = textarea
      ? { start: textarea.selectionStart, end: textarea.selectionEnd }
      : { start: draftFormula.length, end: draftFormula.length };
    const insertion = insertNamedFormulaReference(draftFormula, draftBindings, reference, selection);
    if (insertion.source.length > 2000) {
      setSaveError(t('formulaResult.tooLong'));
      return;
    }
    setDraftFormula(insertion.source);
    setDraftBindings(insertion.bindings);
    pendingCaretRef.current = insertion.caret;
    setSaveError('');
  };

  return (
    <NodeViewWrapper
      as="span"
      className="calculated-result-wrapper"
      contentEditable={false}
      onMouseDown={stopMouseDown}
      data-result-id={resultId}
    >
      {editing ? (
        <span
          className="named-control-popover calculated-result-popover"
          role="group"
          aria-label={t('formulaResult.edit')}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              cancel();
            }
          }}
        >
          <label>
            {t('formulaResult.name')}
            <input
              autoFocus
              value={draftName}
              maxLength={100}
              placeholder={t('formulaResult.nameOptional')}
              onChange={(event) => setDraftName(event.target.value)}
            />
          </label>
          <label>
            {t('formulaResult.formula')}
            <textarea
              ref={formulaInputRef}
              value={draftFormula}
              maxLength={2000}
              rows={3}
              onChange={(event) => {
                const source = event.target.value;
                setDraftBindings((current) => adjustFormulaBindings(draftFormula, source, current));
                setDraftFormula(source);
              }}
            />
          </label>
          {referenceChoices.length > 0 && (
            <label>
              {t('controls.insertReference')}
              <select
                className="text-input small"
                data-testid="formula-named-reference-picker"
                aria-label={t('controls.insertReference')}
                value=""
                onChange={(event) => {
                  if (event.target.value) insertNamedReference(event.target.value);
                  event.currentTarget.value = '';
                }}
              >
                <option value="">{t('controls.chooseReference')}</option>
                {referenceChoices.map((reference) => (
                  <option key={reference.key} value={reference.key}>
                    {reference.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          {saveError && (
            <span className="banner is-error" role="alert">
              {saveError}
            </span>
          )}
          <div className="calculated-result-actions">
            <button type="button" className="button small primary" onClick={save}>
              {t('common.save')}
            </button>
            <button type="button" className="button small" onClick={cancel}>
              {t('common.cancel')}
            </button>
            {!provisional && (
              <button type="button" className="button small link-button" onClick={deleteNode}>
                {t('common.delete')}
              </button>
            )}
          </div>
        </span>
      ) : (
        <button
          type="button"
          className={`calculated-result${valueError ? ' has-error' : ''}${unconfigured ? ' is-unconfigured' : ''}`}
          title={valueError}
          aria-label={
            name
              ? t('formulaResult.valueLabel', { name, value })
              : t('formulaResult.valueOnlyLabel', { value })
          }
          disabled={!editor.isEditable}
          onClick={() => {
            if (!editor.isEditable) return;
            setDraftName(name);
            setDraftFormula(formula);
            setDraftBindings(savedBindings);
            setBaseConfig({ name, formula, bindings: JSON.stringify(savedBindings) });
            setSaveError('');
            setEditing(true);
          }}
        >
          {name && <span className="calculated-result-name">{name}</span>}
          <span className="calculated-result-value">
            {valueVisual?.type === 'scale' ? (
              <span
                className={`named-control-scale-display icon-${valueVisual.icon}`}
                style={{ color: TEXT_HEX[valueVisual.color as keyof typeof TEXT_HEX] ?? TEXT_HEX.blue }}
                aria-hidden="true"
              >
                {valueVisual.icon === 'number' ? (
                  value
                ) : (
                  <>
                    {'★'.repeat(Math.round(((valueVisual.value - valueVisual.min) / (valueVisual.max - valueVisual.min)) * 5))}
                    {'☆'.repeat(5 - Math.round(((valueVisual.value - valueVisual.min) / (valueVisual.max - valueVisual.min)) * 5))}
                  </>
                )}
                {valueVisual.showValue && valueVisual.icon === 'star' && <small>{` ${value}`}</small>}
              </span>
            ) : valueVisual?.type === 'progress' ? (
              <span className="named-control-progress-display">
                <span>{value}</span>
                <progress
                  max={valueVisual.max - valueVisual.min}
                  value={valueVisual.value - valueVisual.min}
                  aria-label={name.trim() || t('formulaResult.valueOnlyLabel', { value })}
                  style={valueVisual.color ? { accentColor: TEXT_HEX[valueVisual.color as keyof typeof TEXT_HEX] } : undefined}
                />
              </span>
            ) : (
              value
            )}
          </span>
        </button>
      )}
    </NodeViewWrapper>
  );
}
