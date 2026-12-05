import type { Command } from './commands';
import { contactDisplayText, contactHref, isContactPropType } from './contacts';
import { formatValue, optionsFromValues, rowsOf } from './database';
import { inspectPropertyDeletionImpact } from './databaseDependencies';
import type { PropertyDependencyImpact } from './databaseDependencies';
import {
  dateTimeCalendarDay,
  formatDuration,
  formatTimestampDisplay,
  isReadOnlyTimestampPropType,
  isTimeZoneEligiblePropType,
  isValidCivilDate,
  isValidIsoDateTime,
  parseDateTimeInput,
  parseDurationInput,
  validateDurationValue,
} from './dateTimeDuration';
import { displayTitle } from './model';
import { planUnlinkInverseRelation } from './relations';
import type { PageId, PageMeta, PropDef, PropType, PropValue, WorkspaceState } from './model';
import {
  formatRichLinkMarkdown,
  richCellPlainText,
  validateRichCellMarkdown,
  validateSafeRichLinkHref,
} from './richCell';
import { childrenOf } from './tree';
import {
  isVaultFilePropType,
  isVaultImageFile,
  validateVaultFilePath,
  vaultFileLabel,
} from './vaultFiles';

export type PropertyConversionRowStatus = 'converted' | 'empty' | 'incompatible';

export type PropertyConversionBlocker =
  | 'missing-database'
  | 'missing-property'
  | 'same-type'
  | 'protected'
  | 'all-incompatible'
  | 'loss-unconfirmed';

export type PropertyConversionRowReason =
  | 'invalid-number'
  | 'invalid-date'
  | 'invalid-datetime'
  | 'invalid-duration'
  | 'invalid-checkbox'
  | 'invalid-url'
  | 'invalid-email'
  | 'invalid-phone'
  | 'invalid-file'
  | 'invalid-rich-content'
  | 'option-missing'
  | 'multiple-options-truncated'
  | 'formula-discards-values'
  | 'unconvertible';

export interface PropertyConversionRowResult {
  readonly rowId: PageId;
  readonly rowTitle: string;
  readonly status: PropertyConversionRowStatus;
  readonly beforeValue: PropValue;
  readonly beforeLabel: string;
  readonly afterValue: PropValue;
  readonly afterLabel: string;
  readonly reason?: PropertyConversionRowReason;
}

export interface PropertyConversionPreview {
  readonly databaseId: PageId;
  readonly sourceProp: PropDef;
  readonly targetProp: PropDef;
  readonly targetType: PropType;
  readonly totalRows: number;
  readonly nonEmptyCount: number;
  readonly convertedCount: number;
  readonly emptyCount: number;
  readonly incompatibleCount: number;
  readonly protectedCount: number;
  readonly protectedDatabase: boolean;
  readonly hasLoss: boolean;
  readonly requiresConfirmation: boolean;
  readonly canApply: boolean;
  readonly blocker: PropertyConversionBlocker | null;
  readonly rows: readonly PropertyConversionRowResult[];
  readonly samples: readonly PropertyConversionRowResult[];
  readonly impact: PropertyDependencyImpact | null;
}

export interface PreviewPropertyConversionInput {
  readonly state?: WorkspaceState;
  readonly databaseId?: PageId;
  readonly sourceProp: PropDef;
  readonly targetType: PropType;
  readonly rows: readonly PageMeta[];
  readonly newId: () => string;
  readonly protectedDatabase?: boolean;
  readonly protectedRowIds?: ReadonlySet<PageId>;
}

export interface PlanPropertyConversionInput {
  readonly state: WorkspaceState;
  readonly databaseId: PageId;
  readonly propertyId: string;
  readonly targetType: PropType;
  readonly newId: () => string;
  readonly now: number;
  readonly confirmLoss?: boolean;
  readonly protectedDatabase?: boolean;
  readonly protectedRowIds?: ReadonlySet<PageId>;
}

export type PropertyConversionPlan =
  | {
      readonly ok: true;
      readonly preview: PropertyConversionPreview;
      readonly commands: Command[];
    }
  | {
      readonly ok: false;
      readonly blocker: PropertyConversionBlocker;
      readonly reason: string;
      readonly preview: PropertyConversionPreview | null;
    };

function isEmptyRawValue(sourceProp: PropDef, value: PropValue): boolean {
  if (value === null || value === undefined || value === '') return true;
  if (Array.isArray(value) && value.length === 0) return true;
  if (sourceProp.type === 'checkbox' && value === false) return true;
  return false;
}

function parseStrictNumber(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const compact = trimmed.replace(/\s+/g, '');
  let candidate: string | null = null;
  if (/^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(compact)) {
    candidate = compact.replace(/,/g, '');
  } else if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(compact)) {
    candidate = compact;
  }
  if (candidate === null) return null;
  const parsed = Number(candidate);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseStrictDate(text: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(text.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function parseStrictCheckbox(rawValue: PropValue, text: string): boolean | null {
  if (typeof rawValue === 'boolean') return rawValue;
  const normalized = text.trim().toLowerCase();
  if (/^(true|yes|sim|sí|si|x|1)$/.test(normalized)) return true;
  if (/^(false|no|não|nao|0)$/.test(normalized)) return false;
  return null;
}

function parseStrictUrl(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  return contactHref('url', trimmed) ? trimmed : null;
}

function parseStrictEmail(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  return contactHref('email', trimmed) ? trimmed : null;
}

function parseStrictPhone(text: string): string | null {
  if (!text.trim()) return null;
  return contactHref('phone', text) ? text : null;
}

function numericMetadata(sourceProp: PropDef): Partial<PropDef> {
  return {
    ...(sourceProp.display ? { display: sourceProp.display } : {}),
    ...(sourceProp.display === 'currency' && sourceProp.currency ? { currency: sourceProp.currency } : {}),
    ...(sourceProp.precision !== undefined ? { precision: sourceProp.precision } : {}),
    ...(sourceProp.locale ? { locale: sourceProp.locale } : {}),
    ...(sourceProp.negativeStyle === 'parentheses' ? { negativeStyle: 'parentheses' as const } : {}),
    ...(sourceProp.min !== undefined ? { min: sourceProp.min } : {}),
    ...(sourceProp.max !== undefined &&
    !(sourceProp.display === 'bar' && sourceProp.min === undefined && sourceProp.step === undefined && sourceProp.max === 100)
      ? { max: sourceProp.max }
      : {}),
    ...(sourceProp.step !== undefined ? { step: sourceProp.step } : {}),
  };
}

export function buildConvertedPropDef(
  sourceProp: PropDef,
  targetType: PropType,
  rows: readonly PageMeta[],
  newId: () => string,
): PropDef {
  const options =
    targetType === 'select' || targetType === 'multiSelect'
      ? sourceProp.type === 'select' || sourceProp.type === 'multiSelect'
        ? sourceProp.options.map((option) => ({ ...option }))
        : optionsFromValues(
            sourceProp,
            rows.map((row) => row.properties[sourceProp.id] ?? null),
            newId,
          )
      : [];

  return {
    id: sourceProp.id,
    name: sourceProp.name,
    type: targetType,
    options,
    ...(sourceProp.icon ? { icon: sourceProp.icon } : {}),
    ...(sourceProp.description ? { description: sourceProp.description } : {}),
    ...(targetType === 'text' && sourceProp.wrap ? { wrap: true } : {}),
    ...(targetType === 'number' ? numericMetadata(sourceProp) : {}),
    ...(isTimeZoneEligiblePropType(targetType) && sourceProp.timezone ? { timezone: sourceProp.timezone } : {}),
    ...(targetType === 'duration' && sourceProp.durationUnit ? { durationUnit: sourceProp.durationUnit } : {}),
    ...(targetType === 'relation' && sourceProp.relation ? { relation: sourceProp.relation } : {}),
    ...(targetType === 'formula' && sourceProp.type === 'formula'
      ? {
          ...(sourceProp.formula ? { formula: sourceProp.formula } : {}),
          ...numericMetadata(sourceProp),
          ...(sourceProp.notify ? { notify: true } : {}),
          ...(sourceProp.notify && sourceProp.notifyWhen ? { notifyWhen: sourceProp.notifyWhen } : {}),
        }
      : {}),
  };
}

function classifyRowConversion(
  sourceProp: PropDef,
  targetProp: PropDef,
  row: PageMeta,
): PropertyConversionRowResult {
  const rowTitle = displayTitle(row);
  const rawValue =
    sourceProp.type === 'createdTime'
      ? row.createdAt
      : sourceProp.type === 'updatedTime'
        ? row.updatedAt
        : (row.properties[sourceProp.id] ?? null);

  if (sourceProp.type === 'checkbox' && rawValue === false && targetProp.type === 'text') {
    return {
      rowId: row.id,
      rowTitle,
      status: 'converted',
      beforeValue: false,
      beforeLabel: 'No',
      afterValue: 'No',
      afterLabel: 'No',
    };
  }

  if (isEmptyRawValue(sourceProp, rawValue)) {
    return {
      rowId: row.id,
      rowTitle,
      status: 'empty',
      beforeValue: rawValue,
      beforeLabel: '',
      afterValue: null,
      afterLabel: '',
    };
  }

  const beforeLabel = formatValue(sourceProp, rawValue) || String(rawValue);

  if (targetProp.type === sourceProp.type) {
    return {
      rowId: row.id,
      rowTitle,
      status: 'converted',
      beforeValue: rawValue,
      beforeLabel,
      afterValue: rawValue,
      afterLabel: beforeLabel,
    };
  }

  switch (targetProp.type) {
    case 'formula':
    case 'createdTime':
    case 'updatedTime':
      return {
        rowId: row.id,
        rowTitle,
        status: 'incompatible',
        beforeValue: rawValue,
        beforeLabel,
        afterValue: null,
        afterLabel: '',
        reason: 'formula-discards-values',
      };

    case 'number': {
      const parsed = typeof rawValue === 'number' ? rawValue : parseStrictNumber(beforeLabel);
      if (parsed === null || !Number.isFinite(parsed)) {
        return {
          rowId: row.id,
          rowTitle,
          status: 'incompatible',
          beforeValue: rawValue,
          beforeLabel,
          afterValue: null,
          afterLabel: '',
          reason: 'invalid-number',
        };
      }
      return {
        rowId: row.id,
        rowTitle,
        status: 'converted',
        beforeValue: rawValue,
        beforeLabel,
        afterValue: parsed,
        afterLabel: String(parsed),
      };
    }

    case 'date': {
      const parsed =
        sourceProp.type === 'datetime' && typeof rawValue === 'string' && isValidIsoDateTime(rawValue)
          ? dateTimeCalendarDay(rawValue, sourceProp.timezone)
          : isReadOnlyTimestampPropType(sourceProp.type) && typeof rawValue === 'number'
            ? dateTimeCalendarDay(new Date(rawValue).toISOString(), sourceProp.timezone)
            : parseStrictDate(beforeLabel);
      if (!parsed) {
        return {
          rowId: row.id,
          rowTitle,
          status: 'incompatible',
          beforeValue: rawValue,
          beforeLabel,
          afterValue: null,
          afterLabel: '',
          reason: 'invalid-date',
        };
      }
      return {
        rowId: row.id,
        rowTitle,
        status: 'converted',
        beforeValue: rawValue,
        beforeLabel,
        afterValue: parsed,
        afterLabel: parsed,
      };
    }

    case 'datetime': {
      let converted: string | null = null;
      if (sourceProp.type === 'date' && typeof rawValue === 'string' && isValidCivilDate(rawValue)) {
        const parsed = parseDateTimeInput(`${rawValue}T00:00`, targetProp.timezone);
        if (parsed.ok) converted = parsed.value;
      } else if (isReadOnlyTimestampPropType(sourceProp.type) && typeof rawValue === 'number') {
        converted = Number.isFinite(rawValue) ? new Date(rawValue).toISOString() : null;
      } else {
        const parsed = parseDateTimeInput(
          typeof rawValue === 'string' ? rawValue : beforeLabel,
          targetProp.timezone,
        );
        if (parsed.ok) converted = parsed.value;
      }
      if (!converted) {
        return {
          rowId: row.id,
          rowTitle,
          status: 'incompatible',
          beforeValue: rawValue,
          beforeLabel,
          afterValue: null,
          afterLabel: '',
          reason: 'invalid-datetime',
        };
      }
      return {
        rowId: row.id,
        rowTitle,
        status: 'converted',
        beforeValue: rawValue,
        beforeLabel,
        afterValue: converted,
        afterLabel: formatTimestampDisplay(converted, 'en', targetProp.timezone),
      };
    }

    case 'duration': {
      let converted: number | null = null;
      if (typeof rawValue === 'number') {
        converted = validateDurationValue(rawValue, targetProp).ok ? rawValue : null;
      } else {
        const parsed = parseDurationInput(
          typeof rawValue === 'string' ? rawValue : beforeLabel,
          targetProp.durationUnit,
        );
        if (parsed.ok && parsed.value !== null && validateDurationValue(parsed.value, targetProp).ok) {
          converted = parsed.value;
        }
      }
      if (converted === null) {
        return {
          rowId: row.id,
          rowTitle,
          status: 'incompatible',
          beforeValue: rawValue,
          beforeLabel,
          afterValue: null,
          afterLabel: '',
          reason: 'invalid-duration',
        };
      }
      return {
        rowId: row.id,
        rowTitle,
        status: 'converted',
        beforeValue: rawValue,
        beforeLabel,
        afterValue: converted,
        afterLabel: formatDuration(converted, targetProp.durationUnit),
      };
    }

    case 'checkbox': {
      const parsed = parseStrictCheckbox(rawValue, beforeLabel);
      if (parsed === null) {
        return {
          rowId: row.id,
          rowTitle,
          status: 'incompatible',
          beforeValue: rawValue,
          beforeLabel,
          afterValue: null,
          afterLabel: '',
          reason: 'invalid-checkbox',
        };
      }
      return {
        rowId: row.id,
        rowTitle,
        status: 'converted',
        beforeValue: rawValue,
        beforeLabel,
        afterValue: parsed,
        afterLabel: formatValue(targetProp, parsed),
      };
    }

    case 'url': {
      const sourceText = typeof rawValue === 'string' ? rawValue : beforeLabel;
      const parsed = parseStrictUrl(sourceText);
      if (!parsed) {
        return {
          rowId: row.id,
          rowTitle,
          status: 'incompatible',
          beforeValue: rawValue,
          beforeLabel,
          afterValue: null,
          afterLabel: '',
          reason: 'invalid-url',
        };
      }
      return {
        rowId: row.id,
        rowTitle,
        status: 'converted',
        beforeValue: rawValue,
        beforeLabel,
        afterValue: parsed,
        afterLabel: formatValue(targetProp, parsed),
      };
    }

    case 'email': {
      const sourceText = typeof rawValue === 'string' ? rawValue : beforeLabel;
      const parsed = parseStrictEmail(sourceText);
      if (!parsed) {
        return {
          rowId: row.id,
          rowTitle,
          status: 'incompatible',
          beforeValue: rawValue,
          beforeLabel,
          afterValue: null,
          afterLabel: '',
          reason: 'invalid-email',
        };
      }
      return {
        rowId: row.id,
        rowTitle,
        status: 'converted',
        beforeValue: rawValue,
        beforeLabel,
        afterValue: parsed,
        afterLabel: formatValue(targetProp, parsed),
      };
    }

    case 'phone': {
      const sourceText = typeof rawValue === 'string' ? rawValue : beforeLabel;
      const parsed = parseStrictPhone(sourceText);
      if (!parsed) {
        return {
          rowId: row.id,
          rowTitle,
          status: 'incompatible',
          beforeValue: rawValue,
          beforeLabel,
          afterValue: null,
          afterLabel: '',
          reason: 'invalid-phone',
        };
      }
      return {
        rowId: row.id,
        rowTitle,
        status: 'converted',
        beforeValue: rawValue,
        beforeLabel,
        afterValue: parsed,
        afterLabel: formatValue(targetProp, parsed),
      };
    }

    case 'file':
    case 'image': {
      const sourceText = typeof rawValue === 'string' ? rawValue : beforeLabel;
      const checked = validateVaultFilePath(sourceText);
      const valid = checked.ok && (targetProp.type !== 'image' || isVaultImageFile(checked.value));
      if (!valid) {
        return {
          rowId: row.id,
          rowTitle,
          status: 'incompatible',
          beforeValue: rawValue,
          beforeLabel,
          afterValue: null,
          afterLabel: '',
          reason: 'invalid-file',
        };
      }
      return {
        rowId: row.id,
        rowTitle,
        status: 'converted',
        beforeValue: rawValue,
        beforeLabel,
        afterValue: checked.value,
        afterLabel: vaultFileLabel(checked.value),
      };
    }

    case 'richText': {
      let candidate: string | null = null;
      if (sourceProp.type === 'image' && typeof rawValue === 'string') {
        const checked = validateVaultFilePath(rawValue);
        if (checked.ok && isVaultImageFile(checked.value)) {
          candidate = `![${vaultFileLabel(checked.value)}](${checked.value})`;
        }
      } else if (isContactPropType(sourceProp.type) && typeof rawValue === 'string') {
        const href = contactHref(sourceProp.type, rawValue);
        if (href && validateSafeRichLinkHref(href).ok) {
          const formatted = formatRichLinkMarkdown(contactDisplayText(sourceProp.type, rawValue), href);
          if (formatted.ok) candidate = formatted.markdown;
        }
      } else {
        const sourceText =
          sourceProp.type === 'text' && typeof rawValue === 'string' ? rawValue : beforeLabel;
        if (sourceText.trim()) candidate = sourceText;
      }
      const checked = candidate !== null ? validateRichCellMarkdown(candidate) : null;
      if (!checked || !checked.ok) {
        return {
          rowId: row.id,
          rowTitle,
          status: 'incompatible',
          beforeValue: rawValue,
          beforeLabel,
          afterValue: null,
          afterLabel: '',
          reason: 'invalid-rich-content',
        };
      }
      return {
        rowId: row.id,
        rowTitle,
        status: 'converted',
        beforeValue: rawValue,
        beforeLabel,
        afterValue: checked.value,
        afterLabel: richCellPlainText(checked.value) || checked.value,
      };
    }

    case 'select': {
      if (sourceProp.type === 'multiSelect' && Array.isArray(rawValue)) {
        const matched = rawValue
          .map((id) => targetProp.options.find((option) => option.id === id))
          .filter((option): option is NonNullable<typeof option> => Boolean(option));
        if (matched.length === 1) {
          return {
            rowId: row.id,
            rowTitle,
            status: 'converted',
            beforeValue: rawValue,
            beforeLabel,
            afterValue: matched[0]!.id,
            afterLabel: matched[0]!.name,
          };
        }
        return {
          rowId: row.id,
          rowTitle,
          status: 'incompatible',
          beforeValue: rawValue,
          beforeLabel,
          afterValue: matched[0]?.id ?? null,
          afterLabel: matched[0]?.name ?? '',
          reason: matched.length > 1 ? 'multiple-options-truncated' : 'option-missing',
        };
      }
      const parts = beforeLabel
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      const first = parts[0]?.toLowerCase() ?? '';
      const option = targetProp.options.find((candidate) => candidate.name.toLowerCase() === first);
      if (!option || parts.length > 1) {
        return {
          rowId: row.id,
          rowTitle,
          status: 'incompatible',
          beforeValue: rawValue,
          beforeLabel,
          afterValue: option?.id ?? null,
          afterLabel: option?.name ?? '',
          reason: parts.length > 1 ? 'multiple-options-truncated' : 'option-missing',
        };
      }
      return {
        rowId: row.id,
        rowTitle,
        status: 'converted',
        beforeValue: rawValue,
        beforeLabel,
        afterValue: option.id,
        afterLabel: option.name,
      };
    }

    case 'multiSelect': {
      if (sourceProp.type === 'select' && typeof rawValue === 'string') {
        const option = targetProp.options.find((candidate) => candidate.id === rawValue);
        if (option) {
          return {
            rowId: row.id,
            rowTitle,
            status: 'converted',
            beforeValue: rawValue,
            beforeLabel,
            afterValue: [option.id],
            afterLabel: option.name,
          };
        }
      }
      const parts = beforeLabel
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      const matched = parts
        .map((part) => targetProp.options.find((option) => option.name.toLowerCase() === part.toLowerCase()))
        .filter((option): option is NonNullable<typeof option> => Boolean(option));
      const ids = [...new Set(matched.map((option) => option.id))];
      if (parts.length === 0 || matched.length !== parts.length || ids.length === 0) {
        return {
          rowId: row.id,
          rowTitle,
          status: 'incompatible',
          beforeValue: rawValue,
          beforeLabel,
          afterValue: ids.length ? ids : null,
          afterLabel: ids.length ? formatValue(targetProp, ids) : '',
          reason: 'option-missing',
        };
      }
      return {
        rowId: row.id,
        rowTitle,
        status: 'converted',
        beforeValue: rawValue,
        beforeLabel,
        afterValue: ids,
        afterLabel: formatValue(targetProp, ids),
      };
    }

    case 'relation': {
      const targets = beforeLabel
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      if (targets.length === 0) {
        return {
          rowId: row.id,
          rowTitle,
          status: 'incompatible',
          beforeValue: rawValue,
          beforeLabel,
          afterValue: null,
          afterLabel: '',
          reason: 'unconvertible',
        };
      }
      return {
        rowId: row.id,
        rowTitle,
        status: 'converted',
        beforeValue: rawValue,
        beforeLabel,
        afterValue: targets,
        afterLabel: targets.join(', '),
      };
    }

    default: {
      const preserved =
        (isContactPropType(sourceProp.type) || isVaultFilePropType(sourceProp.type)) &&
        typeof rawValue === 'string'
          ? rawValue
          : beforeLabel;
      const text = preserved.trim();
      if (!text) {
        return {
          rowId: row.id,
          rowTitle,
          status: 'incompatible',
          beforeValue: rawValue,
          beforeLabel,
          afterValue: null,
          afterLabel: '',
          reason: 'unconvertible',
        };
      }
      return {
        rowId: row.id,
        rowTitle,
        status: 'converted',
        beforeValue: rawValue,
        beforeLabel,
        afterValue: preserved,
        afterLabel: preserved,
      };
    }
  }
}

/** Build a pure, readable conversion preview classifying every existing row without mutating state. */
export function previewPropertyConversion(
  input: PreviewPropertyConversionInput,
): PropertyConversionPreview {
  const { state, databaseId = '', sourceProp, targetType, rows, newId, protectedRowIds } = input;
  const dbPage = state && databaseId ? state.pages[databaseId] : undefined;
  const protectedDatabase = Boolean(
    input.protectedDatabase || dbPage?.encrypted || (databaseId && protectedRowIds?.has(databaseId)),
  );
  const targetProp = buildConvertedPropDef(sourceProp, targetType, rows, newId);
  const rowResults = rows.map((row) => classifyRowConversion(sourceProp, targetProp, row));

  const protectedCount = rows.filter((row) => row.encrypted || Boolean(protectedRowIds?.has(row.id))).length;
  const convertedRows = rowResults.filter((item) => item.status === 'converted');
  const emptyRows = rowResults.filter((item) => item.status === 'empty');
  const incompatibleRows = rowResults.filter((item) => item.status === 'incompatible');
  const nonEmptyCount = convertedRows.length + incompatibleRows.length;

  let blocker: PropertyConversionBlocker | null = null;
  if (targetType === sourceProp.type) blocker = 'same-type';
  else if (protectedDatabase || protectedCount > 0) blocker = 'protected';
  else if (nonEmptyCount > 0 && convertedRows.length === 0) blocker = 'all-incompatible';

  const hasLoss =
    incompatibleRows.length > 0 ||
    (sourceProp.type === 'formula' && Boolean(sourceProp.formula?.trim()));
  const impact =
    state && databaseId ? inspectPropertyDeletionImpact(state, databaseId, sourceProp.id) : null;

  const samples = [...incompatibleRows.slice(0, 3), ...convertedRows.slice(0, 4)].slice(0, 5);

  return {
    databaseId,
    sourceProp,
    targetProp,
    targetType,
    totalRows: rows.length,
    nonEmptyCount,
    convertedCount: convertedRows.length,
    emptyCount: emptyRows.length,
    incompatibleCount: incompatibleRows.length,
    protectedCount,
    protectedDatabase,
    hasLoss,
    requiresConfirmation: hasLoss,
    canApply: blocker === null,
    blocker,
    rows: rowResults,
    samples,
    impact,
  };
}

function sameStoredPropValue(a: PropValue | undefined, b: PropValue): boolean {
  const left = a ?? null;
  if (left === b) return true;
  if (Array.isArray(left) && Array.isArray(b)) {
    return left.length === b.length && left.every((item, index) => item === b[index]);
  }
  return false;
}

/** Plan an atomic property type conversion, refusing protected, all-incompatible, or unconfirmed lossy conversions. */
export function planPropertyConversion(input: PlanPropertyConversionInput): PropertyConversionPlan {
  const { state, databaseId, propertyId, targetType, newId, now, confirmLoss = false } = input;
  const page = state.pages[databaseId];
  const database = page?.kind === 'database' ? page.database : null;
  if (!page || !database) {
    return {
      ok: false,
      blocker: 'missing-database',
      reason: 'The target database could not be found.',
      preview: null,
    };
  }
  const sourceProp = database.properties.find((prop) => prop.id === propertyId);
  if (!sourceProp) {
    return {
      ok: false,
      blocker: 'missing-property',
      reason: 'The property could not be found.',
      preview: null,
    };
  }

  const activeRows = rowsOf(state, databaseId);
  const anyProtectedChild = childrenOf(state.pages, databaseId, true).some(
    (row) => row.trashedAt === null && (row.encrypted || Boolean(input.protectedRowIds?.has(row.id))),
  );
  const preview = previewPropertyConversion({
    state,
    databaseId,
    sourceProp,
    targetType,
    rows: activeRows,
    newId,
    protectedDatabase: Boolean(input.protectedDatabase || anyProtectedChild),
    protectedRowIds: input.protectedRowIds,
  });

  if (preview.blocker === 'same-type') {
    return {
      ok: false,
      blocker: 'same-type',
      reason: 'The property already uses this type.',
      preview,
    };
  }
  if (preview.blocker === 'protected') {
    return {
      ok: false,
      blocker: 'protected',
      reason: 'Protected or encrypted rows prevent converting this property.',
      preview,
    };
  }
  if (preview.blocker === 'all-incompatible') {
    return {
      ok: false,
      blocker: 'all-incompatible',
      reason: 'None of the existing non-empty values can be converted to the selected type.',
      preview,
    };
  }
  if (preview.requiresConfirmation && !confirmLoss) {
    return {
      ok: false,
      blocker: 'loss-unconfirmed',
      reason: 'This conversion discards incompatible values and requires explicit confirmation.',
      preview,
    };
  }

  const rowById = new Map(activeRows.map((row) => [row.id, row]));
  const commands: Command[] = [];
  if (sourceProp.type === 'relation' && sourceProp.inversePropertyId && targetType !== 'relation') {
    const unlinkPlan = planUnlinkInverseRelation({
      state,
      dbId: databaseId,
      propId: propertyId,
      protectedIds: input.protectedRowIds,
      now,
    });
    if (!unlinkPlan.ok) {
      return {
        ok: false,
        blocker: 'protected',
        reason: unlinkPlan.reason,
        preview,
      };
    }
    // Apply unlink on partner database if separate; local database.set below replaces sourceProp anyway.
    for (const cmd of unlinkPlan.commands) {
      if (cmd.type === 'database.set' && cmd.id !== databaseId) {
        commands.push(cmd);
      }
    }
    if (sourceProp.relation === databaseId) {
      const targetPropId = sourceProp.inversePropertyId;
      commands.push({
        type: 'database.set',
        id: databaseId,
        now,
        database: {
          ...database,
          properties: database.properties.map((item) => {
            if (item.id === propertyId) return preview.targetProp;
            if (item.id === targetPropId) {
              const { inversePropertyId: _old, ...rest } = item;
              return rest;
            }
            return item;
          }),
        },
      });
    } else {
      commands.push({
        type: 'database.set',
        id: databaseId,
        now,
        database: {
          ...database,
          properties: database.properties.map((item) => (item.id === propertyId ? preview.targetProp : item)),
        },
      });
    }
  } else {
    commands.push({
      type: 'database.set',
      id: databaseId,
      now,
      database: {
        ...database,
        properties: database.properties.map((item) => (item.id === propertyId ? preview.targetProp : item)),
      },
    });
  }
  for (const rowResult of preview.rows) {
    const existingRow = rowById.get(rowResult.rowId);
    if (!existingRow) continue;
    const current = existingRow.properties[propertyId];
    if (sameStoredPropValue(current, rowResult.afterValue)) continue;
    commands.push({
      type: 'page.setProperties',
      id: rowResult.rowId,
      now,
      values: { [propertyId]: rowResult.afterValue },
    });
  }

  return { ok: true, preview, commands };
}
