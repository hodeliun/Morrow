import { describe, expect, it } from 'vitest';
import { applyCommand } from './commands';
import { namedControlValueError, normalizeNamedControls } from './controls';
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

  it('duplicates a note with literal control text and no copied definition', () => {
    const source = {
      ...newPageMeta({ id: 'source', parentId: null, title: 'Source', createdAt: 1 }),
      controls: [control],
    };
    const state: WorkspaceState = {
      pages: { source },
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
          ],
        },
      },
    };
    const duplicated = apply(state, { type: 'page.duplicate', id: 'source', newId: 'copy', now: 2 });
    expect(duplicated.pages.copy!.controls).toEqual([]);
    expect(duplicated.docs.source!.content?.[0]?.content?.[0]).toMatchObject({
      type: 'namedControl',
      attrs: { pageId: 'source', controlId: control.id },
    });
    expect(duplicated.docs.copy!.content?.[0]?.content?.[0]).toEqual({ type: 'text', text: control.name });
  });
});
