import type { PropType } from './model';

export type ContactPropType = 'url' | 'email' | 'phone';

export interface ParsedContact {
  readonly raw: string;
  readonly label: string | null;
  readonly target: string;
}

const LABELED_CONTACT_PATTERN = /^\[([^\]]*)\]\(([\s\S]+)\)$/;
const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i;

export function isContactPropType(type: PropType | string): type is ContactPropType {
  return type === 'url' || type === 'email' || type === 'phone';
}

/**
 * Parse a contact cell value (`url`, `email`, or `phone`) into optional display label and raw target.
 * Supports retrocompatible plain strings (e.g. `https://...`, `+55 (21) 99999-0000`) and `[label](target)`.
 */
export function parseContactValue(type: ContactPropType, raw: string): ParsedContact {
  const trimmed = raw.trim();
  const match = LABELED_CONTACT_PATTERN.exec(trimmed);
  if (match && !/[\r\n]/.test(match[2]!) && !match[2]!.includes('](')) {
    const label = match[1]!.trim() || null;
    let target = match[2]!;
    if (type === 'email' && /^mailto:/i.test(target.trim())) {
      target = target.trim().slice(7);
    } else if (type === 'phone' && /^tel:/i.test(target.trim())) {
      target = target.trim().slice(4);
    }
    return { raw, label, target };
  }
  return { raw, label: null, target: raw };
}

/**
 * Serialize a contact target and optional label back into the stored string representation.
 * Preserves plain values without wrapper when no label is given, and preserves exact phone formatting.
 */
export function formatContactStoredValue(
  type: ContactPropType,
  target: string,
  label?: string | null,
): string | null {
  if (!target || !target.trim()) return null;
  const normalizedTarget = type === 'phone' ? target : target.trim();
  const cleanLabel = label
    ? label
        .replace(/[\r\n]+/g, ' ')
        .replaceAll('[', '(')
        .replaceAll(']', ')')
        .trim()
    : '';
  if (!cleanLabel) return normalizedTarget;
  return `[${cleanLabel}](${normalizedTarget})`;
}

/**
 * Build a safe external link (`https:`/`http:`, `mailto:`, or `tel:`) for a contact property value,
 * returning `null` for empty, malformed, or unsafe schemes.
 */
export function contactHref(type: ContactPropType, raw: string): string | null {
  const { target } = parseContactValue(type, raw);
  const clean = target.trim();
  if (!clean || /[\r\n\0]/.test(clean)) return null;

  switch (type) {
    case 'url': {
      try {
        const parsed = new URL(clean);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? clean : null;
      } catch {
        return null;
      }
    }
    case 'email': {
      const addr = clean.replace(/^mailto:/i, '').trim();
      if (!addr || /[\s<>()[\]\\,;:"'?&#/]/.test(addr)) return null;
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr) ? `mailto:${addr}` : null;
    }
    case 'phone': {
      const stripped = clean.replace(/^tel:/i, '').trim();
      if (!stripped || SCHEME_PREFIX.test(stripped)) return null;
      if (/[a-z]/i.test(stripped)) return null;
      const digits = stripped.replace(/\D/g, '');
      const dial = `${stripped.startsWith('+') ? '+' : ''}${digits}`;
      return /^\+?\d{2,20}$/.test(dial) ? `tel:${dial}` : null;
    }
  }
}

export function contactDisplayText(type: ContactPropType, raw: string): string {
  const parsed = parseContactValue(type, raw);
  return parsed.label ?? parsed.target;
}

export function contactSearchableText(type: ContactPropType, raw: string): string {
  const parsed = parseContactValue(type, raw);
  return [parsed.label, parsed.target, parsed.raw].filter(Boolean).join(' ');
}
