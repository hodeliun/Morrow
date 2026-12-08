// @vitest-environment happy-dom
import { Editor } from '@tiptap/core';
import { CellSelection } from '@tiptap/pm/tables';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DocNode } from '../../core/model';
import { markdownToDoc } from '../../core/markdown/parse';
import { docToMarkdown } from '../../core/markdown/serialize';
import { selectBlockRange } from './BlockSelect';
import { changeCase, setBlockBackground, setHeading, turnBlocks, turnInto } from './EditorMenus';
import { createExtensions } from './extensions';
import { tagDecorations } from './Extras';
import type { DecorationSet } from '@tiptap/pm/view';
import { BLOCK_ITEMS } from './SlashCommand';

// code blocks watch the vault's pages for bases, there is no vault open here
vi.mock('./bases', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  onPagesChange: () => () => {},
}));

const json = (target: Editor) => target.getJSON() as DocNode;

let editor: Editor | null = null;

function make(content: unknown): Editor {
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

// types text at the cursor the way a keyboard does, so input rules run
function type(target: Editor, text: string): void {
  for (const char of text) {
    const { from, to } = target.state.selection;
    const handled = target.view.someProp('handleTextInput', (handler) =>
      handler(target.view, from, to, char, () => target.state.tr.insertText(char, from, to)),
    );
    if (!handled) target.view.dispatch(target.state.tr.insertText(char, from, to));
  }
}

afterEach(() => {
  editor?.destroy();
  editor = null;
});

const p = (text: string) => ({ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] });

describe('the editor', () => {
  it('turns a line into a toggle titled with it when > is typed in front of it', () => {
    const target = make({ type: 'doc', content: [p('Shopping list')] });
    target.commands.setTextSelection(1);
    type(target, '> ');
    const toggle = json(target).content![0]!;
    expect(toggle.type).toBe('details');
    expect(toggle.content![0]!.type).toBe('detailsSummary');
    expect(toggle.content![0]!.content![0]!.text).toBe('Shopping list');
    const body = toggle.content![1]!.content!;
    expect(body).toHaveLength(1);
    expect(body[0]!.type).toBe('paragraph');
    expect(body[0]!.content ?? []).toEqual([]);
  });

  it('keeps a heading level when it becomes a toggle', () => {
    const target = make({
      type: 'doc',
      content: [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Plans' }] }],
    });
    target.commands.setTextSelection(1);
    type(target, '> ');
    const summary = json(target).content![0]!.content![0]!;
    expect(summary.attrs?.level).toBe(2);
    expect(summary.content![0]!.text).toBe('Plans');
  });

  it('makes a toggle title a heading with #', () => {
    const target = make({ type: 'doc', content: [p('Notes')] });
    target.commands.setTextSelection(1);
    type(target, '> ');
    type(target, '### ');
    const summary = json(target).content![0]!.content![0]!;
    expect(summary.attrs?.level).toBe(3);
    expect(summary.content![0]!.text).toBe('Notes');
  });

  it('keeps no empty line at the end of a page', () => {
    const target = make({ type: 'doc', content: [p('One'), { type: 'horizontalRule' }] });
    expect(json(target).content!.map((node) => node.type)).toEqual(['paragraph', 'horizontalRule']);
  });

  it('changes the case of words in a table cell', () => {
    const cell = (type: string, text: string) => ({ type, content: [p(text)] });
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'table',
          content: [
            { type: 'tableRow', content: [cell('tableHeader', 'Name'), cell('tableHeader', 'Note')] },
            { type: 'tableRow', content: [cell('tableCell', 'ada'), cell('tableCell', 'quiet')] },
          ],
        },
      ],
    });
    let start = 0;
    target.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === 'quiet') start = pos;
    });
    target.commands.setTextSelection({ from: start, to: start + 5 });
    changeCase(target, (text) => text.toUpperCase());
    expect(target.getText()).toContain('QUIET');
    // dragging across cells picks whole cells
    const cells: number[] = [];
    target.state.doc.descendants((node, pos) => {
      if (node.type.name === 'tableCell') cells.push(pos);
    });
    target.view.dispatch(
      target.state.tr.setSelection(CellSelection.create(target.state.doc, cells[0]!, cells[1]!)),
    );
    changeCase(target, (text) => text.toLowerCase());
    expect(target.getText()).toContain('quiet');
    expect(target.getText()).toContain('ada');
  });

  it('changes the case of every cell picked, not only the first', () => {
    const cell = (text: string) => ({ type: 'tableCell', content: [p(text)] });
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'table',
          content: [
            { type: 'tableRow', content: [cell('one'), cell('two')] },
            { type: 'tableRow', content: [cell('three'), cell('four')] },
          ],
        },
      ],
    });
    const cells: number[] = [];
    target.state.doc.descendants((node, pos) => {
      if (node.type.name === 'tableCell') cells.push(pos);
    });
    target.view.dispatch(
      target.state.tr.setSelection(CellSelection.create(target.state.doc, cells[0]!, cells[3]!)),
    );
    changeCase(target, (text) => text.toUpperCase());
    expect(target.getText()).toMatch(/ONE.*TWO.*THREE.*FOUR/s);
  });

  it('makes a toggle heading from the toolbar inside a toggle title', () => {
    const target = make({ type: 'doc', content: [p('Plans')] });
    target.commands.setTextSelection(1);
    type(target, '> ');
    target.commands.setTextSelection({ from: 2, to: 7 });
    setHeading(target, 2);
    expect(json(target).content![0]!.content![0]!.attrs?.level).toBe(2);
    setHeading(target, 2);
    expect(json(target).content![0]!.content![0]!.attrs?.level ?? null).toBeNull();
  });

  it('copies pictures with the words when blocks are picked in the margin', () => {
    const target = make({
      type: 'doc',
      content: [p('Before'), { type: 'image', attrs: { src: 'https://example.org/cat.png', alt: 'cat' } }],
    });
    selectBlockRange(target.view, { from: 0, to: target.state.doc.content.size });
    const data = new DataTransfer();
    const event = new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true });
    target.view.dom.dispatchEvent(event);
    expect(data.getData('text/plain')).toContain('Before');
    expect(data.getData('text/html')).toContain('cat.png');
  });

  it('keeps tag chips right while typing, updating only what changed', () => {
    const target = make({ type: 'doc', content: [p('Plan #garden and #home'), p('nothing'), p('#a #b')] });
    const shown = (set: DecorationSet) =>
      set
        .find()
        .map((item) => `${item.from}-${item.to}`)
        .sort()
        .join(' ');
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let step = 0; step < 400; step++) {
      const size = target.state.doc.content.size;
      const at = 1 + random(Math.max(1, size - 1));
      const action = random(6);
      target.commands.setTextSelection(Math.min(at, size - 1));
      if (action < 3) type(target, ['#', 'a', ' ', 'x', '#t'][random(5)]!);
      else if (action === 3)
        target.commands.deleteRange({ from: Math.max(1, at - 2), to: Math.min(at, size - 1) });
      else if (action === 4) target.commands.splitBlock();
      else target.commands.joinBackward();
      const plugin = target.state.plugins.find((item) =>
        (item as unknown as { key: string }).key.startsWith('tags'),
      );
      const live = (plugin ?? { getState: () => null }).getState(target.state) as DecorationSet | null;
      expect(live && shown(live)).toBe(shown(tagDecorations(target.state.doc)));
    }
  });
});

describe('turn into', () => {
  it('puts a line in the first of several columns', () => {
    for (const count of [2, 3, 4, 5, 6, 7] as const) {
      const target = make({ type: 'doc', content: [p('Left'), p('After')] });
      turnInto(target, 0, { kind: 'columns', count });
      const columns = json(target).content![0]!;
      expect(columns.type).toBe('columns');
      expect(columns.content).toHaveLength(count);
      expect(columns.content![0]!.content![0]!.content![0]!.text).toBe('Left');
      expect(json(target).content![1]!.content![0]!.text).toBe('After');
      target.destroy();
      if (editor === target) editor = null;
    }
  });

  it('turns nested siblings into columns without losing their text or changing unrelated siblings', () => {
    const column = (content: unknown[]) => ({ type: 'column', content });
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [column([p('Before'), p('Single'), p('Picked one'), p('Picked two'), p('After')]), column([p('Other')])],
        },
      ],
    });

    const positionOf = (text: string) => {
      let found = -1;
      target.state.doc.descendants((node, pos) => {
        if (node.isText && node.text === text) found = pos;
      });
      return found - 1;
    };
    const singlePos = positionOf('Single');
    turnInto(target, singlePos, { kind: 'columns', count: 6 });
    let nested = target.state.doc.child(0).child(0).child(1);
    expect(nested.type.name).toBe('columns');
    expect(nested.childCount).toBe(6);
    expect(nested.textContent).toBe('Single');

    const pickedFrom = positionOf('Picked one');
    const pickedTo = positionOf('Picked two') + target.state.doc.nodeAt(positionOf('Picked two'))!.nodeSize;
    turnBlocks(target, { from: pickedFrom, to: pickedTo }, { kind: 'columns', count: 7 });
    nested = target.state.doc.child(0).child(0).child(2);
    expect(nested.type.name).toBe('columns');
    expect(nested.childCount).toBe(7);
    expect(nested.child(0).textContent).toBe('Picked one');
    expect(nested.child(1).textContent).toBe('Picked two');
    expect(target.state.doc.textContent).toContain('Before');
    expect(target.state.doc.textContent).toContain('After');
    expect(target.state.doc.textContent).toContain('Other');
    target.state.doc.check();
  });

  it('leaves a block unchanged when its parent cannot contain a columns group', () => {
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'details',
          content: [
            { type: 'detailsSummary', content: [{ type: 'text', text: 'Title' }] },
            { type: 'detailsContent', content: [p('Body')] },
          ],
        },
      ],
    });
    const before = target.getJSON();
    turnInto(target, 1, { kind: 'columns', count: 6 });
    expect(target.getJSON()).toEqual(before);
  });

  it('makes a lettered list and a callout', () => {
    const target = make({ type: 'doc', content: [p('First'), p('Second')] });
    turnInto(target, 0, { kind: 'letteredList' });
    const list = json(target).content![0]!;
    expect(list.type).toBe('orderedList');
    expect(list.attrs?.type).toBe('a');
    const second = target.state.doc.child(0).nodeSize;
    turnInto(target, second, { kind: 'callout' });
    expect(json(target).content![1]!.type).toBe('callout');
  });

  it('colours the whole block rather than its words', () => {
    const target = make({ type: 'doc', content: [p('Shaded')] });
    setBlockBackground(target, [0], 'green');
    const line = json(target).content![0]!;
    expect(line.attrs?.backgroundColor).toBe('green');
    expect(line.content![0]!.marks).toBeUndefined();
    setBlockBackground(target, [0], null);
    expect(json(target).content![0]!.attrs?.backgroundColor ?? null).toBeNull();
  });

  it('applies, serializes, reopens, and undoes a custom paragraph HEX background', () => {
    const target = make({ type: 'doc', content: [p('Custom paragraph')] });
    setBlockBackground(target, [0], '#124abc');
    expect(json(target).content?.[0]?.attrs?.backgroundColor).toBe('#124abc');

    const saved = docToMarkdown(json(target));
    expect(saved).toBe('<!-- morrow:block-background:#124abc -->\nCustom paragraph\n');
    const reopened = markdownToDoc(saved);
    expect(reopened.content?.[0]?.attrs?.backgroundColor).toBe('#124abc');
    expect(reopened.content?.[0]?.content).toEqual(json(target).content?.[0]?.content);

    expect(target.commands.undo()).toBe(true);
    expect(json(target).content?.[0]?.attrs?.backgroundColor ?? null).toBeNull();
  });

  it('does not apply an unrepresentable custom HEX background to a details container', () => {
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'details',
          attrs: { open: true },
          content: [
            { type: 'detailsSummary', content: [{ type: 'text', text: 'Toggle' }] },
            { type: 'detailsContent', content: [p('Body')] },
          ],
        },
      ],
    });
    const before = json(target);

    setBlockBackground(target, [0], '#124abc');

    expect(json(target)).toEqual(before);
    expect(docToMarkdown(json(target))).not.toContain('morrow:block-background:#124abc');
  });

  it('applies custom HEX text and highlight marks and undoes both in one step', () => {
    const target = make({ type: 'doc', content: [p('Custom')] });
    target
      .chain()
      .setTextSelection({ from: 1, to: 7 })
      .setTextColor('#124abc')
      .setHighlightColor('#f0a5d2')
      .run();

    expect(json(target).content?.[0]?.content?.[0]?.marks).toEqual(
      expect.arrayContaining([
        { type: 'textColor', attrs: { color: '#124abc' } },
        { type: 'highlight', attrs: { color: '#f0a5d2' } },
      ]),
    );
    const saved = docToMarkdown(json(target));
    expect(saved).toContain(
      '<mark style="background: #f0a5d2"><span style="color: #124abc">Custom</span></mark>',
    );
    expect(docToMarkdown(markdownToDoc(saved))).toBe(saved);

    expect(target.commands.undo()).toBe(true);
    expect(json(target).content?.[0]?.content?.[0]?.marks).toBeUndefined();
  });

  it('keeps a custom heading background in its column and undoes without affecting its neighbor', () => {
    const target = make({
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
                  attrs: { level: 2, align: 'center' },
                  content: [{ type: 'text', text: 'Target' }],
                },
              ],
            },
            { type: 'column', content: [p('Neighbor')] },
          ],
        },
      ],
    });
    let headingPos = -1;
    target.state.doc.descendants((node, pos) => {
      if (node.type.name === 'heading') headingPos = pos;
    });
    expect(headingPos).toBeGreaterThanOrEqual(0);

    setBlockBackground(target, [headingPos], '#124abc');

    const heading = json(target).content?.[0]?.content?.[0]?.content?.[0];
    expect(heading?.attrs).toMatchObject({ level: 2, align: 'center', backgroundColor: '#124abc' });
    const headingDom = target.view.dom.querySelector('h2') as HTMLElement;
    expect(headingDom.classList.contains('block-bg-custom')).toBe(true);
    expect(headingDom.style.getPropertyValue('--block-bg')).toBe('#124abc');
    expect(json(target).content?.[0]?.content?.[1]?.content?.[0]?.attrs?.backgroundColor ?? null).toBeNull();
    const saved = docToMarkdown(json(target));
    expect(saved).toContain('<!-- morrow:block-background:#124abc -->\n<!-- align: center -->\n## Target');
    expect(docToMarkdown(markdownToDoc(saved))).toBe(saved);
    expect(markdownToDoc(saved).content?.[0]?.content?.[0]?.content?.[0]?.attrs?.backgroundColor).toBe(
      '#124abc',
    );

    expect(target.commands.undo()).toBe(true);
    expect(json(target).content?.[0]?.content?.[0]?.content?.[0]?.attrs?.backgroundColor ?? null).toBeNull();
    expect(json(target).content?.[0]?.content?.[1]?.content?.[0]?.content?.[0]?.text).toBe('Neighbor');
  });

  it('colours one item of a list on its own', () => {
    const item = (text: string) => ({ type: 'listItem', content: [p(text)] });
    const target = make({
      type: 'doc',
      content: [{ type: 'bulletList', content: [item('One'), item('Two')] }],
    });
    setBlockBackground(target, [1], 'red');
    const list = json(target).content![0]!;
    expect(list.attrs?.backgroundColor ?? null).toBeNull();
    expect(list.content![0]!.attrs?.backgroundColor).toBe('red');
    expect(list.content![1]!.attrs?.backgroundColor ?? null).toBeNull();
  });

  it('serializes backgrounds applied to empty bullet, ordered, and task items', () => {
    const emptyItem = (type: 'listItem' | 'taskItem', content: DocNode[] = []) => ({
      type,
      ...(type === 'taskItem' ? { attrs: { checked: false } } : {}),
      content: [{ type: 'paragraph', content }],
    });
    const target = make({
      type: 'doc',
      content: [
        { type: 'bulletList', content: [emptyItem('listItem')] },
        { type: 'orderedList', content: [emptyItem('listItem', [{ type: 'hardBreak' }])] },
        { type: 'taskList', content: [emptyItem('taskItem')] },
      ],
    });
    const positions: number[] = [];
    target.state.doc.descendants((node, pos) => {
      if (node.type.name === 'listItem' || node.type.name === 'taskItem') positions.push(pos);
    });
    expect(positions).toHaveLength(3);
    for (const pos of positions) setBlockBackground(target, [pos], '#123456');

    const saved = docToMarkdown(json(target));
    expect(saved.match(/<br> <!-- background: #123456 -->/g)).toHaveLength(3);
    const reopened = markdownToDoc(saved);
    const items: DocNode[] = [];
    const visit = (node: DocNode) => {
      if (node.type === 'listItem' || node.type === 'taskItem') items.push(node);
      node.content?.forEach(visit);
    };
    visit(reopened);
    expect(items.map((item) => item.attrs?.backgroundColor)).toEqual([
      '#123456',
      '#123456',
      '#123456',
    ]);
    expect(docToMarkdown(reopened)).toBe(saved);
  });

  it('refuses backgrounds on noncanonical empty list paragraphs without changing document or selection', () => {
    const shapes: Array<{ name: string; content: unknown[] }> = [
      { name: 'two hard breaks', content: [{ type: 'hardBreak' }, { type: 'hardBreak' }] },
      {
        name: 'three hard breaks',
        content: [{ type: 'hardBreak' }, { type: 'hardBreak' }, { type: 'hardBreak' }],
      },
      {
        name: 'whitespace around hard breaks',
        content: [
          { type: 'text', text: ' ' },
          { type: 'hardBreak' },
          { type: 'text', text: '  ' },
          { type: 'hardBreak' },
        ],
      },
      { name: 'whitespace only', content: [{ type: 'text', text: ' ' }] },
    ];
    const lists = [
      { listType: 'bulletList', itemType: 'listItem' },
      { listType: 'orderedList', itemType: 'listItem' },
      { listType: 'taskList', itemType: 'taskItem' },
    ] as const;

    for (const shape of shapes) {
      for (const { listType, itemType } of lists) {
        const target = make({
          type: 'doc',
          content: [
            {
              type: listType,
              content: [
                {
                  type: itemType,
                  ...(itemType === 'taskItem' ? { attrs: { checked: false } } : {}),
                  content: [{ type: 'paragraph', content: shape.content }],
                },
              ],
            },
          ],
        });
        const before = json(target);
        const selection = target.state.selection.toJSON();
        const beforeMarkdown = docToMarkdown(before);
        const positions: number[] = [];
        target.state.doc.descendants((node, pos) => {
          if (
            node.type.name === listType ||
            node.type.name === itemType ||
            node.type.name === 'paragraph'
          ) {
            positions.push(pos);
          }
        });
        expect(positions).toHaveLength(3);
        for (const pos of positions) {
          setBlockBackground(target, [pos], '#124abc');
          expect(json(target), `${listType}, ${shape.name}, node at ${pos}`).toEqual(before);
          expect(target.state.selection.toJSON()).toEqual(selection);
          expect(docToMarkdown(json(target))).toBe(beforeMarkdown);
        }
        target.destroy();
        editor = null;
      }
    }
  });

  it('keeps explicit list item colours when setting or clearing the container background', () => {
    const item = (text: string, backgroundColor?: string) => ({
      type: 'listItem',
      ...(backgroundColor ? { attrs: { backgroundColor } } : {}),
      content: [p(text)],
    });
    const target = make({
      type: 'doc',
      content: [{ type: 'bulletList', content: [item('One', '#124abc'), item('Two', 'green')] }],
    });

    setBlockBackground(target, [0], '#f0a5d2');
    expect(json(target).content?.[0]?.attrs?.backgroundColor).toBe('#f0a5d2');
    expect(json(target).content?.[0]?.content?.map((node) => node.attrs?.backgroundColor)).toEqual([
      '#124abc',
      'green',
    ]);

    setBlockBackground(target, [0], null);
    expect(json(target).content?.[0]?.attrs?.backgroundColor ?? null).toBeNull();
    expect(json(target).content?.[0]?.content?.map((node) => node.attrs?.backgroundColor)).toEqual([
      '#124abc',
      'green',
    ]);
  });

  it('starts a lettered list from a. and a space', () => {
    const target = make({ type: 'doc', content: [p('')] });
    target.commands.setTextSelection(1);
    type(target, 'a. ');
    expect(json(target).content![0]!.attrs?.type).toBe('a');
  });
});

describe('nested lists', () => {
  const item = (text: string, ...nested: unknown[]) => ({ type: 'listItem', content: [p(text), ...nested] });
  const list = (...items: unknown[]) => ({ type: 'bulletList', content: items });
  const press = (target: Editor, key: string) => {
    const event = new KeyboardEvent('keydown', { key });
    target.view.someProp('handleKeyDown', (handler) => handler(target.view, event));
  };
  const endOf = (target: Editor, text: string) => {
    let at = 0;
    target.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === text) at = pos + node.nodeSize;
    });
    return at;
  };

  // the json without the attributes that are all empty, to compare the shape
  const shape = (node: DocNode): unknown => ({
    type: node.type,
    ...(node.text !== undefined ? { text: node.text } : {}),
    ...(node.content?.length ? { content: node.content.map(shape) } : {}),
  });
  const plain = (doc: unknown) => shape(doc as DocNode);

  it('indents the new line, not the item under it, when tab is pressed between them', () => {
    const target = make({ type: 'doc', content: [list(item('One', list(item('Two'))))] });
    target.commands.setTextSelection(endOf(target, 'One'));
    press(target, 'Enter');
    press(target, 'Tab');
    expect(shape(json(target))).toEqual(
      plain({ type: 'doc', content: [list(item('One', list(item(''), item('Two'))))] }),
    );
    // the cursor stays on the line that moved
    expect(target.state.selection.$from.parent.content.size).toBe(0);
    expect(target.state.selection.$from.depth).toBe(5);
  });

  it('takes the new line away again with backspace or delete, keeping the item under it', () => {
    for (const key of ['Backspace', 'Delete']) {
      const target = make({ type: 'doc', content: [list(item('One', list(item('Two'))))] });
      target.commands.setTextSelection(endOf(target, 'One'));
      press(target, 'Enter');
      press(target, key);
      expect(shape(json(target))).toEqual(
        plain({ type: 'doc', content: [list(item('One', list(item('Two'))))] }),
      );
      target.destroy();
    }
  });
});

describe('home and end', () => {
  it('move to the start and end of the line, and shift selects', () => {
    const target = make({ type: 'doc', content: [p('Hello world'), p('Next')] });
    target.commands.setTextSelection(4);
    const press = (key: string, shiftKey = false, ctrlKey = false) =>
      target.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, ctrlKey, bubbles: true }));
    press('End');
    expect(target.state.selection.head).toBe(12);
    press('Home', true);
    expect(target.state.selection.from).toBe(1);
    expect(target.state.selection.to).toBe(12);
    press('End', false, true);
    expect(target.state.selection.head).toBe(target.state.doc.content.size - 1);
  });
});

describe('the / and @ menus', () => {
  const active = (target: Editor, name: string) => {
    const plugin = target.state.plugins.find((entry) =>
      (entry as unknown as { key: string }).key.startsWith(name),
    );
    return Boolean((plugin?.getState(target.state) as { active?: boolean } | undefined)?.active);
  };

  it('stay away after a space or words that match nothing', () => {
    for (const [char, key] of [
      ['/', 'slashCommand'],
      ['@', 'dateMentionSuggestion'],
    ] as const) {
      const target = make({ type: 'doc', content: [p('')] });
      target.commands.setTextSelection(1);
      type(target, `${char}to`);
      expect(active(target, key)).toBe(true);
      type(target, 'qqzz');
      expect(active(target, key)).toBe(false);
      target.commands.setContent({ type: 'doc', content: [p('')] });
      target.commands.setTextSelection(1);
      type(target, `a ${char} b`);
      expect(active(target, key)).toBe(false);
      // coming back to it later doesn't open it either
      target.commands.setTextSelection(6);
      expect(active(target, key)).toBe(false);
      target.destroy();
    }
  });
});

describe('dates with a time', () => {
  it('reads a time typed after a date', async () => {
    const { typedTime } = await import('./Structure');
    expect(typedTime('today 17:05')).toEqual({ rest: 'today', time: '17:05' });
    expect(typedTime('friday 5pm')).toEqual({ rest: 'friday', time: '17:00' });
    expect(typedTime('next 5')).toBeNull();
    expect(typedTime('today 25:00')).toBeNull();
  });
});

describe('finding words in a folded toggle', () => {
  it('opens the toggle to show the match', async () => {
    const { setFindQuery } = await import('./Blocks');
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'details',
          attrs: { open: false },
          content: [
            { type: 'detailsSummary', content: [{ type: 'text', text: 'Title' }] },
            { type: 'detailsContent', content: [p('hidden treasure')] },
          ],
        },
      ],
    });
    setFindQuery(target.state, target.view.dispatch, 'treasure');
    expect(json(target).content![0]!.attrs?.open).toBe(true);
  });
});

describe('pasting a list', () => {
  it('fills the empty line it is pasted on rather than going under it', () => {
    const item = (text: string) => ({ type: 'listItem', content: [p(text)] });
    const target = make({
      type: 'doc',
      content: [p('Above'), p(''), p('Below'), { type: 'bulletList', content: [item('One'), item('Two')] }],
    });
    const list = target.state.doc.child(3);
    const at =
      target.state.doc.child(0).nodeSize +
      target.state.doc.child(1).nodeSize +
      target.state.doc.child(2).nodeSize;
    // copied from inside the list, the way selecting its items and copying gives it
    const slice = target.state.doc.slice(at + 2, at + list.nodeSize - 2);
    target.commands.setTextSelection(target.state.doc.child(0).nodeSize + 1);
    const handled = target.view.someProp('handlePaste', (handler) =>
      handler(target.view, new Event('paste') as ClipboardEvent, slice),
    );
    if (!handled) target.view.dispatch(target.state.tr.replaceSelection(slice));
    const types = json(target).content!.map((node) => node.type);
    expect(types.slice(0, 3)).toEqual(['paragraph', 'bulletList', 'paragraph']);
    expect(json(target).content![1]!.content![0]!.content![0]!.content![0]!.text).toBe('One');
  });
});

describe('copying from inside a toggle', () => {
  it('pastes the copied line, not a new toggle around it', async () => {
    const { unwrapHolders } = await import('./MarkdownPaste');
    const target = make({
      type: 'doc',
      content: [
        p('Above'),
        {
          type: 'details',
          content: [
            { type: 'detailsSummary', content: [{ type: 'text', text: 'Title' }] },
            { type: 'detailsContent', content: [p('Inside one'), p('Inside two')] },
          ],
        },
      ],
    });
    let from = 0;
    let to = 0;
    target.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === 'Inside one') from = pos;
      if (node.isText && node.text === 'Inside two') to = pos + node.nodeSize;
    });
    const slice = unwrapHolders(target.state.doc.slice(from, to));
    expect(slice.content.firstChild!.type.name).toBe('paragraph');
    target.commands.setTextSelection(3);
    target.view.dispatch(target.state.tr.replaceSelection(slice));
    expect(json(target).content!.filter((node) => node.type === 'details')).toHaveLength(1);
  });
});

describe('turning a line into a toggle', () => {
  it('folds the blocks under it into the toggle, stopping at the next heading of any level', () => {
    const heading = (level: number, text: string) => ({
      type: 'heading',
      attrs: { level },
      content: [{ type: 'text', text }],
    });
    const target = make({
      type: 'doc',
      content: [
        heading(2, 'Plans'),
        p('One'),
        heading(3, 'Detail'),
        p('Two'),
        heading(2, 'Next'),
        p('Three'),
      ],
    });
    turnInto(target, 0, { kind: 'toggle', level: 2 });
    const doc = json(target);
    expect(doc.content!.map((node) => node.type)).toEqual([
      'details',
      'heading',
      'paragraph',
      'heading',
      'paragraph',
    ]);
    const inside = doc.content![0]!.content![1]!.content!.map((node) => node.type);
    expect(inside).toEqual(['paragraph']);
    expect(doc.content![0]!.attrs?.open).toBe(false);
  });
});

describe('turning several blocks at once', () => {
  it('turns every selected item of a list into a checklist', async () => {
    const { selectedTextBlocks } = await import('./BlockHandle');
    const { turnBlocks } = await import('./EditorMenus');
    const item = (text: string) => ({ type: 'listItem', content: [p(text)] });
    const target = make({
      type: 'doc',
      content: [{ type: 'bulletList', content: [item('One'), item('Two'), item('Three')] }],
    });
    target.commands.setTextSelection({ from: 3, to: target.state.doc.content.size - 3 });
    const range = selectedTextBlocks(target.state)!;
    expect(range).not.toBeNull();
    turnBlocks(target, range, { kind: 'taskList' });
    const doc = json(target);
    expect(doc.content!.map((node) => node.type)).toEqual(['taskList']);
    expect(doc.content![0]!.content).toHaveLength(3);
  });
});

describe('turning several lines at once', () => {
  it('makes one list of them', async () => {
    const { selectedTextBlocks } = await import('./BlockHandle');
    const { turnBlocks } = await import('./EditorMenus');
    const target = make({ type: 'doc', content: [p('One'), p('Two'), p('Three')] });
    target.commands.setTextSelection({ from: 2, to: target.state.doc.content.size - 2 });
    turnBlocks(target, selectedTextBlocks(target.state)!, { kind: 'bulletList' });
    const doc = json(target);
    expect(doc.content!.map((node) => node.type)).toEqual(['bulletList']);
    expect(doc.content![0]!.content).toHaveLength(3);
  });
});

describe('blocks inside columns', () => {
  it('turn on their own, inside a toggle in a column too', () => {
    const item = (text: string) => ({ type: 'listItem', content: [p(text)] });
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [
            {
              type: 'column',
              content: [
                {
                  type: 'details',
                  attrs: { open: true },
                  content: [
                    { type: 'detailsSummary', content: [{ type: 'text', text: 'Title' }] },
                    {
                      type: 'detailsContent',
                      content: [{ type: 'bulletList', content: [item('Buy milk')] }],
                    },
                  ],
                },
              ],
            },
            { type: 'column', content: [p('Right')] },
          ],
        },
      ],
    });
    let at = 0;
    target.state.doc.descendants((node, pos) => {
      if (node.type.name === 'listItem') at = pos;
    });
    turnInto(target, at, { kind: 'taskList' });
    const toggle = json(target).content![0]!.content![0]!.content![0]!;
    expect(toggle.type).toBe('details');
    expect(toggle.content![1]!.content![0]!.type).toBe('taskList');
  });
});

describe('dragging a block by its handle', () => {
  it('moves a rich block between columns without losing its drag source or destination', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const target = new Editor({
      element: host,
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
      content: {
        type: 'doc',
        content: [
          {
            type: 'columns',
            content: [
              {
                type: 'column',
                content: [
                  {
                    type: 'blockquote',
                    content: [
                      {
                        type: 'paragraph',
                        content: [{ type: 'text', text: 'Rich block', marks: [{ type: 'bold' }] }],
                      },
                    ],
                  },
                ],
              },
              { type: 'column', content: [p('Destination')] },
            ],
          },
        ],
      } as never,
    });
    editor = target;
    const initialMarkdown = docToMarkdown(json(target));
    let documentChanges = 0;
    target.on('transaction', ({ transaction }) => {
      if (transaction.docChanged) documentChanges++;
    });

    const rect = (element: HTMLElement, left: number, top: number, width: number, height: number) =>
      Object.defineProperty(element, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({
          x: left,
          y: top,
          left,
          top,
          right: left + width,
          bottom: top + height,
          width,
          height,
          toJSON: () => ({}),
        }),
      });
    const wrapper = target.view.dom.querySelector<HTMLElement>('.columns-editor')!;
    const grid = wrapper.querySelector<HTMLElement>('.columns')!;
    const columns = Array.from(grid.querySelectorAll<HTMLElement>(':scope > .column'));
    const source = columns[0]!.querySelector<HTMLElement>('blockquote')!;
    const destination = columns[1]!.querySelector<HTMLElement>('p')!;
    rect(target.view.dom, 0, 0, 600, 240);
    rect(wrapper, 0, 0, 600, 200);
    rect(grid, 0, 0, 600, 200);
    rect(columns[0]!, 0, 0, 286, 180);
    rect(columns[1]!, 314, 0, 286, 180);
    rect(source, 0, 8, 286, 48);
    rect(destination, 314, 90, 286, 36);

    let destinationPosition = -1;
    target.state.doc.descendants((node, position) => {
      if (node.type.name === 'paragraph' && node.textContent === 'Destination') {
        destinationPosition = position;
        return false;
      }
      return true;
    });
    target.view.posAtCoords = () => ({ pos: destinationPosition, inside: -1 });
    source.dispatchEvent(new MouseEvent('mousemove', { clientX: 100, clientY: 20, bubbles: true }));

    const handle = host.querySelector<HTMLButtonElement>('.block-handle');
    if (!handle) throw new Error('The rich block handle was not mounted.');
    handle.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 61, clientX: 100, clientY: 20, bubbles: true }),
    );
    window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 61, clientX: 380, clientY: 105, bubbles: true }));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(target.view.dom.querySelector('blockquote.is-drag-source')).not.toBeNull();
    expect(document.querySelector<HTMLElement>('.block-drop-line')?.style.display).toBe('block');
    expect(docToMarkdown(json(target))).toBe(initialMarkdown);
    expect(documentChanges).toBe(0);

    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 62, clientX: 380, clientY: 105, bubbles: true }));
    expect(target.view.dom.querySelector('blockquote.is-drag-source')).not.toBeNull();
    expect(document.querySelector<HTMLElement>('.block-drop-line')?.style.display).toBe('block');
    expect(documentChanges).toBe(0);

    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 61, clientX: 380, clientY: 105, bubbles: true }));
    expect(target.view.dom.querySelector('blockquote.is-drag-source')).toBeNull();
    expect(document.querySelector('.block-drag-ghost')).toBeNull();
    expect(document.querySelector('.block-drop-line')).toBeNull();
    const group = target.state.doc.firstChild!;
    expect(group.child(1).firstChild?.type.name).toBe('blockquote');
    expect(group.child(1).firstChild?.textContent).toBe('Rich block');
    expect(group.child(0).textContent).not.toContain('Rich block');
    expect(group.child(1).textContent).toContain('Destination');
    expect(documentChanges).toBe(1);
    expect(target.commands.undo()).toBe(true);
    expect(docToMarkdown(json(target))).toBe(initialMarkdown);
    host.remove();
  });
  it('clears a rich block drag and prevents its drop when the editor becomes read-only', async () => {
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [
            {
              type: 'column',
              content: [
                {
                  type: 'blockquote',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Rich source' }] }],
                },
              ],
            },
            { type: 'column', content: [p('Destination')] },
          ],
        },
      ],
    });
    const initial = json(target);
    const initialMarkdown = docToMarkdown(initial);
    let documentChanges = 0;
    target.on('transaction', ({ transaction }) => {
      if (transaction.docChanged) documentChanges++;
    });
    const rect = (element: HTMLElement, left: number, top: number, width: number, height: number) =>
      Object.defineProperty(element, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({
          x: left,
          y: top,
          left,
          top,
          right: left + width,
          bottom: top + height,
          width,
          height,
          toJSON: () => ({}),
        }),
      });
    const wrapper = target.view.dom.querySelector<HTMLElement>('.columns-editor')!;
    const grid = wrapper.querySelector<HTMLElement>('.columns')!;
    const columns = Array.from(grid.querySelectorAll<HTMLElement>(':scope > .column'));
    const source = columns[0]!.querySelector<HTMLElement>('blockquote')!;
    const destination = columns[1]!.querySelector<HTMLElement>('p')!;
    rect(target.view.dom, 0, 0, 600, 240);
    rect(wrapper, 0, 0, 600, 200);
    rect(grid, 0, 0, 600, 200);
    rect(columns[0]!, 0, 0, 286, 180);
    rect(columns[1]!, 314, 0, 286, 180);
    rect(source, 0, 8, 286, 48);
    rect(destination, 314, 90, 286, 36);

    let destinationPosition = -1;
    target.state.doc.descendants((node, position) => {
      if (node.type.name === 'paragraph' && node.textContent === 'Destination') {
        destinationPosition = position;
        return false;
      }
      return true;
    });
    target.view.posAtCoords = () => ({ pos: destinationPosition, inside: -1 });
    source.dispatchEvent(new MouseEvent('mousemove', { clientX: 100, clientY: 20, bubbles: true }));
    const handle = target.view.dom.parentElement?.querySelector<HTMLButtonElement>('.block-handle');
    if (!handle) throw new Error('The rich block handle was not mounted.');
    handle.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 301, clientX: 100, clientY: 20, bubbles: true }),
    );
    window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 301, clientX: 380, clientY: 105, bubbles: true }));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(source.classList.contains('is-drag-source')).toBe(true);
    expect(document.querySelector<HTMLElement>('.block-drop-line')?.style.display).toBe('block');
    expect(docToMarkdown(json(target))).toBe(initialMarkdown);
    expect(documentChanges).toBe(0);

    target.setEditable(false);

    expect(source.classList.contains('is-drag-source')).toBe(false);
    expect(document.querySelector('.block-drag-ghost')).toBeNull();
    expect(document.querySelector('.block-drop-line')).toBeNull();
    expect(document.documentElement.classList.contains('is-dragging-blocks')).toBe(false);
    expect(json(target)).toEqual(initial);
    expect(docToMarkdown(json(target))).toBe(initialMarkdown);
    expect(documentChanges).toBe(0);

    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 301, clientX: 380, clientY: 105, bubbles: true }));
    expect(json(target)).toEqual(initial);
    expect(documentChanges).toBe(0);
  });
  it('clears the visual source on cancel, selection change and pane teardown', async () => {
    const target = make({ type: 'doc', content: [p('Source'), p('Destination')] });
    const source = target.view.dom.querySelector<HTMLElement>('p')!;
    const handle = target.view.dom.parentElement?.querySelector<HTMLButtonElement>('.block-handle');
    if (!handle) throw new Error('The block handle was not mounted.');
    const initial = json(target);
    const initialMarkdown = docToMarkdown(initial);
    let documentChanges = 0;
    target.on('transaction', ({ transaction }) => {
      if (transaction.docChanged) documentChanges++;
    });
    const beginDrag = async () => {
      source.dispatchEvent(new MouseEvent('mousemove', { clientX: 0, clientY: 0, bubbles: true }));
      handle.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: 0, clientY: 0, bubbles: true }));
      window.dispatchEvent(new PointerEvent('pointermove', { clientX: 30, clientY: 30, bubbles: true }));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(source.classList.contains('is-drag-source')).toBe(true);
    };
    const expectCleared = () => {
      expect(source.classList.contains('is-drag-source')).toBe(false);
      expect(document.querySelector('.block-drag-ghost')).toBeNull();
      expect(document.querySelector('.block-drop-line')).toBeNull();
      expect(document.documentElement.classList.contains('is-dragging-blocks')).toBe(false);
      expect(json(target)).toEqual(initial);
      expect(docToMarkdown(json(target))).toBe(initialMarkdown);
      expect(documentChanges).toBe(0);
    };

    await beginDrag();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expectCleared();

    await beginDrag();
    window.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true }));
    expectCleared();

    await beginDrag();
    target.commands.setTextSelection(2);
    expectCleared();

    await beginDrag();
    target.destroy();
    if (editor === target) editor = null;
    expect(document.querySelector('.block-drag-ghost')).toBeNull();
    expect(document.querySelector('.block-drop-line')).toBeNull();
    expect(document.documentElement.classList.contains('is-dragging-blocks')).toBe(false);
  });
  it('moves the block to where the pointer lets go', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const target = new Editor({
      element: host,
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
      content: { type: 'doc', content: [p('One'), p('Two'), p('Three')] } as never,
    });
    editor = target;
    // the page has no layout here, every block sits at the top, so the pointer is over the first
    target.view.dom.parentElement!.dispatchEvent(
      new MouseEvent('mousemove', { clientX: 0, clientY: 0, bubbles: true }),
    );
    const end = target.state.doc.content.size;
    target.view.posAtCoords = () => ({ pos: end, inside: -1 });
    const handle = host.querySelector<HTMLElement>('.block-handle')!;
    handle.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, clientX: 0, clientY: 0, bubbles: true }),
    );
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 40, clientY: 40, bubbles: true }));
    expect(document.querySelector('.block-drag-ghost')?.textContent).toBe('One');
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    window.dispatchEvent(new PointerEvent('pointerup', { clientX: 40, clientY: 40, bubbles: true }));
    expect(json(target).content!.map((node) => node.content![0]!.text)).toEqual(['Two', 'Three', 'One']);
    expect(document.querySelector('.block-drag-ghost')).toBeNull();
    host.remove();
  });
  it('keeps a pending block drag with the pointer that pressed its handle first', () => {
    const target = make({ type: 'doc', content: [p('One'), p('Two'), p('Three')] });
    const initial = json(target);
    const end = target.state.doc.content.size;
    target.view.posAtCoords = () => ({ pos: end, inside: -1 });
    const host = target.view.dom.parentElement!;
    const source = target.view.dom.querySelector<HTMLElement>('p')!;
    source.dispatchEvent(new MouseEvent('mousemove', { clientX: 0, clientY: 0, bubbles: true }));
    const handle = host.querySelector<HTMLButtonElement>('.block-handle');
    if (!handle) throw new Error('The block handle was not mounted.');

    handle.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 201, clientX: 0, clientY: 0, bubbles: true }),
    );
    handle.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 202, clientX: 0, clientY: 0, bubbles: true }),
    );
    window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 202, clientX: 40, clientY: 40, bubbles: true }));
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 202, clientX: 40, clientY: 40, bubbles: true }));

    expect(json(target)).toEqual(initial);
    expect(source.classList.contains('is-drag-source')).toBe(false);
    expect(document.querySelector('.block-drag-ghost')).toBeNull();
    expect(document.querySelector('.block-drop-line')).toBeNull();

    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 201, clientX: 40, clientY: 40, bubbles: true }));
    expect(json(target)).toEqual(initial);
  });
});

describe('pasting words and pictures from another app', () => {
  it('keeps a picture word or libreoffice put on the clipboard as a file', async () => {
    const { DOMParser: PmParser } = await import('@tiptap/pm/model');
    const target = make({ type: 'doc', content: [p('')] });
    const html = new window.DOMParser().parseFromString(
      '<p>Before</p><img src="file:///C:/Users/me/AppData/Local/Temp/msohtmlclip1/01/clip_image001.png"><p>After</p>',
      'text/html',
    );
    const doc = PmParser.fromSchema(target.schema).parse(html.body);
    const types: string[] = [];
    doc.forEach((node) => types.push(node.type.name));
    expect(types).toEqual(['paragraph', 'image', 'paragraph']);
    expect(String(doc.child(1).attrs.src)).toMatch(/^file:\/\/\//);
  });
});

describe('picking words in several places', () => {
  it('copies every piece kept with ctrl, in page order', async () => {
    const { allPieces, keepPiece, piecesForClipboard } = await import('./MultiSelect');
    const target = make({ type: 'doc', content: [p('Alpha beta'), p('Gamma delta'), p('Epsilon')] });
    // "beta" picked first, then "Epsilon" with ctrl held
    target.view.dispatch(keepPiece(target.state.tr, { from: 7, to: 11 }, target.state));
    const end = target.state.doc.content.size - 1;
    target.commands.setTextSelection({ from: end - 7, to: end });
    const pieces = allPieces(target.state);
    expect(pieces).toHaveLength(2);
    expect(piecesForClipboard(target.view, pieces).text).toBe('beta\nEpsilon');
    // an edit lets the kept pieces go
    target.commands.insertContent('!');
    expect(allPieces(target.state)).toHaveLength(0);
  });
});

describe('columns', () => {
  it('creates six and seven columns between existing groups with the cursor in the new first column', () => {
    const column = (text: string) => ({ type: 'column', content: [p(text)] });
    const group = (left: string, right: string) => ({
      type: 'columns',
      content: [column(left), column(right)],
    });

    for (const count of [6, 7] as const) {
      const target = make({
        type: 'doc',
        content: [group('Before', 'Before right'), p(''), group('After left', 'After')],
      });
      const insertion = target.state.doc.child(0).nodeSize + 1;
      target.commands.setTextSelection(insertion);
      expect(target.commands.setColumns(count)).toBe(true);

      const columns = json(target).content!.filter((node) => node.type === 'columns');
      expect(columns).toHaveLength(3);
      expect(columns[1]!.content).toHaveLength(count);
      expect(target.state.doc.textContent).toContain('Before');
      expect(target.state.doc.textContent).toContain('After');
      expect(target.state.selection.$from.parent.type.name).toBe('paragraph');
      const selectedGroup = Array.from({ length: target.state.selection.$from.depth }, (_, index) =>
        target.state.selection.$from.node(index + 1),
      ).find((node) => node.type.name === 'columns');
      expect(selectedGroup?.childCount).toBe(count);
      target.state.doc.check();

      target.commands.insertContent('New first-column text');
      expect(json(target).content![1]!.content![0]!.content![0]!.content![0]!.text).toBe(
        'New first-column text',
      );
      target.destroy();
      if (editor === target) editor = null;
    }
  });

  it('inserts slash columns after anchored prefixes at the root and inside another layout', () => {
    for (const count of [2, 3, 4, 5, 6, 7] as const) {
      const command = BLOCK_ITEMS.find((item) => item.id === `columns${count}`)!;
      for (const location of ['root', 'nested'] as const) {
        const anchorId = `${location}-anchor-${count}`;
        const prefix = {
          type: 'paragraph',
          attrs: { blockId: anchorId },
          content: [{ type: 'text', text: 'Prefix /col suffix' }],
        };
        const content =
          location === 'root'
            ? [prefix]
            : [
                {
                  type: 'columns',
                  content: [
                    { type: 'column', content: [p('Earlier paragraph'), prefix] },
                    { type: 'column', content: [p('Other column')] },
                  ],
                },
              ];
        const target = make({ type: 'doc', content });
        let slashFrom = -1;
        target.state.doc.descendants((node, pos) => {
          if (node.isText && node.text === 'Prefix /col suffix') slashFrom = pos + node.text.indexOf('/col');
        });
        target.commands.setTextSelection(slashFrom + 4);
        command.run(target, { from: slashFrom, to: slashFrom + 4 }, { createChild: () => null });

        const newGroups: Array<typeof target.state.doc> = [];
        const anchorBlocks: Array<typeof target.state.doc> = [];
        target.state.doc.descendants((node) => {
          if (node.type.name === 'columns' && node.childCount === count && node.child(0).textContent === '')
            newGroups.push(node);
          if (node.attrs.blockId === anchorId) anchorBlocks.push(node);
        });
        expect(newGroups).toHaveLength(1);
        expect(newGroups[0]!.childCount).toBe(count);
        expect(newGroups[0]!.child(0).firstChild?.attrs.blockId).toBeNull();
        expect(anchorBlocks).toHaveLength(1);
        expect(anchorBlocks[0]!.textContent).toBe('Prefix ');
        const suffixBlocks: Array<typeof target.state.doc> = [];
        target.state.doc.descendants((node) => {
          if (node.type.name === 'paragraph' && node.textContent === ' suffix') suffixBlocks.push(node);
        });
        expect(suffixBlocks).toHaveLength(1);
        expect(suffixBlocks[0]!.attrs.blockId).toBeNull();
        if (location === 'nested') {
          expect(target.state.doc.textContent).toContain('Earlier paragraph');
          expect(target.state.doc.textContent).toContain('Other column');
        }
        expect(target.state.doc.textContent).not.toContain('/col');

        const serialized = docToMarkdown(json(target));
        expect(serialized.match(new RegExp(`\\^${anchorId}`, 'g'))).toHaveLength(1);
        const reopened = markdownToDoc(serialized);
        const roundTripAnchors: string[] = [];
        let roundTripGroupCount = 0;
        const nodeText = (node: DocNode): string =>
          typeof node.text === 'string' ? node.text : (node.content ?? []).map(nodeText).join('');
        const visit = (node: DocNode) => {
          if (node.attrs?.blockId === anchorId) {
            roundTripAnchors.push(nodeText(node));
          }
          if (
            node.type === 'columns' &&
            node.content?.length === count &&
            node.content[0] &&
            nodeText(node.content[0]) === ''
          ) {
            roundTripGroupCount++;
          }
          node.content?.forEach(visit);
        };
        visit(reopened);
        expect(roundTripAnchors).toEqual(['Prefix ']);
        expect(roundTripGroupCount).toBe(1);
        expect(JSON.stringify(reopened)).toContain('suffix');

        const selectedGroup = Array.from(
          { length: target.state.selection.$from.depth },
          (_, index) => target.state.selection.$from.node(index + 1),
        )
          .filter((node) => node.type.name === 'columns')
          .at(-1);
        expect(selectedGroup?.childCount).toBe(count);
        target.commands.insertContent('Typed into the first column');
        const firstColumnText: string[] = [];
        target.state.doc.descendants((node) => {
          if (
            node.type.name === 'columns' &&
            node.childCount === count &&
            node.child(0).textContent === 'Typed into the first column'
          )
            firstColumnText.push(node.child(0).textContent);
        });
        expect(firstColumnText).toEqual(['Typed into the first column']);
        target.destroy();
        if (editor === target) editor = null;
      }
    }
  });

  it('keeps a suffix block anchor when a slash command starts the anchored paragraph', () => {
    for (const count of [6, 7] as const) {
      const anchorId = `suffix-anchor-${count}`;
      const target = make({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            attrs: { blockId: anchorId },
            content: [{ type: 'text', text: '/col suffix' }],
          },
        ],
      });
      const slashFrom = 1;
      target.commands.setTextSelection(slashFrom + 4);
      const command = BLOCK_ITEMS.find((item) => item.id === `columns${count}`)!;
      command.run(target, { from: slashFrom, to: slashFrom + 4 }, { createChild: () => null });

      const anchorBlocks: Array<typeof target.state.doc> = [];
      const insertedGroups: Array<typeof target.state.doc> = [];
      target.state.doc.descendants((node) => {
        if (node.attrs.blockId === anchorId) anchorBlocks.push(node);
        if (node.type.name === 'columns' && node.childCount === count) insertedGroups.push(node);
      });
      expect(anchorBlocks).toHaveLength(1);
      expect(anchorBlocks[0]!.textContent).toBe(' suffix');
      expect(insertedGroups).toHaveLength(1);
      expect(insertedGroups[0]!.child(0).firstChild?.attrs.blockId).toBeNull();
      const serialized = docToMarkdown(json(target));
      expect(serialized.match(new RegExp(`\\^${anchorId}`, 'g'))).toHaveLength(1);
      const reopened = markdownToDoc(serialized);
      const roundTripAnchors: string[] = [];
      const visit = (node: DocNode) => {
        if (node.attrs?.blockId === anchorId)
          roundTripAnchors.push(node.content?.map((child) => child.text ?? '').join('') ?? '');
        node.content?.forEach(visit);
      };
      visit(reopened);
      expect(roundTripAnchors.map((text) => text.trim())).toEqual(['suffix']);
      target.destroy();
      if (editor === target) editor = null;
    }
  });

  it('chooses an anchor fragment that the Markdown codec can reopen around whitespace', () => {
    const cases = [
      { prefix: '  ', suffix: 'suffix', anchor: 'suffix' },
      { prefix: 'prefix', suffix: '  ', anchor: 'prefix' },
      { prefix: '  ', suffix: '  ', anchor: null },
      { prefix: '', suffix: 'suffix', anchor: 'suffix' },
      { prefix: 'prefix', suffix: '', anchor: 'prefix' },
    ] as const;

    for (const count of [6, 7] as const) {
      const command = BLOCK_ITEMS.find((item) => item.id === `columns${count}`)!;
      for (const location of ['root', 'nested'] as const) {
        for (const [index, scenario] of cases.entries()) {
          const anchorId = `${location}-${count}-whitespace-${index}`;
          const anchoredLine = {
            type: 'paragraph',
            attrs: { blockId: anchorId },
            content: [{ type: 'text', text: `${scenario.prefix}/col${scenario.suffix}` }],
          };
          const content =
            location === 'root'
              ? [anchoredLine]
              : [
                  {
                    type: 'columns',
                    content: [
                      { type: 'column', content: [p('Earlier paragraph'), anchoredLine] },
                      { type: 'column', content: [p('Other column')] },
                    ],
                  },
                ];
          const target = make({ type: 'doc', content });
          let slashFrom = -1;
          target.state.doc.descendants((node, pos) => {
            if (node.isText && node.text === `${scenario.prefix}/col${scenario.suffix}`)
              slashFrom = pos + scenario.prefix.length;
          });
          target.commands.setTextSelection(slashFrom + 4);
          const before = target.getJSON();
          command.run(target, { from: slashFrom, to: slashFrom + 4 }, { createChild: () => null });

          if (scenario.anchor === null) {
            expect(target.getJSON()).toEqual(before);
            target.destroy();
            if (editor === target) editor = null;
            continue;
          }

          const anchorBlocks: Array<typeof target.state.doc> = [];
          const newGroups: Array<typeof target.state.doc> = [];
          target.state.doc.descendants((node) => {
            if (node.attrs.blockId === anchorId) anchorBlocks.push(node);
            if (node.type.name === 'columns' && node.childCount === count && node.child(0).textContent === '')
              newGroups.push(node);
          });
          expect(anchorBlocks).toHaveLength(1);
          expect(newGroups).toHaveLength(1);
          if (scenario.anchor === 'prefix') expect(anchorBlocks[0]!.textContent).toBe(scenario.prefix);
          else expect(anchorBlocks[0]!.textContent.trim()).toBe('suffix');

          const serialized = docToMarkdown(json(target));
          expect(serialized.match(new RegExp(`\\^${anchorId}`, 'g'))).toHaveLength(1);
          const reopened = markdownToDoc(serialized);
          const roundTripAnchors: string[] = [];
          let roundTripGroups = 0;
          const nodeText = (node: DocNode): string =>
            typeof node.text === 'string' ? node.text : (node.content ?? []).map(nodeText).join('');
          const visit = (node: DocNode) => {
            if (node.attrs?.blockId === anchorId) roundTripAnchors.push(nodeText(node));
            if (
              node.type === 'columns' &&
              node.content?.length === count &&
              node.content[0] &&
              nodeText(node.content[0]) === ''
            ) {
              roundTripGroups++;
            }
            node.content?.forEach(visit);
          };
          visit(reopened);
          expect(roundTripAnchors).toHaveLength(1);
          expect(roundTripGroups).toBe(1);
          if (scenario.anchor === 'prefix') expect(roundTripAnchors[0]).toBe('prefix');
          else expect(roundTripAnchors[0]?.trim()).toBe('suffix');
          expect(target.state.doc.textContent).not.toContain('/col');
          target.destroy();
          if (editor === target) editor = null;
        }
      }
    }
  });

  it('uses Markdown roundtrip support for anchored inline marks and escaped text', () => {
    const anchorId = 'inline-codec-anchor';
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { blockId: anchorId },
          content: [
            { type: 'text', text: 'Bold prefix ', marks: [{ type: 'bold' }] },
            { type: 'text', text: '/col suffix_*' },
          ],
        },
      ],
    });
    const slashFrom = 1 + 'Bold prefix '.length;
    target.commands.setTextSelection(slashFrom + 4);
    const command = BLOCK_ITEMS.find((item) => item.id === 'columns7')!;
    command.run(target, { from: slashFrom, to: slashFrom + 4 }, { createChild: () => null });

    const anchorBlocks: Array<typeof target.state.doc> = [];
    target.state.doc.descendants((node) => {
      if (node.attrs.blockId === anchorId) anchorBlocks.push(node);
    });
    expect(anchorBlocks).toHaveLength(1);
    expect(anchorBlocks[0]!.textContent).toBe('Bold prefix ');
    const serialized = docToMarkdown(json(target));
    expect(serialized.match(new RegExp(`\\^${anchorId}`, 'g'))).toHaveLength(1);
    const reopened = markdownToDoc(serialized);
    const reopenedAnchor: DocNode[] = [];
    const visit = (node: DocNode) => {
      if (node.attrs?.blockId === anchorId) reopenedAnchor.push(node);
      node.content?.forEach(visit);
    };
    visit(reopened);
    expect(reopenedAnchor).toHaveLength(1);
    expect(reopenedAnchor[0]!.content?.[0]!.marks).toEqual([{ type: 'bold' }]);
    expect(JSON.stringify(reopened)).toContain('suffix_*');
    target.destroy();
    if (editor === target) editor = null;
  });

  it('refuses slash columns that would empty an anchored placeholder', () => {
    for (const count of [6, 7] as const) {
      const target = make({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            attrs: { blockId: `empty-anchor-${count}` },
            content: [{ type: 'text', text: '/col' }],
          },
        ],
      });
      const before = target.getJSON();
      target.commands.setTextSelection(5);
      const command = BLOCK_ITEMS.find((item) => item.id === `columns${count}`)!;
      command.run(target, { from: 1, to: 5 }, { createChild: () => null });
      expect(target.getJSON()).toEqual(before);
      target.destroy();
      if (editor === target) editor = null;
    }
  });

  it('keeps an empty column and its Markdown unchanged on Backspace', () => {
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [
            { type: 'column', content: [p('Left')] },
            { type: 'column', content: [p('')] },
            { type: 'column', content: [p('Right')] },
          ],
        },
      ],
    });
    let emptyPosition = -1;
    target.state.doc.descendants((node, position) => {
      if (node.type.name === 'paragraph' && node.content.size === 0) {
        emptyPosition = position;
        return false;
      }
      return true;
    });
    expect(emptyPosition).toBeGreaterThanOrEqual(0);
    target.commands.setTextSelection(emptyPosition + 1);
    const before = json(target);
    const beforeMarkdown = docToMarkdown(before);
    let docChanges = 0;
    target.on('transaction', ({ transaction }) => {
      if (transaction.docChanged) docChanges++;
    });

    const backspace = new KeyboardEvent('keydown', {
      key: 'Backspace',
      bubbles: true,
      cancelable: true,
    });
    target.view.dom.dispatchEvent(backspace);

    expect(json(target)).toEqual(before);
    expect(docToMarkdown(json(target))).toBe(beforeMarkdown);
    expect(docChanges).toBe(0);
  });
  it('move a column to another place among the others', async () => {
    const { moveColumn } = await import('./ColumnGrip');
    const column = (text: string) => ({ type: 'column', content: [p(text)] });
    const target = make({
      type: 'doc',
      content: [{ type: 'columns', content: [column('A'), column('B'), column('C')] }],
    });
    // a position inside the first column
    moveColumn(target.state, target.view.dispatch, 2, 2);
    const texts = json(target).content![0]!.content!.map((item) => item.content![0]!.content![0]!.text);
    expect(texts).toEqual(['B', 'C', 'A']);
  });
});

describe('html blocks', () => {
  it('draw their page in a frame that runs no scripts once the preview is on', async () => {
    const code = (preview: boolean | null) => ({
      type: 'doc',
      content: [
        {
          type: 'codeBlock',
          attrs: { language: 'html', preview },
          content: [{ type: 'text', text: '<b>Hi</b><script>parent.hacked = 1</script>' }],
        },
      ],
    });
    const plain = make(code(null));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(plain.view.dom.querySelector('iframe')).toBeNull();
    plain.destroy();
    const target = make(code(true));
    await new Promise((resolve) => setTimeout(resolve, 400));
    const frame = target.view.dom.querySelector('iframe')!;
    expect(frame).not.toBeNull();
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(frame.srcdoc).toContain('<b>Hi</b>');
    expect(target.view.dom.querySelector('.code-block')!.classList.contains('hide-code')).toBe(true);
    // turning it off brings the code back and takes the frame away
    target.view.dispatch(target.state.tr.setNodeMarkup(0, undefined, { language: 'html', preview: null }));
    expect(target.view.dom.querySelector('.code-block')!.classList.contains('hide-code')).toBe(false);
    expect(target.view.dom.querySelector('iframe')).toBeNull();
  });
});

describe('a link to a block pasted as text', () => {
  it('goes in as the link, to the page it names, with the block after #', () => {
    const target = new Editor({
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
        renderEmbed: () => null,
        getTitle: () => 'Notes',
        subscribe: () => () => {},
        resolveTarget: (name: string) => (name === 'Notes' ? 'notes-id' : null),
      } as never),
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    });
    editor = target;
    target.view.pasteText('[[Notes#^abc123]]');
    const link = json(target).content?.[0]?.content?.[0];
    expect(link?.type).toBe('pageLink');
    expect(link?.attrs).toMatchObject({ id: 'notes-id', anchor: '^abc123' });
  });
});

describe('a repeating task ticked in the page', () => {
  it('comes round again just above it', async () => {
    const { markdownToDoc } = await import('../../core/markdown/parse');
    const target = make(markdownToDoc('- [ ] Water plants [[2026-11-20]] 🔁 every day\n'));
    let item = -1;
    target.state.doc.descendants((node, pos) => {
      if (node.type.name === 'taskItem' && item === -1) item = pos;
    });
    const node = target.state.doc.nodeAt(item)!;
    target.view.dispatch(target.state.tr.setNodeMarkup(item, undefined, { ...node.attrs, checked: true }));
    const items: Array<{ checked: boolean; date: string }> = [];
    target.state.doc.descendants((child) => {
      if (child.type.name !== 'taskItem') return true;
      let date = '';
      child.descendants((inner) => {
        if (inner.type.name === 'dateMention') date = String(inner.attrs.date);
      });
      items.push({ checked: child.attrs.checked === true, date });
      return false;
    });
    expect(items).toHaveLength(2);
    expect(items[0]!.checked).toBe(false);
    expect(items[0]!.date > '2026-11-20').toBe(true);
    expect(items[1]).toEqual({ checked: true, date: '2026-11-20' });
  });
});
