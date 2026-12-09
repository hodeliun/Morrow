import { describe, expect, it } from 'vitest';
import { formatFormulaPropNumber } from './numberFormatting';
import { matchesSearch, formulaResult, setRelatedLookup, sortRows, valueOf, visibleRows } from './database';
import { shouldUseLegacyFormula } from './legacyFormula';
import type { DatabaseDef, PageMeta, PropDef, ViewDef } from './model';

function property(
  id: string,
  name: string,
  type: PropDef['type'],
  extra: Partial<PropDef> = {},
): PropDef {
  return { id, name, type, options: [], ...extra };
}

function page(id: string, databaseId: string, title: string, properties: PageMeta['properties']): PageMeta {
  return {
    id,
    parentId: databaseId,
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
    properties,
    extra: {},
    database: null,
    cover: null,
    coverPosition: 50,
    tags: [],
    encrypted: false,
  };
}

function database(properties: PropDef[], optedIn = true): DatabaseDef {
  return {
    properties,
    views: [],
    ...(optedIn ? { legacyFormulaDialect: 'polaris-dados-v1' as const } : {}),
  };
}

describe('legacy scalar formula resolution (#382)', () => {
  it('evaluates thisRow and formula dependents from raw values while preserving blank, zero, false, and Name columns', () => {
    const schema = database([
      property('quantity', 'Quantity', 'number'),
      property('price', 'Price', 'number'),
      property('name', 'Name', 'text'),
      property('flag', 'Flag', 'checkbox'),
      property('nullable', 'Nullable', 'text'),
      property('total', 'Total', 'formula', {
        formula: 'thisRow.Quantity * thisRow.Price',
        formulaResultType: 'number',
        format: { precision: 2 },
      }),
      property('triple', 'Triple', 'formula', {
        formula: 'Total * 3',
        formulaResultType: 'number',
      }),
      property('official', 'Official dependent', 'formula', {
        formula: 'prop("Total") * 3',
        formulaResultType: 'number',
      }),
      property('name_result', 'Name result', 'formula', {
        formula: 'thisRow.Name',
        formulaResultType: 'text',
      }),
      property('flag_result', 'Flag result', 'formula', {
        formula: 'thisRow.Flag',
        formulaResultType: 'checkbox',
      }),
      property('nullable_result', 'Nullable result', 'formula', {
        formula: 'thisRow.Nullable',
        formulaResultType: 'text',
      }),
      property('empty_false', 'Empty false', 'formula', {
        formula: 'Empty(false)',
        formulaResultType: 'checkbox',
      }),
    ]);
    const row = page('row-1', 'db', 'Different title', {
      quantity: 1,
      price: 1,
      name: 'Actual Name column',
      flag: false,
      nullable: null,
    });

    expect(formulaResult(row, schema.properties[5]!, schema)).toEqual({ value: 1, error: null });
    expect(valueOf(row, 'triple', schema)).toBe(3);
    expect(valueOf(row, 'official', schema)).toBe(3);
    expect(valueOf(row, 'name_result', schema)).toBe('Actual Name column');
    expect(valueOf(row, 'flag_result', schema)).toBe(false);
    expect(valueOf(row, 'nullable_result', schema)).toBeNull();
    expect(valueOf(row, 'empty_false', schema)).toBe(false);

    const zeroRow = page('row-zero', 'db', 'Zero', { quantity: 0, price: 1 });
    expect(valueOf(zeroRow, 'total', schema)).toBe(0);
    expect(formulaResult(page('row-missing', 'db', 'Missing', {}), schema.properties[8]!, schema).value).toBeNull();
  });

  it('selects dialect from legacy tokens before evaluation and keeps native references on the official engine', () => {
    expect(shouldUseLegacyFormula('1 = 1')).toBe(true);
    expect(shouldUseLegacyFormula('NOT false')).toBe(true);
    expect(shouldUseLegacyFormula('TRUE AND FALSE')).toBe(true);
    expect(shouldUseLegacyFormula('Empty(Null)')).toBe(true);
    expect(shouldUseLegacyFormula('empty(false)')).toBe(false);
    expect(shouldUseLegacyFormula('prop("Score") * 2')).toBe(false);
    expect(shouldUseLegacyFormula('rollup("Tasks", "Hours", "sum")')).toBe(false);
    expect(shouldUseLegacyFormula('abs("not a number")')).toBe(false);

    const schema = database([
      property('score', 'Score', 'number'),
      property('comparison', 'Comparison', 'formula', { formula: '1 = 1', formulaResultType: 'checkbox' }),
      property('not_result', 'NOT result', 'formula', { formula: 'NOT false', formulaResultType: 'checkbox' }),
      property('and_result', 'AND result', 'formula', { formula: 'TRUE AND FALSE', formulaResultType: 'checkbox' }),
      property('blank_result', 'Blank result', 'formula', { formula: 'Empty(Null)', formulaResultType: 'checkbox' }),
      property('native', 'Native', 'formula', { formula: 'prop("Score") * 2' }),
      property('invalid_native', 'Invalid native', 'formula', { formula: 'abs("not a number")' }),
    ]);
    const row = page('row-2', 'db', 'Row', { score: 4 });
    expect(valueOf(row, 'comparison', schema)).toBe(true);
    expect(valueOf(row, 'not_result', schema)).toBe(true);
    expect(valueOf(row, 'and_result', schema)).toBe(false);
    expect(valueOf(row, 'blank_result', schema)).toBe(true);
    expect(valueOf(row, 'native', schema)).toBe(8);
    expect(formulaResult(row, schema.properties[6]!, schema).error).toContain('number');

    const nativeSchema = database([property('empty', 'Empty', 'formula', { formula: 'empty(false)' })], false);
    expect(valueOf(row, 'empty', nativeSchema)).toBe(true);
    const upstreamAbs = database(
      [property('abs', 'Absolute', 'formula', { formula: 'abs("not a number")' })],
      false,
    );
    expect(formulaResult(row, upstreamAbs.properties[0]!, upstreamAbs)).toEqual({ value: null, error: null });
  });

  it('validates typed output before display, keeps precision as presentation, and reads the same value in search and sort', () => {
    const schema = database([
      property('value', 'Value', 'number'),
      property('thirds', 'Thirds', 'formula', {
        formula: 'thisRow.Value / 3',
        formulaResultType: 'number',
        format: { precision: 2 },
      }),
      property('thirds_times_three', 'Thirds times three', 'formula', {
        formula: 'prop("Thirds") * 3',
        formulaResultType: 'number',
      }),
      property('limited', 'Limited', 'formula', {
        formula: 'thisRow.Value / 3',
        formulaResultType: 'number',
        format: { min: 0, max: 1, step: 0.1 },
      }),
      property('bad_checkbox', 'Bad checkbox', 'formula', {
        formula: 'thisRow.Value',
        formulaResultType: 'checkbox',
      }),
      property('percent', 'Percent', 'formula', {
        formula: 'thisRow.Value / 3',
        formulaResultType: 'percent',
        format: { precision: 1 },
      }),
      property('currency', 'Currency', 'formula', {
        formula: 'thisRow.Value',
        formulaResultType: 'currency',
        format: { currency: 'USD', precision: 2 },
      }),
    ]);
    const third = page('row-third', 'db', 'Third', { value: 1 });
    const half = page('row-half', 'db', 'Half', { value: 1.5 });
    expect(valueOf(third, 'thirds', schema)).toBeCloseTo(1 / 3);
    expect(valueOf(third, 'thirds_times_three', schema)).toBe(1);
    expect(formatFormulaPropNumber(valueOf(third, 'thirds', schema) as number, schema.properties[1]!, 'en-US')).toBe('0.33');
    expect(formulaResult(third, schema.properties[3]!, schema).error).toContain('step');
    expect(formulaResult(third, schema.properties[4]!, schema).error).toContain('checkbox');
    expect(formatFormulaPropNumber(0.25, schema.properties[5]!, 'en-US')).toBe('25.0%');
    expect(formatFormulaPropNumber(1.2, schema.properties[6]!, 'en-US')).toBe('$1.20');
    expect(formatFormulaPropNumber(-0.25, { ...schema.properties[5]!, format: { precision: 1, negativeFormat: 'parentheses' } }, 'en-US')).toBe('(25.0%)');
    expect(matchesSearch(third, '0.33', schema)).toBe(true);

    const sorted = sortRows([half, third], [{ prop: 'thirds', dir: 'asc' }], schema);
    expect(sorted.map((row) => row.id)).toEqual(['row-third', 'row-half']);
    const view: ViewDef = {
      id: 'table',
      name: 'Table',
      type: 'table',
      filters: [],
      sorts: [{ prop: 'thirds', dir: 'asc' }],
      columns: ['thirds'],
      groupBy: null,
      dateProp: null,
      hidden: [],
      frozen: 0,
      rowHeight: 'normal',
      widths: {},
    };
    expect(visibleRows([half, third], { ...view, search: '0.33' }, schema).map((row) => row.id)).toEqual([
      'row-third',
    ]);
  });

  it('preserves legacy dependency diagnostics and resolves legacy formulas in native rollups', () => {
    const taskDb = database([
      property('hours', 'Hours', 'number'),
      property('bad', 'Bad', 'formula', { formula: 'thisRow.Hours / 0', formulaResultType: 'number' }),
      property('third', 'Third', 'formula', { formula: 'thisRow.Hours / 3', formulaResultType: 'number' }),
    ]);
    const projectDb = database([
      property('relation', 'Tasks', 'relation', { relation: 'db-tasks' }),
      property('value', 'Value', 'number'),
      property('bad', 'Bad', 'formula', { formula: 'thisRow.Value / 0', formulaResultType: 'number' }),
      property('rollup', 'Hours total', 'formula', {
        formula: 'rollup("Tasks", "Third", "sum")',
        formulaResultType: 'number',
      }),
      property('bad_dependency', 'Bad dependency', 'formula', { formula: 'prop("Bad") + 1' }),
      property('legacy_bad_dependency', 'Legacy bad dependency', 'formula', { formula: 'Bad + 1' }),
      property('bad_rollup', 'Bad rollup', 'formula', { formula: 'rollup("Tasks", "Bad", "sum")' }),
    ]);
    const task = page('task-row', 'db-tasks', 'Task A', { hours: 3 });
    const project = page('project-row', 'db-projects', 'Project', { relation: ['Task A'], value: 1 });
    setRelatedLookup((titles, databaseId) =>
      databaseId === 'db-tasks' && titles.includes('Task A') ? [{ page: task, database: taskDb }] : [],
    );
    try {
      expect(valueOf(project, 'rollup', projectDb)).toBe(1);
      expect(formulaResult(project, projectDb.properties[4]!, projectDb).error).toContain('Division by zero');
      expect(formulaResult(project, projectDb.properties[5]!, projectDb).error).toContain('Division by zero');
      expect(formulaResult(project, projectDb.properties[6]!, projectDb).error).toContain('Division by zero');
    } finally {
      setRelatedLookup(null);
    }
  });

  it('memoizes repeated legacy dependencies and bounds the number of calculated properties', () => {
    const repeated = property('repeated', 'Repeated', 'formula', { formula: 'thisRow.Value' });
    const repeatedRoot = property('root', 'Root', 'formula', {
      formula: Array.from({ length: 70 }, () => 'Repeated').join(' + '),
      formulaResultType: 'number',
    });
    const repeatedSchema = database([
      property('value', 'Value', 'number'),
      repeated,
      repeatedRoot,
    ]);
    const row = page('row-budget', 'db-budget', 'Budget', { value: 1 });
    expect(valueOf(row, 'root', repeatedSchema)).toBe(70);

    const manyProperties = Array.from({ length: 65 }, (_, index) =>
      property(`dep-${index}`, `Dep${index}`, 'formula', {
        formula: 'thisRow.Value',
        formulaResultType: 'number',
      }),
    );
    const tooMany = property('too-many', 'Too many', 'formula', {
      formula: manyProperties.map((dependency) => dependency.name).join(' + '),
    });
    const boundedSchema = database([property('value', 'Value', 'number'), ...manyProperties, tooMany]);
    expect(formulaResult(row, tooMany, boundedSchema).error).toContain('too many calculated properties');
  });

  it('does not let a deep native dependency poison the same formula at a shallower depth', () => {
    const chain = Array.from({ length: 7 }, (_, index) => {
      const next = index === 6 ? 'Shared' : `D${index + 2}`;
      return property(`d${index + 1}`, `D${index + 1}`, 'formula', {
        formula: `prop("${next}")`,
      });
    });
    const schema = database([
      property('leaf', 'Leaf', 'formula', { formula: '5' }),
      ...chain,
      property('shared', 'Shared', 'formula', { formula: 'prop("Leaf")' }),
      property('top', 'Top', 'formula', { formula: 'sum(prop("D1"), prop("Shared"))' }),
    ]);
    const row = page('row-depth-memo', 'db-depth-memo', 'Depth memo', {});

    expect(formulaResult(row, schema.properties[9]!, schema)).toEqual({ value: 5, error: null });
  });
});
