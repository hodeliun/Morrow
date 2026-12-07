import { describe, expect, it } from 'vitest';
import { applyCommand } from './commands';
import { normalizeNamedControls } from './controls';
import { emptyDoc, newPageMeta } from './model';
import type { NamedControlDef, WorkspaceState } from './model';
import { markdownToDoc } from './markdown/parse';
import { docToMarkdown } from './markdown/serialize';
import { findUnrepresentablePageContent } from './vault/compatibility';
import { composeFrontmatter, managedFrontmatter, readPageText, renderPageText } from './vault/pageFile';

const control: NamedControlDef = {
  id: 'summary',
  name: 'Summary',
  type: 'text',
  value: 'Current',
  defaultValue: 'Initial',
};

function stateWithPage(): WorkspaceState {
  const page = { ...newPageMeta({ id: 'page-1', parentId: null, title: 'Controls', createdAt: 1 }), controls: [control] };
  return { pages: { [page.id]: page }, docs: { [page.id]: emptyDoc() } };
}

function apply(state: WorkspaceState, command: Parameters<typeof applyCommand>[1]): WorkspaceState {
  const result = applyCommand(state, command);
  if (!result.ok) throw new Error(result.error);
  return result.value.state;
}

describe('named text controls (#452)', () => {
  it('keeps current value, default value, clear, and reset distinct', () => {
    let state = stateWithPage();
    state = apply(state, {
      type: 'page.control.configure', id: 'page-1', now: 2,
      control: { ...control, name: 'Project summary', defaultValue: 'Updated default' },
    });
    expect(state.pages['page-1']!.controls?.[0]).toMatchObject({
      value: 'Current', defaultValue: 'Updated default', name: 'Project summary',
    });

    state = apply(state, { type: 'page.control.setValue', id: 'page-1', controlId: control.id, value: null, now: 3 });
    expect(state.pages['page-1']!.controls?.[0]).toMatchObject({ value: null, defaultValue: 'Updated default' });
    state = apply(state, { type: 'page.control.reset', id: 'page-1', controlId: control.id, now: 4 });
    expect(state.pages['page-1']!.controls?.[0]).toMatchObject({ value: 'Updated default', defaultValue: 'Updated default' });
  });

  it('accepts T23 empty options but rejects unsupported scalar kinds', () => {
    const legacy = normalizeNamedControls([{
      id: 'old-text', name: 'Old text', type: 'text', value: '', defaultValue: '', options: [],
    }]);
    expect(legacy).toEqual([{
      id: 'old-text', name: 'Old text', type: 'text', options: [], value: '', defaultValue: '',
    }]);
    expect(normalizeNamedControls([{
      id: 'old-number', name: 'Old number', type: 'number', value: 2, defaultValue: 1,
    }])).toBeNull();
  });

  it('round trips an identified marker and separate values through Markdown and YAML', () => {
    const page = { ...newPageMeta({ id: 'page-1', parentId: null, title: 'Controls', createdAt: 1 }), controls: [control] };
    const body = 'Selected: <span data-morrow-control="summary">Summary</span>.';
    const frontmatter = composeFrontmatter(managedFrontmatter(page, 'Controls', null), {}, null, page);
    const saved = renderPageText(frontmatter, null, body);
    const reopened = readPageText(saved);

    expect(reopened.error).toBeNull();
    expect(reopened.controls).toEqual([control]);
    const parsed = markdownToDoc(reopened.body);
    expect(parsed.content?.[0]?.content).toContainEqual({
      type: 'namedControl', attrs: { controlId: 'summary', label: 'Summary' },
    });
    expect(docToMarkdown(parsed)).toContain('<span data-morrow-control="summary">Summary</span>');
    expect(findUnrepresentablePageContent(saved)).toBeNull();

    const missingDefinition = renderPageText(frontmatter, null, '<span data-morrow-control="missing">Missing</span>');
    expect(findUnrepresentablePageContent(missingDefinition)).not.toBeNull();
  });

  it('writes an unconfigured draft as literal text and never a dangling marker', () => {
    const draft = {
      type: 'doc',
      content: [{
        type: 'paragraph',
        content: [{ type: 'namedControl', attrs: { controlId: 'pending', label: 'Pending field', provisional: true } }],
      }],
    };
    const body = docToMarkdown(draft);
    expect(body).toContain('Pending field');
    expect(body).not.toContain('data-morrow-control');
    expect(findUnrepresentablePageContent(body)).toBeNull();
  });

  it('duplicates a note with literal control text and no copied definition', () => {
    const source = { ...newPageMeta({ id: 'source', parentId: null, title: 'Source', createdAt: 1 }), controls: [control] };
    const state: WorkspaceState = {
      pages: { source },
      docs: { source: { type: 'doc', content: [{ type: 'paragraph', content: [
        { type: 'namedControl', attrs: { controlId: control.id, pageId: 'source', label: control.name } },
      ] }] } },
    };
    const duplicated = apply(state, { type: 'page.duplicate', id: 'source', newId: 'copy', now: 2 });
    expect(duplicated.pages.copy!.controls).toEqual([]);
    expect(duplicated.docs.source!.content?.[0]?.content?.[0]).toMatchObject({
      type: 'namedControl', attrs: { pageId: 'source', controlId: control.id },
    });
    expect(duplicated.docs.copy!.content?.[0]?.content?.[0]).toEqual({ type: 'text', text: control.name });
  });
});
