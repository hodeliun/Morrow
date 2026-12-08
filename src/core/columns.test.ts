import { describe, expect, it } from 'vitest';
import {
  moveKey,
  insertPropertyInDatabase,
  TITLE_PROP,
  viewColumns,
  viewFrozenColumnCount,
  withViewColumnOrder,
  withViewFrozenColumnCount,
  withViewHiddenColumns,
} from './database';
import { normalizeDatabase } from './migrations';
import type { PropDef, ViewDef } from './model';

const prop = (id: string): PropDef => ({ id, name: id, type: 'text', options: [] }) as PropDef;
const view: ViewDef = {
  id: 'v',
  name: 'Table',
  type: 'table',
  filters: [],
  sorts: [],
  groupBy: null,
  dateProp: null,
  hidden: [],
};

describe('database columns', () => {
  it('keep the order they were dragged into, the name column included', () => {
    const props = [prop('a'), prop('b'), prop('c')];
    const keys = (columns: ReturnType<typeof viewColumns>) =>
      columns.map((column) => (column === TITLE_PROP ? TITLE_PROP : column.id));
    expect(keys(viewColumns(view, props))).toEqual(['title', 'a', 'b', 'c']);
    const moved = moveKey(keys(viewColumns(view, props)), 'title', 'c');
    expect(moved).toEqual(['a', 'b', 'title', 'c']);
    // a property added later goes after the ones in the saved order
    expect(keys(viewColumns({ ...view, columns: moved }, [...props, prop('d')]))).toEqual([
      'a',
      'b',
      'title',
      'c',
      'd',
    ]);
  });

  it('read the saved order back from the file', () => {
    const database = normalizeDatabase({
      properties: [],
      views: [{ id: 'v', name: 'Table', type: 'table', columns: ['b', 'title', 7] }],
    });
    expect(database?.views[0]?.columns).toEqual(['b', 'title']);
  });

  it('projects published order and frozen anchor aliases without replacing their wire keys', () => {
    const props = [prop('amount'), prop('done'), prop('extra')];
    const legacy: ViewDef = {
      ...view,
      order: ['title', 'done', 'amount'],
      frozenThrough: 'done',
    };
    const columns = viewColumns(legacy, props);
    const keys = columns.map((column) => (column === TITLE_PROP ? TITLE_PROP : column.id));
    expect(keys).toEqual(['title', 'done', 'amount', 'extra']);
    expect(viewFrozenColumnCount(legacy, columns)).toBe(2);

    const reordered = withViewColumnOrder(legacy, ['title', 'amount', 'done', 'extra']);
    expect(reordered.order).toEqual(['title', 'amount', 'done', 'extra']);
    expect(reordered.columns).toBeUndefined();
    expect(reordered.frozenThrough).toBe('done');

    const refrozen = withViewFrozenColumnCount(legacy, 3, columns);
    expect(refrozen.frozenThrough).toBe('amount');
    expect(refrozen.frozen).toBeUndefined();
    expect(refrozen.order).toEqual(legacy.order);
  });

  it('normalizes published layout aliases while keeping current 2.3 layout as the fallback', () => {
    const database = normalizeDatabase({
      properties: [],
      views: [{
        id: 'v',
        name: 'Table',
        type: 'table',
        order: ['amount', 'title'],
        frozenThrough: 'amount',
      }],
    });
    expect(database?.views[0]?.order).toEqual(['amount', 'title']);
    expect(database?.views[0]?.frozenThrough).toBe('amount');
    expect(viewColumns({ ...view, columns: ['title', 'b'] }, [prop('a'), prop('b')]).map((column) =>
      column === TITLE_PROP ? TITLE_PROP : column.id,
    )).toEqual(['title', 'b', 'a']);
  });

  it('keeps coexisting frozen fields equivalent when visibility and order change', () => {
    const props = [prop('a'), prop('b'), prop('c')];
    const mixed: ViewDef = {
      ...view,
      order: ['title', 'c', 'b'],
      columns: ['title', 'c', 'b'],
      frozenThrough: 'b',
      frozen: 3,
    };

    const hidden = withViewHiddenColumns(mixed, ['c'], props);
    expect(hidden.frozenThrough).toBe('b');
    expect(hidden.frozen).toBe(2);
    expect(hidden.order).toEqual(mixed.order);
    expect(hidden.columns).toEqual(mixed.columns);
    const shown = withViewHiddenColumns(hidden, [], props);
    expect(shown.frozenThrough).toBe('b');
    expect(shown.frozen).toBe(3);

    const moved = withViewColumnOrder(mixed, ['title', 'b', 'c', 'a']);
    expect(moved.order).toEqual(['title', 'b', 'c', 'a']);
    expect(moved.columns).toEqual(moved.order);
    expect(moved.frozenThrough).toBe('b');
    expect(moved.frozen).toBe(2);

    const hiddenAnchor = withViewHiddenColumns(mixed, ['b'], props);
    expect(hiddenAnchor.frozenThrough).toBe('b');
    expect(hiddenAnchor.frozen).toBeUndefined();
  });

  it('inserts into saved partial legacy and current orders without dropping properties', () => {
    const properties = [prop('a'), prop('b'), prop('c')];
    const insert = (savedView: ViewDef) =>
      insertPropertyInDatabase(
        { properties, views: [savedView] },
        'title',
        'after',
        prop('new'),
        'v',
      ).views[0]!;

    const legacy = insert({ ...view, order: ['title', 'c', 'b'] });
    expect(legacy.order).toEqual(['title', 'new', 'c', 'b', 'a']);
    expect(legacy.columns).toBeUndefined();

    const current = insert({ ...view, columns: ['title', 'c', 'b'] });
    expect(current.columns).toEqual(['title', 'new', 'c', 'b', 'a']);
    expect(current.order).toBeUndefined();

    const mixed = insert({ ...view, order: ['title', 'c', 'b'], columns: ['title', 'c', 'b'] });
    expect(mixed.order).toEqual(['title', 'new', 'c', 'b', 'a']);
    expect(mixed.columns).toEqual(mixed.order);
  });
});
