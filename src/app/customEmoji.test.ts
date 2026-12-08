import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const { files, vault } = vi.hoisted(() => {
  const files = new Map<string, string>();
  return {
    files,
    vault: {
      list: vi.fn(async (_directory: string) =>
        [...files.keys()].map((path) => ({ path, size: files.get(path)?.length ?? 0, mtime: 1 })),
      ),
      readBytes: vi.fn(async (path: string) => {
        const source = files.get(path);
        return source === undefined ? null : new TextEncoder().encode(source);
      }),
    },
  };
});

vi.mock('./platform/desktop', () => ({ desktop: { vault } }));

import { customEmoji, loadCustomEmoji } from './customEmoji';
import { Emoji } from './components/Emoji';

const TITLE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><title>Official title</title><path d="M1 1L2 2"/></svg>';
const MASK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><defs><mask id="soft"><rect width="24" height="24" fill="white"/></mask></defs><path mask="url(#soft)" d="M1 1L2 2"/></svg>';

describe('existing custom emoji files', () => {
  beforeEach(() => {
    files.clear();
    files.set('.morrow/emoji/title-mark.svg', TITLE_SVG);
    files.set('.morrow/emoji/masked-mark.svg', MASK_SVG);
    vi.stubGlobal('window', { dispatchEvent: vi.fn() });
  });

  afterEach(async () => {
    files.clear();
    await loadCustomEmoji(true);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps benign existing SVG features and resolves both emoji names as Blob-backed images', async () => {
    await loadCustomEmoji(true);

    for (const [name, expected] of [
      ['title-mark', TITLE_SVG],
      ['masked-mark', MASK_SVG],
    ] as const) {
      const item = customEmoji(name);
      expect(item?.url).toMatch(/^blob:/);
      expect(await (await fetch(item!.url)).text()).toBe(expected);
      const markup = renderToStaticMarkup(createElement(Emoji, { emoji: `emoji:${name}` }));
      expect(markup).toContain('<img');
      expect(markup).toContain(`src="${item!.url}"`);
      expect(markup).not.toContain('<title');
      expect(markup).not.toContain('<mask');
    }
  });
});
