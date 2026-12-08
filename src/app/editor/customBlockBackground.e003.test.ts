// @vitest-environment happy-dom
import { Editor } from '@tiptap/core';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { DocNode } from '../../core/model';
import { docToMarkdown } from '../../core/markdown/serialize';
import { MemoryVault } from '../../storage/memoryVault';
import type { VaultOp, VaultOpResult } from '../../core/vault/plan';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { t } from '../i18n';
import { EditorContent } from '@tiptap/react';
import { FormattingMenu } from './EditorMenus';
import { createExtensions } from './extensions';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock('./bases', async (original) => ({
  ...(await original<Record<string, unknown>>() as Record<string, unknown>),
  onPagesChange: () => () => {},
}));

const editorDependencies = () =>
  ({
    onBlockMenu: () => {},
    resolvePage: () => null,
    openTag: () => {},
    createChild: () => null,
    openDate: () => {},
    pages: () => [],
    findPages: () => [],
    createPage: () => null,
    renderEmbed: () => {},
  }) as never;

class ObservedMemoryVault extends MemoryVault {
  readonly applyCalls: VaultOp[][] = [];

  override async apply(ops: VaultOp[]): Promise<VaultOpResult[]> {
    this.applyCalls.push(ops);
    return super.apply(ops);
  }
}

let mountedEditor: Editor | null = null;
let mountedRoot: ReturnType<typeof createRoot> | null = null;
let mountedHost: HTMLElement | null = null;

function makeEditor(content: unknown): Editor {
  mountedEditor = new Editor({
    extensions: createExtensions(editorDependencies()),
    content: content as never,
  });
  return mountedEditor;
}

afterEach(async () => {
  if (mountedRoot) await act(async () => mountedRoot?.unmount());
  mountedRoot = null;
  mountedHost?.remove();
  mountedHost = null;
  mountedEditor?.destroy();
  mountedEditor = null;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function pageIds(files: Record<string, string>): Record<string, { id: string; created: number; order: number }> {
  return Object.fromEntries(
    Object.keys(files).map((path, index) => [path, { id: `custom-bg-${index + 1}`, created: index + 1, order: index }]),
  );
}

function findBackground(node: DocNode, types: string[]): string | undefined {
  if (types.includes(node.type) && typeof node.attrs?.backgroundColor === 'string')
    return node.attrs.backgroundColor;
  for (const child of node.content ?? []) {
    const found = findBackground(child, types);
    if (found) return found;
  }
  return undefined;
}

function replaceColoredParagraphWithBreaks(node: DocNode): DocNode {
  if (node.type === 'paragraph' && (node.content ?? []).some((child) => child.type === 'text' && child.text === 'Colored')) {
    return { ...node, content: [{ type: 'hardBreak' }, { type: 'hardBreak' }] };
  }
  return node.content ? { ...node, content: node.content.map(replaceColoredParagraphWithBreaks) } : node;
}

it('gates repeated-break blocks in the real FormattingMenu and still applies HEX to a representable paragraph', async () => {
  const editor = makeEditor({
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'hardBreak' }, { type: 'hardBreak' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Neighbor' }] },
    ],
  });
  mountedHost = document.createElement('div');
  document.body.append(mountedHost);
  mountedRoot = createRoot(mountedHost);

  const rect = new DOMRect(10, 10, 100, 24);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect);
  vi.spyOn(Range.prototype, 'getBoundingClientRect').mockReturnValue(rect);
  vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([rect] as unknown as DOMRectList);

  await act(async () => {
    mountedRoot!.render(
      createElement(
        'div',
        null,
        createElement(EditorContent, { editor }),
        createElement(FormattingMenu, { editor }),
      ),
    );
  });

  await act(async () => {
    editor.commands.setTextSelection({ from: 1, to: 3 });
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  await act(async () => {
    editor.view.dom.dispatchEvent(new Event('morrow:colour'));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  const blockGroup = [...document.querySelectorAll<HTMLElement>('[role="group"]')].find(
    (group) => group.getAttribute('aria-label') === t('editor.colour'),
  );
  if (!blockGroup)
    throw new Error('The real FormattingMenu did not render its block color group.');
  expect(blockGroup.querySelector<HTMLInputElement>('input[type="color"]')?.disabled).toBe(true);
  expect(editor.getJSON().content?.[0]?.attrs?.backgroundColor).toBeFalsy();
  expect(() => docToMarkdown(editor.getJSON() as DocNode)).not.toThrow();

  await act(async () => {
    editor.commands.setContent({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Colored' }] }],
    });
    editor.commands.setTextSelection({ from: 1, to: 8 });
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  await act(async () => {
    editor.view.dom.dispatchEvent(new Event('morrow:colour'));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  const activeBlockGroup = [...document.querySelectorAll<HTMLElement>('[role="group"]')].find(
    (group) => group.getAttribute('aria-label') === t('editor.colour'),
  )!;
  const hexInput = activeBlockGroup.querySelector<HTMLInputElement>('input[type="text"]')!;
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (!valueSetter) throw new Error('The DOM input value setter is unavailable.');
  await act(async () => {
    valueSetter.call(hexInput, '#123456');
    hexInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(editor.getJSON().content?.[0]?.attrs?.backgroundColor).toBe('#123456');
  expect(docToMarkdown(editor.getJSON() as DocNode)).toContain('morrow:block-background:#123456');
});

it('refuses an unrepresentable empty paragraph under a colored list item without writing or damaging the source', async () => {
  const originals = {
    'Bullet.md': '- Colored <!-- background: #123456 -->\n- Keep\n',
    'Ordered.md': '1. Colored <!-- background: #123456 -->\n2. Keep\n',
    'Task.md': '- [ ] Colored <!-- background: #123456 -->\n- [x] Keep\n',
  };
  const ids = pageIds(originals);
  const vault = new ObservedMemoryVault({
    ...originals,
    '.morrow/workspace.json': JSON.stringify({ version: 1, pages: ids }, null, 1),
    '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }, null, 1),
  });
  const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated-custom-bg'), {
    delayMs: 0,
  });
  if (!opened.ok) throw new Error(opened.error);
  let session = opened.value;
  try {
    expect(await session.flush()).toBe(true);

    for (const [path, source] of Object.entries(originals)) {
      const id = ids[path]!.id;
      expect(session.unreadable.has(id)).toBe(false);
      const originalDoc = session.getState().docs[id]!;
      expect(findBackground(originalDoc, ['listItem', 'taskItem'])).toBe('#123456');
      const writesBeforeAttempt = vault.applyCalls.length;

      const changed = replaceColoredParagraphWithBreaks(originalDoc);
      expect(findBackground(changed, ['listItem', 'taskItem'])).toBe('#123456');
      expect(findBackground(changed, ['paragraph'])).toBeUndefined();
      expect(() => docToMarkdown(changed)).toThrow(/List backgrounds/);
      expect(
        session.execute({ type: 'page.setDoc', id, doc: changed, now: 100 + writesBeforeAttempt }).ok,
      ).toBe(true);

      expect(await session.flush()).toBe(false);
      expect(vault.applyCalls).toHaveLength(writesBeforeAttempt);
      expect(vault.text(path)).toBe(source);

      expect(session.execute({ type: 'page.setDoc', id, doc: originalDoc, now: 200 + writesBeforeAttempt }).ok).toBe(
        true,
      );
      expect(await session.flush()).toBe(true);
    }

    await session.close();
    const reopened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated-custom-bg-2'), {
      delayMs: 0,
    });
    if (!reopened.ok) throw new Error(reopened.error);
    session = reopened.value;
    for (const [path, source] of Object.entries(originals)) {
      const id = ids[path]!.id;
      expect(vault.text(path)).toBe(source);
      expect(session.unreadable.has(id)).toBe(false);
      expect(findBackground(session.getState().docs[id]!, ['listItem', 'taskItem'])).toBe('#123456');
      const textNodes: string[] = [];
      const collectText = (node: DocNode) => {
        if (node.type === 'text' && typeof node.text === 'string') textNodes.push(node.text);
        node.content?.forEach(collectText);
      };
      collectText(session.getState().docs[id]!);
      expect(textNodes).toContain('Colored');
    }
  } finally {
    if (!session.isClosed) await session.close();
  }
});
