import type { NumberDisplayMode, NumberNegativeStyle, PropDef } from './model';
import { formulaDateKeyToUtcDate } from './dateTimeDuration';

export interface NumberDisplayFormat {
  readonly display?: NumberDisplayMode;
  readonly locale?: string;
  readonly precision?: number;
  readonly negativeFormat?: NumberNegativeStyle;
  readonly negativeStyle?: NumberNegativeStyle;
  readonly currency?: string;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
}

export type NumberFormatSource =
  | Pick<PropDef, 'display' | 'currency' | 'precision' | 'locale' | 'negativeStyle'>
  | NumberDisplayFormat;

export type NumericConstraintError =
  | { readonly kind: 'invalid'; readonly message: string }
  | { readonly kind: 'min'; readonly limit: number; readonly message: string }
  | { readonly kind: 'max'; readonly limit: number; readonly message: string }
  | { readonly kind: 'step'; readonly step: number; readonly message: string };

/** Resolve the effective Intl display locale for a short app locale tag ('pt' | 'en' | 'es'). */
export function resolveDisplayLocale(appLocale: string): string {
  const system = typeof navigator === 'undefined' ? [] : (navigator.languages ?? [navigator.language]);
  return system.find((tag) => tag?.toLowerCase().split('-')[0] === appLocale) ?? appLocale;
}

/** Shared formatter for number/formula cells across DatabaseView and PolarisDadosView. */
export function formatPropNumber(
  value: number,
  format: NumberFormatSource | undefined,
  fallbackLocale: string,
): string {
  if (!Number.isFinite(value)) return String(value);
  const locale = format?.locale || fallbackLocale || 'en-US';
  const negativeStyle =
    (format && 'negativeStyle' in format ? format.negativeStyle : undefined) ??
    (format && 'negativeFormat' in format ? format.negativeFormat : undefined) ??
    'minus';
  const precision =
    format?.precision !== undefined && Number.isFinite(format.precision) ? format.precision : undefined;
  const style: 'decimal' | 'currency' | 'percent' =
    format?.display === 'currency' || Boolean(format?.currency)
      ? 'currency'
      : format?.display === 'percent'
        ? 'percent'
        : 'decimal';
  const currency = format?.currency?.trim().toUpperCase() || 'USD';

  return formatWithIntl(value, {
    locale,
    style,
    currency,
    negativeStyle,
    ...(precision !== undefined
      ? { minimumFractionDigits: precision, maximumFractionDigits: precision }
      : style === 'currency'
        ? {}
        : style === 'percent'
          ? { maximumFractionDigits: 2 }
          : { maximumFractionDigits: 10 }),
  });
}

/** Shared number formatter for database cells and legacy inline results. */
export function formatNumberCell(
  value: number,
  format: NumberDisplayFormat | undefined,
  locale: string,
): string {
  if (!format) return new Intl.NumberFormat(locale, { maximumFractionDigits: 10 }).format(value);
  return formatPropNumber(
    value,
    {
      ...format,
      precision: format.precision ?? 2,
      ...(Object.hasOwn(format, 'precision') ? {} : {}),
    },
    locale,
  );
}

/** Mirrors the published calculated-result formatter for supported scalar number formats. */
export function formatFormulaNumber(
  value: number,
  format: NumberDisplayFormat,
  style: 'decimal' | 'currency' | 'percent',
  defaultLocale: string,
  defaultPrecision: number,
  defaultCurrency = 'BRL',
): string {
  const precision = format.precision ?? defaultPrecision;
  const showMinimumFractionDigits = style === 'currency' || Object.hasOwn(format, 'precision');
  const negativeStyle = format.negativeStyle ?? format.negativeFormat ?? 'minus';
  return formatWithIntl(value, {
    locale: format.locale || defaultLocale,
    style,
    currency: format.currency ?? defaultCurrency,
    negativeStyle,
    maximumFractionDigits: precision,
    ...(showMinimumFractionDigits ? { minimumFractionDigits: precision } : {}),
  });
}

/** Formats a numeric formula result without changing the raw value used by dependencies. */
export function formatFormulaPropNumber(
  value: number,
  prop: Pick<PropDef, 'type' | 'formulaResultType' | 'format' | 'display' | 'currency' | 'precision' | 'locale' | 'negativeStyle'>,
  fallbackLocale: string,
): string | undefined {
  const resultType = prop.formulaResultType;
  if (resultType === 'number' || resultType === 'percent' || resultType === 'currency') {
    const style = resultType === 'percent' ? 'percent' : resultType === 'currency' ? 'currency' : 'decimal';
    return formatFormulaNumber(value, prop.format ?? {}, style, fallbackLocale, 2);
  }
  if (prop.format && (prop.format.currency !== undefined || Object.hasOwn(prop.format, 'precision'))) {
    const style = prop.format.currency !== undefined ? 'currency' : 'decimal';
    return formatFormulaNumber(value, prop.format, style, fallbackLocale, 2);
  }
  if (prop.display || prop.currency || prop.precision !== undefined || prop.locale || prop.negativeStyle) {
    return formatPropNumber(value, prop, fallbackLocale);
  }
  return undefined;
}

/** Formats a validated ISO formula date without applying a local timezone shift. */
export function formatFormulaPropDate(
  value: string,
  prop: Pick<PropDef, 'type' | 'formulaResultType' | 'format'>,
  fallbackLocale: string,
): string | undefined {
  if (prop.type !== 'formula' || prop.formulaResultType !== 'date') return undefined;
  const date = formulaDateKeyToUtcDate(value);
  if (!date) return undefined;
  try {
    const locale =
      prop.format?.locale ||
      (typeof navigator !== 'undefined' ? navigator.language || navigator.languages?.[0] : undefined) ||
      fallbackLocale ||
      'en-US';
    return new Intl.DateTimeFormat(locale, {
      dateStyle: prop.format?.dateStyle ?? 'medium',
      timeZone: 'UTC',
    }).format(date);
  } catch {
    return value;
  }
}

function formatWithIntl(
  value: number,
  options: {
    locale: string;
    style: 'decimal' | 'currency' | 'percent';
    currency: string;
    negativeStyle: NumberNegativeStyle;
    minimumFractionDigits?: number;
    maximumFractionDigits?: number;
  },
): string {
  if (!Number.isFinite(value)) return String(value);
  try {
    const formatter = new Intl.NumberFormat(options.locale, {
      ...(options.style !== 'decimal' ? { style: options.style } : {}),
      ...(options.style === 'currency' ? { currency: options.currency } : {}),
      ...(options.maximumFractionDigits !== undefined
        ? { maximumFractionDigits: options.maximumFractionDigits }
        : {}),
      ...(options.minimumFractionDigits !== undefined
        ? { minimumFractionDigits: options.minimumFractionDigits }
        : {}),
    });
    if (options.negativeStyle === 'parentheses' && value < 0) {
      return `(${formatter.format(Math.abs(value))})`;
    }
    return formatter.format(value);
  } catch {
    return String(value);
  }
}

/** Compute normalized progress-bar metrics over [min ?? 0, max ?? 100]. */
export function progressBarMetrics(
  value: number,
  min?: number,
  max?: number,
): {
  readonly min: number;
  readonly max: number;
  readonly fraction: number;
  readonly percent: number;
} {
  const resolvedMin = min !== undefined && Number.isFinite(min) ? min : 0;
  const resolvedMax = max !== undefined && Number.isFinite(max) ? max : 100;
  const span = resolvedMax - resolvedMin;
  const ratio = span > 0 ? (value - resolvedMin) / span : 0;
  const fraction = Number.isNaN(ratio) ? 0 : Math.min(1, Math.max(0, ratio));
  return {
    min: resolvedMin,
    max: resolvedMax,
    fraction,
    percent: Math.round(fraction * 100),
  };
}

/** Compute normalized scale display metrics over [min ?? 1, max ?? 5]. */
export function scaleMetrics(
  value: number,
  min?: number,
  max?: number,
): {
  readonly min: number;
  readonly max: number;
  readonly fraction: number;
  readonly useStars: boolean;
  readonly starCount: number;
  readonly filledStars: number;
} {
  const resolvedMin = min !== undefined && Number.isFinite(min) ? min : 1;
  const resolvedMax = max !== undefined && Number.isFinite(max) ? max : 5;
  const span = resolvedMax - resolvedMin;
  const ratio = span > 0 ? (value - resolvedMin) / span : 0;
  const fraction = Number.isNaN(ratio) ? 0 : Math.min(1, Math.max(0, ratio));
  const useStars =
    Number.isInteger(resolvedMin) &&
    Number.isInteger(resolvedMax) &&
    resolvedMin >= 1 &&
    resolvedMax >= resolvedMin &&
    resolvedMax - resolvedMin <= 9;
  const starCount = useStars ? resolvedMax - resolvedMin + 1 : 0;
  const filledStars = useStars ? Math.min(starCount, Math.max(0, Math.round(value - resolvedMin + 1))) : 0;
  return {
    min: resolvedMin,
    max: resolvedMax,
    fraction,
    useStars,
    starCount,
    filledStars,
  };
}

/** Validate a raw numeric value against min, max, and step BEFORE display rounding. */
export function validateNumericConstraint(
  prop: Pick<PropDef, 'name' | 'min' | 'max' | 'step'>,
  value: number | null,
): NumericConstraintError | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { kind: 'invalid', message: `${prop.name} must be a finite number.` };
  }
  if (prop.min !== undefined && Number.isFinite(prop.min) && value < prop.min) {
    return { kind: 'min', limit: prop.min, message: `${prop.name} must be at least ${prop.min}.` };
  }
  if (prop.max !== undefined && Number.isFinite(prop.max) && value > prop.max) {
    return { kind: 'max', limit: prop.max, message: `${prop.name} must be at most ${prop.max}.` };
  }
  if (prop.step !== undefined && Number.isFinite(prop.step) && prop.step > 0) {
    const base = prop.min !== undefined && Number.isFinite(prop.min) ? prop.min : 0;
    const steps = (value - base) / prop.step;
    if (Number.isFinite(steps) && Math.abs(steps - Math.round(steps)) > 1e-8) {
      return { kind: 'step', step: prop.step, message: `${prop.name} must use steps of ${prop.step}.` };
    }
  }
  return null;
}
