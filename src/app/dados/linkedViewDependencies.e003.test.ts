// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import type { Editor } from '@tiptap/core';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { encodePolarisDadosViewMarker, decodePolarisDadosViewMarker } from '../../core/polarisDadosView';
import type { PolarisDadosViewData } from '../../core/polarisDadosView';
import {
  E003_PILOT_22_DATABASE,
  E003_PILOT_22_DATABASE_PATH,
  E003_PILOT_22_ROW,
  E003_PILOT_22_ROW_PATH,
} from '../../storage/fixtures/e003-fork-compatibility';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { DatabaseView } from '../components/database/DatabaseView';
import { commitEditors } from '../editor/commits';
import { PageEditor } from '../editor/PageEditor';
import { trashPage } from '../operations';
import { setPreferences } from '../platform/preferences';
import { getUi, setUi } from '../ui';
import { setSession, useWorkspace } from '../workspace';
import { changeLinkedViewSource, removeLinkedViewEmbed } from './linkedViewHost';

function OriginHarness({ dbId, editable }: { dbId: string; editable: boolean }) {
  const state = useWorkspace();
  const page = state.pages[dbId];
  return page ? createElement(DatabaseView, { page, editable }) : null;
}

let seq = 0;
const newId = () => `e003-dep-${++seq}`;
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

function createDependencyVault(options: { includeProtectedHost?: boolean } = {}) {
  const dbProjectsId = 'db-projects';
  const dbArchiveId = 'db-archive';
  const dbPeopleId = 'db-people';
  const dbClientsId = 'db-clients';
  const dbProtectedId = 'db-protected';
  const rowAlphaId = 'row-alpha';
  const rowBetaId = 'row-beta';
  const rowArchiveId = 'row-archive-1';
  const hostId = 'note-hub';
  const plainNoteId = 'note-readme';

  const lv1: PolarisDadosViewData = {
    version: 1,
    viewId: 'lv-focus',
    sourceDatabaseId: dbProjectsId,
    title: 'Sprint Focus',
    columnOrder: ['score', 'notes'],
    filter: { propertyId: 'score', op: 'gte', value: 10 },
  };
  const lv2: PolarisDadosViewData = {
    version: 1,
    viewId: 'lv-mirror',
    sourceDatabaseId: dbProjectsId,
    title: 'Backlog Mirror',
    columnOrder: ['notes'],
    filter: null,
  };

  const files: Record<string, string> = {
    'Projects.md': `---
kind: database
database:
  properties:
    - id: score
      name: Score
      type: number
    - id: notes
      name: Notes
      type: text
    - id: weighted
      name: Weighted
      type: formula
      formula: 'prop("Score") * 2'
  views:
    - id: tbl
      name: Table
      type: table
      columns: [score, notes, weighted]
---
# Projects
`,
    'Projects/Alpha.md': '---\nScore: 20\nNotes: Active launch\n---\nAlpha body\n',
    'Projects/Beta.md': '---\nScore: 5\nNotes: Routine task\n---\nBeta body\n',
    'Archive.md': `---
kind: database
database:
  properties:
    - id: score
      name: Score
      type: number
    - id: notes
      name: Notes
      type: text
  views:
    - id: tbl
      name: Table
      type: table
      columns: [score, notes]
---
# Archive
`,
    'Archive/Legacy.md': '---\nScore: 42\nNotes: Archived item\n---\nLegacy body\n',
    'People.md': `---
kind: database
database:
  properties:
    - id: score
      name: Score Label
      type: text
    - id: email
      name: Email
      type: text
  views:
    - id: tbl
      name: Table
      type: table
      columns: [score, email]
---
# People
`,
    'Clients.md': `---
kind: database
database:
  properties:
    - id: projRel
      name: Projects
      type: relation
      relation: ${dbProjectsId}
    - id: avgScore
      name: Average Score
      type: formula
      formula: 'rollup("Projects", "Score", "average")'
  views:
    - id: tbl
      name: Table
      type: table
      columns: [projRel, avgScore]
---
# Clients
`,
    'Readme.md': '# Readme\n\nJust a regular note.\n',
    'Hub.md': `# Hub

![[Projects#Table]]

${encodePolarisDadosViewMarker(lv1)}

${encodePolarisDadosViewMarker(lv2)}
`,
    [E003_PILOT_22_DATABASE_PATH]: E003_PILOT_22_DATABASE,
    [E003_PILOT_22_ROW_PATH]: E003_PILOT_22_ROW,
  };

  const pages: Record<string, { id: string; parent?: string; created: number; order: number }> = {
    'Projects.md': { id: dbProjectsId, created: 1, order: 0 },
    'Projects/Alpha.md': { id: rowAlphaId, parent: dbProjectsId, created: 2, order: 0 },
    'Projects/Beta.md': { id: rowBetaId, parent: dbProjectsId, created: 3, order: 1 },
    'Archive.md': { id: dbArchiveId, created: 4, order: 1 },
    'Archive/Legacy.md': { id: rowArchiveId, parent: dbArchiveId, created: 5, order: 0 },
    'People.md': { id: dbPeopleId, created: 6, order: 2 },
    'Clients.md': { id: dbClientsId, created: 7, order: 3 },
    'Readme.md': { id: plainNoteId, created: 8, order: 4 },
    'Hub.md': { id: hostId, created: 9, order: 5 },
    [E003_PILOT_22_DATABASE_PATH]: { id: dbProtectedId, created: 10, order: 6 },
    [E003_PILOT_22_ROW_PATH]: { id: 'row-prot', parent: dbProtectedId, created: 11, order: 0 },
  };

  if (options.includeProtectedHost) {
    files['ProtectedHost.md'] = `<!-- morrow:future-block:v9 -->\n# Protected Host\n\n${encodePolarisDadosViewMarker({
      ...lv1,
      viewId: 'lv-protected-host',
    })}\n`;
    pages['ProtectedHost.md'] = { id: 'note-protected-host', created: 12, order: 7 };
  }

  files['.morrow/workspace.json'] = JSON.stringify({ version: 1, pages });
  files['.morrow/recent.json'] = JSON.stringify({ version: 1, opened: {}, activity: {} });

  return {
    vault: new MemoryVault(files),
    dbProjectsId,
    dbArchiveId,
    dbPeopleId,
    dbClientsId,
    dbProtectedId,
    hostId,
    plainNoteId,
    lv1,
    lv2,
  };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    cleanup?.();
  }
  setUi({ confirm: null, dialog: null });
  setPreferences({ locale: 'en', readingMode: false });
  document.body.innerHTML = '';
  await flushTicks(2);
});

describe('view dependency inspection, safe source change refusal, and exclusive embed removal (#366 · PAR-004)', () => {
  it('displays impacted linked views, official embeds, relations, and formulas in both linked view Options and origin DatabaseView before actions', async () => {
    const { vault, dbProjectsId, hostId } = createDependencyVault();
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
      originRoot.render(createElement(OriginHarness, { dbId: dbProjectsId, editable: true }));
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

    // 1. Inspect Dependencies in Linked View 1 Options menu
    const lv1Root = noteHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root')[0]!;
    await act(async () => {
      lv1Root.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
    });
    const depsBtn = lv1Root.querySelector<HTMLButtonElement>('button[data-action="view-dependencies-toggle"]')!;
    expect(depsBtn).not.toBeNull();
    await act(async () => {
      depsBtn.click();
    });

    const lvDepsPanel = lv1Root.querySelector<HTMLElement>('[data-view-dependencies-panel="true"]')!;
    expect(lvDepsPanel).not.toBeNull();
    expect(lvDepsPanel.textContent).toContain('Projects');
    expect(lvDepsPanel.textContent).toContain('Sprint Focus');
    expect(lvDepsPanel.textContent).toContain('Backlog Mirror');
    expect(lvDepsPanel.textContent).toContain('![[Projects#Table]]');
    expect(lvDepsPanel.textContent).toContain('Clients.Projects');
    expect(lvDepsPanel.textContent).toContain('Weighted');
    expect(lvDepsPanel.textContent).toContain('Average Score');

    // Preview impacted siblings before Remove View
    await act(async () => {
      lv1Root.querySelector<HTMLButtonElement>('button[data-action="view-remove-toggle"]')!.click();
    });
    const removePanel = lv1Root.querySelector<HTMLElement>('[data-view-remove-panel="true"]')!;
    expect(removePanel.textContent).toContain('Sprint Focus');
    expect(removePanel.textContent).toContain('Projects');
    expect(removePanel.querySelector('[data-view-remove-siblings="true"]')?.textContent).toContain('2');

    // 2. Inspect Dependencies in Origin DatabaseView Options menu
    await act(async () => {
      originHost.querySelector<HTMLButtonElement>('button.db-options-button')!.click();
    });
    const originDepsBtn = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="db-dependencies"]',
    );
    await act(async () => {
      originDepsBtn.click();
    });
    const originDepsPanel = await waitForSelector<HTMLElement>(
      document.body,
      '[data-db-dependencies-panel="true"]',
    );
    expect(originDepsPanel.textContent).toContain('Sprint Focus');
    expect(originDepsPanel.textContent).toContain('Backlog Mirror');
    expect(originDepsPanel.textContent).toContain('![[Projects#Table]]');
    expect(originDepsPanel.textContent).toContain('Clients.Projects');
    expect(originDepsPanel.textContent).toContain('Weighted');
    expect(originDepsPanel.querySelector('[data-db-dependencies-warning="true"]')).not.toBeNull();

    // 3. PropertySettings displays dependency warning for Score and confirms before deletion
    const scoreHeader = [...originHost.querySelectorAll<HTMLButtonElement>('button.db-header')].find(
      (btn) => btn.textContent?.trim() === 'Score',
    )!;
    await act(async () => {
      scoreHeader.click();
    });
    const propDepNotice = await waitForSelector<HTMLElement>(document.body, '[data-property-dependencies="true"]');
    expect(propDepNotice.textContent).toContain('1');
    expect(propDepNotice.textContent).toContain('2');

    const propDeleteBtn = [...document.body.querySelectorAll<HTMLButtonElement>('.popover-actions button.danger')][0]!;
    await act(async () => {
      propDeleteBtn.click();
    });
    expect(getUi().confirm).not.toBeNull();
    expect(getUi().confirm!.body).toContain('Sprint Focus');
    expect(session.getState().pages[dbProjectsId]!.database!.properties.some((p) => p.id === 'score')).toBe(true);
    setUi({ confirm: null });

    // 4. Origin trashPage shows dependency confirmation instead of silently trashing
    trashPage(dbProjectsId);
    expect(getUi().confirm).not.toBeNull();
    expect(getUi().confirm!.body).toContain('Linked views: 2');
    expect(session.getState().pages[dbProjectsId]!.trashedAt).toBeNull();
  });

  it('refuses incompatible, non-database, missing, and protected source changes while allowing compatible source switch', async () => {
    const { vault, dbProjectsId, dbArchiveId, dbPeopleId, dbProtectedId, hostId, plainNoteId, lv1 } =
      createDependencyVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const beforeHubBytes = vault.text('Hub.md')!;
    const beforeProtectedBytes = vault.text(E003_PILOT_22_DATABASE_PATH)!;

    // A. Programmatic pre-write refusals preserve state and vault bytes 100%
    expect(
      changeLinkedViewSource({
        session,
        pageId: hostId,
        viewId: lv1.viewId,
        targetDatabaseId: plainNoteId,
      }),
    ).toMatchObject({ ok: false, code: 'target-not-database' });

    expect(
      changeLinkedViewSource({
        session,
        pageId: hostId,
        viewId: lv1.viewId,
        targetDatabaseId: 'non-existent-db',
      }),
    ).toMatchObject({ ok: false, code: 'target-missing' });

    expect(
      changeLinkedViewSource({
        session,
        pageId: hostId,
        viewId: lv1.viewId,
        targetDatabaseId: dbProtectedId,
      }),
    ).toMatchObject({ ok: false, code: 'target-protected' });

    expect(
      changeLinkedViewSource({
        session,
        pageId: hostId,
        viewId: lv1.viewId,
        targetDatabaseId: dbPeopleId,
      }),
    ).toMatchObject({ ok: false, code: 'incompatible-schema' });

    expect(await session.flush()).toBe(true);
    expect(vault.text('Hub.md')).toBe(beforeHubBytes);
    expect(vault.text(E003_PILOT_22_DATABASE_PATH)).toBe(beforeProtectedBytes);

    // B. UI checks in Change Source subpanel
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
    await waitForSelector(noteHost, '.polaris-dados-linked-provider-root');

    const lv1Root = noteHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root')[0]!;
    await act(async () => {
      lv1Root.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
    });
    await act(async () => {
      lv1Root.querySelector<HTMLButtonElement>('button[data-action="view-change-source-toggle"]')!.click();
    });

    const sourceSelect = lv1Root.querySelector<HTMLSelectElement>('select[data-action="view-source-target"]')!;
    const confirmBtn = lv1Root.querySelector<HTMLButtonElement>('button[data-action="view-source-confirm"]')!;

    // Select incompatible database (People) -> refused with alert & disabled confirm
    await act(async () => {
      sourceSelect.value = dbPeopleId;
      sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(lv1Root.querySelector('[data-view-source-blocked="true"]')?.textContent).toMatch(/Notes|Score/i);
    expect(confirmBtn.disabled).toBe(true);

    // Select protected database -> refused with alert & disabled confirm
    await act(async () => {
      sourceSelect.value = dbProtectedId;
      sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(lv1Root.querySelector('[data-view-source-blocked="true"]')).not.toBeNull();
    expect(confirmBtn.disabled).toBe(true);

    expect(vault.text('Hub.md')).toBe(beforeHubBytes);

    // Select compatible database (Archive) -> allowed, confirm switches source and persists!
    await act(async () => {
      sourceSelect.value = dbArchiveId;
      sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(lv1Root.querySelector('[data-view-source-blocked="true"]')).toBeNull();
    expect(confirmBtn.disabled).toBe(false);

    await act(async () => {
      confirmBtn.click();
    });
    await flushTicks(8);

    const updatedLv1Root = noteHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root')[0]!;
    expect(updatedLv1Root.querySelector('tbody')?.textContent).toContain('Legacy');
    expect(updatedLv1Root.querySelector('tbody')?.textContent).not.toContain('Alpha');

    // Sibling lv-2 and source Projects remain untouched
    const lv2Root = noteHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root')[1]!;
    expect(lv2Root.querySelector('tbody')?.textContent).toContain('Alpha');

    await session.close();
    const reopenedRes = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopenedRes.ok) throw new Error(reopenedRes.error);
    const reopened = reopenedRes.value;
    cleanups.push(() => void reopened.close());

    const markers = [...vault.text('Hub.md')!.matchAll(/<!-- morrow:polaris-dados-view:v1:[A-Za-z0-9_-]+ -->/g)];
    expect(markers).toHaveLength(2);
    expect(decodePolarisDadosViewMarker(markers[0]![0]!)).toMatchObject({
      viewId: lv1.viewId,
      sourceDatabaseId: dbArchiveId,
    });
    expect(decodePolarisDadosViewMarker(markers[1]![0]!)).toMatchObject({
      viewId: 'lv-mirror',
      sourceDatabaseId: dbProjectsId,
    });
  });

  it('refuses embed removal on protected/readonly host and removes only the target embed with editor undo + reopen persistence', async () => {
    const { vault, dbProjectsId, hostId, lv1, lv2 } = createDependencyVault({ includeProtectedHost: true });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    // A. Protected host refusal (#357)
    const beforeProtectedHost = vault.text('ProtectedHost.md')!;
    expect(
      removeLinkedViewEmbed({
        session,
        pageId: 'note-protected-host',
        viewId: 'lv-protected-host',
      }),
    ).toMatchObject({ ok: false, code: 'host-protected' });
    expect(vault.text('ProtectedHost.md')).toBe(beforeProtectedHost);

    // Readonly mode refusal
    const beforeHub = vault.text('Hub.md')!;
    expect(
      removeLinkedViewEmbed({
        session,
        pageId: hostId,
        viewId: lv1.viewId,
        isHostReadonly: () => true,
      }),
    ).toMatchObject({ ok: false, code: 'host-protected' });
    expect(vault.text('Hub.md')).toBe(beforeHub);

    // B. Editable removal via UI + editor undo + redo/persist/reopen
    const beforeProjects = vault.text('Projects.md')!;
    const beforeAlpha = vault.text('Projects/Alpha.md')!;
    const beforeBeta = vault.text('Projects/Beta.md')!;

    const noteHost = document.createElement('div');
    document.body.append(noteHost);
    const noteRoot = createRoot(noteHost);
    cleanups.push(() => {
      act(() => noteRoot.unmount());
      noteHost.remove();
    });

    let activeEditor: Editor | null = null;
    await act(async () => {
      noteRoot.render(
        createElement(PageEditor, {
          pageId: hostId,
          doc: session.getState().docs[hostId]!,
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
    await waitForSelector(noteHost, '.polaris-dados-linked-provider-root');
    expect(noteHost.querySelectorAll('.polaris-dados-linked-provider-root')).toHaveLength(2);

    // Open Options -> Remove this view -> Confirm removal on LV1
    const lv1Root = noteHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root')[0]!;
    await act(async () => {
      lv1Root.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
    });
    await act(async () => {
      lv1Root.querySelector<HTMLButtonElement>('button[data-action="view-remove-toggle"]')!.click();
    });
    await act(async () => {
      lv1Root.querySelector<HTMLButtonElement>('button[data-action="view-remove-confirm"]')!.click();
    });
    await flushTicks(8);

    // Only LV1 is gone; LV2 & official embed remain; source database is 100% intact
    expect(noteHost.querySelectorAll('.polaris-dados-linked-provider-root')).toHaveLength(1);
    expect(noteHost.querySelector('.inline-database')).not.toBeNull();
    expect(vault.text('Projects.md')).toBe(beforeProjects);
    expect(vault.text('Projects/Alpha.md')).toBe(beforeAlpha);
    expect(vault.text('Projects/Beta.md')).toBe(beforeBeta);

    // Undo in editor restores LV1!
    expect(activeEditor).not.toBeNull();
    await act(async () => {
      activeEditor!.commands.undo();
      commitEditors();
    });
    await flushTicks(8);
    expect(noteHost.querySelectorAll('.polaris-dados-linked-provider-root')).toHaveLength(2);

    // Remove LV1 again via redo, flush, close, and reopen to verify persistence
    await act(async () => {
      activeEditor!.commands.redo();
      commitEditors();
    });
    await flushTicks(8);
    expect(noteHost.querySelectorAll('.polaris-dados-linked-provider-root')).toHaveLength(1);
    expect(await session.flush()).toBe(true);

    await session.close();
    const reopenedRes = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopenedRes.ok) throw new Error(reopenedRes.error);
    const reopened = reopenedRes.value;
    cleanups.push(() => void reopened.close());

    const savedHub = vault.text('Hub.md')!;
    expect(savedHub).toContain('![[Projects#Table]]');
    const remainingMarkers = [
      ...savedHub.matchAll(/<!-- morrow:polaris-dados-view:v1:[A-Za-z0-9_-]+ -->/g),
    ];
    expect(remainingMarkers).toHaveLength(1);
    expect(decodePolarisDadosViewMarker(remainingMarkers[0]![0]!)).toMatchObject({
      viewId: lv2.viewId,
      sourceDatabaseId: dbProjectsId,
    });
    expect(reopened.getState().pages[dbProjectsId]!.database!.properties).toHaveLength(3);
    expect(reopened.getState().pages[dbProjectsId]!.database!.properties[2]!.formula).toBe('prop("Score") * 2');
    expect(vault.text('Projects.md')).toBe(beforeProjects);
    expect(vault.text('Projects/Alpha.md')).toBe(beforeAlpha);
    expect(vault.text('Projects/Beta.md')).toBe(beforeBeta);
  });

  it('translates dependency inspection, change source, and remove view menus across pt/en/es', async () => {
    const { vault, hostId } = createDependencyVault();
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
    await waitForSelector(noteHost, '.polaris-dados-linked-provider-root');

    const expectations = [
      {
        locale: 'pt' as const,
        deps: 'Dependências',
        source: 'Mudar fonte',
        remove: 'Remover esta visualização',
      },
      {
        locale: 'es' as const,
        deps: 'Dependencias',
        source: 'Cambiar origen',
        remove: 'Quitar esta vista',
      },
      {
        locale: 'en' as const,
        deps: 'Dependencies',
        source: 'Change source',
        remove: 'Remove this view',
      },
    ];

    for (const expected of expectations) {
      await act(async () => {
        setPreferences({ locale: expected.locale });
      });
      await flushTicks(2);
      const lv1Root = noteHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root')[0]!;
      await act(async () => {
        lv1Root.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
      });
      expect(lv1Root.querySelector('button[data-action="view-dependencies-toggle"]')?.textContent).toContain(
        expected.deps,
      );
      expect(lv1Root.querySelector('button[data-action="view-change-source-toggle"]')?.textContent).toBe(
        expected.source,
      );
      expect(lv1Root.querySelector('button[data-action="view-remove-toggle"]')?.textContent).toBe(
        expected.remove,
      );
      await act(async () => {
        lv1Root.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
      });
    }
  });

  it('removes embed immediately via fallback-remove-view before the 250ms editor debounce when source is trashed', async () => {
    const { vault, dbProjectsId, hostId, lv1, lv2 } = createDependencyVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    // Move source database to trash so fallback card with fallback-remove-view renders
    const trashRes = session.execute({ type: 'page.trash', id: dbProjectsId, now: Date.now() });
    expect(trashRes.ok).toBe(true);
    expect(await session.flush()).toBe(true);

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

    const fallbackRemoveBtn = await waitForSelector<HTMLButtonElement>(
      noteHost,
      'button[data-action="fallback-remove-view"]',
    );

    // Click fallback-remove-view and flush immediately (no 250ms debounce wait)
    await act(async () => {
      fallbackRemoveBtn.click();
    });
    expect(await session.flush()).toBe(true);

    const savedHub = vault.text('Hub.md')!;
    const remainingMarkers = [
      ...savedHub.matchAll(/<!-- morrow:polaris-dados-view:v1:[A-Za-z0-9_-]+ -->/g),
    ];
    expect(remainingMarkers).toHaveLength(1);
    expect(decodePolarisDadosViewMarker(remainingMarkers[0]![0]!)).toMatchObject({
      viewId: lv2.viewId,
      sourceDatabaseId: dbProjectsId,
    });
    expect(remainingMarkers.some((m) => decodePolarisDadosViewMarker(m[0]!)?.viewId === lv1.viewId)).toBe(false);
    expect(savedHub).toContain('![[Projects#Table]]');
  });

  it('blocks source change on incompatible filterGroups and layout-only column metadata when columnOrder is empty, leaving no orphan metadata', async () => {
    const dbSrcId = 'db-src-meta';
    const dbCompatId = 'db-compat-meta';
    const dbWrongTypeId = 'db-wrong-type-meta';
    const hostId = 'note-meta-host';

    const viewFilterGroup: PolarisDadosViewData = {
      version: 1,
      viewId: 'lv-fg-check',
      sourceDatabaseId: dbSrcId,
      title: 'FilterGroup View',
      columnOrder: [],
      filter: null,
      filterGroups: {
        combinator: 'and',
        groups: [{ id: 'g1', combinator: 'and', rules: [{ propertyId: 'score', op: 'gte', value: 10 }] }],
      },
    };
    const viewLayoutOnly: PolarisDadosViewData = {
      version: 1,
      viewId: 'lv-layout-check',
      sourceDatabaseId: dbSrcId,
      title: 'LayoutOnly View',
      columnOrder: [],
      filter: null,
      hiddenColumns: ['extra'],
      columnWidths: { 'row-title': 280, extra: 220 },
      columnAlign: { extra: 'right' },
      columnWrap: { extra: 'wrap' },
    };

    const vault = new MemoryVault({
      'Source.md': `---
kind: database
database:
  properties:
    - id: score
      name: Score
      type: number
    - id: extra
      name: Extra
      type: text
  views:
    - id: tbl
      name: Table
      type: table
---
# Source
`,
      'Source/Item.md': '---\nScore: 15\nExtra: kept\n---\n',
      'Compat.md': `---
kind: database
database:
  properties:
    - id: score
      name: Score
      type: number
  views:
    - id: tbl
      name: Table
      type: table
---
# Compat
`,
      'Compat/Item.md': '---\nScore: 30\n---\n',
      'WrongType.md': `---
kind: database
database:
  properties:
    - id: score
      name: Score
      type: text
  views:
    - id: tbl
      name: Table
      type: table
---
# WrongType
`,
      'WrongType/Item.md': '---\nScore: high\n---\n',
      'Host.md': `# Host

${encodePolarisDadosViewMarker(viewFilterGroup)}

${encodePolarisDadosViewMarker(viewLayoutOnly)}
`,
      '.morrow/workspace.json': JSON.stringify({
        version: 1,
        pages: {
          'Source.md': { id: dbSrcId, created: 1, order: 0 },
          'Source/Item.md': { id: 'row-s1', parent: dbSrcId, created: 2, order: 0 },
          'Compat.md': { id: dbCompatId, created: 3, order: 1 },
          'Compat/Item.md': { id: 'row-c1', parent: dbCompatId, created: 4, order: 0 },
          'WrongType.md': { id: dbWrongTypeId, created: 5, order: 2 },
          'WrongType/Item.md': { id: 'row-w1', parent: dbWrongTypeId, created: 6, order: 0 },
          'Host.md': { id: hostId, created: 7, order: 3 },
        },
      }),
      '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
    });

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const beforeHost = vault.text('Host.md')!;

    // 1. Programmatic refusal for filterGroups type mismatch and layout-only missing column
    expect(
      changeLinkedViewSource({
        session,
        pageId: hostId,
        viewId: viewFilterGroup.viewId,
        targetDatabaseId: dbWrongTypeId,
      }),
    ).toMatchObject({
      ok: false,
      code: 'incompatible-schema',
      assessment: { filterIssue: { kind: 'not-numeric', propertyId: 'score', actualType: 'text' } },
    });

    expect(
      changeLinkedViewSource({
        session,
        pageId: hostId,
        viewId: viewLayoutOnly.viewId,
        targetDatabaseId: dbCompatId,
      }),
    ).toMatchObject({
      ok: false,
      code: 'incompatible-schema',
      assessment: { missingColumns: [{ propertyId: 'extra', propertyName: 'Extra' }] },
    });
    expect(vault.text('Host.md')).toBe(beforeHost);

    // 2. UI blocks both incompatible switches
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
    await waitForSelector(noteHost, '.polaris-dados-linked-provider-root');

    const roots = noteHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root');
    const fgRoot = roots[0]!;
    await act(async () => {
      fgRoot.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
    });
    await act(async () => {
      fgRoot.querySelector<HTMLButtonElement>('button[data-action="view-change-source-toggle"]')!.click();
    });
    const fgSelect = fgRoot.querySelector<HTMLSelectElement>('select[data-action="view-source-target"]')!;
    const fgConfirm = fgRoot.querySelector<HTMLButtonElement>('button[data-action="view-source-confirm"]')!;
    await act(async () => {
      fgSelect.value = dbWrongTypeId;
      fgSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(fgRoot.querySelector('[data-view-source-blocked="true"]')).not.toBeNull();
    expect(fgConfirm.disabled).toBe(true);

    // Switch FG view to Compat -> allowed and leaves no orphan metadata
    await act(async () => {
      fgSelect.value = dbCompatId;
      fgSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(fgConfirm.disabled).toBe(false);
    await act(async () => {
      fgConfirm.click();
    });
    await flushTicks(6);

    // Layout-only view switched to WrongType via UI is blocked because `extra` is missing in WrongType
    const layoutRoot = noteHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root')[1]!;
    await act(async () => {
      layoutRoot.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
    });
    await act(async () => {
      layoutRoot.querySelector<HTMLButtonElement>('button[data-action="view-change-source-toggle"]')!.click();
    });
    const layoutSelect = layoutRoot.querySelector<HTMLSelectElement>('select[data-action="view-source-target"]')!;
    const layoutConfirm = layoutRoot.querySelector<HTMLButtonElement>('button[data-action="view-source-confirm"]')!;
    await act(async () => {
      layoutSelect.value = dbCompatId;
      layoutSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(layoutRoot.querySelector('[data-view-source-blocked="true"]')?.textContent).toContain('Extra');
    expect(layoutConfirm.disabled).toBe(true);

    expect(await session.flush()).toBe(true);
    const savedMarkers = [
      ...vault.text('Host.md')!.matchAll(/<!-- morrow:polaris-dados-view:v1:[A-Za-z0-9_-]+ -->/g),
    ];
    const migratedFg = decodePolarisDadosViewMarker(savedMarkers[0]![0]!);
    expect(migratedFg).toMatchObject({ viewId: viewFilterGroup.viewId, sourceDatabaseId: dbCompatId });
    expect(migratedFg?.hiddenColumns).toBeUndefined();
    expect(migratedFg?.columnWidths).toBeUndefined();
    expect(migratedFg?.columnAlign).toBeUndefined();
    expect(migratedFg?.columnWrap).toBeUndefined();
  });
});
