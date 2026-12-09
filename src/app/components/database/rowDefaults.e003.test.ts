// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newView, rowsOf } from '../../../core/database';
import type { Command } from '../../../core/commands';
import type { DatabaseDef, PropDef } from '../../../core/model';
import type { VaultOp, VaultOpResult } from '../../../core/vault/plan';
import { MemoryVault } from '../../../storage/memoryVault';
import { WorkspaceSession } from '../../../storage/session';
import { VaultRepository } from '../../../storage/vaultRepository';
import { setPreferences } from '../../platform/preferences';
import { run, setSession, useWorkspace } from '../../workspace';
import { getUi } from '../../ui';
import { DatabaseView } from './DatabaseView';
import { FormView } from './FormView';
import * as databaseData from './data';
import { createPageAsync } from '../../operations';

let sequence = 0;
const newId = () => `row-default-ui-${++sequence}`;
let activeSession: WorkspaceSession | null = null;
let activeHost: HTMLDivElement | null = null;
let activeRoot: ReturnType<typeof createRoot> | null = null;

class RecordedMemoryVault extends MemoryVault {
  readonly writePaths: string[] = [];

  override async apply(operations: VaultOp[]): Promise<VaultOpResult[]> {
    this.writePaths.push(
      ...operations.flatMap((operation) => (operation.op === 'write' ? [operation.path] : [])),
    );
    return super.apply(operations);
  }
}

function LiveDatabaseView({ dbId }: { dbId: string }) {
  const state = useWorkspace();
  const page = state.pages[dbId];
  return page ? createElement(DatabaseView, { page, editable: true }) : null;
}

function makeVault(extraFiles: Record<string, string> = {}): MemoryVault {
  return new MemoryVault({
    ...extraFiles,
    'Records.md': [
      '---',
      'kind: database',
      'database:',
      '  properties:',
      '    - id: label',
      '      name: Label',
      '      type: text',
      '    - id: score',
      '      name: Score',
      '      type: number',
      '      step: 0.5',
      '    - id: active',
      '      name: Active',
      '      type: checkbox',
      '  views:',
      '    - id: table',
      '      name: Table',
      '      type: table',
      '      columns: [label, score, active]',
      '      filters: []',
      '      sorts: []',
      '      hidden: []',
      '      groupBy: null',
      '      dateProp: null',
      '---',
      '# Records',
      '',
    ].join('\n'),
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: { 'Records.md': { id: 'db-records', created: 1, order: 0 } },
    }),
  });
}

function textFilesOf(vault: MemoryVault): Record<string, string> {
  return Object.fromEntries(
    [...vault.files].map(([path, value]) => {
      if (typeof value !== 'string') throw new Error(`Expected a text fixture at ${path}.`);
      return [path, value];
    }),
  );
}

function makeRecordedVault(extraFiles: Record<string, string> = {}): RecordedMemoryVault {
  return new RecordedMemoryVault({ ...textFilesOf(makeVault()), ...extraFiles });
}

async function flushTicks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2));
    });
  }
}

async function waitForSelector<T extends Element>(root: ParentNode, selector: string): Promise<T> {
  for (let i = 0; i < 20; i++) {
    const element = root.querySelector<T>(selector);
    if (element) return element;
    await flushTicks(1);
  }
  throw new Error(`Could not find ${selector}`);
}

async function openSession(vault: MemoryVault = makeVault()): Promise<WorkspaceSession> {
  const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
  if (!opened.ok) throw new Error(opened.error);
  activeSession = opened.value;
  setSession(activeSession);
  return activeSession;
}

async function addDateSequenceCalendar(session: WorkspaceSession): Promise<void> {
  const page = session.getState().pages['db-records'];
  if (!page?.database) throw new Error('The database fixture was not opened.');
  const database = {
    ...page.database,
    properties: [
      ...page.database.properties,
      { id: 'event-date', name: 'Event date', type: 'date' as const, options: [] },
      {
        id: 'serial',
        name: 'Serial',
        type: 'number' as const,
        options: [],
        fillMode: 'default' as const,
        defaultSequence: { start: 1, increment: 1 },
      },
    ],
  };
  const configured = {
    ...database,
    views: [newView('calendar', database, () => 'ics-calendar')],
  };
  const result = session.execute({
    type: 'database.set',
    id: page.id,
    database: configured,
    now: 10,
  });
  if (!result.ok) throw new Error(result.error);
  if (!(await session.flush())) throw new Error(session.saveStatus.error ?? 'The calendar schema did not save.');
}

async function addDurationColumn(session: WorkspaceSession): Promise<void> {
  const page = session.getState().pages['db-records'];
  if (!page?.database) throw new Error('The database fixture was not opened.');
  const database: DatabaseDef = {
    ...page.database,
    properties: [
      ...page.database.properties,
      { id: 'elapsed', name: 'Elapsed', type: 'duration', options: [] },
    ],
    views: page.database.views.map((view) =>
      view.type === 'table' ? { ...view, columns: [...(view.columns ?? []), 'elapsed'] } : view,
    ),
  };
  const result = session.execute({ type: 'database.set', id: page.id, database, now: 10 });
  if (!result.ok) throw new Error(result.error);
  if (!(await session.flush())) throw new Error(session.saveStatus.error ?? 'The duration column did not save.');
}

async function addMediaColumns(session: WorkspaceSession): Promise<void> {
  const page = session.getState().pages['db-records'];
  if (!page?.database) throw new Error('The database fixture was not opened.');
  const database: DatabaseDef = {
    ...page.database,
    properties: [
      ...page.database.properties,
      { id: 'attachment', name: 'Attachment', type: 'file', options: [] },
      { id: 'preview', name: 'Preview', type: 'image', options: [] },
    ],
    views: page.database.views.map((view) =>
      view.type === 'table' ? { ...view, columns: [...(view.columns ?? []), 'attachment', 'preview'] } : view,
    ),
  };
  const result = session.execute({ type: 'database.set', id: page.id, database, now: 10 });
  if (!result.ok) throw new Error(result.error);
  if (!(await session.flush())) throw new Error(session.saveStatus.error ?? 'The media columns did not save.');
}

async function mountDatabase(): Promise<void> {
  if (!activeSession) throw new Error('A workspace session is required');
  activeHost = document.createElement('div');
  document.body.appendChild(activeHost);
  activeRoot = createRoot(activeHost);
  await act(async () => {
    activeRoot!.render(createElement(LiveDatabaseView, { dbId: 'db-records' }));
  });
  await flushTicks();
}

async function openDefaultFilePicker(propertyId: string): Promise<void> {
  if (!document.body.querySelector(`[data-row-default-settings="${propertyId}"]`)) {
    const header = await waitForSelector<HTMLButtonElement>(
      activeHost!,
      `th[data-col-id="${propertyId}"] button.db-header`,
    );
    await act(async () => header.click());
    await flushTicks();
  }
  const defaultMode = await waitForSelector<HTMLButtonElement>(
    document.body,
    '[data-action="prop-fill-mode-default"]',
  );
  if (defaultMode.getAttribute('aria-checked') !== 'true') {
    await act(async () => defaultMode.click());
    await flushTicks();
  }
  const defaultFile = await waitForSelector<HTMLButtonElement>(
    document.body,
    'button[data-action="prop-default-file"]',
  );
  await act(async () => defaultFile.click());
  await waitForSelector(document.body, 'input[data-file-search="true"]');
  await flushTicks();
}

async function chooseDefaultFile(path: string): Promise<void> {
  const option = await waitForSelector<HTMLButtonElement>(
    document.body,
    `button[data-file-option="${path}"]`,
  );
  await act(async () => option.click());
  await flushTicks();
}

async function clearDefaultFile(): Promise<void> {
  const clear = await waitForSelector<HTMLButtonElement>(document.body, 'button[data-action="file-clear"]');
  await act(async () => clear.click());
  await flushTicks();
}

function removeActiveHost(): void {
  activeHost?.remove();
  activeHost = null;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function setTextareaValue(input: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.setSelectionRange(value.length, value.length);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (activeRoot) {
    await act(async () => activeRoot?.unmount());
    activeRoot = null;
  }
  if (activeSession) {
    await activeSession.close();
    activeSession = null;
  }
  activeHost?.remove();
  activeHost = null;
  document.body.innerHTML = '';
  setPreferences({ locale: 'en', readingMode: false });
});

describe('row defaults settings (#385)', () => {
  it('configures literal and formula defaults in column settings and applies them to a new table row', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const session = await openSession();
    await mountDatabase();

    const labelHeader = await waitForSelector<HTMLButtonElement>(
      activeHost!,
      'th[data-col-id="label"] button.db-header',
    );
    await act(async () => labelHeader.click());
    await flushTicks();
    await act(async () => {
      (await waitForSelector<HTMLButtonElement>(document.body, '[data-action="prop-fill-mode-default"]')).click();
    });
    await flushTicks();
    const labelInput = await waitForSelector<HTMLInputElement>(
      document.body,
      'input[data-action="prop-default-value"]',
    );
    await act(async () => {
      labelInput.focus();
      setInputValue(labelInput, 'From settings');
      labelInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks();

    const scoreHeader = await waitForSelector<HTMLButtonElement>(
      activeHost!,
      'th[data-col-id="score"] button.db-header',
    );
    await act(async () => scoreHeader.click());
    await flushTicks();
    const scoreDefault = await waitForSelector<HTMLButtonElement>(
      document.body,
      '[data-action="prop-fill-mode-default"]',
    );
    await act(async () => scoreDefault.click());
    await flushTicks();
    const formulaSource = await waitForSelector<HTMLButtonElement>(
      document.body,
      '[data-action="prop-default-source-formula"]',
    );
    await act(async () => formulaSource.click());
    await flushTicks();
    const formula = await waitForSelector<HTMLTextAreaElement>(
      document.body,
      'textarea[data-action="prop-default-formula"]',
    );
    await act(async () => {
      formula.focus();
      setTextareaValue(formula, '40 + 2');
    });
    await flushTicks();
    await act(async () => formula.blur());
    await flushTicks();

    const schema = session.getState().pages['db-records']!.database!;
    expect(schema.properties.find((property) => property.id === 'label')).toMatchObject({
      fillMode: 'default',
      defaultValue: 'From settings',
    });
    expect(schema.properties.find((property) => property.id === 'score')).toMatchObject({
      fillMode: 'default',
      defaultFormula: '40 + 2',
    });

    const activeHeader = await waitForSelector<HTMLButtonElement>(
      activeHost!,
      'th[data-col-id="active"] button.db-header',
    );
    await act(async () => activeHeader.click());
    await flushTicks();
    const activeDefault = await waitForSelector<HTMLButtonElement>(
      document.body,
      '[data-action="prop-fill-mode-default"]',
    );
    await act(async () => activeDefault.click());
    await flushTicks();
    const activeValue = await waitForSelector<HTMLSelectElement>(
      document.body,
      'select[data-action="prop-default-value"]',
    );
    expect(activeValue.value).toBe('');
    await act(async () => {
      activeValue.value = 'false';
      activeValue.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flushTicks();

    const addRow = await waitForSelector<HTMLButtonElement>(activeHost!, 'button.db-new-row');
    await act(async () => addRow.click());
    await flushTicks();
    const created = rowsOf(session.getState(), 'db-records').find(
      (row) =>
        row.properties.label === 'From settings' &&
        row.properties.score === 42 &&
        row.properties.active === false,
    );
    expect(created).toBeDefined();
  });

  it('chooses, clears, reopens, creates, and undoes relative file and image defaults (#426)', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeVault({
      'attachments/manual.pdf': 'PDF-MANUAL',
      'attachments/override.pdf': 'PDF-OVERRIDE',
      'media/diagram.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      'media/override.svg': '<svg xmlns="http://www.w3.org/2000/svg"><path /></svg>',
    });
    vault.files.set(
      'Records.md',
      vault.text('Records.md')!
        .replace('database:', '# Keep the legacy schema comment\ndatabase:')
        .replace('# Records', '# Keep the legacy Markdown body'),
    );
    const session = await openSession(vault);
    await addMediaColumns(session);
    await mountDatabase();

    await openDefaultFilePicker('attachment');
    await chooseDefaultFile('attachments/manual.pdf');
    expect(
      session.getState().pages['db-records']?.database?.properties.find((property) => property.id === 'attachment'),
    ).toMatchObject({ fillMode: 'default', defaultValue: 'attachments/manual.pdf' });

    await openDefaultFilePicker('attachment');
    await clearDefaultFile();
    const clearedFile = session.getState().pages['db-records']?.database?.properties.find(
      (property) => property.id === 'attachment',
    );
    expect(clearedFile?.fillMode).toBe('default');
    expect(clearedFile ? Object.hasOwn(clearedFile, 'defaultValue') : true).toBe(false);

    await openDefaultFilePicker('attachment');
    await chooseDefaultFile('attachments/manual.pdf');
    await openDefaultFilePicker('preview');
    expect(document.body.querySelector('[data-file-option="attachments/manual.pdf"]')).toBeNull();
    await chooseDefaultFile('media/diagram.svg');

    await openDefaultFilePicker('preview');
    await clearDefaultFile();
    const clearedImage = session.getState().pages['db-records']?.database?.properties.find(
      (property) => property.id === 'preview',
    );
    expect(clearedImage?.fillMode).toBe('default');
    expect(clearedImage ? Object.hasOwn(clearedImage, 'defaultValue') : true).toBe(false);

    await openDefaultFilePicker('preview');
    await chooseDefaultFile('media/diagram.svg');
    expect(await session.flush()).toBe(true);
    expect(vault.text('Records.md')).toContain('# Keep the legacy schema comment');
    expect(vault.text('Records.md')).toContain('# Keep the legacy Markdown body');
    const assetBeforeCreate = {
      file: vault.text('attachments/manual.pdf'),
      image: vault.text('media/diagram.svg'),
    };

    await act(async () => activeRoot?.unmount());
    activeRoot = null;
    removeActiveHost();
    await session.close();
    activeSession = null;

    const reopened = await openSession(vault);
    const reopenedDatabase = reopened.getState().pages['db-records']?.database;
    expect(reopenedDatabase?.properties.find((property) => property.id === 'attachment')).toMatchObject({
      fillMode: 'default',
      defaultValue: 'attachments/manual.pdf',
    });
    expect(reopenedDatabase?.properties.find((property) => property.id === 'preview')).toMatchObject({
      fillMode: 'default',
      defaultValue: 'media/diagram.svg',
    });
    await mountDatabase();

    const beforeIds = new Set(rowsOf(reopened.getState(), 'db-records').map((row) => row.id));
    const addRow = await waitForSelector<HTMLButtonElement>(activeHost!, 'button.db-new-row');
    await act(async () => addRow.click());
    for (let attempt = 0; attempt < 60 && rowsOf(reopened.getState(), 'db-records').length === beforeIds.size; attempt++) {
      await flushTicks(1);
    }
    const created = rowsOf(reopened.getState(), 'db-records').filter((row) => !beforeIds.has(row.id));
    expect(created).toHaveLength(1);
    expect(created[0]?.properties).toMatchObject({
      attachment: 'attachments/manual.pdf',
      preview: 'media/diagram.svg',
    });
    expect(vault.text('attachments/manual.pdf')).toBe(assetBeforeCreate.file);
    expect(vault.text('media/diagram.svg')).toBe(assetBeforeCreate.image);
    const undo = getUi().toasts.at(-1)?.action;
    expect(undo?.label).toBe('Undo');
    await act(async () => undo?.run());
    await flushTicks();
    expect(rowsOf(reopened.getState(), 'db-records').map((row) => row.id)).toEqual([...beforeIds]);
    expect(vault.text('attachments/manual.pdf')).toBe(assetBeforeCreate.file);
    expect(vault.text('media/diagram.svg')).toBe(assetBeforeCreate.image);
  });

  it('does not save a file that disappears after the picker list is loaded (#426)', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeRecordedVault({ 'attachments/stale.pdf': 'PDF-STALE' });
    const session = await openSession(vault);
    await addMediaColumns(session);
    await mountDatabase();
    await openDefaultFilePicker('attachment');
    expect(document.body.querySelector('[data-file-option="attachments/stale.pdf"]')).not.toBeNull();

    vault.files.delete('attachments/stale.pdf');
    const readBytes = vi.spyOn(vault, 'readBytes');
    await chooseDefaultFile('attachments/stale.pdf');
    const property = session.getState().pages['db-records']?.database?.properties.find(
      (candidate) => candidate.id === 'attachment',
    );
    expect(property?.fillMode).toBe('default');
    expect(Object.hasOwn(property ?? {}, 'defaultValue')).toBe(false);
    expect(readBytes).not.toHaveBeenCalled();
  });

  it('routes real page-menu creation through the checked media-default flow (#426)', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeRecordedVault({ 'attachments/manual.pdf': 'PDF-MANUAL' });
    const session = await openSession(vault);
    await addMediaColumns(session);
    expect(databaseData.updateProp('db-records', 'attachment', (property) => ({
      ...property,
      fillMode: 'default',
      defaultValue: 'attachments/manual.pdf',
    }))).toBe(true);
    expect(await session.flush()).toBe(true);

    const id = await createPageAsync({ parentId: 'db-records', title: 'From page menu', open: false });
    expect(id).toBeTruthy();
    expect(id ? session.getState().pages[id]?.properties.attachment : undefined).toBe('attachments/manual.pdf');
  });

  it('invalidates a pending default-picker choice when the schema changes (#426)', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeRecordedVault({ 'attachments/manual.pdf': 'PDF-MANUAL' });
    const session = await openSession(vault);
    await addMediaColumns(session);
    await mountDatabase();
    await openDefaultFilePicker('attachment');

    const pendingFiles = deferred<ReadonlySet<string>>();
    vi.spyOn(session, 'listRegularVaultFiles').mockReturnValue(pendingFiles.promise);
    const option = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-file-option="attachments/manual.pdf"]',
    );
    await act(async () => option.click());
    await flushTicks(1);

    await act(async () => {
      expect(databaseData.updateProp('db-records', 'attachment', (property) => {
        const { defaultValue: _defaultValue, ...rest } = property;
        return { ...rest, fillMode: 'manual' };
      })).toBe(true);
      await flushTicks(1);
    });
    pendingFiles.resolve(new Set(['attachments/manual.pdf']));
    await flushTicks();

    const property = session.getState().pages['db-records']?.database?.properties.find(
      (candidate) => candidate.id === 'attachment',
    );
    expect(property?.fillMode).toBe('manual');
    expect(Object.hasOwn(property ?? {}, 'defaultValue')).toBe(false);
  });

  it('invalidates pending picker work on close and when a newer choice wins (#426)', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeRecordedVault({
      'attachments/first.pdf': 'PDF-FIRST',
      'attachments/second.pdf': 'PDF-SECOND',
    });
    const session = await openSession(vault);
    await addMediaColumns(session);
    await mountDatabase();
    await openDefaultFilePicker('attachment');

    const closedChoice = deferred<ReadonlySet<string>>();
    vi.spyOn(session, 'listRegularVaultFiles').mockReturnValueOnce(closedChoice.promise);
    const firstOption = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-file-option="attachments/first.pdf"]',
    );
    await act(async () => firstOption.click());
    await flushTicks(1);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    closedChoice.resolve(new Set(['attachments/first.pdf']));
    await flushTicks();
    let property = session.getState().pages['db-records']?.database?.properties.find(
      (candidate) => candidate.id === 'attachment',
    );
    expect(Object.hasOwn(property ?? {}, 'defaultValue')).toBe(false);

    await openDefaultFilePicker('attachment');
    const firstChoice = deferred<ReadonlySet<string>>();
    const secondChoice = deferred<ReadonlySet<string>>();
    let calls = 0;
    vi.spyOn(session, 'listRegularVaultFiles').mockImplementation(() =>
      calls++ === 0 ? firstChoice.promise : secondChoice.promise,
    );
    const first = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-file-option="attachments/first.pdf"]',
    );
    const second = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-file-option="attachments/second.pdf"]',
    );
    await act(async () => first.click());
    await flushTicks(1);
    await act(async () => second.click());
    await flushTicks(1);
    secondChoice.resolve(new Set(['attachments/second.pdf']));
    await flushTicks();
    firstChoice.resolve(new Set(['attachments/first.pdf']));
    await flushTicks();
    property = session.getState().pages['db-records']?.database?.properties.find(
      (candidate) => candidate.id === 'attachment',
    );
    expect(property?.defaultValue).toBe('attachments/second.pdf');
  });

  it('invalidates a pending default-picker choice when its settings component unmounts (#426)', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeRecordedVault({ 'attachments/manual.pdf': 'PDF-MANUAL' });
    const session = await openSession(vault);
    await addMediaColumns(session);
    await mountDatabase();
    await openDefaultFilePicker('attachment');

    const pendingFiles = deferred<ReadonlySet<string>>();
    vi.spyOn(session, 'listRegularVaultFiles').mockReturnValue(pendingFiles.promise);
    const option = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-file-option="attachments/manual.pdf"]',
    );
    await act(async () => option.click());
    await flushTicks(1);

    await act(async () => {
      activeRoot?.unmount();
      activeRoot = null;
    });
    pendingFiles.resolve(new Set(['attachments/manual.pdf']));
    await flushTicks();

    const property = session.getState().pages['db-records']?.database?.properties.find(
      (candidate) => candidate.id === 'attachment',
    );
    expect(property?.fillMode).toBe('default');
    expect(Object.hasOwn(property ?? {}, 'defaultValue')).toBe(false);
  });

  it('ignores a picker choice when its anchor detaches before React cleanup (#426)', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeRecordedVault({ 'attachments/manual.pdf': 'PDF-MANUAL' });
    const session = await openSession(vault);
    await addMediaColumns(session);
    await mountDatabase();
    await openDefaultFilePicker('attachment');
    const anchor = await waitForSelector<HTMLButtonElement>(document.body, 'button[data-action="prop-default-file"]');

    const pendingFiles = deferred<ReadonlySet<string>>();
    vi.spyOn(session, 'listRegularVaultFiles').mockReturnValue(pendingFiles.promise);
    const option = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-file-option="attachments/manual.pdf"]',
    );
    await act(async () => option.click());
    await flushTicks(1);

    anchor.remove();
    pendingFiles.resolve(new Set(['attachments/manual.pdf']));
    await flushTicks();

    const property = session.getState().pages['db-records']?.database?.properties.find(
      (candidate) => candidate.id === 'attachment',
    );
    expect(property?.fillMode).toBe('default');
    expect(Object.hasOwn(property ?? {}, 'defaultValue')).toBe(false);
  });

  it('keeps explicit media overrides and rejects missing or protected defaults before writing (#426)', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeVault({
      'attachments/override.pdf': 'PDF-OVERRIDE',
      'media/diagram.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    });
    const session = await openSession(vault);
    await addMediaColumns(session);
    expect(
      databaseData.updateProp('db-records', 'attachment', (property) => ({
        ...property,
        fillMode: 'default',
        defaultValue: 'attachments/missing.pdf',
      })),
    ).toBe(true);
    expect(
      databaseData.updateProp('db-records', 'preview', (property) => ({
        ...property,
        fillMode: 'default',
        defaultValue: 'media/diagram.svg',
      })),
    ).toBe(true);
    expect(await session.flush()).toBe(true);

    const overrideId = await databaseData.createRowAsync('db-records', {
      attachment: 'attachments/override.pdf',
    });
    const overrideRow = overrideId ? session.getState().pages[overrideId] : undefined;
    expect(overrideRow?.properties).toMatchObject({
      attachment: 'attachments/override.pdf',
      preview: 'media/diagram.svg',
    });

    const emptyOverrideId = await databaseData.createRowAsync('db-records', { attachment: null });
    const emptyOverrideRow = emptyOverrideId ? session.getState().pages[emptyOverrideId] : undefined;
    expect(emptyOverrideRow?.properties.attachment).toBeNull();
    expect(emptyOverrideRow?.properties.preview).toBe('media/diagram.svg');
    expect(await session.flush()).toBe(true);

    const beforeMissingReference = textFilesOf(vault);
    const rowIdsBeforeMissing = rowsOf(session.getState(), 'db-records').map((row) => row.id);
    expect(await databaseData.createRowAsync('db-records')).toBeNull();
    expect(await session.flush()).toBe(true);
    expect(rowsOf(session.getState(), 'db-records').map((row) => row.id)).toEqual(rowIdsBeforeMissing);
    expect(textFilesOf(vault)).toEqual(beforeMissingReference);

    const databaseBeforeProtection = session.getState().pages['db-records']?.database;
    const filesBeforeProtection = textFilesOf(vault);
    session.protectedReasons.set('db-records', 'Synthetic protected destination.');
    expect(
      databaseData.updateProp('db-records', 'attachment', (property) => ({
        ...property,
        defaultValue: 'attachments/override.pdf',
      })),
    ).toBe(false);
    expect(await databaseData.createRowAsync('db-records')).toBeNull();
    expect(await session.flush()).toBe(true);
    expect(session.getState().pages['db-records']?.database).toBe(databaseBeforeProtection);
    expect(rowsOf(session.getState(), 'db-records').map((row) => row.id)).toEqual(rowIdsBeforeMissing);
    expect(textFilesOf(vault)).toEqual(filesBeforeProtection);
  });

  it('rejects unverified media defaults at the shared page.create boundary (#426)', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeRecordedVault({ 'attachments/manual.pdf': 'PDF-MANUAL' });
    const session = await openSession(vault);
    await addMediaColumns(session);
    expect(databaseData.updateProp('db-records', 'attachment', (property) => ({
      ...property,
      fillMode: 'default',
      defaultValue: 'attachments/manual.pdf',
    }))).toBe(true);
    expect(await session.flush()).toBe(true);
    vault.writePaths.length = 0;
    const before = session.getState();

    const direct = session.execute({
      type: 'page.create', id: 'unchecked-session-create', parentId: 'db-records', now: 10,
    });
    expect(direct.ok).toBe(false);
    const throughRun = run({
      type: 'page.create', id: 'unchecked-run-create', parentId: 'db-records', now: 11,
    });
    expect(throughRun.ok).toBe(false);
    expect(session.getState()).toBe(before);
    expect(vault.writePaths).toEqual([]);

    expect(databaseData.updateProp('db-records', 'attachment', (property) => {
      const { defaultValue: _defaultValue, ...rest } = property;
      return { ...rest, fillMode: 'default', defaultFormula: '"attachments/manual.pdf"' };
    })).toBe(true);
    expect(await session.flush()).toBe(true);
    const formulaFrontmatter = vault.text('Records.md');
    const formulaResult = session.execute({
      type: 'page.create', id: 'unchecked-formula-create', parentId: 'db-records', now: 12,
    });
    expect(formulaResult.ok).toBe(false);
    expect(vault.text('Records.md')).toBe(formulaFrontmatter);
    expect(session.getState().pages['unchecked-formula-create']).toBeUndefined();
  });

  it('uses live regular-file metadata after the picker cache goes stale (#426)', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeRecordedVault({ 'attachments/stale.pdf': 'PDF-STALE' });
    const session = await openSession(vault);
    await addMediaColumns(session);
    expect(databaseData.updateProp('db-records', 'attachment', (property) => ({
      ...property,
      fillMode: 'default',
      defaultValue: 'attachments/stale.pdf',
    }))).toBe(true);
    expect(await session.flush()).toBe(true);
    vault.writePaths.length = 0;

    expect((await session.listVaultFiles()).some((file) => file.id === 'attachments/stale.pdf')).toBe(true);
    vault.files.delete('attachments/stale.pdf'); // No watcher report: the repository's discovered-file cache stays stale.
    expect((await session.listVaultFiles()).some((file) => file.id === 'attachments/stale.pdf')).toBe(true);
    const readBytes = vi.spyOn(vault, 'readBytes');
    expect(await databaseData.createRowAsync('db-records')).toBeNull();
    expect(await session.flush()).toBe(true);
    expect(rowsOf(session.getState(), 'db-records')).toEqual([]);
    expect(readBytes).not.toHaveBeenCalled();
    expect(vault.writePaths).toEqual([]);

    vault.dirs.add('attachments/folder');
    expect(await session.listRegularVaultFiles(['attachments/folder'])).toEqual(new Set());
    expect(databaseData.updateProp('db-records', 'attachment', (property) => ({
      ...property,
      defaultValue: 'attachments/folder',
    }))).toBe(true);
    expect(await databaseData.createRowAsync('db-records')).toBeNull();
    expect(rowsOf(session.getState(), 'db-records')).toEqual([]);
    expect(readBytes).not.toHaveBeenCalled();
  });

  it('rejects a row when the complete media-default snapshot changes during metadata validation (#426)', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeRecordedVault({
      'attachments/manual.pdf': 'PDF-MANUAL',
      'media/diagram.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    });
    const session = await openSession(vault);
    await addMediaColumns(session);
    expect(databaseData.updateProp('db-records', 'attachment', (property) => ({
      ...property,
      fillMode: 'default',
      defaultValue: 'attachments/manual.pdf',
    }))).toBe(true);
    expect(await session.flush()).toBe(true);

    const pendingFiles = deferred<ReadonlySet<string>>();
    const listRegularVaultFiles = vi.spyOn(session, 'listRegularVaultFiles').mockReturnValue(pendingFiles.promise);
    const execute = vi.spyOn(session, 'execute');
    const creation = databaseData.createRowAsync('db-records');
    await flushTicks(1);
    expect(listRegularVaultFiles).toHaveBeenCalledWith(['attachments/manual.pdf']);

    expect(databaseData.updateProp('db-records', 'preview', (property) => ({
      ...property,
      fillMode: 'default',
      defaultValue: 'media/diagram.svg',
    }))).toBe(true);
    execute.mockClear();
    pendingFiles.resolve(new Set(['attachments/manual.pdf']));
    expect(await creation).toBeNull();
    expect(execute.mock.calls.some(([command]) => command.type === 'page.create')).toBe(false);
    expect(rowsOf(session.getState(), 'db-records')).toEqual([]);
  });

  it('uses a sequence default added while media metadata is being checked (#396, #426)', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeRecordedVault({ 'attachments/manual.pdf': 'PDF-MANUAL' });
    const session = await openSession(vault);
    await addMediaColumns(session);
    expect(databaseData.updateProp('db-records', 'attachment', (property) => ({
      ...property,
      fillMode: 'default',
      defaultValue: 'attachments/manual.pdf',
    }))).toBe(true);
    expect(await session.flush()).toBe(true);

    const pendingFiles = deferred<ReadonlySet<string>>();
    const list = vi.spyOn(session, 'listRegularVaultFiles');
    list.mockImplementationOnce(() => pendingFiles.promise);
    list.mockImplementation(async (paths) => new Set(paths));
    const createSequencedRow = vi.spyOn(session, 'createSequencedDatabaseRow');
    const creation = databaseData.createRowAsync('db-records', {}, 'Sequence after metadata', 'row-after-metadata');
    await flushTicks(1);

    const currentDatabase = session.getState().pages['db-records']?.database;
    expect(currentDatabase).toBeDefined();
    expect(session.execute({
      type: 'database.set',
      id: 'db-records',
      database: {
        ...currentDatabase!,
        properties: [
          ...currentDatabase!.properties,
          {
            id: 'serial', name: 'Serial', type: 'number', options: [],
            fillMode: 'default', defaultSequence: { start: 40, increment: 1 },
          },
        ],
      },
      now: 20,
    }).ok).toBe(true);

    pendingFiles.resolve(new Set(['attachments/manual.pdf']));
    expect(await creation).toBe('row-after-metadata');
    expect(createSequencedRow).toHaveBeenCalled();
    expect(session.getState().pages['row-after-metadata']?.properties).toMatchObject({
      attachment: 'attachments/manual.pdf',
      serial: 40,
    });
    expect(session.getState().pages['db-records']?.database?.properties.find((property) => property.id === 'serial')?.sequenceNext)
      .toBe(41);
  });

  it('uses a relation default added while media metadata is being checked (#425, #426)', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeRecordedVault({ 'attachments/manual.pdf': 'PDF-MANUAL' });
    const session = await openSession(vault);
    await addMediaColumns(session);
    expect(databaseData.updateProp('db-records', 'attachment', (property) => ({
      ...property,
      fillMode: 'default',
      defaultValue: 'attachments/manual.pdf',
    }))).toBe(true);
    const targetSetup = session.executeAll([
      {
        type: 'page.create', id: 'target-db', parentId: null, title: 'Targets', kind: 'database', now: 10,
        database: {
          properties: [{
            id: 'back', name: 'Sources', type: 'relation', options: [],
            relation: 'db-records', inversePropertyId: 'related',
          }],
          views: [],
        },
      },
      { type: 'page.create', id: 'target-row', parentId: 'target-db', title: 'Target row', now: 11 },
    ]);
    expect(targetSetup.ok).toBe(true);
    expect(await session.flush()).toBe(true);

    const pendingFiles = deferred<ReadonlySet<string>>();
    const list = vi.spyOn(session, 'listRegularVaultFiles');
    list.mockImplementationOnce(() => pendingFiles.promise);
    list.mockImplementation(async (paths) => new Set(paths));
    const relationBatch = vi.spyOn(session, 'applyDefaultRelationBatch');
    const creation = databaseData.createRowAsync('db-records', {}, 'Relation after metadata', 'row-with-relation');
    await flushTicks(1);

    const currentDatabase = session.getState().pages['db-records']?.database;
    expect(currentDatabase).toBeDefined();
    expect(session.execute({
      type: 'database.set',
      id: 'db-records',
      database: {
        ...currentDatabase!,
        properties: [
          ...currentDatabase!.properties,
          {
            id: 'related', name: 'Related target', type: 'relation', options: [],
            relation: 'target-db', inversePropertyId: 'back',
            fillMode: 'default', defaultRelationRowIds: ['target-row'],
          },
        ],
      },
      now: 20,
    }).ok).toBe(true);

    pendingFiles.resolve(new Set(['attachments/manual.pdf']));
    expect(await creation).toBe('row-with-relation');
    expect(relationBatch).toHaveBeenCalled();
    expect(session.getState().pages['row-with-relation']?.properties).toMatchObject({
      attachment: 'attachments/manual.pdf',
      related: ['Target row'],
    });
    expect(session.getState().pages['target-row']?.properties.back).toContain('Relation after metadata');
  });

  it('rechecks a media reference after the durable sequence reservation and before row staging (#426)', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeRecordedVault({ 'attachments/manual.pdf': 'PDF-MANUAL' });
    const session = await openSession(vault);
    await addMediaColumns(session);
    await addDateSequenceCalendar(session);
    expect(databaseData.updateProp('db-records', 'attachment', (property) => ({
      ...property,
      fillMode: 'default',
      defaultValue: 'attachments/manual.pdf',
    }))).toBe(true);
    expect(await session.flush()).toBe(true);

    const finalCheck = deferred<ReadonlySet<string>>();
    let finalCheckStarted!: () => void;
    const finalCheckStartedPromise = new Promise<void>((resolve) => { finalCheckStarted = resolve; });
    const list = vi.spyOn(session, 'listRegularVaultFiles');
    let calls = 0;
    list.mockImplementation(async (paths) => {
      calls += 1;
      if (calls === 3) {
        finalCheckStarted();
        return finalCheck.promise;
      }
      return new Set(paths);
    });
    const creation = databaseData.createRowAsync('db-records', {}, 'Late missing file', 'row-late-missing-file');
    await finalCheckStartedPromise;

    expect(session.getState().pages['db-records']?.database?.properties.find((property) => property.id === 'serial')?.sequenceNext)
      .toBe(2);
    expect(vault.text('Records.md')).toContain('sequenceNext: 2');
    vault.files.delete('attachments/manual.pdf');
    finalCheck.resolve(new Set());

    expect(await creation).toBeNull();
    expect(session.getState().pages['row-late-missing-file']).toBeUndefined();
    expect(session.getState().pages['db-records']?.database?.properties.find((property) => property.id === 'serial')?.sequenceNext)
      .toBe(2);
    expect(vault.text('Records.md')).toContain('sequenceNext: 2');
  });

  it('rejects relation defaults added externally during the final sequence guard (#425, #426)', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeRecordedVault({ 'attachments/manual.pdf': 'PDF-MANUAL' });
    const session = await openSession(vault);
    await addMediaColumns(session);
    await addDateSequenceCalendar(session);
    expect(databaseData.updateProp('db-records', 'attachment', (property) => ({
      ...property,
      fillMode: 'default',
      defaultValue: 'attachments/manual.pdf',
    }))).toBe(true);
    expect(session.executeAll([
      {
        type: 'page.create', id: 'target-db', parentId: null, title: 'Targets', kind: 'database', now: 10,
        database: {
          properties: [{
            id: 'back', name: 'Sources', type: 'relation', options: [],
            relation: 'db-records', inversePropertyId: 'related',
          }],
          views: [],
        },
      },
      { type: 'page.create', id: 'target-row', parentId: 'target-db', title: 'Target row', now: 11 },
    ]).ok).toBe(true);
    expect(await session.flush()).toBe(true);

    const finalCheck = deferred<ReadonlySet<string>>();
    let finalCheckStarted!: () => void;
    const finalCheckStartedPromise = new Promise<void>((resolve) => { finalCheckStarted = resolve; });
    const list = vi.spyOn(session, 'listRegularVaultFiles');
    let calls = 0;
    list.mockImplementation(async (paths) => {
      calls += 1;
      if (calls === 3) {
        finalCheckStarted();
        return finalCheck.promise;
      }
      return new Set(paths);
    });
    const creation = databaseData.createRowAsync('db-records', {}, 'External relation race', 'row-external-relation');
    await finalCheckStartedPromise;

    const databasePage = session.getState().pages['db-records']!;
    const database = databasePage.database!;
    const accepted = session.applyExternal({
      pages: [{
        ...databasePage,
        database: {
          ...database,
          properties: [
            ...database.properties,
            {
              id: 'related', name: 'Related target', type: 'relation', options: [],
              relation: 'target-db', inversePropertyId: 'back',
              fillMode: 'default', defaultRelationRowIds: ['target-row'],
            },
          ],
        },
      }],
      docs: {},
      removed: [],
      unreadable: [],
      readable: [],
    });
    expect(accepted).toContain('db-records');
    finalCheck.resolve(new Set(['attachments/manual.pdf']));

    expect(await creation).toBeNull();
    expect(session.getState().pages['row-external-relation']).toBeUndefined();
    expect(session.pendingDefaultRowCreationIds).toEqual([]);
    expect(session.getState().pages['db-records']?.database?.properties.find((property) => property.id === 'serial')?.sequenceNext)
      .toBe(2);
    expect(vault.text('Records.md')).toContain('sequenceNext: 2');
  });

  it('uses the current anchor order after media metadata is checked (#396, #426)', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeRecordedVault({ 'attachments/manual.pdf': 'PDF-MANUAL' });
    const session = await openSession(vault);
    await addMediaColumns(session);
    expect(databaseData.updateProp('db-records', 'attachment', (property) => ({
      ...property,
      fillMode: 'default',
      defaultValue: 'attachments/manual.pdf',
    }))).toBe(true);
    expect(session.executeAll([
      {
        type: 'page.create', id: 'row-alpha', parentId: 'db-records', title: 'Alpha', now: 11,
        properties: { attachment: 'attachments/manual.pdf' },
      },
      {
        type: 'page.create', id: 'row-beta', parentId: 'db-records', title: 'Beta', now: 12,
        properties: { attachment: 'attachments/manual.pdf' },
      },
      {
        type: 'page.create', id: 'row-gamma', parentId: 'db-records', title: 'Gamma', now: 13,
        properties: { attachment: 'attachments/manual.pdf' },
      },
    ]).ok).toBe(true);
    expect(await session.flush()).toBe(true);

    const pendingFiles = deferred<ReadonlySet<string>>();
    vi.spyOn(session, 'listRegularVaultFiles').mockReturnValue(pendingFiles.promise);
    const creation = databaseData.createRowAsync('db-records', {}, 'Inserted after beta', 'row-after-beta', {
      anchorRowId: 'row-beta',
      placement: 'after',
    });
    await flushTicks(1);

    expect(session.execute({ type: 'page.move', id: 'row-beta', parentId: 'db-records', index: 0 }).ok).toBe(true);
    pendingFiles.resolve(new Set(['attachments/manual.pdf']));

    expect(await creation).toBe('row-after-beta');
    expect(rowsOf(session.getState(), 'db-records').map((row) => row.id)).toEqual([
      'row-beta', 'row-after-beta', 'row-alpha', 'row-gamma',
    ]);
  });

  it('reopens duration defaults as canonical seconds and preserves explicit overrides (#427)', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeVault();
    const session = await openSession(vault);
    await addDurationColumn(session);
    await mountDatabase();

    const durationHeader = await waitForSelector<HTMLButtonElement>(
      activeHost!,
      'th[data-col-id="elapsed"] button.db-header',
    );
    await act(async () => durationHeader.click());
    await flushTicks();
    const unit = await waitForSelector<HTMLSelectElement>(
      document.body,
      'select[data-action="prop-duration-unit-select"]',
    );
    await act(async () => {
      unit.value = 'minutes';
      unit.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flushTicks();
    const defaultMode = await waitForSelector<HTMLButtonElement>(
      document.body,
      '[data-action="prop-fill-mode-default"]',
    );
    await act(async () => defaultMode.click());
    await flushTicks();
    const durationDefault = await waitForSelector<HTMLInputElement>(
      document.body,
      'input[data-action="prop-default-value"]',
    );
    await act(async () => {
      durationDefault.focus();
      setInputValue(durationDefault, '1.5166667');
      durationDefault.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks();

    expect(durationDefault.value).toBe('1.51667');
    await act(async () => {
      setInputValue(durationDefault, '91s');
      durationDefault.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks();
    expect(durationDefault.value).toBe('1.51667');
    expect(
      session.getState().pages['db-records']?.database?.properties.find((property) => property.id === 'elapsed')
        ?.defaultValue,
    ).toBe(91);

    await act(async () => {
      unit.value = 'hours';
      unit.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flushTicks();
    expect(durationDefault.value).toBe('0.0252778');
    expect(
      session.getState().pages['db-records']?.database?.properties.find((property) => property.id === 'elapsed')
        ?.defaultValue,
    ).toBe(91);
    await act(async () => {
      durationDefault.focus();
      durationDefault.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }),
      );
    });
    await flushTicks();
    expect(durationDefault.value).toBe('1.51667');
    expect(unit.value).toBe('minutes');
    expect(
      session.getState().pages['db-records']?.database?.properties.find((property) => property.id === 'elapsed')
        ?.defaultValue,
    ).toBe(91);

    await act(async () => {
      setInputValue(durationDefault, 'invalid duration');
      durationDefault.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks();
    expect(durationDefault.value).toBe('invalid duration');
    await act(async () => {
      durationDefault.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }),
      );
    });
    await flushTicks();
    expect(durationDefault.value).toBe('1.51667');

    const configuredDuration = session.getState().pages['db-records']?.database?.properties.find(
      (property) => property.id === 'elapsed',
    );
    expect(configuredDuration).toMatchObject({
      type: 'duration',
      durationUnit: 'minutes',
      fillMode: 'default',
      defaultValue: 91,
    });

    const addRow = await waitForSelector<HTMLButtonElement>(activeHost!, 'button.db-new-row');
    await act(async () => addRow.click());
    for (let attempt = 0; attempt < 20 && rowsOf(session.getState(), 'db-records').length < 1; attempt++) {
      await flushTicks(1);
    }
    const defaultRow = rowsOf(session.getState(), 'db-records').find((row) => row.properties.elapsed === 91);
    expect(defaultRow).toBeDefined();

    const zeroOverride = session.execute({
      type: 'page.create',
      id: 'duration-zero-override',
      parentId: 'db-records',
      now: 20,
      title: 'Explicit zero',
      properties: { elapsed: 0 },
    });
    const emptyOverride = session.execute({
      type: 'page.create',
      id: 'duration-empty-override',
      parentId: 'db-records',
      now: 21,
      title: 'Explicit empty',
      properties: { elapsed: null },
    });
    expect(zeroOverride.ok).toBe(true);
    expect(emptyOverride.ok).toBe(true);
    expect(
      zeroOverride.ok && zeroOverride.value.pages['duration-zero-override']?.properties.elapsed,
    ).toBe(0);
    expect(
      emptyOverride.ok && emptyOverride.value.pages['duration-empty-override']?.properties.elapsed,
    ).toBeNull();
    expect(await session.flush()).toBe(true);

    const files = textFilesOf(vault);
    expect(files['Records.md']).toMatch(/durationUnit:\s*minutes/);
    expect(files['Records.md']).toMatch(/defaultValue:\s*91/);
    expect(Object.values(files).some((text) => /Elapsed:\s*91/i.test(text))).toBe(true);
    expect(Object.values(files).some((text) => /Elapsed:\s*0(?:\s|$)/im.test(text))).toBe(true);

    await act(async () => activeRoot?.unmount());
    activeRoot = null;
    removeActiveHost();
    await session.close();
    activeSession = null;
    const reopened = await openSession(vault);
    const reopenedColumn = reopened.getState().pages['db-records']?.database?.properties.find(
      (property) => property.id === 'elapsed',
    );
    expect(reopenedColumn).toMatchObject({
      durationUnit: 'minutes',
      fillMode: 'default',
      defaultValue: 91,
    });
    const reopenedRows = rowsOf(reopened.getState(), 'db-records');
    const reopenedDefaultRow = reopenedRows.find((row) => row.id === defaultRow?.id);
    const reopenedZeroRow = reopenedRows.find((row) => row.id === 'duration-zero-override');
    const reopenedEmptyRow = reopenedRows.find((row) => row.id === 'duration-empty-override');
    expect(reopenedDefaultRow?.properties.elapsed).toBe(91);
    expect(reopenedZeroRow?.properties.elapsed).toBe(0);
    expect(reopenedEmptyRow?.properties.elapsed).toBeNull();

    await mountDatabase();
    const reopenedDurationHeader = await waitForSelector<HTMLButtonElement>(
      activeHost!,
      'th[data-col-id="elapsed"] button.db-header',
    );
    await act(async () => reopenedDurationHeader.click());
    await flushTicks();
    const reopenedDurationDefault = await waitForSelector<HTMLInputElement>(
      document.body,
      'input[data-action="prop-default-value"]',
    );
    expect(reopenedDurationDefault.value).toBe('1.51667');

    const existingRowIds = new Set(reopenedRows.map((row) => row.id));
    await act(async () => {
      reopenedDurationDefault.focus();
      setInputValue(reopenedDurationDefault, '');
      reopenedDurationDefault.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flushTicks();
    const clearedColumn = reopened.getState().pages['db-records']?.database?.properties.find(
      (property) => property.id === 'elapsed',
    );
    expect(clearedColumn?.fillMode).toBe('default');
    expect(clearedColumn ? Object.hasOwn(clearedColumn, 'defaultValue') : true).toBe(false);

    const addRowAfterClear = await waitForSelector<HTMLButtonElement>(activeHost!, 'button.db-new-row');
    await act(async () => addRowAfterClear.click());
    for (
      let attempt = 0;
      attempt < 20 && rowsOf(reopened.getState(), 'db-records').length <= existingRowIds.size;
      attempt++
    ) {
      await flushTicks(1);
    }
    const clearedDefaultRow = rowsOf(reopened.getState(), 'db-records').find(
      (row) => !existingRowIds.has(row.id),
    );
    expect(clearedDefaultRow).toBeDefined();
    expect(clearedDefaultRow?.properties.elapsed ?? null).toBeNull();
    expect(await reopened.flush()).toBe(true);
    const clearedFiles = textFilesOf(vault);
    expect(clearedFiles['Records.md']).not.toMatch(/defaultValue:\s*\d/);

    await act(async () => activeRoot?.unmount());
    activeRoot = null;
    removeActiveHost();
    await reopened.close();
    activeSession = null;
    const afterClear = await openSession(vault);
    const afterClearColumn = afterClear.getState().pages['db-records']?.database?.properties.find(
      (property) => property.id === 'elapsed',
    );
    expect(afterClearColumn ? Object.hasOwn(afterClearColumn, 'defaultValue') : true).toBe(false);
    const afterClearRows = rowsOf(afterClear.getState(), 'db-records');
    expect(afterClearRows.find((row) => row.id === 'duration-zero-override')?.properties.elapsed).toBe(0);
    expect(afterClearRows.find((row) => row.id === 'duration-empty-override')?.properties.elapsed).toBeNull();
    expect(
      afterClearRows.find((row) => row.id === clearedDefaultRow?.id)?.properties.elapsed ?? null,
    ).toBeNull();
  });

  it('configures numeric start and increment separately from format step and creates unique rows', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const session = await openSession();
    await mountDatabase();

    const scoreHeader = await waitForSelector<HTMLButtonElement>(
      activeHost!,
      'th[data-col-id="score"] button.db-header',
    );
    await act(async () => scoreHeader.click());
    await flushTicks();
    await act(async () => {
      (await waitForSelector<HTMLButtonElement>(document.body, '[data-action="prop-fill-mode-default"]')).click();
    });
    await flushTicks();
    await act(async () => {
      (await waitForSelector<HTMLButtonElement>(document.body, '[data-action="prop-default-source-sequence"]')).click();
    });
    await flushTicks();

    const start = await waitForSelector<HTMLInputElement>(document.body, 'input[data-action="prop-sequence-start"]');
    await act(async () => {
      start.focus();
      setInputValue(start, '10');
      start.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks();
    const increment = await waitForSelector<HTMLInputElement>(
      document.body,
      'input[data-action="prop-sequence-increment"]',
    );
    await act(async () => {
      increment.focus();
      setInputValue(increment, '4');
      increment.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks();
    expect(session.getState().pages['db-records']?.database?.properties.find((property) => property.id === 'score'))
      .toMatchObject({ fillMode: 'default', defaultSequence: { start: 10, increment: 4 }, step: 0.5 });

    for (let i = 0; i < 2; i++) {
      const addRow = await waitForSelector<HTMLButtonElement>(activeHost!, 'button.db-new-row');
      await act(async () => addRow.click());
      for (let attempt = 0; attempt < 20 && rowsOf(session.getState(), 'db-records').length < i + 1; attempt++) {
        await flushTicks(1);
      }
    }
    const values = rowsOf(session.getState(), 'db-records').map((row) => row.properties.score).sort();
    expect(values).toEqual([10, 14]);
    expect(session.getState().pages['db-records']?.database?.properties.find((property) => property.id === 'score')?.sequenceNext)
      .toBe(18);
  });

  it('selects relation defaults by stable ID, distinguishes homonyms, and rejects ambiguous creation until renamed', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const session = await openSession();
    const sourcePage = session.getState().pages['db-records']!;
    const sourceDatabase = sourcePage.database!;
    const relationProperty: PropDef = {
      id: 'related', name: 'Related', type: 'relation', options: [], relation: 'db-targets',
      inversePropertyId: 'back', relationLimit: 'single',
    };
    const sourceWithRelation: DatabaseDef = {
      ...sourceDatabase,
      properties: [...sourceDatabase.properties, relationProperty],
      views: sourceDatabase.views.map((view) => view.type === 'table'
        ? { ...view, columns: [...(view.columns ?? []), 'related'] }
        : view),
    };
    const targetDatabase: DatabaseDef = {
      properties: [{
        id: 'back', name: 'Sources', type: 'relation', options: [], relation: 'db-records', inversePropertyId: 'related',
      }],
      views: [],
    };
    const setup = session.executeAll([
      { type: 'page.create', id: 'db-targets', parentId: null, now: 1, title: 'Targets', kind: 'database', database: targetDatabase },
      { type: 'page.create', id: 'target-a', parentId: 'db-targets', now: 2, title: 'Twin' },
      { type: 'page.create', id: 'target-b', parentId: 'db-targets', now: 3, title: 'Twin' },
      { type: 'database.set', id: 'db-records', now: 4, database: sourceWithRelation },
    ] as Command[]);
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;
    await mountDatabase();

    const header = await waitForSelector<HTMLButtonElement>(activeHost!, 'th[data-col-id="related"] button.db-header');
    await act(async () => header.click());
    await flushTicks();
    await act(async () => {
      (await waitForSelector<HTMLButtonElement>(document.body, '[data-action="prop-fill-mode-default"]')).click();
    });
    await flushTicks();
    await act(async () => {
      (await waitForSelector<HTMLButtonElement>(document.body, '[data-action="prop-default-source-relation"]')).click();
    });
    await flushTicks();
    const picker = await waitForSelector<HTMLSelectElement>(document.body, 'select[data-action="prop-default-relation-rows"]');
    expect(picker.multiple).toBe(false);
    expect([...picker.options].filter((option) => option.value === 'target-a')[0]?.textContent).toContain('target-a');
    expect([...picker.options].filter((option) => option.value === 'target-b')[0]?.textContent).toContain('target-b');
    await act(async () => {
      picker.value = 'target-a';
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flushTicks();
    expect(session.getState().pages['db-records']?.database?.properties.find((property) => property.id === 'related'))
      .toMatchObject({ fillMode: 'default', defaultRelationRowIds: ['target-a'] });

    const ambiguous = session.execute({
      type: 'page.create', id: 'ambiguous-created', parentId: 'db-records', now: 5, title: 'Ambiguous source',
    });
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.ok ? '' : ambiguous.error).toMatch(/not unique/i);
    expect(session.getState().pages['ambiguous-created']).toBeUndefined();

    expect(session.execute({ type: 'page.rename', id: 'target-a', title: 'Unique target', now: 6 }).ok).toBe(true);
    const created = session.execute({
      type: 'page.create', id: 'created-after-rename', parentId: 'db-records', now: 7, title: 'Created after rename',
    });
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.value.pages['created-after-rename']?.properties.related).toEqual(['Unique target']);
      expect(created.value.pages['target-a']?.properties.back).toEqual(['Created after rename']);
    }
  });

  it('aborts the remaining ICS events when the workspace changes during the first row', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vaultA = new RecordedMemoryVault(textFilesOf(makeVault()));
    const sessionA = await openSession(vaultA);
    await addDateSequenceCalendar(sessionA);

    const vaultB = new RecordedMemoryVault({
      'Records.md': vaultA.text('Records.md')!,
      '.morrow/workspace.json': vaultA.text('.morrow/workspace.json')!,
    });
    const sessionB = await openSession(vaultB);
    vaultB.writePaths.length = 0;
    const originalBFiles = vaultB.paths().map((path) => [path, vaultB.text(path)]);

    setSession(sessionA);
    activeSession = sessionA;
    await mountDatabase();

    let switched = false;
    const unsubscribe = sessionA.subscribe(() => {
      if (!switched && rowsOf(sessionA.getState(), 'db-records').length === 1) {
        switched = true;
        setSession(sessionB);
      }
    });
    const pickerClick = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    try {
      const importButton = await waitForSelector<HTMLButtonElement>(
        activeHost!,
        '.db-calendar-files button[title="Add the events in an .ics file as rows"]',
      );
      const pickerTask = new File(
        [
          [
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'BEGIN:VEVENT',
            'UID:first',
            'DTSTART;VALUE=DATE:20261201',
            'SUMMARY:First event',
            'DESCRIPTION:First description',
            'END:VEVENT',
            'BEGIN:VEVENT',
            'UID:second',
            'DTSTART;VALUE=DATE:20261202',
            'SUMMARY:Second event',
            'DESCRIPTION:Second description',
            'END:VEVENT',
            'END:VCALENDAR',
          ].join('\r\n'),
        ],
        'events.ics',
        { type: 'text/calendar' },
      );
      await act(async () => importButton.click());
      const input = await waitForSelector<HTMLInputElement>(document.body, 'input[type="file"]');
      Object.defineProperty(input, 'files', { configurable: true, value: [pickerTask] });
      await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
      await flushTicks(24);

      expect(switched).toBe(true);
      expect(rowsOf(sessionA.getState(), 'db-records').map((row) => row.title)).toEqual(['First event']);
      expect(rowsOf(sessionB.getState(), 'db-records')).toEqual([]);
      expect(vaultB.writePaths).toEqual([]);
      expect(vaultB.paths().map((path) => [path, vaultB.text(path)])).toEqual(originalBFiles);
    } finally {
      unsubscribe();
      pickerClick.mockRestore();
      setSession(sessionA);
      activeSession = sessionA;
      await sessionB.close();
    }
  });

  it('keeps a newer form draft when an earlier create resolves', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const session = await openSession();
    const first = deferred<string | null>();
    const second = deferred<string | null>();
    const requests: Array<{ dbId: string; title: string; id: string | undefined }> = [];
    vi.spyOn(databaseData, 'createRowAsync').mockImplementation(async (dbId, _values, title, requestedId) => {
      requests.push({ dbId, title: title ?? '', id: requestedId });
      return requests.length === 1 ? first.promise : second.promise;
    });

    activeHost = document.createElement('div');
    document.body.appendChild(activeHost);
    activeRoot = createRoot(activeHost);
    await act(async () => {
      activeRoot!.render(
        createElement(FormView, {
          dbId: 'db-records',
          database: session.getState().pages['db-records']!.database!,
          hidden: [],
          editable: true,
        }),
      );
    });
    await flushTicks();

    const titleInput = await waitForSelector<HTMLInputElement>(activeHost, '.db-form input.text-input');
    const submit = await waitForSelector<HTMLButtonElement>(activeHost, '.db-form button[type="submit"]');
    await act(async () => {
      setInputValue(titleInput, 'Draft A');
      submit.click();
    });
    await flushTicks(1);
    await act(async () => {
      setInputValue(titleInput, 'Draft B');
      submit.click();
    });
    await flushTicks(1);

    expect(requests.map(({ dbId, title }) => [dbId, title])).toEqual([
      ['db-records', 'Draft A'],
      ['db-records', 'Draft B'],
    ]);
    expect(requests[0]?.id).toBeTruthy();
    expect(requests[1]?.id).toBeTruthy();
    expect(requests[1]?.id).not.toBe(requests[0]?.id);

    await act(async () => {
      first.resolve('row-a');
      await first.promise;
    });
    await flushTicks(1);
    expect(titleInput.value).toBe('Draft B');

    await act(async () => {
      second.resolve('row-b');
      await second.promise;
    });
    await flushTicks(1);
    expect(titleInput.value).toBe('');
  });
});
