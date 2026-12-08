import { describe, expect, it } from 'vitest';
import { emptyDoc, newPageMeta } from '../../../core/model';
import { formulaBindingsMatchSyntaxRoles } from '../../../core/namedReferenceNetwork';
import {
  formulaSuggestions,
  insertNamedFormulaReference,
  namedFormulaReferenceChoices,
} from './formulaEditorModel';

describe('named formula reference picker (#395)', () => {
  it('binds explicitly selected tables to their stable database IDs', () => {
    const owner = newPageMeta({
      id: 'owner',
      parentId: null,
      title: 'Owner',
      kind: 'database',
      database: { properties: [], views: [] },
    });
    const first = newPageMeta({
      id: 'table-first',
      parentId: null,
      title: 'Targets',
      kind: 'database',
      database: { properties: [], views: [] },
    });
    const second = newPageMeta({
      id: 'table-second',
      parentId: null,
      title: 'Targets',
      kind: 'database',
      database: { properties: [], views: [] },
    });
    const state = {
      pages: { owner, 'table-first': first, 'table-second': second },
      docs: { owner: emptyDoc(), 'table-first': emptyDoc(), 'table-second': emptyDoc() },
    };
    const suggestions = formulaSuggestions('Tar', 3, owner.id, owner.database!, state, []).filter(
      (suggestion) => suggestion.kind === 'database',
    );
    expect(suggestions.map((suggestion) => suggestion.label)).toEqual([
      'Targets · table-first',
      'Targets · table-second',
    ]);
    expect(suggestions.map((suggestion) => suggestion.binding)).toEqual([
      { kind: 'database', databaseId: 'table-first' },
      { kind: 'database', databaseId: 'table-second' },
    ]);
  });

  it('shows origin and object type, then inserts a binding to the selected ID', () => {
    const choices = namedFormulaReferenceChoices(
      [
        { pageId: 'source-page', kind: 'control', id: 'budget', name: 'Budget' },
        { pageId: 'calc-page', kind: 'result', id: 'subtotal', name: 'Subtotal' },
      ],
      { 'source-page': 'Inputs', 'calc-page': 'Calculations' },
      {
        control: (name) => `Control: ${name}`,
        result: (name) => `Result: ${name}`,
        database: (name) => `Table: ${name}`,
        property: (name) => `Column: ${name}`,
        unnamed: 'Unnamed result',
      },
    );

    expect(choices.map((choice) => choice.label)).toEqual([
      'Inputs / Control: Budget',
      'Calculations / Result: Subtotal',
    ]);
    const selected = choices.find((choice) => choice.id === 'budget')!;
    const inserted = insertNamedFormulaReference('1 + 2', [], selected, { start: 4, end: 4 });
    expect(inserted.source).toBe('1 + Budget 2');
    expect(inserted.bindings).toEqual([
      { start: 4, end: 10, source: 'Budget', kind: 'control', pageId: 'source-page', controlId: 'budget' },
    ]);
  });

  it('distinguishes duplicate page titles with their stable page IDs', () => {
    const choices = namedFormulaReferenceChoices(
      [
        { pageId: 'page-a', kind: 'control', id: 'first', name: 'Owner' },
        { pageId: 'page-b', kind: 'control', id: 'second', name: 'Owner' },
      ],
      { 'page-a': 'Inputs', 'page-b': 'Inputs' },
      {
        control: (name) => name,
        result: (name) => name,
        database: (name) => name,
        property: (name) => name,
        unnamed: 'Unnamed result',
      },
    );
    expect(choices.map((choice) => choice.label)).toEqual([
      'Inputs · page-a / Owner',
      'Inputs · page-b / Owner',
    ]);
  });

  it('distinguishes duplicate object names on the same page with their object IDs', () => {
    const choices = namedFormulaReferenceChoices(
      [
        { pageId: 'inputs', kind: 'control', id: 'owner-a', name: 'Owner' },
        { pageId: 'inputs', kind: 'control', id: 'owner-b', name: 'Owner' },
      ],
      { inputs: 'Inputs' },
      {
        control: (name) => name,
        result: (name) => name,
        database: (name) => name,
        property: (name) => name,
        unnamed: 'Unnamed result',
      },
    );
    expect(choices.map((choice) => choice.label)).toEqual([
      'Inputs / Owner · owner-a',
      'Inputs / Owner · owner-b',
    ]);
  });

  it('inserts table and column references with stable IDs even when table titles collide', () => {
    const choices = namedFormulaReferenceChoices(
      [
        {
          pageId: 'table-first',
          kind: 'property',
          id: 'amount',
          name: 'Amount',
          databaseName: 'Targets',
        },
        { pageId: 'table-first', kind: 'database', id: 'table-first', name: 'Targets' },
        { pageId: 'table-second', kind: 'database', id: 'table-second', name: 'Targets' },
      ],
      { 'table-first': 'Targets', 'table-second': 'Targets' },
      {
        control: (name) => name,
        result: (name) => name,
        database: (name) => `Table: ${name}`,
        property: (name) => `Column: ${name}`,
        unnamed: 'Unnamed result',
      },
    );
    expect(choices.map((choice) => choice.label)).toEqual([
      'Targets · table-first / Column: Amount',
      'Targets · table-first / Table: Targets',
      'Targets · table-second / Table: Targets',
    ]);

    const inserted = insertNamedFormulaReference(
      '1 + 2',
      [],
      choices.find((choice) => choice.kind === 'property')!,
      { start: 4, end: 4 },
    );
    expect(inserted.source).toBe('1 + Targets.Amount 2');
    expect(inserted.bindings).toEqual([
      { start: 4, end: 11, source: 'Targets', kind: 'database', databaseId: 'table-first' },
      {
        start: 12,
        end: 18,
        source: 'Amount',
        kind: 'property',
        databaseId: 'table-first',
        propertyId: 'amount',
      },
    ]);
  });

  it('uses a safe alias when a selected control has a reserved formula name', () => {
    const choices = namedFormulaReferenceChoices(
      [{ pageId: 'inputs', kind: 'control', id: 'blank-id', name: 'blank' }],
      { inputs: 'Inputs' },
      {
        control: (name) => name,
        result: (name) => name,
        database: (name) => name,
        property: (name) => name,
        unnamed: 'Unnamed result',
      },
    );
    const inserted = insertNamedFormulaReference('1 + 2', [], choices[0]!, { start: 4, end: 4 });
    expect(inserted.source).toBe('1 + ref_blank 2');
    expect(inserted.bindings).toEqual([
      {
        start: 4,
        end: 13,
        source: 'ref_blank',
        kind: 'control',
        pageId: 'inputs',
        controlId: 'blank-id',
      },
    ]);
  });

  it('replaces table and column bindings by ID while preserving an adjacent named binding', () => {
    const references = [
      { pageId: 'table-first', kind: 'property' as const, id: 'amount-first', name: 'Amount', databaseName: 'Inventory' },
      { pageId: 'table-first', kind: 'database' as const, id: 'table-first', name: 'Inventory' },
      { pageId: 'table-second', kind: 'property' as const, id: 'amount-second', name: 'Amount', databaseName: 'Inventory' },
    ];
    const choice = namedFormulaReferenceChoices(
      references,
      { 'table-first': 'Inventory', 'table-second': 'Inventory' },
      {
        control: (name) => `Control: ${name}`,
        result: (name) => `Result: ${name}`,
        database: (name) => `Table: ${name}`,
        property: (name) => `Column: ${name}`,
        unnamed: 'Unnamed result',
      },
    ).find((reference) => reference.pageId === 'table-second')!;
    const source = 'Sum(Inventory.Amount) + Forecast';
    const inserted = insertNamedFormulaReference(
      source,
      [
        { start: 4, end: 13, source: 'Inventory', kind: 'database', databaseId: 'table-first' },
        {
          start: 14,
          end: 20,
          source: 'Amount',
          kind: 'property',
          databaseId: 'table-first',
          propertyId: 'amount-first',
        },
        { start: 24, end: 32, source: 'Forecast', kind: 'control', pageId: 'inputs', controlId: 'forecast' },
      ],
      choice,
      { start: 4, end: 20 },
    );

    expect(inserted.source).toBe(source);
    expect(inserted.bindings).toEqual([
      { start: 24, end: 32, source: 'Forecast', kind: 'control', pageId: 'inputs', controlId: 'forecast' },
      { start: 4, end: 13, source: 'Inventory', kind: 'database', databaseId: 'table-second' },
      {
        start: 14,
        end: 20,
        source: 'Amount',
        kind: 'property',
        databaseId: 'table-second',
        propertyId: 'amount-second',
      },
    ]);
    const ordered = [...inserted.bindings].sort((left, right) => left.start - right.start);
    expect(ordered.slice(1).every((binding, index) => ordered[index]!.end <= binding.start)).toBe(true);
    expect(formulaBindingsMatchSyntaxRoles(inserted.source, inserted.bindings)).toBe(true);
  });
});
