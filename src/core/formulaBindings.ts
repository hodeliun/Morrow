import { parseFormula } from './legacyFormula';
import type { Expr, FormulaSpan } from './legacyFormula';
import type { DatabaseDef, FormulaReferenceBinding, PropDef } from './model';

export interface FormulaBindingDatabase {
  readonly id: string;
  readonly title: string;
  readonly kind: string;
  readonly database?: DatabaseDef;
}

/** Bind formula references to IDs while retaining the source text and exact reference spans. */
export function bindFormulaReferences(
  source: string,
  ownerDatabaseId: string,
  pages: readonly FormulaBindingDatabase[],
  existing: readonly FormulaReferenceBinding[] = [],
): FormulaReferenceBinding[] {
  const bindings = new Map<string, FormulaReferenceBinding>();
  for (const binding of existing) {
    if (
      binding.start >= 0 &&
      binding.end > binding.start &&
      binding.end <= source.length &&
      source.slice(binding.start, binding.end) === binding.source
    )
      bindings.set(spanKey(binding), binding);
  }

  let root: Expr;
  try {
    root = parseFormula(source);
  } catch {
    return [...bindings.values()].sort(compareBindings);
  }

  const bindingAt = (span: FormulaSpan) => bindings.get(spanKey(span));
  const databaseForName = (name: string, span: FormulaSpan): string | null => {
    const prior = bindingAt(span);
    if (prior) return prior.kind === 'database' ? prior.databaseId : null;
    const matches = pages.filter(
      (page) =>
        page.kind === 'database' &&
        page.database &&
        page.title.trim().toLocaleLowerCase() === name.trim().toLocaleLowerCase(),
    );
    return matches.length === 1 ? matches[0]!.id : null;
  };
  const propertyForName = (databaseId: string, name: string, span: FormulaSpan): PropDef | null => {
    const prior = bindingAt(span);
    const database = pages.find((page) => page.id === databaseId)?.database;
    if (!database) return null;
    if (prior) {
      if (prior.kind !== 'property' || prior.databaseId !== databaseId) return null;
      return database.properties.find((property) => property.id === prior.propertyId) ?? null;
    }
    const matches = database.properties.filter(
      (property) => property.name.trim().toLocaleLowerCase() === name.trim().toLocaleLowerCase(),
    );
    return matches.length === 1 ? matches[0]! : null;
  };
  const currentDatabase = (databaseId: string | null) =>
    databaseId && pages.some((page) => page.id === databaseId && page.kind === 'database' && page.database)
      ? databaseId
      : null;
  const dataSource = (
    expression: Expr,
    currentDatabaseId: string | null,
    aliases: ReadonlyMap<string, string | null>,
  ): string | null => {
    if (expression.kind === 'identifier') {
      const folded = expression.name.toLocaleLowerCase();
      if (folded === 'thisrow') return currentDatabase(ownerDatabaseId);
      if (folded === 'currentvalue') return currentDatabase(currentDatabaseId);
      if (aliases.has(folded)) return currentDatabase(aliases.get(folded) ?? null);
      return currentDatabase(databaseForName(expression.name, expression));
    }
    if (expression.kind === 'member') {
      const databaseId = dataSource(expression.object, currentDatabaseId, aliases);
      if (!databaseId) return null;
      const property = propertyForName(databaseId, expression.name, {
        start: expression.nameStart,
        end: expression.nameEnd,
      });
      return currentDatabase(property?.type === 'relation' ? (property.relation ?? null) : null);
    }
    if (expression.kind === 'call' && expression.callee.kind === 'member') {
      const method = expression.callee.name.toLocaleLowerCase();
      if (['filter', 'formulamap', 'foreach', 'first', 'last', 'unique'].includes(method)) {
        return dataSource(expression.callee.object, currentDatabaseId, aliases);
      }
    }
    if (
      expression.kind === 'call' &&
      expression.callee.kind === 'identifier' &&
      ['formulamap', 'foreach', 'first', 'last', 'unique'].includes(
        expression.callee.name.toLocaleLowerCase(),
      )
    )
      return expression.args[0] ? dataSource(expression.args[0], currentDatabaseId, aliases) : null;
    return null;
  };
  const addBinding = (
    span: FormulaSpan,
    kind: 'database' | 'property',
    databaseId: string,
    propertyId?: string,
  ) => {
    const sourceText = source.slice(span.start, span.end);
    const key = spanKey(span);
    if (!sourceText || sourceText.length > 256 || bindings.has(key)) return;
    bindings.set(
      key,
      kind === 'property'
        ? { start: span.start, end: span.end, source: sourceText, kind, databaseId, propertyId: propertyId! }
        : { start: span.start, end: span.end, source: sourceText, kind, databaseId },
    );
  };
  const visit = (
    expression: Expr,
    currentDatabaseId: string | null,
    aliases: ReadonlyMap<string, string | null> = new Map(),
  ): void => {
    if (expression.kind === 'literal') return;
    if (expression.kind === 'identifier') {
      const folded = expression.name.toLocaleLowerCase();
      if (
        ['thisrow', 'currentvalue', 'true', 'false', 'null', 'blank'].includes(folded) ||
        aliases.has(folded)
      )
        return;
      const databaseId = databaseForName(expression.name, expression);
      if (databaseId) {
        addBinding(expression, 'database', databaseId);
        return;
      }
      if (currentDatabaseId) {
        const property = propertyForName(currentDatabaseId, expression.name, expression);
        if (property) addBinding(expression, 'property', currentDatabaseId, property.id);
      }
      return;
    }
    if (expression.kind === 'list') {
      for (const item of expression.items) visit(item, currentDatabaseId, aliases);
      return;
    }
    if (expression.kind === 'unary') {
      visit(expression.arg, currentDatabaseId, aliases);
      return;
    }
    if (expression.kind === 'binary') {
      visit(expression.left, currentDatabaseId, aliases);
      visit(expression.right, currentDatabaseId, aliases);
      return;
    }
    if (expression.kind === 'member') {
      visit(expression.object, currentDatabaseId, aliases);
      const databaseId = dataSource(expression.object, currentDatabaseId, aliases);
      if (databaseId) {
        const span = { start: expression.nameStart, end: expression.nameEnd };
        const property = propertyForName(databaseId, expression.name, span);
        if (property) addBinding(span, 'property', databaseId, property.id);
      }
      return;
    }
    if (expression.callee.kind === 'identifier' && expression.callee.name.toLocaleLowerCase() === 'prop') {
      const argument = expression.args[0];
      if (argument?.kind === 'literal' && typeof argument.value === 'string' && currentDatabaseId) {
        const property = propertyForName(currentDatabaseId, argument.value, argument);
        if (property) addBinding(argument, 'property', currentDatabaseId, property.id);
      }
      return;
    }
    if (expression.callee.kind === 'identifier' && expression.callee.name.toLocaleLowerCase() === '__index') {
      const receiver = expression.args[0];
      const key = expression.args[1];
      if (receiver) visit(receiver, currentDatabaseId, aliases);
      const databaseId = receiver ? dataSource(receiver, currentDatabaseId, aliases) : null;
      if (databaseId && key?.kind === 'literal' && typeof key.value === 'string') {
        const property = propertyForName(databaseId, key.value, key);
        if (property) addBinding(key, 'property', databaseId, property.id);
      }
      return;
    }
    if (expression.callee.kind === 'member') {
      visit(expression.callee.object, currentDatabaseId, aliases);
      const method = expression.callee.name.toLocaleLowerCase();
      const receiverDatabaseId = dataSource(expression.callee.object, currentDatabaseId, aliases);
      const argumentDatabaseId = method === 'filter' ? receiverDatabaseId : currentDatabaseId;
      for (const argument of expression.args) visit(argument, argumentDatabaseId, aliases);
      return;
    }
    if (
      expression.callee.kind === 'identifier' &&
      ['formulamap', 'foreach'].includes(expression.callee.name.toLocaleLowerCase())
    ) {
      const itemDatabaseId = expression.args[0]
        ? dataSource(expression.args[0], currentDatabaseId, aliases)
        : null;
      if (expression.args[0]) visit(expression.args[0], currentDatabaseId, aliases);
      if (expression.args[1]) visit(expression.args[1], itemDatabaseId, aliases);
      return;
    }
    if (
      expression.callee.kind === 'identifier' &&
      expression.callee.name.toLocaleLowerCase() === 'withname' &&
      expression.args.length === 3
    ) {
      visit(expression.args[0]!, currentDatabaseId, aliases);
      const aliasExpression = expression.args[1]!;
      const aliasName =
        aliasExpression.kind === 'literal' && typeof aliasExpression.value === 'string'
          ? aliasExpression.value
          : aliasExpression.kind === 'identifier'
            ? aliasExpression.name
            : null;
      const nextAliases = new Map(aliases);
      if (aliasName)
        nextAliases.set(
          aliasName.toLocaleLowerCase(),
          dataSource(expression.args[0]!, currentDatabaseId, aliases),
        );
      visit(expression.args[2]!, currentDatabaseId, nextAliases);
      return;
    }
    visit(expression.callee, currentDatabaseId, aliases);
    for (const argument of expression.args) visit(argument, currentDatabaseId, aliases);
  };

  visit(root, ownerDatabaseId);
  return [...bindings.values()].sort(compareBindings);
}

function spanKey(span: FormulaSpan): string {
  return `${span.start}:${span.end}`;
}

function compareBindings(left: FormulaReferenceBinding, right: FormulaReferenceBinding): number {
  return left.start - right.start || left.end - right.end;
}
