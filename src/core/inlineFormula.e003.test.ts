import { describe, expect, it } from 'vitest';
import { computeRuntimeFormula } from './legacyFormula';
import {
  decodeInlineFormulaAttrs,
  displayInlineFormulaValue,
  encodeInlineFormulaAttrs,
  inlineFormulaMarkerFromHtml,
  presentInlineFormulaResult,
} from './inlineFormula';
import { markdownToDoc } from './markdown/parse';
import { docToMarkdown } from './markdown/serialize';
import { preserveInlineFormulaSource, scanInlineFormulaMarkers } from './vault/compatibility';

describe('inline formula markers and scalar values', () => {
  it('round trips an inline formula name and expression through Markdown', () => {
    const attrs = {
      resultId: 'result_1',
      pageId: 'note',
      name: 'Total',
      formula: '1 + 2',
      bindings: [],
      outputType: 'auto',
      format: {},
    };
    const encoded = encodeInlineFormulaAttrs(attrs)!;
    const markdown = `Before <span data-morrow-result="${encoded}">Total</span> after`;
    const parsed = markdownToDoc(markdown);
    const result = parsed.content?.[0]?.content?.find((node) => node.type === 'calculatedResult');

    expect(result?.attrs).toEqual(attrs);
    expect(markdownToDoc(docToMarkdown(parsed))).toEqual(parsed);
    expect(decodeInlineFormulaAttrs(encoded)).toEqual(attrs);
    expect(inlineFormulaMarkerFromHtml(`<span data-morrow-result="${encoded}">`)).toEqual(attrs);
  });

  it('round trips a valid non-ASCII formula beyond the former encoded limit', () => {
    const attrs = {
      resultId: 'large_formula',
      pageId: 'note',
      name: 'Long value',
      formula: JSON.stringify('漢'.repeat(1500)),
      bindings: [],
      outputType: 'text',
      format: {},
    };
    const encoded = encodeInlineFormulaAttrs(attrs)!;
    const markdown = `before <span data-morrow-result="${encoded}">Long value</span> after`;
    const parsed = markdownToDoc(markdown);

    expect(attrs.formula.length).toBe(1502);
    expect(encoded.length).toBeGreaterThan(12_000);
    expect(decodeInlineFormulaAttrs(encoded)).toEqual(attrs);
    expect(parsed.content?.[0]?.content?.find((node) => node.type === 'calculatedResult')?.attrs).toEqual(attrs);
    expect(markdownToDoc(docToMarkdown(parsed))).toEqual(parsed);
  });

  it('keeps representable Markdown marks and the raw scalar span when only nearby prose changes', () => {
    const attrs = {
      resultId: 'marked_result',
      pageId: 'note',
      name: 'Label',
      formula: '12',
      bindings: [],
      outputType: 'auto',
      format: {},
    };
    const encoded = encodeInlineFormulaAttrs(attrs)!;
    const source = `Before **<span data-morrow-result='${encoded}'>Saved &amp; tax</span>** after`;
    const parsed = markdownToDoc(source);
    const formula = parsed.content?.[0]?.content?.find((node) => node.type === 'calculatedResult');
    expect(formula?.marks).toEqual([{ type: 'bold' }]);

    const serialized = docToMarkdown(parsed);
    expect(serialized).toContain(`**<span data-morrow-result="${encoded}">Label</span>**`);
    expect(preserveInlineFormulaSource(source, serialized)).toBe(`${source}\n`);

    formula!.attrs!.formula = '13';
    const changed = preserveInlineFormulaSource(source, docToMarkdown(parsed));
    const changedPayload = encodeInlineFormulaAttrs({ ...attrs, formula: '13' })!;
    expect(changed).toContain(`data-morrow-result='${changedPayload}'>Saved &amp; tax</span>`);
    expect(changed).not.toContain('>Label</span>');

    formula!.attrs!.name = 'Renamed';
    const renamed = preserveInlineFormulaSource(source, docToMarkdown(parsed));
    expect(renamed).toContain('>Renamed</span>');
    expect(renamed).not.toContain('Saved &amp; tax');
  });

  it('formats typed currency results with their saved locale, currency, and precision', () => {
    const presentation = presentInlineFormulaResult('12', 12, {
      outputType: 'currency',
      format: { currency: 'BRL', locale: 'pt-BR', precision: 2 },
    });
    expect(presentation).toEqual({ status: 'value', value: 'R$ 12,00' });
  });

  it('matches only active Markdown spans, excluding code, fences, and comments', () => {
    const attrs = {
      resultId: 'active_only',
      pageId: 'note',
      name: 'Label',
      formula: '12',
      bindings: [],
      outputType: 'auto',
      format: {},
    };
    const encoded = encodeInlineFormulaAttrs(attrs)!;
    const literal = `<span data-morrow-result='${encoded}'>Literal demo</span>`;
    const active = `<span data-morrow-result='${encoded}'>Saved &amp; tax</span>`;
    const markdown = `~~~html\n${literal}\n~~~\n\n\`${literal}\` <!-- ${literal} --> ${active}\n`;

    const scanned = scanInlineFormulaMarkers(markdown);
    expect(scanned.count).toBe(1);
    expect(scanned.spans).toHaveLength(1);
    expect(scanned.spans[0]?.fallback).toBe('Saved &amp; tax');
  });

  it('accepts T29 scalar output and format fields while validating bounded scale settings', () => {
    const attrs = {
      resultId: 'scale_result',
      pageId: 'note',
      name: '',
      formula: '3',
      bindings: [],
      outputType: 'scale',
      format: { min: 1, max: 5, step: 1, scaleIcon: 'number', color: 'blue', showValue: true },
    };
    const encoded = encodeInlineFormulaAttrs(attrs);
    expect(encoded).not.toBeNull();
    expect(decodeInlineFormulaAttrs(encoded)).toEqual(attrs);
    expect(encodeInlineFormulaAttrs({ ...attrs, format: { ...attrs.format, step: 0.3 } })).toBeNull();
    expect(encodeInlineFormulaAttrs({ ...attrs, format: { ...attrs.format, futureFormat: true } })).toBeNull();

    const dateAttrs = {
      ...attrs,
      outputType: 'date',
      format: { locale: 'pt-BR', dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC', durationUnit: 'days', linkLabel: 'See date' },
    };
    expect(decodeInlineFormulaAttrs(encodeInlineFormulaAttrs(dateAttrs))).toEqual(dateAttrs);
  });

  it('keeps blank, zero, false and formula errors distinct', () => {
    const evaluate = (formula: string) =>
      computeRuntimeFormula(formula, {}, new Date('2026-12-07T12:00:00Z'));
    expect(displayInlineFormulaValue(evaluate('null').value)).toBe('[]');
    expect(displayInlineFormulaValue(evaluate('0').value)).toBe('0');
    expect(displayInlineFormulaValue(evaluate('false').value)).toBe('false');
    expect(displayInlineFormulaValue(evaluate('""').value)).toBe('[]');
    expect(presentInlineFormulaResult('', null)).toEqual({ status: 'unconfigured' });
    expect(presentInlineFormulaResult('null', null)).toEqual({ status: 'value', value: '[]' });
    expect(evaluate('1 / 0').error).toMatch(/Division by zero/i);
    expect(displayInlineFormulaValue(evaluate('1 / 0').value)).toBe('[]');
  });

  it('rejects malformed marker payloads instead of treating them as supported formulas', () => {
    expect(decodeInlineFormulaAttrs('%7B%22resultId%22%3A%22bad%20id%22%7D')).toBeNull();
    const attrs = {
      resultId: 'ok',
      pageId: 'note',
      name: 'A',
      formula: '1',
      bindings: [],
      outputType: 'auto',
      format: {},
    };
    expect(encodeInlineFormulaAttrs({ ...attrs, unsupported: true })).toBeNull();
    expect(encodeInlineFormulaAttrs({ ...attrs, bindings: [{ pageId: 'other' }] })).toBeNull();
    expect(encodeInlineFormulaAttrs({ ...attrs, formula: '\u0000' })).toBeNull();
    expect(encodeInlineFormulaAttrs({ ...attrs, formula: '\u0085' })).toBeNull();
    expect(encodeInlineFormulaAttrs({ ...attrs, formula: '\ud800' })).toBeNull();
    expect(encodeInlineFormulaAttrs({ ...attrs, formula: 'x'.repeat(2001) })).toBeNull();
  });
});
