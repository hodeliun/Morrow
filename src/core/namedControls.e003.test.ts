import { describe, expect, it } from 'vitest';
import { applyCommand, createNamedControlHistoryReplayCommand } from './commands';
import {
  defaultBoundedNumericControlFormat,
  namedControlValueError,
  namedControlValueErrorInState,
  normalizeNamedControls,
} from './controls';
import { dateRangeForPreset } from './dateRanges';
import { emptyDoc, newPageMeta } from './model';
import type { NamedControlDef, WorkspaceState } from './model';
import { markdownToDoc } from './markdown/parse';
import { docToMarkdown } from './markdown/serialize';
import { findUnrepresentablePageContent } from './vault/compatibility';
import { composeFrontmatter, managedFrontmatter, readPageText, renderPageText } from './vault/pageFile';

const control: NamedControlDef = {
  id: 'summary',
  name: 'Summary',
  type: 'text',
  value: 'Current',
  defaultValue: 'Initial',
};

function stateWithPage(): WorkspaceState {
  const page = {
    ...newPageMeta({ id: 'page-1', parentId: null, title: 'Controls', createdAt: 1 }),
    controls: [control],
  };
  return { pages: { [page.id]: page }, docs: { [page.id]: emptyDoc() } };
}

function apply(state: WorkspaceState, command: Parameters<typeof applyCommand>[1]): WorkspaceState {
  const result = applyCommand(state, command);
  if (!result.ok) throw new Error(result.error);
  return result.value.state;
}

describe('named scalar controls (#453)', () => {
  it('keeps current value, default value, clear, and reset distinct', () => {
    let state = stateWithPage();
    state = apply(state, {
      type: 'page.control.configure',
      id: 'page-1',
      now: 2,
      control: { ...control, name: 'Project summary', defaultValue: 'Updated default' },
    });
    expect(state.pages['page-1']!.controls?.[0]).toMatchObject({
      value: 'Current',
      defaultValue: 'Updated default',
      name: 'Project summary',
    });

    state = apply(state, {
      type: 'page.control.setValue',
      id: 'page-1',
      controlId: control.id,
      value: null,
      now: 3,
    });
    expect(state.pages['page-1']!.controls?.[0]).toMatchObject({
      value: null,
      defaultValue: 'Updated default',
    });
    state = apply(state, { type: 'page.control.reset', id: 'page-1', controlId: control.id, now: 4 });
    expect(state.pages['page-1']!.controls?.[0]).toMatchObject({
      value: 'Updated default',
      defaultValue: 'Updated default',
    });
  });

  it('accepts supported T23 scalar controls with an inert empty options array', () => {
    const legacy = normalizeNamedControls([
      {
        id: 'old-text',
        name: 'Old text',
        type: 'text',
        value: '',
        defaultValue: '',
        options: [],
      },
    ]);
    expect(legacy).toEqual([
      {
        id: 'old-text',
        name: 'Old text',
        type: 'text',
        options: [],
        value: '',
        defaultValue: '',
      },
    ]);
    const controls = normalizeNamedControls([
      {
        id: 'amount',
        name: 'Amount',
        type: 'number',
        value: 2.5,
        defaultValue: 0,
        options: [],
        format: { min: 0, max: 10, step: 0.5 },
      },
      {
        id: 'range',
        name: 'Range',
        type: 'slider',
        value: 4,
        defaultValue: 2,
        options: [],
        format: { min: 2, max: 8, step: 2 },
      },
      { id: 'done', name: 'Done', type: 'checkbox', value: false, defaultValue: true, options: [] },
      { id: 'due', name: 'Due', type: 'date', value: '2026-12-07', defaultValue: '', options: [] },
      {
        id: 'email',
        name: 'Email',
        type: 'text',
        textFormat: 'email',
        value: 'a@example.com',
        defaultValue: '',
        options: [],
      },
    ]);
    expect(controls).toMatchObject([
      { id: 'amount', type: 'number', value: 2.5, format: { min: 0, max: 10, step: 0.5 }, options: [] },
      { id: 'range', type: 'slider', value: 4, format: { min: 2, max: 8, step: 2 }, options: [] },
      { id: 'done', type: 'checkbox', value: false, defaultValue: true, options: [] },
      { id: 'due', type: 'date', value: '2026-12-07', defaultValue: '', options: [] },
      { id: 'email', type: 'text', textFormat: 'email', value: 'a@example.com', options: [] },
    ]);
    expect(
      normalizeNamedControls([
        { id: 'choice', name: 'Choice', type: 'select', value: 'x', defaultValue: 'x', options: [] },
      ]),
    ).toBeNull();
    expect(
      normalizeNamedControls([
        {
          id: 'amount',
          name: 'Amount',
          type: 'number',
          value: 2,
          defaultValue: 1,
          format: { currency: 'USD' },
        },
      ]),
    ).toBeNull();
  });

  it('validates scalar bounds and step without losing false, zero, blank, or date values', () => {
    const numeric = {
      id: 'amount',
      name: 'Amount',
      type: 'number' as const,
      value: 0,
      defaultValue: 0,
      format: { min: 0, max: 10, step: 0.5 },
    };
    const slider = {
      id: 'range',
      name: 'Range',
      type: 'slider' as const,
      value: 2,
      defaultValue: 2,
      format: { min: 2, max: 8, step: 2 },
    };
    expect(namedControlValueError(numeric, 0)).toBeNull();
    expect(namedControlValueError(numeric, 2.5)).toBeNull();
    expect(namedControlValueError(numeric, 10.5)).toContain('at most');
    expect(namedControlValueError(numeric, 2.6)).toContain('steps of 0.5');
    expect(namedControlValueError(numeric, '2')).toContain('finite number');
    expect(namedControlValueError(slider, 8)).toBeNull();
    expect(namedControlValueError(slider, 1)).toContain('at least 2');
    expect(namedControlValueError(slider, 5)).toContain('steps of 2');
    expect(namedControlValueError({ ...slider, format: undefined }, 101)).toContain('at most 100');
    expect(
      namedControlValueError(
        { id: 'done', name: 'Done', type: 'checkbox', value: false, defaultValue: true },
        false,
      ),
    ).toBeNull();
    expect(
      namedControlValueError({ id: 'due', name: 'Due', type: 'date', value: '', defaultValue: null }, ''),
    ).toBeNull();
    expect(
      namedControlValueError(
        { id: 'due', name: 'Due', type: 'date', value: null, defaultValue: null },
        '2026-02-30',
      ),
    ).toContain('real date');
    expect(namedControlValueError({ ...control, textFormat: 'email' }, 'not-an-email')).toContain(
      'valid email',
    );
  });

  it('rejects effective slider ranges against implicit bounds even when both values are blank', () => {
    const invalidRanges: NamedControlDef[] = [
      {
        id: 'minimum-too-high',
        name: 'Slider',
        type: 'slider',
        format: { min: 101 },
        value: null,
        defaultValue: null,
      },
      {
        id: 'maximum-too-low',
        name: 'Slider',
        type: 'slider',
        format: { max: -1 },
        value: null,
        defaultValue: null,
      },
    ];

    for (const invalidRange of invalidRanges) {
      expect(namedControlValueError(invalidRange, null)).toContain('maximum');
      expect(normalizeNamedControls([invalidRange])).toBeNull();
      const configured = applyCommand(stateWithPage(), {
        type: 'page.control.configure',
        id: 'page-1',
        control: invalidRange,
        now: 5,
      });
      expect(configured.ok).toBe(false);
    }
  });

  it('applies and resets numbers, checkboxes, and dates as typed values', () => {
    let state = stateWithPage();
    const scalarControls: NamedControlDef[] = [
      {
        id: 'number',
        name: 'Number',
        type: 'number',
        value: 0,
        defaultValue: 2.5,
        format: { min: 0, max: 10, step: 0.5 },
      },
      {
        id: 'slider',
        name: 'Slider',
        type: 'slider',
        value: 2,
        defaultValue: 4,
        format: { min: 2, max: 8, step: 2 },
      },
      { id: 'checkbox', name: 'Checkbox', type: 'checkbox', value: false, defaultValue: true },
      { id: 'date', name: 'Date', type: 'date', value: null, defaultValue: '2026-12-07' },
    ];
    for (const control of scalarControls) {
      state = apply(state, { type: 'page.control.configure', id: 'page-1', now: 2, control });
    }
    for (const control of scalarControls) {
      state = apply(state, { type: 'page.control.reset', id: 'page-1', controlId: control.id, now: 3 });
    }
    expect(
      state.pages['page-1']!.controls?.filter((item) => item.id !== 'summary').map((item) => item.value),
    ).toEqual([2.5, 4, true, '2026-12-07']);
  });

  it('round trips an identified marker and separate values through Markdown and YAML', () => {
    const page = {
      ...newPageMeta({ id: 'page-1', parentId: null, title: 'Controls', createdAt: 1 }),
      controls: [control],
    };
    const body = 'Selected: <span data-morrow-control="summary">Summary</span>.';
    const frontmatter = composeFrontmatter(managedFrontmatter(page, 'Controls', null), {}, null, page);
    const saved = renderPageText(frontmatter, null, body);
    const reopened = readPageText(saved);

    expect(reopened.error).toBeNull();
    expect(reopened.controls).toEqual([control]);
    const parsed = markdownToDoc(reopened.body);
    expect(parsed.content?.[0]?.content).toContainEqual({
      type: 'namedControl',
      attrs: { controlId: 'summary', label: 'Summary' },
    });
    expect(docToMarkdown(parsed)).toContain('<span data-morrow-control="summary">Summary</span>');
    expect(findUnrepresentablePageContent(saved)).toBeNull();

    const missingDefinition = renderPageText(
      frontmatter,
      null,
      '<span data-morrow-control="missing">Missing</span>',
    );
    expect(findUnrepresentablePageContent(missingDefinition)).not.toBeNull();
  });

  it('writes an unconfigured draft as literal text and never a dangling marker', () => {
    const draft = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'namedControl',
              attrs: { controlId: 'pending', label: 'Pending field', provisional: true },
            },
          ],
        },
      ],
    };
    const body = docToMarkdown(draft);
    expect(body).toContain('Pending field');
    expect(body).not.toContain('data-morrow-control');
    expect(findUnrepresentablePageContent(body)).toBeNull();
  });

  it('duplicates a note with an internal control reference remapped to the copy', () => {
    const source = {
      ...newPageMeta({ id: 'source', parentId: null, title: 'Source', createdAt: 1 }),
      controls: [control],
    };
    const remote = {
      ...newPageMeta({ id: 'other', parentId: null, title: 'Other', createdAt: 1 }),
      controls: [{ ...control, name: 'Remote summary' }],
    };
    const state: WorkspaceState = {
      pages: { source, other: remote },
      docs: {
        source: {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                {
                  type: 'namedControl',
                  attrs: { controlId: control.id, pageId: 'source', label: control.name },
                },
              ],
            },
            {
              type: 'paragraph',
              content: [{
                type: 'namedControl',
                attrs: { controlId: control.id, pageId: 'other', label: 'Remote summary' },
              }],
            },
          ],
        },
        other: emptyDoc(),
      },
    };
    const duplicated = apply(state, { type: 'page.duplicate', id: 'source', newId: 'copy', now: 2 });
    expect(duplicated.pages.copy!.controls?.map((item) => item.id)).toEqual(['copy_c1']);
    expect(duplicated.docs.source!.content?.[0]?.content?.[0]).toMatchObject({
      type: 'namedControl',
      attrs: { pageId: 'source', controlId: control.id },
    });
    expect(duplicated.docs.copy!.content?.[0]?.content?.[0]).toMatchObject({
      type: 'namedControl',
      attrs: { pageId: 'copy', controlId: 'copy_c1' },
    });
    expect(duplicated.docs.copy!.content?.[1]?.content?.[0]).toMatchObject({
      type: 'namedControl',
      attrs: { pageId: 'other', controlId: control.id },
    });
  });
});

describe('named option and relation controls (#384)', () => {
  it('keeps option IDs attached through rename, reorder, set, clear, and reset', () => {
    const choice: NamedControlDef = {
      id: 'priority',
      name: 'Priority',
      type: 'multiSelect',
      options: [
        { id: 'p1', name: 'High', color: 'red' },
        { id: 'p2', name: 'Normal', color: 'blue' },
      ],
      value: ['p1', 'p2'],
      defaultValue: ['p2'],
    };
    let state = stateWithPage();
    state = apply(state, { type: 'page.control.configure', id: 'page-1', control: choice, now: 2 });
    state = apply(state, {
      type: 'page.control.configure',
      id: 'page-1',
      control: {
        ...choice,
        options: [
          { id: 'p2', name: 'Standard', color: 'blue' },
          { id: 'p1', name: 'Urgent', color: 'red' },
        ],
      },
      now: 3,
    });
    expect(state.pages['page-1']!.controls?.find((item) => item.id === choice.id)).toMatchObject({
      value: ['p1', 'p2'],
      defaultValue: ['p2'],
      options: [
        { id: 'p2', name: 'Standard' },
        { id: 'p1', name: 'Urgent' },
      ],
    });

    state = apply(state, {
      type: 'page.control.setValue',
      id: 'page-1',
      controlId: choice.id,
      value: ['p1'],
      now: 4,
    });
    expect(state.pages['page-1']!.controls?.find((item) => item.id === choice.id)?.value).toEqual(['p1']);
    state = apply(state, {
      type: 'page.control.setValue',
      id: 'page-1',
      controlId: choice.id,
      value: null,
      now: 5,
    });
    expect(state.pages['page-1']!.controls?.find((item) => item.id === choice.id)?.value).toBeNull();
    state = apply(state, { type: 'page.control.reset', id: 'page-1', controlId: choice.id, now: 6 });
    expect(state.pages['page-1']!.controls?.find((item) => item.id === choice.id)).toMatchObject({
      value: ['p2'],
      defaultValue: ['p2'],
    });

    const droppedInUseOption = applyCommand(state, {
      type: 'page.control.configure',
      id: 'page-1',
      control: { ...choice, options: [{ id: 'p1', name: 'Urgent', color: 'red' }] },
      now: 7,
    });
    expect(droppedInUseOption.ok).toBe(false);
    expect(
      state.pages['page-1']!.controls?.find((item) => item.id === choice.id)?.options?.map((item) => item.id),
    ).toEqual(['p2', 'p1']);
  });

  it('resolves relations by database and row identity, never by labels', () => {
    const page = {
      ...newPageMeta({ id: 'note', parentId: null, title: 'Note', createdAt: 1 }),
      controls: [],
    };
    const firstTable = {
      ...newPageMeta({ id: 'table-a', parentId: null, title: 'Customers A', createdAt: 1 }),
      kind: 'database' as const,
      database: { properties: [], views: [] },
    };
    const secondTable = {
      ...newPageMeta({ id: 'table-b', parentId: null, title: 'Customers B', createdAt: 1 }),
      kind: 'database' as const,
      database: { properties: [], views: [] },
    };
    const firstRow = newPageMeta({ id: 'row-a', parentId: firstTable.id, title: 'Same label', createdAt: 1 });
    const secondRow = newPageMeta({
      id: 'row-b',
      parentId: secondTable.id,
      title: 'Same label',
      createdAt: 1,
    });
    const relation: NamedControlDef = {
      id: 'customer',
      name: 'Customer',
      type: 'relation',
      relation: { targetDatabaseId: firstTable.id, multiple: false },
      value: firstRow.id,
      defaultValue: firstRow.id,
    };
    const state: WorkspaceState = {
      pages: {
        [page.id]: page,
        [firstTable.id]: firstTable,
        [secondTable.id]: secondTable,
        [firstRow.id]: firstRow,
        [secondRow.id]: secondRow,
      },
      docs: {},
    };
    expect(namedControlValueErrorInState(relation, firstRow.id, state)).toBeNull();
    expect(namedControlValueErrorInState(relation, secondRow.id, state)).toContain('selected database');
    const mismatch = applyCommand(state, {
      type: 'page.control.configure',
      id: page.id,
      control: { ...relation, relation: { targetDatabaseId: secondTable.id, multiple: false } },
      now: 2,
    });
    expect(mismatch.ok).toBe(false);
  });

  it('rejects includeValue relation rewrites to rows that are wrong-table, missing, or trashed', () => {
    const table = (id: string, title: string) => ({
      ...newPageMeta({ id, parentId: null, title, createdAt: 1 }),
      kind: 'database' as const,
      database: { properties: [], views: [] },
    });
    const targetTable = table('target-table', 'Target');
    const otherTable = table('other-table', 'Other');
    const currentRow = newPageMeta({
      id: 'current-row',
      parentId: targetTable.id,
      title: 'Current',
      createdAt: 1,
    });
    const trashedRow = newPageMeta({
      id: 'trashed-row',
      parentId: targetTable.id,
      title: 'Trashed',
      createdAt: 1,
    });
    const otherRow = newPageMeta({ id: 'other-row', parentId: otherTable.id, title: 'Other', createdAt: 1 });
    const relation: NamedControlDef = {
      id: 'related',
      name: 'Related record',
      type: 'relation',
      relation: { targetDatabaseId: targetTable.id, multiple: false },
      value: currentRow.id,
      defaultValue: currentRow.id,
    };
    const writer = {
      ...newPageMeta({ id: 'writer', parentId: null, title: 'Writer', createdAt: 1 }),
      controls: [relation],
    };
    const state: WorkspaceState = {
      pages: {
        [targetTable.id]: targetTable,
        [otherTable.id]: otherTable,
        [currentRow.id]: currentRow,
        [trashedRow.id]: trashedRow,
        [otherRow.id]: otherRow,
        [writer.id]: writer,
      },
      docs: { [writer.id]: emptyDoc() },
    };
    const trashed = applyCommand(state, { type: 'page.trash', id: trashedRow.id, now: 2 });
    expect(trashed.ok).toBe(true);
    if (!trashed.ok) return;

    for (const [value, source] of [
      [otherRow.id, state],
      ['missing-row', state],
      [trashedRow.id, trashed.value.state],
    ] as const) {
      const result = applyCommand(source, {
        type: 'page.control.configure',
        id: writer.id,
        includeValue: true,
        control: { ...relation, value },
        now: 3,
      });
      expect(result.ok).toBe(false);
      expect(source.pages[writer.id]!.controls?.[0]?.value).toBe(currentRow.id);
    }
    expect(trashed.value.state.pages[trashedRow.id]!.trashedAt).not.toBeNull();
  });

  it('rejects duplicate relation row IDs at both decode and command boundaries', () => {
    const multi: NamedControlDef = {
      id: 'related',
      name: 'Related rows',
      type: 'relation',
      relation: { targetDatabaseId: 'target-table', multiple: true },
      value: ['target-row'],
      defaultValue: [],
    };
    expect(namedControlValueError(multi, ['target-row', 'target-row'])).not.toBeNull();
    expect(normalizeNamedControls([{ ...multi, value: ['target-row', 'target-row'] }])).toBeNull();
    const table = {
      ...newPageMeta({ id: 'target-table', parentId: null, title: 'Target', createdAt: 1 }),
      kind: 'database' as const,
      database: { properties: [], views: [] },
    };
    const row = newPageMeta({ id: 'target-row', parentId: table.id, title: 'Target row', createdAt: 1 });
    const page = {
      ...newPageMeta({ id: 'writer', parentId: null, title: 'Writer', createdAt: 1 }),
      controls: [multi],
    };
    const state: WorkspaceState = {
      pages: { [page.id]: page, [table.id]: table, [row.id]: row },
      docs: { [page.id]: emptyDoc() },
    };
    const result = applyCommand(state, {
      type: 'page.control.setValue',
      id: page.id,
      controlId: multi.id,
      value: ['target-row', 'target-row'],
      now: 2,
    });
    expect(result.ok).toBe(false);
    expect(state.pages[page.id]!.controls?.[0]?.value).toEqual(['target-row']);
    const replay = createNamedControlHistoryReplayCommand(
      {
        type: 'page.control.setValue',
        id: page.id,
        controlId: multi.id,
        value: ['target-row', 'target-row'],
        now: 3,
      },
      multi,
      ['target-row'],
    );
    expect(applyCommand(state, replay).ok).toBe(false);
  });
});

describe('scale, progress, and date-range controls (#393)', () => {
  it('normalizes named numeric controls and ordered ISO date ranges without changing raw values', () => {
    const scaleFormat = defaultBoundedNumericControlFormat('scale');
    const progressFormat = defaultBoundedNumericControlFormat('progress');
    const controls = normalizeNamedControls([
      {
        id: 'rating',
        name: 'Rating',
        type: 'scale',
        value: 4,
        defaultValue: 0,
        format: {
          ...scaleFormat,
          min: 0,
          max: 5,
          step: 1,
          scaleIcon: 'number',
          color: 'purple',
          showValue: false,
        },
      },
      {
        id: 'completion',
        name: 'Completion',
        type: 'progress',
        value: 0,
        defaultValue: 12.5,
        format: { ...progressFormat, min: 0, max: 100, step: 0.5 },
      },
      {
        id: 'window',
        name: 'Window',
        type: 'dateRange',
        value: ['2026-12-01', '2026-12-07'],
        defaultValue: ['2026-11-01', '2026-11-30'],
      },
      {
        id: 'blank-window',
        name: 'Blank window',
        type: 'dateRange',
        value: null,
        defaultValue: null,
      },
    ]);

    expect(controls).toMatchObject([
      {
        id: 'rating',
        type: 'scale',
        value: 4,
        defaultValue: 0,
        format: { scaleIcon: 'number', color: 'purple', showValue: false },
      },
      { id: 'completion', type: 'progress', value: 0, defaultValue: 12.5 },
      {
        id: 'window',
        type: 'dateRange',
        value: ['2026-12-01', '2026-12-07'],
        defaultValue: ['2026-11-01', '2026-11-30'],
      },
      { id: 'blank-window', type: 'dateRange', value: null, defaultValue: null },
    ]);
    expect(
      normalizeNamedControls([
        {
          id: 'bad-scale',
          name: 'Scale',
          type: 'scale',
          value: 2,
          defaultValue: 1,
          format: { min: 1, max: 5, step: 1.5 },
        },
      ]),
    ).toBeNull();
    expect(
      normalizeNamedControls([
        {
          id: 'bad-progress',
          name: 'Progress',
          type: 'progress',
          value: 2,
          defaultValue: 1,
          format: { min: 0, max: 100, step: 3 },
        },
      ]),
    ).toBeNull();
    expect(
      normalizeNamedControls([
        {
          id: 'reversed',
          name: 'Reversed',
          type: 'dateRange',
          value: ['2026-12-08', '2026-12-07'],
          defaultValue: null,
        },
      ]),
    ).toBeNull();
    expect(
      normalizeNamedControls([
        {
          id: 'invalid-date',
          name: 'Invalid date',
          type: 'dateRange',
          value: ['2026-02-30', '2026-03-01'],
          defaultValue: null,
        },
      ]),
    ).toBeNull();
  });

  it('resets a date range to its stored default and calculates local-calendar presets once', () => {
    const window: NamedControlDef = {
      id: 'window',
      name: 'Window',
      type: 'dateRange',
      value: ['2026-12-01', '2026-12-07'],
      defaultValue: ['2026-11-01', '2026-11-30'],
    };
    const page = {
      ...newPageMeta({ id: 'preset-page', parentId: null, title: 'Date ranges', createdAt: 1 }),
      controls: [window],
    };
    let state: WorkspaceState = { pages: { [page.id]: page }, docs: { [page.id]: emptyDoc() } };
    state = apply(state, { type: 'page.control.reset', id: page.id, controlId: window.id, now: 2 });
    expect(state.pages[page.id]!.controls?.[0]?.value).toEqual(['2026-11-01', '2026-11-30']);

    const monthEnd = new Date(2024, 1, 29, 23, 45);
    expect(dateRangeForPreset('today', monthEnd)).toEqual(['2024-02-29', '2024-02-29']);
    expect(dateRangeForPreset('lastSevenDays', monthEnd)).toEqual(['2024-02-23', '2024-02-29']);
    expect(dateRangeForPreset('currentMonth', monthEnd)).toEqual(['2024-02-01', '2024-02-29']);
    expect(dateRangeForPreset('nextSevenDays', monthEnd)).toEqual(['2024-02-29', '2024-03-06']);
    expect(dateRangeForPreset('today', new Date(Number.NaN))).toBeNull();
  });
});
