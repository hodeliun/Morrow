import { describe, expect, it } from 'vitest';
import {
  MAX_VAULT_CATALOG_IMAGE_PATH_BYTES,
  MAX_VAULT_CATALOG_PDF_PATH_BYTES,
  validateVaultCatalogImagePath,
  validateVaultCatalogPdfPath,
} from '../core/vaultFiles';
import { parseRoute, routeHash, routeIdentity } from './router';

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

  it('round-trips a scoped PDF resource route and rejects unsafe or non-PDF paths', () => {
    const route = { name: 'pdf', path: ' Manual/Guide 1.PDF', vaultId: 'vault-pdf-1' } as const;
    expect(parseRoute(routeHash(route))).toEqual(route);
    expect(
      parseRoute(routeHash({ ...route, path: '../outside.pdf' })),
    ).toEqual({ name: 'home' });
    expect(
      parseRoute(routeHash({ ...route, path: 'Manual/Photo.png' })),
    ).toEqual({ name: 'home' });
    expect(parseRoute('#/pdf?path=Manual%2FGuide.pdf&vault=vault-pdf-1&extra=1')).toEqual({
      name: 'home',
    });
  });

  it('round-trips scoped audio and video resource routes and rejects unsafe or non-media paths', () => {
    for (const path of ['Media/Voice recording.WAV', 'Clips/Review.webm']) {
      const route = { name: 'media', path, vaultId: 'media-vault-1', originTabId: 'catalog-tab' } as const;
      expect(parseRoute(routeHash(route))).toEqual(route);
    }
    expect(parseRoute('#/media?path=..%2Foutside.mp4&vault=media-vault-1')).toEqual({ name: 'home' });
    expect(parseRoute('#/media?path=Media%2FGuide.pdf&vault=media-vault-1')).toEqual({ name: 'home' });
    expect(parseRoute('#/media?path=Media%2FClip.mp4&vault=media-vault-1&extra=1')).toEqual({ name: 'home' });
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

  it('matches route identity independently from query/hash formatting and resource origin', () => {
    expect(routeIdentity(parseRoute('#/page/note%201?find=needle&anchor=heading'))).toBe('page:note 1');
    expect(routeIdentity(parseRoute('#/page/note%201'))).toBe('page:note 1');
    expect(
      routeIdentity({ name: 'pdf', path: 'Manual/Guide.pdf', vaultId: 'vault-a', originTabId: 'tab-a' }),
    ).toBe(routeIdentity({ name: 'pdf', path: 'Manual/Guide.pdf', vaultId: 'vault-a' }));
    expect(routeIdentity({ name: 'pdf', path: 'Manual/Guide.pdf', vaultId: 'vault-a' })).not.toBe(
      routeIdentity({ name: 'pdf', path: 'Manual/Guide.pdf', vaultId: 'vault-b' }),
    );
  });

  it('preserves exact PDF names and enforces the native UTF-8 path byte limit', () => {
    for (const path of [' Guide.pdf', 'Manual/' + 'x'.repeat(600) + '.pdf', 'Manual/' + '界'.repeat(1360) + '.pdf']) {
      expect(new TextEncoder().encode(path).byteLength).toBeLessThanOrEqual(MAX_VAULT_CATALOG_PDF_PATH_BYTES);
      const route = { name: 'pdf', path, vaultId: 'vault-pdf-2', originTabId: 'catalog-tab' } as const;
      expect(parseRoute(routeHash(route))).toEqual(route);
    }
    expect(validateVaultCatalogPdfPath(' Manual.pdf')).toEqual({ ok: true, value: ' Manual.pdf' });
    expect(validateVaultCatalogPdfPath('Manual/' + '界'.repeat(1365) + '.pdf')).toMatchObject({
      ok: false,
      reason: 'too-long',
    });
    expect(validateVaultCatalogPdfPath('%2e%2e/outside.pdf')).toMatchObject({
      ok: false,
      reason: 'unsafe',
    });
  });
});
