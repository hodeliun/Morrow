import { describe, expect, it } from 'vitest';
import { MAX_VAULT_CATALOG_IMAGE_PATH_BYTES, validateVaultCatalogImagePath } from '../core/vaultFiles';
import { parseRoute, routeHash } from './router';

describe('catalog route', () => {
  it('round-trips the integrated catalog without changing the official Files route', () => {
    expect(parseRoute('#/catalog')).toEqual({ name: 'catalog' });
    expect(routeHash({ name: 'catalog' })).toBe('#/catalog');
    expect(parseRoute('#/files')).toEqual({ name: 'files' });
    expect(routeHash({ name: 'files' })).toBe('#/files');
  });

  it('round-trips a scoped image resource route and rejects unsafe paths', () => {
    const route = { name: 'image', path: 'Media/Photo 1.png', vaultId: 'vault-test-1' } as const;
    const hash = routeHash(route);
    expect(parseRoute(hash)).toEqual(route);
    const legacyImageExtension = { ...route, path: 'Media/Photo.tiff' } as const;
    expect(parseRoute(routeHash(legacyImageExtension))).toEqual(legacyImageExtension);
    expect(parseRoute('#/image?path=..%2Foutside.png&vault=vault-test-1')).toEqual({ name: 'home' });
    expect(parseRoute('#/image?path=Media%2FPhoto.pdf&vault=vault-test-1')).toEqual({ name: 'home' });
  });

  it('preserves exact catalog names and accepts paths up to the native UTF-8 byte limit', () => {
    for (const path of [' Photo.png', `${'x'.repeat(600)}.png`, `${'界'.repeat(1364)}.png`]) {
      const route = { name: 'image', path, vaultId: 'vault-test-1', originTabId: 'catalog-tab' } as const;
      expect(new TextEncoder().encode(path).byteLength).toBeLessThanOrEqual(MAX_VAULT_CATALOG_IMAGE_PATH_BYTES);
      expect(parseRoute(routeHash(route))).toEqual(route);
    }
    expect(validateVaultCatalogImagePath(' Photo.png')).toEqual({ ok: true, value: ' Photo.png' });
    expect(validateVaultCatalogImagePath(`${'界'.repeat(1365)}.png`)).toMatchObject({ ok: false, reason: 'too-long' });
    expect(validateVaultCatalogImagePath('../outside.png')).toMatchObject({ ok: false, reason: 'unsafe' });
    expect(validateVaultCatalogImagePath('%2e%2e/outside.png')).toMatchObject({ ok: false, reason: 'unsafe' });
    expect(parseRoute(routeHash({ name: 'image', path: '../outside.png', vaultId: 'vault-test-1' })))
      .toEqual({ name: 'home' });
  });
});
