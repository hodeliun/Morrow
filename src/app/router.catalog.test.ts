import { describe, expect, it } from 'vitest';
import { parseRoute, routeHash } from './router';

describe('catalog route', () => {
  it('round-trips the integrated catalog without changing the official Files route', () => {
    expect(parseRoute('#/catalog')).toEqual({ name: 'catalog' });
    expect(routeHash({ name: 'catalog' })).toBe('#/catalog');
    expect(parseRoute('#/files')).toEqual({ name: 'files' });
    expect(routeHash({ name: 'files' })).toBe('#/files');
  });
});
