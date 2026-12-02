import { describe, expect, it } from 'vitest';
import { docToPlainText, validateDoc } from './doc';
import { markdownToDoc } from './markdown/parse';
import { docToMarkdown } from './markdown/serialize';
import {
  decodePolarisDadosViewMarker,
  encodePolarisDadosViewMarker,
  isPolarisDadosViewData,
  polarisDadosViewDocIssue,
} from './polarisDadosView';
import type { PolarisDadosViewData } from './polarisDadosView';
import { docToHtml } from './site';
import { findUnrepresentablePageContent } from './vault/compatibility';

function sampleView(overrides: Partial<PolarisDadosViewData> = {}): PolarisDadosViewData {
  return {
    version: 1,
    viewId: 'view-1',
    sourceDatabaseId: 'db-1',
    title: 'Sprint View',
    columnOrder: ['done', 'notes'],
    filter: { propertyId: 'score', op: 'gte', value: 10 },
    ...overrides,
  };
}

describe('polarisDadosView codec (#134 / #361)', () => {
  it('round-trips canonical linked-view markers through Markdown, doc validation, plain text, and HTML', () => {
    const viewA = sampleView({ viewId: 'lv-a', title: 'Alpha View' });
    const viewB = sampleView({ viewId: 'lv-b', title: 'Beta View', columnOrder: ['score'], filter: null });
    const md = `# Linked Host\n\n${encodePolarisDadosViewMarker(viewA)}\n\n${encodePolarisDadosViewMarker(viewB)}\n`;

    expect(findUnrepresentablePageContent(md)).toBeNull();
    const doc = markdownToDoc(md);
    expect(validateDoc(doc).ok).toBe(true);
    expect(polarisDadosViewDocIssue(doc)).toBeNull();
    expect(doc.content?.filter((node) => node.type === 'polarisDadosView')).toHaveLength(2);
    expect(docToMarkdown(doc)).toBe(md);

    const text = docToPlainText(doc);
    expect(text).toContain('Alpha View');
    expect(text).toContain('Beta View');

    const html = docToHtml(doc, {
      href: () => null,
      assetPath: () => '',
      titleOf: () => null,
      renderMath: () => '',
    });
    expect(html).toContain('linked-view-fallback');
    expect(html).toContain('Alpha View');
    expect(html).toContain('Beta View');
  });

  it('rejects duplicate viewId, malformed markers, and invalid list placement without dropping safety guards', () => {
    const view = sampleView();
    const marker = encodePolarisDadosViewMarker(view);
    expect(decodePolarisDadosViewMarker(marker)).toEqual(view);
    expect(decodePolarisDadosViewMarker('<!-- morrow:polaris-dados-view:v1:abc -->')).toBeNull();
    expect(isPolarisDadosViewData({ version: 1, viewId: 'x' })).toBe(false);

    const duplicateMd = `# Duplicate\n\n${marker}\n\n${marker}\n`;
    expect(findUnrepresentablePageContent(duplicateMd)).toMatch(/Morrow block marker/i);

    const listStartMd = `- ${marker}\n`;
    expect(findUnrepresentablePageContent(listStartMd)).toMatch(/Morrow block marker/i);
    const listDoc = markdownToDoc(listStartMd);
    expect(JSON.stringify(listDoc)).not.toContain('"polarisDadosView"');
  });
});
