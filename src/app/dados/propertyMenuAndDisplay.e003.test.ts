// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { encodePolarisDadosViewMarker } from '../../core/polarisDadosView';
import type { PolarisDadosViewData } from '../../core/polarisDadosView';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import {
  E003_FORMAT13_DATABASE,
  E003_FORMAT13_DATABASE_PATH,
  E003_FORMAT13_ROW,
  E003_FORMAT13_ROW_PATH,
  E003_PILOT_22_DATABASE,
  E003_PILOT_22_DATABASE_PATH,
  E003_PILOT_22_ROW,
  E003_PILOT_22_ROW_PATH,
} from '../../storage/fixtures/e003-fork-compatibility';
import { DatabaseView } from '../components/database/DatabaseView';
import { duplicateProperty, setDisplayProperty, setTitleLabel } from '../components/database/data';
import { RelationChips } from '../components/database/PropertyValue';
import { PageEditor } from '../editor/PageEditor';
import { setPreferences } from '../platform/preferences';
import { setSession, useWorkspace } from '../workspace';

let seq = 0;
const newId = () => `e003-g61-${++seq}`;
const cleanups: Array<() => void> = [];

function LiveDatabaseView({ id, editable }: { id: string; editable: boolean }) {
  const state = useWorkspace();
  const page = state.pages[id];
  if (!page) return null;
  return createElement(DatabaseView, { page, editable });
}

function LiveRelationChips({ targets }: { targets: string[] }) {
  useWorkspace();
  return createElement(RelationChips, { targets });
}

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

function makeTestVault(extraFiles: Record<string, string> = {}) {
  const dbId = 'db-projects';
  const rowAlphaId = 'row-alpha';
  const rowBetaId = 'row-beta';
  const rowGammaId = 'row-gamma';
  const hostId = 'note-hub';

  const dbMarkdown = `---
# Keep database YAML comment
kind: database
customDbKey: keep-db-yaml
database:
  properties:
    - id: code
      name: Code
      type: text
    - id: stage
      name: Stage
      type: select
      options:
        - id: todo
          name: Todo
          color: gray
        - id: active
          name: Active
          color: blue
    - id: score
      name: Score
      type: number
  views:
    - id: tbl
      name: Table
      type: table
    - id: lst
      name: List
      type: list
    - id: gal
      name: Gallery
      type: gallery
    - id: frm
      name: Form
      type: form
---
# Projects
`;

  const rowAlphaMarkdown = `---
# Keep row YAML comment
okfRowId: okf-alpha
anchor: &rowAnchor
  tag: alpha-tag
mirror: *rowAnchor
Code: PRJ-01
Stage: Active
Score: 30
---
Alpha body.
`;

  const rowBetaMarkdown = `---
Code: PRJ-02
Stage: Todo
Score: 10
---
Beta body.
`;

  const rowGammaMarkdown = `---
Stage: Todo
Score: 20
---
Gamma body.
`;

  const lv1Data: PolarisDadosViewData = {
    version: 1,
    viewId: 'lv-1',
    sourceDatabaseId: dbId,
    title: 'Focused Grid',
    columnOrder: ['stage', 'code'],
    filter: null,
    filterGroups: {
      combinator: 'and',
      groups: [
        {
          id: 'g1',
          combinator: 'and',
          rules: [{ propertyId: 'score', op: 'gte', value: 10 }],
        },
      ],
    },
  };
  const lv2Data: PolarisDadosViewData = {
    version: 1,
    viewId: 'lv-2',
    sourceDatabaseId: dbId,
    title: 'Cards Gallery',
    layout: 'gallery',
    columnOrder: ['code', 'stage'],
    filter: null,
  };

  const hostMarkdown = `---
hostKey: preserve-host
---
# Hub

Reference to [[Alpha]] and [[Gamma]].

${viewMarker(lv1Data)}

${viewMarker(lv2Data)}
`;

  const files: Record<string, string> = {
    'Projects.md': dbMarkdown,
    'Projects/Alpha.md': rowAlphaMarkdown,
    'Projects/Beta.md': rowBetaMarkdown,
    'Projects/Gamma.md': rowGammaMarkdown,
    'Hub.md': hostMarkdown,
    ...extraFiles,
  };

  const registryPages: Record<string, { id: string; parent?: string; created: number; order: number }> = {
    'Projects.md': { id: dbId, created: 1, order: 0 },
    'Projects/Alpha.md': { id: rowAlphaId, parent: dbId, created: 2, order: 0 },
    'Projects/Beta.md': { id: rowBetaId, parent: dbId, created: 3, order: 1 },
    'Projects/Gamma.md': { id: rowGammaId, parent: dbId, created: 4, order: 2 },
    'Hub.md': { id: hostId, created: 5, order: 1 },
  };

  let extraOrder = 10;
  for (const path of Object.keys(extraFiles)) {
    if (!registryPages[path]) {
      registryPages[path] = { id: `extra-${extraOrder}`, created: extraOrder, order: extraOrder };
      extraOrder += 1;
    }
  }

  const vault = new MemoryVault({
    ...files,
    '.morrow/workspace.json': JSON.stringify({ version: 1, pages: registryPages }),
    '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
  });

  return { vault, dbId, rowAlphaId, rowBetaId, rowGammaId, hostId };
}

afterEach(async () => {
  setPreferences({ locale: 'en', readingMode: false });
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    cleanup?.();
  }
  document.body.innerHTML = '';
  await flushTicks(2);
});

describe('E003-G61 (#369 · PAR-009 / PAR-010): property menu, titleLabel, and displayPropertyId', () => {
  it('renames and restores titleLabel, configures and restores displayPropertyId across origin, chips, cards, PageEditor links, and PolarisDadosView while keeping row titles and IDs intact', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const { vault, dbId, rowAlphaId, rowBetaId, rowGammaId, hostId } = makeTestVault();

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const originHost = document.createElement('div');
    const noteHost = document.createElement('div');
    const chipsHost = document.createElement('div');
    document.body.append(originHost, noteHost, chipsHost);

    const originRoot = createRoot(originHost);
    const noteRoot = createRoot(noteHost);
    const chipsRoot = createRoot(chipsHost);
    cleanups.push(() => {
      act(() => {
        originRoot.unmount();
        noteRoot.unmount();
        chipsRoot.unmount();
      });
      originHost.remove();
      noteHost.remove();
      chipsHost.remove();
    });

    await act(async () => {
      originRoot.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
      chipsRoot.render(createElement(LiveRelationChips, { targets: ['Alpha', 'Gamma'] }));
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
    await flushTicks(6);

    const lvRoots = noteHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root');
    expect(lvRoots).toHaveLength(2);
    const lv1Root = lvRoots[0]!;
    const lv2Root = lvRoots[1]!;

    // Default state: Title column is named "Name" and is the active display property
    const titleHeaderBtn = await waitForSelector<HTMLButtonElement>(originHost, 'button.db-title-header');
    expect(titleHeaderBtn.textContent?.trim()).toBe('Name');
    expect(originHost.querySelector('th[data-col-id="title"][data-display-property="true"]')).not.toBeNull();
    expect(lv1Root.querySelector('th[data-col-id="row-title"][data-display-property="true"]')).not.toBeNull();

    // 1. Open Title column menu -> test conflict rejection against existing property "Stage", then rename to "Projeto"
    await act(async () => {
      titleHeaderBtn.click();
    });
    const titleInput = await waitForSelector<HTMLInputElement>(
      document.body,
      'input[data-action="db-title-label-input"]',
    );
    await act(async () => {
      setInputValue(titleInput, 'Stage');
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[data-action="db-title-label-save"]')!.click();
    });
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('Another column');

    await act(async () => {
      setInputValue(titleInput, 'Projeto');
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[data-action="db-title-label-save"]')!.click();
    });
    await flushTicks(4);

    // Title header updated on origin & linked view without mutating row titles or IDs or linked view columnOrder
    expect(originHost.querySelector('button.db-title-header')?.textContent?.trim()).toBe('Projeto');
    expect(
      lv1Root.querySelector<HTMLButtonElement>('button[data-column-key="row-title"]')?.textContent?.trim(),
    ).toBe('Projeto');
    expect(
      [...lv1Root.querySelectorAll<HTMLElement>('thead th')].map((th) => th.dataset.colId),
    ).toEqual(['row-title', 'stage', 'code', 'score']);
    expect(session.getState().pages[rowAlphaId]!.title).toBe('Alpha');
    expect(session.getState().pages[rowAlphaId]!.id).toBe(rowAlphaId);

    // FormView also displays "Projeto"
    const formTab = [...originHost.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (btn) => btn.textContent?.includes('Form'),
    )!;
    await act(async () => {
      formTab.click();
    });
    expect(originHost.querySelector('.db-form-label')?.textContent).toContain('Projeto');

    // Switch back to Table view
    const tableTab = [...originHost.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (btn) => btn.textContent?.includes('Table'),
    )!;
    await act(async () => {
      tableTab.click();
    });

    // 2. Configure displayPropertyId = 'code' from Code column menu
    const codeHeaderBtn = [...originHost.querySelectorAll<HTMLButtonElement>('button.db-header')].find(
      (btn) => btn.textContent?.trim() === 'Code',
    )!;
    await act(async () => {
      codeHeaderBtn.click();
    });
    const setDisplayBtn = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="col-set-display-property"]',
    );
    await act(async () => {
      setDisplayBtn.click();
    });
    await flushTicks(4);

    // Indicator moved to Code on both origin and LV1
    expect(originHost.querySelector('th[data-col-id="code"][data-display-property="true"]')).not.toBeNull();
    expect(originHost.querySelector('th[data-col-id="title"][data-display-property="true"]')).toBeNull();
    expect(lv1Root.querySelector('th[data-col-id="code"][data-display-property="true"]')).not.toBeNull();

    // Chips, PageEditor [[Alpha]] link, LV2 gallery cards, and origin ListView reflect PRJ-01 (and fallback Gamma)
    expect(chipsHost.textContent).toContain('PRJ-01');
    expect(chipsHost.textContent).toContain('Gamma');
    const alphaPageLink = noteHost.querySelector<HTMLAnchorElement>(`a.page-link[data-page-id="${rowAlphaId}"]`)!;
    expect(alphaPageLink.textContent).toBe('PRJ-01');
    const lv2Titles = [...lv2Root.querySelectorAll('.polaris-dados-record-title')].map((el) => el.textContent);
    expect(lv2Titles).toEqual(['PRJ-01', 'PRJ-02', 'Gamma']);

    const listTab = [...originHost.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (btn) => btn.textContent?.includes('List'),
    )!;
    await act(async () => {
      listTab.click();
    });
    expect([...originHost.querySelectorAll('.link-row-title')].map((el) => el.textContent)).toEqual([
      'PRJ-01',
      'PRJ-02',
      'Gamma',
    ]);

    // 3. Flush, close, and reopen vault -> verify persistence, unknown YAML, and unchanged row titles/IDs
    expect(await session.flush()).toBe(true);
    const savedDbText = vault.text('Projects.md')!;
    expect(savedDbText).toContain('titleLabel: Projeto');
    expect(savedDbText).toContain('displayPropertyId: code');
    expect(savedDbText).toContain('# Keep database YAML comment');
    expect(savedDbText).toContain('customDbKey: keep-db-yaml');

    await session.close();
    const reopenedRes = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopenedRes.ok) throw new Error(reopenedRes.error);
    const reopened = reopenedRes.value;
    setSession(reopened);
    cleanups.push(() => void reopened.close());

    expect(reopened.getState().pages[dbId]!.database!.titleLabel).toBe('Projeto');
    expect(reopened.getState().pages[dbId]!.database!.displayPropertyId).toBe('code');
    expect(reopened.getState().pages[rowAlphaId]!.title).toBe('Alpha');
    expect(reopened.getState().pages[rowAlphaId]!.id).toBe(rowAlphaId);
    expect(reopened.getState().pages[rowBetaId]!.title).toBe('Beta');
    expect(reopened.getState().pages[rowGammaId]!.title).toBe('Gamma');

    // 4. Restore displayPropertyId and titleLabel back to defaults -> YAML omits both fields
    const reopenedHost = document.createElement('div');
    document.body.append(reopenedHost);
    const reopenedRoot = createRoot(reopenedHost);
    cleanups.push(() => {
      act(() => reopenedRoot.unmount());
      reopenedHost.remove();
    });
    await act(async () => {
      reopenedRoot.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
    });
    const reopenedTableTab = [...reopenedHost.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (btn) => btn.textContent?.includes('Table'),
    )!;
    await act(async () => {
      reopenedTableTab.click();
    });

    const reopenedTitleBtn = await waitForSelector<HTMLButtonElement>(reopenedHost, 'button.db-title-header');
    await act(async () => {
      reopenedTitleBtn.click();
    });
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('button[data-action="db-display-property-restore"]')!
        .click();
      document.body
        .querySelector<HTMLButtonElement>('button[data-action="db-title-label-restore"]')!
        .click();
    });
    await flushTicks(3);
    expect(await reopened.flush()).toBe(true);

    const restoredDbText = vault.text('Projects.md')!;
    expect(restoredDbText).not.toContain('titleLabel');
    expect(restoredDbText).not.toContain('displayPropertyId');
    expect(reopenedHost.querySelector('button.db-title-header')?.textContent?.trim()).toBe('Name');
    expect(reopenedHost.querySelector('th[data-col-id="title"][data-display-property="true"]')).not.toBeNull();
  });

  it('inserts columns left/right, duplicates with and without values, sorts, and filters from the origin column menu with consistent linked view updates', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const { vault, dbId, rowAlphaId, rowBetaId, rowGammaId, hostId } = makeTestVault();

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
    await flushTicks(6);

    const lv1Root = noteHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root')[0]!;

    // 1. Insert column LEFT of Score -> Priority (number)
    const scoreHeaderBtn = [...originHost.querySelectorAll<HTMLButtonElement>('button.db-header')].find(
      (btn) => btn.textContent?.trim() === 'Score',
    )!;
    await act(async () => {
      scoreHeaderBtn.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[data-action="col-insert-left"]')!.click();
    });
    const insertName = await waitForSelector<HTMLInputElement>(
      document.body,
      'input[data-action="col-insert-name"]',
    );
    const insertType = document.body.querySelector<HTMLSelectElement>('select[data-action="col-insert-type"]')!;
    await act(async () => {
      setInputValue(insertName, 'Priority');
      setInputValue(insertType, 'number');
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[data-action="col-insert-submit"]')!.click();
    });
    await flushTicks(4);

    expect(
      [...originHost.querySelectorAll<HTMLElement>('thead th[data-col-id]')].map((th) => th.dataset.colId),
    ).toHaveLength(5);
    const propNamesAfterLeft = session.getState().pages[dbId]!.database!.properties.map((p) => p.name);
    expect(propNamesAfterLeft).toEqual(['Code', 'Stage', 'Priority', 'Score']);
    // Linked view keeps its configured priority order first and exposes new Priority column without corruption
    expect(
      [...lv1Root.querySelectorAll<HTMLButtonElement>('button[data-action="col-header-menu"]')].map((b) =>
        b.textContent?.trim(),
      ),
    ).toEqual(['Row title', 'Stage', 'Code', 'Priority', 'Score']);

    // 2. Insert column RIGHT of Stage -> Notes (text)
    const stageHeaderBtn = [...originHost.querySelectorAll<HTMLButtonElement>('button.db-header')].find(
      (btn) => btn.textContent?.trim() === 'Stage',
    )!;
    await act(async () => {
      stageHeaderBtn.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[data-action="col-insert-right"]')!.click();
    });
    const insertNotesName = await waitForSelector<HTMLInputElement>(
      document.body,
      'input[data-action="col-insert-name"]',
    );
    await act(async () => {
      setInputValue(insertNotesName, 'Notes');
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[data-action="col-insert-submit"]')!.click();
    });
    await flushTicks(3);
    expect(session.getState().pages[dbId]!.database!.properties.map((p) => p.name)).toEqual([
      'Code',
      'Stage',
      'Notes',
      'Priority',
      'Score',
    ]);

    // 3. Duplicate Code WITH values
    const codeHeaderBtn = [...originHost.querySelectorAll<HTMLButtonElement>('button.db-header')].find(
      (btn) => btn.textContent?.trim() === 'Code',
    )!;
    await act(async () => {
      codeHeaderBtn.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[data-action="col-duplicate-values"]')!.click();
    });
    await flushTicks(4);

    const codeCopyProp = session
      .getState()
      .pages[dbId]!.database!.properties.find((p) => p.name === 'Code (copy)')!;
    expect(codeCopyProp).toBeDefined();
    expect(session.getState().pages[rowAlphaId]!.properties[codeCopyProp.id]).toBe('PRJ-01');
    expect(session.getState().pages[rowBetaId]!.properties[codeCopyProp.id]).toBe('PRJ-02');
    expect(session.getState().pages[rowGammaId]!.properties[codeCopyProp.id]).toBeUndefined();
    expect(
      lv1Root.querySelector<HTMLElement>(`tr[data-row-id="${rowAlphaId}"] td[data-field="${codeCopyProp.id}"]`)
        ?.textContent,
    ).toContain('PRJ-01');

    // 4. Duplicate Score WITHOUT values (structure only)
    const scoreBtn2 = [...originHost.querySelectorAll<HTMLButtonElement>('button.db-header')].find(
      (btn) => btn.textContent?.trim() === 'Score',
    )!;
    await act(async () => {
      scoreBtn2.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[data-action="col-duplicate-empty"]')!.click();
    });
    await flushTicks(4);

    const scoreCopyProp = session
      .getState()
      .pages[dbId]!.database!.properties.find((p) => p.name === 'Score (copy)')!;
    expect(scoreCopyProp).toBeDefined();
    expect(scoreCopyProp.type).toBe('number');
    expect(session.getState().pages[rowAlphaId]!.properties[scoreCopyProp.id]).toBeUndefined();
    expect(session.getState().pages[rowBetaId]!.properties[scoreCopyProp.id]).toBeUndefined();

    // 5. Sort descending by Score directly from column menu
    const scoreBtn3 = [...originHost.querySelectorAll<HTMLButtonElement>('button.db-header')].find(
      (btn) => btn.textContent?.trim() === 'Score',
    )!;
    await act(async () => {
      scoreBtn3.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[data-action="col-sort-desc"]')!.click();
    });
    await flushTicks(3);
    expect(
      [...originHost.querySelectorAll<HTMLTableRowElement>('tbody tr')].map((tr) => tr.dataset.rowId),
    ).toEqual([rowAlphaId, rowGammaId, rowBetaId]);

    // 6. Filter by Code directly from column menu
    const codeBtn2 = [...originHost.querySelectorAll<HTMLButtonElement>('button.db-header')].find(
      (btn) => btn.textContent?.trim() === 'Code',
    )!;
    await act(async () => {
      codeBtn2.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[data-action="col-filter"]')!.click();
    });
    const filterValueInput = await waitForSelector<HTMLInputElement>(
      document.body,
      'input[data-action="col-filter-value"]',
    );
    await act(async () => {
      setInputValue(filterValueInput, 'PRJ-02');
    });
    await flushTicks(3);
    expect(
      [...originHost.querySelectorAll<HTMLTableRowElement>('tbody tr')].map((tr) => tr.dataset.rowId),
    ).toEqual([rowBetaId]);

    // Clear column filter -> all 3 rows return
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[data-action="col-filter-clear"]')!.click();
    });
    await flushTicks(3);
    expect(originHost.querySelectorAll('tbody tr')).toHaveLength(3);

    // Flush and verify unknown row YAML (comments, anchors, okfRowId) preserved alongside new duplicated property
    expect(await session.flush()).toBe(true);
    const alphaSaved = vault.text('Projects/Alpha.md')!;
    expect(alphaSaved).toContain('# Keep row YAML comment');
    expect(alphaSaved).toContain('okfRowId: okf-alpha');
    expect(alphaSaved).toContain('mirror: *rowAnchor');
    expect(alphaSaved).toContain('Code (copy): PRJ-01');
  });

  it('enforces #357 safe refusal on protected database/row, locks readonly mode, and translates menu controls in pt/en/es', async () => {
    // 1) Protected database & protected row refusal
    const protectedRowMd = `---
Code: PROT-99
---
<span data-morrow-control="legacy">keep</span>
`;
    const { vault, dbId } = makeTestVault({
      [E003_PILOT_22_DATABASE_PATH]: E003_PILOT_22_DATABASE,
      [E003_PILOT_22_ROW_PATH]: E003_PILOT_22_ROW,
      [E003_FORMAT13_DATABASE_PATH]: E003_FORMAT13_DATABASE,
      [E003_FORMAT13_ROW_PATH]: E003_FORMAT13_ROW,
      'Projects/ProtectedRow.md': protectedRowMd,
    });
    const beforePilot = vault.text(E003_PILOT_22_DATABASE_PATH)!;
    const beforeFormat13 = vault.text(E003_FORMAT13_DATABASE_PATH)!;
    const beforeProtectedRow = vault.text('Projects/ProtectedRow.md')!;

    // Place ProtectedRow under Projects db in workspace registry
    const reg = JSON.parse(vault.text('.morrow/workspace.json')!) as {
      version: number;
      pages: Record<string, { id: string; parent?: string; created: number; order: number }>;
    };
    reg.pages['Projects/ProtectedRow.md'] = {
      id: 'row-protected',
      parent: dbId,
      created: 99,
      order: 99,
    };
    vault.files.set('.morrow/workspace.json', JSON.stringify(reg));

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const pilotDbId = Object.keys(session.getState().pages).find(
      (id) => session.pathOf(id) === E003_PILOT_22_DATABASE_PATH,
    )!;
    const format13DbId = Object.keys(session.getState().pages).find(
      (id) => session.pathOf(id) === E003_FORMAT13_DATABASE_PATH,
    )!;

    expect(session.unreadable.has(pilotDbId)).toBe(true);
    expect(session.unreadable.has(format13DbId)).toBe(true);
    expect(session.unreadable.has('row-protected')).toBe(true);

    // Mutating titleLabel / displayPropertyId on #357 protected databases must fail synchronously without disk writes
    expect(setTitleLabel(pilotDbId, 'Blocked')).toBe(false);
    expect(setDisplayProperty(format13DbId, 'name')).toBe(false);

    // Duplicating Code WITH values on Projects (which has a #357 protected row carrying Code) refuses atomically
    const dbPropsBefore = structuredClone(session.getState().pages[dbId]!.database!.properties);
    expect(duplicateProperty(dbId, 'code', true, '(copy)')).toBeNull();
    expect(session.getState().pages[dbId]!.database!.properties).toEqual(dbPropsBefore);

    expect(await session.flush()).toBe(true);
    expect(vault.text(E003_PILOT_22_DATABASE_PATH)).toBe(beforePilot);
    expect(vault.text(E003_FORMAT13_DATABASE_PATH)).toBe(beforeFormat13);
    expect(vault.text('Projects/ProtectedRow.md')).toBe(beforeProtectedRow);

    // 2) Readonly mode locks column header buttons
    const roHost = document.createElement('div');
    document.body.append(roHost);
    const roRoot = createRoot(roHost);
    cleanups.push(() => {
      act(() => roRoot.unmount());
      roHost.remove();
    });
    await act(async () => {
      roRoot.render(createElement(LiveDatabaseView, { id: dbId, editable: false }));
    });
    const headers = [...roHost.querySelectorAll<HTMLButtonElement>('button.db-header')];
    expect(headers.length).toBeGreaterThan(0);
    expect(headers.every((btn) => btn.disabled)).toBe(true);

    // 3) Localized labels in pt, en, es
    const cases = [
      {
        locale: 'pt' as const,
        rename: 'Renomear coluna de título',
        insertLeft: 'Inserir à esquerda',
        dupValues: 'Duplicar com valores',
      },
      {
        locale: 'en' as const,
        rename: 'Rename title column',
        insertLeft: 'Insert left',
        dupValues: 'Duplicate with values',
      },
      {
        locale: 'es' as const,
        rename: 'Renombrar columna de título',
        insertLeft: 'Insertar a la izquierda',
        dupValues: 'Duplicar con valores',
      },
    ];

    const i18nHost = document.createElement('div');
    document.body.append(i18nHost);
    const i18nRoot = createRoot(i18nHost);
    cleanups.push(() => {
      act(() => i18nRoot.unmount());
      i18nHost.remove();
    });

    for (const item of cases) {
      await act(async () => {
        setPreferences({ locale: item.locale, readingMode: false });
        i18nRoot.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
      });
      await flushTicks(2);

      await act(async () => {
        i18nHost.querySelector<HTMLButtonElement>('button.db-title-header')!.click();
      });
      expect(document.body.querySelector(`[aria-label="${item.rename}"]`)).not.toBeNull();
      expect(document.body.querySelector('button[data-action="col-insert-left"]')?.textContent).toContain(
        item.insertLeft,
      );

      const propBtn = [...i18nHost.querySelectorAll<HTMLButtonElement>('button.db-header:not(.db-title-header)')][0]!;
      await act(async () => {
        propBtn.click();
      });
      expect(
        document.body.querySelector('button[data-action="col-duplicate-values"]')?.textContent,
      ).toContain(item.dupValues);
    }
  });

  it('formats linkedRowDisplayLabel in PolarisDadosView gallery/list for labeled contacts and formatted numbers (#369/#372/#373)', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const dbId = 'db-fmt';
    const rowId = 'row-fmt';
    const hostId = 'host-fmt';

    const dbMarkdown = `---
kind: database
database:
  displayPropertyId: contact
  properties:
    - id: contact
      name: Contact
      type: email
    - id: price
      name: Price
      type: number
      currency: USD
      precision: 2
  views:
    - id: tbl
      name: Table
      type: table
---
# Contacts & Pricing
`;
    const rowMarkdown = `---
Contact: "[Suporte](suporte@example.org)"
Price: 9.996
---
Row body.
`;
    const lvGallery: PolarisDadosViewData = {
      version: 1,
      viewId: 'lv-gal',
      sourceDatabaseId: dbId,
      title: 'Gallery View',
      layout: 'gallery',
      columnOrder: ['contact', 'price'],
      filter: null,
    };
    const lvList: PolarisDadosViewData = {
      version: 1,
      viewId: 'lv-lst',
      sourceDatabaseId: dbId,
      title: 'List View',
      layout: 'list',
      columnOrder: ['contact', 'price'],
      filter: null,
    };
    const hostMarkdown = `# Host\n\n${viewMarker(lvGallery)}\n\n${viewMarker(lvList)}\n`;

    const vault = new MemoryVault({
      'Catalog.md': dbMarkdown,
      'Catalog/Item One.md': rowMarkdown,
      'Host.md': hostMarkdown,
      '.morrow/workspace.json': JSON.stringify({
        version: 1,
        pages: {
          'Catalog.md': { id: dbId, created: 1, order: 0 },
          'Catalog/Item One.md': { id: rowId, parent: dbId, created: 2, order: 0 },
          'Host.md': { id: hostId, created: 3, order: 1 },
        },
      }),
      '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
    });

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const noteHost = document.createElement('div');
    document.body.append(noteHost);
    const noteRoot = createRoot(noteHost);
    cleanups.push(() => {
      act(() => noteRoot.unmount());
      noteHost.remove();
    });

    await act(async () => {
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
    await flushTicks(6);

    const lvRoots = noteHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root');
    expect(lvRoots).toHaveLength(2);
    expect(lvRoots[0]!.querySelector('.polaris-dados-record-title')?.textContent).toBe('Suporte');
    expect(lvRoots[1]!.querySelector('.polaris-dados-record-title')?.textContent).toBe('Suporte');

    // Switch displayPropertyId to formatted currency/precision number -> "$10.00"
    await act(async () => {
      expect(setDisplayProperty(dbId, 'price')).toBe(true);
    });
    await flushTicks(4);

    expect(lvRoots[0]!.querySelector('.polaris-dados-record-title')?.textContent).toBe('$10.00');
    expect(lvRoots[1]!.querySelector('.polaris-dados-record-title')?.textContent).toBe('$10.00');
  });
});
