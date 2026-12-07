import { describe, expect, it } from 'vitest';
import type { VaultOp, VaultOpResult } from '../core/vault/plan';
import { planRowMovePreview } from '../core/rowMovePreview';
import { MemoryVault } from './memoryVault';
import { WorkspaceSession } from './session';
import { REGISTRY_PATH, VaultRepository } from './vaultRepository';
import { SIMPLE_ROW_MOVE_JOURNAL_PATH } from './simpleRowMoveRecovery';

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
  applyCalls = 0;
  scanCount = 0;

  override async scan() {
    this.scanCount += 1;
    return super.scan();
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
