// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { applyCommand } from '../../core/commands';
import {
  formatCivilDate,
  formatDateTimeForInput,
  formatDuration,
  formatTimestampDisplay,
  isValidCivilDate,
  isValidIsoDateTime,
  parseDateTimeInput,
  parseDurationInput,
} from '../../core/dateTimeDuration';
import { encodePolarisDadosViewMarker } from '../../core/polarisDadosView';
import type { PolarisDadosViewData } from '../../core/polarisDadosView';
import { planPropertyConversion } from '../../core/propertyConversion';
import { dueRecurrences } from '../../core/recurring';
import { setTaskChecked } from '../../core/tasks';
import { findUnrepresentablePageContent } from '../../core/vault/compatibility';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { resolveBulkValue } from '../components/database/BulkEdit';
import { DatabaseView } from '../components/database/DatabaseView';
import { formFields, formValues } from '../components/database/FormView';
import { propertyTypeOptions } from '../components/database/formatCatalogs';
import { PageEditor } from '../editor/PageEditor';
import { propLabel } from '../i18n/labels';
import { setPreferences } from '../platform/preferences';
import { setSession, useWorkspace } from '../workspace';
import { evaluateSavedFilterGroups } from './linkedViewFilters';

let seq = 0;
const newId = () => `e003-dt-${++seq}`;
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

function makeTemporalVault() {
  const dbId = 'db-schedule';
  const rowAlphaId = 'row-alpha';
  const rowBetaId = 'row-beta';
  const hostId = 'note-overview';
  const taskNoteId = 'note-tasks';
  const tplId = 'note-recurring-tpl';

  const dbMarkdown = `---
# Keep database comment
kind: database
customDbMeta: schedule-v1
database:
  properties:
    - id: due_date
      name: Due Date
      type: date
    - id: meeting_at
      name: Meeting At
      type: datetime
      timezone: UTC
    - id: elapsed
      name: Elapsed
      type: duration
    - id: created_on
      name: Created On
      type: createdTime
      timezone: UTC
    - id: updated_on
      name: Updated On
      type: updatedTime
      timezone: UTC
    - id: notes
      name: Notes
      type: text
  views:
    - id: tbl
      name: Table
      type: table
    - id: cal
      name: Calendar
      type: calendar
      dateProp: due_date
---
# Schedule DB
`;

  const rowAlphaMarkdown = `---
# Keep alpha row comment
customRowKey: alpha-preserve
anchor: &alphaAnchor
  tag: s1
mirror: *alphaAnchor
Due Date: 2026-06-15
Meeting At: 2026-06-15T14:30:00Z
Elapsed: 5400
Notes: Kickoff session
---
Alpha row body.
`;

  const rowBetaMarkdown = `---
Due Date: 2026-06-20
Meeting At: 2026-06-20T09:00:00-03:00
Elapsed: 1800
Notes: Follow up
---
Beta row body.
`;

  const linkedView: PolarisDadosViewData = {
    version: 1,
    viewId: 'lv-schedule',
    sourceDatabaseId: dbId,
    title: 'Linked Schedule',
    columnOrder: [],
    filter: null,
  };

  const hostMarkdown = `---
kind: page
---
# Overview

${viewMarker(linkedView)}
`;

  const taskMarkdown = `---
kind: page
---
# Weekly Tasks

- [ ] Standup [[2026-06-15]] 🔁 every week
`;

  const tplMarkdown = `---
repeat: daily
repeat-into: Overview
repeat-last: 2026-06-14
---
Daily standup template.
`;

  const createdAlpha = Date.UTC(2026, 5, 1, 10, 0, 0); // 2026-06-01T10:00:00Z
  const createdBeta = Date.UTC(2026, 5, 2, 12, 0, 0);

  const originalNow = Date.now;
  let clock = Date.UTC(2026, 5, 10, 15, 0, 0);
  Date.now = () => (clock += 60_000);
  cleanups.push(() => {
    Date.now = originalNow;
  });

  const vault = new MemoryVault({
    'Schedule.md': dbMarkdown,
    'Schedule/Alpha.md': rowAlphaMarkdown,
    'Schedule/Beta.md': rowBetaMarkdown,
    'Overview.md': hostMarkdown,
    'Tasks.md': taskMarkdown,
    'Templates.md': '---\nkind: templates\n---\n# Templates\n',
    'Templates/Daily.md': tplMarkdown,
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Schedule.md': { id: dbId, created: createdAlpha, order: 0 },
        'Schedule/Alpha.md': { id: rowAlphaId, parent: dbId, created: createdAlpha, order: 0 },
        'Schedule/Beta.md': { id: rowBetaId, parent: dbId, created: createdBeta, order: 1 },
        'Overview.md': { id: hostId, created: createdAlpha, order: 1 },
        'Tasks.md': { id: taskNoteId, created: createdAlpha, order: 2 },
        'Templates.md': { id: 'templates-root', created: createdAlpha, order: 3 },
        'Templates/Daily.md': { id: tplId, parent: 'templates-root', created: createdAlpha, order: 0 },
      },
    }),
  });

  return { vault, dbId, rowAlphaId, rowBetaId, hostId, taskNoteId, tplId, createdAlpha };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    cleanup?.();
  }
  document.body.innerHTML = '';
  await flushTicks(2);
});

describe('E003-G62 (#374 · PAR-016): date, datetime, duration, createdTime and updatedTime', () => {
  it('separates civil dates from zoned datetime timestamps and roundtrips across two timezones without drift', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const { vault, dbId, rowAlphaId, rowBetaId, hostId } = makeTemporalVault();

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    // Civil date never shifts in any timezone (including UTC+14 / UTC-11)
    expect(formatCivilDate('2026-06-15', 'en')).toBe('Jun 15, 2026');
    // Beta loaded with -03:00 offset -> normalized to exact UTC instant 2026-06-20T12:00:00.000Z
    expect(session.getState().pages[rowBetaId]!.properties['meeting_at']).toBe('2026-06-20T12:00:00.000Z');
    // Alpha loaded with Z -> normalized to 2026-06-15T14:30:00.000Z
    expect(session.getState().pages[rowAlphaId]!.properties['meeting_at']).toBe('2026-06-15T14:30:00.000Z');

    // Timezone roundtrip: UTC <-> America/Sao_Paulo <-> Asia/Tokyo
    expect(formatDateTimeForInput('2026-06-15T14:30:00.000Z', 'UTC')).toBe('2026-06-15T14:30');
    expect(formatDateTimeForInput('2026-06-15T14:30:00.000Z', 'America/Sao_Paulo')).toBe('2026-06-15T11:30');
    expect(formatDateTimeForInput('2026-06-15T19:45:00.000Z', 'Asia/Tokyo')).toBe('2026-06-16T04:45');
    expect(parseDateTimeInput('2026-06-15T11:30', 'America/Sao_Paulo')).toEqual({
      ok: true,
      value: '2026-06-15T14:30:00.000Z',
    });
    expect(parseDateTimeInput('2026-06-16T04:45', 'Asia/Tokyo')).toEqual({
      ok: true,
      value: '2026-06-15T19:45:00.000Z',
    });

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
    await waitForSelector<HTMLTableElement>(noteHost, 'table');

    const originDateText = originHost
      .querySelector<HTMLElement>('button[aria-label="Due Date of Alpha"]')
      ?.textContent?.trim();
    const linkedDateText = noteHost
      .querySelector<HTMLElement>(`table tr[data-row-id="${rowAlphaId}"] td[data-field="due_date"]`)
      ?.textContent?.trim();
    expect(originDateText).toBe('Jun 15, 2026');
    expect(linkedDateText).toBe('Jun 15, 2026');

    const utcDisplay = formatTimestampDisplay('2026-06-15T14:30:00.000Z', 'en', 'UTC');
    expect(
      originHost
        .querySelector<HTMLElement>('button[aria-label="Meeting At of Alpha"]')
        ?.textContent?.trim(),
    ).toBe(utcDisplay);
    expect(
      noteHost
        .querySelector<HTMLElement>(`table tr[data-row-id="${rowAlphaId}"] td[data-field="meeting_at"]`)
        ?.textContent?.trim(),
    ).toBe(utcDisplay);

    // Switch Meeting At timezone from UTC to America/Sao_Paulo via PropertySettings
    const meetingHeader = originHost.querySelector<HTMLButtonElement>(
      'th[data-col-id="meeting_at"] button.db-header',
    )!;
    expect(meetingHeader).toBeTruthy();
    await act(async () => {
      meetingHeader.click();
    });
    await flushTicks(4);

    const tzTrigger = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="prop-timezone-select"]',
    );
    await act(async () => {
      tzTrigger.click();
    });
    await flushTicks(4);
    const tzSearch = await waitForSelector<HTMLInputElement>(
      document.body,
      '.select-search input',
    );
    await act(async () => {
      setInputValue(tzSearch, 'America/Sao_Paulo');
    });
    await flushTicks(3);
    const spOpt = [...document.body.querySelectorAll<HTMLButtonElement>('button.select-option')].find((btn) =>
      btn.textContent?.includes('America/Sao_Paulo'),
    )!;
    await act(async () => {
      spOpt.click();
    });
    await flushTicks(10);

    // Civil date stays untouched (Jun 15, 2026), while Meeting At shifts display to America/Sao_Paulo without mutating stored UTC ISO!
    expect(session.getState().pages[rowAlphaId]!.properties['due_date']).toBe('2026-06-15');
    expect(session.getState().pages[rowAlphaId]!.properties['meeting_at']).toBe('2026-06-15T14:30:00.000Z');
    const spDisplay = formatTimestampDisplay('2026-06-15T14:30:00.000Z', 'en', 'America/Sao_Paulo');
    expect(
      originHost
        .querySelector<HTMLElement>('button[aria-label="Meeting At of Alpha"]')
        ?.textContent?.trim(),
    ).toBe(spDisplay);
    expect(
      noteHost
        .querySelector<HTMLElement>(`table tr[data-row-id="${rowAlphaId}"] td[data-field="meeting_at"]`)
        ?.textContent?.trim(),
    ).toBe(spDisplay);

    // Edit Meeting At in America/Sao_Paulo to 16:45 (which is 19:45 UTC) via Origin DateTimeCell
    const meetingBtn = originHost.querySelector<HTMLButtonElement>(
      'button[aria-label="Meeting At of Alpha"]',
    )!;
    await act(async () => {
      meetingBtn.click();
    });
    await flushTicks(4);
    const dtInput = await waitForSelector<HTMLInputElement>(
      originHost,
      'input[data-prop-input="datetime"][aria-label="Meeting At of Alpha"]',
    );
    expect(dtInput.value).toBe('2026-06-15T11:30');
    await act(async () => {
      setInputValue(dtInput, '2026-06-15T16:45');
      dtInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks(10);

    expect(session.getState().pages[rowAlphaId]!.properties['meeting_at']).toBe('2026-06-15T19:45:00.000Z');

    // Switch timezone to Asia/Tokyo -> displays 2026-06-16 04:45 and roundtrips back to same UTC instant
    const meetingHeader2 = originHost.querySelector<HTMLButtonElement>(
      'th[data-col-id="meeting_at"] button.db-header',
    )!;
    await act(async () => {
      meetingHeader2.click();
    });
    await flushTicks(4);
    const tzTrigger2 = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="prop-timezone-select"]',
    );
    await act(async () => {
      tzTrigger2.click();
    });
    await flushTicks(4);
    const tzSearch2 = await waitForSelector<HTMLInputElement>(document.body, '.select-search input');
    await act(async () => {
      setInputValue(tzSearch2, 'Asia/Tokyo');
    });
    await flushTicks(3);
    const tokyoOpt = [...document.body.querySelectorAll<HTMLButtonElement>('button.select-option')].find(
      (btn) => btn.textContent?.includes('Asia/Tokyo'),
    )!;
    await act(async () => {
      tokyoOpt.click();
    });
    await flushTicks(10);

    const tokyoDisplay = formatTimestampDisplay('2026-06-15T19:45:00.000Z', 'en', 'Asia/Tokyo');
    expect(
      originHost
        .querySelector<HTMLElement>('button[aria-label="Meeting At of Alpha"]')
        ?.textContent?.trim(),
    ).toBe(tokyoDisplay);
    expect(
      noteHost
        .querySelector<HTMLElement>(`table tr[data-row-id="${rowAlphaId}"] td[data-field="meeting_at"]`)
        ?.textContent?.trim(),
    ).toBe(tokyoDisplay);
    expect(session.getState().pages[rowAlphaId]!.properties['meeting_at']).toBe('2026-06-15T19:45:00.000Z');
  });

  it('validates boundaries (rejects 2026-02-30 and negative/invalid durations) across core, Origin and PolarisDadosView', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const { vault, dbId, rowAlphaId, hostId } = makeTemporalVault();

    // Unit validation checks
    expect(isValidCivilDate('2026-02-30')).toBe(false);
    expect(isValidCivilDate('2025-02-29')).toBe(false);
    expect(isValidCivilDate('2024-02-29')).toBe(true);
    expect(isValidIsoDateTime('2026-02-30T10:00:00Z')).toBe(false);
    expect(parseDateTimeInput('2026-02-30T10:00', 'UTC').ok).toBe(false);
    expect(parseDurationInput('-10m').ok).toBe(false);
    expect(parseDurationInput('-01:00:00').ok).toBe(false);
    expect(parseDurationInput('01:75:00').ok).toBe(false);
    expect(parseDurationInput('not-a-duration').ok).toBe(false);
    expect(parseDurationInput('999999999999s').ok).toBe(false);
    expect(parseDurationInput('1h 30m')).toEqual({ ok: true, value: 5400 });
    expect(parseDurationInput('90m')).toEqual({ ok: true, value: 5400 });
    expect(parseDurationInput('01:30:00')).toEqual({ ok: true, value: 5400 });

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    // Core command rejects invalid civil date, datetime, duration, and read-only timestamp edits
    const state = session.getState();
    expect(
      applyCommand(state, {
        type: 'page.setProperties',
        id: rowAlphaId,
        values: { due_date: '2026-02-30' },
        now: Date.now(),
      }).ok,
    ).toBe(false);
    expect(
      applyCommand(state, {
        type: 'page.setProperties',
        id: rowAlphaId,
        values: { meeting_at: '2026-02-30T10:00:00Z' },
        now: Date.now(),
      }).ok,
    ).toBe(false);
    expect(
      applyCommand(state, {
        type: 'page.setProperties',
        id: rowAlphaId,
        values: { elapsed: -30 },
        now: Date.now(),
      }).ok,
    ).toBe(false);
    expect(
      applyCommand(state, {
        type: 'page.setProperties',
        id: rowAlphaId,
        values: { created_on: 123456 },
        now: Date.now(),
      }).ok,
    ).toBe(false);

    // Session patchPilotDataCell rejects invalid values and read-only createdTime/updatedTime
    const rev = session.pilotDataRevision(dbId);
    expect(
      session.patchPilotDataCell({
        databaseId: dbId,
        rowId: rowAlphaId,
        propertyId: 'due_date',
        value: '2026-02-30',
        expectedRevision: rev,
      }),
    ).toMatchObject({ ok: false, code: 'invalid-value' });
    expect(
      session.patchPilotDataCell({
        databaseId: dbId,
        rowId: rowAlphaId,
        propertyId: 'meeting_at',
        value: '2026-02-30T10:00:00Z',
        expectedRevision: rev,
      }),
    ).toMatchObject({ ok: false, code: 'invalid-value' });
    expect(
      session.patchPilotDataCell({
        databaseId: dbId,
        rowId: rowAlphaId,
        propertyId: 'elapsed',
        value: -5,
        expectedRevision: rev,
      }),
    ).toMatchObject({ ok: false, code: 'invalid-value' });
    expect(
      session.patchPilotDataCell({
        databaseId: dbId,
        rowId: rowAlphaId,
        propertyId: 'created_on',
        value: '2026-06-01T10:00:00Z',
        expectedRevision: rev,
      }),
    ).toMatchObject({ ok: false, code: 'read-only' });
    expect(
      session.patchPilotDataCell({
        databaseId: dbId,
        rowId: rowAlphaId,
        propertyId: 'updated_on',
        value: '2026-06-01T10:00:00Z',
        expectedRevision: rev,
      }),
    ).toMatchObject({ ok: false, code: 'read-only' });

    // Origin UI rejects negative duration without mutating stored value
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
    await waitForSelector<HTMLTableElement>(noteHost, 'table');

    const durBtn = originHost.querySelector<HTMLButtonElement>('button[aria-label="Elapsed of Alpha"]')!;
    await act(async () => {
      durBtn.click();
    });
    await flushTicks(3);
    const durInput = await waitForSelector<HTMLInputElement>(
      originHost,
      'input[data-prop-input="duration"][aria-label="Elapsed of Alpha"]',
    );
    await act(async () => {
      setInputValue(durInput, '-15m');
      durInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks(4);
    expect(originHost.querySelector('[role="alert"]')?.textContent).toBeTruthy();
    expect(session.getState().pages[rowAlphaId]!.properties['elapsed']).toBe(5400);

    await act(async () => {
      durInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flushTicks(3);

    // PolarisDadosView UI rejects invalid datetime (2026-02-30T10:00) and negative duration (-1h)
    const linkedDtEdit = noteHost.querySelector<HTMLButtonElement>(
      `table tr[data-row-id="${rowAlphaId}"] td[data-field="meeting_at"] button[data-action="edit"]`,
    )!;
    await act(async () => {
      linkedDtEdit.click();
    });
    await flushTicks(4);
    const linkedDtInput = await waitForSelector<HTMLInputElement>(
      noteHost,
      `input[data-row-id="${rowAlphaId}"][data-field="meeting_at"]`,
    );
    await act(async () => {
      setInputValue(linkedDtInput, '2026-02-30T10:00');
      noteHost
        .querySelector<HTMLButtonElement>(
          `td[data-field="meeting_at"] button[data-action="save"]`,
        )!
        .click();
    });
    await flushTicks(4);
    expect(noteHost.querySelector('[data-notice="error"]')).toBeTruthy();
    expect(session.getState().pages[rowAlphaId]!.properties['meeting_at']).toBe('2026-06-15T14:30:00.000Z');
    await act(async () => {
      noteHost
        .querySelector<HTMLButtonElement>(
          `td[data-field="meeting_at"] button[data-action="cancel"]`,
        )!
        .click();
    });
    await flushTicks(4);

    const linkedDurEdit = noteHost.querySelector<HTMLButtonElement>(
      `table tr[data-row-id="${rowAlphaId}"] td[data-field="elapsed"] button[data-action="edit"]`,
    )!;
    await act(async () => {
      linkedDurEdit.click();
    });
    await flushTicks(4);
    const linkedDurInput = await waitForSelector<HTMLInputElement>(
      noteHost,
      `input[data-row-id="${rowAlphaId}"][data-field="elapsed"]`,
    );
    await act(async () => {
      setInputValue(linkedDurInput, '-1h');
      noteHost
        .querySelector<HTMLButtonElement>(`td[data-field="elapsed"] button[data-action="save"]`)!
        .click();
    });
    await flushTicks(4);
    expect(noteHost.querySelector('[data-notice="error"]')).toBeTruthy();
    expect(session.getState().pages[rowAlphaId]!.properties['elapsed']).toBe(5400);
  });

  it('edits date, datetime, and duration in Origin and PolarisDadosView, preserves createdTime/updatedTime, and reopens without drift', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const { vault, dbId, rowAlphaId, hostId, createdAlpha } = makeTemporalVault();

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const initialAlphaUpdated = session.getState().pages[rowAlphaId]!.updatedAt;
    expect(session.getState().pages[rowAlphaId]!.createdAt).toBe(createdAlpha);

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
    await waitForSelector<HTMLTableElement>(noteHost, 'table');

    // createdTime & updatedTime are read-only in both Origin & Linked View (no edit button for them)
    expect(
      originHost.querySelector('button[aria-label="Created On of Alpha"]'),
    ).toBeNull();
    expect(
      originHost.querySelector('button[aria-label="Updated On of Alpha"]'),
    ).toBeNull();
    expect(
      noteHost.querySelector(
        `table tr[data-row-id="${rowAlphaId}"] td[data-field="created_on"] button[data-action="edit"]`,
      ),
    ).toBeNull();
    expect(
      noteHost.querySelector(
        `table tr[data-row-id="${rowAlphaId}"] td[data-field="updated_on"] button[data-action="edit"]`,
      ),
    ).toBeNull();

    const expectedCreatedDisplay = formatTimestampDisplay(createdAlpha, 'en', 'UTC');
    expect(
      noteHost
        .querySelector<HTMLElement>(`table tr[data-row-id="${rowAlphaId}"] td[data-field="created_on"]`)
        ?.textContent?.trim(),
    ).toBe(expectedCreatedDisplay);

    // 1. Edit duration in Origin using "01:45:00" -> 6300s ("1h 45m")
    const originDurBtn = originHost.querySelector<HTMLButtonElement>(
      'button[aria-label="Elapsed of Alpha"]',
    )!;
    await act(async () => {
      originDurBtn.click();
    });
    await flushTicks(3);
    const originDurInput = await waitForSelector<HTMLInputElement>(
      originHost,
      'input[data-prop-input="duration"][aria-label="Elapsed of Alpha"]',
    );
    await act(async () => {
      setInputValue(originDurInput, '01:45:00');
      originDurInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks(10);

    expect(session.getState().pages[rowAlphaId]!.properties['elapsed']).toBe(6300);
    expect(formatDuration(6300)).toBe('1h 45m');
    expect(
      noteHost
        .querySelector<HTMLElement>(`table tr[data-row-id="${rowAlphaId}"] td[data-field="elapsed"]`)
        ?.textContent?.trim(),
    ).toBe('1h 45m');

    // 2. Edit date, datetime, and duration in PolarisDadosView
    const linkedDateEdit = noteHost.querySelector<HTMLButtonElement>(
      `table tr[data-row-id="${rowAlphaId}"] td[data-field="due_date"] button[data-action="edit"]`,
    )!;
    await act(async () => {
      linkedDateEdit.click();
    });
    await flushTicks(4);
    const linkedDateInput = await waitForSelector<HTMLInputElement>(
      noteHost,
      `input[data-row-id="${rowAlphaId}"][data-field="due_date"]`,
    );
    await act(async () => {
      setInputValue(linkedDateInput, '2026-07-04');
      noteHost
        .querySelector<HTMLButtonElement>(`td[data-field="due_date"] button[data-action="save"]`)!
        .click();
    });
    await flushTicks(10);

    const linkedDtEdit = noteHost.querySelector<HTMLButtonElement>(
      `table tr[data-row-id="${rowAlphaId}"] td[data-field="meeting_at"] button[data-action="edit"]`,
    )!;
    await act(async () => {
      linkedDtEdit.click();
    });
    await flushTicks(4);
    const linkedDtInput = await waitForSelector<HTMLInputElement>(
      noteHost,
      `input[data-row-id="${rowAlphaId}"][data-field="meeting_at"]`,
    );
    await act(async () => {
      setInputValue(linkedDtInput, '2026-07-04T08:15');
      noteHost
        .querySelector<HTMLButtonElement>(`td[data-field="meeting_at"] button[data-action="save"]`)!
        .click();
    });
    await flushTicks(10);

    const linkedDurEdit = noteHost.querySelector<HTMLButtonElement>(
      `table tr[data-row-id="${rowAlphaId}"] td[data-field="elapsed"] button[data-action="edit"]`,
    )!;
    await act(async () => {
      linkedDurEdit.click();
    });
    await flushTicks(4);
    const linkedDurInput = await waitForSelector<HTMLInputElement>(
      noteHost,
      `input[data-row-id="${rowAlphaId}"][data-field="elapsed"]`,
    );
    await act(async () => {
      setInputValue(linkedDurInput, '2h 15m');
      noteHost
        .querySelector<HTMLButtonElement>(`td[data-field="elapsed"] button[data-action="save"]`)!
        .click();
    });
    await flushTicks(10);

    await session.flush();
    await flushTicks(4);

    // Check createdAt was NOT overwritten, while updatedAt advanced
    const editedPage = session.getState().pages[rowAlphaId]!;
    expect(editedPage.createdAt).toBe(createdAlpha);
    expect(editedPage.updatedAt).toBeGreaterThan(initialAlphaUpdated);

    // Check persisted YAML preserves unknown keys & comments, and never writes createdTime/updatedTime to row frontmatter
    const savedAlphaText = vault.text('Schedule/Alpha.md')!;
    expect(savedAlphaText).toContain('# Keep alpha row comment');
    expect(savedAlphaText).toContain('customRowKey: alpha-preserve');
    expect(savedAlphaText).toContain('Due Date: 2026-07-04');
    expect(savedAlphaText).toContain('Meeting At: 2026-07-04T08:15:00.000Z');
    expect(savedAlphaText).toContain('Elapsed: 8100');
    expect(savedAlphaText).not.toContain('Created On:');
    expect(savedAlphaText).not.toContain('Updated On:');

    // Unmount and close, then reopen vault cleanly to verify zero drift
    act(() => {
      originRoot.unmount();
      noteRoot.unmount();
    });
    await session.close();

    const reopened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopened.ok) throw new Error(reopened.error);
    const session2 = reopened.value;
    setSession(session2);
    cleanups.push(() => void session2.close());

    const reopenedRow = session2.getState().pages[rowAlphaId]!;
    expect(reopenedRow.properties['due_date']).toBe('2026-07-04');
    expect(reopenedRow.properties['meeting_at']).toBe('2026-07-04T08:15:00.000Z');
    expect(reopenedRow.properties['elapsed']).toBe(8100);
    expect(reopenedRow.createdAt).toBe(createdAlpha);
    expect(reopenedRow.updatedAt).toBeGreaterThan(0);

    const reopenNoteHost = document.createElement('div');
    document.body.append(reopenNoteHost);
    const reopenRoot = createRoot(reopenNoteHost);
    cleanups.push(() => {
      act(() => reopenRoot.unmount());
    });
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
    await flushTicks(12);
    await waitForSelector<HTMLTableElement>(reopenNoteHost, 'table');

    expect(
      reopenNoteHost
        .querySelector<HTMLElement>(`table tr[data-row-id="${rowAlphaId}"] td[data-field="due_date"]`)
        ?.textContent?.trim(),
    ).toBe('Jul 4, 2026');
    expect(
      reopenNoteHost
        .querySelector<HTMLElement>(`table tr[data-row-id="${rowAlphaId}"] td[data-field="meeting_at"]`)
        ?.textContent?.trim(),
    ).toBe(formatTimestampDisplay('2026-07-04T08:15:00.000Z', 'en', 'UTC'));
    expect(
      reopenNoteHost
        .querySelector<HTMLElement>(`table tr[data-row-id="${rowAlphaId}"] td[data-field="elapsed"]`)
        ?.textContent?.trim(),
    ).toBe('2h 15m');
    expect(
      reopenNoteHost
        .querySelector<HTMLElement>(`table tr[data-row-id="${rowAlphaId}"] td[data-field="created_on"]`)
        ?.textContent?.trim(),
    ).toBe(expectedCreatedDisplay);
    expect(
      reopenNoteHost
        .querySelector<HTMLElement>(`table tr[data-row-id="${rowAlphaId}"] td[data-field="updated_on"]`)
        ?.textContent?.trim(),
    ).toBe(formatTimestampDisplay(reopenedRow.updatedAt, 'en', 'UTC'));
  });

  it('preserves official 2.3.0 repeating dates, enforces #357 guards, supports conversion & filters, and translates pt/en/es', async () => {
    const { vault, dbId, rowAlphaId, rowBetaId, taskNoteId } = makeTemporalVault();

    // #357 compatibility guard accepts valid temporal/duration schemas and rejects invalid ones
    expect(findUnrepresentablePageContent(vault.text('Schedule.md')!)).toBeNull();
    const invalidDurationUnitYaml = `---
kind: database
database:
  properties:
    - id: d
      name: D
      type: number
      durationUnit: minutes
  views: []
---
`;
    expect(findUnrepresentablePageContent(invalidDurationUnitYaml)).toMatch(/duration unit/i);
    const invalidTimezoneYaml = `---
kind: database
database:
  properties:
    - id: d
      name: D
      type: duration
      timezone: UTC
  views: []
---
`;
    expect(findUnrepresentablePageContent(invalidTimezoneYaml)).toMatch(/timezone/i);

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    // Official 2.3.0 repeating task keeps YYYY-MM-DD and advances cleanly without timezone drift
    const taskDoc = session.getState().docs[taskNoteId]!;
    const tickedDoc = setTaskChecked(taskDoc, 0, true, new Date(2026, 5, 15, 23, 30, 0));
    expect(tickedDoc).not.toBeNull();
    const taskParagraphs = JSON.stringify(tickedDoc);
    expect(taskParagraphs).toContain('"date":"2026-06-15"');
    expect(taskParagraphs).toContain('"date":"2026-06-22"');
    expect(taskParagraphs).toContain('"repeat":"every week"');

    // Official 2.3.0 recurring template still triggers for today
    const due = dueRecurrences(session.getState(), new Date(2026, 5, 15, 12, 0, 0));
    expect(due.some((entry) => entry.key === '2026-06-15')).toBe(true);

    // Property conversion preview/plan: date -> datetime & duration -> number
    const convertDateToDt = planPropertyConversion({
      state: session.getState(),
      databaseId: dbId,
      propertyId: 'due_date',
      targetType: 'datetime',
      newId,
      now: Date.now(),
      confirmLoss: true,
    });
    expect(convertDateToDt.ok).toBe(true);
    if (convertDateToDt.ok) {
      expect(convertDateToDt.preview.rows.find((r) => r.rowId === rowAlphaId)?.afterValue).toMatch(
        /^2026-06-15T/,
      );
      expect(convertDateToDt.preview.rows.find((r) => r.rowId === rowBetaId)?.afterValue).toMatch(
        /^2026-06-20T/,
      );
    }

    // YAML omits defaults when durationUnit is not set
    expect(vault.text('Schedule.md')).not.toContain('durationUnit:');

    // Searchable type catalog includes datetime, duration, createdTime, updatedTime
    const catalogValues = propertyTypeOptions().map((opt) => opt.value);
    expect(catalogValues).toContain('datetime');
    expect(catalogValues).toContain('duration');
    expect(catalogValues).toContain('createdTime');
    expect(catalogValues).toContain('updatedTime');

    // FormView excludes read-only createdTime/updatedTime and parses datetime/duration cleanly
    const dbDef = session.getState().pages[dbId]!.database!;
    const fields = formFields(dbDef, []);
    expect(fields.map((f) => f.id)).not.toContain('created_on');
    expect(fields.map((f) => f.id)).not.toContain('updated_on');
    expect(
      formValues(fields, {
        due_date: '2026-08-01',
        meeting_at: '2026-08-01T10:00',
        elapsed: '1h 15m',
      }),
    ).toMatchObject({
      due_date: '2026-08-01',
      elapsed: 4500,
    });

    // BulkEdit resolves duration and rejects invalid civil dates
    const elapsedProp = dbDef.properties.find((p) => p.id === 'elapsed')!;
    const dateProp = dbDef.properties.find((p) => p.id === 'due_date')!;
    expect(
      resolveBulkValue(null, elapsedProp, { kind: 'scalar', text: '90m', checked: false, optionId: null }),
    ).toBe(5400);
    expect(
      resolveBulkValue(null, dateProp, { kind: 'scalar', text: '2026-02-30', checked: false, optionId: null }),
    ).toBeNull();

    // PolarisDadosView filterGroups work on duration, datetime, createdTime, and updatedTime
    const dataSnapshot = session.getState();
    const apiRows = [
      {
        id: rowAlphaId,
        title: 'Alpha',
        createdAt: dataSnapshot.pages[rowAlphaId]!.createdAt,
        updatedAt: dataSnapshot.pages[rowAlphaId]!.updatedAt,
        properties: dataSnapshot.pages[rowAlphaId]!.properties,
      },
      {
        id: rowBetaId,
        title: 'Beta',
        createdAt: dataSnapshot.pages[rowBetaId]!.createdAt,
        updatedAt: dataSnapshot.pages[rowBetaId]!.updatedAt,
        properties: dataSnapshot.pages[rowBetaId]!.properties,
      },
    ];
    const filteredDuration = evaluateSavedFilterGroups(
      apiRows,
      {
        filterGroups: {
          combinator: 'and',
          groups: [
            {
              id: 'g1',
              combinator: 'and',
              rules: [{ propertyId: 'elapsed', op: 'gte', value: '1h' }],
            },
          ],
        },
      },
      dbDef.properties,
    );
    expect(filteredDuration.rows.map((r) => r.id)).toEqual([rowAlphaId]);

    const filteredDatetime = evaluateSavedFilterGroups(
      apiRows,
      {
        filterGroups: {
          combinator: 'and',
          groups: [
            {
              id: 'g2',
              combinator: 'and',
              rules: [{ propertyId: 'meeting_at', op: 'after', value: '2026-06-18' }],
            },
          ],
        },
      },
      dbDef.properties,
    );
    expect(filteredDatetime.rows.map((r) => r.id)).toEqual([rowBetaId]);

    const filteredCreated = evaluateSavedFilterGroups(
      apiRows,
      {
        filterGroups: {
          combinator: 'and',
          groups: [
            {
              id: 'g3',
              combinator: 'and',
              rules: [{ propertyId: 'created_on', op: 'eq', value: '2026-06-01' }],
            },
          ],
        },
      },
      dbDef.properties,
    );
    expect(filteredCreated.rows.map((r) => r.id)).toEqual([rowAlphaId]);

    // Translations pt / en / es
    setPreferences({ locale: 'pt' });
    expect(propLabel('datetime')).toBe('Data e hora');
    expect(propLabel('duration')).toBe('Duração');
    expect(propLabel('createdTime')).toBe('Criado em');
    expect(propLabel('updatedTime')).toBe('Última edição');

    setPreferences({ locale: 'en' });
    expect(propLabel('datetime')).toBe('Date & time');
    expect(propLabel('duration')).toBe('Duration');
    expect(propLabel('createdTime')).toBe('Created time');
    expect(propLabel('updatedTime')).toBe('Last edited time');

    setPreferences({ locale: 'es' });
    expect(propLabel('datetime')).toBe('Fecha y hora');
    expect(propLabel('duration')).toBe('Duración');
    expect(propLabel('createdTime')).toBe('Fecha de creación');
    expect(propLabel('updatedTime')).toBe('Última edición');
  });
});
