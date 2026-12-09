// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

const KEY = 'morrow.preferences';
const previous = localStorage.getItem(KEY);

afterEach(() => {
  if (previous === null) localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, previous);
  vi.resetModules();
});

describe('per-device file opening preferences', () => {
  it('persists extension modes and the native application selection across reopening', async () => {
    localStorage.setItem(KEY, JSON.stringify({ locale: 'en' }));
    vi.resetModules();
    const first = await import('./preferences');
    first.setPreferences({
      fileOpenPreferences: {
        docx: { mode: 'application', applicationId: 'C:\\Apps\\Writer.exe' },
        pdf: { mode: 'internal' },
      },
    });

    vi.resetModules();
    const reopened = await import('./preferences');
    expect(reopened.getPreferences().fileOpenPreferences).toEqual({
      docx: { mode: 'application', applicationId: 'C:\\Apps\\Writer.exe' },
      pdf: { mode: 'internal' },
    });
  });

  it('keeps bounded opaque association IDs for native revalidation and drops invalid modes', async () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        fileOpenPreferences: {
          docx: { mode: 'application', applicationId: 'cmd.exe' },
          '../outside': { mode: 'system' },
          txt: { mode: 'shell' },
        },
      }),
    );
    vi.resetModules();
    const preferences = await import('./preferences');
    expect(preferences.getPreferences().fileOpenPreferences).toEqual({
      docx: { mode: 'application', applicationId: 'cmd.exe' },
    });
  });
});
