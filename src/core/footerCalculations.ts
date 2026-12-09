import { isValidCivilDate, isValidIsoDateTime } from './dateTimeDuration';
import { FOOTER_CALCULATIONS, SUMMARY_OPERATIONS } from './model';
import type {
  FooterCalculation,
  FormulaResultType,
  PropDef,
  PropType,
  PropValue,
  SummaryOperation,
  ViewDef,
} from './model';

const GENERAL_CALCULATIONS: readonly FooterCalculation[] = [
  'countAll',
  'countValues',
  'countUnique',
  'countEmpty',
  'countNonEmpty',
  'percentEmpty',
  'percentNonEmpty',
];

const NUMBER_CALCULATIONS: readonly FooterCalculation[] = ['sum', 'average', 'median', 'min', 'max', 'range'];
const DATE_CALCULATIONS: readonly FooterCalculation[] = ['min', 'max', 'range'];
const CHECKBOX_CALCULATIONS: readonly FooterCalculation[] = [
  'checked',
  'unchecked',
  'percentChecked',
  'percentUnchecked',
];

const LEGACY_TO_FOOTER: Record<SummaryOperation, FooterCalculation> = {
  sum: 'sum',
  average: 'average',
  median: 'median',
  min: 'min',
  max: 'max',
  range: 'range',
  count: 'countAll',
  countValues: 'countValues',
  countUnique: 'countUnique',
  countEmpty: 'countEmpty',
  countNotEmpty: 'countNonEmpty',
  percentEmpty: 'percentEmpty',
  percentNotEmpty: 'percentNonEmpty',
  checked: 'checked',
  unchecked: 'unchecked',
  percentChecked: 'percentChecked',
};

const FOOTER_TO_LEGACY: Partial<Record<FooterCalculation, SummaryOperation>> = {
  sum: 'sum',
  average: 'average',
  median: 'median',
  min: 'min',
  max: 'max',
  range: 'range',
  countAll: 'count',
  countValues: 'countValues',
  countUnique: 'countUnique',
  countEmpty: 'countEmpty',
  countNonEmpty: 'countNotEmpty',
  percentEmpty: 'percentEmpty',
  percentNonEmpty: 'percentNotEmpty',
  checked: 'checked',
  unchecked: 'unchecked',
  percentChecked: 'percentChecked',
};

export interface FooterCalculationResult {
  value: number | string | null;
  error: string | null;
}

export function footerCalculationForView(
  view: Pick<ViewDef, 'footerCalculations' | 'summaries'>,
  columnId: string,
): FooterCalculation | undefined {
  return summaryOperationToFooterCalculation(view.summaries?.[columnId]) ?? view.footerCalculations?.[columnId];
}

export function summaryOperationToFooterCalculation(
  operation: SummaryOperation | undefined,
): FooterCalculation | undefined {
  return operation ? LEGACY_TO_FOOTER[operation] : undefined;
}

export function footerCalculationToSummaryOperation(
  calculation: FooterCalculation,
): SummaryOperation | undefined {
  return FOOTER_TO_LEGACY[calculation];
}

export function isSummaryOperation(value: unknown): value is SummaryOperation {
  return typeof value === 'string' && SUMMARY_OPERATIONS.includes(value as SummaryOperation);
}

function isEmpty(value: PropValue | undefined): boolean {
  return value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0);
}

export function footerCalculationsFor(
  type: PropType | 'title',
  formulaResultType?: FormulaResultType,
  calculated = false,
): readonly FooterCalculation[] {
  const calculations = [...GENERAL_CALCULATIONS];
  const numeric =
    type === 'number' ||
    type === 'duration' ||
    type === 'formula' ||
    calculated ||
    ['number', 'percent', 'currency'].includes(formulaResultType ?? '');
  const date =
    type === 'date' ||
    type === 'datetime' ||
    type === 'createdTime' ||
    type === 'updatedTime' ||
    formulaResultType === 'date';
  if (numeric) calculations.push(...NUMBER_CALCULATIONS);
  if (date) calculations.push(...DATE_CALCULATIONS);
  if (type === 'checkbox' || formulaResultType === 'checkbox') calculations.push(...CHECKBOX_CALCULATIONS);
  return [...new Set(calculations)];
}

/** The published fork's menu, translated to the current calculation names. */
export function legacySummaryCalculationsFor(
  type: PropType | 'title',
  formulaResultType?: FormulaResultType,
  calculated = false,
): readonly FooterCalculation[] {
  if (type === 'title') {
    return ['countAll', 'countValues', 'countUnique', 'countEmpty', 'percentEmpty', 'percentNonEmpty'];
  }
  if (type === 'checkbox') {
    return ['checked', 'unchecked', 'percentChecked', 'countAll', 'countEmpty', 'percentEmpty'];
  }
  const date =
    type === 'date' ||
    type === 'datetime' ||
    type === 'createdTime' ||
    type === 'updatedTime' ||
    formulaResultType === 'date';
  if (date) {
    return [
      ...DATE_CALCULATIONS,
      'countAll',
      'countValues',
      'countUnique',
      'countEmpty',
      'percentEmpty',
      'percentNonEmpty',
    ];
  }
  if (
    type === 'number' ||
    type === 'duration' ||
    type === 'formula' ||
    calculated ||
    ['number', 'percent', 'currency'].includes(formulaResultType ?? '')
  ) {
    return [
      ...NUMBER_CALCULATIONS,
      'countAll',
      'countValues',
      'countUnique',
      'countEmpty',
      'percentEmpty',
      'percentNonEmpty',
    ];
  }
  return [
    'countAll',
    'countValues',
    'countUnique',
    'countEmpty',
    'countNonEmpty',
    'percentEmpty',
    'percentNonEmpty',
  ];
}

function uniqueValueKeys(values: readonly PropValue[]): Set<string> {
  const unique = new Set<string>();
  for (const value of values) {
    if (Array.isArray(value)) {
      for (const item of value) unique.add(String(item));
    } else unique.add(String(value));
  }
  return unique;
}

function timestampValue(value: PropValue): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  if (isValidCivilDate(value)) return Date.parse(`${value}T00:00:00.000Z`);
  if (isValidIsoDateTime(value)) return Date.parse(value);
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isDateColumn(column?: 'title' | PropDef): boolean {
  if (!column || column === 'title') return false;
  return (
    column.type === 'date' ||
    column.type === 'datetime' ||
    column.type === 'createdTime' ||
    column.type === 'updatedTime' ||
    (column.type === 'formula' && column.formulaResultType === 'date')
  );
}

/** Calculate a footer result with the published fork's date, array and invalid-number behavior. */
export function summarizeFooterCalculation(
  values: readonly (PropValue | undefined)[],
  calculation: FooterCalculation,
  column?: 'title' | PropDef,
  strictNumericValues = false,
): FooterCalculationResult {
  const nonEmpty = values.filter((value) => !isEmpty(value));
  const denominator = values.length;

  switch (calculation) {
    case 'countAll':
      return { value: denominator, error: null };
    case 'countValues':
    case 'countNonEmpty':
      return { value: nonEmpty.length, error: null };
    case 'countUnique':
      return { value: uniqueValueKeys(nonEmpty as PropValue[]).size, error: null };
    case 'countEmpty':
      return { value: denominator - nonEmpty.length, error: null };
    case 'percentEmpty':
      return { value: denominator ? (denominator - nonEmpty.length) / denominator : null, error: null };
    case 'percentNonEmpty':
      return { value: denominator ? nonEmpty.length / denominator : null, error: null };
    case 'checked':
      return { value: values.filter((value) => value === true).length, error: null };
    case 'unchecked':
      return { value: values.filter((value) => value !== true).length, error: null };
    case 'percentChecked':
      return {
        value: denominator ? values.filter((value) => value === true).length / denominator : null,
        error: null,
      };
    case 'percentUnchecked':
      return {
        value: denominator ? values.filter((value) => value !== true).length / denominator : null,
        error: null,
      };
  }

  if (isDateColumn(column) && (calculation === 'min' || calculation === 'max' || calculation === 'range')) {
    const dates: Array<{ value: string | number; time: number | null }> = nonEmpty.map((value) => ({
      value: value as string | number,
      time: timestampValue(value!),
    }));
    if (dates.some((entry) => entry.time === null)) {
      const name = column && column !== 'title' ? column.name : 'Value';
      return {
        value: null,
        error: `“${name}” contains an invalid date value.`,
      };
    }
    if (dates.length === 0) return { value: null, error: null };
    const earliest = dates.reduce((left, right) => (right.time! < left.time! ? right : left));
    const latest = dates.reduce((left, right) => (right.time! > left.time! ? right : left));
    if (calculation === 'min') return { value: earliest.value, error: null };
    if (calculation === 'max') return { value: latest.value, error: null };
    return { value: Math.round((latest.time! - earliest.time!) / 86_400_000), error: null };
  }

  const numbers: number[] = [];
  for (const value of values) {
    if (isEmpty(value)) continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      if (strictNumericValues) {
        const name = column && column !== 'title' ? column.name : 'Value';
        return { value: null, error: `“${name}” contains a non-numeric value.` };
      }
      continue;
    }
    numbers.push(value);
  }
  if (numbers.length === 0) return { value: null, error: null };
  const sorted = [...numbers].sort((left, right) => left - right);
  switch (calculation) {
    case 'sum':
      return { value: numbers.reduce((total, value) => total + value, 0), error: null };
    case 'average':
      return { value: numbers.reduce((total, value) => total + value, 0) / numbers.length, error: null };
    case 'median':
      return {
        value:
          sorted.length % 2
            ? sorted[(sorted.length - 1) / 2]!
            : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2,
        error: null,
      };
    case 'min':
      return { value: sorted[0]!, error: null };
    case 'max':
      return { value: sorted.at(-1)!, error: null };
    case 'range':
      return { value: sorted.at(-1)! - sorted[0]!, error: null };
  }
}

/** Value-only helper retained for simple aggregate callers and focused tests. */
export function calculateFooterCalculation(
  values: readonly (PropValue | undefined)[],
  calculation: FooterCalculation,
): number | null {
  const result = summarizeFooterCalculation(values, calculation);
  return typeof result.value === 'number' ? result.value : null;
}

export function isFooterCalculation(value: unknown): value is FooterCalculation {
  return typeof value === 'string' && FOOTER_CALCULATIONS.includes(value as FooterCalculation);
}
