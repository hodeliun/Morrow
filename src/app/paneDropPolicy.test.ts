import { describe, expect, it } from 'vitest';
import { pageDropBelongsToEditor, paneDropEffect } from './paneDropPolicy';

describe('pane drop policy', () => {
  it('keeps page drops in an editor center as wikilinks while edge drops target the pane', () => {
    expect(pageDropBelongsToEditor('center', true)).toBe(true);
    expect(pageDropBelongsToEditor('left', true)).toBe(false);
    expect(pageDropBelongsToEditor('center', false)).toBe(false);
  });

  it('uses copy for catalog files, move for tabs and pages, and none for rejected edges', () => {
    expect(paneDropEffect('file', false)).toBe('copy');
    expect(paneDropEffect('tab', false)).toBe('move');
    expect(paneDropEffect('page', false)).toBe('move');
    expect(paneDropEffect('file', true)).toBe('none');
  });
});
