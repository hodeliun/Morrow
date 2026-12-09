import { afterEach, describe, expect, it } from 'vitest';
import { applyCommand } from './commands';
import {
  createDocumentFormulaEvaluationContext,
  documentFormulaResult,
  setLegacyFormulaContextFactory,
} from './database';
import {
  formulaBindingAt,
  bindPageFormulaReferences,
  documentResults,
  namedFormulaBindingSignature,
  namedFormulaReferences,
} from './namedReferenceNetwork';
import { emptyDoc, newPageMeta } from './model';
import type { FormulaReferenceBinding, NamedControlDef, WorkspaceState } from './model';
import type { FormulaRuntimeValue } from './legacyFormula';

afterEach(() => setLegacyFormulaContextFactory(null));

function binding(
  source: string,
  alias: string,
  pageId: string,
  id: string,
  kind: 'control' | 'result',
): FormulaReferenceBinding {
  const start = source.indexOf(alias);
  const common = { start, end: start + alias.length, source: alias, pageId };
  return kind === 'control' ? { ...common, kind, controlId: id } : { ...common, kind, resultId: id };
}

function resultNode(
  pageId: string,
  resultId: string,
  name: string,
  formula: string,
  bindings: FormulaReferenceBinding[] = [],
) {
  return {
    type: 'calculatedResult',
    attrs: { pageId, resultId, name, formula, bindings, outputType: 'auto', format: {} },
  };
}

function installResolver(state: WorkspaceState, onEvaluation?: () => void): void {
  setLegacyFormulaContextFactory((_page, property, _database, _evaluateDependency, evaluationContext) => {
    onEvaluation?.();
    return {
      resolveIdentifier(_name, span) {
        const source = property.formula ?? '';
        const reference = formulaBindingAt(source, property.formulaBindings ?? [], span);
        if (!reference) return undefined;
        if (reference.kind === 'ambiguous')
          throw new Error(`“${reference.source}” is ambiguous; choose a control or calculated result.`);
        if (reference.kind === 'control') {
          const control = state.pages[reference.pageId]?.controls?.find(
            (item) => item.id === reference.controlId,
          );
          if (!control) throw new Error(`Bound control “${reference.source}” is unavailable.`);
          return Array.isArray(control.value) ? [...control.value] : control.value;
        }
        if (reference.kind === 'result') {
          const result = documentFormulaResult(
            reference.pageId,
            reference.resultId,
            state,
            undefined,
            undefined,
            undefined,
            evaluationContext,
          );
          if (result.error) throw new Error(result.error);
          return result.value as FormulaRuntimeValue;
        }
        return undefined;
      },
    };
  });
}

const numericControl: NamedControlDef = {
  id: 'income',
  name: 'Income',
  type: 'number',
  value: 40,
  defaultValue: 0,
};

describe('named reference network (#395)', () => {
  it('lists cross-page controls, binds only explicit choices, and survives rename by ID', () => {
    const source = newPageMeta({ id: 'source', parentId: null, title: 'Source', controls: [numericControl] });
    const writer = newPageMeta({ id: 'writer', parentId: null, title: 'Writer' });
    const summary = newPageMeta({ id: 'summary-page', parentId: null, title: 'Summary' });
    const discountFormula = 'Income / 10';
    const totalFormula = 'Discount + 2';
    const state: WorkspaceState = {
      pages: { source, writer, [summary.id]: summary },
      docs: {
        source: emptyDoc(),
        writer: emptyDoc(),
        [summary.id]: {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                resultNode('summary-page', 'discount', 'Discount', discountFormula, [
                  binding(discountFormula, 'Income', 'source', 'income', 'control'),
                ]),
                resultNode('summary-page', 'total', 'Total', totalFormula, [
                  binding(totalFormula, 'Discount', 'summary-page', 'discount', 'result'),
                ]),
              ],
            },
          ],
        },
      },
    };

    expect(namedFormulaReferences(state)).toEqual([
      { pageId: 'source', kind: 'control', id: 'income', name: 'Income' },
      { pageId: 'summary-page', kind: 'result', id: 'discount', name: 'Discount' },
      { pageId: 'summary-page', kind: 'result', id: 'total', name: 'Total' },
    ]);
    expect(bindPageFormulaReferences('Income + 1', 'writer', state)).toEqual([]);

    installResolver(state);
    expect(documentFormulaResult('summary-page', 'total', state)).toEqual({ value: 6, error: null });
    const renamed: WorkspaceState = {
      ...state,
      pages: {
        ...state.pages,
        source: { ...source, controls: [{ ...numericControl, name: 'Monthly income' }] },
      },
    };
    installResolver(renamed);
    expect(documentFormulaResult('summary-page', 'total', renamed)).toEqual({ value: 6, error: null });
    expect(JSON.stringify(state.docs['summary-page'])).toContain('Income / 10');

    const renamedResult: WorkspaceState = {
      ...renamed,
      docs: {
        ...renamed.docs,
        'summary-page': {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                resultNode('summary-page', 'discount', 'Net income', discountFormula, [
                  binding(discountFormula, 'Income', 'source', 'income', 'control'),
                ]),
                resultNode('summary-page', 'total', 'Total', totalFormula, [
                  binding(totalFormula, 'Discount', 'summary-page', 'discount', 'result'),
                ]),
              ],
            },
          ],
        },
      },
    };
    installResolver(renamedResult);
    expect(documentFormulaResult('summary-page', 'total', renamedResult)).toEqual({ value: 6, error: null });

    const removedControl: WorkspaceState = {
      ...renamed,
      pages: { ...renamed.pages, source: { ...renamed.pages.source!, controls: [] } },
    };
    installResolver(removedControl);
    expect(documentFormulaResult('summary-page', 'total', removedControl).error).toBe(
      'Bound control “Income” is unavailable.',
    );

    const removedResult: WorkspaceState = {
      ...state,
      docs: {
        ...state.docs,
        'summary-page': {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                resultNode('summary-page', 'total', 'Total', totalFormula, [
                  binding(totalFormula, 'Discount', 'summary-page', 'discount', 'result'),
                ]),
              ],
            },
          ],
        },
      },
    };
    installResolver(removedResult);
    expect(documentFormulaResult('summary-page', 'total', removedResult).error).toBe(
      'Bound calculated result “discount” is unavailable.',
    );
  });

  it('marks duplicate local names ambiguous and stops result cycles deterministically', () => {
    const repeatedName = { ...numericControl, name: 'Tally' };
    const local = newPageMeta({
      id: 'local',
      parentId: null,
      title: 'Local',
      controls: [
        { ...repeatedName, id: 'tally-a' },
        { ...repeatedName, id: 'tally-b', value: 2 },
      ],
    });
    const localState: WorkspaceState = { pages: { local }, docs: { local: emptyDoc() } };
    const ambiguous = bindPageFormulaReferences('Tally + 1', 'local', localState);
    expect(ambiguous).toEqual([{ start: 0, end: 5, source: 'Tally', kind: 'ambiguous', pageId: 'local' }]);
    const formula = 'Tally + 1';
    const ambiguousState: WorkspaceState = {
      ...localState,
      docs: {
        local: { type: 'doc', content: [resultNode('local', 'ambiguous', 'Ambiguous', formula, ambiguous)] },
      },
    };
    installResolver(ambiguousState);
    expect(documentFormulaResult('local', 'ambiguous', ambiguousState).error).toBe(
      '“Tally” is ambiguous; choose a control or calculated result.',
    );

    const pageA = newPageMeta({ id: 'cycle-a', parentId: null, title: 'Cycle A' });
    const pageB = newPageMeta({ id: 'cycle-b', parentId: null, title: 'Cycle B' });
    const alpha = 'Beta + 1';
    const beta = 'Alpha + 1';
    const cycleState: WorkspaceState = {
      pages: { 'cycle-a': pageA, 'cycle-b': pageB },
      docs: {
        'cycle-a': {
          type: 'doc',
          content: [
            resultNode('cycle-a', 'alpha', 'Alpha', alpha, [
              binding(alpha, 'Beta', 'cycle-b', 'beta', 'result'),
            ]),
          ],
        },
        'cycle-b': {
          type: 'doc',
          content: [
            resultNode('cycle-b', 'beta', 'Beta', beta, [
              binding(beta, 'Alpha', 'cycle-a', 'alpha', 'result'),
            ]),
          ],
        },
      },
    };
    installResolver(cycleState);
    expect(documentFormulaResult('cycle-a', 'alpha', cycleState).error).toBe(
      'Formula cycle detected at “Alpha”',
    );

    const chainPage = newPageMeta({ id: 'chain', parentId: null, title: 'Chain' });
    const chainResults = Array.from({ length: 65 }, (_item, index) => {
      const formula = index < 64 ? `R${index + 1}` : '1';
      const bindings =
        index < 64 ? [binding(formula, formula, 'chain', `result-${index + 1}`, 'result')] : [];
      return resultNode('chain', `result-${index}`, `R${index}`, formula, bindings);
    });
    const deepState: WorkspaceState = {
      pages: { chain: chainPage },
      docs: { chain: { type: 'doc', content: chainResults } },
    };
    installResolver(deepState);
    expect(documentFormulaResult('chain', 'result-0', deepState).error).toBe(
      'Formula nesting is limited to 64 levels',
    );
  });

  it('memoizes shared result dependencies and uses a revision fallback when the graph exceeds budget', () => {
    const page = newPageMeta({ id: 'dag', parentId: null, title: 'DAG', controls: [numericControl] });
    const levels = 12;
    const results = Array.from({ length: levels + 1 }, (_item, index) => {
      const formula = index < levels ? `R${index + 1}+R${index + 1}` : 'Income + 1';
      const bindings: FormulaReferenceBinding[] = [];
      if (index < levels) {
        const alias = `R${index + 1}`;
        let from = 0;
        while (from < formula.length) {
          const start = formula.indexOf(alias, from);
          if (start < 0) break;
          bindings.push({
            start,
            end: start + alias.length,
            source: alias,
            kind: 'result',
            pageId: 'dag',
            resultId: `result-${index + 1}`,
          });
          from = start + alias.length;
        }
      } else {
        bindings.push(binding(formula, 'Income', 'dag', 'income', 'control'));
      }
      return resultNode('dag', `result-${index}`, `R${index}`, formula, bindings);
    });
    const state: WorkspaceState = {
      pages: { dag: page },
      docs: { dag: { type: 'doc', content: results } },
    };
    const rootBinding = {
      start: 0,
      end: 2,
      source: 'R0',
      kind: 'result' as const,
      pageId: 'dag',
      resultId: 'result-0',
    };
    const signature = namedFormulaBindingSignature(rootBinding, state);
    expect(signature).toBe(namedFormulaBindingSignature(rootBinding, state));
    expect(signature.length).toBeLessThan(20_000);

    const editedLeaf: WorkspaceState = {
      ...state,
      pages: {
        ...state.pages,
        dag: { ...page, controls: [{ ...numericControl, value: 41 }] },
      },
    };
    expect(namedFormulaBindingSignature(rootBinding, editedLeaf)).not.toBe(signature);

    const largeResults = Array.from({ length: 260 }, (_item, index) => {
      const formula = index < 259 ? `R${index + 1}` : 'Income';
      const child = `R${index + 1}`;
      const bindings =
        index < 259
          ? [binding(formula, child, 'dag', `large-result-${index + 1}`, 'result')]
          : [binding(formula, 'Income', 'dag', 'income', 'control')];
      return resultNode('dag', `large-result-${index}`, `R${index}`, formula, bindings);
    });
    const largeState: WorkspaceState = {
      pages: { dag: page },
      docs: { dag: { type: 'doc', content: largeResults } },
    };
    const largeBinding = {
      start: 0,
      end: 2,
      source: 'R0',
      kind: 'result' as const,
      pageId: 'dag',
      resultId: 'large-result-0',
    };
    const fallback = namedFormulaBindingSignature(largeBinding, largeState);
    expect(fallback).toContain('workspace-revision');
    expect(fallback.length).toBeLessThan(100);
    expect(
      namedFormulaBindingSignature(largeBinding, {
        ...largeState,
        pages: { dag: { ...page, controls: [{ ...numericControl, value: 41 }] } },
      }),
    ).not.toBe(fallback);
  });

  it('binds T29 legacy result names while evaluating an explicitly linked result', () => {
    const pitch = { ...numericControl, id: 'pitch', name: 'Pitch', value: 40 };
    const page = newPageMeta({ id: 'legacy-chain', parentId: null, title: 'Legacy chain', controls: [pitch] });
    const outerFormula = 'DerivedPitch + 2';
    const state: WorkspaceState = {
      pages: { 'legacy-chain': page },
      docs: {
        'legacy-chain': {
          type: 'doc',
          content: [
            resultNode('legacy-chain', 'derived', 'DerivedPitch', 'Pitch + 2'),
            resultNode('legacy-chain', 'total', 'Total', outerFormula, [
              binding(outerFormula, 'DerivedPitch', 'legacy-chain', 'derived', 'result'),
            ]),
          ],
        },
      },
    };
    installResolver(state);

    expect(documentFormulaResult('legacy-chain', 'derived', state)).toEqual({ value: 42, error: null });
    expect(documentFormulaResult('legacy-chain', 'total', state)).toEqual({ value: 44, error: null });
  });

  it('memoizes completed named results across repeated branches within one root evaluation', () => {
    const evaluateChain = (levels: number): { value: unknown; evaluations: number } => {
      const page = newPageMeta({ id: `dag-${levels}`, parentId: null, title: `DAG ${levels}` });
      const results = Array.from({ length: levels }, (_item, index) => {
        const formula = index < levels - 1 ? `R${index + 1}+R${index + 1}` : '1';
        const bindings: FormulaReferenceBinding[] = [];
        if (index < levels - 1) {
          const alias = `R${index + 1}`;
          let from = 0;
          while (from < formula.length) {
            const start = formula.indexOf(alias, from);
            if (start < 0) break;
            bindings.push({
              start,
              end: start + alias.length,
              source: alias,
              kind: 'result',
              pageId: page.id,
              resultId: `result-${index + 1}`,
            });
            from = start + alias.length;
          }
        }
        return resultNode(page.id, `result-${index}`, `R${index}`, formula, bindings);
      });
      const state: WorkspaceState = {
        pages: { [page.id]: page },
        docs: { [page.id]: { type: 'doc', content: results } },
      };
      let evaluations = 0;
      installResolver(state, () => evaluations++);
      const result = documentFormulaResult(page.id, 'result-0', state);
      if (result.error) throw new Error(result.error);
      return { value: result.value, evaluations };
    };

    expect(evaluateChain(13)).toEqual({ value: 4096, evaluations: 13 });
    expect(evaluateChain(40)).toEqual({ value: 2 ** 39, evaluations: 40 });
  });

  it('keeps draft, stored, workspace, and time contexts isolated and bounds unique result work', () => {
    setLegacyFormulaContextFactory(null);
    const page = newPageMeta({ id: 'context-page', parentId: null, title: 'Context page' });
    const original: WorkspaceState = {
      pages: { [page.id]: page },
      docs: { [page.id]: { type: 'doc', content: [resultNode(page.id, 'value', 'Value', '1')] } },
    };
    const context = createDocumentFormulaEvaluationContext(new Date('2026-12-07T12:00:00Z'));
    expect(documentFormulaResult(page.id, 'value', original, '2', [], 'Value', context)).toEqual({
      value: 2,
      error: null,
    });
    expect(documentFormulaResult(page.id, 'value', original, undefined, undefined, undefined, context)).toEqual({
      value: 1,
      error: null,
    });

    const updated: WorkspaceState = {
      ...original,
      docs: { [page.id]: { type: 'doc', content: [resultNode(page.id, 'value', 'Value', '3')] } },
    };
    expect(documentFormulaResult(page.id, 'value', updated, undefined, undefined, undefined, context)).toEqual({
      value: 3,
      error: null,
    });

    const dated: WorkspaceState = {
      pages: { [page.id]: page },
      docs: { [page.id]: { type: 'doc', content: [resultNode(page.id, 'date', 'Date', 'today()')] } },
    };
    expect(
      documentFormulaResult(
        page.id,
        'date',
        dated,
        undefined,
        undefined,
        undefined,
        createDocumentFormulaEvaluationContext(new Date('2026-12-07T12:00:00Z')),
      ),
    ).toEqual({ value: '2026-12-07', error: null });
    expect(
      documentFormulaResult(
        page.id,
        'date',
        dated,
        undefined,
        undefined,
        undefined,
        createDocumentFormulaEvaluationContext(new Date('2026-12-08T12:00:00Z')),
      ),
    ).toEqual({ value: '2026-12-08', error: null });

    const names = Array.from({ length: 64 }, (_item, index) => `Leaf${index}`);
    const rootFormula = names.join('+');
    const rootBindings: FormulaReferenceBinding[] = [];
    let from = 0;
    for (let index = 0; index < names.length; index++) {
      const alias = names[index]!;
      const start = rootFormula.indexOf(alias, from);
      rootBindings.push({
        start,
        end: start + alias.length,
        source: alias,
        kind: 'result',
        pageId: page.id,
        resultId: `leaf-${index}`,
      });
      from = start + alias.length;
    }
    const budgetState: WorkspaceState = {
      pages: { [page.id]: page },
      docs: {
        [page.id]: {
          type: 'doc',
          content: [
            resultNode(page.id, 'root', 'Root', rootFormula, rootBindings),
            ...names.map((name, index) => resultNode(page.id, `leaf-${index}`, name, '1')),
          ],
        },
      },
    };
    let evaluations = 0;
    installResolver(budgetState, () => evaluations++);
    expect(documentFormulaResult(page.id, 'root', budgetState)).toEqual({
      value: null,
      error: 'This formula references too many calculated results.',
    });
    expect(evaluations).toBe(64);
  });

  it('detects cycles by result identity during draft previews', () => {
    const selfPage = newPageMeta({ id: 'draft-self', parentId: null, title: 'Draft self reference' });
    const selfState: WorkspaceState = {
      pages: { [selfPage.id]: selfPage },
      docs: { [selfPage.id]: { type: 'doc', content: [resultNode(selfPage.id, 'stable', 'Stable', '1')] } },
    };
    const selfPreview = 'Stable + 1';
    const selfContext = createDocumentFormulaEvaluationContext();
    installResolver(selfState);
    expect(
      documentFormulaResult(selfPage.id, 'stable', selfState, undefined, undefined, undefined, selfContext),
    ).toEqual({ value: 1, error: null });
    expect(
      documentFormulaResult(
        selfPage.id,
        'stable',
        selfState,
        selfPreview,
        [binding(selfPreview, 'Stable', selfPage.id, 'stable', 'result')],
        'Stable',
        selfContext,
      ),
    ).toEqual({ value: null, error: 'Formula cycle detected at “Stable”' });

    const chainPage = newPageMeta({ id: 'draft-chain', parentId: null, title: 'Draft chain' });
    const storedFormula = 'Stable + 1';
    const chainState: WorkspaceState = {
      pages: { [chainPage.id]: chainPage },
      docs: {
        [chainPage.id]: {
          type: 'doc',
          content: [
            resultNode(chainPage.id, 'stable', 'Stable', '1'),
            resultNode(chainPage.id, 'derived', 'Derived', storedFormula, [
              binding(storedFormula, 'Stable', chainPage.id, 'stable', 'result'),
            ]),
          ],
        },
      },
    };
    const derivedPreview = 'Stable + 2';
    installResolver(chainState);
    expect(
      documentFormulaResult(
        chainPage.id,
        'derived',
        chainState,
        derivedPreview,
        [binding(derivedPreview, 'Stable', chainPage.id, 'stable', 'result')],
        'Derived',
      ),
    ).toEqual({ value: 3, error: null });
  });

  it('remaps internal IDs on duplicate, preserves external bindings, and leaves source bytes untouched', () => {
    const localControl = { ...numericControl, id: 'local-control', name: 'Local', value: 40 };
    const remoteControl = { ...numericControl, id: 'forecast', name: 'Forecast', value: 2 };
    const source = newPageMeta({ id: 'source-page', parentId: null, title: 'Source', controls: [localControl] });
    const inputs = newPageMeta({ id: 'inputs', parentId: null, title: 'Inputs', controls: [remoteControl] });
    const formula = 'Local + Forecast';
    const state: WorkspaceState = {
      pages: { [source.id]: source, inputs },
      docs: {
        [source.id]: {
          type: 'doc',
          content: [
            resultNode(source.id, 'total', 'Total', formula, [
              binding(formula, 'Local', source.id, localControl.id, 'control'),
              binding(formula, 'Forecast', 'inputs', 'forecast', 'control'),
            ]),
          ],
        },
        inputs: emptyDoc(),
      },
    };
    const originalBytes = JSON.stringify(state.docs[source.id]);
    const duplicated = applyCommand(state, {
      type: 'page.duplicate',
      id: source.id,
      newId: 'copy-page',
      now: 2,
    });
    if (!duplicated.ok) throw new Error(duplicated.error);
    const copiedControl = duplicated.value.state.pages['copy-page']!.controls![0]!;
    const copiedResult = documentResults(duplicated.value.state.docs['copy-page'])[0]!;

    expect(JSON.stringify(state.docs[source.id])).toBe(originalBytes);
    expect(copiedResult.attrs?.pageId).toBe('copy-page');
    expect(copiedResult.attrs?.resultId).toBe('copy-page_r1');
    expect(copiedResult.attrs?.bindings).toEqual([
      {
        start: 0,
        end: 5,
        source: 'Local',
        kind: 'control',
        pageId: 'copy-page',
        controlId: copiedControl.id,
      },
      {
        start: 8,
        end: 16,
        source: 'Forecast',
        kind: 'control',
        pageId: 'inputs',
        controlId: 'forecast',
      },
    ]);
    installResolver(duplicated.value.state);
    expect(documentFormulaResult('copy-page', 'copy-page_r1', duplicated.value.state)).toEqual({
      value: 42,
      error: null,
    });
  });

  it('resolves a reserved control alias instead of the built-in blank value', () => {
    const blankControl = { ...numericControl, id: 'blank-control', name: 'blank', value: 7 };
    const page = newPageMeta({ id: 'reserved', parentId: null, title: 'Reserved', controls: [blankControl] });
    const formula = 'ref_blank + 2';
    const state: WorkspaceState = {
      pages: { reserved: page },
      docs: {
        reserved: {
          type: 'doc',
          content: [
            resultNode('reserved', 'alias-result', 'Alias', formula, [
              { ...binding(formula, 'ref_blank', 'reserved', blankControl.id, 'control') },
            ]),
          ],
        },
      },
    };
    installResolver(state);

    expect(documentFormulaResult('reserved', 'alias-result', state)).toEqual({ value: 9, error: null });
  });

  it('does not expose or duplicate a result ID that names two markers', () => {
    const page = newPageMeta({ id: 'repeated', parentId: null, title: 'Repeated' });
    const duplicateIdState: WorkspaceState = {
      pages: { repeated: page },
      docs: {
        repeated: {
          type: 'doc',
          content: [
            resultNode('repeated', 'same-result', 'First', '1'),
            resultNode('repeated', 'same-result', 'Second', '2'),
          ],
        },
      },
    };
    expect(namedFormulaReferences(duplicateIdState)).toEqual([]);
    expect(documentFormulaResult('repeated', 'same-result', duplicateIdState).error).toBe(
      'Calculated result ID “same-result” is ambiguous.',
    );
    expect(
      applyCommand(duplicateIdState, {
        type: 'page.duplicate',
        id: 'repeated',
        newId: 'copy',
        now: 2,
      }),
    ).toMatchObject({
      ok: false,
      error: 'Calculated result ID “same-result” is ambiguous; the page cannot be duplicated safely.',
    });
  });

  it('refuses a duplicate whose remapped formula bindings exceed the marker codec budget', () => {
    const control: NamedControlDef = { ...numericControl, id: 'amount', name: 'x' };
    const page = newPageMeta({ id: 'large-network', parentId: null, title: 'Large network', controls: [control] });
    const formula = Array.from({ length: 257 }, () => 'x').join('+');
    const bindings: FormulaReferenceBinding[] = [];
    let from = 0;
    while (from < formula.length) {
      const start = formula.indexOf('x', from);
      if (start < 0) break;
      bindings.push({
        start,
        end: start + 1,
        source: 'x',
        kind: 'control',
        pageId: page.id,
        controlId: control.id,
      });
      from = start + 1;
    }
    const state: WorkspaceState = {
      pages: { [page.id]: page },
      docs: { [page.id]: { type: 'doc', content: [resultNode(page.id, 'many', 'Many', formula, bindings)] } },
    };
    const originalBytes = JSON.stringify(state);

    const duplicated = applyCommand(state, {
      type: 'page.duplicate',
      id: page.id,
      newId: 'large-copy',
      now: 2,
    });

    expect(bindings).toHaveLength(257);
    expect(duplicated).toMatchObject({
      ok: false,
      error: 'The copied calculated result cannot be represented by the formula marker codec.',
    });
    expect(JSON.stringify(state)).toBe(originalBytes);
  });
});
