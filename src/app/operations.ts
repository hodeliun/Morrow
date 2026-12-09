import { docToDocx } from '../core/docx';
import type { DocxPicture } from '../core/docx';
import { htmlFileToMarkdown } from './htmlImport';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import katex from 'katex';
import {
  dailyInsertIndex,
  dailyTitle,
  dateKey,
  findDailyNote,
  findJournal,
  JOURNAL_TITLE,
} from '../core/daily';
import { fileIdsInDoc, isRecord, remapFileIds } from '../core/doc';
import { planArchiveImport } from '../core/importer';
import type { ArchiveEntry } from '../core/importer';
import { canvasDoc, emptyCanvas } from '../core/canvas';
import { applyCommand } from '../core/commands';
import type { Command } from '../core/commands';
import { defaultDatabase } from '../core/database';
import { DEFAULT_COVER_POSITION, displayTitle, isCalculatedProperty, newPageMeta } from '../core/model';
import type { FileId, FileMeta, PageId, PageKind, PageMeta, PropValue, Snapshot } from '../core/model';
import { databaseFromSubpages, fieldsForMove, releaseRow } from '../core/properties';
import { mergeNoteStyleExtra, noteStyleValue, projectNoteStyle } from '../core/noteStyle';
import type { NoteStyle } from '../core/noteStyle';
import { buildSite, docToHtml, standalonePage } from '../core/site';
import {
  applyTemplate,
  dailyTemplate,
  fillTemplate,
  findTemplatesPage,
  hasPlaceholder,
  TEMPLATES_TITLE,
} from '../core/templates';
import {
  attachmentNames,
  base64ToBytes,
  bytesToBase64,
  createBackup,
  pageMarkdown,
  parseBackup,
  planMarkdownImport,
  planRestore,
  referencedFileIds,
  unreferencedFileIds,
  safeFileName,
  workspaceMarkdownFiles,
} from '../core/portability';
import { inspectDatabaseDependencies } from '../core/databaseDependencies';
import {
  inspectInverseRelation,
  planRelationBatchUpdate,
  relationTargets,
  resolveRelationTargetRow,
} from '../core/relations';
import { normalizeExtra } from '../core/vault/frontmatter';
import { sameValue } from '../core/vault/pageFile';
import type { BackupFile } from '../core/portability';
import { childrenOf, descendantsOf, isEffectivelyTrashed, livePages } from '../core/tree';
import { isVaultFilePropType } from '../core/vaultFiles';
import { commitEditors } from './editor/commits';
import { storeFiles } from './platform/attachments';
import { desktop } from './platform/desktop';
import { newId, pickFiles, saveFile, stamp } from './platform/files';
import { getPreferences, setPreferences } from './platform/preferences';
import { navigate, openPage, parseRoute } from './router';
import type { Route } from './router';
import { getTabs } from './tabs';
import type { PaneId } from './tabs';
import { dateLocale, t } from './i18n';
import { confirmAction, setUi, toast } from './ui';
import {
  getSession,
  getState,
  getWorkspaceSessionGeneration,
  isCurrentWorkspaceSession,
  run,
  runAll,
  runReciprocalRowCommands,
  runTemplateBatch,
} from './workspace';
import { createRowAsync } from './components/database/data';

export function expandPage(id: PageId | null): void {
  if (!id) return;
  const expanded = getPreferences().expanded;
  if (!expanded.includes(id)) setPreferences({ expanded: [...expanded, id] });
}

export function createPage(
  options: { parentId?: PageId | null; title?: string; index?: number; open?: boolean; kind?: PageKind } = {},
): PageId | null {
  const id = newId();
  const parentId = options.parentId ?? null;
  const kind = options.kind ?? 'page';
  const result = run({
    type: 'page.create',
    id,
    parentId,
    now: Date.now(),
    title: options.title ?? '',
    kind,
    ...(kind === 'database' ? { database: defaultDatabase(newId) } : {}),
    ...(kind === 'canvas' ? { doc: canvasDoc(emptyCanvas()) } : {}),
    ...(options.index !== undefined ? { index: options.index } : {}),
  });
  if (!result.ok) return null;
  expandPage(parentId);
  if (options.open !== false) {
    setUi({ focusTitle: id, mobileSidebar: false });
    openPage(id);
  }
  return id;
}

/** Async entry point for real UI menus that may create a row with file/image defaults. */
export async function createPageAsync(
  options: { parentId?: PageId | null; title?: string; index?: number; open?: boolean; kind?: PageKind } = {},
): Promise<PageId | null> {
  const parentId = options.parentId ?? null;
  const kind = options.kind ?? 'page';
  const database = parentId ? getState().pages[parentId]?.database : undefined;
  const hasMediaDefault = database?.properties.some(
    (property) => isVaultFilePropType(property.type) && property.fillMode === 'default' &&
      (Boolean(property.defaultFormula) ||
        (Object.hasOwn(property, 'defaultValue') && property.defaultValue !== null && property.defaultValue !== '')),
  ) ?? false;
  if (!hasMediaDefault) return createPage(options);
  if (kind !== 'page' || options.index !== undefined) {
    toast(t('database.defaultFileUnavailable'), { tone: 'error' });
    return null;
  }
  const id = await createRowAsync(parentId!, {}, options.title ?? '', newId());
  if (!id) return null;
  expandPage(parentId);
  if (options.open !== false) {
    setUi({ focusTitle: id, mobileSidebar: false });
    openPage(id);
  }
  return id;
}

// moves a page under a new parent, carrying its values into or out of a database as frontmatter
export function movePage(id: PageId, parentId: PageId | null, index?: number): boolean {
  const now = Date.now();
  const plan = fieldsForMove(getState().pages, id, parentId, newId);
  const commands: Command[] = [];
  if (plan?.database)
    commands.push({ type: 'database.set', id: plan.database.id, database: plan.database.database, now });
  if (plan)
    commands.push({
      type: 'page.setFields',
      id,
      properties: plan.fields.properties,
      extra: plan.fields.extra,
      now,
    });
  commands.push({ type: 'page.move', id, parentId, ...(index !== undefined ? { index } : {}) });
  return runAll(commands).ok;
}

// a page and its subpages become a database and its rows, their frontmatter turning into columns
export function turnIntoDatabase(id: PageId): void {
  const state = getState();
  const page = state.pages[id];
  if (!page || page.kind !== 'page' || page.encrypted || page.dailyDate) return;
  const now = Date.now();
  const adopted = databaseFromSubpages(state.pages, id, newId, () => defaultDatabase(newId));
  const result = runAll([
    { type: 'page.setKind', id, kind: 'database', now },
    { type: 'database.set', id, database: adopted.database, now },
    ...adopted.rows.map((row): Command => ({
      type: 'page.setFields',
      id: row.id,
      properties: row.properties,
      extra: row.extra,
      now,
    })),
  ]);
  if (!result.ok) return;
  const rows = childrenOf(result.value.pages, id).length;
  const columns = adopted.database.properties.length;
  toast(
    rows
      ? t('toasts.turnedIntoDatabase', {
          rows: rows === 1 ? t('toasts.databaseRowSingle') : t('toasts.databaseRowPlural', { count: rows }),
          columns:
            columns === 1
              ? t('toasts.databasePropertySingle')
              : t('toasts.databasePropertyPlural', { count: columns }),
        })
      : t('toasts.turnedIntoDatabaseEmpty'),
  );
}

// a database becomes an ordinary page again, every row keeping its values as frontmatter
export function turnIntoPage(id: PageId): void {
  const state = getState();
  const page = state.pages[id];
  if (!page || page.kind !== 'database' || !page.database) return;
  const now = Date.now();
  const database = page.database;
  runAll([
    ...childrenOf(state.pages, id).map((row): Command => ({
      type: 'page.setFields',
      id: row.id,
      properties: {},
      extra: releaseRow(row, database),
      now,
    })),
    { type: 'page.setKind', id, kind: 'page', now },
  ]);
}

// today's daily note, made from the daily template when it does not exist yet
export function ensureToday(date = new Date()): PageId | null {
  const state = getState();
  const key = dateKey(date);
  const existing = findDailyNote(state, key);
  if (existing) {
    // a note still titled with its date as another language writes it takes the app's language
    const title = dailyTitle(date, dateLocale());
    const automatic = automaticDailyTitles(date);
    if (existing.title !== title && automatic.has(existing.title))
      run({ type: 'page.rename', id: existing.id, title, now: Date.now() });
    return existing.id;
  }
  const now = Date.now();
  const journal = findJournal(state);
  const journalId = journal?.id ?? newId();
  const id = newId();
  const title = dailyTitle(date, dateLocale());
  const template = dailyTemplate(state);
  const planningState = journal
    ? state
    : {
        ...state,
        pages: {
          ...state.pages,
          [journalId]: newPageMeta({
            id: journalId,
            parentId: null,
            title: JOURNAL_TITLE,
            kind: 'journal',
            createdAt: now,
          }),
        },
      };
  const values = { title, date };
  const templatePlan = template
    ? planTemplateCreation(
        newPageMeta({ id, parentId: journalId, title, kind: 'page', dailyDate: key, createdAt: now }),
        template,
        values,
        planningState,
      )
    : null;
  if (template && !templatePlan) {
    toast(t('toasts.templateApplyUnsafe'), { tone: 'error' });
    return null;
  }
  const siblings = childrenOf(planningState.pages, journalId);
  const templateDoc = template ? planningState.docs[template.id] : undefined;
  const dailyCommand: Command = {
    type: 'page.create',
    id,
    parentId: journalId,
    now,
    title,
    dailyDate: key,
    index: dailyInsertIndex(siblings, key),
    ...(template ? { tags: template.tags, icon: template.icon } : {}),
    ...(templateDoc ? { doc: applyTemplate(templateDoc, values) } : {}),
    ...(templatePlan
      ? {
          extra: templatePlan.extra,
          ...(templatePlan.noteStyle ? { noteStyle: templatePlan.noteStyle } : {}),
          ...(Object.keys(templatePlan.properties).length ? { properties: templatePlan.properties } : {}),
          ...(templatePlan.cover
            ? { cover: templatePlan.cover, coverPosition: templatePlan.coverPosition }
            : {}),
        }
      : {}),
  };
  const preflight = applyCommand(planningState, dailyCommand);
  if (!preflight.ok) {
    toast(preflight.error, { tone: 'error' });
    return null;
  }
  const commands: Command[] = [
    ...(journal
      ? []
      : [
          {
            type: 'page.create' as const,
            id: journalId,
            parentId: null,
            now,
            title: JOURNAL_TITLE,
            kind: 'journal' as const,
          },
        ]),
    dailyCommand,
  ];
  const result = runAll(commands);
  if (!result.ok) return null;
  expandPage(journalId);
  return id;
}

function automaticDailyTitles(date: Date): Set<string> {
  const titles = new Set<string>();
  const locales: Array<string | undefined> = [undefined, 'en', 'es', 'pt', ...(navigator.languages ?? [])];
  for (const locale of locales) {
    if (locale === undefined) {
      titles.add(dailyTitle(date));
      continue;
    }
    let canonicalLocale: string;
    try {
      canonicalLocale = Intl.getCanonicalLocales(locale)[0]!;
    } catch (error) {
      if (error instanceof RangeError) continue;
      throw error;
    }
    titles.add(dailyTitle(date, canonicalLocale));
  }
  return titles;
}

export function openToday(date = new Date()): void {
  const id = ensureToday(date);
  if (!id) return;
  setUi({ mobileSidebar: false });
  openPage(id);
}

// a quick note from anywhere, added to the end of today's note with the time, a line starting [ ] becomes a task
export function captureToToday(text: string, date = new Date()): boolean {
  const clean = text.trim();
  if (!clean) return false;
  commitEditors();
  const id = ensureToday(date);
  if (!id) return false;
  const doc = getState().docs[id] ?? { type: 'doc', content: [] };
  const time = new Date().toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' });
  const blocks = clean.split(/\n{2,}/).map((part, index) => {
    const task = /^\[( |x)\]\s*/i.exec(part);
    const body = task ? part.slice(task[0].length) : part;
    const lines = body.split('\n').flatMap((line, i) => [
      ...(i > 0 ? [{ type: 'hardBreak' }] : []),
      // a web address on a line of its own, such as a shared link, can be clicked
      ...(line
        ? [
            /^https?:\/\/\S+$/.test(line.trim())
              ? { type: 'text', text: line.trim(), marks: [{ type: 'link', attrs: { href: line.trim() } }] }
              : { type: 'text', text: line },
          ]
        : []),
    ]);
    const content =
      index === 0 && !task
        ? [{ type: 'text', text: `${time} `, marks: [{ type: 'bold' }] }, ...lines]
        : lines;
    return task
      ? {
          type: 'taskList',
          content: [
            {
              type: 'taskItem',
              attrs: { checked: task[1] !== ' ' },
              content: [{ type: 'paragraph', content }],
            },
          ],
        }
      : { type: 'paragraph', content };
  });
  const existing = (doc.content ?? []).filter(
    (node, _index, all) => !(all.length === 1 && node.type === 'paragraph' && !node.content?.length),
  );
  const result = run({
    type: 'page.setDoc',
    id,
    now: Date.now(),
    doc: { ...doc, content: [...existing, ...blocks] },
  });
  return result.ok;
}

// files shared from another app, such as a pdf, saved into the vault and added to the end of today's note,
// a picture shown as itself and anything else as an attachment
export async function captureFilesToToday(files: File[]): Promise<number> {
  commitEditors();
  const id = ensureToday();
  if (!id) return 0;
  const stored = await storeFiles(files, id);
  if (!stored.length) return 0;
  const doc = getState().docs[id] ?? { type: 'doc', content: [] };
  const blocks = stored.map((file) =>
    file.type.startsWith('image/')
      ? { type: 'image', attrs: { fileId: file.id, alt: file.name } }
      : { type: 'fileAttachment', attrs: { fileId: file.id, name: file.name, size: file.size } },
  );
  const existing = (doc.content ?? []).filter(
    (node, _index, all) => !(all.length === 1 && node.type === 'paragraph' && !node.content?.length),
  );
  const result = run({
    type: 'page.setDoc',
    id,
    now: Date.now(),
    doc: { ...doc, content: [...existing, ...blocks] },
  });
  return result.ok ? stored.length : 0;
}

export function createTemplatesPage(): PageId | null {
  // templates have a view of their own, with every template and a search
  const id =
    findTemplatesPage(getState())?.id ??
    createPage({ title: TEMPLATES_TITLE, kind: 'templates', open: false });
  if (!id) return null;
  navigate({ name: 'templates' });
  return id;
}

interface TemplateFieldsPlan {
  extra: Record<string, unknown>;
  pageExtraAdditions: Record<string, unknown>;
  noteStyle: NoteStyle | null;
  noteStyleExtra: Record<string, unknown>;
  properties: Record<string, PropValue>;
  extraChanged: boolean;
  propertiesChanged: boolean;
  cover: string | null;
  coverPosition: number;
}

const NOTE_STYLE_FIELDS = new Set(['font', 'fontSize', 'lineHeight', 'blockSpacing', 'width']);

// Plan all copied fields before any command can alter the target. Styles own five fields; vendor fields
// from both pages survive if they agree, and a conflict means the template is unsafe to apply.
function planTemplateFields(
  page: PageMeta,
  template: PageMeta,
  values: { title: string; date: Date },
  state: ReturnType<typeof getState>,
): TemplateFieldsPlan | null {
  const templateStyleKey = noteStyleExtraKey(template.extra);
  const filledTemplateExtra = Object.fromEntries(
    Object.entries(template.extra).map(([key, value]) => [
      key,
      key === templateStyleKey ? value : fillTemplateValue(value, values),
    ]),
  );
  const extra: Record<string, unknown> = { ...filledTemplateExtra, ...page.extra };
  const noteStyleExtra: Record<string, unknown> = {};
  let noteStyle: NoteStyle | null = null;
  if (templateStyleKey !== undefined) {
    const templateStyle = template.extra[templateStyleKey];
    if (!isRecord(templateStyle)) return null;
    noteStyle = projectNoteStyle(templateStyle);
    if (!noteStyle) return null;
    const currentStyle = noteStyleValue(page.extra);
    if (currentStyle !== undefined && !isRecord(currentStyle)) return null;
    const currentStyleRecord = isRecord(currentStyle) ? currentStyle : {};
    for (const [key, value] of Object.entries(templateStyle)) {
      if (NOTE_STYLE_FIELDS.has(key)) continue;
      if (Object.hasOwn(currentStyleRecord, key)) {
        if (!sameTemplateValue(currentStyleRecord[key], value)) return null;
      } else {
        noteStyleExtra[key] = value;
      }
    }
    const styleKey = noteStyleExtraKey(page.extra) ?? templateStyleKey;
    const mergedStyle = { ...currentStyleRecord, ...noteStyleExtra, ...noteStyle };
    for (const key of Object.keys(extra)) {
      if (key.toLowerCase() === 'morrownoteStyle'.toLowerCase()) delete extra[key];
    }
    extra[styleKey] = mergedStyle;
  }

  const normalizedExtra = normalizeExtra(extra);
  if (!sameTemplateValue(normalizedExtra, extra)) return null;
  const pageExtraAdditions = Object.fromEntries(
    Object.entries(filledTemplateExtra).filter(
      ([key]) =>
        key.toLowerCase() !== 'morrownoteStyle'.toLowerCase() && !Object.hasOwn(page.extra, key),
    ),
  );
  // Database values only mean something in the same database, a template kept beside its rows.
  const parent = page.parentId ? state.pages[page.parentId] : null;
  const known = new Set(parent?.database?.properties.map((property) => property.id) ?? []);
  const carried = Object.fromEntries(
    Object.entries(template.properties).filter(
      ([key]) => known.has(key) && page.properties[key] === undefined,
    ),
  );
  const properties = { ...carried, ...page.properties };
  const cover = !page.cover && template.cover ? template.cover : null;
  return {
    extra: normalizedExtra,
    pageExtraAdditions,
    noteStyle,
    noteStyleExtra,
    properties,
    extraChanged: !sameTemplateValue(normalizedExtra, page.extra),
    propertiesChanged: !sameTemplateValue(properties, page.properties),
    cover,
    coverPosition:
      cover && !cover.startsWith('gradient-') ? template.coverPosition : DEFAULT_COVER_POSITION,
  };
}

interface TemplateCreationPlan {
  extra: Record<string, unknown>;
  noteStyle: NoteStyle | null;
  properties: Record<string, PropValue>;
  cover: string | null;
  coverPosition: number;
}

function planTemplateCreation(
  target: PageMeta,
  template: PageMeta,
  values: { title: string; date: Date },
  state: ReturnType<typeof getState>,
): TemplateCreationPlan | null {
  const plan = planTemplateFields(target, template, values, state);
  if (!plan) return null;
  let extra = plan.extra;
  let noteStyle = target.kind === 'page' ? plan.noteStyle : null;
  const parent = target.parentId ? state.pages[target.parentId] : null;
  if (
    target.kind === 'page' &&
    noteStyle === null &&
    parent?.kind !== 'database' &&
    noteStyleExtraKey(extra) === undefined
  ) {
    const profileStyle = getPreferences().defaultNoteStyle;
    if (profileStyle) {
      const withDefault = mergeNoteStyleExtra(extra, profileStyle);
      if (!withDefault) return null;
      const normalized = normalizeExtra(withDefault);
      if (!sameTemplateValue(normalized, withDefault)) return null;
      extra = normalized;
      noteStyle = profileStyle;
    }
  }
  const fillProperties = (value: PropValue): PropValue =>
    fillTemplateValue(value, values) as PropValue;
  const properties = Object.fromEntries(
    Object.entries(plan.properties).map(([key, value]) => [key, fillProperties(value)]),
  );
  return { extra, noteStyle, properties, cover: plan.cover, coverPosition: plan.coverPosition };
}

function fillTemplateValue(value: unknown, values: { title: string; date: Date }): unknown {
  return typeof value === 'string'
    ? fillTemplate(value, values)
    : Array.isArray(value)
      ? value.map((item) => fillTemplateValue(item, values))
      : value;
}

function noteStyleExtraKey(extra: Readonly<Record<string, unknown>>): string | undefined {
  return Object.keys(extra).find((key) => key.toLowerCase() === 'morrownoteStyle'.toLowerCase());
}

function sameTemplateValue(a: unknown, b: unknown): boolean {
  return sameValue(a, b);
}

function preflightTemplateCommands(state: ReturnType<typeof getState>, commands: Command[]): string | null {
  let draft = state;
  for (const command of commands) {
    const result = applyCommand(draft, command);
    if (!result.ok) return result.error;
    draft = result.value.state;
  }
  return null;
}

// An explicit template style goes through the typed compare-and-save path; all predictable failures are
// checked before any of the template body or fields are applied.
export async function applyTemplateTo(pageId: PageId, templateId: PageId): Promise<boolean> {
  commitEditors();
  const session = getSession();
  const state = session.getState();
  const page = state.pages[pageId];
  const template = state.pages[templateId];
  if (!page || !template) return false;
  const expectedRevision = session.readPageRevision(pageId);
  if (!expectedRevision) return false;
  const values = { title: displayTitle(page), date: new Date() };
  const plan = planTemplateFields(page, template, values, state);
  if (!plan) {
    toast(t('toasts.templateApplyUnsafe'), { tone: 'error' });
    return false;
  }
  const doc = applyTemplate(
    state.docs[templateId] ?? { type: 'doc', content: [{ type: 'paragraph' }] },
    values,
  );
  const now = Date.now();
  const commands: Command[] = [{ type: 'page.setDoc', id: pageId, doc, now }];
  if (!page.icon && template.icon)
    commands.push({ type: 'page.setIcon', id: pageId, icon: template.icon, now });
  if (page.tags.length === 0 && template.tags.length)
    commands.push({ type: 'page.setTags', id: pageId, tags: template.tags, now });
  const fields: { extra?: Record<string, unknown>; properties?: Record<string, PropValue> } = {};
  if (plan.extraChanged) fields.extra = plan.extra;
  if (plan.propertiesChanged) fields.properties = plan.properties;
  if (Object.keys(fields).length)
    commands.push({ type: 'page.setFields', id: pageId, ...fields, now });
  if (plan.cover)
    commands.push({ type: 'page.setCover', id: pageId, cover: plan.cover, coverPosition: plan.coverPosition, now });

  const styleCommand: Command | null = plan.noteStyle
    ? { type: 'page.setNoteStyle', id: pageId, style: plan.noteStyle, now }
    : null;
  const simulatedCommands = styleCommand
    ? [
        styleCommand,
        {
          type: 'page.setFields' as const,
          id: pageId,
          extra: plan.extra,
          ...(plan.propertiesChanged ? { properties: plan.properties } : {}),
          now,
        },
        ...commands.filter((command) => command.type !== 'page.setFields'),
      ]
    : commands;
  const invalid = preflightTemplateCommands(state, simulatedCommands);
  if (invalid) {
    toast(invalid, { tone: 'error' });
    return false;
  }

  const applied = await runTemplateBatch({
    pageId,
    expectedRevision,
    ...(plan.noteStyle
      ? {
          style: plan.noteStyle,
          templateFields: {
            pageExtra: plan.pageExtraAdditions,
            noteStyleExtra: plan.noteStyleExtra,
          },
        }
      : {}),
    commands,
  });
  return applied.ok;
}

export function createFromTemplate(templateId: PageId, parentId: PageId | null): PageId | null {
  const state = getState();
  const template = state.pages[templateId];
  if (!template) return null;
  const id = newId();
  const now = new Date();
  // the new page starts untitled, {{title}} reads as Untitled until the page is named. a template called
  // "Standup {{date}}" names its pages with the date filled in
  const title = hasPlaceholder(template.title)
    ? fillTemplate(template.title, { title: '', date: now }).trim()
    : '';
  const values = { title: displayTitle({ title }), date: now };
  const doc = applyTemplate(
    state.docs[templateId] ?? { type: 'doc', content: [{ type: 'paragraph' }] },
    values,
  );
  const kind = template.kind === 'database' ? 'database' : 'page';
  const plan = planTemplateCreation(
    newPageMeta({ id, parentId, title, kind, createdAt: now.getTime() }),
    template,
    values,
    state,
  );
  if (!plan) {
    toast(t('toasts.templateApplyUnsafe'), { tone: 'error' });
    return null;
  }
  const command: Command = {
    type: 'page.create',
    id,
    parentId,
    now: now.getTime(),
    title,
    icon: template.icon,
    tags: template.tags,
    doc,
    extra: plan.extra,
    ...(Object.keys(plan.properties).length ? { properties: plan.properties } : {}),
    ...(plan.noteStyle ? { noteStyle: plan.noteStyle } : {}),
    ...(plan.cover ? { cover: plan.cover, coverPosition: plan.coverPosition } : {}),
    ...(template.kind === 'database' && template.database
      ? { kind: 'database' as const, database: template.database }
      : {}),
  };
  const preflight = applyCommand(state, command);
  if (!preflight.ok) {
    toast(preflight.error, { tone: 'error' });
    return null;
  }
  const result = run(command);
  if (!result.ok) return null;
  expandPage(parentId);
  setUi({ focusTitle: id, mobileSidebar: false });
  openPage(id);
  return id;
}

// copies a page into the templates page so new pages can start from it
export function saveAsTemplate(id: PageId): void {
  const state = getState();
  const page = state.pages[id];
  if (!page) return;
  const container = findTemplatesPage(state)?.id ?? createTemplatesPageQuietly();
  if (!container) return;
  const copy = newId();
  const result = run({
    type: 'page.create',
    id: copy,
    parentId: container,
    now: Date.now(),
    title: displayTitle(page),
    icon: page.icon,
    tags: page.tags,
    doc: state.docs[id] ?? { type: 'doc', content: [{ type: 'paragraph' }] },
  });
  // the template keeps the page's other properties and cover as they are, filled in when it's used
  if (result.ok) {
    const now = Date.now();
    if (Object.keys(page.extra).length) {
      const extra = { ...page.extra };
      const createdExtra = result.value.pages[copy]!.extra;
      const sourceNoteStyleKey = noteStyleExtraKey(extra);
      const createdNoteStyleKey = noteStyleExtraKey(createdExtra);
      if (sourceNoteStyleKey === undefined && createdNoteStyleKey !== undefined)
        extra[createdNoteStyleKey] = createdExtra[createdNoteStyleKey];
      run({ type: 'page.setFields', id: copy, extra, now });
    }
    if (page.cover)
      run({ type: 'page.setCover', id: copy, cover: page.cover, coverPosition: page.coverPosition, now });
  }
  if (result.ok)
    toast(t('toasts.savedAsTemplate', { title: displayTitle(page) }), {
      action: { label: t('toasts.open'), run: () => openPage(copy) },
    });
}

export function createTemplatesPageQuietly(): PageId | null {
  return createPage({ title: TEMPLATES_TITLE, kind: 'templates', open: false });
}

export function revealPage(id: PageId): void {
  const path = getSession().pathOf(id);
  if (path !== null) void desktop?.vault?.reveal(path);
}

// the sides of the open tab that show something, a split tab has two
function panesShowing(match: (route: Route) => boolean): PaneId[] {
  const { tabs, active } = getTabs();
  const side = tabs.find((tab) => tab.id === active)?.side;
  const panes: PaneId[] = [];
  if (match(parseRoute(window.location.hash))) panes.push('main');
  if (side && match(parseRoute(side.hash))) panes.push('side');
  return panes;
}

function databaseDependencySummary(state: ReturnType<typeof getState>, id: PageId): string | null {
  const page = state.pages[id];
  if (!page || page.kind !== 'database') return null;
  const map = inspectDatabaseDependencies(state, id);
  if (!map.hasExternalImpact) return null;
  const parts = [
    map.linkedViews.length > 0 ? `${t('database.dependenciesLinkedViews')}: ${map.linkedViews.length}` : null,
    map.officialEmbeds.length > 0
      ? `${t('database.dependenciesOfficialEmbeds')}: ${map.officialEmbeds.length}`
      : null,
    map.incomingRelations.length > 0
      ? `${t('database.dependenciesIncomingRelations')}: ${map.incomingRelations.length}`
      : null,
    map.formulas.some((f) => f.scope === 'cross-database')
      ? `${t('database.dependenciesFormulas')}: ${map.formulas.filter((f) => f.scope === 'cross-database').length}`
      : null,
  ].filter(Boolean);
  return parts.join(' · ');
}

export function trashPage(id: PageId): void {
  const state = getState();
  const page = state.pages[id];
  if (!page) return;
  const executeTrash = () => {
    const latestState = getState();
    const latestPage = latestState.pages[id];
    if (!latestPage) return;
    const affected =
      typeof window === 'undefined'
        ? []
        : panesShowing(
            (route) =>
              route.name === 'page' &&
              (route.id === id || descendantsOf(latestState.pages, id).some((child) => child.id === route.id)),
          );
    const result = run({ type: 'page.trash', id, now: Date.now() });
    if (!result.ok) return;
    for (const pane of affected) {
      if (latestPage.parentId && !isEffectivelyTrashed(result.value.pages, latestPage.parentId))
        navigate({ name: 'page', id: latestPage.parentId, find: null }, { pane });
      else navigate({ name: 'home' }, { pane });
    }
    toast(t('toasts.movedToTrash', { title: displayTitle(latestPage) }), {
      action: {
        label: t('toasts.undo'),
        run: () => {
          const restored = run({ type: 'page.restore', id });
          if (restored.ok) for (const pane of affected) navigate({ name: 'page', id, find: null }, { pane });
        },
      },
    });
  };

  const summary = databaseDependencySummary(state, id);
  if (summary) {
    confirmAction({
      title: t('database.dependenciesTrashConfirmTitle', { title: displayTitle(page) }),
      body: t('database.dependenciesTrashConfirmBody', { summary }),
      confirmLabel: t('pageMenu.moveToTrash'),
      danger: true,
      onConfirm: executeTrash,
    });
    return;
  }
  executeTrash();
}

export function rowCreationUndoAction(
  parentId: PageId,
  id: PageId,
  explicitPropertyIds: readonly string[] = [],
): { label: string; run: () => Promise<void> } | undefined {
  const session = getSession();
  const generation = getWorkspaceSessionGeneration();
  const createdState = session.getState();
  const createdPage = createdState.pages[id];
  if (!createdPage || createdPage.parentId !== parentId) return undefined;
  const explicit = new Set(explicitPropertyIds);
  const sourceDatabase = createdState.pages[parentId]?.database;
  const defaultRelations = (sourceDatabase?.properties ?? [])
    .filter(
      (property) =>
        property.type === 'relation' && property.fillMode === 'default' &&
        (property.defaultRelationRowIds?.length ?? 0) > 0 && !explicit.has(property.id) &&
        relationTargets(createdPage.properties[property.id] ?? null).length > 0,
    )
    .map((property) => {
      if (property.type !== 'relation') return null;
      const inverse = inspectInverseRelation(createdState, parentId, property.id);
      const targetRows = inverse.status === 'valid' && inverse.targetProp
        ? (property.defaultRelationRowIds ?? [])
            .map((targetId) => createdState.pages[targetId])
            .filter((target): target is PageMeta => Boolean(target && relationTargets(createdPage.properties[property.id] ?? null)
              .some((title) => title.trim().toLowerCase() === displayTitle(target).trim().toLowerCase())))
            .map((target) => ({
              id: target.id,
              parentId: target.parentId,
              inversePropertyId: inverse.targetProp!.id,
              inverseValue: target.properties[inverse.targetProp!.id] ?? null,
              requiresBacklink: relationTargets(target.properties[inverse.targetProp!.id] ?? null)
                .some((title) => title.trim().toLowerCase() === displayTitle(createdPage).trim().toLowerCase()),
            }))
        : [];
      return {
        propertyId: property.id,
        sourceProperty: property,
        inverseStatus: inverse.status,
        inverseDatabaseId: inverse.targetDb?.id,
        inverseProperty: inverse.targetProp,
        targetRows,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);
  const stablePage = (page: PageMeta) => {
    const { lastOpenedAt: _lastOpenedAt, ...content } = page;
    return content;
  };
  const createdSignature = JSON.stringify({ page: stablePage(createdPage), doc: createdState.docs[id] });
  return {
    label: t('toasts.undo'),
    run: async () => {
      if (generation !== getWorkspaceSessionGeneration()) return;
      try {
        if (getSession() !== session) return;
      } catch {
        return;
      }
      const current = session.getState();
      const page = current.pages[id];
      if (!page || page.trashedAt !== null || page.parentId !== parentId) return;
      if (childrenOf(current.pages, id).length > 0) {
        toast(t('database.rowHasChildrenCannotUndo'), { tone: 'error' });
        return;
      }
      const currentSignature = JSON.stringify({ page: stablePage(page), doc: current.docs[id] });
      if (currentSignature !== createdSignature) {
        toast(t('database.rowChangedCannotUndo'), { tone: 'error' });
        return;
      }
      if (defaultRelations.length > 0) {
        const currentDatabase = current.pages[parentId];
        if (currentDatabase?.kind !== 'database' || !currentDatabase.database) {
          toast(t('database.rowChangedCannotUndo'), { tone: 'error' });
          return;
        }
        const protectedIds = new Set<PageId>([
          ...session.unreadable,
          ...session.protectedReasons.keys(),
        ]);
        const updates: Array<{ rowId: PageId; propId: string; value: null }> = [];
        for (const relation of defaultRelations) {
          const sourceProp = currentDatabase.database.properties.find(
            (property) => property.id === relation.propertyId,
          );
          const inverse = inspectInverseRelation(current, parentId, relation.propertyId);
          if (
            !sourceProp || !sameValue(sourceProp, relation.sourceProperty) ||
            inverse.status !== relation.inverseStatus ||
            (inverse.targetDb?.id ?? undefined) !== relation.inverseDatabaseId ||
            !sameValue(inverse.targetProp ?? null, relation.inverseProperty ?? null)
          ) {
            toast(t('database.rowChangedCannotUndo'), { tone: 'error' });
            return;
          }
          for (const target of relation.targetRows) {
            const currentTarget = current.pages[target.id];
            if (
              !currentTarget || currentTarget.parentId !== target.parentId || currentTarget.trashedAt !== null ||
              !sameValue(currentTarget.properties[target.inversePropertyId] ?? null, target.inverseValue)
            ) {
              toast(t('database.rowChangedCannotUndo'), { tone: 'error' });
              return;
            }
          }
          updates.push({ rowId: id, propId: relation.propertyId, value: null });
        }
        const plan = planRelationBatchUpdate(current, updates, { protectedIds, now: Date.now() });
        if (!plan.ok) {
          toast(plan.reason, { tone: 'error' });
          return;
        }
        const touched = new Set(plan.touchedCells.map((cell) => `${cell.rowId}\0${cell.propertyId}`));
        if (
          defaultRelations.some((relation) =>
            relation.targetRows.some(
              (target) =>
                target.requiresBacklink && !touched.has(`${target.id}\0${target.inversePropertyId}`),
            ),
          )
        ) {
          toast(t('database.rowChangedCannotUndo'), { tone: 'error' });
          return;
        }
        const undoCheckPages = new Set<PageId>([id, parentId]);
        for (const relation of defaultRelations) {
          if (relation.sourceProperty.relation) undoCheckPages.add(relation.sourceProperty.relation);
          if (relation.inverseDatabaseId) undoCheckPages.add(relation.inverseDatabaseId);
          for (const targetId of relation.sourceProperty.defaultRelationRowIds ?? []) {
            undoCheckPages.add(targetId);
            const target = createdState.pages[targetId];
            if (target?.parentId) undoCheckPages.add(target.parentId);
          }
          for (const target of relation.targetRows) {
            undoCheckPages.add(target.id);
            if (target.parentId) undoCheckPages.add(target.parentId);
          }
        }
        const trashed = await session.applyDefaultRelationBatch(id, [
          ...plan.commands,
          { type: 'page.trash', id, now: Date.now() },
        ], current, [...undoCheckPages]);
        if (!trashed.ok) {
          toast(trashed.error, { tone: 'error' });
          return;
        }
        if (generation !== getWorkspaceSessionGeneration()) return;
        try {
          if (getSession() !== session) return;
        } catch {
          return;
        }
        toast(t('toasts.movedToTrash', { title: displayTitle(page) }));
        return;
      }
      trashPage(id);
    },
  };
}

export function restorePage(id: PageId): void {
  const state = getState();
  const page = state.pages[id];
  if (!page) return;
  const parent = page.parentId ? state.pages[page.parentId] : undefined;
  const database = parent?.kind === 'database' ? parent.database : undefined;
  const reciprocalProperties = database?.properties.filter((property) => {
    if (
      property.type !== 'relation' || isCalculatedProperty(property) ||
      relationTargets(page.properties[property.id] ?? null).length === 0
    )
      return false;
    return inspectInverseRelation(state, parent!.id, property.id).status === 'valid';
  }) ?? [];
  if (
    reciprocalProperties.length > 0 && parent?.kind === 'database' && database &&
    !isEffectivelyTrashed(state.pages, parent.id)
  ) {
    const session = getSession();
    const generation = getWorkspaceSessionGeneration();
    const relatedRows = new Set<PageId>([id, parent.id]);
    for (const property of reciprocalProperties) {
      const inverse = inspectInverseRelation(state, parent.id, property.id);
      if (inverse.status !== 'valid' || !inverse.targetDb || !inverse.targetProp) continue;
      relatedRows.add(inverse.targetDb.id);
      for (const title of relationTargets(page.properties[property.id] ?? null)) {
        const target = resolveRelationTargetRow(state, inverse.targetDb.id, title);
        if (!target) continue;
        relatedRows.add(target.id);
        if (target.parentId) relatedRows.add(target.parentId);
        if (inverse.targetProp.relationLimit === 'single') {
          const existingBacklinks = relationTargets(target.properties[inverse.targetProp.id] ?? null);
          if (existingBacklinks.some((backlink) => backlink.trim().toLowerCase() !== displayTitle(page).trim().toLowerCase())) {
            toast(
              `“${displayTitle(page)}” cannot be restored because its single reciprocal link is already in use.`,
              { tone: 'error' },
            );
            return;
          }
        }
      }
    }

    const restored = applyCommand(state, { type: 'page.restore', id });
    if (!restored.ok) {
      toast(restored.error, { tone: 'error' });
      return;
    }
    const resetValues = Object.fromEntries(reciprocalProperties.map((property) => [property.id, null]));
    const reset = applyCommand(restored.value.state, {
      type: 'page.setProperties', id, values: resetValues, now: Date.now(),
    });
    if (!reset.ok) {
      toast(reset.error, { tone: 'error' });
      return;
    }
    const relationPlan = planRelationBatchUpdate(
      reset.value.state,
      reciprocalProperties.map((property) => ({
        rowId: id,
        propId: property.id,
        value: structuredClone(page.properties[property.id] ?? null),
      })),
      {
        protectedIds: new Set([...session.unreadable, ...session.protectedReasons.keys()]),
        now: Date.now(),
      },
    );
    if (!relationPlan.ok) {
      toast(relationPlan.reason, { tone: 'error' });
      return;
    }
    const commands: Command[] = [
      { type: 'page.restore', id },
      { type: 'page.setProperties', id, values: resetValues, now: Date.now() },
      ...relationPlan.commands,
    ];
    void runReciprocalRowCommands({
      session,
      generation,
      expectedState: state,
      commands,
      checkPages: [...relatedRows],
      phase: 'restore',
    }).then((result) => {
      if (!result.ok || session.isClosed || !isCurrentWorkspaceSession(session, generation)) return;
      toast(t('toasts.restoredPage', { title: displayTitle(page) }), {
        action: { label: t('toasts.open'), run: () => openPage(id) },
      });
    });
    return;
  }
  const result = run({ type: 'page.restore', id });
  if (result.ok)
    toast(t('toasts.restoredPage', { title: displayTitle(page) }), {
      action: { label: t('toasts.open'), run: () => openPage(id) },
    });
}

export function deleteForever(id: PageId): void {
  const state = getState();
  const page = state.pages[id];
  if (!page) return;
  const count = descendantsOf(state.pages, id).length;
  const baseBody =
    count > 0
      ? count === 1
        ? t('dialogs.confirmDelete.bodySubpagesSingle')
        : t('dialogs.confirmDelete.bodySubpagesPlural', { count })
      : t('dialogs.confirmDelete.bodyNoSubpages');
  const depSummary = databaseDependencySummary(state, id);
  const body = depSummary
    ? `${baseBody} ${t('database.dependenciesTrashConfirmBody', { summary: depSummary })}`
    : baseBody;
  confirmAction({
    title: t('dialogs.confirmDelete.title', { title: displayTitle(page) }),
    body,
    confirmLabel: t('dialogs.confirmDelete.confirmButton'),
    danger: true,
    onConfirm: () => {
      const files = filesOf([id, ...descendantsOf(state.pages, id).map((page) => page.id)]);
      const result = run({ type: 'page.deleteForever', id });
      if (result.ok) void removeFilesLeftBehind(files);
      if (result.ok)
        for (const pane of panesShowing((route) => route.name === 'page' && !result.value.pages[route.id]))
          navigate({ name: 'trash' }, { pane });
    },
  });
}

export function emptyTrash(count: number): void {
  confirmAction({
    title: t('dialogs.emptyTrash.title'),
    body: count === 1 ? t('dialogs.emptyTrash.bodySingle') : t('dialogs.emptyTrash.bodyPlural', { count }),
    confirmLabel: t('dialogs.emptyTrash.confirmButton'),
    danger: true,
    onConfirm: () => {
      const live = new Set(livePages(getState().pages).map((page) => page.id));
      const files = filesOf(Object.keys(getState().pages).filter((id) => !live.has(id)));
      if (run({ type: 'trash.empty' }).ok) void removeFilesLeftBehind(files);
    },
  });
}

// the images and files the pages hold
function filesOf(ids: PageId[]): Set<FileId> {
  const docs = getState().docs;
  return new Set(ids.flatMap((id) => (docs[id] ? fileIdsInDoc(docs[id]) : [])));
}

// once pages are deleted for good, the files only they used are deleted from the attachments folder too.
// a file another page, the trash or a page version still uses stays
async function removeFilesLeftBehind(files: Set<FileId>): Promise<void> {
  if (files.size === 0) return;
  // a locked page's content isn't known, it might use the same files
  const { pages, docs } = getState();
  if (Object.values(pages).some((page) => page.encrypted && !docs[page.id])) return;
  try {
    await getSession().flush();
    const used = await usedFileIds();
    const unused = unreferencedFileIds(files, used, (id) => getSession().currentFileId(id));
    if (unused.length) await getSession().deleteFiles(unused);
  } catch (error) {
    console.warn('Morrow could not remove the files of deleted pages:', error);
  }
}

// every file a page or page version uses, by where it is now. a folder renamed with its page takes its
// pictures along while pages still name them by where they were, which would otherwise count them unused
async function usedFileIds(): Promise<Set<FileId>> {
  const session = getSession();
  const used = new Set([...referencedFileIds(getState())].map((id) => session.currentFileId(id)));
  for (const snapshot of await session.allSnapshots()) {
    for (const id of fileIdsInDoc(snapshot.doc)) used.add(session.currentFileId(id));
  }
  return used;
}

// pages left in the trash longer than the days set in Settings are deleted for good, with the files only
// they used. runs when morrow opens and every few hours while it stays open
export function emptyOldTrash(now = Date.now()): void {
  const days = getPreferences().trashDays;
  if (!days) return;
  const { pages } = getState();
  const old = Object.values(pages).filter(
    (page) => page.trashedAt !== null && page.trashedAt < now - days * 86_400_000,
  );
  if (!old.length) return;
  const ids = old.flatMap((page) => [page.id, ...descendantsOf(pages, page.id).map((child) => child.id)]);
  const files = filesOf(ids);
  let removed = false;
  for (const page of old)
    if (getState().pages[page.id]) removed = run({ type: 'page.deleteForever', id: page.id }).ok || removed;
  if (removed) void removeFilesLeftBehind(files);
}

export function duplicatePage(id: PageId): void {
  const copyId = newId();
  const result = run({ type: 'page.duplicate', id, newId: copyId, now: Date.now() });
  if (result.ok) openPage(copyId);
}

// archived pages leave the sidebar, the page itself stays open where it is
export function setArchived(id: PageId, archived: boolean): void {
  const page = getState().pages[id];
  if (!page) return;
  const result = run({ type: 'page.setArchived', id, now: archived ? Date.now() : null });
  if (!result.ok || !archived) return;
  toast(t('toasts.archived', { title: displayTitle(page) }), {
    action: { label: t('toasts.undo'), run: () => run({ type: 'page.setArchived', id, now: null }) },
  });
}

export function toggleFavorite(id: PageId): void {
  const page = getState().pages[id];
  if (page) run({ type: 'page.setFavorite', id, favorite: !page.favorite });
}

async function fileIndex(): Promise<Record<FileId, FileMeta>> {
  return Object.fromEntries((await getSession().listFiles()).map((file) => [file.id, file]));
}

async function zipAttachments(
  paths: Map<FileId, string>,
  entries: Record<string, Uint8Array>,
  prefix: string,
) {
  for (const [id, path] of paths) {
    const file = await getSession().getFile(id);
    if (file) entries[`${prefix}${path}`] = new Uint8Array(file.data);
  }
}

function zipBytes(entries: Record<string, Uint8Array>): Uint8Array<ArrayBuffer> {
  return zipSync(entries, { level: 6 }) as Uint8Array<ArrayBuffer>;
}

// a page with attachments exports as a zip so its images travel with it
export async function exportPageMarkdown(id: PageId): Promise<void> {
  commitEditors();
  const state = getState();
  const page = state.pages[id];
  const doc = state.docs[id];
  if (!page || !doc) return;
  if (page.encrypted) {
    toast(t('toasts.encryptedNotExported'), {
      tone: 'error',
    });
    return;
  }
  const name = safeFileName(displayTitle(page));
  const ids = fileIdsInDoc(doc);
  if (ids.length === 0) {
    saveFile(`${name}.md`, pageMarkdown(state, id), 'text/markdown;charset=utf-8');
    return;
  }
  const names = attachmentNames(ids, await fileIndex());
  const paths = new Map([...names].map(([fileId, file]) => [fileId, `attachments/${file}`]));
  const entries: Record<string, Uint8Array> = {
    [`${name}/${name}.md`]: strToU8(pageMarkdown(state, id, (fileId) => paths.get(fileId) ?? null)),
  };
  await zipAttachments(paths, entries, `${name}/`);
  saveFile(`${name}.zip`, zipBytes(entries), 'application/zip');
}

// a page as one html file that opens in any browser, its pictures held inside it so nothing else is needed
export async function exportPageHtml(id: PageId): Promise<void> {
  commitEditors();
  const state = getState();
  const page = state.pages[id];
  const doc = state.docs[id];
  if (!page || !doc) return;
  if (page.encrypted) {
    toast(t('toasts.encryptedNotExported'), { tone: 'error' });
    return;
  }
  const pictures = new Map<string, string>();
  for (const fileId of fileIdsInDoc(doc)) {
    const file = await getSession().getFile(fileId);
    if (file)
      pictures.set(fileId, `data:${file.meta.type};base64,${bytesToBase64(new Uint8Array(file.data))}`);
  }
  const body = docToHtml(doc, {
    titleOf: (other) => (state.pages[other] ? displayTitle(state.pages[other]!) : null),
    // other pages are not in the file, their links stay as their names
    href: () => null,
    assetPath: (fileId) => pictures.get(fileId) ?? '',
    renderMath: (latex, display) =>
      katex.renderToString(latex, { output: 'mathml', displayMode: display, throwOnError: false }),
  });
  const title = displayTitle(page);
  const html = standalonePage(title, body);
  saveFile(`${safeFileName(title)}.html`, html, 'text/html;charset=utf-8');
}

// a page as a word document. pictures go in at their size, those word can't show are turned into pngs
export async function exportPageDocx(id: PageId): Promise<void> {
  commitEditors();
  const state = getState();
  const page = state.pages[id];
  const doc = state.docs[id];
  if (!page || !doc) return;
  if (page.encrypted) {
    toast(t('toasts.encryptedNotExported'), { tone: 'error' });
    return;
  }
  const pictures = new Map<string, DocxPicture>();
  for (const fileId of fileIdsInDoc(doc)) {
    const file = await getSession().getFile(fileId);
    if (!file || !file.meta.type.startsWith('image/')) continue;
    try {
      const blob = new Blob([file.data], { type: file.meta.type });
      const bitmap = await createImageBitmap(blob);
      const { width, height } = bitmap;
      const kind = /png|jpe?g|gif/.exec(file.meta.type)?.[0];
      let data = new Uint8Array(file.data);
      let extension: DocxPicture['extension'] =
        kind === 'jpg' || kind === 'jpeg' ? 'jpeg' : kind === 'gif' ? 'gif' : 'png';
      if (!kind) {
        // webp, svg and the like become a png word can show
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
        const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
        if (!png) continue;
        data = new Uint8Array(await png.arrayBuffer());
        extension = 'png';
      }
      bitmap.close();
      pictures.set(fileId, { data, extension, width, height });
    } catch {
      // a picture that can't be read is left out
    }
  }
  const title = displayTitle(page);
  const files = docToDocx(doc, {
    title,
    picture: (fileId) => pictures.get(fileId) ?? null,
    titleOf: (other) => (state.pages[other] ? displayTitle(state.pages[other]!) : null),
  });
  const entries: Record<string, Uint8Array> = {};
  for (const [path, content] of Object.entries(files))
    entries[path] = typeof content === 'string' ? strToU8(content) : content;
  saveFile(
    `${safeFileName(title)}.docx`,
    zipBytes(entries),
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  );
}

// the open page exactly as it looks, through the system's pdf printer
export async function exportPagePdf(id: PageId): Promise<void> {
  commitEditors();
  const page = getState().pages[id];
  if (!page || !desktop) return;
  const showing = panesShowing((route) => route.name === 'page' && route.id === id);
  if (showing.length === 0) openPage(id);
  // pictures and diagrams get a moment to finish drawing
  await new Promise((resolve) => setTimeout(resolve, 400));
  // a split tab prints only the side with the page on it
  const pane = showing[0] ?? (getTabs().pane === 'side' ? 'side' : 'main');
  const root = document.documentElement;
  root.dataset.printPane = pane;
  root.classList.add('is-printing');
  // paper is white, so a dark theme prints in the light one, with dark text
  const theme = root.dataset.theme;
  const scheme = root.style.colorScheme;
  root.dataset.theme = 'light';
  root.style.colorScheme = 'light';
  // nothing selected or focused shows up on paper
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  window.getSelection()?.removeAllRanges();
  try {
    const result = await desktop.exportPdf(displayTitle(page));
    if (result.ok) toast(t('toasts.pdfSaved', { filename: result.path.split(/[\\/]/).pop() ?? 'PDF' }));
    else if (result.error) toast(t('toasts.pdfExportFailed', { error: result.error }), { tone: 'error' });
  } finally {
    root.classList.remove('is-printing');
    delete root.dataset.printPane;
    if (theme) root.dataset.theme = theme;
    root.style.colorScheme = scheme;
  }
}

async function backupFiles(includeAttachments = true): Promise<BackupFile[]> {
  if (!includeAttachments) return [];
  const ids = referencedFileIds(getState());
  for (const snapshot of await getSession().allSnapshots()) {
    for (const fileId of fileIdsInDoc(snapshot.doc)) ids.add(fileId);
  }
  const files: BackupFile[] = [];
  for (const id of ids) {
    const file = await getSession().getFile(id);
    if (file) files.push({ ...file.meta, data: bytesToBase64(new Uint8Array(file.data)) });
  }
  return files;
}

async function backupJson(includeAttachments = true): Promise<string> {
  commitEditors();
  await getSession().flush();
  return JSON.stringify(createBackup(getState(), new Date(), await backupFiles(includeAttachments)));
}

export async function exportBackup(): Promise<void> {
  try {
    saveFile(`morrow-backup-${stamp()}.json`, await backupJson(), 'application/json');
    toast(t('toasts.backupSaved'));
  } catch (error) {
    toast(t('toasts.backupFailed', { error: message(error) }), { tone: 'error' });
  }
}

export async function exportAllMarkdown(): Promise<void> {
  commitEditors();
  const { files, attachments } = workspaceMarkdownFiles(getState(), await fileIndex());
  if (files.length === 0) {
    toast(t('toasts.noPagesToExport'));
    return;
  }
  const entries: Record<string, Uint8Array> = {};
  for (const file of files) entries[`Morrow/${file.path}`] = strToU8(file.content);
  await zipAttachments(attachments, entries, 'Morrow/');
  saveFile(`morrow-markdown-${stamp()}.zip`, zipBytes(entries), 'application/zip');
}

// a folder of plain html pages to put on any web host, a free alternative to paid publishing services
export async function publishSite(rootId: PageId | null = null): Promise<void> {
  commitEditors();
  const state = getState();
  const root = rootId ? state.pages[rootId] : undefined;
  const location = getSession().location;
  const title = root
    ? displayTitle(root)
    : location
      ? (location.split(/[\\/]/).filter(Boolean).pop() ?? 'Morrow')
      : 'Morrow';
  try {
    const site = buildSite(state, {
      rootId,
      title,
      // mathml shows formulas in every current browser without shipping fonts
      renderMath: (latex, display) =>
        katex.renderToString(latex, { output: 'mathml', displayMode: display, throwOnError: false }),
    });
    const folder = safeFileName(title);
    const entries: Record<string, Uint8Array> = {};
    for (const file of site.files) entries[`${folder}/${file.path}`] = strToU8(file.content);
    for (const [fileId, path] of site.assets) {
      const file = await getSession().getFile(fileId);
      if (file) entries[`${folder}/${path}`] = new Uint8Array(file.data);
    }
    saveFile(`${folder}-website-${stamp()}.zip`, zipBytes(entries), 'application/zip');
    const pages = site.files.filter((file) => file.path.endsWith('.html')).length;
    toast(
      pages === 1 ? t('toasts.websiteCreatedSingle') : t('toasts.websiteCreatedPlural', { count: pages }),
      { durationMs: 10_000 },
    );
  } catch (error) {
    toast(t('toasts.websiteFailed', { error: message(error) }), { tone: 'error' });
  }
}

const MAX_IMPORT_BYTES = 500 * 1024 * 1024;

// notion exports sometimes wrap their parts in further zips
function unzipAll(data: Uint8Array, depth = 0): ArchiveEntry[] {
  const entries: ArchiveEntry[] = [];
  for (const [path, bytes] of Object.entries(unzipSync(data))) {
    if (path.endsWith('/')) continue;
    if (/\.zip$/i.test(path) && depth < 2) entries.push(...unzipAll(bytes, depth + 1));
    else entries.push({ path, data: bytes });
  }
  return entries;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

export async function importMarkdown(parentId: PageId | null = null): Promise<void> {
  const picked = await pickFiles(
    '.md,.markdown,.mdown,.txt,.html,.htm,.zip,text/markdown,text/plain,text/html,application/zip',
    true,
  );
  if (picked.length === 0) return;
  const tooLarge = picked.filter((file) => file.size > MAX_IMPORT_BYTES);
  const files = picked.filter((file) => file.size <= MAX_IMPORT_BYTES);
  try {
    const entries: ArchiveEntry[] = [];
    const texts: Array<{ name: string; text: string }> = [];
    for (const file of files) {
      if (/\.zip$/i.test(file.name)) entries.push(...unzipAll(new Uint8Array(await file.arrayBuffer())));
      // html pages come in as the markdown they say, named the same
      else if (/\.html?$/i.test(file.name))
        texts.push({
          name: file.name.replace(/\.html?$/i, '.md'),
          text: htmlFileToMarkdown(await file.text(), file.name.replace(/\.html?$/i, '')),
        });
      else texts.push({ name: file.name, text: await file.text() });
    }
    // html pages in a zip, such as notion's html export, are read as markdown beside the files they use
    for (const [index, entry] of entries.entries()) {
      if (!/\.html?$/i.test(entry.path)) continue;
      const name = entry.path
        .split('/')
        .pop()!
        .replace(/\.html?$/i, '');
      entries[index] = {
        path: entry.path.replace(/\.html?$/i, '.md'),
        data: strToU8(htmlFileToMarkdown(strFromU8(entry.data), name)),
      };
    }
    if (entries.length === 0 && texts.length === 0) throw new Error(t('toasts.importTooLarge'));
    const state = getState();
    const now = Date.now();
    const archive = entries.length ? planArchiveImport(state, entries, parentId, newId, now) : null;
    const loose = texts.length ? planMarkdownImport(state, texts, parentId, newId, now) : null;
    // attachments are saved first so no imported page points at a file that is not stored
    const fileIds = new Map<string, string>();
    if (archive && archive.files.length > 0) {
      const stored = await getSession().addFiles(
        archive.files.map((file) => ({ meta: file.meta, data: file.data.slice().buffer as ArrayBuffer })),
      );
      if (!stored.ok) throw new Error(stored.error);
      archive.files.forEach((file, index) => fileIds.set(file.meta.id, stored.value[index]!.id));
    }
    const pages = [...(archive?.pages ?? []), ...(loose?.pages ?? [])];
    if (pages.length === 0) throw new Error(t('toasts.noMarkdownFound'));
    const docs = Object.fromEntries(
      Object.entries({ ...archive?.docs, ...loose?.docs }).map(([id, doc]) => [
        id,
        remapFileIds(doc, fileIds),
      ]),
    );
    const result = run({ type: 'pages.insert', pages, docs });
    if (!result.ok) return;
    expandPage(parentId);
    const notes = [
      tooLarge.length ? `${plural(tooLarge.length, 'file')} too large` : '',
      archive?.files.length ? plural(archive.files.length, 'attachment') : '',
      ...(archive?.problems ?? []),
    ].filter(Boolean);
    const notesStr = notes.length ? ` (${notes.join(', ')})` : '';
    toast(
      pages.length === 1
        ? t('toasts.importedSingle', { notes: notesStr })
        : t('toasts.importedPlural', { count: pages.length, notes: notesStr }),
    );
    const top = pages.filter((page) => page.parentId === parentId);
    if (top.length === 1) openPage(top[0]!.id);
  } catch (error) {
    toast(t('toasts.importFailed', { error: message(error) }), { tone: 'error' });
  }
}

export async function restoreBackup(): Promise<void> {
  const [file] = await pickFiles('.json,application/json', false);
  if (!file) return;
  try {
    const parsed = parseBackup(await file.text());
    if (!parsed.ok) {
      toast(parsed.error, { tone: 'error' });
      return;
    }
    const plan = planRestore(getState(), parsed.value, newId);
    const existing = new Set((await getSession().listFiles()).map((meta) => meta.id));
    const missing = parsed.value.files.filter((backupFile) => !existing.has(backupFile.id));
    if (plan.pages.length === 0 && missing.length === 0) {
      toast(t('toasts.backupAlreadyPresent'));
      return;
    }
    // files go first, so no restored page ever points at something that is not saved yet
    const fileIds = new Map<string, string>();
    if (missing.length > 0) {
      const stored = await getSession().addFiles(
        missing.map(({ data, ...meta }) => ({ meta, data: base64ToBytes(data).buffer as ArrayBuffer })),
      );
      if (!stored.ok) throw new Error(stored.error);
      missing.forEach((backupFile, index) => fileIds.set(backupFile.id, stored.value[index]!.id));
    }
    if (plan.pages.length > 0) {
      const docs = Object.fromEntries(
        Object.entries(plan.docs).map(([id, doc]) => [id, remapFileIds(doc, fileIds)]),
      );
      const result = run({ type: 'pages.insert', pages: plan.pages, docs });
      if (!result.ok) return;
    }
    const notes = [
      plan.skipped ? t('toasts.alreadyPresent', { count: plan.skipped }) : '',
      plan.problems.length ? t('toasts.couldNotRead', { count: plan.problems.length }) : '',
    ].filter(Boolean);
    const notesStr = notes.length ? ` (${notes.join(', ')})` : '';
    toast(
      plan.pages.length === 1
        ? t('toasts.restoredBackupSingle', { notes: notesStr })
        : t('toasts.restoredBackupPlural', { count: plan.pages.length, notes: notesStr }),
    );
  } catch (error) {
    toast(t('toasts.restoreFailed', { error: message(error) }), { tone: 'error' });
  }
}

// files nothing points at any more, not pages, not the trash, not page history
export async function unusedFiles(): Promise<FileMeta[]> {
  const used = await usedFileIds();
  return (await getSession().listFiles()).filter((file) => !used.has(file.id));
}

export async function deleteUnusedFiles(): Promise<void> {
  const unused = await unusedFiles();
  if (unused.length === 0) {
    toast(t('toasts.noUnusedFiles'));
    return;
  }
  await getSession().deleteFiles(unused.map((file) => file.id));
  toast(
    unused.length === 1
      ? t('toasts.removedUnusedFilesSingle')
      : t('toasts.removedUnusedFilesPlural', { count: unused.length }),
  );
}

export async function restoreVersion(snapshot: Snapshot): Promise<boolean> {
  commitEditors();
  const result = await getSession().restoreSnapshot(snapshot);
  if (!result.ok) {
    toast(result.error, { tone: 'error' });
    return false;
  }
  toast(t('toasts.versionRestored'));
  return true;
}

let lastAutoBackup = 0;

// desktop only, keeps rolling json copies next to the app data
export async function writeAutoBackup(force = false): Promise<void> {
  if (!desktop) return;
  const state = getState();
  const latest = Math.max(0, ...Object.values(state.pages).map((page) => page.updatedAt));
  if (!force && latest <= lastAutoBackup) return;
  try {
    // files in a vault are already on disk as they are, automatic backups only need the pages
    const result = await desktop.writeAutoBackup(await backupJson(getSession().location === null));
    if (result.ok) lastAutoBackup = latest;
    else toast(t('toasts.autoBackupFailed', { error: result.error }), { tone: 'error' });
  } catch (error) {
    toast(t('toasts.autoBackupFailed', { error: message(error) }), { tone: 'error' });
  }
}
