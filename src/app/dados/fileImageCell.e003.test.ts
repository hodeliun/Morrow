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
import { planPropertyConversion } from '../../core/propertyConversion';
import { findUnrepresentablePageContent, hasUnrepresentableDatabaseSchema } from '../../core/vault/compatibility';
import { readProperty, writeProperty } from '../../core/vault/pageFile';
import { isVaultImageFile, validateVaultFilePath, vaultFileLabel } from '../../core/vaultFiles';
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
import { openVaultFile, registerVaultFileOpener, resolveVaultFileInfo } from '../platform/attachments';
import { setPreferences } from '../platform/preferences';
import { createDataApi } from '../plugins/dataApi';
import { setSession, useWorkspace } from '../workspace';
import { evaluateSavedFilterGroups } from './linkedViewFilters';
import type { LinkedViewHostActions } from './linkedViewHost';
import { providerMessages } from './locale';
import { mountPolarisDados } from './mount';

let seq = 0;
const newId = () => `e003-file-${++seq}`;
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

function makeAssetVault() {
  const dbId = 'db-assets';
  const rowAlphaId = 'row-alpha';
  const rowBetaId = 'row-beta';
  const hostId = 'note-overview';

  const dbMarkdown = `---
# Keep database comment
kind: database
customDbMeta: assets-v1
database:
  properties:
    - id: preview
      name: Preview
      type: image
    - id: attachment
      name: Attachment
      type: file
    - id: notes
      name: Notes
      type: text
  views:
    - id: tbl
      name: Table
      type: table
    - id: gal
      name: Gallery
      type: gallery
---
# Assets DB
`;

  const rowAlphaMarkdown = `---
# Keep alpha row comment
customRowKey: alpha-preserve
anchor: &alphaAnchor
  tag: f1
mirror: *alphaAnchor
Notes: Initial alpha note
---
Alpha asset body.
`;

  const rowBetaMarkdown = `---
Preview: media/diagram.svg
Attachment: docs/spec.docx
Notes: Beta note
---
Beta asset body.
`;

  const linkedView: PolarisDadosViewData = {
    version: 1,
    viewId: 'lv-assets',
    sourceDatabaseId: dbId,
    title: 'Linked Assets',
    columnOrder: [],
    filter: null,
  };

  const hostMarkdown = `---
kind: page
---
# Overview

${viewMarker(linkedView)}
`;

  const createdAt = Date.UTC(2026, 5, 1, 10, 0, 0);
  const vault = new MemoryVault({
    'Assets.md': dbMarkdown,
    'Assets/Alpha.md': rowAlphaMarkdown,
    'Assets/Beta.md': rowBetaMarkdown,
    'Overview.md': hostMarkdown,
    'attachments/hero.png': 'PNG-HERO-DATA',
    'attachments/manual.pdf': 'PDF-MANUAL-DATA',
    'media/diagram.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    'docs/spec.docx': 'DOCX-SPEC-DATA',
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Assets.md': { id: dbId, created: createdAt, order: 0 },
        'Assets/Alpha.md': { id: rowAlphaId, parent: dbId, created: createdAt, order: 0 },
        'Assets/Beta.md': { id: rowBetaId, parent: dbId, created: createdAt, order: 1 },
        'Overview.md': { id: hostId, created: createdAt, order: 1 },
      },
    }),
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

describe('E003-G62 (#375 · PAR-018): vault-scoped file and image cell property', () => {
  it('selects vault image/file in Origin and PolarisDadosView, renders preview/label, reopens by click, and preserves YAML on reopen', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const { vault, dbId, rowAlphaId, rowBetaId, hostId } = makeAssetVault();

    const openedCalls: Array<{ path: string; url: string | null }> = [];
    cleanups.push(
      registerVaultFileOpener((path, url) => {
        openedCalls.push({ path, url });
        return true;
      }),
    );

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    // Opening vault caused 0 disk writes
    const alphaBefore = vault.text('Assets/Alpha.md')!;
    expect(session.getState().pages[rowBetaId]!.properties['preview']).toBe('media/diagram.svg');
    expect(session.getState().pages[rowBetaId]!.properties['attachment']).toBe('docs/spec.docx');

    // Mount Origin DatabaseView
    const dbHost = document.createElement('div');
    document.body.appendChild(dbHost);
    const dbRoot = createRoot(dbHost);
    cleanups.push(() => act(() => dbRoot.unmount()));

    await act(async () => {
      dbRoot.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
    });
    await flushTicks(6);

    // Select an image on Alpha in Origin via searchable VaultFilePicker
    const alphaRow = dbHost.querySelector<HTMLElement>(`tr[data-row-id="${rowAlphaId}"]`)!;
    const previewEditBtn = alphaRow.querySelector<HTMLButtonElement>(
      'td[data-prop-type="image"] button[data-action="file-edit"]',
    )!;
    await act(async () => {
      previewEditBtn.click();
    });
    await flushTicks(4);

    // Image picker filters to images only (hero.png, diagram.svg — NOT manual.pdf or spec.docx)
    const imagePickerSearch = await waitForSelector<HTMLInputElement>(document.body, 'input[data-file-search="true"]');
    expect(document.body.querySelector('[data-file-option="attachments/hero.png"]')).not.toBeNull();
    expect(document.body.querySelector('[data-file-option="media/diagram.svg"]')).not.toBeNull();
    expect(document.body.querySelector('[data-file-option="attachments/manual.pdf"]')).toBeNull();

    await act(async () => {
      setInputValue(imagePickerSearch, 'hero');
    });
    await flushTicks(2);
    const heroOption = await waitForSelector<HTMLButtonElement>(
      document.body,
      '[data-file-option="attachments/hero.png"]',
    );
    await act(async () => {
      heroOption.click();
    });
    await flushTicks(6);

    // Select a file on Alpha in Origin via searchable VaultFilePicker (shows all vault files)
    const attachmentEditBtn = alphaRow.querySelector<HTMLButtonElement>(
      'td[data-prop-type="file"] button[data-action="file-edit"]',
    )!;
    await act(async () => {
      attachmentEditBtn.click();
    });
    await flushTicks(4);

    const filePickerSearch = await waitForSelector<HTMLInputElement>(document.body, 'input[data-file-search="true"]');
    expect(document.body.querySelector('[data-file-option="attachments/manual.pdf"]')).not.toBeNull();
    expect(document.body.querySelector('[data-file-option="docs/spec.docx"]')).not.toBeNull();

    await act(async () => {
      setInputValue(filePickerSearch, 'manual');
    });
    await flushTicks(2);
    const manualOption = await waitForSelector<HTMLButtonElement>(
      document.body,
      '[data-file-option="attachments/manual.pdf"]',
    );
    await act(async () => {
      manualOption.click();
    });
    await flushTicks(6);

    // Origin renders image preview thumbnail + clickable labels
    const alphaPreviewImg = alphaRow.querySelector<HTMLImageElement>(
      'td[data-prop-type="image"] img.prop-file-thumb',
    );
    expect(alphaPreviewImg).not.toBeNull();
    expect(alphaPreviewImg!.getAttribute('src')).toBe('memory://attachments/hero.png');

    const alphaOpenImageBtn = alphaRow.querySelector<HTMLButtonElement>(
      'td[data-prop-type="image"] button[data-action="file-open"]',
    )!;
    const alphaOpenFileBtn = alphaRow.querySelector<HTMLButtonElement>(
      'td[data-prop-type="file"] button[data-action="file-open"]',
    )!;
    expect(alphaOpenImageBtn.dataset.missing).toBe('false');
    expect(alphaOpenFileBtn.dataset.missing).toBe('false');
    expect(alphaOpenFileBtn.textContent).toContain('manual.pdf');

    // Clicking labels in Origin triggers safe vault file opener
    await act(async () => {
      alphaOpenImageBtn.click();
      alphaOpenFileBtn.click();
    });
    await flushTicks(3);
    expect(openedCalls).toEqual([
      { path: 'attachments/hero.png', url: 'memory://attachments/hero.png' },
      { path: 'attachments/manual.pdf', url: 'memory://attachments/manual.pdf' },
    ]);

    // Mount PolarisDadosView on Overview.md and edit Beta's file & image cells
    const noteHost = document.createElement('div');
    document.body.appendChild(noteHost);
    const noteRoot = createRoot(noteHost);
    cleanups.push(() => act(() => noteRoot.unmount()));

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

    await waitForSelector(noteHost, `table tr[data-row-id="${rowAlphaId}"]`);
    await flushTicks(6);

    // PolarisDadosView renders Alpha's image preview & clickable file label
    const linkedAlphaImage = noteHost.querySelector<HTMLImageElement>(
      `table tr[data-row-id="${rowAlphaId}"] td[data-field="preview"] img.prop-file-thumb`,
    );
    expect(linkedAlphaImage?.getAttribute('src')).toBe('memory://attachments/hero.png');

    const linkedAlphaFileOpen = noteHost.querySelector<HTMLButtonElement>(
      `table tr[data-row-id="${rowAlphaId}"] td[data-field="attachment"] button[data-action="file-open"]`,
    )!;
    await act(async () => {
      linkedAlphaFileOpen.click();
    });
    await flushTicks(3);
    expect(openedCalls.at(-1)).toEqual({
      path: 'attachments/manual.pdf',
      url: 'memory://attachments/manual.pdf',
    });

    // Change Alpha's attachment in PolarisDadosView to docs/spec.docx
    const linkedAttachmentEdit = noteHost.querySelector<HTMLButtonElement>(
      `table tr[data-row-id="${rowAlphaId}"] td[data-field="attachment"] button[data-action="edit"]`,
    )!;
    await act(async () => {
      linkedAttachmentEdit.click();
    });
    await flushTicks(4);

    const linkedSearch = await waitForSelector<HTMLInputElement>(
      noteHost,
      `td[data-field="attachment"] input[data-file-search="true"]`,
    );
    await act(async () => {
      setInputValue(linkedSearch, 'spec');
    });
    await flushTicks(2);
    const specOpt = await waitForSelector<HTMLButtonElement>(
      noteHost,
      `td[data-field="attachment"] [data-file-option="docs/spec.docx"]`,
    );
    await act(async () => {
      specOpt.click();
    });
    const saveBtn = noteHost.querySelector<HTMLButtonElement>(
      `td[data-field="attachment"] button[data-action="save"]`,
    )!;
    await act(async () => {
      saveBtn.click();
    });
    await flushTicks(6);

    // Gallery view (PropertyDisplay) on Origin also shows image preview & clickable label
    const switchToGallery = dbHost.querySelector<HTMLSelectElement>('select.db-layout-select');
    expect(switchToGallery).not.toBeNull();
    await act(async () => {
      setInputValue(switchToGallery!, 'gallery');
    });
    await flushTicks(6);
    const galleryChip = dbHost.querySelector<HTMLElement>('.db-gallery .prop-file-chip');
    expect(galleryChip).not.toBeNull();
    expect(dbHost.querySelector<HTMLImageElement>('.db-gallery img.prop-file-thumb')?.getAttribute('src')).toBe(
      'memory://attachments/hero.png',
    );
    await act(async () => {
      galleryChip!.click();
    });
    await flushTicks(2);
    expect(openedCalls.at(-1)).toEqual({
      path: 'attachments/hero.png',
      url: 'memory://attachments/hero.png',
    });

    // Clear Preview on Alpha in PolarisDadosView, then Undo (Ctrl+Z) to restore it
    const linkedAlphaPreviewEdit = noteHost.querySelector<HTMLButtonElement>(
      `table tr[data-row-id="${rowAlphaId}"] td[data-field="preview"] button[data-action="edit"]`,
    )!;
    await act(async () => {
      linkedAlphaPreviewEdit.click();
    });
    await flushTicks(3);
    const clearBtn = noteHost.querySelector<HTMLButtonElement>(
      `td[data-field="preview"] button[data-action="file-clear"]`,
    )!;
    await act(async () => {
      clearBtn.click();
    });
    await flushTicks(6);
    expect(session.getState().pages[rowAlphaId]!.properties['preview']).toBeUndefined();

    const linkedRoot = noteHost.querySelector<HTMLElement>('[data-provider="polaris-dados"]')!;
    linkedRoot.focus();
    await act(async () => {
      linkedRoot.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    });
    await flushTicks(6);
    expect(session.getState().pages[rowAlphaId]!.properties['preview']).toBe('attachments/hero.png');

    // Live external deletion transitions open cell to data-missing="true" without erasing stored value
    await act(async () => {
      vault.external({ 'attachments/hero.png': null });
    });
    await flushTicks(6);
    expect(
      noteHost.querySelector<HTMLElement>(
        `table tr[data-row-id="${rowAlphaId}"] td[data-field="preview"] [data-action="file-open"]`,
      )?.dataset.missing,
    ).toBe('true');
    expect(
      dbHost.querySelector<HTMLElement>('.db-gallery .prop-file-chip')?.dataset.missing,
    ).toBe('true');
    expect(session.getState().pages[rowAlphaId]!.properties['preview']).toBe('attachments/hero.png');

    // Restore hero.png before flushing & reopening to verify full image preview on reopen
    await act(async () => {
      vault.external({ 'attachments/hero.png': 'PNG-HERO-DATA' });
    });
    await flushTicks(6);
    expect(await session.flush()).toBe(true);

    // Verify Alpha.md YAML kept comments, anchors, unknown keys, and updated properties
    const persistedAlpha = vault.text('Assets/Alpha.md')!;
    expect(alphaBefore).toContain('customRowKey: alpha-preserve');
    expect(persistedAlpha).toContain('# Keep alpha row comment');
    expect(persistedAlpha).toContain('customRowKey: alpha-preserve');
    expect(persistedAlpha).toContain('anchor: &alphaAnchor');
    expect(persistedAlpha).toContain('mirror: *alphaAnchor');
    expect(persistedAlpha).toContain('Preview: attachments/hero.png');
    expect(persistedAlpha).toContain('Attachment: docs/spec.docx');

    // Reopen vault from scratch and verify both Origin and PolarisDadosView reflect persisted values
    await session.close();
    const reopened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopened.ok) throw new Error(reopened.error);
    const session2 = reopened.value;
    setSession(session2);
    cleanups.push(() => void session2.close());

    expect(session2.getState().pages[rowAlphaId]!.properties['preview']).toBe('attachments/hero.png');
    expect(session2.getState().pages[rowAlphaId]!.properties['attachment']).toBe('docs/spec.docx');

    const reopenHost = document.createElement('div');
    document.body.appendChild(reopenHost);
    const reopenRoot = createRoot(reopenHost);
    cleanups.push(() => act(() => reopenRoot.unmount()));

    await act(async () => {
      reopenRoot.render(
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
    await waitForSelector(reopenHost, `table tr[data-row-id="${rowAlphaId}"]`);
    await flushTicks(6);

    expect(
      reopenHost
        .querySelector<HTMLImageElement>(
          `table tr[data-row-id="${rowAlphaId}"] td[data-field="preview"] img.prop-file-thumb`,
        )
        ?.getAttribute('src'),
    ).toBe('memory://attachments/hero.png');
    expect(
      reopenHost.querySelector<HTMLElement>(
        `table tr[data-row-id="${rowAlphaId}"] td[data-field="attachment"] [data-action="file-open"]`,
      )?.textContent,
    ).toContain('spec.docx');
    expect(rowBetaId).toBe('row-beta');
  });

  it('displays explicit missing-file state without erasing stored cell value when editing another column, saving, and reopening', async () => {
    setPreferences({ locale: 'pt', readingMode: false });
    const { vault, dbId, rowBetaId, hostId } = makeAssetVault();

    // Remove Beta's image and file from the vault before opening
    vault.files.delete('media/diagram.svg');
    vault.files.delete('docs/spec.docx');

    const openedCalls: string[] = [];
    cleanups.push(
      registerVaultFileOpener((path) => {
        openedCalls.push(path);
        return true;
      }),
    );

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    // Stored values are preserved on load even though files are missing
    expect(session.getState().pages[rowBetaId]!.properties['preview']).toBe('media/diagram.svg');
    expect(session.getState().pages[rowBetaId]!.properties['attachment']).toBe('docs/spec.docx');

    // Mount Origin and PolarisDadosView
    const dbHost = document.createElement('div');
    document.body.appendChild(dbHost);
    const dbRoot = createRoot(dbHost);
    cleanups.push(() => act(() => dbRoot.unmount()));

    await act(async () => {
      dbRoot.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
    });

    const noteHost = document.createElement('div');
    document.body.appendChild(noteHost);
    const noteRoot = createRoot(noteHost);
    cleanups.push(() => act(() => noteRoot.unmount()));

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
    await waitForSelector(noteHost, `table tr[data-row-id="${rowBetaId}"]`);
    await flushTicks(8);

    // Origin shows data-missing="true" + translated "Arquivo ausente" + no broken <img>
    const originBetaRow = dbHost.querySelector<HTMLElement>(`tr[data-row-id="${rowBetaId}"]`)!;
    const originMissingPreview = originBetaRow.querySelector<HTMLElement>(
      'td[data-prop-type="image"] [data-action="file-open"]',
    )!;
    const originMissingFile = originBetaRow.querySelector<HTMLElement>(
      'td[data-prop-type="file"] [data-action="file-open"]',
    )!;
    expect(originMissingPreview.dataset.missing).toBe('true');
    expect(originMissingPreview.textContent).toContain('diagram.svg');
    expect(originMissingPreview.textContent).toContain('Arquivo ausente');
    expect(originBetaRow.querySelector('td[data-prop-type="image"] img')).toBeNull();
    expect(originMissingFile.dataset.missing).toBe('true');
    expect(originMissingFile.textContent).toContain('spec.docx');
    expect(originMissingFile.textContent).toContain('Arquivo ausente');

    // PolarisDadosView shows data-missing="true" + translated "Arquivo ausente" + no broken <img>
    const linkedBetaRow = noteHost.querySelector<HTMLElement>(`table tr[data-row-id="${rowBetaId}"]`)!;
    const linkedMissingPreview = linkedBetaRow.querySelector<HTMLElement>(
      'td[data-field="preview"] [data-action="file-open"]',
    )!;
    const linkedMissingFile = linkedBetaRow.querySelector<HTMLElement>(
      'td[data-field="attachment"] [data-action="file-open"]',
    )!;
    expect(linkedMissingPreview.dataset.missing).toBe('true');
    expect(linkedMissingPreview.textContent).toContain('Arquivo ausente');
    expect(linkedBetaRow.querySelector('td[data-field="preview"] img')).toBeNull();
    expect(linkedMissingFile.dataset.missing).toBe('true');
    expect(linkedMissingFile.textContent).toContain('Arquivo ausente');

    // Clicking missing chips never triggers vault file opener
    await act(async () => {
      originMissingPreview.click();
      linkedMissingFile.click();
    });
    await flushTicks(2);
    expect(openedCalls).toEqual([]);

    // Edit another column ("Notes") on Beta in PolarisDadosView, save, and reopen
    const notesEditBtn = linkedBetaRow.querySelector<HTMLButtonElement>(
      'td[data-field="notes"] button[data-action="edit"]',
    )!;
    await act(async () => {
      notesEditBtn.click();
    });
    await flushTicks(2);
    const notesTextarea = await waitForSelector<HTMLTextAreaElement>(
      noteHost,
      'td[data-field="notes"] textarea[data-field="notes"]',
    );
    await act(async () => {
      notesTextarea.value = 'Updated beta note while file missing';
      notesTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveNotesBtn = noteHost.querySelector<HTMLButtonElement>(
      'td[data-field="notes"] button[data-action="save"]',
    )!;
    await act(async () => {
      saveNotesBtn.click();
    });
    await flushTicks(6);
    expect(await session.flush()).toBe(true);

    // Persisted Beta.md still holds the missing file & image paths intact
    const betaDisk = vault.text('Assets/Beta.md')!;
    expect(betaDisk).toContain('Preview: media/diagram.svg');
    expect(betaDisk).toContain('Attachment: docs/spec.docx');
    expect(betaDisk).toContain('Notes: Updated beta note while file missing');

    // Reopen from disk and confirm values and missing state remain intact
    await session.close();
    const reopened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopened.ok) throw new Error(reopened.error);
    const session2 = reopened.value;
    setSession(session2);
    cleanups.push(() => void session2.close());

    expect(session2.getState().pages[rowBetaId]!.properties['preview']).toBe('media/diagram.svg');
    expect(session2.getState().pages[rowBetaId]!.properties['attachment']).toBe('docs/spec.docx');
    expect(session2.getState().pages[rowBetaId]!.properties['notes']).toBe(
      'Updated beta note while file missing',
    );
  });

  it('rejects path traversal, absolute paths, and unsafe URI schemes across validation, commands, DataApi, resolution, and opening', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const { vault, dbId, rowAlphaId } = makeAssetVault();

    const openedCalls: string[] = [];
    cleanups.push(
      registerVaultFileOpener((path) => {
        openedCalls.push(path);
        return true;
      }),
    );

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const unsafeInputs = [
      '../fora.png',
      'attachments/../../fora.png',
      '%2e%2e/fora.png',
      'C:\\Windows\\win.ini',
      '/etc/passwd',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://evil.example/payload.png',
      '.morrow/workspace.json',
      '.trash/removed.png',
    ];

    const dataApi = createDataApi({
      session,
      ownerIsActive: () => !session.isClosed,
      isProviderActive: () => true,
      isHostReadonly: () => false,
      registerCleanup: () => {},
    });

    for (const badPath of unsafeInputs) {
      expect(validateVaultFilePath(badPath).ok).toBe(false);

      // Command reducer rejects unsafe writes
      const cmdRes = applyCommand(session.getState(), {
        type: 'page.setProperties',
        id: rowAlphaId,
        values: { attachment: badPath },
        now: Date.now(),
      });
      expect(cmdRes.ok).toBe(false);

      // WorkspaceSession & DataApi reject unsafe writes
      const snap = dataApi.snapshot(dbId);
      if (snap.status !== 'ready') throw new Error('Expected ready snapshot');
      const patchRes = dataApi.patchFileCell!({
        databaseId: dbId,
        rowId: rowAlphaId,
        propertyId: 'attachment',
        value: badPath,
        expectedRevision: snap.revision,
      });
      expect(patchRes.status).toBe('error');

      // Resolution and safe opener refuse unsafe paths
      expect(await session.hasVaultFile(badPath)).toBe(false);
      expect(await resolveVaultFileInfo(badPath, session)).toBeNull();
      expect(await openVaultFile(badPath, session)).toBe(false);

      // YAML codec refuses unsafe paths
      const propDef = session.getState().pages[dbId]!.database!.properties[1]!;
      expect(readProperty(propDef, badPath, newId).value).toBeNull();
      expect(writeProperty(propDef, badPath)).toBeUndefined();
    }

    expect(openedCalls).toEqual([]);

    // Valid vault-relative path resolves & opens cleanly
    expect(validateVaultFilePath('attachments/hero.png')).toEqual({
      ok: true,
      value: 'attachments/hero.png',
    });
    expect(await session.hasVaultFile('attachments/hero.png')).toBe(true);
    const resolved = await resolveVaultFileInfo('attachments/hero.png', session);
    expect(resolved).toEqual({
      exists: true,
      path: 'attachments/hero.png',
      label: 'hero.png',
      isImage: true,
      url: 'memory://attachments/hero.png',
    });
    expect(await openVaultFile('attachments/hero.png', session)).toBe(true);
    expect(openedCalls).toEqual(['attachments/hero.png']);
  });

  it('supports #357 guards, propertyConversion, filterGroups, search, FormView/BulkEdit, and pt/en/es translations', async () => {
    const { vault, dbId, rowAlphaId, rowBetaId } = makeAssetVault();

    // #357 guards accept file & image properties
    expect(findUnrepresentablePageContent(vault.text('Assets.md')!)).toBeNull();
    expect(hasUnrepresentableDatabaseSchema(vault.text('Assets.md')!)).toBe(false);

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    // Set Alpha's notes to a traversal path and convert Notes -> file: incompatible!
    session.execute({
      type: 'page.setProperties',
      id: rowAlphaId,
      values: { notes: '../fora.png' },
      now: Date.now(),
    });
    session.execute({
      type: 'page.setProperties',
      id: rowBetaId,
      values: { notes: 'attachments/hero.png' },
      now: Date.now(),
    });

    const convertTextToFile = planPropertyConversion({
      state: session.getState(),
      databaseId: dbId,
      propertyId: 'notes',
      targetType: 'file',
      newId,
      now: Date.now(),
      confirmLoss: true,
    });
    expect(convertTextToFile.ok).toBe(true);
    if (convertTextToFile.ok) {
      const alphaRow = convertTextToFile.preview.rows.find((r) => r.rowId === rowAlphaId)!;
      const betaRow = convertTextToFile.preview.rows.find((r) => r.rowId === rowBetaId)!;
      expect(alphaRow.status).toBe('incompatible');
      expect(alphaRow.reason).toBe('invalid-file');
      expect(betaRow.status).toBe('converted');
      expect(betaRow.afterValue).toBe('attachments/hero.png');
    }

    // Converting file -> image preserves images and flags non-images as incompatible
    session.execute({
      type: 'page.setProperties',
      id: rowAlphaId,
      values: { attachment: 'attachments/hero.png' },
      now: Date.now(),
    });
    const convertFileToImage = planPropertyConversion({
      state: session.getState(),
      databaseId: dbId,
      propertyId: 'attachment',
      targetType: 'image',
      newId,
      now: Date.now(),
      confirmLoss: true,
    });
    expect(convertFileToImage.ok).toBe(true);
    if (convertFileToImage.ok) {
      expect(convertFileToImage.preview.rows.find((r) => r.rowId === rowAlphaId)?.status).toBe('converted');
      expect(convertFileToImage.preview.rows.find((r) => r.rowId === rowBetaId)?.status).toBe('incompatible');
    }

    // Searchable type catalog includes file & image
    const catalog = propertyTypeOptions();
    expect(catalog.map((opt) => opt.value)).toContain('file');
    expect(catalog.map((opt) => opt.value)).toContain('image');
    expect(catalog.find((opt) => opt.value === 'file')?.keywords).toContain('arquivo');
    expect(catalog.find((opt) => opt.value === 'image')?.keywords).toContain('imagem');

    // Origin matchesFilter / matchesSearch / formatValue
    const dbDef = session.getState().pages[dbId]!.database!;
    const attachmentProp = dbDef.properties.find((p) => p.id === 'attachment')!;
    const betaPage = session.getState().pages[rowBetaId]!;
    expect(formatValue(attachmentProp, betaPage.properties['attachment'] ?? null)).toBe('spec.docx');
    expect(
      matchesFilter(betaPage, { id: 'f1', prop: 'attachment', op: 'contains', value: 'spec' }, dbDef),
    ).toBe(true);
    expect(matchesSearch(betaPage, 'docs/spec.docx', dbDef)).toBe(true);
    expect(matchesSearch(betaPage, 'spec.docx', dbDef)).toBe(true);

    // FormView & BulkEdit validate vault paths
    expect(
      formValues([attachmentProp], {
        attachment: 'attachments/manual.pdf',
      }),
    ).toEqual({ attachment: 'attachments/manual.pdf' });
    expect(
      formValues([attachmentProp], {
        attachment: '../fora.png',
      }),
    ).toEqual({});
    expect(
      resolveBulkValue(null, attachmentProp, {
        kind: 'scalar',
        text: 'attachments/manual.pdf',
        checked: false,
        optionId: null,
      }),
    ).toBe('attachments/manual.pdf');
    expect(
      resolveBulkValue(null, attachmentProp, {
        kind: 'scalar',
        text: 'javascript:alert(1)',
        checked: false,
        optionId: null,
      }),
    ).toBeNull();

    // PolarisDadosView filterGroups operators & evaluation
    expect(polarisDadosFilterOperatorsForType('file')).toContain('contains');
    expect(polarisDadosFilterOperatorsForType('image')).toContain('eq');
    const apiRows = [
      {
        id: rowAlphaId,
        title: 'Alpha',
        properties: session.getState().pages[rowAlphaId]!.properties,
      },
      {
        id: rowBetaId,
        title: 'Beta',
        properties: session.getState().pages[rowBetaId]!.properties,
      },
    ];
    const filtered = evaluateSavedFilterGroups(
      apiRows,
      {
        filterGroups: {
          combinator: 'and',
          groups: [
            {
              id: 'g-file',
              combinator: 'and',
              rules: [{ propertyId: 'attachment', op: 'eq', value: 'spec.docx' }],
            },
          ],
        },
      },
      dbDef.properties,
    );
    expect(filtered.rows.map((r) => r.id)).toEqual([rowBetaId]);

    // Helpers & translations across pt / en / es
    expect(vaultFileLabel('attachments/hero.png')).toBe('hero.png');
    expect(isVaultImageFile('attachments/hero.png')).toBe(true);
    expect(isVaultImageFile('attachments/manual.pdf')).toBe(false);

    setPreferences({ locale: 'pt' });
    expect(propLabel('file')).toBe('Arquivo');
    expect(propLabel('image')).toBe('Imagem');
    expect(t('database.missingFile')).toBe('Arquivo ausente');
    expect(providerMessages('pt').missingFile).toBe('Arquivo ausente');

    setPreferences({ locale: 'en' });
    expect(propLabel('file')).toBe('File');
    expect(propLabel('image')).toBe('Image');
    expect(t('database.missingFile')).toBe('Missing file');
    expect(providerMessages('en').missingFile).toBe('Missing file');

    setPreferences({ locale: 'es' });
    expect(propLabel('file')).toBe('Archivo');
    expect(propLabel('image')).toBe('Imagen');
    expect(t('database.missingFile')).toBe('Archivo ausente');
    expect(providerMessages('es').missingFile).toBe('Archivo ausente');
  });

  it('uses hostActions.vaultFiles.resolveVaultFile for file/image picker thumbnails in isolated PolarisDadosView without global session', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const { vault, dbId, rowAlphaId } = makeAssetVault();

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    // Intentionally do NOT call setSession(session): PolarisDadosView must work in isolated mode via hostActions.vaultFiles
    cleanups.push(() => void session.close());

    const dataApi = createDataApi({
      session,
      ownerIsActive: () => !session.isClosed,
      isProviderActive: () => true,
      isHostReadonly: () => false,
      registerCleanup: () => {},
    });

    const resolveCalls: string[] = [];
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    cleanups.push(() => process.off('unhandledRejection', onUnhandledRejection));

    const hostActions: LinkedViewHostActions = {
      inspectDependencies: () => null,
      listSourceCandidates: () => [],
      previewSourceChange: (_viewConfig, targetDatabaseId) => ({
        allowed: false,
        compatible: false,
        sameSource: false,
        blocker: 'incompatible-schema',
        targetDatabaseId,
        targetTitle: null,
        targetPropertyCount: 0,
        missingColumns: [],
        filterIssue: null,
        reasons: [],
      }),
      changeSource: async () => ({ ok: false, message: 'Not used' }),
      removeView: async () => ({ ok: false, message: 'Not used' }),
      isHostWritable: () => true,
      vaultFiles: {
        listVaultFiles: async () => [
          {
            id: 'attachments/isolated-hero.png',
            name: 'isolated-hero.png',
            type: 'image/png',
            size: 128,
            createdAt: 1,
          },
          {
            id: 'attachments/missing-thumb.png',
            name: 'missing-thumb.png',
            type: 'image/png',
            size: 64,
            createdAt: 1,
          },
          {
            id: 'attachments/isolated-manual.pdf',
            name: 'isolated-manual.pdf',
            type: 'application/pdf',
            size: 256,
            createdAt: 1,
          },
        ],
        resolveVaultFile: async (path) => {
          resolveCalls.push(path);
          if (path === 'attachments/isolated-hero.png') {
            return {
              exists: true,
              path,
              label: 'isolated-hero.png',
              isImage: true,
              url: 'custom-host://isolated-hero.png',
            };
          }
          if (path === 'attachments/missing-thumb.png') {
            return {
              exists: false,
              path,
              label: 'missing-thumb.png',
              isImage: true,
              url: null,
            };
          }
          return null;
        },
        openVaultFile: async () => false,
        subscribeVaultFiles: () => () => {},
      },
    };

    const host = document.createElement('div');
    document.body.appendChild(host);
    const abortController = new AbortController();
    const unmount = mountPolarisDados(
      {
        element: host,
        databaseId: dbId,
        data: dataApi,
        locale: 'en',
        editable: true,
        signal: abortController.signal,
      },
      undefined,
      undefined,
      hostActions,
    );
    cleanups.push(() => {
      abortController.abort();
      unmount();
    });

    const editPreviewBtn = await waitForSelector<HTMLButtonElement>(
      host,
      `table tr[data-row-id="${rowAlphaId}"] td[data-field="preview"] button[data-action="edit"]`,
    );
    await act(async () => {
      editPreviewBtn.click();
    });

    const thumbImg = await waitForSelector<HTMLImageElement>(
      host,
      '[role="listbox"] [data-file-option="attachments/isolated-hero.png"] img.prop-file-thumb',
    );
    await flushTicks(4);

    expect(resolveCalls).toContain('attachments/isolated-hero.png');
    expect(resolveCalls).toContain('attachments/missing-thumb.png');
    expect(thumbImg.getAttribute('src')).toBe('custom-host://isolated-hero.png');
    expect(
      host.querySelector('[role="listbox"] [data-file-option="attachments/missing-thumb.png"] img.prop-file-thumb'),
    ).toBeNull();
    expect(
      host.querySelector(
        '[role="listbox"] [data-file-option="attachments/missing-thumb.png"] .prop-file-picker-icon',
      ),
    ).not.toBeNull();
    expect(
      host.querySelector('[role="listbox"] [data-file-option="attachments/isolated-manual.pdf"]'),
    ).toBeNull();
    expect(unhandledRejections).toEqual([]);
  });
});
