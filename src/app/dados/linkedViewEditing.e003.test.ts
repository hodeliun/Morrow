// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { encodePolarisDadosViewMarker, decodePolarisDadosViewMarker } from '../../core/polarisDadosView';
import type { PolarisDadosViewData } from '../../core/polarisDadosView';
import { splitFrontmatter } from '../../core/vault/frontmatter';
import { findUnrepresentablePageContent } from '../../core/vault/compatibility';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import {
  E003_PILOT_22_DATABASE,
  E003_PILOT_22_DATABASE_PATH,
  E003_PILOT_22_ROW,
  E003_PILOT_22_ROW_PATH,
} from '../../storage/fixtures/e003-fork-compatibility';
import { DatabaseView } from '../components/database/DatabaseView';
import { setFocusedEditor, undoRedo } from '../editor/commits';
import { PageEditor } from '../editor/PageEditor';
import { listPlugins } from '../plugins';
import { openBuiltinLinkedViewPicker } from './builtinDados';
import { createLinkedViewApi } from '../plugins/linkedViewApi';
import { getDatabaseProvider } from '../plugins/providerRegistry';
import { openPage } from '../router';
import { setSession } from '../workspace';

let seq = 0;
const newId = () => `e003-lv-${++seq}`;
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

function setReactInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function viewMarker(data: PolarisDadosViewData): string {
  return encodePolarisDadosViewMarker(data);
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    cleanup?.();
  }
  document.body.innerHTML = '';
  await flushTicks(2);
});

describe('integrated linked database views and shared row editing (#361)', () => {
  it('edits the same row (text + checkbox) on origin and linked view 1, reflects live in linked view 2 and official named embed, coexists with Timeline & Form, and persists across reopen with 0 duplicate rows', async () => {
    const dbId = 'db-projects';
    const rowAlphaId = 'row-alpha';
    const rowBetaId = 'row-beta';
    const hostId = 'note-dashboard';

    const dbMarkdown = `---
kind: database
customDbTag: # preserve unknown YAML comment
  okf-projects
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
    - id: start
      name: Start
      type: date
    - id: end
      name: End
      type: date
  views:
    - id: tbl
      name: Table
      type: table
      columns: [notes, done, score, start, end]
    - id: tl
      name: Timeline
      type: timeline
      dateProp: start
      endProp: end
    - id: frm
      name: Form
      type: form
---
# Projects
`;

    const rowAlphaMarkdown = `---
# Keep row metadata comment
okfId: okf-row-1
anchor: &rowEvidence
  tag: alpha-keep
mirror: *rowEvidence
Notes: Initial note
Done: false
Score: 20
Start: 2026-12-01
End: 2026-12-05
---
Row Alpha body.
`;

    const rowBetaMarkdown = `---
Notes: Low score row
Done: false
Score: 5
Start: 2026-12-02
End: 2026-12-04
---
Row Beta body.
`;

    const lv1Data: PolarisDadosViewData = {
      version: 1,
      viewId: 'lv-1',
      sourceDatabaseId: dbId,
      title: 'High Score Focus',
      columnOrder: ['done', 'notes'],
      filter: { propertyId: 'score', op: 'gte', value: 10 },
    };
    const lv2Data: PolarisDadosViewData = {
      version: 1,
      viewId: 'lv-2',
      sourceDatabaseId: dbId,
      title: 'All Scores Overview',
      columnOrder: ['score', 'done', 'notes'],
      filter: null,
    };

    const hostMarkdown = `---
morrowNoteStyle:
  font: serif
  fontSize: 18
  lineHeight: 1.7
  blockSpacing: 12
  width: wide
hostCustomKey: keep-host-yaml
---
# Workspace Hub

Official named view embed:

![[Projects#Table]]

${viewMarker(lv1Data)}

${viewMarker(lv2Data)}
`;

    const vault = new MemoryVault({
      'Projects.md': dbMarkdown,
      'Projects/Alpha.md': rowAlphaMarkdown,
      'Projects/Beta.md': rowBetaMarkdown,
      'Workspace Hub.md': hostMarkdown,
      '.morrow/workspace.json': JSON.stringify({
        version: 1,
        pages: {
          'Projects.md': { id: dbId, created: 1, order: 0 },
          'Projects/Alpha.md': { id: rowAlphaId, parent: dbId, created: 2, order: 0 },
          'Projects/Beta.md': { id: rowBetaId, parent: dbId, created: 3, order: 1 },
          'Workspace Hub.md': { id: hostId, created: 4, order: 1 },
        },
      }),
      '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
    });

    // Fresh profile with zero Polaris plugins installed in .morrow/plugins/
    expect(vault.paths().some((path) => path.includes('.morrow/plugins'))).toBe(false);
    expect(await listPlugins()).toEqual([]);

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    // Mount origin DatabaseView AND host PageEditor (with official named embed + 2 linked views)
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
      originRoot.render(
        createElement(DatabaseView, { page: session.getState().pages[dbId]!, editable: true }),
      );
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

    // Wait for lazy EmbeddedDatabase and both mounted PolarisDadosView providers
    const officialEmbed = await waitForSelector<HTMLElement>(noteHost, '.inline-database');
    const lvRoots = noteHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root');
    expect(lvRoots).toHaveLength(2);
    const lv1Root = lvRoots[0]!;
    const lv2Root = lvRoots[1]!;

    expect(getDatabaseProvider('polaris-dados')).not.toBeNull();
    expect(
      officialEmbed.querySelector<HTMLInputElement>('input[aria-label="Notes of Alpha"]')?.value,
    ).toBe('Initial note');
    expect(lv1Root.querySelector('caption')?.textContent).toBe('High Score Focus');
    expect(lv2Root.querySelector('caption')?.textContent).toBe('All Scores Overview');
    // lv-1 filters out Beta (score 5 < 10); lv-2 shows both Alpha and Beta
    expect(lv1Root.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(lv2Root.querySelectorAll('tbody tr')).toHaveLength(2);

    // 1) Edit text & checkbox on ORIGIN DatabaseView -> verify immediate propagation to LV1, LV2, official named embed
    const originNotesInput = await waitForSelector<HTMLInputElement>(
      originHost,
      'input[aria-label="Notes of Alpha"]',
    );
    const originDoneCheckbox = await waitForSelector<HTMLInputElement>(
      originHost,
      'input[aria-label="Done of Alpha"]',
    );
    await act(async () => {
      setReactInputValue(originNotesInput, 'Edited on Origin');
    });
    await act(async () => {
      originNotesInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      originDoneCheckbox.click();
    });
    await flushTicks(3);

    expect(
      officialEmbed.querySelector<HTMLInputElement>('input[aria-label="Notes of Alpha"]')?.value,
    ).toBe('Edited on Origin');
    expect(
      officialEmbed.querySelector<HTMLInputElement>('input[aria-label="Done of Alpha"]')?.checked,
    ).toBe(true);
    expect(
      lv1Root.querySelector<HTMLElement>(`tr[data-row-id="${rowAlphaId}"] td[data-field="notes"]`)
        ?.textContent,
    ).toContain('Edited on Origin');
    expect(
      lv1Root.querySelector<HTMLElement>(`tr[data-row-id="${rowAlphaId}"] td[data-field="done"]`)
        ?.textContent,
    ).toContain('True');
    expect(
      lv2Root.querySelector<HTMLElement>(`tr[data-row-id="${rowAlphaId}"] td[data-field="notes"]`)
        ?.textContent,
    ).toContain('Edited on Origin');
    expect(
      lv2Root.querySelector<HTMLElement>(`tr[data-row-id="${rowAlphaId}"] td[data-field="done"]`)
        ?.textContent,
    ).toContain('True');

    // 2) Edit text on LINKED VIEW 1 -> verify immediate propagation to Origin, LV2, official named embed
    const lv1NotesBtn = lv1Root.querySelector<HTMLButtonElement>(
      `tr[data-row-id="${rowAlphaId}"] td[data-field="notes"] button`,
    )!;
    await act(async () => {
      lv1NotesBtn.click();
    });
    const lv1Textarea = await waitForSelector<HTMLTextAreaElement>(
      lv1Root,
      `textarea[data-row-id="${rowAlphaId}"][data-field="notes"]`,
    );
    await act(async () => {
      setReactInputValue(lv1Textarea, 'Edited on Linked View 1');
      lv1Root.querySelector<HTMLButtonElement>('button[data-action="save"]')!.click();
    });
    await flushTicks(4);

    expect(
      originHost.querySelector<HTMLInputElement>('input[aria-label="Notes of Alpha"]')?.value,
    ).toBe('Edited on Linked View 1');
    expect(
      officialEmbed.querySelector<HTMLInputElement>('input[aria-label="Notes of Alpha"]')?.value,
    ).toBe('Edited on Linked View 1');
    expect(
      lv2Root.querySelector<HTMLElement>(`tr[data-row-id="${rowAlphaId}"] td[data-field="notes"]`)
        ?.textContent,
    ).toContain('Edited on Linked View 1');

    // Shared database history follows focus across the linked view and its origin database.
    const originDoneTarget = originHost.querySelector<HTMLInputElement>('input[aria-label="Done of Alpha"]')!;
    await act(async () => {
      originDoneTarget.focus();
      undoRedo('undo', originDoneTarget);
    });
    await flushTicks(4);
    expect(
      originHost.querySelector<HTMLInputElement>('input[aria-label="Notes of Alpha"]')?.value,
    ).toBe('Edited on Origin');

    const linkedRedoTarget = lv1Root.querySelector<HTMLButtonElement>(
      `tr[data-row-id="${rowAlphaId}"] td[data-field="notes"] button`,
    )!;
    await act(async () => {
      linkedRedoTarget.focus();
      linkedRedoTarget.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true }),
      );
    });
    await flushTicks(4);
    expect(
      originHost.querySelector<HTMLInputElement>('input[aria-label="Notes of Alpha"]')?.value,
    ).toBe('Edited on Linked View 1');

    // 3) Edit checkbox on LINKED VIEW 1 (uncheck true -> false) -> verify immediate propagation to Origin, LV2, official embed
    const lv1DoneBtn = lv1Root.querySelector<HTMLButtonElement>(
      `tr[data-row-id="${rowAlphaId}"] td[data-field="done"] button`,
    )!;
    await act(async () => {
      lv1DoneBtn.click();
    });
    const lv1Checkbox = await waitForSelector<HTMLInputElement>(
      lv1Root,
      `input[type="checkbox"][data-row-id="${rowAlphaId}"][data-field="done"]`,
    );
    expect(lv1Checkbox.checked).toBe(true);
    await act(async () => {
      lv1Checkbox.click();
      lv1Root.querySelector<HTMLButtonElement>('button[data-action="save"]')!.click();
    });
    await flushTicks(4);

    expect(
      originHost.querySelector<HTMLInputElement>('input[aria-label="Done of Alpha"]')?.checked,
    ).toBe(false);
    expect(
      officialEmbed.querySelector<HTMLInputElement>('input[aria-label="Done of Alpha"]')?.checked,
    ).toBe(false);
    expect(
      lv2Root.querySelector<HTMLElement>(`tr[data-row-id="${rowAlphaId}"] td[data-field="done"]`)
        ?.textContent,
    ).toContain('False');

    // 4) Configure LV1 local title & filter independently without contaminating LV2 or Origin
    await act(async () => {
      lv1Root.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
    });
    const lv1TitleInput = await waitForSelector<HTMLInputElement>(
      lv1Root,
      'input[data-action="view-title"]',
    );
    const lv1FilterValueInput = lv1Root.querySelector<HTMLInputElement>(
      'input[data-action="view-filter-value"]',
    )!;
    const moveNotesUp = lv1Root.querySelector<HTMLButtonElement>(
      'button[data-action="view-move-up"][data-column-id="notes"]',
    )!;
    await act(async () => {
      setReactInputValue(lv1TitleInput, 'Renamed Focus View 1');
      setReactInputValue(lv1FilterValueInput, '15');
      moveNotesUp.click();
      lv1Root.querySelector<HTMLButtonElement>('button[data-action="view-save"]')!.click();
    });
    await flushTicks(4);

    expect(lv1Root.querySelector('caption')?.textContent).toBe('Renamed Focus View 1');
    expect(lv2Root.querySelector('caption')?.textContent).toBe('All Scores Overview');
    expect(session.getState().pages[dbId]!.database!.views.map((v) => v.name)).toEqual([
      'Table',
      'Timeline',
      'Form',
    ]);

    // The linked view keeps its own configuration history even when newer database data edits exist.
    await act(async () => {
      lv1Root.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
    });
    const viewHistoryTarget = lv1Root.querySelector<HTMLButtonElement>(
      `tr[data-row-id="${rowAlphaId}"] td[data-field="notes"] button`,
    )!;
    await act(async () => {
      viewHistoryTarget.focus();
      viewHistoryTarget.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    });
    await flushTicks(4);
    expect(lv1Root.querySelector('caption')?.textContent).toBe('High Score Focus');
    const viewRedoTarget = lv1Root.querySelector<HTMLButtonElement>(
      `tr[data-row-id="${rowAlphaId}"] td[data-field="notes"] button`,
    )!;
    await act(async () => {
      viewRedoTarget.focus();
      viewRedoTarget.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true }),
      );
    });
    await flushTicks(4);
    expect(lv1Root.querySelector('caption')?.textContent).toBe('Renamed Focus View 1');

    // 5) Coexist cleanly with official 2.3.0 Timeline and Form views on the same source database
    const tabs = [...originHost.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const timelineTab = tabs.find((tab) => tab.textContent?.includes('Timeline'))!;
    const formTab = tabs.find((tab) => tab.textContent?.includes('Form'))!;
    await act(async () => {
      timelineTab.click();
    });
    await flushTicks(2);
    expect(originHost.querySelector('.db-timeline')).not.toBeNull();
    expect(originHost.querySelector('.db-timeline')?.textContent).toContain('Alpha');

    await act(async () => {
      formTab.click();
    });
    await flushTicks(2);
    const formNameInput = await waitForSelector<HTMLInputElement>(
      originHost,
      '.db-form input.text-input',
    );
    await act(async () => {
      setReactInputValue(formNameInput, 'Gamma');
    });
    await act(async () => {
      originHost
        .querySelector<HTMLFormElement>('.db-form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flushTicks(3);
    // New row Gamma created natively via Form reflects in LV2 (unfiltered), while LV1 filters by score >= 15
    expect(lv2Root.querySelectorAll('tbody tr')).toHaveLength(3);
    expect(lv2Root.textContent).toContain('Gamma');
    expect(lv1Root.querySelectorAll('tbody tr')).toHaveLength(1);

    // 6) Flush, close, and reopen vault: verify 0 duplicate rows, independent view configs, and preserved YAML (#357)
    expect(await session.flush()).toBe(true);

    const savedRow = vault.text('Projects/Alpha.md')!;
    expect(savedRow).toContain('okfId: okf-row-1');
    expect(savedRow).toContain('anchor: &rowEvidence');
    expect(savedRow).toContain('mirror: *rowEvidence');
    expect(savedRow).toContain('Notes: Edited on Linked View 1');
    expect(savedRow).not.toContain('Done: true');
    expect(vault.paths().filter((p) => p.startsWith('Projects/') && p.endsWith('.md'))).toEqual([
      'Projects/Alpha.md',
      'Projects/Beta.md',
      'Projects/Gamma.md',
    ]);

    const savedDb = vault.text('Projects.md')!;
    expect(savedDb).toBe(dbMarkdown);

    const savedHub = vault.text('Workspace Hub.md')!;
    expect(savedHub).toContain('morrowNoteStyle:');
    expect(savedHub).toContain('hostCustomKey: keep-host-yaml');
    expect(savedHub).toContain('![[Projects#Table]]');

    await session.close();
    const reopenedRes = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopenedRes.ok) throw new Error(reopenedRes.error);
    const reopened = reopenedRes.value;
    cleanups.push(() => void reopened.close());

    const reopenedState = reopened.getState();
    const reopenedRows = Object.values(reopenedState.pages).filter(
      (page) => page.parentId === dbId && page.trashedAt === null,
    );
    expect(reopenedRows.map((r) => r.title).sort()).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(reopenedState.pages[rowAlphaId]!.properties.notes).toBe('Edited on Linked View 1');
    expect(reopenedState.pages[rowAlphaId]!.properties.done).toBe(false);

    const reopenedDb = reopenedState.pages[dbId]!.database!;
    expect(reopenedDb.views.map((v) => v.type)).toEqual(['table', 'timeline', 'form']);

    const reopenedDoc = reopenedState.docs[hostId]!;
    const reopenedViews = (reopenedDoc.content ?? []).filter(
      (node) => node.type === 'polarisDadosView',
    );
    expect(reopenedViews).toHaveLength(2);
    expect(reopenedViews[0]!.attrs).toEqual({
      version: 1,
      viewId: 'lv-1',
      sourceDatabaseId: dbId,
      title: 'Renamed Focus View 1',
      columnOrder: ['notes', 'done'],
      filter: { propertyId: 'score', op: 'gte', value: 15 },
    });
    expect(reopenedViews[1]!.attrs).toEqual(lv2Data);
    expect(reopenedState.pages[rowAlphaId]!.extra.okfId).toBe('okf-row-1');
    expect(reopenedState.pages[hostId]!.extra.hostCustomKey).toBe('keep-host-yaml');
    expect(splitFrontmatter(vault.text('Workspace Hub.md')!).head).toBe(
      splitFrontmatter(hostMarkdown).head,
    );
  });

  it('inserts an independent linked view natively through the built-in picker without external plugins', async () => {
    const dbId = 'db-src';
    const noteId = 'note-target';
    const vault = new MemoryVault({
      'Tasks.md': `---
kind: database
database:
  properties:
    - id: notes
      name: Notes
      type: text
    - id: done
      name: Done
      type: checkbox
  views:
    - id: tbl
      name: Table
      type: table
---
# Tasks
`,
      'Tasks/Item 1.md': '---\nNotes: Hello\nDone: true\n---\n',
      'Notes.md': '# Notes\n\nInsert below:\n',
      '.morrow/workspace.json': JSON.stringify({
        version: 1,
        pages: {
          'Tasks.md': { id: dbId, created: 1, order: 0 },
          'Tasks/Item 1.md': { id: 'row-1', parent: dbId, created: 2, order: 0 },
          'Notes.md': { id: noteId, created: 3, order: 1 },
        },
      }),
      '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
    });

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    let activeEditor: Parameters<typeof openBuiltinLinkedViewPicker>[0] extends infer O
      ? O extends { editor?: infer E }
        ? E
        : never
      : never;

    await act(async () => {
      openPage(noteId);
      root.render(
        createElement(PageEditor, {
          pageId: noteId,
          doc: session.getState().docs[noteId]!,
          editable: true,
          find: null,
          onExitTop: () => {},
          onDirty: () => {},
          onReady: (editor) => {
            activeEditor = editor;
          },
        }),
      );
    });
    await flushTicks(2);

    await act(async () => {
      setFocusedEditor(activeEditor!);
      activeEditor!.chain().focus('end').run();
      openBuiltinLinkedViewPicker({ editor: activeEditor });
    });

    const picker = await waitForSelector<HTMLElement>(document.body, '[data-polaris-dados-picker]');
    const select = picker.querySelector<HTMLSelectElement>('select[data-polaris-action="source"]')!;
    const insertBtn = picker.querySelector<HTMLButtonElement>('button[data-polaris-action="insert"]')!;
    await act(async () => {
      select.value = dbId;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      insertBtn.click();
    });
    await flushTicks(20);
    picker.querySelector<HTMLButtonElement>('button[data-polaris-action="cancel"]')?.click();

    expect(await session.flush()).toBe(true);
    const saved = vault.text('Notes.md')!;
    const markerMatch = /<!-- morrow:polaris-dados-view:v1:[A-Za-z0-9_-]+ -->/.exec(saved);
    expect(markerMatch).not.toBeNull();
    expect(decodePolarisDadosViewMarker(markerMatch![0]!)).toMatchObject({
      version: 1,
      sourceDatabaseId: dbId,
    });
    expect(findUnrepresentablePageContent(saved)).toBeNull();
  });

  it('refuses linked-view mounting and edits when the source database or host page is protected (#357)', async () => {
    const protectedDbId = 'db-prot';
    const hostId = 'note-prot-host';
    const linkedMarker = encodePolarisDadosViewMarker({
      version: 1,
      viewId: 'lv-prot',
      sourceDatabaseId: protectedDbId,
      title: 'Protected Target View',
      columnOrder: ['name'],
      filter: null,
    });
    const hostMarkdown = `# Host\n\n${linkedMarker}\n`;

    const vault = new MemoryVault({
      [E003_PILOT_22_DATABASE_PATH]: E003_PILOT_22_DATABASE,
      [E003_PILOT_22_ROW_PATH]: E003_PILOT_22_ROW,
      'Host.md': hostMarkdown,
      '.morrow/workspace.json': JSON.stringify({
        version: 1,
        pages: {
          [E003_PILOT_22_DATABASE_PATH]: { id: protectedDbId, created: 1, order: 0 },
          [E003_PILOT_22_ROW_PATH]: { id: 'prot-row', parent: protectedDbId, created: 2, order: 0 },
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

    expect(session.unreadable.has(protectedDbId)).toBe(true);
    expect(session.protectedReasons.get(protectedDbId)).toMatch(/Polaris Dados/i);

    // Direct DataApi cell patch and LinkedViewApi config patch must refuse writes
    const revision = session.pilotDataRevision(protectedDbId);
    const cellPatch = session.patchPilotDataCell({
      databaseId: protectedDbId,
      rowId: 'prot-row',
      propertyId: 'name',
      value: 'Mutated',
      expectedRevision: revision,
    });
    expect(cellPatch.ok).toBe(false);

    const viewApi = createLinkedViewApi({
      session,
      pageId: hostId,
      viewId: 'lv-prot',
      sourceDatabaseId: protectedDbId,
      mountGeneration: Symbol('prot'),
      ownerIsActive: () => true,
      isMountGenerationActive: () => true,
      isHostReadonly: () => false,
      registerCleanup: () => {},
    });
    const viewSnap = viewApi.snapshot();
    expect(viewSnap.status).toBe('ready');
    if (viewSnap.status === 'ready') {
      expect(viewSnap.readonly).toBe(true);
      expect(viewSnap.sourceStatus.status).toBe('unsupported');
      const patchRes = viewApi.patchConfig({
        patch: { title: 'Should Fail' },
        expectedRevision: viewSnap.revision,
      });
      expect(patchRes).toMatchObject({ status: 'error', code: 'read-only' });
    }

    // Rendering Host.md in PageEditor falls back safely without mounting an editable grid
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    await act(async () => {
      root.render(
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
    await flushTicks(3);

    expect(host.querySelector('.polaris-dados-view-fallback')).not.toBeNull();
    expect(host.querySelector('.polaris-dados-linked-provider-root')).toBeNull();
    expect(vault.text(E003_PILOT_22_DATABASE_PATH)).toBe(E003_PILOT_22_DATABASE);
    expect(vault.text(E003_PILOT_22_ROW_PATH)).toBe(E003_PILOT_22_ROW);
    expect(vault.text('Host.md')).toBe(hostMarkdown);
  });

  it('supports contextual cell/view undo-redo and blocks row flush with save-conflict if source database changes externally on disk', async () => {
    const dbId = 'db-sync';
    const rowId = 'row-sync';
    const hostId = 'host-sync';
    const initialMarker = encodePolarisDadosViewMarker({
      version: 1,
      viewId: 'lv-sync',
      sourceDatabaseId: dbId,
      title: 'Sync View',
      columnOrder: ['notes', 'done'],
      filter: null,
    });
    const vault = new MemoryVault({
      'Source.md': `---
kind: database
database:
  properties:
    - id: notes
      name: Notes
      type: text
    - id: done
      name: Done
      type: checkbox
  views:
    - id: tbl
      name: Table
      type: table
---
# Source
`,
      'Source/Item.md': '---\nNotes: First\nDone: false\n---\n',
      'Host.md': `# Host\n\n${initialMarker}\n`,
      '.morrow/workspace.json': JSON.stringify({
        version: 1,
        pages: {
          'Source.md': { id: dbId, created: 1, order: 0 },
          'Source/Item.md': { id: rowId, parent: dbId, created: 2, order: 0 },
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

    // 1. Contextual cell undo/redo
    const rev0 = session.pilotDataRevision(dbId);
    const patch1 = session.patchPilotDataCell({
      databaseId: dbId,
      rowId,
      propertyId: 'notes',
      value: 'Second',
      expectedRevision: rev0,
    });
    expect(patch1.ok).toBe(true);
    if (!patch1.ok) throw new Error(patch1.message);
    expect(session.getState().pages[rowId]!.properties.notes).toBe('Second');

    const undoCell = session.pilotDataHistoryChange({
      databaseId: dbId,
      direction: 'undo',
      expectedRevision: patch1.revision,
    });
    expect(undoCell).toMatchObject({ ok: true, status: 'staged' });
    expect(session.getState().pages[rowId]!.properties.notes).toBe('First');

    if (!undoCell.ok) throw new Error(undoCell.message);
    const redoCell = session.pilotDataHistoryChange({
      databaseId: dbId,
      direction: 'redo',
      expectedRevision: undoCell.revision,
    });
    expect(redoCell).toMatchObject({ ok: true, status: 'staged' });
    expect(session.getState().pages[rowId]!.properties.notes).toBe('Second');
    expect(await session.flush()).toBe(true);

    // Inject an in-memory external change at the storage seam so the retained entry must revalidate it.
    const row = session.getState().pages[rowId]!;
    Object.assign(row, { properties: { ...row.properties, notes: 'External edit' } });
    const staleRevision = session.pilotDataRevision(dbId);
    expect(session.pilotDataHistoryChange({
      databaseId: dbId,
      direction: 'undo',
      expectedRevision: staleRevision,
    })).toMatchObject({ ok: false, code: 'stale-revision' });
    expect(session.getState().pages[rowId]!.properties.notes).toBe('External edit');
    expect(session.pilotDataHistorySnapshot(dbId).canUndo).toBe(false);
    expect(session.pilotDataHistorySequence(dbId, 'undo')).not.toBeNull();
    expect(session.pilotDataHistoryChange({
      databaseId: dbId,
      direction: 'undo',
      expectedRevision: session.pilotDataRevision(dbId),
    })).toMatchObject({ ok: false, code: 'stale-revision' });

    // 2. LinkedViewApi config undo/redo
    const viewApi = createLinkedViewApi({
      session,
      pageId: hostId,
      viewId: 'lv-sync',
      sourceDatabaseId: dbId,
      mountGeneration: Symbol('sync'),
      ownerIsActive: () => true,
      isMountGenerationActive: () => true,
      isHostReadonly: () => false,
      registerCleanup: () => {},
    });
    const v0 = viewApi.snapshot();
    if (v0.status !== 'ready') throw new Error('expected ready');
    const vPatch = viewApi.patchConfig({ patch: { title: 'Updated Sync View' }, expectedRevision: v0.revision });
    expect(vPatch.status).toBe('staged');
    if (vPatch.status !== 'staged') throw new Error('expected staged');
    const vUndo = viewApi.history({ direction: 'undo', expectedRevision: vPatch.revision });
    expect(vUndo).toMatchObject({ status: 'staged', direction: 'undo' });
    expect(viewApi.snapshot()).toMatchObject({
      status: 'ready',
      config: { title: 'Sync View' },
    });
    expect(await viewApi.flush()).toMatchObject({ status: 'persisted' });

    // Linked-view config has the same ten-action per-context limit as data and page history.
    for (let i = 1; i <= 11; i++) {
      const current = viewApi.snapshot();
      if (current.status !== 'ready') throw new Error('expected ready');
      const changed = viewApi.patchConfig({
        patch: { title: `Cycle ${i}` },
        expectedRevision: current.revision,
      });
      expect(changed.status).toBe('staged');
      expect(await viewApi.flush()).toMatchObject({ status: 'persisted' });
    }
    for (let i = 0; i < 10; i++) {
      const current = viewApi.snapshot();
      if (current.status !== 'ready') throw new Error('expected ready');
      const undone = viewApi.history({ direction: 'undo', expectedRevision: current.revision });
      expect(undone).toMatchObject({ status: 'staged', direction: 'undo' });
      expect(await viewApi.flush()).toMatchObject({ status: 'persisted' });
    }
    expect(viewApi.snapshot()).toMatchObject({
      status: 'ready',
      config: { title: 'Cycle 1' },
      history: { canUndo: false },
    });

    // 3. External source database change on disk triggers non-retryable save-conflict on row flush
    const beforeConflictRow = vault.text('Source/Item.md')!;
    const revBeforeConflict = session.pilotDataRevision(dbId);
    const patchConflict = session.patchPilotDataCell({
      databaseId: dbId,
      rowId,
      propertyId: 'done',
      value: true,
      expectedRevision: revBeforeConflict,
    });
    expect(patchConflict.ok).toBe(true);

    const externalSource = `${vault.text('Source.md')!}\nExternal disk edit.\n`;
    vault.files.set('Source.md', externalSource);

    expect(await session.flush()).toBe(false);
    expect(session.saveStatus.state).toBe('error');
    expect(session.saveStatus.errorCode).toBe('save-conflict');
    expect(vault.text('Source.md')).toBe(externalSource);
    expect(vault.text('Source/Item.md')).toBe(beforeConflictRow);
  });
});
