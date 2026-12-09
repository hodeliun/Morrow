import { afterEach, describe, expect, it } from 'vitest';
import { formatFormulaResultValue, formulaResult, setRelatedLookup, valueOf } from './database';
import type { DatabaseDef, PageMeta, PropDef } from './model';

function property(id: string, name: string, type: PropDef['type'], extra: Partial<PropDef> = {}): PropDef {
  return { id, name, type, options: [], ...extra };
}

function formula(id: string, name: string, expression: string): PropDef {
  return property(id, name, 'formula', { formula: expression });
}

function database(properties: PropDef[]): DatabaseDef {
  return { properties, views: [], legacyFormulaDialect: 'polaris-dados-v1' };
}

function page(id: string, databaseId: string, properties: PageMeta['properties'] = {}): PageMeta {
  return {
    id,
    parentId: databaseId,
    title: id,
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
    properties,
    extra: {},
    database: null,
    cover: null,
    coverPosition: 50,
    tags: [],
    encrypted: false,
  };
}

function evaluate(database_: DatabaseDef, row: PageMeta, id: string) {
  const property_ = database_.properties.find((candidate) => candidate.id === id);
  if (!property_) throw new Error(`Missing test formula ${id}`);
  return formulaResult(row, property_, database_);
}

afterEach(() => setRelatedLookup(null));

describe('legacy local list formulas (#419)', () => {
  it('returns typed nested lists and evaluates list dependents from raw values', () => {
    const schema = database([
      formula('mixed', 'Mixed', 'List(0, false, null, 1.5)'),
      formula('nested', 'Nested', '[1, [2, "safe", false]]'),
      formula('mapped', 'Mapped', 'FormulaMap(Sequence(3), CurrentValue * 2)'),
      formula('foreach', 'For each', 'ForEach(Sequence(3), CurrentValue * 2)'),
      formula('mapped-total', 'Mapped total', 'thisRow.Mapped.Sum()'),
      formula('alias', 'Alias', 'WithName(thisRow.Mixed, values, values)'),
    ]);
    const row = page('row-1', 'db');

    expect(evaluate(schema, row, 'mixed')).toEqual({ value: [0, false, null, 1.5], error: null });
    expect(evaluate(schema, row, 'nested')).toEqual({ value: [1, [2, 'safe', false]], error: null });
    expect(evaluate(schema, row, 'mapped')).toEqual({ value: [2, 4, 6], error: null });
    expect(evaluate(schema, row, 'foreach')).toEqual({ value: [2, 4, 6], error: null });
    expect(evaluate(schema, row, 'mapped-total')).toEqual({ value: 12, error: null });
    expect(evaluate(schema, row, 'alias')).toEqual({ value: [0, false, null, 1.5], error: null });
    expect(formatFormulaResultValue(schema.properties[0], evaluate(schema, row, 'mixed').value)).toBe(
      '0, false, null, 1.5',
    );
    expect(valueOf(row, 'mixed', schema)).toEqual(['0', 'false', 'null', '1.5']);
  });

  it('implements strict list methods, positional first/last, and empty-list results', () => {
    const schema = database([
      formula('sum', 'Sum', 'List(2, 3).Sum()'),
      formula('average', 'Average', 'List(2, 4).Average()'),
      formula('avg', 'Avg', 'List(2, 4).Avg()'),
      formula('min', 'Min', 'List(2, 4).Min()'),
      formula('max', 'Max', 'List(2, 4).Max()'),
      formula('count', 'Count', 'List(null, false, 0, "").Count()'),
      formula('first', 'First', 'List(false, "middle", 0).First()'),
      formula('last', 'Last', 'List(false, "middle", 0).Last()'),
      formula('first-function', 'First function', 'First(List(false, "middle", 0))'),
      formula('last-function', 'Last function', 'Last(List(false, "middle", 0))'),
      formula('last-empty-text', 'Last empty text', 'List(false, "middle", "").Last()'),
      formula('empty-sum', 'Empty sum', 'List().Sum()'),
      formula('empty-average', 'Empty average', 'List().Average()'),
      formula('empty-min', 'Empty min', 'List().Min()'),
      formula('empty-max', 'Empty max', 'List().Max()'),
      formula('empty-count', 'Empty count', 'List().Count()'),
      formula('empty-first', 'Empty first', 'List().First()'),
      formula('empty-last', 'Empty last', 'List().Last()'),
    ]);
    const row = page('row-1', 'db');

    for (const [id, value] of [
      ['sum', 5],
      ['average', 3],
      ['avg', 3],
      ['min', 2],
      ['max', 4],
      ['count', 3],
      ['first', false],
      ['last', 0],
      ['first-function', false],
      ['last-function', 0],
      ['last-empty-text', ''],
      ['empty-sum', 0],
      ['empty-average', null],
      ['empty-min', null],
      ['empty-max', null],
      ['empty-count', 0],
      ['empty-first', null],
      ['empty-last', null],
    ] as const) {
      expect(evaluate(schema, row, id)).toEqual({ value, error: null });
    }
  });

  it('keeps strict method errors recoverable through IfError and preserves free Sum coercion', () => {
    const schema = database([
      formula('wrong-receiver', 'Wrong receiver', '1.Sum()'),
      formula('wrong-arity', 'Wrong arity', 'List(1).Sum(2)'),
      formula('numeric-only', 'Numeric only', 'List(1, "2").Sum()'),
      formula('recovered', 'Recovered', 'IfError(List(1, "2").Sum(), 9)'),
      formula('free-sum', 'Free Sum', 'Sum("2", 3)'),
      formula('free-sum-empty', 'Free empty Sum', 'Sum()'),
      formula('no-recovery', 'No recovery', 'IfError(List(1, "2").Sum(), 1 / 0)'),
    ]);
    const row = page('row-1', 'db');

    expect(evaluate(schema, row, 'wrong-receiver').error).toBe('Sum() needs a local list of values.');
    expect(evaluate(schema, row, 'wrong-arity').error).toBe('Sum() takes no arguments.');
    expect(evaluate(schema, row, 'numeric-only').error).toBe('Sum() only accepts finite numbers.');
    expect(evaluate(schema, row, 'recovered')).toEqual({ value: 9, error: null });
    expect(evaluate(schema, row, 'free-sum')).toEqual({ value: 5, error: null });
    expect(evaluate(schema, row, 'free-sum-empty')).toEqual({ value: 0, error: null });
    expect(evaluate(schema, row, 'no-recovery').error).toBe('Division by zero is not allowed');
  });

  it('keeps conditional branches lazy, preserves null/false/zero, and supports conversions and diagnostics', () => {
    const schema = database([
      formula('if-null', 'If null', 'If(false, 1 / 0, null)'),
      formula('if-false', 'If false', 'If(0, 1 / 0, false)'),
      formula('switch-zero', 'Switch zero', 'Switch("match", "match", 0, 1 / 0)'),
      formula('switch-default', 'Switch default', 'Switch("none", "match", 1, "fallback")'),
      formula('error-null', 'Error null', 'IfError(null, 1 / 0)'),
      formula('error-false', 'Error false', 'IfError(false, 1 / 0)'),
      formula('error-zero', 'Error zero', 'IfError(0, 1 / 0)'),
      formula('to-number', 'To number', 'ToNumber("2.5")'),
      formula('number-alias', 'Number alias', 'Number("4")'),
      formula('to-text', 'To text', 'ToText(false)'),
      formula('text-alias', 'Text alias', 'Text(0)'),
      formula('format-alias', 'Format alias', 'Format(5)'),
      formula('bad-conversion', 'Bad conversion', 'IfError(ToNumber("x"), 7)'),
      formula('row-reference', 'Row reference', 'thisRow'),
      formula('row-in-list', 'Row in list', 'List(thisRow)'),
      formula('row-text', 'Row text', 'ToText(thisRow)'),
      formula('missing', 'Missing field', 'thisRow.Missing'),
      formula('cycle-a', 'CycleA', 'thisRow.CycleB'),
      formula('cycle-b', 'CycleB', 'thisRow.CycleA'),
    ]);
    const row = page('row-1', 'db');

    for (const [id, value] of [
      ['if-null', null],
      ['if-false', false],
      ['switch-zero', 0],
      ['switch-default', 'fallback'],
      ['error-null', null],
      ['error-false', false],
      ['error-zero', 0],
      ['to-number', 2.5],
      ['number-alias', 4],
      ['to-text', 'false'],
      ['text-alias', '0'],
      ['format-alias', '5'],
      ['bad-conversion', 7],
    ] as const) {
      expect(evaluate(schema, row, id)).toEqual({ value, error: null });
    }
    expect(evaluate(schema, row, 'missing').error).toBe('There is no property called “Missing”.');
    expect(evaluate(schema, row, 'cycle-a').error).toBe('Formula cycle at “CycleA”.');
    expect(evaluate(schema, row, 'row-reference').error).toBe(
      'Formula dependencies must return a scalar value.',
    );
    expect(evaluate(schema, row, 'row-in-list').error).toBe(
      'Formula results cannot contain row or table references.',
    );
    expect(evaluate(schema, row, 'row-text').error).toBe(
      'Row and table references cannot be converted to text.',
    );
  });

  it('keeps the 2,000-item method limit and bounds expanded nested outputs before display', () => {
    const schema = database([
      property('values', 'Values', 'text'),
      formula('count', 'Count', 'thisRow.Values.Count()'),
      formula('sequence', 'Sequence', 'Sequence(2000).Sum()'),
      formula('too-large-sequence', 'Too large sequence', 'Sequence(2001).Sum()'),
    ]);
    const maxRow = page('max-row', 'db', { values: Array.from({ length: 2000 }, () => 'x') });
    const overRow = page('over-row', 'db', { values: Array.from({ length: 2001 }, () => 'x') });

    expect(evaluate(schema, maxRow, 'count')).toEqual({ value: 2000, error: null });
    expect(evaluate(schema, overRow, 'count').error).toBe('Count() is limited to 2000 values.');
    expect(evaluate(schema, maxRow, 'sequence')).toEqual({ value: 2_001_000, error: null });
    expect(evaluate(schema, maxRow, 'too-large-sequence').error).toBe('Sequence() is limited to 2000 values');

    let expanded = '1';
    for (let index = 0; index < 16; index++) {
      expanded = `WithName(${expanded}, item, List(item, item, item, item))`;
    }
    expect(expanded.length).toBeLessThan(2000);
    const expansionSchema = database([
      formula('expanded-text', 'Expanded text', `ToText(${expanded})`),
      formula('expanded-list', 'Expanded list', expanded),
    ]);
    const resultText = evaluate(expansionSchema, page('row-2', 'db'), 'expanded-text');
    expect(resultText.error).toBe('This formula expands to too many list values.');
    expect(evaluate(expansionSchema, page('row-2', 'db'), 'expanded-list').error).toContain(
      '10000 expanded values',
    );
  });

  it('keeps official prop and rollup scalar-only while accepting their existing scalar results', () => {
    const sourceSchema = database([
      property('amount', 'Amount', 'number'),
      formula('list', 'List result', 'List(1, 2)'),
      formula('via-list', 'Via list', 'prop("List result")'),
      formula('twice', 'Twice', 'prop("Amount") * 2'),
      property('tasks', 'Tasks', 'relation', { relation: 'tasks-db' }),
      formula('rolled-list', 'Rolled list', 'rollup("Tasks", "List result", "sum")'),
      formula('rolled-scalar', 'Rolled scalar', 'rollup("Tasks", "Cost", "sum")'),
    ]);
    const sourceRow = page('source-row', 'source-db', { amount: 4, tasks: ['task-row'] });
    const targetSchema = database([
      property('cost-source', 'Cost source', 'number'),
      formula('cost', 'Cost', 'prop("Cost source") * 2'),
      formula('list-result', 'List result', 'List(1, 2)'),
    ]);
    const targetRow = page('task-row', 'tasks-db', { 'cost-source': 3 });
    setRelatedLookup(() => [{ page: targetRow, database: targetSchema }]);

    expect(evaluate(sourceSchema, sourceRow, 'via-list').error).toBe(
      'prop() does not support list-valued formula results.',
    );
    expect(evaluate(sourceSchema, sourceRow, 'twice')).toEqual({ value: 8, error: null });
    expect(evaluate(sourceSchema, sourceRow, 'rolled-list').error).toBe(
      'rollup() does not support list-valued formula results.',
    );
    expect(evaluate(sourceSchema, sourceRow, 'rolled-scalar')).toEqual({ value: 6, error: null });
  });
});
