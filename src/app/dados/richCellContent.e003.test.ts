// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { applyCommand } from '../../core/commands';
import { formatValue, matchesFilter, matchesSearch } from '../../core/database';
import {
  encodePolarisDadosViewMarker,
  polarisDadosFilterOperatorsForType,
} from '../../core/polarisDadosView';
import type { PolarisDadosViewData } from '../../core/polarisDadosView';
import { referencedFileIds } from '../../core/portability';
import { planPropertyConversion } from '../../core/propertyConversion';
import {
  parseRichCellDoc,
  richCellPlainText,
  summarizeRichCell,
  validateRichCellMarkdown,
  validateSafeRichLinkHref,
} from '../../core/richCell';
import { findUnrepresentablePageContent, hasUnrepresentableDatabaseSchema } from '../../core/vault/compatibility';
import { readProperty, writeProperty } from '../../core/vault/pageFile';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { resolveBulkValue } from '../components/database/BulkEdit';
import { DatabaseView } from '../components/database/DatabaseView';
import { formValues } from '../components/database/FormView';
import { propertyTypeOptions } from '../components/database/formatCatalogs';
import { PageEditor } from '../editor/PageEditor';
import { t } from '../i18n';
import { propLabel } from '../i18n/labels';
import { setPreferences } from '../platform/preferences';
import { createDataApi } from '../plugins/dataApi';
import {
  clearPropertyHistory,
  propertyChangeCount,
  setSession,
  stepProperties,
  useWorkspace,
} from '../workspace';
import { evaluateSavedFilterGroups } from './linkedViewFilters';
import { providerMessages } from './locale';

let seq = 0;
const newId = () => `e003-rich-${++seq}`;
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
  for (let i = 0; i < 60; i++) {
    const found = root.querySelector<T>(selector);
    if (found) return found;
    await flushTicks(1);
  }
  throw new Error(`Timed out waiting for selector: ${selector}`);
}

function setTextControlValue(
  control: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const proto =
    control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(control, value);
  control.dispatchEvent(new Event('input', { bubbles: true }));
  control.dispatchEvent(new Event('change', { bubbles: true }));
}

function makeRichVault(extraFiles: Record<string, string> = {}) {
  const dbId = 'db-projects';
  const rowAlphaId = 'row-alpha';
  const rowBetaId = 'row-beta';
  const hostId = 'note-overview';

  const dbMarkdown = `---
# Preserve database comment
kind: database
customDbKey: projects-rich-v1
database:
  properties:
    - id: summary
      name: Summary
      type: richText
    - id: notes
      name: Notes
      type: text
    - id: pic
      name: Picture
      type: image
    - id: website
      name: Website
      type: url
  views:
    - id: tbl
      name: Table
      type: table
    - id: gal
      name: Gallery
      type: gallery
---
# Projects DB
`;

  const rowAlphaMarkdown = `---
# Keep alpha comment
customRowKey: alpha-preserve
anchor: &alphaRich
  flag: r1
mirror: *alphaRich
Notes: Plain alpha notes
---
Alpha page body.
`;

  const betaRich = [
    'Beta overview with [Spec](https://example.com/spec)',
    '',
    '- Bullet one',
    '- Bullet two',
    '',
    '1. Step first',
    '2. Step second',
    '',
    '![Diagram](media/diagram.svg)',
  ].join('\n');

  const rowBetaMarkdown = `---
Summary: |
${betaRich
  .split('\n')
  .map((line) => (line ? `  ${line}` : ''))
  .join('\n')}
Notes: Plain beta notes
---
Beta page body.
`;

  const linkedView: PolarisDadosViewData = {
    version: 1,
    viewId: 'lv-projects',
    sourceDatabaseId: dbId,
    title: 'Linked Projects',
    columnOrder: [],
    filter: null,
  };

  const hostMarkdown = `---
kind: page
---
# Overview

${encodePolarisDadosViewMarker(linkedView)}
`;

  const createdAt = Date.UTC(2026, 6, 1, 9, 0, 0);
  const vault = new MemoryVault({
    'Projects.md': dbMarkdown,
    'Projects/Alpha.md': rowAlphaMarkdown,
    'Projects/Beta.md': rowBetaMarkdown,
    'Overview.md': hostMarkdown,
    'attachments/hero.png': 'PNG-HERO-BYTES',
    'media/diagram.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    'docs/spec.pdf': 'PDF-BYTES',
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Projects.md': { id: dbId, created: createdAt, order: 0 },
        'Projects/Alpha.md': { id: rowAlphaId, parent: dbId, created: createdAt, order: 0 },
        'Projects/Beta.md': { id: rowBetaId, parent: dbId, created: createdAt, order: 1 },
        'Overview.md': { id: hostId, created: createdAt, order: 1 },
      },
    }),
    ...extraFiles,
  });

  return { vault, dbId, rowAlphaId, rowBetaId, hostId, betaRich };
}

afterEach(async () => {
  clearPropertyHistory();
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    cleanup?.();
  }
  document.body.innerHTML = '';
  await flushTicks(2);
});

describe('E003-G62 (#376 · PAR-019): expanded rich cell editor across Origin and PolarisDadosView', () => {
  it('edits and saves paragraph, bullet/ordered lists, vault image, and safe link across Origin and PolarisDadosView with undo/redo and YAML preservation', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const { vault, dbId, rowAlphaId, rowBetaId, hostId } = makeRichVault();

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    expect(session.getState().pages[rowBetaId]!.properties['summary']).toContain('Beta overview');

    // Mount Origin DatabaseView
    const originHost = document.createElement('div');
    document.body.appendChild(originHost);
    const originRoot = createRoot(originHost);
    cleanups.push(() => act(() => originRoot.unmount()));
    await act(async () => {
      originRoot.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
    });
    await flushTicks(6);

    // Mount PolarisDadosView inside Overview.md
    const linkedHost = document.createElement('div');
    document.body.appendChild(linkedHost);
    const linkedRoot = createRoot(linkedHost);
    cleanups.push(() => act(() => linkedRoot.unmount()));
    await act(async () => {
      linkedRoot.render(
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
    const lvRoot = await waitForSelector<HTMLElement>(linkedHost, '.polaris-dados-linked-provider-root');
    await flushTicks(6);

    // 1) Open expanded rich editor on Alpha in Origin
    const alphaEditBtn = originHost.querySelector<HTMLButtonElement>(
      `button[data-action="rich-edit"][data-row-id="${rowAlphaId}"][data-prop-id="summary"]`,
    )!;
    await act(async () => {
      alphaEditBtn.click();
    });
    const modal = await waitForSelector<HTMLElement>(document.body, '[data-rich-cell-modal="true"]');

    // Compose paragraph
    const paraArea = modal.querySelector<HTMLTextAreaElement>('textarea[data-rich-block-kind="paragraph"]')!;
    await act(async () => {
      paraArea.focus();
      setTextControlValue(paraArea, 'Alpha kickoff notes');
    });

    // Insert safe link via Link Composer
    const toggleLinkBtn = modal.querySelector<HTMLButtonElement>('button[data-action="rich-toggle-link-composer"]')!;
    await act(async () => {
      toggleLinkBtn.click();
    });
    const linkLabel = modal.querySelector<HTMLInputElement>('input[data-rich-link-label="true"]')!;
    const linkUrl = modal.querySelector<HTMLInputElement>('input[data-rich-link-url="true"]')!;
    const insertLink = modal.querySelector<HTMLButtonElement>('button[data-action="rich-insert-link"]')!;
    await act(async () => {
      setTextControlValue(linkLabel, 'Morrow Docs');
      setTextControlValue(linkUrl, 'https://morrow.example/docs');
    });
    await act(async () => {
      insertLink.click();
    });

    // Add bullet list
    await act(async () => {
      modal.querySelector<HTMLButtonElement>('button[data-action="rich-add-bullet-list"]')!.click();
    });
    const bulletArea = modal.querySelector<HTMLTextAreaElement>('textarea[data-rich-block-kind="bulletList"]')!;
    await act(async () => {
      setTextControlValue(bulletArea, 'Task one\nTask two');
    });

    // Add ordered list
    await act(async () => {
      modal.querySelector<HTMLButtonElement>('button[data-action="rich-add-ordered-list"]')!.click();
    });
    const orderedArea = modal.querySelector<HTMLTextAreaElement>('textarea[data-rich-block-kind="orderedList"]')!;
    await act(async () => {
      setTextControlValue(orderedArea, 'Step A\nStep B');
    });

    // Add vault image via picker
    await act(async () => {
      modal.querySelector<HTMLButtonElement>('button[data-action="rich-add-image"]')!.click();
    });
    await flushTicks(4);
    const heroOpt = await waitForSelector<HTMLButtonElement>(modal, 'button[data-rich-image-option="attachments/hero.png"]');
    await act(async () => {
      heroOpt.click();
    });
    const altInput = modal.querySelector<HTMLInputElement>('input[data-rich-image-alt="true"]')!;
    await act(async () => {
      setTextControlValue(altInput, 'Hero banner');
    });
    await flushTicks(4);

    // Live preview renders paragraph, bullet list, ordered list, safe link, and vault image
    const livePreview = modal.querySelector<HTMLElement>('[data-rich-live-preview="true"]')!;
    expect(livePreview.querySelector('p')?.textContent).toContain('Alpha kickoff notes');
    expect(livePreview.querySelector('a[href="https://morrow.example/docs"]')?.textContent).toBe('Morrow Docs');
    expect(livePreview.querySelectorAll('ul li').length).toBe(2);
    expect(livePreview.querySelectorAll('ol li').length).toBe(2);
    expect(livePreview.querySelector<HTMLImageElement>('img')?.getAttribute('src')).toBe('memory://attachments/hero.png');

    // Save from Origin
    await act(async () => {
      modal.querySelector<HTMLButtonElement>('button[data-action="rich-save"]')!.click();
    });
    await session.flush();
    await flushTicks(6);
    expect(document.body.querySelector('[data-rich-cell-modal="true"]')).toBeNull();

    const savedValue = session.getState().pages[rowAlphaId]!.properties['summary'] as string;
    const savedDoc = parseRichCellDoc(savedValue);
    expect(savedDoc.content?.map((n) => n.type)).toEqual(['paragraph', 'bulletList', 'orderedList', 'image']);

    // Verify PolarisDadosView displays readable preview and reopens full structure
    const lvAlphaRow = lvRoot.querySelector<HTMLElement>(`tr[data-row-id="${rowAlphaId}"]`)!;
    const lvPreview = lvAlphaRow.querySelector<HTMLElement>('td[data-field="summary"] [data-rich-preview="true"]')!;
    expect(lvPreview.textContent).toContain('Alpha kickoff notes');
    expect(lvPreview.dataset.richLists).toBe('2');
    expect(lvPreview.dataset.richImages).toBe('1');
    expect(lvPreview.dataset.richLinks).toBe('1');

    // Open expanded rich editor inside PolarisDadosView
    const lvEditBtn = lvAlphaRow.querySelector<HTMLButtonElement>('td[data-field="summary"] button[data-action="edit"]')!;
    await act(async () => {
      lvEditBtn.click();
    });
    const lvModal = await waitForSelector<HTMLElement>(document.body, '[data-rich-cell-modal="true"]');
    expect(lvModal.querySelector<HTMLTextAreaElement>('textarea[data-rich-block-kind="paragraph"]')?.value).toContain(
      'Alpha kickoff notes',
    );
    expect(lvModal.querySelector<HTMLTextAreaElement>('textarea[data-rich-block-kind="bulletList"]')?.value).toBe(
      'Task one\nTask two',
    );
    expect(lvModal.querySelector<HTMLTextAreaElement>('textarea[data-rich-block-kind="orderedList"]')?.value).toBe(
      'Step A\nStep B',
    );
    expect(lvModal.querySelector<HTMLInputElement>('input[data-rich-image-path="true"]')?.value).toBe(
      'attachments/hero.png',
    );

    // Edit in PolarisDadosView and Save
    const lvPara = lvModal.querySelector<HTMLTextAreaElement>('textarea[data-rich-block-kind="paragraph"]')!;
    await act(async () => {
      setTextControlValue(lvPara, 'Edited in linked view [Morrow Docs](https://morrow.example/docs)');
    });
    await act(async () => {
      lvModal.querySelector<HTMLButtonElement>('button[data-action="rich-save"]')!.click();
    });
    await session.flush();
    await flushTicks(6);

    const editedValue = session.getState().pages[rowAlphaId]!.properties['summary'] as string;
    expect(editedValue).toContain('Edited in linked view');
    expect(originHost.querySelector(`button[data-action="rich-edit"][data-row-id="${rowAlphaId}"]`)?.textContent).toContain(
      'Edited in linked view',
    );

    // Undo / Redo in PolarisDadosView (Ctrl+Z / Ctrl+Shift+Z)
    await act(async () => {
      lvRoot.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    });
    await session.flush();
    await flushTicks(6);
    expect(session.getState().pages[rowAlphaId]!.properties['summary']).toBe(savedValue);

    await act(async () => {
      lvRoot.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true }),
      );
    });
    await session.flush();
    await flushTicks(6);
    expect(session.getState().pages[rowAlphaId]!.properties['summary']).toBe(editedValue);

    // Undo / Redo via Origin property history
    await act(async () => {
      expect(stepProperties('undo')).toBe(true);
    });
    await session.flush();
    await flushTicks(4);
    expect(session.getState().pages[rowAlphaId]!.properties['summary']).toBeUndefined();

    await act(async () => {
      expect(stepProperties('redo')).toBe(true);
    });
    await session.flush();
    await flushTicks(4);
    expect(session.getState().pages[rowAlphaId]!.properties['summary']).toBe(savedValue);

    // Unknown YAML comments/anchors preserved and structure survives reopen
    const alphaDisk = vault.text('Projects/Alpha.md')!;
    expect(alphaDisk).toContain('# Keep alpha comment');
    expect(alphaDisk).toContain('customRowKey: alpha-preserve');
    expect(alphaDisk).toContain('anchor: &alphaRich');
    expect(alphaDisk).toContain('mirror: *alphaRich');

    await session.close();
    const reopened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopened.ok) throw new Error(reopened.error);
    const reopenedSession = reopened.value;
    cleanups.push(() => void reopenedSession.close());

    const reloadedSummary = reopenedSession.getState().pages[rowAlphaId]!.properties['summary'] as string;
    const reloadedDoc = parseRichCellDoc(reloadedSummary);
    expect(reloadedDoc.content?.map((n) => n.type)).toEqual(['paragraph', 'bulletList', 'orderedList', 'image']);
  });

  it('Cancel and Escape close the expanded editor without dispatching commands, dirtying history, or changing disk bytes', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const { vault, dbId, rowAlphaId, rowBetaId, hostId } = makeRichVault();

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const alphaBytesBefore = vault.text('Projects/Alpha.md')!;
    const betaBytesBefore = vault.text('Projects/Beta.md')!;
    const initialHistoryCount = propertyChangeCount();

    const originHost = document.createElement('div');
    document.body.appendChild(originHost);
    const originRoot = createRoot(originHost);
    cleanups.push(() => act(() => originRoot.unmount()));
    await act(async () => {
      originRoot.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
    });
    await flushTicks(6);

    const linkedHost = document.createElement('div');
    document.body.appendChild(linkedHost);
    const linkedRoot = createRoot(linkedHost);
    cleanups.push(() => act(() => linkedRoot.unmount()));
    await act(async () => {
      linkedRoot.render(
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
    const lvRoot = await waitForSelector<HTMLElement>(linkedHost, '.polaris-dados-linked-provider-root');
    await flushTicks(6);

    // Origin: edit draft & Cancel
    await act(async () => {
      originHost
        .querySelector<HTMLButtonElement>(`button[data-action="rich-edit"][data-row-id="${rowAlphaId}"]`)!
        .click();
    });
    let modal = await waitForSelector<HTMLElement>(document.body, '[data-rich-cell-modal="true"]');
    await act(async () => {
      setTextControlValue(modal.querySelector<HTMLTextAreaElement>('textarea[data-rich-block-kind="paragraph"]')!, 'Unsaved draft');
    });
    await act(async () => {
      modal.querySelector<HTMLButtonElement>('button[data-action="rich-cancel"]')!.click();
    });
    await session.flush();
    await flushTicks(4);

    expect(document.body.querySelector('[data-rich-cell-modal="true"]')).toBeNull();
    expect(vault.text('Projects/Alpha.md')).toBe(alphaBytesBefore);
    expect(propertyChangeCount()).toBe(initialHistoryCount);

    // Origin: edit draft & Escape
    await act(async () => {
      originHost
        .querySelector<HTMLButtonElement>(`button[data-action="rich-edit"][data-row-id="${rowBetaId}"]`)!
        .click();
    });
    modal = await waitForSelector<HTMLElement>(document.body, '[data-rich-cell-modal="true"]');
    await act(async () => {
      modal.querySelector<HTMLButtonElement>('button[data-action="rich-clear"]')!.click();
    });
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await session.flush();
    await flushTicks(4);

    expect(document.body.querySelector('[data-rich-cell-modal="true"]')).toBeNull();
    expect(vault.text('Projects/Beta.md')).toBe(betaBytesBefore);
    expect(propertyChangeCount()).toBe(initialHistoryCount);

    // PolarisDadosView: edit draft (including Clear) & Cancel + Escape
    const lvAlphaEdit = lvRoot.querySelector<HTMLButtonElement>(
      `tr[data-row-id="${rowAlphaId}"] td[data-field="summary"] button[data-action="edit"]`,
    )!;
    await act(async () => {
      lvAlphaEdit.click();
    });
    modal = await waitForSelector<HTMLElement>(document.body, '[data-rich-cell-modal="true"]');
    await act(async () => {
      setTextControlValue(modal.querySelector<HTMLTextAreaElement>('textarea[data-rich-block-kind="paragraph"]')!, 'Linked unsaved');
    });
    await act(async () => {
      modal.querySelector<HTMLButtonElement>('button[data-action="rich-cancel"]')!.click();
    });
    await session.flush();
    await flushTicks(4);
    expect(vault.text('Projects/Alpha.md')).toBe(alphaBytesBefore);

    const lvBetaEdit = lvRoot.querySelector<HTMLButtonElement>(
      `tr[data-row-id="${rowBetaId}"] td[data-field="summary"] button[data-action="edit"]`,
    )!;
    await act(async () => {
      lvBetaEdit.click();
    });
    modal = await waitForSelector<HTMLElement>(document.body, '[data-rich-cell-modal="true"]');
    await act(async () => {
      modal.querySelector<HTMLButtonElement>('button[data-action="rich-clear"]')!.click();
    });
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await session.flush();
    await flushTicks(4);
    expect(vault.text('Projects/Beta.md')).toBe(betaBytesBefore);

    const api = createDataApi({
      session,
      ownerIsActive: () => !session.isClosed,
      isProviderActive: () => true,
      isHostReadonly: () => false,
      registerCleanup: () => {},
    });
    const snap = api.snapshot(dbId);
    if (snap.status !== 'ready') throw new Error('Expected ready snapshot');
    expect(snap.history).toEqual({ canUndo: false, canRedo: false });
  });

  it('blocks unsafe links and images, supports readonly expanded viewing, and respects #357 protection', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const { vault, dbId, rowAlphaId, rowBetaId, hostId } = makeRichVault({
      'ProtectedNote.md': `---
kind: page
---
# Protected Host

<!-- morrow:polaris-dados-view:v1:broken -->
`,
      'ProtectedDb.md': `---
kind: database
polarisDados:
  unsupported: true
database:
  properties:
    - id: summary
      name: Summary
      type: richText
  views:
    - id: tbl
      name: Table
      type: table
---
# Protected DB
`,
      'HostileReadonly.md': `---
title: Hostile Readonly DB
kind: database
database:
  properties:
    - id: summary
      name: Summary
      type: richText
  views:
    - id: tbl
      name: Table
      type: table
---
# Hostile Readonly DB
`,
      'HostileReadonly/Row1.md': `---
Summary: |
  Protected rich paragraph with [Safe](https://example.com) and [Evil](javascript:alert(1))

  ![Evil](../outside.png)
---
Hostile row body.
`,
    });

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    // Validate scheme & path blocking across core, commands, and DataApi
    for (const badHref of ['javascript:alert(1)', 'data:text/html,<script>', 'file:///etc/passwd', 'vbscript:msgbox(1)']) {
      expect(validateSafeRichLinkHref(badHref).ok).toBe(false);
      const badMd = `Unsafe [click](${badHref})`;
      expect(validateRichCellMarkdown(badMd).ok).toBe(false);
      const cmdRes = applyCommand(session.getState(), {
        type: 'page.setProperties',
        id: rowAlphaId,
        values: { summary: badMd },
        now: Date.now(),
      });
      expect(cmdRes.ok).toBe(false);
    }

    for (const badImg of ['../outside.png', 'C:\\Windows\\win.ini', '/etc/passwd', 'https://evil.example/x.png', '.morrow/workspace.json']) {
      const badMd = `![bad](${badImg})`;
      expect(validateRichCellMarkdown(badMd).ok).toBe(false);
      const cmdRes = applyCommand(session.getState(), {
        type: 'page.setProperties',
        id: rowAlphaId,
        values: { summary: badMd },
        now: Date.now(),
      });
      expect(cmdRes.ok).toBe(false);
    }

    const dataApi = createDataApi({
      session,
      ownerIsActive: () => !session.isClosed,
      isProviderActive: () => true,
      isHostReadonly: () => false,
      registerCleanup: () => {},
    });
    const snap = dataApi.snapshot(dbId);
    if (snap.status !== 'ready') throw new Error('Expected ready snapshot');
    expect(
      dataApi.patchRichTextCell!({
        databaseId: dbId,
        rowId: rowAlphaId,
        propertyId: 'summary',
        value: '[xss](javascript:alert(1))',
        expectedRevision: snap.revision,
      }).status,
    ).toBe('error');
    expect(
      dataApi.patchRichTextCell!({
        databaseId: dbId,
        rowId: rowAlphaId,
        propertyId: 'summary',
        value: '![evil](../secret.png)',
        expectedRevision: snap.revision,
      }).status,
    ).toBe('error');

    // UI modal blocks unsafe link insertion and unsafe image save without changing disk
    const originHost = document.createElement('div');
    document.body.appendChild(originHost);
    const originRoot = createRoot(originHost);
    cleanups.push(() => act(() => originRoot.unmount()));
    await act(async () => {
      originRoot.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
    });
    await flushTicks(6);

    const alphaBefore = vault.text('Projects/Alpha.md')!;
    await act(async () => {
      originHost
        .querySelector<HTMLButtonElement>(`button[data-action="rich-edit"][data-row-id="${rowAlphaId}"]`)!
        .click();
    });
    let modal = await waitForSelector<HTMLElement>(document.body, '[data-rich-cell-modal="true"]');
    await act(async () => {
      modal.querySelector<HTMLButtonElement>('button[data-action="rich-toggle-link-composer"]')!.click();
    });
    await act(async () => {
      setTextControlValue(modal.querySelector<HTMLInputElement>('input[data-rich-link-label="true"]')!, 'Bad');
      setTextControlValue(modal.querySelector<HTMLInputElement>('input[data-rich-link-url="true"]')!, 'javascript:alert(1)');
    });
    await act(async () => {
      modal.querySelector<HTMLButtonElement>('button[data-action="rich-insert-link"]')!.click();
    });
    expect(modal.querySelector<HTMLElement>('[data-rich-error="true"]')?.hidden).toBe(false);
    expect(modal.querySelector('a[href^="javascript:"]')).toBeNull();

    // Unsafe image path blocks Save
    await act(async () => {
      modal.querySelector<HTMLButtonElement>('button[data-action="rich-add-image"]')!.click();
    });
    await act(async () => {
      setTextControlValue(modal.querySelector<HTMLInputElement>('input[data-rich-image-path="true"]')!, '../outside.png');
    });
    await act(async () => {
      modal.querySelector<HTMLButtonElement>('button[data-action="rich-save"]')!.click();
    });
    expect(modal.querySelector<HTMLElement>('[data-rich-error="true"]')?.hidden).toBe(false);
    expect(document.body.querySelector('[data-rich-cell-modal="true"]')).not.toBeNull();
    await act(async () => {
      modal.querySelector<HTMLButtonElement>('button[data-action="rich-cancel"]')!.click();
    });
    expect(vault.text('Projects/Alpha.md')).toBe(alphaBefore);

    // Readonly mode: allows viewing rich expanded content without write controls
    await act(async () => {
      setPreferences({ locale: 'en', readingMode: true });
      originRoot.render(createElement(LiveDatabaseView, { id: dbId, editable: false }));
    });
    const linkedHost = document.createElement('div');
    document.body.appendChild(linkedHost);
    const linkedRoot = createRoot(linkedHost);
    cleanups.push(() => act(() => linkedRoot.unmount()));
    await act(async () => {
      linkedRoot.render(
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
    const lvRoot = await waitForSelector<HTMLElement>(linkedHost, '.polaris-dados-linked-provider-root');
    await flushTicks(6);

    const betaBefore = vault.text('Projects/Beta.md')!;
    const lvBetaView = lvRoot.querySelector<HTMLButtonElement>(
      `tr[data-row-id="${rowBetaId}"] td[data-field="summary"] button[data-action="rich-view"]`,
    )!;
    await act(async () => {
      lvBetaView.click();
    });
    modal = await waitForSelector<HTMLElement>(document.body, '[data-rich-cell-modal="true"]');
    expect(modal.querySelector('[data-rich-readonly="true"]')).not.toBeNull();
    expect(modal.querySelector('button[data-action="rich-save"]')).toBeNull();
    const roView = modal.querySelector<HTMLElement>('[data-rich-readonly-view="true"]')!;
    expect(roView.textContent).toContain('Beta overview');
    expect(roView.querySelector('a[href="https://example.com/spec"]')).not.toBeNull();
    expect(roView.querySelectorAll('ul li').length).toBe(2);
    expect(roView.querySelectorAll('ol li').length).toBe(2);
    await flushTicks(4);
    expect(roView.querySelector<HTMLImageElement>('img')?.getAttribute('src')).toBe('memory://media/diagram.svg');
    await act(async () => {
      modal.querySelector<HTMLButtonElement>('button[data-action="rich-close"]')!.click();
    });
    expect(vault.text('Projects/Beta.md')).toBe(betaBefore);

    // #357 protection remains intact on unrepresentable content and readonly view sanitizes hostile disk markdown
    const protectedNoteId = Object.keys(session.getState().pages).find((id) =>
      session.getState().pages[id]?.title === 'ProtectedNote',
    )!;
    const protectedDbId = Object.keys(session.getState().pages).find((id) =>
      session.getState().pages[id]?.title === 'ProtectedDb',
    )!;
    expect(session.protectedReasons.has(protectedNoteId)).toBe(true);
    expect(session.protectedReasons.has(protectedDbId)).toBe(true);

    const protectedNoteBefore = vault.text('ProtectedNote.md')!;
    const protectedDbBefore = vault.text('ProtectedDb.md')!;
    expect(
      session.execute({
        type: 'page.setProperties',
        id: protectedDbId,
        values: { summary: 'Attempted overwrite' },
        now: Date.now(),
      }).ok,
    ).toBe(false);
    expect(vault.text('ProtectedNote.md')).toBe(protectedNoteBefore);
    expect(vault.text('ProtectedDb.md')).toBe(protectedDbBefore);

    const hostileDbId = Object.keys(session.getState().pages).find((id) =>
      session.getState().pages[id]?.title === 'Hostile Readonly DB',
    )!;
    const hostileRowId = Object.keys(session.getState().pages).find(
      (id) => session.getState().pages[id]?.parentId === hostileDbId,
    )!;
    const hostileBefore = vault.text('HostileReadonly/Row1.md')!;
    const hostileHost = document.createElement('div');
    document.body.appendChild(hostileHost);
    const hostileRoot = createRoot(hostileHost);
    cleanups.push(() => act(() => hostileRoot.unmount()));
    await act(async () => {
      hostileRoot.render(createElement(LiveDatabaseView, { id: hostileDbId, editable: false }));
    });
    await flushTicks(4);

    await act(async () => {
      hostileHost
        .querySelector<HTMLButtonElement>(`button[data-action="rich-view"][data-row-id="${hostileRowId}"]`)!
        .click();
    });
    const hostileModal = await waitForSelector<HTMLElement>(document.body, '[data-rich-cell-modal="true"]');
    expect(hostileModal.querySelector('[data-rich-readonly="true"]')).not.toBeNull();
    expect(hostileModal.querySelector('a[href="https://example.com"]')).not.toBeNull();
    expect(hostileModal.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(hostileModal.querySelector('img')).toBeNull();
    await act(async () => {
      hostileModal.querySelector<HTMLButtonElement>('button[data-action="rich-close"]')!.click();
    });
    expect(vault.text('HostileReadonly/Row1.md')).toBe(hostileBefore);
  });

  it('supports searchable creation, #357 guards, propertyConversion, filterGroups, FormView/BulkEdit, portability, and pt/en/es translations', async () => {
    const { vault, dbId, rowAlphaId, rowBetaId, betaRich } = makeRichVault();

    // #357 guards accept richText schema
    expect(findUnrepresentablePageContent(vault.text('Projects.md')!)).toBeNull();
    expect(hasUnrepresentableDatabaseSchema(vault.text('Projects.md')!)).toBe(false);

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    // Searchable property creation catalog
    const catalog = propertyTypeOptions();
    const richOpt = catalog.find((item) => item.value === 'richText');
    expect(richOpt).toBeDefined();
    expect(richOpt!.keywords?.toLowerCase()).toContain('texto rico');
    expect(richOpt!.keywords?.toLowerCase()).toContain('contenido enriquecido');

    // YAML codec round-trip
    const richProp = session.getState().pages[dbId]!.database!.properties[0]!;
    expect(readProperty(richProp, betaRich, newId).value).toBe(betaRich);
    expect(writeProperty(richProp, betaRich)).toBe(betaRich);

    // Portability tracks vault images referenced inside richText cells
    const referenced = referencedFileIds(session.getState());
    expect(referenced.has('media/diagram.svg')).toBe(true);

    // Origin filter & search & formatValue
    const db = session.getState().pages[dbId]!.database!;
    const betaPage = session.getState().pages[rowBetaId]!;
    expect(formatValue(richProp, betaRich)).toContain('Beta overview');
    expect(matchesFilter(betaPage, { id: 'f1', prop: 'summary', op: 'contains', value: 'Bullet two' }, db)).toBe(
      true,
    );
    expect(matchesSearch(betaPage, 'diagram.svg', db)).toBe(true);
    expect(matchesSearch(betaPage, 'https://example.com/spec', db)).toBe(true);

    // filterGroups in PolarisDadosView
    expect(polarisDadosFilterOperatorsForType('richText')).toContain('contains');
    const api = createDataApi({
      session,
      ownerIsActive: () => !session.isClosed,
      isProviderActive: () => true,
      isHostReadonly: () => false,
      registerCleanup: () => {},
    });
    const snap = api.snapshot(dbId);
    if (snap.status !== 'ready') throw new Error('Expected ready snapshot');
    const filtered = evaluateSavedFilterGroups(
      snap.rows,
      {
        filterGroups: {
          combinator: 'and',
          groups: [
            {
              id: 'g1',
              combinator: 'and',
              rules: [{ propertyId: 'summary', op: 'contains', value: 'Step second' }],
            },
          ],
        },
      },
      snap.schema.properties,
    );
    expect(filtered.rows.map((r) => r.id)).toEqual([rowBetaId]);

    // propertyConversion: text -> richText, image -> richText, url -> richText, richText -> text
    session.execute({
      type: 'page.setProperties',
      id: rowAlphaId,
      values: {
        notes: '[bad](javascript:alert(1))',
        pic: 'attachments/hero.png',
        website: 'https://morrow.example',
      },
      now: Date.now(),
    });
    session.execute({
      type: 'page.setProperties',
      id: rowBetaId,
      values: {
        notes: 'Valid paragraph\n\n- List item',
        website: 'javascript:alert(1)',
      },
      now: Date.now(),
    });

    const textToRich = planPropertyConversion({
      state: session.getState(),
      databaseId: dbId,
      propertyId: 'notes',
      targetType: 'richText',
      newId,
      now: Date.now(),
      confirmLoss: true,
    });
    expect(textToRich.ok).toBe(true);
    if (textToRich.ok) {
      const alphaConv = textToRich.preview.rows.find((r) => r.rowId === rowAlphaId)!;
      const betaConv = textToRich.preview.rows.find((r) => r.rowId === rowBetaId)!;
      expect(alphaConv.status).toBe('incompatible');
      expect(betaConv.status).toBe('converted');
    }

    const imageToRich = planPropertyConversion({
      state: session.getState(),
      databaseId: dbId,
      propertyId: 'pic',
      targetType: 'richText',
      newId,
      now: Date.now(),
    });
    expect(imageToRich.ok).toBe(true);
    if (imageToRich.ok) {
      expect(imageToRich.preview.rows.find((r) => r.rowId === rowAlphaId)!.afterValue).toBe(
        '![hero.png](attachments/hero.png)',
      );
    }

    const urlToRich = planPropertyConversion({
      state: session.getState(),
      databaseId: dbId,
      propertyId: 'website',
      targetType: 'richText',
      newId,
      now: Date.now(),
      confirmLoss: true,
    });
    expect(urlToRich.ok).toBe(true);
    if (urlToRich.ok) {
      expect(urlToRich.preview.rows.find((r) => r.rowId === rowAlphaId)!.afterValue).toBe(
        '[https://morrow.example](https://morrow.example)',
      );
      expect(urlToRich.preview.rows.find((r) => r.rowId === rowBetaId)!.status).toBe('incompatible');
    }

    const richToText = planPropertyConversion({
      state: session.getState(),
      databaseId: dbId,
      propertyId: 'summary',
      targetType: 'text',
      newId,
      now: Date.now(),
    });
    expect(richToText.ok).toBe(true);
    if (richToText.ok) {
      const converted = richToText.preview.rows.find((r) => r.rowId === rowBetaId)!.afterValue as string;
      expect(converted).toBe(richCellPlainText(betaRich));
    }

    // FormView & BulkEdit validate richText safely
    expect(
      formValues([richProp], { summary: 'Safe text [docs](https://morrow.example)' }),
    ).toEqual({ summary: 'Safe text [docs](https://morrow.example)' });
    expect(formValues([richProp], { summary: '[bad](javascript:alert(1))' })).toEqual({});

    expect(
      resolveBulkValue(null, richProp, { kind: 'scalar', text: '- Bulk item', checked: false, optionId: null }),
    ).toBe('- Bulk item');
    expect(
      resolveBulkValue(null, richProp, { kind: 'scalar', text: '![bad](../x.png)', checked: false, optionId: null }),
    ).toBeNull();

    // Verify summarizeRichCell
    expect(summarizeRichCell(betaRich)).toMatchObject({
      hasContent: true,
      paragraphCount: 1,
      listCount: 2,
      imageCount: 1,
      linkCount: 1,
    });

    // pt / en / es translations
    for (const [locale, expectedLabel] of [
      ['pt', 'Texto rico'],
      ['en', 'Rich text'],
      ['es', 'Texto enriquecido'],
    ] as const) {
      setPreferences({ locale, readingMode: false });
      expect(propLabel('richText')).toBe(expectedLabel);
      expect(t('database.richUnsafeLink')).toBeTruthy();
      expect(providerMessages(locale).richAddBulletList).toBeTruthy();
      expect(providerMessages(locale).richUnsafeImage).toBeTruthy();
    }
  });
});
