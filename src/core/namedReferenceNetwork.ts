import { displayTitle } from './model';
import type { DocNode, FormulaReferenceBinding, PageId, WorkspaceState } from './model';
import { parseFormula } from './legacyFormula';
import type { Expr, FormulaRuntimeValue, FormulaSpan } from './legacyFormula';
import { isEffectivelyTrashed } from './tree';

export interface NamedFormulaReference {
  pageId: PageId;
  kind: 'control' | 'result' | 'database' | 'property';
  id: string;
  name: string;
  databaseName?: string;
}

const MAX_NAMED_REFERENCE_SIGNATURE_NODES = 256;
const MAX_NAMED_REFERENCE_SIGNATURE_CHARS = 64 * 1024;
let nextWorkspaceRevision = 1;
const workspaceRevisions = new WeakMap<WorkspaceState, number>();

function workspaceRevision(state: WorkspaceState): number {
  const existing = workspaceRevisions.get(state);
  if (existing !== undefined) return existing;
  const revision = nextWorkspaceRevision++;
  workspaceRevisions.set(state, revision);
  return revision;
}

export function namedFormulaReferences(
  state: WorkspaceState,
  documentOverrides: Partial<Record<PageId, DocNode>> = {},
): NamedFormulaReference[] {
  const references: NamedFormulaReference[] = [];
  for (const page of Object.values(state.pages)) {
    if (isEffectivelyTrashed(state.pages, page.id)) continue;
    for (const control of page.controls ?? []) {
      if (control.id && control.name.trim())
        references.push({ pageId: page.id, kind: 'control', id: control.id, name: control.name });
    }
    const resultNodes = documentResults(documentOverrides[page.id] ?? state.docs[page.id]);
    const resultIdCounts = new Map<string, number>();
    for (const node of resultNodes) {
      const resultId = node.attrs?.resultId;
      if (typeof resultId === 'string' && resultId)
        resultIdCounts.set(resultId, (resultIdCounts.get(resultId) ?? 0) + 1);
    }
    for (const node of resultNodes) {
      const resultId = node.attrs?.resultId;
      const name = node.attrs?.name;
      if (
        typeof resultId === 'string' &&
        resultId &&
        resultIdCounts.get(resultId) === 1 &&
        typeof name === 'string' &&
        name.trim()
      )
        references.push({ pageId: page.id, kind: 'result', id: resultId, name });
    }
    if (page.kind === 'database' && page.database) {
      const databaseName = displayTitle(page);
      references.push({ pageId: page.id, kind: 'database', id: page.id, name: databaseName });
      for (const property of page.database.properties) {
        if (property.name.trim()) {
          references.push({
            pageId: page.id,
            kind: 'property',
            id: property.id,
            name: property.name,
            databaseName,
          });
        }
      }
    }
  }
  return references.sort(
    (left, right) =>
      displayTitle(state.pages[left.pageId]!).localeCompare(displayTitle(state.pages[right.pageId]!)) ||
      left.pageId.localeCompare(right.pageId) ||
      left.kind.localeCompare(right.kind) ||
      left.name.localeCompare(right.name) ||
      left.id.localeCompare(right.id),
  );
}

export function documentResults(document: DocNode | undefined): DocNode[] {
  if (!document) return [];
  const found: DocNode[] = [];
  const stack = [document];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.type === 'calculatedResult') found.push(node);
    for (const child of [...(node.content ?? [])].reverse()) stack.push(child);
  }
  return found;
}

export function bindPageFormulaReferences(
  source: string,
  scopePageId: PageId,
  state: WorkspaceState,
  existing: FormulaReferenceBinding[] = [],
  documentOverrides: Partial<Record<PageId, DocNode>> = {},
): FormulaReferenceBinding[] {
  const owner = state.pages[scopePageId];
  const bindings = new Map<string, FormulaReferenceBinding>();
  for (const binding of existing) {
    if (validFormulaBinding(source, binding)) bindings.set(binding.start + ':' + binding.end, binding);
  }
  let root: Expr;
  try {
    root = parseFormula(source);
  } catch {
    return [...bindings.values()].sort((left, right) => left.start - right.start || left.end - right.end);
  }
  const syntaxRoles = formulaBindingRoleMap(root);
  for (const [key, binding] of bindings) {
    if (!formulaBindingMatchesRoles(binding, syntaxRoles)) bindings.delete(key);
  }
  if (!owner)
    return [...bindings.values()].sort((left, right) => left.start - right.start || left.end - right.end);

  const priorSpans = new Set([...bindings.values()].map((binding) => binding.start + ':' + binding.end));
  const named: Array<{ name: string; kind: 'control' | 'result'; id: string }> = [
    ...(owner.controls ?? []).map((control) => ({
      name: control.name,
      kind: 'control' as const,
      id: control.id,
    })),
    ...documentResults(documentOverrides[scopePageId] ?? state.docs[scopePageId]).map((result) => ({
      name: String(result.attrs?.name ?? ''),
      kind: 'result' as const,
      id: String(result.attrs?.resultId ?? ''),
    })),
  ].filter((item) => item.name.trim() && item.id);

  const visit = (expression: Expr, aliases: Set<string>, isCallee = false): void => {
    if (expression.kind === 'identifier') {
      const folded = expression.name.trim().toLocaleLowerCase();
      if (
        isCallee ||
        aliases.has(folded) ||
        ['true', 'false', 'null', 'blank', 'thisrow', 'currentvalue'].includes(folded)
      )
        return;
      const key = expression.start + ':' + expression.end;
      if (priorSpans.has(key)) return;
      const matches = named.filter((item) => item.name.trim().toLocaleLowerCase() === folded);
      const prior = bindings.get(key);
      const collidesWithDataReference = prior?.kind === 'database' || prior?.kind === 'property';
      if (matches.length > 1 || (matches.length > 0 && collidesWithDataReference)) {
        bindings.set(key, {
          start: expression.start,
          end: expression.end,
          source: source.slice(expression.start, expression.end),
          kind: 'ambiguous',
          pageId: scopePageId,
        });
      } else if (matches.length === 1) {
        const match = matches[0]!;
        const span = {
          start: expression.start,
          end: expression.end,
          source: source.slice(expression.start, expression.end),
          pageId: scopePageId,
        };
        bindings.set(
          key,
          match.kind === 'control'
            ? { ...span, kind: 'control', controlId: match.id }
            : { ...span, kind: 'result', resultId: match.id },
        );
      }
      return;
    }
    if (expression.kind === 'literal') return;
    if (expression.kind === 'list') {
      expression.items.forEach((item) => visit(item, aliases));
      return;
    }
    if (expression.kind === 'unary') {
      visit(expression.arg, aliases);
      return;
    }
    if (expression.kind === 'binary') {
      visit(expression.left, aliases);
      visit(expression.right, aliases);
      return;
    }
    if (expression.kind === 'member') {
      visit(expression.object, aliases);
      return;
    }
    if (
      expression.callee.kind === 'identifier' &&
      expression.callee.name.toLocaleLowerCase() === 'withname' &&
      expression.args.length === 3
    ) {
      if (expression.args[0]) visit(expression.args[0], aliases);
      if (expression.args[1]) visit(expression.args[1], aliases);
      const alias = expression.args[1];
      const aliasName =
        alias?.kind === 'literal' && typeof alias.value === 'string'
          ? alias.value
          : alias?.kind === 'identifier'
            ? alias.name
            : '';
      const nested = new Set(aliases);
      if (aliasName) nested.add(aliasName.toLocaleLowerCase());
      if (expression.args[2]) visit(expression.args[2], nested);
      return;
    }
    if (expression.callee.kind === 'member') visit(expression.callee.object, aliases);
    else visit(expression.callee, aliases, true);
    expression.args.forEach((argument) => visit(argument, aliases));
  };

  visit(root, new Set());
  return [...bindings.values()].sort((left, right) => left.start - right.start || left.end - right.end);
}

export function formulaBindingAt(
  source: string,
  bindings: readonly FormulaReferenceBinding[],
  span: Pick<FormulaSpan, 'start' | 'end'>,
): FormulaReferenceBinding | undefined {
  return bindings.find(
    (binding) =>
      validFormulaBinding(source, binding) &&
      formulaBindingsMatchSyntaxRoles(source, [binding]) &&
      binding.start === span.start &&
      binding.end === span.end &&
      source.slice(binding.start, binding.end) === binding.source,
  );
}

export type ResolvableNamedFormulaBinding = Extract<
  FormulaReferenceBinding,
  { kind: 'control' | 'result' | 'ambiguous' }
>;

export function namedFormulaBindingKey(binding: ResolvableNamedFormulaBinding): string {
  const id = binding.kind === 'control' ? binding.controlId : binding.kind === 'result' ? binding.resultId : '';
  return JSON.stringify([binding.kind, binding.pageId, id]);
}

/** Stable, bounded signature graph for named references used by a cached formula projection. */
export function namedFormulaBindingSignature(
  binding: ResolvableNamedFormulaBinding,
  state: WorkspaceState,
  visiting: ReadonlySet<string> = new Set(),
): string {
  const revision = workspaceRevision(state);
  const revisionFallback = JSON.stringify(['workspace-revision', revision]);
  if (binding.kind === 'ambiguous')
    return JSON.stringify(['ambiguous', binding.pageId, binding.source, revision]);

  const rootKey = namedFormulaBindingKey(binding);
  if (visiting.has(rootKey)) return JSON.stringify(['cycle', rootKey, revision]);

  const nodes = new Map<string, string>();
  const discovered = new Set<string>();
  const active = new Set(visiting);
  let serializedChars = 0;
  const visit = (candidate: ResolvableNamedFormulaBinding): 'node' | 'cycle' => {
    const key = namedFormulaBindingKey(candidate);
    if (active.has(key)) return 'cycle';
    if (nodes.has(key)) return 'node';
    if (discovered.size >= MAX_NAMED_REFERENCE_SIGNATURE_NODES)
      throw new Error('signature node budget exceeded');
    discovered.add(key);

    active.add(key);
    try {
      const page = state.pages[candidate.pageId];
      let descriptor: unknown;
      if (!page || isEffectivelyTrashed(state.pages, candidate.pageId)) {
        descriptor = ['missing', key];
      } else if (candidate.kind === 'control') {
        const matches = page.controls?.filter((item) => item.id === candidate.controlId) ?? [];
        descriptor = ['control', key, matches.length, matches[0] ?? null];
      } else if (candidate.kind === 'ambiguous') {
        descriptor = ['ambiguous', key, candidate.source];
      } else {
        const matches = documentResults(state.docs[candidate.pageId]).filter(
          (item) => item.attrs?.resultId === candidate.resultId,
        );
        const result = matches[0];
        if (matches.length !== 1 || !result) {
          descriptor = ['result', key, matches.length];
        } else {
          const attrs = result.attrs ?? {};
          const source = typeof attrs.formula === 'string' ? attrs.formula : '';
          const storedBindings = Array.isArray(attrs.bindings)
            ? (attrs.bindings as FormulaReferenceBinding[])
            : [];
          const bindings = bindPageFormulaReferences(source, candidate.pageId, state, storedBindings);
          const dependencies: Array<[string, 'node' | 'cycle']> = [];
          for (const dependency of bindings) {
            if (
              dependency.kind !== 'control' &&
              dependency.kind !== 'result' &&
              dependency.kind !== 'ambiguous'
            )
              continue;
            dependencies.push([namedFormulaBindingKey(dependency), visit(dependency)]);
          }
          descriptor = [
            'result',
            key,
            attrs.resultId,
            attrs.name,
            source,
            bindings,
            attrs.outputType,
            attrs.format,
            dependencies,
          ];
        }
      }
      const serialized = JSON.stringify(descriptor);
      serializedChars += serialized.length;
      if (serializedChars > MAX_NAMED_REFERENCE_SIGNATURE_CHARS)
        throw new Error('signature size budget exceeded');
      nodes.set(key, serialized);
      return 'node';
    } finally {
      active.delete(key);
    }
  };

  try {
    visit(binding);
    const signature = JSON.stringify(['named-reference-graph', revision, rootKey, [...nodes.values()]]);
    return signature.length <= MAX_NAMED_REFERENCE_SIGNATURE_CHARS ? signature : revisionFallback;
  } catch {
    // A budget fallback always changes when the immutable workspace revision changes.
    return revisionFallback;
  }
}

/** Resolves a bound control/result by ID, shared by note and database formula runtimes. */
export function resolveNamedFormulaBinding(
  binding: ResolvableNamedFormulaBinding,
  state: WorkspaceState,
  resolveResult?: (pageId: PageId, resultId: string) => { value: unknown; error: string | null },
): FormulaRuntimeValue | undefined {
  if (binding.kind === 'ambiguous')
    throw new Error('“' + binding.source + '” is ambiguous; choose a control or calculated result.');
  const owner = state.pages[binding.pageId];
  if (!owner || isEffectivelyTrashed(state.pages, binding.pageId))
    throw new Error(
      'Bound ' + (binding.kind === 'control' ? 'control' : 'calculated result') + ' “' + binding.source + '” is unavailable.',
    );
  if (binding.kind === 'control') {
    const matches = owner.controls?.filter((item) => item.id === binding.controlId) ?? [];
    if (matches.length !== 1)
      throw new Error('Bound control “' + binding.source + '” is ' + (matches.length ? 'ambiguous' : 'unavailable') + '.');
    const control = matches[0]!;
    if (control.type !== 'relation') return Array.isArray(control.value) ? [...control.value] : control.value;
    const targetId = control.relation?.targetDatabaseId ?? null;
    const target = targetId ? state.pages[targetId] : undefined;
    if (!targetId || target?.kind !== 'database' || !target.database || isEffectivelyTrashed(state.pages, targetId))
      throw new Error('Relation control “' + binding.source + '” has no available target table.');
    const ids = Array.isArray(control.value)
      ? control.value
      : typeof control.value === 'string'
        ? [control.value]
        : [];
    const rows = ids.map((id) => {
      const row = state.pages[id];
      if (!row || row.parentId !== targetId || isEffectivelyTrashed(state.pages, id))
        throw new Error('Relation control “' + binding.source + '” contains an unavailable row.');
      return { formulaKind: 'row' as const, id, databaseId: targetId };
    });
    return control.relation?.multiple
      ? { formulaKind: 'rows', databaseId: targetId, rows }
      : (rows[0] ?? null);
  }
  if (!resolveResult) throw new Error('Bound calculated result “' + binding.source + '” is unavailable.');
  const resolved = resolveResult(binding.pageId, binding.resultId);
  if (resolved.error) throw new Error(resolved.error);
  return resolved.value as FormulaRuntimeValue;
}

/** Checks that a binding span points at a syntactic name/property position, never a literal. */
export function formulaBindingsMatchSyntaxRoles(
  source: string,
  bindings: readonly FormulaReferenceBinding[],
): boolean {
  if (bindings.length === 0) return true;
  let root: Expr;
  try {
    root = parseFormula(source);
  } catch {
    // Incomplete formula drafts keep their spans; no binding can be evaluated until parsing succeeds.
    return true;
  }
  const roles = formulaBindingRoleMap(root);
  return bindings.every((binding) => formulaBindingMatchesRoles(binding, roles));
}

type FormulaSyntaxRole = 'identifier' | 'call' | 'member' | 'member-call' | 'prop-string';

function formulaBindingRoleMap(root: Expr): Map<string, Set<FormulaSyntaxRole>> {
  const roles = new Map<string, Set<FormulaSyntaxRole>>();
  const add = (
    start: number,
    end: number,
    role: FormulaSyntaxRole,
  ) => {
    const key = String(start) + ':' + String(end);
    const current = roles.get(key) ?? new Set();
    current.add(role);
    roles.set(key, current);
  };
  const visit = (node: Expr, callee = false): void => {
    switch (node.kind) {
      case 'literal':
        return;
      case 'identifier':
        add(node.start, node.end, callee ? 'call' : 'identifier');
        return;
      case 'member':
        visit(node.object);
        add(node.nameStart, node.nameEnd, callee ? 'member-call' : 'member');
        return;
      case 'list':
        node.items.forEach((item) => visit(item));
        return;
      case 'unary':
        visit(node.arg);
        return;
      case 'binary':
        visit(node.left);
        visit(node.right);
        return;
      case 'call':
        if (node.callee.kind === 'identifier') {
          add(node.callee.start, node.callee.end, 'call');
          const indexedObject = node.args[0];
          if (
            node.callee.name.toLocaleLowerCase() === 'prop' &&
            node.args.length === 1 &&
            node.args[0]?.kind === 'literal' &&
            typeof node.args[0].value === 'string'
          )
            add(node.args[0].start, node.args[0].end, 'prop-string');
          if (
            node.callee.name.toLocaleLowerCase() === '__index' &&
            node.args.length === 2 &&
            (indexedObject?.kind === 'identifier' ||
              indexedObject?.kind === 'member' ||
              indexedObject?.kind === 'call') &&
            node.args[1]?.kind === 'literal' &&
            typeof node.args[1].value === 'string'
          )
            add(node.args[1].start, node.args[1].end, 'prop-string');
        } else visit(node.callee, true);
        node.args.forEach((argument) => visit(argument));
    }
  };
  visit(root);
  return roles;
}

function formulaBindingMatchesRoles(
  binding: FormulaReferenceBinding,
  roles: ReadonlyMap<string, ReadonlySet<FormulaSyntaxRole>>,
): boolean {
  const matches = roles.get(String(binding.start) + ':' + String(binding.end));
  if (!matches) return false;
  if (binding.kind === 'property')
    return matches.has('member') || matches.has('prop-string') || matches.has('identifier');
  return matches.has('identifier');
}

function validFormulaBinding(source: string, binding: FormulaReferenceBinding): boolean {
  if (!binding || typeof binding !== 'object') return false;
  const candidate = binding as unknown as Record<string, unknown>;
  const { start, end, source: bindingSource, kind } = candidate;
  if (
    typeof start !== 'number' ||
    !Number.isInteger(start) ||
    typeof end !== 'number' ||
    !Number.isInteger(end) ||
    start < 0 ||
    end <= start ||
    end > source.length ||
    typeof bindingSource !== 'string' ||
    bindingSource.length > 256 ||
    source.slice(start, end) !== bindingSource
  )
    return false;
  const id = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
  const fields = Object.keys(candidate).sort().join(',');
  if (kind === 'database') return fields === 'databaseId,end,kind,source,start' && id(candidate.databaseId);
  if (kind === 'property')
    return (
      fields === 'databaseId,end,kind,propertyId,source,start' &&
      id(candidate.databaseId) &&
      id(candidate.propertyId)
    );
  if (kind === 'control')
    return (
      fields === 'controlId,end,kind,pageId,source,start' && id(candidate.pageId) && id(candidate.controlId)
    );
  if (kind === 'result')
    return (
      fields === 'end,kind,pageId,resultId,source,start' && id(candidate.pageId) && id(candidate.resultId)
    );
  return kind === 'ambiguous' && fields === 'end,kind,pageId,source,start' && id(candidate.pageId);
}
