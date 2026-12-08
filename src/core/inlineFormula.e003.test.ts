import { describe, expect, it } from 'vitest';
import { computeRuntimeFormula } from './legacyFormula';
import { formulaBindingsMatchSyntaxRoles } from './namedReferenceNetwork';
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

  it('round trips named control and result bindings by page and object ID', () => {
    const attrs = {
      resultId: 'named_result',
      pageId: 'writer',
      name: 'Total',
      formula: 'Budget + Fee',
      bindings: [
        { start: 0, end: 6, source: 'Budget', kind: 'control', pageId: 'source', controlId: 'budget' },
        { start: 9, end: 12, source: 'Fee', kind: 'result', pageId: 'source', resultId: 'fee' },
      ],
      outputType: 'auto',
      format: {},
    };
    const encoded = encodeInlineFormulaAttrs(attrs)!;

    expect(decodeInlineFormulaAttrs(encoded)).toEqual(attrs);
    expect(markdownToDoc(`<span data-morrow-result="${encoded}">Total</span>`)
      .content?.[0]?.content?.find((node) => node.type === 'calculatedResult')?.attrs).toEqual(attrs);
    expect(encodeInlineFormulaAttrs({ ...attrs, bindings: [attrs.bindings[0], { ...attrs.bindings[1], start: 5 }] })).toBeNull();
    expect(encodeInlineFormulaAttrs({ ...attrs, bindings: [{ ...attrs.bindings[0], controlId: 'bad id' }, attrs.bindings[1]] })).toBeNull();
  });

  it('rejects bindings on literals and preserves explicit aliases for reserved names', () => {
    const attrs = {
      resultId: 'literal_binding',
      pageId: 'note',
      name: 'Total',
      formula: '1 + 2',
      bindings: [
        { start: 0, end: 1, source: '1', kind: 'control', pageId: 'inputs', controlId: 'amount' },
      ],
      outputType: 'auto',
      format: {},
    };
    expect(encodeInlineFormulaAttrs(attrs)).toBeNull();

    const aliased = {
      ...attrs,
      resultId: 'reserved_alias',
      formula: 'ref_blank + 2',
      bindings: [
        {
          start: 0,
          end: 9,
          source: 'ref_blank',
          kind: 'control',
          pageId: 'inputs',
          controlId: 'blank',
        },
      ],
    };
    expect(decodeInlineFormulaAttrs(encodeInlineFormulaAttrs(aliased))).toEqual(aliased);
  });

  it('accepts a bound literal key in row indexing but rejects a free string literal binding', () => {
    const indexed = 'thisRow["Amount"]';
    const propertyStart = indexed.indexOf('"Amount"');
    const propertyBinding = {
      start: propertyStart,
      end: propertyStart + '"Amount"'.length,
      source: '"Amount"',
      kind: 'property' as const,
      databaseId: 'inventory',
      propertyId: 'amount',
    };
    expect(formulaBindingsMatchSyntaxRoles(indexed, [propertyBinding])).toBe(true);
    expect(
      encodeInlineFormulaAttrs({
        resultId: 'indexed_property',
        pageId: 'note',
        name: 'Amount',
        formula: indexed,
        bindings: [propertyBinding],
        outputType: 'auto',
        format: {},
      }),
    ).not.toBeNull();

    const unrelated = '1 + "Amount"';
    const literalStart = unrelated.indexOf('"Amount"');
    expect(
      formulaBindingsMatchSyntaxRoles(unrelated, [
        { ...propertyBinding, start: literalStart, end: literalStart + '"Amount"'.length },
      ]),
    ).toBe(false);

    const computedObject = '(1 + 2)["Amount"]';
    const computedPropertyStart = computedObject.indexOf('"Amount"');
    expect(
      formulaBindingsMatchSyntaxRoles(computedObject, [
        {
          ...propertyBinding,
          start: computedPropertyStart,
          end: computedPropertyStart + '"Amount"'.length,
        },
      ]),
    ).toBe(false);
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
