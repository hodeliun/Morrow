// @vitest-environment happy-dom
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, describe, expect, it } from 'vitest';
import type { DocNode } from '../../core/model';
import { inlineFormulaMarkerFromHtml } from '../../core/inlineFormula';
import { markdownToDoc } from '../../core/markdown/parse';
import { readPageText } from '../../core/vault/pageFile';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { setSession } from '../workspace';
import { CalculatedResult } from './CalculatedResult';
import type { PageEditorCoordinator } from './pageEditorCoordination';
import { registerPageEditorCoordinator } from './pageEditorCoordination';
import { BLOCK_ITEMS } from './SlashCommand';

const CalculatedResultWithoutNodeView = CalculatedResult.extend({
  addNodeView() {
    return null;
  },
});

let session: WorkspaceSession | null = null;
let editor: Editor | null = null;
let coordinator: PageEditorCoordinator | null = null;
let vault: MemoryVault | null = null;

afterEach(async () => {
  coordinator?.dispose();
  coordinator = null;
  editor?.destroy();
  editor = null;
  if (session) await session.close();
  session = null;
  vault = null;
  document.body.innerHTML = '';
});

async function mountFormulaEditor() {
  vault = new MemoryVault({ 'Formula note.md': '---\ntitle: Formula note\n---\nbefore after\n' });
  const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'formula-note-page'), {
    delayMs: 0,
  });
  if (!opened.ok) throw new Error(opened.error);
  session = opened.value;
  setSession(session);
  const pageId = 'formula-note-page';
  const initialDoc = session.getState().docs[pageId]!;
  coordinator = registerPageEditorCoordinator(session, pageId, initialDoc, true, () => {});
  editor = new Editor({
    element: document.createElement('div'),
    extensions: [
      StarterKit,
      CalculatedResultWithoutNodeView.configure({ hostPageId: pageId }),
      coordinator.extension,
    ],
    content: initialDoc,
    onUpdate: coordinator.handleUpdate,
  });
  coordinator.attach(editor);
  coordinator.ready();
  return { pageId };
}

function insertProvisionalResult(pageId: string): number {
  const targetEditor = editor!;
  const command = BLOCK_ITEMS.find((item) => item.id === 'calculatedResult')!;
  let insertionPosition = -1;
  targetEditor.state.doc.descendants((node, position) => {
    if (node.type.name === 'text' && typeof node.text === 'string') {
      const offset = node.text.indexOf('after');
      if (offset >= 0) insertionPosition = position + offset;
    }
  });
  if (insertionPosition < 0) throw new Error('The adjacent prose was not found before inserting a formula result.');
  command.run(
    targetEditor,
    { from: insertionPosition, to: insertionPosition },
    {
      hostPageId: pageId,
      createChild: () => null,
      canCreateNamedControl: () => true,
    },
  );
  let resultPosition = -1;
  targetEditor.state.doc.descendants((node, position) => {
    if (node.type.name === 'calculatedResult') resultPosition = position;
  });
  if (resultPosition < 0) throw new Error('The slash command did not insert a formula result.');
  const marker = targetEditor.state.doc.nodeAt(resultPosition)!;
  targetEditor.view.dispatch(
    targetEditor.state.tr.setNodeMarkup(resultPosition, undefined, {
      ...marker.attrs,
      name: 'Result',
      formula: '1 + 2',
      provisional: true,
    }),
  );
  return resultPosition;
}

describe('calculated result persistence coordination', () => {
  it('persists an unnamed large scalar through the editor, Markdown and reload path', async () => {
    const { pageId } = await mountFormulaEditor();
    const resultPosition = insertProvisionalResult(pageId);
    const formula = JSON.stringify('漢'.repeat(1500));
    const marker = editor!.state.doc.nodeAt(resultPosition)!;
    editor!.view.dispatch(
      editor!.state.tr.setNodeMarkup(resultPosition, undefined, {
        ...marker.attrs,
        name: '',
        formula,
        bindings: [],
        outputType: 'text',
        format: {},
        provisional: false,
      }),
    );

    expect(coordinator!.commit()).toBe(true);
    expect(await session!.flush()).toBe(true);
    const path = session!.pathOf(pageId)!;
    const saved = vault!.text(path)!;
    expect(saved).toContain('data-morrow-result');
    const encoded = /data-morrow-result="([^"]+)"/.exec(saved)?.[1];
    expect(encoded).toBeDefined();
    const attrs = inlineFormulaMarkerFromHtml(`<span data-morrow-result="${encoded}">`);
    expect(attrs).toMatchObject({ pageId, name: '', formula, bindings: [], outputType: 'text', format: {} });

    coordinator!.dispose();
    coordinator = null;
    editor!.destroy();
    editor = null;
    await session!.close();
    const reopened = await WorkspaceSession.open(new VaultRepository(vault!, () => pageId), { delayMs: 0 });
    if (!reopened.ok) throw new Error(reopened.error);
    session = reopened.value;
    const savedDoc = session.getState().docs[pageId]!;
    let persistedAttrs: Record<string, unknown> | undefined;
    const visit = (node: DocNode) => {
      if (node.type === 'calculatedResult') persistedAttrs = node.attrs;
      for (const child of node.content ?? []) visit(child);
    };
    visit(savedDoc);
    expect(persistedAttrs).toMatchObject({ pageId, name: '', formula, bindings: [], outputType: 'text', format: {} });
    expect(readPageText(vault!.text(path)!).error).toBeNull();
  });

  it('filters a provisional formula on editor exit and persists adjacent prose edits', async () => {
    const { pageId } = await mountFormulaEditor();
    insertProvisionalResult(pageId);
    let afterTextPosition = -1;
    editor!.state.doc.descendants((node, position) => {
      if (node.type.name === 'text' && node.text?.includes('after'))
        afterTextPosition = position + node.text.indexOf('after');
    });
    expect(afterTextPosition).toBeGreaterThan(0);
    editor!.view.dispatch(
      editor!.state.tr.insertText('edited', afterTextPosition, afterTextPosition + 'after'.length),
    );

    coordinator!.dispose();
    coordinator = null;
    const savedDoc = session!.getState().docs[pageId]!;
    const flattened: string[] = [];
    const visit = (node: DocNode) => {
      if (node.type === 'text' && typeof node.text === 'string') flattened.push(node.text);
      for (const child of node.content ?? []) visit(child);
    };
    visit(savedDoc);
    expect(flattened.join('')).toBe('before edited');
    expect(JSON.stringify(savedDoc)).not.toContain('calculatedResult');
    expect(JSON.stringify(savedDoc)).not.toContain('Result');

    expect(await session!.flush()).toBe(true);
    const persisted = vault!.text('Formula note.md')!;
    expect(persisted).toContain('before edited');
    expect(persisted).not.toContain('data-morrow-result');
    expect(persisted).not.toContain('Result');
  });

  it('removes a cancelled provisional node without dropping surrounding text', async () => {
    const { pageId } = await mountFormulaEditor();
    const resultPosition = insertProvisionalResult(pageId);
    const marker = editor!.state.doc.nodeAt(resultPosition)!;
    editor!.view.dispatch(editor!.state.tr.delete(resultPosition, resultPosition + marker.nodeSize));
    expect(coordinator!.commit()).toBe(true);
    expect(session!.getState().docs[pageId]).toEqual(markdownToDoc('before after\n'));
    expect(await session!.flush()).toBe(true);
    expect(vault!.text('Formula note.md')).toContain('before after');
    expect(vault!.text('Formula note.md')).not.toContain('Result');
  });
});
