// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it } from 'vitest';
import type { ConditionalFormatRule } from '../core/model';
import { clearPropertyHistory, run, setSession, stepProperties } from '../app/workspace';
import { MemoryVault } from './memoryVault';
import { WorkspaceSession } from './session';
import { VaultRepository } from './vaultRepository';
import { updateView } from '../app/components/database/data';

const dbId = 'db-signals';
const rowId = 'row-alpha';
const viewId = 'view-table';

function makeVault(): MemoryVault {
  return new MemoryVault({
    'Signals.md': `---
kind: database
externalCatalog:
  owner: synthetic-team
database:
  properties:
    - id: score
      name: Score
      type: number
    - id: status
      name: Status
      type: text
  views:
    - id: ${viewId}
      name: Main
      type: table
      filters: []
      sorts: []
      groupBy: null
      dateProp: null
      hidden: []
      conditionalFormats:
        - id: future-condition
          mode: future-expression
          expression: keep-untouched
        - id: future-binding
          prop: score
          op: gt
          value: 0
          scope: row
          mode: formula
          formula: 'true'
          formulaBindings:
            - kind: database
              databaseId: db-future
              source: database("Signals")
              start: 0
              end: 16
              futureField: keep-this-too
          color: '#dbeafe'
---
# Synthetic signals
Original body
`,
    'Signals/Alpha.md': `---
Score: 900
Status: Urgent
sourceNote: keep-me
---
Synthetic row
`,
    'Controls.md': `---
morrowControls:
  - id: minimum-score
    name: Minimum score
    type: number
    value: 800
    defaultValue: 800
    options: []
---
Minimum score: <span data-morrow-control="minimum-score">Minimum score</span>
`,
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Signals.md': { id: dbId, created: 1, order: 1 },
        'Signals/Alpha.md': { id: rowId, parent: dbId, created: 2, order: 1 },
        'Controls.md': { id: 'controls-page', created: 3, order: 2 },
      },
    }),
  });
}

let sequence = 0;
const newId = () => `conditional-test-${++sequence}`;
const sessions: WorkspaceSession[] = [];

async function open(vault: MemoryVault): Promise<WorkspaceSession> {
  const result = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
  if (!result.ok) throw new Error(result.error);
  sessions.push(result.value);
  setSession(result.value);
  return result.value;
}

afterEach(async () => {
  clearPropertyHistory();
  while (sessions.length) await sessions.pop()!.close();
});

describe('E003-G69 (#391): conditional formatting persistence and property undo', () => {
  it('round-trips simple and formula rules in a synthetic vault and leaves later page content and row data intact on undo', async () => {
    clearPropertyHistory();
    const vault = makeVault();
    const first = await open(vault);
    const database = first.getState().pages[dbId]?.database;
    expect(database).toBeTruthy();
    const simpleRule: ConditionalFormatRule = {
      id: 'simple-status',
      prop: 'status',
      op: 'is',
      value: 'Urgent',
      scope: 'row',
      mode: 'simple',
      color: '#d1fae5',
    };
    const formulaRule: ConditionalFormatRule = {
      id: 'formula-score',
      prop: 'score',
      op: 'is',
      value: null,
      scope: 'cell',
      mode: 'formula',
      formula: 'thisRow.Score > 800',
      textColor: '#166534',
      bold: true,
    };
    const controlledRule: ConditionalFormatRule = {
      id: 'controlled-score',
      prop: 'score',
      op: 'gt',
      value: null,
      controlRef: { pageId: 'controls-page', controlId: 'minimum-score' },
      scope: 'cell',
      mode: 'simple',
      color: '#fef3c7',
    };
    updateView(dbId, viewId, (current) => ({
      ...current,
      conditionalFormats: [simpleRule, formulaRule, controlledRule],
    }));
    await first.flush();
    const saved = vault.text('Signals.md')!;
    expect(saved).toContain('conditionalFormats:');
    expect(saved).toContain('mode: simple');
    expect(saved).toContain('mode: formula');
    expect(saved).toContain('thisRow.Score > 800');
    expect(saved).toContain('controlRef:');
    expect(saved).toContain('keep-untouched');
    expect(saved).toContain('futureField: keep-this-too');
    expect(saved).toContain('externalCatalog:');
    expect(saved).toContain('Original body');
    await first.close();
    sessions.splice(sessions.indexOf(first), 1);

    const reopened = await open(vault);
    const restored = reopened.getState().pages[dbId]?.database?.views.find((view) => view.id === viewId);
    expect(restored?.conditionalFormats).toEqual([simpleRule, formulaRule, controlledRule]);
    expect(reopened.getState().pages['controls-page']?.controls?.[0]?.value).toBe(800);
    expect(restored?.unsupportedConditionalFormats?.[0]?.raw).toEqual({
      id: 'future-condition',
      mode: 'future-expression',
      expression: 'keep-untouched',
    });
    expect(restored?.unsupportedConditionalFormats?.[1]?.raw).toMatchObject({
      id: 'future-binding',
      formulaBindings: [{ futureField: 'keep-this-too' }],
    });

    // A caller that serializes only supported fields must not erase opaque entries.
    const editedView = { ...restored!, name: 'Renamed', unsupportedConditionalFormats: undefined };
    const editedDatabase = {
      ...reopened.getState().pages[dbId]!.database!,
      views: [editedView],
    };
    const metadataOmitted = reopened.execute({
      type: 'database.set', id: dbId, database: editedDatabase, now: 10,
    });
    expect(metadataOmitted.ok, JSON.stringify(metadataOmitted)).toBe(true);
    expect(reopened.getState().pages[dbId]?.database?.views[0]?.unsupportedConditionalFormats)
      .toEqual(restored?.unsupportedConditionalFormats);

    // A third view-only change is undone after unrelated page content changes.
    updateView(dbId, viewId, (current) => ({
      ...current,
      conditionalFormats: [...(current.conditionalFormats ?? []), {
        ...simpleRule,
        id: 'third-rule',
        scope: 'cell',
        color: '#fef3c7',
      }],
    }));
    const docResult = run({
      type: 'page.setDoc',
      id: dbId,
      now: Date.now(),
      doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Unrelated body edit' }] }] },
    });
    expect(docResult.ok, JSON.stringify(docResult)).toBe(true);
    expect(stepProperties('undo')).toBe(true);
    await reopened.flush();

    const afterUndo = reopened.getState();
    expect(afterUndo.pages[dbId]?.database?.views.find((view) => view.id === viewId)?.conditionalFormats)
      .toEqual([simpleRule, formulaRule, controlledRule]);
    expect(afterUndo.pages[rowId]?.properties).toMatchObject({ score: 900, status: 'Urgent' });
    const finalText = vault.text('Signals.md')!;
    expect(finalText).toContain('externalCatalog:');
    expect(finalText).toContain('Unrelated body edit');
    expect(finalText).toContain('keep-untouched');
    expect(vault.text('Signals/Alpha.md')).toContain('sourceNote: keep-me');
  });

  it('blocks edits to a whole-list opaque payload and keeps the original database unchanged', async () => {
    clearPropertyHistory();
    const vault = makeVault();
    const source = vault.text('Signals.md')!;
    vault.files.set('Signals.md', source.replace(
      /^ {6}conditionalFormats:\n {8}- id: future-condition\n {10}mode: future-expression\n {10}expression: keep-untouched\n {8}- id: future-binding[\s\S]*? {10}color: '#dbeafe'\n/m,
      '      conditionalFormats:\n        future: keep-list-opaque\n',
    ));
    const session = await open(vault);
    const original = session.getState().pages[dbId]?.database;
    const view = original?.views.find((candidate) => candidate.id === viewId);
    expect(view?.unsupportedConditionalFormats?.some((entry) => entry.wholeList)).toBe(true);
    const attempted = session.execute({
      type: 'database.set',
      id: dbId,
      now: 20,
      database: {
        ...original!,
        views: [{
          ...view!,
          conditionalFormats: [{
            id: 'new-rule', prop: 'score', op: 'gt', value: 0, scope: 'row', color: '#000000',
          }],
        }],
      },
    });
    expect(attempted.ok).toBe(false);
    expect(session.getState().pages[dbId]?.database).toEqual(original);
  });
});
