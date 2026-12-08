import { BACKGROUND_HEX, COLORS, TEXT_HEX } from './model';
import type {
  ColorName,
  ColorValue,
  ConditionalFormatRule,
  DatabaseDef,
  PageMeta,
  PropDef,
  ViewDef,
  WorkspaceState,
} from './model';
import {
  conditionalFormatRuleConfigurationProblem,
  formulaResult,
  matchesFilter,
} from './database';
import { contrastTextForHex } from './colorContrast';
import { parseFormula } from './legacyFormula';

export interface ConditionalFormatDiagnostic {
  ruleId: string;
  message: string;
}

export interface ResolvedConditionalFormatStyle {
  backgroundColor?: ColorValue;
  textColor?: ColorValue;
  bold?: boolean;
  italic?: boolean;
  matchedRuleIds: string[];
  diagnostics: ConditionalFormatDiagnostic[];
}

function ruleMode(rule: ConditionalFormatRule): 'simple' | 'formula' {
  return rule.mode ?? (rule.formula?.trim() ? 'formula' : 'simple');
}

function ruleResult(
  row: PageMeta,
  rule: ConditionalFormatRule,
  database: DatabaseDef,
  state?: WorkspaceState,
): { matches: boolean; diagnostic?: string } {
  if (ruleMode(rule) === 'formula') {
    const source = rule.formula?.trim() ?? '';
    if (!source) return { matches: false, diagnostic: 'Formula mode requires a non-empty formula.' };
    try {
      parseFormula(source);
    } catch (error) {
      return {
        matches: false,
        diagnostic: `Formula is invalid: ${error instanceof Error ? error.message : 'syntax error.'}`,
      };
    }
    const formulaProperty: PropDef = {
      id: `conditional-${rule.id}`,
      name: 'Conditional format condition',
      type: 'formula',
      options: [],
      formula: source,
      ...(rule.formulaBindings?.length ? { formulaBindings: rule.formulaBindings } : {}),
    };
    const result = formulaResult(row, formulaProperty, database, undefined, { forceLegacy: true });
    if (result.error) return { matches: false, diagnostic: result.error };
    if (typeof result.value !== 'boolean') {
      return {
        matches: false,
        diagnostic: `Formula must return true or false; it returned ${result.value === null ? 'empty' : typeof result.value}.`,
      };
    }
    return { matches: result.value };
  }

  const problem = conditionalFormatRuleConfigurationProblem(rule, database, state);
  if (problem) return { matches: false, diagnostic: problem };
  const property = database.properties.find((candidate) => candidate.id === rule.prop);
  if (property && (property.type === 'formula' || property.fillMode === 'calculated')) {
    const calculated = formulaResult(row, property, database);
    if (calculated.error) return { matches: false, diagnostic: calculated.error };
  }
  const controlValue = rule.controlRef
    ? state?.pages[rule.controlRef.pageId]?.controls?.find((control) => control.id === rule.controlRef!.controlId)?.value
    : rule.value;
  if (controlValue === undefined) return { matches: false, diagnostic: 'The referenced control is unavailable.' };
  try {
    return { matches: matchesFilter(row, { id: rule.id, prop: rule.prop, op: rule.op, value: controlValue }, database) };
  } catch (error) {
    return { matches: false, diagnostic: error instanceof Error ? error.message : String(error) };
  }
}

export function resolveConditionalFormatForRow(
  row: PageMeta,
  view: ViewDef,
  database: DatabaseDef,
  state?: WorkspaceState,
): ResolvedConditionalFormatStyle {
  return resolveConditionalFormatStyle(row, null, view, database, state);
}

export function resolveConditionalFormatForCell(
  row: PageMeta,
  propId: string,
  view: ViewDef,
  database: DatabaseDef,
  state?: WorkspaceState,
): ResolvedConditionalFormatStyle {
  return resolveConditionalFormatStyle(row, propId, view, database, state);
}

function resolveConditionalFormatStyle(
  row: PageMeta,
  propId: string | null,
  view: ViewDef,
  database: DatabaseDef,
  state?: WorkspaceState,
): ResolvedConditionalFormatStyle {
  const resolved: ResolvedConditionalFormatStyle = { matchedRuleIds: [], diagnostics: [] };
  for (const unsupported of view.unsupportedConditionalFormats ?? []) {
    resolved.diagnostics.push({ ruleId: `unsupported-${unsupported.index}`, message: unsupported.reason });
  }

  for (const rule of view.conditionalFormats ?? []) {
    const applies = propId === null
      ? rule.scope === 'row'
      : rule.scope === 'row' || (rule.scope === 'cell' && rule.prop === propId);
    if (!applies) continue;
    const result = ruleResult(row, rule, database, state);
    if (result.diagnostic) {
      resolved.diagnostics.push({ ruleId: rule.id, message: result.diagnostic });
      continue;
    }
    if (!result.matches) continue;
    resolved.matchedRuleIds.push(rule.id);
    if (rule.color !== undefined) resolved.backgroundColor = rule.color;
    if (rule.textColor !== undefined) resolved.textColor = rule.textColor;
    if (rule.bold !== undefined) resolved.bold = rule.bold;
    if (rule.italic !== undefined) resolved.italic = rule.italic;
  }
  return resolved;
}

export interface ConditionalFormatCssStyle {
  backgroundColor?: string;
  color?: string;
  fontWeight?: 'bold' | 'normal';
  fontStyle?: 'italic' | 'normal';
}

function colorHex(value: ColorValue | undefined, background: boolean): string | undefined {
  if (value === undefined) return undefined;
  if (/^#[0-9a-f]{6}$/i.test(value)) return value;
  if ((COLORS as readonly string[]).includes(value)) {
    const name = value as ColorName;
    return background ? BACKGROUND_HEX[name] : TEXT_HEX[name];
  }
  return undefined;
}

export function conditionalFormatCssStyle(style: ResolvedConditionalFormatStyle): ConditionalFormatCssStyle {
  const backgroundColor = colorHex(style.backgroundColor, true);
  const explicitTextColor = colorHex(style.textColor, false);
  const textColor = explicitTextColor ?? (backgroundColor ? contrastTextForHex(backgroundColor) : undefined);
  return {
    ...(backgroundColor ? { backgroundColor } : {}),
    ...(textColor ? { color: textColor } : {}),
    ...(style.bold !== undefined ? { fontWeight: style.bold ? 'bold' : 'normal' } : {}),
    ...(style.italic !== undefined ? { fontStyle: style.italic ? 'italic' : 'normal' } : {}),
  };
}
