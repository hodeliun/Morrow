import { describe, expect, it } from 'vitest';
import { parseRoute, routeHash } from './router';
import { canonicalizeWebTabHash, webTabIdFromHash } from './routeIds';
import { isLocalRouteHash } from './tabs';

const id = '0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1';

describe('opaque web tab routes', () => {
  it('round-trips only an opaque UUID and validates it as an internal route', () => {
    const route = { name: 'web' as const, id };
    expect(routeHash(route)).toBe(`#/web/${id}`);
    expect(parseRoute(routeHash(route))).toEqual(route);
    expect(isLocalRouteHash(`#/web/${id}`)).toBe(true);
    const encoded = `#/web/%30${id.slice(1)}`;
    expect(parseRoute(encoded)).toEqual(route);
    expect(isLocalRouteHash(encoded)).toBe(true);
    expect(webTabIdFromHash(encoded)).toBe(id);
    expect(canonicalizeWebTabHash(encoded)).toBe(`#/web/${id}`);
    const emptyQuery = `#/web/${id}?`;
    expect(parseRoute(emptyQuery)).toEqual(route);
    expect(isLocalRouteHash(emptyQuery)).toBe(true);
    expect(webTabIdFromHash(emptyQuery)).toBe(id);
    expect(canonicalizeWebTabHash(emptyQuery)).toBe(`#/web/${id}`);
    expect(canonicalizeWebTabHash('#/page/%30alpha')).toBe('#/page/%30alpha');
  });

  it('rejects embedded URLs, malformed IDs, and route query parameters', () => {
    expect(isLocalRouteHash('#/web/https%3A%2F%2Fexample.test')).toBe(false);
    expect(isLocalRouteHash('#/web/not-a-uuid')).toBe(false);
    expect(isLocalRouteHash(`#/web/${id}?url=https%3A%2F%2Fexample.test`)).toBe(false);
    expect(parseRoute('#/web/%E0%A4%A')).toEqual({ name: 'home' });
    expect(isLocalRouteHash('#/web/%E0%A4%A')).toBe(false);
    expect(isLocalRouteHash(`#/%77eb/${id}`)).toBe(false);
    expect(routeHash({ name: 'web', id: 'https://example.test' })).toBe('#/');
  });
});
