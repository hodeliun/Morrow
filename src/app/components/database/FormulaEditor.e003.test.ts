// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { formulaResult, rowsOf } from '../../../core/database';
import { MemoryVault } from '../../../storage/memoryVault';
import { WorkspaceSession } from '../../../storage/session';
import { VaultRepository } from '../../../storage/vaultRepository';
import { setPreferences } from '../../platform/preferences';
import { setSession, useWorkspace } from '../../workspace';
import { DatabaseView } from './DatabaseView';
import { updateDatabase } from './data';
import { applyFormulaSuggestion, isFormulaWithinLimit, MAX_FORMULA_LENGTH } from './FormulaEditor';
import { formulaSuggestions } from './formulaEditorModel';

let sequence = 0;
const newId = () => `formula-editor-${++sequence}`;
let activeSession: WorkspaceSession | null = null;
let activeHost: HTMLDivElement | null = null;
let activeRoot: ReturnType<typeof createRoot> | null = null;
let savedNavigatorLanguage: PropertyDescriptor | undefined;
let navigatorLanguageCaptured = false;

function setNavigatorLanguage(language: string): void {
  if (!navigatorLanguageCaptured) {
    savedNavigatorLanguage = Object.getOwnPropertyDescriptor(navigator, 'language');
    navigatorLanguageCaptured = true;
  }
  Object.defineProperty(navigator, 'language', { configurable: true, value: language });
}

function LiveDatabaseView({ dbId }: { dbId: string }) {
  const state = useWorkspace();
  const page = state.pages[dbId];
  return page ? createElement(DatabaseView, { page, editable: true }) : null;
}

function makeVault(marked: boolean): MemoryVault {
  const marker = marked ? 'polarisDados: { version: 1, provider: polaris-dados }\n' : '';
  const outputMetadata = marked ? '      formulaResultType: percent\n      format:\n        precision: 0\n' : '';
  const tick = String.fromCharCode(96);
  const formula = `thisRow.${tick}Amount Due${tick} / 4`;
  return new MemoryVault({
    'Amounts.md': `---\nkind: database\n${marker}database:\n  properties:\n    - id: amount-due\n      name: Amount Due\n      type: number\n    - id: person\n      name: Person\n      type: relation\n      relation: db-people\n    - id: ratio\n      name: Ratio\n      type: formula\n      formula: '${formula}'\n${outputMetadata}  views:\n    - id: table\n      name: Table\n      type: table\n      columns: [amount-due, ratio]\n      filters: []\n      sorts: []\n      hidden: []\n      groupBy: null\n      dateProp: null\n---\n# Amounts\n`,
    'Amounts/Invoice.md': '---\nAmount Due: 1\nPerson: Robin\n---\nInvoice\n',
    'People.md': '---\nkind: database\ndatabase:\n  properties:\n    - id: person-name\n      name: Name\n      type: text\n  views: []\n---\n# People\n',
    'People/Robin.md': '---\nName: Robin\n---\n',
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Amounts.md': { id: 'db-amounts', created: 1, order: 0 },
        'Amounts/Invoice.md': { id: 'row-invoice', parent: 'db-amounts', created: 2, order: 0 },
        'People.md': { id: 'db-people', created: 3, order: 1 },
        'People/Robin.md': { id: 'row-robin', parent: 'db-people', created: 4, order: 0 },
      },
    }),
  });
}

async function flushTicks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2));
    });
  }
}

async function openSession(vault: MemoryVault): Promise<WorkspaceSession> {
  const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
  if (!opened.ok) throw new Error(opened.error);
  activeSession = opened.value;
  setSession(activeSession);
  return activeSession;
}

async function mountDatabase(): Promise<void> {
  if (!activeSession) throw new Error('A workspace session is required');
  activeHost = document.createElement('div');
  document.body.appendChild(activeHost);
  activeRoot = createRoot(activeHost);
  await act(async () => {
    activeRoot!.render(createElement(LiveDatabaseView, { dbId: 'db-amounts' }));
  });
  await flushTicks();
}

function setTextareaValue(input: HTMLTextAreaElement, value: string, caret = value.length): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.setSelectionRange(caret, caret);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  setter?.call(select, value);
  select.dispatchEvent(new Event('input', { bubbles: true }));
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

async function openFormulaEditor(): Promise<HTMLTextAreaElement> {
  if (!activeHost) throw new Error('The database view is not mounted');
  const header = activeHost.querySelector<HTMLButtonElement>('th[data-col-id="ratio"] button.db-header');
  if (!header) throw new Error('Ratio column header was not rendered');
  await act(async () => header.click());
  const input = document.body.querySelector<HTMLTextAreaElement>('[data-testid="formula-editor-input"]');
  if (!input) throw new Error('Formula editor was not opened');
  return input;
}

function keyDown(element: HTMLElement, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { ...init, key, bubbles: true, cancelable: true });
  element.dispatchEvent(event);
  return event;
}

afterEach(async () => {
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
  if (navigatorLanguageCaptured) {
    if (savedNavigatorLanguage) Object.defineProperty(navigator, 'language', savedNavigatorLanguage);
    else Reflect.deleteProperty(navigator, 'language');
    savedNavigatorLanguage = undefined;
    navigatorLanguageCaptured = false;
  }
  setPreferences({ locale: 'en', readingMode: false });
});

describe('formula editor (#389)', () => {
  it('preserves a stored date result definition while editing its formula', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    setNavigatorLanguage('pt-BR');
    const vault = makeVault(true);
    const session = await openSession(vault);
    expect(
      updateDatabase('db-amounts', (database) => ({
        ...database,
        properties: database.properties.map((property) =>
          property.id === 'ratio'
            ? {
                ...property,
                formula: '"2024-02-29"',
                formulaResultType: 'date',
                format: { locale: 'de-DE', dateStyle: 'long' },
              }
            : property,
        ),
      })),
    ).toBe(true);
    await mountDatabase();
    const input = await openFormulaEditor();
    const outputType = document.body.querySelector<HTMLSelectElement>(
      'select[data-testid="formula-editor-output-type"]',
    );
    expect(outputType?.value).toBe('date');
    expect(outputType?.querySelector<HTMLOptionElement>('option[value="date"]')?.disabled).toBe(true);
    expect(outputType?.querySelector<HTMLOptionElement>('option[value=""]')?.disabled).toBe(true);
    expect(document.body.querySelector('.db-number-grid')).toBeNull();
    expect(document.body.querySelector('.segmented[role="radiogroup"]')).toBeNull();
    expect(document.body.querySelector('[data-action="prop-locale-select"]')).toBeNull();
    const formattedPreview = new Intl.DateTimeFormat('de-DE', {
      dateStyle: 'long',
      timeZone: 'UTC',
    }).format(new Date('2024-02-29T00:00:00Z'));
    expect(document.body.querySelector('[data-testid="formula-editor-preview"]')?.textContent).toContain(
      formattedPreview,
    );

    await act(async () => setSelectValue(outputType!, ''));
    await flushTicks();
    expect(outputType?.value).toBe('date');

    await act(async () => setTextareaValue(input, '"2024-03-01"'));
    await act(async () => document.body.querySelector<HTMLButtonElement>('[data-testid="formula-editor-save"]')?.click());

    const database = session.getState().pages['db-amounts']!.database!;
    const prop = database.properties.find((property) => property.id === 'ratio')!;
    expect(prop).toMatchObject({
      formula: '"2024-03-01"',
      formulaResultType: 'date',
      format: { locale: 'de-DE', dateStyle: 'long' },
    });
    expect(formulaResult(rowsOf(session.getState(), 'db-amounts')[0]!, prop, database)).toEqual({
      value: '2024-03-01',
      error: null,
    });
    await session.flush();
    expect(vault.text('Amounts.md')).toContain('formulaResultType: date');
    expect(vault.text('Amounts.md')).toContain('dateStyle: long');
    expect(vault.text('Amounts/Invoice.md')).not.toContain('Ratio:');

    await act(async () => activeRoot?.unmount());
    activeRoot = null;
    activeHost?.remove();
    activeHost = null;
    await session.close();
    activeSession = null;
    const reopened = await openSession(vault);
    await mountDatabase();
    await openFormulaEditor();
    const reopenedDatabase = reopened.getState().pages['db-amounts']!.database!;
    const reopenedProp = reopenedDatabase.properties.find((property) => property.id === 'ratio')!;
    expect(reopenedProp.id).toBe('ratio');
    expect(reopenedProp).toMatchObject({
      formulaResultType: 'date',
      format: { locale: 'de-DE', dateStyle: 'long' },
    });
    expect(document.body.querySelector('.db-number-grid')).toBeNull();
    expect(document.body.querySelector('[data-testid="formula-editor-preview"]')?.textContent).toContain(
      new Intl.DateTimeFormat('de-DE', { dateStyle: 'long', timeZone: 'UTC' }).format(
        new Date('2024-03-01T00:00:00Z'),
      ),
    );
  });

  it('uses the WebView locale for a date preview when format.locale is absent', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    setNavigatorLanguage('pt-BR');
    await openSession(makeVault(true));
    expect(
      updateDatabase('db-amounts', (database) => ({
        ...database,
        properties: database.properties.map((property) =>
          property.id === 'ratio'
            ? {
                ...property,
                formula: '"2024-02-29"',
                formulaResultType: 'date',
                format: { dateStyle: 'long' },
              }
            : property,
        ),
      })),
    ).toBe(true);
    await mountDatabase();
    await openFormulaEditor();

    const expected = new Intl.DateTimeFormat('pt-BR', {
      dateStyle: 'long',
      timeZone: 'UTC',
    }).format(new Date('2024-02-29T00:00:00Z'));
    expect(document.body.querySelector('[data-testid="formula-editor-preview"]')?.textContent).toContain(
      expected,
    );
  });

  it('keeps a draft until Save, closes a suggestion after accepting it, and persists selected IDs', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeVault(true);
    const originalRowText = vault.text('Amounts/Invoice.md');
    const session = await openSession(vault);
    await mountDatabase();

    const duplicateState = session.getState();
    const duplicateDatabase = duplicateState.pages['db-amounts']!.database!;
    const amount = duplicateDatabase.properties.find((property) => property.id === 'amount-due')!;
    const duplicateProperty = { ...amount, id: 'amount-due-copy' };
    const duplicateSchema = {
      ...duplicateDatabase,
      properties: [...duplicateDatabase.properties, duplicateProperty],
    };
    const duplicateSuggestions = formulaSuggestions(
      'thisRow.Am',
      'thisRow.Am'.length,
      'db-amounts',
      duplicateSchema,
      {
        ...duplicateState,
        pages: {
          ...duplicateState.pages,
          'db-amounts': { ...duplicateState.pages['db-amounts']!, database: duplicateSchema },
        },
      },
      [],
    );
    expect(duplicateSuggestions.map((suggestion) => suggestion.label)).toEqual([
      'Amount Due · amount-due',
      'Amount Due · amount-due-copy',
    ]);
    expect(
      duplicateSuggestions.map(
        (suggestion) =>
          applyFormulaSuggestion('thisRow.Am', [], suggestion).bindings.find((binding) => binding.kind === 'property')
            ?.propertyId,
      ),
    ).toEqual(['amount-due', 'amount-due-copy']);

    let input = await openFormulaEditor();
    const outputType = document.body.querySelector<HTMLSelectElement>('[data-testid="formula-editor-output-type"]');
    expect(outputType?.value).toBe('percent');
    expect([...((outputType as HTMLSelectElement).options)].map((option) => option.value)).toEqual([
      '',
      'number',
      'percent',
      'currency',
      'text',
      'checkbox',
    ]);
    expect(document.body.querySelector('[data-testid="formula-editor-preview"]')?.textContent).toContain('25%');
    const initialDatabase = session.getState().pages['db-amounts']!.database!;
    const initialProp = initialDatabase.properties.find((property) => property.id === 'ratio')!;
    expect(formulaResult(rowsOf(session.getState(), 'db-amounts')[0]!, initialProp, initialDatabase).value).toBe(0.25);
    const databaseBeforeCleanShortcut = session.getState().pages['db-amounts']!.database;
    await act(async () => {
      input.focus();
      expect(keyDown(input, 'Enter', { ctrlKey: true }).defaultPrevented).toBe(true);
    });
    expect(session.getState().pages['db-amounts']!.database).toBe(databaseBeforeCleanShortcut);

    await act(async () => {
      input.focus();
      setTextareaValue(input, 'thisRow.Am');
    });
    let suggestion = document.body.querySelector<HTMLButtonElement>('[data-testid="formula-editor-suggestion"]');
    expect(suggestion?.textContent).toContain('Amount Due');

    await act(async () => {
      expect(keyDown(input, 'Tab').defaultPrevented).toBe(true);
    });
    expect(input.value).toBe('thisRow.`Amount Due`');
    expect(document.body.querySelector('[data-testid="formula-editor-suggestions"]')).toBeNull();
    await act(async () => {
      expect(keyDown(input, 'Tab').defaultPrevented).toBe(false);
    });

    await act(async () => setTextareaValue(input, 'thisRow.`Amount Due` / 5'));
    const saveButton = document.body.querySelector<HTMLButtonElement>('[data-testid="formula-editor-save"]');
    const cancelButton = document.body.querySelector<HTMLButtonElement>('[data-testid="formula-editor-cancel"]');
    expect(saveButton?.disabled).toBe(false);
    expect(session.getState().pages['db-amounts']?.database?.properties.find((property) => property.id === 'ratio')?.formula)
      .toBe('thisRow.`Amount Due` / 4');

    await act(async () => cancelButton?.click());
    expect(input.value).toBe('thisRow.`Amount Due` / 4');
    expect(session.getState().pages['db-amounts']?.database?.properties.find((property) => property.id === 'ratio')?.formula)
      .toBe('thisRow.`Amount Due` / 4');

    await act(async () => setTextareaValue(input, 'thisRow.Am'));
    suggestion = document.body.querySelector<HTMLButtonElement>('[data-testid="formula-editor-suggestion"]');
    expect(suggestion?.textContent).toContain('Amount Due');
    await act(async () => keyDown(input, 'Enter'));
    await act(async () => setTextareaValue(input, 'thisRow.`Amount Due` / 5'));
    expect(document.body.querySelector('[data-testid="formula-editor-preview"]')?.textContent).toContain('20%');

    await act(async () => saveButton?.click());
    await flushTicks(8);
    let savedDatabase = session.getState().pages['db-amounts']!.database!;
    let savedProp = savedDatabase.properties.find((property) => property.id === 'ratio')!;
    expect(savedProp.formula).toBe('thisRow.`Amount Due` / 5');
    expect(savedProp.formulaResultType).toBe('percent');
    expect(savedProp.formulaBindings).toEqual([
      {
        kind: 'property',
        databaseId: 'db-amounts',
        propertyId: 'amount-due',
        start: 8,
        end: 20,
        source: '`Amount Due`',
      },
    ]);
    const row = rowsOf(session.getState(), 'db-amounts')[0]!;
    expect(formulaResult(row, savedProp, savedDatabase)).toEqual({ value: 0.2, error: null });
    expect(document.body.querySelector('[data-testid="formula-editor-preview"]')?.textContent).toContain('20%');

    await act(async () => activeRoot?.unmount());
    activeRoot = null;
    await session.flush();
    expect(vault.text('Amounts/Invoice.md')).toBe(originalRowText);
    await session.close();
    activeSession = null;
    const reopened = await openSession(vault);
    await mountDatabase();
    input = await openFormulaEditor();
    expect(input.value).toBe('thisRow.`Amount Due` / 5');
    savedDatabase = reopened.getState().pages['db-amounts']!.database!;
    savedProp = savedDatabase.properties.find((property) => property.id === 'ratio')!;
    const reopenedBinding = savedProp.formulaBindings?.find((binding) => binding.kind === 'property');
    expect(reopenedBinding?.kind === 'property' ? reopenedBinding.propertyId : null).toBe('amount-due');
    expect(formulaResult(rowsOf(reopened.getState(), 'db-amounts')[0]!, savedProp, savedDatabase).value).toBe(0.2);
  });

  it('offers Auto on an unmarked database and saves prop() by its official name without typed metadata', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeVault(false);
    const originalRowText = vault.text('Amounts/Invoice.md');
    const session = await openSession(vault);
    await mountDatabase();
    const input = await openFormulaEditor();
    expect(document.body.querySelector('[data-testid="formula-editor-output-type"]')?.textContent).toContain('Auto');
    expect(document.body.querySelector('select[data-testid="formula-editor-output-type"]')).toBeNull();

    await act(async () => setTextareaValue(input, 'nope(1)'));
    expect(document.body.querySelector('[data-testid="formula-editor-error"]')?.textContent).toContain('nope');
    expect(document.body.querySelector<HTMLButtonElement>('[data-testid="formula-editor-save"]')?.disabled).toBe(false);
    await act(async () => document.body.querySelector<HTMLButtonElement>('[data-testid="formula-editor-cancel"]')?.click());
    expect(input.value).toBe('thisRow.`Amount Due` / 4');

    await act(async () => {
      input.focus();
      setTextareaValue(input, 'prop("Am")', 'prop("Am'.length);
    });
    const suggestion = document.body.querySelector<HTMLButtonElement>('[data-testid="formula-editor-suggestion"]');
    expect(suggestion?.textContent).toContain('Amount Due');
    expect(suggestion?.getAttribute('data-testid')).toBe('formula-editor-suggestion');
    expect(document.body.querySelectorAll('[data-testid="formula-editor-suggestion"]')).toHaveLength(1);
    await act(async () => keyDown(input, 'Enter'));
    expect(input.value).toBe('prop("Amount Due")');
    await act(async () => document.body.querySelector<HTMLButtonElement>('[data-testid="formula-editor-save"]')?.click());

    const database = session.getState().pages['db-amounts']!.database!;
    const prop = database.properties.find((property) => property.id === 'ratio')!;
    expect(prop.formula).toBe('prop("Amount Due")');
    expect(prop.formulaBindings).toBeUndefined();
    expect(prop.formulaResultType).toBeUndefined();
    expect(session.getState().pages['db-amounts']!.database?.legacyFormulaDialect).toBeUndefined();
    expect(formulaResult(rowsOf(session.getState(), 'db-amounts')[0]!, prop, database)).toEqual({ value: 1, error: null });
    await session.flush();
    expect(vault.text('Amounts/Invoice.md')).toBe(originalRowText);
  });

  it('keeps the local draft and blocks Save when the formula changes externally', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const session = await openSession(makeVault(true));
    await mountDatabase();
    const input = await openFormulaEditor();
    await act(async () => setTextareaValue(input, 'thisRow.Am'));

    await act(async () => {
      expect(
        updateDatabase('db-amounts', (database) => ({
          ...database,
          properties: database.properties.map((property) =>
            property.id === 'ratio' ? { ...property, formula: 'thisRow.`Amount Due` / 2' } : property,
          ),
        })),
      ).toBe(true);
    });

    expect(input.value).toBe('thisRow.Am');
    expect(document.body.querySelector('[data-testid="formula-editor-error"]')?.textContent).toContain(
      'changed elsewhere',
    );
    expect(document.body.querySelector<HTMLButtonElement>('[data-testid="formula-editor-save"]')?.disabled).toBe(true);
    expect(
      session.getState().pages['db-amounts']!.database!.properties.find((property) => property.id === 'ratio')?.formula,
    ).toBe('thisRow.`Amount Due` / 2');
  });

  it('inserts and persists a cross-page control reference by page and control ID', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeVault(true);
    const originalInvoice = vault.text('Amounts/Invoice.md');
    const session = await openSession(vault);
    expect(session.execute({
      type: 'page.control.configure',
      id: 'row-robin',
      now: 5,
      control: { id: 'forecast', name: 'Forecast', type: 'number', value: 0.5, defaultValue: 0.5 },
    }).ok).toBe(true);
    await mountDatabase();

    const input = await openFormulaEditor();
    await act(async () => setTextareaValue(input, ''));
    const picker = document.body.querySelector<HTMLSelectElement>('[data-testid="formula-named-reference-picker"]');
    const choice = [...(picker?.options ?? [])].find(
      (option) => option.textContent?.includes('Robin') && option.textContent.includes('Forecast'),
    );
    expect(choice).toBeDefined();
    await act(async () => setSelectValue(picker!, choice!.value));
    expect(input.value).toBe('Forecast');
    await act(async () => document.body.querySelector<HTMLButtonElement>('[data-testid="formula-editor-save"]')?.click());
    await flushTicks(8);

    let database = session.getState().pages['db-amounts']!.database!;
    let prop = database.properties.find((property) => property.id === 'ratio')!;
    expect(prop.formula).toBe('Forecast');
    expect(prop.formulaBindings).toEqual([
      { start: 0, end: 8, source: 'Forecast', kind: 'control', pageId: 'row-robin', controlId: 'forecast' },
    ]);
    expect(formulaResult(rowsOf(session.getState(), 'db-amounts')[0]!, prop, database)).toEqual({ value: 0.5, error: null });
    await session.flush();
    expect(vault.text('Amounts/Invoice.md')).toBe(originalInvoice);

    await session.close();
    activeSession = null;
    const reopened = await openSession(vault);
    await mountDatabase();
    const reopenedInput = await openFormulaEditor();
    expect(reopened.protectedReasons.has('db-amounts')).toBe(false);
    expect(reopened.unreadable.has('db-amounts')).toBe(false);
    expect(reopenedInput.value).toBe('Forecast');
    database = reopened.getState().pages['db-amounts']!.database!;
    prop = database.properties.find((property) => property.id === 'ratio')!;
    expect(prop.formulaBindings?.[0]).toMatchObject({ kind: 'control', pageId: 'row-robin', controlId: 'forecast' });
    expect(formulaResult(rowsOf(reopened.getState(), 'db-amounts')[0]!, prop, database)).toEqual({ value: 0.5, error: null });
  });

  it('uses UTF-16 length limits for the input contract', () => {
    expect(MAX_FORMULA_LENGTH).toBe(2000);
    expect('😀'.repeat(1000).length).toBe(MAX_FORMULA_LENGTH);
    expect('😀'.repeat(1001).length).toBeGreaterThan(MAX_FORMULA_LENGTH);
    expect(isFormulaWithinLimit('😀'.repeat(1000))).toBe(true);
    expect(isFormulaWithinLimit('😀'.repeat(1001))).toBe(false);
  });
});
