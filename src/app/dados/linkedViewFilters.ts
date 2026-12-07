import { contactDisplayText, contactSearchableText, isContactPropType, parseContactValue } from '../../core/contacts';
import type { ContactPropType } from '../../core/contacts';
import {
  dateTimeCalendarDay,
  isValidCivilDate,
  isValidIsoDateTime,
  parseDateTimeInput,
  parseDurationInput,
} from '../../core/dateTimeDuration';
import type { DurationUnit, PropType } from '../../core/model';
import { isCalculatedProperty } from '../../core/model';
import { validateVaultFilePath, vaultFileLabel } from '../../core/vaultFiles';
import { richCellPlainText, richCellSearchableText } from '../../core/richCell';
import {
  POLARIS_DADOS_ROW_TITLE_COLUMN,
  polarisDadosFilterOperatorsForType,
} from '../../core/polarisDadosView';
import type {
  PolarisDadosFilterGroup,
  PolarisDadosFilterGroupSet,
  PolarisDadosFilterOperator,
  PolarisDadosFilterRule,
  PolarisDadosViewFilter,
} from '../../core/polarisDadosView';
import type { DataApiRow } from '../plugins/dataApi';
import type { LinkedViewDeepReadonly } from '../plugins/linkedViewApi';
import { evaluateCell } from './formulas';
import type { FormulaEvaluationScope, ProviderProperty } from './formulas';

export function filterOperatorsForType(
  type: PropType | typeof POLARIS_DADOS_ROW_TITLE_COLUMN,
): readonly PolarisDadosFilterOperator[] {
  return polarisDadosFilterOperatorsForType(type);
}

export function defaultOperatorForType(
  type: PropType | typeof POLARIS_DADOS_ROW_TITLE_COLUMN,
): PolarisDadosFilterOperator {
  return filterOperatorsForType(type)[0]!;
}

export function isUnaryFilterOperator(op: PolarisDadosFilterOperator): boolean {
  return op === 'is_true' || op === 'is_false' || op === 'is_empty' || op === 'is_not_empty';
}

export function legacyFilterToGroupSet(filter: PolarisDadosViewFilter): PolarisDadosFilterGroupSet {
  return {
    combinator: 'and',
    groups: [
      {
        id: 'legacy-filter',
        combinator: 'and',
        rules: [{ propertyId: filter.propertyId, op: 'gte', value: filter.value }],
      },
    ],
  };
}

export function countSavedFilterRules(config: {
  readonly filter?: LinkedViewDeepReadonly<PolarisDadosViewFilter> | null;
  readonly filterGroups?: LinkedViewDeepReadonly<PolarisDadosFilterGroupSet> | null;
}): number {
  const legacyCount = config.filter ? 1 : 0;
  const groupCount = config.filterGroups
    ? config.filterGroups.groups.reduce((sum, group) => sum + group.rules.length, 0)
    : 0;
  return legacyCount + groupCount;
}

function parseFiniteTarget(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizeDateDay(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const isoDay = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (isoDay) return isoDay[1]!;
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return null;
  const d = new Date(parsed);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function matchText(text: string, op: PolarisDadosFilterOperator, rawTarget: unknown): boolean {
  if (op === 'is_empty') return text === '';
  if (op === 'is_not_empty') return text !== '';
  const needle = rawTarget === undefined || rawTarget === null ? '' : String(rawTarget).toLowerCase();
  const lower = text.toLowerCase();
  switch (op) {
    case 'contains':
      return lower.includes(needle);
    case 'not_contains':
      return !lower.includes(needle);
    case 'eq':
      return lower === needle;
    case 'neq':
      return lower !== needle;
    default:
      return false;
  }
}

function matchNumber(num: number | null, op: PolarisDadosFilterOperator, rawTarget: unknown): boolean {
  if (op === 'is_empty') return num === null;
  if (op === 'is_not_empty') return num !== null;
  const target = parseFiniteTarget(rawTarget);
  if (target === null) return false;
  switch (op) {
    case 'eq':
      return num !== null && num === target;
    case 'neq':
      return num === null || num !== target;
    case 'gt':
      return num !== null && num > target;
    case 'gte':
      return num !== null && num >= target;
    case 'lt':
      return num !== null && num < target;
    case 'lte':
      return num !== null && num <= target;
    default:
      return false;
  }
}

function matchBoolean(value: unknown, op: PolarisDadosFilterOperator, rawTarget: unknown): boolean {
  const isBool = typeof value === 'boolean';
  if (op === 'is_empty') return !isBool;
  if (op === 'is_not_empty') return isBool;
  if (op === 'is_true') return value === true;
  if (op === 'is_false') return value === false;
  if (op === 'eq' || op === 'neq') {
    const targetBool =
      typeof rawTarget === 'boolean'
        ? rawTarget
        : String(rawTarget ?? '').toLowerCase() === 'true'
          ? true
          : String(rawTarget ?? '').toLowerCase() === 'false'
            ? false
            : null;
    if (targetBool === null) return false;
    const eq = isBool && value === targetBool;
    return op === 'eq' ? eq : !eq;
  }
  return false;
}

function matchDate(value: unknown, op: PolarisDadosFilterOperator, rawTarget: unknown): boolean {
  const rowDay = normalizeDateDay(value);
  if (op === 'is_empty') return rowDay === null;
  if (op === 'is_not_empty') return rowDay !== null;
  const targetDay = normalizeDateDay(rawTarget);
  if (targetDay === null || rowDay === null) return false;
  switch (op) {
    case 'eq':
      return rowDay === targetDay;
    case 'neq':
      return rowDay !== targetDay;
    case 'before':
      return rowDay < targetDay;
    case 'after':
      return rowDay > targetDay;
    default:
      return false;
  }
}

function matchTimestamp(
  value: unknown,
  op: PolarisDadosFilterOperator,
  rawTarget: unknown,
  timeZone?: string,
): boolean {
  const rowMs =
    typeof value === 'number' && Number.isFinite(value)
      ? value
      : typeof value === 'string' && isValidIsoDateTime(value)
        ? Date.parse(value)
        : NaN;
  const hasRow = Number.isFinite(rowMs);
  if (op === 'is_empty') return !hasRow;
  if (op === 'is_not_empty') return hasRow;
  if (!hasRow) return false;
  if (typeof rawTarget === 'string' && isValidCivilDate(rawTarget.trim())) {
    const rowDay = dateTimeCalendarDay(new Date(rowMs).toISOString(), timeZone);
    if (!rowDay) return false;
    const targetDay = rawTarget.trim();
    switch (op) {
      case 'eq':
        return rowDay === targetDay;
      case 'neq':
        return rowDay !== targetDay;
      case 'before':
        return rowDay < targetDay;
      case 'after':
        return rowDay > targetDay;
      default:
        return false;
    }
  }
  const parsedTarget =
    typeof rawTarget === 'number' && Number.isFinite(rawTarget)
      ? rawTarget
      : typeof rawTarget === 'string'
        ? (() => {
            const parsed = parseDateTimeInput(rawTarget, timeZone);
            return parsed.ok && parsed.value ? Date.parse(parsed.value) : NaN;
          })()
        : NaN;
  if (!Number.isFinite(parsedTarget)) return false;
  switch (op) {
    case 'eq':
      return rowMs === parsedTarget;
    case 'neq':
      return rowMs !== parsedTarget;
    case 'before':
      return rowMs < parsedTarget;
    case 'after':
      return rowMs > parsedTarget;
    default:
      return false;
  }
}

function matchDuration(
  raw: unknown,
  op: PolarisDadosFilterOperator,
  rawTarget: unknown,
  unit?: DurationUnit,
): boolean {
  const num = typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
  if (op === 'is_empty') return num === null;
  if (op === 'is_not_empty') return num !== null;
  let target: number | null = null;
  if (typeof rawTarget === 'number' && Number.isFinite(rawTarget)) {
    target = rawTarget;
  } else if (typeof rawTarget === 'string') {
    const parsed = parseDurationInput(rawTarget, unit);
    if (parsed.ok) target = parsed.value;
  }
  if (target === null) return false;
  return matchNumber(num, op, target);
}

function matchSelectLike(
  property: ProviderProperty,
  raw: unknown,
  op: PolarisDadosFilterOperator,
  rawTarget: unknown,
): boolean {
  const items =
    property.type === 'multiSelect' || property.type === 'relation'
      ? Array.isArray(raw)
        ? raw.map(String)
        : typeof raw === 'string' && raw !== ''
          ? [raw]
          : []
      : typeof raw === 'string' && raw !== ''
        ? [raw]
        : [];
  if (op === 'is_empty') return items.length === 0;
  if (op === 'is_not_empty') return items.length > 0;
  const needle = rawTarget === undefined || rawTarget === null ? '' : String(rawTarget).trim().toLowerCase();
  if (!needle) return false;
  const pairs = items.map((id) => {
    const opt = property.options.find((candidate) => candidate.id === id);
    return { id: id.toLowerCase(), label: (opt?.name ?? id).toLowerCase() };
  });
  const exact = pairs.some((item) => item.id === needle || item.label === needle);
  switch (op) {
    case 'eq':
      return exact;
    case 'neq':
      return !exact;
    case 'contains':
      return pairs.some((item) => item.id.includes(needle) || item.label.includes(needle));
    case 'not_contains':
      return !pairs.some((item) => item.id.includes(needle) || item.label.includes(needle));
    default:
      return false;
  }
}

function matchContactValue(
  type: ContactPropType,
  rawText: string,
  op: PolarisDadosFilterOperator,
  rawTarget: unknown,
): boolean {
  if (op === 'is_empty') return rawText === '';
  if (op === 'is_not_empty') return rawText !== '';
  if (op === 'eq' || op === 'neq') {
    const needle = rawTarget === undefined || rawTarget === null ? '' : String(rawTarget).toLowerCase();
    const parsed = parseContactValue(type, rawText);
    const display = contactDisplayText(type, rawText).toLowerCase();
    const exact =
      rawText !== '' &&
      (display === needle || parsed.target.trim().toLowerCase() === needle || rawText.trim().toLowerCase() === needle);
    return op === 'eq' ? exact : !exact;
  }
  const searchable = rawText ? contactSearchableText(type, rawText) : '';
  return matchText(searchable, op, rawTarget);
}

export function matchesFilterRule(
  row: DataApiRow,
  rule: LinkedViewDeepReadonly<PolarisDadosFilterRule>,
  properties: readonly ProviderProperty[],
  scope?: FormulaEvaluationScope,
): { readonly matched: boolean; readonly unavailable: boolean } {
  if (rule.propertyId === POLARIS_DADOS_ROW_TITLE_COLUMN) {
    if (rule.op === 'is_empty') return { matched: row.title.trim() === '', unavailable: false };
    if (rule.op === 'is_not_empty') return { matched: row.title.trim() !== '', unavailable: false };
    return { matched: matchText(row.title, rule.op, rule.value), unavailable: false };
  }
  const property = properties.find((candidate) => candidate.id === rule.propertyId);
  if (!property) return { matched: true, unavailable: true };

  if (isCalculatedProperty(property)) {
    const evaluated = evaluateCell(row, properties, property, scope);
    if (evaluated.kind === 'error') {
      return { matched: rule.op === 'is_not_empty', unavailable: false };
    }
    if (evaluated.kind === 'missing' || evaluated.kind === 'null') {
      if (rule.op === 'is_empty') return { matched: true, unavailable: false };
      if (rule.op === 'is_not_empty') return { matched: false, unavailable: false };
      if (rule.op === 'neq') return { matched: true, unavailable: false };
      if (rule.op === 'not_contains') return { matched: true, unavailable: false };
      return { matched: false, unavailable: false };
    }
    if (evaluated.kind === 'number') {
      if (rule.op === 'contains' || rule.op === 'not_contains') {
        return { matched: matchText(String(evaluated.value), rule.op, rule.value), unavailable: false };
      }
      if (property.type === 'duration') {
        return {
          matched: matchDuration(evaluated.value, rule.op, rule.value, property.durationUnit),
          unavailable: false,
        };
      }
      return { matched: matchNumber(evaluated.value, rule.op, rule.value), unavailable: false };
    }
    if (evaluated.kind === 'boolean') {
      return { matched: matchBoolean(evaluated.value, rule.op, rule.value), unavailable: false };
    }
    if (evaluated.kind === 'list') {
      if (rule.op === 'is_empty') return { matched: evaluated.value.length === 0, unavailable: false };
      if (rule.op === 'is_not_empty') return { matched: evaluated.value.length > 0, unavailable: false };
      const needle = String(rule.value ?? '').trim().toLowerCase();
      const items = evaluated.value.map((v) => String(v).toLowerCase());
      if (rule.op === 'eq') return { matched: needle !== '' && items.includes(needle), unavailable: false };
      if (rule.op === 'neq') return { matched: needle !== '' && !items.includes(needle), unavailable: false };
      if (rule.op === 'contains') return { matched: needle !== '' && items.some((i) => i.includes(needle)), unavailable: false };
      if (rule.op === 'not_contains') return { matched: needle !== '' && !items.some((i) => i.includes(needle)), unavailable: false };
      return { matched: false, unavailable: false };
    }
    if (property.type === 'date') {
      return { matched: matchDate(evaluated.value, rule.op, rule.value), unavailable: false };
    }
    if (property.type === 'datetime') {
      return {
        matched: matchTimestamp(evaluated.value, rule.op, rule.value, property.timezone),
        unavailable: false,
      };
    }
    if (property.type === 'select') {
      return { matched: matchSelectLike(property, evaluated.value, rule.op, rule.value), unavailable: false };
    }
    if (isContactPropType(property.type)) {
      return { matched: matchContactValue(property.type, evaluated.value, rule.op, rule.value), unavailable: false };
    }
    if (property.type === 'richText') {
      const rawText = evaluated.value;
      if (rule.op === 'is_empty') return { matched: rawText.trim() === '', unavailable: false };
      if (rule.op === 'is_not_empty') return { matched: rawText.trim() !== '', unavailable: false };
      if (rule.op === 'eq' || rule.op === 'neq') {
        const needle = rule.value === undefined || rule.value === null ? '' : String(rule.value).trim().toLowerCase();
        const plain = richCellPlainText(rawText).trim().toLowerCase();
        const exact = rawText.trim() !== '' && (plain === needle || rawText.trim().toLowerCase() === needle);
        return { matched: rule.op === 'eq' ? exact : !exact, unavailable: false };
      }
      return { matched: matchText(richCellSearchableText(rawText), rule.op, rule.value), unavailable: false };
    }
    return { matched: matchText(evaluated.value, rule.op, rule.value), unavailable: false };
  }

  const raw = row.properties[property.id];
  switch (property.type) {
    case 'number': {
      const num = typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
      return { matched: matchNumber(num, rule.op, rule.value), unavailable: false };
    }
    case 'duration':
      return {
        matched: matchDuration(raw, rule.op, rule.value, property.durationUnit),
        unavailable: false,
      };
    case 'checkbox':
      return { matched: matchBoolean(raw, rule.op, rule.value), unavailable: false };
    case 'date':
      return { matched: matchDate(raw, rule.op, rule.value), unavailable: false };
    case 'datetime':
      return {
        matched: matchTimestamp(raw, rule.op, rule.value, property.timezone),
        unavailable: false,
      };
    case 'createdTime':
      return {
        matched: matchTimestamp(row.createdAt, rule.op, rule.value, property.timezone),
        unavailable: false,
      };
    case 'updatedTime':
      return {
        matched: matchTimestamp(row.updatedAt, rule.op, rule.value, property.timezone),
        unavailable: false,
      };
    case 'select':
    case 'multiSelect':
    case 'relation':
      return { matched: matchSelectLike(property, raw, rule.op, rule.value), unavailable: false };
    case 'url':
    case 'email':
    case 'phone': {
      const rawText = raw === undefined || raw === null ? '' : String(raw);
      return { matched: matchContactValue(property.type, rawText, rule.op, rule.value), unavailable: false };
    }
    case 'file':
    case 'image': {
      const rawText = raw === undefined || raw === null ? '' : String(raw);
      if (rule.op === 'is_empty') return { matched: rawText === '', unavailable: false };
      if (rule.op === 'is_not_empty') return { matched: rawText !== '', unavailable: false };
      const label = rawText ? vaultFileLabel(rawText) : '';
      if (rule.op === 'eq' || rule.op === 'neq') {
        const needle = rule.value === undefined || rule.value === null ? '' : String(rule.value).trim().toLowerCase();
        const checked = rawText ? validateVaultFilePath(rawText) : null;
        const resolved = checked?.ok ? checked.value.toLowerCase() : rawText.trim().toLowerCase();
        const exact = rawText !== '' && (label.toLowerCase() === needle || resolved === needle);
        return { matched: rule.op === 'eq' ? exact : !exact, unavailable: false };
      }
      const searchable = rawText ? `${label} ${rawText}` : '';
      return { matched: matchText(searchable, rule.op, rule.value), unavailable: false };
    }
    case 'richText': {
      const rawText = raw === undefined || raw === null ? '' : String(raw);
      if (rule.op === 'is_empty') return { matched: rawText.trim() === '', unavailable: false };
      if (rule.op === 'is_not_empty') return { matched: rawText.trim() !== '', unavailable: false };
      if (rule.op === 'eq' || rule.op === 'neq') {
        const needle = rule.value === undefined || rule.value === null ? '' : String(rule.value).trim().toLowerCase();
        const plain = richCellPlainText(rawText).trim().toLowerCase();
        const exact = rawText.trim() !== '' && (plain === needle || rawText.trim().toLowerCase() === needle);
        return { matched: rule.op === 'eq' ? exact : !exact, unavailable: false };
      }
      const searchable = rawText ? richCellSearchableText(rawText) : '';
      return { matched: matchText(searchable, rule.op, rule.value), unavailable: false };
    }
    case 'text':
    default: {
      const text = raw === undefined || raw === null ? '' : String(raw);
      return { matched: matchText(text, rule.op, rule.value), unavailable: false };
    }
  }
}

function evaluateGroup(
  row: DataApiRow,
  group: LinkedViewDeepReadonly<PolarisDadosFilterGroup>,
  properties: readonly ProviderProperty[],
  scope: FormulaEvaluationScope | undefined,
  unavailableSet: Set<number>,
): boolean {
  const validResults: boolean[] = [];
  group.rules.forEach((rule, index) => {
    const res = matchesFilterRule(row, rule, properties, scope);
    if (res.unavailable) {
      unavailableSet.add(index);
      return;
    }
    validResults.push(res.matched);
  });
  if (validResults.length === 0) return true;
  return group.combinator === 'or' ? validResults.some(Boolean) : validResults.every(Boolean);
}

export function evaluateSavedFilterGroups(
  rows: readonly DataApiRow[],
  config: {
    readonly filter?: LinkedViewDeepReadonly<PolarisDadosViewFilter> | null;
    readonly filterGroups?: LinkedViewDeepReadonly<PolarisDadosFilterGroupSet> | null;
  },
  properties: readonly ProviderProperty[],
  scope?: FormulaEvaluationScope,
): {
  readonly rows: readonly DataApiRow[];
  readonly filterUnavailable: boolean;
  readonly savedRuleCount: number;
} {
  const savedRuleCount = countSavedFilterRules(config);
  let filterUnavailable = false;
  let currentRows = rows;

  if (config.filter) {
    const filterProperty = properties.find((candidate) => candidate.id === config.filter!.propertyId);
    if (!filterProperty || filterProperty.type !== 'number') {
      filterUnavailable = true;
    } else {
      currentRows = currentRows.filter((row) => {
        const evaluated = isCalculatedProperty(filterProperty)
          ? evaluateCell(row, properties, filterProperty, scope)
          : null;
        const value = evaluated
          ? evaluated.kind === 'number'
            ? evaluated.value
            : null
          : row.properties[filterProperty.id];
        return typeof value === 'number' && Number.isFinite(value) && value >= config.filter!.value;
      });
    }
  }

  const groupSet = config.filterGroups;
  if (groupSet && groupSet.groups.length > 0) {
    const activeGroups = groupSet.groups.filter((group) => group.rules.length > 0);
    if (activeGroups.length > 0) {
      for (const group of activeGroups) {
        for (const rule of group.rules) {
          if (
            rule.propertyId !== POLARIS_DADOS_ROW_TITLE_COLUMN &&
            !properties.some((candidate) => candidate.id === rule.propertyId)
          ) {
            filterUnavailable = true;
          }
        }
      }
      currentRows = currentRows.filter((row) => {
        const groupOutcomes: boolean[] = [];
        for (const group of activeGroups) {
          const validRules = group.rules.filter(
            (rule) =>
              rule.propertyId === POLARIS_DADOS_ROW_TITLE_COLUMN ||
              properties.some((candidate) => candidate.id === rule.propertyId),
          );
          if (validRules.length === 0) continue;
          const unavailableIndices = new Set<number>();
          const groupMatch = evaluateGroup(
            row,
            { ...group, rules: validRules },
            properties,
            scope,
            unavailableIndices,
          );
          groupOutcomes.push(groupMatch);
        }
        if (groupOutcomes.length === 0) return true;
        return groupSet.combinator === 'or' ? groupOutcomes.some(Boolean) : groupOutcomes.every(Boolean);
      });
    }
  }

  return {
    rows: currentRows,
    filterUnavailable,
    savedRuleCount,
  };
}
