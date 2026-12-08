const HEADING_BACKGROUND_MARKER = /^\x3c!--\s*morrow:block-background:(#[\da-f]{6})\s*--\x3e$/i;

export function parseHexHeadingBackgroundMarker(source: string): string | null {
  return HEADING_BACKGROUND_MARKER.exec(source.trim())?.[1]?.toLowerCase() ?? null;
}

export function formatHexHeadingBackgroundMarker(value: unknown): string | null {
  return typeof value === 'string' && /^#[\da-f]{6}$/i.test(value)
    ? '<' + '!-- morrow:block-background:' + value.toLowerCase() + ' -->'
    : null;
}
