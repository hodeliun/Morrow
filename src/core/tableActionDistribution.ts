import { automationValues } from './automations';
import { applyCommand } from './commands';
import { validateNumericConstraint } from './numberFormatting';
import { planInsertRowsAfter } from './rowOperations';
import type { RowOperationPlan } from './rowOperations';
import { fail, ok } from './result';
import type { Result } from './result';
import { currencyCodeForProperty, tableActionDefinitionIssue } from './tableActionSchema';
import type { DatabaseDistributeCurrencyActionDef, PageId, PropDef, WorkspaceState } from './model';
import { isEffectivelyTrashed } from './tree';

export const MAX_CURRENCY_DISTRIBUTION_ROWS = 100;

export interface CurrencyDistributionPlan {
  operation: RowOperationPlan;
  totalCents: number;
  amountsCents: number[];
  amountValues: number[];
  usedRemainderFallback: boolean;
}

interface CurrencyCentDistribution {
  amountsCents: number[];
  usedRemainderFallback: boolean;
}

/** Mirrors Round(total / count, 2) for all but the final row; the final row receives the residual. */
function distributeCurrencyCentsWithFallback(totalCents: number, count: number): CurrencyCentDistribution | null {
  if (!Number.isSafeInteger(totalCents) || !Number.isInteger(count) || count < 1 || count > MAX_CURRENCY_DISTRIBUTION_ROWS)
    return null;
  const sign = totalCents < 0 ? -1 : 1;
  const magnitude = Math.abs(totalCents);
  const quotient = Math.floor(magnitude / count);
  const remainder = magnitude % count;
  const regularCents = sign * (quotient + (remainder * 2 >= count ? 1 : 0));
  let values = Array.from({ length: count }, (_, index) =>
    index === count - 1 ? totalCents - regularCents * (count - 1) : regularCents,
  );
  const changesSign = totalCents > 0
    ? values.some((value) => value < 0)
    : totalCents < 0
      ? values.some((value) => value > 0)
      : values.some((value) => value !== 0);
  let usedRemainderFallback = false;
  if (changesSign) {
    // Preserve each share's sign when legacy rounding would over-allocate tiny totals.
    usedRemainderFallback = true;
    const evenShare = Math.trunc(totalCents / count);
    const remainderCents = totalCents - evenShare * count;
    const remainderCount = Math.abs(remainderCents);
    const remainderSign = Math.sign(remainderCents);
    values = Array.from({ length: count }, (_, index) =>
      evenShare + (index >= count - remainderCount ? remainderSign : 0),
    );
  }
  return values.every(Number.isSafeInteger) && values.reduce((sum, value) => sum + value, 0) === totalCents
    ? { amountsCents: values, usedRemainderFallback }
    : null;
}

export function distributeCurrencyCents(totalCents: number, count: number): number[] | null {
  return distributeCurrencyCentsWithFallback(totalCents, count)?.amountsCents ?? null;
}

/** Converts a decimal number to cents only when its stored decimal value has no fractional cent. */
export function currencyNumberToCents(value: number): number | null {
  if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER / 100) return null;
  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(value.toString());
  if (!match) return null;
  const sign = match[1] === '-' ? -1n : 1n;
  const fraction = match[3] ?? '';
  const exponent = Number(match[4] ?? 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 400) return null;
  const decimalPlaces = fraction.length - exponent;
  let cents = BigInt(`${match[2]}${fraction}` || '0');
  if (decimalPlaces > 2) {
    const divisor = 10n ** BigInt(decimalPlaces - 2);
    if (cents % divisor !== 0n) return null;
    cents /= divisor;
  } else {
    cents *= 10n ** BigInt(2 - decimalPlaces);
  }
  cents *= sign;
  if (cents > BigInt(Number.MAX_SAFE_INTEGER) || cents < BigInt(Number.MIN_SAFE_INTEGER)) return null;
  return Number(cents);
}

function numericConstraintError(property: PropDef, value: number): string | null {
  return validateNumericConstraint(
    {
      name: property.name,
      min: property.min ?? property.format?.min,
      max: property.max ?? property.format?.max,
      step: property.step ?? property.format?.step,
    },
    value,
  )?.message ?? null;
}

export function planCurrencyDistribution(
  state: WorkspaceState,
  databaseId: PageId,
  rowId: PageId,
  action: DatabaseDistributeCurrencyActionDef,
  newId: () => PageId,
  now: number,
): Result<CurrencyDistributionPlan> {
  const databasePage = state.pages[databaseId];
  const sourceRow = state.pages[rowId];
  const database = databasePage?.kind === 'database' ? databasePage.database : undefined;
  if (!database || !sourceRow || sourceRow.parentId !== databaseId || isEffectivelyTrashed(state.pages, rowId) ||
    isEffectivelyTrashed(state.pages, databaseId))
    return fail('This action, table, or source row is no longer available.');
  const schemaIssue = tableActionDefinitionIssue(action, database.properties);
  if (schemaIssue) return fail(schemaIssue);

  const totalProperty = database.properties.find((property) => property.id === action.totalProp)!;
  const countProperty = database.properties.find((property) => property.id === action.countProp)!;
  const amountProperty = database.properties.find((property) => property.id === action.amountProp)!;
  if (currencyCodeForProperty(totalProperty) !== currencyCodeForProperty(amountProperty))
    return fail('The total and amount columns must use the same currency.');

  const total = sourceRow.properties[action.totalProp];
  if (typeof total !== 'number') return fail(`${totalProperty.name} must contain a currency amount.`);
  const totalInputError = numericConstraintError(totalProperty, total);
  if (totalInputError) return fail(totalInputError);
  const totalCents = currencyNumberToCents(total);
  if (totalCents === null) return fail(`${totalProperty.name} must use exact cents and fit the safe numeric range.`);

  const rawCount = sourceRow.properties[action.countProp];
  if (typeof rawCount !== 'number' || !Number.isInteger(rawCount))
    return fail(`${countProperty.name} must be a whole number of rows.`);
  const countError = numericConstraintError(countProperty, rawCount);
  if (countError) return fail(countError);
  if (rawCount < 1 || rawCount > MAX_CURRENCY_DISTRIBUTION_ROWS)
    return fail(`The number of rows must be from 1 to ${MAX_CURRENCY_DISTRIBUTION_ROWS}.`);

  const centDistribution = distributeCurrencyCentsWithFallback(totalCents, rawCount);
  if (!centDistribution) return fail('The currency amount could not be divided safely.');
  const { amountsCents, usedRemainderFallback } = centDistribution;
  const amountValues = amountsCents.map((cents) => cents / 100);
  for (const [index, value] of amountValues.entries()) {
    if (currencyNumberToCents(value) !== amountsCents[index])
      return fail('The currency amount is too large to preserve exact cents.');
    const error = numericConstraintError(amountProperty, value);
    if (error) return fail(error);
  }

  const rows = amountValues.map((value, index) => ({
    id: newId(),
    title: `${action.name} ${index + 1}`.slice(0, 200),
    properties: { [action.amountProp]: value },
  }));
  const operation = planInsertRowsAfter(state, databaseId, rowId, rows, now);
  if (!operation.ok) return operation;
  let automatedState = state;
  for (const command of operation.value.commands) {
    const applied = applyCommand(automatedState, command);
    if (!applied.ok) return fail(applied.error);
    automatedState = applied.value.state;
  }
  for (const [rowIndex, id] of operation.value.rowIds.entries()) {
    const insertedRow = automatedState.pages[id];
    if (!insertedRow) return fail('A generated row could not be simulated safely.');
    const automated = automationValues(database, {}, insertedRow.properties, '');
    if (Object.keys(automated).length > 0) {
      const applied = applyCommand(automatedState, {
        type: 'page.setProperties',
        id,
        values: automated,
        now,
      });
      if (!applied.ok) return fail(applied.error);
      automatedState = applied.value.state;
    }
    const finalAmount = automatedState.pages[id]?.properties[action.amountProp];
    if (typeof finalAmount !== 'number' || currencyNumberToCents(finalAmount) !== amountsCents[rowIndex])
      return fail('A table automation would change one of the distributed amounts.');
  }
  return ok({ operation: operation.value, totalCents, amountsCents, amountValues, usedRemainderFallback });
}
