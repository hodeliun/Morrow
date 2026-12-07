// @vitest-environment happy-dom
import { Editor } from '@tiptap/core';
import { describe, expect, it } from 'vitest';
import type { DocNode } from '../core/model';
import { docToMarkdown } from '../core/markdown/serialize';
import { findUnrepresentablePageContent } from '../core/vault/compatibility';
import { readPageText } from '../core/vault/pageFile';
import { createExtensions } from '../app/editor/extensions';
import { MemoryVault } from './memoryVault';
import { WorkspaceSession } from './session';
import { VaultRepository } from './vaultRepository';

const NOTE_ID = 'seven-column-note';
const NOTE_PATH = 'Seven columns.md';

function columnLayout(count: number, widths?: string): string {
  const columns = Array.from({ length: count }, (_, index) => {
    const text =
      index === count - 1 && count === 7
        ? 'Seventh column ^seventh'
        : `Column ${index + 1} ^column-${index + 1}`;
    return `<div data-column>\n\n${text}\n\n</div>`;
  });
  const proportions = widths === undefined ? '' : ` data-widths="${widths}"`;
  return `<div data-columns${proportions}>\n${columns.join('\n')}\n</div>`;
}

function makeEditor(content: unknown): Editor {
  return new Editor({
    element: document.createElement('div'),
    extensions: createExtensions({
      onBlockMenu: () => {},
      resolvePage: () => null,
      resolveTarget: () => null,
      subscribe: () => () => {},
      openTag: () => {},
      createChild: () => null,
      openDate: () => {},
      pages: () => [],
      findPages: () => [],
      createPage: () => null,
      renderEmbed: () => {},
    } as never),
    content: content as never,
  });
}

function textEnd(editor: Editor, text: string): number {
  let result: number | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.text?.includes(text)) {
      result = pos + node.text.indexOf(text) + text.length;
      return false;
    }
    return true;
  });
  if (result === null) throw new Error(`Could not find text: ${text}`);
  return result;
}

function registryFor(path: string): string {
  return JSON.stringify({ version: 1, pages: { [path]: { id: NOTE_ID, order: 0 } } });
}

async function open(vault: MemoryVault): Promise<WorkspaceSession> {
  const result = await WorkspaceSession.open(new VaultRepository(vault, () => 'unexpected-new-id'), {
    delayMs: 0,
  });
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

type VaultOperations = Parameters<MemoryVault['apply']>[0];

class ObservedMemoryVault extends MemoryVault {
  readonly applyCalls: VaultOperations[] = [];

  override async apply(operations: VaultOperations) {
    this.applyCalls.push(operations);
    return super.apply(operations);
  }
}

describe('integrated column layouts', () => {
  it('saves and reopens seven columns with exact proportions, block IDs and seventh-column content', async () => {
    const widths = '14.1,14.1,14.1,14.1,14.1,14.7,14.8';
    const body = ['Before ^before', '', columnLayout(7, widths), '', 'After ^after', ''].join('\n');
    const source = `---\ntitle: Seven columns\ntags:\n  - fixture\ncustom:\n  keep: true\n---\n${body}`;
    expect(findUnrepresentablePageContent(source)).toBeNull();

    const vault = new ObservedMemoryVault({
      [NOTE_PATH]: source,
      '.morrow/workspace.json': registryFor(NOTE_PATH),
      '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
    });
    let session = await open(vault);
    let editor: Editor | null = null;
    try {
      expect(session.protectedReasons.has(NOTE_ID)).toBe(false);
      expect(vault.applyCalls).toHaveLength(0);
      editor = makeEditor(session.getState().docs[NOTE_ID]);
      editor.state.doc.check();
      const group = editor.state.doc.child(1);
      expect(group.type.name).toBe('columns');
      expect(group.childCount).toBe(7);
      expect(group.attrs.widths).toBe(widths);
      expect(group.child(6).textContent).toBe('Seventh column');

      editor.view.dispatch(editor.state.tr.insertText(' edited', textEnd(editor, 'Column 1')));
      editor.state.doc.check();
      const updated = session.execute({
        type: 'page.setDoc',
        id: NOTE_ID,
        doc: editor.getJSON() as DocNode,
        now: 2,
      });
      if (!updated.ok) throw new Error(updated.error);
      expect(await session.flush()).toBe(true);
      expect(vault.applyCalls.length).toBeGreaterThan(0);
    } finally {
      editor?.destroy();
      await session.close();
    }

    const saved = vault.text(NOTE_PATH)!;
    expect(saved).toContain(`data-widths="${widths}"`);
    expect(saved).toContain('Column 1 edited ^column-1');
    expect(saved).toContain('Seventh column ^seventh');
    expect(saved).toContain('Before ^before');
    expect(saved).toContain('After ^after');
    expect(readPageText(saved).extra.custom).toEqual({ keep: true });

    session = await open(vault);
    try {
      const reopened = session.getState().docs[NOTE_ID]!;
      const group = reopened.content?.find((node) => node.type === 'columns');
      expect(session.protectedReasons.has(NOTE_ID)).toBe(false);
      expect(group?.content).toHaveLength(7);
      expect(group?.attrs?.widths).toBe(widths);
      expect(group?.content?.[0]?.content?.[0]?.content?.[0]?.text).toBe('Column 1 edited');
      expect(group?.content?.[6]?.content?.[0]?.content?.[0]?.text).toBe('Seventh column');
      expect(group?.content?.[6]?.content?.[0]?.attrs?.blockId).toBe('seventh');
      expect(reopened.content?.[0]?.attrs?.blockId).toBe('before');
      expect(reopened.content?.at(-1)?.attrs?.blockId).toBe('after');
      expect(docToMarkdown(reopened)).toContain(`data-widths="${widths}"`);
    } finally {
      await session.close();
    }
  });

  it('keeps unsupported eight-column Markdown byte-for-byte protected', async () => {
    const source = `---\ntitle: Protected layout\ncustom: keep-me\n---\n${columnLayout(8)}\n`;
    const vault = new ObservedMemoryVault({
      [NOTE_PATH]: source,
      '.morrow/workspace.json': registryFor(NOTE_PATH),
      '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
    });
    const session = await open(vault);
    try {
      expect(session.protectedReasons.has(NOTE_ID)).toBe(true);
      expect(session.getState().docs[NOTE_ID]).toEqual({
        type: 'doc',
        content: [{ type: 'rawBlock', attrs: { text: source } }],
      });
      expect(vault.applyCalls).toHaveLength(0);
      expect(vault.text(NOTE_PATH)).toBe(source);
    } finally {
      await session.close();
    }
    expect(vault.applyCalls).toHaveLength(0);
    expect(vault.text(NOTE_PATH)).toBe(source);
  });
});
