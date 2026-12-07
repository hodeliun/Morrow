// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { encodePolarisDadosViewMarker } from '../../core/polarisDadosView';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { DatabaseView } from '../components/database/DatabaseView';
import { PageEditor } from '../editor/PageEditor';
import { setPreferences } from '../platform/preferences';
import { setSession, useWorkspace } from '../workspace';

let sequence = 0;
const newId = () => `e003-calculated-scalar-${++sequence}`;
let activeSession: WorkspaceSession | null = null;
let originHost: HTMLDivElement | null = null;
let embedHost: HTMLDivElement | null = null;
let originRoot: ReturnType<typeof createRoot> | null = null;
let embedRoot: ReturnType<typeof createRoot> | null = null;

function LiveDatabaseView({ id }: { id: string }) {
  const state = useWorkspace();
  const page = state.pages[id];
  return page ? createElement(DatabaseView, { page, editable: true }) : null;
}

function makeVault(): MemoryVault {
  const marker = encodePolarisDadosViewMarker({
    version: 1,
    viewId: 'linked-calculated-scalars',
    sourceDatabaseId: 'db-calculated',
    title: 'Calculated values',
    columnOrder: [
      'source',
      'total',
      'total-sum',
      'filtered-sum',
      'included',
      'choice',
      'choice-label',
      'manual-choice',
      'null-choice',
      'invalid-choice',
      'fault',
      'rich-fault',
      'loop',
    ],
    filter: null,
  });
  return new MemoryVault({
    'Calculations.md': `---
kind: database
polarisDados: { version: 1, provider: polaris-dados }
database:
  properties:
    - id: source
      name: Source
      type: number
    - id: total
      name: Total
      type: number
      fillMode: calculated
      formula: 'thisRow.Source * 2'
    - id: total-sum
      name: Total Sum
      type: number
      fillMode: calculated
      formula: 'Calculations.Total.Sum()'
    - id: filtered-sum
      name: Filtered Sum
      type: number
      fillMode: calculated
      formula: 'Calculations.Filter(CurrentValue.Included).Total.Sum()'
    - id: included
      name: Included
      type: checkbox
    - id: choice
      name: Choice
      type: select
      fillMode: calculated
      formula: '"option-a"'
      options:
        - { id: option-a, name: Alpha Choice, color: green }
        - { id: option-b, name: option-a, color: blue }
    - id: choice-label
      name: Choice Label
      type: select
      fillMode: calculated
      formula: '"Alpha Choice"'
      options:
        - { id: option-a, name: Alpha Choice, color: green }
        - { id: option-b, name: option-a, color: blue }
    - id: manual-choice
      name: Manual Choice
      type: select
      fillMode: manual
      options:
        - { id: option-a, name: Alpha Choice, color: green }
        - { id: option-b, name: option-a, color: blue }
    - id: null-choice
      name: Null Choice
      type: select
      fillMode: calculated
      formula: 'null'
      options:
        - { id: option-a, name: Alpha Choice, color: green }
    - id: invalid-choice
      name: Invalid Choice
      type: select
      fillMode: calculated
      formula: '"Unknown"'
      options:
        - { id: option-a, name: Alpha Choice, color: green }
    - id: fault
      name: Fault
      type: number
      fillMode: calculated
      formula: '1 / 0'
    - id: rich-fault
      name: Rich Fault
      type: richText
      fillMode: calculated
      formula: '1 / 0'
    - id: loop
      name: Loop
      type: number
      fillMode: calculated
      formula: 'Calculations.Loop.Sum()'
  views:
    - id: table
      name: Table
      type: table
      columns: [source, total, total-sum, filtered-sum, included, choice, choice-label, manual-choice, null-choice, invalid-choice, fault, rich-fault, loop]
---
# Calculations
`,
    'Calculations/Alpha.md':
      '---\nSource: 3\nTotal: 123\nTotal Sum: 900\nFiltered Sum: 901\nIncluded: true\nChoice: option-b\nChoice Label: option-b\nManual Choice: Alpha Choice\nNull Choice: Alpha Choice\nInvalid Choice: Alpha Choice\nFault: 77\nRich Fault: manual rich\nLoop: 777\n---\nAlpha\n',
    'Report.md': `# Report\n\n${marker}\n`,
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Calculations.md': { id: 'db-calculated', created: 1, order: 0 },
        'Calculations/Alpha.md': { id: 'row-alpha', parent: 'db-calculated', created: 2, order: 0 },
        'Report.md': { id: 'report', created: 3, order: 1 },
      },
    }),
  });
}

async function flushTicks(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

async function waitForSelector<T extends Element>(root: ParentNode, selector: string): Promise<T> {
  for (let index = 0; index < 50; index++) {
    const found = root.querySelector<T>(selector);
    if (found) return found;
    await flushTicks(1);
  }
  throw new Error(`Timed out waiting for selector: ${selector}`);
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function setTextareaValue(input: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.setSelectionRange(value.length, value.length);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

async function openSession(vault: MemoryVault): Promise<WorkspaceSession> {
  const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
  if (!opened.ok) throw new Error(opened.error);
  activeSession = opened.value;
  setSession(activeSession);
  return activeSession;
}

async function renderBoth(session: WorkspaceSession): Promise<void> {
  originHost = document.createElement('div');
  embedHost = document.createElement('div');
  document.body.append(originHost, embedHost);
  originRoot = createRoot(originHost);
  embedRoot = createRoot(embedHost);
  await act(async () => {
    originRoot!.render(createElement(LiveDatabaseView, { id: 'db-calculated' }));
    embedRoot!.render(
      createElement(PageEditor, {
        pageId: 'report',
        doc: session.getState().docs.report!,
        editable: true,
        find: null,
        onExitTop: () => {},
        onDirty: () => {},
      }),
    );
  });
  await flushTicks(12);
}

async function clearRenderedViews(): Promise<void> {
  if (originRoot || embedRoot) {
    await act(async () => {
      originRoot?.unmount();
      embedRoot?.unmount();
    });
  }
  originRoot = null;
  embedRoot = null;
  originHost?.remove();
  embedHost?.remove();
  originHost = null;
  embedHost = null;
}

function originCell(propertyId: string): HTMLElement | null {
  return (
    originHost?.querySelector<HTMLElement>(
      `tbody tr[data-row-id="row-alpha"] td[data-col-id="${propertyId}"]`,
    ) ?? null
  );
}

function embedCell(propertyId: string): HTMLElement | null {
  return (
    embedHost?.querySelector<HTMLElement>(`tr[data-row-id="row-alpha"] td[data-field="${propertyId}"]`) ??
    null
  );
}

afterEach(async () => {
  await clearRenderedViews();
  if (activeSession) {
    await activeSession.close();
    activeSession = null;
  }
  setPreferences({ locale: 'en', readingMode: false });
  document.body.innerHTML = '';
});

describe('calculated scalar column mode (#423)', () => {
  it('reopens legacy calculated YAML, recalculates in source and linked view, shows diagnostics, and keeps the manual value', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeVault();
    let session = await openSession(vault);

    const initialTotal = session
      .getState()
      .pages['db-calculated']!.database!.properties.find((property) => property.id === 'total')!;
    expect(initialTotal).toMatchObject({
      type: 'number',
      fillMode: 'calculated',
      formula: 'thisRow.Source * 2',
    });
    expect(session.getState().pages['row-alpha']!.properties).toMatchObject({
      source: 3,
      total: 123,
      fault: 77,
    });

    await renderBoth(session);
    expect(originCell('total')?.textContent?.trim()).toBe('6');
    expect(embedCell('total')?.textContent?.trim()).toBe('6');
    expect(originCell('total-sum')?.textContent?.trim()).toBe('6');
    expect(embedCell('total-sum')?.textContent?.trim()).toBe('6');
    expect(originCell('filtered-sum')?.textContent?.trim()).toBe('6');
    expect(embedCell('filtered-sum')?.textContent?.trim()).toBe('6');
    expect(originCell('choice')?.textContent?.trim()).toBe('Alpha Choice');
    expect(embedCell('choice')?.textContent?.trim()).toBe('Alpha Choice');
    expect(originCell('fault')?.querySelector<HTMLElement>('.formula-error')?.title).toContain(
      'Division by zero',
    );
    expect(embedCell('fault')?.querySelector('details code')?.textContent).toContain('Division by zero');
    expect(originCell('rich-fault')?.querySelector<HTMLElement>('.formula-error')?.title).toContain(
      'Division by zero',
    );
    expect(embedCell('rich-fault')?.querySelector('details code')?.textContent).toContain(
      'Division by zero',
    );
    expect(originCell('loop')?.querySelector<HTMLElement>('.formula-error')?.title).toContain('cycle');
    expect(embedCell('loop')?.querySelector('details code')?.textContent?.toLowerCase()).toContain('cycle');

    const totalHeader = await waitForSelector<HTMLButtonElement>(
      originHost!,
      'th[data-col-id="total"] button.db-header',
    );
    await act(async () => totalHeader.click());
    const formula = await waitForSelector<HTMLTextAreaElement>(
      document.body,
      '[data-testid="formula-editor-input"]',
    );
    await act(async () => setTextareaValue(formula, 'thisRow.Source * 3'));
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-testid="formula-editor-save"]')!.click();
    });
    await flushTicks(12);
    expect(originCell('total')?.textContent?.trim()).toBe('9');
    expect(embedCell('total')?.textContent?.trim()).toBe('9');
    expect(originCell('total-sum')?.textContent?.trim()).toBe('9');
    expect(embedCell('total-sum')?.textContent?.trim()).toBe('9');
    expect(originCell('filtered-sum')?.textContent?.trim()).toBe('9');
    expect(embedCell('filtered-sum')?.textContent?.trim()).toBe('9');
    expect(session.getState().pages['row-alpha']!.properties.total).toBe(123);

    const sourceButton = await waitForSelector<HTMLButtonElement>(
      originHost!,
      'button[aria-label="Source of Alpha"]',
    );
    await act(async () => sourceButton.click());
    const sourceInput = await waitForSelector<HTMLInputElement>(
      originHost!,
      'input[aria-label="Source of Alpha"]',
    );
    await act(async () => {
      setInputValue(sourceInput, '4');
      sourceInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks(12);

    expect(session.getState().pages['row-alpha']!.properties.source).toBe(4);
    expect(session.getState().pages['row-alpha']!.properties.total).toBe(123);
    expect(originCell('total')?.textContent?.trim()).toBe('12');
    expect(embedCell('total')?.textContent?.trim()).toBe('12');
    expect(originCell('total-sum')?.textContent?.trim()).toBe('12');
    expect(embedCell('total-sum')?.textContent?.trim()).toBe('12');
    expect(originCell('filtered-sum')?.textContent?.trim()).toBe('12');
    expect(embedCell('filtered-sum')?.textContent?.trim()).toBe('12');
    expect(originCell('fault')?.querySelector<HTMLElement>('.formula-error')?.title).toContain(
      'Division by zero',
    );
    expect(embedCell('fault')?.querySelector('details code')?.textContent).toContain('Division by zero');

    const write = session.execute({
      type: 'page.setProperties',
      id: 'row-alpha',
      values: { total: 999 },
      now: 10,
    });
    expect(write.ok).toBe(false);
    expect(session.getState().pages['row-alpha']!.properties.total).toBe(123);

    expect(await session.flush()).toBe(true);
    expect(vault.text('Calculations.md')).toContain('formula: thisRow.Source * 3');
    expect(vault.text('Calculations/Alpha.md')).toContain('Total: 123');
    expect(vault.text('Calculations/Alpha.md')).toContain('Total Sum: 900');
    expect(vault.text('Calculations/Alpha.md')).toContain('Filtered Sum: 901');
    expect(vault.text('Calculations/Alpha.md')).toContain('Choice: option-b');
    expect(vault.text('Calculations/Alpha.md')).toContain('Rich Fault: manual rich');
    expect(vault.text('Calculations/Alpha.md')).toContain('Loop: 777');
    expect(vault.text('Calculations/Alpha.md')).toContain('Fault: 77');
    expect(vault.text('Calculations/Alpha.md')).not.toMatch(/^Total: 12$/m);

    await clearRenderedViews();
    await session.close();
    activeSession = null;
    session = await openSession(vault);
    const reopenedTotal = session
      .getState()
      .pages['db-calculated']!.database!.properties.find((property) => property.id === 'total')!;
    expect(reopenedTotal).toMatchObject({
      type: 'number',
      fillMode: 'calculated',
      formula: 'thisRow.Source * 3',
    });
    expect(session.getState().pages['row-alpha']!.properties).toMatchObject({
      source: 4,
      total: 123,
      fault: 77,
    });
    await renderBoth(session);
    expect(originCell('total')?.textContent?.trim()).toBe('12');
    expect(embedCell('total')?.textContent?.trim()).toBe('12');

    const fields = session.execute({
      type: 'page.setFields',
      id: 'row-alpha',
      properties: { source: 4 },
      now: 11,
    });
    expect(fields.ok).toBe(true);
    expect(session.getState().pages['row-alpha']!.properties).toMatchObject({
      source: 4,
      total: 123,
      fault: 77,
    });

    const reopenedHeader = await waitForSelector<HTMLButtonElement>(
      originHost!,
      'th[data-col-id="total"] button.db-header',
    );
    await act(async () => reopenedHeader.click());
    const manualMode = await waitForSelector<HTMLButtonElement>(
      document.body,
      '[data-action="prop-fill-mode-manual"]',
    );
    await act(async () => manualMode.click());
    await flushTicks(4);
    expect(originCell('total')?.textContent).toContain('123');
    expect(session.getState().pages['row-alpha']!.properties.total).toBe(123);

    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-action="prop-fill-mode-calculated"]')!.click();
    });
    await flushTicks(8);
    expect(originCell('total')?.textContent?.trim()).toBe('12');
    expect(embedCell('total')?.textContent?.trim()).toBe('12');
    expect(session.getState().pages['row-alpha']!.properties.total).toBe(123);

    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-action="prop-fill-mode-manual"]')!.click();
    });
    await flushTicks(8);
    expect(originCell('total')?.textContent).toContain('123');
    expect(session.getState().pages['row-alpha']!.properties.total).toBe(123);
  });

  it('keeps an explicit property-ID binding after renaming its scalar dependency and reopening', async () => {
    const vault = makeVault();
    let session = await openSession(vault);
    const schema = session.getState().pages['db-calculated']!.database!;
    const updated = session.execute({
      type: 'database.set',
      id: 'db-calculated',
      now: 40,
      database: {
        ...schema,
        properties: schema.properties.map((property) =>
          property.id === 'total'
            ? {
                ...property,
                formulaBindings: [
                  {
                    kind: 'property',
                    databaseId: 'db-calculated',
                    propertyId: 'source',
                    start: 8,
                    end: 14,
                    source: 'Source',
                  },
                ],
              }
            : property.id === 'source'
              ? { ...property, name: 'Renamed' }
              : property,
        ),
      },
    });

    expect(updated.ok).toBe(true);
    expect(await session.flush()).toBe(true);
    await session.close();
    activeSession = null;
    session = await openSession(vault);
    const total = session
      .getState()
      .pages['db-calculated']!.database!.properties.find((property) => property.id === 'total')!;
    expect(total.formulaBindings?.[0]).toMatchObject({ kind: 'property', propertyId: 'source' });
    await renderBoth(session);
    expect(originCell('total')?.textContent?.trim()).toBe('6');
    expect(embedCell('total')?.textContent?.trim()).toBe('6');
  });

  it('resolves calculated select IDs and unique labels once, matching manual select labels across both surfaces', async () => {
    const vault = makeVault();
    const session = await openSession(vault);
    const setManualChoice = session.execute({
      type: 'page.setProperties',
      id: 'row-alpha',
      now: 10,
      values: { 'manual-choice': 'option-b' },
    });
    expect(setManualChoice.ok).toBe(true);
    await renderBoth(session);

    expect({
      choice: [originCell('choice')?.textContent?.trim(), embedCell('choice')?.textContent?.trim()],
      choiceLabel: [originCell('choice-label')?.textContent?.trim(), embedCell('choice-label')?.textContent?.trim()],
      manualChoice: [originCell('manual-choice')?.textContent?.trim(), embedCell('manual-choice')?.textContent?.trim()],
    }).toEqual({
      choice: ['Alpha Choice', 'Alpha Choice'],
      choiceLabel: ['Alpha Choice', 'Alpha Choice'],
      manualChoice: ['option-a', 'option-a'],
    });
    expect(session.getState().pages['row-alpha']!.properties['manual-choice']).toBe('option-b');
  });

  it('treats a calculated select null as blank in the source, linked view, and clipboard', async () => {
    const vault = makeVault();
    const originalRow = vault.text('Calculations/Alpha.md');
    const session = await openSession(vault);
    const parkedValue = session.getState().pages['row-alpha']!.properties['null-choice'];
    await renderBoth(session);

    expect(originCell('null-choice')?.querySelector('.formula-error')).toBeNull();
    expect(originCell('null-choice')?.textContent?.trim()).toBe('');
    expect(embedCell('null-choice')?.querySelector('details')).toBeNull();
    expect(embedCell('null-choice')?.querySelector('[data-value-kind="null"]')).not.toBeNull();

    const copied = new Map<string, string>();
    const nativeCopy = new Event('copy', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(nativeCopy, 'clipboardData', {
      value: { setData: (type: string, value: string) => copied.set(type, value) },
    });
    await act(async () => originCell('null-choice')?.focus());
    await flushTicks(2);
    await act(async () => originCell('null-choice')?.dispatchEvent(nativeCopy));

    expect(nativeCopy.defaultPrevented).toBe(true);
    expect(copied.get('text/plain')).toBe('');
    expect(session.getState().pages['row-alpha']!.properties['null-choice']).toBe(parkedValue);
    expect(vault.text('Calculations/Alpha.md')).toBe(originalRow);
  });

  it('keeps invalid calculated select diagnostics consistent across both surfaces', async () => {
    const vault = makeVault();
    const session = await openSession(vault);
    await renderBoth(session);

    const sourceDiagnostic = originCell('invalid-choice')?.querySelector<HTMLElement>('.formula-error')?.title;
    expect(sourceDiagnostic).toContain('must return a valid select option ID or unique label');
    expect(embedCell('invalid-choice')?.querySelector('details code')?.textContent).toBe(sourceDiagnostic);
    expect(session.getState().pages['row-alpha']!.properties['invalid-choice']).toBeDefined();
  });

  it('refuses to rewrite calculated formula YAML with an unknown tag', async () => {
    const vault = makeVault();
    const before = vault
      .text('Calculations.md')!
      .replace("formula: 'thisRow.Source * 2'", "formula: !future 'thisRow.Source * 2'");
    await vault.apply([{ op: 'write', path: 'Calculations.md', text: before }]);
    const session = await openSession(vault);
    const schema = session.getState().pages['db-calculated']!.database!;
    const update = session.execute({
      type: 'database.set',
      id: 'db-calculated',
      now: 10,
      database: { ...schema, properties: [] },
    });

    expect(update.ok).toBe(false);
    expect(await session.flush()).toBe(true);
    expect(vault.text('Calculations.md')).toBe(before);
  });
});
