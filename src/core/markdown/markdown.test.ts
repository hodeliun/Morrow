import { describe, expect, it } from 'vitest';
import { anchorSlice } from '../anchors';
import type { DocNode, PageId, WorkspaceState } from '../model';
import { loadVault, makeResolver, resolveMarkdownPageLink } from '../vault/load';
import type { Resolver, VaultScan } from '../vault/load';
import type { Placement } from '../vault/layout';
import { scanMarkdownDestination } from './markdownLinkDestination';
import { markdownHrefPath, markdownToDoc, markdownToPage } from './parse';
import { docToMarkdown } from './serialize';
import { encodeLucideIcon } from '../icons';
import { toggleBoundaryContentHash } from './toggleBoundary';

const text = (value: string, marks?: string[]): DocNode =>
  marks
    ? { type: 'text', text: value, marks: marks.map((type) => ({ type })) }
    : { type: 'text', text: value };
const p = (...content: DocNode[]): DocNode => ({ type: 'paragraph', content });

function resolverForFiles(files: Array<{ id: PageId; path: string | null }>): Resolver {
  const pages = Object.fromEntries(
    files.map(({ id, path }) => [
      id,
      {
        id,
        title:
          path
            ?.split('/')
            .pop()
            ?.replace(/\.(md|canvas)$/i, '') ?? id,
        trashedAt: null,
      },
    ]),
  );
  const layout = new Map<PageId, Placement>(
    files.map(({ id, path }) => [id, { file: path, folder: path?.replace(/\.(md|canvas)$/i, '') ?? id }]),
  );
  return makeResolver({ pages } as unknown as WorkspaceState, layout, new Map());
}

// a realistic note touching every supported block
const NOTE = `## Weekly review

Shipped the **sidebar** rewrite, fixed *two* bugs and wrote \`docs\`. See [the plan](https://example.org/plan).

Also <u>underlined</u> and ~~struck~~ text.

- Groceries
  - oat milk
  - bread
- Post office

1. Draft
2. Edit
3. Publish

- [x] Book train tickets
- [ ] Call the landlord

> Simplicity is prerequisite for reliability.

\`\`\`ts
const answer = 42;
\`\`\`

---

| Book | Author |
| --- | --- |
| Middlemarch | George Eliot |
| Piranesi | Susanna Clarke |
`;

describe('markdown import', () => {
  const doc = markdownToDoc(NOTE);
  const types = doc.content!.map((node) => node.type);

  it('maps every supported block', () => {
    expect(types).toEqual([
      'heading',
      'paragraph',
      'paragraph',
      'bulletList',
      'orderedList',
      'taskList',
      'blockquote',
      'codeBlock',
      'horizontalRule',
      'table',
    ]);
  });

  it('keeps inline formatting', () => {
    const marks = doc.content![1]!.content!.flatMap((node) => (node.marks ?? []).map((mark) => mark.type));
    expect(marks).toEqual(expect.arrayContaining(['bold', 'italic', 'code', 'link']));
    const second = doc.content![2]!.content!.flatMap((node) => (node.marks ?? []).map((mark) => mark.type));
    expect(second).toEqual(['underline', 'strike']);
  });

  it('reads checklists, nesting and code languages', () => {
    const tasks = doc.content![5]!.content!;
    expect(tasks.map((item) => item.attrs?.checked)).toEqual([true, false]);
    expect(tasks[0]!.content![0]!.content![0]!.text).toBe('Book train tickets');
    expect(doc.content![3]!.content![0]!.content![1]!.type).toBe('bulletList');
    expect(doc.content![7]!.attrs?.language).toBe('ts');
  });

  it('keeps a toggle heading through a save and load', () => {
    const doc: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'details',
          attrs: { open: false },
          content: [
            { type: 'detailsSummary', attrs: { level: 2 }, content: [text('Section')] },
            { type: 'detailsContent', content: [p(text('Inside'))] },
          ],
        },
      ],
    };
    const markdown = docToMarkdown(doc);
    expect(markdown).toContain('<summary><h2>Section</h2></summary>');
    const summary = markdownToDoc(markdown).content![0]!.content![0]!;
    expect(summary).toEqual({ type: 'detailsSummary', attrs: { level: 2 }, content: [text('Section')] });
  });

  it('keeps a colored toggle heading and nested Markdown table through save and reopen', () => {
    const source = `<details open>
<summary data-block-background="#1A2B3C"><h3>Plan **bold**</h3></summary>

| Step | Status |
| --- | --- |
| Draft | Ready |
| Ship | Done |

Keep this anchor ^nested-table-anchor

</details>
`;
    const parsed = markdownToDoc(source);
    const toggle = parsed.content![0]!;
    const summary = toggle.content![0]!;
    const body = toggle.content![1]!;
    expect(toggle).toMatchObject({ type: 'details', attrs: { open: true } });
    expect(summary).toMatchObject({
      type: 'detailsSummary',
      attrs: { level: 3, backgroundColor: '#1a2b3c' },
      content: [text('Plan '), text('bold', ['bold'])],
    });
    expect(body.content?.map((node) => node.type)).toEqual(['table', 'paragraph']);
    expect(body.content?.[0]?.content).toHaveLength(3);
    expect(body.content?.[1]?.attrs?.blockId).toBe('nested-table-anchor');

    const saved = docToMarkdown(parsed);
    expect(saved).toContain('<summary data-block-background="#1a2b3c"><h3>Plan **bold**</h3></summary>');
    expect(saved).toContain('| Draft | Ready |');
    expect(saved).toContain('Keep this anchor ^nested-table-anchor');
    expect(markdownToDoc(saved)).toEqual(parsed);
  });

  it('round-trips toggle restoration boundaries together with a heading HEX marker', () => {
    const body: DocNode = {
      type: 'doc',
      content: [
        p(text('Body')),
        { type: 'heading', attrs: { level: 3 }, content: [text('Child')] },
      ],
    };
    const boundary = {
      open: false,
      blockCount: 2,
      contentHash: toggleBoundaryContentHash(docToMarkdown(body)),
    };
    const markdown = docToMarkdown({
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { level: 2, backgroundColor: '#c8eaf4', toggleBoundary: boundary },
          content: [text('Folded')],
        },
        ...(body.content ?? []),
        p(text('Outside')),
      ],
    });

    expect(markdown).toContain(
      `<!-- morrow:block-background:#c8eaf4 -->\n<!-- morrow:toggle-boundary:v1:closed:2:${boundary.contentHash} -->\n## Folded`,
    );
    const reopened = markdownToDoc(markdown);
    expect(reopened.content?.[0]).toMatchObject({
      type: 'heading',
      attrs: { level: 2, backgroundColor: '#c8eaf4', toggleBoundary: boundary },
    });
    expect(docToMarkdown(reopened)).toBe(markdown);
  });

  it('refuses to serialize invalid toggle restoration metadata', () => {
    expect(() =>
      docToMarkdown({
        type: 'doc',
        content: [
          {
            type: 'heading',
            attrs: { level: 2, toggleBoundary: { open: true, blockCount: -1, contentHash: 'invalid' } },
            content: [text('Folded')],
          },
        ],
      }),
    ).toThrow(/toggle restoration boundaries/i);
  });

  it('round-trips the published styled Markdown summary wire with a resolved wiki link', () => {
    const source = `<details open>
<summary data-block-background="#C8EAF4" data-morrow-summary-format="markdown"><h2>Legacy **Folded** [[Other|source note]]</h2></summary>

| Item | Quantity |
| :--- | ---: |
| Alpha | 3 |
| Beta | 7 |

Within the original details ^nested-table-anchor

</details>

Outside the section.
`;
    const options = { resolvePage: (target: string) => (target === 'Other' ? 'other-page' : null) };
    const parsed = markdownToDoc(source, options);
    const toggle = parsed.content![0]!;
    const summary = toggle.content![0]!;
    const body = toggle.content![1]!;

    expect(toggle.attrs?.open).toBe(true);
    expect(summary).toMatchObject({
      type: 'detailsSummary',
      attrs: { level: 2, backgroundColor: '#c8eaf4' },
      content: [
        text('Legacy '),
        text('Folded', ['bold']),
        text(' '),
        { type: 'pageLink', attrs: { id: 'other-page', label: 'source note', alias: 'source note' } },
      ],
    });
    expect(body.content?.map((node) => node.type)).toEqual(['table', 'paragraph']);
    expect(body.content?.[1]?.attrs?.blockId).toBe('nested-table-anchor');
    expect(parsed.content?.[1]?.content?.[0]?.text).toBe('Outside the section.');

    const saved = docToMarkdown(parsed, { linkTarget: (id) => (id === 'other-page' ? 'Other' : null) });
    expect(saved).toContain(
      '<summary data-block-background="#c8eaf4" data-morrow-summary-format="markdown"><h2>Legacy **Folded** [[Other|source note]]</h2></summary>',
    );
    expect(markdownToDoc(saved, options)).toEqual(parsed);

    const singleAttribute = markdownToDoc(
      source.replace(' data-morrow-summary-format="markdown"', ''),
      options,
    );
    expect(singleAttribute.content?.[0]?.content?.[0]?.content?.[3]?.type).toBe('pageLink');
    const savedSingleAttribute = docToMarkdown(singleAttribute, {
      linkTarget: (id) => (id === 'other-page' ? 'Other' : null),
    });
    expect(savedSingleAttribute).toContain(
      '<summary data-block-background="#c8eaf4" data-morrow-summary-format="markdown"><h2>Legacy **Folded** [[Other|source note]]</h2></summary>',
    );
    expect(markdownToDoc(savedSingleAttribute, options)).toEqual(singleAttribute);
  });

  it('keeps toggle delimiters inside inline code and escaped Markdown title text literal', () => {
    const source = `<details open>
<summary data-morrow-summary-format="markdown"><h2>Code \`</summary>\` \`</details>\` and escaped \\</summary> tail</h2></summary>

Inside.

</details>

Outside.
`;
    const parsed = markdownToDoc(source);
    const toggle = parsed.content?.[0];
    const summary = toggle?.content?.[0];

    expect(toggle?.attrs?.open).toBe(true);
    expect(summary?.content).toEqual([
      text('Code '),
      text('</summary>', ['code']),
      text(' '),
      text('</details>', ['code']),
      text(' and escaped </summary> tail'),
    ]);
    expect(toggle?.content?.[1]?.content?.[0]?.content?.[0]?.text).toBe('Inside.');
    expect(parsed.content?.[1]?.content?.[0]?.text).toBe('Outside.');
    expect(markdownToDoc(docToMarkdown(parsed))).toEqual(parsed);
  });

  it('round-trips a colored nested toggle without mistaking its close for the parent close', () => {
    const source = `<details open>
<summary><h2>Outer</h2></summary>

Before nested section.

<details open>
<summary data-block-background="#112233" data-morrow-summary-format="markdown"><h3>Inner **fold**</h3></summary>

| Key | Value |
| --- | ---: |
| A | 1 |

</details>

After nested section.

</details>
`;
    const parsed = markdownToDoc(source);
    const outer = parsed.content?.[0];
    const inner = outer?.content?.[1]?.content?.[1];

    expect(outer?.type).toBe('details');
    expect(outer?.attrs?.open).toBe(true);
    expect(outer?.content?.[1]?.content?.map((node) => node.type)).toEqual([
      'paragraph',
      'details',
      'paragraph',
    ]);
    expect(inner).toMatchObject({ type: 'details', attrs: { open: true } });
    expect(inner?.content?.[0]?.attrs).toMatchObject({ level: 3, backgroundColor: '#112233' });
    expect(inner?.content?.[1]?.content?.map((node) => node.type)).toEqual(['table']);
    expect(markdownToDoc(docToMarkdown(parsed))).toEqual(parsed);
  });

  it('round-trips a legacy HEX heading background through its owned block marker', () => {
    const source = '<!-- morrow:block-background:#1A2B3C -->\n\n### Colored title\n';
    const parsed = markdownToDoc(source);

    expect(parsed.content?.[0]).toMatchObject({
      type: 'heading',
      attrs: { level: 3, backgroundColor: '#1a2b3c' },
    });
    expect(docToMarkdown(parsed)).toBe('<!-- morrow:block-background:#1a2b3c -->\n### Colored title\n');
    expect(markdownToDoc(docToMarkdown(parsed))).toEqual(parsed);
  });

  it('keeps the width of a resized picture the way obsidian writes it', () => {
    const doc: DocNode = {
      type: 'doc',
      content: [{ type: 'image', attrs: { fileId: null, src: 'cat.png', alt: 'A cat', width: 320 } }],
    };
    const markdown = docToMarkdown(doc);
    expect(markdown).toBe('![A cat|320](cat.png)\n');
    expect(markdownToDoc(markdown).content![0]!.attrs).toEqual({
      fileId: null,
      src: 'cat.png',
      alt: 'A cat',
      width: 320,
    });
    expect(markdownToDoc('![2024 trip](trip.png)\n').content![0]!.attrs?.alt).toBe('2024 trip');
  });

  it('round trips a percentage image width with its pixel fallback', () => {
    const doc: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'image',
          attrs: { fileId: null, src: 'cat.png', alt: 'A cat', width: 320, widthPercent: 50 },
        },
      ],
    };
    const markdown = docToMarkdown(doc);
    expect(markdown).toBe('<!-- image-width: 50% -->\n![A cat|320](cat.png)\n');
    expect(markdownToDoc(markdown).content![0]!.attrs).toEqual({
      fileId: null,
      src: 'cat.png',
      alt: 'A cat',
      width: 320,
      widthPercent: 50,
    });
  });

  it('round trips an image caption separately from alt text and sizing', () => {
    const caption = 'Figure "one" & another -->';
    const doc: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'image',
          attrs: {
            fileId: null,
            src: 'cat.png',
            alt: 'Accessible alt text',
            caption,
            align: 'right',
            width: 320,
            widthPercent: 50,
          },
        },
      ],
    };

    const markdown = docToMarkdown(doc);
    expect(markdown).toBe(
      '<!-- image-width: 50% -->\n' +
        '<!-- morrow:image align="right" caption="Figure &quot;one&quot; &amp; another --&gt;" -->\n' +
        '![Accessible alt text|320](cat.png)\n',
    );
    const restored = markdownToDoc(markdown);
    expect(restored.content![0]!.attrs).toMatchObject({
      alt: 'Accessible alt text',
      caption,
      align: 'right',
      width: 320,
      widthPercent: 50,
    });
    expect(docToMarkdown(restored)).toBe(markdown);
  });

  it('keeps opaque fields in a legacy image marker when its caption changes', () => {
    const source =
      '<!-- morrow:image align="left" caption="Old caption" crop="0.1,0.2,0.8,0.7" width="50%" custom="opaque" -->\n' +
      '![Accessible alt text|240](cat.png)\n';
    const imported = markdownToDoc(source);
    const image = imported.content![0]!;
    expect(image.attrs).toMatchObject({
      align: 'left',
      alt: 'Accessible alt text',
      caption: 'Old caption',
      widthPercent: 50,
      width: 240,
    });

    const edited = {
      ...imported,
      content: [{ ...image, attrs: { ...image.attrs, caption: 'New "caption"' } }],
    };
    const saved = docToMarkdown(edited);
    expect(saved).toContain('caption="New &quot;caption&quot;"');
    expect(saved).toContain('crop="0.1,0.2,0.8,0.7"');
    expect(saved).toContain('custom="opaque"');
    expect(saved).toContain('![Accessible alt text|240](cat.png)');
    expect(markdownToDoc(saved).content![0]!.attrs).toMatchObject({
      align: 'left',
      alt: 'Accessible alt text',
      caption: 'New "caption"',
      widthPercent: 50,
      width: 240,
    });
  });

  it('keeps the fork image percentage separate from the native pixel fallback', () => {
    const source =
      '<!-- morrow:image align="left" caption="Legacy caption" width="50%" -->\n' +
      '![Accessible alt text|320](attachments/cat.png)\n';
    const imported = markdownToDoc(source);
    const image = imported.content![0]!;

    expect(image.attrs).toMatchObject({
      alt: 'Accessible alt text',
      caption: 'Legacy caption',
      align: 'left',
      width: 320,
      widthPercent: 50,
    });
    expect(docToMarkdown(imported)).toBe(
      '<!-- morrow:image align="left" caption="Legacy caption" width="50%" -->\n' +
        '![Accessible alt text|320](attachments/cat.png)\n',
    );
  });

  it('does not parse attributes inside a quoted caption and preserves quote style on edits', () => {
    const source =
      "<!-- morrow:image caption='Mark align=\"right\"' align='left' width='50%' -->\n" +
      '![Accessible alt text|320](attachments/cat.png)\n';
    const imported = markdownToDoc(source);
    expect(imported.content![0]!.attrs).toMatchObject({
      align: 'left',
      caption: 'Mark align="right"',
      widthPercent: 50,
    });

    const image = imported.content![0]!;
    const saved = docToMarkdown({
      ...imported,
      content: [{ ...image, attrs: { ...image.attrs, caption: 'Keep align="center" literal' } }],
    });
    expect(saved).toContain("caption='Keep align=&quot;center&quot; literal'");
    expect(saved).toContain("align='left' width='50%'");
    expect(saved).not.toContain('image-width:');
    expect(markdownToDoc(saved).content![0]!.attrs).toMatchObject({
      align: 'left',
      caption: 'Keep align="center" literal',
      widthPercent: 50,
    });
  });

  it('keeps a percentage image aligned inside a shared column', () => {
    const doc: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [
            {
              type: 'column',
              content: [
                {
                  type: 'image',
                  attrs: {
                    fileId: null,
                    src: 'cat.png',
                    alt: 'A cat',
                    align: 'right',
                    width: 320,
                    widthPercent: 50,
                  },
                },
                p(text('Caption below the image')),
              ],
            },
            { type: 'column', content: [p(text('Other column'))] },
          ],
        },
      ],
    };
    const markdown = docToMarkdown(doc);
    expect(markdown).toContain('<!-- align: right -->\n<!-- image-width: 50% -->\n![A cat|320](cat.png)');
    const image = markdownToDoc(markdown).content![0]!.content![0]!.content![0]!;
    expect(image).toMatchObject({
      type: 'image',
      attrs: { fileId: null, src: 'cat.png', alt: 'A cat', align: 'right', width: 320, widthPercent: 50 },
    });
  });

  it('keeps a toggle open or closed through a save and load', () => {
    const toggle = (open: boolean): DocNode => ({
      type: 'doc',
      content: [
        {
          type: 'details',
          attrs: { open },
          content: [
            { type: 'detailsSummary', content: [text('Section')] },
            { type: 'detailsContent', content: [p(text('Inside'))] },
          ],
        },
      ],
    });
    expect(markdownToDoc(docToMarkdown(toggle(true))).content![0]!.attrs).toEqual({ open: true });
    expect(markdownToDoc(docToMarkdown(toggle(false))).content![0]!.attrs).toEqual({ open: false });
  });

  it('keeps links and bold in a toggle title through a save and load', () => {
    const doc: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'details',
          attrs: { open: false },
          content: [
            {
              type: 'detailsSummary',
              content: [
                text('See '),
                {
                  type: 'text',
                  text: 'the docs',
                  marks: [{ type: 'link', attrs: { href: 'https://example.org/a?b=1&c=2' } }],
                },
                text(' '),
                text('now', ['bold']),
              ],
            },
            { type: 'detailsContent', content: [p(text('Inside'))] },
          ],
        },
      ],
    };
    const summary = markdownToDoc(docToMarkdown(doc)).content![0]!.content![0]!;
    expect(summary.content).toEqual([
      text('See '),
      {
        type: 'text',
        text: 'the docs',
        marks: [{ type: 'link', attrs: { href: 'https://example.org/a?b=1&c=2' } }],
      },
      text(' '),
      text('now', ['bold']),
    ]);
  });

  it('keeps a callout icon, or no icon, in its obsidian metadata', () => {
    const callout = (attrs: Record<string, unknown>): DocNode => ({
      type: 'doc',
      content: [{ type: 'callout', attrs: { tone: 'tip', kind: 'tip', ...attrs }, content: [p(text('Hi'))] }],
    });
    const fire = docToMarkdown(callout({ icon: '🔥' })).trimEnd();
    expect(fire).toBe('> [!tip|icon:🔥]\n> Hi');
    expect(markdownToDoc(fire).content![0]!.attrs).toMatchObject({ kind: 'tip', icon: '🔥' });
    const none = markdownToDoc(docToMarkdown(callout({ icon: 'none' }))).content![0]!;
    expect(none.attrs?.icon).toBe('none');
    const wide = markdownToDoc('> [!note|wide]- Folded\n> Body').content![0]!;
    expect(wide.attrs).toMatchObject({ meta: 'wide', fold: '-', title: 'Folded' });
    expect(docToMarkdown({ type: 'doc', content: [wide] }).trimEnd()).toBe('> [!note|wide]- Folded\n> Body');
  });

  it('round trips a colored legacy Lucide icon without splitting callout metadata', () => {
    const icon = encodeLucideIcon('BookOpen', '#3B82F6')!;
    const original: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'callout',
          attrs: { tone: 'note', kind: 'note', icon, meta: 'wide' },
          content: [p(text('Body'))],
        },
      ],
    };
    const markdown = docToMarkdown(original).trimEnd();
    expect(markdown).toContain('morrow-icon64:');
    expect(markdown).not.toContain(`icon:${icon}`);
    const reopened = markdownToDoc(markdown);
    expect(reopened.content?.[0]?.attrs).toMatchObject({ icon, meta: 'wide' });
    expect(docToMarkdown(reopened).trimEnd()).toBe(markdown);

    const emoji = markdownToDoc('> [!note|icon:🔥]\n> Body');
    expect(emoji.content?.[0]?.attrs?.icon).toBe('🔥');
    const none = markdownToDoc('> [!note|icon:none]\n> Body');
    expect(none.content?.[0]?.attrs?.icon).toBe('none');
  });

  it('keeps a table header column through a save and load', () => {
    const cell = (type: string, value: string): DocNode => ({ type, content: [p(text(value))] });
    const doc: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'table',
          content: [
            { type: 'tableRow', content: [cell('tableHeader', 'Name'), cell('tableHeader', 'Age')] },
            { type: 'tableRow', content: [cell('tableHeader', 'Ada'), cell('tableCell', '36')] },
          ],
        },
      ],
    };
    const markdown = docToMarkdown(doc);
    expect(markdown.startsWith('<!-- header-column -->\n| Name |')).toBe(true);
    const row = markdownToDoc(markdown).content![0]!.content![1]!;
    expect(row.content!.map((c) => c.type)).toEqual(['tableHeader', 'tableCell']);
    expect(
      markdownToDoc('| a | b |\n| --- | --- |\n| c | d |').content![0]!.content![1]!.content![0]!.type,
    ).toBe('tableCell');
  });

  it('keeps lists and pictures inside table cells through a save and load', () => {
    const item = (type: string, value: string, ...rest: DocNode[]): DocNode => ({
      type,
      ...(type === 'taskItem' ? { attrs: { checked: value === 'done' } } : {}),
      content: [p(text(value)), ...rest],
    });
    const cells: DocNode[][] = [
      [p(text('Plan'))],
      [
        p(text('Before')),
        {
          type: 'bulletList',
          content: [item('listItem', 'one', { type: 'bulletList', content: [item('listItem', 'nested')] })],
        },
        p(text('After')),
      ],
      [
        {
          type: 'orderedList',
          attrs: { start: 3 },
          content: [item('listItem', 'three'), item('listItem', 'four')],
        },
      ],
      [{ type: 'taskList', content: [item('taskItem', 'done'), item('taskItem', 'todo')] }],
      [{ type: 'image', attrs: { fileId: null, src: 'attachments/cat.png', alt: 'cat' } }],
    ];
    const doc: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              content: cells.map(() => ({ type: 'tableHeader', content: [p(text('h'))] })),
            },
            { type: 'tableRow', content: cells.map((content) => ({ type: 'tableCell', content })) },
          ],
        },
      ],
    };
    const markdown = docToMarkdown(doc);
    expect(markdown.trimEnd().split('\n')).toHaveLength(3);
    const row = markdownToDoc(markdown).content![0]!.content![1]!;
    expect(row.content!.map((cell) => cell.content)).toEqual(cells);
    // and it is still the same after a second save
    expect(docToMarkdown(markdownToDoc(markdown))).toBe(markdown);
  });

  it('builds tables with a header row', () => {
    const rows = doc.content![9]!.content!;
    expect(rows).toHaveLength(3);
    expect(rows[0]!.content![0]!.type).toBe('tableHeader');
    expect(rows[1]!.content![1]!.content![0]!.content![0]!.text).toBe('George Eliot');
  });

  it('uses the first level one heading as the title', () => {
    const page = markdownToPage('# Trip notes\n\nPack light.', 'file');
    expect(page.title).toBe('Trip notes');
    expect(page.doc.content).toHaveLength(1);
    expect(markdownToPage('Just text', 'fallback').title).toBe('fallback');
  });

  it('resolves wiki links and keeps links to pages that do not exist yet', () => {
    const doc = markdownToDoc('See [[Garden]] and [[Nowhere]].', {
      resolvePage: (title) => (title === 'Garden' ? 'g1' : null),
    });
    const nodes = doc.content![0]!.content!;
    expect(nodes.map((node) => node.type)).toEqual(['text', 'pageLink', 'text', 'pageLink', 'text']);
    expect(nodes[1]!.attrs).toEqual({ id: 'g1', label: 'Garden' });
    expect(nodes[3]!.attrs).toEqual({ id: null, label: 'Nowhere', target: 'Nowhere' });
    const plain = markdownToDoc('See [[Nowhere]].', { keepUnresolved: false });
    expect(plain.content![0]!.content).toEqual([text('See [[Nowhere]].')]);
  });

  it('splits mixed task and bullet lists', () => {
    const doc = markdownToDoc('- [ ] task\n- plain\n- [x] done\n- [ ]');
    expect(doc.content!.map((node) => node.type)).toEqual(['taskList', 'bulletList', 'taskList']);
    expect(doc.content![2]!.content).toHaveLength(2);
  });

  it('preserves list and item backgrounds when splitting mixed task groups', () => {
    const source = [
      '<!-- morrow:block-background:#124abc -->',
      '- [ ] task <!-- background: #f0a5d2 -->',
      '- plain <!-- background: green -->',
      '- [x] done <!-- background: #c8eaf4 -->',
    ].join('\n');
    const parsed = markdownToDoc(source);

    expect(parsed.content?.map((node) => node.type)).toEqual(['taskList', 'bulletList', 'taskList']);
    expect(parsed.content?.map((node) => node.attrs?.backgroundColor)).toEqual([
      '#124abc',
      '#124abc',
      '#124abc',
    ]);
    expect(parsed.content?.[0]?.content?.[0]?.attrs).toMatchObject({
      checked: false,
      backgroundColor: '#f0a5d2',
    });
    expect(parsed.content?.[1]?.content?.[0]?.attrs?.backgroundColor).toBe('green');
    expect(parsed.content?.[2]?.content?.[0]?.attrs).toMatchObject({
      checked: true,
      backgroundColor: '#c8eaf4',
    });
    expect(markdownToDoc(docToMarkdown(parsed))).toEqual(parsed);
  });

  it('handles empty and hostile input', () => {
    expect(markdownToDoc('')).toEqual({ type: 'doc', content: [{ type: 'paragraph' }] });
    expect(() => markdownToDoc('>'.repeat(5000))).not.toThrow();
    expect(() => markdownToDoc('['.repeat(10000))).not.toThrow();
  });
});

describe('markdown export', () => {
  it('round trips a realistic note without losing structure or text', () => {
    const first = markdownToDoc(NOTE);
    const exported = docToMarkdown(first);
    expect(markdownToDoc(exported)).toEqual(first);
  });

  it('writes the expected syntax', () => {
    const out = docToMarkdown(markdownToDoc(NOTE));
    expect(out).toContain('## Weekly review');
    expect(out).toContain('**sidebar**');
    expect(out).toContain('- [x] Book train tickets');
    expect(out).toContain('  - oat milk');
    expect(out).toContain('```ts\nconst answer = 42;\n```');
    expect(out).toContain('| Middlemarch | George Eliot |');
  });

  it('escapes characters that would otherwise become formatting', () => {
    const doc: DocNode = { type: 'doc', content: [p(text('# not a heading *nor* _this_ [x]'))] };
    const out = docToMarkdown(doc);
    expect(markdownToDoc(out)).toEqual(doc);
  });

  it('keeps whitespace outside of marks', () => {
    const doc: DocNode = { type: 'doc', content: [p(text('a'), text(' bold ', ['bold']), text('b'))] };
    expect(docToMarkdown(doc)).toBe('a **bold** b\n');
  });

  it('writes page links as wiki links with current titles', () => {
    const doc: DocNode = {
      type: 'doc',
      content: [p(text('see '), { type: 'pageLink', attrs: { id: 'x', label: 'Old' } })],
    };
    expect(docToMarkdown(doc, { titleOf: () => 'New title' })).toBe('see [[New title]]\n');
  });

  it('fences code that contains backticks', () => {
    const doc: DocNode = {
      type: 'doc',
      content: [{ type: 'codeBlock', attrs: { language: null }, content: [text('```\nx')] }],
    };
    expect(markdownToDoc(docToMarkdown(doc))).toEqual(doc);
  });
});

describe('obsidian flavoured markdown', () => {
  const roundTrip = (source: string) => docToMarkdown(markdownToDoc(source, { resolvePage: () => null }));

  it('reads aliases, headings and embeds in wiki links', () => {
    const doc = markdownToDoc('[[Projects/Garden#Beds|the beds]] ![[Diagram]]', {
      resolvePage: (target) => (target === 'Projects/Garden' ? 'g' : null),
    });
    const [link, , embed] = doc.content![0]!.content!;
    expect(link!.attrs).toEqual({ id: 'g', label: 'the beds', anchor: 'Beds', alias: 'the beds' });
    expect(embed!.attrs).toMatchObject({ id: null, target: 'Diagram', embed: true });
  });

  it('round trips wiki links, callouts, maths and highlights exactly', () => {
    const source = [
      'See [[Garden#Beds|the beds]] and ![[Sketch]].',
      '',
      '> [!warning]- Watch out',
      '> The ==soil== is wet.',
      '',
      'Energy is $E = mc^2$ but it costs $5 and $10.',
      '',
      '$$',
      '\\int_0^1 x\\,dx',
      '$$',
      '',
      '<div class="custom">kept as written</div>',
      '',
    ].join('\n');
    expect(roundTrip(source)).toBe(source);
  });

  it('reads callout types, titles and folding', () => {
    const doc = markdownToDoc('> [!TIP]+ Remember\n> Water daily.');
    expect(doc.content![0]).toEqual({
      type: 'callout',
      attrs: { tone: 'tip', kind: 'tip', title: 'Remember', fold: '+' },
      content: [p(text('Water daily.'))],
    });
  });

  it('keeps maths and highlights out of code', () => {
    const doc = markdownToDoc('`$x$` and `==y==`');
    expect(doc.content![0]!.content!.every((node) => node.type === 'text')).toBe(true);
  });

  it('does not escape ordinary punctuation', () => {
    const doc: DocNode = { type: 'doc', content: [p(text('snake_case [x] #tag 100% a+b'))] };
    expect(docToMarkdown(doc)).toBe('snake_case [x] #tag 100% a+b\n');
  });

  it('keeps remote images as images without loading them', () => {
    const doc = markdownToDoc('![logo](https://example.org/logo.png)');
    expect(doc.content![0]).toEqual({
      type: 'image',
      attrs: { fileId: null, src: 'https://example.org/logo.png', alt: 'logo' },
    });
    expect(docToMarkdown(doc)).toBe('![logo](https://example.org/logo.png)\n');
  });

  it('escapes text that would otherwise become a link, maths or a highlight', () => {
    const doc: DocNode = { type: 'doc', content: [p(text('[[not a link]] $a$ and $b$ ==no== [x](y)'))] };
    expect(markdownToDoc(docToMarkdown(doc))).toEqual(doc);
  });
});

describe('inline Markdown page links', () => {
  const resolver = resolverForFiles([
    { id: 'target', path: 'Notes/Árvore#.md' },
    { id: 'diagram', path: 'Targets/Diagram.canvas' },
    { id: 'diagram-note', path: 'Targets/Diagram.md' },
    { id: 'left-note', path: 'Left/Note.md' },
    { id: 'right-note', path: 'Right/Note.md' },
    { id: 'case-one', path: 'Case/Collision.md' },
    { id: 'case-two', path: 'case/collision.md' },
    { id: 'split-path', path: 'Notes/A/T.md' },
    { id: 'encoded-host', path: 'example.com/T.md' },
    { id: 'backslash-path', path: 'Notes/A\\B.md' },
    { id: 'folder', path: null },
  ]);

  it('scans a bounded inline destination without normalizing its source spelling', () => {
    const source = '[label](<./Árvore%23.md?q=1&amp;x=%2f#Seção%2F> "title")';
    const openingParenOffset = source.indexOf('(');
    const scan = scanMarkdownDestination(source, openingParenOffset, source.length);

    expect(scan).not.toBeNull();
    expect(source.slice(scan!.start, scan!.end)).toBe('./Árvore%23.md?q=1&amp;x=%2f#Seção%2F');
    expect(source[scan!.close]).toBe(')');
    expect(scanMarkdownDestination(source, openingParenOffset, 8)).toBeNull();
    expect(scanMarkdownDestination(source, source.length, 100)).toBeNull();
    expect(scanMarkdownDestination('[x](./T.md?q=a\\ b#f)', 3, 100)).toBeNull();
    expect(scanMarkdownDestination('[x](./T.md?q=a\u0001b#f)', 3, 100)).toBeNull();
  });

  it('resolves only a unique full file path after splitting suffix delimiters', () => {
    expect(resolveMarkdownPageLink('../Notes/%C3%81rvore%23.md?q=1#Section', 'Docs', resolver)).toBe(
      'target',
    );
    expect(resolveMarkdownPageLink('/Notes/%C3%81rvore%23.md?q=1#Section', 'Docs', resolver)).toBe('target');
    expect(resolveMarkdownPageLink('Targets/Diagram.canvas', '', resolver)).toBe('diagram');
    expect(resolveMarkdownPageLink('Targets/Diagram.md', '', resolver)).toBe('diagram-note');
    expect(resolveMarkdownPageLink('Note.md', '', resolver)).toBeNull();
    expect(resolveMarkdownPageLink('Case/Collision.md', '', resolver)).toBeNull();
    expect(resolveMarkdownPageLink('Folder.md', '', resolver)).toBeNull();
    expect(resolveMarkdownPageLink('../../Outside.md', 'Docs', resolver)).toBeNull();
    expect(resolveMarkdownPageLink('A%2FT.md', 'Notes', resolver)).toBeNull();
    expect(resolveMarkdownPageLink('%2F%2Fexample.com/T.md', '', resolver)).toBeNull();
    expect(resolveMarkdownPageLink('A%5CB.md', 'Notes', resolver)).toBeNull();
    expect(resolveMarkdownPageLink('https://example.org/Notes/Árvore.md', '', resolver)).toBeNull();
    expect(resolveMarkdownPageLink('//example.org/Notes/Árvore.md', '', resolver)).toBeNull();
    expect(resolveMarkdownPageLink('#heading', '', resolver)).toBeNull();
    expect(resolveMarkdownPageLink('?mode=compact', '', resolver)).toBeNull();
  });

  it('uses Markdown entity semantics for path lookup while leaving the raw suffix intact', () => {
    const entityResolver = resolverForFiles([
      { id: 'semantic-path', path: 'Notes/A&B.md' },
      { id: 'literal-entity', path: 'Notes/A&amp;B.md' },
    ]);
    const rawHref = './A&amp;B.md?view=compact&amp;mode=raw#Section';

    expect(markdownHrefPath(rawHref)).toEqual({
      path: './A&B.md',
      suffix: '?view=compact&amp;mode=raw#Section',
    });
    expect(resolveMarkdownPageLink(rawHref, 'Notes', entityResolver)).toBe('semantic-path');

    const source = `[link](${rawHref})`;
    const parse = (markdown: string) =>
      markdownToDoc(markdown, {
        resolveMarkdownPageLink: (href) => resolveMarkdownPageLink(href, 'Notes', entityResolver),
      });
    const first = parse(source);
    const serialized = docToMarkdown(first);
    const reopened = parse(serialized);

    expect(first.content![0]!.content![0]!.attrs).toMatchObject({
      id: 'semantic-path',
      markdownHref: rawHref,
    });
    expect(reopened.content![0]!.content![0]!.attrs).toMatchObject({
      id: 'semantic-path',
      markdownHref: rawHref,
    });
    expect(docToMarkdown(reopened)).toBe(serialized);
  });

  it('keeps the original href, label and decoded anchor on a resolved page link', () => {
    const rawHref = './Árvore%23.md?q=1&amp;token=%2f#Seção%2F';
    const source = `[open section](${rawHref})`;
    const doc = markdownToDoc(source, {
      resolveMarkdownPageLink: (href) => resolveMarkdownPageLink(href, 'Notes', resolver),
      // A strict miss must not fall through to the older fuzzy path resolver.
      resolveLink: () => 'wrong-page',
    });
    const link = doc.content![0]!.content![0]!;

    expect(link).toEqual({
      type: 'pageLink',
      attrs: {
        id: 'target',
        label: 'open section',
        alias: 'open section',
        markdownHref: rawHref,
        anchor: 'Seção/',
      },
    });
    expect(docToMarkdown(doc)).toBe(`${source}\n`);
  });

  it('escapes entity-like page labels so a reopened link shows the same text', () => {
    const source = '[X &amp;copy;](./T.md?q=1#Topic)';
    const resolve = () => 'target';
    const first = markdownToDoc(source, { resolveMarkdownPageLink: resolve });
    const originalLink = first.content![0]!.content![0]!;
    const serialized = docToMarkdown(first);
    const reopened = markdownToDoc(serialized, { resolveMarkdownPageLink: resolve });
    const reopenedLink = reopened.content![0]!.content![0]!;

    expect(originalLink.attrs?.alias).toBe('X &copy;');
    expect(serialized).toBe('[X \\&copy;](./T.md?q=1#Topic)\n');
    expect(reopenedLink.attrs?.alias).toBe('X &copy;');
    expect(reopenedLink.attrs?.markdownHref).toBe('./T.md?q=1#Topic');
    expect(docToMarkdown(reopened)).toBe(serialized);
  });

  it.each([
    ['greater-than escape', '[ref](<./T.md?q=a\\>b#Topic>)', './T.md?q=a\\>b#Topic'],
    ['less-than escape', '[ref](<./T.md?q=a\\<b#Topic>)', './T.md?q=a\\<b#Topic'],
  ])('preserves an escaped angle glyph in the raw href (%s)', (_label, source, rawHref) => {
    const resolve = () => 'target';
    const first = markdownToDoc(source, { resolveMarkdownPageLink: resolve });
    const serialized = docToMarkdown(first);
    const reopened = markdownToDoc(serialized, { resolveMarkdownPageLink: resolve });
    const originalLink = first.content![0]!.content![0]!;
    const reopenedLink = reopened.content![0]!.content![0]!;

    expect(originalLink.attrs?.markdownHref).toBe(rawHref);
    expect(reopenedLink.attrs?.markdownHref).toBe(rawHref);
    expect(reopenedLink.attrs?.anchor).toBe('Topic');
    expect(serialized).not.toContain('%3E');
    expect(serialized).not.toContain('%3C');
    expect(docToMarkdown(reopened)).toBe(serialized);
  });

  it.each([
    ['less-than', '[ref](./T.md?q=a<b(c)#f)', './T.md?q=a<b(c)#f'],
    ['greater-than', '[ref](./T.md?q=a>b(c)#f)', './T.md?q=a>b(c)#f'],
  ])('preserves a bare href with balanced parentheses and %s (%s)', (_glyph, source, rawHref) => {
    const resolve = () => 'target';
    const first = markdownToDoc(source, { resolveMarkdownPageLink: resolve });
    const serialized = docToMarkdown(first);
    const reopened = markdownToDoc(serialized, { resolveMarkdownPageLink: resolve });

    expect(first.content![0]!.content![0]!.attrs?.markdownHref).toBe(rawHref);
    expect(serialized).toBe(`${source}\n`);
    expect(reopened.content![0]!.content![0]!.attrs?.markdownHref).toBe(rawHref);
    expect(docToMarkdown(reopened)).toBe(serialized);
  });

  it('keeps an angle-delimited href containing an escaped space on a repeated save', () => {
    const source = '[x](<./T.md?q=a\\ b#f>)';
    const rawHref = './T.md?q=a\\ b#f';
    const resolve = () => 'target';
    const first = markdownToDoc(source, { resolveMarkdownPageLink: resolve });
    const serialized = docToMarkdown(first);
    const reopened = markdownToDoc(serialized, { resolveMarkdownPageLink: resolve });

    expect(first.content![0]!.content![0]!.attrs?.markdownHref).toBe(rawHref);
    expect(serialized).toBe(`${source}\n`);
    expect(reopened.content![0]!.content![0]!.attrs?.markdownHref).toBe(rawHref);
    expect(docToMarkdown(reopened)).toBe(serialized);
  });

  it('loads a source-relative page file link by its unique Markdown file path', () => {
    const rawHref = './Target%23page.md?view=compact#Section%2F';
    const vault: VaultScan = {
      files: [
        {
          path: 'Notes/Source.md',
          text: `[target](${rawHref}) [ambiguous](Note.md)`,
          mtime: 1,
          birthtime: 1,
        },
        { path: 'Notes/Target#page.md', text: '', mtime: 1, birthtime: 1 },
        { path: 'Left/Note.md', text: '', mtime: 1, birthtime: 1 },
        { path: 'Right/Note.md', text: '', mtime: 1, birthtime: 1 },
      ],
      folders: [],
      others: [],
      registry: null,
      recent: null,
    };
    let nextId = 0;
    const loaded = loadVault(vault, () => `loaded-${++nextId}`, 1);
    const idAt = (path: string) => [...loaded.layout].find(([, placement]) => placement.file === path)?.[0];
    const source = loaded.docs[idAt('Notes/Source.md')!]!;
    const nodes = source.content![0]!.content!;

    expect(nodes[0]!.attrs).toMatchObject({
      id: idAt('Notes/Target#page.md'),
      label: 'target',
      alias: 'target',
      markdownHref: rawHref,
      anchor: 'Section/',
    });
    expect(nodes[2]!.type).toBe('text');
    expect(nodes[2]!.marks?.find((mark) => mark.type === 'link')?.attrs?.href).toBe('Note.md');
  });

  it('leaves external, fragment-only, query-only and ambiguous links as ordinary links', () => {
    const source =
      '[external](https://example.org/page) [heading](#intro) [query](?view=1) [ambiguous](Note.md)';
    const doc = markdownToDoc(source, {
      resolveMarkdownPageLink: (href) => resolveMarkdownPageLink(href, '', resolver),
      resolveLink: () => 'wrong-page',
    });
    const links = doc.content![0]!.content!.filter((node) =>
      node.marks?.some((mark) => mark.type === 'link'),
    );

    expect(links.map((node) => node.marks?.find((mark) => mark.type === 'link')?.attrs?.href)).toEqual([
      'https://example.org/page',
      '#intro',
      '?view=1',
      'Note.md',
    ]);
    expect(links.every((node) => node.type === 'text')).toBe(true);
    expect(docToMarkdown(doc)).toBe(`${source}\n`);
  });

  it('does not resolve inline-looking text inside code', () => {
    const doc = markdownToDoc('`[code](Notes/Árvore%23.md)`\n\n```md\n[code](Notes/Árvore%23.md)\n```', {
      resolveMarkdownPageLink: () => 'wrong-page',
    });

    expect(doc.content![0]!.content).toEqual([
      { type: 'text', text: '[code](Notes/Árvore%23.md)', marks: [{ type: 'code' }] },
    ]);
    expect(doc.content![1]!.type).toBe('codeBlock');
    expect(doc.content![1]!.content?.[0]?.text).toBe('[code](Notes/Árvore%23.md)');
  });
});

describe('colours', () => {
  it('round trips text colours and coloured highlights as html other apps show', () => {
    const doc: DocNode = {
      type: 'doc',
      content: [
        p(
          { type: 'text', text: 'red words', marks: [{ type: 'textColor', attrs: { color: 'red' } }] },
          text(' and '),
          { type: 'text', text: 'blue marker', marks: [{ type: 'highlight', attrs: { color: 'blue' } }] },
          text(' and '),
          { type: 'text', text: 'plain marker', marks: [{ type: 'highlight' }] },
        ),
      ],
    };
    const out = docToMarkdown(doc);
    expect(out).toBe(
      '<span style="color: #d44c47">red words</span> and <mark style="background: #e7f3f8">blue marker</mark> and ==plain marker==\n',
    );
    expect(markdownToDoc(out)).toEqual(doc);
  });

  it('preserves exact custom HEX text and highlight colours through save and reopen', () => {
    const source =
      '<span style="color: #124ABC">custom text</span> and <mark style="background: #F0A5D2">custom highlight</mark>\n';
    const parsed = markdownToDoc(source);

    expect(parsed.content?.[0]?.content).toEqual([
      { type: 'text', text: 'custom text', marks: [{ type: 'textColor', attrs: { color: '#124abc' } }] },
      text(' and '),
      { type: 'text', text: 'custom highlight', marks: [{ type: 'highlight', attrs: { color: '#f0a5d2' } }] },
    ]);
    const saved = docToMarkdown(parsed);
    expect(saved).toBe(
      '<span style="color: #124abc">custom text</span> and <mark style="background: #f0a5d2">custom highlight</mark>\n',
    );
    expect(markdownToDoc(saved)).toEqual(parsed);
  });

  it('round trips a block background as a comment above the block', () => {
    const doc: DocNode = {
      type: 'doc',
      content: [
        { ...p(text('Shaded')), attrs: { backgroundColor: 'yellow' } },
        { type: 'heading', attrs: { level: 2, backgroundColor: 'blue' }, content: [text('Title')] },
        p(text('Plain')),
      ],
    };
    const out = docToMarkdown(doc);
    expect(out).toBe('<!-- background: yellow -->\nShaded\n\n<!-- background: blue -->\n## Title\n\nPlain\n');
    expect(markdownToDoc(out)).toEqual(doc);
  });

  it('round trips custom block backgrounds on a heading and paragraph in a column', () => {
    const doc: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [
            {
              type: 'column',
              content: [
                {
                  type: 'heading',
                  attrs: { level: 2, backgroundColor: '#124abc', align: 'center' },
                  content: [text('Custom heading')],
                },
                { ...p(text('Custom paragraph')), attrs: { backgroundColor: '#f0a5d2' } },
              ],
            },
            { type: 'column', content: [p(text('Unchanged neighbor'))] },
          ],
        },
      ],
    };
    const saved = docToMarkdown(doc);

    expect(saved).toContain(
      '<!-- morrow:block-background:#124abc -->\n<!-- align: center -->\n## Custom heading',
    );
    expect(saved).toContain('<!-- morrow:block-background:#f0a5d2 -->\nCustom paragraph');
    const reopened = markdownToDoc(saved);
    expect(reopened).toEqual(doc);
    expect(reopened.content?.[0]?.content?.[1]?.content?.[0]?.attrs).toBeUndefined();
  });

  it('round trips a background on one item of a list at the end of its line', () => {
    const doc: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            { type: 'listItem', attrs: { backgroundColor: 'red' }, content: [p(text('One'))] },
            { type: 'listItem', content: [p(text('Two'))] },
          ],
        },
        {
          type: 'taskList',
          content: [
            {
              type: 'taskItem',
              attrs: { checked: false, backgroundColor: 'blue' },
              content: [p(text('Do'))],
            },
          ],
        },
      ],
    };
    const out = docToMarkdown(doc);
    expect(out).toBe('- One <!-- background: red -->\n- Two\n\n- [ ] Do <!-- background: blue -->\n');
    expect(markdownToDoc(out)).toEqual(doc);
  });

  it('round trips custom backgrounds on ordered and simple list containers', () => {
    const source = [
      '<!-- morrow:block-background:#124abc -->',
      '3. First <!-- background: #f0a5d2 -->',
      '4. Second',
      '',
      '<!-- morrow:block-background:#c8eaf4 -->',
      '- Plain <!-- background: #1a2b3c -->',
      '- Next',
    ].join('\n');
    const parsed = markdownToDoc(source);
    const [ordered, bullets] = parsed.content ?? [];

    expect(ordered).toMatchObject({ type: 'orderedList', attrs: { start: 3, backgroundColor: '#124abc' } });
    expect(ordered?.content?.[0]?.attrs?.backgroundColor).toBe('#f0a5d2');
    expect(bullets).toMatchObject({ type: 'bulletList', attrs: { backgroundColor: '#c8eaf4' } });
    expect(bullets?.content?.[0]?.attrs?.backgroundColor).toBe('#1a2b3c');
    expect(markdownToDoc(docToMarkdown(parsed))).toEqual(parsed);
  });

  it('keeps custom list item and paragraph backgrounds on their own blocks', () => {
    const doc: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              attrs: { backgroundColor: '#124abc' },
              content: [
                { ...p(text('Item text')), attrs: { backgroundColor: '#f0a5d2' } },
                { ...p(text('Second paragraph')), attrs: { backgroundColor: '#c8eaf4' } },
              ],
            },
          ],
        },
      ],
    };
    const saved = docToMarkdown(doc);

    expect(saved).toContain(
      'Item text <!-- morrow:block-background:#f0a5d2 --> <!-- background: #124abc -->',
    );
    expect(saved).toContain('Second paragraph <!-- morrow:block-background:#c8eaf4 -->');
    expect(markdownToDoc(saved)).toEqual(doc);
  });

  it('replays legacy named Morrow backgrounds without merging the list item colour', () => {
    const source = [
      '<!-- morrow:block-background:blue -->',
      'Legacy palette paragraph',
      '',
      '- Target <!-- morrow:block-background:#124abc --> <!-- background: green -->',
      '- Neighbor',
      '- Named target <!-- morrow:block-background:blue --> <!-- background: green -->',
      '- Named neighbor',
      '',
    ].join('\n');
    const parsed = markdownToDoc(source);
    const [legacy, list] = parsed.content ?? [];
    const [target, neighbor] = list?.content ?? [];
    const namedTarget = list?.content?.[2];
    const namedNeighbor = list?.content?.[3];

    expect(legacy?.attrs?.backgroundColor).toBe('blue');
    expect(target?.attrs?.backgroundColor).toBe('green');
    expect(target?.content?.[0]?.attrs?.backgroundColor).toBe('#124abc');
    expect(neighbor?.attrs?.backgroundColor).toBeUndefined();
    expect(namedTarget?.attrs?.backgroundColor).toBe('green');
    expect(namedTarget?.content?.[0]?.attrs?.backgroundColor).toBe('blue');
    expect(namedNeighbor?.attrs?.backgroundColor).toBeUndefined();

    const saved = docToMarkdown(parsed);
    expect(saved).toContain('<!-- background: blue -->\nLegacy palette paragraph');
    expect(saved).toContain('- Target <!-- morrow:block-background:#124abc --> <!-- background: green -->');
    expect(saved).toContain('- Named target <!-- morrow:block-background:blue --> <!-- background: green -->');
    expect(markdownToDoc(saved)).toEqual(parsed);
  });

  it('round trips paragraph backgrounds across list shapes, item colors, and hard breaks', () => {
    const coloredParagraph = (value: string, backgroundColor: string): DocNode => ({
      type: 'paragraph',
      attrs: { backgroundColor },
      content: [text(value)],
    });
    const doc: DocNode = {
      type: 'doc',
      content: [
        coloredParagraph('Top HEX', '#124abc'),
        coloredParagraph('Top palette', 'blue'),
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              attrs: { backgroundColor: 'green' },
              content: [coloredParagraph('Simple target', 'blue')],
            },
          ],
        },
        {
          type: 'taskList',
          content: [
            {
              type: 'taskItem',
              attrs: { checked: false, backgroundColor: 'red' },
              content: [
                p(text('Task target')),
                {
                  type: 'paragraph',
                  attrs: { backgroundColor: '#f0a5d2' },
                  content: [text('Later text'), { type: 'hardBreak' }, text('Another line')],
                },
              ],
            },
          ],
        },
        {
          type: 'orderedList',
          attrs: { start: 3 },
          content: [
            {
              type: 'listItem',
              attrs: { backgroundColor: 'yellow' },
              content: [coloredParagraph('Ordered target', '#c8eaf4')],
            },
          ],
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                p(text('Outer item')),
                {
                  type: 'bulletList',
                  content: [
                    {
                      type: 'listItem',
                      attrs: { backgroundColor: 'orange' },
                      content: [coloredParagraph('Nested target', 'purple')],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const saved = docToMarkdown(doc);

    expect(saved).toContain('- Simple target <!-- morrow:block-background:blue --> <!-- background: green -->');
    expect(saved).toContain('- [ ] Task target <!-- background: red -->');
    expect(saved).toContain('  <!-- morrow:block-background:#f0a5d2 -->\n\n  Later text\\\n  Another line');
    expect(saved).toContain('3. Ordered target <!-- morrow:block-background:#c8eaf4 --> <!-- background: yellow -->');
    expect(saved).toContain('- Nested target <!-- morrow:block-background:purple --> <!-- background: orange -->');
    expect(markdownToDoc(saved)).toEqual(doc);
  });

  it('preserves colored empty paragraphs and empty list items through two codec cycles', () => {
    const empty = (attrs?: Record<string, unknown>, content: DocNode[] = []): DocNode => ({
      type: 'paragraph',
      ...(attrs ? { attrs } : {}),
      content,
    });
    const doc: DocNode = {
      type: 'doc',
      content: [
        empty({ backgroundColor: '#124abc', blockId: 'empty-middle' }, [{ type: 'hardBreak' }]),
        p(text('Between empty blocks.')),
        empty({ backgroundColor: 'blue', align: 'center', embedTitle: false, blockId: 'empty-end' }),
        {
          type: 'bulletList',
          attrs: { backgroundColor: '#112233' },
          content: [
            {
              type: 'listItem',
              attrs: { backgroundColor: 'green' },
              content: [
                empty({
                  backgroundColor: '#f0a5d2',
                  align: 'center',
                  embedTitle: false,
                  blockId: 'bullet-empty',
                }),
              ],
            },
            { type: 'listItem', content: [empty()] },
          ],
        },
        {
          type: 'orderedList',
          attrs: { start: 3 },
          content: [
            {
              type: 'listItem',
              attrs: { backgroundColor: 'yellow' },
              content: [
                empty(
                  {
                    backgroundColor: 'purple',
                    align: 'right',
                    embedTitle: false,
                    blockId: 'ordered-empty',
                  },
                  [{ type: 'hardBreak' }],
                ),
              ],
            },
          ],
        },
        {
          type: 'taskList',
          content: [
            {
              type: 'taskItem',
              attrs: { checked: false, backgroundColor: 'orange' },
              content: [empty({ backgroundColor: '#c8eaf4' })],
            },
          ],
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                p(text('Outer item.')),
                {
                  type: 'bulletList',
                  content: [
                    {
                      type: 'listItem',
                      attrs: { backgroundColor: 'red' },
                      content: [empty({ backgroundColor: '#1a2b3c' })],
                    },
                  ],
                },
              ],
            },
          ],
        },
        { type: 'paragraph', content: [] },
      ],
    };

    const saved = docToMarkdown(doc);
    expect(saved).toContain('<br> ^empty-middle <!-- morrow:block-background:#124abc -->');
    expect(saved).toContain('<br> ^empty-end <!-- embed: no title --> <!-- align: center --> <!-- morrow:block-background:blue -->');
    expect(saved).toContain(
      '- <br> ^bullet-empty <!-- embed: no title --> <!-- align: center --> <!-- morrow:block-background:#f0a5d2 --> <!-- background: green -->',
    );
    expect(saved).toContain(
      '3. <br> ^ordered-empty <!-- embed: no title --> <!-- align: right --> <!-- morrow:block-background:purple --> <!-- background: yellow -->',
    );
    expect(saved).toContain('- [ ] <br> <!-- morrow:block-background:#c8eaf4 --> <!-- background: orange -->');
    expect(saved).toContain('  - <br> <!-- morrow:block-background:#1a2b3c --> <!-- background: red -->');
    expect(saved).not.toMatch(/^<!-- morrow:block-background:(?:#124abc|blue|#f0a5d2|purple|#c8eaf4|#1a2b3c) -->$/m);

    const reopened = markdownToDoc(saved);
    const savedAgain = docToMarkdown(reopened);
    expect(savedAgain).toBe(saved);
    expect(markdownToDoc(savedAgain)).toEqual(reopened);
    const nodes = (node: DocNode): DocNode[] => [node, ...(node.content ?? []).flatMap(nodes)];
    const all = nodes(reopened);
    expect(all.filter((node) => node.type === 'paragraph').map((node) => node.attrs?.backgroundColor).filter(Boolean))
      .toEqual(['#124abc', 'blue', '#f0a5d2', 'purple', '#c8eaf4', '#1a2b3c']);
    expect(all.filter((node) => node.type === 'listItem' || node.type === 'taskItem').map((node) => node.attrs?.backgroundColor).filter(Boolean))
      .toEqual(['green', 'yellow', 'orange', 'red']);
    expect(all.find((node) => node.type === 'bulletList')?.attrs?.backgroundColor).toBe('#112233');
    expect(all.find((node) => node.attrs?.blockId === 'empty-end')?.attrs).toMatchObject({
      backgroundColor: 'blue',
      align: 'center',
      embedTitle: false,
    });
    expect(all.find((node) => node.attrs?.blockId === 'bullet-empty')?.attrs).toMatchObject({
      backgroundColor: '#f0a5d2',
      align: 'center',
      embedTitle: false,
    });
    expect(all.find((node) => node.attrs?.blockId === 'ordered-empty')?.attrs).toMatchObject({
      backgroundColor: 'purple',
      align: 'right',
      embedTitle: false,
    });
  });

  it('keeps meaningful empty paragraph attributes and rejects attributes it cannot encode', () => {
    expect(docToMarkdown({ type: 'doc', content: [{ type: 'paragraph', content: [] }] })).toBe('');
    expect(() =>
      docToMarkdown({
        type: 'doc',
        content: [{ type: 'paragraph', attrs: { backgroundColor: 'beige' }, content: [] }],
      }),
    ).toThrow(/paragraph backgrounds/i);
    expect(() =>
      docToMarkdown({
        type: 'doc',
        content: [{ type: 'paragraph', attrs: { customState: 'kept?' }, content: [] }],
      }),
    ).toThrow(/cannot preserve/i);
  });

  it('refuses to serialize custom backgrounds on empty paragraphs with multiple or whitespace breaks', () => {
    const unsupportedContents: DocNode[][] = [
      [{ type: 'hardBreak' }, { type: 'hardBreak' }],
      [{ type: 'hardBreak' }, { type: 'hardBreak' }, { type: 'hardBreak' }],
      [text(' '), { type: 'hardBreak' }, text('  '), { type: 'hardBreak' }],
      [text(' ')],
    ];
    for (const content of unsupportedContents) {
      expect(() =>
        docToMarkdown({
          type: 'doc',
          content: [{ type: 'paragraph', attrs: { backgroundColor: '#124abc' }, content }],
        }),
      ).toThrow(/empty paragraph/i);
    }
  });

  it('round trips a picture set to one side as a comment above it', () => {
    const doc: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'image',
          attrs: { fileId: null, src: 'https://example.org/a.png', alt: 'a', width: 300, align: 'right' },
        },
      ],
    };
    const out = docToMarkdown(doc);
    expect(out).toBe('<!-- align: right -->\n![a|300](https://example.org/a.png)\n');
    expect(markdownToDoc(out).content![0]!.attrs?.align).toBe('right');
  });

  it('round trips lines and headings set in the middle, right or across as a comment above them', () => {
    const doc: DocNode = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2, align: 'center' }, content: [text('Title')] },
        { type: 'paragraph', attrs: { align: 'right' }, content: [text('Signed')] },
        { type: 'paragraph', attrs: { align: 'justify' }, content: [text('Long words')] },
        { type: 'paragraph', attrs: { align: 'left' }, content: [text('Plain')] },
      ],
    };
    const out = docToMarkdown(doc);
    expect(out).toBe(
      '<!-- align: center -->\n## Title\n\n<!-- align: right -->\nSigned\n\n<!-- align: justify -->\nLong words\n\nPlain\n',
    );
    const back = markdownToDoc(out).content!;
    expect(back.map((node) => node.attrs?.align ?? null)).toEqual(['center', 'right', 'justify', null]);
  });

  it('round trips websites shown in a page, bookmarks and link mentions', () => {
    const doc: DocNode = {
      type: 'doc',
      content: [
        { type: 'webEmbed', attrs: { src: 'https://example.org/widget?a=1&b=2', height: 500 } },
        {
          type: 'bookmark',
          attrs: { href: 'https://example.org/post', title: 'A post', description: 'What it is -- in short' },
        },
        {
          type: 'paragraph',
          content: [
            text('See '),
            { type: 'linkMention', attrs: { href: 'https://example.org/doc', title: 'The doc' } },
            text(' now'),
          ],
        },
      ],
    };
    const out = docToMarkdown(doc);
    expect(out).toBe(
      '<iframe src="https://example.org/widget?a=1&b=2" height="500"></iframe>\n\n' +
        '<!-- bookmark: What it is - in short -->\n[A post](https://example.org/post)\n\n' +
        'See [The doc](https://example.org/doc "mention") now\n',
    );
    const back = markdownToDoc(out).content!;
    expect(back[0]).toEqual({
      type: 'webEmbed',
      attrs: { src: 'https://example.org/widget?a=1&b=2', height: 500 },
    });
    expect(back[1]).toEqual({
      type: 'bookmark',
      attrs: { href: 'https://example.org/post', title: 'A post', description: 'What it is - in short' },
    });
    expect(back[2]!.content![1]).toEqual({
      type: 'linkMention',
      attrs: { href: 'https://example.org/doc', title: 'The doc' },
    });
  });

  it('round trips a date that runs to another and repeats, as obsidian tasks writes it', () => {
    const out = '- [ ] Trip [[2026-11-20]] 09:00 → [[2026-11-22]] 18:00 🔁 every week for 3 times now\n';
    const doc = markdownToDoc(out);
    const line = doc.content![0]!.content![0]!.content![0]!;
    expect(line.content![1]).toEqual({
      type: 'dateMention',
      attrs: {
        date: '2026-11-20',
        time: '09:00',
        end: '2026-11-22',
        endTime: '18:00',
        repeat: 'every week for 3 times',
      },
    });
    expect(docToMarkdown(doc)).toBe(out);
  });

  it('keeps a page shown without its title as a comment above the line', () => {
    const out = '<!-- embed: no title -->\n![[Notes]]\n';
    const doc = markdownToDoc(out);
    expect(doc.content![0]!.attrs?.embedTitle).toBe(false);
    expect(docToMarkdown(doc)).toBe(out);
  });

  it('keeps an html block drawn as a preview as a comment above it', () => {
    const out = '<!-- preview -->\n```html\n<p>Hi</p>\n```\n';
    const doc = markdownToDoc(out);
    expect(doc.content![0]!.type).toBe('codeBlock');
    expect(doc.content![0]!.attrs?.preview).toBe(true);
    expect(docToMarkdown(doc)).toBe(out);
  });

  it('keeps a list counted in letters, numbered in the file', () => {
    const item = (words: string) => ({ type: 'listItem', content: [p(text(words))] });
    const doc: DocNode = {
      type: 'doc',
      content: [{ type: 'orderedList', attrs: { start: 1, type: 'a' }, content: [item('One'), item('Two')] }],
    };
    const out = docToMarkdown(doc);
    expect(out).toBe('<!-- letters -->\n1. One\n2. Two\n');
    expect(markdownToDoc(out)).toEqual(doc);
  });

  it('leaves a comment with a colour it does not know alone', () => {
    const doc = markdownToDoc('<!-- background: mauve -->\nWords');
    expect(doc.content!.some((node) => node.attrs?.backgroundColor)).toBe(false);
  });

  it('maps exact palette HEX to presets and still snaps legacy short HEX to the nearest preset', () => {
    const doc = markdownToDoc(
      '<span style="color: #d44c47">official</span> and <span style="color: #d44">legacy</span>',
    );
    expect(doc.content![0]!.content!.map((node) => node.marks?.[0]?.attrs?.color)).toEqual([
      'red',
      undefined,
      'red',
    ]);
  });
});

describe('layout blocks', () => {
  it('keeps columns, a table of contents and dates through a save and load', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'tableOfContents' },
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Plan' }] },
        {
          type: 'columns',
          content: [
            { type: 'column', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Left' }] }] },
            {
              type: 'column',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'Right' }] },
                {
                  type: 'bulletList',
                  content: [
                    {
                      type: 'listItem',
                      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'item' }] }],
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Due ' },
            { type: 'dateMention', attrs: { date: '2026-10-20' } },
          ],
        },
      ],
    };
    const markdown = docToMarkdown(doc);
    expect(markdown).toContain('<!-- toc -->');
    expect(markdown).toContain('[[2026-10-20]]');
    expect(markdownToDoc(markdown)).toEqual(doc);
  });

  it('opens seven-column groups with empty columns and preserves legacy proportions', () => {
    const counts = [2, 3, 4, 5, 6, 7];
    for (const count of counts) {
      const columns = Array.from({ length: count }, (_, index) => {
        const body = index === count - 1 ? '' : `Column ${index + 1} ^column-${index + 1}`;
        return `<div data-column>\n\n${body}\n\n</div>`;
      });
      const source = `<div data-columns>\n${columns.join('\n')}\n</div>\n`;
      const doc = markdownToDoc(source);
      const group = doc.content?.[0];
      expect(group?.type).toBe('columns');
      expect(group?.content).toHaveLength(count);
      expect(group?.content?.[count - 1]?.content?.[0]?.type).toBe('paragraph');
      expect(docToMarkdown(doc)).toBe(source);
    }

    const widths = '14.1,14.1,14.1,14.1,14.1,14.7,14.8';
    const sevenColumns = Array.from(
      { length: 7 },
      (_, index) => `<div data-column>\n\nColumn ${index + 1} ^column-${index + 1}\n\n</div>`,
    );
    const weighted = `<div data-columns data-widths="${widths}">\n${sevenColumns.join('\n')}\n</div>\n`;
    const parsed = markdownToDoc(weighted);
    expect(parsed.content?.[0]?.attrs?.widths).toBe(widths);
    expect(docToMarkdown(parsed)).toBe(weighted);
  });
});

describe('block ids and anchors', () => {
  it('keeps an obsidian block id on its paragraph and writes it back the same', () => {
    const source = 'A thought worth linking to ^idea-1\n\n- [ ] A task ^task9\n\n^loose\n';
    const doc = markdownToDoc(source);
    expect(doc.content![0]).toEqual({
      type: 'paragraph',
      attrs: { blockId: 'idea-1' },
      content: [{ type: 'text', text: 'A thought worth linking to' }],
    });
    expect(docToMarkdown(doc)).toBe(source);
  });

  it('cuts out the block or the heading section an anchor points at', () => {
    const doc = markdownToDoc(
      '# Plan\n\nIntro\n\n## Goals\n\nShip it ^ship\n\n### Detail\n\nMore\n\n## Later\n\nAfter\n',
    );
    expect(anchorSlice(doc, '^ship')?.content?.[0]?.attrs?.blockId).toBe('ship');
    const goals = anchorSlice(doc, 'goals');
    expect(goals?.content?.map((node) => node.type)).toEqual([
      'heading',
      'paragraph',
      'heading',
      'paragraph',
    ]);
    expect(anchorSlice(doc, '^missing')).toBeNull();
  });
});

describe('things that used to change on a reload', () => {
  it('keeps the time written with a date', () => {
    const doc = markdownToDoc('Feed the cats [[2026-11-10]] 17:05 sharp');
    expect(doc.content![0]!.content).toEqual([
      { type: 'text', text: 'Feed the cats ' },
      { type: 'dateMention', attrs: { date: '2026-11-10', time: '17:05' } },
      { type: 'text', text: ' sharp' },
    ]);
    expect(docToMarkdown(doc)).toBe('Feed the cats [[2026-11-10]] 17:05 sharp\n');
  });

  it('keeps a date a date when that day has a note', () => {
    const doc = markdownToDoc('Feed the cats [[2026-11-10]]', { resolvePage: () => 'daily-note' });
    expect(doc.content![0]!.content![1]).toEqual({ type: 'dateMention', attrs: { date: '2026-11-10' } });
  });

  const files = {
    resolveFile: (href: string) => ({ fileId: href, name: href, image: href.endsWith('.png') }),
  };
  const settles = (markdown: string) => {
    let current = markdown;
    for (let i = 0; i < 3; i++)
      current = docToMarkdown(markdownToDoc(current, files), { filePath: (id) => id });
    return current;
  };

  it('keeps empty lines left between paragraphs', () => {
    const doc: DocNode = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'One' }] },
        { type: 'paragraph' },
        { type: 'paragraph' },
        { type: 'paragraph', content: [{ type: 'text', text: 'Two' }] },
        { type: 'paragraph' },
      ],
    };
    const markdown = docToMarkdown(doc);
    expect(markdown).toBe('One\n\n<br>\n\n<br>\n\nTwo\n');
    expect(markdownToDoc(markdown).content?.map((node) => (node.content ?? []).length)).toEqual([1, 0, 0, 1]);
  });

  it('keeps a picture in a nested bullet as a bullet, not a heading', () => {
    expect(settles('- parent\n  - ![](attachments/pic.png)\n')).toBe(
      '- parent\n  - ![](attachments/pic.png)\n',
    );
    expect(settles('- parent\n  - <br>\n  - b\n')).toBe('- parent\n  - <br>\n  - b\n');
  });
});

describe('table column widths', () => {
  it('keeps the widths columns were dragged to in a comment above the table', () => {
    const cell = (type: string, words: string, width?: number) => ({
      type,
      ...(width ? { attrs: { colwidth: [width] } } : {}),
      content: [{ type: 'paragraph', content: [{ type: 'text', text: words }] }],
    });
    const doc: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'table',
          content: [
            { type: 'tableRow', content: [cell('tableHeader', 'Name', 240), cell('tableHeader', 'Note')] },
            { type: 'tableRow', content: [cell('tableCell', 'Ada', 240), cell('tableCell', 'Hi')] },
          ],
        },
      ],
    };
    const out = docToMarkdown(doc);
    expect(out.startsWith('<!-- column-widths: 240 0 -->\n| Name | Note |')).toBe(true);
    expect(markdownToDoc(out)).toEqual(doc);
  });
});
