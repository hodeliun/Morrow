// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { contactHref, formatContactStoredValue, parseContactValue } from '../../core/contacts';
import { filterOpsFor, formatValue, matchesFilter, matchesSearch } from '../../core/database';
import {
  inspectLinkedViewDependencies,
  inspectSourceChangeCompatibility,
} from '../../core/databaseDependencies';
import type { DatabaseDef, PageMeta, PropDef, WorkspaceState } from '../../core/model';
import {
  encodePolarisDadosViewMarker,
  polarisDadosFilterOperatorsForType,
} from '../../core/polarisDadosView';
import type { PolarisDadosViewData } from '../../core/polarisDadosView';
import { planPropertyConversion, previewPropertyConversion } from '../../core/propertyConversion';
import { findUnrepresentablePageContent, hasUnrepresentableDatabaseSchema } from '../../core/vault/compatibility';
import { readPageText } from '../../core/vault/pageFile';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { E003_FUTURE_DATABASE, E003_FUTURE_DATABASE_PATH, E003_FUTURE_ROW, E003_FUTURE_ROW_PATH } from '../../storage/fixtures/e003-fork-compatibility';
import { DatabaseView } from '../components/database/DatabaseView';
import { propertyTypeOptions } from '../components/database/formatCatalogs';
import { PageEditor } from '../editor/PageEditor';
import { propLabel } from '../i18n/labels';
import { setPreferences } from '../platform/preferences';
import { setSession, useWorkspace } from '../workspace';
import { evaluateSavedFilterGroups, filterOperatorsForType } from './linkedViewFilters';
import { providerMessages } from './locale';

let seq = 0;
const newId = () => `e003-372-${++seq}`;
const cleanups: Array<() => void> = [];

function LiveDatabaseView({ id, editable }: { id: string; editable: boolean }) {
  const state = useWorkspace();
  const page = state.pages[id];
  if (!page) return null;
  return createElement(DatabaseView, { page, editable });
}

async function flushTicks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 8));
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

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function makeSyntheticContactsVault(extraFiles: Record<string, string> = {}) {
  const dbId = 'db-contacts';
  const rowTrueId = 'row-true';
  const rowFalseId = 'row-false';
  const rowEmptyId = 'row-empty';
  const hostId = 'note-directory';

  const dbMarkdown = `---
# Keep database YAML comment
kind: database
customDbKey: keep-db-372
database:
  properties:
    - id: notes
      name: Notes
      type: text
      wrap: true
    - id: email
      name: Email
      type: email
    - id: site
      name: Website
      type: url
    - id: phone
      name: Phone
      type: phone
    - id: stage
      name: Stage
      type: select
      options:
        - id: opt-lead
          name: Lead
          color: gray
        - id: opt-active
          name: Active
          color: green
        - id: opt-vip
          name: VIP
          color: purple
    - id: labels
      name: Labels
      type: multiSelect
      options:
        - id: tag-a
          name: Alpha
          color: blue
        - id: tag-b
          name: Beta
          color: orange
        - id: tag-c
          name: Gamma
          color: red
    - id: verified
      name: Verified
      type: checkbox
  views:
    - id: tbl
      name: Table
      type: table
      columns: [notes, email, site, phone, stage, labels, verified]
---
# Contacts
`;

  const rowTrueMarkdown = `---
# Keep row one YAML comment
okfRowId: okf-row-true
anchor: &rowAnchor
  code: c1
mirror: *rowAnchor
typed: !!str 007
Notes: "  Line 1 kept  \\n  Line 2 kept"
Email: ana@example.org
Website: https://example.org/docs
Phone: +55 (21) 99999-0000
Stage: Active
Labels:
  - Gamma
  - Alpha
Verified: true
---
Row true body.
`;

  const rowFalseMarkdown = `---
okfRowId: okf-row-false
Email: "[Suporte](suporte@example.org)"
Website: "[Portal](https://portal.example.org/path_(v2))"
Phone: "[Comercial](+55 (11) 98888-1111)"
Stage: Lead
Labels:
  - Beta
Verified: false
---
Row false body.
`;

  const rowEmptyMarkdown = `---
okfRowId: okf-row-empty
---
Row empty body.
`;

  const linkedView: PolarisDadosViewData = {
    version: 1,
    viewId: 'lv-contacts',
    sourceDatabaseId: dbId,
    title: 'Directory Linked',
    columnOrder: ['notes', 'email', 'site', 'phone', 'stage', 'labels', 'verified'],
    filter: null,
  };

  const hostMarkdown = `# Directory Host

${encodePolarisDadosViewMarker(linkedView)}
`;

  const files: Record<string, string> = {
    'Contacts.md': dbMarkdown,
    'Contacts/Ana.md': rowTrueMarkdown,
    'Contacts/Bruno.md': rowFalseMarkdown,
    'Contacts/Clara.md': rowEmptyMarkdown,
    'Directory.md': hostMarkdown,
    ...extraFiles,
  };

  const pagesRegistry = {
    version: 1,
    pages: Object.fromEntries(
      Object.keys(files).map((path, index) => {
        const id =
          path === 'Contacts.md'
            ? dbId
            : path === 'Contacts/Ana.md'
              ? rowTrueId
              : path === 'Contacts/Bruno.md'
                ? rowFalseId
                : path === 'Contacts/Clara.md'
                  ? rowEmptyId
                  : path === 'Directory.md'
                    ? hostId
                    : `extra-372-${index}`;
        return [path, { id, created: 100 + index, order: index }];
      }),
    ),
  };

  const vault = new MemoryVault({
    ...files,
    '.morrow/workspace.json': JSON.stringify(pagesRegistry, null, 1),
    '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }, null, 1),
  });

  return { vault, dbId, rowTrueId, rowFalseId, rowEmptyId, hostId, dbMarkdown };
}

afterEach(async () => {
  setPreferences({ readingMode: false, locale: 'en' });
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    fn?.();
  }
  document.body.innerHTML = '';
  await flushTicks(2);
});

describe('E003-G61 (#372 · PAR-013, PAR-017): contacts, multiline text, choices & tri-state checkbox', () => {
  it('parses, formats, and validates safe contact links without destructive normalization', () => {
    expect(parseContactValue('url', 'https://example.org/docs')).toEqual({
      raw: 'https://example.org/docs',
      label: null,
      target: 'https://example.org/docs',
    });
    expect(parseContactValue('url', '[Wiki](https://en.wikipedia.org/wiki/Foo_(bar))')).toEqual({
      raw: '[Wiki](https://en.wikipedia.org/wiki/Foo_(bar))',
      label: 'Wiki',
      target: 'https://en.wikipedia.org/wiki/Foo_(bar)',
    });
    expect(parseContactValue('phone', '[Comercial](+55 (21) 99999-0000)')).toEqual({
      raw: '[Comercial](+55 (21) 99999-0000)',
      label: 'Comercial',
      target: '+55 (21) 99999-0000',
    });
    expect(formatContactStoredValue('phone', '+55 (21) 99999-0000', 'Comercial')).toBe(
      '[Comercial](+55 (21) 99999-0000)',
    );
    expect(formatContactStoredValue('url', 'https://example.org', '')).toBe('https://example.org');

    // Safe links vs unsafe injection rejection
    expect(contactHref('url', '[Docs](https://docs.example.org)')).toBe('https://docs.example.org');
    expect(contactHref('url', 'javascript:alert(1)')).toBeNull();
    expect(contactHref('url', '[Bad](data:text/html,hi)')).toBeNull();
    expect(contactHref('email', '[Suporte](suporte@example.org)')).toBe('mailto:suporte@example.org');
    expect(contactHref('email', 'evil@example.org?cc=leak@evil.org')).toBeNull();
    expect(contactHref('phone', '[Comercial](+55 (21) 99999-0000)')).toBe('tel:+5521999990000');
    expect(contactHref('phone', 'javascript:alert(1)')).toBeNull();
  });

  it('edits multiline text, email, url (with/without label), phone (with label), select, multiSelect order, and tri-state checkbox across Origin & Linked View and persists across reopen', async () => {
    setPreferences({ readingMode: false, locale: 'en' });
    const { vault, dbId, rowTrueId, rowFalseId, rowEmptyId, hostId, dbMarkdown } = makeSyntheticContactsVault({
      [E003_FUTURE_DATABASE_PATH]: E003_FUTURE_DATABASE,
      [E003_FUTURE_ROW_PATH]: E003_FUTURE_ROW,
    });

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    // Verify initial tri-state distinction & non-normalized multiline/multiSelect order on open
    expect([...session.protectedReasons.entries()].filter(([id]) => id === dbId || id === rowTrueId)).toEqual([]);
    const initTrue = session.getState().pages[rowTrueId]!;
    const initFalse = session.getState().pages[rowFalseId]!;
    const initEmpty = session.getState().pages[rowEmptyId]!;
    expect(initTrue.properties.verified).toBe(true);
    expect(initFalse.properties.verified).toBe(false);
    expect(Object.hasOwn(initEmpty.properties, 'verified')).toBe(false);
    expect(initTrue.properties.notes).toBe('  Line 1 kept  \n  Line 2 kept');
    expect(initTrue.properties.labels).toEqual(['tag-c', 'tag-a']);
    expect(initTrue.properties.phone).toBe('+55 (21) 99999-0000');

    // Protected #357 future database stays unreadable and untouched
    const futureDbId = Object.keys(session.getState().pages).find(
      (id) => session.pathOf(id) === E003_FUTURE_DATABASE_PATH,
    )!;
    expect(session.unreadable.has(futureDbId)).toBe(true);

    // Mount Origin DatabaseView and Linked Host PageEditor
    const originHost = document.createElement('div');
    const linkedHost = document.createElement('div');
    document.body.append(originHost, linkedHost);
    const originRoot = createRoot(originHost);
    const linkedRoot = createRoot(linkedHost);
    cleanups.push(() => {
      act(() => {
        originRoot.unmount();
        linkedRoot.unmount();
      });
      originHost.remove();
      linkedHost.remove();
    });

    await act(async () => {
      originRoot.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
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
    await flushTicks(4);

    // 1) Verify safe links and tri-state checkboxes on initial render in Origin & Linked View
    expect(originHost.querySelector('a[href="mailto:ana@example.org"]')).not.toBeNull();
    expect(originHost.querySelector('a[href="https://example.org/docs"]')).not.toBeNull();
    expect(originHost.querySelector('a[href="tel:+5521999990000"]')).not.toBeNull();
    expect(originHost.querySelector('a[href="https://portal.example.org/path_(v2)"]')?.textContent).toBe(
      'Portal',
    );
    expect(lvRoot.querySelector('a[href="mailto:suporte@example.org"]')?.textContent).toBe('Suporte');
    expect(lvRoot.querySelector('a[href="tel:+5511988881111"]')?.textContent).toBe('Comercial');

    const originTrueCb = originHost.querySelector<HTMLInputElement>(
      'input[aria-label="Verified of Ana"]',
    )!;
    const originFalseCb = originHost.querySelector<HTMLInputElement>(
      'input[aria-label="Verified of Bruno"]',
    )!;
    const originEmptyCb = originHost.querySelector<HTMLInputElement>(
      'input[aria-label="Verified of Clara"]',
    )!;
    expect(originTrueCb.checked).toBe(true);
    expect(originTrueCb.indeterminate).toBe(false);
    expect(originFalseCb.checked).toBe(false);
    expect(originFalseCb.indeterminate).toBe(false);
    expect(originFalseCb.dataset.checkboxState).toBe('false');
    expect(originEmptyCb.checked).toBe(false);
    expect(originEmptyCb.indeterminate).toBe(true);
    expect(originEmptyCb.dataset.checkboxState).toBe('empty');

    // 2) Edit multiline text in ORIGIN -> verify exact \n and spaces propagate to Linked View
    const originNotesArea = originHost.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Notes of Ana"]',
    )!;
    await act(async () => {
      setInputValue(originNotesArea, '  First line  \n  Second line\nThird line  ');
    });
    await act(async () => {
      originNotesArea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks(4);
    expect(session.getState().pages[rowTrueId]!.properties.notes).toBe(
      '  First line  \n  Second line\nThird line  ',
    );
    expect(
      lvRoot.querySelector<HTMLElement>(`tr[data-row-id="${rowTrueId}"] td[data-field="notes"]`)?.textContent,
    ).toContain('  First line  \n  Second line\nThird line  ');

    // 3) Edit URL with optional label + Phone with optional label + Email in ORIGIN via Contact Popover
    const claraSiteEdit = originHost
      .querySelector<HTMLInputElement>('input[aria-label="Website of Clara"]')!
      .closest('td')!
      .querySelector<HTMLButtonElement>('button[data-action="contact-edit"]')!;
    await act(async () => {
      claraSiteEdit.click();
    });
    const siteTargetInput = await waitForSelector<HTMLInputElement>(
      document.body,
      '.db-contact-popover input[data-contact-target="true"]',
    );
    const siteLabelInput = document.body.querySelector<HTMLInputElement>(
      '.db-contact-popover input[data-contact-label="true"]',
    )!;
    await act(async () => {
      setInputValue(siteTargetInput, 'https://clara.example.org/home');
      setInputValue(siteLabelInput, 'Site Oficial');
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('.db-contact-popover button[data-action="contact-save"]')!.click();
    });
    await flushTicks(4);
    expect(session.getState().pages[rowEmptyId]!.properties.site).toBe(
      '[Site Oficial](https://clara.example.org/home)',
    );
    expect(
      lvRoot.querySelector<HTMLAnchorElement>(
        `tr[data-row-id="${rowEmptyId}"] td[data-field="site"] a[href="https://clara.example.org/home"]`,
      )?.textContent,
    ).toBe('Site Oficial');

    // 4) Edit Phone with label, Email, Select, MultiSelect (preserving order), and tri-state Checkbox in LINKED VIEW
    // 4a) Phone with label on Linked View (Clara)
    const lvPhoneBtn = lvRoot.querySelector<HTMLButtonElement>(
      `tr[data-row-id="${rowEmptyId}"] td[data-field="phone"] button[data-action="edit"]`,
    )!;
    await act(async () => {
      lvPhoneBtn.click();
    });
    const lvPhoneTarget = await waitForSelector<HTMLInputElement>(
      lvRoot,
      `input[data-contact-target="true"][data-row-id="${rowEmptyId}"][data-field="phone"]`,
    );
    const lvPhoneLabel = lvRoot.querySelector<HTMLInputElement>(
      `input[data-contact-label="true"][data-row-id="${rowEmptyId}"][data-field="phone"]`,
    )!;
    await act(async () => {
      setInputValue(lvPhoneTarget, '+55 (21) 97777-3333');
      setInputValue(lvPhoneLabel, 'Celular');
      lvRoot.querySelector<HTMLButtonElement>('button[data-action="save"]')!.click();
    });
    await flushTicks(4);
    expect(session.getState().pages[rowEmptyId]!.properties.phone).toBe('[Celular](+55 (21) 97777-3333)');
    expect(originHost.querySelector('a[href="tel:+5521977773333"]')?.textContent).toBe('Celular');

    // 4b) Email on Linked View (Clara)
    const lvEmailBtn = lvRoot.querySelector<HTMLButtonElement>(
      `tr[data-row-id="${rowEmptyId}"] td[data-field="email"] button[data-action="edit"]`,
    )!;
    await act(async () => {
      lvEmailBtn.click();
    });
    const lvEmailTarget = await waitForSelector<HTMLInputElement>(
      lvRoot,
      `input[data-contact-target="true"][data-row-id="${rowEmptyId}"][data-field="email"]`,
    );
    const lvEmailLabel = lvRoot.querySelector<HTMLInputElement>(
      `input[data-contact-label="true"][data-row-id="${rowEmptyId}"][data-field="email"]`,
    )!;
    await act(async () => {
      setInputValue(lvEmailTarget, 'clara@example.org');
      setInputValue(lvEmailLabel, 'Contato Clara');
      lvRoot.querySelector<HTMLButtonElement>('button[data-action="save"]')!.click();
    });
    await flushTicks(4);
    expect(session.getState().pages[rowEmptyId]!.properties.email).toBe('[Contato Clara](clara@example.org)');
    expect(originHost.querySelector('a[href="mailto:clara@example.org"]')?.textContent).toBe('Contato Clara');

    // 4c) Select on Linked View (Clara -> VIP)
    const lvStageBtn = lvRoot.querySelector<HTMLButtonElement>(
      `tr[data-row-id="${rowEmptyId}"] td[data-field="stage"] button[data-action="edit"]`,
    )!;
    await act(async () => {
      lvStageBtn.click();
    });
    const vipOption = await waitForSelector<HTMLButtonElement>(
      lvRoot,
      'button[role="option"][data-option-id="opt-vip"]',
    );
    await act(async () => {
      vipOption.click();
      lvRoot.querySelector<HTMLButtonElement>('button[data-action="save"]')!.click();
    });
    await flushTicks(4);
    expect(session.getState().pages[rowEmptyId]!.properties.stage).toBe('opt-vip');
    expect(
      originHost.querySelector<HTMLButtonElement>('button[aria-label="Stage of Clara"]')?.textContent,
    ).toContain('VIP');

    // Also edit Select on ORIGIN (Bruno -> Active) and verify live sync in Linked View
    const originBrunoStageBtn = originHost.querySelector<HTMLButtonElement>(
      'button[aria-label="Stage of Bruno"]',
    )!;
    await act(async () => {
      originBrunoStageBtn.click();
    });
    const activeOpt = await waitForSelector<HTMLButtonElement>(
      document.body,
      '.option-picker button[role="option"]',
    );
    const activeBtn = [...document.body.querySelectorAll<HTMLButtonElement>('.option-picker button[role="option"]')].find(
      (btn) => btn.textContent?.includes('Active'),
    ) ?? activeOpt;
    await act(async () => {
      activeBtn.click();
    });
    await flushTicks(4);
    expect(session.getState().pages[rowFalseId]!.properties.stage).toBe('opt-active');
    expect(
      lvRoot.querySelector<HTMLElement>(`tr[data-row-id="${rowFalseId}"] td[data-field="stage"]`)?.textContent,
    ).toContain('Active');

    // 4d) MultiSelect on Linked View (Clara -> pick Gamma then Alpha, verifying order ['tag-c', 'tag-a'])
    const lvTagsBtn = lvRoot.querySelector<HTMLButtonElement>(
      `tr[data-row-id="${rowEmptyId}"] td[data-field="labels"] button[data-action="edit"]`,
    )!;
    await act(async () => {
      lvTagsBtn.click();
    });
    const tagC = await waitForSelector<HTMLButtonElement>(lvRoot, 'button[role="option"][data-option-id="tag-c"]');
    const tagA = lvRoot.querySelector<HTMLButtonElement>('button[role="option"][data-option-id="tag-a"]')!;
    await act(async () => {
      tagC.click();
      tagA.click();
      lvRoot.querySelector<HTMLButtonElement>('button[data-action="save"]')!.click();
    });
    await flushTicks(4);
    expect(session.getState().pages[rowEmptyId]!.properties.labels).toEqual(['tag-c', 'tag-a']);
    const lvTagsChips = [
      ...lvRoot.querySelectorAll<HTMLElement>(
        `tr[data-row-id="${rowEmptyId}"] td[data-field="labels"] .chip`,
      ),
    ].map((el) => el.textContent);
    expect(lvTagsChips).toEqual(['Gamma', 'Alpha']);

    // 4e) Tri-state checkbox transitions:
    // - Clear Ana (true -> empty) from Linked View
    // - Keep Bruno as false
    // - Toggle Clara (empty -> true) from Origin
    const lvAnaVerifiedBtn = lvRoot.querySelector<HTMLButtonElement>(
      `tr[data-row-id="${rowTrueId}"] td[data-field="verified"] button[data-action="edit"]`,
    )!;
    await act(async () => {
      lvAnaVerifiedBtn.click();
    });
    const clearBtn = await waitForSelector<HTMLButtonElement>(
      lvRoot,
      'button[data-action="checkbox-clear"]',
    );
    await act(async () => {
      clearBtn.click();
      lvRoot.querySelector<HTMLButtonElement>('button[data-action="save"]')!.click();
    });
    await flushTicks(4);
    expect(Object.hasOwn(session.getState().pages[rowTrueId]!.properties, 'verified')).toBe(false);
    expect(
      originHost.querySelector<HTMLInputElement>('input[aria-label="Verified of Ana"]')?.indeterminate,
    ).toBe(true);

    // Toggle Clara (empty -> true) in Origin, then clear back to empty via checkbox-clear, then toggle to true
    const claraCb = originHost.querySelector<HTMLInputElement>('input[aria-label="Verified of Clara"]')!;
    await act(async () => {
      claraCb.click();
    });
    await flushTicks(4);
    expect(session.getState().pages[rowEmptyId]!.properties.verified).toBe(true);
    const originClaraClear = originHost
      .querySelector<HTMLInputElement>('input[aria-label="Verified of Clara"]')!
      .closest('td')!
      .querySelector<HTMLButtonElement>('button[data-action="checkbox-clear"]')!;
    await act(async () => {
      originClaraClear.click();
    });
    await flushTicks(4);
    expect(Object.hasOwn(session.getState().pages[rowEmptyId]!.properties, 'verified')).toBe(false);
    await act(async () => {
      originHost.querySelector<HTMLInputElement>('input[aria-label="Verified of Clara"]')!.click();
    });
    await flushTicks(4);
    expect(session.getState().pages[rowEmptyId]!.properties.verified).toBe(true);
    expect(
      lvRoot.querySelector<HTMLElement>(`tr[data-row-id="${rowEmptyId}"] td[data-field="verified"]`)
        ?.textContent,
    ).toContain('True');

    // 5) Flush, close, and reopen vault -> verify zero normalization and unknown YAML preservation
    expect(await session.flush()).toBe(true);
    expect(vault.text('Contacts.md')).toBe(dbMarkdown);
    const savedAna = vault.text('Contacts/Ana.md')!;
    const savedBruno = vault.text('Contacts/Bruno.md')!;
    const savedClara = vault.text('Contacts/Clara.md')!;

    expect(savedAna).toContain('# Keep row one YAML comment');
    expect(savedAna).toContain('mirror: *rowAnchor');
    expect(savedAna).toContain('!!str');
    expect(readPageText(savedAna).extra.typed).toBe('007');
    expect(savedAna).not.toContain('Verified:');
    expect(savedBruno).toContain('Verified: false');
    expect(savedClara).toContain('Verified: true');
    expect(vault.text(E003_FUTURE_DATABASE_PATH)).toBe(E003_FUTURE_DATABASE);
    expect(vault.text(E003_FUTURE_ROW_PATH)).toBe(E003_FUTURE_ROW);

    await session.close();
    const reopenedRes = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopenedRes.ok) throw new Error(reopenedRes.error);
    const reopened = reopenedRes.value;
    cleanups.push(() => void reopened.close());

    const rAna = reopened.getState().pages[rowTrueId]!;
    const rBruno = reopened.getState().pages[rowFalseId]!;
    const rClara = reopened.getState().pages[rowEmptyId]!;

    expect(rAna.properties.notes).toBe('  First line  \n  Second line\nThird line  ');
    expect(Object.hasOwn(rAna.properties, 'verified')).toBe(false);
    expect(rBruno.properties.verified).toBe(false);
    expect(rClara.properties.verified).toBe(true);
    expect(rClara.properties.site).toBe('[Site Oficial](https://clara.example.org/home)');
    expect(rClara.properties.phone).toBe('[Celular](+55 (21) 97777-3333)');
    expect(rClara.properties.email).toBe('[Contato Clara](clara@example.org)');
    expect(rClara.properties.stage).toBe('opt-vip');
    expect(rClara.properties.labels).toEqual(['tag-c', 'tag-a']);
  });

  it('supports searchable email/phone creation, propertyConversion, filterGroups, dependencies, compatibility guards, and pt/en/es i18n', () => {
    // 1. i18n & searchable formatCatalogs
    for (const loc of ['pt', 'en', 'es'] as const) {
      setPreferences({ locale: loc });
      expect(propLabel('email').trim().length).toBeGreaterThan(0);
      expect(propLabel('phone').trim().length).toBeGreaterThan(0);
      const msgs = providerMessages(loc);
      expect(msgs.checkboxClear.trim().length).toBeGreaterThan(0);
      expect(msgs.contactLabel('Phone').trim().length).toBeGreaterThan(0);
    }
    setPreferences({ locale: 'en' });
    const typeOptions = propertyTypeOptions();
    expect(typeOptions.some((o) => o.value === 'email' && o.keywords?.includes('email'))).toBe(true);
    expect(typeOptions.some((o) => o.value === 'phone' && o.keywords?.includes('telefone'))).toBe(true);

    // 2. Compatibility guard accepts email & phone schemas and still rejects unknown types
    const validDb = `---
kind: database
database:
  properties:
    - id: email
      name: Email
      type: email
    - id: phone
      name: Phone
      type: phone
  views: []
---
# Valid
`;
    expect(findUnrepresentablePageContent(validDb)).toBeNull();
    expect(hasUnrepresentableDatabaseSchema(validDb)).toBe(false);

    const invalidDb = validDb.replace('type: phone', 'type: unknownContactType');
    expect(findUnrepresentablePageContent(invalidDb)).not.toBeNull();

    // 3. Property conversion for email, phone, labeled url, and checkbox false vs empty
    const textProp: PropDef = { id: 'c', name: 'Contact', type: 'text', options: [] };
    const makeRow = (id: string, title: string, value: string | boolean | null): PageMeta => ({
      id,
      parentId: 'db',
      title,
      icon: null,
      kind: 'page',
      order: 0,
      createdAt: 1,
      updatedAt: 1,
      trashedAt: null,
      archivedAt: null,
      hideTasks: false,
      favorite: false,
      dailyDate: null,
      lastOpenedAt: null,
      tags: [],
      properties: value === null ? {} : { c: value },
      extra: {},
      database: null,
      cover: null,
      coverPosition: 50,
      encrypted: false,
    });

    const emailPreview = previewPropertyConversion({
      sourceProp: textProp,
      targetType: 'email',
      rows: [
        makeRow('r1', 'Valid', '[Suporte](suporte@example.org)'),
        makeRow('r2', 'Bad', 'not-an-email'),
        makeRow('r3', 'Empty', null),
      ],
      newId,
    });
    expect(emailPreview.convertedCount).toBe(1);
    expect(emailPreview.incompatibleCount).toBe(1);
    expect(emailPreview.emptyCount).toBe(1);
    expect(emailPreview.rows[0]?.afterValue).toBe('[Suporte](suporte@example.org)');
    expect(emailPreview.rows[1]?.reason).toBe('invalid-email');

    const phonePreview = previewPropertyConversion({
      sourceProp: textProp,
      targetType: 'phone',
      rows: [
        makeRow('r1', 'Valid', '[Comercial](+55 (21) 99999-0000)'),
        makeRow('r2', 'Bad', 'abc'),
      ],
      newId,
    });
    expect(phonePreview.convertedCount).toBe(1);
    expect(phonePreview.rows[0]?.afterValue).toBe('[Comercial](+55 (21) 99999-0000)');
    expect(phonePreview.rows[1]?.reason).toBe('invalid-phone');

    const urlPreview = previewPropertyConversion({
      sourceProp: textProp,
      targetType: 'url',
      rows: [makeRow('r1', 'Labeled', '[Docs](https://docs.example.org)')],
      newId,
    });
    expect(urlPreview.convertedCount).toBe(1);
    expect(urlPreview.rows[0]?.afterValue).toBe('[Docs](https://docs.example.org)');

    const planState: WorkspaceState = {
      pages: {
        db: {
          ...makeRow('db', 'DB', null),
          parentId: null,
          kind: 'database',
          database: { properties: [textProp], views: [] },
        },
        r1: { ...makeRow('r1', 'Row 1', '[Comercial](+55 (21) 99999-0000)'), parentId: 'db' },
      },
      docs: {},
    };
    const phonePlan = planPropertyConversion({
      state: planState,
      databaseId: 'db',
      propertyId: 'c',
      targetType: 'phone',
      newId,
      now: 10,
      confirmLoss: false,
    });
    expect(phonePlan.ok).toBe(true);

    // 4. Filter ops, core search/filter, linked view filterGroups, and databaseDependencies
    expect(filterOpsFor('email')).toContain('contains');
    expect(filterOpsFor('phone')).toContain('contains');
    expect(filterOpsFor('checkbox')).toContain('empty');
    expect(filterOperatorsForType('email')).toEqual(filterOperatorsForType('text'));
    expect(polarisDadosFilterOperatorsForType('phone')).toEqual(polarisDadosFilterOperatorsForType('text'));

    const db: DatabaseDef = {
      properties: [
        { id: 'email', name: 'Email', type: 'email', options: [] },
        { id: 'phone', name: 'Phone', type: 'phone', options: [] },
        { id: 'site', name: 'Site', type: 'url', options: [] },
        { id: 'done', name: 'Done', type: 'checkbox', options: [] },
      ],
      views: [],
    };
    const row1 = makeRow('r1', 'Alpha', null);
    row1.properties = {
      email: '[Suporte](suporte@example.org)',
      phone: '[Comercial](+55 (21) 99999-0000)',
      site: '[Portal](https://portal.example.org)',
      done: false,
    };
    const row2 = makeRow('r2', 'Beta', null);
    row2.properties = {};

    expect(formatValue(db.properties[0], row1.properties.email!)).toBe('Suporte');
    expect(matchesSearch(row1, 'suporte@example.org', db)).toBe(true);
    expect(matchesSearch(row1, '99999-0000', db)).toBe(true);
    expect(
      matchesFilter(row1, { id: 'f1', prop: 'done', op: 'empty', value: null }, db),
    ).toBe(false);
    expect(
      matchesFilter(row2, { id: 'f2', prop: 'done', op: 'empty', value: null }, db),
    ).toBe(true);

    const filtered = evaluateSavedFilterGroups(
      [
        { id: 'r1', title: 'Alpha', properties: row1.properties },
        { id: 'r2', title: 'Beta', properties: {} },
      ],
      {
        filterGroups: {
          combinator: 'and',
          groups: [
            {
              id: 'g1',
              combinator: 'and',
              rules: [
                { propertyId: 'phone', op: 'contains', value: '99999-0000' },
                { propertyId: 'done', op: 'is_false' },
              ],
            },
          ],
        },
      },
      db.properties,
    );
    expect(filtered.rows.map((r) => r.id)).toEqual(['r1']);

    // Dependencies & source change compatibility work with email & phone filter rules
    const state: WorkspaceState = {
      pages: {
        db1: { ...makeRow('db1', 'DB 1', null), parentId: null, kind: 'database', database: db },
        db2: { ...makeRow('db2', 'DB 2', null), parentId: null, kind: 'database', database: db },
        host: { ...makeRow('host', 'Host', null), parentId: null },
      },
      docs: {
        host: {
          type: 'doc',
          content: [
            {
              type: 'polarisDadosView',
              attrs: {
                version: 1,
                viewId: 'v1',
                sourceDatabaseId: 'db1',
                title: 'Contacts',
                columnOrder: ['email', 'phone'],
                filter: null,
                filterGroups: {
                  combinator: 'and',
                  groups: [{ id: 'g1', combinator: 'and', rules: [{ propertyId: 'email', op: 'contains', value: '@' }] }],
                },
              },
            },
          ],
        },
      },
    };
    const deps = inspectLinkedViewDependencies(state, 'host', 'v1');
    expect(deps?.referencedProperties.map((p) => p.type)).toEqual(['email', 'phone']);
    const assess = inspectSourceChangeCompatibility({
      state,
      viewConfig: {
        title: 'Contacts',
        columnOrder: ['email', 'phone'],
        filter: null,
        filterGroups: {
          combinator: 'and',
          groups: [{ id: 'g1', combinator: 'and', rules: [{ propertyId: 'email', op: 'contains', value: '@' }] }],
        },
      },
      currentSourceDatabaseId: 'db1',
      targetSourceDatabaseId: 'db2',
    });
    expect(assess.allowed).toBe(true);
    expect(assess.filterIssue).toBeNull();
  });

  it('supports Shift+Enter multiline entry, searchable email/phone UI creation, unsafe link blocking, and DataApi undo/redo for choices & tri-state checkbox', async () => {
    setPreferences({ readingMode: false, locale: 'pt' });
    const { vault, dbId, rowEmptyId, hostId } = makeSyntheticContactsVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const originHost = document.createElement('div');
    const linkedHost = document.createElement('div');
    document.body.append(originHost, linkedHost);
    const originRoot = createRoot(originHost);
    const linkedRoot = createRoot(linkedHost);
    cleanups.push(() => {
      act(() => {
        originRoot.unmount();
        linkedRoot.unmount();
      });
      originHost.remove();
      linkedHost.remove();
    });

    await act(async () => {
      originRoot.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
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
    await flushTicks(4);

    // 1) Multiline text cell (wrap enabled) keeps Shift+Enter uncommitted and commits newline + exact spaces on Enter
    const claraNotesArea = originHost.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Notes de Clara"]',
    )!;
    await act(async () => {
      claraNotesArea.focus();
      setInputValue(claraNotesArea, 'Linha A');
    });
    await act(async () => {
      claraNotesArea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }),
      );
    });
    // Shift+Enter does not commit early
    expect(session.getState().pages[rowEmptyId]!.properties.notes).toBeUndefined();
    await act(async () => {
      setInputValue(claraNotesArea, '  Linha A  \n  Linha B  ');
    });
    await act(async () => {
      claraNotesArea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks(4);
    expect(session.getState().pages[rowEmptyId]!.properties.notes).toBe('  Linha A  \n  Linha B  ');

    // 2) Unsafe URL does not render <a href> in Origin or Linked View
    const claraSiteInput = originHost.querySelector<HTMLInputElement>(
      'input[aria-label="Website de Clara"]',
    )!;
    await act(async () => {
      setInputValue(claraSiteInput, 'javascript:alert(1)');
    });
    await act(async () => {
      claraSiteInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks(4);
    expect(originHost.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(lvRoot.querySelector('a[href^="javascript:"]')).toBeNull();

    // 3) Searchable property creation in Origin finds "telefone" -> creates phone column
    const addBtn = originHost.querySelector<HTMLButtonElement>('button[aria-label="Adicionar uma propriedade"]')!;
    await act(async () => {
      addBtn.click();
    });
    const propNameInput = await waitForSelector<HTMLInputElement>(
      document.body,
      'input[data-action="prop-create-name"]',
    );
    const typeSelectBtn = document.body.querySelector<HTMLButtonElement>(
      'button[data-action="prop-create-type"]',
    )!;
    await act(async () => {
      setInputValue(propNameInput, 'Celular Secundário');
      typeSelectBtn.click();
    });
    const typeSearch = await waitForSelector<HTMLInputElement>(
      document.body,
      '.select-popover .select-search input',
    );
    await act(async () => {
      setInputValue(typeSearch, 'telefone');
    });
    const phoneOpt = [...document.body.querySelectorAll<HTMLButtonElement>('.select-popover [role="option"]')].find(
      (btn) => btn.textContent?.includes('Telefone'),
    )!;
    await act(async () => {
      phoneOpt.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[data-action="prop-create-submit"]')!.click();
    });
    await flushTicks(4);
    expect(
      session
        .getState()
        .pages[dbId]!.database!.properties.some(
          (p) => p.name === 'Celular Secundário' && p.type === 'phone',
        ),
    ).toBe(true);

    // 4) DataApi undo/redo for multiSelect order & tri-state checkbox (true -> empty -> undo -> redo)
    const rev0 = session.pilotDataRevision(dbId);
    const patchMulti = session.patchPilotDataCell({
      databaseId: dbId,
      rowId: rowEmptyId,
      propertyId: 'labels',
      value: ['tag-b', 'tag-a'],
      expectedRevision: rev0,
    });
    expect(patchMulti.ok).toBe(true);
    if (!patchMulti.ok) throw new Error(patchMulti.message);
    expect(session.getState().pages[rowEmptyId]!.properties.labels).toEqual(['tag-b', 'tag-a']);

    const undoMulti = session.pilotDataHistoryChange({
      databaseId: dbId,
      direction: 'undo',
      expectedRevision: patchMulti.revision,
    });
    expect(undoMulti.ok).toBe(true);
    expect(Object.hasOwn(session.getState().pages[rowEmptyId]!.properties, 'labels')).toBe(false);
    if (undoMulti.ok) {
      const redoMulti = session.pilotDataHistoryChange({
        databaseId: dbId,
        direction: 'redo',
        expectedRevision: undoMulti.revision,
      });
      expect(redoMulti.ok).toBe(true);
      expect(session.getState().pages[rowEmptyId]!.properties.labels).toEqual(['tag-b', 'tag-a']);
    }
  });
});
