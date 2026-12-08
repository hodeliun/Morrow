import { isRecord } from './doc';

export type NoteStyleFont = 'serif' | 'sans' | 'mono';
export type NoteStyleWidth = 'comfortable' | 'wide' | 'full';
export type BasePageWidth = NoteStyleWidth;

export interface NoteStyle {
  font: NoteStyleFont;
  fontSize: number;
  lineHeight: number;
  blockSpacing: number;
  width: NoteStyleWidth;
  /** Whether inline formula results use the note's background accent; missing legacy values mean enabled. */
  formulaResultBackground?: boolean;
}

export const DEFAULT_NOTE_STYLE: NoteStyle = {
  font: 'sans',
  fontSize: 16,
  lineHeight: 1.68,
  blockSpacing: 9,
  width: 'comfortable',
  formulaResultBackground: true,
};

/** T29 legacy pages default to a visible background; a newer per-note override wins. */
export function resolveFormulaResultBackground(
  noteOverride: boolean | undefined,
  legacyPageChoice: boolean | null | undefined,
): boolean {
  return noteOverride ?? legacyPageChoice ?? true;
}

const NOTE_STYLE_FIELDS = ['font', 'fontSize', 'lineHeight', 'blockSpacing', 'width'] as const;

export type StoredNoteStyle = Pick<NoteStyle, (typeof NOTE_STYLE_FIELDS)[number]>;

export function isValidNoteStyle(value: unknown): value is NoteStyle {
  if (!isRecord(value)) return false;
  return (
    ['serif', 'sans', 'mono'].includes(value.font as string) &&
    typeof value.fontSize === 'number' &&
    Number.isFinite(value.fontSize) &&
    value.fontSize >= 12 &&
    value.fontSize <= 32 &&
    typeof value.lineHeight === 'number' &&
    Number.isFinite(value.lineHeight) &&
    value.lineHeight >= 1.2 &&
    value.lineHeight <= 2.4 &&
    typeof value.blockSpacing === 'number' &&
    Number.isFinite(value.blockSpacing) &&
    value.blockSpacing >= 0 &&
    value.blockSpacing <= 40 &&
    ['comfortable', 'wide', 'full'].includes(value.width as string) &&
    (value.formulaResultBackground === undefined || typeof value.formulaResultBackground === 'boolean')
  );
}

/** Validates an API input with exactly the style fields this version owns. */
export function isValidNoteStyleInput(value: unknown): value is NoteStyle {
  if (!isRecord(value)) return false;
  const allowedFields = new Set<string>([...NOTE_STYLE_FIELDS, 'formulaResultBackground']);
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== 'string' || !allowedFields.has(key))) return false;
  if (NOTE_STYLE_FIELDS.some((field) => !keys.includes(field))) return false;
  for (const field of [...NOTE_STYLE_FIELDS, 'formulaResultBackground'] as const) {
    if (field === 'formulaResultBackground' && !Object.hasOwn(value, field)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) return false;
  }
  return isValidNoteStyle(value);
}

/** Reads a presentation projection while leaving the raw extra value untouched. */
export function projectNoteStyle(value: unknown): NoteStyle | null {
  if (!isRecord(value)) return null;
  return {
    font: ['serif', 'sans', 'mono'].includes(value.font as string)
      ? (value.font as NoteStyleFont)
      : DEFAULT_NOTE_STYLE.font,
    fontSize: bounded(value.fontSize, 12, 32, DEFAULT_NOTE_STYLE.fontSize),
    lineHeight: bounded(value.lineHeight, 1.2, 2.4, DEFAULT_NOTE_STYLE.lineHeight),
    blockSpacing: bounded(value.blockSpacing, 0, 40, DEFAULT_NOTE_STYLE.blockSpacing),
    width: ['comfortable', 'wide', 'full'].includes(value.width as string)
      ? (value.width as NoteStyleWidth)
      : DEFAULT_NOTE_STYLE.width,
    ...(typeof value.formulaResultBackground === 'boolean'
      ? { formulaResultBackground: value.formulaResultBackground }
      : {}),
  };
}

export function noteStyleValue(extra: Readonly<Record<string, unknown>>): unknown {
  const key = Object.keys(extra).find((candidate) => candidate.toLowerCase() === 'morrowNoteStyle'.toLowerCase());
  return key === undefined ? undefined : extra[key];
}

/** Compares a fully applied style while allowing a newer writer to carry extra YAML fields. */
export function matchesAppliedNoteStyleValues(value: unknown, applied: NoteStyle): boolean {
  return (
    isRecord(value) &&
    isValidNoteStyleInput(applied) &&
    NOTE_STYLE_FIELDS.every((field) => Object.hasOwn(value, field) && value[field] === applied[field])
  );
}

/** Merges owned style fields and refuses an unknown non-object representation. */
export function mergeNoteStyleExtra(
  extra: Readonly<Record<string, unknown>>,
  style: NoteStyle,
): Record<string, unknown> | null {
  const key =
    Object.keys(extra).find((candidate) => candidate.toLowerCase() === 'morrowNoteStyle'.toLowerCase()) ??
    'morrowNoteStyle';
  const current = extra[key];
  if (current !== undefined && !isRecord(current)) return null;
  const nextStyle = { ...(isRecord(current) ? current : {}), ...style };
  return { ...extra, [key]: nextStyle };
}

/** Restores the fields owned by Morrow while preserving future style fields and formula settings. */
export function restoreNoteStyleExtra(
  extra: Readonly<Record<string, unknown>>,
  style: StoredNoteStyle | null,
): Record<string, unknown> | null {
  const key = Object.keys(extra).find((candidate) => candidate.toLowerCase() === 'morrownoteStyle'.toLowerCase());
  const current = key === undefined ? undefined : extra[key];
  if (current !== undefined && !isRecord(current)) return null;

  const nextExtra = { ...extra };
  const nextStyle = { ...(isRecord(current) ? current : {}) };
  for (const field of NOTE_STYLE_FIELDS) {
    if (style === null) delete nextStyle[field];
    else nextStyle[field] = style[field];
  }

  const styleKey = key ?? 'morrowNoteStyle';
  if (Object.keys(nextStyle).length === 0) delete nextExtra[styleKey];
  else Object.defineProperty(nextExtra, styleKey, { value: nextStyle, enumerable: true, configurable: true, writable: true });
  return nextExtra;
}

/** Defaults used by the earlier per-note editor. Legacy formula-background values remain enabled. */
export function legacyNoteStyle(font: NoteStyleFont, width: BasePageWidth): NoteStyle {
  if (font === 'serif') return { font, fontSize: 18, lineHeight: 1.7, blockSpacing: 10, width };
  if (font === 'mono') return { font, fontSize: 14.5, lineHeight: 1.75, blockSpacing: 8, width };
  return { font, fontSize: 16, lineHeight: 1.68, blockSpacing: 9, width };
}

/** A valid saved default wins; otherwise preserve the active legacy font and width defaults. */
export function resolveDefaultNoteStyle(
  profileValue: unknown,
  font: NoteStyleFont,
  width: BasePageWidth,
): NoteStyle {
  if (isValidNoteStyle(profileValue)) return projectNoteStyle(profileValue)!;
  return legacyNoteStyle(font, width);
}

function bounded(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    ? value
    : fallback;
}
