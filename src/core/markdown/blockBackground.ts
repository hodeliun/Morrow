import { validEditorColor } from '../model';
import type { EditorColorValue } from '../model';

const HEADING_BACKGROUND_MARKER = /^\x3c!--\s*morrow:block-background:(#[\da-f]{6})\s*--\x3e$/i;
const BLOCK_BACKGROUND_MARKER = /^\x3c!--\s*morrow:block-background:(#[\da-f]{6}|[a-z]+)\s*--\x3e$/i;

export function parseHexHeadingBackgroundMarker(source: string): string | null {
  return HEADING_BACKGROUND_MARKER.exec(source.trim())?.[1]?.toLowerCase() ?? null;
}

/** Parses the published custom HEX form and the exact legacy palette names. */
export function parseBlockBackgroundMarker(source: string): EditorColorValue | null {
  const value = BLOCK_BACKGROUND_MARKER.exec(source.trim())?.[1];
  return validEditorColor(value);
}

export function formatBlockBackgroundMarker(value: unknown): string | null {
  const color = validEditorColor(value);
  return color ? '<!-- morrow:block-background:' + color + ' -->' : null;
}

export function formatHexHeadingBackgroundMarker(value: unknown): string | null {
  return typeof value === 'string' && /^#[\da-f]{6}$/i.test(value)
    ? '<' + '!-- morrow:block-background:' + value.toLowerCase() + ' -->'
    : null;
}
