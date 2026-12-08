// how one page maps to its markdown file: frontmatter for metadata, the body for content
import { dailyTitle, parseDateKey } from '../daily';
import {
  isTimeZoneEligiblePropType,
  isValidCivilDate,
  isValidIsoDateTime,
  parseDurationInput,
  validateDurationValue,
} from '../dateTimeDuration';
import { validateVaultFilePath } from '../vaultFiles';
import { MAX_RICH_CELL_LENGTH } from '../richCell';
import { isRecord } from '../doc';
import { validPageIcon } from '../icons';
import { normalizeDatabase } from '../migrations';
import { serializeConditionalFormats } from '../conditionalFormats';
import { normalizeNamedControls } from '../controls';
import {
  COLORS,
  displayTitle,
  DURATION_UNITS,
  canStoreFormulaForProperty,
  isValidCurrencyCode,
  isValidLocaleTag,
  isValidTimeZone,
  MAX_ICON_LENGTH,
  MAX_PROP_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
  DEFAULT_COVER_POSITION,
  normalizeCoverPosition,
  validCover,
} from '../model';
import type {
  DatabaseDef,
  PageKind,
  PageMeta,
  NamedControlDef,
  PropDef,
  PropValue,
  SelectOption,
} from '../model';
import {
  findKey,
  joinFrontmatter,
  MANAGED_KEYS,
  readTags,
  splitFrontmatter,
  updateFrontmatter,
  updateMorrowNoteStyleFile,
} from './frontmatter';
import type { NoteStyle } from '../noteStyle';

export { MANAGED_KEYS };
const FILE_KINDS = new Set<PageKind>(['journal', 'templates', 'database']);
const RESERVED_MANAGED_PROPERTY_NAMES = new Set([...MANAGED_KEYS].map((key) => key.toLocaleLowerCase()));
// a database property can not use a name morrow already gives a meaning to
export function reservedPropertyName(name: string): boolean {
  const clean = name.trim().toLocaleLowerCase();
  return RESERVED_MANAGED_PROPERTY_NAMES.has(clean) || clean === 'aliases';
}

export interface PageSource {
  // frontmatter keys in the order the file had them
  keyOrder: string[];
  // the frontmatter as it was read, and its exact text, reused when nothing in it changed
  rawData: Record<string, unknown> | null;
  rawHead: string;
  rawYaml: string;
  // the body as read from disk, kept while the page has not been edited in morrow
  body: string | null;
  // other names the page answers to in [[links]], from obsidian's aliases property
  aliases: string[];
}

export interface ReadPage {
  title: string | null;
  icon: string | null;
  cover: string | null;
  calculatedResultBackground: boolean | null;
  coverPosition: number;
  kind: PageKind | null;
  tags: string[];
  controls: NamedControlDef[];
  database: DatabaseDef | null;
  // every frontmatter value, property values are mapped once the parent database is known
  data: Record<string, unknown>;
  // the values morrow does not manage, database rows take theirs out of here
  extra: Record<string, unknown>;
  source: PageSource;
  body: string;
  error: string | null;
}

export function readPageText(text: string): ReadPage {
  const split = splitFrontmatter(text);
  const data = split.data ?? {};
  const title =
    typeof data.title === 'string' && data.title.trim()
      ? data.title.replace(/[\r\n\t]+/g, ' ').slice(0, MAX_TITLE_LENGTH)
      : null;
  const icon = typeof data.icon === 'string' && data.icon && validPageIcon(data.icon) ? data.icon : null;
  const cover = validCover(data.cover);
  const kind = FILE_KINDS.has(data.kind as PageKind) ? (data.kind as PageKind) : null;
  const hasCalculatedResultBackground = Object.hasOwn(data, 'morrowCalculatedResultBackground');
  const rawCalculatedResultBackground = data.morrowCalculatedResultBackground;
  const calculatedResultBackgroundProblem =
    hasCalculatedResultBackground && typeof rawCalculatedResultBackground !== 'boolean'
      ? 'Calculated result background metadata is invalid. The file was left read only.'
      : null;
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) if (!MANAGED_KEYS.has(key)) extra[key] = value;
  const database = kind === 'database' ? normalizeDatabase(data.database) : null;
  const controls = normalizeNamedControls(data.morrowControls);
  if (
    database &&
    isRecord(data.polarisDados) &&
    data.polarisDados.version === 1 &&
    data.polarisDados.provider === 'polaris-dados' &&
    Object.keys(data.polarisDados).length === 2
  ) {
    database.legacyFormulaDialect = 'polaris-dados-v1';
  }
  const aliases = (
    Array.isArray(data.aliases) ? data.aliases : typeof data.aliases === 'string' ? [data.aliases] : []
  )
    .filter((alias): alias is string => typeof alias === 'string' && alias.trim().length > 0)
    .map((alias) => alias.trim());
  return {
    title,
    icon,
    calculatedResultBackground:
      typeof rawCalculatedResultBackground === 'boolean' ? rawCalculatedResultBackground : null,
    cover,
    coverPosition:
      cover && !cover.startsWith('gradient-')
        ? normalizeCoverPosition(data.morrowCoverPosition)
        : DEFAULT_COVER_POSITION,
    kind,
    tags: readTags(data.tags ?? data.tag),
    controls: controls ?? [],
    database,
    data,
    extra,
    source: {
      keyOrder: Object.keys(data),
      rawData: split.data,
      rawHead: text.startsWith('\uFEFF') ? `\uFEFF${split.head}` : split.head,
      rawYaml: split.yaml,
      body: split.body,
      aliases,
    },
    body: split.body,
    error:
      split.error ??
      (controls === null
        ? 'Named control metadata is invalid.'
        : calculatedResultBackgroundProblem),
  };
}

// the title a file implies on its own, so frontmatter only carries a title when it differs
export function impliedTitle(fileBase: string, dailyDate: string | null): string {
  const date = dailyDate ? parseDateKey(dailyDate) : null;
  return date ? dailyTitle(date) : fileBase;
}

export function managedFrontmatter(
  page: PageMeta,
  fileBase: string,
  parentDatabase: DatabaseDef | null,
): Map<string, unknown> {
  const out = new Map<string, unknown>();
  const title = displayTitle(page);
  if (title !== impliedTitle(fileBase, page.dailyDate)) out.set('title', title);
  if (page.icon && page.kind !== 'canvas') out.set('icon', page.icon);
  if (page.cover && page.kind !== 'canvas') out.set('cover', page.cover);
  if (typeof page.calculatedResultBackground === 'boolean' && page.kind !== 'canvas')
    out.set('morrowCalculatedResultBackground', page.calculatedResultBackground);
  if (
    page.cover &&
    !page.cover.startsWith('gradient-') &&
    page.kind !== 'canvas' &&
    page.coverPosition !== DEFAULT_COVER_POSITION
  )
    out.set('morrowCoverPosition', page.coverPosition);
  const controls = page.controls ?? [];
  if (controls.length > 0 && page.kind !== 'canvas') out.set('morrowControls', controls);
  if (FILE_KINDS.has(page.kind)) out.set('kind', page.kind);
  if (page.tags.length > 0) out.set('tags', [...page.tags]);
  for (const prop of parentDatabase?.properties ?? []) {
    const propValue = page.properties[prop.id];
    const preserveExplicitBlank =
      Object.hasOwn(page.properties, prop.id) &&
      (propValue === null || propValue === '' || (Array.isArray(propValue) && propValue.length === 0));
    const value = writeProperty(prop, propValue, preserveExplicitBlank);
    if (value !== undefined) out.set(prop.name, value);
  }
  if (page.kind === 'database' && page.database) out.set('database', databaseToYaml(page.database));
  return out;
}

// keeps the order and unknown keys of the existing frontmatter, adds new keys at the end
export function composeFrontmatter(
  managed: Map<string, unknown>,
  extra: Record<string, unknown>,
  source: PageSource | null,
  page?: PageMeta,
): Record<string, unknown> {
  const keyOrder = source?.keyOrder ?? [];
  // morrow's own values win over other keys of the same name
  const values = new Map<string, unknown>(managed);
  if (source?.rawHead && source.rawData && page) preserveEquivalentManagedValues(values, source, page);
  for (const [key, value] of Object.entries(extra)) if (!values.has(key)) values.set(key, value);
  // a key keeps the spelling its file already uses, so date stays date rather than turning into Date
  const spellings = new Map<string, string>();
  for (const key of keyOrder) if (!spellings.has(key.toLowerCase())) spellings.set(key.toLowerCase(), key);
  const named = new Map<string, unknown>();
  for (const [key, value] of values) {
    const existing = keyOrder.includes(key) ? key : spellings.get(key.toLowerCase());
    const spelling = existing && (existing === key || !values.has(existing)) ? existing : key;
    named.set(named.has(spelling) ? key : spelling, value);
  }
  const out: Record<string, unknown> = {};
  for (const key of keyOrder) if (named.has(key)) out[key] = named.get(key);
  for (const [key, value] of named) if (!Object.hasOwn(out, key)) out[key] = value;
  return out;
}

function preserveEquivalentManagedValues(
  managed: Map<string, unknown>,
  source: PageSource,
  page: PageMeta,
): void {
  const original = readPageText(source.rawHead);
  const candidateTitle = displayTitle(page);
  const equivalent = [
    {
      keys: ['title'],
      same: managed.has('title')
        ? sameValue(original.title, managed.get('title'))
        : original.title === null || sameValue(original.title, candidateTitle),
    },
    { keys: ['icon'], same: sameValue(original.icon, managed.get('icon') ?? null) },
    { keys: ['cover'], same: sameValue(original.cover, validCover(managed.get('cover'))) },
    {
      keys: ['morrowCoverPosition'],
      same:
        sameValue(original.cover, validCover(managed.get('cover'))) &&
        (original.cover === null || original.cover.startsWith('gradient-')
          ? true
          : sameValue(original.coverPosition, normalizeCoverPosition(managed.get('morrowCoverPosition')))),
    },
    { keys: ['kind'], same: sameValue(original.kind, managed.get('kind') ?? null) },
    { keys: ['morrowControls'], same: sameValue(original.controls ?? [], managed.get('morrowControls') ?? []) },
    {
      keys: ['tag', 'tags'],
      same: sameValue(original.tags, readTags(managed.get('tags') ?? managed.get('tag'))),
    },
    {
      keys: ['database'],
      same: samePersistedDatabase(
        original.database,
        managed.has('database') ? normalizeDatabase(managed.get('database')) : null,
      ),
    },
  ];
  for (const group of equivalent) {
    if (!group.same) continue;
    const originalKeys = group.keys.filter((key) => Object.hasOwn(source.rawData!, key));
    if (originalKeys.length === 0) continue;
    for (const key of group.keys) managed.delete(key);
    for (const key of originalKeys) managed.set(key, source.rawData![key]);
  }
}

function samePersistedDatabase(left: DatabaseDef | null, right: DatabaseDef | null): boolean {
  const leftPersisted = left ? { ...left } : null;
  const rightPersisted = right ? { ...right } : null;
  if (leftPersisted) delete leftPersisted.legacyFormulaDialect;
  if (rightPersisted) delete rightPersisted.legacyFormulaDialect;
  return sameValue(leftPersisted, rightPersisted);
}

export class UnsafeFrontmatterUpdateError extends Error {
  constructor() {
    super(
      'The page properties were not written because its YAML frontmatter cannot be changed without risking another value. No files were changed.',
    );
    this.name = 'UnsafeFrontmatterUpdateError';
  }
}

export function renderPageText(
  frontmatter: Record<string, unknown>,
  source: PageSource | null,
  body: string,
): string {
  if (source?.rawData && source.rawHead && sameValue(frontmatter, source.rawData))
    return source.rawHead + body;
  const styleKey = Object.keys(frontmatter).find((key) => key.toLowerCase() === 'morrowNoteStyle'.toLowerCase());
  if (source && styleKey && sameWithoutNoteStyle(frontmatter, source.rawData ?? {})) {
    const updated = updateMorrowNoteStyleFile(
      source.rawHead + body,
      frontmatter[styleKey] as NoteStyle,
    );
    if (updated !== null) return updated;
    throw new UnsafeFrontmatterUpdateError();
  }
  if (source?.rawHead && source.rawData === null) {
    // A BOM without a YAML block is part of the Markdown file, not evidence of malformed frontmatter.
    if (source.rawHead === '\uFEFF') return `${source.rawHead}${joinFrontmatter(frontmatter, body)}`;
    if (Object.keys(frontmatter).length === 0) return source.rawHead + body;
    throw new UnsafeFrontmatterUpdateError();
  }
  if (source?.rawData && source.rawHead) {
    const updated = updateFrontmatter(source.rawYaml, source.rawData, frontmatter, body, true);
    if (updated !== null) return `${source.rawHead.startsWith('\uFEFF') ? '\uFEFF' : ''}${updated}`;
    throw new UnsafeFrontmatterUpdateError();
  }
  return joinFrontmatter(frontmatter, body);
}

function sameWithoutNoteStyle(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  const withoutStyle = (value: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(value).filter(([key]) => key.toLowerCase() !== 'morrowNoteStyle'.toLowerCase()),
    );
  return sameValue(withoutStyle(left), withoutStyle(right));
}

export function writeProperty(prop: PropDef, value: PropValue | undefined, preserveNull = false): unknown {
  if (prop.type === 'formula' || prop.type === 'createdTime' || prop.type === 'updatedTime') return undefined;
  if (value === null && preserveNull) return null;
  if (value === '' && preserveNull) {
    return prop.type === 'text' || prop.type === 'richText' ? '' : null;
  }
  if (
    preserveNull &&
    Array.isArray(value) &&
    value.length === 0 &&
    (prop.type === 'multiSelect' || prop.type === 'relation')
  )
    return [];
  if (
    value === null ||
    value === undefined ||
    (value === '' && !preserveNull)
  )
    return undefined;
  switch (prop.type) {
    case 'text':
    case 'richText':
      return typeof value === 'string' ? value : preserveNull ? undefined : String(value);
    case 'url':
    case 'email':
    case 'phone':
      return typeof value === 'string' ? value : preserveNull ? undefined : String(value);
    case 'file':
    case 'image':
      return typeof value === 'string' && validateVaultFilePath(value).ok ? value : undefined;
    case 'number':
      return typeof value === 'number' ? value : undefined;
    case 'checkbox':
      return typeof value === 'boolean' ? value : undefined;
    case 'select': {
      const option = prop.options.find((candidate) => candidate.id === value);
      return option?.name;
    }
    case 'date':
      return typeof value === 'string' && isValidCivilDate(value) ? value : undefined;
    case 'datetime':
      return typeof value === 'string' && isValidIsoDateTime(value) ? value : undefined;
    case 'duration':
      return typeof value === 'number' && validateDurationValue(value).ok ? value : undefined;
    case 'relation': {
      // links in the frontmatter, the way obsidian writes them, so the related pages show up in its graph too
      const targets = (Array.isArray(value) ? value : [String(value)]).filter(Boolean);
      return targets.length ? targets.map((target) => `[[${target}]]`) : undefined;
    }
    case 'multiSelect': {
      const names = (Array.isArray(value) ? value : [])
        .map((id) => prop.options.find((option) => option.id === id)?.name)
        .filter((name): name is string => typeof name === 'string');
      return names.length > 0 ? names : undefined;
    }
    default:
      return typeof value === 'string' ? value : String(value);
  }
}

// reads a frontmatter value as the property's type, adding select options it has not seen yet
export function readProperty(
  prop: PropDef,
  raw: unknown,
  newOptionId: () => string,
  preserveOptedInValue = false,
): { value: PropValue; added: SelectOption[] } {
  const added: SelectOption[] = [];
  const optionFor = (name: string): string => {
    const known = [...prop.options, ...added].find(
      (option) => option.name.toLowerCase() === name.toLowerCase(),
    );
    if (known) return known.id;
    const option: SelectOption = {
      id: newOptionId(),
      name: name.slice(0, 200),
      color: COLORS[(prop.options.length + added.length) % COLORS.length]!,
    };
    added.push(option);
    return option.id;
  };
  switch (prop.type) {
    case 'text':
    case 'richText': {
      if (preserveOptedInValue) {
        return {
          value: typeof raw === 'string' && raw.length <= MAX_RICH_CELL_LENGTH ? raw : null,
          added,
        };
      }
      if (typeof raw === 'string') return { value: raw.length > 0 ? raw : null, added };
      if (typeof raw === 'number' || typeof raw === 'boolean') return { value: String(raw), added };
      return { value: null, added };
    }
    case 'url':
    case 'email':
    case 'phone': {
      if (typeof raw === 'string') {
        if (preserveOptedInValue && raw.length > 10_000) return { value: null, added };
        return { value: raw.trim() ? raw : null, added };
      }
      if (!preserveOptedInValue && (typeof raw === 'number' || typeof raw === 'boolean')) {
        return { value: String(raw), added };
      }
      return { value: null, added };
    }
    case 'file':
    case 'image': {
      if (typeof raw !== 'string') return { value: null, added };
      const checked = validateVaultFilePath(raw);
      if (!checked.ok) return { value: null, added };
      if (preserveOptedInValue && checked.value !== raw) return { value: null, added };
      return { value: checked.value, added };
    }
    case 'number': {
      const value = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN;
      return { value: Number.isFinite(value) && raw !== '' ? value : null, added };
    }
    case 'checkbox': {
      if (raw === null || raw === undefined || raw === '') return { value: null, added };
      if (typeof raw === 'boolean') return { value: raw, added };
      if (typeof raw === 'string') {
        const text = raw.trim();
        if (/^(true|yes|x|1)$/i.test(text)) return { value: true, added };
        if (/^(false|no|0)$/i.test(text)) return { value: false, added };
      }
      return { value: null, added };
    }
    case 'select': {
      const name = scalarText(Array.isArray(raw) ? raw[0] : raw);
      return { value: name ? optionFor(name) : null, added };
    }
    case 'multiSelect': {
      if (preserveOptedInValue && Array.isArray(raw) && raw.length === 0) return { value: [], added };
      const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
      const ids = list
        .map(scalarText)
        .filter((name): name is string => !!name)
        .map(optionFor);
      return { value: ids.length ? [...new Set(ids)] : null, added };
    }
    case 'formula':
    case 'createdTime':
    case 'updatedTime':
      return { value: null, added };
    case 'relation': {
      if (preserveOptedInValue && Array.isArray(raw) && raw.length === 0) return { value: [], added };
      const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/,(?![^[]*\]\])/) : [];
      const targets = list
        .map(scalarText)
        .map((text) =>
          (text ?? '')
            .replace(/^\[\[|\]\]$/g, '')
            .split('|')[0]!
            .trim(),
        )
        .filter(Boolean);
      return { value: targets.length ? [...new Set(targets)].slice(0, 500) : null, added };
    }
    case 'date': {
      const text = raw instanceof Date ? raw.toISOString() : scalarText(raw);
      const match = text ? /^\d{4}-\d{2}-\d{2}/.exec(text) : null;
      return { value: match && isValidCivilDate(match[0]) ? match[0] : null, added };
    }
    case 'datetime': {
      if (raw instanceof Date) {
        return { value: Number.isFinite(raw.getTime()) ? raw.toISOString() : null, added };
      }
      const text = scalarText(raw);
      if (!text || !isValidIsoDateTime(text)) return { value: null, added };
      return {
        value: preserveOptedInValue ? text : new Date(Date.parse(text)).toISOString(),
        added,
      };
    }
    case 'duration': {
      if (typeof raw === 'number') {
        return { value: validateDurationValue(raw).ok ? raw : null, added };
      }
      if (!preserveOptedInValue && typeof raw === 'string') {
        const parsed = parseDurationInput(raw, prop.durationUnit);
        return { value: parsed.ok ? parsed.value : null, added };
      }
      return { value: null, added };
    }
    default: {
      const text = scalarText(raw);
      return { value: text || null, added };
    }
  }
}

// moves a row's values for the database's properties out of its other frontmatter, matching names the way
// obsidian does, without caring about case. adds the select options it meets to the properties it is given
export function takeProperties(
  database: DatabaseDef,
  extra: Record<string, unknown>,
  properties: Record<string, PropValue>,
  newOptionId: () => string,
): void {
  for (const prop of database.properties) {
    if (prop.type === 'formula' || prop.type === 'createdTime' || prop.type === 'updatedTime') continue;
    const key = findKey(extra, prop.name);
    if (key === undefined) continue;
    const raw = extra[key];
    const preserveExplicitBlank =
      raw === null ||
      raw === '' ||
      (Array.isArray(raw) && raw.length === 0 && (prop.type === 'multiSelect' || prop.type === 'relation'));
    const read = readProperty(prop, raw, newOptionId, preserveExplicitBlank);
    if (read.added.length) prop.options.push(...read.added);
    if (read.value !== null || preserveExplicitBlank) properties[prop.id] = read.value;
    // a value the property can not hold, like a date written in words, stays so saving never drops it
    if (read.value !== null || preserveExplicitBlank) delete extra[key];
  }
}

function scalarText(value: unknown): string | null {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

function databaseToYaml(database: DatabaseDef): Record<string, unknown> {
  const titleLabel = database.titleLabel?.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 200);
  const displayPropertyId =
    database.displayPropertyId &&
    database.properties.some((prop) => prop.id === database.displayPropertyId)
      ? database.displayPropertyId
      : undefined;
  return {
    ...(titleLabel ? { titleLabel } : {}),
    ...(displayPropertyId ? { displayPropertyId } : {}),
    properties: database.properties.map((prop) => {
      const icon = prop.icon?.trim();
      const description = prop.description?.trim().slice(0, MAX_PROP_DESCRIPTION_LENGTH);
      const numericEligible = prop.type === 'number' || prop.type === 'formula';
      const currency =
        numericEligible &&
        prop.display !== 'bar' &&
        prop.display !== 'percent' &&
        prop.display !== 'scale' &&
        prop.currency &&
        isValidCurrencyCode(prop.currency)
          ? prop.currency.trim().toUpperCase()
          : undefined;
      const display =
        numericEligible &&
        (prop.display === 'bar' || prop.display === 'percent' || prop.display === 'scale')
          ? prop.display
          : numericEligible && (prop.display === 'currency' || currency !== undefined)
            ? 'currency'
            : undefined;
      const precision =
        numericEligible &&
        prop.precision !== undefined &&
        Number.isInteger(prop.precision) &&
        prop.precision >= 0 &&
        prop.precision <= 20
          ? prop.precision
          : undefined;
      const locale =
        numericEligible && prop.locale && isValidLocaleTag(prop.locale)
          ? (Intl.getCanonicalLocales(prop.locale.trim())[0] ?? prop.locale.trim())
          : undefined;
      const negativeStyle =
        numericEligible && prop.negativeStyle === 'parentheses' ? 'parentheses' : undefined;
      const min = numericEligible && prop.min !== undefined && Number.isFinite(prop.min) ? prop.min : undefined;
      const step =
        numericEligible && prop.step !== undefined && Number.isFinite(prop.step) && prop.step > 0
          ? prop.step
          : undefined;
      const max =
        numericEligible &&
        prop.max !== undefined &&
        Number.isFinite(prop.max) &&
        (min === undefined || prop.max >= min) &&
        !(display === 'bar' && min === undefined && prop.max <= 0) &&
        !(display === 'bar' && min === undefined && step === undefined && prop.max === 100)
          ? prop.max
          : undefined;
      const timezone =
        isTimeZoneEligiblePropType(prop.type) && prop.timezone && isValidTimeZone(prop.timezone)
          ? prop.timezone.trim()
          : undefined;
      const durationUnit =
        prop.type === 'duration' && prop.durationUnit && DURATION_UNITS.includes(prop.durationUnit)
          ? prop.durationUnit
          : undefined;
      return {
        id: prop.id,
        name: prop.name,
        type: prop.type,
        ...(prop.fillMode ? { fillMode: prop.fillMode } : {}),
        ...(prop.defaultValue !== undefined ? { defaultValue: prop.defaultValue } : {}),
        ...(prop.defaultRelationRowIds !== undefined
          ? { defaultRelationRowIds: [...prop.defaultRelationRowIds] }
          : {}),
        ...(prop.defaultSequence ? { defaultSequence: { ...prop.defaultSequence } } : {}),
        ...(prop.sequenceNext !== undefined && Number.isFinite(prop.sequenceNext)
          ? { sequenceNext: prop.sequenceNext }
          : {}),
        ...(prop.defaultFormula !== undefined ? { defaultFormula: prop.defaultFormula } : {}),
        ...(prop.defaultFormulaBindings?.length
          ? { defaultFormulaBindings: prop.defaultFormulaBindings.map((binding) => ({ ...binding })) }
          : {}),
        ...(icon && !/[\r\n\t]/.test(icon) && [...icon].length <= MAX_ICON_LENGTH ? { icon } : {}),
        ...(description ? { description } : {}),
        ...(prop.options.length ? { options: prop.options.map((option) => ({ ...option })) } : {}),
        ...(canStoreFormulaForProperty(prop) && prop.formula !== undefined ? { formula: prop.formula } : {}),
        ...(canStoreFormulaForProperty(prop) && prop.formulaBindings?.length
          ? { formulaBindings: prop.formulaBindings.map((binding) => ({ ...binding })) }
          : {}),
        ...(prop.type === 'formula' && prop.formulaResultType
          ? { formulaResultType: prop.formulaResultType }
          : {}),
        ...(prop.type === 'formula' && prop.format ? { format: { ...prop.format } } : {}),
        ...(display ? { display } : {}),
        ...(currency ? { currency } : {}),
        ...(precision !== undefined ? { precision } : {}),
        ...(locale ? { locale } : {}),
        ...(negativeStyle ? { negativeStyle } : {}),
        ...(min !== undefined ? { min } : {}),
        ...(max !== undefined ? { max } : {}),
        ...(step !== undefined ? { step } : {}),
        ...(timezone ? { timezone } : {}),
        ...(durationUnit ? { durationUnit } : {}),
        ...(prop.type === 'text' && prop.wrap ? { wrap: true } : {}),
        ...(prop.type === 'relation' && prop.relation ? { relation: prop.relation } : {}),
        ...(prop.type === 'relation' && prop.relationLimit === 'single' ? { relationLimit: 'single' } : {}),
        ...(prop.type === 'relation' && prop.relation && prop.inversePropertyId
          ? { inversePropertyId: prop.inversePropertyId }
          : {}),
        ...(prop.type === 'formula' && prop.notify ? { notify: true } : {}),
        ...(prop.type === 'formula' && prop.notify && prop.notifyWhen ? { notifyWhen: prop.notifyWhen } : {}),
      };
    }),
    views: database.views.map((view) => ({
      id: view.id,
      name: view.name,
      type: view.type,
      ...(view.filters.length ? { filters: view.filters.map((filter) => ({ ...filter })) } : {}),
      ...(view.sorts.length ? { sorts: view.sorts.map((sort) => ({ ...sort })) } : {}),
      ...(view.groupBy ? { groupBy: view.groupBy } : {}),
      ...(view.dateProp ? { dateProp: view.dateProp } : {}),
      ...(view.endProp ? { endProp: view.endProp } : {}),
      ...(view.hidden.length ? { hidden: [...view.hidden] } : {}),
      ...(view.widths && Object.keys(view.widths).length ? { widths: { ...view.widths } } : {}),
      ...(view.columns?.length ? { columns: [...view.columns] } : {}),
      ...(view.order !== undefined ? { order: [...view.order] } : {}),
      ...(view.groupOrder?.length ? { groupOrder: [...view.groupOrder] } : {}),
      ...(view.hiddenGroups?.length ? { hiddenGroups: [...view.hiddenGroups] } : {}),
      ...(view.collapsedGroups?.length ? { collapsedGroups: [...view.collapsedGroups] } : {}),
      ...(view.hideEmptyGroups ? { hideEmptyGroups: true } : {}),
      ...(view.limit !== undefined ? { limit: view.limit } : {}),
      ...(view.frozen ? { frozen: view.frozen } : {}),
      ...(view.frozenThrough !== undefined ? { frozenThrough: view.frozenThrough } : {}),
      ...(view.rowHeight === 'compact' || view.rowHeight === 'tall' ? { rowHeight: view.rowHeight } : {}),
      ...(view.search?.trim() ? { search: view.search } : {}),
      ...(view.footerCalculations && Object.keys(view.footerCalculations).length
        ? { footerCalculations: { ...view.footerCalculations } }
        : {}),
      ...(view.summaries !== undefined ? { summaries: { ...view.summaries } } : {}),
      ...(view.widgets ? { widgets: view.widgets.map((widget) => ({ ...widget })) } : {}),
      ...(view.conditionalFormats?.length || view.unsupportedConditionalFormats?.length
        ? {
            conditionalFormats: serializeConditionalFormats(
              view.conditionalFormats,
              view.unsupportedConditionalFormats,
            ),
          }
        : {}),
    })),
    ...(database.actions?.length
      ? {
          actions: database.actions.map((action) => ({
            id: action.id,
            name: action.name,
            type: action.type,
            ...(action.disabledWhen ? { disabledWhen: { ...action.disabledWhen } } : {}),
            ...(action.type === 'distributeCurrency'
              ? {
                  totalProp: action.totalProp,
                  countProp: action.countProp,
                  amountProp: action.amountProp,
                }
              : {}),
          })),
        }
      : {}),
    ...(database.automations?.length
      ? {
          automations: database.automations.map((automation) => ({
            id: automation.id,
            when: { ...automation.when },
            then: { ...automation.then },
          })),
        }
      : {}),
  };
}

export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((item, i) => sameValue(item, b[i]));
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => Object.hasOwn(b, key) && sameValue(a[key], b[key]))
    );
  }
  return false;
}
