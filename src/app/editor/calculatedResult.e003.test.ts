// @vitest-environment happy-dom
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { closeHistory } from '@tiptap/pm/history';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import { afterEach, describe, expect, it } from 'vitest';
import { markdownToDoc } from '../../core/markdown/parse';
import { docToMarkdown } from '../../core/markdown/serialize';
import { CalculatedResult } from './CalculatedResult';
import { BLOCK_ITEMS, calculatedResultRangeEligible, getLocalizedBlocks, slashItems } from './SlashCommand';
import { getPreferences, setPreferences } from '../platform/preferences';

const editors: Editor[] = [];
const make = (content: unknown = { type: 'doc', content: [{ type: 'paragraph' }] }) => {
  const editor = new Editor({
    extensions: [StarterKit, CalculatedResult.configure({ hostPageId: 'note' })],
    content: content as never,
  });
  editors.push(editor);
  return editor;
};

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

function resultNode(editor: Editor) {
  const found: Array<{ position: number; node: ProseMirrorNode }> = [];
  editor.state.doc.descendants((node, position) => {
    if (node.type.name === 'calculatedResult') found.push({ position, node });
  });
  return found[0] ?? null;
}

describe('inline formula results', () => {
  it('localizes the slash result labels when the menu is read in each supported locale', () => {
    const previousLocale = getPreferences().locale;
    try {
      const descriptions = new Map<string, string>();
      for (const locale of ['en', 'pt', 'es'] as const) {
        setPreferences({ locale });
        const item = getLocalizedBlocks().find((candidate) => candidate.id === 'calculatedResult');
        expect(item).toBeDefined();
        descriptions.set(locale, item!.description ?? '');
      }
      expect(new Set(descriptions.values()).size).toBe(3);
      expect(descriptions.get('en')).toBe('Insert an inline formula and show its calculated value');
      expect(descriptions.get('pt')).toBe('Insira uma fórmula inline e mostre o valor calculado');
      expect(descriptions.get('es')).toBe('Inserta una fórmula en línea y muestra el valor calculado');
    } finally {
      setPreferences({ locale: previousLocale });
    }
  });

  it('creates inline, edits its name, undoes the edit, and reopens from saved Markdown', () => {
    const editor = make();
    const command = BLOCK_ITEMS.find((item) => item.id === 'calculatedResult')!;
    command.run(
      editor,
      { from: 1, to: 1 },
      {
        hostPageId: 'note',
        createChild: () => null,
        canCreateNamedControl: () => true,
      },
    );

    const created = resultNode(editor)!;
    expect(created.node!.attrs.provisional).toBe(true);
    editor.view.dispatch(
      closeHistory(
        editor.state.tr.setNodeMarkup(created.position, undefined, {
          ...created.node!.attrs,
          name: 'Subtotal',
          formula: '2 + 3',
          provisional: false,
        }),
      ).setMeta('addToHistory', false),
    );
    expect(resultNode(editor)?.node?.attrs.name).toBe('Subtotal');

    const edited = resultNode(editor)!;
    editor.view.dispatch(
      closeHistory(editor.state.tr).setNodeMarkup(edited.position, undefined, {
        ...edited.node!.attrs,
        name: 'Total',
        formula: '5 + 1',
      }),
    );
    expect(resultNode(editor)?.node?.attrs.name).toBe('Total');
    expect(editor.commands.undo()).toBe(true);
    expect(resultNode(editor)?.node?.attrs.name).toBe('Subtotal');

    const saved = docToMarkdown(editor.getJSON() as never);
    const reopened = make(markdownToDoc(saved));
    expect(resultNode(reopened)?.node?.attrs).toMatchObject({ name: 'Subtotal', formula: '2 + 3' });
  });

  it('undoes a newly inserted result as one creation step', () => {
    const editor = make();
    const command = BLOCK_ITEMS.find((item) => item.id === 'calculatedResult')!;
    command.run(
      editor,
      { from: 1, to: 1 },
      {
        hostPageId: 'note',
        createChild: () => null,
        canCreateNamedControl: () => true,
      },
    );
    const provisional = resultNode(editor)!;
    editor.view.dispatch(
      closeHistory(
        editor.state.tr.setNodeMarkup(provisional.position, undefined, {
          ...provisional.node!.attrs,
          name: 'Saved result',
          formula: '2 + 3',
          provisional: false,
        }),
      ).setMeta('addToHistory', false),
    );
    expect(resultNode(editor)?.node?.attrs.name).toBe('Saved result');
    expect(editor.commands.undo()).toBe(true);
    expect(resultNode(editor)).toBeNull();
  });

  it('assigns a fresh identity to a pasted duplicate while preserving the existing node identity', () => {
    const attrs = {
      resultId: 'duplicate_result',
      pageId: 'note',
      name: 'Total',
      formula: '2 + 3',
      bindings: [],
      outputType: 'auto',
      format: {},
    };
    const editor = make({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'before ' },
            { type: 'calculatedResult', attrs },
            { type: 'text', text: ' after' },
          ],
        },
      ],
    });
    const original = resultNode(editor)!;
    const copy = editor.schema.nodes.calculatedResult!.create(attrs);
    editor.view.dispatch(editor.state.tr.insert(original.position, copy));

    const formulas: Array<{ position: number; node: ProseMirrorNode }> = [];
    editor.state.doc.descendants((node, position) => {
      if (node.type.name === 'calculatedResult') formulas.push({ position, node });
    });
    expect(formulas).toHaveLength(2);
    expect(formulas[0]?.node.attrs.resultId).not.toBe(attrs.resultId);
    expect(formulas[1]?.node.attrs.resultId).toBe(attrs.resultId);
  });

  it('does not offer or insert a formula result inside a Markdown table cell', () => {
    const editor = new Editor({
      extensions: [
        StarterKit,
        Table.configure({ resizable: false }),
        TableRow,
        TableHeader,
        TableCell,
        CalculatedResult.configure({ hostPageId: 'note' }),
      ],
      content: {
        type: 'doc',
        content: [
          {
            type: 'table',
            content: [
              {
                type: 'tableRow',
                content: [
                  {
                    type: 'tableCell',
                    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'inside cell' }] }],
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    editors.push(editor);
    let textPosition = -1;
    editor.state.doc.descendants((node, position) => {
      if (node.type.name === 'text' && node.text?.includes('inside cell')) textPosition = position;
    });
    const range = { from: textPosition + 2, to: textPosition + 2 };
    expect(calculatedResultRangeEligible(editor, range)).toBe(false);
    expect(slashItems('formula', true, false).some((item) => item.id === 'calculatedResult')).toBe(false);

    BLOCK_ITEMS.find((item) => item.id === 'calculatedResult')!.run(editor, range, {
      hostPageId: 'note',
      createChild: () => null,
      canCreateNamedControl: () => true,
    });
    expect(resultNode(editor)).toBeNull();
    expect(editor.getText()).toContain('inside cell');
  });
});
