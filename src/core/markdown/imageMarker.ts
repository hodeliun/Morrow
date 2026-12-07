import { imageWidthPercent } from '../imageSizing';

export interface LegacyImageMarkerMetadata {
  raw: string;
  baseline: {
    align: 'left' | 'center' | 'right';
    caption: string;
    widthPercent: number | null;
    hasWidth: boolean;
  };
}

export interface LegacyImageMarkerAttrs {
  align?: 'left' | 'right';
  caption?: string;
  widthPercent?: number;
  markerMetadata: LegacyImageMarkerMetadata;
}

interface AttributeSpan {
  name: string;
  value: string;
  quote: '"' | "'";
  leadingStart: number;
  valueStart: number;
  valueEnd: number;
  end: number;
}

interface MarkerSpan {
  raw: string;
  bodyStart: number;
  bodyEnd: number;
  attributes: AttributeSpan[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function parseMarker(content: string): MarkerSpan | null {
  const raw = content.trim();
  const opening = /^<!--[ \t\r\n]*morrow:image\b/i.exec(raw);
  const closing = raw.lastIndexOf('-->');
  if (!opening || closing < opening[0].length || raw.slice(closing + 3).trim()) return null;

  const bodyStart = opening[0].length;
  const bodyEnd = closing;
  const attributes: AttributeSpan[] = [];
  let offset = bodyStart;
  while (offset < bodyEnd) {
    const leadingStart = offset;
    while (/\s/.test(raw[offset] ?? '') && offset < bodyEnd) offset += 1;
    if (offset === bodyEnd) break;

    const nameStart = offset;
    if (!/[a-z]/i.test(raw[offset] ?? '')) return null;
    offset += 1;
    while (/[\w-]/.test(raw[offset] ?? '') && offset < bodyEnd) offset += 1;
    const name = raw.slice(nameStart, offset);
    while (/\s/.test(raw[offset] ?? '') && offset < bodyEnd) offset += 1;
    if (raw[offset] !== '=') return null;
    offset += 1;
    while (/\s/.test(raw[offset] ?? '') && offset < bodyEnd) offset += 1;
    const quote = raw[offset];
    if (quote !== '"' && quote !== "'") return null;
    offset += 1;
    const valueStart = offset;
    while (offset < bodyEnd && raw[offset] !== quote) offset += 1;
    if (offset >= bodyEnd) return null;
    const valueEnd = offset;
    offset += 1;
    if (offset < bodyEnd && !/\s/.test(raw[offset]!)) return null;
    attributes.push({
      name,
      value: raw.slice(valueStart, valueEnd),
      quote,
      leadingStart,
      valueStart,
      valueEnd,
      end: offset,
    });
  }
  return { raw, bodyStart, bodyEnd, attributes };
}

function parsedImagePercent(value: string | undefined): number | null {
  if (value === undefined) return null;
  const match = /^\s*(\d+(?:\.\d+)?)\s*%?\s*$/.exec(value);
  if (!match) return null;
  const percent = Number(match[1]);
  return Number.isInteger(percent) && percent >= 1 && percent <= 100 ? percent : null;
}

function escapeCaption(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/-->/g, '--&gt;');
}

function escapeAttributeValue(value: string, quote: '"' | "'"): string {
  const escaped = escapeCaption(value);
  return quote === "'" ? escaped.replace(/'/g, '&#39;') : escaped;
}

function updateAttribute(raw: string, name: 'align' | 'caption' | 'width' | 'crop', value: string | null): string {
  const marker = parseMarker(raw);
  if (!marker) return raw;
  const attribute = marker.attributes.find((item) => item.name.toLowerCase() === name);
  if (attribute) {
    if (value === null) {
      return marker.raw.slice(0, attribute.leadingStart) + marker.raw.slice(attribute.end);
    }
    const escaped = name === 'caption' ? escapeAttributeValue(value, attribute.quote) : value;
    return (
      marker.raw.slice(0, attribute.valueStart) + escaped + marker.raw.slice(attribute.valueEnd)
    );
  }
  if (value === null) return marker.raw;
  const close = marker.bodyEnd;
  const before = marker.raw.slice(0, close).replace(/\s+$/, '');
  const trailing = marker.raw.slice(before.length, close);
  const escaped = name === 'caption' ? escapeAttributeValue(value, '"') : value;
  return `${before} ${name}="${escaped}"${trailing}-->`;
}

function decodeCaption(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/--&gt;/g, '-->')
    .replace(/&amp;/g, '&');
}

export function parseLegacyImageMarker(content: string): LegacyImageMarkerAttrs | null {
  const marker = parseMarker(content);
  if (!marker) return null;
  const attribute = (name: string) => marker.attributes.find((item) => item.name.toLowerCase() === name);
  const alignValue = attribute('align')?.value.toLowerCase();
  const captionValue = attribute('caption')?.value;
  const widthValue = attribute('width')?.value;
  const align = alignValue === 'left' || alignValue === 'right' ? alignValue : undefined;
  const caption = captionValue === undefined ? undefined : decodeCaption(captionValue);
  const widthPercent = parsedImagePercent(widthValue);
  return {
    ...(align ? { align } : {}),
    ...(caption ? { caption } : {}),
    ...(widthPercent !== null ? { widthPercent } : {}),
    markerMetadata: {
      raw: marker.raw,
      baseline: {
        align:
          alignValue === 'left' || alignValue === 'right' || alignValue === 'center' ? alignValue : 'center',
        caption: caption ?? '',
        widthPercent,
        hasWidth: widthValue !== undefined,
      },
    },
  };
}

/** True only for legacy image fields the 2.3 editor and codec can round-trip without loss. */
export function isRepresentableLegacyImageMarker(content: string): boolean {
  const marker = parseMarker(content);
  if (!marker || marker.attributes.length === 0) return false;
  const fields = new Set<string>();
  for (const attribute of marker.attributes) {
    const name = attribute.name.toLowerCase();
    if (!['align', 'caption', 'width'].includes(name) || fields.has(name)) return false;
    fields.add(name);
    if (name === 'align' && !['left', 'center', 'right'].includes(attribute.value.toLowerCase())) return false;
    if (name === 'width' && parsedImagePercent(attribute.value) === null) return false;
  }
  return parseLegacyImageMarker(marker.raw) !== null;
}

export function legacyImageMarkerHasWidth(value: unknown): boolean {
  if (!isRecord(value) || typeof value.raw !== 'string') return false;
  return parseMarker(value.raw)?.attributes.some((attribute) => attribute.name.toLowerCase() === 'width') ?? false;
}

export function imageMarkerComment(attrs: Record<string, unknown>): string | null {
  const parts = ['morrow:image'];
  if (attrs.align === 'left' || attrs.align === 'right') parts.push(`align="${attrs.align}"`);
  const caption = typeof attrs.caption === 'string' ? attrs.caption.trim() : '';
  if (caption) parts.push(`caption="${escapeCaption(caption)}"`);
  return parts.length === 1 ? null : `<!-- ${parts.join(' ')} -->`;
}

export function imageMarkerFromMetadata(
  value: unknown,
  attrs: Record<string, unknown>,
): string | null | undefined {
  if (!isRecord(value) || typeof value.raw !== 'string' || !isRecord(value.baseline)) return undefined;
  const marker = parseMarker(value.raw);
  if (!marker) return undefined;
  let raw = marker.raw;

  const current = {
    align: (attrs.align === 'left' || attrs.align === 'right' ? attrs.align : 'center') as
      | 'left'
      | 'center'
      | 'right',
    caption: typeof attrs.caption === 'string' ? attrs.caption : '',
    widthPercent: imageWidthPercent(attrs.widthPercent),
  };
  const previous = {
    align:
      value.baseline.align === 'left' || value.baseline.align === 'right' || value.baseline.align === 'center'
        ? value.baseline.align
        : 'center',
    caption: typeof value.baseline.caption === 'string' ? value.baseline.caption : '',
    widthPercent: imageWidthPercent(value.baseline.widthPercent),
  };
  const fields: Array<{
    name: 'align' | 'caption' | 'width';
    previous: string | number | null;
    current: string | number | null;
  }> = [
    { name: 'align', previous: previous.align, current: current.align },
    { name: 'caption', previous: previous.caption, current: current.caption },
    ...(value.baseline.hasWidth === true
      ? [{ name: 'width' as const, previous: previous.widthPercent, current: current.widthPercent }]
      : []),
  ];
  for (const field of fields) {
    if (field.previous === field.current) continue;
    const next =
      field.name === 'caption'
        ? String(field.current ?? '').trim() || null
        : field.name === 'width' && field.current !== null
          ? `${field.current}%`
          : field.current;
    raw = updateAttribute(raw, field.name, next === null ? null : String(next));
  }
  return /^<!--[ \t\r\n]*morrow:image\s*-->$/i.test(raw) ? null : raw;
}

export function removeLegacyImageCrop(value: unknown): unknown {
  if (!isRecord(value) || typeof value.raw !== 'string' || !parseMarker(value.raw)) return value;
  const raw = updateAttribute(value.raw, 'crop', null);
  if (/^<!--[ \t\r\n]*morrow:image\s*-->$/i.test(raw)) return null;
  return { ...value, raw };
}
