import { useState } from 'react';
import { BACKGROUND_HEX, COLORS, TEXT_HEX } from '../../../core/model';
import type { ColorName, ConditionalFormatRule, DatabaseDef, FilterOp, PageId, PropValue, ViewDef } from '../../../core/model';
import {
  conditionalFormatCssStyle,
  resolveConditionalFormatForCell,
  resolveConditionalFormatForRow,
} from '../../../core/conditionalFormatEvaluation';
import {
  conditionalFormatRuleConfigurationProblem,
  filterOpsFor,
  propType,
  rowsOf,
  TITLE_PROP,
  titleColumnLabel,
} from '../../../core/database';
import { newId } from '../../platform/files';
import { confirmAction } from '../../ui';
import { parseFormula } from '../../../core/legacyFormula';
import { t } from '../../i18n';
import { colorLabel, filterLabel } from '../../i18n/labels';
import { useWorkspace } from '../../workspace';
import { updateView } from './data';

const VALUELESS_OPERATORS = new Set<FilterOp>(['empty', 'notEmpty', 'checked', 'unchecked']);

function colorValue(value: string | undefined, background: boolean): string {
  if (value && /^#[0-9a-f]{6}$/i.test(value)) return value;
  if (value && (COLORS as readonly string[]).includes(value)) {
    const name = value as ColorName;
    return background ? BACKGROUND_HEX[name] : TEXT_HEX[name];
  }
  return background ? '#dbeafe' : '#202124';
}

function colorSummary(value: string | undefined): string {
  if (value === undefined) return t('database.conditionalDefault');
  return (COLORS as readonly string[]).includes(value) ? colorLabel(value as ColorName) : value;
}

function rulePropertyOptions(database: DatabaseDef): Array<{ id: string; name: string }> {
  return [
    { id: TITLE_PROP, name: titleColumnLabel(database, t('database.name')) },
    ...database.properties.map((property) => ({ id: property.id, name: property.name })),
  ];
}

function defaultCriterion(propId: string, database: DatabaseDef): { op: FilterOp; value: PropValue } {
  const type = propType(database, propId) ?? 'text';
  const ops = filterOpsFor(type === 'title' ? 'text' : type);
  if (ops.includes('checked')) return { op: 'checked', value: null };
  if (ops.includes('gt') && (type === 'number' || type === 'duration'))
    return { op: 'gt', value: 0 };
  if (ops.includes('notEmpty')) return { op: 'notEmpty', value: null };
  return { op: ops[0] ?? 'is', value: null };
}

function newRule(mode: 'simple' | 'formula', database: DatabaseDef, preferredPropId?: string | null): ConditionalFormatRule {
  const numeric = database.properties.find((property) => property.type === 'number');
  const preferred = preferredPropId === TITLE_PROP
    ? null
    : database.properties.find((property) => property.id === preferredPropId);
  const prop = preferred ?? numeric ?? database.properties[0];
  const propId = preferredPropId === TITLE_PROP ? TITLE_PROP : prop?.id ?? TITLE_PROP;
  const criterion = defaultCriterion(propId, database);
  const formulaProp = numeric ?? prop;
  const formula = formulaProp
    ? `thisRow[${JSON.stringify(formulaProp.name)}] > 0`
    : 'true';
  return {
    id: newId(),
    prop: propId,
    op: criterion.op,
    value: criterion.value,
    scope: 'cell',
    mode,
    ...(mode === 'formula' ? { formula } : {}),
    color: '#dbeafe',
  };
}

export function ConditionalFormatsPanel({
  dbId,
  database,
  view,
  editable,
  defaultPropId,
}: {
  dbId: PageId;
  database: DatabaseDef;
  view: ViewDef;
  editable: boolean;
  defaultPropId?: string | null;
}) {
  const state = useWorkspace();
  const rows = rowsOf(state, dbId);
  const rules = view.conditionalFormats ?? [];
  const properties = rulePropertyOptions(database);
  const [formulaDrafts, setFormulaDrafts] = useState<Record<string, string>>({});
  const [formulaErrors, setFormulaErrors] = useState<Record<string, string>>({});
  const [ruleErrors, setRuleErrors] = useState<Record<string, string>>({});
  const [conditionDrafts, setConditionDrafts] = useState<
    Record<string, Partial<Pick<ConditionalFormatRule, 'op' | 'value' | 'controlRef'>>>
  >({});
  const availableControls = Object.values(state.pages).flatMap((page) =>
    (page.controls ?? []).map((control) => ({ pageId: page.id, pageTitle: page.title, control })),
  );

  const patchRule = (ruleId: string, patch: Partial<ConditionalFormatRule>) => {
    const currentRule = rules.find((rule) => rule.id === ruleId);
    if (!currentRule) return;
    const nextRule = { ...currentRule, ...patch };
    const touchesCondition = ['prop', 'op', 'value', 'controlRef', 'mode'].some((key) => key in patch);
    if (touchesCondition) {
      const problem = conditionalFormatRuleConfigurationProblem(nextRule, database, state);
      if (problem) {
        setRuleErrors((current) => ({ ...current, [ruleId]: problem }));
        return;
      }
    }
    setRuleErrors((current) => {
      const next = { ...current };
      delete next[ruleId];
      return next;
    });
    updateView(dbId, view.id, (current) => ({
      ...current,
      conditionalFormats: (current.conditionalFormats ?? []).map((rule) => {
        if (rule.id !== ruleId) return rule;
        const next = { ...rule, ...patch };
        for (const key of Object.keys(patch) as Array<keyof ConditionalFormatRule>) {
          if (patch[key] === undefined) delete next[key];
        }
        return next;
      }),
    }));
  };

  const draftCondition = (
    ruleId: string,
    patch: Partial<Pick<ConditionalFormatRule, 'op' | 'value' | 'controlRef'>>,
  ) => {
    setConditionDrafts((current) => ({
      ...current,
      [ruleId]: { ...(current[ruleId] ?? {}), ...patch },
    }));
    setRuleErrors((current) => {
      const next = { ...current };
      delete next[ruleId];
      return next;
    });
  };

  const clearConditionDraft = (ruleId: string) => {
    setConditionDrafts((current) => {
      const next = { ...current };
      delete next[ruleId];
      return next;
    });
    setRuleErrors((current) => {
      const next = { ...current };
      delete next[ruleId];
      return next;
    });
  };

  const saveConditionDraft = (rule: ConditionalFormatRule) => {
    const patch = conditionDrafts[rule.id];
    if (!patch) return;
    const problem = conditionalFormatRuleConfigurationProblem({ ...rule, ...patch }, database, state);
    if (problem) {
      setRuleErrors((current) => ({ ...current, [rule.id]: problem }));
      return;
    }
    patchRule(rule.id, patch);
    clearConditionDraft(rule.id);
  };

  const addRule = (mode: 'simple' | 'formula') => {
    const rule = newRule(mode, database, defaultPropId);
    updateView(dbId, view.id, (current) => ({
      ...current,
      conditionalFormats: [...(current.conditionalFormats ?? []), rule],
    }));
  };

  const saveFormulaDraft = (rule: ConditionalFormatRule, source: string) => {
    if (!source.trim()) {
      setFormulaErrors((current) => ({ ...current, [rule.id]: t('database.conditionalFormulaRequired') }));
      return;
    }
    try {
      parseFormula(source);
    } catch (error) {
      setFormulaErrors((current) => ({
        ...current,
        [rule.id]: error instanceof Error ? error.message : t('database.conditionalFormulaInvalid'),
      }));
      return;
    }
    patchRule(rule.id, { mode: 'formula', formula: source, formulaBindings: undefined });
    setFormulaDrafts((current) => {
      const next = { ...current };
      delete next[rule.id];
      return next;
    });
    setFormulaErrors((current) => {
      const next = { ...current };
      delete next[rule.id];
      return next;
    });
  };

  const cancelFormulaDraft = (ruleId: string) => {
    setFormulaDrafts((current) => {
      const next = { ...current };
      delete next[ruleId];
      return next;
    });
    setFormulaErrors((current) => {
      const next = { ...current };
      delete next[ruleId];
      return next;
    });
    setRuleErrors((current) => {
      const next = { ...current };
      delete next[ruleId];
      return next;
    });
  };

  const removeRule = (ruleId: string) => {
    updateView(dbId, view.id, (current) => ({
      ...current,
      conditionalFormats: (current.conditionalFormats ?? []).filter((rule) => rule.id !== ruleId),
    }));
    setFormulaDrafts((current) => {
      const next = { ...current };
      delete next[ruleId];
      return next;
    });
    setFormulaErrors((current) => {
      const next = { ...current };
      delete next[ruleId];
      return next;
    });
    setConditionDrafts((current) => {
      const next = { ...current };
      delete next[ruleId];
      return next;
    });
  };

  const changeProperty = (rule: ConditionalFormatRule, propId: string) => {
    const criterion = defaultCriterion(propId, database);
    patchRule(rule.id, {
      prop: propId,
      op: criterion.op,
      value: criterion.value,
      formulaBindings: undefined,
      controlRef: undefined,
    });
  };

  return (
    <div className="db-conditional-formats" data-testid="conditional-formats-panel">
      <p className="muted small">{t('database.conditionalFormattingHelp')}</p>
      {(view.unsupportedConditionalFormats ?? []).map((entry) => (
        <p key={`unsupported-${entry.index}`} className="db-formula-diagnostic warning" role="status">
          {entry.reason}
        </p>
      ))}
      {rules.length === 0 && <p className="muted small">{t('database.conditionalFormattingEmpty')}</p>}
      {rules.map((rule, index) => {
        const propertyName = properties.find((property) => property.id === rule.prop)?.name ?? rule.prop;
        const mode = rule.mode ?? (rule.formula?.trim() ? 'formula' : 'simple');
        const ops = filterOpsFor((propType(database, rule.prop) ?? 'text') === 'title' ? 'text' : propType(database, rule.prop) ?? 'text');
        const selectedProperty = database.properties.find((property) => property.id === rule.prop);
        const conditionDraft = conditionDrafts[rule.id];
        const conditionOp = conditionDraft?.op ?? rule.op;
        const conditionValue = conditionDraft && Object.hasOwn(conditionDraft, 'value')
          ? conditionDraft.value ?? null
          : rule.value;
        const conditionControlRef = conditionDraft && Object.hasOwn(conditionDraft, 'controlRef')
          ? conditionDraft.controlRef
          : rule.controlRef;
        const needsValue = !conditionControlRef && !VALUELESS_OPERATORS.has(conditionOp);
        const formulaValue = formulaDrafts[rule.id] ?? rule.formula ?? '';
        const conditionSummary = mode === 'formula'
          ? formulaValue || '—'
          : `${filterLabel(conditionOp)}${needsValue ? ` ${conditionValue === null ? '—' : String(conditionValue)}` : ''}`;
        const styleSummary = [
          `${t('database.backgroundColor')}: ${colorSummary(rule.color)}`,
          `${t('database.textColor')}: ${colorSummary(rule.textColor)}`,
          `${t('database.conditionalBold')}: ${rule.bold === undefined ? t('database.conditionalDefault') : t(rule.bold ? 'database.conditionalOn' : 'database.conditionalOff')}`,
          `${t('database.conditionalItalic')}: ${rule.italic === undefined ? t('database.conditionalDefault') : t(rule.italic ? 'database.conditionalOn' : 'database.conditionalOff')}`,
        ].join(', ');
        const canClearBackground = rule.textColor !== undefined || rule.bold !== undefined || rule.italic !== undefined;
        const canClearTextColor = rule.color !== undefined || rule.bold !== undefined || rule.italic !== undefined;
        const sampleRow = rows[0];
        const result = sampleRow
          ? rule.scope === 'row'
            ? resolveConditionalFormatForRow(sampleRow, { ...view, conditionalFormats: [rule] }, database, state)
            : resolveConditionalFormatForCell(sampleRow, rule.prop, { ...view, conditionalFormats: [rule] }, database, state)
          : null;
        const diagnostic = result?.diagnostics.find((item) => item.ruleId === rule.id)?.message;
        const previewStyle = conditionalFormatCssStyle({
          backgroundColor: rule.color,
          textColor: rule.textColor,
          bold: rule.bold,
          italic: rule.italic,
          matchedRuleIds: [],
          diagnostics: [],
        });

        return (
          <details className="db-conditional-rule" key={rule.id} data-conditional-rule={rule.id}>
            <summary>
              <span>
                <strong>{t('database.conditionalRule', { number: index + 1 })}</strong>
                <span
                  className="db-conditional-rule-summary"
                  title={`${propertyName} · ${conditionSummary} · ${rule.scope === 'row' ? t('database.conditionalRow') : t('database.conditionalCell')} · ${styleSummary}`}
                >
                  {propertyName} · {mode === 'formula' ? t('database.conditionalFormula') : filterLabel(rule.op)} · {conditionSummary} ·{' '}
                  {rule.scope === 'row' ? t('database.conditionalRow') : t('database.conditionalCell')} · {styleSummary}
                </span>
              </span>
              <span className="db-conditional-preview" style={previewStyle} aria-hidden="true">Aa</span>
            </summary>
            <div className="db-conditional-rule-fields">
              <label className="field">
                <span>{t('database.conditionalScope')}</span>
                <select
                  className="text-input small"
                  aria-label={t('database.conditionalScope')}
                  value={rule.scope}
                  disabled={!editable}
                  onChange={(event) => patchRule(rule.id, { scope: event.currentTarget.value as 'row' | 'cell' })}
                >
                  <option value="row">{t('database.conditionalRow')}</option>
                  <option value="cell">{t('database.conditionalCell')}</option>
                </select>
              </label>
              <label className="field">
                <span>{t('database.conditionalMode')}</span>
                <select
                  className="text-input small"
                  aria-label={t('database.conditionalMode')}
                  value={mode}
                  disabled={!editable}
                  onChange={(event) => {
                    const nextMode = event.currentTarget.value as 'simple' | 'formula';
                    patchRule(rule.id, {
                      mode: nextMode,
                      ...(nextMode === 'formula' && !rule.formula?.trim()
                        ? { formula: newRule('formula', database).formula }
                        : {}),
                    });
                  }}
                >
                  <option value="simple">{t('database.conditionalSimple')}</option>
                  <option value="formula">{t('database.conditionalFormula')}</option>
                </select>
              </label>
              {(mode === 'simple' || rule.scope === 'cell') && (
                <div className="field">
                  <span>{t('database.property')}</span>
                  <select
                    className="text-input small"
                    aria-label={t('database.property')}
                    value={rule.prop}
                    disabled={!editable}
                    onChange={(event) => changeProperty(rule, event.currentTarget.value)}
                  >
                    {properties.map((property) => (
                      <option key={property.id} value={property.id}>{property.name}</option>
                    ))}
                  </select>
                </div>
              )}
              {mode === 'simple' ? (
                <>
                  <label className="field">
                    <span>{t('database.condition')}</span>
                    <select
                      className="text-input small"
                      aria-label={t('database.condition')}
                      value={conditionOp}
                      disabled={!editable}
                      onChange={(event) => draftCondition(rule.id, { op: event.currentTarget.value as FilterOp })}
                    >
                      {ops.map((op) => <option key={op} value={op}>{filterLabel(op)}</option>)}
                    </select>
                  </label>
                  <label className="field">
                    <span>{t('controls.selectControl')}</span>
                    <select
                      className="text-input small"
                      aria-label={t('controls.selectControl')}
                      value={conditionControlRef ? `${conditionControlRef.pageId}:${conditionControlRef.controlId}` : ''}
                      disabled={!editable}
                      onChange={(event) => {
                        if (!event.currentTarget.value) {
                          draftCondition(rule.id, { controlRef: undefined });
                          return;
                        }
                        const [pageId, ...rest] = event.currentTarget.value.split(':');
                        draftCondition(rule.id, { controlRef: { pageId: pageId!, controlId: rest.join(':') } });
                      }}
                    >
                      <option value="">{t('controls.directValue')}</option>
                      {availableControls.map(({ pageId, pageTitle, control }) => (
                        <option key={`${pageId}:${control.id}`} value={`${pageId}:${control.id}`}>
                          {pageTitle} · {control.name || control.id}
                        </option>
                      ))}
                    </select>
                  </label>
                  {needsValue && (
                    <label className="field">
                      <span>{t('database.value')}</span>
                      {selectedProperty && (selectedProperty.type === 'select' || selectedProperty.type === 'multiSelect') ? (
                        <select
                          className="text-input small"
                          aria-label={t('database.value')}
                          value={typeof conditionValue === 'string' ? conditionValue : ''}
                          disabled={!editable}
                          onChange={(event) => draftCondition(rule.id, { value: event.currentTarget.value || null })}
                        >
                          <option value="">{t('database.choose')}</option>
                          {selectedProperty.options.map((option) => (
                            <option key={option.id} value={option.id}>{option.name}</option>
                          ))}
                        </select>
                      ) : (
                        <input
                          className="text-input small"
                          aria-label={t('database.value')}
                          type={selectedProperty?.type === 'number' ? 'number' : selectedProperty?.type === 'date' ? 'date' : 'text'}
                          value={conditionValue === null ? '' : String(conditionValue)}
                          disabled={!editable}
                          onChange={(event) => {
                            const value = event.currentTarget.value;
                            draftCondition(rule.id, {
                              value: event.currentTarget.type === 'number'
                                ? (value === '' ? null : event.currentTarget.valueAsNumber)
                                : value,
                            });
                          }}
                        />
                      )}
                    </label>
                  )}
                  {conditionDrafts[rule.id] && (
                    <div className="db-conditional-condition-actions">
                      <button type="button" className="button small" disabled={!editable} onClick={() => saveConditionDraft(rule)}>
                        {t('common.save')}
                      </button>
                      <button type="button" className="button small" disabled={!editable} onClick={() => clearConditionDraft(rule.id)}>
                        {t('common.cancel')}
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <div className="field">
                  <span>{t('database.conditionalFormula')}</span>
                  <textarea
                    className="text-input small db-conditional-formula"
                    aria-label={t('database.conditionalFormula')}
                    maxLength={2000}
                    value={formulaValue}
                    disabled={!editable}
                    placeholder={t('database.conditionalFormulaPlaceholder')}
                    onChange={(event) => {
                      const value = event.currentTarget.value;
                      setFormulaDrafts((current) => ({ ...current, [rule.id]: value }));
                    }}
                  />
                  <div className="db-conditional-formula-actions">
                    <button
                      type="button"
                      className="button small"
                      disabled={!editable || formulaDrafts[rule.id] === undefined}
                      onClick={() => saveFormulaDraft(rule, formulaValue)}
                    >
                      {t('database.conditionalFormulaSave')}
                    </button>
                    <button
                      type="button"
                      className="button small"
                      disabled={!editable || formulaDrafts[rule.id] === undefined}
                      onClick={() => cancelFormulaDraft(rule.id)}
                    >
                      {t('database.conditionalFormulaCancel')}
                    </button>
                  </div>
                </div>
              )}
              <div className="db-conditional-colors">
                <label className="field">
                  <span>{t('database.backgroundColor')}</span>
                  <input
                    type="color"
                    aria-label={t('database.backgroundColor')}
                    value={colorValue(rule.color, true)}
                    disabled={!editable}
                    onChange={(event) => patchRule(rule.id, { color: event.currentTarget.value })}
                  />
                </label>
                <button type="button" className="link-button" disabled={!editable || rule.color === undefined || !canClearBackground} onClick={() => patchRule(rule.id, { color: undefined })}>
                  {t('database.clearBackground')}
                </button>
                <label className="field">
                  <span>{t('database.textColor')}</span>
                  <input
                    type="color"
                    aria-label={t('database.textColor')}
                    value={colorValue(rule.textColor, false)}
                    disabled={!editable}
                    onChange={(event) => patchRule(rule.id, { textColor: event.currentTarget.value })}
                  />
                </label>
                <button type="button" className="link-button" disabled={!editable || rule.textColor === undefined || !canClearTextColor} onClick={() => patchRule(rule.id, { textColor: undefined })}>
                  {t('database.clearTextColor')}
                </button>
                <span className="muted small">{t('database.conditionalContrast')}</span>
              </div>
              {(['bold', 'italic'] as const).map((attribute) => (
                <label className="field" key={attribute}>
                  <span>{t(attribute === 'bold' ? 'database.conditionalBold' : 'database.conditionalItalic')}</span>
                  <select
                    className="text-input small"
                    aria-label={t(attribute === 'bold' ? 'database.conditionalBold' : 'database.conditionalItalic')}
                    value={rule[attribute] === undefined ? '' : rule[attribute] ? 'on' : 'off'}
                    disabled={!editable}
                    onChange={(event) => {
                      const value = event.currentTarget.value;
                      const otherStyle = attribute === 'bold'
                        ? rule.color !== undefined || rule.textColor !== undefined || rule.italic !== undefined
                        : rule.color !== undefined || rule.textColor !== undefined || rule.bold !== undefined;
                      if (value === '' && !otherStyle) return;
                      patchRule(rule.id, { [attribute]: value === '' ? undefined : value === 'on' });
                    }}
                  >
                    <option value="">{t('database.conditionalDefault')}</option>
                    <option value="on">{t('database.conditionalOn')}</option>
                    <option value="off">{t('database.conditionalOff')}</option>
                  </select>
                </label>
              ))}
              {diagnostic && <p className="db-formula-diagnostic warning" role="status">{diagnostic}</p>}
              {ruleErrors[rule.id] && <p className="db-formula-diagnostic warning" role="status">{ruleErrors[rule.id]}</p>}
              {formulaErrors[rule.id] && <p className="db-formula-diagnostic warning" role="status">{formulaErrors[rule.id]}</p>}
              <div className="db-conditional-rule-actions">
                <button
                  type="button"
                  className="button small danger"
                  disabled={!editable}
                  onClick={() => confirmAction({
                    title: t('database.removeConditionalRuleConfirmTitle', { number: index + 1 }),
                    body: t('database.removeConditionalRuleConfirmBody', { property: propertyName, condition: conditionSummary }),
                    confirmLabel: t('database.removeConditionalRule'),
                    danger: true,
                    onConfirm: () => removeRule(rule.id),
                  })}
                >
                  {t('database.removeConditionalRule')}
                </button>
              </div>
            </div>
          </details>
        );
      })}
      <div className="popover-actions">
        <button type="button" className="button small" disabled={!editable || rules.length >= 100 || view.unsupportedConditionalFormats?.some((entry) => entry.wholeList)} onClick={() => addRule('simple')}>
          {t('database.addSimpleConditionalRule')}
        </button>
        <button type="button" className="button small" disabled={!editable || rules.length >= 100 || view.unsupportedConditionalFormats?.some((entry) => entry.wholeList)} onClick={() => addRule('formula')}>
          {t('database.addFormulaConditionalRule')}
        </button>
      </div>
    </div>
  );
}
