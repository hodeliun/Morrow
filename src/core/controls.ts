import { isValidCivilDate } from './dateTimeDuration';
import { isRecord } from './doc';
import type {
  ColorName,
  NamedControlDef,
  NamedControlFormat,
  NamedControlType,
  NamedControlValue,
  SelectOption,
  WorkspaceState,
} from './model';
import { COLORS } from './model';
import { validateNumericConstraint } from './numberFormatting';
import { isEffectivelyTrashed } from './tree';

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const CONTROL_TYPES = new Set<NamedControlType>([
  'text',
  'number',
  'slider',
  'scale',
  'progress',
  'checkbox',
  'date',
  'dateRange',
  'select',
  'multiSelect',
  'relation',
]);
const MAX_CONTROLS = 100;
const MAX_VALUE_LENGTH = 20_000;
const MAX_OPTIONS = 100;
const MAX_RELATION_ROWS = 500;
const CONTROL_STEP_TOLERANCE = 1e-8;

export type BoundedNumericNamedControlType = Extract<NamedControlType, 'scale' | 'progress'>;

export function defaultBoundedNumericControlFormat(type: BoundedNumericNamedControlType): NamedControlFormat {
  return type === 'scale'
    ? { min: 1, max: 5, step: 1, scaleIcon: 'star', color: 'blue', showValue: true }
    : { min: 0, max: 100, step: 1, color: 'blue', showValue: true };
}

export function boundedNumericControlFormatError(
  type: BoundedNumericNamedControlType,
  format: NamedControlFormat | undefined,
): string | null {
  const { min, max, step } = format ?? {};
  if (
    typeof min !== 'number' ||
    !Number.isFinite(min) ||
    typeof max !== 'number' ||
    !Number.isFinite(max) ||
    typeof step !== 'number' ||
    !Number.isFinite(step) ||
    step <= 0
  )
    return 'Scale and progress controls need explicit finite minimum, maximum, and positive step values.';
  if (max <= min) return 'The numeric control maximum must be greater than its minimum.';
  if (type === 'scale' && ![min, max, step].every(Number.isInteger))
    return 'Scale minimum, maximum, and step must be whole numbers.';
  const stepCount = (max - min) / step;
  if (!Number.isFinite(stepCount) || Math.abs(stepCount - Math.round(stepCount)) > CONTROL_STEP_TOLERANCE)
    return 'The numeric control step must divide its configured range.';
  return null;
}

export function namedControlValueError(control: NamedControlDef, value: unknown): string | null {
  const configurationError = namedControlConfigurationError(control);
  if (configurationError) return configurationError;
  if (value === null) return null;
  switch (control.type) {
    case 'text':
      if (typeof value !== 'string' || value.length > MAX_VALUE_LENGTH)
        return 'Text controls need text up to 20,000 characters.';
      if (control.textFormat === 'email' && value !== '' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))
        return 'Enter a valid email address.';
      return null;
    case 'number':
    case 'slider':
    case 'scale':
    case 'progress': {
      if (typeof value !== 'number' || !Number.isFinite(value))
        return 'Numeric controls need a finite number.';
      const format = control.format ?? {};
      const bounds =
        control.type === 'slider'
          ? { min: format.min ?? 0, max: format.max ?? 100, step: format.step }
          : control.type === 'scale'
            ? { min: format.min ?? 1, max: format.max ?? 5, step: format.step ?? 1 }
            : control.type === 'progress'
              ? { min: format.min ?? 0, max: format.max ?? 100, step: format.step ?? 1 }
              : format;
      return validateNumericConstraint({ name: control.name, ...bounds }, value)?.message ?? null;
    }
    case 'checkbox':
      return typeof value === 'boolean' ? null : 'Checkbox controls need true, false, or blank.';
    case 'date':
      return typeof value === 'string' && (value === '' || isValidCivilDate(value))
        ? null
        : 'Date controls need a real date.';
    case 'dateRange':
      return Array.isArray(value) &&
        value.length === 2 &&
        value.every((date) => typeof date === 'string' && isValidCivilDate(date)) &&
        value[0]! <= value[1]!
        ? null
        : 'Date range controls need two ordered real dates.';
    case 'select':
      return typeof value === 'string' && (control.options ?? []).some((option) => option.id === value)
        ? null
        : 'Select controls need one of their configured option IDs.';
    case 'multiSelect':
      return Array.isArray(value) &&
        value.length <= MAX_OPTIONS &&
        new Set(value).size === value.length &&
        value.every(
          (id) => typeof id === 'string' && (control.options ?? []).some((option) => option.id === id),
        )
        ? null
        : 'Multi-select controls need a unique list of configured option IDs.';
    case 'relation': {
      const multiple = control.relation?.multiple === true;
      const ids = Array.isArray(value) ? value : typeof value === 'string' ? [value] : null;
      if (
        !ids ||
        (!multiple && ids.length > 1) ||
        ids.length > MAX_RELATION_ROWS ||
        new Set(ids).size !== ids.length ||
        ids.some((id) => typeof id !== 'string' || !ID_PATTERN.test(id))
      )
        return multiple ? 'Relation controls need a list of row IDs.' : 'Relation controls need one row ID.';
      return null;
    }
  }
}
/** Validates the effective bounds and metadata even when a control has no current value yet. */
export function namedControlConfigurationError(control: NamedControlDef): string | null {
  const optionsError = namedControlOptionsError(control.options);
  if (optionsError) return optionsError;
  if (control.type !== 'select' && control.type !== 'multiSelect' && (control.options ?? []).length > 0)
    return 'Only select controls can have configured options.';
  if (control.type === 'relation') {
    const relation = control.relation;
    if (
      !relation ||
      (relation.targetDatabaseId !== null && !ID_PATTERN.test(relation.targetDatabaseId)) ||
      typeof relation.multiple !== 'boolean'
    )
      return 'Relation controls need a valid target database and cardinality.';
  } else if (control.relation !== undefined) {
    return 'Only relation controls can have a target database.';
  }
  const numericType = ['number', 'slider', 'scale', 'progress'].includes(control.type);
  if (!numericType && control.format !== undefined)
    return 'Only numeric controls can have numeric format constraints.';
  if (control.type !== 'scale' && control.format?.scaleIcon !== undefined)
    return 'Only scale controls can configure a scale icon.';
  if (
    control.type !== 'scale' &&
    control.type !== 'progress' &&
    (control.format?.color !== undefined || control.format?.showValue !== undefined)
  )
    return 'Only scale and progress controls can configure their display.';
  if (control.type === 'scale' || control.type === 'progress')
    return boundedNumericControlFormatError(control.type, control.format);
  if (control.type !== 'slider') return null;
  const min = control.format?.min ?? 0;
  const max = control.format?.max ?? 100;
  return min <= max ? null : `${control.name} must have a maximum greater than or equal to its minimum.`;
}

/** State-aware relation validation uses database and row IDs, never their display names. */
export function namedControlValueErrorInState(
  control: NamedControlDef,
  value: unknown,
  state: WorkspaceState,
): string | null {
  const error = namedControlValueError(control, value);
  if (error || control.type !== 'relation' || value === null) return error;
  const targetId = control.relation?.targetDatabaseId;
  const target = targetId ? state.pages[targetId] : undefined;
  if (
    !targetId ||
    !target ||
    target.kind !== 'database' ||
    !target.database ||
    isEffectivelyTrashed(state.pages, targetId)
  )
    return 'Choose an available database for this relation control.';
  const ids = Array.isArray(value) ? value : [value];
  if (
    ids.some(
      (id) =>
        typeof id !== 'string' ||
        !state.pages[id] ||
        state.pages[id]!.parentId !== targetId ||
        isEffectivelyTrashed(state.pages, id),
    )
  )
    return 'Relation control values must be rows in their selected database.';
  return null;
}

export function namedControlValuesEqual(first: NamedControlValue, second: NamedControlValue): boolean {
  if (first === second) return true;
  if (!Array.isArray(first) || !Array.isArray(second) || first.length !== second.length) return false;
  return first.every((value, index) => value === second[index]);
}

/** Accept the scalar controls from T23, including their inert empty options array. */
export function normalizeNamedControls(raw: unknown): NamedControlDef[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_CONTROLS) return null;
  const controls: NamedControlDef[] = [];
  const ids = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) return null;
    if (
      Object.keys(item).some(
        (key) =>
          ![
            'id',
            'name',
            'type',
            'textFormat',
            'value',
            'defaultValue',
            'options',
            'format',
            'relation',
          ].includes(key),
      )
    )
      return null;
    if (typeof item.id !== 'string' || !ID_PATTERN.test(item.id) || ids.has(item.id)) return null;
    if (typeof item.name !== 'string' || !item.name.trim() || item.name.trim().length > 100) return null;
    if (!CONTROL_TYPES.has(item.type as NamedControlType)) return null;
    const type = item.type as NamedControlType;
    if (
      item.textFormat !== undefined &&
      (type !== 'text' || (item.textFormat !== 'plain' && item.textFormat !== 'email'))
    )
      return null;
    const options = item.options === undefined ? undefined : normalizeNamedControlOptions(item.options);
    if (item.options !== undefined && options === null) return null;
    const format = normalizeNamedControlFormat(item.format, type);
    if (item.format !== undefined && format === null) return null;
    const relation = item.relation === undefined ? undefined : normalizeNamedControlRelation(item.relation);
    if (type === 'relation' && relation === undefined) return null;
    if (item.relation !== undefined && relation === undefined) return null;
    const value = normalizeNamedControlValue(type, item.value);
    const defaultValue = normalizeNamedControlValue(type, item.defaultValue);
    if (value === undefined || defaultValue === undefined) return null;

    const control: NamedControlDef = {
      id: item.id,
      name: item.name.trim(),
      type,
      ...(options ? { options } : {}),
      ...(item.textFormat !== undefined ? { textFormat: item.textFormat } : {}),
      ...(format !== null ? { format } : {}),
      ...(relation !== undefined ? { relation } : {}),
      value,
      defaultValue,
    };
    if (
      namedControlValueError(control, control.value) ||
      namedControlValueError(control, control.defaultValue)
    )
      return null;
    controls.push(control);
    ids.add(item.id);
  }
  return controls;
}

function normalizeNamedControlValue(type: NamedControlType, value: unknown): NamedControlValue | undefined {
  if (value === null) return null;
  switch (type) {
    case 'text':
      return typeof value === 'string' && value.length <= MAX_VALUE_LENGTH ? value : undefined;
    case 'number':
    case 'slider':
    case 'scale':
    case 'progress':
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    case 'checkbox':
      return typeof value === 'boolean' ? value : undefined;
    case 'date':
      return typeof value === 'string' ? value : undefined;
    case 'dateRange':
      return Array.isArray(value) && value.length === 2 && value.every((date) => typeof date === 'string')
        ? [value[0]!, value[1]!]
        : undefined;
    case 'select':
      return typeof value === 'string' && ID_PATTERN.test(value) ? value : undefined;
    case 'multiSelect':
      return isIdList(value, MAX_OPTIONS) ? [...value] : undefined;
    case 'relation':
      if (typeof value === 'string') return ID_PATTERN.test(value) ? value : undefined;
      return isIdList(value, MAX_RELATION_ROWS) ? [...value] : undefined;
  }
}

function isIdList(value: unknown, maximum: number): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= maximum &&
    value.every((item) => typeof item === 'string' && ID_PATTERN.test(item)) &&
    new Set(value).size === value.length
  );
}

function normalizeNamedControlOptions(raw: unknown): SelectOption[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_OPTIONS) return null;
  const options: SelectOption[] = [];
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const item of raw) {
    if (
      !isRecord(item) ||
      Object.keys(item).some((key) => !['id', 'name', 'color'].includes(key)) ||
      typeof item.id !== 'string' ||
      !ID_PATTERN.test(item.id) ||
      ids.has(item.id) ||
      typeof item.name !== 'string' ||
      !item.name.trim() ||
      item.name.trim().length > 100 ||
      !COLORS.includes(item.color as (typeof COLORS)[number])
    )
      return null;
    const name = item.name.trim();
    const foldedName = name.toLocaleLowerCase();
    if (names.has(foldedName)) return null;
    options.push({ id: item.id, name, color: item.color as SelectOption['color'] });
    ids.add(item.id);
    names.add(foldedName);
  }
  return options;
}

function namedControlOptionsError(options: NamedControlDef['options']): string | null {
  if (options === undefined) return null;
  return normalizeNamedControlOptions(options) ? null : 'Select controls need valid, uniquely named options.';
}

function normalizeNamedControlRelation(raw: unknown): NamedControlDef['relation'] | undefined {
  if (
    !isRecord(raw) ||
    Object.keys(raw).some((key) => !['targetDatabaseId', 'multiple'].includes(key)) ||
    (raw.targetDatabaseId !== null &&
      (typeof raw.targetDatabaseId !== 'string' || !ID_PATTERN.test(raw.targetDatabaseId))) ||
    typeof raw.multiple !== 'boolean'
  )
    return undefined;
  return { targetDatabaseId: raw.targetDatabaseId as string | null, multiple: raw.multiple };
}

function normalizeNamedControlFormat(raw: unknown, type: NamedControlType): NamedControlFormat | null {
  if (raw === undefined) return null;
  const allowedKeys = ['min', 'max', 'step', 'scaleIcon', 'color', 'showValue'];
  if (!isRecord(raw) || Object.keys(raw).some((key) => !allowedKeys.includes(key))) return null;
  if (
    raw.scaleIcon !== undefined &&
    (type !== 'scale' || (raw.scaleIcon !== 'star' && raw.scaleIcon !== 'number'))
  )
    return null;
  if (
    raw.color !== undefined &&
    ((type !== 'scale' && type !== 'progress') || !COLORS.includes(raw.color as ColorName))
  )
    return null;
  if (
    raw.showValue !== undefined &&
    ((type !== 'scale' && type !== 'progress') || typeof raw.showValue !== 'boolean')
  )
    return null;
  const format: NamedControlFormat = {};
  for (const key of ['min', 'max', 'step'] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    if (key === 'step' ? value < 1e-9 || value > 1e12 : value < -1e12 || value > 1e12) return null;
    format[key] = value;
  }
  if (raw.scaleIcon !== undefined) format.scaleIcon = raw.scaleIcon;
  if (raw.color !== undefined) format.color = raw.color as ColorName;
  if (raw.showValue !== undefined) format.showValue = raw.showValue;
  if (format.min !== undefined && format.max !== undefined && format.min > format.max) return null;
  return format;
}
