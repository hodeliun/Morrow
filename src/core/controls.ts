import { isRecord } from './doc';
import type { NamedControlDef } from './model';

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_CONTROLS = 100;
const MAX_VALUE_LENGTH = 20_000;

export function namedControlValueError(control: NamedControlDef, value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > MAX_VALUE_LENGTH)
    return 'Text controls need text up to 20,000 characters.';
  if (control.textFormat === 'email' && value !== '' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))
    return 'Enter a valid email address.';
  return null;
}

/** Accept the text controls used by this release and the inert empty options array from T23. */
export function normalizeNamedControls(raw: unknown): NamedControlDef[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_CONTROLS) return null;
  const controls: NamedControlDef[] = [];
  const ids = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) return null;
    if (Object.keys(item).some((key) => !['id', 'name', 'type', 'textFormat', 'value', 'defaultValue', 'options'].includes(key)))
      return null;
    if (typeof item.id !== 'string' || !ID_PATTERN.test(item.id) || ids.has(item.id)) return null;
    if (typeof item.name !== 'string' || !item.name.trim() || item.name.trim().length > 100) return null;
    if (item.type !== 'text') return null;
    if (item.options !== undefined && (!Array.isArray(item.options) || item.options.length !== 0)) return null;
    if (item.textFormat !== undefined && item.textFormat !== 'plain' && item.textFormat !== 'email') return null;
    if (!(item.value === null || typeof item.value === 'string') ||
        !(item.defaultValue === null || typeof item.defaultValue === 'string')) return null;
    const control: NamedControlDef = {
      id: item.id,
      name: item.name.trim(),
      type: 'text',
      ...(item.options !== undefined ? { options: [] } : {}),
      ...(item.textFormat !== undefined ? { textFormat: item.textFormat } : {}),
      value: item.value,
      defaultValue: item.defaultValue,
    };
    if (namedControlValueError(control, control.value) || namedControlValueError(control, control.defaultValue)) return null;
    controls.push(control);
    ids.add(item.id);
  }
  return controls;
}
