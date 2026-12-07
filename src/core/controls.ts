import { isValidCivilDate } from './dateTimeDuration';
import { isRecord } from './doc';
import type { NamedControlDef, NamedControlFormat, NamedControlType, NamedControlValue } from './model';
import { validateNumericConstraint } from './numberFormatting';

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const CONTROL_TYPES = new Set<NamedControlType>(['text', 'number', 'slider', 'checkbox', 'date']);
const MAX_CONTROLS = 100;
const MAX_VALUE_LENGTH = 20_000;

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
    case 'slider': {
      if (typeof value !== 'number' || !Number.isFinite(value))
        return 'Numeric controls need a finite number.';
      const format = control.format ?? {};
      const bounds =
        control.type === 'slider'
          ? { min: format.min ?? 0, max: format.max ?? 100, step: format.step }
          : format;
      return validateNumericConstraint({ name: control.name, ...bounds }, value as number)?.message ?? null;
    }
    case 'checkbox':
      return typeof value === 'boolean' ? null : 'Checkbox controls need true, false, or blank.';
    case 'date':
      return typeof value === 'string' && (value === '' || isValidCivilDate(value))
        ? null
        : 'Date controls need a real date.';
  }
}

/** Validates the effective bounds even when a scalar control has no current value yet. */
export function namedControlConfigurationError(control: NamedControlDef): string | null {
  if (control.type !== 'slider') return null;
  const min = control.format?.min ?? 0;
  const max = control.format?.max ?? 100;
  return min <= max ? null : `${control.name} must have a maximum greater than or equal to its minimum.`;
}

/** Accept the scalar controls from T23, including its inert empty options array. */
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
          !['id', 'name', 'type', 'textFormat', 'value', 'defaultValue', 'options', 'format'].includes(key),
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
    if (item.options !== undefined && (!Array.isArray(item.options) || item.options.length !== 0))
      return null;
    const format = normalizeNamedControlFormat(item.format);
    if (item.format !== undefined && format === null) return null;
    const value = normalizeNamedControlValue(type, item.value);
    const defaultValue = normalizeNamedControlValue(type, item.defaultValue);
    if (value === undefined || defaultValue === undefined) return null;

    const control: NamedControlDef = {
      id: item.id,
      name: item.name.trim(),
      type,
      ...(item.options !== undefined ? { options: [] } : {}),
      ...(item.textFormat !== undefined ? { textFormat: item.textFormat } : {}),
      ...(format !== null ? { format } : {}),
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
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    case 'checkbox':
      return typeof value === 'boolean' ? value : undefined;
    case 'date':
      return typeof value === 'string' ? value : undefined;
  }
}

function normalizeNamedControlFormat(raw: unknown): NamedControlFormat | null {
  if (raw === undefined) return null;
  if (!isRecord(raw) || Object.keys(raw).some((key) => !['min', 'max', 'step'].includes(key))) return null;
  const format: NamedControlFormat = {};
  for (const key of ['min', 'max', 'step'] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    if (key === 'step' ? value < 1e-9 || value > 1e12 : value < -1e12 || value > 1e12) return null;
    format[key] = value;
  }
  if (format.min !== undefined && format.max !== undefined && format.min > format.max) return null;
  return format;
}
