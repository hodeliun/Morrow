import { useLayoutEffect, useRef, useState } from 'react';
import type { ChangeEvent, KeyboardEvent, ReactNode } from 'react';
import { formatFormulaResultValue, formulaResult, rowsOf } from '../../../core/database';
import { formatFormulaPropNumber, formatPropNumber } from '../../../core/numberFormatting';
import type { FormulaOutputValue } from '../../../core/legacyFormula';
import { displayTitle, isCalculatedProperty, newPageMeta } from '../../../core/model';
import type {
  DatabaseDef,
  FormulaReferenceBinding,
  FormulaResultType,
  PageId,
  PageMeta,
  PropDef,
} from '../../../core/model';
import { dateLocale, t, useTranslation } from '../../i18n';
import { tr } from '../../i18n/rich';
import { bindPageFormulaReferences, namedFormulaReferences } from '../../../core/namedReferenceNetwork';
import { run, useWorkspace } from '../../workspace';
import { databaseOf } from './data';
import {
  adjustFormulaBindings,
  FORMULA_EXAMPLES,
  FORMULA_FUNCTIONS,
  formulaDecorations,
  insertNamedFormulaReference,
  namedFormulaReferenceChoices,
  formulaPropertyStringSuggestions,
  formulaSuggestions,
} from './formulaEditorModel';
import type { FormulaDecoration, FormulaSuggestion } from './formulaEditorModel';
import './FormulaEditor.css';

export const MAX_FORMULA_LENGTH = 2000;

export function isFormulaWithinLimit(source: string): boolean {
  return source.length <= MAX_FORMULA_LENGTH;
}

export interface FormulaDraftState {
  baseFormula: string;
  baseBindingsKey: string;
  baseResultType: FormulaResultType | undefined;
  baseFormatKey: string;
  baseDialect: DatabaseDef['legacyFormulaDialect'];
  source: string;
  bindings: FormulaReferenceBinding[];
  resultType: FormulaResultType | null;
  caret: number;
}

export function createInitialFormulaDraftState(
  formula: string,
  bindings: FormulaReferenceBinding[],
  resultType?: FormulaResultType,
  format?: PropDef['format'],
  dialect?: DatabaseDef['legacyFormulaDialect'],
): FormulaDraftState {
  return {
    baseFormula: formula,
    baseBindingsKey: JSON.stringify(bindings),
    baseResultType: resultType,
    baseFormatKey: JSON.stringify(format ?? {}),
    baseDialect: dialect,
    source: formula,
    bindings: bindings.map((binding) => ({ ...binding })),
    resultType: resultType ?? null,
    caret: formula.length,
  };
}

function formulaDraftHasChanges(draft: FormulaDraftState): boolean {
  return (
    draft.source !== draft.baseFormula ||
    JSON.stringify(draft.bindings) !== draft.baseBindingsKey ||
    draft.resultType !== (draft.baseResultType ?? null)
  );
}

export interface FormulaSelectionRange {
  start: number;
  end: number;
}

export function preserveFormulaEditorFocusOnActionMouseDown(event: { preventDefault(): void }): void {
  event.preventDefault();
}

export function formulaSelectionChanged(
  previous: FormulaSelectionRange,
  next: FormulaSelectionRange,
): boolean {
  return previous.start !== next.start || previous.end !== next.end;
}

export function moveFormulaSuggestionIndex(
  current: number,
  key: 'ArrowDown' | 'ArrowUp',
  count: number,
): number {
  if (count < 1) return 0;
  return key === 'ArrowDown' ? (current + 1) % count : (current - 1 + count) % count;
}

export function formulaSuggestionForCommitKey(
  key: string,
  suggestions: FormulaSuggestion[],
  activeIndex: number,
): FormulaSuggestion | undefined {
  return key === 'Enter' || key === 'Tab' ? suggestions[activeIndex] : undefined;
}

export function shouldResetFormulaSuggestionIndexOnKeyUp(
  key: string,
  selectionMoved: boolean,
  suggestionsOpen: boolean,
  suggestionCount: number,
): boolean {
  const navigatingSuggestions =
    suggestionsOpen && suggestionCount > 0 && (key === 'ArrowDown' || key === 'ArrowUp');
  return selectionMoved && !navigatingSuggestions;
}

export function applyFormulaSuggestion(
  source: string,
  bindings: FormulaReferenceBinding[],
  suggestion: FormulaSuggestion,
): { source: string; bindings: FormulaReferenceBinding[]; caret: number } {
  const nextSource =
    source.slice(0, suggestion.replaceStart) + suggestion.insertText + source.slice(suggestion.replaceEnd);
  let nextBindings = adjustFormulaBindings(source, nextSource, bindings);
  if (suggestion.binding)
    nextBindings = [
      ...nextBindings,
      {
        ...suggestion.binding,
        start: suggestion.replaceStart,
        end: suggestion.replaceStart + suggestion.insertText.length,
        source: suggestion.insertText,
      },
    ];
  return {
    source: nextSource,
    bindings: nextBindings,
    caret: suggestion.replaceStart + (suggestion.caretOffset ?? suggestion.insertText.length),
  };
}

export function updateFormulaDraftCaret(
  current: FormulaDraftState,
  formula: string,
  bindingsKey: string,
  bindings: FormulaReferenceBinding[],
  resultType: FormulaResultType | undefined,
  format: PropDef['format'],
  dialect: DatabaseDef['legacyFormulaDialect'],
  caret: number,
): FormulaDraftState {
  const revisionChanged =
    current.baseFormula !== formula ||
    current.baseBindingsKey !== bindingsKey ||
    current.baseResultType !== resultType ||
    current.baseFormatKey !== JSON.stringify(format ?? {}) ||
    current.baseDialect !== dialect;
  if (revisionChanged && !formulaDraftHasChanges(current))
    return { ...createInitialFormulaDraftState(formula, bindings, resultType, format, dialect), caret };
  return { ...current, caret };
}

function syncFormulaHighlightScrollbarGutter(
  textarea: HTMLTextAreaElement | null,
  highlight: HTMLPreElement | null,
) {
  if (!textarea || !highlight) return;
  const gutter = Math.max(0, highlight.clientWidth - textarea.clientWidth);
  const nextValue = `${gutter}px`;
  if (highlight.style.getPropertyValue('--formula-scrollbar-gutter') !== nextValue)
    highlight.style.setProperty('--formula-scrollbar-gutter', nextValue);
}

function formulaPreviewRow(dbId: PageId, database: DatabaseDef): PageMeta {
  const properties = Object.fromEntries(
    database.properties.map((property) => [property.id, previewPropertyValue(property)]),
  );
  return newPageMeta({
    id: `formula-preview:${dbId}`,
    parentId: dbId,
    title: t('database.formulaPreviewRow'),
    properties,
  });
}

function previewPropertyValue(property: PropDef): PageMeta['properties'][string] {
  if (property.type === 'checkbox') return false;
  if (property.type === 'multiSelect') return [];
  if (property.type === 'relation') return property.relationLimit === 'single' ? null : [];
  if (['number', 'currency', 'percent', 'slider', 'progress', 'scale', 'duration'].includes(property.type))
    return 0;
  if (['text', 'email', 'url', 'phone', 'richText'].includes(property.type)) return '';
  if (property.type === 'createdTime' || property.type === 'updatedTime') return 0;
  return null;
}

function FormulaSource({ source, decorations }: { source: string; decorations: FormulaDecoration[] }) {
  const pieces: ReactNode[] = [];
  let cursor = 0;
  for (const decoration of decorations) {
    if (decoration.start < cursor || decoration.end > source.length) continue;
    if (decoration.start > cursor) pieces.push(source.slice(cursor, decoration.start));
    pieces.push(
      <span
        key={`${decoration.start}:${decoration.end}`}
        className={`formula-token formula-token-${decoration.kind}`}
        data-formula-token-kind={decoration.kind}
      >
        {source.slice(decoration.start, decoration.end)}
      </span>,
    );
    cursor = decoration.end;
  }
  if (cursor < source.length) pieces.push(source.slice(cursor));
  return <>{pieces}</>;
}

function formulaValueType(value: FormulaOutputValue): string {
  if (value === null) return t('database.formulaTypeBlank');
  if (Array.isArray(value)) return t('database.formulaTypeList');
  if (typeof value === 'number') return t('database.typeNumber');
  if (typeof value === 'boolean') return t('database.typeCheckbox');
  return t('database.typeText');
}

function formulaResultTypeLabel(type: FormulaResultType): string {
  switch (type) {
    case 'number':
      return t('database.typeNumber');
    case 'percent':
      return t('database.percent');
    case 'currency':
      return t('database.currency');
    case 'text':
      return t('database.typeText');
    case 'checkbox':
      return t('database.typeCheckbox');
    case 'date':
      return t('database.typeDate');
  }
}

function formulaTypeConflictsWithFormat(type: FormulaResultType, prop: PropDef): boolean {
  const format = prop.format;
  if (!format || Object.keys(format).length === 0) return false;
  if (type === 'date') return Object.keys(format).some((key) => key !== 'locale' && key !== 'dateStyle');
  if ((type === 'text' || type === 'checkbox') && Object.keys(format).length > 0) return true;
  return (type !== 'currency' && format.currency !== undefined) || format.dateStyle !== undefined;
}

export function FormulaEditor({
  dbId,
  prop,
  database,
}: {
  dbId: PageId;
  prop: PropDef;
  database: DatabaseDef;
}) {
  const { locale } = useTranslation();
  const state = useWorkspace();
  const referenceChoices = namedFormulaReferenceChoices(
    namedFormulaReferences(state),
    Object.fromEntries(Object.values(state.pages).map((page) => [page.id, displayTitle(page)])),
    {
      control: (name) => t('controls.referenceControl', { name }, locale),
      result: (name) => t('controls.referenceResult', { name }, locale),
      database: (name) => t('controls.referenceTable', { name }, locale),
      property: (name) => t('controls.referenceColumn', { name }, locale),
      unnamed: t('controls.unnamedReference', undefined, locale),
    },
  );
  const formula = prop.formula ?? '';
  const savedBindings = prop.formulaBindings ?? [];
  const savedBindingsKey = JSON.stringify(savedBindings);
  const explicitTypesAllowed = prop.type === 'formula' && database.legacyFormulaDialect === 'polaris-dados-v1';
  const [draftState, setDraftState] = useState<FormulaDraftState>(() =>
    createInitialFormulaDraftState(
      formula,
      savedBindings,
      prop.formulaResultType,
      prop.format,
      database.legacyFormulaDialect,
    ),
  );
  const revisionChanged =
    draftState.baseFormula !== formula ||
    draftState.baseBindingsKey !== savedBindingsKey ||
    draftState.baseResultType !== prop.formulaResultType ||
    draftState.baseFormatKey !== JSON.stringify(prop.format ?? {}) ||
    draftState.baseDialect !== database.legacyFormulaDialect;
  const hasLocalDraftChanges = formulaDraftHasChanges(draftState);
  const staleDraft = revisionChanged && !hasLocalDraftChanges;
  const draft = staleDraft ? formula : draftState.source;
  const draftBindings = staleDraft ? savedBindings : draftState.bindings;
  const draftResultType =
    prop.formulaResultType === 'date'
      ? 'date'
      : staleDraft
        ? (prop.formulaResultType ?? null)
        : draftState.resultType;
  const caret = staleDraft ? formula.length : draftState.caret;
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [activeSuggestion, setActiveSuggestion] = useState(0);
  const [focused, setFocused] = useState(false);
  const [applied, setApplied] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const highlightRef = useRef<HTMLPreElement>(null);
  const selectionRangeRef = useRef<FormulaSelectionRange>({ start: formula.length, end: formula.length });
  const selectionChangedSinceKeyUpRef = useRef(false);
  const pendingCaretRef = useRef<number | null>(null);
  const inputId = `${dbId}-${prop.id}-formula`;

  useLayoutEffect(() => {
    syncFormulaHighlightScrollbarGutter(textareaRef.current, highlightRef.current);
    const pendingCaret = pendingCaretRef.current;
    if (pendingCaret === null || !textareaRef.current) return;
    textareaRef.current.focus();
    textareaRef.current.setSelectionRange(pendingCaret, pendingCaret);
    pendingCaretRef.current = null;
  });

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const syncScrollbarGutter = () => syncFormulaHighlightScrollbarGutter(textareaRef.current, highlightRef.current);
    const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncScrollbarGutter);
    resizeObserver?.observe(textarea);
    window.addEventListener('resize', syncScrollbarGutter);
    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener('resize', syncScrollbarGutter);
    };
  }, []);

  const liveRows = rowsOf(state, dbId);
  const previewRow = liveRows[0] ?? formulaPreviewRow(dbId, database);
  const previewBindings = draftBindings;
  const previewProp = {
    ...prop,
    formula: draft,
    formulaBindings: previewBindings,
    ...(explicitTypesAllowed
      ? draftResultType
        ? { formulaResultType: draftResultType }
        : { formulaResultType: undefined }
      : {}),
  };
  const preview = draft.trim() ? formulaResult(previewRow, previewProp, database) : null;
  const suggestions = focused && suggestionsOpen
    ? [
        ...formulaPropertyStringSuggestions(draft, caret, database),
        ...formulaSuggestions(draft, caret, dbId, database, state, previewBindings),
      ].slice(0, 12)
    : [];
  const selectedSuggestion = suggestions[activeSuggestion] ?? suggestions[0];
  const decorations = formulaDecorations(draft, previewBindings, state);
  const dirty =
    draft !== formula ||
    JSON.stringify(previewBindings) !== savedBindingsKey ||
    (explicitTypesAllowed && draftResultType !== (prop.formulaResultType ?? null));
  const externalConflict = revisionChanged && hasLocalDraftChanges;
  const visibleSaveError = externalConflict ? t('database.formulaConflict', undefined, locale) : saveError;

  const setDraftSource = (
    source: string,
    nextBindings = draftBindings,
    nextCaret = source.length,
  ) => {
    const baseDraft = staleDraft
      ? createInitialFormulaDraftState(
          formula,
          savedBindings,
          prop.formulaResultType,
          prop.format,
          database.legacyFormulaDialect,
        )
      : draftState;
    setDraftState({
      ...baseDraft,
      source,
      bindings: nextBindings,
      resultType: draftResultType,
      caret: nextCaret,
    });
    setActiveSuggestion(0);
    setApplied(false);
    setSaveError(null);
  };

  const selectSuggestion = (suggestion: FormulaSuggestion) => {
    const insertion = applyFormulaSuggestion(draft, draftBindings, suggestion);
    if (!isFormulaWithinLimit(insertion.source)) {
      setSaveError(t('database.formulaTooLong', undefined, locale));
      setSuggestionsOpen(false);
      return;
    }
    setDraftSource(insertion.source, insertion.bindings, insertion.caret);
    pendingCaretRef.current = insertion.caret;
    setSuggestionsOpen(false);
  };

  const insertNamedReference = (key: string) => {
    const reference = referenceChoices.find((item) => item.key === key);
    if (!reference) return;
    const textarea = textareaRef.current;
    const selection = textarea
      ? { start: textarea.selectionStart, end: textarea.selectionEnd }
      : { start: caret, end: caret };
    const insertion = insertNamedFormulaReference(draft, draftBindings, reference, selection);
    if (!isFormulaWithinLimit(insertion.source)) {
      setSaveError(t('database.formulaTooLong', undefined, locale));
      return;
    }
    setDraftSource(insertion.source, insertion.bindings, insertion.caret);
    pendingCaretRef.current = insertion.caret;
    setSuggestionsOpen(false);
  };

  const save = () => {
    if (!dirty) return;
    if (externalConflict) {
      setSaveError(t('database.formulaConflict', undefined, locale));
      setApplied(false);
      return;
    }
    if (!isFormulaWithinLimit(draft)) {
      setSaveError(t('database.formulaTooLong', undefined, locale));
      setApplied(false);
      return;
    }
    const latestDatabase = databaseOf(dbId);
    const latestProp = latestDatabase?.properties.find((item) => item.id === prop.id);
    if (
      !latestProp ||
      !isCalculatedProperty(latestProp) ||
      (latestProp.formula ?? '') !== draftState.baseFormula ||
      JSON.stringify(latestProp.formulaBindings ?? []) !== draftState.baseBindingsKey ||
      latestProp.formulaResultType !== draftState.baseResultType ||
      JSON.stringify(latestProp.format ?? {}) !== draftState.baseFormatKey ||
      latestDatabase?.legacyFormulaDialect !== draftState.baseDialect
    ) {
      setSaveError(t('database.formulaConflict', undefined, locale));
      setApplied(false);
      return;
    }
    const formulaBindings = bindPageFormulaReferences(draft, dbId, state, draftBindings);
    const saved = run({
      type: 'database.set',
      id: dbId,
      now: Date.now(),
      database: {
        ...latestDatabase!,
        properties: latestDatabase!.properties.map((item) => {
          if (item.id !== prop.id) return item;
          const { formulaBindings: _oldBindings, ...withoutBindings } = item;
          const next = {
            ...withoutBindings,
            formula: draft,
            ...(formulaBindings.length ? { formulaBindings } : {}),
          };
          if (!explicitTypesAllowed) return next;
          if (latestProp.formulaResultType === 'date') {
            return { ...next, formulaResultType: 'date' };
          }
          const { formulaResultType: _oldResultType, ...withoutResultType } = next;
          return {
            ...withoutResultType,
            ...(draftResultType ? { formulaResultType: draftResultType } : {}),
          };
        }),
      },
    }).ok;
    if (!saved) {
      setSaveError(t('database.formulaSaveFailed', undefined, locale));
      setApplied(false);
      return;
    }
    setDraftState(
      createInitialFormulaDraftState(
        draft,
        formulaBindings,
        draftResultType ?? undefined,
        prop.format,
        database.legacyFormulaDialect,
      ),
    );
    setSuggestionsOpen(false);
    setApplied(true);
    setSaveError(null);
  };

  const cancel = () => {
    setDraftState(
      createInitialFormulaDraftState(
        formula,
        savedBindings,
        prop.formulaResultType,
        prop.format,
        database.legacyFormulaDialect,
      ),
    );
    setSuggestionsOpen(false);
    setApplied(false);
    setSaveError(null);
    pendingCaretRef.current = null;
  };

  const onTextareaChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const source = event.target.value;
    const nextCaret = event.target.selectionStart;
    selectionRangeRef.current = { start: nextCaret, end: event.target.selectionEnd };
    selectionChangedSinceKeyUpRef.current = false;
    setDraftSource(source, adjustFormulaBindings(draft, source, draftBindings), nextCaret);
    setSuggestionsOpen(true);
  };

  const onTextareaSelectionChange = (element: HTMLTextAreaElement, resetActiveSuggestion = true) => {
    setDraftState((current) =>
      updateFormulaDraftCaret(
        current,
        formula,
        savedBindingsKey,
        savedBindings,
        prop.formulaResultType,
        prop.format,
        database.legacyFormulaDialect,
        element.selectionStart,
      ),
    );
    if (resetActiveSuggestion) setActiveSuggestion(0);
  };

  const onTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      if (dirty) save();
      return;
    }
    if (suggestions.length > 0 && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      setActiveSuggestion((current) => moveFormulaSuggestionIndex(current, event.key as 'ArrowDown' | 'ArrowUp', suggestions.length));
      return;
    }
    const suggestionToCommit = formulaSuggestionForCommitKey(event.key, suggestions, activeSuggestion);
    if (selectedSuggestion && suggestionToCommit) {
      event.preventDefault();
      selectSuggestion(suggestionToCommit);
      return;
    }
    if (event.key === 'Escape' && suggestionsOpen && suggestions.length > 0) {
      event.preventDefault();
      setSuggestionsOpen(false);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      cancel();
      return;
    }
  };

  const formattedNumber = preview && typeof preview.value === 'number'
    ? previewProp.type === 'formula'
      ? formatFormulaPropNumber(preview.value, previewProp, dateLocale())
      : formatPropNumber(preview.value, previewProp, dateLocale())
    : undefined;
  const formatPreview = preview
    ? (formattedNumber ?? formatFormulaResultValue(previewProp, preview.value, dateLocale())) || t('database.emptyValue', undefined, locale)
    : '';
  const previewType = preview
    ? draftResultType
      ? formulaResultTypeLabel(draftResultType)
      : formulaValueType(preview.value)
    : '';
  const suggestionDescription = (kind: FormulaSuggestion['kind']) =>
    t(
      kind === 'function'
        ? 'database.formulaFunction'
        : kind === 'database'
          ? 'database.formulaTable'
          : kind === 'context'
            ? 'database.formulaCurrentRow'
            : 'database.property',
      undefined,
      locale,
    );

  return (
    <div className="field formula-field formula-editor">
      <span>{t('slash.items.math.title', undefined, locale)}</span>
      <div className="formula-source-shell">
        <pre className="formula-highlight" aria-hidden="true" ref={highlightRef}>
          <FormulaSource source={draft} decorations={decorations} />
          {draft.endsWith('\n') ? '\u200b' : null}
        </pre>
        <textarea
          id={inputId}
          ref={textareaRef}
          className="text-input small formula-input"
          data-testid="formula-editor-input"
          maxLength={MAX_FORMULA_LENGTH}
          spellCheck={false}
          value={draft}
          placeholder='prop("Price") * prop("Count")'
          aria-label={t('slash.items.math.title', undefined, locale)}
          aria-describedby={`${inputId}-help`}
          aria-autocomplete="list"
          aria-expanded={suggestions.length > 0}
          aria-controls={suggestions.length > 0 ? `${inputId}-suggestions` : undefined}
          aria-activedescendant={selectedSuggestion ? `${inputId}-suggestion-${activeSuggestion}` : undefined}
          onChange={onTextareaChange}
          onFocus={() => {
            setFocused(true);
            setSuggestionsOpen(true);
          }}
          onBlur={() => setFocused(false)}
          onClick={(event) => {
            selectionRangeRef.current = {
              start: event.currentTarget.selectionStart,
              end: event.currentTarget.selectionEnd,
            };
            selectionChangedSinceKeyUpRef.current = false;
            onTextareaSelectionChange(event.currentTarget);
          }}
          onKeyUp={(event) => {
            const nextSelection = {
              start: event.currentTarget.selectionStart,
              end: event.currentTarget.selectionEnd,
            };
            const selectionMoved =
              selectionChangedSinceKeyUpRef.current ||
              formulaSelectionChanged(selectionRangeRef.current, nextSelection);
            selectionRangeRef.current = nextSelection;
            selectionChangedSinceKeyUpRef.current = false;
            onTextareaSelectionChange(
              event.currentTarget,
              shouldResetFormulaSuggestionIndexOnKeyUp(
                event.key,
                selectionMoved,
                suggestionsOpen,
                suggestions.length,
              ),
            );
          }}
          onSelect={(event) => {
            const nextSelection = {
              start: event.currentTarget.selectionStart,
              end: event.currentTarget.selectionEnd,
            };
            if (formulaSelectionChanged(selectionRangeRef.current, nextSelection))
              selectionChangedSinceKeyUpRef.current = true;
            selectionRangeRef.current = nextSelection;
            onTextareaSelectionChange(event.currentTarget, false);
          }}
          onScroll={(event) => {
            if (!highlightRef.current) return;
            highlightRef.current.scrollTop = event.currentTarget.scrollTop;
            highlightRef.current.scrollLeft = event.currentTarget.scrollLeft;
          }}
          onKeyDown={onTextareaKeyDown}
        />
      </div>
      <div className="formula-token-legend" role="group" aria-label={t('database.formulaTokens', undefined, locale)}>
        {(
          [
            ['property', t('database.property', undefined, locale)],
            ['database', t('database.formulaTable', undefined, locale)],
            ['function', t('database.formulaFunction', undefined, locale)],
            ['context', t('database.formulaCurrentRow', undefined, locale)],
          ] as const
        ).map(([kind, label]) => (
          <span className="formula-editor-legend-item" key={kind}>
            <span aria-hidden="true" className={`formula-editor-swatch formula-editor-swatch-${kind}`} />
            {label}
          </span>
        ))}
      </div>
      {referenceChoices.length > 0 && (
        <label className="field formula-reference-picker">
          <span className="visually-hidden">{t('controls.insertReference', undefined, locale)}</span>
          <select
            className="text-input small"
            data-testid="formula-named-reference-picker"
            aria-label={t('controls.insertReference', undefined, locale)}
            value=""
            onChange={(event) => {
              if (event.target.value) insertNamedReference(event.target.value);
              event.currentTarget.value = '';
            }}
          >
            <option value="">{t('controls.chooseReference', undefined, locale)}</option>
            {referenceChoices.map((reference) => (
              <option key={reference.key} value={reference.key}>
                {reference.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {suggestions.length > 0 && (
        <div
          className="formula-suggestions"
          data-testid="formula-editor-suggestions"
          id={`${inputId}-suggestions`}
          role="listbox"
          aria-label={t('database.formulaSuggestions', undefined, locale)}
        >
          {suggestions.map((item, index) => (
            <button
              type="button"
              role="option"
              aria-selected={index === activeSuggestion}
              id={`${inputId}-suggestion-${index}`}
              data-testid="formula-editor-suggestion"
              key={`${item.kind}:${item.binding?.kind === 'database' ? item.binding.databaseId : item.binding?.kind === 'property' ? `${item.binding.databaseId}:${item.binding.propertyId}` : item.label}:${item.replaceStart}`}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActiveSuggestion(index)}
              onClick={() => selectSuggestion(item)}
            >
              <span>{item.label}</span>
              <small>{item.description || suggestionDescription(item.kind)}</small>
            </button>
          ))}
        </div>
      )}
      {explicitTypesAllowed ? (
        <label className="field formula-output-type">
          <span>{t('database.formulaOutputType', undefined, locale)}</span>
          <select
            className="text-input small"
            aria-label={t('database.formulaOutputType', undefined, locale)}
            data-testid="formula-editor-output-type"
            value={draftResultType ?? ''}
            onChange={(event) => {
              const value = event.target.value as FormulaResultType | '';
              const baseDraft = staleDraft
                ? createInitialFormulaDraftState(
                    formula,
                    savedBindings,
                    prop.formulaResultType,
                    prop.format,
                    database.legacyFormulaDialect,
                  )
                : draftState;
              if (prop.formulaResultType === 'date' && value !== 'date') {
                setDraftState({
                  ...baseDraft,
                  source: draft,
                  bindings: draftBindings,
                  resultType: 'date',
                  caret,
                });
                return;
              }
              setDraftState({
                ...baseDraft,
                source: draft,
                bindings: draftBindings,
                resultType: value || null,
                caret,
              });
              setApplied(false);
              setSaveError(null);
            }}
          >
            <option value="" disabled={prop.formulaResultType === 'date'}>
              {t('database.formulaAuto', undefined, locale)}
            </option>
            {draftResultType === 'date' && (
              <option value="date" disabled>
                {formulaResultTypeLabel('date')}
              </option>
            )}
            {(['number', 'percent', 'currency', 'text', 'checkbox'] as const).map((type) => (
              <option key={type} value={type} disabled={formulaTypeConflictsWithFormat(type, prop)}>
                {formulaResultTypeLabel(type)}
              </option>
            ))}
          </select>
          {prop.format && Object.keys(prop.format).length > 0 && (
            <small className="muted small">{t('database.formulaTypeFormatHint', undefined, locale)}</small>
          )}
        </label>
      ) : (
        <div className="field formula-output-type">
          <span>{t('database.formulaOutputType', undefined, locale)}</span>
          <output data-testid="formula-editor-output-type">{t('database.formulaAuto', undefined, locale)}</output>
        </div>
      )}
      {visibleSaveError && (
        <div className="formula-error" data-testid="formula-editor-error" role="alert">
          {visibleSaveError}
        </div>
      )}
      {preview?.error ? (
        <div className="formula-error" data-testid="formula-editor-error" role="alert" aria-live="polite">
          {preview.error}
        </div>
      ) : preview ? (
        <div className="formula-preview" data-testid="formula-editor-preview" role="status" aria-live="polite">
          <span>
            {tr('database.formulaPreview', {
              value: <strong>{formatPreview}</strong>,
              type: <strong>{previewType}</strong>,
            })}
          </span>
          {liveRows.length === 0 && <span className="muted small">{t('database.formulaNoRows', undefined, locale)}</span>}
        </div>
      ) : null}
      <div className="field-inline formula-actions">
        <button
          type="button"
          className="button small"
          data-testid="formula-editor-save"
          disabled={!dirty || externalConflict}
          onMouseDown={preserveFormulaEditorFocusOnActionMouseDown}
          onClick={save}
        >
          {t('common.save', undefined, locale)}
        </button>
        <button
          type="button"
          className="button small"
          data-testid="formula-editor-cancel"
          disabled={!dirty && !visibleSaveError}
          onMouseDown={preserveFormulaEditorFocusOnActionMouseDown}
          onClick={cancel}
        >
          {t('common.cancel', undefined, locale)}
        </button>
        {applied && <span className="muted small" role="status">{t('database.formulaApplied', undefined, locale)}</span>}
      </div>
      <details className="formula-help" id={`${inputId}-help`}>
        <summary>{t('database.howFormulasWork', undefined, locale)}</summary>
        <p className="muted small">
          {tr('database.formulaHelp', {
            prop: <code>prop("Name")</code>,
            maths: <code>+ - * / ^</code>,
            compare: <code>&gt; == !=</code>,
            and: <code>and</code>,
            or: <code>or</code>,
            not: <code>not</code>,
            functions: FORMULA_FUNCTIONS,
          })}
        </p>
        <ul className="formula-examples">
          {FORMULA_EXAMPLES.map((example) => (
            <li key={example}>
              <button
                type="button"
                className="link-button"
                onClick={() => {
                  setDraftSource(example, adjustFormulaBindings(draft, example, draftBindings), example.length);
                  pendingCaretRef.current = example.length;
                }}
              >
                <code>{example}</code>
              </button>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}
