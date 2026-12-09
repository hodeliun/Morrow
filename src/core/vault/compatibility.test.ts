import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { markdownToDoc } from '../markdown/parse';
import { docToMarkdown } from '../markdown/serialize';
import {
  findUnrepresentablePageContent,
  findUnrepresentableVaultMetadata,
  hasUnrepresentableDatabaseSchema,
  localImageAttachmentResolver,
} from './compatibility';

function columnLayout(count: number, emptyColumn = -1, widths?: string): string {
  const columns = Array.from({ length: count }, (_, index) => {
    const body = index === emptyColumn ? '' : `Column ${index + 1} ^column-${index + 1}`;
    return `<div data-column>\n\n${body}\n\n</div>`;
  });
  const widthAttribute = widths === undefined ? '' : ` data-widths="${widths}"`;
  return `<div data-columns${widthAttribute}>\n${columns.join('\n')}\n</div>`;
}

function databaseNote(database: unknown, extra: Record<string, unknown> = {}): string {
  const yaml = stringify({
    kind: 'database',
    ...extra,
    database,
  });
  return `---\n${yaml}---\nInventory body\n`;
}

describe('vault representability guard for Morrow 2.3.0', () => {
  it('accepts official 2.3.0 database schemas including timeline, form, relation, notify, frozen, and automations', () => {
    const note = databaseNote({
      titleLabel: 'Item',
      displayPropertyId: 'name',
      properties: [
        { id: 'name', name: 'Name', type: 'text', wrap: true },
        { id: 'details', name: 'Details', type: 'richText' },
        { id: 'start', name: 'Start', type: 'date' },
        { id: 'end', name: 'End', type: 'date' },
        { id: 'meeting', name: 'Meeting', type: 'datetime', timezone: 'UTC' },
        { id: 'elapsed', name: 'Elapsed', type: 'duration', durationUnit: 'minutes' },
        { id: 'created', name: 'Created', type: 'createdTime', timezone: 'America/Sao_Paulo' },
        { id: 'updated', name: 'Updated', type: 'updatedTime' },
        { id: 'attachment', name: 'Attachment', type: 'file' },
        { id: 'cover_img', name: 'Cover Image', type: 'image' },
        {
          id: 'status',
          name: 'Status',
          type: 'select',
          options: [{ id: 'done', name: 'Done', color: 'green' }],
        },
        { id: 'project', name: 'Project', type: 'relation', relation: 'projects-db' },
        { id: 'progress', name: 'Progress', type: 'number', display: 'bar', max: 10 },
        {
          id: 'serial',
          name: 'Serial',
          type: 'number',
          fillMode: 'default',
          defaultSequence: { start: 1, increment: 2 },
          sequenceNext: 5,
          step: 0.25,
        },
        {
          id: 'price',
          name: 'Price',
          type: 'number',
          display: 'currency',
          currency: 'USD',
          precision: 2,
          locale: 'en-US',
          negativeStyle: 'parentheses',
          min: 0,
          max: 100,
          step: 0.01,
        },
        { id: 'rate', name: 'Rate', type: 'number', display: 'percent', min: 0, max: 1, step: 0.05 },
        { id: 'rating', name: 'Rating', type: 'number', display: 'scale', min: 1, max: 5, step: 1 },
        {
          id: 'alert',
          name: 'Alert',
          type: 'formula',
          formula: 'if(Status == "Done", "OK", "Due")',
          notify: true,
          notifyWhen: 'Due',
        },
      ],
      views: [
        {
          id: 'tbl',
          name: 'Table',
          type: 'table',
          frozen: 2,
          rowHeight: 'tall',
          footerCalculations: { name: 'countUnique', price: 'median', alert: 'countEmpty' },
          widths: { name: 240 },
          columns: ['name', 'status', 'start'],
          filters: [{ id: 'f1', prop: 'status', op: 'isNot', value: 'done' }],
          sorts: [{ prop: 'start', dir: 'asc' }],
        },
        { id: 'tl', name: 'Timeline', type: 'timeline', dateProp: 'start', endProp: 'end' },
        { id: 'frm', name: 'Intake', type: 'form', hidden: ['alert'] },
        {
          id: 'dash',
          name: 'Dashboard',
          type: 'dashboard',
          widgets: [{ id: 'w1', kind: 'count', prop: null, title: 'Total', wide: true }],
        },
      ],
      automations: [
        {
          id: 'auto-1',
          when: { prop: 'status', value: 'done' },
          then: { prop: 'end', value: 'today' },
        },
      ],
    });

    expect(findUnrepresentablePageContent(note)).toBeNull();
    expect(hasUnrepresentableDatabaseSchema(note)).toBe(false);
  });

  it('accepts conditional formats while protecting YAML structures they cannot safely round-trip', () => {
    const note = databaseNote({
      properties: [{ id: 'score', name: 'Score', type: 'number' }],
      views: [{
        id: 'tbl',
        name: 'Table',
        type: 'table',
        conditionalFormats: [
          {
            id: 'high-score',
            prop: 'score',
            op: 'gt',
            value: 800,
            scope: 'row',
            mode: 'simple',
            color: '#d1fae5',
            bold: true,
          },
          {
            id: 'future-rule',
            mode: 'future-expression',
            expression: 'defer to a newer Morrow version',
          },
        ],
      }],
    });
    expect(findUnrepresentablePageContent(note)).toBeNull();
    expect(hasUnrepresentableDatabaseSchema(note)).toBe(false);

    const anchored = `---\nkind: database\ndatabase:\n  properties: []\n  views:\n    - id: tbl\n      name: Table\n      type: table\n      conditionalFormats: &rules\n        - mode: future-expression\n          expression: keep-opaque\n---\nBody\n`;
    expect(findUnrepresentablePageContent(anchored)).toMatch(/aliases, anchors, or merges/i);
  });

  it('preserves bounded named row actions and rejects action shapes this version cannot round-trip', () => {
    const supported = {
      properties: [
        { id: 'checked', name: 'Checked', type: 'checkbox' },
        { id: 'label', name: 'Label', type: 'text' },
      ],
      views: [],
      actions: [
        { id: 'create-follow-up', name: 'Create follow-up', type: 'createRow' },
        {
          id: 'create-unchecked',
          name: 'Create unchecked',
          type: 'createRow',
          disabledWhen: { prop: 'checked', op: 'checked', value: null },
        },
      ],
    };
    expect(hasUnrepresentableDatabaseSchema(databaseNote(supported))).toBe(false);

    const unsupportedActions = [
      [{ ...supported.actions[0]!, onClick: 'arbitrary code' }],
      [{ ...supported.actions[0]!, type: 'runAutomation' }],
      [{ ...supported.actions[0]!, disabledWhen: { prop: 'missing', op: 'checked', value: null } }],
      [{ ...supported.actions[0]!, disabledWhen: { prop: 'label', op: 'checked', value: null } }],
      [{ ...supported.actions[0]!, disabledWhen: { prop: 'checked', op: 'checked', value: false } }],
      [{ ...supported.actions[0]!, disabledWhen: { prop: 'checked', op: ['checked'], value: null } }],
      [supported.actions[0]!, { ...supported.actions[0]!, id: 'another-id', name: 'create FOLLOW-UP' }],
    ];
    for (const actions of unsupportedActions) {
      expect(
        hasUnrepresentableDatabaseSchema(databaseNote({ ...supported, actions })),
      ).toBe(true);
    }
  });

  it('accepts persisted footer calculations and rejects malformed footer configuration', () => {
    const database = {
      properties: [{ id: 'amount', name: 'Amount', type: 'number' }],
      views: [
        {
          id: 'table',
          name: 'Table',
          type: 'table',
          footerCalculations: { amount: 'median', title: 'countUnique' },
        },
      ],
    };
    expect(hasUnrepresentableDatabaseSchema(databaseNote(database))).toBe(false);
    expect(
      hasUnrepresentableDatabaseSchema(
        databaseNote({
          ...database,
          views: [{ ...database.views[0]!, footerCalculations: { amount: 'median', invalid: 'unknown' } }],
        }),
      ),
    ).toBe(true);
    expect(
      hasUnrepresentableDatabaseSchema(
        databaseNote({
          ...database,
          views: [{ ...database.views[0]!, footerCalculations: ['median'] }],
        }),
      ),
    ).toBe(true);
  });

  it('accepts only the published summary wire operations and preserves aliases for footer configuration', () => {
    const database = {
      properties: [{ id: 'amount', name: 'Amount', type: 'number' }],
      views: [
        {
          id: 'table',
          name: 'Table',
          type: 'table',
          summaries: {
            amount: 'count',
            title: 'countNotEmpty',
          },
        },
      ],
    };
    expect(hasUnrepresentableDatabaseSchema(databaseNote(database))).toBe(false);
    expect(
      hasUnrepresentableDatabaseSchema(
        databaseNote({
          ...database,
          views: [
            {
              ...database.views[0]!,
              footerCalculations: { amount: 'sum', checked: 'percentUnchecked' },
            },
          ],
        }),
      ),
    ).toBe(false);
    expect(
      hasUnrepresentableDatabaseSchema(
        databaseNote({
          ...database,
          views: [{ ...database.views[0]!, summaries: { amount: 'percentNotEmpty', title: 'percentUnchecked' } }],
        }),
      ),
    ).toBe(true);
    expect(
      hasUnrepresentableDatabaseSchema(
        databaseNote({ ...database, views: [{ ...database.views[0]!, futureSummaryMode: 'median' }] }),
      ),
    ).toBe(true);
  });

  it('accepts published view order and frozen anchors with a strict guard for conflicting 2.3 fields', () => {
    const properties = [
      { id: 'amount', name: 'Amount', type: 'number' },
      { id: 'done', name: 'Done', type: 'checkbox' },
    ];
    const legacyViews = [
      {
        id: 'first',
        name: 'First',
        type: 'table',
        order: ['title', 'done', 'amount'],
        frozenThrough: 'done',
        summaries: { amount: 'median' },
      },
      {
        id: 'second',
        name: 'Second',
        type: 'table',
        order: ['amount', 'title', 'done'],
        frozenThrough: 'amount',
        summaries: { done: 'checked' },
      },
    ];
    expect(hasUnrepresentableDatabaseSchema(databaseNote({ properties, views: legacyViews }))).toBe(false);
    expect(
      hasUnrepresentableDatabaseSchema(databaseNote({
        properties,
        views: [{
          ...legacyViews[0]!,
          columns: [...legacyViews[0]!.order],
          frozen: 2,
        }],
      })),
    ).toBe(false);
    expect(
      hasUnrepresentableDatabaseSchema(databaseNote({
        properties,
        views: [{ ...legacyViews[0]!, columns: ['title', 'amount', 'done'] }],
      })),
    ).toBe(true);
    expect(
      hasUnrepresentableDatabaseSchema(databaseNote({
        properties,
        views: [{ ...legacyViews[0]!, frozen: 1 }],
      })),
    ).toBe(true);
    expect(
      hasUnrepresentableDatabaseSchema(databaseNote({
        properties,
        views: [{ ...legacyViews[0]!, frozenThrough: { id: 'done' } }],
      })),
    ).toBe(true);
    expect(
      hasUnrepresentableDatabaseSchema(databaseNote({
        properties,
        views: [{ ...legacyViews[0]!, futureOrderMode: 'hidden-first' }],
      })),
    ).toBe(true);
  });

  it('round-trips a configured exact-cent distribution action and rejects invalid column links', () => {
    const properties = [
      { id: 'total', name: 'Total', type: 'number', display: 'currency', currency: 'USD', precision: 2 },
      { id: 'count', name: 'Parts', type: 'number' },
      { id: 'amount', name: 'Amount', type: 'number', display: 'currency', currency: 'USD', precision: 2 },
    ];
    const action = {
      id: 'split-total',
      name: 'Split total',
      type: 'distributeCurrency',
      totalProp: 'total',
      countProp: 'count',
      amountProp: 'amount',
    };
    expect(hasUnrepresentableDatabaseSchema(databaseNote({ properties, views: [], actions: [action] }))).toBe(false);
    expect(
      hasUnrepresentableDatabaseSchema(databaseNote({
        properties,
        views: [],
        actions: [{ ...action, amountProp: 'missing-column' }],
      })),
    ).toBe(true);
  });

  it('accepts historical numeric sequence fields and rejects ambiguous sequence definitions', () => {
    expect(
      hasUnrepresentableDatabaseSchema(
        databaseNote({
          properties: [
            { id: 'serial', name: 'Serial', type: 'number', defaultSequence: { start: 2, increment: 3 } },
          ],
          views: [],
        }),
      ),
    ).toBe(false);
    expect(
      hasUnrepresentableDatabaseSchema(
        databaseNote({
          properties: [
            { id: 'serial', name: 'Serial', type: 'text', defaultSequence: { start: 2, increment: 3 } },
          ],
          views: [],
        }),
      ),
    ).toBe(true);
    expect(
      hasUnrepresentableDatabaseSchema(
        databaseNote({
          properties: [
            {
              id: 'serial',
              name: 'Serial',
              type: 'number',
              fillMode: 'default',
              defaultSequence: { start: 2, increment: 0 },
            },
          ],
          views: [],
        }),
      ),
    ).toBe(true);
    expect(
      hasUnrepresentableDatabaseSchema(
        databaseNote({
          properties: [
            {
              id: 'serial',
              name: 'Serial',
              type: 'number',
              fillMode: 'default',
              defaultSequence: { start: 2, increment: -1 },
            },
          ],
          views: [],
        }),
      ),
    ).toBe(true);
  });

  it('accepts official 2.3.0 codecs: synced blocks, anchors, toggle headings, 2-5 columns, RTL, and official comments', () => {
    const body = [
      '<!-- toc -->',
      '',
      '<!-- align: right -->',
      'مرحبا بالعالم',
      '',
      'Shared synced block ^sync-1',
      '',
      '![[Target#^sync-1]] and [[Target#Section]]',
      '',
      '<details open>',
      '<summary><h2>Toggle heading</h2></summary>',
      '',
      'Inside toggle',
      '',
      '</details>',
      '',
      '<!-- embed: no title -->',
      '![[Notes]]',
      '',
      '<!-- bookmark: Summary -->',
      '[Example](https://example.org)',
      '',
      '- One <!-- background: blue -->',
      '- [ ] Two <!-- background: green -->',
      '',
      '<!-- column-widths: 240 0 -->',
      '| Name | Note |',
      '| --- | --- |',
      '| A | B |',
      '',
      columnLayout(5, 4),
      '',
      '```markdown',
      '<!-- morrow:future-marker:v1 -->',
      '<span data-morrow-control="year">Year</span>',
      '```',
      '',
      'Inline `<!-- morrow:future-inline -->` and `data-morrow-control`.',
      '',
    ].join('\n');

    expect(findUnrepresentablePageContent(body)).toBeNull();
    const parsed = markdownToDoc(body);
    const serialized = docToMarkdown(parsed);
    expect(findUnrepresentablePageContent(serialized)).toBeNull();
    expect(serialized).toContain('Shared synced block ^sync-1');
    expect(serialized).toContain('<summary><h2>Toggle heading</h2></summary>');
    expect(serialized).toContain('مرحبا بالعالم');
  });

  it('rejects unsupported column layouts outside 2.3.0 limits (1 or 6+ columns, data-widths, nested wrappers)', () => {
    expect(findUnrepresentablePageContent(columnLayout(1))).toMatch(/column/i);
    expect(findUnrepresentablePageContent(columnLayout(8))).toMatch(/between two and seven columns/i);
    expect(findUnrepresentablePageContent(columnLayout(2, -1, '50,0'))).toMatch(/column layout/i);
    expect(findUnrepresentablePageContent(columnLayout(3, -1, '50,50'))).toMatch(/column/i);
    expect(
      findUnrepresentablePageContent('<div data-columns><div data-column>One</div>\n\nTwo</div>'),
    ).toMatch(/column/i);
  });

  it('opens two-to-seven-column notes and preserves valid legacy proportions exactly', () => {
    for (let count = 2; count <= 5; count++) {
      const source = columnLayout(count);
      expect(findUnrepresentablePageContent(source), `equal ${count}-column layout`).toBeNull();
      expect(docToMarkdown(markdownToDoc(source))).not.toContain('data-widths');
    }

    const layouts = [
      [7, '14.1,14.1,14.1,14.1,14.1,14.7,14.8'],
      [2, '020.00, 080.00'],
      [2, '50.05,49.95'],
    ] as const;
    for (const [count, widths] of layouts) {
      const source = columnLayout(count, count - 1, widths);
      expect(findUnrepresentablePageContent(source), widths).toBeNull();
      const parsed = markdownToDoc(source);
      const group = parsed.content?.find((node) => node.type === 'columns');
      expect(group?.content).toHaveLength(count);
      expect(group?.content?.[count - 1]?.content?.[0]?.type).toBe('paragraph');
      expect(group?.attrs?.widths).toBe(widths);
      const serialized = docToMarkdown(parsed);
      expect(serialized).toContain(`data-widths="${widths}"`);
      expect(markdownToDoc(serialized)).toEqual(parsed);
      expect(findUnrepresentablePageContent(serialized), widths).toBeNull();
    }
  });

  it('allows only round-trippable legacy image markers attached to one resolved local image', () => {
    const valid =
      '<!-- morrow:image align="right" caption="Figure one" width="50%" -->\n' +
      '![Accessible description|320](attachments/picture.png)\n';
    const localAttachment = {
      resolveAttachmentHref: localImageAttachmentResolver('Image.md', ['attachments/picture.png']),
    };

    expect(findUnrepresentablePageContent(valid, localAttachment)).toBeNull();
    expect(findUnrepresentablePageContent(valid)).toMatch(/Morrow block marker/i);

    const protectedSamples = [
      '<!-- morrow:image align="right" crop="0.1,0.2,0.8,0.7" -->\n![Alt](attachments/picture.png)\n',
      '<!-- morrow:image caption="Caption" custom="opaque" -->\n![Alt](attachments/picture.png)\n',
      '<!-- morrow:image width="50.5%" -->\n![Alt](attachments/picture.png)\n',
      '<!-- morrow:image width="50.04%" -->\n![Alt](attachments/picture.png)\n',
      '<!-- morrow:image align="left" align="right" -->\n![Alt](attachments/picture.png)\n',
      '<!-- morrow:image caption="No target" -->\nA paragraph, not an image.\n',
      '<!-- morrow:image caption="Inline prose" -->\nSome prose ![Alt](attachments/picture.png) after it.\n',
      '<!-- morrow:image caption="Two targets" -->\n![One](attachments/picture.png) ![Two](attachments/other.png)\n',
      '<!-- morrow:image caption="Remote" -->\n![Alt](https://example.invalid/picture.png)\n',
    ];

    for (const source of protectedSamples) {
      const reason = findUnrepresentablePageContent(source, { resolveAttachmentHref: () => true });
      expect(reason, source).toMatch(/Morrow block marker/i);
    }

    expect(findUnrepresentablePageContent(valid, { resolveAttachmentHref: () => false })).toMatch(
      /Morrow block marker/i,
    );
  });

  it('resolves only existing safe local image paths for legacy marker checks', () => {
    const resolve = localImageAttachmentResolver('Notes/Images.md', [
      'attachments/A Cat.png',
      'Notes/attachments/local.webp',
      '.morrow/private.png',
      'attachments/document.pdf',
    ]);

    expect(resolve('../attachments/A%20Cat.png')).toBe(true);
    expect(resolve('attachments/local.webp')).toBe(true);
    expect(resolve('https://example.invalid/photo.png')).toBe(false);
    expect(resolve('/attachments/A%20Cat.png')).toBe(false);
    expect(resolve('../../outside.png')).toBe(false);
    expect(resolve('attachments/missing.png')).toBe(false);
    expect(resolve('.morrow/private.png')).toBe(false);
    expect(resolve('attachments/document.pdf')).toBe(false);
  });

  it('rejects unsupported fork markers and future fields while accepting bounded scalar metadata', () => {
    expect(findUnrepresentablePageContent('Literal label: data-morrow-control\n')).toBeNull();
    expect(findUnrepresentablePageContent('<p data-morrow-future="x">Future</p>\n')).toMatch(/attribute/i);
    expect(findUnrepresentablePageContent('Text <span data-morrow-future="x">Future</span> text\n')).toMatch(/attribute/i);
    expect(findUnrepresentablePageContent('Document \\<span data-morrow-control="owner">Owner\\</span>\n')).toBeNull();
    expect(findUnrepresentablePageContent('Document \\\\<span data-morrow-control="owner">Owner\\</span>\n')).toMatch(/attribute/i);
    expect(findUnrepresentablePageContent('<p>Document \\<span data-morrow-control="owner">Owner\\</span></p>\n')).not.toBeNull();
    expect(findUnrepresentablePageContent('<span data-morrow-control="year">Year</span>\n')).toMatch(
      /attribute/i,
    );
    expect(findUnrepresentablePageContent('<!-- morrow:polaris-dados-view:v1:abc -->\n')).toMatch(
      /block marker/i,
    );
    expect(findUnrepresentablePageContent('<p data-block-background="#112233">Block</p>\n')).toMatch(
      /attribute/i,
    );
    expect(findUnrepresentablePageContent('<p data-block-id="b1">Block</p>\n')).toMatch(/attribute/i);
    const scalarDatabase = {
      properties: [
        {
          id: 'formula',
          name: 'Formula',
          type: 'formula',
          formula: 'thisRow.Amount / 3',
          formulaResultType: 'number',
          format: { precision: 1.5, min: 0, max: 4, step: 0.25 },
        },
      ],
      views: [],
    };
    expect(
      findUnrepresentablePageContent(
        databaseNote(scalarDatabase, { polarisDados: { version: 1, provider: 'polaris-dados' } }),
      ),
    ).toBeNull();
    const dateFormula = {
      id: 'calendar-date',
      name: 'Calendar date',
      type: 'formula',
      formula: '"0000-02-29"',
      formulaResultType: 'date',
      format: { locale: 'pt-BR', dateStyle: 'long' },
    };
    const markedDateFormula = databaseNote(
      { properties: [dateFormula], views: [] },
      { polarisDados: { version: 1, provider: 'polaris-dados' } },
    );
    expect(findUnrepresentablePageContent(markedDateFormula)).toBeNull();
    expect(hasUnrepresentableDatabaseSchema(markedDateFormula)).toBe(false);
    expect(findUnrepresentablePageContent(databaseNote({ properties: [dateFormula], views: [] }))).toMatch(
      /version 1 database marker/i,
    );
    for (const unsupported of [
      { ...dateFormula, format: { dateStyle: 'compact' } },
      { ...dateFormula, format: { precision: 2 } },
      { ...dateFormula, format: { currency: 'USD' } },
      { ...dateFormula, format: { min: 0 } },
      { ...dateFormula, format: { locale: 'pt-BR', dateStyle: 'long', timeZone: 'UTC' } },
      { ...dateFormula, format: { locale: 'invalid locale' } },
      { ...dateFormula, max: 10 },
      { ...dateFormula, display: 'bar' },
      { ...dateFormula, formulaResultType: 'datetime' },
      { ...dateFormula, type: 'date' },
    ]) {
      const unsupportedNote = databaseNote(
        { properties: [unsupported], views: [] },
        { polarisDados: { version: 1, provider: 'polaris-dados' } },
      );
      expect(findUnrepresentablePageContent(unsupportedNote), JSON.stringify(unsupported)).not.toBeNull();
      expect(hasUnrepresentableDatabaseSchema(unsupportedNote), JSON.stringify(unsupported)).toBe(true);
    }
    const boundFormula = {
      id: 'bound-formula',
      name: 'Bound total',
      type: 'formula',
      formula: 'Projects.Budget.Sum()',
      formulaBindings: [
        { start: 0, end: 8, source: 'Projects', kind: 'database', databaseId: 'project-db' },
        {
          start: 9,
          end: 15,
          source: 'Budget',
          kind: 'property',
          databaseId: 'project-db',
          propertyId: 'project-budget',
        },
      ],
    };
    expect(
      findUnrepresentablePageContent(
        databaseNote(
          { properties: [boundFormula], views: [] },
          { polarisDados: { version: 1, provider: 'polaris-dados' } },
        ),
      ),
    ).toBeNull();
    expect(
      findUnrepresentablePageContent(
        databaseNote(
          {
            properties: [
              {
                ...boundFormula,
                formulaBindings: [{ ...boundFormula.formulaBindings[0]!, futureTargetHint: 'keep me' }],
              },
            ],
            views: [],
          },
          { polarisDados: { version: 1, provider: 'polaris-dados' } },
        ),
      ),
    ).toMatch(/formula binding contains fields/i);
    const namedBindings = [
      {
        start: 0,
        end: 8,
        source: 'Forecast',
        kind: 'result',
        pageId: 'Inputs',
        resultId: 'forecast',
      },
      {
        start: 0,
        end: 8,
        source: 'Forecast',
        kind: 'control',
        pageId: 'Inputs',
        controlId: 'forecast',
      },
      { start: 0, end: 8, source: 'Forecast', kind: 'ambiguous', pageId: 'Inputs' },
    ];
    for (const binding of namedBindings) {
      const protectedSchema = databaseNote(
        {
          properties: [
            {
              id: 'forecast-total',
              name: 'Forecast total',
              type: 'formula',
              formula: 'Forecast',
              formulaBindings: [binding],
            },
          ],
          views: [],
        },
        { polarisDados: { version: 1, provider: 'polaris-dados' } },
      );
      expect(findUnrepresentablePageContent(protectedSchema)).toBeNull();
      expect(hasUnrepresentableDatabaseSchema(protectedSchema)).toBe(false);
    }
    expect(
      findUnrepresentablePageContent(
        databaseNote(scalarDatabase, { polarisDados: { version: 2, provider: 'polaris-dados' } }),
      ),
    ).toMatch(/Polaris Dados/i);
    expect(
      findUnrepresentablePageContent(
        databaseNote(
          {
            properties: [
              {
                ...scalarDatabase.properties[0],
                format: { grouping: true },
              },
            ],
            views: [],
          },
          { polarisDados: { version: 1, provider: 'polaris-dados' } },
        ),
      ),
    ).toMatch(/format contains fields/i);
    expect(
      findUnrepresentablePageContent(
        `---\nkind: database\npolarisDados: &marker { version: 1, provider: polaris-dados }\ndatabase:\n  properties: []\n  views: []\n---\nBody\n`,
      ),
    ).toMatch(/aliases, anchors, or merges/i);
    expect(
      findUnrepresentablePageContent(
        `---\nkind: database\npolarisDados: { version: 1, provider: polaris-dados }\ndatabase:\n  properties: &props []\n  views: []\n  saved: *props\n---\nBody\n`,
      ),
    ).toMatch(/aliases, anchors, or merges/i);
    expect(
      findUnrepresentablePageContent(
        `---\nkind: database\npolarisDados: { version: 1, provider: polaris-dados }\ndatabase:\n  <<: { properties: [], views: [] }\n---\nBody\n`,
      ),
    ).toMatch(/aliases, anchors, or merges/i);
    expect(
      findUnrepresentablePageContent(
        `---\nkind: database\npolarisDados: { version: 1, provider: polaris-dados }\ndatabase:\n  properties:\n    - id: formula\n      name: Formula\n      type: formula\n      formula: !future thisRow.Amount\n  views: []\n---\nBody\n`,
      ),
    ).toMatch(/YAML tags/i);
    expect(
      findUnrepresentablePageContent(
        `---\nkind: database\npolarisDados: { version: 1, provider: polaris-dados }\ndatabase:\n  properties:\n    - id: formula\n      name: Formula\n      type: formula\n      formula: !!str thisRow.Amount\n  views: []\n---\nBody\n`,
      ),
    ).toMatch(/YAML tags/i);
    const duplicateProperty = {
      id: 'formula',
      name: 'Formula',
      type: 'formula',
      formula: 'thisRow.Amount',
    };
    expect(
      findUnrepresentablePageContent(
        databaseNote(
          {
            properties: [duplicateProperty, { ...duplicateProperty, id: 'formula-2', name: 'formula' }],
            views: [],
          },
          { polarisDados: { version: 1, provider: 'polaris-dados' } },
        ),
      ),
    ).toMatch(/ambiguous property names or identifiers/i);
    expect(
      findUnrepresentablePageContent(
        databaseNote(
          { properties: [duplicateProperty, { ...duplicateProperty, name: 'Formula 2' }], views: [] },
          { polarisDados: { version: 1, provider: 'polaris-dados' } },
        ),
      ),
    ).toMatch(/ambiguous property names or identifiers/i);
    expect(
      findUnrepresentablePageContent(
        databaseNote(
          { properties: [{ ...duplicateProperty, name: 'polarisDados' }], views: [] },
          { polarisDados: { version: 1, provider: 'polaris-dados' } },
        ),
      ),
    ).toMatch(/ambiguous property names or identifiers/i);
    expect(
      findUnrepresentablePageContent(
        databaseNote({
          titleAlias: 'Record',
          properties: [{ id: 'name', name: 'Name', type: 'text' }],
          views: [],
        }),
      ),
    ).toMatch(/unsupported fields/i);
    expect(
      findUnrepresentablePageContent(
        databaseNote({
          displayPropertyId: 'missing',
          properties: [{ id: 'name', name: 'Name', type: 'text' }],
          views: [],
        }),
      ),
    ).toMatch(/display property/i);
    expect(
      findUnrepresentablePageContent(
        databaseNote({
          titleLabel: '   ',
          properties: [{ id: 'name', name: 'Name', type: 'text' }],
          views: [],
        }),
      ),
    ).toMatch(/title label/i);
    expect(
      findUnrepresentablePageContent(
        databaseNote({
          properties: [{ id: 'name', name: 'Name', type: 'text' }],
          views: [{ id: 'v1', name: 'Table', type: 'table', rowHeight: 'giant' }],
        }),
      ),
    ).toMatch(/row height/i);
    expect(findUnrepresentablePageContent('---\ntags: [a]\ntag: b\n---\nBody\n')).toMatch(
      /two different tag fields/i,
    );
    expect(findUnrepresentablePageContent('---\nTitle: Uppercase conflict\n---\nBody\n')).toMatch(
      /conflict with Morrow-managed/i,
    );
  });

  it('rejects unsupported toggle markup attributes and malformed summaries while allowing h1-h6 toggle headings', () => {
    expect(
      findUnrepresentablePageContent(
        '<details open>\n<summary><h4>Level 4 heading</h4></summary>\n\nBody\n\n</details>\n',
      ),
    ).toBeNull();
    expect(
      findUnrepresentablePageContent(
        '<details open>\n<summary data-block-background="#112233">Title</summary>\n\nBody\n\n</details>\n',
      ),
    ).toBeNull();
    expect(
      findUnrepresentablePageContent(
        '<details open>\n<summary data-block-background="#12GG33">Title</summary>\n\nBody\n\n</details>\n',
      ),
    ).toMatch(/summary uses attributes/i);
    expect(
      findUnrepresentablePageContent(
        '<details open>\n<summary data-block-background="#112233" data-extra="1">Title</summary>\n\nBody\n\n</details>\n',
      ),
    ).toMatch(/summary uses attributes/i);
    expect(
      findUnrepresentablePageContent(
        '<details data-extra="1">\n<summary>Title</summary>\n\nBody\n\n</details>\n',
      ),
    ).toMatch(/details block uses attributes/i);
    expect(
      findUnrepresentablePageContent(
        '<details open>\n<summary><h2 class="custom">Heading</h2></summary>\n\nBody\n\n</details>\n',
      ),
    ).toMatch(/toggle heading|toggle summary uses inline (?:HTML|content)/i);
    expect(
      findUnrepresentablePageContent(
        '<details open>\n<summary><h2><span>Inline</span></h2></summary>\n\nBody\n\n</details>\n',
      ),
    ).toMatch(/inline HTML/i);
  });

  it('allows reversible HEX background markers on representable block owners', () => {
    const customColumn = columnLayout(2).replace(
      'Column 1 ^column-1',
      '<!-- morrow:block-background:#124abc -->\n<!-- align: center -->\n## Colored column heading',
    );
    const representable = [
      '<!-- morrow:block-background:#112233 -->\n\nColored paragraph\n',
      '<!-- morrow:block-background:#124abc -->\n<!-- align: center -->\n## Colored heading\n',
      '<!-- morrow:block-background:#f0a5d2 -->\n- Colored list\n',
      '<!-- morrow:block-background:#c8eaf4 -->\n> Colored quote\n',
      '> <!-- morrow:block-background:#1a2b3c -->\n> Colored quote paragraph\n',
      '- Item text <!-- morrow:block-background:#124abc -->\n',
      '<br> <!-- morrow:block-background:#112233 -->\n',
      '<br/> <!-- morrow:block-background:blue -->\n\nFollowing paragraph.\n',
      '- <br> <!-- morrow:block-background:blue --> <!-- background: green -->\n- Keep\n',
      '3. <br> <!-- morrow:block-background:#124abc --> <!-- background: yellow -->\n4. Keep\n',
      '- [ ] <br> <!-- morrow:block-background:purple --> <!-- background: orange -->\n- [x] Keep\n',
      '<!-- morrow:block-background:#c8eaf4 -->\n- <br> <!-- morrow:block-background:blue --> <!-- background: green -->\n- Keep\n',
      '- Parent\n\n  - <br> <!-- morrow:block-background:#f0a5d2 --> <!-- background: red -->\n  - Keep\n',
      customColumn,
    ];

    for (const source of representable) {
      expect(findUnrepresentablePageContent(source), source).toBeNull();
      const parsed = markdownToDoc(source);
      const serialized = docToMarkdown(parsed);
      expect(findUnrepresentablePageContent(serialized), serialized).toBeNull();
      expect(markdownToDoc(serialized)).toEqual(parsed);
    }
  });

  it('accepts exact legacy palette markers and separate paragraph/list item colours', () => {
    const legacy = '<!-- morrow:block-background:blue -->\nBlue paragraph\n';
    const legacyBesideOfficialPalette =
      '<!-- background: blue -->\nOfficial blue paragraph\n\n<!-- morrow:block-background:blue -->\nLegacy blue paragraph\n';
    const legacyHeading = '<!-- morrow:block-background:green -->\n## Green heading\n';
    const legacyQuote = '<!-- morrow:block-background:red -->\n> Red quote\n';
    const separateListOwners =
      '- Target <!-- morrow:block-background:#124abc --> <!-- background: green -->\n' +
      '- Neighbor\n' +
      '- Named target <!-- morrow:block-background:blue --> <!-- background: green -->\n' +
      '- Named neighbor\n';

    for (const source of [
      legacy,
      legacyBesideOfficialPalette,
      legacyHeading,
      legacyQuote,
      separateListOwners,
    ]) {
      expect(findUnrepresentablePageContent(source), source).toBeNull();
      const parsed = markdownToDoc(source);
      const saved = docToMarkdown(parsed);
      expect(findUnrepresentablePageContent(saved), saved).toBeNull();
      expect(markdownToDoc(saved)).toEqual(parsed);
    }

    expect(markdownToDoc(legacy).content?.[0]?.attrs?.backgroundColor).toBe('blue');
    expect(markdownToDoc(legacyHeading).content?.[0]?.attrs?.backgroundColor).toBe('green');
    expect(markdownToDoc(legacyQuote).content?.[0]?.attrs?.backgroundColor).toBe('red');
    const target = markdownToDoc(separateListOwners).content?.[0]?.content?.[0];
    expect(target?.attrs?.backgroundColor).toBe('green');
    expect(target?.content?.[0]?.attrs?.backgroundColor).toBe('#124abc');
    const namedTarget = markdownToDoc(separateListOwners).content?.[0]?.content?.[2];
    expect(namedTarget?.attrs?.backgroundColor).toBe('green');
    expect(namedTarget?.content?.[0]?.attrs?.backgroundColor).toBe('blue');
  });

  it('round trips empty paragraph metadata when comments arrive in a different supported order', () => {
    const source = '<br> ^standalone-empty <!-- align: center --> <!-- embed: no title --> <!-- morrow:block-background:#124abc -->\n';
    expect(findUnrepresentablePageContent(source)).toBeNull();
    const parsed = markdownToDoc(source);
    expect(parsed.content?.[0]?.attrs).toMatchObject({
      blockId: 'standalone-empty',
      align: 'center',
      embedTitle: false,
      backgroundColor: '#124abc',
    });
    const saved = docToMarkdown(parsed);
    expect(saved).toContain(
      '<br> ^standalone-empty <!-- embed: no title --> <!-- align: center --> <!-- morrow:block-background:#124abc -->',
    );
    expect(findUnrepresentablePageContent(saved)).toBeNull();
    expect(docToMarkdown(markdownToDoc(saved))).toBe(saved);
  });

  it('protects malformed, stacked, opaque, table-cell, and unsupported HEX background markers', () => {
    const protectedSources = [
      '<!-- morrow:block-background:#123 -->\n## Short HEX\n',
      '<!-- morrow:block-background:#12GG33 -->\n## Invalid HEX\n',
      '<!-- morrow:block-background:#112233 -->\n<!-- morrow:block-background:#112233 -->\n## Stacked\n',
      '<!-- morrow:block-background:#112233 -->\n<!-- morrow:block-background:#445566 -->\nBody\n',
      '<!-- morrow:block-background:blue -->\n<!-- morrow:block-background:green -->\nParagraph\n',
      '<!-- morrow:block-background:beige -->\nUnsupported palette\n',
      '<!-- morrow:block-background:Blue -->\nCase-changed palette\n',
      'Inline <!-- morrow:block-background:#112233 --> marker\n',
      '- Item <!-- morrow:block-background:#112233 --> <!-- background: #124abc --> <!-- background: #f0a5d2 -->\n',
      '<!-- morrow:block-background:#112233 -->\n<!-- align: CENTER -->\n## Invalid alignment stack\n',
      '<div>\n<!-- morrow:block-background:#112233 -->\n\nOpaque body\n</div>\n',
      '<div>\n<!-- morrow:block-background:blue -->\n\nOpaque body\n</div>\n',
      '<!-- morrow:block-background:#112233 -->\n```text\nCode\n```\n',
      '<!-- morrow:block-background:#112233 -->\n<details open>\n<summary>Toggle</summary>\n\nBody\n</details>\n',
      '<br> <!-- morrow:block-background:#12GG33 -->\n',
      '<br> <!-- morrow:block-background:beige -->\n',
      '<br> <!-- morrow:block-background:blue --> <!-- morrow:block-background:green -->\n',
      '<br> <!-- morrow:block-background:blue --> opaque\n',
      '| Column | Neighbor |\n| --- | --- |\n| <br> <!-- morrow:block-background:#124abc --> | Keep |\n',
      '| <br> <!-- morrow:block-background:#124abc --> | H2 |\n| --- | --- |\n| Data | Keep |\n',
      '- <br> <!-- morrow:block-background:blue --> <!-- background: green --> <!-- background: red -->\n',
      '- <br> <!-- morrow:block-background:blue --> <!-- background: beige -->\n',
      '- [ ] <br> <!-- align: center --> <!-- embed: no title --> <!-- morrow:block-background:#124abc --> <!-- background: green -->\n- [x] Keep\n',
      '- [ ] <br> ^task-empty <!-- morrow:block-background:#124abc --> <!-- background: green -->\n- [x] Keep\n',
      '<div>\n<br> <!-- morrow:block-background:blue -->\n</div>\n',
    ];

    for (const source of protectedSources) {
      const reason = findUnrepresentablePageContent(source);
      expect(reason, source).toMatch(/block marker/i);
    }

    expect(findUnrepresentablePageContent('| `<!-- morrow:block-background:#124abc -->` | Keep |\n| --- | --- |\n')).toBeNull();
    expect(findUnrepresentablePageContent('```html\n<!-- morrow:block-background:#124abc -->\n```\n')).toBeNull();

    const taskWithHardBreak = '- [ ] First<br>Continuation <!-- morrow:block-background:#124abc -->\n';
    expect(findUnrepresentablePageContent(taskWithHardBreak)).toBeNull();
    const parsedTask = markdownToDoc(taskWithHardBreak);
    const savedTask = docToMarkdown(parsedTask);
    expect(savedTask).toContain('Continuation <!-- morrow:block-background:#124abc -->');
    expect(markdownToDoc(savedTask)).toEqual(parsedTask);
  });

  it('protects empty list placeholders outside the single-break wire shape', () => {
    const cases = [
      { name: 'bullet', first: '- ', next: '- Neighbor' },
      { name: 'ordered', first: '1. ', next: '2. Neighbor' },
      { name: 'task', first: '- [ ] ', next: '- [x] Neighbor' },
    ];
    for (const item of cases) {
      for (const breakCount of [0, 1, 2, 3]) {
        const breaks = Array.from({ length: breakCount }, () => '<br>').join(' ');
        const source = `${item.first}${breaks} <!-- morrow:block-background:#124abc --> <!-- background: green -->\n${item.next}\n`;
        const reason = findUnrepresentablePageContent(source);
        if (breakCount !== 1) {
          expect(reason, `${item.name} with ${breakCount} breaks`).not.toBeNull();
          continue;
        }
        expect(reason, `${item.name} with ${breakCount} breaks`).toBeNull();
        const saved = docToMarkdown(markdownToDoc(source));
        expect(findUnrepresentablePageContent(saved), saved).toBeNull();
        expect(docToMarkdown(markdownToDoc(saved))).toBe(saved);
      }
    }
    expect(findUnrepresentablePageContent('- <br><br>\n- Keep\n')).toMatch(/empty paragraph/i);
  });

  it('accepts the published styled Markdown toggle wire and rejects indirect or unknown markup', () => {
    const published = `<details open>
<summary data-block-background="#C8EAF4" data-morrow-summary-format="markdown"><h2>Legacy **Folded** [[Other|source note]]</h2></summary>

| Item | Quantity |
| :--- | ---: |
| Alpha | 3 |

</details>
`;
    expect(findUnrepresentablePageContent(published)).toBeNull();

    const singleAttribute = published.replace(' data-morrow-summary-format="markdown"', '');
    expect(findUnrepresentablePageContent(singleAttribute)).toBeNull();

    const prefixedSummary = published.replace(
      '<summary data-block-background=',
      'Text before summary\n<summary data-block-background=',
    );
    expect(findUnrepresentablePageContent(prefixedSummary)).toMatch(/summary|structure/i);

    const wrappedToggle = `<div>\n${published.trim()}\n</div>\n`;
    expect(findUnrepresentablePageContent(wrappedToggle)).toMatch(/details block|toggle html|structure/i);

    const unknownSummaryAttribute = published.replace(
      ' data-morrow-summary-format="markdown"',
      ' data-morrow-summary-format="markdown" data-custom="opaque"',
    );
    expect(findUnrepresentablePageContent(unknownSummaryAttribute)).toMatch(/summary uses attributes/i);

    const nested = `<details open>\n<summary><h2>Outer</h2></summary>\n\n<details open>\n<summary data-block-background="#112233" data-morrow-summary-format="markdown"><h3>Inner **fold**</h3></summary>\n\nInside.\n\n</details>\n\n</details>\n`;
    expect(findUnrepresentablePageContent(nested)).toBeNull();

    const nestedInOpaqueWrapper = `<details open>\n<summary><h2>Outer</h2></summary>\n\n<div>\n<details open>\n<summary data-block-background="#112233" data-morrow-summary-format="markdown"><h3>Inner</h3></summary>\n\nInside.\n\n</details>\n</div>\n\n</details>\n`;
    expect(findUnrepresentablePageContent(nestedInOpaqueWrapper)).toMatch(/toggle html|fully consumed|structure/i);

    const incomplete = `<details open>\n<summary><h2>Incomplete</h2></summary>\n\nBody\n`;
    expect(findUnrepresentablePageContent(incomplete)).toMatch(/incomplete|toggle html/i);

    const literalDelimiters = [
      '<details open>',
      '<summary data-morrow-summary-format="markdown"><h2>Code `</summary>` `</details>` and escaped \\</summary> tail</h2></summary>',
      '',
      'Inside.',
      '',
      '</details>',
      '',
    ].join('\n');
    expect(findUnrepresentablePageContent(literalDelimiters)).toBeNull();
  });

  it('accepts toggle-boundary markers only as standalone notes attached to headings', () => {
    const marker = '<!-- morrow:toggle-boundary:v1:open:1:0123456789abcdef -->';
    const valid = `<!-- morrow:block-background:#c8eaf4 -->\n${marker}\n## Folded\n\nBody\n`;
    expect(findUnrepresentablePageContent(valid)).toBeNull();

    expect(findUnrepresentablePageContent(`${marker}\nBody\n`)).toMatch(/block marker/i);
    expect(findUnrepresentablePageContent(`${marker}\n<!-- ordinary comment -->\n## Folded\n`)).toMatch(
      /block marker/i,
    );
    expect(findUnrepresentablePageContent('<!-- morrow:toggle-boundary:v1:open:1:bad -->\n## Folded\n')).toMatch(
      /block marker/i,
    );
  });

  it('validates workspace and recent registry metadata', () => {
    expect(
      findUnrepresentableVaultMetadata(
        { version: 1, pages: { 'Note.md': { id: 'page-1', icon: 'book', favorite: true } } },
        'workspace',
      ),
    ).toBeNull();
    expect(
      findUnrepresentableVaultMetadata(
        { version: 1, opened: { 'page-1': 20 }, activity: { '2026-11-30': 3 } },
        'recent',
      ),
    ).toBeNull();
    expect(
      findUnrepresentableVaultMetadata(
        { version: 1, pages: { 'Note.md': { id: 'page-1', futureFlag: true } } },
        'workspace',
      ),
    ).toMatch(/registry/i);
    expect(findUnrepresentableVaultMetadata({ version: 2, opened: {} }, 'recent')).toMatch(/recent-items/i);
  });
});
