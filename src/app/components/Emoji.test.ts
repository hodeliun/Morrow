import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { encodeLucideIcon } from '../../core/icons';
import { prepareCustomEmojiFile } from '../customEmoji';
import { Emoji, LEGACY_LUCIDE_ICON_NAMES } from './Emoji';

describe('shared page icon renderer', () => {
  it('renders legacy Lucide values through the shared glyph and exposes the full compatibility catalog', () => {
    const markup = renderToStaticMarkup(
      createElement(Emoji, {
        emoji: encodeLucideIcon('BookOpen', '#22c55e')!,
        className: 'page-link-icon',
      }),
    );
    expect(markup).toContain('<svg');
    expect(markup).toContain('color:#22C55E');
    expect(markup).toContain('page-link-icon');
    expect(LEGACY_LUCIDE_ICON_NAMES.length).toBeGreaterThan(1500);
    expect(LEGACY_LUCIDE_ICON_NAMES).toContain('BookOpen');
  });

  it('checks raster bytes and sanitizes custom SVGs before storing them', async () => {
    const jpeg = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], 'cover.jpg', { type: 'image/jpeg' });
    expect((await prepareCustomEmojiFile(jpeg))?.type).toBe('image/jpeg');

    const svg = new File(
      ['<svg viewBox="0 0 24 24" onload="alert(1)"><path d="M1 1L2 2"/></svg>'],
      'folder.svg',
      { type: 'image/svg+xml' },
    );
    const safe = await prepareCustomEmojiFile(svg);
    expect(safe?.type).toBe('image/svg+xml');
    expect(await safe?.text()).not.toContain('onload');

    const fake = new File(['not an image'], 'fake.png', { type: 'image/png' });
    expect(await prepareCustomEmojiFile(fake)).toBeNull();
    const script = new File(['<svg><script>alert(1)</script></svg>'], 'bad.svg', {
      type: 'image/svg+xml',
    });
    expect(await prepareCustomEmojiFile(script)).toBeNull();
  });
});
