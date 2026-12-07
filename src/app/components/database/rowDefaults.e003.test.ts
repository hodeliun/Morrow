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
import { setSession, useWorkspace } from '../../workspace';
import { DatabaseView } from './DatabaseView';
import { FormView } from './FormView';
import * as databaseData from './data';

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

function makeVault(): MemoryVault {
  return new MemoryVault({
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
