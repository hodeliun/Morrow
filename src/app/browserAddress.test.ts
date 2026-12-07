import { describe, expect, it } from 'vitest';
import { normalizeBrowserAddress } from './browserAddress';

describe('normalizeBrowserAddress', () => {
  it('maps Google document descriptors to the fixed Docs host without fetching', () => {
    expect(normalizeBrowserAddress('gdoc:abcDEFghij_123-XYZ')).toEqual({
      ok: true,
      url: 'https://docs.google.com/document/d/abcDEFghij_123-XYZ/edit',
      descriptor: 'gdoc',
    });
    expect(normalizeBrowserAddress('gsheet://abcDEFghij_123-XYZ')).toEqual({
      ok: true,
      url: 'https://docs.google.com/spreadsheets/d/abcDEFghij_123-XYZ/edit',
      descriptor: 'gsheet',
    });
  });

  it('accepts HTTP(S) and host:port addresses, adding HTTPS for a bare host', () => {
    expect(normalizeBrowserAddress('http://127.0.0.1:8080/fixture')).toMatchObject({
      ok: true,
      url: 'http://127.0.0.1:8080/fixture',
    });
    expect(normalizeBrowserAddress('localhost:8080/fixture')).toMatchObject({
      ok: true,
      url: 'https://localhost:8080/fixture',
    });
    expect(normalizeBrowserAddress('example.test/path')).toMatchObject({
      ok: true,
      url: 'https://example.test/path',
    });
  });

  it('rejects unsafe schemes, credentials, malformed descriptors, and empty input', () => {
    expect(normalizeBrowserAddress('javascript:alert(1)')).toEqual({ ok: false, error: 'protocol' });
    expect(normalizeBrowserAddress('file:///secret')).toEqual({ ok: false, error: 'protocol' });
    expect(normalizeBrowserAddress('https://user:pass@example.test')).toEqual({
      ok: false,
      error: 'credentials',
    });
    expect(normalizeBrowserAddress('http://tauri.localhost/index.html')).toEqual({
      ok: false,
      error: 'invalid',
    });
    expect(normalizeBrowserAddress('http://localhost:5173/index.html')).toEqual({
      ok: false,
      error: 'invalid',
    });
    expect(normalizeBrowserAddress('gdoc://attacker.test/abcDEFghij_123-XYZ')).toEqual({
      ok: false,
      error: 'descriptor',
    });
    expect(normalizeBrowserAddress('gdoc:short')).toEqual({ ok: false, error: 'descriptor' });
    expect(normalizeBrowserAddress('   ')).toEqual({ ok: false, error: 'empty' });
  });
});
