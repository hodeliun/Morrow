import type { DatabaseActionDef, PropDef } from './model';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_ACTIONS = 20;
const CREATE_ROW_KEYS = new Set(['id', 'name', 'type', 'disabledWhen']);
const DISTRIBUTE_CURRENCY_KEYS = new Set([
  'id',
  'name',
  'type',
  'disabledWhen',
  'totalProp',
  'countProp',
  'amountProp',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(record: Record<string, unknown>, keys: ReadonlySet<string>): boolean {
  return Object.keys(record).every((key) => keys.has(key));
}

export function isCurrencyNumberProperty(property: PropDef | undefined): property is PropDef & { type: 'number' } {
  if (!property || property.type !== 'number') return false;
  const code = property.currency ?? property.format?.currency;
  return Boolean(
    (property.display === 'currency' || typeof code === 'string') &&
      (code === undefined || typeof code === 'string'),
  );
}

export function currencyCodeForProperty(property: PropDef | undefined): string {
  const code = typeof property?.currency === 'string'
    ? property.currency
    : typeof property?.format?.currency === 'string'
      ? property.format.currency
      : '';
  return code.trim().toUpperCase() || 'USD';
}

export function currencyNumberPrecision(property: PropDef): number {
  return property.precision ?? property.format?.precision ?? 2;
}

function editableCurrencyProperty(property: PropDef | undefined): property is PropDef & { type: 'number' } {
  return isCurrencyNumberProperty(property) &&
    property.fillMode !== 'calculated' &&
    currencyNumberPrecision(property) === 2;
}

export function tableActionDefinitionIssue(raw: unknown, properties: readonly PropDef[]): string | null {
  if (!isRecord(raw)) return 'A table action is not a supported object.';
  if (typeof raw.id !== 'string' || !ID.test(raw.id) || typeof raw.name !== 'string' ||
    !raw.name.trim() || /[\r\n\t]/.test(raw.name) || raw.name.length > 80) {
    return 'A table action uses an unsupported identifier or name.';
  }

  const allowedKeys = raw.type === 'createRow'
    ? CREATE_ROW_KEYS
    : raw.type === 'distributeCurrency'
      ? DISTRIBUTE_CURRENCY_KEYS
      : null;
  if (!allowedKeys || !hasOnlyKeys(raw, allowedKeys))
    return 'A table action has fields or an operation this version cannot preserve.';

  if (raw.disabledWhen !== undefined) {
    const condition = raw.disabledWhen;
    if (
      !isRecord(condition) || !hasOnlyKeys(condition, new Set(['prop', 'op', 'value'])) ||
      typeof condition.prop !== 'string' || !ID.test(condition.prop) ||
      !properties.some((property) => property.id === condition.prop && property.type === 'checkbox') ||
      (condition.op !== 'checked' && condition.op !== 'unchecked') || condition.value !== null
    ) return 'A table action condition uses a format this version cannot preserve.';
  }

  if (raw.type === 'createRow') return null;

  if (
    typeof raw.totalProp !== 'string' || !ID.test(raw.totalProp) ||
    typeof raw.countProp !== 'string' || !ID.test(raw.countProp) ||
    typeof raw.amountProp !== 'string' || !ID.test(raw.amountProp) ||
    raw.countProp === raw.totalProp || raw.countProp === raw.amountProp
  ) return 'A currency distribution action uses unsupported column references.';

  const total = properties.find((property) => property.id === raw.totalProp);
  const count = properties.find((property) => property.id === raw.countProp);
  const amount = properties.find((property) => property.id === raw.amountProp);
  if (
    !editableCurrencyProperty(total) ||
    !count || count.type !== 'number' || count.fillMode === 'calculated' || count.display !== undefined ||
    count.currency !== undefined || count.format?.currency !== undefined ||
    !editableCurrencyProperty(amount)
  ) return 'A currency distribution action needs editable two-decimal currency columns and a numeric count column.';
  if (currencyCodeForProperty(total) !== currencyCodeForProperty(amount))
    return 'A currency distribution action needs total and amount columns with the same currency.';
  return null;
}

export function tableActionsIssue(raw: unknown, properties: readonly PropDef[]): string | null {
  if (raw === undefined) return null;
  if (!Array.isArray(raw)) return 'The database actions are not in a supported format.';
  if (raw.length > MAX_ACTIONS) return 'The database has more table actions than this version can preserve.';
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const action of raw) {
    const issue = tableActionDefinitionIssue(action, properties);
    if (issue) return issue;
    const record = action as Record<string, unknown>;
    const id = record.id as string;
    const name = (record.name as string).trim().toLowerCase();
    if (ids.has(id) || names.has(name)) return 'Table action identifiers and names must be unique.';
    ids.add(id);
    names.add(name);
  }
  return null;
}

export function normalizeDatabaseAction(raw: unknown, properties: readonly PropDef[]): DatabaseActionDef | null {
  if (tableActionDefinitionIssue(raw, properties)) return null;
  const record = raw as Record<string, unknown>;
  const name = (record.name as string).replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
  const disabledWhen = isRecord(record.disabledWhen) ? record.disabledWhen : null;
  const condition = disabledWhen
    ? {
        prop: disabledWhen.prop as string,
        op: disabledWhen.op as 'checked' | 'unchecked',
        value: null as null,
      }
    : undefined;
  const common = {
    id: record.id as string,
    name,
    ...(condition ? { disabledWhen: condition } : {}),
  };
  return record.type === 'createRow'
    ? { ...common, type: 'createRow' }
    : {
        ...common,
        type: 'distributeCurrency',
        totalProp: record.totalProp as string,
        countProp: record.countProp as string,
        amountProp: record.amountProp as string,
      };
}
