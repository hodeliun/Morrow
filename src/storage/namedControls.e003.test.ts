import { afterEach, describe, expect, it } from 'vitest';
import { MemoryVault } from './memoryVault';
import { WorkspaceSession } from './session';
import { VaultRepository } from './vaultRepository';
import type { Command } from '../core/commands';
import type { NamedControlDef } from '../core/model';

let activeSession: WorkspaceSession | null = null;

afterEach(async () => {
  if (activeSession) await activeSession.close();
  activeSession = null;
});

describe('named text control vault roundtrip (#452)', () => {
  it('reopens a saved control and a duplicated page with the control ID remapped', async () => {
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    activeSession = opened.value;
    const created = activeSession.execute({
      type: 'page.create',
      id: 'control-page',
      parentId: null,
      title: 'Controls',
      now: 1,
    });
    if (!created.ok) throw new Error(created.error);
    const control = {
      id: 'summary',
      name: 'Summary',
      type: 'text' as const,
      value: 'Current',
      defaultValue: 'Initial',
    };
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'namedControl',
              attrs: { controlId: 'summary', pageId: 'control-page', label: 'Summary', provisional: false },
            },
          ],
        },
      ],
    };
    const saved = activeSession.executeAll([
      { type: 'page.control.configure', id: 'control-page', control, now: 2 },
      { type: 'page.setDoc', id: 'control-page', doc, now: 2 },
    ]);
    if (!saved.ok) throw new Error(saved.error);
    expect(await activeSession.flush()).toBe(true);
    const sourcePath = activeSession.pathOf('control-page');
    if (!sourcePath) throw new Error('The source note has no vault path.');
    const sourceBeforeDuplicate = vault.text(sourcePath);
    expect(sourceBeforeDuplicate).toContain('morrowControls:');
    expect(sourceBeforeDuplicate).toContain('<span data-morrow-control="summary">Summary</span>');

    const duplicated = activeSession.execute({
      type: 'page.duplicate',
      id: 'control-page',
      newId: 'control-copy',
      now: 3,
    });
    if (!duplicated.ok) throw new Error(duplicated.error);
    expect(await activeSession.flush()).toBe(true);
    const copyPath = activeSession.pathOf('control-copy');
    if (!copyPath) throw new Error('The duplicate note has no vault path.');
    const duplicateBytes = vault.text(copyPath) ?? '';
    expect(vault.text(sourcePath)).toBe(sourceBeforeDuplicate);
    expect(duplicateBytes).toContain('Summary');
    expect(duplicateBytes).toContain('morrowControls:');
    expect(duplicateBytes).toContain('<span data-morrow-control="control-copy_c1">Summary</span>');

    await activeSession.close();
    activeSession = null;

    const reopened = await WorkspaceSession.open(new VaultRepository(vault, () => 'reopened'), {
      delayMs: 0,
    });
    if (!reopened.ok) throw new Error(reopened.error);
    activeSession = reopened.value;
    const page = activeSession.getState().pages['control-page']!;
    expect(page.controls).toEqual([control]);
    expect(activeSession.getState().docs['control-page']!.content?.[0]?.content?.[0]).toMatchObject({
      type: 'namedControl',
      attrs: { controlId: 'summary', label: 'Summary' },
    });
    expect(activeSession.getState().pages['control-copy']?.controls?.map((item) => item.id)).toEqual(['control-copy_c1']);
    expect(activeSession.getState().docs['control-copy']!.content?.[0]?.content?.[0]).toMatchObject({
      type: 'namedControl',
      attrs: { controlId: 'control-copy_c1', label: 'Summary' },
    });
  });

  it('reopens the T23 scalar fixture with its current values, defaults and inert options', async () => {
    const fixture = [
      '---',
      'morrowControls:',
      '  - id: contact',
      '    name: Contact email',
      '    type: text',
      '    textFormat: email',
      '    value: ada@example.com',
      '    defaultValue: ""',
      '    options: []',
      '  - id: amount',
      '    name: Amount',
      '    type: number',
      '    value: 2.5',
      '    defaultValue: 0',
      '    options: []',
      '    format:',
      '      min: 0',
      '      max: 10',
      '      step: 0.5',
      '  - id: progress',
      '    name: Slider',
      '    type: slider',
      '    value: 6',
      '    defaultValue: 2',
      '    options: []',
      '    format:',
      '      min: 0',
      '      max: 10',
      '      step: 2',
      '  - id: complete',
      '    name: Complete',
      '    type: checkbox',
      '    value: false',
      '    defaultValue: true',
      '    options: []',
      '  - id: due',
      '    name: Due date',
      '    type: date',
      '    value: 2026-12-07',
      '    defaultValue: null',
      '    options: []',
      '---',
      '',
      '# Legacy controls',
      '',
      'Email: <span data-morrow-control="contact">Contact email</span>',
      '',
      'Amount: <span data-morrow-control="amount">Amount</span>',
      '',
      'Slider: <span data-morrow-control="progress">Slider</span>',
      '',
      'Done: <span data-morrow-control="complete">Complete</span>',
      '',
      'Date: <span data-morrow-control="due">Due date</span>',
      '',
    ].join('\n');
    const vault = new MemoryVault({ 'Legacy controls.md': fixture });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    activeSession = opened.value;

    const page = Object.values(activeSession.getState().pages).find(
      (item) => item.title === 'Legacy controls',
    );
    expect(page).toBeDefined();
    expect(activeSession.protectedReasons.has(page!.id)).toBe(false);
    expect(page!.controls).toMatchObject([
      {
        id: 'contact',
        type: 'text',
        textFormat: 'email',
        value: 'ada@example.com',
        defaultValue: '',
        options: [],
      },
      {
        id: 'amount',
        type: 'number',
        value: 2.5,
        defaultValue: 0,
        format: { min: 0, max: 10, step: 0.5 },
        options: [],
      },
      {
        id: 'progress',
        type: 'slider',
        value: 6,
        defaultValue: 2,
        format: { min: 0, max: 10, step: 2 },
        options: [],
      },
      { id: 'complete', type: 'checkbox', value: false, defaultValue: true, options: [] },
      { id: 'due', type: 'date', value: '2026-12-07', defaultValue: null, options: [] },
    ]);
    expect(await activeSession.flush()).toBe(true);
    expect(vault.text('Legacy controls.md')).toBe(fixture);

    await activeSession.close();
    activeSession = null;
    const reopened = await WorkspaceSession.open(new VaultRepository(vault, () => 'reopened'), {
      delayMs: 0,
    });
    if (!reopened.ok) throw new Error(reopened.error);
    activeSession = reopened.value;
    const reopenedPage = Object.values(activeSession.getState().pages).find(
      (item) => item.title === 'Legacy controls',
    );
    expect(reopenedPage?.controls).toEqual(page!.controls);
    expect(vault.text('Legacy controls.md')).toBe(fixture);
  });

  it('reopens choice and relation controls with their option, table, row, and value IDs intact', async () => {
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    activeSession = opened.value;
    const controls: NamedControlDef[] = [
      {
        id: 'status',
        name: 'Status',
        type: 'select',
        options: [
          { id: 'status-open-id', name: 'Ready', color: 'green' },
          { id: 'status-later-id', name: 'Later', color: 'blue' },
        ],
        value: 'status-later-id',
        defaultValue: 'status-open-id',
      },
      {
        id: 'labels',
        name: 'Labels',
        type: 'multiSelect',
        options: [
          { id: 'label-a-id', name: 'Shared label', color: 'purple' },
          { id: 'label-b-id', name: 'Other label', color: 'orange' },
        ],
        value: ['label-b-id', 'label-a-id'],
        defaultValue: ['label-a-id'],
      },
      {
        id: 'related',
        name: 'Related records',
        type: 'relation',
        relation: { targetDatabaseId: 'target-table', multiple: true },
        value: ['target-row-b'],
        defaultValue: ['target-row-a'],
      },
    ];
    const markers = controls.map((control) => ({
      type: 'namedControl',
      attrs: { controlId: control.id, pageId: 'control-page', label: control.name, provisional: false },
    }));
    const commands: Command[] = [
      {
        type: 'page.create',
        id: 'target-table',
        parentId: null,
        title: 'Target table',
        kind: 'database',
        database: { properties: [], views: [] },
        now: 1,
      },
      { type: 'page.create', id: 'target-row-a', parentId: 'target-table', title: 'Same title', now: 1 },
      { type: 'page.create', id: 'target-row-b', parentId: 'target-table', title: 'Same title', now: 1 },
      { type: 'page.create', id: 'control-page', parentId: null, title: 'Controls', now: 1 },
      ...controls.map((control) => ({
        type: 'page.control.configure' as const,
        id: 'control-page',
        control,
        now: 2,
      })),
      {
        type: 'page.setDoc',
        id: 'control-page',
        doc: { type: 'doc', content: [{ type: 'paragraph', content: markers }] },
        now: 2,
      },
    ];
    const saved = activeSession.executeAll(commands);
    if (!saved.ok) throw new Error(saved.error);
    expect(await activeSession.flush()).toBe(true);
    const sourcePath = activeSession.pathOf('control-page');
    if (!sourcePath) throw new Error('The source note has no vault path.');
    expect(vault.text(sourcePath)).toContain('status-later-id');
    expect(vault.text(sourcePath)).toContain('target-row-b');

    await activeSession.close();
    activeSession = null;
    const reopened = await WorkspaceSession.open(new VaultRepository(vault, () => 'reopened'), {
      delayMs: 0,
    });
    if (!reopened.ok) throw new Error(reopened.error);
    activeSession = reopened.value;
    expect(activeSession.protectedReasons.has('control-page')).toBe(false);
    expect(activeSession.getState().pages['control-page']!.controls).toEqual(controls);
    const originalLabels = activeSession
      .getState()
      .pages['control-page']!.controls!.find((control) => control.id === 'labels')!;
    const resolved = activeSession.execute({
      type: 'page.control.configure',
      id: 'control-page',
      includeValue: true,
      now: 4,
      control: {
        ...originalLabels,
        options: [{ id: 'label-b-id', name: 'Other label', color: 'orange' }],
        value: ['label-b-id'],
        defaultValue: null,
      },
    });
    expect(resolved.ok).toBe(true);
    expect(await activeSession.flush()).toBe(true);
    const resolvedBytes = vault.text(sourcePath);
    expect(resolvedBytes).toContain('label-b-id');
    expect(resolvedBytes).not.toContain('label-a-id');
    await activeSession.close();
    activeSession = null;
    const reopenedAfterResolution = await WorkspaceSession.open(
      new VaultRepository(vault, () => 'resolved'),
      {
        delayMs: 0,
      },
    );
    if (!reopenedAfterResolution.ok) throw new Error(reopenedAfterResolution.error);
    activeSession = reopenedAfterResolution.value;
    expect(
      activeSession.getState().pages['control-page']!.controls!.find((control) => control.id === 'labels'),
    ).toMatchObject({
      options: [{ id: 'label-b-id', name: 'Other label', color: 'orange' }],
      value: ['label-b-id'],
      defaultValue: null,
    });
    expect(vault.text(sourcePath)).toBe(resolvedBytes);
    const sourceBeforeRejectedWrite = vault.text(sourcePath);
    const duplicateWrite = activeSession.execute({
      type: 'page.control.setValue',
      id: 'control-page',
      controlId: 'related',
      value: ['target-row-b', 'target-row-b'],
      now: 3,
    });
    expect(duplicateWrite.ok).toBe(false);
    expect(await activeSession.flush()).toBe(true);
    expect(vault.text(sourcePath)).toBe(sourceBeforeRejectedWrite);
  });

  it('protects nonrepresentable control metadata without rewriting its bytes', async () => {
    const fixture = [
      '---',
      'morrowControls:',
      '  - id: choice',
      '    name: Choice',
      '    type: select',
      '    futureMode: native',
      '    value: alpha',
      '    defaultValue: alpha',
      '    options:',
      '      - id: alpha',
      '        name: Alpha',
      '        color: blue',
      '---',
      '',
      'Choice: <span data-morrow-control="choice">Choice</span>',
      '',
    ].join('\n');
    const vault = new MemoryVault({ 'Future control.md': fixture });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    activeSession = opened.value;

    const page = Object.values(activeSession.getState().pages).find(
      (item) => item.title === 'Future control',
    );
    expect(page).toBeDefined();
    expect(activeSession.protectedReasons.get(page!.id)).toMatch(/named control metadata/i);
    expect(await activeSession.flush()).toBe(true);
    expect(vault.text('Future control.md')).toBe(fixture);
  });

  it('protects T23 sliders with invalid effective bounds without rewriting their bytes', async () => {
    const fixture = (formatKey: 'min' | 'max', formatValue: number) =>
      [
        '---',
        'morrowControls:',
        '  - id: slider',
        '    name: Slider',
        '    type: slider',
        '    value: null',
        '    defaultValue: null',
        '    options: []',
        '    format:',
        `      ${formatKey}: ${formatValue}`,
        '---',
        '',
        'Value: <span data-morrow-control="slider">Slider</span>',
        '',
      ].join('\n');
    const minimumFixture = fixture('min', 101);
    const maximumFixture = fixture('max', -1);
    const vault = new MemoryVault({
      'Invalid slider minimum.md': minimumFixture,
      'Invalid slider maximum.md': maximumFixture,
    });
    let generatedId = 0;
    const opened = await WorkspaceSession.open(
      new VaultRepository(vault, () => `generated-${++generatedId}`),
      {
        delayMs: 0,
      },
    );
    if (!opened.ok) throw new Error(opened.error);
    activeSession = opened.value;

    for (const title of ['Invalid slider minimum', 'Invalid slider maximum']) {
      const page = Object.values(activeSession.getState().pages).find((item) => item.title === title);
      expect(page).toBeDefined();
      expect(activeSession.protectedReasons.get(page!.id)).toMatch(/named control metadata/i);
    }
    expect(await activeSession.flush()).toBe(true);
    expect(vault.text('Invalid slider minimum.md')).toBe(minimumFixture);
    expect(vault.text('Invalid slider maximum.md')).toBe(maximumFixture);
  });

  it('round-trips scale, progress, and materialized date-range controls in a synthetic note', async () => {
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    activeSession = opened.value;
    const controls: NamedControlDef[] = [
      {
        id: 'rating',
        name: 'Rating',
        type: 'scale',
        value: 4,
        defaultValue: 2,
        format: { min: 1, max: 5, step: 1, scaleIcon: 'star', color: 'purple', showValue: true },
      },
      {
        id: 'completion',
        name: 'Completion',
        type: 'progress',
        value: 0,
        defaultValue: 10,
        format: { min: 0, max: 100, step: 1, color: 'green', showValue: true },
      },
      {
        id: 'window',
        name: 'Window',
        type: 'dateRange',
        value: ['2026-12-01', '2026-12-07'],
        defaultValue: ['2026-11-01', '2026-11-30'],
      },
    ];
    const created = activeSession.execute({
      type: 'page.create',
      id: 'bounded-controls',
      parentId: null,
      title: 'Bounded controls',
      now: 1,
    });
    if (!created.ok) throw new Error(created.error);
    const markerContent = controls.map((control) => ({
      type: 'namedControl',
      attrs: { controlId: control.id, pageId: 'bounded-controls', label: control.name, provisional: false },
    }));
    const configured = activeSession.executeAll([
      ...controls.map((control) => ({
        type: 'page.control.configure' as const,
        id: 'bounded-controls',
        control,
        now: 2,
      })),
      {
        type: 'page.setDoc',
        id: 'bounded-controls',
        doc: { type: 'doc', content: [{ type: 'paragraph', content: markerContent }] },
        now: 2,
      },
    ]);
    if (!configured.ok) throw new Error(configured.error);
    expect(await activeSession.flush()).toBe(true);
    const pagePath = activeSession.pathOf('bounded-controls');
    if (!pagePath) throw new Error('The synthetic note has no vault path.');
    const savedText = vault.text(pagePath);
    expect(savedText).toContain('value: 0');
    expect(savedText).toContain('value:\n');
    expect(savedText).toContain('2026-12-01');
    expect(savedText).toContain('2026-12-07');

    await activeSession.close();
    activeSession = null;
    const reopened = await WorkspaceSession.open(new VaultRepository(vault, () => 'reopened'), {
      delayMs: 0,
    });
    if (!reopened.ok) throw new Error(reopened.error);
    activeSession = reopened.value;
    expect(activeSession.getState().pages['bounded-controls']?.controls).toEqual(controls);
    expect(await activeSession.flush()).toBe(true);
    expect(vault.text(pagePath)).toBe(savedText);
  });
});
