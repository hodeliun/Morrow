// Browser tab IDs are opaque route handles. Never place the requested URL in a saved hash.
export const WEB_TAB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface ParsedWebTabHash {
  readonly id: string;
  readonly canonicalHash: string;
}

/** Parses every accepted web-route spelling and returns its one canonical route handle. */
export function parseWebTabHash(hash: string): ParsedWebTabHash | null {
  const match = /^#\/web\/([^/?#]+)(?:\?([^#]*))?$/.exec(hash);
  if (!match) return null;
  // Empty search markers are accepted for compatibility and normalized away; non-empty queries are not.
  if (match[2] !== undefined && match[2] !== '') return null;
  try {
    const id = decodeURIComponent(match[1]!);
    return WEB_TAB_ID.test(id) ? { id, canonicalHash: `#/web/${id}` } : null;
  } catch {
    return null;
  }
}

export function webTabIdFromHash(hash: string): string | null {
  return parseWebTabHash(hash)?.id ?? null;
}

export function canonicalizeWebTabHash(hash: string): string {
  return parseWebTabHash(hash)?.canonicalHash ?? hash;
}
