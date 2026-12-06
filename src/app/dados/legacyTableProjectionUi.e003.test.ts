// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { encodePolarisDadosViewMarker } from '../../core/polarisDadosView';
import { MemoryVault } from '../../storage/memoryVault';
import { createPilotDataBackend } from '../../storage/pilotData';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { DatabaseView } from '../components/database/DatabaseView';
import { PageEditor } from '../editor/PageEditor';
import { setPreferences } from '../platform/preferences';
import { clearPropertyHistory, setSession, stepProperties, useWorkspace } from '../workspace';

let sequence = 0;
const newId = () => `e003-table-projection-${++sequence}`;
const cleanups: Array<() => void> = [];

function LiveDatabaseView({ id }: { id: string }) {
  const state = useWorkspace();
  const page = state.pages[id];
  return page ? createElement(DatabaseView, { page, editable: true }) : null;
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

function createProjectionVault(): MemoryVault {
  const linkedView = {
    version: 1 as const,
    viewId: 'linked-projection',
    sourceDatabaseId: 'db-projection',
    title: 'Included inventory',
    columnOrder: ['included', 'amount', 'all-total', 'included-total'],
    filter: null,
    filterGroups: {
      combinator: 'and' as const,
      groups: [
        {
          id: 'included-only',
          combinator: 'and' as const,
          rules: [{ propertyId: 'included', op: 'is_true' as const }],
        },
      ],
    },
  };
  const database = [
    '---',
    'kind: database',
    'polarisDados:',
    '  version: 1',
    '  provider: polaris-dados',
    'database:',
    '  properties:',
    '    - id: included',
    '      name: Included',
    '      type: checkbox',
    '    - id: amount',
    '      name: Amount',
    '      type: number',
    '    - id: all-total',
    '      name: All total',
    '      type: formula',
    "      formula: 'Calculations.Amount.Sum()'",
    '    - id: included-total',
    '      name: Included total',
    '      type: formula',
    "      formula: 'Calculations.Filter(CurrentValue.Included).Amount.Sum()'",
    '  views:',
    '    - id: table',
    '      name: Table',
    '      type: table',
    '      columns: [included, amount, all-total, included-total]',
    '---',
    '# Calculations',
    '',
  ].join('\n');
  const marker = encodePolarisDadosViewMarker(linkedView);
  return new MemoryVault({
    'Calculations.md': database,
    'Calculations/Alpha.md': '---\nIncluded: true\nAmount: 2\n---\nAlpha\n',
    'Calculations/Beta.md': '---\nIncluded: false\nAmount: 3\n---\nBeta\n',
    'Report.md': `# Report\n\n${marker}\n`,
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Calculations.md': { id: 'db-projection', created: 1, order: 0 },
        'Calculations/Alpha.md': { id: 'row-alpha', parent: 'db-projection', created: 2, order: 0 },
        'Calculations/Beta.md': { id: 'row-beta', parent: 'db-projection', created: 3, order: 1 },
        'Report.md': { id: 'report', created: 4, order: 1 },
      },
    }),
  });
}

describe('table projections in the source grid and linked view (#420)', () => {
  afterEach(async () => {
    while (cleanups.length > 0) cleanups.pop()?.();
    setPreferences({ locale: 'en', readingMode: false });
    document.body.innerHTML = '';
    await flushTicks(2);
  });

  it('includes rows hidden by a linked-view filter, recalculates on edit and undo, and reopens without derived writes', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    clearPropertyHistory();
    const vault = createProjectionVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    let session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    let originHost = document.createElement('div');
    let embedHost = document.createElement('div');
    document.body.append(originHost, embedHost);
    let originRoot = createRoot(originHost);
    let embedRoot = createRoot(embedHost);
    cleanups.push(() => {
      act(() => {
        originRoot.unmount();
        embedRoot.unmount();
      });
      originHost.remove();
      embedHost.remove();
    });

    const renderBoth = async (activeSession: WorkspaceSession) => {
      await act(async () => {
        originRoot.render(createElement(LiveDatabaseView, { id: 'db-projection' }));
        embedRoot.render(
          createElement(PageEditor, {
            pageId: 'report',
            doc: activeSession.getState().docs.report!,
            editable: true,
            find: null,
            onExitTop: () => {},
            onDirty: () => {},
          }),
        );
      });
      await flushTicks(12);
    };
    await renderBoth(session);

    const originText = (rowId: string, propertyId: string) =>
      originHost
        .querySelector<HTMLElement>(`tbody tr[data-row-id="${rowId}"] td[data-col-id="${propertyId}"]`)
        ?.textContent?.trim();
    const embedText = (rowId: string, propertyId: string) =>
      embedHost
        .querySelector<HTMLElement>(`tr[data-row-id="${rowId}"] td[data-field="${propertyId}"]`)
        ?.textContent?.trim();

    expect(originText('row-alpha', 'all-total')).toBe('5');
    expect(embedText('row-alpha', 'all-total')).toBe('5');
    expect(originText('row-alpha', 'included-total')).toBe('2');
    expect(embedText('row-alpha', 'included-total')).toBe('2');
    expect(originHost.querySelector('[data-row-id="row-beta"]')).not.toBeNull();
    expect(embedHost.querySelector('[data-row-id="row-beta"]')).toBeNull();

    await act(async () => {
      originHost.querySelector<HTMLButtonElement>('button[aria-label="Amount of Beta"]')!.click();
    });
    await flushTicks();
    const amountInput = await waitForSelector<HTMLInputElement>(originHost, 'input[aria-label="Amount of Beta"]');
    await act(async () => {
      setInputValue(amountInput, '7');
      amountInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks(12);

    expect(originText('row-alpha', 'all-total')).toBe('9');
    expect(embedText('row-alpha', 'all-total')).toBe('9');
    expect(originText('row-alpha', 'included-total')).toBe('2');
    expect(embedText('row-alpha', 'included-total')).toBe('2');

    await act(async () => {
      originHost.querySelector<HTMLInputElement>('input[aria-label="Included of Beta"]')!.click();
    });
    await flushTicks(12);
    expect(originText('row-alpha', 'all-total')).toBe('9');
    expect(embedText('row-alpha', 'all-total')).toBe('9');
    expect(originText('row-alpha', 'included-total')).toBe('9');
    expect(embedText('row-alpha', 'included-total')).toBe('9');

    const editedSnapshot = createPilotDataBackend(session).snapshot('db-projection');
    if (editedSnapshot.status !== 'ready') throw new Error('Expected the edited synthetic snapshot to be ready.');
    expect(editedSnapshot.rows.find((candidate) => candidate.id === 'row-beta')?.properties).toEqual({
      included: true,
      amount: 7,
    });

    expect(stepProperties('undo')).toBe(true);
    await flushTicks(12);
    expect(session.getState().pages['row-beta']!.properties.included).toBe(false);
    expect(originText('row-alpha', 'all-total')).toBe('9');
    expect(embedText('row-alpha', 'all-total')).toBe('9');
    expect(originText('row-alpha', 'included-total')).toBe('2');
    expect(embedText('row-alpha', 'included-total')).toBe('2');

    expect(stepProperties('undo')).toBe(true);
    await flushTicks(12);
    expect(session.getState().pages['row-beta']!.properties.amount).toBe(3);
    expect(originText('row-alpha', 'all-total')).toBe('5');
    expect(embedText('row-alpha', 'all-total')).toBe('5');
    expect(originText('row-alpha', 'included-total')).toBe('2');
    expect(embedText('row-alpha', 'included-total')).toBe('2');
    expect(await session.flush()).toBe(true);
    expect(vault.text('Calculations/Beta.md')).toContain('Amount: 3');
    expect(vault.text('Calculations/Beta.md')).not.toMatch(/^(All total|Included total):/m);

    await act(async () => {
      originRoot.unmount();
      embedRoot.unmount();
    });
    originHost.remove();
    embedHost.remove();
    await session.close();

    const reopened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopened.ok) throw new Error(reopened.error);
    session = reopened.value;
    setSession(session);
    cleanups.push(() => void session.close());
    originHost = document.createElement('div');
    embedHost = document.createElement('div');
    document.body.append(originHost, embedHost);
    originRoot = createRoot(originHost);
    embedRoot = createRoot(embedHost);
    await renderBoth(session);

    expect(originText('row-alpha', 'all-total')).toBe('5');
    expect(embedText('row-alpha', 'all-total')).toBe('5');
    expect(originText('row-alpha', 'included-total')).toBe('2');
    expect(embedText('row-alpha', 'included-total')).toBe('2');
    expect(embedHost.querySelector('[data-row-id="row-beta"]')).toBeNull();
    expect(vault.text('Calculations.md')).toContain("formula: 'Calculations.Amount.Sum()'");
    expect(vault.text('Calculations.md')).toContain("formula: 'Calculations.Filter(CurrentValue.Included).Amount.Sum()'");
  }, 20_000);
});
