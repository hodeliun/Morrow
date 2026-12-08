import { describe, expect, it } from 'vitest';
import { encodeInlineFormulaAttrs } from '../core/inlineFormula';
import { MemoryVault } from './memoryVault';
import { WorkspaceSession } from './session';
import { VaultRepository } from './vaultRepository';

describe('stored inline formula markers', () => {
  it('opens a formula marker as editable note content without protection or YAML changes', async () => {
    const attrs = {
      resultId: 'reopen_1',
      pageId: 'inline-formula-page',
      name: 'Total',
      formula: '2 + 3',
      bindings: [],
      outputType: 'auto',
      format: {},
    };
    const encoded = encodeInlineFormulaAttrs(attrs)!;
    const source = `---\ntitle: Note\nfutureYaml: retained\n---\n# Values\n\n<span data-morrow-result="${encoded}">Total</span>\n`;
    const vault = new MemoryVault({ 'Note.md': source });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'inline-formula-page'), {
      delayMs: 0,
    });
    if (!opened.ok) throw new Error(opened.error);

    const session = opened.value;
    const doc = session.getState().docs['inline-formula-page'];
    const result = doc?.content?.[1]?.content?.find((node) => node.type === 'calculatedResult');
    expect(result?.attrs).toEqual(attrs);
    expect(session.protectedReasons.has('inline-formula-page')).toBe(false);
    expect(vault.text('Note.md')).toBe(source);
    await session.close();
  });

  it('saves, closes, and reopens a long non-ASCII scalar formula through the vault path', async () => {
    const attrs = {
      resultId: 'long_reopen',
      pageId: 'long-formula-page',
      name: 'Long value',
      formula: JSON.stringify('漢'.repeat(1500)),
      bindings: [],
      outputType: 'text',
      format: {},
    };
    const encoded = encodeInlineFormulaAttrs(attrs)!;
    const source =
      '---\ntitle: Long formula\nfutureYaml: retained\n---\nBefore <span data-morrow-result="' +
      encoded +
      '">Long value</span> after\n';
    const vault = new MemoryVault({ 'Long formula.md': source });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'long-formula-page'), {
      delayMs: 0,
    });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    const doc = structuredClone(session.getState().docs['long-formula-page']!);
    const firstText = doc.content?.[0]?.content?.find((node) => node.type === 'text');
    if (!firstText) throw new Error('Expected leading prose in the long formula fixture.');
    firstText.text = 'Edited before ';
    const saved = session.execute({ type: 'page.setDoc', id: 'long-formula-page', doc, now: 2 });
    if (!saved.ok) throw new Error(saved.error);
    expect(await session.flush()).toBe(true);
    const persisted = vault.text('Long formula.md')!;
    expect(persisted).toContain('data-morrow-result="' + encoded + '"');
    expect(persisted).toContain('futureYaml: retained');
    await session.close();

    const reopened = await WorkspaceSession.open(new VaultRepository(vault, () => 'unexpected-id'), {
      delayMs: 0,
    });
    if (!reopened.ok) throw new Error(reopened.error);
    const result = reopened.value.getState().docs['long-formula-page']?.content?.[0]?.content?.find(
      (node) => node.type === 'calculatedResult',
    );
    expect(result?.attrs).toEqual(attrs);
    expect(reopened.value.protectedReasons.has('long-formula-page')).toBe(false);
    await reopened.value.close();
  });

  it('preserves a raw marker fallback and bold wrapper when adjacent prose changes', async () => {
    const attrs = {
      resultId: 'raw_span_result',
      pageId: 'raw-span-page',
      name: 'Label',
      formula: '12',
      bindings: [],
      outputType: 'auto',
      format: {},
    };
    const encoded = encodeInlineFormulaAttrs(attrs)!;
    const rawMarker = `<span data-morrow-result='${encoded}'>Saved &amp; tax</span>`;
    const source = `---\ntitle: Raw span\nfutureYaml: retained\n---\nBefore **${rawMarker}** after\n`;
    const vault = new MemoryVault({ 'Raw span.md': source });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'raw-span-page'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);

    const session = opened.value;
    const doc = structuredClone(session.getState().docs['raw-span-page']!);
    const paragraph = doc.content?.[0];
    const leadingText = paragraph?.content?.find((node) => node.type === 'text');
    if (!leadingText) throw new Error('Expected leading prose beside the inline result.');
    leadingText.text = 'Edited before ';
    const saved = session.execute({ type: 'page.setDoc', id: 'raw-span-page', doc, now: 2 });
    if (!saved.ok) throw new Error(saved.error);
    expect(await session.flush()).toBe(true);

    const persisted = vault.text('Raw span.md')!;
    expect(persisted).toContain(`**${rawMarker}**`);
    expect(persisted).toContain('futureYaml: retained');
    expect(persisted).toContain('Edited before ');
    expect(session.protectedReasons.has('raw-span-page')).toBe(false);
    await session.close();
  });

  it('protects two active markers that reuse the same page and result identity', async () => {
    const attrs = {
      resultId: 'duplicate_active',
      pageId: 'duplicate-active-page',
      name: 'Label',
      formula: '12',
      bindings: [],
      outputType: 'auto',
      format: {},
    };
    const encoded = encodeInlineFormulaAttrs(attrs)!;
    const first = `<span data-morrow-result='${encoded}'>Saved &amp; tax</span>`;
    const second = `<span data-morrow-result='${encoded}'>Second fallback</span>`;
    const source = `---\ntitle: Duplicate active\n---\n${first} and ${second}\n`;
    const vault = new MemoryVault({ 'Duplicate active.md': source });
    const opened = await WorkspaceSession.open(
      new VaultRepository(vault, () => 'duplicate-active-page'),
      { delayMs: 0 },
    );
    if (!opened.ok) throw new Error(opened.error);
    expect(opened.value.protectedReasons.has('duplicate-active-page')).toBe(true);
    expect(vault.text('Duplicate active.md')).toBe(source);
    await opened.value.close();
  });

  it('does not borrow a literal in an earlier code span when that span is deleted', async () => {
    const attrs = {
      resultId: 'same_result',
      pageId: 'delete-code-page',
      name: 'Label',
      formula: '12',
      bindings: [],
      outputType: 'auto',
      format: {},
    };
    const encoded = encodeInlineFormulaAttrs(attrs)!;
    const active = `<span data-morrow-result='${encoded}'>Saved &amp; tax</span>`;
    const literal = `<span data-morrow-result='${encoded}'>Literal demo</span>`;
    const source = `---\ntitle: Delete code\n---\n\`${literal}\`\n\nActive ${active} result\n`;
    const vault = new MemoryVault({ 'Delete code.md': source });
    const opened = await WorkspaceSession.open(
      new VaultRepository(vault, () => 'delete-code-page'),
      { delayMs: 0 },
    );
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    expect(session.protectedReasons.has('delete-code-page')).toBe(false);

    const doc = structuredClone(session.getState().docs['delete-code-page']!);
    doc.content!.shift();
    const saved = session.execute({ type: 'page.setDoc', id: 'delete-code-page', doc, now: 2 });
    if (!saved.ok) throw new Error(saved.error);
    expect(await session.flush()).toBe(true);
    expect(vault.text('Delete code.md')).toContain(active);
    expect(vault.text('Delete code.md')).not.toContain('Literal demo');
    await session.close();
  });

  it('does not rewrite an active marker when a code example with the same payload is inserted before it', async () => {
    const attrs = {
      resultId: 'same_result',
      pageId: 'insert-code-page',
      name: 'Label',
      formula: '12',
      bindings: [],
      outputType: 'auto',
      format: {},
    };
    const encoded = encodeInlineFormulaAttrs(attrs)!;
    const active = `<span data-morrow-result='${encoded}'>Saved &amp; tax</span>`;
    const literal = `<span data-morrow-result='${encoded}'>Literal demo</span>`;
    const source = `---\ntitle: Insert code\n---\nBefore ${active} after\n`;
    const vault = new MemoryVault({ 'Insert code.md': source });
    const opened = await WorkspaceSession.open(
      new VaultRepository(vault, () => 'insert-code-page'),
      { delayMs: 0 },
    );
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    const doc = structuredClone(session.getState().docs['insert-code-page']!);
    const paragraph = doc.content?.[0];
    if (!paragraph?.content) throw new Error('Expected one paragraph with the active formula.');
    paragraph.content.unshift(
      { type: 'text', text: literal, marks: [{ type: 'code' }] },
      { type: 'text', text: ' ' },
    );
    const saved = session.execute({ type: 'page.setDoc', id: 'insert-code-page', doc, now: 2 });
    if (!saved.ok) throw new Error(saved.error);
    expect(await session.flush()).toBe(true);
    const persisted = vault.text('Insert code.md')!;
    expect(persisted).toContain(active);
    expect(persisted).toContain('Literal demo');
    expect(persisted.indexOf(literal)).toBeLessThan(persisted.indexOf(active));
    await session.close();
  });

  it('ignores a marker-shaped string inside an HTML comment when checking page safety', async () => {
    const attrs = {
      resultId: 'comment_literal',
      pageId: 'comment-page',
      name: 'Label',
      formula: '12',
      bindings: [],
      outputType: 'auto',
      format: {},
    };
    const encoded = encodeInlineFormulaAttrs(attrs)!;
    const literal = `<span data-morrow-result='${encoded}'>Literal demo</span>`;
    const source = `---\ntitle: Comment\n---\nBefore <!-- ${literal} --> after\n`;
    const vault = new MemoryVault({ 'Comment.md': source });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'comment-page'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    expect(opened.value.protectedReasons.has('comment-page')).toBe(false);
    expect(vault.text('Comment.md')).toBe(source);
    await opened.value.close();
  });

  it('does not mistake entity-decoded prose for an active marker source location', async () => {
    const attrs = {
      resultId: 'entity_active',
      pageId: 'entity-active-page',
      name: 'Label',
      formula: '12',
      bindings: [],
      outputType: 'auto',
      format: {},
    };
    const encoded = encodeInlineFormulaAttrs(attrs)!;
    const literal = `&lt;span data-morrow-result='${encoded}'&gt;Literal demo&lt;/span&gt;`;
    const active = `<span data-morrow-result='${encoded}'>Saved &amp; tax</span>`;
    const source = `---\ntitle: Entity text\n---\nBefore ${literal} then ${active} after\n`;
    const vault = new MemoryVault({ 'Entity text.md': source });
    const opened = await WorkspaceSession.open(
      new VaultRepository(vault, () => 'entity-active-page'),
      { delayMs: 0 },
    );
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    expect(session.protectedReasons.has('entity-active-page')).toBe(false);

    const doc = structuredClone(session.getState().docs['entity-active-page']!);
    const trailingText = doc.content?.[0]?.content?.find((node) => node.type === 'text' && node.text?.includes('after'));
    if (!trailingText || trailingText.type !== 'text' || typeof trailingText.text !== 'string')
      throw new Error('Expected trailing prose after the marker.');
    trailingText.text = trailingText.text.replace('after', 'edited');
    const saved = session.execute({ type: 'page.setDoc', id: 'entity-active-page', doc, now: 2 });
    if (!saved.ok) throw new Error(saved.error);
    expect(await session.flush()).toBe(true);
    expect(vault.text('Entity text.md')).toContain(active);
    expect(session.protectedReasons.has('entity-active-page')).toBe(false);
    await session.close();
  });

  it('protects an ambiguous active marker after entity and escaped literals without rewriting bytes', async () => {
    const attrs = {
      resultId: 'composed_literals',
      pageId: 'composed-literals-page',
      name: 'Label',
      formula: '12',
      bindings: [],
      outputType: 'auto',
      format: {},
    };
    const encoded = encodeInlineFormulaAttrs(attrs)!;
    const entityLiteral = `&lt;span data-morrow-result='${encoded}'&gt;Literal demo&lt;/span&gt;`;
    const escapedLiteral = `\\<span data-morrow-result='${encoded}'>Literal demo</span>`;
    const active = `<span data-morrow-result='${encoded}'>Saved &amp; tax</span>`;
    const source = `---\ntitle: Composed literals\n---\n${entityLiteral} then ${active} then ${escapedLiteral}\n`;
    const vault = new MemoryVault({ 'Composed literals.md': source });
    const opened = await WorkspaceSession.open(
      new VaultRepository(vault, () => 'composed-literals-page'),
      { delayMs: 0 },
    );
    if (!opened.ok) throw new Error(opened.error);
    expect(opened.value.protectedReasons.has('composed-literals-page')).toBe(true);
    expect(vault.text('Composed literals.md')).toBe(source);
    await opened.value.close();
  });

  it('protects a legacy formula in a Markdown table cell without changing its source', async () => {
    const attrs = {
      resultId: 'table_formula',
      pageId: 'table-formula-page',
      name: 'Label',
      formula: '12',
      bindings: [],
      outputType: 'auto',
      format: {},
    };
    const encoded = encodeInlineFormulaAttrs(attrs)!;
    const active = `<span data-morrow-result='${encoded}'>Saved &amp; tax</span>`;
    const source = `---\ntitle: Table formula\n---\n\n| Value |\n| --- |\n| ${active} |\n`;
    const vault = new MemoryVault({ 'Table formula.md': source });
    const opened = await WorkspaceSession.open(
      new VaultRepository(vault, () => 'table-formula-page'),
      { delayMs: 0 },
    );
    if (!opened.ok) throw new Error(opened.error);
    expect(opened.value.protectedReasons.has('table-formula-page')).toBe(true);
    expect(vault.text('Table formula.md')).toBe(source);
    await opened.value.close();
  });

  it('keeps the raw fallback when only the formula expression changes', async () => {
    const attrs = {
      resultId: 'expression_edit',
      pageId: 'expression-page',
      name: 'Label',
      formula: '12',
      bindings: [],
      outputType: 'auto',
      format: {},
    };
    const encoded = encodeInlineFormulaAttrs(attrs)!;
    const sourceMarker = `<span data-morrow-result='${encoded}'>Saved &amp; tax</span>`;
    const source = `---\ntitle: Expression\n---\nBefore ${sourceMarker} after\n`;
    const vault = new MemoryVault({ 'Expression.md': source });
    const opened = await WorkspaceSession.open(
      new VaultRepository(vault, () => 'expression-page'),
      { delayMs: 0 },
    );
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    const doc = structuredClone(session.getState().docs['expression-page']!);
    const formula = doc.content?.[0]?.content?.find((node) => node.type === 'calculatedResult');
    if (!formula?.attrs) throw new Error('Expected an inline formula result.');
    formula.attrs.formula = '13';
    const saved = session.execute({ type: 'page.setDoc', id: 'expression-page', doc, now: 2 });
    if (!saved.ok) throw new Error(saved.error);
    expect(await session.flush()).toBe(true);
    const updatedAttrs = { ...attrs, formula: '13' };
    const updatedPayload = encodeInlineFormulaAttrs(updatedAttrs)!;
    expect(vault.text('Expression.md')).toContain(
      `<span data-morrow-result='${updatedPayload}'>Saved &amp; tax</span>`,
    );
    expect(vault.text('Expression.md')).not.toContain('>Label</span>');
    await session.close();
  });

  it('protects a formula marker inside a resolved page link without changing its source', async () => {
    const attrs = {
      resultId: 'linked_result',
      pageId: 'linked-1',
      name: 'Label',
      formula: '12',
      bindings: [],
      outputType: 'auto',
      format: {},
    };
    const encoded = encodeInlineFormulaAttrs(attrs)!;
    const source = `---\ntitle: Source\n---\n[<span data-morrow-result='${encoded}'>Saved &amp; tax</span>](Target.md)\n`;
    const vault = new MemoryVault({
      'Source.md': source,
      'Target.md': '---\ntitle: Target\n---\nTarget\n',
    });
    let nextPageId = 0;
    const opened = await WorkspaceSession.open(
      new VaultRepository(vault, () => `linked-${++nextPageId}`),
      { delayMs: 0 },
    );
    if (!opened.ok) throw new Error(opened.error);

    const sourcePage = Object.values(opened.value.getState().pages).find((page) => page.title === 'Source');
    expect(sourcePage).toBeDefined();
    expect(opened.value.protectedReasons.has(sourcePage!.id)).toBe(true);
    expect(vault.text('Source.md')).toBe(source);
    await opened.value.close();
  });

  it('protects unsupported bindings and future marker attributes without changing their bytes', async () => {
    const supported = {
      resultId: 'unsupported_1',
      pageId: 'unsupported-bindings',
      name: 'Total',
      formula: '1 + 2',
      bindings: [],
      outputType: 'auto',
      format: {},
    };
    const encodedBindings = encodeURIComponent(
      JSON.stringify({
        ...supported,
        bindings: [{ start: 0, end: 1, source: '1', kind: 'future', pageId: 'other', resultId: 'x' }],
      }),
    );
    const encodedExtra = encodeURIComponent(JSON.stringify({ ...supported, futureFlag: true }));
    const bindingSource = `---\ntitle: Unsupported bindings\n---\n<span data-morrow-result="${encodedBindings}">Total</span>\n`;
    const extraSource = `---\ntitle: Unsupported field\n---\n<span data-morrow-result="${encodedExtra}">Total</span>\n`;
    const vault = new MemoryVault({ 'Unsupported bindings.md': bindingSource, 'Unsupported field.md': extraSource });
    let pageSequence = 0;
    const opened = await WorkspaceSession.open(
      new VaultRepository(vault, () => `unsupported-page-${++pageSequence}`),
      { delayMs: 0 },
    );
    if (!opened.ok) throw new Error(opened.error);

    expect(opened.value.protectedReasons.size).toBe(2);
    expect(vault.text('Unsupported bindings.md')).toBe(bindingSource);
    expect(vault.text('Unsupported field.md')).toBe(extraSource);
    await opened.value.flush();
    expect(vault.text('Unsupported bindings.md')).toBe(bindingSource);
    expect(vault.text('Unsupported field.md')).toBe(extraSource);
    await opened.value.close();
  });
});
