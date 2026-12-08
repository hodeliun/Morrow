import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { icons } from 'lucide-react';
import { useEffect, useState } from 'react';
import { EMOJI_FILES } from 'virtual:morrow-emoji';
import { encodeLucideIcon, parsePageIcon, sanitizeSvg, validPageIcon } from '../../core/icons';
import type { PageIcon } from '../../core/icons';
import { FlatIcon, parseFlatIcon } from './flatIcons';
import { CUSTOM_PREFIX, customEmoji, useCustomEmoji } from '../customEmoji';
import { fileUrl } from '../platform/attachments';
import { getSession } from '../workspace';
import type { LucideIcon } from 'lucide-react';

const LEGACY_LUCIDE_ICONS = icons as Record<string, LucideIcon>;
export const LEGACY_LUCIDE_ICON_NAMES = Object.keys(LEGACY_LUCIDE_ICONS)
  .filter((name) => {
    const value = encodeLucideIcon(name);
    return value !== null && validPageIcon(value);
  })
  .sort((a, b) => a.localeCompare(b));

// the image for an emoji, trying the spellings the image set uses for variation selectors and keycaps
export function emojiSrc(emoji: string): string | null {
  const points = [...emoji].map((char) => char.codePointAt(0)!.toString(16));
  const plain = points.filter((point) => point !== 'fe0f');
  const candidates = [
    points.join('-'),
    plain.join('-'),
    [...plain, 'fe0f'].join('-'),
    points.map((point) => point.padStart(4, '0')).join('-'),
  ];
  for (const name of candidates) if (EMOJI_FILES.has(name)) return `./emoji/${name}.webp`;
  return null;
}

// page icons and other emoji in the interface, drawn the same on every system
export function Emoji({ emoji, className }: { emoji: string; className?: string }) {
  useCustomEmoji();
  const legacy = parsePageIcon(emoji);
  if (legacy?.kind === 'lucide') {
    const Icon = LEGACY_LUCIDE_ICONS[legacy.name];
    return Icon ? (
      <Icon
        className={`page-glyph${className ? ` ${className}` : ''}`}
        size="1.2em"
        strokeWidth={1.75}
        style={legacy.color ? { color: legacy.color } : undefined}
        aria-hidden="true"
      />
    ) : (
      <span className={`page-glyph icon-unavailable${className ? ` ${className}` : ''}`} />
    );
  }
  if (legacy?.kind === 'file') return <LegacyFileIcon icon={legacy} className={className} />;
  if (emoji.startsWith(CUSTOM_PREFIX)) {
    const own = customEmoji(emoji.slice(CUSTOM_PREFIX.length));
    return own ? (
      <img
        className={`emoji-img custom-emoji-img${className ? ` ${className}` : ''}`}
        src={own.url}
        alt={`:${own.name}:`}
        draggable={false}
      />
    ) : (
      <span
        className={`emoji-text${className ? ` ${className}` : ''}`}
      >{`:${emoji.slice(CUSTOM_PREFIX.length)}:`}</span>
    );
  }
  const flat = parseFlatIcon(emoji);
  if (flat)
    return <FlatIcon name={flat.name} filled={flat.filled} color={flat.color} className={className} />;
  const src = emojiSrc(emoji);
  if (!src) return <span className={`emoji-text${className ? ` ${className}` : ''}`}>{emoji}</span>;
  return (
    <img
      className={`emoji-img${className ? ` ${className}` : ''}`}
      src={src}
      alt={emoji}
      draggable={false}
      loading="lazy"
      decoding="async"
    />
  );
}

function LegacyFileIcon({ icon, className }: { icon: Extract<PageIcon, { kind: 'file' }>; className?: string }) {
  const [asset, setAsset] = useState<{ id: string; url?: string; svg?: string } | null>(null);
  useEffect(() => {
    let live = true;
    const load = async () => {
      try {
        const session = getSession();
        const id = session.currentFileId(icon.id);
        const file = await session.getFile(id);
        if (!live) return;
        if (!file) {
          setAsset({ id: icon.id });
          return;
        }
        const isSvg = file.meta.type.toLowerCase() === 'image/svg+xml' || /\.svg$/i.test(file.meta.name);
        if (isSvg) {
          let source: string;
          try {
            source = new TextDecoder('utf-8', { fatal: true }).decode(file.data);
          } catch {
            setAsset({ id: icon.id });
            return;
          }
          const svg = sanitizeSvg(source, icon.color);
          setAsset(svg ? { id: icon.id, svg } : { id: icon.id });
          return;
        }
        if (!file.meta.type.toLowerCase().startsWith('image/')) {
          setAsset({ id: icon.id });
          return;
        }
        const url = await fileUrl(id, session);
        if (live) setAsset(url ? { id: icon.id, url } : { id: icon.id });
      } catch {
        if (live) setAsset({ id: icon.id });
      }
    };
    void load();
    return () => {
      live = false;
    };
  }, [icon.id, icon.color]);

  if (!asset || asset.id !== icon.id)
    return <span className={`page-glyph icon-loading${className ? ` ${className}` : ''}`} />;
  if (asset.svg)
    return (
      <span
        className={`page-glyph custom-svg-icon${className ? ` ${className}` : ''}`}
        style={icon.color ? { color: icon.color } : undefined}
        aria-hidden="true"
        dangerouslySetInnerHTML={{ __html: asset.svg }}
      />
    );
  if (asset.url)
    return (
      <img
        className={`page-glyph icon-image${className ? ` ${className}` : ''}`}
        src={asset.url}
        alt=""
        draggable={false}
        aria-hidden="true"
      />
    );
  return <span className={`page-glyph icon-unavailable${className ? ` ${className}` : ''}`} />;
}

export function mountEmojiGlyph(emoji: string, className: string) {
  const element = document.createElement('span');
  const root = createRoot(element);
  let current = '';
  const render = (next: string) => {
    if (next === current) return;
    current = next;
    flushSync(() => root.render(<Emoji emoji={next} className={className} />));
  };
  render(emoji);
  return {
    element,
    update: render,
    destroy: () => root.unmount(),
  };
}

// the same for code that builds dom by hand, such as editor node views
export function emojiElement(emoji: string): HTMLElement {
  const own = emoji.startsWith(CUSTOM_PREFIX) ? customEmoji(emoji.slice(CUSTOM_PREFIX.length)) : null;
  if (own) {
    const img = document.createElement('img');
    img.className = 'emoji-img custom-emoji-img';
    img.src = own.url;
    img.alt = `:${own.name}:`;
    img.draggable = false;
    return img;
  }
  const flat = parseFlatIcon(emoji);
  if (flat) {
    const span = document.createElement('span');
    span.className = 'flat-icon-holder';
    flushSync(() =>
      createRoot(span).render(<FlatIcon name={flat.name} filled={flat.filled} color={flat.color} />),
    );
    return span;
  }
  const src = emojiSrc(emoji);
  if (!src) {
    const span = document.createElement('span');
    span.className = 'emoji-text';
    span.textContent = emoji;
    return span;
  }
  const img = document.createElement('img');
  img.className = 'emoji-img';
  img.src = src;
  img.alt = emoji;
  img.draggable = false;
  return img;
}
