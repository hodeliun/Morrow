import { describe, expect, it } from 'vitest';
import { encodeFileIcon, encodeLucideIcon, parsePageIcon, sanitizeSvg, validPageIcon } from './icons';

describe('legacy page icons', () => {
  it('accepts long encoded file icons within their format-specific legacy limit', () => {
    const file = encodeFileIcon(`attachments/${'a'.repeat(44)}`, '#3B82F6')!;
    expect(file).toHaveLength(83);
    expect(validPageIcon(file)).toBe(true);
    expect(validPageIcon(`icon:${'a'.repeat(70)}`)).toBe(false);
  });

  it('round trips Lucide and local file values without changing their saved format', () => {
    const lucide = encodeLucideIcon('BookOpen', '#3b82f6');
    expect(lucide).toBe('morrow-icon:lucide:BookOpen|#3B82F6');
    expect(parsePageIcon(lucide)).toEqual({ kind: 'lucide', name: 'BookOpen', color: '#3B82F6' });

    const file = encodeFileIcon('attachments/cover icon.svg', '#06b6d4');
    expect(file).toBe('morrow-icon:file:attachments%2Fcover%20icon.svg|#06B6D4');
    expect(parsePageIcon(file)).toEqual({
      kind: 'file',
      id: 'attachments/cover icon.svg',
      color: '#06B6D4',
    });
    expect(validPageIcon(file)).toBe(true);
    expect(validPageIcon('morrow-icon:file:https%3A%2F%2Fevil.test%2Ficon.svg')).toBe(false);
  });

  it('reduces SVGs to safe static geometry before inline rendering', () => {
    const safe = sanitizeSvg(
      '<svg viewBox="0 0 10 10"><path d="M0 0L10 10" fill="#111111" onload="alert(1)"/></svg>',
      '#3B82F6',
    );
    expect(safe).toContain('fill="currentColor"');
    expect(safe).not.toContain('onload');
    expect(sanitizeSvg('<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>')).toBeNull();
    expect(sanitizeSvg('<svg viewBox="0 0 10 10"><path fill="url(https://evil.test/a)"/></svg>')).toBeNull();
  });
});
