import { describe, expect, it } from 'vitest';
import {
  conditionalFormatCssStyle,
  resolveConditionalFormatForCell,
  resolveConditionalFormatForRow,
} from './conditionalFormatEvaluation';
import type { ConditionalFormatRule, DatabaseDef, PageMeta, ViewDef, WorkspaceState } from './model';
import { contrastTextForHex } from './colorContrast';

const database: DatabaseDef = {
  properties: [
    { id: 'score', name: 'Score', type: 'number', options: [] },
    { id: 'status', name: 'Status', type: 'text', options: [] },
  ],
  views: [],
};

const view: ViewDef = {
  id: 'table-view',
  name: 'Table',
  type: 'table',
  filters: [],
  sorts: [],
  groupBy: null,
  dateProp: null,
  hidden: [],
};

const row: PageMeta = {
  id: 'alpha',
  parentId: 'database',
  title: 'Alpha',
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
  properties: { score: 900, status: 'Urgent' },
  extra: {},
  database: null,
  cover: null,
  coverPosition: 50,
  encrypted: false,
};

describe('E003-G69 (#391): conditional formatting evaluation', () => {
  it('compares numeric thresholds strictly and reports an invalid numeric criterion', () => {
    const threshold: ConditionalFormatRule = {
      id: 'score-over-800',
      prop: 'score',
      op: 'gt',
      value: 800,
      scope: 'row',
      color: '#d1fae5',
    };
    const configured = { ...view, conditionalFormats: [threshold] };
    const withScore = (score: number): PageMeta => ({
      ...row,
      properties: { ...row.properties, score },
    });
    expect(resolveConditionalFormatForRow(withScore(801), configured, database).matchedRuleIds).toEqual([
      threshold.id,
    ]);
    expect(resolveConditionalFormatForRow(withScore(800), configured, database).matchedRuleIds).toEqual([]);
    expect(resolveConditionalFormatForRow(withScore(799), configured, database).matchedRuleIds).toEqual([]);

    const invalid = {
      ...threshold,
      id: 'invalid-threshold',
      value: 'not-a-number',
      color: '#000000',
    } satisfies ConditionalFormatRule;
    const result = resolveConditionalFormatForRow(row, {
      ...view,
      conditionalFormats: [{ ...threshold, color: '#ffffff' }, invalid],
    }, database);
    expect(result.matchedRuleIds).toEqual([threshold.id]);
    expect(result.backgroundColor).toBe('#ffffff');
    expect(result.diagnostics[0]?.message).toContain('finite number');
  });

  it('matches a simple row rule and a formula cell rule, then applies the last value per style attribute', () => {
    const rules: ConditionalFormatRule[] = [
      {
        id: 'row-score',
        prop: 'score',
        op: 'gt',
        value: 800,
        scope: 'row',
        mode: 'simple',
        color: '#ffffff',
        textColor: '#000000',
        bold: true,
        italic: false,
      },
      {
        id: 'cell-status',
        prop: 'status',
        op: 'is',
        value: 'Urgent',
        scope: 'cell',
        mode: 'simple',
        textColor: '#ff0000',
        italic: true,
      },
      {
        id: 'cell-formula',
        prop: 'status',
        op: 'is',
        value: null,
        scope: 'cell',
        mode: 'formula',
        formula: 'thisRow.Score > 800',
        color: '#000000',
        bold: false,
      },
    ];
    const configured = { ...view, conditionalFormats: rules };

    expect(resolveConditionalFormatForRow(row, configured, database)).toMatchObject({
      backgroundColor: '#ffffff',
      textColor: '#000000',
      bold: true,
      italic: false,
      matchedRuleIds: ['row-score'],
    });
    const cell = resolveConditionalFormatForCell(row, 'status', configured, database);
    expect(cell).toMatchObject({
      backgroundColor: '#000000',
      textColor: '#ff0000',
      bold: false,
      italic: true,
      matchedRuleIds: ['row-score', 'cell-status', 'cell-formula'],
    });
    expect(conditionalFormatCssStyle(cell)).toEqual({
      backgroundColor: '#000000',
      color: '#ff0000',
      fontWeight: 'normal',
      fontStyle: 'italic',
    });
    expect(resolveConditionalFormatForCell(row, 'score', configured, database).matchedRuleIds).toEqual([
      'row-score',
    ]);
  });

  it('keeps legacy background-only rules and does not let an invalid formula overwrite matching styles', () => {
    const configured = {
      ...view,
      conditionalFormats: [
        {
          id: 'legacy-background',
          prop: 'score',
          op: 'gt',
          value: 800,
          scope: 'row',
          color: '#ffffff',
        },
        {
          id: 'number-formula',
          prop: 'status',
          op: 'is',
          value: null,
          scope: 'row',
          mode: 'formula',
          formula: 'thisRow.Score',
          color: '#112233',
        },
      ] satisfies ConditionalFormatRule[],
    };
    const result = resolveConditionalFormatForRow(row, configured, database);
    expect(result.matchedRuleIds).toEqual(['legacy-background']);
    expect(result.backgroundColor).toBe('#ffffff');
    expect(result.diagnostics[0]?.message).toContain('must return true or false');
    expect(conditionalFormatCssStyle(result)).toEqual({
      backgroundColor: '#ffffff',
      color: '#111111',
    });
  });

  it('fails closed for invalid negative criteria and incomplete formulas', () => {
    const valid: ConditionalFormatRule = {
      id: 'valid', prop: 'score', op: 'gt', value: 800, scope: 'row', color: '#ffffff',
    };
    const invalidNot: ConditionalFormatRule = {
      id: 'invalid-is-not', prop: 'score', op: 'isNot', value: 'oops', scope: 'row', color: '#000000',
    };
    const incompleteFormula: ConditionalFormatRule = {
      id: 'incomplete-formula', prop: 'score', op: 'is', value: null, scope: 'row',
      mode: 'formula', formula: 'thisRow.Score >', color: '#ff0000',
    };
    const result = resolveConditionalFormatForRow(row, {
      ...view,
      conditionalFormats: [valid, invalidNot, incompleteFormula],
    }, database);

    expect(result.matchedRuleIds).toEqual(['valid']);
    expect(result.backgroundColor).toBe('#ffffff');
    expect(result.diagnostics.map((item) => item.ruleId)).toEqual(['invalid-is-not', 'incomplete-formula']);
    expect(result.diagnostics[0]?.message).toContain('finite number');
    expect(result.diagnostics[1]?.message).toContain('Formula is invalid');
  });

  it('resolves an existing named control reference for a simple conditional rule', () => {
    const controlPage: PageMeta = {
      ...row,
      id: 'controls-page',
      controls: [{
        id: 'minimum-score', name: 'Minimum score', type: 'number', value: 800, defaultValue: 800,
      }],
    };
    const state: WorkspaceState = { pages: { [controlPage.id]: controlPage }, docs: {} };
    const rule: ConditionalFormatRule = {
      id: 'controlled-score',
      prop: 'score',
      op: 'gt',
      value: null,
      controlRef: { pageId: controlPage.id, controlId: 'minimum-score' },
      scope: 'row',
      color: '#d1fae5',
    };
    expect(resolveConditionalFormatForRow(row, { ...view, conditionalFormats: [rule] }, database, state).matchedRuleIds)
      .toEqual([rule.id]);
  });

  it('reports failed calculated properties instead of matching their null fallback', () => {
    const calculatedDatabase: DatabaseDef = {
      properties: [
        { id: 'score', name: 'Score', type: 'formula', options: [], formulaResultType: 'number', formula: 'thisRow.Score + 1' },
        { id: 'amount', name: 'Amount', type: 'number', options: [] },
        { id: 'adjusted', name: 'Adjusted', type: 'formula', options: [], formulaResultType: 'number', formula: 'thisRow.Amount + 1' },
      ],
      views: [],
    };
    const calculatedRow: PageMeta = {
      ...row,
      properties: { amount: 4 },
    };
    const rules: ConditionalFormatRule[] = [
      { id: 'cycle-is-not', prop: 'score', op: 'isNot', value: 10, scope: 'row', color: '#ff0000' },
      { id: 'cycle-empty', prop: 'score', op: 'empty', value: null, scope: 'row', color: '#000000' },
      { id: 'valid-calculated', prop: 'adjusted', op: 'is', value: 5, scope: 'row', color: '#d1fae5' },
    ];
    const result = resolveConditionalFormatForRow(
      calculatedRow,
      { ...view, conditionalFormats: rules },
      calculatedDatabase,
    );

    expect(result.matchedRuleIds).toEqual(['valid-calculated']);
    expect(result.backgroundColor).toBe('#d1fae5');
    expect(result.diagnostics.map((item) => item.ruleId)).toEqual(['cycle-is-not', 'cycle-empty']);
    expect(result.diagnostics.every((item) => item.message.toLowerCase().includes('cycle'))).toBe(true);
  });

  it('chooses readable text contrast for light and dark backgrounds', () => {
    expect(contrastTextForHex('#ffffff')).toBe('#111111');
    expect(contrastTextForHex('#f8fafc')).toBe('#111111');
    expect(contrastTextForHex('#0f172a')).toBe('#ffffff');
    expect(conditionalFormatCssStyle({
      backgroundColor: '#ffffff',
      matchedRuleIds: [],
      diagnostics: [],
    })).toEqual({ backgroundColor: '#ffffff', color: '#111111' });
    expect(conditionalFormatCssStyle({
      backgroundColor: '#0f172a',
      matchedRuleIds: [],
      diagnostics: [],
    })).toEqual({ backgroundColor: '#0f172a', color: '#ffffff' });
  });
});
