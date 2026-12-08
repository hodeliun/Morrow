// @vitest-environment happy-dom
import { Editor } from '@tiptap/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { DocNode } from '../../core/model';
import { markdownToDoc } from '../../core/markdown/parse';
import { docToMarkdown } from '../../core/markdown/serialize';
import { createToggleBoundary, matchesToggleBoundaryBlocks } from './toggleBoundary';
import { turnInto } from './EditorMenus';
import { createExtensions } from './extensions';

const source = `<details open>
<summary data-block-background="#1A2B3C"><h3>Plan **bold**</h3></summary>

| Step | Status |
| --- | --- |
| Draft | Ready |
| Ship | Done |

Keep this anchor ^nested-table-anchor

</details>
`;

const json = (target: Editor) => target.getJSON() as DocNode;
let editor: Editor | null = null;

function make(content: DocNode): Editor {
  editor = new Editor({
    element: document.createElement('div'),
    extensions: createExtensions({
      onBlockMenu: () => {},
      resolvePage: () => null,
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
  return editor;
}

afterEach(() => {
  editor?.destroy();
  editor = null;
});

describe('colored toggle titles with nested Markdown tables', () => {
  it('renders the HEX heading, toggles its table, and saves and reopens the table and block ID', () => {
    const target = make(markdownToDoc(source.replace('<details open>', '<details>')));
    const initial = json(target);
    const summary = target.view.dom.querySelector<HTMLElement>('.toggle summary');
    const button = target.view.dom.querySelector<HTMLButtonElement>('.toggle > button');
    const body = target.view.dom.querySelector<HTMLElement>('[data-type="detailsContent"]');

    expect(summary?.getAttribute('data-block-background')).toBe('#1a2b3c');
    expect(summary?.getAttribute('data-level')).toBe('3');
    expect(summary?.classList.contains('block-bg-custom')).toBe(true);
    expect(summary?.style.getPropertyValue('--block-bg')).toBe('#1a2b3c');
    expect(body?.querySelectorAll('table tr')).toHaveLength(3);
    expect(initial.content?.[0]?.content?.[1]?.content?.[1]?.attrs?.blockId).toBe('nested-table-anchor');
    expect(button?.getAttribute('aria-label')).toBe('Expand details content');
    expect(body?.hasAttribute('hidden')).toBe(true);

    button?.click();
    expect((json(target).content?.[0]?.attrs as Record<string, unknown>)?.open).toBe(true);
    expect(button?.getAttribute('aria-label')).toBe('Collapse details content');
    expect(body?.hasAttribute('hidden')).toBe(false);

    button?.click();
    expect((json(target).content?.[0]?.attrs as Record<string, unknown>)?.open).toBe(false);
    expect(body?.hasAttribute('hidden')).toBe(true);
    button?.click();
    expect((json(target).content?.[0]?.attrs as Record<string, unknown>)?.open).toBe(true);
    expect(body?.hasAttribute('hidden')).toBe(false);

    const reopened = markdownToDoc(docToMarkdown(json(target)));
    expect(reopened.content?.[0]).toMatchObject({
      type: 'details',
      attrs: { open: true },
      content: [
        { type: 'detailsSummary', attrs: { level: 3, backgroundColor: '#1a2b3c' } },
        {
          type: 'detailsContent',
          content: [{ type: 'table' }, { type: 'paragraph', attrs: { blockId: 'nested-table-anchor' } }],
        },
      ],
    });
    expect(initial.content?.[0]?.content?.[1]?.content?.map((node) => node.type)).toEqual([
      'table',
      'paragraph',
    ]);
  });

  it('unwraps and retoggles the legacy HEX title without losing its color, table, or block ID', () => {
    const target = make(markdownToDoc(source));
    const initial = json(target);

    turnInto(target, 0, { kind: 'heading', level: 3 });

    expect(json(target).content?.map((node) => node.type)).toEqual(['heading', 'table', 'paragraph']);
    expect(json(target).content?.[0]?.attrs).toMatchObject({ level: 3, backgroundColor: '#1a2b3c' });
    expect(target.view.dom.querySelector('h3')?.classList.contains('block-bg-custom')).toBe(true);
    expect(target.view.dom.querySelector('h3')?.style.getPropertyValue('--block-bg')).toBe('#1a2b3c');
    expect(json(target).content?.[2]?.attrs?.blockId).toBe('nested-table-anchor');

    const unwrapped = docToMarkdown(json(target));
    expect(unwrapped).toMatch(
      /<!-- morrow:block-background:#1a2b3c -->\n<!-- morrow:toggle-boundary:v1:open:2:[\da-f]{16} -->\n### Plan \*\*bold\*\*/,
    );
    const reopenedHeading = markdownToDoc(unwrapped);
    expect(reopenedHeading.content?.[0]).toMatchObject({
      type: 'heading',
      attrs: { level: 3, backgroundColor: '#1a2b3c' },
    });
    expect(reopenedHeading.content?.[2]?.attrs?.blockId).toBe('nested-table-anchor');

    const unwrappedState = json(target);
    expect(target.commands.undo()).toBe(true);
    expect(json(target)).toEqual(initial);
    expect(target.commands.redo()).toBe(true);
    expect(json(target)).toEqual(unwrappedState);

    turnInto(target, 0, { kind: 'toggle', level: 3 });

    expect(json(target).content?.map((node) => node.type)).toEqual(['details']);
    expect(json(target).content?.[0]?.content?.[0]?.attrs).toMatchObject({
      level: 3,
      backgroundColor: '#1a2b3c',
    });
    expect(json(target).content?.[0]?.content?.[1]?.content?.map((node) => node.type)).toEqual([
      'table',
      'paragraph',
    ]);
    expect(json(target).content?.[0]?.content?.[1]?.content?.[1]?.attrs?.blockId).toBe('nested-table-anchor');
    const retoggled = markdownToDoc(docToMarkdown(json(target)));
    expect(retoggled.content?.[0]?.content?.[0]?.attrs).toMatchObject({
      level: 3,
      backgroundColor: '#1a2b3c',
    });
    expect(retoggled.content?.[0]?.content?.[1]?.content?.[1]?.attrs?.blockId).toBe('nested-table-anchor');
  });

  it('converts an uncolored toggle to a heading and back without losing its nested table or block ID', () => {
    const nativeToggle = source.replace(' data-block-background="#1A2B3C"', '');
    const target = make(markdownToDoc(nativeToggle));

    turnInto(target, 0, { kind: 'heading', level: 3 });
    expect(json(target).content?.map((node) => node.type)).toEqual(['heading', 'table', 'paragraph']);
    expect(json(target).content?.[2]?.attrs?.blockId).toBe('nested-table-anchor');
    const unwrapped = markdownToDoc(docToMarkdown(json(target)));
    expect(unwrapped.content?.map((node) => node.type)).toEqual(['heading', 'table', 'paragraph']);
    expect(unwrapped.content?.[0]).toMatchObject({ type: 'heading', attrs: { level: 3 } });
    expect(unwrapped.content?.[2]?.attrs?.blockId).toBe('nested-table-anchor');

    turnInto(target, 0, { kind: 'toggle', level: 3 });
    const result = json(target);
    expect(result.content?.map((node) => node.type)).toEqual(['details']);
    expect(result.content?.[0]?.content?.[1]?.content?.map((node) => node.type)).toEqual([
      'table',
      'paragraph',
    ]);
    expect(result.content?.[0]?.content?.[1]?.content?.[1]?.attrs?.blockId).toBe('nested-table-anchor');
    const retoggled = markdownToDoc(docToMarkdown(result));
    expect(retoggled.content?.map((node) => node.type)).toEqual(['details']);
    expect(retoggled.content?.[0]?.content?.[1]?.content?.map((node) => node.type)).toEqual([
      'table',
      'paragraph',
    ]);
    expect(retoggled.content?.[0]?.content?.[1]?.content?.[1]?.attrs?.blockId).toBe('nested-table-anchor');
  });

  it.each([true, false])('restores the original toggle bounds and open state after save and reopen (open=%s)', (open) => {
    const sourceWithOutsideSibling = `<details${open ? ' open' : ''}>\r
<summary data-block-background="#C8EAF4" data-morrow-summary-format="markdown"><h2>Legacy **Folded**</h2></summary>\r
\r
| Item | Quantity |\r
| :--- | ---: |\r
| Alpha | 3 |\r
\r
Inside paragraph ^inside-id\r
\r
### Child section\r
\r
Child content ^child-id\r
\r
</details>\r
\r
Outside the section. ^outside-id\r
`;
    const target = make(markdownToDoc(sourceWithOutsideSibling));
    turnInto(target, 0, { kind: 'heading', level: 2 });

    const unwrapped = docToMarkdown(json(target));
    expect(json(target).content?.map((node) => node.type)).toEqual([
      'heading',
      'table',
      'paragraph',
      'heading',
      'paragraph',
      'paragraph',
    ]);
    expect(unwrapped).toContain(`<!-- morrow:toggle-boundary:v1:${open ? 'open' : 'closed'}:4:`);
    const reopenedHeading = markdownToDoc(unwrapped);
    expect(reopenedHeading.content?.[0]?.attrs).toMatchObject({
      toggleBoundary: { open, blockCount: 4 },
      backgroundColor: '#c8eaf4',
    });
    expect(reopenedHeading.content?.map((node) => node.type)).toEqual([
      'heading',
      'table',
      'paragraph',
      'heading',
      'paragraph',
      'paragraph',
    ]);
    expect(reopenedHeading.content?.[2]?.attrs?.blockId).toBe('inside-id');
    expect(reopenedHeading.content?.[4]?.attrs?.blockId).toBe('child-id');
    expect(reopenedHeading.content?.[5]?.attrs?.blockId).toBe('outside-id');
    reopenedHeading.content![5]!.content = [{ type: 'text', text: 'Outside edited.' }];

    target.destroy();
    editor = null;
    const reopenedEditor = make(reopenedHeading);
    turnInto(reopenedEditor, 0, { kind: 'toggle', level: 2 });
    const retoggled = json(reopenedEditor);
    expect(retoggled.content?.map((node) => node.type)).toEqual(['details', 'paragraph']);
    expect(retoggled.content?.[0]).toMatchObject({
      type: 'details',
      attrs: { open },
      content: [
        { type: 'detailsSummary', attrs: { level: 2, backgroundColor: '#c8eaf4' } },
        { type: 'detailsContent', content: [{ type: 'table' }, { type: 'paragraph' }, { type: 'heading' }, { type: 'paragraph' }] },
      ],
    });
    expect(retoggled.content?.[0]?.content?.[1]?.content?.[1]?.attrs?.blockId).toBe('inside-id');
    expect(retoggled.content?.[0]?.content?.[1]?.content?.[3]?.attrs?.blockId).toBe('child-id');
    expect(retoggled.content?.[1]?.attrs?.blockId).toBe('outside-id');
    expect(retoggled.content?.[1]?.content?.[0]?.text).toBe('Outside edited.');

    const reopenedToggle = markdownToDoc(docToMarkdown(retoggled));
    expect(reopenedToggle.content?.[0]).toMatchObject({ type: 'details', attrs: { open } });
    expect(reopenedToggle.content?.[1]?.attrs?.blockId).toBe('outside-id');
  });

  it('refuses rewrap when the original bounded body changed and would no longer match its fingerprint', () => {
    const target = make(markdownToDoc(source));
    turnInto(target, 0, { kind: 'heading', level: 3 });
    const changed = json(target);
    changed.content![2]!.content = [{ type: 'text', text: 'Edited body.' }];
    target.commands.setContent(changed as never);
    const before = json(target);

    turnInto(target, 0, { kind: 'toggle', level: 3 });

    expect(json(target)).toEqual(before);
    expect(json(target).content?.[0]?.type).toBe('heading');
  });

  it('refuses to create toggle boundary metadata for block types without a Markdown codec', () => {
    expect(createToggleBoundary(true, [{ type: 'futureBlock' }])).toBeNull();
  });

  it('fingerprints resolved link identity, aliases, and anchors independently of renamed targets', () => {
    const linked = (id: string, target: string, label: string, anchor: string): DocNode[] => [
      {
        type: 'paragraph',
        content: [
          {
            type: 'pageLink',
            attrs: { id, target, label, alias: 'Same alias', anchor },
          },
        ],
      },
    ];
    const boundary = createToggleBoundary(true, linked('page-a', 'Other', 'Other', 'section'));

    expect(boundary).not.toBeNull();
    expect(
      matchesToggleBoundaryBlocks(boundary, linked('page-a', 'Renamed', 'Renamed', 'section')),
    ).toBe(true);
    expect(
      matchesToggleBoundaryBlocks(boundary, linked('page-b', 'Renamed', 'Renamed', 'section')),
    ).toBe(false);
    expect(
      matchesToggleBoundaryBlocks(boundary, linked('page-a', 'Renamed', 'Renamed', 'other-section')),
    ).toBe(false);

    const markdownLinked = (id: string, href: string): DocNode[] => [
      {
        type: 'paragraph',
        content: [
          {
            type: 'pageLink',
            attrs: {
              id,
              label: 'Same alias',
              alias: 'Same alias',
              anchor: 'section',
              markdownHref: href,
            },
          },
        ],
      },
    ];
    const markdownBoundary = createToggleBoundary(
      true,
      markdownLinked('page-a', 'Other.md#section'),
    );
    expect(markdownBoundary).not.toBeNull();
    expect(
      matchesToggleBoundaryBlocks(markdownBoundary, markdownLinked('page-a', 'Renamed.md#section')),
    ).toBe(true);
    expect(
      matchesToggleBoundaryBlocks(markdownBoundary, markdownLinked('page-b', 'Renamed.md#section')),
    ).toBe(false);
  });

  it.each([true, false])('round-trips a native empty H2 toggle and its open state (open=%s)', (open) => {
    const source = `<details${open ? ' open' : ''}>\r\n<summary><h2>Empty section</h2></summary>\r\n\r\n</details>\r\n`;
    const target = make(markdownToDoc(source));
    expect(() => target.view.state.doc.check()).not.toThrow();
    turnInto(target, 0, { kind: 'heading', level: 2 });
    expect(() => target.view.state.doc.check()).not.toThrow();

    const unwrapped = json(target);
    expect(unwrapped.content?.map((node) => node.type)).toEqual(['heading']);
    expect(unwrapped.content?.[0]?.attrs?.toggleBoundary).toMatchObject({ open, blockCount: 0 });
    const saved = docToMarkdown(unwrapped);
    expect(saved).toContain(`morrow:toggle-boundary:v1:${open ? 'open' : 'closed'}:0:`);
    const reopened = markdownToDoc(saved);
    expect(reopened.content?.[0]?.attrs?.toggleBoundary).toMatchObject({ open, blockCount: 0 });

    target.destroy();
    editor = null;
    const reopenedEditor = make(reopened);
    turnInto(reopenedEditor, 0, { kind: 'toggle', level: 2 });
    expect(() => reopenedEditor.view.state.doc.check()).not.toThrow();
    expect(json(reopenedEditor).content?.[0]).toMatchObject({
      type: 'details',
      attrs: { open },
      content: [
        { type: 'detailsSummary', attrs: { level: 2 } },
        { type: 'detailsContent', content: [{ type: 'paragraph' }] },
      ],
    });
    const savedToggle = docToMarkdown(json(reopenedEditor));
    reopenedEditor.destroy();
    editor = null;
    const savedAndReopenedEditor = make(markdownToDoc(savedToggle));
    expect(() => savedAndReopenedEditor.view.state.doc.check()).not.toThrow();
    expect(markdownToDoc(docToMarkdown(json(savedAndReopenedEditor))).content?.[0]).toMatchObject({
      type: 'details',
      attrs: { open },
    });
  });
});
