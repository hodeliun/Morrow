import { describe, expect, it } from 'vitest';
import type { PageMeta } from '../model';
import { composeFrontmatter, managedFrontmatter, readPageText, renderPageText } from './pageFile';

const SOURCE = `---
# Keep this exact comment when the body changes
kind: database
polarisDados:
  version: 1
  provider: polaris-dados
database:
  properties:
    - id: third
      name: Third
      type: formula
      formula: 'thisRow.Amount / 3'
      formulaResultType: number
      format:
        precision: 1.5
        min: 0
        max: 4
        step: 0.25
    - id: dependent
      name: Dependent
      type: formula
      formula: 'prop("Third") * 3'
      formulaResultType: number
      format:
        precision: 2
    - id: cross
      name: Cross table
      type: formula
      formula: 'Projects.Budget.Sum()'
      formulaBindings:
        - start: 0
          end: 8
          source: Projects
          kind: database
          databaseId: project-db
        - start: 9
          end: 15
          source: Budget
          kind: property
          databaseId: project-db
          propertyId: project-budget
  views: []
---
# Scalar formulas
`;

describe('scalar formula schema persistence (#382)', () => {
  it('keeps the marker and typed formatting metadata through a body-only edit and reopen', () => {
    const read = readPageText(SOURCE);
    expect(read.database?.legacyFormulaDialect).toBe('polaris-dados-v1');
    const page: PageMeta = {
      id: 'scalar-database',
      parentId: null,
      title: 'Scalar formulas',
      icon: null,
      kind: 'database',
      order: 0,
      createdAt: 1,
      updatedAt: 1,
      trashedAt: null,
      archivedAt: null,
      hideTasks: false,
      favorite: false,
      dailyDate: null,
      lastOpenedAt: null,
      properties: {},
      extra: read.extra,
      database: read.database,
      cover: null,
      coverPosition: 50,
      tags: [],
      encrypted: false,
    };

    const managed = managedFrontmatter(page, 'Scalar formulas', null);
    const composed = composeFrontmatter(managed, read.extra, read.source, page);
    const saved = renderPageText(composed, read.source, '# Body edited without materializing a formula.\n');
    expect(saved).toBe(`${read.source.rawHead}# Body edited without materializing a formula.\n`);

    const reopened = readPageText(saved);
    const third = reopened.database?.properties.find((property) => property.id === 'third');
    const dependent = reopened.database?.properties.find((property) => property.id === 'dependent');
    const cross = reopened.database?.properties.find((property) => property.id === 'cross');
    expect(reopened.database?.legacyFormulaDialect).toBe('polaris-dados-v1');
    expect(third?.formula).toBe('thisRow.Amount / 3');
    expect(third?.formulaResultType).toBe('number');
    expect(third?.format).toEqual({ precision: 1.5, min: 0, max: 4, step: 0.25 });
    expect(dependent?.formula).toBe('prop("Third") * 3');
    expect(dependent?.format?.precision).toBe(2);
    expect(cross?.formulaBindings).toEqual([
      { start: 0, end: 8, source: 'Projects', kind: 'database', databaseId: 'project-db' },
      {
        start: 9,
        end: 15,
        source: 'Budget',
        kind: 'property',
        databaseId: 'project-db',
        propertyId: 'project-budget',
      },
    ]);

    const rewrittenBindings = [
      { start: 0, end: 8, source: 'Projects', kind: 'database' as const, databaseId: 'project-db' },
      {
        start: 9,
        end: 15,
        source: 'Budget',
        kind: 'property' as const,
        databaseId: 'project-db',
        propertyId: 'project-budget',
      },
    ];
    const rewrittenPage: PageMeta = {
      ...page,
      database: {
        ...page.database!,
        properties: page.database!.properties.map((property) =>
          property.id === 'cross'
            ? { ...property, formula: 'Projects.Budget.Sum()', formulaBindings: rewrittenBindings }
            : property,
        ),
      },
    };
    const rewrittenHead = managedFrontmatter(rewrittenPage, 'Scalar formulas', null);
    const rewritten = renderPageText(
      composeFrontmatter(rewrittenHead, read.extra, read.source, rewrittenPage),
      read.source,
      '# Formula binding saved.\n',
    );
    expect(
      readPageText(rewritten).database?.properties.find((property) => property.id === 'cross'),
    ).toMatchObject({
      formula: 'Projects.Budget.Sum()',
      formulaBindings: rewrittenBindings,
    });
  });
});
