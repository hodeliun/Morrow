import { boundedNumericControlFormatError } from './controls';
import { formatFormulaNumber, validateNumericConstraint } from './numberFormatting';
import { formulaDateKeyToUtcDate } from './dateTimeDuration';
import { formulaBindingsMatchSyntaxRoles } from './namedReferenceNetwork';
import { COLORS, DURATION_UNITS, isValidCurrencyCode, isValidTimeZone } from './model';
import type { FormulaReferenceBinding, NamedControlFormat } from './model';
import type { FormulaRuntimeValue } from './legacyFormula';

/** One encoded-size cap is shared by persistence and the safety gate. */
export const MAX_INLINE_FORMULA_MARKER_LENGTH = 30_000;
export const MAX_INLINE_FORMULA_BINDINGS = 256;

const INLINE_FORMULA_FIELDS = new Set([
  'resultId',
  'pageId',
  'name',
  'formula',
  'bindings',
  'outputType',
  'format',
]);
const OUTPUT_TYPES = new Set([
  'auto',
  'text',
  'number',
  'currency',
  'percent',
  'scale',
  'progress',
  'date',
  'checkbox',
]);
const FORMAT_FIELDS = new Set([
  'currency',
  'locale',
  'dateStyle',
  'timeStyle',
  'timeZone',
  'durationUnit',
  'precision',
  'negativeFormat',
  'min',
  'max',
  'step',
  'scaleIcon',
  'showValue',
  'color',
  'linkLabel',
]);
const DATE_STYLES = new Set(['full', 'long', 'medium', 'short']);
const SCALE_ICONS = new Set(['star', 'number']);

export interface InlineFormulaAttrs {
  resultId: string;
  pageId: string;
  /** Empty string is the supported representation of an unnamed result. */
  name: string;
  formula: string;
  bindings: FormulaReferenceBinding[];
  outputType: string;
  format: Record<string, unknown>;
}

export function isInlineFormulaAttrs(value: unknown): value is InlineFormulaAttrs {
  if (!isRecord(value) || Object.keys(value).some((key) => !INLINE_FORMULA_FIELDS.has(key))) return false;
  const attrs = value;
  return (
    Object.keys(attrs).length === INLINE_FORMULA_FIELDS.size &&
    typeof attrs.resultId === 'string' &&
    /^[A-Za-z0-9_-]{1,64}$/.test(attrs.resultId) &&
    typeof attrs.pageId === 'string' &&
    /^[A-Za-z0-9_-]{1,64}$/.test(attrs.pageId) &&
    typeof attrs.name === 'string' &&
    attrs.name.length <= 100 &&
    isSafeText(attrs.name, true) &&
    typeof attrs.formula === 'string' &&
    attrs.formula.length <= 2000 &&
    isSafeText(attrs.formula, false) &&
    isInlineFormulaBindings(attrs.formula, attrs.bindings) &&
    typeof attrs.outputType === 'string' &&
    OUTPUT_TYPES.has(attrs.outputType) &&
    isSupportedFormat(attrs.format, attrs.outputType)
  );
}

function isInlineFormulaBindings(formula: string, value: unknown): value is FormulaReferenceBinding[] {
  if (!Array.isArray(value) || value.length > MAX_INLINE_FORMULA_BINDINGS) return false;
  const spans: Array<{ start: number; end: number }> = [];
  for (const item of value) {
    if (!isRecord(item)) return false;
    const { start, end, source, kind } = item;
    if (
      typeof start !== 'number' ||
      !Number.isInteger(start) ||
      typeof end !== 'number' ||
      !Number.isInteger(end) ||
      start < 0 ||
      end <= start ||
      end > formula.length ||
      typeof source !== 'string' ||
      source.length > 256 ||
      formula.slice(start, end) !== source
    )
      return false;

    const id = (candidate: unknown) => typeof candidate === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(candidate);
    const fields = Object.keys(item).sort().join(',');
    if (kind === 'database') {
      if (fields !== 'databaseId,end,kind,source,start' || !id(item.databaseId)) return false;
    } else if (kind === 'property') {
      if (fields !== 'databaseId,end,kind,propertyId,source,start' || !id(item.databaseId) || !id(item.propertyId))
        return false;
    } else if (kind === 'control') {
      if (fields !== 'controlId,end,kind,pageId,source,start' || !id(item.pageId) || !id(item.controlId)) return false;
    } else if (kind === 'result') {
      if (fields !== 'end,kind,pageId,resultId,source,start' || !id(item.pageId) || !id(item.resultId)) return false;
    } else if (kind === 'ambiguous') {
      if (fields !== 'end,kind,pageId,source,start' || !id(item.pageId)) return false;
    } else return false;
    spans.push({ start, end });
  }
  spans.sort((left, right) => left.start - right.start || left.end - right.end);
  return (
    spans.every((span, index) => index === 0 || spans[index - 1]!.end <= span.start) &&
    formulaBindingsMatchSyntaxRoles(formula, value as FormulaReferenceBinding[])
  );
}

export function encodeInlineFormulaAttrs(value: unknown): string | null {
  if (!isInlineFormulaAttrs(value)) return null;
  try {
    const encoded = encodeURIComponent(JSON.stringify(value)).replaceAll("'", '%27');
    return encoded.length <= MAX_INLINE_FORMULA_MARKER_LENGTH ? encoded : null;
  } catch {
    return null;
  }
}

export function decodeInlineFormulaAttrs(raw: string | null | undefined): InlineFormulaAttrs | null {
  if (!raw || raw.length > MAX_INLINE_FORMULA_MARKER_LENGTH) return null;
  try {
    const value: unknown = JSON.parse(decodeURIComponent(raw));
    return isInlineFormulaAttrs(value) ? value : null;
  } catch {
    return null;
  }
}

export function inlineFormulaMarkerFromHtml(html: string): InlineFormulaAttrs | null {
  const match = /^<span\s+data-morrow-result=["']([^"']*)["']\s*>$/i.exec(html.trim());
  return match ? decodeInlineFormulaAttrs(match[1]) : null;
}

/** Restores accepted source spans when their formula attributes have not changed. */
export function preserveInlineFormulaSourceFromTokens(
  sourceBody: string,
  serializedBody: string,
  scan: (markdown: string) => { spans: ActiveInlineFormulaMarker[]; count: number },
): string {
  const sourceMarkers = scan(sourceBody).spans;
  if (sourceMarkers.length === 0) return serializedBody;

  const originals = new Map<string, ActiveInlineFormulaMarker[]>();
  for (const marker of sourceMarkers) {
    const key = inlineFormulaIdentity(marker.attrs);
    originals.set(key, [...(originals.get(key) ?? []), marker]);
  }

  const generated = scan(serializedBody).spans;
  if (generated.length === 0) return serializedBody;
  let output = '';
  let cursor = 0;
  for (const marker of generated) {
    output += serializedBody.slice(cursor, marker.start);
    const original = originals.get(inlineFormulaIdentity(marker.attrs))?.shift();
    output += original ? mergeRawFormulaMarker(original, marker) : marker.raw;
    cursor = marker.end;
  }
  return output + serializedBody.slice(cursor);
}

export interface ActiveInlineFormulaMarker {
  start: number;
  end: number;
  raw: string;
  openTag: string;
  fallback: string;
  closeTag: string;
  attrs: InlineFormulaAttrs;
}

function inlineFormulaIdentity(attrs: InlineFormulaAttrs): string {
  return JSON.stringify([attrs.pageId, attrs.resultId]);
}

function mergeRawFormulaMarker(
  original: ActiveInlineFormulaMarker,
  generated: ActiveInlineFormulaMarker,
): string {
  if (stableValue(original.attrs) === stableValue(generated.attrs)) return original.raw;
  const generatedPayload = markerPayload(generated.openTag);
  if (generatedPayload === null) return generated.raw;
  const payload = updatedPayload(original, generated, generatedPayload);
  const openTag = replaceMarkerPayload(original.openTag, payload);
  const fallback = original.attrs.name === generated.attrs.name ? original.fallback : generated.fallback;
  return `${openTag}${fallback}${original.closeTag}`;
}

function markerPayload(openTag: string): string | null {
  return /^<span\s+data-morrow-result=(["'])([^"']*)\1\s*>$/i.exec(openTag)?.[2] ?? null;
}

function replaceMarkerPayload(openTag: string, payload: string): string {
  const match = /^<span\s+data-morrow-result=(["'])([^"']*)\1\s*>$/i.exec(openTag);
  if (!match) return openTag;
  const valueStart = openTag.indexOf(match[2]!, openTag.indexOf('=') + 1);
  if (valueStart === -1) return openTag;
  return `${openTag.slice(0, valueStart)}${payload}${openTag.slice(valueStart + match[2]!.length)}`;
}

function updatedPayload(
  original: ActiveInlineFormulaMarker,
  generated: ActiveInlineFormulaMarker,
  generatedPayload: string,
): string {
  const sourcePayload = markerPayload(original.openTag);
  if (sourcePayload === null) return generatedPayload;
  const onlyNameOrFormulaChanged =
    original.attrs.resultId === generated.attrs.resultId &&
    original.attrs.pageId === generated.attrs.pageId &&
    original.attrs.bindings.length === generated.attrs.bindings.length &&
    original.attrs.outputType === generated.attrs.outputType &&
    stableValue(original.attrs.format) === stableValue(generated.attrs.format);
  if (!onlyNameOrFormulaChanged) return generatedPayload;

  try {
    let json = decodeURIComponent(sourcePayload);
    if (original.attrs.name !== generated.attrs.name)
      json = replaceJsonStringField(json, 'name', generated.attrs.name);
    if (original.attrs.formula !== generated.attrs.formula)
      json = replaceJsonStringField(json, 'formula', generated.attrs.formula);
    const encoded = encodeURIComponent(json).replaceAll("'", '%27');
    return stableValue(decodeInlineFormulaAttrs(encoded)) === stableValue(generated.attrs)
      ? encoded
      : generatedPayload;
  } catch {
    return generatedPayload;
  }
}

function replaceJsonStringField(json: string, field: 'name' | 'formula', value: string): string {
  const pattern = new RegExp(`("${field}"\\s*:\\s*)"(?:\\\\.|[^"\\\\])*"`);
  return json.replace(pattern, (_match, prefix: string) => `${prefix}${JSON.stringify(value)}`);
}

function stableValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableValue).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableValue(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

/** Keeps blank results visible while preserving the meaningful values 0 and false. */
export function displayInlineFormulaValue(value: FormulaRuntimeValue): string {
  if (value === null || value === '') return '[]';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    return String(value);
  if (Array.isArray(value)) return value.length ? value.map(displayInlineFormulaValue).join(', ') : '[]';
  throw new Error('This inline result only displays scalar values and lists.');
}

export function presentInlineFormulaResult(
  formula: string,
  value: FormulaRuntimeValue,
  options: {
    outputType?: string;
    format?: Record<string, unknown>;
    locale?: string;
    checkedLabel?: string;
    uncheckedLabel?: string;
  } = {},
):
  | { status: 'unconfigured' }
  | {
      status: 'value';
      value: string;
      visual?:
        | { type: 'scale'; value: number; min: number; max: number; icon: 'star' | 'number'; color: string; showValue: boolean }
        | { type: 'progress'; value: number; min: number; max: number; color?: string };
    } {
  if (!formula.trim()) return { status: 'unconfigured' };
  if (value === null || value === '' || (Array.isArray(value) && value.length === 0))
    return { status: 'value', value: '[]' };

  const outputType = options.outputType ?? 'auto';
  const format = options.format ?? {};
  const locale = options.locale || 'pt-BR';
  if (outputType === 'number' || outputType === 'currency' || outputType === 'percent') {
    if (typeof value !== 'number' || !Number.isFinite(value))
      throw new Error(`A ${outputType} result must be a finite number.`);
    const style = outputType === 'currency' ? 'currency' : outputType === 'percent' ? 'percent' : 'decimal';
    return {
      status: 'value',
      value: formatFormulaNumber(
        value,
        format as Parameters<typeof formatFormulaNumber>[1],
        style,
        'pt-BR',
        2,
        'BRL',
      ),
    };
  }
  if (outputType === 'scale' || outputType === 'progress') {
    if (typeof value !== 'number' || !Number.isFinite(value))
      throw new Error(`A ${outputType} result must be a finite number.`);
    const min = typeof format.min === 'number' ? format.min : outputType === 'scale' ? 1 : 0;
    const max = typeof format.max === 'number' ? format.max : outputType === 'scale' ? 5 : 100;
    const step = typeof format.step === 'number' ? format.step : 1;
    if (outputType === 'scale' && boundedNumericControlFormatError('scale', { min, max, step }))
      throw new Error('Scale formatting is invalid.');
    if (max <= min) throw new Error('The numeric result range is invalid.');
    const constraint = validateNumericConstraint({ name: 'Result', min, max, step }, value);
    if (constraint) throw new Error(constraint.message);
    const display = formatFormulaNumber(value, format as Parameters<typeof formatFormulaNumber>[1], 'decimal', locale, 2);
    if (outputType === 'scale') {
      return {
        status: 'value',
        value: display,
        visual: {
          type: 'scale',
          value,
          min,
          max,
          icon: format.scaleIcon === 'number' ? 'number' : 'star',
          color: typeof format.color === 'string' ? format.color : 'blue',
          showValue: format.showValue !== false,
        },
      };
    }
    return {
      status: 'value',
      value: display,
      visual: {
        type: 'progress',
        value,
        min,
        max,
        ...(typeof format.color === 'string' ? { color: format.color } : {}),
      },
    };
  }
  if (outputType === 'checkbox') {
    if (typeof value !== 'boolean') throw new Error('A checkbox result must be true or false.');
    return {
      status: 'value',
      value: value ? (options.checkedLabel ?? 'Yes') : (options.uncheckedLabel ?? 'No'),
    };
  }
  if (outputType === 'date') {
    if (typeof value !== 'string') throw new Error('A date result must be a YYYY-MM-DD string.');
    const date = formulaDateKeyToUtcDate(value);
    if (!date) throw new Error('A date result must be a real YYYY-MM-DD date.');
    try {
      return {
        status: 'value',
        value: new Intl.DateTimeFormat(format.locale as string | undefined || locale, {
          dateStyle: (format.dateStyle as Intl.DateTimeFormatOptions['dateStyle']) ?? 'medium',
          ...(format.timeStyle ? { timeStyle: format.timeStyle as Intl.DateTimeFormatOptions['timeStyle'] } : {}),
          timeZone: (format.timeZone as string | undefined) ?? 'UTC',
        }).format(date),
      };
    } catch {
      throw new Error('The date format is invalid.');
    }
  }
  return { status: 'value', value: displayInlineFormulaValue(value) };
}

function isSupportedFormat(value: unknown, outputType: string): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  for (const [key, item] of Object.entries(value)) {
    if (!FORMAT_FIELDS.has(key)) return false;
    switch (key) {
      case 'currency':
        if (typeof item !== 'string' || !/^[A-Z]{3}$/.test(item) || !isValidCurrencyCode(item)) return false;
        break;
      case 'locale':
        if (typeof item !== 'string' || item.length > 40 || !isValidLocale(item)) return false;
        break;
      case 'dateStyle':
      case 'timeStyle':
        if (typeof item !== 'string' || !DATE_STYLES.has(item)) return false;
        break;
      case 'timeZone':
        if (typeof item !== 'string' || !isValidTimeZone(item)) return false;
        break;
      case 'durationUnit':
        if (typeof item !== 'string' || !DURATION_UNITS.includes(item as (typeof DURATION_UNITS)[number])) return false;
        break;
      case 'precision':
        if (typeof item !== 'number' || !Number.isFinite(item) || item < 0 || item > 8) return false;
        break;
      case 'negativeFormat':
        if (item !== 'minus' && item !== 'parentheses') return false;
        break;
      case 'min':
      case 'max':
        if (typeof item !== 'number' || !Number.isFinite(item) || item < -1e12 || item > 1e12) return false;
        break;
      case 'step':
        if (typeof item !== 'number' || !Number.isFinite(item) || item < 1e-9 || item > 1e12) return false;
        break;
      case 'scaleIcon':
        if (typeof item !== 'string' || !SCALE_ICONS.has(item)) return false;
        break;
      case 'showValue':
        if (typeof item !== 'boolean') return false;
        break;
      case 'color':
        if (typeof item !== 'string' || !COLORS.includes(item as (typeof COLORS)[number])) return false;
        break;
      case 'linkLabel':
        if (typeof item !== 'string' || item.length > 100) return false;
        break;
      default:
        return false;
    }
  }
  if (
    typeof value.min === 'number' &&
    typeof value.max === 'number' &&
    value.min > value.max
  ) return false;
  if (outputType === 'scale' && boundedNumericControlFormatError('scale', value as NamedControlFormat)) return false;
  return true;
}

function isValidLocale(value: string): boolean {
  if (!value || /[\r\n\t]/.test(value)) return false;
  try {
    const [canonical] = Intl.getCanonicalLocales(value);
    if (!canonical) return false;
    new Intl.NumberFormat(canonical);
    return true;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isSafeText(value: string, singleLine: boolean): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index++;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return false;
    if (code >= 0x7f && code <= 0x9f) return false;
    if (code < 0x20 && !(singleLine ? false : code === 0x09 || code === 0x0a || code === 0x0d)) return false;
  }
  return true;
}
