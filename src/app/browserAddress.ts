export type BrowserAddressError = 'empty' | 'invalid' | 'protocol' | 'credentials' | 'descriptor';

export type BrowserAddressResult =
  | { readonly ok: true; readonly url: string; readonly descriptor: 'gdoc' | 'gsheet' | null }
  | { readonly ok: false; readonly error: BrowserAddressError };

const GOOGLE_ID = /^[A-Za-z0-9_-]{10,128}$/;
const HOST_WITH_PORT =
  /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|\[[0-9a-f:]+\]|[a-z0-9.-]+):\d{1,5}(?:[/?#]|$)/i;
const EXPLICIT_SCHEME = /^[a-z][a-z\d+.-]*:/i;

/** Normalize an address or a fixed-host Google Docs/Sheets descriptor without making a request. */
export function normalizeBrowserAddress(input: string): BrowserAddressResult {
  const value = input.trim();
  if (!value) return { ok: false, error: 'empty' };

  const descriptor = /^(gdoc|gsheet):(?:\/\/)?([^/?#\s]+)$/i.exec(value);
  if (descriptor) {
    const kind = descriptor[1]!.toLowerCase() as 'gdoc' | 'gsheet';
    const id = descriptor[2]!;
    if (!GOOGLE_ID.test(id)) return { ok: false, error: 'descriptor' };
    const path = kind === 'gdoc' ? 'document' : 'spreadsheets';
    return {
      ok: true,
      url: `https://docs.google.com/${path}/d/${id}/edit`,
      descriptor: kind,
    };
  }
  if (/^(?:gdoc|gsheet):/i.test(value)) return { ok: false, error: 'descriptor' };

  const hasExplicitScheme = EXPLICIT_SCHEME.test(value) && !HOST_WITH_PORT.test(value);
  if (hasExplicitScheme && !/^https?:\/\//i.test(value)) {
    return { ok: false, error: 'protocol' };
  }

  try {
    const parsed = new URL(hasExplicitScheme ? value : `https://${value}`);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: 'protocol' };
    }
    if (!parsed.hostname) return { ok: false, error: 'invalid' };
    if (parsed.username || parsed.password) return { ok: false, error: 'credentials' };
    const host = parsed.hostname.toLowerCase();
    if (
      host.endsWith('.localhost') ||
      (parsed.port === '5173' && ['localhost', '127.0.0.1', '[::1]'].includes(host))
    ) {
      return { ok: false, error: 'invalid' };
    }
    return { ok: true, url: parsed.href, descriptor: null };
  } catch {
    return { ok: false, error: 'invalid' };
  }
}
