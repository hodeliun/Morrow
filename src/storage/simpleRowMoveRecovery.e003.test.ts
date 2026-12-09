import { describe, expect, it } from 'vitest';
import type { VaultOp, VaultOpResult } from '../core/vault/plan';
import { isRecoverableRowMovePreview, planRowMovePreview } from '../core/rowMovePreview';
import { childrenOf } from '../core/tree';
import { MemoryVault } from './memoryVault';
import { WorkspaceSession } from './session';
import { REGISTRY_PATH, VaultRepository } from './vaultRepository';
import { RECIPROCAL_ROW_BATCH_JOURNAL_PATH } from './reciprocalRowBatchRecovery';
import { SIMPLE_ROW_MOVE_JOURNAL_PATH } from './simpleRowMoveRecovery';
import {
  createBatchRowMoveInventory,
  MAX_BATCH_ROW_MOVE_INVENTORY_BYTES,
  MAX_BATCH_ROW_MOVE_INVENTORY_ENTRIES,
  MAX_BATCH_ROW_MOVE_MUTATION_GUARD_BYTES,
  serializeBatchRowMoveJournal,
  validateBatchRowMoveGuardBudget,
} from './batchRowMoveRecovery';
import type { BatchRowMoveJournal } from './batchRowMoveRecovery';

let generatedId = 0;
const newId = () => `simple-row-recovery-${++generatedId}`;

function registry(): string {
  return JSON.stringify({
    version: 1,
    pages: {
      'Source.md': { id: 'source-db', created: 1, order: 0 },
      'Source/Row.md': { id: 'row-one', created: 2, order: 0 },
      'Source/Other.md': { id: 'other-row', created: 3, order: 1 },
      'Destination.md': { id: 'destination-db', created: 4, order: 1 },
      'Destination/Existing.md': { id: 'existing-row', created: 5, order: 0 },
    },
  });
}

function databaseText(name: string, propertyId: string, propertyName: string): string {
  return [
    '---',
    'kind: database',
    'database:',
    '  properties:',
    `    - id: ${propertyId}`,
    `      name: ${propertyName}`,
    '      type: number',
    '      options: []',
    '  views: []',
    '---',
    `# ${name}`,
    '',
  ].join('\n');
}

function fixture(options: { noRecent?: boolean; sameProperty?: boolean } = {}): Record<string, string> {
  const destinationPropertyId = options.sameProperty ? 'score' : 'points';
  const destinationPropertyName = options.sameProperty ? 'Score' : 'Points';
  const files: Record<string, string> = {
    'Source.md': databaseText('Source', 'score', 'Score'),
    'Source/Row.md': '---\nScore: 7\nlegacyNote: keep this\n---\nUnchanged body.\n',
    'Source/Other.md': '---\nScore: 2\n---\nSibling.\n',
    'Destination.md': databaseText('Destination', destinationPropertyId, destinationPropertyName),
    'Destination/Existing.md': '---\nPoints: 4\n---\nExisting.\n',
    '.morrow/workspace.json': registry(),
  };
  if (!options.noRecent) files['.morrow/recent.json'] = JSON.stringify({ version: 1, opened: {}, activity: {} });
  return files;
}

function batchFixture(destinationPropertyName = 'Score'): Record<string, string> {
  const files: Record<string, string> = {
    'Intake.md': databaseText('Intake', 'intake-score', 'Score').replace('kind: database', 'kind: database\nfutureYaml: unchanged-intake'),
    'Intake/Amber.md': '---\nScore: 0\nlegacyNote: first value stays\n---\nAmber body before transfer with [path to Blue](./Blue.md#blue-marker).\n',
    'Intake/Blue.md': '---\nScore: 19\nlegacyNote: second value stays\n---\n## Blue marker\nBlue body before transfer.\n',
    'Intake/Coral.md': '---\nScore: 3\n---\nCoral stays in Intake.\n',
    'Archive.md': databaseText('Archive', 'archive-score', destinationPropertyName).replace('kind: database', 'kind: database\nfutureYaml: unchanged-archive'),
    'Archive/Existing.md': '---\nScore: 12\nlegacyNote: destination row unchanged\n---\nExisting stays in Archive.\n',
    'References.md': '---\nfutureYaml: keep-external\n---\n[Amber link](./Intake/Amber.md?mode=1#here)\n[Blue link](./Intake/Blue.md#blue-marker)\nA literal `./Intake/Blue.md#blue-marker` is not a reference.\n',
    [REGISTRY_PATH]: JSON.stringify({
      version: 1,
      pages: {
        'Intake.md': { id: 'transfer-intake', created: 1, order: 0 },
        'Intake/Amber.md': { id: 'transfer-amber', created: 2, order: 0 },
        'Intake/Blue.md': { id: 'transfer-blue', created: 3, order: 1 },
        'Intake/Coral.md': { id: 'transfer-coral', created: 4, order: 2 },
        'Archive.md': { id: 'transfer-archive', created: 5, order: 1 },
        'Archive/Existing.md': { id: 'transfer-existing', created: 6, order: 0 },
        'References.md': { id: 'transfer-references', created: 7, order: 2 },
      },
    }),
    '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
  };
  return files;
}

function fixtureWithAdditionalDatabases(count: number): Record<string, string> {
  const files = fixture();
  const registryValue = JSON.parse(files[REGISTRY_PATH]!) as {
    version: number;
    pages: Record<string, unknown>;
  };
  for (let index = 0; index < count; index++) {
    const path = `Extra-${index}.md`;
    files[path] = databaseText(`Extra ${index}`, `extra-property-${index}`, `Extra ${index}`);
    registryValue.pages[path] = {
      id: `extra-database-${index}`,
      created: 10 + index,
      order: 2 + index,
    };
  }
  files[REGISTRY_PATH] = JSON.stringify(registryValue);
  return files;
}

class InterruptedMoveVault extends MemoryVault {
  failAfter: ((operation: VaultOp) => boolean) | null = null;
  beforeApply: ((operations: VaultOp[]) => boolean) | null = null;
  beforeOperation: ((operation: VaultOp) => boolean) | null = null;
  scanHook: ((call: number, timing: 'before' | 'after') => void) | null = null;
  applyCalls = 0;
  scanCount = 0;

  override async scan() {
    const call = ++this.scanCount;
    this.scanHook?.(call, 'before');
    const snapshot = await super.scan();
    this.scanHook?.(call, 'after');
    return snapshot;
  }

  override async apply(operations: VaultOp[]): Promise<VaultOpResult[]> {
    this.applyCalls += 1;
    if (this.beforeApply?.(operations)) this.beforeApply = null;
    const results: VaultOpResult[] = [];
    for (const operation of operations) {
      if (this.beforeOperation?.(operation)) this.beforeOperation = null;
      const [result] = await super.apply([operation]);
      results.push(result!);
      if (result!.ok && this.failAfter?.(operation)) {
        this.failAfter = null;
        results.push({ ok: false, code: 'error', message: 'simulated process interruption' });
        break;
      }
      if (!result!.ok) break;
    }
    return results;
  }
}

async function open(vault: MemoryVault) {
  const repository = new VaultRepository(vault, newId);
  const result = await WorkspaceSession.open(repository, { delayMs: 60_000, maxRetryMs: 60_000 });
  if (!result.ok) return { repository, session: null, error: result.error };
  if (!(await result.value.flush())) throw new Error('The synthetic vault did not finish opening.');
  return { repository, session: result.value, error: null };
}

function plannedRow(session: WorkspaceSession, mappings: Record<string, string> = { score: 'points' }) {
  const state = session.getState();
  const planned = planRowMovePreview(state, 'source-db', 'destination-db', ['row-one'], mappings);
  if (!planned.ok || !planned.value.compatible || !planned.value.rows[0])
    throw new Error(planned.ok ? planned.value.issues.join('\n') : planned.error);
  return { state, row: planned.value.rows[0], mappings };
}

async function startMove(vault: InterruptedMoveVault, mappings: Record<string, string> = { score: 'points' }) {
  const opened = await open(vault);
  if (!opened.session) throw new Error(opened.error ?? 'Could not open the synthetic vault.');
  const planned = plannedRow(opened.session, mappings);
  const { state, row } = planned;
  const result = await opened.session.moveSimpleDatabaseRow({
    expectedState: state,
    rowId: row.id,
    sourceDatabaseId: 'source-db',
    destinationDatabaseId: 'destination-db',
    mappings,
    properties: row.properties,
    extra: row.extra,
    isCurrent: () => true,
  });
  return { ...opened, row, result };
}

async function startBatchMove(
  vault: InterruptedMoveVault,
  mappings: Record<string, string> = { 'intake-score': 'archive-score' },
  afterOpen?: (session: WorkspaceSession) => void,
  isCurrent: () => boolean = () => true,
) {
  const opened = await open(vault);
  if (!opened.session) throw new Error(opened.error ?? 'Could not open the synthetic vault.');
  const state = opened.session.getState();
  const rowIds = ['transfer-amber', 'transfer-blue'];
  const planned = planRowMovePreview(state, 'transfer-intake', 'transfer-archive', rowIds, mappings);
  if (!planned.ok || !planned.value.compatible || !isRecoverableRowMovePreview(state, planned.value))
    throw new Error(planned.ok ? planned.value.issues.join('\n') : planned.error);
  afterOpen?.(opened.session);
  const observedParents: Array<Array<string | null>> = [];
  const observedSnapshots: Array<{ parents: Array<string | null>; saveState: string }> = [];
  const observe = () => {
    const parents = rowIds.map((id) => opened.session!.getState().pages[id]?.parentId ?? null);
    observedParents.push(parents);
    observedSnapshots.push({ parents, saveState: opened.session!.queue.status.state });
  };
  const unsubscribe = opened.session.subscribe(observe);
  const unsubscribeQueue = opened.session.queue.subscribe(observe);
  const result = await opened.session.moveSimpleDatabaseRows({
    expectedState: state,
    rowIds,
    sourceDatabaseId: 'transfer-intake',
    destinationDatabaseId: 'transfer-archive',
    mappings,
    isCurrent,
  });
  unsubscribe();
  unsubscribeQueue();
  return { ...opened, rowIds, observedParents, observedSnapshots, result };
}

describe('E003-G66 #439 single-row durable move recovery', () => {
  it('serializes and recovers with fourteen database guards within the byte bound', async () => {
    const vault = new InterruptedMoveVault(fixtureWithAdditionalDatabases(12));
    vault.failAfter = (operation) => operation.op === 'rename' && operation.from === 'Source/Row.md';
    const { repository, session, result } = await startMove(vault);
    expect(result.ok, result.ok ? 'move unexpectedly succeeded' : result.error).toBe(false);
    const journalText = vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH);
    expect(journalText, result.ok ? 'move unexpectedly succeeded' : result.error).toBeTruthy();
    const journal = JSON.parse(journalText!) as { guards: unknown[] };
    expect(journal.guards).toHaveLength(13);
    session!.queue.dispose();
    repository.close();

    const reopened = await open(vault);
    expect(reopened.session, reopened.error ?? 'reopened session missing').toBeTruthy();
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeUndefined();
    expect(vault.text('Source/Row.md')).toBeUndefined();
    expect(vault.text('Destination/Row.md')).toContain('Points: 7');
    await reopened.session!.close();
  });

  it.each([
    ['after row rename', (operation: VaultOp) => operation.op === 'rename'],
    ['after destination row write', (operation: VaultOp) => operation.op === 'write' && operation.path === 'Destination/Row.md'],
  ])('reopens and resumes idempotently when interrupted %s', async (_label, failAfter) => {
    const vault = new InterruptedMoveVault(fixture());
    vault.failAfter = failAfter;
    const { repository, session, result } = await startMove(vault);
    expect(session).toBeDefined();
    expect(result.ok).toBe(false);
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH), result.ok ? 'move unexpectedly succeeded' : result.error).toBeTruthy();

    // Simulate process loss: do not close the old session, because close() drains its save queue.
    session!.queue.dispose();
    repository.close();
    const beforeRecoveryScan = vault.scanCount;
    const reopened = await open(vault);
    expect(reopened.session, reopened.error ?? 'reopened session missing').toBeTruthy();
    expect(vault.scanCount, `scan count before=${beforeRecoveryScan}, after=${vault.scanCount}, same repository=${reopened.repository === repository}`).toBe(beforeRecoveryScan + 1);
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeUndefined();
    expect(vault.text('Source/Row.md')).toBeUndefined();
    expect(vault.text('Destination/Row.md')).toContain('Points: 7');
    expect(vault.text('Destination/Row.md')).toContain('legacyNote: keep this');
    expect(vault.text('Destination/Row.md')).toContain('Unchanged body.');
    expect(reopened.session!.pathOf('row-one')).toBe('Destination/Row.md');
    expect(reopened.session!.getState().pages['row-one']?.parentId).toBe('destination-db');
    expect(Object.keys(reopened.session!.getState().pages).filter((id) => id === 'row-one')).toHaveLength(1);
    await reopened.session!.close();
  });

  it('refuses an external destination edit and stops before scanning or overwriting it', async () => {
    const vault = new InterruptedMoveVault(fixture());
    vault.failAfter = (operation) => operation.op === 'rename';
    const { repository, session, result } = await startMove(vault);
    expect(result.ok).toBe(false);
    session!.queue.dispose();
    repository.close();

    const external = '---\nPoints: 99\n---\nExternal edit.\n';
    vault.external({ 'Destination/Row.md': external });
    const beforeRecoveryScan = vault.scanCount;
    const reopened = await open(vault);
    expect(reopened.session).toBeNull();
    expect(reopened.error).toMatch(/changed|conflict|row file/i);
    expect(vault.scanCount).toBe(beforeRecoveryScan);
    expect(vault.text('Destination/Row.md')).toBe(external);
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeTruthy();
  });

  it('refuses a database schema edit before replaying a pending move', async () => {
    const vault = new InterruptedMoveVault(fixture());
    vault.failAfter = (operation) => operation.op === 'rename';
    const { repository, session, result } = await startMove(vault);
    expect(result.ok).toBe(false);
    session!.queue.dispose();
    repository.close();

    const original = vault.text('Destination.md')!;
    const external = original.replace('name: Points', 'name: Changed externally');
    vault.external({ 'Destination.md': external });
    const rowAfterRename = vault.text('Destination/Row.md');
    const beforeRecoveryScan = vault.scanCount;
    const reopened = await open(vault);
    expect(reopened.session).toBeNull();
    expect(reopened.error).toMatch(/changed|conflict|guard/i);
    expect(vault.scanCount).toBe(beforeRecoveryScan);
    expect(vault.text('Destination.md')).toBe(external);
    expect(vault.text('Destination/Row.md')).toBe(rowAfterRename);
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeTruthy();
  });

  it('keeps recent metadata absent when moving a row in a new vault', async () => {
    const vault = new InterruptedMoveVault(fixture({ noRecent: true }));
    const { session, result } = await startMove(vault);
    expect(result.ok).toBe(true);
    expect(vault.text('.morrow/recent.json')).toBeUndefined();
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeUndefined();
    expect(vault.text('Source/Row.md')).toBeUndefined();
    expect(vault.text('Destination/Row.md')).toContain('Points: 7');
    expect(session!.pathOf('row-one')).toBe('Destination/Row.md');
    await session!.close();
  });

  it('moves a row with identical YAML without requiring a redundant row write', async () => {
    const vault = new InterruptedMoveVault(fixture({ sameProperty: true }));
    const original = vault.text('Source/Row.md');
    const { session, result } = await startMove(vault, { score: 'score' });
    expect(result.ok).toBe(true);
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeUndefined();
    expect(vault.text('Source/Row.md')).toBeUndefined();
    expect(vault.text('Destination/Row.md')).toBe(original);
    expect(session!.pathOf('row-one')).toBe('Destination/Row.md');
    await session!.close();
  });

  it('recovers after rename when the destination Markdown already equals its final text', async () => {
    const vault = new InterruptedMoveVault(fixture({ sameProperty: true }));
    const original = vault.text('Source/Row.md');
    vault.failAfter = (operation) => operation.op === 'rename' && operation.from === 'Source/Row.md';
    const { repository, session, result } = await startMove(vault, { score: 'score' });
    expect(result.ok).toBe(false);
    expect(vault.text('Destination/Row.md')).toBe(original);
    session!.queue.dispose();
    repository.close();

    const reopened = await open(vault);
    expect(reopened.session).toBeTruthy();
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeUndefined();
    expect(vault.text('Source/Row.md')).toBeUndefined();
    expect(vault.text('Destination/Row.md')).toBe(original);
    expect(reopened.session!.pathOf('row-one')).toBe('Destination/Row.md');
    await reopened.session!.close();
  });

  it('uses a registry write compare-and-swap if the registry changes after batch checks', async () => {
    const vault = new InterruptedMoveVault(fixture());
    const originalRegistry = vault.text(REGISTRY_PATH)!;
    const externalRegistry = `${originalRegistry.slice(0, -1)},"external":true}`;
    vault.beforeOperation = (operation) => {
      if (operation.op !== 'write' || operation.path !== REGISTRY_PATH) return false;
      vault.external({ [REGISTRY_PATH]: externalRegistry });
      return true;
    };
    const { session, result } = await startMove(vault);
    expect(result.ok).toBe(false);
    expect(vault.text(REGISTRY_PATH)).toBe(externalRegistry);
    expect(vault.text('Source/Row.md')).toBeUndefined();
    expect(vault.text('Destination/Row.md')).toContain('Points: 7');
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeTruthy();
    const applyCallsBeforeClose = vault.applyCalls;
    await session!.close();
    expect(vault.applyCalls).toBe(applyCallsBeforeClose);
    expect(vault.text(REGISTRY_PATH)).toBe(externalRegistry);
  });

  it.each([
    ['journal', SIMPLE_ROW_MOVE_JOURNAL_PATH],
    ['source database', 'Source.md'],
    ['destination database', 'Destination.md'],
    ['recent metadata', '.morrow/recent.json'],
    ['source row', 'Source/Row.md'],
    ['destination row', 'Destination/Row.md'],
    ['workspace registry', REGISTRY_PATH],
  ] as const)('rechecks the %s at replay apply entry before moving or scanning', async (_label, path) => {
    const vault = new InterruptedMoveVault(fixture());
    vault.failAfter = (operation) => operation.op === 'rename' && operation.from === 'Source/Row.md';
    const { repository, session, result } = await startMove(vault);
    expect(result.ok).toBe(false);
    session!.queue.dispose();
    repository.close();

    const sourceBeforeRecovery = vault.text('Source/Row.md');
    const destinationBeforeRecovery = vault.text('Destination/Row.md');
    const registryBeforeRecovery = vault.text(REGISTRY_PATH);
    const oldText = vault.text(path);
    const external = path === 'Source/Row.md'
      ? '---\nScore: 99\n---\nExternal source.\n'
      : `${oldText ?? ''}\nExternal edit at replay entry.`;
    vault.beforeApply = (operations) => {
      if (!operations.some((operation) => operation.op === 'check' && operation.path === SIMPLE_ROW_MOVE_JOURNAL_PATH))
        return false;
      vault.external({ [path]: external });
      return true;
    };
    const beforeRecoveryScan = vault.scanCount;
    const reopened = await open(vault);
    expect(reopened.session).toBeNull();
    expect(reopened.error).toMatch(/changed|conflict|guard/i);
    expect(vault.scanCount).toBe(beforeRecoveryScan);
    expect(vault.text(path)).toBe(external);
    expect(vault.text('Source/Row.md')).toBe(path === 'Source/Row.md' ? external : sourceBeforeRecovery);
    expect(vault.text('Destination/Row.md')).toBe(path === 'Destination/Row.md' ? external : destinationBeforeRecovery);
    expect(vault.text(REGISTRY_PATH)).toBe(path === REGISTRY_PATH ? external : registryBeforeRecovery);
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeTruthy();
  });

  it('stops before the registry write when a database changes after the guarded row write', async () => {
    const vault = new InterruptedMoveVault(fixture());
    vault.failAfter = (operation) => operation.op === 'rename' && operation.from === 'Source/Row.md';
    const { repository, session, result } = await startMove(vault);
    expect(result.ok).toBe(false);
    session!.queue.dispose();
    repository.close();

    const registryBefore = vault.text(REGISTRY_PATH)!;
    const journalText = vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)!;
    const rawJournal = JSON.parse(journalText) as { afterText: string; sourceDatabaseText: string; destinationDatabaseText: string };
    const externalDatabase = vault.text('Destination.md')!.replace('name: Points', 'name: External edit');
    vault.beforeOperation = (operation) => {
      if (operation.op !== 'write' || operation.path !== REGISTRY_PATH) return false;
      const guards = new Map((operation.guards ?? []).map((guard) => [guard.path, guard.expect]));
      expect(guards.get(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBe(journalText);
      expect(guards.get('Source.md')).toBe(rawJournal.sourceDatabaseText);
      expect(guards.get('Destination.md')).toBe(rawJournal.destinationDatabaseText);
      expect(guards.get('Source/Row.md')).toBeNull();
      expect(guards.get('Destination/Row.md')).toBe(rawJournal.afterText);
      expect(guards.get(REGISTRY_PATH)).toBe(registryBefore);
      vault.external({ 'Destination.md': externalDatabase });
      return true;
    };
    const beforeRecoveryScan = vault.scanCount;
    const reopened = await open(vault);
    expect(reopened.session).toBeNull();
    expect(reopened.error).toMatch(/changed|conflict|guard/i);
    expect(vault.scanCount).toBe(beforeRecoveryScan);
    expect(vault.text('Destination.md')).toBe(externalDatabase);
    expect(vault.text(REGISTRY_PATH)).toBe(registryBefore);
    expect(vault.text('Source/Row.md')).toBeUndefined();
    expect(vault.text('Destination/Row.md')).toBe(rawJournal.afterText);
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBe(journalText);
  });

  it('preserves an edited source and journal and blocks close-time retry', async () => {
    const vault = new InterruptedMoveVault(fixture());
    const externalSource = '---\nScore: 9\nlegacyNote: external\n---\nExternal source.\n';
    vault.beforeApply = (operations) => {
      if (!operations.some((operation) => operation.op === 'rename' && operation.from === 'Source/Row.md'))
        return false;
      vault.external({ 'Source/Row.md': externalSource });
      return true;
    };
    const { session, result } = await startMove(vault);
    expect(result.ok).toBe(false);
    expect(vault.text('Source/Row.md')).toBe(externalSource);
    expect(vault.text('Destination/Row.md')).toBeUndefined();
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeTruthy();
    const applyCallsBeforeClose = vault.applyCalls;
    await session!.close();
    expect(vault.applyCalls).toBe(applyCallsBeforeClose);
    expect(vault.text('Source/Row.md')).toBe(externalSource);
    expect(vault.text('Destination/Row.md')).toBeUndefined();
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeTruthy();
  });

  it('rejects a journal whose destination YAML was edited without changing the source', async () => {
    const vault = new InterruptedMoveVault(fixture());
    vault.failAfter = (operation) => operation.op === 'rename' && operation.from === 'Source/Row.md';
    const { repository, session, result } = await startMove(vault);
    expect(result.ok).toBe(false);
    session!.queue.dispose();
    repository.close();

    const journalPath = SIMPLE_ROW_MOVE_JOURNAL_PATH;
    const raw = JSON.parse(vault.text(journalPath)!) as { afterText: string };
    raw.afterText = raw.afterText.replace('Points: 7', 'Points: 999');
    const alteredJournal = `${JSON.stringify(raw)}\n`;
    vault.external({ [journalPath]: alteredJournal });
    const destinationBefore = vault.text('Destination/Row.md');
    const beforeRecoveryScan = vault.scanCount;
    const reopened = await open(vault);
    expect(reopened.session).toBeNull();
    expect(reopened.error).toMatch(/destination text|mapping|reconstruct/i);
    expect(vault.scanCount).toBe(beforeRecoveryScan);
    expect(vault.text('Destination/Row.md')).toBe(destinationBefore);
    expect(vault.text(journalPath)).toBe(alteredJournal);
  });

  it('rejects an altered journal identity without scanning or changing row files', async () => {
    const vault = new InterruptedMoveVault(fixture());
    vault.failAfter = (operation) => operation.op === 'rename';
    const { repository, session, result } = await startMove(vault);
    expect(result.ok).toBe(false);
    session!.queue.dispose();
    repository.close();

    const journalPath = SIMPLE_ROW_MOVE_JOURNAL_PATH;
    const raw = JSON.parse(vault.text(journalPath)!) as { rowId: string };
    raw.rowId = 'different-row';
    const alteredJournal = `${JSON.stringify(raw)}\n`;
    vault.external({ [journalPath]: alteredJournal });
    const sourceBefore = vault.text('Source/Row.md');
    const destinationBefore = vault.text('Destination/Row.md');
    const beforeRecoveryScan = vault.scanCount;
    const reopened = await open(vault);
    expect(reopened.session).toBeNull();
    expect(reopened.error).toMatch(/journal|identity|database/i);
    expect(vault.scanCount).toBe(beforeRecoveryScan);
    expect(vault.text('Source/Row.md')).toBe(sourceBefore);
    expect(vault.text('Destination/Row.md')).toBe(destinationBefore);
    expect(vault.text(journalPath)).toBe(alteredJournal);
  });

  it.each([
    ['.MORROW', (raw: { sourcePath: string; destinationPath: string }) => { raw.sourcePath = 'Source/.MORROW/Row.md'; }],
    ['.morrow trailing-dot alias', (raw: { sourcePath: string; destinationPath: string }) => { raw.sourcePath = 'Source/.morrow. /Row.md'; }],
    ['.TrAsH', (raw: { sourcePath: string; destinationPath: string }) => { raw.destinationPath = 'Destination/.TrAsH/Row.md'; }],
  ])('rejects a Windows-aliased %s journal path before touching row files', async (_label, alterPath) => {
    const vault = new InterruptedMoveVault(fixture());
    vault.failAfter = (operation) => operation.op === 'rename';
    const { repository, session, result } = await startMove(vault);
    expect(result.ok).toBe(false);
    session!.queue.dispose();
    repository.close();

    const journalPath = SIMPLE_ROW_MOVE_JOURNAL_PATH;
    const raw = JSON.parse(vault.text(journalPath)!) as { sourcePath: string; destinationPath: string };
    alterPath(raw);
    const alteredJournal = `${JSON.stringify(raw)}\n`;
    vault.external({ [journalPath]: alteredJournal });
    const sourceBefore = vault.text('Source/Row.md');
    const destinationBefore = vault.text('Destination/Row.md');
    const beforeRecoveryScan = vault.scanCount;
    const reopened = await open(vault);
    expect(reopened.session).toBeNull();
    expect(reopened.error).toMatch(/journal|invalid/i);
    expect(vault.scanCount).toBe(beforeRecoveryScan);
    expect(vault.text('Source/Row.md')).toBe(sourceBefore);
    expect(vault.text('Destination/Row.md')).toBe(destinationBefore);
    expect(vault.text(journalPath)).toBe(alteredJournal);
  });
});

describe('E003-G86 #440 mapped batch row transfer recovery', () => {
  it('refuses #440 before staging when a reciprocal batch journal is pending', async () => {
    const vault = new InterruptedMoveVault(batchFixture());
    const sourceBefore = vault.text('Intake/Amber.md');
    const { session, result } = await startBatchMove(
      vault,
      { 'intake-score': 'archive-score' },
      () => vault.external({ [RECIPROCAL_ROW_BATCH_JOURNAL_PATH]: 'pending' }),
    );

    expect(result.ok).toBe(false);
    expect(session!.getState().pages['transfer-amber']?.parentId).toBe('transfer-intake');
    expect(vault.text('Intake/Amber.md')).toBe(sourceBefore);
    expect(vault.text('Archive/Amber.md')).toBeUndefined();
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeUndefined();
    expect(vault.text(RECIPROCAL_ROW_BATCH_JOURNAL_PATH)).toBe('pending');
    await session!.close();
  });

  it('moves selected rows in source order, preserves IDs/YAML/body, and retargets proven links', async () => {
    const vault = new InterruptedMoveVault(batchFixture());
    const { session, result, observedParents, observedSnapshots } = await startBatchMove(vault);
    expect(result.ok, result.ok ? 'batch unexpectedly failed' : result.error).toBe(true);
    expect(observedParents.length).toBeGreaterThan(0);
    expect(observedParents.every((parents) =>
      parents.every((parent) => parent === 'transfer-intake') ||
      parents.every((parent) => parent === 'transfer-archive'),
    )).toBe(true);
    expect(observedSnapshots.some((snapshot) => snapshot.saveState === 'saving')).toBe(true);
    expect(session!.queue.status.state).toBe('saved');
    expect(session!.getState().pages['transfer-amber']?.parentId).toBe('transfer-archive');
    expect(session!.getState().pages['transfer-blue']?.parentId).toBe('transfer-archive');
    expect(session!.getState().pages['transfer-amber']?.properties).toHaveProperty('archive-score', 0);
    expect(session!.getState().pages['transfer-amber']?.properties).not.toHaveProperty('intake-score');
    expect(childrenOf(session!.getState().pages, 'transfer-archive').map((page) => page.id)).toEqual([
      'transfer-existing',
      'transfer-amber',
      'transfer-blue',
    ]);
    expect(vault.text('Intake/Amber.md')).toBeUndefined();
    expect(vault.text('Intake/Blue.md')).toBeUndefined();
    expect(vault.text('Intake/Coral.md')).toContain('Coral stays in Intake.');
    expect(vault.text('Archive/Amber.md')).toContain('legacyNote: first value stays');
    expect(vault.text('Archive/Amber.md')).toContain('[path to Blue](./Blue.md#blue-marker)');
    expect(vault.text('Archive/Blue.md')).toContain('Blue body before transfer.');
    expect(vault.text('Archive/Amber.md')).toContain('Score: 0');
    expect(vault.text('Archive/Blue.md')).toContain('Score: 19');
    expect(vault.text('Intake.md')).toContain('futureYaml: unchanged-intake');
    expect(vault.text('Archive.md')).toContain('futureYaml: unchanged-archive');
    expect(vault.text('References.md')).toContain('[Amber link](./Archive/Amber.md?mode=1#here)');
    expect(vault.text('References.md')).toContain('[Blue link](./Archive/Blue.md#blue-marker)');
    expect(vault.text('References.md')).toContain('A literal `./Intake/Blue.md#blue-marker` is not a reference.');
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeUndefined();
    const registryAfter = JSON.parse(vault.text(REGISTRY_PATH)!) as { pages: Record<string, { id: string }> };
    expect(registryAfter.pages['Archive/Amber.md']?.id).toBe('transfer-amber');
    expect(registryAfter.pages['Archive/Blue.md']?.id).toBe('transfer-blue');
    await session!.close();
  });

  it.each([
    ['after the first row rename', (operation: VaultOp) => operation.op === 'rename' && operation.from === 'Intake/Amber.md', 'Score'],
    ['after the second row rename', (operation: VaultOp) => operation.op === 'rename' && operation.from === 'Intake/Blue.md', 'Score'],
    ['after the first destination row write', (operation: VaultOp) => operation.op === 'write' && operation.path === 'Archive/Amber.md', 'Points'],
    ['after the second destination row write', (operation: VaultOp) => operation.op === 'write' && operation.path === 'Archive/Blue.md', 'Points'],
    ['after a link referrer write', (operation: VaultOp) => operation.op === 'write' && operation.path === 'References.md', 'Score'],
    ['after the workspace index write', (operation: VaultOp) => operation.op === 'write' && operation.path === REGISTRY_PATH, 'Score'],
  ])('reopens and replays idempotently when interrupted %s', async (_label, failAfter, destinationPropertyName) => {
    const vault = new InterruptedMoveVault(batchFixture(destinationPropertyName));
    vault.failAfter = failAfter;
    const { repository, session, result, observedSnapshots } = await startBatchMove(vault);
    expect(result.ok).toBe(false);
    expect(observedSnapshots.length).toBeGreaterThan(0);
    expect(observedSnapshots.every(({ parents }) =>
      parents.every((parent) => parent === 'transfer-intake') ||
      parents.every((parent) => parent === 'transfer-archive'),
    )).toBe(true);
    expect(observedSnapshots.some((snapshot) => snapshot.saveState === 'saving')).toBe(true);
    expect(observedSnapshots.filter((snapshot) => snapshot.parents.every((parent) => parent === 'transfer-archive'))
      .every((snapshot) => snapshot.saveState !== 'saved')).toBe(true);
    expect(session!.queue.status).toMatchObject({ state: 'error', errorCode: 'row-move-recovery-required' });
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeTruthy();
    const journalText = vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)!;
    expect(new TextEncoder().encode(journalText).byteLength).toBeLessThanOrEqual(2_000_000);
    expect(session!.getState().pages['transfer-amber']?.parentId).toBe('transfer-archive');
    expect(session!.getState().pages['transfer-blue']?.parentId).toBe('transfer-archive');

    session!.queue.dispose();
    repository.close();
    const scansBeforeReopen = vault.scanCount;
    const reopened = await open(vault);
    expect(reopened.session, reopened.error ?? 'reopened session missing').toBeTruthy();
    expect(vault.scanCount).toBeGreaterThan(scansBeforeReopen + 1);
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeUndefined();
    expect(vault.text('Intake/Amber.md')).toBeUndefined();
    expect(vault.text('Intake/Blue.md')).toBeUndefined();
    expect(vault.text('Archive/Amber.md')).toContain(destinationPropertyName === 'Points' ? 'Points: 0' : 'Score: 0');
    expect(vault.text('Archive/Blue.md')).toContain(destinationPropertyName === 'Points' ? 'Points: 19' : 'Score: 19');
    expect(vault.text('Archive/Amber.md')).toContain('legacyNote: first value stays');
    expect(vault.text('Archive/Blue.md')).toContain('legacyNote: second value stays');
    expect(vault.text('References.md')).toContain('[Amber link](./Archive/Amber.md?mode=1#here)');
    expect(vault.text('References.md')).toContain('[Blue link](./Archive/Blue.md#blue-marker)');
    expect(reopened.session!.pathOf('transfer-amber')).toBe('Archive/Amber.md');
    expect(reopened.session!.pathOf('transfer-blue')).toBe('Archive/Blue.md');
    await reopened.session!.close();
  });

  it('preserves an external row edit and the journal during fresh inventory verification', async () => {
    const vault = new InterruptedMoveVault(batchFixture());
    vault.failAfter = (operation) => operation.op === 'rename' && operation.from === 'Intake/Amber.md';
    const { repository, session, result } = await startBatchMove(vault);
    expect(result.ok).toBe(false);
    const journal = vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)!;
    session!.queue.dispose();
    repository.close();

    const external = '---\nScore: 99\nlegacyNote: external\n---\nExternal row edit.\n';
    vault.external({ 'Archive/Amber.md': external });
    const scansBeforeReopen = vault.scanCount;
    const reopened = await open(vault);
    expect(reopened.session).toBeNull();
    expect(reopened.error).toMatch(/changed|conflict|row file/i);
    expect(vault.scanCount).toBe(scansBeforeReopen + 1);
    expect(vault.text('Archive/Amber.md')).toBe(external);
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBe(journal);
    expect(vault.text('Intake/Blue.md')).toContain('Score: 19');
  });

  it('preserves an external link-referrer edit made between journal creation and mutation', async () => {
    const vault = new InterruptedMoveVault(batchFixture());
    const external = '---\nfutureYaml: external\n---\nExternal reference edit.\n';
    vault.beforeOperation = (operation) => {
      if (operation.op !== 'rename' || operation.from !== 'Intake/Amber.md') return false;
      vault.external({ 'References.md': external });
      return true;
    };
    const { repository, session, result } = await startBatchMove(vault);
    expect(result.ok).toBe(false);
    const journal = vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)!;
    expect(journal).toBeTruthy();
    expect(vault.text('Intake/Amber.md')).toContain('Score: 0');
    expect(vault.text('References.md')).toBe(external);
    session!.queue.dispose();
    repository.close();

    const scansBeforeReopen = vault.scanCount;
    const reopened = await open(vault);
    expect(reopened.session).toBeNull();
    expect(reopened.error).toMatch(/changed|conflict|guard/i);
    expect(vault.scanCount).toBe(scansBeforeReopen + 1);
    expect(vault.text('References.md')).toBe(external);
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBe(journal);
  });

  it.each([
    ['a fresh incoming link', (before: string) => `${before}\n[Fresh link to Blue](./Blue.md#blue-marker)\n`],
    ['an edit to a non-referrer', (before: string) => `${before}\nExternal edit preserved.\n`],
  ])('preserves %s and stops before registry publication', async (_label, edit) => {
    const files = batchFixture();
    const external = edit(files['Intake/Coral.md']!);
    const vault = new InterruptedMoveVault(files);
    vault.beforeOperation = (operation) => {
      if (operation.op !== 'rename' || operation.from !== 'Intake/Blue.md') return false;
      vault.external({ 'Intake/Coral.md': external });
      return true;
    };
    const { repository, session, result } = await startBatchMove(vault);
    expect(result.ok).toBe(false);
    expect(result.ok ? '' : result.error).toMatch(/inventory|changed/i);
    expect(vault.text('Intake/Coral.md')).toBe(external);
    expect(vault.text('Archive/Blue.md')).toBeUndefined();
    expect(vault.text(REGISTRY_PATH)).toBe(files[REGISTRY_PATH]);
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeTruthy();
    session!.queue.dispose();
    repository.close();
  });

  it('rejects a journal whose referrer coverage was reduced before replay', async () => {
    const vault = new InterruptedMoveVault(batchFixture());
    vault.failAfter = (operation) => operation.op === 'rename' && operation.from === 'Intake/Amber.md';
    const { repository, session, result } = await startBatchMove(vault);
    expect(result.ok).toBe(false);
    session!.queue.dispose();
    repository.close();

    const raw = JSON.parse(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)!) as BatchRowMoveJournal;
    expect(raw.references.map((reference) => reference.path)).toContain('References.md');
    raw.references = [];
    const alteredJournal = `${JSON.stringify(raw)}\n`;
    vault.external({ [SIMPLE_ROW_MOVE_JOURNAL_PATH]: alteredJournal });
    const scansBeforeReopen = vault.scanCount;
    const reopened = await open(vault);
    expect(reopened.session).toBeNull();
    expect(reopened.error).toMatch(/cover every|referrer/i);
    expect(vault.scanCount).toBe(scansBeforeReopen + 1);
    expect(vault.text('Intake/Blue.md')).toContain('Score: 19');
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBe(alteredJournal);
  });

  it('refuses a path-qualified wiki dependency before writing the journal', async () => {
    const files = batchFixture();
    files['References.md'] = files['References.md']!.replace(
      '[Amber link](./Intake/Amber.md?mode=1#here)\n[Blue link](./Intake/Blue.md#blue-marker)',
      '[[Intake/Blue#blue-marker|Blue]]',
    );
    const before = structuredClone(files);
    const vault = new InterruptedMoveVault(files);
    const { repository, session, result, observedSnapshots } = await startBatchMove(vault);
    expect(result.ok).toBe(false);
    expect(result.ok ? '' : result.error).toMatch(/wiki link|retarget/i);
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeUndefined();
    expect(session!.getState().pages['transfer-amber']?.parentId).toBe('transfer-intake');
    expect(session!.getState().pages['transfer-blue']?.parentId).toBe('transfer-intake');
    expect(observedSnapshots.every(({ parents }) =>
      parents.every((parent) => parent === 'transfer-intake'),
    )).toBe(true);
    expect(observedSnapshots.every(({ saveState }) => saveState === 'saved')).toBe(true);
    expect(session!.queue.status.state).toBe('saved');
    for (const [path, text] of Object.entries(before)) expect(vault.text(path)).toBe(text);
    session!.queue.dispose();
    repository.close();
  });

  it('refuses a pending duplicate recovery receipt before staging the transfer', async () => {
    const files = batchFixture();
    const before = structuredClone(files);
    const vault = new InterruptedMoveVault(files);
    const receiptPath = '.morrow/row-duplicate-recovery.json';
    const receiptText = '{"version":1,"phase":"cleanup-pending"}\n';
    const { repository, session, result, observedSnapshots } = await startBatchMove(
      vault,
      { 'intake-score': 'archive-score' },
      () => vault.external({ [receiptPath]: receiptText }),
    );

    expect(result.ok).toBe(false);
    expect(result.ok ? '' : result.error).toMatch(/sequenced row duplication|duplicate recovery/i);
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeUndefined();
    expect(vault.text(receiptPath)).toBe(receiptText);
    expect(session!.getState().pages['transfer-amber']?.parentId).toBe('transfer-intake');
    expect(session!.getState().pages['transfer-blue']?.parentId).toBe('transfer-intake');
    expect(observedSnapshots.every(({ parents }) =>
      parents.every((parent) => parent === 'transfer-intake'),
    )).toBe(true);
    expect(observedSnapshots.every(({ saveState }) => saveState === 'saved')).toBe(true);
    expect(session!.queue.status.state).toBe('saved');
    for (const [path, text] of Object.entries(before)) expect(vault.text(path)).toBe(text);
    session!.queue.dispose();
    repository.close();
  });

  it('discards only an unstaged optimistic batch when the duplicate receipt wins the journal-write race', async () => {
    const files = batchFixture();
    const before = structuredClone(files);
    const vault = new InterruptedMoveVault(files);
    const receiptPath = '.morrow/row-duplicate-recovery.json';
    const receiptText = '{"version":1,"phase":"cleanup-pending"}\n';
    const { repository, session, result, observedSnapshots } = await startBatchMove(
      vault,
      { 'intake-score': 'archive-score' },
      () => {
        vault.beforeApply = (operations) => {
          const writesTransferJournal = operations.some((operation) =>
            operation.op === 'write' && operation.path === SIMPLE_ROW_MOVE_JOURNAL_PATH,
          );
          if (writesTransferJournal) vault.external({ [receiptPath]: receiptText });
          return writesTransferJournal;
        };
      },
    );

    expect(result.ok).toBe(false);
    expect(result.ok ? '' : result.error).toMatch(/changed|conflict|duplicate recovery/i);
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeUndefined();
    expect(vault.text(receiptPath)).toBe(receiptText);
    expect(session!.getState().pages['transfer-amber']?.parentId).toBe('transfer-intake');
    expect(session!.getState().pages['transfer-blue']?.parentId).toBe('transfer-intake');
    expect(observedSnapshots.every(({ parents }) => new Set(parents).size === 1)).toBe(true);
    expect(observedSnapshots.some(({ parents, saveState }) =>
      parents.every((parent) => parent === 'transfer-archive') &&
      (saveState === 'pending' || saveState === 'saving' || saveState === 'error'),
    )).toBe(true);
    expect(observedSnapshots.some(({ parents, saveState }) =>
      parents.every((parent) => parent === 'transfer-archive') && saveState === 'saved',
    )).toBe(false);
    expect(session!.queue.status.state).toBe('saved');
    for (const [path, text] of Object.entries(before)) expect(vault.text(path)).toBe(text);
    session!.queue.dispose();
    repository.close();
  });

  it('preserves both recovery records when a duplicate receipt appears between row mutations', async () => {
    const vault = new InterruptedMoveVault(batchFixture());
    const receiptPath = '.morrow/row-duplicate-recovery.json';
    const receiptText = '{"version":1,"phase":"cleanup-pending"}\n';
    const { repository, session, result } = await startBatchMove(vault, undefined, () => {
      vault.beforeOperation = (operation) => {
        const isSecondRename = operation.op === 'rename' && operation.from === 'Intake/Blue.md';
        if (isSecondRename) vault.external({ [receiptPath]: receiptText });
        return isSecondRename;
      };
    });

    expect(result.ok).toBe(false);
    expect(session!.queue.status).toMatchObject({ state: 'error', errorCode: 'row-move-recovery-required' });
    const journalText = vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH);
    expect(journalText).toBeTruthy();
    expect(vault.text(receiptPath)).toBe(receiptText);
    expect(vault.text('Intake/Amber.md')).toBeUndefined();
    expect(vault.text('Archive/Amber.md')).toContain('Score: 0');
    expect(vault.text('Intake/Blue.md')).toContain('Score: 19');
    expect(vault.text('Archive/Blue.md')).toBeUndefined();
    const bytesBeforeReopen = structuredClone(vault.files);
    session!.queue.dispose();
    repository.close();

    const reopened = await open(vault);
    expect(reopened.session).toBeNull();
    expect(reopened.error).toMatch(/sequenced row duplication|duplicate receipt/i);
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBe(journalText);
    expect(vault.text(receiptPath)).toBe(receiptText);
    expect(vault.files).toEqual(bytesBeforeReopen);
  });

  it('revalidates editing permission after the asynchronous transfer preflight', async () => {
    const before = batchFixture();
    const vault = new InterruptedMoveVault(before);
    let canEdit = true;
    vault.scanHook = (call, timing) => {
      if (call === 2 && timing === 'after') canEdit = false;
    };
    const { repository, session, result, observedSnapshots } = await startBatchMove(
      vault,
      undefined,
      undefined,
      () => canEdit,
    );

    expect(result.ok).toBe(false);
    expect(result.ok ? '' : result.error).toMatch(/editing permission/i);
    expect(session!.queue.status.state).toBe('saved');
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeUndefined();
    expect(session!.getState().pages['transfer-amber']?.parentId).toBe('transfer-intake');
    expect(session!.getState().pages['transfer-blue']?.parentId).toBe('transfer-intake');
    expect(observedSnapshots.every(({ parents }) =>
      parents.every((parent) => parent === 'transfer-intake'),
    )).toBe(true);
    for (const [path, text] of Object.entries(before)) expect(vault.text(path)).toBe(text);
    session!.queue.dispose();
    repository.close();
  });

  it('preserves an accepted external session patch and refuses a stale preview after preflight', async () => {
    const before = batchFixture();
    const vault = new InterruptedMoveVault(before);
    let patchAccepted = false;
    let coralUpdatedAt: number | undefined;
    const { repository, session, result, observedSnapshots } = await startBatchMove(
      vault,
      undefined,
      (openedSession) => {
        vault.scanHook = (call, timing) => {
          if (call !== 2 || timing !== 'after') return;
          const coral = openedSession.getState().pages['transfer-coral']!;
          coralUpdatedAt = coral.updatedAt + 1000;
          patchAccepted = openedSession.applyExternal({
            pages: [{ ...coral, updatedAt: coralUpdatedAt }],
            docs: {},
            removed: [],
            unreadable: [],
            readable: [],
          }).includes(coral.id);
        };
      },
    );

    expect(result.ok).toBe(false);
    expect(result.ok ? '' : result.error).toMatch(/workspace changed/i);
    expect(patchAccepted).toBe(true);
    expect(session!.getState().pages['transfer-coral']?.updatedAt).toBe(coralUpdatedAt);
    expect(session!.getState().pages['transfer-amber']?.parentId).toBe('transfer-intake');
    expect(session!.getState().pages['transfer-blue']?.parentId).toBe('transfer-intake');
    expect(session!.queue.status.state).toBe('saved');
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeUndefined();
    expect(observedSnapshots.every(({ parents }) =>
      parents.every((parent) => parent === 'transfer-intake'),
    )).toBe(true);
    for (const [path, text] of Object.entries(before)) expect(vault.text(path)).toBe(text);
    session!.queue.dispose();
    repository.close();
  });

  it('refuses a case-aliased Markdown path before writing the journal', async () => {
    const files = batchFixture();
    files['References.md'] = files['References.md']!.replace(
      '[Amber link](./Intake/Amber.md?mode=1#here)\n[Blue link](./Intake/Blue.md#blue-marker)',
      '[Blue link](./intake/blue.md#blue-marker)',
    );
    const before = structuredClone(files);
    const vault = new InterruptedMoveVault(files);
    const { repository, session, result } = await startBatchMove(vault);
    expect(result.ok).toBe(false);
    expect(result.ok ? '' : result.error).toMatch(/case-aliased|link/i);
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeUndefined();
    for (const [path, text] of Object.entries(before)) expect(vault.text(path)).toBe(text);
    session!.queue.dispose();
    repository.close();
  });

  it('bounds the relevant Markdown inventory by entries and journal bytes', async () => {
    const tooManyFiles = Array.from({ length: MAX_BATCH_ROW_MOVE_INVENTORY_ENTRIES + 1 }, (_, index) => ({
      path: `Notes/Note ${index}.md`,
      text: '',
      mtime: index,
      birthtime: index,
    }));
    const tooMany = await createBatchRowMoveInventory(tooManyFiles, new Set());
    expect(tooMany.ok).toBe(false);
    expect(tooMany.ok ? '' : tooMany.error).toMatch(/inventory|limit/i);

    const tooManyBytes = await createBatchRowMoveInventory(
      [{
        path: 'Notes/Large.md',
        text: 'x'.repeat(MAX_BATCH_ROW_MOVE_INVENTORY_BYTES + 1),
        mtime: 1,
        birthtime: 1,
      }],
      new Set(),
    );
    expect(tooManyBytes.ok).toBe(false);
    expect(tooManyBytes.ok ? '' : tooManyBytes.error).toMatch(/byte limit/i);
    expect(validateBatchRowMoveGuardBudget(MAX_BATCH_ROW_MOVE_MUTATION_GUARD_BYTES, 1).ok).toBe(true);
    expect(validateBatchRowMoveGuardBudget(MAX_BATCH_ROW_MOVE_MUTATION_GUARD_BYTES / 2, 3).ok).toBe(false);

    const vault = new InterruptedMoveVault(batchFixture());
    vault.failAfter = (operation) => operation.op === 'rename' && operation.from === 'Intake/Amber.md';
    const { repository, session, result } = await startBatchMove(vault);
    expect(result.ok).toBe(false);
    const journal = JSON.parse(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)!) as BatchRowMoveJournal;
    journal.inventory = Array.from({ length: 5_000 }, (_, index) => ({
      path: `Notes/${index}-${'x'.repeat(400)}.md`,
      sha256: 'a'.repeat(64),
    }));
    const tooLarge = serializeBatchRowMoveJournal(journal);
    expect(tooLarge.ok).toBe(false);
    expect(tooLarge.ok ? '' : tooLarge.error).toMatch(/large|limit/i);
    session!.queue.dispose();
    repository.close();
  });

  it('rejects an altered batch destination payload before replaying', async () => {
    const vault = new InterruptedMoveVault(batchFixture('Points'));
    vault.failAfter = (operation) => operation.op === 'rename' && operation.from === 'Intake/Amber.md';
    const { repository, session, result } = await startBatchMove(vault);
    expect(result.ok).toBe(false);
    session!.queue.dispose();
    repository.close();

    const journalPath = SIMPLE_ROW_MOVE_JOURNAL_PATH;
    const raw = JSON.parse(vault.text(journalPath)!) as { rows: Array<{ afterText: string }> };
    raw.rows[0]!.afterText = raw.rows[0]!.afterText.replace('Points: 0', 'Points: 999');
    const alteredJournal = `${JSON.stringify(raw)}\n`;
    vault.external({ [journalPath]: alteredJournal });
    const destinationBefore = vault.text('Archive/Amber.md');
    const scansBeforeReopen = vault.scanCount;
    const reopened = await open(vault);
    expect(reopened.session).toBeNull();
    expect(reopened.error).toMatch(/mapping|reconstruct|destination text/i);
    expect(vault.scanCount).toBe(scansBeforeReopen + 1);
    expect(vault.text('Archive/Amber.md')).toBe(destinationBefore);
    expect(vault.text(journalPath)).toBe(alteredJournal);
  });

  it('rejects a journal that reorders unselected source siblings', async () => {
    const files = batchFixture();
    files['Intake/Daisy.md'] = '---\nScore: 8\n---\nDaisy remains in Intake.\n';
    const registryValue = JSON.parse(files[REGISTRY_PATH]!) as { pages: Record<string, { id: string; created: number; order: number }> };
    registryValue.pages['Intake/Daisy.md'] = { id: 'transfer-daisy', created: 8, order: 3 };
    files[REGISTRY_PATH] = JSON.stringify(registryValue);
    const vault = new InterruptedMoveVault(files);
    vault.failAfter = (operation) => operation.op === 'rename' && operation.from === 'Intake/Amber.md';
    const { repository, session, result } = await startBatchMove(vault);
    expect(result.ok).toBe(false);
    session!.queue.dispose();
    repository.close();

    const journalPath = SIMPLE_ROW_MOVE_JOURNAL_PATH;
    const raw = JSON.parse(vault.text(journalPath)!) as { registryAfter: string };
    const registryAfter = JSON.parse(raw.registryAfter) as { pages: Record<string, { order: number }> };
    registryAfter.pages['Intake/Daisy.md']!.order = 0;
    registryAfter.pages['Intake/Coral.md']!.order = 1;
    raw.registryAfter = JSON.stringify(registryAfter);
    const alteredJournal = `${JSON.stringify(raw)}\n`;
    vault.external({ [journalPath]: alteredJournal });
    const sourceBeforeReopen = vault.text('Intake/Blue.md');
    const scansBeforeReopen = vault.scanCount;
    const reopened = await open(vault);
    expect(reopened.session).toBeNull();
    expect(reopened.error).toMatch(/order|journal|invalid/i);
    expect(vault.scanCount).toBe(scansBeforeReopen);
    expect(vault.text('Intake/Blue.md')).toBe(sourceBeforeReopen);
    expect(vault.text(journalPath)).toBe(alteredJournal);
  });

  it('refuses a moved row link without an exact selected-row path before writing', async () => {
    const files = batchFixture();
    files['Intake/Amber.md'] = files['Intake/Amber.md']!.replace('./Blue.md#blue-marker', './Not-in-the-batch.md');
    const before = structuredClone(files);
    const vault = new InterruptedMoveVault(files);
    const { repository, session, result } = await startBatchMove(vault);
    expect(result.ok).toBe(false);
    expect(result.ok ? '' : result.error).toMatch(/link|selected row|resolve/i);
    expect(vault.text(SIMPLE_ROW_MOVE_JOURNAL_PATH)).toBeUndefined();
    for (const [path, text] of Object.entries(before)) expect(vault.text(path)).toBe(text);
    session!.queue.dispose();
    repository.close();
  });
});
