export interface ToggleBoundary {
  open: boolean;
  blockCount: number;
  contentHash: string;
}

const MAX_TOGGLE_BOUNDARY_BLOCKS = 200_000;
const TOGGLE_BOUNDARY_MARKER =
  /^<!--\s*morrow:toggle-boundary:v1:(open|closed):(\d{1,6}):([\da-f]{16})\s*-->$/i;

export function parseToggleBoundaryMarker(source: string): ToggleBoundary | null {
  const match = TOGGLE_BOUNDARY_MARKER.exec(source.trim());
  if (!match) return null;
  const blockCount = Number(match[2]);
  if (!Number.isSafeInteger(blockCount) || blockCount > MAX_TOGGLE_BOUNDARY_BLOCKS) return null;
  return {
    open: match[1]!.toLowerCase() === 'open',
    blockCount,
    contentHash: match[3]!.toLowerCase(),
  };
}

export function formatToggleBoundaryMarker(value: unknown): string | null {
  if (!isToggleBoundary(value)) return null;
  return `<!-- morrow:toggle-boundary:v1:${value.open ? 'open' : 'closed'}:${value.blockCount}:${value.contentHash.toLowerCase()} -->`;
}

export function isToggleBoundary(value: unknown): value is ToggleBoundary {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  if (Object.keys(value).some((key) => !['open', 'blockCount', 'contentHash'].includes(key))) return false;
  const boundary = value as Partial<ToggleBoundary>;
  return (
    typeof boundary.open === 'boolean' &&
    Number.isSafeInteger(boundary.blockCount) &&
    (boundary.blockCount as number) >= 0 &&
    (boundary.blockCount as number) <= MAX_TOGGLE_BOUNDARY_BLOCKS &&
    typeof boundary.contentHash === 'string' &&
    /^[\da-f]{16}$/i.test(boundary.contentHash)
  );
}

/** A compact deterministic fingerprint for the canonical Markdown of the folded blocks. */
export function toggleBoundaryContentHash(markdown: string): string {
  return `${fnv1a(markdown, 0x811c9dc5)}${fnv1a(markdown, 0x9e3779b9)}`;
}

export function matchesToggleBoundary(boundary: ToggleBoundary, blockCount: number, markdown: string): boolean {
  return boundary.blockCount === blockCount && boundary.contentHash === toggleBoundaryContentHash(markdown);
}

function fnv1a(source: string, seed: number): string {
  let hash = seed >>> 0;
  for (let index = 0; index < source.length; index++) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}
