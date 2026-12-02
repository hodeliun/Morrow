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

  it('preserves v1 backward compatibility while round-tripping optional #365 fields and hiding source identity when hideTitle is true', () => {
    const legacyV1Marker = encodePolarisDadosViewMarker(
      sampleView({ viewId: 'lv-legacy', title: 'Legacy V1' }),
    );
    const decodedLegacy = decodePolarisDadosViewMarker(legacyV1Marker);
    expect(decodedLegacy).toEqual({
      version: 1,
      viewId: 'lv-legacy',
      sourceDatabaseId: 'db-1',
      title: 'Legacy V1',
      columnOrder: ['done', 'notes'],
      filter: { propertyId: 'score', op: 'gte', value: 10 },
    });
    expect(encodePolarisDadosViewMarker(decodedLegacy)).toBe(legacyV1Marker);

    const hiddenCollapsedView = sampleView({
      viewId: 'lv-hidden',
      title: 'Private Local Title',
      hideTitle: true,
      collapsed: true,
      layout: 'list',
      search: 'Alpha',
    });
    const marker = encodePolarisDadosViewMarker(hiddenCollapsedView);
    expect(decodePolarisDadosViewMarker(marker)).toEqual(hiddenCollapsedView);

    const md = `# Host\n\n${legacyV1Marker}\n\n${marker}\n`;
    expect(findUnrepresentablePageContent(md)).toBeNull();
    const doc = markdownToDoc(md);
    expect(validateDoc(doc).ok).toBe(true);
    expect(polarisDadosViewDocIssue(doc)).toBeNull();
    expect(docToMarkdown(doc)).toBe(md);

    // Hidden title must not expose local title or source database ID in plain text or HTML fallback
    const hiddenOnlyDoc = markdownToDoc(`# Host\n\n${marker}\n`);
    const plain = docToPlainText(hiddenOnlyDoc);
    expect(plain).not.toContain('Private Local Title');
    expect(plain).not.toContain('db-1');
    const html = docToHtml(hiddenOnlyDoc, {
      href: () => null,
      assetPath: () => '',
      titleOf: () => null,
      renderMath: () => '',
    });
    expect(html).not.toContain('Private Local Title');
    expect(html).not.toContain('db-1');

    // Rejects invalid optional field types or non-canonical payloads
    expect(isPolarisDadosViewData({ ...sampleView(), hideTitle: 'yes' })).toBe(false);
    expect(isPolarisDadosViewData({ ...sampleView(), layout: 'kanban' })).toBe(false);
    expect(isPolarisDadosViewData({ ...sampleView(), search: 'x'.repeat(501) })).toBe(false);
    const nonCanonicalJson = JSON.stringify({ ...sampleView(), hideTitle: false });
    const nonCanonicalB64 = btoa(nonCanonicalJson).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(decodePolarisDadosViewMarker(`<!-- morrow:polaris-dados-view:v1:${nonCanonicalB64} -->`)).toBeNull();
  });

  it('round-trips #367 filterGroups and per-column layout fields while omitting defaults and preserving v1 compatibility', () => {
    const richView = sampleView({
      viewId: 'lv-rich',
      title: 'Rich Layout View',
      filter: null,
      filterGroups: {
        combinator: 'or',
        groups: [
          {
            id: 'g-1',
            combinator: 'and',
            rules: [
              { propertyId: 'notes', op: 'contains', value: 'urgent' },
              { propertyId: 'score', op: 'gte', value: 10 },
            ],
          },
          {
            id: 'g-2',
            combinator: 'and',
            rules: [{ propertyId: 'done', op: 'is_true' }],
          },
        ],
      },
      columnWidths: { notes: 240, 'row-title': 300 },
      hiddenColumns: ['archived'],
      columnAlign: { done: 'center', score: 'right' },
      columnWrap: { notes: 'wrap' },
    });

    const marker = encodePolarisDadosViewMarker(richView);
    const decoded = decodePolarisDadosViewMarker(marker);
    expect(decoded).toEqual({
      ...richView,
      // Canonical key order for columnWidths / columnAlign
      columnWidths: { notes: 240, 'row-title': 300 },
      columnAlign: { done: 'center', score: 'right' },
    });

    const md = `# Rich Host\n\n${marker}\n`;
    expect(findUnrepresentablePageContent(md)).toBeNull();
    const doc = markdownToDoc(md);
    expect(validateDoc(doc).ok).toBe(true);
    expect(polarisDadosViewDocIssue(doc)).toBeNull();
    expect(docToMarkdown(doc)).toBe(md);

    // Defaults are omitted in canonical encoding
    const withDefaults = sampleView({
      viewId: 'lv-defaults',
      filterGroups: { combinator: 'and', groups: [] },
      columnWidths: {},
      hiddenColumns: [],
      columnAlign: { notes: 'left' },
      columnWrap: { notes: 'nowrap' },
    });
    const canonicalDefaults = encodePolarisDadosViewMarker(withDefaults);
    expect(decodePolarisDadosViewMarker(canonicalDefaults)).toEqual({
      version: 1,
      viewId: 'lv-defaults',
      sourceDatabaseId: 'db-1',
      title: 'Sprint View',
      columnOrder: ['done', 'notes'],
      filter: { propertyId: 'score', op: 'gte', value: 10 },
    });

    // Rejects non-canonical default payloads and out-of-range widths
    const nonCanonicalAlign = JSON.stringify({ ...sampleView(), columnAlign: { notes: 'left' } });
    const nonCanonicalAlignB64 = btoa(nonCanonicalAlign).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(decodePolarisDadosViewMarker(`<!-- morrow:polaris-dados-view:v1:${nonCanonicalAlignB64} -->`)).toBeNull();
    expect(isPolarisDadosViewData({ ...sampleView(), columnWidths: { notes: 20 } })).toBe(false);
    expect(isPolarisDadosViewData({ ...sampleView(), columnWidths: { notes: 5000 } })).toBe(false);
    expect(isPolarisDadosViewData({ ...sampleView(), hiddenColumns: ['dup', 'dup'] })).toBe(false);
    expect(isPolarisDadosViewData({ ...sampleView(), columnAlign: { notes: 'justify' } })).toBe(false);
    expect(isPolarisDadosViewData({ ...sampleView(), columnWrap: { notes: 'ellipsis' } })).toBe(false);
  });

  it('round-trips #370 frozenColumns and rowHeight while omitting defaults and rejecting invalid values', () => {
    const frozenTallView = sampleView({
      viewId: 'lv-frozen',
      title: 'Frozen Tall View',
      frozenColumns: 3,
      rowHeight: 'tall',
    });
    const marker = encodePolarisDadosViewMarker(frozenTallView);
    expect(decodePolarisDadosViewMarker(marker)).toEqual(frozenTallView);

    const md = `# Frozen Host\n\n${marker}\n`;
    expect(findUnrepresentablePageContent(md)).toBeNull();
    const doc = markdownToDoc(md);
    expect(validateDoc(doc).ok).toBe(true);
    expect(polarisDadosViewDocIssue(doc)).toBeNull();
    expect(docToMarkdown(doc)).toBe(md);

    // Defaults (0 / 'normal') are omitted in canonical encoding
    const withDefaults = sampleView({
      viewId: 'lv-frozen-defaults',
      frozenColumns: 0,
      rowHeight: 'normal',
    });
    const canonicalDefaults = encodePolarisDadosViewMarker(withDefaults);
    expect(decodePolarisDadosViewMarker(canonicalDefaults)).toEqual({
      version: 1,
      viewId: 'lv-frozen-defaults',
      sourceDatabaseId: 'db-1',
      title: 'Sprint View',
      columnOrder: ['done', 'notes'],
      filter: { propertyId: 'score', op: 'gte', value: 10 },
    });

    // Rejects non-canonical defaults and invalid values
    const nonCanonicalFrozen = JSON.stringify({ ...sampleView(), frozenColumns: 0 });
    const nonCanonicalFrozenB64 = btoa(nonCanonicalFrozen).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(decodePolarisDadosViewMarker(`<!-- morrow:polaris-dados-view:v1:${nonCanonicalFrozenB64} -->`)).toBeNull();

    const nonCanonicalHeight = JSON.stringify({ ...sampleView(), rowHeight: 'normal' });
    const nonCanonicalHeightB64 = btoa(nonCanonicalHeight).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(decodePolarisDadosViewMarker(`<!-- morrow:polaris-dados-view:v1:${nonCanonicalHeightB64} -->`)).toBeNull();

    expect(isPolarisDadosViewData({ ...sampleView(), frozenColumns: -1 })).toBe(false);
    expect(isPolarisDadosViewData({ ...sampleView(), frozenColumns: 5 })).toBe(false);
    expect(isPolarisDadosViewData({ ...sampleView(), frozenColumns: 1.5 })).toBe(false);
    expect(isPolarisDadosViewData({ ...sampleView(), rowHeight: 'huge' })).toBe(false);
  });
});
