import {
  footerCalculationForView,
  footerCalculationToSummaryOperation,
  footerCalculationsFor,
  legacySummaryCalculationsFor,
} from '../../../core/footerCalculations';
import type { FooterCalculation } from '../../../core/model';
import type { FormulaResultType, PropType, ViewDef } from '../../../core/model';
import { t } from '../../i18n';
import { updateView } from './data';

const LABEL_KEYS = {
  countAll: 'database.footerCalculations.countAll',
  countValues: 'database.footerCalculations.countValues',
  countUnique: 'database.footerCalculations.countUnique',
  countEmpty: 'database.footerCalculations.countEmpty',
  countNonEmpty: 'database.footerCalculations.countNonEmpty',
  percentEmpty: 'database.footerCalculations.percentEmpty',
  percentNonEmpty: 'database.footerCalculations.percentNonEmpty',
  sum: 'database.footerCalculations.sum',
  average: 'database.footerCalculations.average',
  median: 'database.footerCalculations.median',
  min: 'database.footerCalculations.min',
  max: 'database.footerCalculations.max',
  range: 'database.footerCalculations.range',
  checked: 'database.footerCalculations.checked',
  unchecked: 'database.footerCalculations.unchecked',
  percentChecked: 'database.footerCalculations.percentChecked',
  percentUnchecked: 'database.footerCalculations.percentUnchecked',
} as const satisfies Record<FooterCalculation, string>;

export function footerCalculationLabel(calculation: FooterCalculation): string {
  return t(LABEL_KEYS[calculation]);
}

export function FooterCalculationSettings({
  dbId,
  view,
  columnId,
  columnName,
  columnType,
  formulaResultType,
  calculated = false,
}: {
  dbId: string;
  view: ViewDef;
  columnId: string;
  columnName: string;
  columnType: PropType | 'title';
  formulaResultType?: FormulaResultType;
  calculated?: boolean;
}) {
  const current = footerCalculationForView(view, columnId) ?? '';
  const supportedOptions =
    view.summaries !== undefined
      ? legacySummaryCalculationsFor(columnType, formulaResultType, calculated)
      : footerCalculationsFor(columnType, formulaResultType, calculated);
  const options = current && !supportedOptions.includes(current)
    ? [...supportedOptions, current]
    : supportedOptions;

  return (
    <label className="field" data-footer-calculation-field={columnId}>
      <span>{t('database.footerCalculation')}</span>
      <select
        className="text-input small"
        data-action="db-footer-calculation"
        data-column-id={columnId}
        aria-label={t('database.footerCalculationFor', { name: columnName })}
        value={options.includes(current as FooterCalculation) ? current : ''}
        onChange={(event) => {
          const next = event.target.value as FooterCalculation | '';
          updateView(dbId, view.id, (active) => {
            if (active.summaries !== undefined) {
              const legacyOperation = next ? footerCalculationToSummaryOperation(next) : undefined;
              const summaries = { ...active.summaries };
              const footerCalculations = { ...active.footerCalculations };
              if (legacyOperation) {
                summaries[columnId] = legacyOperation;
                delete footerCalculations[columnId];
              } else if (next) {
                footerCalculations[columnId] = next;
                delete summaries[columnId];
              } else {
                delete summaries[columnId];
                delete footerCalculations[columnId];
              }
              const { footerCalculations: _old, ...rest } = active;
              return {
                ...rest,
                summaries,
                ...(Object.keys(footerCalculations).length ? { footerCalculations } : {}),
              };
            }
            const footerCalculations = { ...active.footerCalculations };
            if (next) footerCalculations[columnId] = next;
            else delete footerCalculations[columnId];
            const { footerCalculations: _old, ...rest } = active;
            return Object.keys(footerCalculations).length ? { ...rest, footerCalculations } : rest;
          });
        }}
      >
        <option value="">{t('database.footerCalculations.none')}</option>
        {options.map((calculation) => (
          <option key={calculation} value={calculation}>
            {footerCalculationLabel(calculation)}
          </option>
        ))}
      </select>
    </label>
  );
}
