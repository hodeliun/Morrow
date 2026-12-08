import { COLORS, validEditorColor } from '../model';
import type { EditorColorValue } from '../model';
import { parseBlockBackgroundMarker } from './blockBackground';

export interface EmptyPlaceholderToken {
  type: string;
  content: string;
}

export interface EmptyPlaceholderMetadata {
  paragraphBackground: EditorColorValue | null;
  paragraphBackgroundIndex: number | null;
  officialBackground: EditorColorValue | null;
  officialBackgroundIndex: number | null;
  align: 'left' | 'right' | 'center' | 'justify' | null;
  alignIndex: number | null;
  embedTitle: false | null;
  embedTitleIndex: number | null;
  commentIndexes: number[];
}

export interface EmptyPlaceholderShape {
  breakCount: number;
  taskPrefix: boolean;
}

/** Finds inline content that is structurally empty apart from breaks and metadata. */
export function inspectEmptyPlaceholderShape(
  tokens: readonly EmptyPlaceholderToken[],
  options: { allowTaskPrefix?: boolean } = {},
): EmptyPlaceholderShape | null {
  let breakCount = 0;
  let taskPrefix = false;

  for (const token of tokens) {
    if (token.type === 'text') {
      if (!token.content.trim()) continue;
      let text = token.content;
      if (options.allowTaskPrefix && !taskPrefix) {
        const prefix = /^\[([ \u00a0xX]?)\](?:\s+|$)/.exec(text);
        if (prefix) {
          taskPrefix = true;
          text = text.slice(prefix[0].length);
        }
      }
      if (!text.trim() || /^\s*(?:\^\S+\s*)+$/.test(text)) continue;
      return null;
    }
    if (token.type === 'hardbreak') {
      breakCount++;
      continue;
    }
    if (token.type !== 'html_inline') return null;
    const value = token.content.trim();
    if (/^<br\s*\/?>$/i.test(value)) {
      breakCount++;
      continue;
    }
    if (value.startsWith('<!--')) continue;
    return null;
  }

  return { breakCount, taskPrefix };
}

/** Recognizes the reversible inline metadata suffix used by an empty `<br>` paragraph. */
export function parseEmptyPlaceholderInline(
  tokens: readonly EmptyPlaceholderToken[],
  options: { allowOfficialBackground?: boolean } = {},
): EmptyPlaceholderMetadata | null {
  let breakCount = 0;
  let blockIdCount = 0;
  let sawMetadata = false;
  let paragraphBackground: EditorColorValue | null = null;
  let paragraphBackgroundIndex: number | null = null;
  let officialBackground: EditorColorValue | null = null;
  let officialBackgroundIndex: number | null = null;
  let align: EmptyPlaceholderMetadata['align'] = null;
  let alignIndex: number | null = null;
  let embedTitle: false | null = null;
  let embedTitleIndex: number | null = null;
  const commentIndexes: number[] = [];

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token.type === 'text') {
      if (!token.content.trim()) continue;
      if (!sawMetadata && /^\s+\^[A-Za-z0-9-]{1,64}\s*$/.test(token.content) && ++blockIdCount === 1) continue;
      return null;
    }
    if (token.type === 'hardbreak') {
      if (sawMetadata || ++breakCount > 1) return null;
      continue;
    }
    if (token.type !== 'html_inline') return null;
    const value = token.content.trim();
    if (/^<br\s*\/?>$/i.test(value)) {
      if (sawMetadata || ++breakCount > 1) return null;
      continue;
    }

    const blockBackground = parseBlockBackgroundMarker(value);
    if (blockBackground) {
      if (paragraphBackgroundIndex !== null) return null;
      sawMetadata = true;
      paragraphBackground = blockBackground;
      paragraphBackgroundIndex = index;
      commentIndexes.push(index);
      continue;
    }

    const named = /^<!--[ \t\r\n]*background:\s*([a-z]+)\s*-->$/.exec(value)?.[1];
    const hex = /^<!--[ \t\r\n]*background:\s*(#[\da-f]{6})\s*-->$/i.exec(value)?.[1];
    const paletteColor = (COLORS as readonly EditorColorValue[]).find((candidate) => candidate === named) ?? null;
    const color = paletteColor ?? validEditorColor(hex);
    if (color) {
      if (options.allowOfficialBackground === false || officialBackgroundIndex !== null) return null;
      sawMetadata = true;
      officialBackground = color;
      officialBackgroundIndex = index;
      commentIndexes.push(index);
      continue;
    }

    const alignment = /^<!--[ \t\r\n]*align:\s*(left|right|center|justify)\s*-->$/.exec(value)?.[1] as
      | EmptyPlaceholderMetadata['align']
      | undefined;
    if (alignment) {
      if (alignIndex !== null) return null;
      sawMetadata = true;
      align = alignment;
      alignIndex = index;
      commentIndexes.push(index);
      continue;
    }

    if (value === '<!-- embed: no title -->') {
      if (embedTitleIndex !== null) return null;
      sawMetadata = true;
      embedTitle = false;
      embedTitleIndex = index;
      commentIndexes.push(index);
      continue;
    }
    return null;
  }

  if (breakCount !== 1) return null;
  return {
    paragraphBackground,
    paragraphBackgroundIndex,
    officialBackground,
    officialBackgroundIndex,
    align,
    alignIndex,
    embedTitle,
    embedTitleIndex,
    commentIndexes,
  };
}
