// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { encodePolarisDadosViewMarker } from '../../core/polarisDadosView';
import type { PolarisDadosViewData } from '../../core/polarisDadosView';
import { findUnrepresentablePageContent } from '../../core/vault/compatibility';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { DatabaseView } from '../components/database/DatabaseView';
import { PageEditor } from '../editor/PageEditor';
import { setPreferences } from '../platform/preferences';
import { setSession, useWorkspace } from '../workspace';

let seq = 0;
const newId = () => `e003-num-${++seq}`;
const cleanups: Array<() => void> = [];

function LiveDatabaseView({ id, editable }: { id: string; editable: boolean }) {
  const state = useWorkspace();
  const page = state.pages[id];
  if (!page) return null;
  return createElement(DatabaseView, { page, editable });
}

async function flushTicks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

async function waitForSelector<T extends Element>(root: ParentNode, selector: string): Promise<T> {
  for (let i = 0; i < 50; i++) {
    const found = root.querySelector<T>(selector);
    if (found) return found;
    await flushTicks(1);
  }
  throw new Error(`Timed out waiting for selector: ${selector}`);
}

function setInputValue(input: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto =
    input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function viewMarker(data: PolarisDadosViewData): string {
  return encodePolarisDadosViewMarker(data);
}

function makeNumericVault() {
  const dbId = 'db-finance';
  const rowAlphaId = 'row-alpha';
  const rowBetaId = 'row-beta';
  const hostId = 'note-report';

  const dbMarkdown = `---
# Preserve unknown database YAML comment
kind: database
customDbKey: keep-finance-meta
database:
  properties:
    - id: price
      name: Price
      type: number
      display: currency
      currency: USD
      precision: 2
      locale: en-US
      negativeStyle: parentheses
      min: 0
      max: 10
      step: 0.002
    - id: brl_total
      name: BRL Total
      type: number
      display: currency
      currency: BRL
      precision: 2
      locale: pt-BR
    - id: eur_val
      name: EUR Value
      type: number
      display: currency
      currency: EUR
      precision: 2
      locale: de-DE
    - id: jpy_val
      name: JPY Value
      type: number
      display: currency
      currency: JPY
      locale: en-US
    - id: rate
      name: Rate
      type: number
      display: percent
      locale: en-US
      min: 0
      max: 1
      step: 0.05
    - id: progress
      name: Progress
      type: number
      display: bar
      min: 10
      max: 50
    - id: rating
      name: Rating
      type: number
      display: scale
      min: 1
      max: 5
      step: 1
    - id: scaled_units
      name: Scaled Price
      type: formula
      formula: 'prop("Price") * 1000'
    - id: rate_pct
      name: Rate Percent
      type: formula
      formula: 'prop("Rate") * 100'
  views:
    - id: tbl
      name: Table
      type: table
    - id: gal
      name: Gallery
      type: gallery
---
# Finance DB
`;

  const rowAlphaMarkdown = `---
# Keep row comment
customRowKey: alpha-keep
anchor: &alphaAnchor
  tag: v1
mirror: *alphaAnchor
Price: 5
BRL Total: -1234.567
EUR Value: 1234.5
JPY Value: 1234.5
Rate: 0.25
Progress: 30
Rating: 4
---
Alpha note.
`;

  const rowBetaMarkdown = `---
Price: 2
BRL Total: 100
EUR Value: 50
JPY Value: 500
Rate: 0.5
Progress: 10
Rating: 2
---
Beta note.
`;

  const linkedView: PolarisDadosViewData = {
    version: 1,
    viewId: 'lv-finance',
    sourceDatabaseId: dbId,
    title: 'Linked Finance',
    columnOrder: [],
    filter: null,
  };

  const hostMarkdown = `---
kind: page
---
# Report

${viewMarker(linkedView)}
`;

  const vault = new MemoryVault({
    'Finance.md': dbMarkdown,
    'Finance/Alpha.md': rowAlphaMarkdown,
    'Finance/Beta.md': rowBetaMarkdown,
    'Report.md': hostMarkdown,
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Finance.md': { id: dbId, created: 1, order: 0 },
        'Finance/Alpha.md': { id: rowAlphaId, parent: dbId, created: 2, order: 0 },
        'Finance/Beta.md': { id: rowBetaId, parent: dbId, created: 3, order: 1 },
        'Report.md': { id: hostId, created: 4, order: 1 },
      },
    }),
  });

  const originalNow = Date.now;
  let clock = 1_700_000_000_000;
  Date.now = () => ++clock;
  cleanups.push(() => {
    Date.now = originalNow;
  });

  return { vault, dbId, rowAlphaId, rowBetaId, hostId };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    cleanup?.();
  }
  document.body.innerHTML = '';
  await flushTicks(2);
});

describe('E003-G61 (#373 · PAR-014, PAR-015): currency, percent, bar, scale and raw number preservation', () => {
  it('renders identical currency, locale, precision, negative parentheses, percent, bar (min..max), and scale across Origin and Linked View', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const { vault, dbId, rowAlphaId, hostId } = makeNumericVault();

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const originHost = document.createElement('div');
    const noteHost = document.createElement('div');
    document.body.append(originHost, noteHost);
    const originRoot = createRoot(originHost);
    const noteRoot = createRoot(noteHost);
    cleanups.push(() => {
      act(() => {
        originRoot.unmount();
        noteRoot.unmount();
      });
    });

    await act(async () => {
      originRoot.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
      noteRoot.render(
        createElement(PageEditor, {
          pageId: hostId,
          doc: session.getState().docs[hostId]!,
          editable: true,
          find: null,
          onExitTop: () => {},
          onDirty: () => {},
        }),
      );
    });
    await flushTicks(12);

    const linkedTable = await waitForSelector<HTMLTableElement>(noteHost, 'table');
    const alphaLinkedRow = linkedTable.querySelector<HTMLTableRowElement>(`tr[data-row-id="${rowAlphaId}"]`)!;

    const originCellText = (label: string) =>
      originHost.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)?.textContent?.trim();
    const linkedCellText = (field: string) =>
      noteHost
        .querySelector<HTMLElement>(`table tr[data-row-id="${rowAlphaId}"] td[data-field="${field}"]`)
        ?.textContent?.trim();

    // USD en-US precision 2
    expect(originCellText('Price of Alpha')).toBe('$5.00');
    expect(linkedCellText('price')).toBe('$5.00');

    // BRL pt-BR negative minus
    const expectedBrl = new Intl.NumberFormat('pt-BR', {
      style: 'currency',
      currency: 'BRL',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(-1234.567);
    expect(originCellText('BRL Total of Alpha')).toBe(expectedBrl);
    expect(linkedCellText('brl_total')).toBe(expectedBrl);

    // EUR de-DE
    const expectedEur = new Intl.NumberFormat('de-DE', {
      style: 'currency',
      currency: 'EUR',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(1234.5);
    expect(originCellText('EUR Value of Alpha')).toBe(expectedEur);
    expect(linkedCellText('eur_val')).toBe(expectedEur);

    // JPY en-US (0 ISO default decimals)
    const expectedJpy = new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'JPY',
    }).format(1234.5);
    expect(originCellText('JPY Value of Alpha')).toBe(expectedJpy);
    expect(linkedCellText('jpy_val')).toBe(expectedJpy);

    // Percent (0.25 -> 25%)
    expect(originCellText('Rate of Alpha')).toBe('25%');
    expect(linkedCellText('rate')).toBe('25%');

    // Progress bar with custom min: 10, max: 50, value: 30 -> 50%
    const originBar = originHost.querySelector<HTMLElement>(
      'button[aria-label="Progress of Alpha"] [role="progressbar"]',
    )!;
    const linkedBar = alphaLinkedRow.querySelector<HTMLElement>(
      'td[data-field="progress"] [role="progressbar"]',
    )!;
    expect(originBar.getAttribute('aria-valuenow')).toBe('50');
    expect(linkedBar.getAttribute('aria-valuenow')).toBe('50');
    expect(originBar.textContent).toBe('50%');
    expect(linkedBar.textContent).toBe('50%');

    // Scale 1..5, value 4 -> ★★★★☆ and 4 / 5
    const originScale = originHost.querySelector<HTMLElement>(
      'button[aria-label="Rating of Alpha"] [role="meter"]',
    )!;
    const linkedScale = alphaLinkedRow.querySelector<HTMLElement>(
      'td[data-field="rating"] [role="meter"]',
    )!;
    expect(originScale.getAttribute('aria-valuenow')).toBe('4');
    expect(linkedScale.getAttribute('aria-valuenow')).toBe('4');
    expect(originScale.textContent).toContain('★★★★☆');
    expect(linkedScale.textContent).toContain('★★★★☆');
    expect(originScale.textContent).toContain('4 / 5');
    expect(linkedScale.textContent).toContain('4 / 5');

    // Also test parentheses negative style on Price (temporarily set negative via direct prop update or test negative value)
    // Remove min on Price via PropertySettings to test negative parentheses display (-1234.567 -> ($1,234.57))
    const priceHeader = [...originHost.querySelectorAll<HTMLButtonElement>('th[data-col-id] button.db-header')].find(
      (btn) => btn.textContent?.includes('Price'),
    )!;
    await act(async () => {
      priceHeader.click();
    });
    await flushTicks();
    const minInput = await waitForSelector<HTMLInputElement>(document.body, 'input[data-action="prop-min"]');
    await act(async () => {
      setInputValue(minInput, '');
      minInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks();
    // Close popover
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flushTicks();

    // Edit Price on Alpha to -1234.567 -> displays ($1,234.57) in both views!
    const priceBtn = originHost.querySelector<HTMLButtonElement>('button[aria-label="Price of Alpha"]')!;
    await act(async () => {
      priceBtn.click();
    });
    await flushTicks();
    const priceEditInput = await waitForSelector<HTMLInputElement>(
      originHost,
      'input[aria-label="Price of Alpha"]',
    );
    await act(async () => {
      setInputValue(priceEditInput, '-1234.567');
      priceEditInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks();

    // Note: -1234.567 is off step 0.002! It should be rejected!
    expect(originHost.querySelector('[role="alert"]')?.textContent).toMatch(/0\.002/);
    expect(session.getState().pages[rowAlphaId]?.properties.price).toBe(5);

    // Now enter -1234.566 (valid step 0.002) -> displays ($1,234.57)!
    await act(async () => {
      setInputValue(priceEditInput, '-1234.566');
      priceEditInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks();
    expect(originCellText('Price of Alpha')).toBe('($1,234.57)');
    expect(linkedCellText('price')).toBe('($1,234.57)');
    expect(session.getState().pages[rowAlphaId]?.properties.price).toBe(-1234.566);
  }, 15_000);

  it('validates min/max/step before rounding, stores raw exact numbers for dependent formulas across Origin & Linked View, and survives reopen', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const { vault, dbId, rowAlphaId, hostId } = makeNumericVault();

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const originHost = document.createElement('div');
    const noteHost = document.createElement('div');
    document.body.append(originHost, noteHost);
    const originRoot = createRoot(originHost);
    const noteRoot = createRoot(noteHost);
    cleanups.push(() => {
      act(() => {
        originRoot.unmount();
        noteRoot.unmount();
      });
    });

    await act(async () => {
      originRoot.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
      noteRoot.render(
        createElement(PageEditor, {
          pageId: hostId,
          doc: session.getState().docs[hostId]!,
          editable: true,
          find: null,
          onExitTop: () => {},
          onDirty: () => {},
        }),
      );
    });
    await flushTicks(12);

    // 1) Origin edit: 9.996 (<= max 10, on step 0.002) -> accepted, displays $10.00, raw 9.996 saved & used in formula
    const priceBtn = originHost.querySelector<HTMLButtonElement>('button[aria-label="Price of Alpha"]')!;
    await act(async () => {
      priceBtn.click();
    });
    await flushTicks();
    const originPriceInput = await waitForSelector<HTMLInputElement>(
      originHost,
      'input[aria-label="Price of Alpha"]',
    );
    await act(async () => {
      setInputValue(originPriceInput, '9.996');
      originPriceInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks(10);

    expect(originHost.querySelector<HTMLButtonElement>('button[aria-label="Price of Alpha"]')?.textContent).toBe(
      '$10.00',
    );
    const linkedTable = await waitForSelector<HTMLTableElement>(noteHost, 'table');
    const alphaLinkedRow = linkedTable.querySelector<HTMLTableRowElement>(`tr[data-row-id="${rowAlphaId}"]`)!;
    expect(alphaLinkedRow.querySelector('td[data-field="price"]')?.textContent?.trim()).toBe('$10.00');
    // Dependent formula prop("Price") * 1000 receives raw 9.996 -> 9996!
    expect(alphaLinkedRow.querySelector('td[data-field="scaled_units"]')?.textContent?.trim()).toBe(
      '9,996',
    );
    expect(session.getState().pages[rowAlphaId]?.properties.price).toBe(9.996);

    // 2) Origin rejection: 10.004 exceeds max 10 -> rejected, previous 9.996 untouched
    await act(async () => {
      originHost.querySelector<HTMLButtonElement>('button[aria-label="Price of Alpha"]')!.click();
    });
    await flushTicks();
    const originPriceInput2 = await waitForSelector<HTMLInputElement>(
      originHost,
      'input[aria-label="Price of Alpha"]',
    );
    expect(originPriceInput2.value).toBe('9.996');
    await act(async () => {
      setInputValue(originPriceInput2, '10.004');
      originPriceInput2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks();
    expect(originHost.querySelector('[role="alert"]')?.textContent).toMatch(/10/);
    expect(session.getState().pages[rowAlphaId]?.properties.price).toBe(9.996);
    await act(async () => {
      originPriceInput2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flushTicks();

    // 3) Linked View rejection: off-step 0.27 on Rate (step 0.05) -> rejected without corrupting 0.25
    const rateEditBtn = alphaLinkedRow.querySelector<HTMLButtonElement>(
      `button[data-action="edit"][data-field="rate"]`,
    )!;
    await act(async () => {
      rateEditBtn.click();
    });
    await flushTicks();
    const linkedRateInput = await waitForSelector<HTMLInputElement>(
      noteHost,
      `input[data-row-id="${rowAlphaId}"][data-field="rate"]`,
    );
    expect(linkedRateInput.value).toBe('0.25');
    await act(async () => {
      setInputValue(linkedRateInput, '0.27');
      noteHost.querySelector<HTMLButtonElement>('button[data-action="save"]')?.click();
    });
    await flushTicks();
    expect(noteHost.querySelector('[role="alert"]')?.textContent).toMatch(/0\.05/);
    expect(session.getState().pages[rowAlphaId]?.properties.rate).toBe(0.25);

    // 4) Linked View valid edit: 0.75 on Rate (step 0.05) -> accepted, displays 75% on both Linked & Origin!
    await act(async () => {
      setInputValue(linkedRateInput, '0.75');
      noteHost.querySelector<HTMLButtonElement>('button[data-action="save"]')?.click();
    });
    await flushTicks(12);
    expect(session.getState().pages[rowAlphaId]?.properties.rate).toBe(0.75);
    expect(originHost.querySelector<HTMLButtonElement>('button[aria-label="Rate of Alpha"]')?.textContent).toBe(
      '75%',
    );
    expect(
      noteHost
        .querySelector<HTMLElement>(`table tr[data-row-id="${rowAlphaId}"] td[data-field="rate_pct"]`)
        ?.textContent?.trim(),
    ).toBe('75');

    // 5) Flush, close, verify disk YAML preserves raw numbers & unknown YAML comments/anchors, then reopen
    await session.flush();
    await session.close();
    const alphaDisk = vault.text('Finance/Alpha.md')!;
    expect(alphaDisk).toContain('Price: 9.996');
    expect(alphaDisk).toContain('Rate: 0.75');
    expect(alphaDisk).toContain('# Keep row comment');
    expect(alphaDisk).toContain('anchor: &alphaAnchor');
    expect(alphaDisk).toContain('customRowKey: alpha-keep');
    expect(findUnrepresentablePageContent(vault.text('Finance.md')!)).toBeNull();

    const reopened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopened.ok) throw new Error(reopened.error);
    const session2 = reopened.value;
    setSession(session2);
    cleanups.push(() => void session2.close());

    expect(session2.getState().pages[rowAlphaId]?.properties.price).toBe(9.996);
    expect(session2.getState().pages[rowAlphaId]?.properties.rate).toBe(0.75);

    const originHost2 = document.createElement('div');
    const noteHost2 = document.createElement('div');
    document.body.append(originHost2, noteHost2);
    const originRoot2 = createRoot(originHost2);
    const noteRoot2 = createRoot(noteHost2);
    cleanups.push(() => {
      act(() => {
        originRoot2.unmount();
        noteRoot2.unmount();
      });
    });

    await act(async () => {
      originRoot2.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
      noteRoot2.render(
        createElement(PageEditor, {
          pageId: hostId,
          doc: session2.getState().docs[hostId]!,
          editable: true,
          find: null,
          onExitTop: () => {},
          onDirty: () => {},
        }),
      );
    });
    await flushTicks(12);

    expect(originHost2.querySelector<HTMLButtonElement>('button[aria-label="Price of Alpha"]')?.textContent).toBe(
      '$10.00',
    );
    expect(originHost2.querySelector<HTMLButtonElement>('button[aria-label="Rate of Alpha"]')?.textContent).toBe(
      '75%',
    );
    const linkedTable2 = await waitForSelector<HTMLTableElement>(noteHost2, 'table');
    const alphaLinkedRow2 = linkedTable2.querySelector<HTMLTableRowElement>(`tr[data-row-id="${rowAlphaId}"]`)!;
    expect(alphaLinkedRow2.querySelector('td[data-field="scaled_units"]')?.textContent?.trim()).toBe(
      '9,996',
    );
    expect(alphaLinkedRow2.querySelector('td[data-field="rate_pct"]')?.textContent?.trim()).toBe('75');
  }, 15_000);

  it('configures format, precision, locale, negativeStyle, min/max/step from PropertySettings, omits defaults in YAML, and enforces #357 guards & i18n', async () => {
    setPreferences({ locale: 'pt', readingMode: false });
    const dbPageId = 'db-metrics';
    const row1Id = 'row-metrics-1';
    const panelId = 'note-panel';
    const vault = new MemoryVault({
      'Metrics.md': `---
kind: database
database:
  properties:
    - id: metric
      name: Métrica
      type: number
  views:
    - id: tbl
      name: Tabela
      type: table
---
# Metrics
`,
      'Metrics/Row 1.md': `---
Métrica: -0.25
---
Row 1.
`,
      'Panel.md': `---
kind: page
---
# Panel

${viewMarker({
  version: 1,
  viewId: 'lv-metrics',
  sourceDatabaseId: dbPageId,
  title: 'Metrics Linked',
  columnOrder: [],
  filter: null,
})}
`,
      '.morrow/workspace.json': JSON.stringify({
        version: 1,
        pages: {
          'Metrics.md': { id: dbPageId, created: 1, order: 0 },
          'Metrics/Row 1.md': { id: row1Id, parent: dbPageId, created: 2, order: 0 },
          'Panel.md': { id: panelId, created: 3, order: 1 },
        },
      }),
    });

    const reopened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopened.ok) throw new Error(reopened.error);
    const session2 = reopened.value;
    setSession(session2);
    cleanups.push(() => void session2.close());

    const originHost = document.createElement('div');
    const noteHost = document.createElement('div');
    document.body.append(originHost, noteHost);
    const originRoot = createRoot(originHost);
    const noteRoot = createRoot(noteHost);
    cleanups.push(() => {
      act(() => {
        originRoot.unmount();
        noteRoot.unmount();
      });
    });

    await act(async () => {
      originRoot.render(createElement(LiveDatabaseView, { id: dbPageId, editable: true }));
      noteRoot.render(
        createElement(PageEditor, {
          pageId: panelId,
          doc: session2.getState().docs[panelId]!,
          editable: true,
          find: null,
          onExitTop: () => {},
          onDirty: () => {},
        }),
      );
    });
    await flushTicks(12);

    // Open PropertySettings for Métrica in pt locale
    const headerBtn = [...originHost.querySelectorAll<HTMLButtonElement>('th[data-col-id] button.db-header')].find(
      (btn) => btn.textContent?.includes('Métrica'),
    )!;
    await act(async () => {
      headerBtn.click();
    });
    await flushTicks();

    // Verify Portuguese labels in PropertySettings
    const radios = [...document.body.querySelectorAll<HTMLButtonElement>('.db-panel [role="radiogroup"][aria-label="Mostrar como"] [role="radio"]')];
    expect(radios.map((r) => r.textContent)).toEqual([
      'Número',
      'Moeda',
      'Percentual',
      'Barra de progresso',
      'Escala',
    ]);

    // Switch to Percentual, precision 1, negativeStyle parentheses, locale pt-BR, min -1, max 1, step 0.05
    await act(async () => {
      radios.find((r) => r.textContent === 'Percentual')!.click();
    });
    await flushTicks();

    const precisionSelect = await waitForSelector<HTMLSelectElement>(
      document.body,
      'select[data-action="prop-precision-select"]',
    );
    const negSelect = await waitForSelector<HTMLSelectElement>(
      document.body,
      'select[data-action="prop-negative-style"]',
    );
    await act(async () => {
      setInputValue(precisionSelect, '1');
      setInputValue(negSelect, 'parentheses');
    });
    await flushTicks();

    const localeBtn = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="prop-locale-select"]',
    );
    await act(async () => {
      localeBtn.click();
    });
    await flushTicks();
    const localeSearch = await waitForSelector<HTMLInputElement>(document.body, '.select-popover .select-search input');
    await act(async () => {
      setInputValue(localeSearch, 'pt-BR');
    });
    await flushTicks();
    const ptBrOpt = [...document.body.querySelectorAll<HTMLButtonElement>('.select-popover [role="option"]')].find(
      (opt) => opt.textContent?.includes('pt-BR'),
    )!;
    await act(async () => {
      ptBrOpt.click();
    });
    await flushTicks();

    // Verify live rendering on Origin & Linked View: -0.25 -> (25,0%)
    const expectedNegPct = `(${new Intl.NumberFormat('pt-BR', {
      style: 'percent',
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }).format(0.25)})`;
    expect(originHost.querySelector<HTMLButtonElement>('button[aria-label="Métrica de Row 1"]')?.textContent).toBe(
      expectedNegPct,
    );
    const linkedTable = await waitForSelector<HTMLTableElement>(noteHost, 'table');
    expect(
      linkedTable
        .querySelector<HTMLElement>(`tr[data-row-id="${row1Id}"] td[data-field="metric"]`)
        ?.textContent?.trim(),
    ).toBe(expectedNegPct);

    // Switch to Barra de progresso without custom max -> defaults omitted in YAML (2.3.0 backwards compatibility)
    await act(async () => {
      [...document.body.querySelectorAll<HTMLButtonElement>('.db-panel [role="radiogroup"][aria-label="Mostrar como"] [role="radio"]')]
        .find((r) => r.textContent === 'Barra de progresso')!
        .click();
    });
    await flushTicks();
    // Reset precision, negativeStyle, locale to defaults
    await act(async () => {
      setInputValue(
        document.body.querySelector<HTMLSelectElement>('select[data-action="prop-precision-select"]')!,
        '',
      );
      setInputValue(
        document.body.querySelector<HTMLSelectElement>('select[data-action="prop-negative-style"]')!,
        'minus',
      );
    });
    await flushTicks();
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[data-action="prop-locale-select"]')!.click();
    });
    await flushTicks();
    await act(async () => {
      [...document.body.querySelectorAll<HTMLButtonElement>('.select-popover button')]
        .find((btn) => btn.textContent?.includes('Usar idioma do aplicativo'))!
        .click();
    });
    await flushTicks();

    await session2.flush();
    const metricsYaml = vault.text('Metrics.md')!;
    expect(metricsYaml).toContain('display: bar');
    expect(metricsYaml).not.toContain('precision:');
    expect(metricsYaml).not.toContain('negativeStyle:');
    expect(metricsYaml).not.toContain('locale:');
    expect(metricsYaml).not.toContain('max: 100');

    // #357 compatibility guard checks
    const invalidPrecisionDb = `---
kind: database
database:
  properties:
    - id: n
      name: N
      type: number
      precision: -1
  views: []
---
`;
    expect(findUnrepresentablePageContent(invalidPrecisionDb)).toMatch(/precision/i);

    const invalidLocaleDb = `---
kind: database
database:
  properties:
    - id: n
      name: N
      type: number
      locale: "bad locale!"
  views: []
---
`;
    expect(findUnrepresentablePageContent(invalidLocaleDb)).toMatch(/locale/i);

    const invalidBoundsDb = `---
kind: database
database:
  properties:
    - id: n
      name: N
      type: number
      min: 20
      max: 10
  views: []
---
`;
    expect(findUnrepresentablePageContent(invalidBoundsDb)).toMatch(/minimum/i);

    const invalidStepDb = `---
kind: database
database:
  properties:
    - id: n
      name: N
      type: number
      step: 0
  views: []
---
`;
    expect(findUnrepresentablePageContent(invalidStepDb)).toMatch(/step/i);

    const invalidNegDb = `---
kind: database
database:
  properties:
    - id: n
      name: N
      type: number
      negativeStyle: red
  views: []
---
`;
    expect(findUnrepresentablePageContent(invalidNegDb)).toMatch(/negative style/i);
  }, 15_000);

  it('enforces constraints on session.patchPilotDataCell, formats formula cells & meter scale identically in cards and linked views, and translates en/es UI', async () => {
    const dbId = 'db-meter';
    const rowId = 'row-meter-1';
    const hostId = 'note-meter-host';
    const vault = new MemoryVault({
      'Meter.md': `---
kind: database
database:
  properties:
    - id: score
      name: Score
      type: number
      display: scale
      min: 0
      max: 10
      step: 0.5
    - id: total_eur
      name: Total EUR
      type: formula
      formula: 'prop("Score") * -10'
      display: currency
      currency: EUR
      locale: en-US
      precision: 2
      negativeStyle: parentheses
  views:
    - id: gal
      name: Gallery
      type: gallery
    - id: tbl
      name: Table
      type: table
---
# Meter
`,
      'Meter/Item.md': `---
Score: 7.5
---
Item body.
`,
      'Host.md': `---
kind: page
---
# Host

${viewMarker({
  version: 1,
  viewId: 'lv-meter',
  sourceDatabaseId: dbId,
  title: 'Meter Linked',
  columnOrder: [],
  filter: null,
})}
`,
      '.morrow/workspace.json': JSON.stringify({
        version: 1,
        pages: {
          'Meter.md': { id: dbId, created: 1, order: 0 },
          'Meter/Item.md': { id: rowId, parent: dbId, created: 2, order: 0 },
          'Host.md': { id: hostId, created: 3, order: 1 },
        },
      }),
    });

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    // Direct session.patchPilotDataCell rejects out-of-range and off-step values without mutating state
    const rev = session.pilotDataRevision(dbId);
    const belowMin = session.patchPilotDataCell({
      databaseId: dbId,
      rowId,
      propertyId: 'score',
      value: -0.5,
      expectedRevision: rev,
    });
    expect(belowMin).toMatchObject({ ok: false, code: 'invalid-value' });

    const offStep = session.patchPilotDataCell({
      databaseId: dbId,
      rowId,
      propertyId: 'score',
      value: 7.25,
      expectedRevision: rev,
    });
    expect(offStep).toMatchObject({ ok: false, code: 'invalid-value' });
    expect(session.getState().pages[rowId]?.properties.score).toBe(7.5);

    // Render Gallery (PropertyDisplay) on Origin + PolarisDadosView on Host in 'en'
    setPreferences({ locale: 'en', readingMode: false });
    const originHost = document.createElement('div');
    const noteHost = document.createElement('div');
    document.body.append(originHost, noteHost);
    const originRoot = createRoot(originHost);
    const noteRoot = createRoot(noteHost);
    cleanups.push(() => {
      act(() => {
        originRoot.unmount();
        noteRoot.unmount();
      });
    });

    await act(async () => {
      originRoot.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
      noteRoot.render(
        createElement(PageEditor, {
          pageId: hostId,
          doc: session.getState().docs[hostId]!,
          editable: true,
          find: null,
          onExitTop: () => {},
          onDirty: () => {},
        }),
      );
    });
    await flushTicks(12);

    // Custom meter scale (0..10, value 7.5 -> track fill 75%, label "7.5 / 10")
    const originMeter = originHost.querySelector<HTMLElement>('[data-display="scale"][role="meter"]')!;
    const linkedMeter = noteHost.querySelector<HTMLElement>('[data-display="scale"][role="meter"]')!;
    expect(originMeter.getAttribute('aria-valuemin')).toBe('0');
    expect(originMeter.getAttribute('aria-valuemax')).toBe('10');
    expect(originMeter.getAttribute('aria-valuenow')).toBe('7.5');
    expect(originMeter.textContent).toBe('7.5 / 10');
    expect(linkedMeter.textContent).toBe('7.5 / 10');
    expect(originMeter.querySelector<HTMLElement>('.prop-scale-fill')?.style.width).toBe('75%');
    expect(linkedMeter.querySelector<HTMLElement>('.prop-scale-fill')?.style.width).toBe('75%');

    // Formula formatted as EUR parentheses in en-US: 7.5 * -10 = -75 -> (€75.00)
    const expectedFormulaEur = '(€75.00)';
    expect(originHost.textContent).toContain(expectedFormulaEur);
    expect(
      noteHost
        .querySelector<HTMLElement>(`table tr[data-row-id="${rowId}"] td[data-field="total_eur"]`)
        ?.textContent?.trim(),
    ).toBe(expectedFormulaEur);

    // Switch to Table tab on Origin and verify PropertySettings translations in 'en' and 'es'
    const tableTab = [...originHost.querySelectorAll<HTMLButtonElement>('.db-tabs [role="tab"]')].find(
      (btn) => btn.textContent?.includes('Table'),
    )!;
    await act(async () => {
      tableTab.click();
    });
    await flushTicks();
    const scoreHeader = [...originHost.querySelectorAll<HTMLButtonElement>('th[data-col-id] button.db-header')].find(
      (btn) => btn.textContent?.includes('Score'),
    )!;
    await act(async () => {
      scoreHeader.click();
    });
    await flushTicks();
    expect([...document.body.querySelectorAll<HTMLButtonElement>('.db-panel [role="radiogroup"][aria-label="Show as"] [role="radio"]')].map((r) => r.textContent)).toEqual([
      'Number',
      'Currency',
      'Percent',
      'Progress bar',
      'Scale',
    ]);

    // Switch locale to 'es' and re-render
    await act(async () => {
      setPreferences({ locale: 'es', readingMode: false });
    });
    await flushTicks();
    expect([...document.body.querySelectorAll<HTMLButtonElement>('.db-panel [role="radiogroup"][aria-label="Mostrar como"] [role="radio"]')].map((r) => r.textContent)).toEqual([
      'Número',
      'Moneda',
      'Porcentaje',
      'Barra de progreso',
      'Escala',
    ]);
  }, 15_000);
});
