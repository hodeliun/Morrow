import { describe, expect, it } from 'vitest';
import type { IdCellRangeSelection } from './cellRange';
import { planGridFill, type GridFillColumn, type GridFillRow } from './gridFill';
import type { PropDef } from './model';

const score = { id: 'score', name: 'Score', type: 'number', options: [] } as PropDef;
const due = { id: 'due', name: 'Due', type: 'date', options: [] } as PropDef;
const notes = { id: 'notes', name: 'Notes', type: 'text', options: [] } as PropDef;
const status = {
  id: 'status',
  name: 'Status',
  type: 'select',
  options: [
    { id: 'open-id', name: 'Open', color: 'blue' },
    { id: 'done-id', name: 'Done', color: 'green' },
  ],
} as PropDef;

const oneColumn = (property: PropDef): GridFillColumn[] => [
  { id: property.id, type: property.type, property, editable: true },
];
const rowsFor = (columnId: string, values: readonly unknown[]): GridFillRow[] =>
  values.map((value, index) => ({
    id: `row-${index + 1}`,
    title: `Row ${index + 1}`,
    properties: { [columnId]: value as never },
  }));
const range = (start: string, end = start, colId = 'score'): IdCellRangeSelection => ({
  anchor: { rowId: start, colId },
  focus: { rowId: end, colId },
});

describe('grid fill planner (#387 · PAR-025)', () => {
  it('previews copied and arithmetic numeric patterns without mutating the visible rows', () => {
    const rows = rowsFor('score', [10, 25, 99, 99]);
    const columns = oneColumn(score);
    const sourceRange = range('row-1', 'row-2');
    const copied = planGridFill({
      rows,
      columns,
      sourceRange,
      targetCell: { rowId: 'row-4', colId: 'score' },
      mode: 'copy',
    });
    expect(copied.ok).toBe(true);
    if (copied.ok) {
      expect(copied.value.updates.map((cell) => cell.value)).toEqual([10, 25]);
      expect(copied.value.affectedCells).toBe(2);
      expect(copied.value.canSequence).toBe(true);
    }

    const sequence = planGridFill({
      rows,
      columns,
      sourceRange,
      targetCell: { rowId: 'row-4', colId: 'score' },
      mode: 'sequence',
    });
    expect(sequence.ok).toBe(true);
    if (sequence.ok) {
      expect(sequence.value.updates.map((cell) => cell.value)).toEqual([40, 55]);
      expect(sequence.value.detectedStep).toBe(15);
    }
    expect(rows.map((row) => row.properties.score)).toEqual([10, 25, 99, 99]);
  });

  it('continues negative and zero steps and copies one seed instead of inferring a series', () => {
    const columns = oneColumn(score);
    const negative = planGridFill({
      rows: rowsFor('score', [10, 5, 99, 99]),
      columns,
      sourceRange: range('row-1', 'row-2'),
      targetCell: { rowId: 'row-4', colId: 'score' },
      mode: 'sequence',
    });
    expect(negative.ok && negative.value.updates.map((cell) => cell.value)).toEqual([0, -5]);
    if (negative.ok) expect(negative.value.detectedStep).toBe(-5);

    const zeroStep = planGridFill({
      rows: rowsFor('score', [7, 7, 99]),
      columns,
      sourceRange: range('row-1', 'row-2'),
      targetCell: { rowId: 'row-3', colId: 'score' },
      mode: 'sequence',
    });
    expect(zeroStep.ok && zeroStep.value.updates.map((cell) => cell.value)).toEqual([7]);
    if (zeroStep.ok) expect(zeroStep.value.detectedStep).toBe(0);

    const oneSeed = planGridFill({
      rows: rowsFor('score', [0, 0, 0]),
      columns,
      sourceRange: range('row-1'),
      targetCell: { rowId: 'row-3', colId: 'score' },
      mode: 'copy',
    });
    expect(oneSeed.ok && oneSeed.value.updates.map((cell) => cell.value)).toEqual([0, 0]);
    if (oneSeed.ok) expect(oneSeed.value.canSequence).toBe(false);
  });

  it('increments only date properties by civil days, independent of time zones', () => {
    const plan = planGridFill({
      rows: rowsFor('due', ['2026-03-07', '2026-03-08', null, null]),
      columns: oneColumn(due),
      sourceRange: range('row-1', 'row-2', 'due'),
      targetCell: { rowId: 'row-4', colId: 'due' },
      mode: 'sequence',
    });
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.value.updates.map((cell) => cell.value)).toEqual(['2026-03-09', '2026-03-10']);

    const dateText = planGridFill({
      rows: rowsFor('notes', ['2026-10-21', '2026-10-22', null]),
      columns: oneColumn(notes),
      sourceRange: range('row-1', 'row-2', 'notes'),
      targetCell: { rowId: 'row-3', colId: 'notes' },
      mode: 'sequence',
    });
    expect(dateText.ok).toBe(true);
    if (dateText.ok) {
      expect(dateText.value.canSequence).toBe(false);
      expect(dateText.value.updates.map((cell) => cell.value)).toEqual(['2026-10-21']);
    }
  });

  it('uses only the supplied visible row order and repeats existing choice IDs', () => {
    const rows: GridFillRow[] = [
      { id: 'alpha', title: 'Alpha', properties: { score: 10, status: 'open-id' } },
      { id: 'gamma', title: 'Gamma', properties: { score: 40, status: 'done-id' } },
      { id: 'delta', title: 'Delta', properties: { score: 99, status: null } },
    ];
    const filtered = planGridFill({
      rows,
      columns: oneColumn(score),
      sourceRange: range('alpha', 'gamma'),
      targetCell: { rowId: 'delta', colId: 'score' },
      mode: 'sequence',
    });
    expect(filtered.ok).toBe(true);
    if (filtered.ok) expect(filtered.value.updates).toEqual([{ rowId: 'delta', propertyId: 'score', value: 70 }]);

    const choice = planGridFill({
      rows,
      columns: oneColumn(status),
      sourceRange: range('alpha', 'gamma', 'status'),
      targetCell: { rowId: 'delta', colId: 'status' },
      mode: 'sequence',
    });
    expect(choice.ok).toBe(true);
    if (choice.ok) {
      expect(choice.value.canSequence).toBe(false);
      expect(choice.value.updates).toEqual([{ rowId: 'delta', propertyId: 'status', value: 'open-id' }]);
    }
  });

  it('rejects diagonal, readonly, incompatible, malformed, and oversized targets as a whole', () => {
    const rows = rowsFor('score', [1, 2, 3]);
    const columns = [...oneColumn(score), { id: 'notes', type: 'text' as const, property: notes, editable: true }];
    expect(planGridFill({
      rows: rows.map((row) => ({ ...row, properties: { ...row.properties, notes: 'text' } })),
      columns,
      sourceRange: range('row-1'),
      targetCell: { rowId: 'row-3', colId: 'notes' },
      mode: 'copy',
    })).toEqual({ ok: false, error: 'one-axis-only' });
    expect(planGridFill({
      rows,
      columns: [{ id: 'score', type: 'number', property: score, editable: false }],
      sourceRange: range('row-1'),
      targetCell: { rowId: 'row-3', colId: 'score' },
      mode: 'copy',
    })).toEqual({ ok: false, error: 'read-only-cell' });
    expect(planGridFill({
      rows,
      columns,
      sourceRange: range('row-1'),
      targetCell: { rowId: 'row-1', colId: 'notes' },
      mode: 'copy',
    })).toEqual({ ok: false, error: 'incompatible-cell' });
    expect(planGridFill({
      rows: rowsFor('score', [1, Number.NaN, 3]),
      columns: oneColumn(score),
      sourceRange: range('row-1', 'row-2'),
      targetCell: { rowId: 'row-3', colId: 'score' },
      mode: 'copy',
    })).toEqual({ ok: false, error: 'invalid-source-value' });
    expect(planGridFill({
      rows: rowsFor('score', [1, 2, 3, 4]),
      columns: oneColumn(score),
      sourceRange: range('row-1'),
      targetCell: { rowId: 'row-4', colId: 'score' },
      mode: 'copy',
      maxCells: 2,
    })).toEqual({ ok: false, error: 'limit-exceeded' });
  });

  it('validates generated numbers against the destination property constraints', () => {
    const start = { id: 'start', name: 'Start', type: 'number', options: [], max: 2 } as PropDef;
    const next = { id: 'next', name: 'Next', type: 'number', options: [], max: 2 } as PropDef;
    const destination = { id: 'destination', name: 'Destination', type: 'number', options: [], max: 100 } as PropDef;
    const plan = planGridFill({
      rows: [{ id: 'row-1', title: 'One', properties: { start: 1, next: 2, destination: null } }],
      columns: [start, next, destination].map((property) => ({
        id: property.id,
        type: property.type,
        property,
        editable: true,
      })),
      sourceRange: { anchor: { rowId: 'row-1', colId: 'start' }, focus: { rowId: 'row-1', colId: 'next' } },
      targetCell: { rowId: 'row-1', colId: 'destination' },
      mode: 'sequence',
    });
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.value.updates.map((cell) => cell.value)).toEqual([3]);
  });
});
