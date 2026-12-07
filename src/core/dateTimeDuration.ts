import { isValidTimeZone } from './model';
import type { DurationUnit, PropDef, PropType } from './model';

export const MAX_DURATION_SECONDS = 3_155_760_000; // 100 years in seconds

const DURATION_FACTORS: Record<DurationUnit, number> = {
  seconds: 1,
  minutes: 60,
  hours: 3_600,
  days: 86_400,
};

const DURATION_UNIT_SUFFIX: Record<DurationUnit, string> = {
  seconds: 's',
  minutes: 'm',
  hours: 'h',
  days: 'd',
};

export function isTimeZoneEligiblePropType(type: PropType): boolean {
  return type === 'date' || type === 'datetime' || type === 'createdTime' || type === 'updatedTime';
}

export function isTemporalPropType(type: PropType): boolean {
  return type === 'date' || type === 'datetime' || type === 'createdTime' || type === 'updatedTime';
}

export function isReadOnlyTimestampPropType(type: PropType): boolean {
  return type === 'createdTime' || type === 'updatedTime';
}

export function resolveEffectiveTimeZone(zone?: string | null): string {
  if (typeof zone === 'string' && isValidTimeZone(zone)) return zone.trim();
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/** Strict calendar date validation for YYYY-MM-DD strings (rejects e.g. 2026-02-30). */
export function isValidCivilDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  probe.setUTCHours(0, 0, 0, 0);
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/** Strict formula date key validation that includes ISO year 0000 without changing manual dates. */
export function formulaDateKeyToUtcDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? date
    : null;
}

export function isValidFormulaDateKey(value: string): boolean {
  return formulaDateKeyToUtcDate(value) !== null;
}

/** Format a civil YYYY-MM-DD date without any timezone shift. */
export function formatCivilDate(key: string, locale = 'en'): string {
  if (!isValidCivilDate(key)) return key;
  const [y, m, d] = key.split('-').map(Number) as [number, number, number];
  const utcMidnight = new Date(0);
  utcMidnight.setUTCFullYear(y, m - 1, d);
  utcMidnight.setUTCHours(0, 0, 0, 0);
  try {
    return utcMidnight.toLocaleDateString(locale || 'en', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });
  } catch {
    return key;
  }
}

export function isValidTimeOfDay(value: string): boolean {
  const match = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?$/.exec(value);
  if (!match) return false;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3] ?? 0);
  return hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59 && seconds >= 0 && seconds <= 59;
}

function isValidUtcOffset(zone: string): boolean {
  if (zone.toUpperCase() === 'Z') return true;
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(zone);
  if (!match) return false;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  if (hours > 14 || minutes > 59) return false;
  if (hours === 14 && minutes !== 0) return false;
  return true;
}

/** Strict ISO 8601 timestamp validation with required timezone offset or Z. */
export function isValidIsoDateTime(value: string): boolean {
  const match =
    /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)(Z|[+-]\d{2}:\d{2})$/i.exec(value);
  if (!match) return false;
  if (!isValidCivilDate(match[1]!) || !isValidTimeOfDay(match[2]!) || !isValidUtcOffset(match[3]!)) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

function partsInTimeZone(
  utcMs: number,
  timeZone: string,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const hour = get('hour');
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: hour === 24 ? 0 : hour,
    minute: get('minute'),
    second: get('second'),
  };
}

function timeZoneOffsetMs(timeZone: string, utcMs: number): number {
  const p = partsInTimeZone(utcMs, timeZone);
  const wall = new Date(0);
  wall.setUTCFullYear(p.year, p.month - 1, p.day);
  wall.setUTCHours(p.hour, p.minute, p.second, 0);
  return wall.getTime() - Math.floor(utcMs / 1000) * 1000;
}

/** Convert wall-clock fields in an IANA time zone to UTC epoch milliseconds. */
export function zonedWallClockToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number,
  timeZone: string,
): number | null {
  const dateKey = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  if (!isValidCivilDate(dateKey)) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return null;
  const zone = resolveEffectiveTimeZone(timeZone);
  const wallDate = new Date(0);
  wallDate.setUTCFullYear(year, month - 1, day);
  wallDate.setUTCHours(hour, minute, second, 0);
  const wall = wallDate.getTime();
  let at = wall - timeZoneOffsetMs(zone, wall);
  at = wall - timeZoneOffsetMs(zone, at);
  return Number.isFinite(at + ms) ? at + ms : null;
}

export type DateTimeParseResult =
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false; readonly message: string };

/**
 * Parse a user/API datetime input into canonical UTC ISO string (`...Z`).
 * Wall-clock inputs without an explicit offset are interpreted in `timeZone` (or system timezone).
 */
export function parseDateTimeInput(raw: string, timeZone?: string): DateTimeParseResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };

  const zonedMatch =
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)(Z|[+-]\d{2}:\d{2})$/i.exec(
      trimmed,
    );
  if (zonedMatch) {
    const normalized = `${zonedMatch[1]}T${zonedMatch[2]}${zonedMatch[3]!.toUpperCase()}`;
    if (!isValidIsoDateTime(normalized)) {
      return { ok: false, message: 'Invalid date and time.' };
    }
    return { ok: true, value: new Date(Date.parse(normalized)).toISOString() };
  }

  const localMatch = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(
    trimmed,
  );
  if (localMatch) {
    const year = Number(localMatch[1]);
    const month = Number(localMatch[2]);
    const day = Number(localMatch[3]);
    const hour = Number(localMatch[4]);
    const minute = Number(localMatch[5]);
    const second = Number(localMatch[6] ?? 0);
    const ms = Number((localMatch[7] ?? '0').padEnd(3, '0'));
    const utcMs = zonedWallClockToUtcMs(
      year,
      month,
      day,
      hour,
      minute,
      second,
      ms,
      resolveEffectiveTimeZone(timeZone),
    );
    if (utcMs === null) {
      return { ok: false, message: 'Invalid date and time.' };
    }
    return { ok: true, value: new Date(utcMs).toISOString() };
  }

  return { ok: false, message: 'Invalid date and time.' };
}

/** Format an ISO UTC timestamp as wall-clock string (`YYYY-MM-DDTHH:mm` or `...:ss`) in `timeZone`. */
export function formatDateTimeForInput(isoValue: string, timeZone?: string): string {
  if (!isValidIsoDateTime(isoValue)) return '';
  const ms = Date.parse(isoValue);
  if (!Number.isFinite(ms)) return '';
  const zone = resolveEffectiveTimeZone(timeZone);
  const p = partsInTimeZone(ms, zone);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const pad4 = (n: number) => String(n).padStart(4, '0');
  const base = `${pad4(p.year)}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}`;
  return p.second !== 0 ? `${base}:${pad2(p.second)}` : base;
}

/** Format a timestamp (ISO string or epoch ms) for human display in `locale` and `timeZone`. */
export function formatTimestampDisplay(
  value: string | number,
  locale = 'en',
  timeZone?: string,
): string {
  const ms = typeof value === 'number' ? value : isValidIsoDateTime(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) return typeof value === 'string' ? value : '';
  const explicitZone = typeof timeZone === 'string' && isValidTimeZone(timeZone) ? timeZone.trim() : undefined;
  const effectiveZone = explicitZone ?? resolveEffectiveTimeZone(undefined);
  try {
    return new Intl.DateTimeFormat(locale || 'en', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: effectiveZone,
      ...(explicitZone ? { timeZoneName: 'short' } : {}),
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

/** Extract the calendar day (`YYYY-MM-DD`) of a timestamp in the configured time zone. */
export function dateTimeCalendarDay(isoValue: string, timeZone?: string): string | null {
  if (!isValidIsoDateTime(isoValue)) return null;
  const ms = Date.parse(isoValue);
  if (!Number.isFinite(ms)) return null;
  const p = partsInTimeZone(ms, resolveEffectiveTimeZone(timeZone));
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export function durationUnitFactor(unit: DurationUnit = 'seconds'): number {
  return DURATION_FACTORS[unit];
}

export type DurationValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly kind: 'invalid' | 'negative' | 'min' | 'max'; readonly message: string };

export function validateDurationValue(
  seconds: number | null,
  prop?: Pick<PropDef, 'name' | 'min' | 'max'>,
): DurationValidationResult {
  if (seconds === null) return { ok: true };
  const label = prop?.name || 'Duration';
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) {
    return { ok: false, kind: 'invalid', message: `${label} must be a finite duration.` };
  }
  if (seconds < 0) {
    return { ok: false, kind: 'negative', message: `${label} cannot be negative.` };
  }
  if (seconds > MAX_DURATION_SECONDS) {
    return { ok: false, kind: 'max', message: `${label} exceeds the maximum supported duration.` };
  }
  if (prop?.min !== undefined && Number.isFinite(prop.min) && seconds < prop.min) {
    return { ok: false, kind: 'min', message: `${label} must be at least ${prop.min} seconds.` };
  }
  if (prop?.max !== undefined && Number.isFinite(prop.max) && seconds > prop.max) {
    return { ok: false, kind: 'max', message: `${label} must be at most ${prop.max} seconds.` };
  }
  return { ok: true };
}

export type DurationParseResult =
  | { readonly ok: true; readonly value: number | null }
  | { readonly ok: false; readonly kind: 'invalid' | 'negative' | 'max'; readonly message: string };

function roundDurationSeconds(seconds: number): number {
  return Math.round(seconds * 1000) / 1000;
}

function unitWordToDurationUnit(word: string): DurationUnit | null {
  const lower = word.toLowerCase();
  if (/^(days?|dias?|d)$/.test(lower)) return 'days';
  if (/^(hours?|horas?|hrs?|hr|h)$/.test(lower)) return 'hours';
  if (/^(minutes?|minutos?|mins?|min|m)$/.test(lower)) return 'minutes';
  if (/^(seconds?|segundos?|segs?|seg|secs?|sec|s)$/.test(lower)) return 'seconds';
  return null;
}

/**
 * Parse a duration input (`1h 30m`, `90m`, `01:30:00`, `45s`, `5400`) into canonical seconds.
 * Rejects negative values, invalid clock parts (`01:75:00`), and malformed text.
 */
export function parseDurationInput(raw: string, defaultUnit: DurationUnit = 'seconds'): DurationParseResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (/^-/.test(trimmed)) {
    return { ok: false, kind: 'negative', message: 'Duration cannot be negative.' };
  }

  // Colon notation: HH:MM:SS(.sss) or HH:MM
  const hmsMatch = /^(\d+):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(trimmed);
  if (hmsMatch) {
    const hours = Number(hmsMatch[1]);
    const minutes = Number(hmsMatch[2]);
    const seconds = Number(hmsMatch[3]);
    const frac = hmsMatch[4] ? Number(`0.${hmsMatch[4]}`) : 0;
    if (minutes > 59 || seconds > 59) {
      return { ok: false, kind: 'invalid', message: 'Invalid duration format.' };
    }
    const total = roundDurationSeconds(hours * 3600 + minutes * 60 + seconds + frac);
    const check = validateDurationValue(total);
    return check.ok
      ? { ok: true, value: total }
      : { ok: false, kind: check.kind === 'min' ? 'invalid' : check.kind, message: check.message };
  }

  const hmMatch = /^(\d+):(\d{2})$/.exec(trimmed);
  if (hmMatch) {
    const hours = Number(hmMatch[1]);
    const minutes = Number(hmMatch[2]);
    if (minutes > 59) {
      return { ok: false, kind: 'invalid', message: 'Invalid duration format.' };
    }
    const total = roundDurationSeconds(hours * 3600 + minutes * 60);
    const check = validateDurationValue(total);
    return check.ok
      ? { ok: true, value: total }
      : { ok: false, kind: check.kind === 'min' ? 'invalid' : check.kind, message: check.message };
  }

  // Plain finite non-negative number -> interpreted in defaultUnit
  if (/^\+?(?:\d+(?:[.,]\d+)?|\.\d+)$/.test(trimmed)) {
    const num = Number(trimmed.replace(',', '.'));
    if (!Number.isFinite(num)) {
      return { ok: false, kind: 'invalid', message: 'Invalid duration format.' };
    }
    const total = roundDurationSeconds(num * durationUnitFactor(defaultUnit));
    const check = validateDurationValue(total);
    return check.ok
      ? { ok: true, value: total }
      : { ok: false, kind: check.kind === 'min' ? 'invalid' : check.kind, message: check.message };
  }

  // Compound or single unit tokens: e.g. "1h 30m", "1h30m", "90m", "1.5h", "2d 4h 15s"
  const tokenPattern = /(\d+(?:[.,]\d+)?)\s*([A-Za-z]+)/g;
  let total = 0;
  let consumed = 0;
  let matchedAny = false;
  for (const match of trimmed.matchAll(tokenPattern)) {
    const gap = trimmed.slice(consumed, match.index);
    if (!/^\s*$/.test(gap)) {
      return { ok: false, kind: 'invalid', message: 'Invalid duration format.' };
    }
    const amount = Number(match[1]!.replace(',', '.'));
    const unit = unitWordToDurationUnit(match[2]!);
    if (!Number.isFinite(amount) || !unit) {
      return { ok: false, kind: 'invalid', message: 'Invalid duration format.' };
    }
    total += amount * durationUnitFactor(unit);
    consumed = (match.index ?? 0) + match[0].length;
    matchedAny = true;
  }
  if (!matchedAny || !/^\s*$/.test(trimmed.slice(consumed))) {
    return { ok: false, kind: 'invalid', message: 'Invalid duration format.' };
  }

  const rounded = roundDurationSeconds(total);
  const check = validateDurationValue(rounded);
  return check.ok
    ? { ok: true, value: rounded }
    : { ok: false, kind: check.kind === 'min' ? 'invalid' : check.kind, message: check.message };
}

/** Format a canonical millisecond duration as editable numeric input in the configured unit. */
export function formatDurationInput(seconds: number, unit?: DurationUnit): string {
  if (!Number.isFinite(seconds) || seconds < 0) return String(seconds);
  const scaled = seconds / durationUnitFactor(unit);
  // Select the shortest decimal value that survives the parser's canonical millisecond rounding.
  for (let precision = 0; precision <= 12; precision++) {
    const candidate = scaled.toFixed(precision);
    const parsed = parseDurationInput(candidate, unit);
    if (parsed.ok && parsed.value === seconds) return candidate;
  }
  return scaled.toFixed(12);
}

/** Format canonical seconds for human display, optionally in a configured unit. */
export function formatDuration(seconds: number, unit?: DurationUnit): string {
  if (!Number.isFinite(seconds) || seconds < 0) return String(seconds);
  if (unit) {
    const scaled = Math.round((seconds / durationUnitFactor(unit)) * 100) / 100;
    return `${scaled}${DURATION_UNIT_SUFFIX[unit]}`;
  }
  const rounded = roundDurationSeconds(seconds);
  if (rounded === 0) return '0s';
  const wholeHours = Math.floor(rounded / 3600);
  const remainingAfterHours = roundDurationSeconds(rounded - wholeHours * 3600);
  const wholeMinutes = Math.floor(remainingAfterHours / 60);
  const remainingSeconds = roundDurationSeconds(remainingAfterHours - wholeMinutes * 60);
  const parts: string[] = [];
  if (wholeHours > 0) parts.push(`${wholeHours}h`);
  if (wholeMinutes > 0) parts.push(`${wholeMinutes}m`);
  if (remainingSeconds > 0) parts.push(`${remainingSeconds}s`);
  return parts.length > 0 ? parts.join(' ') : '0s';
}
