// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import fs from 'node:fs';
import path from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { decodePolarisDadosViewMarker, encodePolarisDadosViewMarker } from '../../core/polarisDadosView';
import type { PolarisDadosViewData } from '../../core/polarisDadosView';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { DatabaseView } from '../components/database/DatabaseView';
import { PageEditor } from '../editor/PageEditor';
import { getPreferences, setPreferences } from '../platform/preferences';
import { openPage, parseRoute } from '../router';
import { activeHash } from '../tabs';
import { setSession, useWorkspace } from '../workspace';

function OriginHarness({ dbId, editable }: { dbId: string; editable: boolean }) {
  const state = useWorkspace();
  const page = state.pages[dbId];
  return page ? createElement(DatabaseView, { page, editable }) : null;
}

let seq = 0;
const newId = () => `e003-compact-${++seq}`;
const cleanups: Array<() => void> = [];

async function flushTicks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

async function waitForSelector<T extends Element>(root: ParentNode, selector: string): Promise<T> {
  for (let i = 0; i < 40; i++) {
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
}

function createSampleVault() {
  const dbId = 'db-secret-projects';
  const rowAlphaId = 'row-alpha';
  const rowBetaId = 'row-beta';
  const rowGammaId = 'row-gamma';
  const hostId = 'note-hub';

  const lv1: PolarisDadosViewData = {
    version: 1,
    viewId: 'lv-1',
    sourceDatabaseId: dbId,
    title: 'Sprint Focus',
    columnOrder: ['done', 'notes'],
    filter: { propertyId: 'score', op: 'gte', value: 10 },
  };
  const lv2: PolarisDadosViewData = {
    version: 1,
    viewId: 'lv-2',
    sourceDatabaseId: dbId,
    title: 'Backlog Mirror',
    columnOrder: ['score', 'notes'],
    filter: null,
  };

  const vault = new MemoryVault({
    'Secret Projects.md': `---
kind: database
database:
  properties:
    - id: notes
      name: Notes
      type: text
    - id: done
      name: Done
      type: checkbox
    - id: score
      name: Score
      type: number
  views:
    - id: tbl
      name: Table
      type: table
      columns: [notes, done, score]
---
# Secret Projects
`,
    'Secret Projects/Alpha.md': '---\nNotes: Urgent Launch\nDone: false\nScore: 20\n---\nAlpha body\n',
    'Secret Projects/Beta.md': '---\nNotes: Routine Sync\nDone: true\nScore: 5\n---\nBeta body\n',
    'Secret Projects/Gamma.md': '---\nNotes: Launch Review\nDone: false\nScore: 15\n---\nGamma body\n',
    'Hub.md': `# Hub

![[Secret Projects#Table]]

${encodePolarisDadosViewMarker(lv1)}

${encodePolarisDadosViewMarker(lv2)}
`,
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Secret Projects.md': { id: dbId, created: 1, order: 0 },
        'Secret Projects/Alpha.md': { id: rowAlphaId, parent: dbId, created: 2, order: 0 },
        'Secret Projects/Beta.md': { id: rowBetaId, parent: dbId, created: 3, order: 1 },
        'Secret Projects/Gamma.md': { id: rowGammaId, parent: dbId, created: 4, order: 2 },
        'Hub.md': { id: hostId, created: 5, order: 1 },
      },
    }),
    '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
  });

  return { vault, dbId, hostId, lv1, lv2 };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    cleanup?.();
  }
  setPreferences({ locale: 'en', readingMode: false });
  document.body.innerHTML = '';
  await flushTicks(2);
});

describe('compact toolbar, independent collapsible title, and source privacy (#365 · PAR-003 / PAR-005)', () => {
  it('renames, hides title without exposing source identity, collapses/expands, opens source, and persists across reopen', async () => {
    const { vault, dbId, hostId } = createSampleVault();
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
      originHost.remove();
      noteHost.remove();
    });

    await act(async () => {
      openPage(hostId);
      originRoot.render(createElement(OriginHarness, { dbId, editable: true }));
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

    await waitForSelector(noteHost, '.polaris-dados-linked-provider-root');
    const lvRoots = noteHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root');
    expect(lvRoots).toHaveLength(2);
    const lv1Root = lvRoots[0]!;
    const lv2Root = lvRoots[1]!;

    // 1) Rename LV1 locally via inline title input without changing origin or LV2
    const inlineTitle = await waitForSelector<HTMLInputElement>(
      lv1Root,
      'input[data-action="view-inline-title"]',
    );
    await act(async () => {
      setInputValue(inlineTitle, 'Custom Focus View');
      inlineTitle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks(4);

    expect(lv1Root.querySelector('caption')?.textContent).toBe('Custom Focus View');
    expect(lv2Root.querySelector('caption')?.textContent).toBe('Backlog Mirror');
    expect(session.getState().pages[dbId]!.title).toBe('Secret Projects');
    expect(session.getState().pages[dbId]!.database!.views[0]!.name).toBe('Table');
    // Source database name/id is not exposed in LV1 DOM
    expect(lv1Root.textContent).not.toContain('Secret Projects');
    expect(lv1Root.textContent).not.toContain(dbId);

    // 2) Open Options menu -> click explicit "Open source" (without exposing source name)
    await act(async () => {
      lv1Root.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
    });
    const openSourceBtn = await waitForSelector<HTMLButtonElement>(
      lv1Root,
      'button[data-action="view-open-source"]',
    );
    expect(openSourceBtn.textContent).toBe('Open source');
    expect(openSourceBtn.textContent).not.toContain('Secret Projects');
    await act(async () => {
      openSourceBtn.click();
    });
    expect(parseRoute(activeHash())).toEqual({ name: 'page', id: dbId, find: null, anchor: null });

    // 3) Hide title -> removes visible title, input and caption, and does not leak title or source identity
    const hideTitleCheckbox = lv1Root.querySelector<HTMLInputElement>(
      'input[data-action="view-hide-title"]',
    )!;
    await act(async () => {
      hideTitleCheckbox.click();
    });
    await flushTicks(4);

    expect(lv1Root.querySelector('input[data-action="view-inline-title"]')).toBeNull();
    expect(lv1Root.querySelector('[data-view-title]')).toBeNull();
    expect(lv1Root.querySelector('caption')).toBeNull();
    expect(lv1Root.querySelector('table')?.getAttribute('aria-label')).toBe('Linked view');
    expect(lv1Root.textContent).not.toContain('Custom Focus View');
    expect(lv1Root.textContent).not.toContain('Secret Projects');
    expect(lv1Root.textContent).not.toContain(dbId);
    // LV2 remains independent and visible
    expect(lv2Root.querySelector('caption')?.textContent).toBe('Backlog Mirror');

    // 4) Collapse LV1 via toolbar button -> hides data body while keeping toolbar & Options accessible
    const collapseBtn = lv1Root.querySelector<HTMLButtonElement>(
      'button[data-action="view-collapse-toggle"]',
    )!;
    expect(collapseBtn.getAttribute('aria-expanded')).toBe('true');
    await act(async () => {
      collapseBtn.click();
    });
    await flushTicks(4);

    expect(
      lv1Root.querySelector<HTMLButtonElement>('button[data-action="view-collapse-toggle"]')!.getAttribute(
        'aria-expanded',
      ),
    ).toBe('false');
    expect(lv1Root.querySelector('[data-linked-body]')).toBeNull();
    expect(lv1Root.querySelector('button[data-action="view-settings-toggle"]')).not.toBeNull();

    // 5) Flush, close, and reopen vault -> persisted title, hideTitle, collapsed restored
    expect(await session.flush()).toBe(true);
    const savedHub = vault.text('Hub.md')!;
    const markers = [...savedHub.matchAll(/<!-- morrow:polaris-dados-view:v1:[A-Za-z0-9_-]+ -->/g)];
    expect(markers).toHaveLength(2);
    expect(decodePolarisDadosViewMarker(markers[0]![0])).toMatchObject({
      viewId: 'lv-1',
      title: 'Custom Focus View',
      hideTitle: true,
      collapsed: true,
    });
    expect(decodePolarisDadosViewMarker(markers[1]![0])).toMatchObject({
      viewId: 'lv-2',
      title: 'Backlog Mirror',
    });

    await session.close();
    const reopenedRes = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopenedRes.ok) throw new Error(reopenedRes.error);
    const reopened = reopenedRes.value;
    setSession(reopened);
    cleanups.push(() => void reopened.close());

    const reopenedHost = document.createElement('div');
    document.body.append(reopenedHost);
    const reopenedRoot = createRoot(reopenedHost);
    cleanups.push(() => {
      act(() => reopenedRoot.unmount());
      reopenedHost.remove();
    });

    await act(async () => {
      reopenedRoot.render(
        createElement(PageEditor, {
          pageId: hostId,
          doc: reopened.getState().docs[hostId]!,
          editable: true,
          find: null,
          onExitTop: () => {},
          onDirty: () => {},
        }),
      );
    });
    await waitForSelector(reopenedHost, '.polaris-dados-linked-provider-root');
    const reopenedLv1 = reopenedHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root')[0]!;
    expect(reopenedLv1.querySelector('[data-linked-body]')).toBeNull();
    expect(reopenedLv1.querySelector('input[data-action="view-inline-title"]')).toBeNull();

    // Expand and restore title via Options menu
    await act(async () => {
      reopenedLv1.querySelector<HTMLButtonElement>('button[data-action="view-collapse-toggle"]')!.click();
    });
    await flushTicks(4);
    expect(reopenedLv1.querySelector('[data-linked-body]')).not.toBeNull();

    await act(async () => {
      reopenedLv1.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
    });
    const showTitleAgain = await waitForSelector<HTMLInputElement>(
      reopenedLv1,
      'input[data-action="view-hide-title"]',
    );
    expect(showTitleAgain.checked).toBe(true);
    await act(async () => {
      showTitleAgain.click();
    });
    await flushTicks(4);
    expect(
      reopenedLv1.querySelector<HTMLInputElement>('input[data-action="view-inline-title"]')?.value,
    ).toBe('Custom Focus View');
  });

  it('provides equivalent compact toolbar (quick search, clear filters, layout selector, Options menu) on origin, official embed, and linked view', async () => {
    const { vault, dbId, hostId } = createSampleVault();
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
      originHost.remove();
      noteHost.remove();
    });

    await act(async () => {
      originRoot.render(createElement(OriginHarness, { dbId, editable: true }));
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

    const officialEmbed = await waitForSelector<HTMLElement>(noteHost, '.inline-database');
    await waitForSelector(noteHost, '.polaris-dados-linked-provider-root');
    const lv2Root = noteHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root')[1]!;

    // A) ORIGIN DatabaseView compact toolbar
    const originSearch = originHost.querySelector<HTMLInputElement>('input[aria-label="Search rows"]')!;
    const originLayout = originHost.querySelector<HTMLSelectElement>('select.db-layout-select')!;
    const originOptions = originHost.querySelector<HTMLButtonElement>('button.db-options-button')!;
    expect(originSearch).not.toBeNull();
    expect(originLayout.value).toBe('table');
    expect(originOptions.textContent).toContain('Options');
    // Official named embed also renders the same compact toolbar
    expect(officialEmbed.querySelector('input[aria-label="Search rows"]')).not.toBeNull();
    expect(officialEmbed.querySelector('select.db-layout-select')).not.toBeNull();
    expect(officialEmbed.querySelector('button.db-options-button')).not.toBeNull();

    // Quick search on origin filters immediately and shows Clear filters
    await act(async () => {
      setInputValue(originSearch, 'Urgent');
    });
    expect(originHost.querySelectorAll('.db-table tbody tr')).toHaveLength(1);
    expect(originHost.querySelector('input[aria-label="Notes of Alpha"]')).not.toBeNull();
    expect(originHost.querySelector('input[aria-label="Notes of Beta"]')).toBeNull();
    const originClear = originHost.querySelector<HTMLButtonElement>('.db-filter-state button')!;
    expect(originClear.textContent).toBe('Clear filters');

    // Open Options menu on origin -> check Filter / Sort / Layout / Properties / Automations / Clear filters
    await act(async () => {
      originOptions.click();
    });
    const originMenu = await waitForSelector<HTMLElement>(document.body, '.db-options-menu');
    expect(originMenu.textContent).toContain('Filter');
    expect(originMenu.textContent).toContain('Sort');
    expect(originMenu.textContent).toContain('Layout');
    expect(originMenu.textContent).toContain('Properties');
    expect(originMenu.textContent).toContain('Automations');
    expect(originMenu.textContent).toContain('Clear filters');

    // Click Clear filters inside Options menu
    await act(async () => {
      [...originMenu.querySelectorAll<HTMLButtonElement>('button.db-options-item')]
        .find((btn) => btn.textContent?.includes('Clear filters'))!
        .click();
    });
    expect(originHost.querySelectorAll('.db-table tbody tr')).toHaveLength(3);
    expect(originHost.querySelector('.db-filter-state')).toBeNull();

    // Search again + Enter to persist search, and switch layout to list on origin
    await act(async () => {
      setInputValue(originSearch, 'Launch');
      originSearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await act(async () => {
      originLayout.value = 'list';
      originLayout.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flushTicks(2);
    expect(originHost.querySelector('.db-list')).not.toBeNull();
    expect(originHost.querySelectorAll('.db-list li')).toHaveLength(2);

    // B) LINKED VIEW (LV2) compact toolbar
    const lv2Search = lv2Root.querySelector<HTMLInputElement>('input[data-action="view-quick-search"]')!;
    const lv2Layout = lv2Root.querySelector<HTMLSelectElement>('select[data-action="view-layout"]')!;
    expect(lv2Layout.value).toBe('table');

    // Quick search on LV2 filters rows live without losing input element
    await act(async () => {
      setInputValue(lv2Search, 'Routine');
    });
    expect(lv2Root.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(lv2Root.querySelector('tbody')?.textContent).toContain('Beta');
    const lv2Clear = lv2Root.querySelector<HTMLButtonElement>('button[data-action="view-clear-filters"]')!;
    expect(lv2Clear.textContent).toBe('Clear filters');

    // Clear filters on LV2 restores all 3 rows
    await act(async () => {
      lv2Clear.click();
    });
    await flushTicks(3);
    expect(lv2Root.querySelectorAll('tbody tr')).toHaveLength(3);

    // Persist quick search + switch layout to list and gallery on LV2
    const lv2SearchAfter = lv2Root.querySelector<HTMLInputElement>(
      'input[data-action="view-quick-search"]',
    )!;
    await act(async () => {
      setInputValue(lv2SearchAfter, 'Launch');
      lv2SearchAfter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks(4);
    expect(lv2Root.querySelectorAll('tbody tr')).toHaveLength(2);

    await act(async () => {
      const sel = lv2Root.querySelector<HTMLSelectElement>('select[data-action="view-layout"]')!;
      sel.value = 'list';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flushTicks(4);
    expect(lv2Root.querySelector('.polaris-dados-list')).not.toBeNull();
    expect(lv2Root.querySelectorAll('.polaris-dados-list-item')).toHaveLength(2);

    await act(async () => {
      const sel = lv2Root.querySelector<HTMLSelectElement>('select[data-action="view-layout"]')!;
      sel.value = 'gallery';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flushTicks(4);
    expect(lv2Root.querySelector('.polaris-dados-gallery')).not.toBeNull();
    expect(lv2Root.querySelectorAll('.polaris-dados-card')).toHaveLength(2);

    // Flush, close, and reopen -> verify origin and linked view search & layout persisted
    expect(await session.flush()).toBe(true);
    await session.close();

    const reopenedRes = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopenedRes.ok) throw new Error(reopenedRes.error);
    const reopened = reopenedRes.value;
    cleanups.push(() => void reopened.close());

    expect(reopened.getState().pages[dbId]!.database!.views[0]).toMatchObject({
      type: 'list',
      search: 'Launch',
    });
    const reopenedViews = (reopened.getState().docs[hostId]!.content ?? []).filter(
      (node) => node.type === 'polarisDadosView',
    );
    expect(reopenedViews[1]!.attrs).toMatchObject({
      viewId: 'lv-2',
      layout: 'gallery',
      search: 'Launch',
    });
  });

  it('supports pt/en/es translations, readonly local filtering/collapse, and responsive 125% zoom layout CSS', async () => {
    const { vault, dbId, hostId } = createSampleVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const originHost = document.createElement('div');
    const noteHost = document.createElement('div');
    // Narrow viewport width comparable to 125% zoom on standard panes
    originHost.style.width = '560px';
    noteHost.style.width = '560px';
    document.body.append(originHost, noteHost);
    const originRoot = createRoot(originHost);
    const noteRoot = createRoot(noteHost);
    cleanups.push(() => {
      act(() => {
        originRoot.unmount();
        noteRoot.unmount();
      });
      originHost.remove();
      noteHost.remove();
    });

    await act(async () => {
      originRoot.render(createElement(OriginHarness, { dbId, editable: false }));
      noteRoot.render(
        createElement(PageEditor, {
          pageId: hostId,
          doc: session.getState().docs[hostId]!,
          editable: false,
          find: null,
          onExitTop: () => {},
          onDirty: () => {},
        }),
      );
    });
    await waitForSelector(noteHost, '.polaris-dados-linked-provider-root');

    // Verify translations across pt / es / en
    const expectations = [
      { locale: 'pt' as const, options: 'Opções', search: 'Buscar linhas', openSource: 'Abrir origem' },
      { locale: 'es' as const, options: 'Opciones', search: 'Buscar filas', openSource: 'Abrir origen' },
      { locale: 'en' as const, options: 'Options', search: 'Search rows', openSource: 'Open source' },
    ];
    for (const expected of expectations) {
      await act(async () => {
        setPreferences({ locale: expected.locale });
      });
      await flushTicks(2);
      expect(getPreferences().locale).toBe(expected.locale);
      expect(originHost.querySelector('button.db-options-button')?.textContent).toContain(expected.options);
      expect(originHost.querySelector('input[type="search"]')?.getAttribute('placeholder')).toBe(
        expected.search,
      );
      const lv2 = noteHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root')[1]!;
      expect(lv2.querySelector('button[data-action="view-settings-toggle"]')?.textContent).toContain(
        expected.options,
      );
      expect(lv2.querySelector('input[data-action="view-quick-search"]')?.getAttribute('placeholder')).toBe(
        expected.search,
      );
      await act(async () => {
        lv2.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
      });
      expect(lv2.querySelector('button[data-action="view-open-source"]')?.textContent).toBe(
        expected.openSource,
      );
      // Close panel before next locale cycle
      await act(async () => {
        lv2.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
      });
    }

    // Readonly mode still permits local quick search and collapse without writing to vault
    const beforeHub = vault.text('Hub.md')!;
    const lv2Readonly = noteHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root')[1]!;
    const readonlySearch = lv2Readonly.querySelector<HTMLInputElement>(
      'input[data-action="view-quick-search"]',
    )!;
    await act(async () => {
      setInputValue(readonlySearch, 'Urgent');
    });
    expect(lv2Readonly.querySelectorAll('tbody tr')).toHaveLength(1);

    await act(async () => {
      lv2Readonly.querySelector<HTMLButtonElement>('button[data-action="view-collapse-toggle"]')!.click();
    });
    expect(lv2Readonly.querySelector('[data-linked-body]')).toBeNull();
    expect(vault.text('Hub.md')).toBe(beforeHub);

    // Responsive CSS rules for narrow / 125% zoom layout
    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/app/styles/features.css'), 'utf8');
    expect(css).toContain('.polaris-dados-view-toolbar');
    expect(css).toContain('.polaris-dados-grid-wrap');
    expect(css).toContain('overflow-x: auto');
    expect(css).toContain('@media (max-width: 900px)');
    expect(css).toContain('flex-wrap: wrap');
  });
});
