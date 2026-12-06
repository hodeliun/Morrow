import { describe, expect, it } from 'vitest';
import { bindFormulaReferences } from './formulaBindings';
import type { FormulaBindingDatabase } from './formulaBindings';

describe('stable formula reference bindings (#421)', () => {
  it('binds a table, relation, and target property by ID using source spans', () => {
    const pages: FormulaBindingDatabase[] = [
      {
        id: 'source-db',
        title: 'Source',
        kind: 'database',
        database: {
          properties: [
            {
              id: 'project-link',
              name: 'Project',
              type: 'relation',
              relation: 'projects-db',
              options: [],
            },
          ],
          views: [],
        },
      },
      {
        id: 'projects-db',
        title: 'Projects',
        kind: 'database',
        database: {
          properties: [{ id: 'project-budget', name: 'Budget', type: 'number', options: [] }],
          views: [],
        },
      },
    ];
    const source = 'thisRow.Project.Budget';

    expect(bindFormulaReferences(source, 'source-db', pages)).toEqual([
      {
        start: 8,
        end: 15,
        source: 'Project',
        kind: 'property',
        databaseId: 'source-db',
        propertyId: 'project-link',
      },
      {
        start: 16,
        end: 22,
        source: 'Budget',
        kind: 'property',
        databaseId: 'projects-db',
        propertyId: 'project-budget',
      },
    ]);
  });

  it('keeps a prior ID binding when a table or property has been renamed or removed', () => {
    const binding = {
      start: 8,
      end: 15,
      source: 'Project',
      kind: 'property' as const,
      databaseId: 'source-db',
      propertyId: 'project-link',
    };
    const pages: FormulaBindingDatabase[] = [
      { id: 'source-db', title: 'Source', kind: 'database', database: { properties: [], views: [] } },
    ];

    expect(bindFormulaReferences('thisRow.Project.Budget', 'source-db', pages, [binding])).toContainEqual(
      binding,
    );
  });

  it('does not bind a same-name table when the workspace title is ambiguous', () => {
    const pages: FormulaBindingDatabase[] = [
      { id: 'one', title: 'Projects', kind: 'database', database: { properties: [], views: [] } },
      { id: 'two', title: ' projects ', kind: 'database', database: { properties: [], views: [] } },
      { id: 'source', title: 'Source', kind: 'database', database: { properties: [], views: [] } },
    ];

    expect(bindFormulaReferences('Projects.Budget.Sum()', 'source', pages)).toEqual([]);
  });

  it('keeps an explicit property ID when its schema name is duplicated', () => {
    const pages: FormulaBindingDatabase[] = [
      {
        id: 'projects',
        title: 'Projects',
        kind: 'database',
        database: {
          properties: [
            { id: 'budget-primary', name: 'Budget', type: 'number', options: [] },
            { id: 'budget-secondary', name: ' budget ', type: 'number', options: [] },
          ],
          views: [],
        },
      },
    ];
    const source = 'Projects.Budget.Sum()';
    const selected = [
      { start: 0, end: 8, source: 'Projects', kind: 'database' as const, databaseId: 'projects' },
      {
        start: 9,
        end: 15,
        source: 'Budget',
        kind: 'property' as const,
        databaseId: 'projects',
        propertyId: 'budget-secondary',
      },
    ];

    expect(bindFormulaReferences(source, 'other', pages, selected)).toEqual(selected);
  });
});
