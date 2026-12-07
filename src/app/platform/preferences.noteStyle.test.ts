// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NoteStyle } from '../../core/noteStyle';

const KEY = 'morrow.preferences';
const previous = localStorage.getItem(KEY);

afterEach(() => {
  if (previous === null) localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, previous);
  vi.resetModules();
});

describe('default note style preference', () => {
  it('stores a clean style, reloads it, and removes it when reset', async () => {
    localStorage.setItem(KEY, JSON.stringify({ locale: 'en' }));
    vi.resetModules();
    const first = await import('./preferences');
    const input = {
      font: 'serif',
      fontSize: 21,
      lineHeight: 1.82,
      blockSpacing: 13,
      width: 'wide',
      futureField: 'not part of the style schema',
    };
    const saved = {
      font: 'serif',
      fontSize: 21,
      lineHeight: 1.82,
      blockSpacing: 13,
      width: 'wide',
    };

    first.setPreferences({ font: 'serif', width: 'wide', defaultNoteStyle: input as unknown as NoteStyle });
    expect(first.getPreferences().defaultNoteStyle).toEqual(saved);
    expect(JSON.parse(localStorage.getItem(KEY)!).defaultNoteStyle).toEqual(saved);

    vi.resetModules();
    const reopened = await import('./preferences');
    expect(reopened.getPreferences().defaultNoteStyle).toEqual(saved);
    reopened.setPreferences({ font: 'mono', width: 'full' });
    expect(reopened.getPreferences().defaultNoteStyle).toEqual(saved);
    reopened.setPreferences({ defaultNoteStyle: undefined });
    expect(JSON.parse(localStorage.getItem(KEY)!)).not.toHaveProperty('defaultNoteStyle');

    vi.resetModules();
    const reset = await import('./preferences');
    expect(reset.getPreferences().defaultNoteStyle).toBeUndefined();
  });

  it('drops invalid styles loaded from storage and refuses invalid in-memory values', async () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        defaultNoteStyle: {
          font: 'serif',
          fontSize: 40,
          lineHeight: 1.82,
          blockSpacing: 13,
          width: 'wide',
        },
      }),
    );
    vi.resetModules();
    const preferences = await import('./preferences');
    expect(preferences.getPreferences().defaultNoteStyle).toBeUndefined();

    preferences.setPreferences({
      defaultNoteStyle: {
        font: 'serif',
        fontSize: 21,
        lineHeight: 1.82,
        blockSpacing: 13,
        width: 'narrow',
      } as unknown as NoteStyle,
    });
    expect(preferences.getPreferences().defaultNoteStyle).toBeUndefined();
    expect(JSON.parse(localStorage.getItem(KEY)!).defaultNoteStyle).toBeUndefined();
  });
});
