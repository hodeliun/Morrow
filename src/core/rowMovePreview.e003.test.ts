import { describe, expect, it } from 'vitest';
import type { DatabaseDef, PageId, PageMeta, PropDef, WorkspaceState } from './model';
import { emptyWorkspace, newPageMeta } from './model';
import {
  isSimpleRowMovePreview,
  planRowMovePreview,
  PRESERVE_ROW_PROPERTY,
  rowMoveValueKind,
  suggestRowPropertyMappings,
} from './rowMovePreview';

function database(id: PageId, properties: PropDef[], displayPropertyId?: string): PageMeta {
  const schema: DatabaseDef = {
    properties,
    views: [],
    ...(displayPropertyId ? { displayPropertyId } : {}),
  };
  return newPageMeta({ id, parentId: null, title: id, kind: 'database', database: schema });
}

function row(
  id: PageId,
  parentId: PageId,
  properties: Record<string, unknown>,
  title = id,
  extra: Record<string, unknown> = {},
): PageMeta {
  return newPageMeta({
    id,
    parentId,
    title,
    properties: properties as PageMeta['properties'],
    extra,
  });
}

function baseState(
  source: PageMeta,
  destination: PageMeta,
  rows: PageMeta[],
  otherPages: PageMeta[] = [],
): WorkspaceState {
  const pages: Record<string, PageMeta> = {};
  for (const page of [source, destination, ...rows, ...otherPages]) pages[page.id] = page;
  return { ...emptyWorkspace(), pages };
}

function mustPreview(result: ReturnType<typeof planRowMovePreview>) {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

describe('E003-G66 #437 row move preview', () => {
  it('limits the durable move slice to a single compatible leaf without inbound or outbound links', () => {
    const source = database('source', [{ id: 'score', name: 'Score', type: 'number', options: [] }]);
    const destination = database('destination', [{ id: 'score', name: 'Score', type: 'number', options: [] }]);
    const state = baseState(source, destination, [row('r1', 'source', { score: 1 })]);
    const plan = mustPreview(
      planRowMovePreview(state, 'source', 'destination', ['r1'], { score: 'score' }),
    );
    expect(isSimpleRowMovePreview(state, plan)).toBe(true);

    const linked = {
      ...state,
      docs: {
        ...state.docs,
        other: {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'pageLink', attrs: { id: 'r1' } }] }],
        },
      },
    };
    expect(isSimpleRowMovePreview(linked, plan)).toBe(false);

    const outgoing = {
      ...state,
      docs: {
        ...state.docs,
        r1: {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'pageLink', attrs: { id: 'destination' } }] }],
        },
      },
    };
    expect(isSimpleRowMovePreview(outgoing, plan)).toBe(false);

    const withChild = { ...state, pages: { ...state.pages, child: row('child', 'r1', {}) } };
    expect(isSimpleRowMovePreview(withChild, plan)).toBe(false);
  });

  it('suggests identity and unique compatible name mappings, preserving unmatched stored values explicitly', () => {
    const source = database('source', [
      { id: 'score', name: 'Score', type: 'number', options: [] },
      { id: 'legacy', name: 'Legacy', type: 'text', options: [] },
    ]);
    const destination = database('destination', [
      { id: 'score', name: 'Score', type: 'number', options: [] },
      { id: 'renamed', name: 'Other', type: 'text', options: [] },
    ]);
    const state = baseState(source, destination, [row('r1', 'source', { score: 0, legacy: 'keep' })]);

    expect(suggestRowPropertyMappings(state, 'source', 'destination', ['r1'])).toEqual({
      score: 'score',
      legacy: PRESERVE_ROW_PROPERTY,
    });
    const plan = mustPreview(
      planRowMovePreview(state, 'source', 'destination', ['r1'], {
        score: 'score',
        legacy: PRESERVE_ROW_PROPERTY,
      }),
    );
    expect(plan.compatible).toBe(true);
    expect(plan.rows[0]?.properties).toEqual({ score: 0 });
    expect(plan.rows[0]?.extra).toEqual({ Legacy: 'keep' });
  });

  it('keeps zero, false, null, empty text and empty lists visibly distinct without changing state', () => {
    const properties: PropDef[] = [
      { id: 'zero', name: 'Zero', type: 'number', options: [] },
      { id: 'flag', name: 'Flag', type: 'checkbox', options: [] },
      { id: 'text', name: 'Text', type: 'text', options: [] },
      { id: 'list', name: 'List', type: 'multiSelect', options: [] },
    ];
    const source = database('source', properties);
    const destination = database('destination', properties);
    const state = baseState(source, destination, [
      row('r1', 'source', { zero: 0, flag: false, text: '', list: [] }),
      row('r2', 'source', { zero: null, flag: null, text: null, list: null }),
    ]);
    const before = structuredClone(state);
    const plan = mustPreview(
      planRowMovePreview(state, 'source', 'destination', ['r1', 'r2'], {
        zero: 'zero',
        flag: 'flag',
        text: 'text',
        list: 'list',
      }),
    );

    expect(plan.compatible).toBe(false);
    expect(plan.properties.map((property) => property.values.map((value) => value.valueKind))).toEqual([
      ['zero', 'null'],
      ['false', 'null'],
      ['empty-text', 'null'],
      ['empty-list', 'null'],
    ]);
    expect(plan.properties.map((property) => property.values.map((value) => value.status))).toEqual([
      ['compatible', 'incompatible'],
      ['compatible', 'incompatible'],
      ['incompatible', 'incompatible'],
      ['incompatible', 'incompatible'],
    ]);
    expect(rowMoveValueKind(false, undefined)).toBe('missing');
    expect(plan.rows[0]?.properties).toEqual({ zero: 0, flag: false });
    expect(state).toEqual(before);
  });

  it('rejects destination codecs that lose blanks or legacy multi-select shapes, but permits proven YAML preservation', () => {
    const sourceProperties: PropDef[] = [
      { id: 'choices', name: 'Choices', type: 'multiSelect', options: [{ id: 'ready', name: 'Ready', color: 'green' }] },
      { id: 'legacy', name: 'Legacy', type: 'multiSelect', options: [{ id: 'ready', name: 'Ready', color: 'green' }] },
      { id: 'website', name: 'Website', type: 'url', options: [] },
    ];
    const destinationProperties: PropDef[] = [
      { id: 'choices', name: 'Choice', type: 'select', options: [{ id: 'ready', name: 'Ready', color: 'blue' }] },
      { id: 'legacy', name: 'Legacy target', type: 'multiSelect', options: [{ id: 'ready', name: 'Ready', color: 'blue' }] },
      { id: 'website', name: 'Website target', type: 'url', options: [] },
    ];
    const state = baseState(
      database('source', sourceProperties),
      database('destination', destinationProperties),
      [row('r1', 'source', { choices: [], legacy: 'ready', website: '' })],
    );
    const incompatible = mustPreview(
      planRowMovePreview(state, 'source', 'destination', ['r1'], {
        choices: 'choices',
        legacy: 'legacy',
        website: 'website',
      }),
    );
    expect(incompatible.compatible).toBe(false);
    expect(incompatible.properties.map((property) => property.values[0]?.status)).toEqual([
      'incompatible',
      'incompatible',
      'incompatible',
    ]);
    expect(incompatible.issues.join(' ')).toMatch(/persist|reopen|writer/i);

    const preserved = mustPreview(
      planRowMovePreview(state, 'source', 'destination', ['r1'], {
        choices: PRESERVE_ROW_PROPERTY,
        legacy: PRESERVE_ROW_PROPERTY,
        website: PRESERVE_ROW_PROPERTY,
      }),
    );
    expect(preserved.compatible).toBe(true);
    expect(preserved.rows[0]?.extra).toMatchObject({ Choices: [], Legacy: 'ready', Website: '' });
  });

  it('maps renamed choice options by unique name and refuses missing destination options', () => {
    const sourceProperty: PropDef = {
      id: 'status',
      name: 'Status',
      type: 'select',
      options: [{ id: 'ready-old', name: 'Ready', color: 'green' }],
    };
    const destinationProperty: PropDef = {
      id: 'status',
      name: 'Status',
      type: 'select',
      options: [{ id: 'ready-new', name: 'Ready', color: 'blue' }],
    };
    const state = baseState(
      database('source', [sourceProperty]),
      database('destination', [destinationProperty]),
      [row('r1', 'source', { status: 'ready-old' })],
    );
    const plan = mustPreview(
      planRowMovePreview(state, 'source', 'destination', ['r1'], { status: 'status' }),
    );
    expect(plan.compatible).toBe(true);
    expect(plan.properties[0]?.conversion).toBe('option-ids');
    expect(plan.properties[0]?.values[0]?.convertedValue).toBe('ready-new');

    const missingState = baseState(
      database('source', [sourceProperty]),
      database('destination', [{ ...destinationProperty, options: [] }]),
      [row('r1', 'source', { status: 'ready-old' })],
    );
    const incompatible = mustPreview(
      planRowMovePreview(missingState, 'source', 'destination', ['r1'], { status: 'status' }),
    );
    expect(incompatible.compatible).toBe(false);
    expect(incompatible.issues.join(' ')).toMatch(/no match/i);
  });

  it('validates destination constraints in a virtual state and refuses protected or stale inputs', () => {
    const source = database('source', [{ id: 'score', name: 'Score', type: 'number', options: [] }]);
    const destination = database('destination', [
      { id: 'score', name: 'Score', type: 'number', options: [], min: 0, max: 10 },
    ]);
    const state = baseState(source, destination, [row('r1', 'source', { score: 11 })]);
    const before = structuredClone(state);
    const plan = mustPreview(planRowMovePreview(state, 'source', 'destination', ['r1'], { score: 'score' }));

    expect(plan.compatible).toBe(false);
    expect(plan.issues.join(' ')).toMatch(/score|maximum|10/i);
    expect(state).toEqual(before);
    expect(
      planRowMovePreview(state, 'source', 'destination', ['r1'], { score: 'score' }, new Set(['r1'])),
    ).toMatchObject({ ok: false });
    expect(
      planRowMovePreview(
        state,
        'source',
        'destination',
        ['r1'],
        { score: 'score' },
        new Set(['destination']),
      ),
    ).toMatchObject({ ok: false });
    expect(planRowMovePreview(state, 'source', 'destination', ['missing'], { score: 'score' })).toMatchObject(
      { ok: false },
    );
  });

  it('uses database display labels when checking incoming relation references', () => {
    const source = database('source', [{ id: 'code', name: 'Code', type: 'text', options: [] }], 'code');
    const destination = database(
      'destination',
      [{ id: 'code', name: 'Code', type: 'text', options: [] }],
      'code',
    );
    const relations = database('relations', [
      { id: 'target', name: 'Target', type: 'relation', relation: 'source', options: [] },
    ]);
    const state = baseState(
      source,
      destination,
      [row('r1', 'source', { code: 'ALPHA' }, 'Internal title')],
      [relations, row('r-link', 'relations', { target: ['ALPHA'] })],
    );

    const plan = mustPreview(planRowMovePreview(state, 'source', 'destination', ['r1'], { code: 'code' }));
    expect(plan.compatible).toBe(false);
    expect(plan.issues.join(' ')).toMatch(/incoming relation/i);
  });

  it('allows self-relations only when selected targets keep their destination display labels', () => {
    const source = database(
      'source',
      [
        { id: 'code', name: 'Code', type: 'text', options: [] },
        { id: 'peer', name: 'Peer', type: 'relation', relation: 'source', options: [] },
      ],
      'code',
    );
    const destination = database(
      'destination',
      [
        { id: 'code', name: 'Code', type: 'text', options: [] },
        { id: 'peer', name: 'Peer', type: 'relation', relation: 'destination', options: [] },
      ],
      'code',
    );
    const state = baseState(source, destination, [
      row('r1', 'source', { code: 'A', peer: ['B'] }, 'Page A'),
      row('r2', 'source', { code: 'B' }, 'Page B'),
    ]);
    const plan = mustPreview(
      planRowMovePreview(state, 'source', 'destination', ['r1', 'r2'], {
        code: 'code',
        peer: 'peer',
      }),
    );
    expect(plan.compatible).toBe(true);

    const mismatchedDestination = database(
      'destination',
      [
        { id: 'destination-label', name: 'Label', type: 'text', options: [] },
        { id: 'peer', name: 'Peer', type: 'relation', relation: 'destination', options: [] },
      ],
      'destination-label',
    );
    const mismatchedState = baseState(source, mismatchedDestination, [
      row('r1', 'source', { code: 'A', peer: ['B'] }, 'Page A'),
      row('r2', 'source', { code: 'B' }, 'Page B'),
    ]);
    const mismatch = mustPreview(
      planRowMovePreview(mismatchedState, 'source', 'destination', ['r1', 'r2'], {
        code: PRESERVE_ROW_PROPERTY,
        peer: 'peer',
      }),
    );
    expect(mismatch.compatible).toBe(false);
    expect(mismatch.issues.join(' ')).toMatch(/target label/i);
  });
});
