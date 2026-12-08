// every workspace change goes through here, pure and never throwing
import {
  isReadOnlyTimestampPropType,
  isValidCivilDate,
  isValidIsoDateTime,
  validateDurationValue,
} from './dateTimeDuration';
import { isVaultFilePropType, validateVaultFilePath } from './vaultFiles';
import { isRichTextPropType, validateRichCellMarkdown } from './richCell';
import { sameValue } from './vault/pageFile';
import { isRecord, validateDoc } from './doc';
import { normalizeExtra, normalizeTag } from './vault/frontmatter';
import { conditionalFormatRulesProblem, normalizeDatabase } from './migrations';
import { tableActionsIssue } from './tableActionSchema';
import { bindFormulaReferences } from './formulaBindings';
import type { FormulaBindingDatabase } from './formulaBindings';
import { bindPageFormulaReferences, documentResults } from './namedReferenceNetwork';
import { encodeInlineFormulaAttrs } from './inlineFormula';
import { isValidNoteStyleInput, mergeNoteStyleExtra, restoreNoteStyleExtra } from './noteStyle';
import type { NoteStyle, StoredNoteStyle } from './noteStyle';
import { conditionalFormatRuleConfigurationProblem, formulaResult } from './database';
import type { LegacyFormulaContextFactory } from './database';
import {
  inspectInverseRelation,
  planRelationBatchUpdate,
  relationTargets,
  relationTitleResolvesUniquelyToRow,
} from './relations';
import { parseFormula } from './legacyFormula';
import type { Expr, FormulaEvaluationContext, FormulaRuntimeValue, FormulaSpan } from './legacyFormula';
import {
  DEFAULT_COVER_POSITION,
  displayTitle,
  emptyDoc,
  isCalculatedProperty,
  MAX_TITLE_LENGTH,
  newPageMeta,
  normalizeCoverPosition,
  PAGE_KINDS,
  validCover,
  validCoverPosition,
} from './model';
import type { DatabaseDef, DocNode, FormulaReferenceBinding, NamedControlDef, NamedControlValue, PageId, PageKind, PageMeta, PropDef, PropValue, WorkspaceState } from './model';
import { validPageIcon } from './icons';
import { validateNumericConstraint } from './numberFormatting';
import {
  namedControlValueError,
  namedControlValueErrorInState,
  namedControlValuesEqual,
  normalizeNamedControls,
} from './controls';
import { errorMessage, fail, ok } from './result';
import type { Result } from './result';
import { setTaskChecked } from './tasks';
import { childrenOf, descendantsOf, isDescendantOf, isEffectivelyTrashed, livePages } from './tree';

export type Command =
  | {
      type: 'page.create';
      id: PageId;
      parentId: PageId | null;
      now: number;
      title?: string;
      icon?: string | null;
      kind?: PageKind;
      dailyDate?: string | null;
      doc?: DocNode;
      index?: number;
      tags?: string[];
      hideTasks?: boolean;
      extra?: Record<string, unknown>;
      cover?: string | null;
      coverPosition?: number;
      properties?: Record<string, PropValue>;
      database?: DatabaseDef | null;
      noteStyle?: NoteStyle;
      calculatedResultBackground?: boolean;
    }
  | { type: 'page.rename'; id: PageId; title: string; now: number }
  | { type: 'page.setIcon'; id: PageId; icon: string | null; now: number }
  | { type: 'page.move'; id: PageId; parentId: PageId | null; index?: number }
  | { type: 'page.duplicate'; id: PageId; newId: PageId; now: number }
  | { type: 'page.setDoc'; id: PageId; doc: DocNode; now: number }
  | { type: 'page.setFavorite'; id: PageId; favorite: boolean }
  // now archives the page, null brings it back to the sidebar
  | { type: 'page.setArchived'; id: PageId; now: number | null }
  | { type: 'page.setHideTasks'; id: PageId; hide: boolean }
  | { type: 'page.markOpened'; id: PageId; now: number }
  | { type: 'page.trash'; id: PageId; now: number }
  | { type: 'page.restore'; id: PageId }
  | { type: 'page.deleteForever'; id: PageId }
  | { type: 'trash.empty' }
  | { type: 'task.setChecked'; pageId: PageId; index: number; checked: boolean; now: number }
  | { type: 'page.setTags'; id: PageId; tags: string[]; now: number }
  | { type: 'page.setCover'; id: PageId; cover: string | null; coverPosition?: number; now: number }
  | { type: 'page.setNoteStyle'; id: PageId; style: NoteStyle; now: number }
  | { type: 'page.restoreNoteStyle'; id: PageId; style: StoredNoteStyle | null; now: number }
  | { type: 'page.setEncrypted'; id: PageId; encrypted: boolean; now: number }
  | { type: 'page.setKind'; id: PageId; kind: PageKind; now: number }
  // merges values into a database row, null clears a value
  | { type: 'page.setProperties'; id: PageId; values: Record<string, PropValue>; now: number }
  // replaces a page's database values, its other frontmatter, or both
  | {
      type: 'page.setFields';
      id: PageId;
      properties?: Record<string, PropValue>;
      extra?: Record<string, unknown>;
      controls?: NamedControlDef[];
      now: number;
    }
  | { type: 'page.control.configure'; id: PageId; control: NamedControlDef; includeValue?: boolean; now: number }
  | { type: 'page.control.setValue'; id: PageId; controlId: string; value: NamedControlValue; now: number }
  | { type: 'page.control.reset'; id: PageId; controlId: string; now: number }
  | { type: 'page.control.delete'; id: PageId; controlId: string; now: number }
  | { type: 'database.set'; id: PageId; database: DatabaseDef; now: number }
  | { type: 'pages.insert'; pages: PageMeta[]; docs: Record<PageId, DocNode> };

interface NamedControlHistoryReplayMetadata {
  pageId: PageId;
  controlId: string;
  schemaSignature: string;
  expectedValue: NamedControlValue;
  targetValue: NamedControlValue;
}

const namedControlHistoryReplayCommands = new WeakMap<object, NamedControlHistoryReplayMetadata>();

/** Creates an unforgeable value command for replaying one accepted workspace-history step. */
export function createNamedControlHistoryReplayCommand(
  command: Extract<Command, { type: 'page.control.setValue' }>,
  expectedControl: NamedControlDef,
  expectedValue: NamedControlValue,
): Command {
  const replay = Object.freeze({
    ...command,
    value: Array.isArray(command.value) ? [...command.value] : command.value,
  });
  const { value: _value, ...configuration } = expectedControl;
  namedControlHistoryReplayCommands.set(replay, {
    pageId: command.id,
    controlId: command.controlId,
    schemaSignature: JSON.stringify(configuration),
    expectedValue: Array.isArray(expectedValue) ? [...expectedValue] : expectedValue,
    targetValue: Array.isArray(command.value) ? [...command.value] : command.value,
  });
  return replay;
}

// records touched by a command, storage writes exactly these
export interface Changes {
  pages: Set<PageId>;
  docs: Set<PageId>;
  removed: Set<PageId>;
}

export interface Applied {
  state: WorkspaceState;
  changes: Changes;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function emptyChanges(): Changes {
  return { pages: new Set(), docs: new Set(), removed: new Set() };
}

export function applyCommand(state: WorkspaceState, command: Command): Result<Applied> {
  try {
    return dispatch(state, command);
  } catch (error) {
    return fail(`Unexpected error in ${describe(command)}: ${errorMessage(error)}`);
  }
}

function describe(command: unknown): string {
  return typeof command === 'object' && command !== null && 'type' in command
    ? String((command as { type: unknown }).type)
    : 'command';
}

function dispatch(state: WorkspaceState, command: Command): Result<Applied> {
  switch (command.type) {
    case 'page.create':
      return createPage(state, command);
    case 'page.rename': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      const title = normalizeTitle(command.title);
      if (title === page.value.title) return unchanged(state);
      return updatePage(state, { ...page.value, title, updatedAt: command.now });
    }
    case 'page.setIcon': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      const icon = normalizeIcon(command.icon);
      if (!icon.ok) return icon;
      return updatePage(state, { ...page.value, icon: icon.value, updatedAt: command.now });
    }
    case 'page.move':
      return movePage(state, command.id, command.parentId, command.index);
    case 'page.duplicate':
      return duplicatePage(state, command);
    case 'page.setDoc': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      const doc = validateDoc(command.doc);
      if (!doc.ok) return doc;
      const next = withChanges(state, { pages: [{ ...page.value, updatedAt: command.now }] });
      return setDocs(next, { [command.id]: doc.value });
    }
    case 'page.setFavorite': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      if (page.value.favorite === command.favorite) return unchanged(state);
      return updatePage(state, { ...page.value, favorite: command.favorite === true });
    }
    case 'page.setArchived': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      if ((page.value.archivedAt === null) === (command.now === null)) return unchanged(state);
      return updatePage(state, { ...page.value, archivedAt: command.now });
    }
    case 'page.setHideTasks': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      if (page.value.hideTasks === command.hide) return unchanged(state);
      return updatePage(state, { ...page.value, hideTasks: command.hide === true });
    }
    case 'page.markOpened': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      return updatePage(state, { ...page.value, lastOpenedAt: command.now });
    }
    case 'page.trash': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      if (page.value.trashedAt !== null) return unchanged(state);
      return updatePage(state, { ...page.value, trashedAt: command.now });
    }
    case 'page.restore':
      return restorePage(state, command.id);
    case 'page.deleteForever': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      if (!isEffectivelyTrashed(state.pages, command.id)) {
        return fail('Only pages in the trash can be deleted permanently.');
      }
      return removePages(state, [command.id, ...descendantsOf(state.pages, command.id).map((p) => p.id)]);
    }
    case 'trash.empty': {
      const live = new Set(livePages(state.pages).map((page) => page.id));
      return removePages(
        state,
        Object.keys(state.pages).filter((id) => !live.has(id)),
      );
    }
    case 'task.setChecked': {
      const page = requirePage(state, command.pageId);
      if (!page.ok) return page;
      const doc = state.docs[command.pageId];
      const next = doc ? setTaskChecked(doc, command.index, command.checked === true) : null;
      if (!next) return fail('That checklist item no longer exists.');
      const withPage = withChanges(state, { pages: [{ ...page.value, updatedAt: command.now }] });
      return setDocs(withPage, { [command.pageId]: next });
    }
    case 'pages.insert':
      return insertPages(state, command.pages, command.docs);
    case 'page.setTags': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      const tags = normalizeTags(command.tags);
      if (tags.join('\n') === page.value.tags.join('\n')) return unchanged(state);
      return updatePage(state, { ...page.value, tags, updatedAt: command.now });
    }
    case 'page.setCover': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      const cover = command.cover === null ? null : validCover(command.cover);
      if (command.cover !== null && cover === null) return fail('Invalid cover.');
      if (command.coverPosition !== undefined && !validCoverPosition(command.coverPosition))
        return fail('Invalid cover position.');
      const coverPosition =
        cover === null || cover.startsWith('gradient-')
          ? DEFAULT_COVER_POSITION
          : command.coverPosition === undefined
            ? cover === page.value.cover
              ? page.value.coverPosition
              : DEFAULT_COVER_POSITION
            : normalizeCoverPosition(command.coverPosition);
      if (cover === page.value.cover && coverPosition === page.value.coverPosition) return unchanged(state);
      return updatePage(state, { ...page.value, cover, coverPosition, updatedAt: command.now });
    }
    case 'page.setNoteStyle': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      if (page.value.kind !== 'page' && page.value.kind !== 'journal' && page.value.kind !== 'templates')
        return fail('Note styles can only be saved on physical Markdown pages.');
      if (!isValidNoteStyleInput(command.style)) return fail('Invalid note style.');
      const extra = mergeNoteStyleExtra(page.value.extra, command.style);
      if (!extra) return fail('This note style uses an unsupported format and was left unchanged.');
      if (JSON.stringify(extra) === JSON.stringify(page.value.extra)) return unchanged(state);
      return updatePage(state, { ...page.value, extra, updatedAt: command.now });
    }
    case 'page.restoreNoteStyle': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      if (page.value.kind !== 'page' && page.value.kind !== 'journal' && page.value.kind !== 'templates')
        return fail('Note styles can only be restored on physical Markdown pages.');
      if (command.style !== null && !isValidNoteStyleInput(command.style)) return fail('Invalid note style.');
      const extra = restoreNoteStyleExtra(page.value.extra, command.style);
      if (!extra) return fail('This note style uses an unsupported format and was left unchanged.');
      if (JSON.stringify(extra) === JSON.stringify(page.value.extra)) return unchanged(state);
      return updatePage(state, { ...page.value, extra, updatedAt: command.now });
    }
    case 'page.setEncrypted': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      if (page.value.kind !== 'page') return fail('Only ordinary pages can be encrypted.');
      if (page.value.encrypted === command.encrypted) return unchanged(state);
      return updatePage(state, {
        ...page.value,
        encrypted: command.encrypted === true,
        updatedAt: command.now,
      });
    }
    case 'page.setKind': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      if (!PAGE_KINDS.includes(command.kind)) return fail('Unknown page kind.');
      if (page.value.kind === command.kind) return unchanged(state);
      const database =
        command.kind === 'database' ? (page.value.database ?? { properties: [], views: [] }) : null;
      return updatePage(state, { ...page.value, kind: command.kind, database, updatedAt: command.now });
    }
    case 'page.setProperties': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      const parentDb = page.value.parentId ? state.pages[page.value.parentId]?.database : null;
      const properties = { ...page.value.properties };
      for (const [key, value] of Object.entries(command.values ?? {})) {
        if (!ID_PATTERN.test(key)) return fail('Invalid property.');
        const prop = parentDb?.properties.find((candidate) => candidate.id === key);
        if (prop && isCalculatedProperty(prop)) {
          if (JSON.stringify(value) === JSON.stringify(page.value.properties[key])) continue;
          return fail(`${prop.name} is calculated and cannot be edited.`);
        }
        if (value === null || value === '' || (Array.isArray(value) && value.length === 0)) {
          delete properties[key];
        } else if (validValue(value)) {
          const err = prop ? validatePropWriteValue(prop, value) : null;
          if (err) return fail(err);
          properties[key] = value;
        } else return fail('Invalid property value.');
      }
      return updatePage(state, { ...page.value, properties, updatedAt: command.now });
    }
    case 'page.setFields': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      const next = { ...page.value, updatedAt: command.now };
      if (command.properties !== undefined) {
        const parentDb = page.value.parentId ? state.pages[page.value.parentId]?.database : null;
        const properties: Record<string, PropValue> = {};
        for (const [key, value] of Object.entries(command.properties ?? {})) {
          if (!ID_PATTERN.test(key)) return fail('Invalid property.');
          if (value === null || value === '' || (Array.isArray(value) && value.length === 0)) continue;
          if (!validValue(value)) return fail('Invalid property value.');
          const prop = parentDb?.properties.find((candidate) => candidate.id === key);
          if (
            prop &&
            isCalculatedProperty(prop) &&
            JSON.stringify(value) !== JSON.stringify(page.value.properties[key])
          ) return fail(`${prop.name} is calculated and cannot be edited.`);
          properties[key] = value;
        }
        for (const prop of parentDb?.properties ?? []) {
          if (
            isCalculatedProperty(prop) &&
            Object.hasOwn(page.value.properties, prop.id) &&
            !Object.hasOwn(properties, prop.id)
          ) properties[prop.id] = page.value.properties[prop.id]!;
        }
        next.properties = properties;
      }
      if (command.extra !== undefined) next.extra = normalizeExtra(command.extra);
      if (command.controls !== undefined) {
        const controls = normalizeNamedControls(command.controls);
        if (!controls) return fail('Invalid named controls.');
        next.controls = controls;
      }
      return updatePage(state, next);
    }
    case 'page.control.configure': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      if (page.value.kind === 'canvas' || page.value.kind === 'database')
        return fail('Named controls can only be stored in a normal note.');
      const controls = page.value.controls ?? [];
      const currentIndex = controls.findIndex((item) => item.id === command.control.id);
      const current = currentIndex >= 0 ? controls[currentIndex] : undefined;
      const [normalized] = normalizeNamedControls([command.control]) ?? [];
      if (!normalized) return fail('Invalid named control.');
      if (controls.some((item) => item.id !== normalized.id && item.name.toLocaleLowerCase() === normalized.name.toLocaleLowerCase()))
        return fail('A named control with that name already exists.');
      const control = current && !command.includeValue
        ? { ...normalized, value: current.value }
        : normalized;
      const currentValueChanged = Boolean(
        current && command.includeValue && !namedControlValuesEqual(current.value, control.value),
      );
      const valueError = namedControlValueError(control, control.value);
      if (valueError) return fail(`The current value is incompatible: ${valueError}`);
      const defaultError = namedControlValueError(control, control.defaultValue);
      if (defaultError) return fail(`The default value is incompatible: ${defaultError}`);
      if (control.type === 'relation') {
        const targetId = control.relation?.targetDatabaseId ?? null;
        const currentTargetId = current?.type === 'relation' ? current.relation?.targetDatabaseId ?? null : null;
        const targetChanged = current?.type !== 'relation' || currentTargetId !== targetId;
        const target = targetId ? state.pages[targetId] : undefined;
        const targetAvailable = Boolean(
          target &&
          target.kind === 'database' &&
          target.database &&
          !isEffectivelyTrashed(state.pages, target.id),
        );
        if ((targetChanged || !targetId) && !targetAvailable)
          return fail('Choose an available database for this relation control.');
        if (targetChanged || currentValueChanged) {
          const currentRelationError = namedControlValueErrorInState(control, control.value, state);
          if (currentRelationError)
            return fail(`The current relation value is incompatible: ${currentRelationError}`);
        }
        if (
          targetChanged ||
          !current ||
          !namedControlValuesEqual(current.defaultValue, control.defaultValue)
        ) {
          const defaultRelationError = namedControlValueErrorInState(control, control.defaultValue, state);
          if (defaultRelationError)
            return fail(`The default relation value is incompatible: ${defaultRelationError}`);
        }
      }
      const controlsNext = [...controls];
      if (currentIndex >= 0) controlsNext[currentIndex] = control;
      else {
        if (controls.length >= 100) return fail('This page already has the maximum number of named controls.');
        controlsNext.push(control);
      }
      return updatePage(state, { ...page.value, controls: controlsNext, updatedAt: command.now });
    }
    case 'page.control.setValue': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      if (page.value.kind === 'canvas' || page.value.kind === 'database')
        return fail('Named controls can only be used in a normal note.');
      const controlsBefore = page.value.controls ?? [];
      const index = controlsBefore.findIndex((item) => item.id === command.controlId);
      if (index < 0) return fail('That named control no longer exists.');
      const current = controlsBefore[index]!;
      const historyReplay = namedControlHistoryReplayCommands.get(command);
      const replayAllowed = Boolean(
        historyReplay &&
        historyReplay.pageId === command.id &&
        historyReplay.controlId === command.controlId &&
        namedControlValuesEqual(historyReplay.targetValue, command.value) &&
        namedControlValuesEqual(current.value, historyReplay.expectedValue) &&
        namedControlSchemaSignature(current) === historyReplay.schemaSignature,
      );
      if (historyReplay && !replayAllowed)
        return fail('The named control changed before its history step could be replayed.');
      const structuralError = namedControlValueError(current, command.value);
      if (structuralError) return fail(structuralError);
      const error = namedControlValueErrorInState(current, command.value, state);
      if (error && (!replayAllowed || historicalRelationReplayError(current, command.value, state)))
        return fail(error);
      if (namedControlValuesEqual(current.value, command.value)) return unchanged(state);
      const controls = [...controlsBefore];
      controls[index] = {
        ...current,
        value: Array.isArray(command.value) ? [...command.value] : command.value,
      };
      return updatePage(state, { ...page.value, controls, updatedAt: command.now });
    }
    case 'page.control.reset': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      const control = (page.value.controls ?? []).find((item) => item.id === command.controlId);
      if (!control) return fail('That named control no longer exists.');
      return dispatch(state, {
        type: 'page.control.setValue', id: command.id, controlId: command.controlId,
        value: control.defaultValue, now: command.now,
      });
    }
    case 'page.control.delete': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      if (page.value.kind === 'canvas' || page.value.kind === 'database')
        return fail('Named controls can only be used in a normal note.');
      const controlsBefore = page.value.controls ?? [];
      const controls = controlsBefore.filter((item) => item.id !== command.controlId);
      if (controls.length === controlsBefore.length) return unchanged(state);
      return updatePage(state, { ...page.value, controls, updatedAt: command.now });
    }
    case 'database.set': {
      const page = requirePage(state, command.id);
      if (!page.ok) return page;
      if (page.value.kind !== 'database') return fail('That page is not a database.');
      const previousViews = new Map((page.value.database?.views ?? []).map((view) => [view.id, view] as const));
      for (const view of command.database.views) {
        const conditionalFormatProblem = conditionalFormatRulesProblem(view.conditionalFormats);
        if (conditionalFormatProblem) return fail(conditionalFormatProblem);
        const previous = previousViews.get(view.id);
        const previousRules = previous?.conditionalFormats ?? [];
        const nextRules = view.conditionalFormats ?? [];
        if (previous?.unsupportedConditionalFormats?.some((entry) => entry.wholeList) &&
          !sameValue(previousRules, nextRules)) {
          return fail('This view has an unsupported conditional formatting list and cannot accept rule edits.');
        }
        if (view.unsupportedConditionalFormats !== undefined &&
          !sameValue(previous?.unsupportedConditionalFormats ?? [], view.unsupportedConditionalFormats)) {
          return fail('Opaque conditional formatting entries cannot be added or changed by this version.');
        }
        const previousById = new Map(previousRules.map((rule) => [rule.id, rule] as const));
        for (const rule of nextRules) {
          if (sameValue(previousById.get(rule.id), rule)) continue;
          const problem = conditionalFormatRuleConfigurationProblem(rule, command.database, state);
          if (problem) return fail(problem);
        }
      }
      if (hasInvalidSequenceDefinition(command.database)) return fail('Invalid numeric sequence configuration.');
      if (hasInvalidRelationDefaultDefinition(command.database)) return fail('Invalid relation row default configuration.');
      if (hasInvalidTableActions(command.database)) {
        return fail('Remove or reconfigure unsupported table actions before changing the table columns.');
      }
      const databaseInput = {
        ...command.database,
        views: command.database.views.map((view) => {
          const previous = previousViews.get(view.id);
          if (!previous?.unsupportedConditionalFormats?.length) return view;
          return { ...view, unsupportedConditionalFormats: previous.unsupportedConditionalFormats };
        }),
      };
      const database = normalizeDatabase(databaseInput);
      if (!database) return fail('Invalid database.');
      return updatePage(state, {
        ...page.value,
        database: preserveSequenceHighWater(page.value.database, database),
        updatedAt: command.now,
      });
    }
    default: {
      const unknown: never = command;
      return fail(`Unknown command: ${describe(unknown)}`);
    }
  }
}

function namedControlSchemaSignature(control: NamedControlDef): string {
  const { value: _value, ...configuration } = control;
  return JSON.stringify(configuration);
}

/** History may restore the same row ID after trashing; normal writes still use full state validation. */
function historicalRelationReplayError(
  control: NamedControlDef,
  value: NamedControlValue,
  state: WorkspaceState,
): string | null {
  if (
    control.type !== 'relation' || value === null ||
    (!Array.isArray(value) && typeof value !== 'string')
  ) return 'Not a historical relation value.';
  const tableId = control.relation?.targetDatabaseId;
  const table = tableId ? state.pages[tableId] : undefined;
  if (
    !tableId || !table || table.kind !== 'database' || !table.database ||
    isEffectivelyTrashed(state.pages, tableId)
  ) return 'The relation table is unavailable.';
  const ids = Array.isArray(value) ? value : [value];
  const rowsMatchTable = ids.every((id) => {
    const row = state.pages[id];
    return Boolean(row && row.parentId === tableId);
  });
  const includesTrashedRow = ids.some((id) => isEffectivelyTrashed(state.pages, id));
  return rowsMatchTable && includesTrashedRow
    ? null
    : 'The historical relation value no longer matches its table.';
}

function hasInvalidSequenceDefinition(database: unknown): boolean {
  if (typeof database !== 'object' || database === null || !('properties' in database)) return false;
  const properties = (database as { properties?: unknown }).properties;
  if (!Array.isArray(properties)) return false;
  return properties.some((raw) => {
    if (typeof raw !== 'object' || raw === null) return false;
    const property = raw as Record<string, unknown>;
    if (
      Object.hasOwn(property, 'sequenceNext') &&
      (property.type !== 'number' || typeof property.sequenceNext !== 'number' || !Number.isFinite(property.sequenceNext))
    ) return true;
    if (!Object.hasOwn(property, 'defaultSequence')) return false;
    const sequence = property.defaultSequence;
    if (typeof sequence !== 'object' || sequence === null) return true;
    const record = sequence as Record<string, unknown>;
    const { start, increment } = record;
    return (
      property.type !== 'number' ||
      (property.fillMode !== undefined && property.fillMode !== 'default') ||
      Object.hasOwn(property, 'defaultValue') ||
      Object.hasOwn(property, 'defaultFormula') ||
      Object.keys(record).some((key) => key !== 'start' && key !== 'increment') ||
      typeof start !== 'number' || !Number.isFinite(start) ||
      typeof increment !== 'number' || !Number.isFinite(increment) || increment <= 0 ||
      !Number.isFinite(start + increment) || start + increment <= start
    );
  });
}

function hasInvalidRelationDefaultDefinition(database: unknown): boolean {
  if (typeof database !== 'object' || database === null || !('properties' in database)) return false;
  const properties = (database as { properties?: unknown }).properties;
  if (!Array.isArray(properties)) return false;
  return properties.some((raw) => {
    if (typeof raw !== 'object' || raw === null) return false;
    const property = raw as Record<string, unknown>;
    if (!Object.hasOwn(property, 'defaultRelationRowIds')) return false;
    const rowIds = property.defaultRelationRowIds;
    return (
      property.type !== 'relation' ||
      (property.fillMode !== undefined && property.fillMode !== 'default') ||
      !Array.isArray(rowIds) ||
      rowIds.length > 200 ||
      rowIds.some((id) => typeof id !== 'string' || !ID_PATTERN.test(id)) ||
      new Set(rowIds).size !== rowIds.length ||
      (property.relationLimit === 'single' && rowIds.length > 1) ||
      property.defaultValue !== undefined ||
      property.defaultFormula !== undefined
    );
  });
}

function hasInvalidTableActions(database: unknown): boolean {
  if (!isRecord(database)) return false;
  const properties = Array.isArray(database.properties)
    ? database.properties.filter(isRecord) as unknown as PropDef[]
    : [];
  return tableActionsIssue(database.actions, properties) !== null;
}

function preserveSequenceHighWater(current: DatabaseDef | null, next: DatabaseDef): DatabaseDef {
  const properties = next.properties.map((property) => {
    if (property.type !== 'number') return property;
    const previous = current?.properties.find((candidate) => candidate.id === property.id);
    const floor = previous?.type === 'number' ? previous.sequenceNext : undefined;
    return floor !== undefined && (property.sequenceNext === undefined || property.sequenceNext < floor)
      ? { ...property, sequenceNext: floor }
      : property;
  });
  return properties.some((property, index) => property !== next.properties[index])
    ? { ...next, properties }
    : next;
}

export function databaseHasSequenceDefaults(database: DatabaseDef | null | undefined): boolean {
  return Boolean(
    database?.properties.some(
      (property) => property.type === 'number' && property.fillMode === 'default' && property.defaultSequence,
    ),
  );
}

function coerceDefaultValue(prop: PropDef, value: PropValue): PropValue | undefined {
  if (value === null || value === '' || (Array.isArray(value) && value.length === 0)) return value;
  if (prop.type === 'select') {
    if (typeof value !== 'string') return undefined;
    return prop.options.find(
      (option) => option.id === value || option.name.toLowerCase() === value.toLowerCase(),
    )?.id;
  }
  if (prop.type === 'multiSelect') {
    const entries = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : null;
    if (!entries) return undefined;
    const options = entries.map((entry) =>
      prop.options.find((option) => option.id === entry.trim() || option.name.toLowerCase() === entry.trim().toLowerCase()),
    );
    if (options.some((option) => !option)) return undefined;
    return [...new Set(options.map((option) => option!.id))];
  }
  switch (prop.type) {
    case 'text':
    case 'richText':
    case 'url':
    case 'email':
    case 'phone':
    case 'file':
    case 'image':
    case 'date':
    case 'datetime':
      return typeof value === 'string' ? value : undefined;
    case 'number':
    case 'duration':
      return typeof value === 'number' ? value : undefined;
    case 'checkbox':
      return typeof value === 'boolean' ? value : undefined;
    case 'relation':
      if (typeof value === 'string') return value;
      if (Array.isArray(value) && (prop.relationLimit !== 'single' || value.length <= 1)) return value;
      return undefined;
    case 'formula':
    case 'createdTime':
    case 'updatedTime':
      return undefined;
    default:
      return undefined;
  }
}

function persistentDefaultValue(value: FormulaRuntimeValue): PropValue | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value) && value.length <= 200 && value.every((item) => typeof item === 'string')) return value;
  return undefined;
}

function isBlankDefaultValue(value: PropValue | undefined): boolean {
  return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
}

const DEFAULT_FORMULA_ALIASES = new Set(['title', 'name', 'created', 'updated', 'edited']);

function inspectDefaultFormulaDependencies(
  source: string,
  databaseId: PageId,
  database: DatabaseDef,
  formulaPages: readonly FormulaBindingDatabase[],
  existingBindings: readonly FormulaReferenceBinding[],
): Result<{ bindings: FormulaReferenceBinding[]; dependencies: string[] }> {
  let root: Expr;
  try {
    root = parseFormula(source);
  } catch (error) {
    return fail(`The formula cannot be inspected safely: ${errorMessage(error)}`);
  }

  const bindings = bindFormulaReferences(source, databaseId, formulaPages, existingBindings);
  const bindingAt = (span: FormulaSpan) =>
    bindings.find((binding) => binding.start === span.start && binding.end === span.end);
  const dependencies = new Set<string>();
  for (const binding of bindings) {
    if (binding.kind !== 'property' || binding.databaseId !== databaseId) {
      return fail(`Formula reference “${binding.source}” needs data outside this table.`);
    }
    if (!database.properties.some((property) => property.id === binding.propertyId)) {
      return fail(`Formula reference “${binding.source}” is no longer available.`);
    }
    dependencies.add(binding.propertyId);
  }

  let issue: string | null = null;
  const checkPropertyReference = (span: FormulaSpan, name: string) => {
    if (bindingAt(span)) return;
    if (DEFAULT_FORMULA_ALIASES.has(name.trim().toLowerCase())) return;
    issue = `Property reference “${name}” is not available in this table.`;
  };
  const visit = (expression: Expr): void => {
    if (issue) return;
    if (expression.kind === 'call' && expression.callee.kind === 'identifier') {
      const name = expression.callee.name.toLowerCase();
      if (name === 'rollup') {
        issue = 'Relation rollups are unavailable while creating a row default.';
        return;
      }
      if (name === 'prop') {
        const argument = expression.args[0];
        if (argument?.kind !== 'literal' || typeof argument.value !== 'string') {
          issue = 'Dynamic property reference is unsupported while creating a row default.';
          return;
        }
        checkPropertyReference(argument, argument.value);
      }
      if (
        name === '__index' &&
        expression.args[0]?.kind === 'identifier' &&
        expression.args[0].name.toLowerCase() === 'thisrow'
      ) {
        const key = expression.args[1];
        if (key?.kind !== 'literal' || typeof key.value !== 'string') {
          issue = 'Dynamic property reference is unsupported while creating a row default.';
          return;
        }
        checkPropertyReference(key, key.value);
      }
    }
    if (
      expression.kind === 'member' &&
      expression.object.kind === 'identifier' &&
      expression.object.name.toLowerCase() === 'thisrow'
    ) {
      checkPropertyReference({ start: expression.nameStart, end: expression.nameEnd }, expression.name);
      if (issue) return;
    }
    switch (expression.kind) {
      case 'literal':
      case 'identifier':
        return;
      case 'call':
        visit(expression.callee);
        expression.args.forEach(visit);
        return;
      case 'member':
        visit(expression.object);
        return;
      case 'list':
        expression.items.forEach(visit);
        return;
      case 'unary':
        visit(expression.arg);
        return;
      case 'binary':
        visit(expression.left);
        visit(expression.right);
        return;
    }
  };
  visit(root);
  if (issue) return fail(issue);
  return { ok: true, value: { bindings, dependencies: [...dependencies] } };
}

function defaultFormulaContext(databaseId: PageId, rowId: PageId): LegacyFormulaContextFactory {
  return (page, formula, database, evaluateDependency): FormulaEvaluationContext => {
    const bindingAt = (span: { start: number; end: number }) =>
      formula.formulaBindings?.find((binding) => binding.start === span.start && binding.end === span.end);
    const valueForProperty = (propertyId: string): FormulaRuntimeValue => {
      const referenced = database.properties.find((candidate) => candidate.id === propertyId);
      if (!referenced) throw new Error('A default formula refers to a property that is no longer available.');
      if (isCalculatedProperty(referenced)) {
        const calculated = evaluateDependency(page, referenced, database);
        if (calculated.error) throw new Error(calculated.error);
        return calculated.value as FormulaRuntimeValue;
      }
      if (referenced.type === 'createdTime') return page.createdAt;
      if (referenced.type === 'updatedTime') return page.updatedAt;
      return page.properties[referenced.id] ?? null;
    };
    const valueForBinding = (binding: NonNullable<ReturnType<typeof bindingAt>>): FormulaRuntimeValue => {
      if (binding.kind === 'property' && binding.databaseId === databaseId) {
        return valueForProperty(binding.propertyId);
      }
      throw new Error(`Default formula reference “${binding.source}” needs data outside this table.`);
    };
    const resolveBinding = (span: { start: number; end: number }) => {
      const binding = bindingAt(span);
      return binding ? valueForBinding(binding) : undefined;
    };

    return {
      resolveIdentifier: (_name, span) => resolveBinding(span),
      resolveProperty: (_name, span) => resolveBinding(span),
      resolveMember: (receiver, _name, span) => {
        if (
          typeof receiver === 'object' &&
          receiver !== null &&
          !Array.isArray(receiver) &&
          receiver.formulaKind === 'row' &&
          receiver.id === rowId
        ) {
          return resolveBinding(span);
        }
        const binding = bindingAt(span);
        return binding ? valueForBinding(binding) : undefined;
      },
    };
  };
}

function createPage(
  state: WorkspaceState,
  command: Extract<Command, { type: 'page.create' }>,
): Result<Applied> {
  if (!ID_PATTERN.test(command.id)) return fail('Invalid page id.');
  if (state.pages[command.id]) return fail('A page with this id already exists.');
  const parent = checkParent(state, command.parentId);
  if (!parent.ok) return parent;
  const icon = normalizeIcon(command.icon ?? null);
  if (!icon.ok) return icon;
  if (command.dailyDate != null && !DATE_PATTERN.test(command.dailyDate)) return fail('Invalid daily date.');
  if (
    command.calculatedResultBackground !== undefined &&
    typeof command.calculatedResultBackground !== 'boolean'
  )
    return fail('Invalid calculated result background setting.');
  const cover = command.cover == null ? null : validCover(command.cover);
  if (command.cover != null && cover === null) return fail('Invalid cover.');
  const extraResultBackground = Object.entries(command.extra ?? {}).find(
    ([key]) => key.toLowerCase() === 'morrowcalculatedresultbackground',
  )?.[1];
  if (extraResultBackground !== undefined && typeof extraResultBackground !== 'boolean')
    return fail('Invalid calculated result background setting.');
  if (command.coverPosition !== undefined && !validCoverPosition(command.coverPosition))
    return fail('Invalid cover position.');
  const doc = validateDoc(command.doc ?? emptyDoc());
  if (!doc.ok) return doc;
  const kind = command.kind && PAGE_KINDS.includes(command.kind) ? command.kind : 'page';
  if (kind === 'database' && hasInvalidRelationDefaultDefinition(command.database)) {
    return fail('Invalid relation row default configuration.');
  }
  let extra = normalizeExtra(command.extra ?? {});
  if (command.noteStyle !== undefined) {
    if (kind !== 'page') return fail('Note styles can only be saved on ordinary pages.');
    if (!isValidNoteStyleInput(command.noteStyle)) return fail('Invalid note style.');
    const merged = mergeNoteStyleExtra(extra, command.noteStyle);
    if (!merged) return fail('This note style uses an unsupported format and was left unchanged.');
    extra = normalizeExtra(merged);
  }
  const parentDb = command.parentId ? state.pages[command.parentId]?.database : null;
  const properties = { ...(command.properties ?? {}) };
  if (parentDb) {
    for (const [key, value] of Object.entries(properties)) {
      if (value === null || value === '' || (Array.isArray(value) && value.length === 0)) continue;
      const prop = parentDb.properties.find((candidate) => candidate.id === key);
      if (prop) {
        const err = validatePropWriteValue(prop, value);
        if (err) return fail(err);
      }
    }
  }
  const page = newPageMeta({
    id: command.id,
    parentId: command.parentId,
    title: normalizeTitle(command.title ?? ''),
    icon: icon.value,
    kind,
    createdAt: command.now,
    dailyDate: command.dailyDate ?? null,
    tags: normalizeTags(command.tags ?? []),
    hideTasks: command.hideTasks === true,
    extra,
    cover,
    ...(typeof command.calculatedResultBackground === 'boolean'
      ? { calculatedResultBackground: command.calculatedResultBackground }
      : typeof extraResultBackground === 'boolean'
        ? { calculatedResultBackground: extraResultBackground }
        : {}),
    coverPosition:
      cover === null || cover.startsWith('gradient-')
        ? DEFAULT_COVER_POSITION
        : normalizeCoverPosition(command.coverPosition),
    properties,
    database:
      kind === 'database' ? (normalizeDatabase(command.database) ?? { properties: [], views: [] }) : null,
  });
  const relationDefaults: Array<{ property: PropDef; rowIds: PageId[] }> = [];
  if (parentDb && command.parentId) {
    const database = parentDb;
    const defaults = new Map<string, { property: PropDef; bindings: ReturnType<typeof bindFormulaReferences> }>();
    const formulaProperties = parentDb.properties.filter(
      (prop) =>
        !Object.hasOwn(properties, prop.id) && prop.fillMode === 'default' && Boolean(prop.defaultFormula),
    );
    const formulaPages = formulaProperties.length
      ? Object.values(state.pages).map((candidate) => ({
          id: candidate.id,
          title: displayTitle(candidate),
          kind: candidate.kind,
          ...(candidate.database ? { database: candidate.database } : {}),
        }))
      : [];

    for (const prop of parentDb.properties) {
      if (Object.hasOwn(properties, prop.id) || prop.fillMode !== 'default') continue;
      if (prop.type === 'relation' && prop.defaultRelationRowIds !== undefined) {
        const rowIds = prop.defaultRelationRowIds;
        if (
          prop.defaultValue !== undefined || prop.defaultFormula !== undefined ||
          !Array.isArray(rowIds) || rowIds.some((id) => typeof id !== 'string' || !ID_PATTERN.test(id)) ||
          new Set(rowIds).size !== rowIds.length || rowIds.length > 200 ||
          (prop.relationLimit === 'single' && rowIds.length > 1)
        ) {
          return fail(`Default for ${prop.name}: the selected relation rows are invalid for this column.`);
        }
        if (rowIds.length > 0 && prop.inversePropertyId && inspectInverseRelation(state, command.parentId, prop.id).status !== 'valid') {
          return fail(`Default for ${prop.name}: its configured inverse relation is broken. Repair or unlink the inverse before creating rows.`);
        }
        const titles: string[] = [];
        for (const rowId of rowIds) {
          const target = state.pages[rowId];
          if (!target || isEffectivelyTrashed(state.pages, rowId)) {
            return fail(`Default for ${prop.name}: selected row ${rowId} is missing or trashed.`);
          }
          if (target.encrypted) return fail(`Default for ${prop.name}: selected row ${rowId} is protected.`);
          if (prop.relation && target.parentId !== prop.relation) {
            return fail(`Default for ${prop.name}: selected row ${rowId} is no longer in the target table.`);
          }
          titles.push(displayTitle(target));
        }
        if (titles.length > 0) {
          properties[prop.id] = prop.relationLimit === 'single' ? titles[0]! : titles;
        }
        relationDefaults.push({ property: prop, rowIds: [...rowIds] });
        continue;
      }
      const hasFormula = Boolean(prop.defaultFormula);
      if (
        isVaultFilePropType(prop.type) &&
        (hasFormula || (Object.hasOwn(prop, 'defaultValue') && !isBlankDefaultValue(prop.defaultValue)))
      ) {
        return fail(
          `Default for ${prop.name}: file and image references must be checked against vault metadata before creating rows.`,
        );
      }
      if (
        prop.type === 'relation' && prop.inversePropertyId &&
        (hasFormula || (Object.hasOwn(prop, 'defaultValue') && !isBlankDefaultValue(prop.defaultValue)))
      ) {
        return fail(`Default for ${prop.name}: reciprocal relations cannot be set during row creation.`);
      }
      if (hasFormula) {
        if (prop.type === 'formula' || isReadOnlyTimestampPropType(prop.type)) {
          return fail(`Default for ${prop.name}: calculated columns and read-only fields cannot be stored as row defaults.`);
        }
        defaults.set(prop.id, {
          property: prop,
          bindings: bindFormulaReferences(
            prop.defaultFormula ?? '',
            command.parentId,
            formulaPages,
            prop.defaultFormulaBindings ?? [],
          ),
        });
        continue;
      }
      if (!Object.hasOwn(prop, 'defaultValue')) continue;
      const value = coerceDefaultValue(prop, prop.defaultValue ?? null);
      if (value === undefined) return fail(`Default for ${prop.name} uses an unsupported value.`);
      if (value !== null && value !== '' && !(Array.isArray(value) && value.length === 0)) {
        const error = validatePropWriteValue(prop, value);
        if (error) return fail(`Default for ${prop.name}: ${error}`);
      }
      properties[prop.id] = value;
    }

    const complete = new Set<string>();
    const completeFormulas = new Set<string>();
    const active = new Set<string>();
    const contextFactory = defaultFormulaContext(command.parentId, page.id);
    const formulaOptions = {
      now: new Date(command.now),
      relatedLookup: () => {
        throw new Error('Relation rollups are unavailable while creating a row default.');
      },
    };
    const inspect = (source: string, bindings: readonly FormulaReferenceBinding[]) =>
      inspectDefaultFormulaDependencies(source, command.parentId!, database, formulaPages, bindings);

    function evaluateProperty(propertyId: string, requestedDefault: PropDef): Result<null> {
      if (complete.has(propertyId) || completeFormulas.has(propertyId)) return ok(null);
      const property = database.properties.find((candidate) => candidate.id === propertyId);
      if (!property) {
        return fail(`Default for ${requestedDefault.name}: a referenced property is no longer available.`);
      }
      if (defaults.has(propertyId)) return evaluateDefault(propertyId);
      if (!isCalculatedProperty(property) || !property.formula) return ok(null);
      if (active.has(propertyId)) {
        return fail(`Default for ${requestedDefault.name}: formula dependency cycle at ${property.name}.`);
      }
      active.add(propertyId);
      const inspected = inspect(property.formula, property.formulaBindings ?? []);
      if (!inspected.ok) {
        active.delete(propertyId);
        return fail(`Default for ${requestedDefault.name}: ${inspected.error}`);
      }
      for (const dependency of inspected.value.dependencies) {
        const nested = evaluateProperty(dependency, requestedDefault);
        if (!nested.ok) {
          active.delete(propertyId);
          return nested;
        }
      }
      active.delete(propertyId);
      completeFormulas.add(propertyId);
      return ok(null);
    }

    function evaluateDefault(propId: string): Result<null> {
      if (complete.has(propId)) return ok(null);
      const entry = defaults.get(propId);
      if (!entry) return ok(null);
      if (active.has(propId)) return fail(`Default formulas contain a dependency cycle at ${entry.property.name}.`);
      active.add(propId);
      const inspected = inspect(entry.property.defaultFormula ?? '', entry.bindings);
      if (!inspected.ok) {
        active.delete(propId);
        return fail(`Default for ${entry.property.name}: ${inspected.error}`);
      }
      for (const dependency of inspected.value.dependencies) {
        const nested = evaluateProperty(dependency, entry.property);
        if (!nested.ok) {
          active.delete(propId);
          return nested;
        }
      }
      page.properties = properties;
      const calculated = formulaResult(
        page,
        { ...entry.property, formula: entry.property.defaultFormula, formulaBindings: inspected.value.bindings },
        database,
        contextFactory,
        { ...formulaOptions, forceLegacy: inspected.value.bindings.length > 0 },
      );
      if (calculated.error) {
        active.delete(propId);
        return fail(`Default for ${entry.property.name}: ${calculated.error}`);
      }
      const persistable = persistentDefaultValue(calculated.value);
      const value = persistable === undefined ? undefined : coerceDefaultValue(entry.property, persistable);
      if (value === undefined) {
        active.delete(propId);
        return fail(`The default formula for ${entry.property.name} returned the wrong value type or an unknown option.`);
      }
      if (value !== null && value !== '' && !(Array.isArray(value) && value.length === 0)) {
        const error = validatePropWriteValue(entry.property, value);
        if (error) {
          active.delete(propId);
          return fail(`Default for ${entry.property.name}: ${error}`);
        }
      }
      properties[propId] = value;
      active.delete(propId);
      complete.add(propId);
      page.properties = properties;
      return ok(null);
    };
    for (const propId of defaults.keys()) {
      const result = evaluateDefault(propId);
      if (!result.ok) return result;
    }
    page.properties = properties;
  }
  const siblings = childrenOf(state.pages, command.parentId);
  const placed = placeAmong(siblings, page, command.index);
  const created = setDocs(withChanges(state, { pages: placed }), { [page.id]: doc.value });
  if (!created.ok || relationDefaults.length === 0) return created;

  let currentState = created.value.state;
  const updates: Array<{ rowId: PageId; propId: string; value: PropValue }> = [];
  for (const { property, rowIds } of relationDefaults) {
    if (!rowIds.length) continue;
    const targetDb = property.relation ? currentState.pages[property.relation] : undefined;
    if (property.relation && (!targetDb || targetDb.kind !== 'database' || isEffectivelyTrashed(currentState.pages, targetDb.id))) {
      return fail(`Default for ${property.name}: the target table is missing or unavailable.`);
    }
    const titles: string[] = [];
    for (const rowId of rowIds) {
      const target = currentState.pages[rowId];
      if (!target || isEffectivelyTrashed(currentState.pages, rowId)) {
        return fail(`Default for ${property.name}: selected row ${rowId} is missing or trashed.`);
      }
      if (target.encrypted) return fail(`Default for ${property.name}: selected row ${rowId} is protected.`);
      if (property.relation && target.parentId !== property.relation) {
        return fail(`Default for ${property.name}: selected row ${rowId} is no longer in the target table.`);
      }
      const title = displayTitle(target);
      if (!relationTitleResolvesUniquelyToRow(currentState, property.relation, title, rowId)) {
        return fail(
          `Default for ${property.name}: “${title}” is not unique or cannot be represented as a relation link to that row. Rename the row or change the selection before creating this relation.`,
        );
      }
      const inverse = inspectInverseRelation(currentState, page.parentId!, property.id);
      if (property.inversePropertyId && inverse.status !== 'valid') {
        return fail(`Default for ${property.name}: its configured inverse relation is broken. Repair or unlink the inverse before creating rows.`);
      }
      if (inverse.status === 'valid' && inverse.targetProp?.relationLimit === 'single') {
        const currentBacklinks = relationTargets(target.properties[inverse.targetProp.id] ?? null);
        if (currentBacklinks.length > 0) {
          return fail(
            `Default for ${property.name}: the selected row's single inverse relation is already occupied. Unlink it or create the relation explicitly.`,
          );
        }
      }
      if (
        inverse.status === 'valid' &&
        !relationTitleResolvesUniquelyToRow(currentState, page.parentId!, displayTitle(page), page.id)
      ) {
        return fail(
          `Default for ${property.name}: “${displayTitle(page)}” cannot be represented as a unique inverse relation link to the new row. Rename it before creating this relation.`,
        );
      }
      titles.push(title);
    }
    updates.push({
      rowId: page.id,
      propId: property.id,
      value: property.relationLimit === 'single' ? (titles[0] ?? null) : titles,
    });
  }

  const relationPropertyIds = new Set(
    relationDefaults.filter((item) => item.rowIds.length > 0).map((item) => item.property.id),
  );
  const sourcePage = currentState.pages[page.id]!;
  const relationPlanState = {
    ...currentState,
    pages: {
      ...currentState.pages,
      [page.id]: {
        ...sourcePage,
        properties: Object.fromEntries(
          Object.entries(sourcePage.properties).filter(([propertyId]) => !relationPropertyIds.has(propertyId)),
        ),
      },
    },
  };
  const plan = planRelationBatchUpdate(relationPlanState, updates, { now: command.now });
  if (!plan.ok) {
    const name = relationDefaults[0]?.property.name ?? 'relation';
    return fail(`Default for ${name}: ${plan.reason}`);
  }
  const changes: Changes = {
    pages: new Set(created.value.changes.pages),
    docs: new Set(created.value.changes.docs),
    removed: new Set(created.value.changes.removed),
  };
  for (const relationCommand of plan.commands) {
    const applied = applyCommand(currentState, relationCommand);
    if (!applied.ok) return applied;
    currentState = applied.value.state;
    for (const id of applied.value.changes.pages) changes.pages.add(id);
    for (const id of applied.value.changes.docs) changes.docs.add(id);
    for (const id of applied.value.changes.removed) changes.removed.add(id);
  }
  return ok({ state: currentState, changes });
}

function movePage(
  state: WorkspaceState,
  id: PageId,
  parentId: PageId | null,
  index: number | undefined,
): Result<Applied> {
  const page = requirePage(state, id);
  if (!page.ok) return page;
  if (parentId === id) return fail('A page cannot be moved inside itself.');
  const parent = checkParent(state, parentId);
  if (!parent.ok) return parent;
  if (parentId !== null && isDescendantOf(state.pages, parentId, id)) {
    return fail('A page cannot be moved inside one of its own subpages.');
  }
  const siblings = childrenOf(state.pages, parentId).filter((sibling) => sibling.id !== id);
  return ok(withChanges(state, { pages: placeAmong(siblings, { ...page.value, parentId }, index) }));
}

function duplicatePage(
  state: WorkspaceState,
  command: Extract<Command, { type: 'page.duplicate' }>,
): Result<Applied> {
  const page = requirePage(state, command.id);
  if (!page.ok) return page;
  if (!ID_PATTERN.test(command.newId) || state.pages[command.newId]) return fail('Invalid id for the copy.');
  const source = page.value;
  const siblings = childrenOf(state.pages, source.parentId);
  const sourceDoc = state.docs[source.id] ?? emptyDoc();
  const usedIds = new Set<string>([
    ...Object.keys(state.pages),
    ...Object.values(state.pages).flatMap((candidate) => candidate.controls?.map((control) => control.id) ?? []),
    ...Object.values(state.docs).flatMap((document) =>
      documentResults(document).flatMap((result) =>
        typeof result.attrs?.resultId === 'string' ? [result.attrs.resultId] : [],
      ),
    ),
  ]);
  const uniqueId = (kind: string, ordinal: number): string => {
    for (let attempt = ordinal; ; attempt++) {
      const suffix = `_${kind}${attempt.toString(36)}`;
      const candidate = `${command.newId.slice(0, 64 - suffix.length)}${suffix}`;
      if (!usedIds.has(candidate)) {
        usedIds.add(candidate);
        return candidate;
      }
    }
  };
  const controlIds = new Map((source.controls ?? []).map((control, index) => [control.id, uniqueId('c', index + 1)]));
  const resultIds = new Map<string, string>();
  for (const result of documentResults(sourceDoc)) {
    const id = result.attrs?.resultId;
    if (typeof id === 'string' && id) {
      if (resultIds.has(id)) return fail(`Calculated result ID “${id}” is ambiguous; the page cannot be duplicated safely.`);
      resultIds.set(id, uniqueId('r', resultIds.size + 1));
    }
  }
  const copy: PageMeta = {
    ...source,
    controls: (source.controls ?? []).map((control) => ({ ...control, id: controlIds.get(control.id)! })),
    id: command.newId,
    title: normalizeTitle(source.title ? `${source.title} (copy)` : ''),
    kind: 'page',
    dailyDate: null,
    favorite: false,
    createdAt: command.now,
    updatedAt: command.now,
    lastOpenedAt: null,
    trashedAt: null,
  };
  const index = siblings.findIndex((sibling) => sibling.id === source.id) + 1;
  const doc = cloneNamedReferenceDocument(sourceDoc, source.id, copy.id, state, controlIds, resultIds);
  for (const result of documentResults(doc)) {
    const attrs = result.attrs;
    if (
      !encodeInlineFormulaAttrs({
        resultId: attrs?.resultId,
        pageId: attrs?.pageId,
        name: attrs?.name,
        formula: attrs?.formula,
        bindings: attrs?.bindings,
        outputType: attrs?.outputType,
        format: attrs?.format,
      })
    )
      return fail('The copied calculated result cannot be represented by the formula marker codec.');
  }
  return setDocs(withChanges(state, { pages: placeAmong(siblings, copy, index) }), {
    [copy.id]: doc,
  });
}

function cloneNamedReferenceDocument(
  document: DocNode,
  sourcePageId: PageId,
  copyPageId: PageId,
  state: WorkspaceState,
  controlIds: ReadonlyMap<string, string>,
  resultIds: ReadonlyMap<string, string>,
): DocNode {
  const cloneValue = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(cloneValue);
    if (!value || typeof value !== 'object') return value;
    const record = value as Record<string, unknown>;
    const kind = record.kind;
    const boundPageId = record.pageId;
    if (boundPageId === sourcePageId && kind === 'control' && typeof record.controlId === 'string') {
      const mapped = controlIds.get(record.controlId);
      if (mapped) return { ...record, pageId: copyPageId, controlId: mapped };
    }
    if (boundPageId === sourcePageId && kind === 'result' && typeof record.resultId === 'string') {
      const mapped = resultIds.get(record.resultId);
      if (mapped) return { ...record, pageId: copyPageId, resultId: mapped };
    }
    return Object.fromEntries(Object.entries(record).map(([key, nested]) => [key, cloneValue(nested)]));
  };
  const visit = (node: DocNode): DocNode => {
    const attrs = node.attrs ? (cloneValue(node.attrs) as Record<string, unknown>) : undefined;
    if (node.type === 'namedControl' && attrs) {
      const controlId = attrs.controlId;
      if (
        typeof controlId === 'string' && controlIds.has(controlId) &&
        (attrs.pageId === undefined || attrs.pageId === sourcePageId)
      ) {
        attrs.controlId = controlIds.get(controlId)!;
        attrs.pageId = copyPageId;
      }
    }
    if (node.type === 'calculatedResult' && attrs) {
      const resultId = attrs.resultId;
      if (typeof resultId === 'string' && resultIds.has(resultId)) attrs.resultId = resultIds.get(resultId)!;
      attrs.pageId = copyPageId;
      if (typeof attrs.formula === 'string') {
        const existing = Array.isArray(attrs.bindings)
          ? (attrs.bindings as FormulaReferenceBinding[])
          : [];
        attrs.bindings = bindPageFormulaReferences(
          attrs.formula,
          sourcePageId,
          state,
          existing,
          { [sourcePageId]: document },
        ).map((binding) => cloneValue(binding) as FormulaReferenceBinding);
      }
    }
    return {
      ...node,
      ...(attrs ? { attrs } : {}),
      ...(node.content ? { content: node.content.map(visit) } : {}),
      ...(node.marks ? { marks: node.marks.map((mark) => ({ ...mark, attrs: mark.attrs ? cloneValue(mark.attrs) as Record<string, unknown> : undefined })) } : {}),
    };
  };
  return visit(document);
}

function restorePage(state: WorkspaceState, id: PageId): Result<Applied> {
  const page = requirePage(state, id);
  if (!page.ok) return page;
  const restored: PageMeta = { ...page.value, trashedAt: null };
  // a parent that is gone or still trashed sends the page to the top level
  if (restored.parentId !== null && isEffectivelyTrashed(state.pages, restored.parentId)) {
    restored.parentId = null;
  }
  const siblings = childrenOf(state.pages, restored.parentId).filter((sibling) => sibling.id !== id);
  return ok(withChanges(state, { pages: placeAmong(siblings, restored, undefined) }));
}

function insertPages(
  state: WorkspaceState,
  pages: PageMeta[],
  docs: Record<PageId, DocNode>,
): Result<Applied> {
  if (!Array.isArray(pages) || pages.length === 0) return fail('Nothing to insert.');
  const incoming = new Map<PageId, PageMeta>();
  for (const page of pages) {
    if (!ID_PATTERN.test(page.id)) return fail('Invalid page id in import.');
    if (state.pages[page.id] || incoming.has(page.id)) return fail(`Duplicate page id: ${page.id}`);
    incoming.set(page.id, { ...page, title: normalizeTitle(page.title) });
  }
  const combined = { ...state.pages, ...Object.fromEntries(incoming) };
  for (const page of incoming.values()) {
    if (page.parentId !== null && !combined[page.parentId])
      return fail('Imported page has a missing parent.');
    if (page.parentId !== null && isDescendantOf(combined, page.parentId, page.id)) {
      return fail('Imported pages contain a cycle.');
    }
  }
  const validDocs: Record<PageId, DocNode> = {};
  for (const id of incoming.keys()) {
    const doc = validateDoc(docs[id] ?? emptyDoc());
    if (!doc.ok) return fail(`Page ${id}: ${doc.error}`);
    validDocs[id] = doc.value;
  }
  return setDocs(withChanges(state, { pages: [...incoming.values()] }), validDocs);
}

function removePages(state: WorkspaceState, ids: PageId[]): Result<Applied> {
  if (ids.length === 0) return unchanged(state);
  const pages = { ...state.pages };
  const docs = { ...state.docs };
  const changes = emptyChanges();
  for (const id of ids) {
    delete pages[id];
    delete docs[id];
    changes.removed.add(id);
  }
  return ok({ state: { pages, docs }, changes });
}

// inserts the page at index and renumbers only the siblings that moved
function placeAmong(siblings: PageMeta[], page: PageMeta, index: number | undefined): PageMeta[] {
  const list = [...siblings];
  const at =
    index === undefined || !Number.isFinite(index) ? list.length : clamp(Math.floor(index), 0, list.length);
  list.splice(at, 0, page);
  const updated: PageMeta[] = [];
  list.forEach((item, position) => {
    if (item === page) updated.push({ ...page, order: position });
    else if (item.order !== position) updated.push({ ...item, order: position });
  });
  return updated;
}

function checkParent(state: WorkspaceState, parentId: PageId | null): Result<null> {
  if (parentId === null) return ok(null);
  if (!state.pages[parentId]) return fail('The parent page does not exist.');
  if (isEffectivelyTrashed(state.pages, parentId))
    return fail('Pages cannot be added inside a page in the trash.');
  return ok(null);
}

function requirePage(state: WorkspaceState, id: PageId): Result<PageMeta> {
  const page = typeof id === 'string' ? state.pages[id] : undefined;
  return page ? ok(page) : fail('That page no longer exists.');
}

function updatePage(state: WorkspaceState, page: PageMeta): Result<Applied> {
  return ok(withChanges(state, { pages: [page] }));
}

function unchanged(state: WorkspaceState): Result<Applied> {
  return ok({ state, changes: emptyChanges() });
}

function withChanges(state: WorkspaceState, update: { pages: PageMeta[] }): Applied {
  const pages = { ...state.pages };
  const changes = emptyChanges();
  for (const page of update.pages) {
    pages[page.id] = page;
    changes.pages.add(page.id);
  }
  return { state: { pages, docs: state.docs }, changes };
}

function setDocs(applied: Applied, docs: Record<PageId, DocNode>): Result<Applied> {
  const next = { ...applied.state.docs, ...docs };
  for (const id of Object.keys(docs)) applied.changes.docs.add(id);
  return ok({ state: { pages: applied.state.pages, docs: next }, changes: applied.changes });
}

function normalizeTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const result = tags
    .map((tag) => (typeof tag === 'string' ? normalizeTag(tag) : null))
    .filter((tag): tag is string => tag !== null);
  return [...new Set(result)].slice(0, 100);
}

function validatePropWriteValue(prop: PropDef, value: PropValue): string | null {
  if (isCalculatedProperty(prop)) {
    return `${prop.name} is calculated and cannot be edited.`;
  }
  if (isReadOnlyTimestampPropType(prop.type)) {
    return `${prop.name} is read-only and cannot be edited.`;
  }
  if (prop.type === 'number') {
    if (typeof value !== 'number') return `${prop.name} must be a finite number.`;
    return validateNumericConstraint(prop, value)?.message ?? null;
  }
  if (prop.type === 'date') {
    if (typeof value !== 'string' || !isValidCivilDate(value)) {
      return `${prop.name} must be a valid calendar date (YYYY-MM-DD).`;
    }
  }
  if (prop.type === 'datetime') {
    if (typeof value !== 'string' || !isValidIsoDateTime(value)) {
      return `${prop.name} must be a valid ISO timestamp with time zone.`;
    }
  }
  if (prop.type === 'duration') {
    if (typeof value !== 'number') return `${prop.name} must be a non-negative finite duration.`;
    const check = validateDurationValue(value, prop);
    if (!check.ok) return check.message;
  }
  if (isVaultFilePropType(prop.type)) {
    if (typeof value !== 'string') return `${prop.name} must be a valid vault-relative file path.`;
    const checked = validateVaultFilePath(value);
    if (!checked.ok || checked.value !== value) {
      return `${prop.name} must be a valid vault-relative file path.`;
    }
  }
  if (isRichTextPropType(prop.type)) {
    if (typeof value !== 'string') return `${prop.name} must be a valid rich text Markdown string.`;
    const checked = validateRichCellMarkdown(value);
    if (!checked.ok) {
      return `${prop.name} contains unsupported or unsafe rich cell content (${checked.reason}).`;
    }
  }
  return null;
}

function validValue(value: unknown): value is PropValue {
  if (typeof value === 'string') return value.length <= 10_000;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'boolean') return true;
  return Array.isArray(value) && value.length <= 200 && value.every((item) => typeof item === 'string');
}

export function normalizeTitle(title: unknown): string {
  if (typeof title !== 'string') return '';
  return title.replace(/[\r\n\t]+/g, ' ').slice(0, MAX_TITLE_LENGTH);
}

function normalizeIcon(icon: unknown): Result<string | null> {
  if (icon === null || icon === undefined || icon === '') return ok(null);
  if (!validPageIcon(icon)) return fail('Invalid page icon.');
  return ok(icon);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
