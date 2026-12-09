// @vitest-environment happy-dom

import { describe, expect, it } from 'vitest';
import {
  gridClipboardHtml,
  parseGridClipboardData,
  planGridClipboardPaste,
  serializeGridClipboard,
  serializeGridClipboardText,
  type GridClipboardCell,
} from './gridClipboard';
import type { PropDef } from './model';

const score = { id: 'score', name: 'Score', type: 'number', options: [] } as PropDef;
const done = { id: 'done', name: 'Done', type: 'checkbox', options: [] } as PropDef;
const status = {
  id: 'status',
  name: 'Status',
  type: 'select',
  options: [
    { id: 'open-id', name: 'Open', color: 'blue' },
    { id: 'done-id', name: 'Done', color: 'green' },
  ],
} as PropDef;
const notes = { id: 'notes', name: 'Notes', type: 'text', options: [] } as PropDef;

function cell(type: GridClipboardCell['type'], value: GridClipboardCell['value'], display: string): GridClipboardCell {
  return { type, value, display };
}

function envelopeFor(rows: readonly (readonly GridClipboardCell[])[]) {
  const result = serializeGridClipboard(rows);
  if (!result.ok) throw new Error(result.error);
  return result;
}

describe('typed grid clipboard planner (#386 · PAR-024/PAR-098)', () => {
  it('keeps empty last cells and rows explicit in interoperable TSV', () => {
    expect(serializeGridClipboardText([['value', ''], ['']])).toBe('value\t""\n""');
    expect(serializeGridClipboardText([['']])).toBe('');
    const serialized = envelopeFor([[cell('text', null, '')]]);
    expect(serialized.text).toBe('');
    const parsed = parseGridClipboardData(serialized.text, gridClipboardHtml(serialized.envelope)!);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.payload.rows).toEqual([[cell('text', null, '')]]);
    }
    expect(parseGridClipboardData(serialized.text).ok).toBe(false);
  });

  it('round trips one typed snapshot and rejects mismatched or absent metadata reuse', () => {
    const serialized = envelopeFor([[
      cell('number', 0, '0'),
      cell('checkbox', false, 'false'),
      cell('select', 'Open', 'Open'),
      cell('text', null, ''),
    ]]);
    const html = gridClipboardHtml(serialized.envelope)!;
    const parsed = parseGridClipboardData(serialized.text, html);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.source).toBe('morrow');
      expect(parsed.value.payload.rows[0]!.map((item) => item.value)).toEqual([0, false, 'Open', null]);
    }

    const changedText = parseGridClipboardData('1\tfalse\tOpen\t', html);
    expect(changedText.ok).toBe(false);

    const plainOnly = parseGridClipboardData(serialized.text);
    expect(plainOnly.ok).toBe(true);
    if (plainOnly.ok) {
      expect(plainOnly.value.source).toBe('text');
      expect(plainOnly.value.payload.rows[0]!.map((item) => item.value)).toEqual(['0', 'false', 'Open', '']);
    }
    expect(parseGridClipboardData(serialized.text, '<table data-morrow-grid-clipboard="not-base64"></table>').ok).toBe(false);
    expect(parseGridClipboardData(serialized.text, '<div data-morrow-grid-clipboard="bad"></div>').ok).toBe(false);
  });

  it('converts zero, false, configured choices, and blank cells before producing any writes', () => {
    const serialized = envelopeFor([[
      cell('number', 0, '0'),
      cell('checkbox', false, 'false'),
      cell('select', 'Open', 'Open'),
      cell('text', null, ''),
    ]]);
    const planned = planGridClipboardPaste({
      payload: serialized.payload,
      rowIds: ['row-1'],
      columns: [
        { id: 'score', type: 'number', property: score, editable: true },
        { id: 'done', type: 'checkbox', property: done, editable: true },
        { id: 'status', type: 'select', property: status, editable: true },
        { id: 'notes', type: 'text', property: notes, editable: true },
      ],
      selection: { anchor: { rowId: 'row-1', colId: 'score' }, focus: { rowId: 'row-1', colId: 'score' } },
    });
    expect(planned).toEqual({
      ok: true,
      value: {
        affectedCells: 4,
        updates: [
          { rowId: 'row-1', propertyId: 'score', value: 0 },
          { rowId: 'row-1', propertyId: 'done', value: false },
          { rowId: 'row-1', propertyId: 'status', value: 'open-id' },
          { rowId: 'row-1', propertyId: 'notes', value: null },
        ],
      },
    });
  });

  it('pastes interoperable text-only TSV using destination type rules', () => {
    const parsed = parseGridClipboardData('0\tfalse\tOpen\t""');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.source).toBe('text');
    const planned = planGridClipboardPaste({
      payload: parsed.value.payload,
      rowIds: ['row-1'],
      columns: [
        { id: 'score', type: 'number', property: score, editable: true },
        { id: 'done', type: 'checkbox', property: done, editable: true },
        { id: 'status', type: 'select', property: status, editable: true },
        { id: 'notes', type: 'text', property: notes, editable: true },
      ],
      selection: { anchor: { rowId: 'row-1', colId: 'score' }, focus: { rowId: 'row-1', colId: 'score' } },
    });
    expect(planned.ok).toBe(true);
    if (planned.ok) expect(planned.value.updates.map((item) => item.value)).toEqual([0, false, 'open-id', null]);
  });

  it('rejects late incompatible values, ambiguous options, hidden targets, and title destinations', () => {
    const lateInvalid = envelopeFor([[
      cell('number', 0, '0'),
      cell('text', 'not a checkbox', 'not a checkbox'),
    ]]);
    const invalidPlan = planGridClipboardPaste({
      payload: lateInvalid.payload,
      rowIds: ['row-1'],
      columns: [
        { id: 'score', type: 'number', property: score, editable: true },
        { id: 'done', type: 'checkbox', property: done, editable: true },
      ],
      selection: { anchor: { rowId: 'row-1', colId: 'score' }, focus: { rowId: 'row-1', colId: 'score' } },
    });
    expect(invalidPlan.ok).toBe(false);

    const ambiguousStatus = {
      ...status,
      options: [
        { id: 'one', name: 'Open', color: 'blue' },
        { id: 'two', name: 'open', color: 'green' },
      ],
    } as PropDef;
    const ambiguous = envelopeFor([[cell('select', 'Open', 'Open')]]);
    expect(planGridClipboardPaste({
      payload: ambiguous.payload,
      rowIds: ['row-1'],
      columns: [{ id: 'status', type: 'select', property: ambiguousStatus, editable: true }],
      selection: { anchor: { rowId: 'row-1', colId: 'status' }, focus: { rowId: 'row-1', colId: 'status' } },
    }).ok).toBe(false);

    const single = envelopeFor([[cell('number', 0, '0')]]);
    const visibleRows = ['row-1', 'row-3'];
    expect(planGridClipboardPaste({
      payload: single.payload,
      rowIds: visibleRows,
      columns: [{ id: 'score', type: 'number', property: score, editable: true }],
      selection: { anchor: { rowId: 'row-2', colId: 'score' }, focus: { rowId: 'row-2', colId: 'score' } },
    }).ok).toBe(false);
    expect(planGridClipboardPaste({
      payload: single.payload,
      rowIds: ['row-1'],
      columns: [{ id: 'title', type: 'title', editable: false }],
      selection: { anchor: { rowId: 'row-1', colId: 'title' }, focus: { rowId: 'row-1', colId: 'title' } },
    }).ok).toBe(false);

    const relation = { id: 'relation', name: 'Relation', type: 'relation', options: [] } as PropDef;
    const relationPayload = envelopeFor([[cell('relation', ['target-row'], 'Target')]]);
    expect(planGridClipboardPaste({
      payload: relationPayload.payload,
      rowIds: ['row-1'],
      columns: [{ id: 'relation', type: 'relation', property: relation, editable: true }],
      selection: {
        anchor: { rowId: 'row-1', colId: 'relation' },
        focus: { rowId: 'row-1', colId: 'relation' },
      },
    }).ok).toBe(false);
  });

  it('fills only the selected visible range for a one-cell paste without extending the grid', () => {
    const single = envelopeFor([[cell('number', 0, '0')]]);
    const filled = planGridClipboardPaste({
      payload: single.payload,
      rowIds: ['row-1', 'row-2'],
      columns: [{ id: 'score', type: 'number', property: score, editable: true }],
      selection: { anchor: { rowId: 'row-1', colId: 'score' }, focus: { rowId: 'row-2', colId: 'score' } },
    });
    expect(filled.ok).toBe(true);
    if (filled.ok) {
      expect(filled.value.updates).toEqual([
        { rowId: 'row-1', propertyId: 'score', value: 0 },
        { rowId: 'row-2', propertyId: 'score', value: 0 },
      ]);
    }
  });

  it('starts a matrix paste at the selection anchor when the range is inverted', () => {
    const matrix = envelopeFor([
      [cell('checkbox', true, 'true')],
      [cell('checkbox', false, 'false')],
    ]);
    const inverted = planGridClipboardPaste({
      payload: matrix.payload,
      rowIds: ['row-1', 'row-2', 'row-3'],
      columns: [{ id: 'done', type: 'checkbox', property: done, editable: true }],
      selection: {
        anchor: { rowId: 'row-2', colId: 'done' },
        focus: { rowId: 'row-1', colId: 'done' },
      },
    });
    expect(inverted.ok).toBe(true);
    if (inverted.ok) {
      expect(inverted.value.updates).toEqual([
        { rowId: 'row-2', propertyId: 'done', value: true },
        { rowId: 'row-3', propertyId: 'done', value: false },
      ]);
    }
  });

  it('accepts one locale-positioned currency marker and rejects misplaced or repeated markers', () => {
    const planText = (value: string, property: PropDef, locale: string) => {
      const parsed = parseGridClipboardData(value);
      if (!parsed.ok) throw new Error(parsed.error);
      return planGridClipboardPaste({
        payload: parsed.value.payload,
        rowIds: ['row-1'],
        columns: [{ id: 'score', type: 'number', property, editable: true }],
        selection: { anchor: { rowId: 'row-1', colId: 'score' }, focus: { rowId: 'row-1', colId: 'score' } },
        locale,
      });
    };
    const usd = { ...score, display: 'currency', currency: 'USD', locale: 'en-US' } as PropDef;
    const brl = { ...score, display: 'currency', currency: 'BRL', locale: 'pt-BR' } as PropDef;
    const euro = { ...score, display: 'currency', currency: 'EUR', locale: 'de-DE' } as PropDef;
    const expectValue = (planned: ReturnType<typeof planText>, value: number) => {
      expect(planned).toMatchObject({
        ok: true,
        value: { updates: [{ rowId: 'row-1', propertyId: 'score', value }] },
      });
    };

    expect(planText('1$2', usd, 'en-US').ok).toBe(false);
    expect(planText('$1$', usd, 'en-US').ok).toBe(false);
    expect(planText('12.00$', usd, 'en-US').ok).toBe(false);
    expect(planText('$-12.00', usd, 'en-US').ok).toBe(false);
    expectValue(planText('$12.00', usd, 'en-US'), 12);
    expectValue(planText(new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(-12), usd, 'en-US'), -12);
    expectValue(planText('($12.00)', usd, 'en-US'), -12);
    expectValue(planText('12.00', usd, 'en-US'), 12);

    expectValue(planText('R$ 12,00', brl, 'pt-BR'), 12);
    expectValue(planText(new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(-12), brl, 'pt-BR'), -12);
    expectValue(planText(new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(12), euro, 'de-DE'), 12);
    expectValue(planText(new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(-12), euro, 'de-DE'), -12);
  });

  it('rejects malformed locale and grouping separators in a decimal fraction', () => {
    const text = parseGridClipboardData('1,234.5,6');
    expect(text.ok).toBe(true);
    if (text.ok) {
      expect(planGridClipboardPaste({
        payload: text.value.payload,
        rowIds: ['row-1'],
        columns: [{ id: 'score', type: 'number', property: score, editable: true }],
        selection: { anchor: { rowId: 'row-1', colId: 'score' }, focus: { rowId: 'row-1', colId: 'score' } },
        locale: 'en-US',
      }).ok).toBe(false);
    }

    const oneNumber = parseGridClipboardData('1.5');
    const invalidLocaleProperty = { ...score, locale: 'not a locale' } as PropDef;
    expect(oneNumber.ok).toBe(true);
    if (oneNumber.ok) {
      expect(planGridClipboardPaste({
        payload: oneNumber.value.payload,
        rowIds: ['row-1'],
        columns: [{ id: 'score', type: 'number', property: invalidLocaleProperty, editable: true }],
        selection: { anchor: { rowId: 'row-1', colId: 'score' }, focus: { rowId: 'row-1', colId: 'score' } },
      }).ok).toBe(false);
    }
  });
});
